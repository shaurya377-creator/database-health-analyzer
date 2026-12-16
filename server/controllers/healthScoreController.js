import {
  query,
  getExtensions,
  getCurrentDatabase,
  formatTableLabel,
  formatErrorMessage,
  getRehearsalSeqScanOffset,
  runWithStatReaderLock,
} from "../db.js";

/**
 * Module 3: Composite Health Score & Dynamic Workload Telemetry Engine
 * Computes a normalized 0–100 health score aggregated from four 25-point component readings:
 *   1. Index Efficiency (0–25 pts)
 *   2. Table Bloat Health (0–25 pts)
 *   3. Absent Keys Health (0–25 pts)
 *   4. Slow Query Health (0–25 pts)
 *
 * 100% dynamic, schema-agnostic, and fast (<50ms) using PostgreSQL catalogs.
 */
export async function collectHealthTelemetry() {
    const exts = await getExtensions();
    const currentDb = getCurrentDatabase() || "postgres";

    // Atomically snapshot pg_stat_user_tables + rehearsal seq_scan offsets under reader lock
    const { tableCountsRes, tableActivityRes } = await runWithStatReaderLock(currentDb, async () => {
      const [tcRes, taRes] = await Promise.all([
        query(`
          SELECT
            n.nspname AS schema_name,
            c.relname AS table_name,
            GREATEST(COALESCE(s.n_live_tup, 0), GREATEST(c.reltuples::bigint, 0)) AS row_count,
            COALESCE(s.seq_scan, 0) AS seq_scan,
            COALESCE(s.idx_scan, 0) AS idx_scan,
            COALESCE(s.seq_tup_read, 0) AS seq_tup_read,
            COALESCE(s.idx_tup_fetch, 0) AS idx_tup_fetch,
            EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid) AS has_index,
            EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conrelid = c.oid AND con.contype = 'p') AS has_pk
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
          WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
            AND n.nspname !~ '^pg_'
            AND c.relkind = 'r'
          ORDER BY n.nspname, c.relname;
        `).catch(() => ({ rows: [] })),
        query(`
          SELECT
            s.schemaname AS schema_name,
            s.relname AS table_name,
            COALESCE(s.seq_tup_read, 0) + COALESCE(s.idx_tup_fetch, 0) + COALESCE(s.seq_scan, 0) + COALESCE(s.idx_scan, 0) AS total_reads,
            COALESCE(s.n_tup_ins, 0) + COALESCE(s.n_tup_upd, 0) + COALESCE(s.n_tup_del, 0) AS total_writes,
            COALESCE(s.seq_tup_read, 0) + COALESCE(s.idx_tup_fetch, 0) AS read_tuples,
            COALESCE(s.n_tup_ins, 0) + COALESCE(s.n_tup_upd, 0) + COALESCE(s.n_tup_del, 0) AS write_mutations,
            GREATEST(COALESCE(s.n_live_tup, 0), GREATEST(COALESCE(c.reltuples::bigint, 0), 0)) AS live_rows,
            COALESCE(s.n_dead_tup, 0) AS dead_tuples,
            COALESCE(s.seq_scan, 0)   AS seq_scans,
            COALESCE(s.idx_scan, 0)   AS idx_scans,
            CASE
              WHEN (COALESCE(s.n_live_tup, 0) + COALESCE(s.n_dead_tup, 0)) > 0
              THEN ROUND(100.0 * COALESCE(s.n_dead_tup, 0) / (COALESCE(s.n_live_tup, 0) + COALESCE(s.n_dead_tup, 0)), 1)
              ELSE 0
            END AS dead_ratio
          FROM pg_stat_user_tables s
          LEFT JOIN pg_class c ON c.oid = s.relid
          WHERE s.schemaname NOT IN ('pg_catalog', 'information_schema')
            AND s.schemaname !~ '^pg_'
          ORDER BY (COALESCE(s.seq_tup_read, 0) + COALESCE(s.idx_tup_fetch, 0) + COALESCE(s.n_tup_ins, 0) + COALESCE(s.n_tup_upd, 0) + COALESCE(s.n_tup_del, 0) + GREATEST(COALESCE(s.n_live_tup, 0), GREATEST(COALESCE(c.reltuples::bigint, 0), 0))) DESC;
        `).catch(() => ({ rows: [] })),
      ]);

      for (const r of tcRes.rows) {
        r._seqOffset = getRehearsalSeqScanOffset(currentDb, r.schema_name, r.table_name);
      }
      for (const r of taRes.rows) {
        r._seqOffset = getRehearsalSeqScanOffset(currentDb, r.schema_name, r.table_name);
      }
      return { tableCountsRes: tcRes, tableActivityRes: taRes };
    });

    // ── Execute remaining independent catalog queries concurrently via Promise.all ──
    const [
      dbSizeRes,
      bloatRes,
      missingPKRes,
      unindexedFKRes,
      slowQRes,
      cacheRes,
    ] = await Promise.all([
      // 1. Database Size
      query(`
        SELECT pg_size_pretty(pg_database_size(current_database())) AS size_pretty,
               pg_database_size(current_database()) AS size_bytes
      `).catch(() => ({ rows: [{ size_pretty: "Unknown", size_bytes: 0 }] })),

      // 3. Dead tuple bloat check
      query(`
        SELECT
          schemaname AS schema_name,
          relname,
          COALESCE(n_dead_tup, 0) AS dead_tup,
          COALESCE(n_live_tup, 0) AS live_tup,
          (COALESCE(n_dead_tup, 0)::numeric / NULLIF(COALESCE(n_live_tup, 0) + COALESCE(n_dead_tup, 0), 0)) AS dead_ratio
        FROM pg_stat_user_tables
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
          AND schemaname !~ '^pg_'
          AND COALESCE(n_dead_tup, 0) > 100;
      `).catch(() => ({ rows: [] })),

      // 4. Missing primary key count via direct catalog introspection (pg_class & pg_constraint)
      query(`
        SELECT COUNT(*) AS missing_pk
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND n.nspname !~ '^pg_'
          AND c.relkind = 'r'
          AND NOT EXISTS (
            SELECT 1 FROM pg_constraint con
            WHERE con.conrelid = c.oid AND con.contype = 'p'
          );
      `).catch(() => ({ rows: [{ missing_pk: 0 }] })),

      // 5. Unindexed foreign keys count
      query(`
        SELECT COUNT(*) AS unindexed_fk
        FROM pg_constraint con
        JOIN pg_class rel ON rel.oid = con.conrelid
        JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
        WHERE con.contype = 'f'
          AND nsp.nspname NOT IN ('pg_catalog', 'information_schema')
          AND nsp.nspname !~ '^pg_'
          AND NOT EXISTS (
            SELECT 1 FROM pg_index idx
            WHERE idx.indrelid = con.conrelid
              AND (idx.indkey::int[])[0] = con.conkey[1]
          );
      `).catch(() => ({ rows: [{ unindexed_fk: 0 }] })),

      // 6. Slow queries from pg_stat_statements (evaluated solely on application DML workloads)
      (exts.includes("pg_stat_statements")
        ? query(`
            SELECT
              COUNT(*) AS total_queries,
              COUNT(*) FILTER (WHERE mean_exec_time > 100.0) AS slow_queries
            FROM pg_stat_statements
            WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
              AND query NOT ILIKE '%pg_stat%'
              AND query NOT ILIKE '%hypopg%'
              AND query NOT ILIKE '%information_schema%'
              AND query NOT ILIKE '%pg_catalog%'
              AND query NOT ILIKE '%pg_class%'
              AND query NOT ILIKE '%idx_rehearsal_tmp%'
              AND query NOT ILIKE '%dha_internal%'
              AND query NOT ILIKE '%pg_database%'
              AND query NOT ILIKE '%EXPLAIN%'
              AND UPPER(TRIM(query)) ~ '^(SELECT|INSERT|UPDATE|DELETE)\\y';
          `)
        : Promise.resolve({ rows: [{ total_queries: 0, slow_queries: 0 }] })
      ).catch(() => ({ rows: [{ total_queries: 0, slow_queries: 0 }] })),

      // 7. Shared buffer cache hit ratio
      query(`
        SELECT
          ROUND(
            100.0 * SUM(blks_hit) / NULLIF(SUM(blks_hit) + SUM(blks_read), 0),
            1
          ) AS cache_hit_pct
        FROM pg_stat_database
        WHERE datname = current_database();
      `).catch(() => ({ rows: [{ cache_hit_pct: 95.0 }] })),
    ]);

    // ── 1. Parse Database Size & Table Row Counts ─────────────────────────────
    const databaseSize = dbSizeRes.rows[0]?.size_pretty || "Unknown";

    const tableCounts = {};
    let totalRows = 0;
    let indexedRows = 0;
    let totalLargeSeqScans = 0;
    let totalLargeIdxScans = 0;
    let unindexedTableScans = 0;
    let unindexedLargeTableCount = 0;
    let totalTablesCount = 0;
    let indexedTablesCount = 0;

    for (const r of tableCountsRes.rows) {
      const c = parseInt(r.row_count || 0);
      const rawSeq = parseInt(r.seq_scan || 0);
      const seqOffset = r._seqOffset ?? getRehearsalSeqScanOffset(currentDb, r.schema_name, r.table_name);
      const seq = Math.max(0, rawSeq - seqOffset);
      const idx = parseInt(r.idx_scan || 0);
      const hasIndex = Boolean(r.has_index);
      const tableLabel = formatTableLabel(r.schema_name, r.table_name);

      tableCounts[tableLabel] = c;
      totalRows += c;
      totalTablesCount++;

      if (hasIndex) {
        indexedTablesCount++;
        indexedRows += c;
      }

      if (c >= 500) {
        totalLargeSeqScans += seq;
        totalLargeIdxScans += idx;
        if (!hasIndex) {
          unindexedLargeTableCount++;
          unindexedTableScans += seq;
        }
      }
    }
    const scannedTables = Object.keys(tableCounts).length;

    // ── 2. Component 1: Index Scan Efficiency (0–25 pts) ──────────────────────
    let indexEfficiency = 25.0;
    if (scannedTables > 0) {
      const coverageRatio = totalRows > 0 ? (indexedRows / totalRows) : (indexedTablesCount / scannedTables);
      const totalLargeScans = totalLargeSeqScans + totalLargeIdxScans;

      // Dimension A: Structural Index Coverage (0–15.0 pts)
      // Deducts 6.0 pts per large table (>=500 rows) that completely lacks index coverage
      let coverageScore = Math.max(0, 15.0 * coverageRatio - (unindexedLargeTableCount * 6.0));

      // Dimension B: Operational Scan Utilization (0–10.0 pts)
      let operationalScore = 10.0;
      if (unindexedLargeTableCount > 0) {
        // Unindexed large tables are forced into full sequential scans
        const forcedSeqRatio = totalLargeScans > 0 ? (unindexedTableScans / totalLargeScans) : 0.5;
        operationalScore = Math.max(0, 10.0 * (1.0 - forcedSeqRatio) * Math.max(0.2, 1.0 - unindexedLargeTableCount * 0.35));
      } else {
        // All large tables have indexes. On low traffic (<50 scans, e.g. warmup/probes),
        // sequential scans from table-wide counts are normal; above 50 scans, grade smoothly without cliffs.
        if (totalLargeScans >= 50 && totalLargeIdxScans > 0) {
          const operationalRatio = totalLargeIdxScans / totalLargeScans;
          operationalScore = Math.min(10.0, Math.max(6.0, 6.0 + 4.0 * Math.min(1.0, operationalRatio / 0.5)));
        } else {
          operationalScore = 10.0;
        }
      }

      indexEfficiency = Math.max(0, Math.min(25.0, Math.round((coverageScore + operationalScore) * 10) / 10));
    }

    // ── 3. Component 2: Table Bloat Health (0–25 pts) ─────────────────────────
    let bloatDeduction = 0;
    let bloatedTableCount = 0;
    for (const row of bloatRes.rows) {
      const ratio = parseFloat(row.dead_ratio || 0);
      if (ratio > 0.50) {
        bloatDeduction += 10;
        bloatedTableCount++;
      } else if (ratio > 0.20) {
        bloatDeduction += 5;
        bloatedTableCount++;
      }
    }
    const tableBloatHealth = Math.max(0, Math.min(25, 25 - bloatDeduction));

    // ── 4. Component 3: Absent Keys Health (0–25 pts) ─────────────────────────
    const missingPKCount = parseInt(missingPKRes.rows[0]?.missing_pk || 0);
    const unindexedFKCount = parseInt(unindexedFKRes.rows[0]?.unindexed_fk || 0);
    const absentKeyDeduction = (missingPKCount * 10) + (unindexedFKCount * 5);
    const absentKeysHealth = Math.max(0, Math.min(25, 25 - absentKeyDeduction));

    // ── 5. Component 4: Slow Query Health (0–25 pts) ──────────────────────────
    const analyzedQueriesCount = parseInt(slowQRes.rows[0]?.total_queries || 0);
    const slowQueryCount = parseInt(slowQRes.rows[0]?.slow_queries || 0);
    const slowQueryDeduction = slowQueryCount * 5;
    const slowQueryHealth = Math.max(0, Math.min(25, 25 - slowQueryDeduction));

    // ── 6. Composite Health Score (0–100) ─────────────────────────────────────
    const healthScore = Math.round(
      indexEfficiency + tableBloatHealth + absentKeysHealth + slowQueryHealth
    );

    // ── 7. Cache Hit Ratio ────────────────────────────────────────────────────
    const cacheHitPct = parseFloat(cacheRes.rows[0]?.cache_hit_pct || 96.0);

    // ── 8. Dynamic Workload Metrics & Per-Table Activity ──────────────────────
    let rawReads = 0;
    let rawWrites = 0;
    const tableActivity = [];

    for (const row of tableActivityRes.rows) {
      const seqOffset = row._seqOffset ?? getRehearsalSeqScanOffset(currentDb, row.schema_name, row.table_name);
      const cleanSeq  = Math.max(0, parseInt(row.seq_scans || 0) - seqOffset);
      const rReads    = Math.max(0, parseInt(row.total_reads || 0) - seqOffset);
      const rWrites   = parseInt(row.total_writes || 0);
      const rLive     = parseInt(row.live_rows || 0);
      const rDead     = parseInt(row.dead_tuples || 0);
      const rDeadRatio = parseFloat(row.dead_ratio || 0);

      rawReads  += rReads;
      rawWrites += rWrites;

      tableActivity.push({
        tableName:      formatTableLabel(row.schema_name, row.table_name),
        readTuples:     rReads,
        writeMutations: rWrites,
        liveRows:       rLive,
        deadTuples:     rDead,
        deadRatio:      rDeadRatio,
        seqScans:       cleanSeq,
        idxScans:       parseInt(row.idx_scans || 0),
      });
    }

    const totalOps = rawReads + rawWrites;
    let readPct = 70;
    let writePct = 30;

    if (totalOps > 0) {
      readPct = Math.max(5, Math.min(95, Math.round((rawReads / totalOps) * 100)));
      writePct = 100 - readPct;
    }

    // Identify Table with highest write activity or dead tuple overhead
    let topWriteTable = null;
    if (tableActivity.length > 0) {
      const sortedByWrite = [...tableActivity].sort((a, b) => {
        if (b.writeMutations !== a.writeMutations) return b.writeMutations - a.writeMutations;
        return b.deadRatio - a.deadRatio;
      });
      topWriteTable = sortedByWrite[0];
    }

    const criticalCount = missingPKCount;
    const warningCount  = unindexedFKCount + bloatedTableCount;

    return {
      healthScore,
      database: currentDb,
      databaseSize,
      subScores: {
        indexEfficiency,
        tableBloatHealth,
        absentKeysHealth,
        slowQueryHealth,
      },
      scannedTables,
      totalRows,
      cacheHitPct,
      analyzedQueries:    analyzedQueriesCount,
      slowQueryCount,
      criticalCount,
      warningCount,
      alerts:             criticalCount + warningCount,
      workload: {
        reads:      readPct,
        writes:     writePct,
        rawReads:   rawReads,
        rawWrites:  rawWrites,
        totalOps:   totalOps,
      },
      tableActivity:      tableActivity.slice(0, 10),
      topWriteTable,
      rowCounts:          { ...tableCounts, total: totalRows },
      extensions:         exts,
      source:             "postgresql",
    };
}

export async function getHealth(req, res) {
  try {
    const data = await collectHealthTelemetry();
    res.json(data);
  } catch (err) {
    console.error("[healthScoreController]", err);
    res.status(500).json({ error: formatErrorMessage(err) });
  }
}
