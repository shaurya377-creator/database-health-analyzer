import { query, getExtensions, formatTableLabel, parseTableRef, quoteTable, formatErrorMessage } from "../db.js";

/**
 * Query Controller — pg_stat_statements telemetry reader
 * Dynamic for any connected database and all user schemas (scoped to dbid = current_database())
 * Strictly filters out system/catalog noise and guarantees intact SQL strings.
 */
export async function collectSlowQueries(limit = 25) {
    const exts = await getExtensions();
    let rows = [];

    // 1. Fetch valid user tables & live/estimated row counts in ONE single catalog query (eliminates N+1)
    const tblRes = await query(`
      SELECT
        n.nspname AS schemaname,
        c.relname AS tablename,
        GREATEST(COALESCE(s.n_live_tup, 0), GREATEST(c.reltuples::bigint, 0)) AS real_row_count
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname !~ '^pg_'
        AND c.relkind = 'r';
    `).catch(() => ({ rows: [] }));

    // Map "schema.table" -> { schema, table, label, realRowCount } and fallback "table" -> first match
    const qualifiedMap = new Map();
    const bareMap = new Map();
    for (const r of tblRes.rows) {
      const schema = r.schemaname;
      const table = r.tablename;
      const entry = {
        schema,
        table,
        label: formatTableLabel(schema, table),
        realRowCount: parseInt(r.real_row_count || 0, 10),
      };
      qualifiedMap.set(`${schema.toLowerCase()}.${table.toLowerCase()}`, entry);
      if (!bareMap.has(table.toLowerCase())) {
        bareMap.set(table.toLowerCase(), entry);
      }
    }
    // Precompile word-boundary table matchers once (O(T)) outside the O(Q) loop
    const bareMatchers = [...bareMap.entries()].map(([tblKey, entry]) => ({
      regex: new RegExp(`\\b${tblKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i"),
      entry,
    }));

    if (exts.includes("pg_stat_statements")) {
      // NOTE: Plain standard regex '\s+' without E'' escape syntax to prevent PostgreSQL
      // from stripping the literal letter 's' from SQL identifiers!
      const result = await query(`
        SELECT
          queryid::TEXT                               AS id,
          REGEXP_REPLACE(
            REGEXP_REPLACE(query, '\\s+', ' ', 'g'),
            '(LIMIT|OFFSET)\\s+\\$?\\d+', '\\1 ?', 'gi'
          )                                           AS query,
          calls,
          ROUND(total_exec_time::NUMERIC, 2)          AS "totalTime",
          ROUND(mean_exec_time::NUMERIC, 4)           AS "meanTime",
          ROUND(stddev_exec_time::NUMERIC, 4)         AS stddev,
          rows                                        AS total_rows,
          shared_blks_hit + shared_blks_read          AS total_blocks,
          CASE
            WHEN shared_blks_hit + shared_blks_read > 0
            THEN ROUND(100.0 * shared_blks_hit / (shared_blks_hit + shared_blks_read), 1)
            ELSE NULL
          END                                         AS cache_hit_pct,
          CASE
            WHEN UPPER(TRIM(query)) LIKE 'SELECT%' THEN 'SELECT'
            WHEN UPPER(TRIM(query)) LIKE 'INSERT%' THEN 'INSERT'
            WHEN UPPER(TRIM(query)) LIKE 'UPDATE%' THEN 'UPDATE'
            WHEN UPPER(TRIM(query)) LIKE 'DELETE%' THEN 'DELETE'
            ELSE 'OTHER'
          END                                         AS "queryType",
          CASE
            WHEN mean_exec_time > 100.0 THEN 'critical'
            WHEN mean_exec_time > 10.0  THEN 'warning'
            ELSE 'healthy'
          END                                         AS severity
        FROM pg_stat_statements
        WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND calls > 0
          -- Strictly filter out catalog, diagnostic, and extension statements
          AND query NOT ILIKE '%pg_stat%'
          AND query NOT ILIKE '%hypopg%'
          AND query NOT ILIKE '%information_schema%'
          AND query NOT ILIKE '%pg_catalog%'
          AND query NOT ILIKE '%pg_class%'
          AND query NOT ILIKE '%pg_index%'
          AND query NOT ILIKE '%pg_constraint%'
          AND query NOT ILIKE '%pg_attribute%'
          AND query NOT ILIKE '%pg_type%'
          AND query NOT ILIKE '%pg_namespace%'
          AND query NOT ILIKE '%pg_database%'
          AND query NOT ILIKE '%pg_tables%'
          AND query NOT ILIKE '%pg_extension%'
          AND query NOT ILIKE '%current_database%'
          AND query NOT ILIKE '%current_schema%'
          AND query NOT ILIKE '%date_trunc%'
          AND query NOT ILIKE '%EXPLAIN%'
          AND query NOT ILIKE '%idx_rehearsal_tmp%'
          AND query NOT ILIKE '%dha_internal%'
          AND query NOT ILIKE '%TABLESAMPLE%'
          AND query NOT ILIKE '%SELECT NOW()%'
          AND UPPER(TRIM(query)) ~ '^(SELECT|INSERT|UPDATE|DELETE)\\y'
          AND TRIM(query) != ''
          AND LENGTH(query) > 15
        ORDER BY total_exec_time DESC
        LIMIT 50;
      `);
      rows = result.rows;
    } else {
      // Fallback: pg_stat_user_tables
      const result = await query(`
        SELECT
          schemaname || '.' || relname                  AS id,
          'SELECT * FROM "' || schemaname || '"."' || relname || '" WHERE ...' AS query,
          seq_scan                                      AS calls,
          seq_scan * 10.0                               AS "totalTime",
          10.0                                          AS "meanTime",
          2.0                                           AS stddev,
          n_live_tup                                    AS total_rows,
          NULL                                          AS total_blocks,
          NULL                                          AS cache_hit_pct,
          schemaname || '.' || relname                  AS "table",
          'SELECT'                                      AS "queryType",
          CASE WHEN seq_scan > 5000 THEN 'critical'
               WHEN seq_scan > 500  THEN 'warning'
               ELSE 'healthy' END                       AS severity
        FROM pg_stat_user_tables
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
          AND schemaname !~ '^pg_'
        ORDER BY seq_scan DESC
        LIMIT 20;
      `);
      rows = result.rows;
    }

    // 2. Accurate Table Name Extraction & System Noise Removal
    const filteredAndEnriched = [];

    for (const row of rows) {
      let q = (row.query || "").replace(/\s+/g, " ").trim();
      let matchedEntry = null;

      if (row.table && row.table !== "other") {
        const parsed = parseTableRef(row.table);
        matchedEntry =
          qualifiedMap.get(`${parsed.schema.toLowerCase()}.${parsed.table.toLowerCase()}`) ||
          bareMap.get(parsed.table.toLowerCase()) ||
          null;
      }

      if (!matchedEntry) {
        // Match optional "schema"."table" or bare "table" after FROM/INTO/UPDATE/JOIN
        const fromMatches = [
          ...q.matchAll(/(?:FROM|INTO|UPDATE|JOIN)\s+(?:["']?([a-zA-Z0-9_]+)["']?\.)?["']?([a-zA-Z0-9_]+)["']?/gi)
        ];

        for (const m of fromMatches) {
          const schemaCand = (m[1] || "").toLowerCase();
          const tblCand = (m[2] || "").toLowerCase();
          if (schemaCand && qualifiedMap.has(`${schemaCand}.${tblCand}`)) {
            matchedEntry = qualifiedMap.get(`${schemaCand}.${tblCand}`);
            break;
          }
          if (bareMap.has(tblCand)) {
            matchedEntry = bareMap.get(tblCand);
            break;
          }
        }

        // Secondary fallback: search query text directly using precompiled regexes
        if (!matchedEntry) {
          for (const { regex, entry } of bareMatchers) {
            if (regex.test(q)) {
              matchedEntry = entry;
              break;
            }
          }
        }
      }

      // If query does not touch any user table, strictly exclude as system noise
      if (!matchedEntry) {
        continue;
      }

      filteredAndEnriched.push({
        ...row,
        query: q,
        table: matchedEntry.label,
        schema: matchedEntry.schema,
        qualifiedTable: quoteTable(matchedEntry.schema, matchedEntry.table),
        realRowCount: matchedEntry.realRowCount,
      });
    }

    const totalCalls   = filteredAndEnriched.reduce((s, r) => s + parseInt(r.calls || 0), 0);
    const avgMeanTime  = filteredAndEnriched.length > 0
      ? (filteredAndEnriched.reduce((s, r) => s + parseFloat(r.meanTime || 0), 0) / filteredAndEnriched.length).toFixed(3)
      : 0;
    const criticalCount = filteredAndEnriched.filter(r => r.severity === "critical").length;
    const warningCount  = filteredAndEnriched.filter(r => r.severity === "warning").length;

    return {
      queries:    filteredAndEnriched.slice(0, limit),
      aggregate:  { totalCalls, avgMeanTime: parseFloat(avgMeanTime), criticalCount, warningCount },
      source:     exts.includes("pg_stat_statements") ? "pg_stat_statements" : "pg_stat_user_tables",
    };
}

export async function getSlowQueries(req, res) {
  try {
    const data = await collectSlowQueries(25);
    res.json(data);
  } catch (err) {
    console.error("[getSlowQueries]", err);
    res.status(500).json({ error: formatErrorMessage(err) });
  }
}
