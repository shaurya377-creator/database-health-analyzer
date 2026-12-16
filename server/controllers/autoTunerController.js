import { spawn } from "child_process";
import fs from "fs";
import { runAutonomousTuning } from "../services/autoTunerService.js";
import { collectDesignAudit, invalidatePkPlanCache } from "../services/designAuditService.js";
import {
  pool,
  query,
  onDatabaseSwitch,
  getCurrentDatabase,
  getCurrentSessionId,
  ensurePostgresRunning,
  parseTableRef,
  quoteTable,
  formatErrorMessage,
  getPgBin,
  getPgConnectionConfig,
} from "../db.js";

// Per-session cache, in-flight coalescing & commit history (isolated by browser sessionId)
const _tunerSessions = new Map();
const CACHE_TTL_MS = 30 * 60 * 1000; // Cache per session until DB switch, commit/rollback, or explicit ?force=true

function getTunerState(sid = getCurrentSessionId()) {
  let st = _tunerSessions.get(sid);
  if (!st) {
    st = {
      cache: null,
      cachedDb: null,
      cacheTs: 0,
      inFlightTuning: null,
      inFlightDb: null,
      committedHistory: [],
      committedDb: null,
    };
    _tunerSessions.set(sid, st);
  }
  return st;
}

export function invalidateAutoTunerCache(sid = getCurrentSessionId()) {
  const st = getTunerState(sid);
  st.cache = null;
  st.cachedDb = null;
  st.cacheTs = 0;
  st.inFlightTuning = null;
  st.inFlightDb = null;
  invalidatePkPlanCache(sid);
}

async function runCoalescedTuning(currentDb) {
  const sid = getCurrentSessionId();
  const st = getTunerState(sid);
  if (st.inFlightTuning && st.inFlightDb === currentDb) {
    return st.inFlightTuning;
  }
  st.inFlightDb = currentDb;
  const p = runAutonomousTuning().then((result) => {
    // Only populate cache if active database did not change mid-flight
    if (getCurrentDatabase() === result.database) {
      st.cache = result;
      st.cachedDb = result.database;
      st.cacheTs = Date.now();
    }
    return result;
  }).finally(() => {
    if (st.inFlightTuning === p) {
      st.inFlightTuning = null;
      st.inFlightDb = null;
    }
  });
  st.inFlightTuning = p;
  return p;
}

export async function getAutoTunerSnapshot() {
  const currentDb = getCurrentDatabase();
  const st = getTunerState();
  if (st.cache && st.cachedDb === currentDb && (Date.now() - st.cacheTs) < CACHE_TTL_MS) {
    return st.cache;
  }
  return runCoalescedTuning(currentDb);
}

// Invalidate cache and session commit history immediately on database switch (scoped to switching session)
onDatabaseSwitch((newDb, sid = getCurrentSessionId()) => {
  console.log(`[autoTunerController:${sid}] Invalidating cache due to database switch -> ${newDb}`);
  invalidateAutoTunerCache(sid);
  const st = getTunerState(sid);
  if (newDb !== st.committedDb) {
    st.committedHistory = [];
    st.committedDb = newDb;
  }
});

/**
 * Extract validated DDL metadata exclusively from an APPROVED recommendation object.
 */
function buildValidatedIndexPlan(rec) {
  if (!rec || rec.verdict !== "APPROVED") {
    throw new Error(`Candidate "${rec?.id || "unknown"}" is not APPROVED for commit.`);
  }

  const rawDdl = String(rec.proposedIndex || "").trim();
  const match = rawDdl.match(
    /^CREATE\s+(?:(UNIQUE)\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*))\s+ON\s+/i
  );
  if (!match) {
    throw new Error(`Invalid DDL pattern on approved candidate "${rec.id}".`);
  }

  const isUnique = Boolean(match[1]);
  const indexName = (match[2] || match[3] || "").trim();
  if (!indexName || !/^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(indexName)) {
    throw new Error(`Invalid index identifier "${indexName}".`);
  }

  const { schema, table } = parseTableRef(rec.targetTable);
  const qTable = quoteTable(schema, table);
  const cols = Array.isArray(rec.targetColumns) ? rec.targetColumns : [];
  if (cols.length === 0) {
    throw new Error(`Approved candidate "${rec.id}" has no target columns.`);
  }

  const qCols = cols.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(", ");
  const qIdxName = `"${indexName.replace(/"/g, '""')}"`;
  const qSchema = `"${schema.replace(/"/g, '""')}"`;

  return {
    id: rec.id,
    indexName,
    schema,
    table,
    targetTable: rec.targetTable,
    targetColumns: cols,
    qTable,
    executedSql: `CREATE ${isUnique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${qIdxName} ON ${qTable}(${qCols});`,
    migrationSql:
      rec.migrationSql ||
      `CREATE ${isUnique ? "UNIQUE " : ""}INDEX CONCURRENTLY ${indexName} ON ${qTable}(${qCols});`,
    dropSql: `DROP INDEX IF EXISTS ${qSchema}.${qIdxName};`,
    nwbSecHr: rec.nwbSecHr ?? 0,
    costReductionPct: rec.costReductionPct ?? 0,
    scanTransition: rec.scanTransition || "",
  };
}

export async function getAutoTuningRecommendations(req, res) {
  const force = req.query.force === "true";
  const currentDb = getCurrentDatabase();
  const st = getTunerState();

  if (!force && st.cache && st.cachedDb === currentDb && (Date.now() - st.cacheTs) < CACHE_TTL_MS) {
    const audit = await collectDesignAudit().catch(() => ({ structuralFixes: [] }));
    return res.json({
      ...(st.cache),
      structuralFixes: audit.structuralFixes || [],
      cached: true,
      committedHistory: st.committedHistory,
    });
  }

  try {
    const [result, audit] = await Promise.all([
      runCoalescedTuning(currentDb),
      collectDesignAudit().catch(() => ({ structuralFixes: [] })),
    ]);
    if (st.committedDb !== result.database) {
      st.committedHistory = [];
      st.committedDb = result.database;
    }
    res.json({
      ...result,
      structuralFixes: audit.structuralFixes || [],
      cached: false,
      committedHistory: st.committedHistory,
    });
  } catch (err) {
    console.error("[autoTunerController]", err);
    res.status(500).json({ error: formatErrorMessage(err) });
  }
}

export async function getCommittedHistory(req, res) {
  const currentDb = getCurrentDatabase();
  const st = getTunerState();
  if (st.committedDb && st.committedDb !== currentDb) {
    st.committedHistory = [];
    st.committedDb = currentDb;
  }
  res.json({
    database: currentDb,
    committed: st.committedHistory,
  });
}

/**
 * Checks whether a table already has an index (e.g. a newly added PRIMARY KEY)
 * whose leading column matches targetCols[0].
 */
async function tableAlreadyHasLeadingIndex(schemaName, tableName, firstCol) {
  if (!firstCol) return false;
  const checkRes = await query(`
    SELECT 1
    FROM pg_index ix
    JOIN pg_class t ON t.oid = ix.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = (ix.indkey::int[])[0]
    WHERE n.nspname = $1 AND t.relname = $2 AND LOWER(a.attname) = LOWER($3)
    LIMIT 1;
  `, [schemaName, tableName, firstCol]).catch(() => ({ rows: [] }));
  return checkRes.rows.length > 0;
}

/**
 * POST /api/autotuner/commit
 * Executes validated APPROVED CREATE [UNIQUE] INDEX DDL AND validated Design Audit structural
 * remediations (Missing PK, Nullable Boolean, Redundant Index, Table Bloat) onto the active
 * session DB with elevated 120s statement_timeout, then runs ANALYZE and clears _cache.
 */
export async function commitApprovedIndexes(req, res) {
  try {
    const currentDb = getCurrentDatabase();
    if (!currentDb || currentDb === "postgres") {
      return res.status(400).json({ error: "No active user database mounted." });
    }

    const { candidateIds, structuralFixIds, ddls } = req.body || {};
    const requestedIds = Array.isArray(candidateIds) ? candidateIds.map(String) : [];
    const requestedFixIds = Array.isArray(structuralFixIds) ? structuralFixIds.map(String) : [];
    const requestedDdls = Array.isArray(ddls) ? ddls.map((d) => String(d).trim()) : [];

    if (requestedIds.length === 0 && requestedFixIds.length === 0 && requestedDdls.length === 0) {
      return res.status(400).json({ error: "Select at least one approved index or structural fix to commit." });
    }

    // Ensure authoritative recommendations & live design audit fixes exist for the active database
    const sid = getCurrentSessionId();
    const st = getTunerState(sid);
    let sourceData = (st.cache && st.cachedDb === currentDb) ? st.cache : null;
    if (!sourceData && (requestedIds.length > 0 || requestedDdls.length > 0)) {
      sourceData = await runAutonomousTuning();
      st.cache = sourceData;
      st.cachedDb = sourceData.database;
      st.cacheTs = Date.now();
    }

    const approvedList = (sourceData?.recommendations || []).filter((r) => r.verdict === "APPROVED");
    const approvedById = new Map(approvedList.map((r) => [String(r.id), r]));
    const normalizeSql = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
    const approvedBySql = new Map();
    for (const rec of approvedList) {
      approvedBySql.set(normalizeSql(rec.proposedIndex), rec);
      approvedBySql.set(normalizeSql(rec.migrationSql), rec);
    }

    // Strictly validate structural fix IDs against live catalog audit
    let selectedFixes = [];
    if (requestedFixIds.length > 0) {
      const audit = await collectDesignAudit();
      const fixById = new Map((audit.structuralFixes || []).map((f) => [String(f.id), f]));
      const seenFix = new Set();
      for (const fid of requestedFixIds) {
        const found = fixById.get(fid);
        if (!found) {
          return res.status(403).json({
            error: `Rejected structural DDL: fix "${fid}" is missing or not valid for the current session.`,
          });
        }
        if (!seenFix.has(found.id)) {
          seenFix.add(found.id);
          selectedFixes.push(found);
        }
      }
    }

    // Strictly resolve approved index candidates (zero arbitrary SQL accepted)
    const selectedRecs = [];
    const seenRecIds = new Set();

    for (const cid of requestedIds) {
      const found = approvedById.get(cid);
      if (!found) {
        return res.status(403).json({
          error: `Rejected DDL commit: candidate "${cid}" is missing or not APPROVED in the current session.`,
        });
      }
      if (!seenRecIds.has(found.id)) {
        seenRecIds.add(found.id);
        selectedRecs.push(found);
      }
    }

    for (const ddl of requestedDdls) {
      const found = approvedBySql.get(normalizeSql(ddl));
      if (!found) {
        return res.status(403).json({
          error: "Rejected DDL commit: statement does not match any APPROVED recommendation for the active session.",
        });
      }
      if (!seenRecIds.has(found.id)) {
        seenRecIds.add(found.id);
        selectedRecs.push(found);
      }
    }

    const indexPlans = selectedRecs.map(buildValidatedIndexPlan);
    const results = [];
    const analyzedTables = new Map();
    const newlyCommitted = [];

    const client = await pool.connect();
    try {
      // Phase A: Execute Structural Design Audit Fixes first (PK constraints before secondary indexes!)
      for (const fix of selectedFixes) {
        try {
          if (fix.transactional) {
            await client.query("BEGIN");
            await client.query("SET LOCAL statement_timeout = 120000");
            for (const stmt of fix.statements) {
              await client.query(stmt);
            }
            await client.query("COMMIT");
          } else {
            // Non-transactional maintenance (e.g., VACUUM ANALYZE)
            await client.query("SET statement_timeout = 120000");
            try {
              for (const stmt of fix.statements) {
                await client.query(stmt);
              }
            } finally {
              await client.query("SET statement_timeout = 8000").catch(() => {});
            }
          }

          analyzedTables.set(fix.qTable, { targetColumns: fix.targetColumns });
          const entry = {
            id: fix.id,
            entryType: "structural",
            faultClass: fix.faultClass,
            indexName: `${fix.faultClass}: ${fix.targetTable}`,
            schema: fix.schema,
            table: fix.table,
            targetTable: fix.targetTable,
            targetColumns: fix.targetColumns,
            qTable: fix.qTable,
            executedSql: fix.displaySql,
            dropSql: fix.rollbackSql,
            rollbackSql: fix.rollbackSql,
            reversible: fix.reversible,
            status: "committed",
            committedAt: new Date().toISOString(),
          };
          if (fix.reversible) {
            newlyCommitted.push(entry);
          }
          results.push(entry);
        } catch (fixErr) {
          if (fix.transactional) {
            await client.query("ROLLBACK").catch(() => {});
          }
          results.push({
            id: fix.id,
            entryType: "structural",
            faultClass: fix.faultClass,
            indexName: fix.targetTable,
            targetTable: fix.targetTable,
            status: "failed",
            error: formatErrorMessage(fixErr),
          });
        }
      }

      // Phase B: Execute APPROVED Index Recommendations (skip duplicates already covered by a new PK)
      for (const plan of indexPlans) {
        try {
          const isPkIdentityIdx = plan.indexName.startsWith("idx_opt_pk_");
          if (isPkIdentityIdx) {
            const covered = await tableAlreadyHasLeadingIndex(
              plan.schema,
              plan.table,
              plan.targetColumns?.[0]
            );
            if (covered) {
              results.push({
                ...plan,
                entryType: "index",
                status: "skipped",
                reason: "Already covered by Primary Key constraint.",
              });
              continue;
            }
          }

          await client.query("BEGIN");
          await client.query("SET LOCAL statement_timeout = 120000");
          await client.query(plan.executedSql);
          await client.query("COMMIT");

          analyzedTables.set(plan.qTable, plan);
          const entry = {
            ...plan,
            entryType: "index",
            rollbackSql: plan.dropSql,
            reversible: true,
            status: "committed",
            committedAt: new Date().toISOString(),
          };
          newlyCommitted.push(entry);
          results.push(entry);
        } catch (ddlErr) {
          await client.query("ROLLBACK").catch(() => {});
          results.push({
            ...plan,
            entryType: "index",
            status: "failed",
            error: formatErrorMessage(ddlErr),
          });
        }
      }
    } finally {
      client.release();
    }

    // Run ANALYZE on modified tables + lightweight lookup probe for new indexes
    for (const [qTable, info] of analyzedTables.entries()) {
      await query(`ANALYZE ${qTable};`).catch(() => {});
      const firstCol = info?.targetColumns?.[0];
      if (firstCol && !String(firstCol).startsWith("(") && !String(firstCol).startsWith("idx_")) {
        const qCol = `"${String(firstCol).replace(/"/g, '""')}"`;
        await query(
          `SELECT /* dha_internal */ ${qCol} FROM ${qTable} WHERE ${qCol} = (SELECT ${qCol} FROM ${qTable} WHERE ${qCol} IS NOT NULL LIMIT 1) LIMIT 1;`
        ).catch(() => {});
      }
    }

    const totalSucceeded = results.filter((r) => r.status === "committed").length;
    if (newlyCommitted.length > 0 || totalSucceeded > 0) {
      if (st.committedDb !== currentDb) {
        st.committedHistory = [];
        st.committedDb = currentDb;
      }
      const existingKeys = new Set(st.committedHistory.map((h) => `${h.id}:${h.schema}.${h.indexName}`));
      for (const entry of newlyCommitted) {
        const key = `${entry.id}:${entry.schema}.${entry.indexName}`;
        if (!existingKeys.has(key)) {
          existingKeys.add(key);
          st.committedHistory.unshift(entry);
        }
      }
      invalidateAutoTunerCache(sid);
    }

    const failedCount = results.filter((r) => r.status === "failed").length;

    if (totalSucceeded === 0 && failedCount > 0) {
      return res.status(409).json({
        success: false,
        database: currentDb,
        committedCount: 0,
        failedCount,
        results,
        committedHistory: st.committedHistory,
        error: results.find((r) => r.status === "failed")?.error || "Selected commits failed.",
      });
    }

    res.json({
      success: true,
      database: currentDb,
      committedCount: totalSucceeded,
      failedCount,
      results,
      committedHistory: st.committedHistory,
      message: `Committed ${totalSucceeded} change${totalSucceeded === 1 ? "" : "s"} to "${currentDb}"${
        failedCount > 0 ? ` (${failedCount} failed)` : ""
      }.`,
    });
  } catch (err) {
    console.error("[commitApprovedIndexes]", err);
    res.status(500).json({ error: formatErrorMessage(err) });
  }
}

/**
 * POST /api/autotuner/rollback
 * Reverses a committed index or structural fix using its server-validated rollbackSql.
 */
export async function rollbackCommittedIndex(req, res) {
  try {
    const currentDb = getCurrentDatabase();
    if (!currentDb || currentDb === "postgres") {
      return res.status(400).json({ error: "No active user database mounted." });
    }

    const { id, indexName, schema } = req.body || {};
    if (!id && (!indexName || typeof indexName !== "string")) {
      return res.status(400).json({ error: "Missing 'id' or 'indexName' for rollback." });
    }

    const sid = getCurrentSessionId();
    const st = getTunerState(sid);
    const entry = st.committedHistory.find(
      (h) =>
        (id && h.id === id) ||
        (indexName && h.indexName === indexName && (!schema || h.schema === schema))
    );
    if (!entry) {
      return res.status(404).json({
        error: `Change "${indexName || id}" was not committed in this session and cannot be rolled back.`,
      });
    }
    if (!entry.reversible || !(entry.rollbackSql || entry.dropSql)) {
      return res.status(400).json({
        error: `Change "${entry.indexName}" is non-reversible (e.g. VACUUM maintenance).`,
      });
    }

    const rbSql = entry.rollbackSql || entry.dropSql;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL statement_timeout = 120000");
      await client.query(rbSql);
      await client.query("COMMIT");
    } catch (dropErr) {
      await client.query("ROLLBACK").catch(() => {});
      throw dropErr;
    } finally {
      client.release();
    }

    await query(`ANALYZE ${entry.qTable};`).catch(() => {});
    st.committedHistory = st.committedHistory.filter(
      (h) => !(h.id === entry.id && h.indexName === entry.indexName && h.schema === entry.schema)
    );
    invalidateAutoTunerCache(sid);

    res.json({
      success: true,
      database: currentDb,
      droppedIndex: entry.indexName,
      dropSql: rbSql,
      committedHistory: st.committedHistory,
      message: `Rolled back "${entry.indexName}" on "${entry.targetTable}".`,
    });
  } catch (err) {
    console.error("[rollbackCommittedIndex]", err);
    res.status(500).json({ error: formatErrorMessage(err) });
  }
}

/**
 * GET /api/autotuner/export-db?format=sql|dump&expectedDb=...&check=1
 * Streams a complete, updated PostgreSQL snapshot of the active session DB via pg_dump.
 * Solves memory/temp-file limits (zero buffering) and handles .sql/.dump/.tar sources uniformly.
 */
export async function exportOptimizedDatabase(req, res) {
  try {
    await ensurePostgresRunning();

    const currentDb = getCurrentDatabase();
    if (!currentDb || currentDb === "postgres") {
      return res.status(400).json({ error: "No active user database mounted." });
    }

    const expectedDb = String(req.query.expectedDb || "").trim();
    if (expectedDb && expectedDb !== currentDb) {
      return res.status(409).json({
        error: `Active database changed to "${currentDb}" (expected "${expectedDb}"). Please refresh before exporting.`,
      });
    }

    const rawFmt = String(req.query.format || "sql").toLowerCase();
    const isCustomDump = rawFmt === "dump";
    const ext = isCustomDump ? "dump" : "sql";

    const cleanBase = currentDb
      .replace(/_session$/i, "")
      .replace(/[^a-zA-Z0-9_-]/g, "_") || "database";
    const filename = `${cleanBase}_optimized.${ext}`;

    const pgDumpBin = getPgBin("pg_dump");
    const isBareName = pgDumpBin === "pg_dump" || pgDumpBin === "pg_dump.exe";
    if (!isBareName && !fs.existsSync(pgDumpBin)) {
      return res.status(500).json({ error: `pg_dump binary not found at ${pgDumpBin}` });
    }

    // Fast preflight mode lets UI validate readiness before triggering browser stream download
    if (req.query.check === "1" || req.query.check === "true") {
      return res.json({
        ready: true,
        database: currentDb,
        format: ext,
        filename,
      });
    }

    // Disable Express request timeout for large BYTEA / high-row database dumps
    req.setTimeout(0);
    res.setTimeout(0);

    const { host, port, user, password, sslmode } = getPgConnectionConfig();
    const args = [
      "-h", host,
      "-p", port,
      "-U", user,
      isCustomDump ? "--format=custom" : "--format=plain",
      ...(isCustomDump ? ["--compress=6"] : []),
      "--no-owner",
      "--no-privileges",
      currentDb,
    ];

    const child = spawn(pgDumpBin, args, {
      env: { ...process.env, PGPASSWORD: password, ...(sslmode ? { PGSSLMODE: sslmode } : {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let headersSent = false;
    let stderrText = "";

    child.stderr.on("data", (chunk) => {
      if (stderrText.length < 16384) {
        stderrText += chunk.toString("utf8");
      }
    });

    child.stdout.on("data", (chunk) => {
      if (!headersSent) {
        headersSent = true;
        res.setHeader(
          "Content-Type",
          isCustomDump ? "application/octet-stream" : "application/sql; charset=utf-8"
        );
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Export-Database", currentDb);
      }
      if (!res.write(chunk)) {
        child.stdout.pause();
        res.once("drain", () => {
          if (!child.killed) child.stdout.resume();
        });
      }
    });

    child.on("error", (spawnErr) => {
      console.error("[exportOptimizedDatabase] spawn error:", spawnErr);
      if (!headersSent && !res.headersSent) {
        res.status(500).json({ error: `Failed to execute pg_dump: ${formatErrorMessage(spawnErr)}` });
      } else {
        res.end();
      }
    });

    child.on("close", (code) => {
      if (code !== 0) {
        console.error(`[exportOptimizedDatabase] pg_dump exited with code ${code}:`, stderrText);
        if (!headersSent && !res.headersSent) {
          return res.status(500).json({
            error: `pg_dump failed (exit ${code}): ${stderrText.trim() || "Unknown dump error"}`,
          });
        }
      }
      if (!res.writableEnded) res.end();
    });

    res.on("close", () => {
      if (!res.writableEnded && !child.killed && child.exitCode === null) {
        child.kill();
      }
    });
  } catch (err) {
    console.error("[exportOptimizedDatabase]", err);
    if (!res.headersSent) {
      res.status(500).json({ error: formatErrorMessage(err) });
    }
  }
}
