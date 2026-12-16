/**
 * server/services/mlService.js
 * ============================
 * ONNX-backed ML inference service for NWB (Net Workload Benefit) estimation.
 *
 * Replaces two static heuristics in autoTunerService.js:
 *   - COST_TO_MS = 0.1          →  Model A: read_regressor.onnx
 *   - INDEX_WRITE_OVERHEAD_MS = 3.0  →  Model B: write_regressor.onnx
 *
 * Usage:
 *   import { initMLModels, predictNWBMetrics } from './mlService.js';
 *   await initMLModels();   // call once at server startup
 *   const metrics = await predictNWBMetrics({ ... });
 */

import * as ort from "onnxruntime-node";
import path from "path";
import { fileURLToPath } from "url";
import { query, parseTableRef } from "../db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

const MODELS_DIR = path.join(__dirname, "..", "models");
const READ_MODEL_PATH  = path.join(MODELS_DIR, "read_regressor.onnx");
const WRITE_MODEL_PATH = path.join(MODELS_DIR, "write_regressor.onnx");

// Singleton inference sessions
let readSession  = null;
let writeSession = null;
let mlReady      = false;

// Fallback heuristic constants (used if ONNX models not available)
const FALLBACK_COST_TO_MS          = 0.1;
const FALLBACK_WRITE_OVERHEAD_MS   = 3.0;

// Type category encoding (mirrors Python training pipeline)
const TYPCATEGORY_MAP = { N: 1, S: 2, D: 3 };
function encodeTypeCategory(cat) {
  return TYPCATEGORY_MAP[cat] ?? 4;
}

// ─────────────────────────────────────────────────────────────────────────────
// Initialisation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Load both ONNX models into singleton InferenceSessions.
 * Call once at server startup (before app.listen).
 * Gracefully falls back to heuristics if models are missing.
 */
export async function initMLModels() {
  const fs = await import("fs");

  const readExists  = fs.existsSync(READ_MODEL_PATH);
  const writeExists = fs.existsSync(WRITE_MODEL_PATH);

  if (!readExists || !writeExists) {
    console.warn(
      "[mlService] ONNX models not found — falling back to heuristic constants.",
      "\n  Run: python ml/setup_benchmarks.py && python ml/generate_training_data.py && python ml/train_models.py"
    );
    return;
  }

  try {
    readSession  = await ort.InferenceSession.create(READ_MODEL_PATH,  { executionProviders: ["cpu"] });
    writeSession = await ort.InferenceSession.create(WRITE_MODEL_PATH, { executionProviders: ["cpu"] });
    mlReady      = true;
    console.log("[mlService] ✅ ML models loaded successfully.");
    console.log(`  Read model:  ${path.basename(READ_MODEL_PATH)}`);
    console.log(`  Write model: ${path.basename(WRITE_MODEL_PATH)}`);
    console.log(`  Read inputs:  ${readSession.inputNames.join(", ")}`);
    console.log(`  Write inputs: ${writeSession.inputNames.join(", ")}`);
  } catch (err) {
    console.error("[mlService] Failed to load ONNX models:", err.message);
    console.warn("[mlService] Falling back to heuristic constants.");
    mlReady = false;
  }
}

export function isMLReady() {
  return mlReady;
}

// ─────────────────────────────────────────────────────────────────────────────
// Feature extraction from pg_stats
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Query pg_stats and pg_attribute for the target column's statistical features.
 * @param {string} tableName
 * @param {string} columnName
 * @param {number} nLiveTup   - row count for ratio normalisation
 * @returns {Promise<ColumnStats>}
 */
async function fetchColumnStats(tableName, columnName, nLiveTup, schemaName = null) {
  const DEFAULT = {
    avgWidth:      8,
    nDistinctRatio: 0.5,
    nullFrac:       0.0,
    absCorrelation: 0.5,
    typeCategory:   1,   // numeric default
  };

  try {
    const parsed = parseTableRef(tableName);
    const schema = schemaName || parsed.schema || "public";
    const tbl = parsed.table;

    const res = await query(`
      SELECT
        COALESCE(s.avg_width,    8)    AS avg_width,
        COALESCE(ABS(s.n_distinct), 0) AS n_distinct_abs,
        COALESCE(s.null_frac,    0.0)  AS null_frac,
        COALESCE(ABS(s.correlation), 0.5) AS abs_correlation,
        COALESCE(t.typcategory, 'N')   AS typcategory
      FROM pg_stats s
      JOIN pg_namespace n ON n.nspname = s.schemaname
      JOIN pg_class c ON c.relname = s.tablename AND c.relnamespace = n.oid
      JOIN pg_attribute a
        ON a.attrelid = c.oid
       AND a.attname  = s.attname
      JOIN pg_type t ON t.oid = a.atttypid
      WHERE s.schemaname = $1
        AND s.tablename  = $2
        AND s.attname    = $3
      LIMIT 1
    `, [schema, tbl, columnName]);

    if (!res.rows.length) return DEFAULT;

    const r = res.rows[0];
    const nDist = parseFloat(r.n_distinct_abs);
    const nLive = Math.max(nLiveTup, 1);
    const nDistinctRatio = Math.min(1.0, nDist <= nLive ? nDist / nLive : 1.0);

    return {
      avgWidth:       parseInt(r.avg_width)        || DEFAULT.avgWidth,
      nDistinctRatio: isNaN(nDistinctRatio)         ? DEFAULT.nDistinctRatio : nDistinctRatio,
      nullFrac:       parseFloat(r.null_frac)       || DEFAULT.nullFrac,
      absCorrelation: parseFloat(r.abs_correlation) || DEFAULT.absCorrelation,
      typeCategory:   encodeTypeCategory(r.typcategory),
    };
  } catch (err) {
    console.warn(`[mlService] pg_stats lookup failed for ${tableName}.${columnName}:`, err.message);
    return DEFAULT;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ONNX inference helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Run a single-row inference on a session.
 * @param {ort.InferenceSession} session
 * @param {number[]} featureValues - array of floats in feature order
 * @returns {Promise<number>} scalar prediction
 */
async function runInference(session, featureValues) {
  const inputName = session.inputNames[0];
  const n = featureValues.length;
  const tensor = new ort.Tensor("float32", Float32Array.from(featureValues), [1, n]);
  const feeds   = { [inputName]: tensor };
  const results = await session.run(feeds);
  const outputName = session.outputNames[0];
  const output = results[outputName];
  // Regression output: first element of flat data
  return output.data[0];
}

// ─────────────────────────────────────────────────────────────────────────────
// Primary export
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Predict NWB metrics for a candidate index using ML models.
 *
 * @param {object} params
 * @param {number} params.plannerCostDelta  - C_before - C_after (planner cost units)
 * @param {number} params.tablePages        - relpages for the target table
 * @param {number} params.nLiveTup          - estimated live row count
 * @param {number} params.bufferHitRatio    - cache hit ratio [0, 1]
 * @param {string} params.targetTable       - table name for pg_stats lookup
 * @param {string} params.targetColumn      - primary index column name
 *
 * @returns {Promise<NWBMetrics>}
 */
export async function predictNWBMetrics({
  plannerCostDelta = 0,
  tablePages       = 100,
  nLiveTup         = 1000,
  bufferHitRatio   = 0.9,
  targetSchema     = null,
  targetTable      = null,
  targetColumn     = null,
}) {
  // ── Fallback path ───────────────────────────────────────────────────────────
  if (!mlReady) {
    const readSaved = Math.max(0, plannerCostDelta * FALLBACK_COST_TO_MS);
    return {
      predictedReadSavedMs:         readSaved,
      predictedWritePenaltyPerTupleMs: FALLBACK_WRITE_OVERHEAD_MS,
      usedFallback:                 true,
      featureAttribution: {
        columnWidthBytes:        8,
        cardinalityRatio:        0.5,
        correlation:             0.5,
        hardwareCalibrationFactor: 1.0,
      },
    };
  }

  // ── Fetch live column stats ─────────────────────────────────────────────────
  let colStats = {
    avgWidth: 8, nDistinctRatio: 0.5, nullFrac: 0.0,
    absCorrelation: 0.5, typeCategory: 1,
  };

  if (targetTable && targetColumn) {
    colStats = await fetchColumnStats(targetTable, targetColumn, nLiveTup, targetSchema);
  }

  // ── Model A: Read Latency Regressor ────────────────────────────────────────
  // Features: [planner_cost_delta, table_pages, n_live_tup, buffer_hit_ratio, avg_width, n_distinct_ratio]
  const readFeatures = [
    plannerCostDelta,
    tablePages,
    nLiveTup,
    bufferHitRatio,
    colStats.avgWidth,
    colStats.nDistinctRatio,
  ];

  // ── Model B: Write Penalty Regressor ───────────────────────────────────────
  // Features: [avg_width, n_distinct_ratio, abs_correlation, type_category, n_live_tup]
  const writeFeatures = [
    colStats.avgWidth,
    colStats.nDistinctRatio,
    colStats.absCorrelation,
    colStats.typeCategory,
    nLiveTup,
  ];

  let predictedReadSavedMs         = 0;
  let predictedWritePenaltyPerTupleMs = FALLBACK_WRITE_OVERHEAD_MS;

  try {
    const t0 = Date.now();

    const [rawRead, rawWrite] = await Promise.all([
      runInference(readSession,  readFeatures),
      runInference(writeSession, writeFeatures),
    ]);

    const inferenceMs = Date.now() - t0;
    if (inferenceMs > 10) {
      console.warn(`[mlService] Inference took ${inferenceMs}ms (target <2ms). Consider model pruning.`);
    }

    // Ensure realistic non-negative read savings and preserve small INT write scaling (0.002-10ms)
    const minReadSaved = plannerCostDelta > 0
      ? Math.max(0.02, Math.min(plannerCostDelta * 0.004, 0.25))
      : 0;
    predictedReadSavedMs            = Math.max(minReadSaved, rawRead);
    predictedWritePenaltyPerTupleMs = Math.max(0.002, Math.min(10.0, rawWrite));

  } catch (err) {
    console.error("[mlService] Inference error — falling back:", err.message);
    predictedReadSavedMs         = Math.max(0, plannerCostDelta * FALLBACK_COST_TO_MS);
    predictedWritePenaltyPerTupleMs = FALLBACK_WRITE_OVERHEAD_MS;
  }

  // Hardware calibration factor: ratio of ML-predicted vs heuristic
  const heuristicRead = Math.max(0.001, plannerCostDelta * FALLBACK_COST_TO_MS);
  const hardwareCalibrationFactor = parseFloat(
    (predictedReadSavedMs / heuristicRead).toFixed(3)
  );

  return {
    predictedReadSavedMs:            parseFloat(predictedReadSavedMs.toFixed(4)),
    predictedWritePenaltyPerTupleMs: parseFloat(predictedWritePenaltyPerTupleMs.toFixed(4)),
    usedFallback:                    false,
    featureAttribution: {
      columnWidthBytes:        colStats.avgWidth,
      cardinalityRatio:        colStats.nDistinctRatio,
      correlation:             colStats.absCorrelation,
      hardwareCalibrationFactor,
    },
  };
}

/**
 * @typedef {Object} NWBMetrics
 * @property {number}  predictedReadSavedMs            - Predicted ms saved per read query
 * @property {number}  predictedWritePenaltyPerTupleMs - Predicted write penalty per row written
 * @property {boolean} usedFallback                    - True if heuristics were used
 * @property {object}  featureAttribution              - Debug feature values
 */
