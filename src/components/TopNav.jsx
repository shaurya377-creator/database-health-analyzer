import { useState } from "react";
import {
  Database,
  RefreshCw,
  Activity,
  CheckCircle2,
  AlertCircle,
  Loader2,
  UploadCloud,
  FileDown,
  Terminal,
  ShieldCheck,
  Cpu,
  Bot
} from "lucide-react";
import { API, apiFetch } from "../hooks/useApi";

export default function TopNav({
  currentDb = "",
  dbSize = "",
  onSwitchDb,
  switching = false,
  onRunAudit,
  isAuditing = false,
  backendOnline = true,
  healthScore = null,
  overviewData = null,
  auditData = null,
  onOpenImport,
  onOpenAiChat,
}) {
  const [exporting, setExporting] = useState(false);

  // Generate & download comprehensive Markdown diagnostic audit report
  const handleExportMarkdown = async () => {
    setExporting(true);
    try {
      const now = new Date();
      const timestamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const dbName = currentDb || "database";

      // Fetch latest simulation / autotuner recommendations for the report
      let recommendations = [];
      try {
        const res = await apiFetch(`${API}/autotuner/candidates`);
        if (res.ok) {
          const json = await res.json();
          recommendations = json.recommendations || [];
        }
      } catch (_) {}

      const subScores = overviewData?.subScores || {};
      const patterns = auditData?.patterns || [];

      const approvedRecs = recommendations.filter(r => r.verdict === "APPROVED");
      const rejectedRecs = recommendations.filter(r => r.verdict !== "APPROVED");

      const mdContent = `# PostgreSQL Database Health & Workload Diagnostic Report
**Generated:** ${now.toUTCString()}  
**Target Database:** \`${dbName}\`  
**Database Size:** ${overviewData?.databaseSize || dbSize || "N/A"}  
**Total Live Tuples:** ${(overviewData?.totalRows || 0).toLocaleString()}  
**Scanned Tables:** ${overviewData?.scannedTables || 0}  
**RAM Buffer Cache Hit Ratio:** ${overviewData?.cacheHitPct || 95.0}%  

---

## 1. Executive Health Score Breakdown
**Composite Health Score:** **${overviewData?.healthScore ?? healthScore ?? "N/A"} / 100**

| Component Pillar | Allocated Pts | Max Pts | Status | Component Evaluation Details |
| :--- | :---: | :---: | :---: | :--- |
| **Index Scan Efficiency** | \`${subScores.indexEfficiency ?? 0}\` | 25.0 | ${subScores.indexEfficiency >= 20 ? "Optimal" : "Attention"} | Ratio of operational index scans vs large sequential scans |
| **Table Bloat & Vacuum** | \`${subScores.tableBloatHealth ?? 0}\` | 25.0 | ${subScores.tableBloatHealth >= 20 ? "Optimal" : "Attention"} | Dead tuple accumulation threshold (<20% safe) |
| **Key & Constraint Coverage** | \`${subScores.absentKeysHealth ?? 0}\` | 25.0 | ${subScores.absentKeysHealth >= 20 ? "Optimal" : "Attention"} | Presence of primary keys and indexed foreign keys |
| **Query Latency Compliance** | \`${subScores.slowQueryHealth ?? 0}\` | 25.0 | ${subScores.slowQueryHealth >= 20 ? "Optimal" : "Attention"} | Outlier execution mean time from pg_stat_statements |

---

## 2. Static Schema Design Audit (5 Fault Classes)
**Total Detected Faults:** ${patterns.length} (${overviewData?.criticalCount || 0} Critical, ${overviewData?.warningCount || 0} Warnings)

| Severity | Fault Class | Relation / Target | Issue Description | Copyable Remediation DDL |
| :--- | :--- | :--- | :--- | :--- |
${patterns.length > 0 ? patterns.map(p => `| **${p.severity}** | ${p.faultClass} | \`${p.table}${p.column ? `.${p.column}` : ""}\` | ${p.issue} | \`${p.remediationSql || "N/A"}\` |`).join("\n") : "| **OPTIMAL** | Clean Bill of Health | All Relations | No primary key defects, missing FK indexes, or bloat found. | \`-- Schema adheres to best practices\` |"}

---

## 3. Autonomous NWB Workload Simulation (Machine Learning Calibrated)
**Evaluated Candidates:** ${recommendations.length}  
**Approved for Deployment:** ${approvedRecs.length}  
**Rejected by Write Penalty Guardrails:** ${rejectedRecs.length}  

### Approved Index Prescriptions (NWB > 0, Cost Reduction >= 15%)
${approvedRecs.length > 0 ? approvedRecs.map((rec, i) => `#### #${i + 1} Candidate: \`${rec.targetTable}\` (${(rec.targetColumns || []).join(", ")})
- **Net Workload Benefit (NWB):** \`+${rec.nwbSecHr} s/hr\`
- **Query Plan Cost Delta:** \`${rec.beforePlan?.totalCost} -> ${rec.afterPlan?.totalCost}\` (**-${rec.costReductionPct}%**)
- **Access Path Transition:** \`${rec.scanTransition}\`
- **Read Gain:** \`+${rec.readGainSecHr} s/hr\` | **ML Write Penalty:** \`-${rec.writePenaltySecHr} s/hr\`
- **Production Migration SQL:**
\`\`\`sql
${rec.migrationSql}
\`\`\`
`).join("\n") : "*No approved index candidates identified. Existing access paths are optimal.*"}

### Rejected Candidates (Write Contention Guardrail Protected)
${rejectedRecs.length > 0 ? rejectedRecs.map((rec, i) => `#### #${i + 1} Rejected: \`${rec.targetTable}\` (${(rec.targetColumns || []).join(", ")})
- **Verdict:** \`${rec.verdictLabel || rec.verdict}\`
- **NWB:** \`${rec.nwbSecHr} s/hr\` | **Cost Delta:** \`-${rec.costReductionPct}%\`
- **Reason:** ${rec.reason}
`).join("\n") : "*Zero candidates rejected.*"}

---
*Report generated by Database Health Analyzer with Autonomous Workload Simulation.*
`;

      const blob = new Blob([mdContent], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `database_audit_${dbName}_${timestamp}.md`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error("Failed to export audit report:", err);
    } finally {
      setExporting(false);
    }
  };

  return (
    <header className="border-b border-[#232329] bg-[#111114] sticky top-0 z-40">
      <div className="mx-auto max-w-screen-2xl px-6 py-2.5 flex items-center justify-between gap-4 flex-wrap">
        
        {/* Brand & Project Identity */}
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-[#18181b] border border-[#27272a] text-blue-500">
            <Activity className="h-4 w-4 text-blue-500" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xs font-bold text-white tracking-tight">Database Health Analyzer</h1>
              <span className="text-[10px] font-mono font-medium px-1.5 py-0.2 rounded bg-[#18181b] border border-[#27272a] text-zinc-400">
                PostgreSQL 16
              </span>
            </div>
            <p className="text-[11px] text-zinc-400">Autonomous Workload Simulation &amp; Catalog Diagnostics</p>
          </div>
        </div>

        {/* Database Switcher & Actions */}
        <div className="flex items-center gap-3 flex-wrap">
          
          {/* Target Database Status Badge */}
          <div className="flex items-center gap-2 bg-[#18181b] border border-[#27272a] rounded-md px-2.5 py-1 text-xs">
            <Database className="h-3.5 w-3.5 text-blue-400 shrink-0" />
            <span className="text-zinc-500 font-mono text-[11px]">TARGET:</span>
            <span className="font-mono font-bold text-zinc-200">
              {currentDb || "None"}
            </span>
            {dbSize && (
              <span className="font-mono text-zinc-500 text-[11px]">({dbSize})</span>
            )}
          </div>

          {/* Load / Switch Database Button */}
          <button
            onClick={onOpenImport}
            disabled={switching || isAuditing}
            title="Load fresh database session or mount preset"
            className="console-btn-secondary px-3 py-1.5 text-xs inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <UploadCloud className="h-3.5 w-3.5 text-blue-400 shrink-0" />
            <span>Load / Switch Database</span>
          </button>

          {/* Health Score Pill */}
          {healthScore !== null && (
            <div className={`hidden md:flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-semibold ${
              healthScore >= 80
                ? "border-emerald-900/60 bg-emerald-950/30 text-emerald-400"
                : healthScore >= 60
                ? "border-blue-900/60 bg-blue-950/30 text-blue-400"
                : healthScore >= 40
                ? "border-amber-900/60 bg-amber-950/30 text-amber-400"
                : "border-rose-900/60 bg-rose-950/30 text-rose-400"
            }`}>
              <span className="text-zinc-400 font-normal">Score:</span>
              <span className="font-mono font-bold tabular-nums">
                {healthScore}/100
              </span>
            </div>
          )}

          {/* Export Audit Report Button */}
          <button
            onClick={handleExportMarkdown}
            disabled={exporting || !currentDb}
            title="Download full Markdown diagnostic audit report"
            className="console-btn-secondary px-3 py-1.5 text-xs inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            {exporting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-400" />
            ) : (
              <FileDown className="h-3.5 w-3.5 text-emerald-400" />
            )}
            <span>Export Audit (.md)</span>
          </button>

          {/* AI Diagnostic Advisor Trigger */}
          {onOpenAiChat && (
            <button
              type="button"
              onClick={onOpenAiChat}
              title="Open AI Diagnostic Advisor for live explanations & consultations"
              className="console-btn-secondary px-3 py-1.5 text-xs inline-flex items-center gap-1.5"
            >
              <Bot className="h-3.5 w-3.5 text-blue-400" />
              <span>AI Advisor</span>
            </button>
          )}

          {/* Global Audit Trigger */}
          <button
            onClick={onRunAudit}
            disabled={isAuditing || switching || !currentDb}
            className="console-btn-primary px-3 py-1.5 text-xs inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isAuditing ? "animate-spin" : ""}`} />
            <span>{isAuditing ? "Auditing..." : "Re-Scan"}</span>
          </button>
        </div>

      </div>
    </header>
  );
}
