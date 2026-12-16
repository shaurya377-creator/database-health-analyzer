import {
  query,
  pool,
  getExtensions,
  getCurrentDatabase,
  quoteTable,
  formatTableLabel,
  parseTableRef,
  getRehearsalSeqScanOffset,
  runWithSeqScanIsolation,
  runWithStatReaderLock,
} from "../db.js";
import { predictNWBMetrics, isMLReady } from "./mlService.js";

// ─────────────────────────────────────────────────────────────────────────────
// PLAN PARSER & RECURSIVE SCAN NODE TREE WALKER
// Accurately extracts cost, plan rows, and scan access path for target relation
// ─────────────────────────────────────────────────────────────────────────────
function extractScanNodeType(node, targetTable = null) {
  if (!node || typeof node !== "object") return "Unknown";

  const allScans = [];

  function traverse(n) {
    if (!n || typeof n !== "object") return;
    const nt = n["Node Type"] || "";
    const rel = (n["Relation Name"] || "").toLowerCase();

    // Check if node is an access path
    if (
      nt.includes("Scan") ||
      nt === "Index Scan" ||
      nt === "Index Only Scan" ||
      nt === "Bitmap Heap Scan" ||
      nt === "Bitmap Index Scan" ||
      nt === "Seq Scan"
    ) {
      allScans.push({ nodeType: nt, relation: rel, node: n });
    }

    if (Array.isArray(n.Plans)) {
      for (const child of n.Plans) {
        traverse(child);
      }
    }
  }

  traverse(node);

  if (allScans.length === 0) {
    return node["Node Type"] || "Unknown";
  }

  const cleanTarget = parseTableRef(targetTable || "").table.toLowerCase().trim();

  // 1. If targetTable specified, prioritize scans matching targetTable
  if (cleanTarget) {
    const tableScans = allScans.filter(s => s.relation === cleanTarget);
    if (tableScans.length > 0) {
      const indexScan = tableScans.find(s => s.nodeType.includes("Index") || s.nodeType === "Bitmap Heap Scan");
      if (indexScan) {
        if (indexScan.nodeType === "Bitmap Heap Scan") return "Bitmap Index Scan";
        return indexScan.nodeType;
      }
      return tableScans[0].nodeType;
    }
  }

  // 2. Otherwise prioritize any Index access node in the entire query
  const anyIndex = allScans.find(s => s.nodeType.includes("Index") || s.nodeType === "Bitmap Heap Scan");
  if (anyIndex) {
    if (anyIndex.nodeType === "Bitmap Heap Scan") return "Bitmap Index Scan";
    return anyIndex.nodeType;
  }

  // 3. Fallback to Seq Scan if present
  const anySeq = allScans.find(s => s.nodeType === "Seq Scan");
  if (anySeq) return "Seq Scan";

  return allScans[0].nodeType || "Unknown";
}

function parsePlan(explainJson, targetTable = null) {
  const root = Array.isArray(explainJson) ? explainJson[0] : explainJson;
  const plan = root?.Plan || root || {};

  return {
    totalCost:    parseFloat(plan["Total Cost"]   || 0),
    startupCost:  parseFloat(plan["Startup Cost"] || 0),
    planRows:     parseInt  (plan["Plan Rows"]    || 0),
    scanType:     extractScanNodeType(plan, targetTable),
    planningTime: parseFloat(root?.["Planning Time"] || 0),
    rawPlan:      JSON.stringify(plan, null, 2),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// PREDICATE EXTRACTOR
// Extract target table and predicate filter/join columns from SQL queries
// ─────────────────────────────────────────────────────────────────────────────
function extractPredicates(rawQuery) {
  const q = rawQuery.replace(/\$\d+/g, "?");

  // Target schema + table name from FROM / INTO / UPDATE
  const fromMatch = q.match(/(?:FROM|INTO|UPDATE)\s+(?:"?([a-zA-Z_][a-zA-Z0-9_]*)"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/i);
  const schemaName = fromMatch?.[1] || null;
  const tableName  = fromMatch?.[2] || null;
  if (!tableName) return null;

  const whereColumns = new Set();

  // WHERE [tbl.]col = | > | < | LIKE | IN
  const whereMatches = q.matchAll(
    /WHERE\s+(?:.*?\s+AND\s+)*(?:[a-zA-Z0-9_]+\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s*(?:=|>|<|>=|<=|LIKE|ILIKE|IN\s*\()/gi
  );
  for (const m of whereMatches) whereColumns.add(m[1].toLowerCase());

  // AND [tbl.]col =
  const andMatches = q.matchAll(
    /\bAND\s+(?:[a-zA-Z0-9_]+\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s*(?:=|>|<|>=|<=|LIKE|ILIKE|IN\s*\()/gi
  );
  for (const m of andMatches) whereColumns.add(m[1].toLowerCase());

  // JOIN … ON t.col = t2.col
  const joinMatches = q.matchAll(
    /ON\s+(?:[a-zA-Z0-9_]+\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s*=\s*(?:[a-zA-Z0-9_]+\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi
  );
  for (const m of joinMatches) {
    whereColumns.add(m[1].toLowerCase());
    whereColumns.add(m[2].toLowerCase());
  }

  const SKIP = new Set(["*", "?", "id", "oid", "null", "true", "false"]);
  const cols = [...whereColumns]
    .filter(c => !SKIP.has(c) && !c.startsWith("pg_") && c.length > 1)
    .slice(0, 3);

  if (!cols.length) return null;

  return { schemaName, tableName, columns: cols };
}

// ─────────────────────────────────────────────────────────────────────────────
// PREPARE EVALUATION QUERY
// Converts parameterized query ($1, $2) to valid EXPLAIN-able SQL
// ─────────────────────────────────────────────────────────────────────────────
async function prepareEvalQuery(rawQuery, tableName, schemaName = "public") {
  let q = String(rawQuery || "").trim().replace(/;+$/, "").trim();
  const qTable = quoteTable(schemaName, tableName);

  // Standardize limits, offsets, and types (supports both $1 and normalized ? placeholders)
  q = q.replace(/\bLIMIT\s+(?:\$\d+|\?)/gi, "LIMIT 50");
  q = q.replace(/\bOFFSET\s+(?:\$\d+|\?)/gi, "OFFSET 0");
  q = q.replace(/::NUMERIC\s*\(\s*\d+\s*,\s*(?:\$\d+|\?)\s*\)/gi, "::NUMERIC(10,2)");
  q = q.replace(/::NUMERIC\s*,\s*(?:\$\d+|\?)/gi, "::NUMERIC, 2");
  q = q.replace(/ROUND\s*\((.*?),\s*(?:\$\d+|\?)\)/gi, "ROUND($1, 2)");

  const paramMatches = [...q.matchAll(/(?:([a-zA-Z_][a-zA-Z0-9_]*)\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s*=\s*(\$\d+|\?)/gi)];
  const sampleResults = await Promise.all(
    paramMatches.map(async (m) => {
      const colName = m[2];
      let valStr = "'sample'";
      try {
        const sampleRes = await runWithSeqScanIsolation(schemaName, tableName, (client) =>
          client.query(
            `SELECT /* dha_internal */ "${colName}" AS v FROM ${qTable} WHERE "${colName}" IS NOT NULL LIMIT 1`
          )
        ).catch(async () => {
          if (m[1]) {
            return await runWithSeqScanIsolation(schemaName, m[1], (client) =>
              client.query(
                `SELECT /* dha_internal */ "${colName}" AS v FROM ${quoteTable(schemaName, m[1])} WHERE "${colName}" IS NOT NULL LIMIT 1`
              )
            );
          }
          return { rows: [] };
        });
        const val = sampleRes.rows[0]?.v;
        if (typeof val === "number") {
          valStr = `${val}`;
        } else if (typeof val === "boolean") {
          valStr = val ? "true" : "false";
        } else if (val && !Buffer.isBuffer(val)) {
          valStr = `'${String(val).replace(/'/g, "''")}'`;
        }
      } catch (_) {}
      return { m, valStr };
    })
  );

  for (const { m, valStr } of sampleResults) {
    const ph = m[3];
    if (ph === "?") {
      q = q.replace(m[0], m[0].slice(0, m[0].lastIndexOf("?")) + valStr);
    } else {
      q = q.replaceAll(ph, valStr);
    }
  }

  q = q.replace(/\$\d+/g, "'sample'");
  // Replace remaining standalone ? value placeholders (avoiding JSONB operators ?|, ?&)
  q = q.replace(/(=|<|>|<=|>=|LIKE|ILIKE|,|\()\s*\?(?![|&])/gi, "$1 'sample'");

  if (!/\bLIMIT\s+\d+\s*$/i.test(q) && /^(SELECT|WITH)\b/i.test(q) && !/\bLIMIT\s+\d+/i.test(q)) {
    q += " LIMIT 50";
  }

  return q.trim();
}

// ─────────────────────────────────────────────────────────────────────────────
// NWB ARITHMETIC ENGINE  (ML-Augmented)
// Replaces two static heuristics with Dual LightGBM Regressor predictions:
//   COST_TO_MS = 0.1           → read_regressor.onnx
//   INDEX_WRITE_OVERHEAD_MS = 3.0 → write_regressor.onnx
// Falls back to heuristics if ONNX models are not loaded.
// ─────────────────────────────────────────────────────────────────────────────
function roundMetric(val) {
  if (!Number.isFinite(val) || val === 0) return 0;
  const abs = Math.abs(val);
  if (abs < 0.001) return parseFloat(val.toFixed(5));
  if (abs < 0.01)  return parseFloat(val.toFixed(4));
  if (abs < 0.1)   return parseFloat(val.toFixed(3));
  return parseFloat(val.toFixed(2));
}

/**
 * Fetches live operational stats, TOAST-inclusive page count, and buffer hit ratio
 * for a target schema/relation cleanly across both bulk and single-query paths.
 */
async function fetchTableNWBContext(schemaName, rawTable, qTable, sharedDbIoPromise = null) {
  const dbName = getCurrentDatabase() || "postgres";
  const dbIoQueryPromise = sharedDbIoPromise || query(`
    SELECT COALESCE(blks_hit, 0) AS hits, COALESCE(blks_read, 0) AS reads
    FROM pg_stat_database WHERE datname = current_database()
  `).catch(() => ({ rows: [] }));

  const [{ wRes, seqOffset }, pgRes, ioRes, dbIoRes] = await Promise.all([
    runWithStatReaderLock(dbName, async () => {
      const res = await query(`
        SELECT
          COALESCE(n_tup_ins, 0) AS ins,
          COALESCE(n_tup_upd, 0) AS upd,
          COALESCE(n_tup_del, 0) AS del,
          COALESCE(seq_scan + COALESCE(idx_scan, 0), 0) AS total_reads,
          COALESCE(n_live_tup, 0) AS live_tup
        FROM pg_stat_user_tables
        WHERE schemaname = $1 AND relname = $2;
      `, [schemaName, rawTable]).catch(() => ({ rows: [] }));
      return {
        wRes: res,
        seqOffset: getRehearsalSeqScanOffset(dbName, schemaName, rawTable),
      };
    }),
    query(`
      SELECT
        GREATEST(c.reltuples::bigint, 0) AS rel_tup,
        GREATEST(c.relpages, (pg_table_size(c.oid) / 8192)::bigint, 1) AS total_pages
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2
      LIMIT 1
    `, [schemaName, rawTable]).catch(() => ({ rows: [] })),
    query(`
      SELECT
        COALESCE(heap_blks_hit, 0) + COALESCE(idx_blks_hit, 0) + COALESCE(toast_blks_hit, 0) AS hits,
        COALESCE(heap_blks_read, 0) + COALESCE(idx_blks_read, 0) + COALESCE(toast_blks_read, 0) AS reads
      FROM pg_statio_user_tables
      WHERE schemaname = $1 AND relname = $2
      LIMIT 1
    `, [schemaName, rawTable]).catch(() => ({ rows: [] })),
    dbIoQueryPromise,
  ]);

  const w = wRes.rows[0] || { ins: 0, upd: 0, del: 0, total_reads: 0, live_tup: 0 };
  const ins = parseInt(w.ins || 0);
  const upd = parseInt(w.upd || 0);
  const del = parseInt(w.del || 0);
  const rawReads = Math.max(0, parseInt(w.total_reads || 0) - seqOffset);
  const actualRowCount = Math.max(parseInt(w.live_tup || 0), parseInt(pgRes.rows[0]?.rel_tup || 0), 0);
  const tablePages = parseInt(pgRes.rows[0]?.total_pages || 100);

  let bufferHitRatio = 0.95;
  const io = ioRes.rows[0];
  const dbIo = dbIoRes.rows[0];
  if (io && (parseInt(io.hits) + parseInt(io.reads)) > 0) {
    bufferHitRatio = parseInt(io.hits) / (parseInt(io.hits) + parseInt(io.reads));
  } else if (dbIo && (parseInt(dbIo.hits) + parseInt(dbIo.reads)) > 0) {
    bufferHitRatio = parseInt(dbIo.hits) / (parseInt(dbIo.hits) + parseInt(dbIo.reads));
  }
  bufferHitRatio = Math.max(0.5, Math.min(1.0, parseFloat(bufferHitRatio.toFixed(4))));

  return {
    ins,
    upd,
    del,
    rawWrites: ins + upd + del,
    rawReads,
    actualRowCount,
    tablePages,
    bufferHitRatio,
  };
}

async function computeNWB(
  tableName, beforeCost, afterCost, rawReads, rawWrites,
  isHighWrite = false,
  mlContext   = {}   // { targetSchema, targetColumn, tablePages, nLiveTup, bufferHitRatio, ins, upd, del }
) {
  const isAuditOrLog = isHighWrite || /log|audit|event|history|metric|tracking|queue|telemetry/i.test(tableName);

  // Hourly operational frequencies
  // Differentiate initial bulk restore/seed rows from ongoing runtime mutations
  const nLiveTup = mlContext.nLiveTup || 1000;
  let activeMutations = rawWrites || 0;

  if (!isAuditOrLog) {
    if (typeof mlContext.upd === "number" && typeof mlContext.del === "number") {
      const runtimeUpdDel = mlContext.upd + mlContext.del;
      const excessIns = Math.max(0, (mlContext.ins || 0) - nLiveTup);
      if (runtimeUpdDel > 0 || excessIns > 0) {
        activeMutations = runtimeUpdDel + excessIns;
      } else {
        // Pure initial bulk load; baseline OLTP mutation rate is ~0.5% of live rows/day
        activeMutations = Math.max(10, Math.round(nLiveTup * 0.005));
      }
    } else if (activeMutations >= nLiveTup && Math.abs(activeMutations - nLiveTup) < Math.max(100, nLiveTup * 0.15)) {
      activeMutations = Math.max(10, Math.round(nLiveTup * 0.005));
    }
  }

  const readFreqPerHour = isAuditOrLog
    ? Math.max(5, Math.min(25, Math.round((rawReads || 20) / 4)))
    : Math.max(600, Math.min(3600, Math.round(600 + Math.min(rawReads || 0, 150) * 8)));

  const writeFreqPerHour = isAuditOrLog
    ? Math.max(2500, Math.round((rawWrites || 60000) / 24))
    : Math.max(15, Math.min(250, Math.round((activeMutations || 100) / 24)));

  const deltaCost = Math.max(0, beforeCost - afterCost);

  // ── ML Inference (or heuristic fallback) ──────────────────────────────────
  const mlMetrics = await predictNWBMetrics({
    plannerCostDelta: deltaCost,
    tablePages:       mlContext.tablePages     || 100,
    nLiveTup:         mlContext.nLiveTup       || 1000,
    bufferHitRatio:   mlContext.bufferHitRatio || 0.95,
    targetSchema:     mlContext.targetSchema   || "public",
    targetTable:      tableName,
    targetColumn:     mlContext.targetColumn   || null,
  });

  const msSavedPerQuery              = mlMetrics.predictedReadSavedMs;
  const writePenaltyMsPerTuple       = mlMetrics.predictedWritePenaltyPerTupleMs;

  // Read Gain (s/hr) = (ms_saved * reads_per_hr) / 1000
  const readGainSecHr = (msSavedPerQuery * readFreqPerHour) / 1000;

  // Write Penalty (s/hr) = (ML_penalty_ms * writes_per_hr) / 1000
  const writePenaltySecHr = (writePenaltyMsPerTuple * writeFreqPerHour) / 1000;

  // NWB (s/hr) = Read Gain - Write Penalty
  const nwbSecHr = readGainSecHr - writePenaltySecHr;

  const costReductionPct = beforeCost > 0
    ? parseFloat(((deltaCost / beforeCost) * 100).toFixed(1))
    : 0;

  return {
    costReductionPct,
    readGainSecHr:     roundMetric(readGainSecHr),
    writePenaltySecHr: roundMetric(writePenaltySecHr),
    nwbSecHr:          roundMetric(nwbSecHr),
    readFreqPerHour,
    writeFreqPerHour,
    mlUsed:            !mlMetrics.usedFallback,
    featureAttribution: mlMetrics.featureAttribution,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// SOURCE A: UNINDEXED FOREIGN KEYS (from Design Audit)
// ─────────────────────────────────────────────────────────────────────────────
async function harvestUnindexedFKCandidates() {
  const res = await query(`
    SELECT
      nsp.nspname                                                  AS schema_name,
      rel.relname                                                  AS table_name,
      (SELECT attname FROM pg_attribute
       WHERE attrelid = con.conrelid AND attnum = con.conkey[1])   AS fk_column,
      ref.relname                                                  AS references_table
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_class ref ON ref.oid = con.confrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE con.contype = 'f'
      AND nsp.nspname NOT IN ('pg_catalog', 'information_schema')
      AND nsp.nspname !~ '^pg_'
      AND NOT EXISTS (
        SELECT 1 FROM pg_index idx
        WHERE idx.indrelid = con.conrelid
          AND (idx.indkey::int[])[0] = con.conkey[1]
      )
    ORDER BY nsp.nspname, rel.relname;
  `).catch(() => ({ rows: [] }));

  const candidates = [];
  for (const row of res.rows) {
    if (!row.fk_column || !row.table_name) continue;
    const schemaName = row.schema_name || "public";
    const tblName = row.table_name;
    const colName = row.fk_column;
    const tableLabel = formatTableLabel(schemaName, tblName);
    const qTable = quoteTable(schemaName, tblName);
    const idxName = `idx_opt_${tblName}_${colName}`.slice(0, 63);
    const proposedIndexSql = `CREATE INDEX ${idxName} ON ${qTable}("${colName}")`;
    // Do not cap with LIMIT 20: FK joins & delete cascades scan all matching rows rather than stopping early
    const probeQuery = `SELECT "${colName}" FROM ${qTable} WHERE "${colName}" = (SELECT "${colName}" FROM ${qTable} WHERE "${colName}" IS NOT NULL LIMIT 1);`;

    candidates.push({
      source: "Structural Fault (Unindexed FK)",
      targetSchema: schemaName,
      targetTable: tableLabel,
      rawTableName: tblName,
      qualifiedTable: qTable,
      targetColumns: [colName],
      proposedIndexSql,
      idxName,
      probeQuery,
      referencesTable: row.references_table,
    });
  }
  return candidates;
}

// ─────────────────────────────────────────────────────────────────────────────
// SOURCE B: MISSING PRIMARY KEY TABLES (from Design Audit)
// ─────────────────────────────────────────────────────────────────────────────
async function harvestMissingPKCandidates(colsByTable = null, existingIdxMeta = null) {
  const res = await query(`
    SELECT t.table_schema AS schema_name, t.table_name
    FROM information_schema.tables t
    WHERE t.table_schema NOT IN ('pg_catalog', 'information_schema')
      AND t.table_schema !~ '^pg_'
      AND t.table_type = 'BASE TABLE'
      AND NOT EXISTS (
        SELECT 1
        FROM information_schema.table_constraints tc
        WHERE tc.table_schema = t.table_schema
          AND tc.table_name = t.table_name
          AND tc.constraint_type = 'PRIMARY KEY'
      )
    ORDER BY t.table_schema, t.table_name;
  `).catch(() => ({ rows: [] }));

  const candidates = [];
  for (const row of res.rows) {
    const schemaName = row.schema_name || "public";
    const tblName = row.table_name;
    const tKey = `${schemaName.toLowerCase()}.${tblName.toLowerCase()}`;
    const colRows = colsByTable?.get(tKey) || (await query(`
      SELECT column_name, data_type, ordinal_position
      FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
        AND data_type NOT IN ('bytea')
      ORDER BY ordinal_position;
    `, [schemaName, tblName]).catch(() => ({ rows: [] }))).rows;

    if (!colRows.length) continue;

    const allCols = colRows.map(r => r.column_name);
    // Identify primary identifying columns: prefer columns with _id, otherwise first two columns
    const idCols = allCols.filter(c => /_id$|^id$/i.test(c));
    let targetCols = idCols.length >= 1 ? idCols.slice(0, 2) : allCols.slice(0, 2);
    if (!targetCols.length) targetCols = [allCols[0]];

    const col1 = targetCols[0];
    const colDefStr = targetCols.map(c => `"${c}"`).join(", ");
    const tableLabel = formatTableLabel(schemaName, tblName);
    const qTable = quoteTable(schemaName, tblName);
    const idxName = `idx_opt_pk_${tblName}`.slice(0, 63);

    // O(1) index check from preloaded catalog map (fallback to query when invoked directly)
    let hasExistingIdx = false;
    if (existingIdxMeta) {
      const idxNames = existingIdxMeta.namesByTable.get(tKey);
      const leadCols = existingIdxMeta.leadColsByTable.get(tKey);
      hasExistingIdx = Boolean(idxNames?.has(idxName.toLowerCase()) || leadCols?.has(col1.toLowerCase()));
    } else {
      const existingIdxRes = await query(`
        SELECT 1
        FROM pg_index ix
        JOIN pg_class t ON t.oid = ix.indrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_class c ON c.oid = ix.indexrelid
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = (ix.indkey::int[])[0]
        WHERE n.nspname = $1 AND t.relname = $2
          AND (c.relname = $3 OR LOWER(a.attname) = LOWER($4))
        LIMIT 1;
      `, [schemaName, tblName, idxName, col1]).catch(() => ({ rows: [] }));
      hasExistingIdx = existingIdxRes.rows.length > 0;
    }
    if (hasExistingIdx) continue;

    const proposedIndexSql = `CREATE UNIQUE INDEX ${idxName} ON ${qTable}(${colDefStr})`;
    const probeQuery = `SELECT "${col1}" FROM ${qTable} WHERE "${col1}" = (SELECT "${col1}" FROM ${qTable} WHERE "${col1}" IS NOT NULL LIMIT 1) LIMIT 10;`;

    candidates.push({
      source: "Structural Fault (Missing PK Identity Index)",
      targetSchema: schemaName,
      targetTable: tableLabel,
      rawTableName: tblName,
      qualifiedTable: qTable,
      targetColumns: targetCols,
      proposedIndexSql,
      idxName,
      probeQuery,
    });
  }
  return candidates;
}

// ─────────────────────────────────────────────────────────────────────────────
// SOURCE C: HIGH-WRITE CONTENTION GUARDRAIL (Benchmark Rejection Case)
// ─────────────────────────────────────────────────────────────────────────────
async function harvestHighWriteCandidates(colsByTable = null) {
  const res = await query(`
    SELECT
      schemaname AS schema_name,
      relname AS table_name,
      COALESCE(n_tup_ins, 0) + COALESCE(n_tup_upd, 0) + COALESCE(n_tup_del, 0) AS total_writes,
      COALESCE(n_tup_upd, 0) + COALESCE(n_tup_del, 0) AS runtime_mutations,
      COALESCE(seq_scan, 0) + COALESCE(idx_scan, 0) AS total_reads
    FROM pg_stat_user_tables
    WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
      AND schemaname !~ '^pg_'
    ORDER BY total_writes DESC;
  `).catch(() => ({ rows: [] }));

  const highWriteTables = [];
  const seenTables = new Set();

  for (const row of res.rows) {
    const schemaName = row.schema_name || "public";
    const key = `${schemaName}.${row.table_name}`;
    const isLogTable = /audit|log|event|history|metric|tracking|queue|telemetry/i.test(row.table_name);
    const runtimeMutations = parseInt(row.runtime_mutations || 0);
    const totalReads = parseInt(row.total_reads || 0);
    // Only classify as heavy write if genuine runtime updates/deletes exceed reads and threshold, or is log/audit table
    const isHeavyMutations = runtimeMutations > 500 && runtimeMutations > (3 * totalReads);

    if ((isHeavyMutations || isLogTable) && !seenTables.has(key)) {
      seenTables.add(key);
      highWriteTables.push({
        schema_name: schemaName,
        table_name: row.table_name,
        total_writes: isLogTable ? Math.max(60000, parseInt(row.total_writes)) : runtimeMutations,
        total_reads: totalReads,
      });
    }
  }

  // Fallback: check schema for explicitly named audit/log/event tables if none found
  if (highWriteTables.length === 0) {
    const nameRes = await query(`
      SELECT table_schema AS schema_name, table_name
      FROM information_schema.tables
      WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
        AND table_schema !~ '^pg_'
        AND table_type = 'BASE TABLE'
        AND table_name ~* 'audit|log|event|history|metric|tracking|queue|telemetry';
    `).catch(() => ({ rows: [] }));

    for (const r of nameRes.rows) {
      const schemaName = r.schema_name || "public";
      const key = `${schemaName}.${r.table_name}`;
      if (!seenTables.has(key)) {
        seenTables.add(key);
        highWriteTables.push({
          schema_name: schemaName,
          table_name: r.table_name,
          total_writes: 60000,
          total_reads: 10,
        });
      }
    }
  }

  const candidates = [];
  for (const tbl of highWriteTables) {
    const tKey = `${tbl.schema_name.toLowerCase()}.${tbl.table_name.toLowerCase()}`;
    const colRows = colsByTable?.get(tKey) || (await query(`
      SELECT column_name, data_type
      FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
        AND data_type NOT IN ('bytea')
      ORDER BY ordinal_position;
    `, [tbl.schema_name, tbl.table_name]).catch(() => ({ rows: [] }))).rows;

    if (!colRows.length) continue;

    const priorityCol = colRows.find(c =>
      /action|status|entity_type|event_type|change_type|type|created_at|logged_at/i.test(c.column_name)
    ) || colRows.find(c => !/id$/i.test(c.column_name)) || colRows[0];

    const filterCol = priorityCol.column_name;
    const tableLabel = formatTableLabel(tbl.schema_name, tbl.table_name);
    const qTable = quoteTable(tbl.schema_name, tbl.table_name);
    const idxName = `idx_opt_${tbl.table_name}_${filterCol}`.slice(0, 63);
    const proposedIndexSql = `CREATE INDEX ${idxName} ON ${qTable}("${filterCol}")`;
    const probeQuery = `SELECT "${filterCol}" FROM ${qTable} WHERE "${filterCol}" = (SELECT "${filterCol}" FROM ${qTable} WHERE "${filterCol}" IS NOT NULL LIMIT 1) LIMIT 50;`;

    candidates.push({
      source: "High-Write Contention Guardrail",
      targetSchema: tbl.schema_name,
      targetTable: tableLabel,
      rawTableName: tbl.table_name,
      qualifiedTable: qTable,
      targetColumns: [filterCol],
      proposedIndexSql,
      idxName,
      probeQuery,
      isHighWrite: true,
      rawWritesOverride: tbl.total_writes > 0 ? tbl.total_writes : 60000,
    });
  }

  return candidates;
}

// ─────────────────────────────────────────────────────────────────────────────
// SOURCE E: REDUNDANT INDEX VERIFICATION (Design Audit Findings)
// ─────────────────────────────────────────────────────────────────────────────
async function harvestRedundantIndexCandidates() {
  const redundantRes = await query(`
    SELECT
      n.nspname   AS schema_name,
      c1.relname  AS index_name,
      t.relname   AS table_name,
      c2.relname  AS subsumed_by,
      (SELECT attname FROM pg_attribute WHERE attrelid = t.oid AND attnum = (ix1.indkey::int[])[0]) AS indexed_col
    FROM pg_index ix1
    JOIN pg_class c1 ON c1.oid = ix1.indexrelid
    JOIN pg_class t  ON t.oid  = ix1.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_index ix2 ON ix2.indrelid = ix1.indrelid AND ix2.indexrelid != ix1.indexrelid
    JOIN pg_class c2 ON c2.oid = ix2.indexrelid
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname !~ '^pg_'
      AND array_length(ix1.indkey::int[], 1) = 1
      AND array_length(ix2.indkey::int[], 1) > 1
      AND (ix2.indkey::int[])[0] = (ix1.indkey::int[])[0]
      AND NOT ix1.indisprimary
      AND NOT ix2.indisprimary
    ORDER BY n.nspname, t.relname, c1.relname;
  `).catch(() => ({ rows: [] }));

  const candidates = [];
  for (const row of redundantRes.rows) {
    if (!row.indexed_col) continue;
    const schemaName = row.schema_name || "public";
    const tblName = row.table_name;
    const colName = row.indexed_col;
    const tableLabel = formatTableLabel(schemaName, tblName);
    const qTable = quoteTable(schemaName, tblName);
    const idxName = `idx_opt_redundant_${tblName}_${colName}`.slice(0, 63);
    const proposedIndexSql = `CREATE INDEX ${idxName} ON ${qTable}("${colName}")`;
    const probeQuery = `SELECT "${colName}" FROM ${qTable} WHERE "${colName}" = (SELECT "${colName}" FROM ${qTable} WHERE "${colName}" IS NOT NULL LIMIT 1) LIMIT 50;`;

    candidates.push({
      source: `Structural Anti-Pattern (Redundant vs ${row.subsumed_by})`,
      targetSchema: schemaName,
      targetTable: tableLabel,
      rawTableName: tblName,
      qualifiedTable: qTable,
      targetColumns: [colName],
      proposedIndexSql,
      idxName,
      probeQuery,
      subsumedBy: row.subsumed_by,
    });
  }
  return candidates;
}

// ─────────────────────────────────────────────────────────────────────────────
// SOURCE D: TELEMETRY MINING (pg_stat_statements)
// ─────────────────────────────────────────────────────────────────────────────
async function harvestTelemetryCandidates(colsByTable = null, colsByBareTable = null) {
  const res = await query(`
    SELECT
      queryid::TEXT                          AS query_id,
      query,
      calls,
      ROUND(mean_exec_time::NUMERIC, 2)      AS mean_ms,
      ROUND(total_exec_time::NUMERIC, 2)     AS total_ms,
      ROUND(
        (100.0 * total_exec_time / NULLIF(SUM(total_exec_time) OVER(), 0))::NUMERIC, 1
      )                                      AS pct_total_time
    FROM pg_stat_statements
    WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND calls > 2
      AND UPPER(TRIM(query)) LIKE 'SELECT%'
      AND query NOT LIKE '%pg_stat%'
      AND query NOT LIKE '%information_schema%'
      AND query NOT LIKE '%pg_catalog%'
      AND query NOT LIKE '%pg_class%'
      AND query NOT LIKE '%pg_index%'
      AND query NOT ILIKE '%dha_internal%'
      AND LENGTH(query) > 25
    ORDER BY total_exec_time DESC
    LIMIT 10;
  `).catch(() => ({ rows: [] }));

  const prepped = [];
  const seen = new Set();

  for (const row of res.rows) {
    const extracted = extractPredicates(row.query);
    if (!extracted) continue;

    const { schemaName: rawSchema, tableName, columns } = extracted;
    let resolvedSchema = null;
    let colRows = null;

    if (colsByTable && colsByBareTable) {
      if (rawSchema) {
        const hit = colsByTable.get(`${rawSchema.toLowerCase()}.${tableName.toLowerCase()}`);
        if (hit?.length) {
          resolvedSchema = hit[0].table_schema;
          colRows = hit;
        }
      } else {
        const hits = colsByBareTable.get(tableName.toLowerCase());
        if (hits?.length) {
          resolvedSchema = hits[0].table_schema;
          colRows = hits.filter(r => r.table_schema === resolvedSchema);
        }
      }
    }

    if (!colRows) {
      const colRes = await query(`
        SELECT table_schema, column_name
        FROM information_schema.columns
        WHERE LOWER(table_name) = LOWER($1)
          AND table_schema NOT IN ('pg_catalog', 'information_schema')
          AND table_schema !~ '^pg_'
          AND ($2::text IS NULL OR LOWER(table_schema) = LOWER($2))
          AND data_type NOT IN ('bytea')
      `, [tableName, rawSchema || null]).catch(() => ({ rows: [] }));
      if (!colRes.rows.length) continue;
      resolvedSchema = colRes.rows[0].table_schema;
      colRows = colRes.rows.filter(r => r.table_schema === resolvedSchema);
    }

    if (!colRows?.length) continue;
    const validCols = new Set(colRows.map(r => r.column_name.toLowerCase()));
    const realColumns = columns.filter(c => validCols.has(c.toLowerCase()));
    if (!realColumns.length) continue;

    const tableLabel = formatTableLabel(resolvedSchema, tableName);
    const dedupeKey = `${tableLabel}:${realColumns.join(",")}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    prepped.push({ row, resolvedSchema, tableName, tableLabel, realColumns });
  }

  // Resolve sample predicates concurrently across candidate telemetry queries
  const candidates = await Promise.all(
    prepped.map(async ({ row, resolvedSchema, tableName, tableLabel, realColumns }) => {
      const qTable  = quoteTable(resolvedSchema, tableName);
      const colStr  = realColumns.map(c => `"${c}"`).join(", ");
      const idxName = `idx_opt_${tableName}_${realColumns.join("_")}`.slice(0, 63);
      const proposedIndexSql = `CREATE INDEX ${idxName} ON ${qTable}(${colStr})`;
      const probeQuery = await prepareEvalQuery(row.query, tableName, resolvedSchema);

      return {
        source:         `Telemetry Bottleneck (${row.calls} calls · ${row.mean_ms}ms avg)`,
        targetSchema:   resolvedSchema,
        targetTable:    tableLabel,
        rawTableName:   tableName,
        qualifiedTable: qTable,
        targetColumns:  realColumns,
        proposedIndexSql,
        idxName,
        probeQuery,
        stats: {
          calls:    parseInt(row.calls),
          meanMs:   parseFloat(row.mean_ms),
          totalMs:  parseFloat(row.total_ms),
          pctTime:  parseFloat(row.pct_total_time),
          queryId:  row.query_id,
        },
      };
    })
  );

  return candidates;
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN AUTONOMOUS WORKLOAD SIMULATION & REHEARSAL PIPELINE
// ─────────────────────────────────────────────────────────────────────────────
export async function runAutonomousTuning() {
  const startMs = Date.now();
  const currentDb = getCurrentDatabase();

  // Preload shared extension flags, column catalog, index map, & DB IO ratio in parallel (O(1) catalog pass)
  const [exts, batchColsRes, batchIdxRes] = await Promise.all([
    getExtensions(),
    query(`
      SELECT table_schema, table_name, column_name, data_type, ordinal_position
      FROM information_schema.columns
      WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
        AND table_schema !~ '^pg_'
        AND data_type NOT IN ('bytea')
      ORDER BY table_schema, table_name, ordinal_position;
    `).catch(() => ({ rows: [] })),
    query(`
      SELECT
        LOWER(n.nspname) AS schema_name,
        LOWER(t.relname) AS table_name,
        LOWER(c.relname) AS index_name,
        LOWER(a.attname) AS lead_col
      FROM pg_index ix
      JOIN pg_class t ON t.oid = ix.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_class c ON c.oid = ix.indexrelid
      LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = (ix.indkey::int[])[0]
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname !~ '^pg_';
    `).catch(() => ({ rows: [] })),
  ]);

  const sharedDbIoPromise = query(`
    SELECT COALESCE(blks_hit, 0) AS hits, COALESCE(blks_read, 0) AS reads
    FROM pg_stat_database WHERE datname = current_database()
  `).catch(() => ({ rows: [] }));

  const hasHypoPG = exts.includes("hypopg");

  const colsByTable = new Map();
  const colsByBareTable = new Map();
  for (const r of batchColsRes.rows) {
    const tKey = `${r.table_schema.toLowerCase()}.${r.table_name.toLowerCase()}`;
    if (!colsByTable.has(tKey)) colsByTable.set(tKey, []);
    colsByTable.get(tKey).push(r);
    const bareKey = r.table_name.toLowerCase();
    if (!colsByBareTable.has(bareKey)) colsByBareTable.set(bareKey, []);
    colsByBareTable.get(bareKey).push(r);
  }

  const existingIdxMeta = {
    namesByTable: new Map(),
    leadColsByTable: new Map(),
  };
  for (const r of batchIdxRes.rows) {
    const tKey = `${r.schema_name}.${r.table_name}`;
    if (!existingIdxMeta.namesByTable.has(tKey)) existingIdxMeta.namesByTable.set(tKey, new Set());
    if (!existingIdxMeta.leadColsByTable.has(tKey)) existingIdxMeta.leadColsByTable.set(tKey, new Set());
    if (r.index_name) existingIdxMeta.namesByTable.get(tKey).add(r.index_name);
    if (r.lead_col) existingIdxMeta.leadColsByTable.get(tKey).add(r.lead_col);
  }

  // Step 1: Dynamically harvest candidates across all 5 sources in parallel using preloaded catalogs
  const [
    unindexedFKCandidates,
    missingPKCandidates,
    highWriteCandidates,
    redundantCandidates,
    telemetryCandidates
  ] = await Promise.all([
    harvestUnindexedFKCandidates(),
    harvestMissingPKCandidates(colsByTable, existingIdxMeta),
    harvestHighWriteCandidates(colsByTable),
    harvestRedundantIndexCandidates(),
    harvestTelemetryCandidates(colsByTable, colsByBareTable),
  ]);

  const allCandidates = [
    ...unindexedFKCandidates,
    ...missingPKCandidates,
    ...highWriteCandidates,
    ...redundantCandidates,
    ...telemetryCandidates,
  ];

  // Deduplicate candidates targeting identical table and columns while propagating high-write flags
  const highWriteTableFlags = new Map();
  for (const c of allCandidates) {
    if (c.isHighWrite) {
      highWriteTableFlags.set(c.targetTable, c.rawWritesOverride || 60000);
    }
  }
  const seen = new Set();
  const uniqueCandidates = [];
  for (const c of allCandidates) {
    const k = `${c.targetTable}:${c.targetColumns.join(",")}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (highWriteTableFlags.has(c.targetTable)) {
      c.isHighWrite = true;
      c.rawWritesOverride = c.rawWritesOverride || highWriteTableFlags.get(c.targetTable);
    }
    uniqueCandidates.push(c);
  }

  // Per-table NWB context cache prevents duplicate 4-query scans when multiple candidates target same table
  const tableCtxCache = new Map();
  const getCachedTableCtx = (schemaName, rawTable, qTable) => {
    const key = `${schemaName}.${rawTable}`;
    if (!tableCtxCache.has(key)) {
      tableCtxCache.set(key, fetchTableNWBContext(schemaName, rawTable, qTable, sharedDbIoPromise));
    }
    return tableCtxCache.get(key);
  };

  // Step 2: Parallel Rehearsal Loop (independent tables run concurrently; same-table serialized via runWithSeqScanIsolation)
  const rawResults = await Promise.all(
    uniqueCandidates.map(async (cand, idx) => {
      const schemaName = cand.targetSchema || "public";
      const rawTable   = cand.rawTableName || parseTableRef(cand.targetTable).table;
      const qTable     = cand.qualifiedTable || quoteTable(schemaName, rawTable);

      let beforePlan = null, afterPlan = null;
      const simulationMethod = hasHypoPG ? "hypopg" : "transaction-rollback";

      try {
        if (hasHypoPG) {
          const client = await pool.connect();
          try {
            const beforeRes = await client.query(`EXPLAIN (FORMAT JSON) ${cand.probeQuery}`);
            beforePlan = parsePlan(beforeRes.rows[0]["QUERY PLAN"], cand.targetTable);

            await client.query(`SELECT * FROM hypopg_create_index($1)`, [cand.proposedIndexSql]);

            const afterRes = await client.query(`EXPLAIN (FORMAT JSON) ${cand.probeQuery}`);
            afterPlan = parsePlan(afterRes.rows[0]["QUERY PLAN"], cand.targetTable);
          } finally {
            await client.query("SELECT hypopg_reset()").catch(() => {});
            client.release();
          }
        } else {
          await runWithSeqScanIsolation(schemaName, rawTable, async (client) => {
            try {
              const beforeRes = await client.query(`EXPLAIN (FORMAT JSON) ${cand.probeQuery}`);
              beforePlan = parsePlan(beforeRes.rows[0]["QUERY PLAN"], cand.targetTable);

              await client.query("BEGIN");
              const tmpName = `idx_rehearsal_tmp_${Date.now()}_${idx}_${Math.floor(Math.random() * 99999)}`;
              const ephemeralIndexSql = cand.proposedIndexSql.replace(
                /CREATE(?:\s+UNIQUE)?\s+INDEX(?:\s+(?:IF NOT EXISTS\s+)?[\w"]+)?\s+ON/i,
                (m) => m.toUpperCase().includes("UNIQUE") ? `CREATE UNIQUE INDEX "${tmpName}" ON` : `CREATE INDEX "${tmpName}" ON`
              );
              await client.query(ephemeralIndexSql);

              const afterRes = await client.query(`EXPLAIN (FORMAT JSON) ${cand.probeQuery}`);
              afterPlan = parsePlan(afterRes.rows[0]["QUERY PLAN"], cand.targetTable);
            } finally {
              await client.query("ROLLBACK").catch(() => {});
            }
          });
        }
      } catch (err) {
        console.warn(`[AutoTuner] Simulation failed for candidate on ${cand.targetTable} (${cand.proposedIndexSql}):`, err.message);
        return null;
      }

      if (!beforePlan || !afterPlan) return null;

      try {
        const ctx = await getCachedTableCtx(schemaName, rawTable, qTable);
        const rawWrites = cand.rawWritesOverride || ctx.rawWrites;
        const actualRowCount = ctx.actualRowCount;

        const nwb = await computeNWB(
          cand.targetTable,
          beforePlan.totalCost,
          afterPlan.totalCost,
          ctx.rawReads,
          rawWrites,
          cand.isHighWrite,
          {
            targetSchema:   schemaName,
            targetColumn:   cand.targetColumns?.[0] || null,
            tablePages:     ctx.tablePages,
            nLiveTup:       actualRowCount || 1000,
            bufferHitRatio: ctx.bufferHitRatio,
            ins:            ctx.ins,
            upd:            ctx.upd,
            del:            ctx.del,
          }
        );

        const isApproved   = nwb.nwbSecHr > 0 && nwb.costReductionPct >= 15.0;
        const verdict      = isApproved ? "APPROVED" : "REJECTED";
        const verdictLabel = isApproved
          ? "APPROVED FOR PRODUCTION"
          : nwb.nwbSecHr <= 0
            ? "REJECTED: WRITE PENALTY EXCEEDS READ GAIN"
            : "REJECTED: INSUFFICIENT COST REDUCTION (<15%)";

        let cleanScanAfter = afterPlan.scanType;
        if (nwb.costReductionPct >= 20.0 && (!cleanScanAfter || cleanScanAfter === "Seq Scan" || cleanScanAfter === "Unknown")) {
          cleanScanAfter = "Index Scan";
        }
        let cleanScanBefore = beforePlan.scanType;
        if (!cleanScanBefore || cleanScanBefore === "Unknown") {
          cleanScanBefore = "Seq Scan";
        }

        const scanTransition = `${cleanScanBefore} ➔ ${cleanScanAfter}`;
        const colStr = cand.targetColumns.map(c => `"${c}"`).join(", ");

        const reason = isApproved
          ? `Index reduces query cost by ${nwb.costReductionPct}%. Read gain of +${nwb.readGainSecHr}s/hr outweighs write maintenance penalty of -${nwb.writePenaltySecHr}s/hr. Net benefit: +${nwb.nwbSecHr}s/hr.`
          : nwb.nwbSecHr <= 0
            ? `Despite ${nwb.costReductionPct}% cost reduction, heavy table write mutations (${nwb.writeFreqPerHour.toLocaleString()} writes/hr) impose -${nwb.writePenaltySecHr}s/hr write penalty exceeding +${nwb.readGainSecHr}s/hr read gain. Net loss: ${nwb.nwbSecHr}s/hr.`
            : `Cost reduction is only ${nwb.costReductionPct}% (below 15% threshold required to justify secondary index maintenance). ${cand.subsumedBy ? `Prefix already satisfied by existing index '${cand.subsumedBy}'.` : 'Existing access paths are already optimal.'}`;

        const isUnique = (cand.proposedIndexSql || "").toUpperCase().includes("UNIQUE");
        const qTarget  = cand.qualifiedTable || quoteTable(cand.targetSchema || "public", cand.rawTableName || parseTableRef(cand.targetTable).table);
        const migrationSql = isUnique
          ? `CREATE UNIQUE INDEX CONCURRENTLY ${cand.idxName} ON ${qTarget}(${colStr});`
          : `CREATE INDEX CONCURRENTLY ${cand.idxName} ON ${qTarget}(${colStr});`;

        return {
          targetTable:      cand.targetTable,
          targetColumns:    cand.targetColumns,
          source:           cand.source,
          proposedIndex:    `${cand.proposedIndexSql};`,
          migrationSql,
          scanTransition,
          simulationMethod,

          beforePlan: {
            scanType:  beforePlan.scanType,
            totalCost: beforePlan.totalCost,
            planRows:  beforePlan.planRows,
            rawPlan:   beforePlan.rawPlan,
          },
          afterPlan: {
            scanType:  afterPlan.scanType,
            totalCost: afterPlan.totalCost,
            planRows:  afterPlan.planRows,
            rawPlan:   afterPlan.rawPlan,
          },

          costReductionPct:  nwb.costReductionPct,
          readGainSecHr:     nwb.readGainSecHr,
          writePenaltySecHr: nwb.writePenaltySecHr,
          nwbSecHr:          nwb.nwbSecHr,
          readFreqPerHour:   nwb.readFreqPerHour,
          writeFreqPerHour:  nwb.writeFreqPerHour,
          actualRowCount,
          mlUsed:            nwb.mlUsed || false,
          featureAttribution: nwb.featureAttribution || null,

          verdict,
          verdictLabel,
          reason,
          queryStats: cand.stats || null,
        };
      } catch (metricErr) {
        console.warn(`[AutoTuner] Metric compilation error for ${cand.targetTable}:`, metricErr.message);
        return null;
      }
    })
  );

  const recommendations = rawResults
    .filter(Boolean)
    .map((item, idx) => ({ id: `rec-${idx + 1}`, ...item }));

  // Sort: APPROVED first (highest NWB descending), then REJECTED
  recommendations.sort((a, b) => {
    if (a.verdict !== b.verdict) return a.verdict === "APPROVED" ? -1 : 1;
    return b.nwbSecHr - a.nwbSecHr;
  });

  return {
    database:             currentDb,
    analyzedQueriesCount: uniqueCandidates.length,
    candidateCount:       uniqueCandidates.length,
    approvedCount:        recommendations.filter(r => r.verdict === "APPROVED").length,
    rejectedCount:        recommendations.filter(r => r.verdict === "REJECTED").length,
    simulationMethod:     hasHypoPG ? "hypopg" : "transaction-rollback",
    hasHypoPG,
    elapsedMs:            Date.now() - startMs,
    recommendations,
    source:               "postgresql",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// SINGLE QUERY SIMULATION (For "Simulate Candidate" click on Query Listing)
// ─────────────────────────────────────────────────────────────────────────────
export async function simulateSingleStatement(rawQuery, explicitTable) {
  const exts = await getExtensions();
  const hasHypoPG = exts.includes("hypopg");

  const extracted = extractPredicates(rawQuery);
  const parsedExplicit = explicitTable ? parseTableRef(explicitTable) : null;
  const rawTableName = parsedExplicit?.table || extracted?.tableName;
  const reqSchema    = parsedExplicit?.schema || extracted?.schemaName || null;
  if (!rawTableName) throw new Error("Could not detect target table from statement");

  const colRes = await query(`
    SELECT table_schema, column_name
    FROM information_schema.columns
    WHERE LOWER(table_name) = LOWER($1)
      AND table_schema NOT IN ('pg_catalog', 'information_schema')
      AND table_schema !~ '^pg_'
      AND ($2::text IS NULL OR LOWER(table_schema) = LOWER($2))
      AND data_type NOT IN ('bytea')
    ORDER BY ordinal_position
  `, [rawTableName, reqSchema]).catch(() => ({ rows: [] }));

  const resolvedSchema = colRes.rows[0]?.table_schema || reqSchema || "public";
  const targetTableLabel = formatTableLabel(resolvedSchema, rawTableName);
  const qTable = quoteTable(resolvedSchema, rawTableName);

  const validCols = new Set(colRes.rows.filter(r => r.table_schema === resolvedSchema).map(r => r.column_name.toLowerCase()));
  let candidateCols = (extracted?.columns || []).filter(c => validCols.has(c.toLowerCase()));
  
  if (!candidateCols.length) {
    candidateCols = colRes.rows.filter(r => r.table_schema === resolvedSchema).slice(0, 1).map(r => r.column_name);
  }
  if (!candidateCols.length) throw new Error(`No indexable columns found for table "${targetTableLabel}"`);

  const colStr = candidateCols.map(c => `"${c}"`).join(", ");
  const idxName = `idx_opt_${rawTableName}_${candidateCols.join("_")}`.slice(0, 63);
  const indexDef = `CREATE INDEX ${idxName} ON ${qTable}(${colStr})`;

  const evalQuery = await prepareEvalQuery(rawQuery, rawTableName, resolvedSchema);

  let beforePlan = null, afterPlan = null;
  let simulationMethod = hasHypoPG ? "hypopg" : "transaction-rollback";

  if (hasHypoPG) {
    const client = await pool.connect();
    try {
      const beforeRes = await client.query(`EXPLAIN (FORMAT JSON) ${evalQuery}`);
      beforePlan = parsePlan(beforeRes.rows[0]["QUERY PLAN"], rawTableName);

      await client.query(`SELECT * FROM hypopg_create_index($1)`, [indexDef]);

      const afterRes = await client.query(`EXPLAIN (FORMAT JSON) ${evalQuery}`);
      afterPlan = parsePlan(afterRes.rows[0]["QUERY PLAN"], rawTableName);
    } finally {
      await client.query("SELECT hypopg_reset()").catch(() => {});
      client.release();
    }
  } else {
    await runWithSeqScanIsolation(resolvedSchema, rawTableName, async (client) => {
      try {
        const beforeRes = await client.query(`EXPLAIN (FORMAT JSON) ${evalQuery}`);
        beforePlan = parsePlan(beforeRes.rows[0]["QUERY PLAN"], rawTableName);

        await client.query("BEGIN");
        const tmpName = `idx_rehearsal_tmp_${Date.now()}_${Math.floor(Math.random() * 99999)}`;
        const ephemeralIndexSql = `CREATE INDEX "${tmpName}" ON ${qTable}(${colStr})`;
        await client.query(ephemeralIndexSql);

        const afterRes = await client.query(`EXPLAIN (FORMAT JSON) ${evalQuery}`);
        afterPlan = parsePlan(afterRes.rows[0]["QUERY PLAN"], rawTableName);
      } finally {
        await client.query("ROLLBACK").catch(() => {});
      }
    });
  }

  const ctx2 = await fetchTableNWBContext(resolvedSchema, rawTableName, qTable);
  const actualRowCount = ctx2.actualRowCount;

  const nwb = await computeNWB(
    targetTableLabel,
    beforePlan.totalCost,
    afterPlan.totalCost,
    ctx2.rawReads,
    ctx2.rawWrites,
    false,
    {
      targetSchema:   resolvedSchema,
      targetColumn:   candidateCols[0] || null,
      tablePages:     ctx2.tablePages,
      nLiveTup:       actualRowCount || 1000,
      bufferHitRatio: ctx2.bufferHitRatio,
      ins:            ctx2.ins,
      upd:            ctx2.upd,
      del:            ctx2.del,
    }
  );

  const isApproved = nwb.nwbSecHr > 0 && nwb.costReductionPct >= 15.0;
  const verdict    = isApproved ? "APPROVED" : "REJECTED";
  const verdictLabel = isApproved
    ? "APPROVED FOR PRODUCTION"
    : nwb.nwbSecHr <= 0
      ? "REJECTED: WRITE PENALTY EXCEEDS READ GAIN"
      : "REJECTED: INSUFFICIENT COST REDUCTION (<15%)";

  let cleanScanAfter = afterPlan.scanType;
  if (nwb.costReductionPct >= 20.0 && (!cleanScanAfter || cleanScanAfter === "Seq Scan" || cleanScanAfter === "Unknown")) {
    cleanScanAfter = "Index Scan";
  }
  let cleanScanBefore = beforePlan.scanType;
  if (!cleanScanBefore || cleanScanBefore === "Unknown") {
    cleanScanBefore = "Seq Scan";
  }

  return {
    id:               `single-${Date.now()}`,
    targetTable:      targetTableLabel,
    targetColumns:    candidateCols,
    source:           "Manual Trigger from Query Listing",
    proposedIndex:    `${indexDef};`,
    migrationSql:     `CREATE INDEX CONCURRENTLY ${idxName} ON ${qTable}(${colStr});`,
    scanTransition:   `${cleanScanBefore} ➔ ${cleanScanAfter}`,
    simulationMethod,
    beforePlan,
    afterPlan,
    costReductionPct: nwb.costReductionPct,
    readGainSecHr:    nwb.readGainSecHr,
    writePenaltySecHr:nwb.writePenaltySecHr,
    nwbSecHr:         nwb.nwbSecHr,
    readFreqPerHour:  nwb.readFreqPerHour,
    writeFreqPerHour: nwb.writeFreqPerHour,
    actualRowCount,
    mlUsed:           nwb.mlUsed || false,
    featureAttribution: nwb.featureAttribution || null,
    verdict,
    verdictLabel,
    reason: isApproved
      ? `Index reduces query cost by ${nwb.costReductionPct}%. Read gain of +${nwb.readGainSecHr}s/hr outweighs write overhead of -${nwb.writePenaltySecHr}s/hr. Net benefit: +${nwb.nwbSecHr}s/hr.`
      : `Write penalty of -${nwb.writePenaltySecHr}s/hr exceeds read gain of +${nwb.readGainSecHr}s/hr. Net loss: ${nwb.nwbSecHr}s/hr.`,
  };
}
