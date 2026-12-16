import pg from "pg";
import fs from "fs";
import os from "os";
import path from "path";
import net from "net";
import crypto from "crypto";
import { AsyncLocalStorage } from "async_hooks";
import { execFile } from "child_process";
import { promisify } from "util";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

const __dbDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config();
dotenv.config({ path: path.join(__dbDir, ".env") });

const execFileAsync = promisify(execFile);
const { Pool } = pg;

export function formatErrorMessage(err) {
  if (!err) return "Unknown error";
  if (typeof err === "string") return err;
  if (err.message && err.message.trim()) return err.message.trim();
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    const inner = err.errors
      .map((e) => formatErrorMessage(e))
      .filter(Boolean);
    if (inner.length > 0) return inner.join("; ");
  }
  if (err.code) return `${err.code}${err.address ? ` (${err.address}:${err.port || ""})` : ""}`;
  return String(err);
}

// Parse optional DATABASE_URL (Render/Railway/Neon/Fly) while preserving explicit PG* overrides
let parsedUrl = null;
if (process.env.DATABASE_URL) {
  try {
    parsedUrl = new URL(process.env.DATABASE_URL);
  } catch (_) {}
}

const rawHost = process.env.PGHOST || parsedUrl?.hostname || "127.0.0.1";
const PG_HOST = rawHost === "localhost" ? "127.0.0.1" : rawHost;
const PG_PORT = parseInt(process.env.PGPORT || parsedUrl?.port || "5432", 10);
const PG_USER = process.env.PGUSER || (parsedUrl?.username ? decodeURIComponent(parsedUrl.username) : "postgres");
const PG_PASSWORD = process.env.PGPASSWORD || (parsedUrl?.password ? decodeURIComponent(parsedUrl.password) : "postgres123");
const urlDb = parsedUrl?.pathname && parsedUrl.pathname !== "/"
  ? decodeURIComponent(parsedUrl.pathname.slice(1))
  : "";
const PG_ADMIN_DB = process.env.PGADMINDATABASE || urlDb || "postgres";
const urlSsl = parsedUrl?.searchParams?.get("sslmode");
const USE_SSL =
  process.env.PGSSL === "true" ||
  process.env.PGSSLMODE === "require" ||
  urlSsl === "require";
const SSL_OPT = USE_SSL ? { rejectUnauthorized: false } : undefined;

// Per-browser isolated session state via AsyncLocalStorage
const _sessionStorage = new AsyncLocalStorage();
const _sessions = new Map();
const MAX_ACTIVE_SESSIONS = 10;
const SESSION_IDLE_TTL_MS = 30 * 60 * 1000; // 30 minutes idle cleanup
const switchListeners = new Set();

export function normalizeSessionId(rawId) {
  const cleaned = String(rawId || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 48);
  return cleaned || "default";
}

export function getCurrentSessionId() {
  return _sessionStorage.getStore() || "default";
}

export function getSessionDbPrefix(sessionId = getCurrentSessionId()) {
  const sid = normalizeSessionId(sessionId);
  if (sid === "default") return null;
  const shortHash = crypto.createHash("sha256").update(sid).digest("hex").slice(0, 8);
  return `s_${shortHash}_`;
}

export function formatSessionDbName(rawTargetName, sessionId = getCurrentSessionId()) {
  const prefix = getSessionDbPrefix(sessionId);
  const clean = String(rawTargetName || "imported_db")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/^[0-9]+/, "db_$&") || "imported_db";
  if (!prefix) {
    return `${clean.slice(0, 50)}_session`;
  }
  const maxBody = Math.max(8, 63 - prefix.length - "_session".length);
  return `${prefix}${clean.slice(0, maxBody)}_session`;
}

function getSessionState(sessionId = getCurrentSessionId()) {
  const sid = normalizeSessionId(sessionId);
  let st = _sessions.get(sid);
  if (!st) {
    st = {
      id: sid,
      currentDbName: sid === "default" ? (process.env.PGDATABASE || null) : null,
      currentSessionDb: null,
      pool: null,
      lastActiveAt: Date.now(),
    };
    _sessions.set(sid, st);
    if (_sessions.size > MAX_ACTIVE_SESSIONS) {
      evictOldestIdleSession(sid);
    }
  } else {
    st.lastActiveAt = Date.now();
  }
  return st;
}

function getSessionPool(sessionId = getCurrentSessionId()) {
  const st = getSessionState(sessionId);
  if (!st.pool) {
    st.pool = createPool(st.currentDbName || PG_ADMIN_DB, st.id === "default" ? 10 : 5);
  }
  return st.pool;
}

export function runWithSession(sessionId, fn) {
  const sid = normalizeSessionId(sessionId);
  getSessionState(sid);
  return _sessionStorage.run(sid, fn);
}

async function evictSession(st) {
  if (!st || st.id === "default") return;
  _sessions.delete(st.id);
  const dbToDrop = st.currentSessionDb || (st.currentDbName?.endsWith("_session") ? st.currentDbName : null);
  const oldPool = st.pool;
  st.pool = null;
  st.currentDbName = null;
  st.currentSessionDb = null;
  if (oldPool) {
    await oldPool.end().catch(() => {});
  }
  if (dbToDrop) {
    await forceDropDatabase(dbToDrop).catch(() => {});
  }
}

function evictOldestIdleSession(exceptSid = null) {
  let oldest = null;
  for (const st of _sessions.values()) {
    if (st.id === "default" || st.id === exceptSid) continue;
    if (!oldest || st.lastActiveAt < oldest.lastActiveAt) {
      oldest = st;
    }
  }
  if (oldest) {
    evictSession(oldest).catch(() => {});
  }
}

const _reaperTimer = setInterval(() => {
  const now = Date.now();
  for (const st of [..._sessions.values()]) {
    if (st.id !== "default" && now - st.lastActiveAt > SESSION_IDLE_TTL_MS) {
      evictSession(st).catch(() => {});
    }
  }
}, 5 * 60 * 1000);
if (typeof _reaperTimer.unref === "function") _reaperTimer.unref();

// Tracks seq_scan increments caused exclusively by ephemeral transaction-rollback
// CREATE INDEX rehearsals so PostgreSQL non-transactional stats never skew health or NWB.
const _rehearsalSeqScanOffsets = new Map();
const _tableIsolationQueues = new Map();
const _activeIsolationPromises = new Map(); // dbName -> Set<Promise>
const _activeStatReaders = new Map();      // dbName -> Set<Promise>

export function addRehearsalSeqScanOffset(dbName, schemaName, tableName, delta = 0) {
  const cleanDelta = Math.max(0, parseInt(delta || 0, 10));
  if (!dbName || !tableName || cleanDelta === 0) return;
  const key = `${dbName}:${schemaName || "public"}.${tableName}`;
  _rehearsalSeqScanOffsets.set(key, (_rehearsalSeqScanOffsets.get(key) || 0) + cleanDelta);
}

export function getRehearsalSeqScanOffset(dbName, schemaName, tableName) {
  if (!dbName || !tableName) return 0;
  const key = `${dbName}:${schemaName || "public"}.${tableName}`;
  return _rehearsalSeqScanOffsets.get(key) || 0;
}

export function clearRehearsalSeqScanOffsets(dbName = null) {
  if (!dbName) {
    _rehearsalSeqScanOffsets.clear();
    return;
  }
  const prefix = `${dbName}:`;
  for (const key of [..._rehearsalSeqScanOffsets.keys()]) {
    if (key.startsWith(prefix)) _rehearsalSeqScanOffsets.delete(key);
  }
}

/**
 * Waits for all in-flight isolated diagnostic/rehearsal table operations on dbName
 * to finish and record their seq_scan offsets before health telemetry snapshots stats.
 */
export async function waitForActiveSeqScanIsolations(dbName = getCurrentDatabase()) {
  if (!dbName) return;
  while (true) {
    const activeSet = _activeIsolationPromises.get(dbName);
    if (!activeSet || activeSet.size === 0) break;
    await Promise.allSettled([...activeSet]);
  }
}

/**
 * Coordinates with active seq_scan isolations so pg_stat_user_tables queries and
 * offset subtractions run at a consistent barrier without overlapping rehearsals.
 */
export async function runWithStatReaderLock(dbName = getCurrentDatabase(), fn) {
  const targetDb = dbName || getCurrentDatabase() || "";
  let readers = _activeStatReaders.get(targetDb);
  if (!readers) {
    readers = new Set();
    _activeStatReaders.set(targetDb, readers);
  }
  let releaseReader;
  const readerPromise = new Promise((resolve) => {
    releaseReader = resolve;
  });
  readers.add(readerPromise);
  try {
    await waitForActiveSeqScanIsolations(targetDb);
    return await fn();
  } finally {
    readers.delete(readerPromise);
    releaseReader();
  }
}

/**
 * Runs an internal diagnostic/rehearsal function on a single table while serializing
 * access per table and isolating any PostgreSQL pg_stat_user_tables.seq_scan increments.
 */
export async function runWithSeqScanIsolation(schemaName, tableName, fn) {
  const dbName = getCurrentDatabase() || "";
  const key = `${dbName}:${schemaName || "public"}.${tableName || ""}`;

  // Wait if a health/NWB stat reader is currently taking an atomic snapshot
  while (true) {
    const readers = _activeStatReaders.get(dbName);
    if (!readers || readers.size === 0) break;
    await Promise.allSettled([...readers]);
  }

  let releaseQueue;
  const prevLock = _tableIsolationQueues.get(key) || Promise.resolve();
  const nextLock = new Promise((resolve) => {
    releaseQueue = resolve;
  });
  _tableIsolationQueues.set(key, nextLock);

  let activeSet = _activeIsolationPromises.get(dbName);
  if (!activeSet) {
    activeSet = new Set();
    _activeIsolationPromises.set(dbName, activeSet);
  }

  let runPromise;
  runPromise = (async () => {
    await prevLock.catch(() => {});
    const client = await getSessionPool().connect();
    let preSeq = 0;
    try {
      await client.query("SELECT pg_stat_force_next_flush()").catch(() => {});
      await client.query("SELECT pg_stat_clear_snapshot()").catch(() => {});
      const r0 = await client.query(
        `SELECT COALESCE(seq_scan, 0) AS seq FROM pg_stat_user_tables WHERE schemaname = $1 AND relname = $2 LIMIT 1`,
        [schemaName, tableName]
      ).catch(() => ({ rows: [] }));
      preSeq = parseInt(r0.rows[0]?.seq || 0, 10);
      return await fn(client);
    } finally {
      await client.query("SELECT pg_stat_force_next_flush()").catch(() => {});
      await client.query("SELECT pg_stat_clear_snapshot()").catch(() => {});
      const r1 = await client.query(
        `SELECT COALESCE(seq_scan, 0) AS seq FROM pg_stat_user_tables WHERE schemaname = $1 AND relname = $2 LIMIT 1`,
        [schemaName, tableName]
      ).catch(() => ({ rows: [] }));
      const postSeq = parseInt(r1.rows[0]?.seq || 0, 10);
      if (postSeq > preSeq) {
        addRehearsalSeqScanOffset(dbName, schemaName, tableName, postSeq - preSeq);
      }
      client.release();
    }
  })().finally(() => {
    activeSet.delete(runPromise);
    releaseQueue();
    if (_tableIsolationQueues.get(key) === nextLock) {
      _tableIsolationQueues.delete(key);
    }
  });

  activeSet.add(runPromise);
  return runPromise;
}

// Dedicated Admin Pool (always pinned to PG_ADMIN_DB, e.g. "postgres" or Neon "neondb")
const adminPool = new Pool({
  host:     PG_HOST,
  port:     PG_PORT,
  database: PG_ADMIN_DB,
  user:     PG_USER,
  password: PG_PASSWORD,
  ssl:      SSL_OPT,
  max:      3,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 10000,
});

adminPool.on("error", (err) => {
  console.error("[AdminPool] Unexpected error on idle admin client:", formatErrorMessage(err));
});

function createPool(database, maxConns = 10) {
  const p = new Pool({
    host:     PG_HOST,
    port:     PG_PORT,
    database,
    user:     PG_USER,
    password: PG_PASSWORD,
    ssl:                     SSL_OPT,
    max:                     maxConns,
    idleTimeoutMillis:       30000,
    connectionTimeoutMillis: 10000,
    statement_timeout:       8000,
  });

  p.on("error", (err) => {
    console.error(`[Pool:${database}] Unexpected error on idle client:`, formatErrorMessage(err));
  });

  return p;
}

function isPortOpen(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;
    const finish = (open) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
    sock.connect(port, host);
  });
}

let pgBootPromise = null;

/**
 * Ensures local PostgreSQL 16 is reachable; if port is closed and the local
 * portable installation exists under %USERPROFILE%\postgresql16, starts it.
 */
export async function ensurePostgresRunning() {
  try {
    await adminPool.query("SELECT 1");
    return true;
  } catch (probeErr) {
    if (pgBootPromise) return pgBootPromise;

    pgBootPromise = (async () => {
      const open = await isPortOpen(PG_HOST, PG_PORT);
      if (!open) {
        const pgBase = path.join(os.homedir(), "postgresql16");
        const pgCtl = path.join(pgBase, "pgsql", "bin", "pg_ctl.exe");
        const pgData = path.join(pgBase, "data");
        const pgLog = path.join(pgBase, "pg.log");

        if (fs.existsSync(pgCtl) && fs.existsSync(pgData)) {
          const pidFile = path.join(pgData, "postmaster.pid");
          if (fs.existsSync(pidFile)) {
            try { fs.unlinkSync(pidFile); } catch (_) {}
          }
          console.log("[DB] PostgreSQL 16 is stopped — auto-starting local portable instance...");
          try {
            await execFileAsync(pgCtl, ["-D", pgData, "-l", pgLog, "-w", "-t", "20", "start"], { timeout: 25000 });
          } catch (startErr) {
            console.warn("[DB] pg_ctl start warning:", formatErrorMessage(startErr));
          }
        } else {
          throw new Error(
            `PostgreSQL is not reachable on ${PG_HOST}:${PG_PORT} (${formatErrorMessage(probeErr)}). Please start PostgreSQL 16.`
          );
        }
      }

      // Verify SQL connectivity after startup attempt
      for (let i = 0; i < 10; i++) {
        try {
          const res = await adminPool.query("SELECT NOW() AS now, current_database() AS db");
          console.log(`[DB] PostgreSQL ready at ${res.rows[0].now}`);
          return true;
        } catch (retryErr) {
          if (i === 9) {
            throw new Error(
              `PostgreSQL failed to accept connections on ${PG_HOST}:${PG_PORT}: ${formatErrorMessage(retryErr)}`
            );
          }
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      return true;
    })().finally(() => {
      pgBootPromise = null;
    });

    return pgBootPromise;
  }
}

// Initial connection probe (auto-starts portable PG16 if needed)
ensurePostgresRunning()
  .catch(err => console.error("[DB] Initial PostgreSQL connection check failed:", formatErrorMessage(err)));

export function getAdminDatabase() {
  return PG_ADMIN_DB;
}

export function getCurrentDatabase() {
  return getSessionState().currentDbName;
}

export function getCurrentSessionDatabase() {
  return getSessionState().currentSessionDb;
}

export function setCurrentSessionDatabase(dbName) {
  getSessionState().currentSessionDb = dbName;
}

export function onDatabaseSwitch(listener) {
  switchListeners.add(listener);
  return () => switchListeners.delete(listener);
}

/**
 * Execute administrative commands on the root "postgres" database
 */
export async function adminQuery(text, params) {
  const client = await adminPool.connect();
  try {
    return await client.query(text, params);
  } finally {
    client.release();
  }
}

/**
 * Safely drop a database forcibly using the admin pool
 */
export async function forceDropDatabase(dbName) {
  if (!dbName || typeof dbName !== "string") return false;
  const clean = dbName.trim().toLowerCase();
  if (["postgres", "template0", "template1", PG_ADMIN_DB.toLowerCase()].includes(clean)) {
    return false;
  }
  try {
    // Terminate existing connections first
    await adminPool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid();`,
      [clean]
    );
    try {
      await adminPool.query(`DROP DATABASE IF EXISTS "${clean}" WITH (FORCE);`);
    } catch (_) {
      await adminPool.query(`DROP DATABASE IF EXISTS "${clean}";`);
    }
    console.log(`[DB] Forcibly dropped ephemeral database: "${clean}"`);
    return true;
  } catch (err) {
    console.warn(`[DB] Failed to drop database "${clean}":`, err.message);
    return false;
  }
}

/**
 * Switch the application connection pool to target database
 */
export async function switchDatabase(newDbName) {
  if (!newDbName || typeof newDbName !== "string") {
    throw new Error("Invalid database name provided");
  }
  const cleanName = newDbName.trim();
  const sid = getCurrentSessionId();
  const st = getSessionState(sid);

  if (cleanName === st.currentDbName && st.pool) {
    return { success: true, database: st.currentDbName, changed: false };
  }

  // Create candidate pool and test connection
  const candidatePool = createPool(cleanName, sid === "default" ? 10 : 5);
  try {
    const testRes = await candidatePool.query("SELECT current_database() AS db");
    if (testRes.rows[0]?.db !== cleanName) {
      throw new Error(`Connected database mismatch: expected ${cleanName}`);
    }
  } catch (err) {
    await candidatePool.end().catch(() => {});
    throw new Error(`Failed to switch to database "${cleanName}": ${err.message}`);
  }

  // Gracefully drain existing session pool
  const oldPool = st.pool;
  st.pool = candidatePool;
  st.currentDbName = cleanName;
  clearRehearsalSeqScanOffsets(cleanName);

  if (oldPool) {
    oldPool.end().catch(err => console.warn("[DB] Error draining old pool:", err.message));
  }
  console.log(`[DB:${sid}] Active database pool switched to: ${st.currentDbName}`);

  // Notify listeners (e.g. cache invalidation scoped to this session)
  for (const listener of switchListeners) {
    try {
      listener(st.currentDbName, sid);
    } catch (e) {
      console.error("[DB] Switch listener error:", e);
    }
  }

  return { success: true, database: st.currentDbName, changed: true };
}

export async function getExtensions() {
  try {
    const res = await getSessionPool().query(
      `SELECT extname FROM pg_extension WHERE extname IN ('pg_stat_statements','hypopg')`
    );
    return res.rows.map(r => r.extname);
  } catch (_) {
    return [];
  }
}

export async function query(text, params) {
  const client = await getSessionPool().connect();
  try {
    return await client.query(text, params);
  } finally {
    client.release();
  }
}

export async function withClient(fn) {
  const client = await getSessionPool().connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export function quoteTable(schema, table) {
  const s = (schema || "public").replace(/"/g, '""');
  const t = String(table).replace(/"/g, '""');
  return `"${s}"."${t}"`;
}

export function formatTableLabel(schema, table) {
  return schema && schema !== "public" ? `${schema}.${table}` : table;
}

export function parseTableRef(ref) {
  const str = String(ref || "").replace(/"/g, "").trim();
  if (str.includes(".")) {
    const [schema, ...rest] = str.split(".");
    return { schema: schema || "public", table: rest.join(".") };
  }
  return { schema: "public", table: str };
}

export function getPgBin(binaryName) {
  const isWin = process.platform === "win32";
  const baseName = binaryName.replace(/\.exe$/i, "");
  const platformBin = isWin ? `${baseName}.exe` : baseName;

  const customPath = process.env.PGBIN;
  if (customPath) {
    const candidate = path.join(customPath, platformBin);
    if (fs.existsSync(candidate)) return candidate;
  }

  const candidates = isWin
    ? [
        path.join(os.homedir(), "postgresql16", "pgsql", "bin", platformBin),
        path.join("C:\\Program Files\\PostgreSQL\\16\\bin", platformBin),
        path.join("C:\\Program Files\\PostgreSQL\\15\\bin", platformBin),
      ]
    : [
        path.join("/usr/lib/postgresql/16/bin", platformBin),
        path.join("/usr/lib/postgresql/15/bin", platformBin),
        path.join("/opt/homebrew/opt/postgresql@16/bin", platformBin),
        path.join("/usr/local/bin", platformBin),
      ];

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  return platformBin;
}

export function getPgConnectionConfig() {
  return {
    host: PG_HOST,
    port: String(PG_PORT),
    user: PG_USER,
    password: PG_PASSWORD,
    sslmode: USE_SSL ? "require" : undefined,
    adminDatabase: PG_ADMIN_DB,
  };
}

// Session-aware proxy so existing callers using pool.connect() / pool.query() automatically use the active browser session pool
const pool = new Proxy({}, {
  get(_target, prop) {
    const p = getSessionPool();
    const val = p[prop];
    return typeof val === "function" ? val.bind(p) : val;
  },
});

export { pool, adminPool };
export default pool;
