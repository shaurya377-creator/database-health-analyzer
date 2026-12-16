import { collectDesignAudit } from "../services/designAuditService.js";
import { formatErrorMessage } from "../db.js";

/**
 * Static Design Auditor — 5 Fault Classes (per Research Specification)
 * 1. Missing Primary Key (CRITICAL)
 * 2. Unindexed Foreign Key (WARNING)
 * 3. Redundant / Duplicate Index (WARNING)
 * 4. Nullable Boolean Without Default (WARNING)
 * 5. Table Bloat (WARNING >20%, CRITICAL >50%)
 */
export async function getAntiPatterns(req, res) {
  try {
    const audit = await collectDesignAudit();
    res.json({
      patterns:      audit.patterns,
      totalCount:    audit.totalCount,
      criticalCount: audit.criticalCount,
      warningCount:  audit.warningCount,
      source:        "postgresql",
    });
  } catch (err) {
    console.error("[getAntiPatterns]", err);
    res.status(500).json({ error: formatErrorMessage(err) });
  }
}
