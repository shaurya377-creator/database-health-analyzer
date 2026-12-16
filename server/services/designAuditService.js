import { query, quoteTable, formatTableLabel, getCurrentDatabase, getCurrentSessionId, onDatabaseSwitch, runWithSeqScanIsolation } from "../db.js";

// Cache natural-PK verification per (sessionId, database, schema, table) so Re-Scan does not
// repeatedly scan unkeyed tables in pg_stat_user_tables / pg_stat_statements.
const _pkPlanCache = new Map();

export function invalidatePkPlanCache(sessionId = null) {
  if (!sessionId) {
    _pkPlanCache.clear();
    return;
  }
  const prefix = `${sessionId}:`;
  for (const k of [..._pkPlanCache.keys()]) {
    if (k.startsWith(prefix)) _pkPlanCache.delete(k);
  }
}

onDatabaseSwitch((_newDb, sessionId) => {
  invalidatePkPlanCache(sessionId || null);
});

/**
 * Finds the safest deterministic PRIMARY KEY strategy for a table without a PK:
 * 1) Checks natural non-null unique candidate columns (e.g. (order_id, order_item_id) or (image_id, tag_name))
 *    -> ALTER TABLE ... ADD PRIMARY KEY ("col1", "col2");
 * 2) Falls back to a non-colliding surrogate BIGSERIAL PRIMARY KEY column when duplicates/NULLs exist
 *    -> ALTER TABLE ... ADD COLUMN "id" BIGSERIAL PRIMARY KEY;
 */
export async function resolveMissingPrimaryKeyPlan(schemaName, tableName, prefetchedCols = null) {
  const dbKey = `${getCurrentSessionId()}:${getCurrentDatabase() || "postgres"}:${schemaName}.${tableName}`;
  if (_pkPlanCache.has(dbKey)) {
    return _pkPlanCache.get(dbKey);
  }
  const qTable = quoteTable(schemaName, tableName);

  const colRows = prefetchedCols || (await query(`
    SELECT c.column_name, c.data_type, c.is_nullable, c.ordinal_position,
           COALESCE(s.null_frac, 0.0) AS null_frac
    FROM information_schema.columns c
    LEFT JOIN pg_stats s
      ON s.schemaname = c.table_schema
     AND s.tablename  = c.table_name
     AND s.attname    = c.column_name
    WHERE c.table_schema = $1 AND c.table_name = $2
    ORDER BY c.ordinal_position;
  `, [schemaName, tableName]).catch(() => ({ rows: [] }))).rows;

  const allColNames = colRows.map((r) => r.column_name);
  const existingSet = new Set(allColNames.map((c) => c.toLowerCase()));
  const nullFracMap = new Map(colRows.map((r) => [r.column_name.toLowerCase(), parseFloat(r.null_frac || 0)]));

  // Candidate key columns (exclude large binary / non-comparable types)
  const keyEligible = colRows.filter(
    (r) => !["bytea", "json", "xml", "point", "polygon"].includes((r.data_type || "").toLowerCase())
  );

  const idCols = keyEligible.filter((r) => /^id$|_id$/i.test(r.column_name)).map((r) => r.column_name);
  const shortCols = keyEligible
    .filter((r) => ["integer", "bigint", "smallint", "uuid", "character varying", "character", "text", "date", "timestamp without time zone", "timestamp with time zone"].includes((r.data_type || "").toLowerCase()))
    .map((r) => r.column_name);

  // Build ordered candidate column sets (1-col IDs, 2-col IDs, first ID + second key col, first 2 cols)
  const candidateSets = [];
  const pushUniqueSet = (cols) => {
    if (!cols || cols.length === 0) return;
    // Skip columns known from pg_stats to already have NULLs (O(1) catalog reject)
    if (cols.some((c) => (nullFracMap.get(c.toLowerCase()) || 0) > 0)) return;
    const key = cols.join(",");
    if (!candidateSets.some((s) => s.join(",") === key)) {
      candidateSets.push(cols);
    }
  };

  if (idCols.length === 1) pushUniqueSet([idCols[0]]);
  if (idCols.length >= 2) pushUniqueSet(idCols.slice(0, 2));
  if (idCols.length >= 1) {
    const nextCol = shortCols.find((c) => c !== idCols[0]);
    if (nextCol) pushUniqueSet([idCols[0], nextCol]);
  }
  if (shortCols.length >= 2) pushUniqueSet(shortCols.slice(0, 2));
  else if (shortCols.length === 1) pushUniqueSet([shortCols[0]]);

  for (const cols of candidateSets) {
    const qCols = cols.map((c) => `"${c.replace(/"/g, '""')}"`).join(", ");
    const nullChecks = cols.map((c) => `"${c.replace(/"/g, '""')}" IS NULL`).join(" OR ");
    try {
      // Phase 1 fast NULL check inside single isolation call before heavy GROUP BY hash-aggregate
      const isUniqueValid = await runWithSeqScanIsolation(schemaName, tableName, async (client) => {
        const nullRes = await client.query(
          `SELECT /* dha_internal */ EXISTS(SELECT 1 FROM ${qTable} WHERE ${nullChecks} LIMIT 1) AS has_nulls;`
        );
        if (nullRes.rows[0]?.has_nulls) return false;
        const dupRes = await client.query(
          `SELECT /* dha_internal */ EXISTS(SELECT 1 FROM ${qTable} GROUP BY ${qCols} HAVING COUNT(*) > 1 LIMIT 1) AS has_dups;`
        );
        return !dupRes.rows[0]?.has_dups;
      });
      if (isUniqueValid) {
        const plan = {
          strategy: "natural",
          columns: cols,
          constraintName: `${tableName}_pkey`.slice(0, 63),
          ddl: `ALTER TABLE ${qTable} ADD PRIMARY KEY (${qCols});`,
          rollbackDdl: `ALTER TABLE ${qTable} DROP CONSTRAINT IF EXISTS "${`${tableName}_pkey`.slice(0, 63).replace(/"/g, '""')}";`,
          displaySql: `ALTER TABLE ${qTable} ADD PRIMARY KEY (${qCols});`,
          summary: `Promote unique (${cols.join(", ")}) to PRIMARY KEY`,
        };
        _pkPlanCache.set(dbKey, plan);
        return plan;
      }
    } catch (_) {}
  }

  // Fallback: non-colliding surrogate BIGSERIAL PRIMARY KEY
  let surrogateCol = "id";
  if (existingSet.has("id")) {
    surrogateCol = existingSet.has("pk_row_id") ? `pk_${Date.now().toString().slice(-4)}_id` : "pk_row_id";
  }
  const qSurr = `"${surrogateCol.replace(/"/g, '""')}"`;
  const fallbackPlan = {
    strategy: "surrogate",
    columns: [surrogateCol],
    constraintName: `${tableName}_pkey`.slice(0, 63),
    ddl: `ALTER TABLE ${qTable} ADD COLUMN ${qSurr} BIGSERIAL PRIMARY KEY;`,
    rollbackDdl: `ALTER TABLE ${qTable} DROP COLUMN IF EXISTS ${qSurr} CASCADE;`,
    displaySql: `ALTER TABLE ${qTable} ADD COLUMN ${qSurr} BIGSERIAL PRIMARY KEY;`,
    summary: `Add surrogate column "${surrogateCol}" BIGSERIAL PRIMARY KEY`,
  };
  _pkPlanCache.set(dbKey, fallbackPlan);
  return fallbackPlan;
}

/**
 * Static Design Auditor — 5 Fault Classes across all user schemas:
 *   1. Missing Primary Key (CRITICAL)
 *   2. Unindexed Foreign Key (WARNING)
 *   3. Redundant / Duplicate Index (WARNING)
 *   4. Nullable Boolean Without Default (WARNING)
 *   5. Table Bloat (WARNING >20%, CRITICAL >50%)
 *
 * Also synthesizes validated Commit-ready structural fix plans (`structuralFixes`).
 */
export async function collectDesignAudit() {
  const patterns = [];
  const structuralFixes = [];
  let id = 1;

  // Execute all 5 structural catalog scans + PK column stats concurrently in O(1) round-trip
  const [missingPKRes, pkColStatsRes, unindexedFKRes, redundantRes, nullBoolRes, bloatRes] = await Promise.all([
    // ── 1. Missing Primary Key (CRITICAL) ─────────────────────────────────────
    query(`
      SELECT
        t.table_schema                               AS schema_name,
        t.table_name,
        COALESCE(c.reltuples::BIGINT, 0)             AS est_rows
      FROM information_schema.tables t
      JOIN pg_namespace n ON n.nspname = t.table_schema
      LEFT JOIN pg_class c ON c.relname = t.table_name AND c.relnamespace = n.oid
      WHERE t.table_schema NOT IN ('pg_catalog', 'information_schema')
        AND t.table_schema !~ '^pg_'
        AND t.table_type   = 'BASE TABLE'
        AND NOT EXISTS (
          SELECT 1 FROM information_schema.table_constraints tc
          WHERE tc.table_schema    = t.table_schema
            AND tc.table_name      = t.table_name
            AND tc.constraint_type = 'PRIMARY KEY'
        )
      ORDER BY t.table_schema, t.table_name;
    `),
    // Batch column & null_frac catalog for PK resolution
    query(`
      SELECT
        c.table_schema,
        c.table_name,
        c.column_name,
        c.data_type,
        c.is_nullable,
        c.ordinal_position,
        COALESCE(s.null_frac, 0.0) AS null_frac
      FROM information_schema.columns c
      LEFT JOIN pg_stats s
        ON s.schemaname = c.table_schema
       AND s.tablename  = c.table_name
       AND s.attname    = c.column_name
      WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema')
        AND c.table_schema !~ '^pg_'
      ORDER BY c.table_schema, c.table_name, c.ordinal_position;
    `).catch(() => ({ rows: [] })),
    // ── 2. Unindexed Foreign Key (WARNING) ───────────────────────────────────
    query(`
      SELECT
        nsp.nspname                                  AS schema_name,
        rel.relname                                  AS table_name,
        con.conname                                  AS constraint_name,
        (SELECT attname FROM pg_attribute
         WHERE attrelid = con.conrelid AND attnum = con.conkey[1]) AS fk_column,
        ref_nsp.nspname                              AS references_schema,
        ref.relname                                  AS references_table,
        COALESCE(rel.reltuples::BIGINT, 0)           AS est_rows
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
      JOIN pg_class ref ON ref.oid = con.confrelid
      JOIN pg_namespace ref_nsp ON ref_nsp.oid = ref.relnamespace
      WHERE con.contype = 'f'
        AND nsp.nspname NOT IN ('pg_catalog', 'information_schema')
        AND nsp.nspname !~ '^pg_'
        AND NOT EXISTS (
          SELECT 1 FROM pg_index idx
          WHERE idx.indrelid = con.conrelid
            AND (idx.indkey::int[])[0] = con.conkey[1]
        )
      ORDER BY nsp.nspname, rel.relname;
    `),
    // ── 3. Redundant / Duplicate Index (WARNING) ─────────────────────────────
    query(`
      SELECT
        n.nspname   AS schema_name,
        c1.relname  AS index_name,
        t.relname   AS table_name,
        c2.relname  AS subsumed_by,
        (SELECT attname FROM pg_attribute WHERE attrelid = t.oid AND attnum = (ix1.indkey::int[])[0]) AS col_name,
        ROUND((pg_relation_size(c1.oid) / 1024.0 / 1024.0)::numeric, 2) AS size_mb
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
    `),
    // ── 4. Nullable Boolean Without Default (WARNING) ────────────────────────
    query(`
      SELECT
        c.table_schema AS schema_name,
        c.table_name,
        c.column_name,
        c.data_type,
        COALESCE(cls.reltuples::bigint, 0) AS est_rows,
        COALESCE(s.null_frac, 0.0) AS null_frac
      FROM information_schema.columns c
      JOIN pg_namespace n ON n.nspname = c.table_schema
      JOIN pg_class cls ON cls.relname = c.table_name AND cls.relnamespace = n.oid
      LEFT JOIN pg_stats s
        ON s.schemaname = c.table_schema
       AND s.tablename  = c.table_name
       AND s.attname    = c.column_name
      WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema')
        AND c.table_schema !~ '^pg_'
        AND cls.relkind = 'r'
        AND c.table_name NOT LIKE 'pg_stat%'
        AND c.data_type = 'boolean'
        AND c.is_nullable = 'YES'
        AND c.column_default IS NULL
      ORDER BY c.table_schema, c.table_name, c.column_name;
    `),
    // ── 5. Table Bloat (WARNING >20%, CRITICAL >50%) ─────────────────────────
    query(`
      SELECT
        schemaname AS schema_name,
        relname    AS table_name,
        COALESCE(n_live_tup, 0) AS live_tup,
        COALESCE(n_dead_tup, 0) AS dead_tup,
        ROUND((COALESCE(n_dead_tup, 0)::numeric / NULLIF(COALESCE(n_live_tup, 0) + COALESCE(n_dead_tup, 0), 0) * 100.0), 1) AS dead_pct,
        pg_size_pretty(pg_table_size(relid)) AS table_size
      FROM pg_stat_user_tables
      WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
        AND schemaname !~ '^pg_'
        AND COALESCE(n_dead_tup, 0) > 100
        AND (COALESCE(n_dead_tup, 0)::numeric / NULLIF(COALESCE(n_live_tup, 0) + COALESCE(n_dead_tup, 0), 0)) > 0.20
      ORDER BY dead_pct DESC;
    `),
  ]);

  const pkColsByTable = new Map();
  for (const r of pkColStatsRes.rows) {
    const key = `${r.table_schema}.${r.table_name}`;
    if (!pkColsByTable.has(key)) pkColsByTable.set(key, []);
    pkColsByTable.get(key).push(r);
  }

  // Resolve PK plans concurrently across missing-PK tables
  const pkPlans = await Promise.all(
    missingPKRes.rows.map((row) =>
      resolveMissingPrimaryKeyPlan(
        row.schema_name,
        row.table_name,
        pkColsByTable.get(`${row.schema_name}.${row.table_name}`) || null
      )
    )
  );

  for (let i = 0; i < missingPKRes.rows.length; i++) {
    const row = missingPKRes.rows[i];
    const pkPlan = pkPlans[i];
    const realCount = parseInt(row.est_rows || 0);
    const rowStr = realCount > 0 ? `${realCount.toLocaleString()} rows` : "Unindexed table";
    const tableLabel = formatTableLabel(row.schema_name, row.table_name);
    const qTable = quoteTable(row.schema_name, row.table_name);

    patterns.push({
      id: id++,
      faultClass: "Missing Primary Key",
      severity:   "CRITICAL",
      schema:     row.schema_name,
      table:      tableLabel,
      column:     "(all columns)",
      detectedBy: "information_schema.table_constraints",
      issue:      `Table has no PRIMARY KEY defined`,
      description:`Table '${tableLabel}' has no PRIMARY KEY constraint. Rows lack logical identity; point updates and deletes require full O(n) sequential scans, and logical replication is unsupported.`,
      impact:     `Data integrity risk · O(n) sequential updates/deletes (${rowStr}) · replication failure`,
      affectedRows: rowStr,
      remediationSql: pkPlan.strategy === "natural"
        ? `-- Option 1 (Verified unique non-null key): Promote natural primary key\n${pkPlan.displaySql}\n\n-- Option 2: Add auto-incrementing surrogate primary key\n-- ALTER TABLE ${qTable} ADD COLUMN id BIGSERIAL PRIMARY KEY;`
        : `-- Add auto-incrementing surrogate primary key\n${pkPlan.displaySql}`,
    });

    structuralFixes.push({
      id: `fix-pk-${row.schema_name}-${row.table_name}`,
      faultClass: "Missing Primary Key",
      severity: "CRITICAL",
      schema: row.schema_name,
      table: row.table_name,
      targetTable: tableLabel,
      qTable,
      targetColumns: pkPlan.columns,
      summary: pkPlan.summary,
      affectedRows: rowStr,
      statements: [pkPlan.ddl],
      displaySql: pkPlan.displaySql,
      rollbackSql: pkPlan.rollbackDdl,
      transactional: true,
      reversible: true,
      pkStrategy: pkPlan.strategy,
      healthImpactLabel: "+10 pts (Absent Keys)",
    });
  }

  for (const row of unindexedFKRes.rows) {
    if (!row.fk_column) continue;
    const realCount = parseInt(row.est_rows || 0);
    const rowStr = realCount > 0 ? `${realCount.toLocaleString()} rows` : "Active rows";
    const tableLabel = formatTableLabel(row.schema_name, row.table_name);
    const refLabel = formatTableLabel(row.references_schema, row.references_table);
    const qTable = quoteTable(row.schema_name, row.table_name);
    const idxName = `idx_${row.table_name}_${row.fk_column}`.slice(0, 63);

    patterns.push({
      id: id++,
      faultClass: "Unindexed Foreign Key",
      severity:   "WARNING",
      schema:     row.schema_name,
      table:      tableLabel,
      column:     row.fk_column,
      detectedBy: "pg_constraint ⨝ pg_index",
      issue:      `Foreign key column has no supporting index`,
      description:`Column '${tableLabel}.${row.fk_column}' references '${refLabel}' but is not the leading column in any index. Queries joining on this relationship or cascading deletes require full table scans of ${rowStr}.`,
      impact:     `Full table scan on every foreign-key JOIN · table-level lock on referenced DELETE`,
      affectedRows: rowStr,
      remediationSql: `CREATE INDEX CONCURRENTLY "${idxName}"\n  ON ${qTable}("${row.fk_column}");`,
    });
  }

  const seenRedundant = new Set();
  for (const row of redundantRes.rows) {
    const tableLabel = formatTableLabel(row.schema_name, row.table_name);
    const qTable = quoteTable(row.schema_name, row.table_name);
    const qIdx = quoteTable(row.schema_name, row.index_name);
    patterns.push({
      id: id++,
      faultClass: "Redundant Index",
      severity:   "WARNING",
      schema:     row.schema_name,
      table:      tableLabel,
      column:     row.index_name,
      detectedBy: "pg_index (indkey prefix overlap)",
      issue:      `Index '${row.index_name}' is subsumed by '${row.subsumed_by}'`,
      description:`Index '${row.index_name}' on '${tableLabel}' is a single-column index whose leading column is identical to composite index '${row.subsumed_by}'. All queries satisfied by this index can execute against the composite index prefix without performance loss.`,
      impact:     `Wastes ${row.size_mb} MB disk space · unnecessary write amplification on every mutation`,
      affectedRows: `Index size: ${row.size_mb} MB`,
      remediationSql: `DROP INDEX CONCURRENTLY ${qIdx};`,
    });

    const dedupeKey = `${row.schema_name}.${row.index_name}`;
    if (!seenRedundant.has(dedupeKey)) {
      seenRedundant.add(dedupeKey);
      const dropSql = `DROP INDEX IF EXISTS ${qIdx};`;
      const recreateSql = row.col_name
        ? `CREATE INDEX IF NOT EXISTS "${row.index_name.replace(/"/g, '""')}" ON ${qTable}("${row.col_name.replace(/"/g, '""')}");`
        : null;
      structuralFixes.push({
        id: `fix-drop-idx-${row.schema_name}-${row.index_name}`,
        faultClass: "Redundant Index",
        severity: "WARNING",
        schema: row.schema_name,
        table: row.table_name,
        targetTable: tableLabel,
        qTable,
        targetColumns: [row.index_name],
        summary: `Drop duplicate B-tree "${row.index_name}" (subsumed by "${row.subsumed_by}")`,
        affectedRows: `Reclaims ${row.size_mb} MB + write overhead`,
        statements: [dropSql],
        displaySql: dropSql,
        rollbackSql: recreateSql,
        transactional: true,
        reversible: Boolean(recreateSql),
        healthImpactLabel: "Reduces Write Penalty",
      });
    }
  }

  for (const row of nullBoolRes.rows) {
    const total = parseInt(row.est_rows || 0);
    const nullFrac = parseFloat(row.null_frac || 0);
    const nulls = Math.round(total * nullFrac);
    const pct = (nullFrac * 100).toFixed(1);
    const tableLabel = formatTableLabel(row.schema_name, row.table_name);
    const qTable = quoteTable(row.schema_name, row.table_name);
    const qCol = `"${row.column_name.replace(/"/g, '""')}"`;

    const stmt1 = `UPDATE ${qTable} SET ${qCol} = false WHERE ${qCol} IS NULL;`;
    const stmt2 = `ALTER TABLE ${qTable} ALTER COLUMN ${qCol} SET DEFAULT false, ALTER COLUMN ${qCol} SET NOT NULL;`;
    const rollbackSql = `ALTER TABLE ${qTable} ALTER COLUMN ${qCol} DROP NOT NULL, ALTER COLUMN ${qCol} DROP DEFAULT;`;

    patterns.push({
      id: id++,
      faultClass: "Nullable Boolean",
      severity:   "WARNING",
      schema:     row.schema_name,
      table:      tableLabel,
      column:     row.column_name,
      detectedBy: "information_schema.columns",
      issue:      `Boolean column permits NULL without a default value`,
      description:`Column '${tableLabel}.${row.column_name}' allows NULL and specifies no DEFAULT. Boolean tri-state logic (TRUE, FALSE, NULL) creates unexpected application comparison errors where WHERE ${row.column_name} = false excludes NULL rows.`,
      impact:     `Three-valued logic hazards · estimated ${nulls.toLocaleString()} rows (${pct}%) contain NULL`,
      affectedRows: `${nulls.toLocaleString()} NULL rows of ${total.toLocaleString()}`,
      remediationSql: `-- 1. Backfill existing NULLs to a concrete value\n${stmt1}\n\n-- 2. Enforce DEFAULT and NOT NULL constraint\n${stmt2}`,
    });

    structuralFixes.push({
      id: `fix-bool-${row.schema_name}-${row.table_name}-${row.column_name}`,
      faultClass: "Nullable Boolean",
      severity: "WARNING",
      schema: row.schema_name,
      table: row.table_name,
      targetTable: tableLabel,
      qTable,
      targetColumns: [row.column_name],
      summary: `Backfill NULLs to FALSE and enforce DEFAULT false + NOT NULL`,
      affectedRows: `${nulls.toLocaleString()} NULL rows of ${total.toLocaleString()}`,
      statements: [stmt1, stmt2],
      displaySql: `${stmt1} ${stmt2}`,
      rollbackSql,
      transactional: true,
      reversible: true,
      healthImpactLabel: "Resolves Tri-State Risk",
    });
  }

  for (const row of bloatRes.rows) {
    const deadPct = parseFloat(row.dead_pct || 0);
    const isCritical = deadPct > 50.0;
    const severity = isCritical ? "CRITICAL" : "WARNING";
    const tableLabel = formatTableLabel(row.schema_name, row.table_name);
    const qTable = quoteTable(row.schema_name, row.table_name);
    const vacuumSql = isCritical ? `VACUUM FULL ANALYZE ${qTable};` : `VACUUM ANALYZE ${qTable};`;

    patterns.push({
      id: id++,
      faultClass: "Table Bloat",
      severity,
      schema:     row.schema_name,
      table:      tableLabel,
      column:     "(table-level)",
      detectedBy: "pg_stat_user_tables (dead tuple ratio)",
      issue:      `Dead tuples occupy ${deadPct}% of table records`,
      description:`Table '${tableLabel}' contains ${parseInt(row.dead_tup).toLocaleString()} dead tuples out of ${parseInt(row.live_tup + row.dead_tup).toLocaleString()} total rows (${deadPct}% dead). Sequential scans and buffer pool caching degrade because dead versions must be read and filtered.`,
      impact:     `Wasted table storage (${row.table_size}, incl. TOAST) · slower sequential scans and index traversals`,
      affectedRows: `${parseInt(row.dead_tup).toLocaleString()} dead tuples (${deadPct}%)`,
      remediationSql: isCritical
        ? `-- Heavy bloat (>50%): Reclaim disk space and rebuild table\n${vacuumSql}`
        : `-- Standard maintenance: Clean dead tuples and update planner statistics\n${vacuumSql}`,
    });

    structuralFixes.push({
      id: `fix-bloat-${row.schema_name}-${row.table_name}`,
      faultClass: "Table Bloat",
      severity,
      schema: row.schema_name,
      table: row.table_name,
      targetTable: tableLabel,
      qTable,
      targetColumns: ["(dead tuples)"],
      summary: `Reclaim ${deadPct}% dead tuples via ${isCritical ? "VACUUM FULL ANALYZE" : "VACUUM ANALYZE"}`,
      affectedRows: `${parseInt(row.dead_tup).toLocaleString()} dead tuples (${deadPct}%)`,
      statements: [vacuumSql],
      displaySql: vacuumSql,
      rollbackSql: null,
      transactional: false, // VACUUM cannot run inside BEGIN...COMMIT
      reversible: false,
      healthImpactLabel: isCritical ? "+10 pts (Table Bloat)" : "+5 pts (Table Bloat)",
    });
  }

  return {
    patterns,
    structuralFixes,
    totalCount:    patterns.length,
    criticalCount: patterns.filter((p) => p.severity === "CRITICAL").length,
    warningCount:  patterns.filter((p) => p.severity === "WARNING").length,
  };
}
