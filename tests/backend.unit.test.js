import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";

import {
  pool,
  adminPool,
  ensurePostgresRunning,
  switchDatabase,
  getCurrentDatabase,
  getExtensions,
  quoteTable,
  formatTableLabel,
  parseTableRef,
  formatErrorMessage,
  addRehearsalSeqScanOffset,
  getRehearsalSeqScanOffset,
  clearRehearsalSeqScanOffsets,
  runWithSeqScanIsolation,
  runWithStatReaderLock,
} from "../server/db.js";
import { initMLModels, isMLReady, predictNWBMetrics } from "../server/services/mlService.js";
import { collectDesignAudit, invalidatePkPlanCache } from "../server/services/designAuditService.js";
import { runAutonomousTuning, simulateSingleStatement } from "../server/services/autoTunerService.js";
import { getHealth, collectHealthTelemetry } from "../server/controllers/healthScoreController.js";
import { getAntiPatterns } from "../server/controllers/antipatternController.js";
import { getSlowQueries, collectSlowQueries } from "../server/controllers/queryController.js";
import {
  getAutoTuningRecommendations,
  getCommittedHistory,
  commitApprovedIndexes,
  rollbackCommittedIndex,
  exportOptimizedDatabase,
} from "../server/controllers/autoTunerController.js";
import { runSimulation, getPresets } from "../server/controllers/simulationController.js";
import {
  getDatabases,
  getSampleDatasets,
  switchDatabaseEndpoint,
  listDirectoryFiles,
  mountLocalPath,
} from "../server/controllers/databaseController.js";
import { getChatStatus, handleChatMessage } from "../server/controllers/chatController.js";

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setTimeout() { return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    send(payload) { this.body = payload; return this; },
  };
  return res;
}

before(async () => {
  await initMLModels();
  await ensurePostgresRunning();
  await switchDatabase("ecommerce");
});

after(async () => {
  await pool.end().catch(() => {});
  await adminPool.end().catch(() => {});
});

describe("server/db.js helpers & isolation barriers", () => {
  it("quotes, formats, and parses schema-qualified identifiers safely", () => {
    assert.equal(quoteTable("media", "image_tags"), '"media"."image_tags"');
    assert.equal(formatTableLabel("public", "orders"), "orders");
    assert.equal(formatTableLabel("media", "product_images"), "media.product_images");
    assert.deepEqual(parseTableRef("catalog.categories"), { schema: "catalog", table: "categories" });
    assert.deepEqual(parseTableRef("customers"), { schema: "public", table: "customers" });
    assert.equal(formatErrorMessage({ errors: [{ message: "conn refused" }] }), "conn refused");
  });

  it("tracks and clears per-table seq_scan rehearsal offsets without negative drift", async () => {
    const db = getCurrentDatabase();
    clearRehearsalSeqScanOffsets(db);
    addRehearsalSeqScanOffset(db, "public", "orders", 3);
    assert.equal(getRehearsalSeqScanOffset(db, "public", "orders"), 3);
    await runWithStatReaderLock(db, async () => {
      assert.equal(getRehearsalSeqScanOffset(db, "public", "orders"), 3);
    });
    await runWithSeqScanIsolation("public", "orders", async (client) => {
      await client.query("SELECT 1");
    });
    clearRehearsalSeqScanOffsets(db);
    assert.equal(getRehearsalSeqScanOffset(db, "public", "orders"), 0);
  });
});

describe("server/services/mlService.js ONNX inference & physics", () => {
  it("initializes Read and Write LightGBM ONNX models cleanly", () => {
    assert.equal(isMLReady(), true);
  });

  it("predicts positive NWB read gain & entropy-scaled write penalty using live column stats", async () => {
    const resFk = await predictNWBMetrics({
      plannerCostDelta: 2788,
      tablePages: 1200,
      nLiveTup: 100000,
      bufferHitRatio: 0.96,
      targetSchema: "public",
      targetTable: "orders",
      targetColumn: "customer_id",
    });
    const resInt = await predictNWBMetrics({
      plannerCostDelta: 2788,
      tablePages: 1200,
      nLiveTup: 100000,
      bufferHitRatio: 0.96,
      targetSchema: "public",
      targetTable: "order_items",
      targetColumn: "order_item_id",
    });
    assert.equal(resFk.usedFallback, false);
    assert.equal(resInt.usedFallback, false);
    assert.ok(resFk.predictedReadSavedMs > 0);
    assert.ok(resFk.predictedWritePenaltyPerTupleMs > resInt.predictedWritePenaltyPerTupleMs);
  });
});

describe("server/controllers health, antipatterns & slow query APIs", () => {
  it("enumerates databases, sample presets, directory listing & validation errors", async () => {
    const req = {};
    const res = createMockRes();
    await getDatabases(req, res);
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.databases.length > 0);
    const exts = await getExtensions();
    assert.ok(exts.includes("pg_stat_statements"));

    const smpRes = createMockRes();
    await getSampleDatasets({}, smpRes);
    assert.equal(smpRes.statusCode, 200);
    assert.equal(smpRes.body.samples.length, 3);

    const dirRes = createMockRes();
    await listDirectoryFiles({ query: {} }, dirRes);
    assert.equal(dirRes.statusCode, 200);
    assert.ok(Array.isArray(dirRes.body.files));

    const badSw = createMockRes();
    await switchDatabaseEndpoint({ body: {} }, badSw);
    assert.equal(badSw.statusCode, 400);

    const badMount = createMockRes();
    await mountLocalPath({ body: { filePath: "Z:/missing_nonexistent.sql" } }, badMount);
    assert.equal(badMount.statusCode, 404);
  });

  it("computes deterministic 4x25 health score across consecutive scans", async () => {
    const r1 = createMockRes();
    const r2 = createMockRes();
    await getHealth({}, r1);
    await getHealth({}, r2);
    assert.equal(r1.statusCode, 200);
    assert.equal(r1.body.healthScore, r2.body.healthScore);
    assert.deepEqual(r1.body.subScores, r2.body.subScores);
    const direct = await collectHealthTelemetry();
    assert.equal(direct.healthScore, r1.body.healthScore);
  });

  it("detects structural anti-patterns cleanly across active schemas", async () => {
    invalidatePkPlanCache();
    const res = createMockRes();
    await getAntiPatterns({}, res);
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(res.body.patterns));
    assert.ok(res.body.totalCount >= 1);
    const audit = await collectDesignAudit();
    assert.equal(audit.totalCount, res.body.totalCount);
  });

  it("fetches sanitized slow query telemetry without internal rehearsal leaks", async () => {
    const res = createMockRes();
    await getSlowQueries({}, res);
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(res.body.queries));
    const direct = await collectSlowQueries(10);
    assert.ok(direct.queries.every(q => !String(q.query).includes("dha_internal") && !String(q.query).includes("idx_rehearsal_tmp")));
  });
});

describe("server/services autoTuner & commit/rollback guardrails", () => {
  it("runs autonomous ML workload rehearsal and respects NWB gates", async () => {
    const res = createMockRes();
    await getAutoTuningRecommendations({ query: { force: "true" } }, res);
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.recommendations.length >= 2);
    assert.ok(res.body.recommendations.every(r => r.mlUsed === true));
    const direct = await runAutonomousTuning();
    assert.equal(direct.database, "ecommerce");
  });

  it("rejects arbitrary unapproved DDL in commitApprovedIndexes with 403", async () => {
    const res = createMockRes();
    await commitApprovedIndexes({ body: { candidateIds: ["non_existent_candidate"] } }, res);
    assert.equal(res.statusCode, 403);
    assert.match(res.body.error, /Rejected DDL commit/);
  });

  it("returns 400 on empty commit & 404 on unknown rollback ID", async () => {
    const emptyRes = createMockRes();
    await commitApprovedIndexes({ body: {} }, emptyRes);
    assert.equal(emptyRes.statusCode, 400);

    const histRes = createMockRes();
    await getCommittedHistory({}, histRes);
    assert.equal(histRes.statusCode, 200);

    const rbRes = createMockRes();
    await rollbackCommittedIndex({ body: { id: "missing_id" } }, rbRes);
    assert.equal(rbRes.statusCode, 404);
  });

  it("passes exportOptimizedDatabase preflight check=1 and rejects mismatched DB (409)", async () => {
    const okRes = createMockRes();
    await exportOptimizedDatabase({ query: { check: "1", format: "sql" } }, okRes);
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.ready, true);
    assert.match(okRes.body.filename, /_optimized\.sql$/);

    const errRes = createMockRes();
    await exportOptimizedDatabase({ query: { check: "1", expectedDb: "wrong_db" } }, errRes);
    assert.equal(errRes.statusCode, 409);
  });
});

describe("server/controllers simulation & read-only chat advisor", () => {
  it("rejects destructive SQL mutations in runSimulation with 400 and simulates SELECT", async () => {
    const badRes = createMockRes();
    await runSimulation({ body: { query: "SELECT 1; DROP TABLE orders;" } }, badRes);
    assert.equal(badRes.statusCode, 400);

    const presetsRes = createMockRes();
    await getPresets({}, presetsRes);
    assert.deepEqual(presetsRes.body, []);

    const sim = await simulateSingleStatement("SELECT * FROM orders WHERE customer_id = 'test'", "orders");
    assert.equal(sim.mlUsed, true);
    assert.ok(["APPROVED", "REJECTED"].includes(sim.verdict));
  });

  it("exposes AI status safely without leaking API key & validates chat input", async () => {
    const statusRes = createMockRes();
    await getChatStatus({}, statusRes);
    assert.equal(statusRes.statusCode, 200);
    assert.equal(typeof statusRes.body.configured, "boolean");
    assert.equal("apiKey" in statusRes.body, false);

    const chatRes = createMockRes();
    await handleChatMessage({ body: { messages: [] } }, chatRes);
    assert.ok([400, 503].includes(chatRes.statusCode));
  });
});
