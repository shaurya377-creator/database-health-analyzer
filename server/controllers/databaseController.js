import path from "path";
import fs from "fs";
import os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import { fileURLToPath } from "url";
import {
  query,
  withClient,
  adminQuery,
  ensurePostgresRunning,
  formatErrorMessage,
  getAdminDatabase,
  getCurrentDatabase,
  getCurrentSessionId,
  getSessionDbPrefix,
  formatSessionDbName,
  switchDatabase,
  forceDropDatabase,
  getCurrentSessionDatabase,
  setCurrentSessionDatabase,
  quoteTable,
  getPgBin,
  getPgConnectionConfig,
} from "../db.js";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getRootDir() {
  const candidates = [
    path.resolve(__dirname, "../../"),
    path.resolve(__dirname, "../"),
    path.resolve("."),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "db"))) return c;
  }
  return candidates[0];
}

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

export function getLastMountDir() {
  const stateFile = path.resolve(__dirname, "../.last_mount_dir.json");
  try {
    if (fs.existsSync(stateFile)) {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (parsed?.lastDir && fs.existsSync(parsed.lastDir)) {
        return parsed.lastDir;
      }
    }
  } catch (_) {}
  return null;
}

export function saveLastMountDir(dirPath) {
  try {
    if (!dirPath || !fs.existsSync(dirPath)) return;
    const stateFile = path.resolve(__dirname, "../.last_mount_dir.json");
    fs.writeFileSync(stateFile, JSON.stringify({ lastDir: dirPath }, null, 2), "utf8");
  } catch (err) {
    console.warn("[saveLastMountDir] Failed to write state file:", err.message);
  }
}

/**
 * Ensures SQL scripts intended for a session database do not execute \c <other_db>
 * or DROP/CREATE DATABASE that would break the isolated ephemeral session.
 */
async function prepareSqlForSessionRestore(filePath, origExt = "") {
  try {
    const ext = (origExt || path.extname(filePath)).toLowerCase();
    if (ext && ext !== ".sql") return { path: filePath, isTemp: false };

    const stat = fs.statSync(filePath);
    if (stat.size > 200 * 1024 * 1024) {
      return { path: filePath, isTemp: false };
    }

    const content = await fs.promises.readFile(filePath, "utf8");
    if (/(?:\bCREATE\s+DATABASE\b|\bDROP\s+DATABASE\b|^\s*\\c(?:onnect)?\s+)/im.test(content)) {
      const sanitized = content
        .replace(/^\s*(DROP\s+DATABASE[^\n;]*;?)/gim, "-- [sanitized] $1")
        .replace(/^\s*(CREATE\s+DATABASE[^\n;]*;?)/gim, "-- [sanitized] $1")
        .replace(/^\s*(\\c(?:onnect)?\s+[^\n;]*;?)/gim, "-- [sanitized] $1");
      const tempSanitizedPath = path.join(os.tmpdir(), `session_sql_${Date.now()}_${path.basename(filePath)}`);
      await fs.promises.writeFile(tempSanitizedPath, sanitized, "utf8");
      return { path: tempSanitizedPath, isTemp: true };
    }
  } catch (err) {
    console.warn("[prepareSqlForSessionRestore] Warning:", err.message);
  }
  return { path: filePath, isTemp: false };
}

/**
 * Counts all user base tables across all non-system schemas.
 */
async function countUserTables() {
  const tblRes = await query(`
    SELECT count(*) AS tbl_count
    FROM information_schema.tables
    WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
      AND table_schema !~ '^pg_'
      AND table_type = 'BASE TABLE';
  `).catch(() => ({ rows: [{ tbl_count: 0 }] }));
  return parseInt(tblRes.rows[0]?.tbl_count || 0);
}

/**
 * Inspects a .sql dump for CREATE EXTENSION statements and checks host availability
 * via pg_available_extensions.
 */
async function checkRequiredExtensionsForFile(filePath, origExt = "") {
  const required = new Set();
  try {
    const ext = (origExt || path.extname(filePath)).toLowerCase();
    if (ext === ".sql") {
      const fd = await fs.promises.open(filePath, "r");
      try {
        // Scan up to first 1 MB (extensions are declared at the top of dumps)
        const buf = Buffer.alloc(1024 * 1024);
        const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
        const head = buf.slice(0, bytesRead).toString("utf8");
        const matches = head.matchAll(/CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-zA-Z0-9_-]+)"?/gi);
        for (const m of matches) {
          if (m[1]) required.add(m[1].toLowerCase());
        }
      } finally {
        await fd.close();
      }
    }
  } catch (err) {
    console.warn("[checkRequiredExtensionsForFile] Warning:", err.message);
  }

  if (required.size === 0) return { required: [], missing: [] };

  try {
    const availRes = await adminQuery(`SELECT LOWER(name) AS name FROM pg_available_extensions;`);
    const available = new Set(availRes.rows.map(r => r.name));
    const missing = [...required].filter(extName => !available.has(extName));
    return { required: [...required], missing };
  } catch (err) {
    console.warn("[checkRequiredExtensionsForFile] Could not query pg_available_extensions:", err.message);
    return { required: [...required], missing: [] };
  }
}

/**
 * Extracts missing extension names from psql/pg_restore stderr messages.
 */
function parseMissingExtensionsFromStderr(stderrText = "") {
  const found = new Set();
  const patterns = [
    /extension\s+"([^"]+)"\s+is not available/gi,
    /could not open extension control file[^\n]*[/\\]([^/\\]+)\.control/gi,
  ];
  for (const re of patterns) {
    for (const m of String(stderrText).matchAll(re)) {
      if (m[1]) found.add(m[1].toLowerCase());
    }
  }
  return [...found];
}

/**
 * Execute a dynamic, comprehensive warmup routine on the newly loaded database
 * Across all user schemas; safely skips transferring raw BYTEA binary image blobs.
 */
async function runDatabaseWarmup(dbName) {
  console.log(`[DB Warmup] Executing automated workload warmup on "${dbName}"...`);
  try {
    // 1. Ensure pg_stat_statements is enabled and reset so previous DB queries don't bleed through
    await query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements;").catch(() => {});
    await query("SELECT pg_stat_statements_reset();").catch(() => {});

    // 2. Discover user tables, columns, and FK topology concurrently in a single batch
    const [tblRes, colRes, fkRes] = await Promise.all([
      query(`
        SELECT schemaname AS schema_name, tablename AS table_name
        FROM pg_tables
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
          AND schemaname !~ '^pg_'
        ORDER BY schemaname, tablename;
      `),
      query(`
        SELECT table_schema, table_name, column_name, data_type
        FROM information_schema.columns
        WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
          AND table_schema !~ '^pg_'
        ORDER BY table_schema, table_name, ordinal_position;
      `).catch(() => ({ rows: [] })),
      query(`
        SELECT
          tc.table_schema,
          tc.table_name,
          kcu.column_name,
          ccu.table_schema AS foreign_table_schema,
          ccu.table_name   AS foreign_table_name,
          ccu.column_name  AS foreign_column_name
        FROM information_schema.table_constraints AS tc
        JOIN information_schema.key_column_usage AS kcu
          ON tc.constraint_name = kcu.constraint_name
         AND tc.table_schema    = kcu.table_schema
        JOIN information_schema.constraint_column_usage AS ccu
          ON ccu.constraint_name = tc.constraint_name
         AND ccu.constraint_schema = tc.constraint_schema
        WHERE tc.constraint_type = 'FOREIGN KEY'
          AND tc.table_schema NOT IN ('pg_catalog', 'information_schema')
          AND tc.table_schema !~ '^pg_';
      `).catch(() => ({ rows: [] })),
    ]);

    const tables = tblRes.rows;
    if (tables.length === 0) {
      await query("ANALYZE;").catch(() => {});
      return;
    }

    const tableCols = new Map();
    for (const c of colRes.rows) {
      const key = `${c.table_schema}.${c.table_name}`;
      if (!tableCols.has(key)) tableCols.set(key, []);
      tableCols.get(key).push({ name: c.column_name, type: c.data_type });
    }

    const joins = fkRes.rows;

    // 4. Execute table read/projection, FK join, and aggregate probes on ONE dedicated client
    // so pg_stat_force_next_flush() flushes 100% of warmup stats immediately before returning.
    await withClient(async (client) => {
      for (const tbl of tables.slice(0, 8)) {
        const qTable = quoteTable(tbl.schema_name, tbl.table_name);
        const cols = tableCols.get(`${tbl.schema_name}.${tbl.table_name}`) || [];
        const hasBytea = cols.some(c => c.type === "bytea");
        let projection = "*";
        if (hasBytea && cols.length > 0) {
          projection = cols
            .map(c => c.type === "bytea" ? `octet_length("${c.name}") AS "${c.name}_bytes"` : `"${c.name}"`)
            .join(", ");
        }
        await client.query(`SELECT COUNT(*) AS c FROM ${qTable};`).catch(() => {});
        await client.query(`SELECT ${projection} FROM ${qTable} LIMIT 50;`).catch(() => {});
      }

      for (const j of joins.slice(0, 4)) {
        const qA = quoteTable(j.table_schema, j.table_name);
        const qB = quoteTable(j.foreign_table_schema, j.foreign_table_name);
        await client.query(`
          SELECT a."${j.column_name}", b."${j.foreign_column_name}"
          FROM ${qA} a
          JOIN ${qB} b ON a."${j.column_name}" = b."${j.foreign_column_name}"
          LIMIT 25;
        `).catch(() => {});
      }

      for (const tbl of tables.slice(0, 3)) {
        const qTable = quoteTable(tbl.schema_name, tbl.table_name);
        const cols = tableCols.get(`${tbl.schema_name}.${tbl.table_name}`) || [];
        const hasBytea = cols.some(c => c.type === "bytea");
        if (hasBytea) {
          await client.query(`SELECT COUNT(*) FROM ${qTable};`).catch(() => {});
        } else {
          await client.query(`
            SELECT COUNT(*), pg_column_size(t.*)
            FROM ${qTable} t
            GROUP BY 2
            LIMIT 10;
          `).catch(() => {});
        }
      }

      // 5. Final catalog ANALYZE + immediate flush on THIS same connection
      await client.query("ANALYZE;");
      await client.query("SELECT pg_stat_force_next_flush();").catch(() => {});
      await client.query("SELECT pg_stat_clear_snapshot();").catch(() => {});
    });
    console.log(`[DB Warmup] Completed warmup for "${dbName}" across ${tables.length} tables.`);
  } catch (err) {
    console.warn(`[DB Warmup] Non-critical warning during warmup:`, err.message);
  }
}

/**
 * Drop any previously loaded session database to ensure zero retained database history
 */
async function cleanupPreviousSession() {
  const adminDb = getAdminDatabase();
  const sid = getCurrentSessionId();
  const prefix = getSessionDbPrefix(sid);
  const activeDb = getCurrentDatabase();
  const prevSession = getCurrentSessionDatabase();
  if ((activeDb && activeDb.endsWith("_session")) || (prevSession && activeDb === prevSession)) {
    // Gracefully drain the old pool for THIS browser session before dropping its target database
    await switchDatabase(adminDb).catch(() => {});
  }
  if (prevSession && prevSession !== "postgres" && prevSession !== adminDb) {
    console.log(`[DB Lifecycle:${sid}] Dropping previous ephemeral session database: "${prevSession}"...`);
    await forceDropDatabase(prevSession);
    setCurrentSessionDatabase(null);
  }
  try {
    // Strictly scope orphan purge to THIS session's prefix (never touch other browsers' active session DBs)
    const orphans = prefix
      ? await adminQuery(`
          SELECT datname FROM pg_database
          WHERE datistemplate = false
            AND datname LIKE $1
            AND datname NOT IN ('postgres', 'template0', 'template1', $2);
        `, [`${prefix.replace(/_/g, "\\_")}%\\_session`, adminDb])
      : await adminQuery(`
          SELECT datname FROM pg_database
          WHERE datistemplate = false
            AND datname LIKE '%\\_session' ESCAPE '\\'
            AND datname NOT LIKE 's\\_%\\_session' ESCAPE '\\'
            AND datname NOT IN ('postgres', 'template0', 'template1', $1);
        `, [adminDb]);
    for (const r of orphans.rows) {
      console.log(`[DB Lifecycle:${sid}] Purging orphaned session database: "${r.datname}"...`);
      await forceDropDatabase(r.datname);
    }
  } catch (_) {}
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. GET /api/databases — Enumerate user databases & active state
// ─────────────────────────────────────────────────────────────────────────────
export async function getDatabases(req, res) {
  try {
    await ensurePostgresRunning();
    const currentDb = getCurrentDatabase();
    const mySessionDb = getCurrentSessionDatabase();

    const dbListRes = await adminQuery(`
      SELECT
        d.datname AS name,
        pg_size_pretty(pg_database_size(d.datname)) AS size_pretty,
        pg_database_size(d.datname) AS size_bytes,
        (d.datname = $1) AS is_active
      FROM pg_database d
      WHERE d.datistemplate = false
        AND d.datname NOT IN ('postgres', 'template0', 'template1')
        AND (d.datname NOT LIKE 's\\_%\\_session' ESCAPE '\\' OR d.datname = $2)
      ORDER BY d.datname;
    `, [currentDb || "", mySessionDb || currentDb || ""]);

    let activeTblCount = 0;
    if (currentDb && currentDb !== "postgres") {
      try {
        activeTblCount = await countUserTables();
      } catch (_) {}
    }

    const databases = dbListRes.rows.map(row => ({
      name:        row.name,
      sizePretty:  row.size_pretty,
      sizeBytes:   parseInt(row.size_bytes),
      isActive:    Boolean(row.is_active),
      tableCount:  row.is_active ? activeTblCount : null,
      status:      "online",
    }));

    res.json({
      currentDatabase: currentDb,
      activeSessionDb: getCurrentSessionDatabase(),
      count: databases.length,
      databases,
    });
  } catch (err) {
    console.error("[getDatabases]", err);
    res.status(500).json({ error: err.message });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. POST /api/databases/switch — Switch active database connection pool
// ─────────────────────────────────────────────────────────────────────────────
export async function switchDatabaseEndpoint(req, res) {
  try {
    const { database } = req.body;
    if (!database || typeof database !== "string") {
      return res.status(400).json({ error: "Missing or invalid 'database' field in request body" });
    }

    const target = database.trim();
    const result = await switchDatabase(target);

    // Warmup live stats
    await runDatabaseWarmup(target);

    const tableCount = await countUserTables();

    res.json({
      success:    true,
      database:   result.database,
      tableCount,
      message:    `Active database successfully switched to "${result.database}"`,
    });
  } catch (err) {
    console.error("[switchDatabaseEndpoint]", err);
    res.status(500).json({ error: err.message });
  }
}

/**
 * Shared restore lifecycle: pre-checks extensions, isolates session DB, restores SQL/dump,
 * verifies restored tables, and runs BYTEA-safe multi-schema warmup.
 */
async function restoreFileIntoSessionDb(filePath, origExt, targetDbName) {
  await ensurePostgresRunning();
  const ext = (origExt || path.extname(filePath)).toLowerCase();
  const psqlBin    = getPgBin("psql");
  const restoreBin = getPgBin("pg_restore");
  const { host: pgHost, port: pgPort, user: pgUser, password: pgPass, sslmode } = getPgConnectionConfig();
  const env = { ...process.env, PGPASSWORD: pgPass, ...(sslmode ? { PGSSLMODE: sslmode } : {}) };

  const extCheck = await checkRequiredExtensionsForFile(filePath, ext);
  const missingExts = new Set(extCheck.missing);
  let stderrLog = "";

  await cleanupPreviousSession();
  console.log(`[DB Restore] Creating fresh session database "${targetDbName}"...`);
  await adminQuery(`DROP DATABASE IF EXISTS "${targetDbName}" WITH (FORCE);`);
  await adminQuery(`CREATE DATABASE "${targetDbName}";`);

  const runPsql = async (srcPath) => {
    const prepared = await prepareSqlForSessionRestore(srcPath, ext);
    try {
      const { stderr } = await execFileAsync(
        psqlBin,
        ["-h", pgHost, "-p", pgPort, "-U", pgUser, "-d", targetDbName, "-f", prepared.path],
        { env, timeout: 180000, maxBuffer: 20 * 1024 * 1024 }
      );
      if (stderr) stderrLog += stderr;
    } finally {
      if (prepared.isTemp) {
        try { fs.unlinkSync(prepared.path); } catch (_) {}
      }
    }
  };

  if (ext === ".dump" || ext === ".tar") {
    try {
      const { stderr } = await execFileAsync(
        restoreBin,
        ["-h", pgHost, "-p", pgPort, "-U", pgUser, "-d", targetDbName, "--no-owner", "--no-privileges", filePath],
        { env, timeout: 180000, maxBuffer: 20 * 1024 * 1024 }
      );
      if (stderr) stderrLog += stderr;
    } catch (restoreErr) {
      stderrLog += restoreErr.stderr || restoreErr.message || "";
      console.warn("[DB Restore] pg_restore issued warning/error, checking fallback:", restoreErr.message);
      try {
        await runPsql(filePath);
      } catch (psqlErr) {
        stderrLog += psqlErr.stderr || psqlErr.message || "";
      }
    }
  } else {
    try {
      await runPsql(filePath);
    } catch (psqlErr) {
      stderrLog += psqlErr.stderr || psqlErr.message || "";
      for (const m of parseMissingExtensionsFromStderr(stderrLog)) missingExts.add(m);
      if (missingExts.size > 0) {
        await forceDropDatabase(targetDbName).catch(() => {});
        throw new Error(
          `Missing PostgreSQL extension(s) on local server: [${[...missingExts].join(", ")}]. Install these extensions into your local PostgreSQL 16 engine to mount this database.`
        );
      }
      throw psqlErr;
    }
  }

  for (const m of parseMissingExtensionsFromStderr(stderrLog)) missingExts.add(m);

  await switchDatabase(targetDbName);
  setCurrentSessionDatabase(targetDbName);
  const tableCount = await countUserTables();

  if (tableCount === 0 && missingExts.size > 0) {
    await forceDropDatabase(targetDbName).catch(() => {});
    setCurrentSessionDatabase(null);
    throw new Error(
      `Missing required PostgreSQL extension(s) on local server: [${[...missingExts].join(", ")}]. No tables could be restored without these extensions.`
    );
  }

  await runDatabaseWarmup(targetDbName);

  const missingList = [...missingExts];
  const warnings = missingList.length > 0
    ? [`Host PostgreSQL 16 is missing extension(s): ${missingList.join(", ")}. Objects depending on those extensions may have been skipped.`]
    : [];

  return { tableCount, missingExtensions: missingList, warnings };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. POST /api/databases/upload-and-restore — Upload & restore .sql or .dump
// ─────────────────────────────────────────────────────────────────────────────
export async function uploadAndRestoreDatabase(req, res) {
  const file = req.file;
  if (!file) {
    return res.status(400).json({ error: "No database dump file uploaded." });
  }

  const tempFilePath = file.path;

  try {
    const rawTargetName = (req.body.databaseName || path.parse(file.originalname).name || "imported_db")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "_")
      .replace(/^[0-9]+/, "db_$&")
      .slice(0, 36);

    const targetDbName = formatSessionDbName(rawTargetName);
    const ext = path.extname(file.originalname).toLowerCase();

    console.log(`[DB Import] Restoring ${file.originalname} into "${targetDbName}"...`);
    const { tableCount, missingExtensions, warnings } = await restoreFileIntoSessionDb(tempFilePath, ext, targetDbName);

    try {
      if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
    } catch (_) {}

    res.json({
      success:    true,
      database:   targetDbName,
      tableCount,
      missingExtensions,
      warnings,
      directory:  getLastMountDir(),
      message:    `Database "${targetDbName}" imported and mounted successfully (${tableCount} tables).`,
    });
  } catch (err) {
    console.error("[uploadAndRestoreDatabase]", err);
    try {
      if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
    } catch (_) {}
    res.status(500).json({ error: `Restore failed: ${formatErrorMessage(err)}` });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Native File Dialog & Directory Listing & Direct Disk Mount
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Endpoint A: Native Windows File Dialog (POST /api/databases/pick-native-file)
 * Spawns PowerShell System.Windows.Forms.OpenFileDialog in STA mode with remembered initial directory
 */
export async function pickNativeFile(req, res) {
  try {
    const initialDir = getLastMountDir();
    const initialDirLine = (initialDir && fs.existsSync(initialDir))
      ? `$f.InitialDirectory = '${initialDir.replace(/'/g, "''")}'`
      : "";

    const psCommand = `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.TopMost = $true
$f = New-Object System.Windows.Forms.OpenFileDialog
${initialDirLine}
$f.Filter = 'PostgreSQL Dumps (*.sql;*.dump;*.tar)|*.sql;*.dump;*.tar|All Files (*.*)|*.*'
$f.Title = 'Select PostgreSQL Database Dump'
$f.RestoreDirectory = $true
$result = $f.ShowDialog($form)
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write($f.FileName)
} else {
  [Console]::Out.Write('__CANCELLED__')
}
$form.Dispose()
    `.trim();

    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-STA", "-Command", psCommand],
      { timeout: 120000 }
    );

    const picked = (stdout || "").trim();

    if (!picked || picked === "__CANCELLED__") {
      return res.json({ cancelled: true });
    }

    if (!fs.existsSync(picked)) {
      return res.status(404).json({ error: `Selected file does not exist: ${picked}` });
    }

    const stats = fs.statSync(picked);
    const parentDir = path.dirname(picked);
    saveLastMountDir(parentDir);

    return res.json({
      cancelled: false,
      selectedFilePath: picked,
      fileName: path.basename(picked),
      fileSize: stats.size,
      fileSizePretty: formatBytes(stats.size),
      directory: parentDir,
    });
  } catch (err) {
    console.error("[pickNativeFile]", err);
    res.status(500).json({ error: `File picker error: ${err.message}` });
  }
}

/**
 * Endpoint B: Directory File Listing (GET /api/databases/list-dir?dir=...)
 * Enumerates all .sql, .dump, and .tar files in the requested or remembered directory
 */
export async function listDirectoryFiles(req, res) {
  try {
    const rootDir = getRootDir();
    const defaultProjectDir = path.resolve(rootDir, "db/olist_brazilian_ecommerce");
    const userDownloadsDir = path.join(os.homedir(), "Downloads");
    const lastUsedDir = getLastMountDir();

    let targetDir = req.query.dir;

    if (!targetDir || targetDir === "last") {
      targetDir = lastUsedDir;
    } else if (targetDir === "project") {
      targetDir = defaultProjectDir;
    } else if (targetDir === "downloads") {
      targetDir = userDownloadsDir;
    } else {
      targetDir = path.resolve(targetDir);
    }

    if (!fs.existsSync(targetDir)) {
      targetDir = defaultProjectDir;
    }

    // Save active directory as last mount directory
    saveLastMountDir(targetDir);

    const entries = fs.readdirSync(targetDir, { withFileTypes: true });
    const files = [];

    for (const entry of entries) {
      if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (ext === ".sql" || ext === ".dump" || ext === ".tar") {
          const fullPath = path.join(targetDir, entry.name);
          try {
            const stats = fs.statSync(fullPath);
            files.push({
              name: entry.name,
              path: fullPath,
              size: stats.size,
              sizePretty: formatBytes(stats.size),
              modified: stats.mtime,
              ext: ext,
              isDump: ext === ".dump" || ext === ".tar",
            });
          } catch (_) {}
        }
      }
    }

    // Sort by modified time descending
    files.sort((a, b) => new Date(b.modified) - new Date(a.modified));

    res.json({
      directory: targetDir,
      files,
      shortcuts: {
        lastUsed: lastUsedDir,
        projectDb: defaultProjectDir,
        downloads: userDownloadsDir,
      },
    });
  } catch (err) {
    console.error("[listDirectoryFiles]", err);
    res.status(500).json({ error: `Failed to list directory: ${err.message}` });
  }
}

/**
 * Endpoint C: Direct Local Path Mount (POST /api/databases/mount-local-path)
 * Restores directly from a verified local disk path without browser multipart upload overhead
 */
export async function mountLocalPath(req, res) {
  try {
    const { filePath, targetDbName } = req.body;
    if (!filePath || typeof filePath !== "string") {
      return res.status(400).json({ error: "Missing required 'filePath' parameter." });
    }

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: `File not found on local disk: ${filePath}` });
    }

    const rawTargetName = (targetDbName || path.parse(filePath).name || "imported_db")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "_")
      .replace(/^[0-9]+/, "db_$&")
      .slice(0, 30);

    const targetDb = `${rawTargetName}_session`;
    const ext = path.extname(filePath).toLowerCase();

    console.log(`[Local Mount] Restoring ${filePath} into "${targetDb}"...`);
    const { tableCount, missingExtensions, warnings } = await restoreFileIntoSessionDb(filePath, ext, targetDb);

    // Save directory as last mounted
    const parentDir = path.dirname(filePath);
    saveLastMountDir(parentDir);

    res.json({
      success: true,
      database: targetDb,
      tableCount,
      missingExtensions,
      warnings,
      directory: parentDir,
      message: `Database "${targetDb}" mounted successfully from local disk (${tableCount} tables).`,
    });
  } catch (err) {
    console.error("[mountLocalPath]", err);
    res.status(500).json({ error: `Mount failed: ${formatErrorMessage(err)}` });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Bundled Benchmark Presets (Olist, Northwind, Pagila)
// ─────────────────────────────────────────────────────────────────────────────
export async function getSampleDatasets(req, res) {
  try {
    const rootDir = getRootDir();

    const presets = [
      {
        id: "ecommerce",
        name: "Olist Brazilian E-Commerce",
        description: "366K rows · Real-world retail mutations, UUIDs, unindexed foreign keys, and missing primary key.",
        tag: "Primary E-Commerce Benchmark",
        size: "80 MB",
        tableCount: 5,
        targetDb: "ecommerce_session",
      },
      {
        id: "northwind",
        name: "Northwind Relational Benchmark",
        description: "Classic relational ERP schema · Hierarchical order items, products, suppliers, and customer relations.",
        tag: "Classic Relational ERP",
        size: "13 MB",
        tableCount: 14,
        targetDb: "northwind_session",
      },
      {
        id: "pagila",
        name: "Pagila DVD Rental Benchmark",
        description: "Official PostgreSQL benchmark · Temporal rental logs, film descriptions, payment ledgers, and categories.",
        tag: "Official PostgreSQL Benchmark",
        size: "11 MB",
        tableCount: 15,
        targetDb: "pagila_session",
      },
    ];

    res.json({ samples: presets });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function seedSampleDataset(req, res) {
  const { presetId, filename, targetName } = req.body;
  const id = (presetId || targetName || "").toLowerCase();

  try {
    await ensurePostgresRunning();
    const rootDir = getRootDir();
    const psqlBin = getPgBin("psql");
    const { host: pgHost, port: pgPort, user: pgUser, password: pgPass, sslmode } = getPgConnectionConfig();
    const env     = { ...process.env, PGPASSWORD: pgPass, ...(sslmode ? { PGSSLMODE: sslmode } : {}) };

    let targetDb = "";
    let sqlFiles = [];

    if (id.includes("northwind")) {
      targetDb = formatSessionDbName("northwind");
      const nwPath = path.join(rootDir, "db/samples/northwind_sample.sql");
      const nwFallback = path.join(rootDir, "db/samples/northwind_ml.sql");
      sqlFiles = [fs.existsSync(nwPath) ? nwPath : nwFallback];
    } else if (id.includes("pagila")) {
      targetDb = formatSessionDbName("pagila");
      const pSchema = path.join(rootDir, "db/samples/pagila_schema.sql");
      const pData   = path.join(rootDir, "db/samples/pagila_data.sql");
      sqlFiles = [pSchema, pData];
    } else {
      // Default: E-Commerce
      targetDb = formatSessionDbName("ecommerce");
      const olistSetup = path.join(rootDir, "db/setup.sql");
      const olistSql   = path.join(rootDir, "db/olist_brazilian_ecommerce/olist_ecommerce.sql");
      sqlFiles = [fs.existsSync(olistSetup) ? olistSetup : olistSql];
    }

    // 1. Drop previous session database (Zero Retained Database History)
    await cleanupPreviousSession();

    // 2. Recreate target session database fresh
    console.log(`[Preset Mount] Creating fresh session database "${targetDb}"...`);
    await adminQuery(`DROP DATABASE IF EXISTS "${targetDb}" WITH (FORCE);`);
    await adminQuery(`CREATE DATABASE "${targetDb}";`);

    // 3. Execute SQL files into new database
    for (const sqlFile of sqlFiles) {
      if (fs.existsSync(sqlFile)) {
        console.log(`[Preset Mount] Restoring ${path.basename(sqlFile)} into "${targetDb}"...`);
        await execFileAsync(
          psqlBin,
          ["-h", pgHost, "-p", pgPort, "-U", pgUser, "-d", targetDb, "-f", sqlFile],
          { env, timeout: 90000 }
        );
      }
    }

    // 4. Switch application pool & register active session
    await switchDatabase(targetDb);
    setCurrentSessionDatabase(targetDb);

    // 5. Automatic workload warmup
    await runDatabaseWarmup(targetDb);

    const tableCount = await countUserTables();

    res.json({
      success:    true,
      database:   targetDb,
      tableCount,
      message:    `Benchmark preset mounted cleanly into fresh database "${targetDb}" (${tableCount} tables).`,
    });
  } catch (err) {
    console.error("[seedSampleDataset]", err);
    res.status(500).json({ error: `Failed to mount benchmark preset: ${formatErrorMessage(err)}` });
  }
}
