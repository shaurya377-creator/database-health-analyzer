import "dotenv/config";
import express from "express";
import cors    from "cors";
import { getHealth }        from "./controllers/healthScoreController.js";
import { getAntiPatterns }  from "./controllers/antipatternController.js";
import { getSlowQueries }   from "./controllers/queryController.js";
import { runSimulation, getPresets } from "./controllers/simulationController.js";
import {
  getAutoTuningRecommendations,
  getCommittedHistory,
  commitApprovedIndexes,
  rollbackCommittedIndex,
  exportOptimizedDatabase,
} from "./controllers/autoTunerController.js";
import { getChatStatus, handleChatMessage } from "./controllers/chatController.js";
import { initMLModels, isMLReady } from "./services/mlService.js";
import { ensurePostgresRunning, formatErrorMessage, getCurrentDatabase, runWithSession } from "./db.js";
import os from "os";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import multer from "multer";
import { 
  getDatabases, 
  switchDatabaseEndpoint, 
  uploadAndRestoreDatabase, 
  pickNativeFile,
  listDirectoryFiles,
  mountLocalPath,
  getSampleDatasets, 
  seedSampleDataset 
} from "./controllers/databaseController.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app  = express();
const PORT = process.env.PORT || 5000;

// Configure multer for temp file uploads (up to 500MB)
const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 500 * 1024 * 1024 } });

const allowedOrigins = (process.env.CORS_ORIGIN || "*")
  .split(",")
  .map((s) => s.trim().replace(/\/+$/, ""))
  .filter(Boolean);

app.use(cors({
  origin: allowedOrigins.length === 0 || allowedOrigins.includes("*")
    ? "*"
    : (origin, callback) => {
        if (!origin) return callback(null, true);
        const normalized = origin.replace(/\/+$/, "");
        return callback(null, allowedOrigins.includes(normalized));
      },
  allowedHeaders: ["Content-Type", "X-Session-Id"],
  exposedHeaders: ["Content-Disposition", "X-Export-Database"],
}));
app.use(express.json({ limit: "2mb" }));

// ── Per-browser isolated session middleware ───────────────────────────────────
app.use((req, _res, next) => {
  const sid = req.get("x-session-id") || req.query.sessionId || "default";
  runWithSession(sid, () => next());
});

// ── Logging middleware ────────────────────────────────────────────────────────
app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    const ms = Date.now() - start;
    console.log(`${req.method} ${req.path} → ${res.statusCode} (${ms}ms)`);
  });
  next();
});

// ── Module 1: Database Switcher & Importer Routes ────────────────────────────
app.get("/api/databases", getDatabases);
app.post("/api/databases/switch", switchDatabaseEndpoint);
app.post("/api/databases/upload-and-restore", upload.single("dumpFile"), uploadAndRestoreDatabase);
app.post("/api/databases/pick-native-file", pickNativeFile);
app.get("/api/databases/list-dir", listDirectoryFiles);
app.post("/api/databases/mount-local-path", mountLocalPath);
app.get("/api/databases/samples", getSampleDatasets);
app.post("/api/databases/seed-sample", seedSampleDataset);

// ── Module 2: Static Design Auditor (5 Fault Classes) ─────────────────────────
app.get("/api/antipatterns",     getAntiPatterns);

// ── Module 3: Composite Health Score Engine (4x25 pts) ────────────────────────
app.get("/api/health",           getHealth);
app.get("/api/overview",         getHealth); // alias

// ── Module 4: Autonomous Workload Simulation & NWB Engine ─────────────────────
app.get("/api/autotuner",            getAutoTuningRecommendations);
app.get("/api/autotuner/candidates", getAutoTuningRecommendations); // alias used by Overview, Export & tests
app.get("/api/autotuner/committed",  getCommittedHistory);
app.post("/api/autotuner/commit",    commitApprovedIndexes);
app.post("/api/autotuner/rollback",  rollbackCommittedIndex);
app.get("/api/autotuner/export-db",  exportOptimizedDatabase);
app.post("/api/simulate",            runSimulation);
app.get("/api/simulate/presets", getPresets);

// ── Module 5 / Tab 4: Query Listing Telemetry ─────────────────────────────────
app.get("/api/queries/slow",     getSlowQueries);
app.get("/api/slowqueries",      getSlowQueries); // alias

// ── Module 6: Read-Only AI Consultation & Diagnostic Explainer ────────────────
app.get("/api/chat/status",      getChatStatus);
app.post("/api/chat",            handleChatMessage);

// ── Deployment Healthcheck (O(1) non-blocking liveness probe) ─────────────────
app.get("/api/healthz", (_req, res) => {
  res.json({
    ok: true,
    database: getCurrentDatabase(),
    mlReady: isMLReady(),
  });
});

// ── Static Production Frontend Bundle (when dist/ exists in production/build) ──
const distDir = path.resolve(__dirname, "../dist");
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get(/^(?!\/api(?:\/|$)).*/, (_req, res, next) => {
    const indexHtml = path.join(distDir, "index.html");
    if (fs.existsSync(indexHtml)) return res.sendFile(indexHtml);
    next();
  });
}

// ── 404 & Error Handler ───────────────────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: `Route not found: ${req.path}` }));

app.use((err, req, res, next) => {
  console.error("[Server Error]", err.stack || err);
  res.status(500).json({ error: formatErrorMessage(err) });
});

async function bootstrap() {
  // Initialise ML inference sessions and PostgreSQL BEFORE binding HTTP port
  await initMLModels();
  try {
    await ensurePostgresRunning();
  } catch (pgErr) {
    console.error("[Server] PostgreSQL auto-start failed:", formatErrorMessage(pgErr));
  }

  app.listen(PORT, () => {
  console.log(`
  ██████╗ ██████╗     ██╗  ██╗███████╗ █████╗ ██╗  ████████╗██╗  ██╗
  ██╔══██╗██╔══██╗    ██║  ██║██╔════╝██╔══██╗██║  ╚══██╔══╝██║  ██║
  ██║  ██║██████╔╝    ███████║█████╗  ███████║██║     ██║   ███████║
  ██║  ██║██╔══██╗    ██╔══██║██╔══╝  ██╔══██║██║     ██║   ██╔══██║
  ██████╔╝██████╔╝    ██║  ██║███████╗██║  ██║███████╗██║   ██║  ██║
  ╚═════╝ ╚═════╝     ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝  ╚═╝
  
  🚀 Database Health Analyzer with Workload Simulation
  ─────────────────────────────────────────────────────
     Port:     http://localhost:${PORT}
     
     [Module 1] GET  /api/databases          — Dynamic DB Enumeration
     [Module 1] POST /api/databases/switch   — Local Database Switcher
     [Module 2] GET  /api/antipatterns      — 5 Fault Classes Scanner
     [Module 3] GET  /api/health            — Composite 4x25 Health Score
     [Module 4] GET  /api/autotuner         — Autonomous NWB Rehearsal
     [Module 4] POST /api/simulate          — Single Statement Rehearsal
     [Module 5] GET  /api/queries/slow      — pg_stat_statements Telemetry
  `);
  });
}

bootstrap();