import { useState } from "react";
import {
  ShieldAlert, AlertTriangle, AlertCircle, Copy, Check,
  Filter, ChevronDown, ChevronUp, Database, Code2, Wrench,
  ArrowRight, Info, CheckCircle2, Zap
} from "lucide-react";

function CopyButton({ text }) {
  const [copied, setCopied] = useState(false);
  const handle = (e) => {
    e.stopPropagation();
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };
  return (
    <button
      onClick={handle}
      className="flex items-center gap-1.5 px-2.5 py-1 rounded border border-[#27272a] bg-[#18181b] hover:bg-[#27272a] text-xs font-mono text-zinc-200 transition-colors shadow-sm"
      title="Copy Migration SQL"
    >
      {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3 text-zinc-400" />}
      <span>{copied ? "Copied DDL" : "Copy SQL"}</span>
    </button>
  );
}

export default function SchemaAuditor({ patterns = [], loading = false }) {
  const [severityFilter, setSeverityFilter] = useState("ALL");
  const [classFilter,    setClassFilter]    = useState("ALL");
  const [expandedId,     setExpandedId]     = useState(null);

  const faultClasses = [
    "ALL",
    "Missing Primary Key",
    "Unindexed Foreign Key",
    "Redundant Index",
    "Nullable Boolean",
    "Table Bloat",
  ];

  const filtered = patterns.filter(p => {
    if (severityFilter !== "ALL" && p.severity !== severityFilter) return false;
    if (classFilter !== "ALL" && p.faultClass !== classFilter) return false;
    return true;
  });

  const criticalCount = patterns.filter(p => p.severity === "CRITICAL").length;
  const warningCount  = patterns.filter(p => p.severity === "WARNING").length;

  return (
    <div className="space-y-4">

      {/* Header & Filter Controls */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-blue-400" />
            <h2 className="text-sm font-bold text-white uppercase tracking-wider">Static Design Auditor</h2>
            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[#18181b] border border-[#27272a] text-zinc-400">
              5 Catalog Fault Classes
            </span>
          </div>
          <p className="text-xs text-zinc-400 mt-0.5">
            Kernel inspection of <code className="text-zinc-300 font-mono">information_schema</code>, <code className="text-zinc-300 font-mono">pg_constraint</code>, and <code className="text-zinc-300 font-mono">pg_index</code>.
          </p>
        </div>

        {/* Severity Filter Tabs */}
        <div className="flex items-center gap-2">
          {["ALL", "CRITICAL", "WARNING"].map(sev => (
            <button
              key={sev}
              onClick={() => setSeverityFilter(sev)}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold border transition-all ${
                severityFilter === sev
                  ? sev === "CRITICAL"
                    ? "border-rose-900/60 bg-rose-950/30 text-rose-300"
                    : sev === "WARNING"
                      ? "border-amber-900/60 bg-amber-950/30 text-amber-300"
                      : "border-blue-900/60 bg-blue-950/30 text-blue-300"
                  : "border-[#232329] bg-[#111114] text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {sev === "ALL" && `All Findings (${patterns.length})`}
              {sev === "CRITICAL" && `Critical (${criticalCount})`}
              {sev === "WARNING" && `Warnings (${warningCount})`}
            </button>
          ))}
        </div>
      </div>

      {/* Auditor Summary Box */}
      <div className="rounded-md border border-[#232329] bg-[#111114] p-3.5 flex items-center justify-between gap-4 flex-wrap text-xs">
        <div className="flex items-center gap-3">
          <div className="h-8 w-8 rounded-md bg-[#18181b] border border-[#27272a] flex items-center justify-center text-blue-400 shrink-0">
            <Zap className="h-4 w-4" />
          </div>
          <div>
            <p className="font-semibold text-white">
              {patterns.length === 0
                ? "Clean Bill of Health"
                : `${patterns.length} Structural Faults Identified across Schemas`}
            </p>
            <p className="text-zinc-400 mt-0.5">
              {criticalCount > 0
                ? "Critical faults require schema migration to prevent sequential scan bottlenecks and enable physical replication."
                : "No critical faults detected. Review warnings to optimize join performance and reclaim wasted disk space."}
            </p>
          </div>
        </div>

        {/* Fault Class Quick Selector Chips */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 max-w-full">
          <Filter className="h-3.5 w-3.5 text-zinc-500 shrink-0 mr-1" />
          {faultClasses.map(fc => (
            <button
              key={fc}
              onClick={() => setClassFilter(fc)}
              className={`px-2 py-0.5 rounded text-[11px] font-medium whitespace-nowrap transition-colors ${
                classFilter === fc
                  ? "bg-blue-950/60 text-blue-300 font-semibold border border-blue-800"
                  : "bg-[#18181b] text-zinc-400 hover:bg-[#27272a] hover:text-zinc-200 border border-[#27272a]"
              }`}
            >
              {fc}
            </button>
          ))}
        </div>
      </div>

      {/* Empty State */}
      {filtered.length === 0 && !loading && (
        <div className="rounded-md border border-[#232329] bg-[#111114] p-10 text-center space-y-2">
          <CheckCircle2 className="h-8 w-8 text-emerald-400 mx-auto" />
          <p className="text-sm font-semibold text-white">No Schema Faults Detected</p>
          <p className="text-xs text-zinc-400 max-w-md mx-auto font-mono">
            All user tables in the active database adhere to structural primary key integrity, foreign key index coverage, and bloat thresholds.
          </p>
        </div>
      )}

      {/* Findings Cards List */}
      {filtered.length > 0 && (
        <div className="space-y-3">
          {filtered.map((item) => {
            const isExpanded = expandedId === item.id;
            const isCritical = item.severity === "CRITICAL";

            return (
              <div
                key={item.id}
                className={`rounded-md border transition-all overflow-hidden ${
                  isCritical
                    ? "border-rose-900/60 bg-[#111114] hover:border-rose-700"
                    : "border-amber-900/60 bg-[#111114] hover:border-amber-700"
                }`}
              >
                {/* Main Card Header */}
                <div
                  className="p-4 cursor-pointer"
                  onClick={() => setExpandedId(isExpanded ? null : item.id)}
                >
                  <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
                    
                    <div className="space-y-1.5 flex-1 min-w-0">
                      <div className="flex items-center gap-2.5 flex-wrap">
                        <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[10px] font-bold border font-mono ${
                          isCritical
                            ? "border-rose-900/60 bg-rose-950/40 text-rose-300"
                            : "border-amber-900/60 bg-amber-950/40 text-amber-300"
                        }`}>
                          {isCritical ? <AlertTriangle className="h-3 w-3" /> : <AlertCircle className="h-3 w-3" />}
                          {item.severity}
                        </span>

                        <h3 className="text-xs font-bold text-white uppercase tracking-wider">{item.faultClass}</h3>

                        <span className="text-[10px] font-mono text-zinc-400 bg-[#18181b] px-1.5 py-0.2 rounded border border-[#27272a]">
                          {item.detectedBy}
                        </span>
                      </div>

                      {/* Issue summary */}
                      <p className="text-xs text-zinc-300 font-medium">
                        {item.issue}
                      </p>

                      {/* Location & Impact metadata */}
                      <div className="flex items-center gap-3 pt-0.5 text-xs font-mono text-zinc-400 flex-wrap">
                        <span className="flex items-center gap-1 text-zinc-200">
                          <Database className="h-3.5 w-3.5 text-blue-400" />
                          <strong className="text-white">{item.table}</strong>
                          {item.column && (
                            <span className="text-blue-400 font-semibold">({item.column})</span>
                          )}
                        </span>
                        <span className="text-zinc-600">·</span>
                        <span className="text-zinc-300 tabular-nums">{item.affectedRows}</span>
                      </div>
                    </div>

                    {/* Action & Toggle */}
                    <div className="flex items-center gap-2 shrink-0">
                      {item.remediationSql && (
                        <CopyButton text={item.remediationSql} />
                      )}
                      <button className="p-1 rounded text-zinc-400 hover:text-zinc-200">
                        {isExpanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                      </button>
                    </div>

                  </div>
                </div>

                {/* Expanded Technical Diagnosis & Remediation Details */}
                {isExpanded && (
                  <div className="px-4 pb-4 pt-3 border-t border-[#232329] bg-[#0c0c0e] space-y-3">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                      <div className="p-3 rounded border border-[#232329] bg-[#111114] space-y-1">
                        <span className="text-[10px] font-mono uppercase text-zinc-500 font-bold block">
                          Technical Diagnosis
                        </span>
                        <p className="text-zinc-300 leading-relaxed font-mono text-[11px]">
                          {item.impact}
                        </p>
                      </div>

                      <div className="p-3 rounded border border-[#232329] bg-[#111114] space-y-1">
                        <span className="text-[10px] font-mono uppercase text-zinc-500 font-bold block">
                          Engine Recommendation
                        </span>
                        <p className="text-zinc-300 leading-relaxed font-mono text-[11px]">
                          {item.recommendation}
                        </p>
                      </div>
                    </div>

                    {/* Remediation DDL Code Block */}
                    {item.remediationSql && (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] font-mono text-zinc-400">
                          <span className="flex items-center gap-1.5 font-bold">
                            <Code2 className="h-3 w-3 text-blue-400" />
                            Production Migration DDL
                          </span>
                          <span className="text-[10px] text-zinc-500">Non-blocking / Standard DDL</span>
                        </div>
                        <pre className="p-3 rounded border border-[#232329] bg-[#111114] text-xs font-mono text-emerald-400 overflow-x-auto select-all">
                          {item.remediationSql}
                        </pre>
                      </div>
                    )}
                  </div>
                )}

              </div>
            );
          })}
        </div>
      )}

    </div>
  );
}
