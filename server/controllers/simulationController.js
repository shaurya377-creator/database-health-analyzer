import { simulateSingleStatement } from "../services/autoTunerService.js";

/**
 * simulationController.js
 * Handles single-statement simulation requests triggered from the Query Listing table.
 */
export async function runSimulation(req, res) {
  const { query: targetQuery, table } = req.body;

  if (!targetQuery) {
    return res.status(400).json({ error: "Missing required parameter: query" });
  }

  // Reject destructive DDL/DML keywords
  const forbidden = /;\s*(drop|truncate|delete|insert|update|create\s+table|alter\s+table)/i;
  if (forbidden.test(targetQuery)) {
    return res.status(400).json({ error: "Target query contains prohibited mutation keywords" });
  }

  try {
    const result = await simulateSingleStatement(targetQuery, table);
    res.json(result);
  } catch (err) {
    console.error("[runSimulation]", err);
    res.status(500).json({ error: err.message });
  }
}

export async function getPresets(req, res) {
  res.json([]);
}