import { useState, useEffect, useCallback, useMemo } from "react";
import {
  GitCommitHorizontal,
  CheckCircle2,
  AlertCircle,
  Download,
  RotateCcw,
  RefreshCw,
  Loader2,
  Database,
  ArrowRight,
  Copy,
  Check,
  ShieldCheck,
  ShieldAlert,
  Info,
  Code2,
} from "lucide-react";

import { API, apiFetch, getBrowserSessionId } from "../hooks/useApi";

function CopyDdlButton({ text }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = (e) => {
    e.stopPropagation();
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[#27272a] bg-[#18181b] hover:bg-[#222226] text-[11px] font-mono text-zinc-300 transition"
      title="Copy statement"
    >
      {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3 text-zinc-400" />}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
  );
}

function triggerStreamingExportDownload(url, suggestedFilename) {
  const a = document.createElement("a");
  a.href = url;
  if (suggestedFilename) a.download = suggestedFilename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

export default function CommitPanel({
  activeDatabase,
  onCommitSuccess,
  onNavigateTab,
}) {
  const [approvedRecs, setApprovedRecs] = useState([]);
  const [structuralFixes, setStructuralFixes] = useState([]);
  const [committedHistory, setCommittedHistory] = useState([]);
  const [selectedIndexIds, setSelectedIndexIds] = useState(new Set());
  const [selectedFixIds, setSelectedFixIds] = useState(new Set());
  const [exportFormat, setExportFormat] = useState("sql"); // "sql" | "dump"
  const [loading, setLoading] = useState(true);
  const [committing, setCommitting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [rollingBackKey, setRollingBackKey] = useState(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [statusBanner, setStatusBanner] = useState(null);

  const fetchCommitQueue = useCallback(async (force = false) => {
    setLoading(true);
    setErrorMsg("");
    try {
      const url = force ? `${API}/autotuner?force=true` : `${API}/autotuner`;
      const res = await apiFetch(url);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

      const fixes = Array.isArray(data.structuralFixes) ? data.structuralFixes : [];
      const pkFixedTables = new Set(
        fixes
          .filter((f) => f.faultClass === "Missing Primary Key")
          .map((f) => f.targetTable)
      );

      // Hide synthetic PK unique-index duplicates when a true PRIMARY KEY DDL fix covers the same table
      const approved = (data.recommendations || []).filter((r) => {
        if (r.verdict !== "APPROVED") return false;
        const isSyntheticPkIdx = (r.proposedIndex || "").includes("idx_opt_pk_");
        if (isSyntheticPkIdx && pkFixedTables.has(r.targetTable)) return false;
        return true;
      });

      setStructuralFixes(fixes);
      setApprovedRecs(approved);
      setCommittedHistory(Array.isArray(data.committedHistory) ? data.committedHistory : []);
      setSelectedFixIds(new Set(fixes.map((f) => f.id)));
      setSelectedIndexIds(new Set(approved.map((r) => r.id)));
    } catch (err) {
      setErrorMsg(err.message || "Failed to load approved recommendations.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setStatusBanner(null);
    fetchCommitQueue(false);
  }, [activeDatabase, fetchCommitQueue]);

  const toggleIndexSelect = (id) => {
    setSelectedIndexIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleFixSelect = (id) => {
    setSelectedFixIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const totalQueueCount = structuralFixes.length + approvedRecs.length;
  const totalSelectedCount = selectedFixIds.size + selectedIndexIds.size;
  const allSelected = totalQueueCount > 0 && totalSelectedCount === totalQueueCount;

  const toggleSelectAll = () => {
    if (allSelected) {
      setSelectedFixIds(new Set());
      setSelectedIndexIds(new Set());
    } else {
      setSelectedFixIds(new Set(structuralFixes.map((f) => f.id)));
      setSelectedIndexIds(new Set(approvedRecs.map((r) => r.id)));
    }
  };

  const selectedRecs = useMemo(
    () => approvedRecs.filter((r) => selectedIndexIds.has(r.id)),
    [approvedRecs, selectedIndexIds]
  );

  const selectedFixes = useMemo(
    () => structuralFixes.filter((f) => selectedFixIds.has(f.id)),
    [structuralFixes, selectedFixIds]
  );

  const totalSelectedNwb = useMemo(
    () => selectedRecs.reduce((sum, r) => sum + (Number(r.nwbSecHr) || 0), 0),
    [selectedRecs]
  );

  const optimizedBaseName = useMemo(
    () => (activeDatabase || "database").replace(/_session$/i, "").replace(/[^a-zA-Z0-9_-]/g, "_"),
    [activeDatabase]
  );

  const exportOptimizedDbStream = useCallback(async (fmt = exportFormat) => {
    setExporting(true);
    try {
      const params = new URLSearchParams({
        format: fmt,
        expectedDb: activeDatabase || "",
      });

      const checkRes = await apiFetch(`${API}/autotuner/export-db?${params.toString()}&check=1`);
      const checkData = await checkRes.json();
      if (!checkRes.ok) {
        throw new Error(checkData.error || `Export check failed with HTTP ${checkRes.status}`);
      }

      const streamParams = new URLSearchParams({
        format: fmt,
        expectedDb: activeDatabase || "",
        sessionId: getBrowserSessionId(),
        ts: String(Date.now()),
      });
      triggerStreamingExportDownload(
        `${API}/autotuner/export-db?${streamParams.toString()}`,
        checkData.filename
      );
      return checkData.filename;
    } finally {
      setExporting(false);
    }
  }, [activeDatabase, exportFormat]);

  const handleCommitAndDownload = async () => {
    if (totalSelectedCount === 0 || committing) return;
    setCommitting(true);
    setErrorMsg("");
    setStatusBanner(null);

    try {
      const res = await apiFetch(`${API}/autotuner/commit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          structuralFixIds: selectedFixes.map((f) => f.id),
          candidateIds: selectedRecs.map((r) => r.id),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Commit failed with HTTP ${res.status}`);
      }

      const committedItems = (data.results || []).filter((r) => r.status === "committed");
      const failedItems = (data.results || []).filter((r) => r.status === "failed");
      setCommittedHistory(Array.isArray(data.committedHistory) ? data.committedHistory : []);

      await onCommitSuccess?.();

      let exportedFilename = `${optimizedBaseName}_optimized.${exportFormat}`;
      let exportWarning = "";
      try {
        exportedFilename = await exportOptimizedDbStream(exportFormat);
      } catch (expErr) {
        exportWarning = ` Changes were committed, but pg_dump export failed: ${expErr.message}`;
      }

      setStatusBanner({
        tone: failedItems.length > 0 || exportWarning ? "amber" : "emerald",
        title: `${data.message || `Committed ${committedItems.length} change(s) to "${activeDatabase}".`} Downloading ${exportedFilename}`,
        detail:
          exportWarning ||
          (failedItems.length > 0
            ? `Failed items: ${failedItems.map((f) => `${f.indexName || f.targetTable} (${f.error})`).join("; ")}`
            : `Updated PostgreSQL schema & indexes, ran ANALYZE, refreshed health score, and streamed full restorable pg_dump (${exportFormat.toUpperCase()}).`),
      });

      await fetchCommitQueue(true);
    } catch (err) {
      setErrorMsg(err.message || "Failed to commit changes and download optimized database.");
    } finally {
      setCommitting(false);
    }
  };

  const handleRollback = async (item) => {
    const itemKey = `${item.id}:${item.schema}.${item.indexName}`;
    if (rollingBackKey) return;
    setRollingBackKey(itemKey);
    setErrorMsg("");
    setStatusBanner(null);

    try {
      const res = await apiFetch(`${API}/autotuner/rollback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.id, indexName: item.indexName, schema: item.schema }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Rollback failed with HTTP ${res.status}`);
      }

      setCommittedHistory(Array.isArray(data.committedHistory) ? data.committedHistory : []);
      setStatusBanner({
        tone: "blue",
        title: data.message || `Rolled back "${item.indexName}".`,
        detail: `Executed ${data.dropSql} and refreshed catalog telemetry.`,
      });

      await onCommitSuccess?.();
      await fetchCommitQueue(true);
    } catch (err) {
      setErrorMsg(err.message || "Failed to rollback committed change.");
    } finally {
      setRollingBackKey(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Top Action Header */}
      <div className="rounded-md border border-[#232329] bg-[#111114] p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="h-9 w-9 rounded-md bg-[#18181b] border border-[#27272a] flex items-center justify-center shrink-0 text-emerald-400">
            <GitCommitHorizontal className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-sm font-bold text-white">Commit &amp; Export Optimized Database</h2>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[#18181b] border border-[#27272a] text-zinc-300">
                {activeDatabase}
              </span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-950/40 border border-emerald-900/60 text-emerald-300">
                timeout: 120s · Streaming pg_dump
              </span>
            </div>
            <p className="text-xs text-zinc-400 mt-0.5">
              Applies selected <span className="font-mono text-zinc-300">Design Audit</span> structural fixes &amp; <span className="font-mono text-zinc-300">APPROVED</span> indexes directly in PostgreSQL and downloads <span className="font-mono text-zinc-300">{optimizedBaseName}_optimized.{exportFormat}</span>.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <button
            type="button"
            onClick={() => fetchCommitQueue(true)}
            disabled={loading || committing}
            className="console-btn-secondary px-3 py-1.5 text-xs inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>Refresh Queue</span>
          </button>

          {/* Export Format Toggle (.sql plain vs .dump compressed archive) */}
          <div
            className="inline-flex rounded-md border border-[#27272a] bg-[#09090b] p-0.5 text-[11px] font-mono"
            title="Select pg_dump output format"
          >
            <button
              type="button"
              onClick={() => setExportFormat("sql")}
              disabled={committing || exporting}
              className={`px-2.5 py-1 rounded transition ${
                exportFormat === "sql"
                  ? "bg-[#18181b] text-white font-semibold border border-[#27272a]"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              .sql
            </button>
            <button
              type="button"
              onClick={() => setExportFormat("dump")}
              disabled={committing || exporting}
              className={`px-2.5 py-1 rounded transition ${
                exportFormat === "dump"
                  ? "bg-[#18181b] text-white font-semibold border border-[#27272a]"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              .dump
            </button>
          </div>

          <button
            type="button"
            onClick={handleCommitAndDownload}
            disabled={totalSelectedCount === 0 || committing || loading}
            className="console-btn-primary px-4 py-1.5 text-xs inline-flex items-center gap-1.5 font-semibold disabled:opacity-50"
          >
            {committing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            <span>
              {committing
                ? "Committing & Dumping DB..."
                : `Commit & Download Optimized DB (${totalSelectedCount})`}
            </span>
          </button>
        </div>
      </div>

      {/* Safeguard Architecture Banner */}
      <div className="rounded-md border border-blue-900/50 bg-blue-950/15 px-4 py-3 flex items-start gap-2.5 text-xs text-zinc-300">
        <Info className="h-4 w-4 text-blue-400 shrink-0 mt-0.5" />
        <p className="leading-relaxed">
          <strong className="text-white">Full Schema + Index Export:</strong>{" "}
          Applies validated <span className="font-mono text-zinc-200">PRIMARY KEY</span> constraints, boolean defaults, redundant index cleanup, and <span className="font-mono text-zinc-200">APPROVED</span> B-tree indexes inside PostgreSQL 16, then streams a fresh, restorable <span className="font-mono text-blue-300">{optimizedBaseName}_optimized.{exportFormat}</span> snapshot straight to disk. Choose <span className="font-mono text-zinc-200">.dump</span> for faster compressed exports on large <span className="font-mono text-zinc-200">BYTEA</span>/image datasets.
        </p>
      </div>

      {/* Error / Status Alerts */}
      {errorMsg && (
        <div className="rounded-md border border-rose-900/60 bg-rose-950/30 p-3.5 text-xs text-rose-300 flex items-center gap-2.5">
          <AlertCircle className="h-4 w-4 text-rose-400 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {statusBanner && (
        <div
          className={`rounded-md border p-3.5 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
            statusBanner.tone === "emerald"
              ? "border-emerald-900/60 bg-emerald-950/25 text-emerald-200"
              : statusBanner.tone === "amber"
                ? "border-amber-900/60 bg-amber-950/25 text-amber-200"
                : "border-blue-900/60 bg-blue-950/25 text-blue-200"
          }`}
        >
          <div className="flex items-start gap-2.5">
            <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">{statusBanner.title}</p>
              <p className="text-[11px] opacity-85 font-mono mt-0.5">{statusBanner.detail}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => exportOptimizedDbStream(exportFormat).catch((e) => setErrorMsg(e.message))}
              disabled={exporting}
              className="console-btn-secondary px-3 py-1.5 text-[11px] inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              {exporting ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3 text-blue-400" />}
              <span>Download .{exportFormat}</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigateTab?.("overview")}
              className="console-btn-secondary px-3 py-1.5 text-[11px] inline-flex items-center gap-1.5"
            >
              <span>Verify New Health Score</span>
              <ArrowRight className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}

      {/* Commit Queue Container */}
      <div className="rounded-md border border-[#232329] bg-[#111114] overflow-hidden">
        <div className="px-4 py-3 border-b border-[#232329] flex items-center justify-between flex-wrap gap-3">
          <div className="flex items-center gap-3">
            <label className="inline-flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={allSelected}
                onChange={toggleSelectAll}
                disabled={totalQueueCount === 0 || committing}
                className="h-4 w-4 rounded border-zinc-600 bg-[#09090b] text-blue-600 focus:ring-blue-500"
              />
              <span className="text-xs font-bold uppercase tracking-wider text-white">
                Pending Optimization Queue ({totalQueueCount})
              </span>
            </label>
          </div>

          <div className="flex items-center gap-3 text-xs font-mono">
            {selectedFixes.length > 0 && (
              <span className="text-amber-300 font-semibold">
                {selectedFixes.length} Schema Fix{selectedFixes.length === 1 ? "" : "es"}
              </span>
            )}
            {selectedRecs.length > 0 && (
              <span className="text-emerald-400 font-semibold">
                +{totalSelectedNwb.toFixed(2)} s/hr NWB ({selectedRecs.length} Index{selectedRecs.length === 1 ? "" : "es"})
              </span>
            )}
          </div>
        </div>

        {loading ? (
          <div className="p-8 flex items-center justify-center gap-2.5 text-xs font-mono text-zinc-400">
            <Loader2 className="h-4 w-4 animate-spin text-blue-400" />
            <span>Collecting verified schema remediations &amp; APPROVED indexes...</span>
          </div>
        ) : totalQueueCount === 0 ? (
          <div className="p-8 text-center space-y-2">
            <ShieldCheck className="h-8 w-8 text-emerald-400 mx-auto" />
            <p className="text-sm font-semibold text-white">Database Fully Optimized — Zero Pending Fixes</p>
            <p className="text-xs text-zinc-400 max-w-lg mx-auto">
              All Design Audit faults and beneficial index recommendations for <span className="font-mono text-zinc-300">{activeDatabase}</span> have been applied.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#1f1f24]">
            {/* Structural Design Audit Fixes */}
            {structuralFixes.map((fix) => {
              const checked = selectedFixIds.has(fix.id);
              const isCritical = fix.severity === "CRITICAL";
              return (
                <div
                  key={fix.id}
                  onClick={() => !committing && toggleFixSelect(fix.id)}
                  className={`p-4 transition cursor-pointer ${
                    checked
                      ? isCritical
                        ? "bg-rose-950/10 hover:bg-rose-950/15"
                        : "bg-amber-950/10 hover:bg-amber-950/15"
                      : "bg-[#111114] hover:bg-[#151519]"
                  }`}
                >
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={committing}
                        onChange={() => toggleFixSelect(fix.id)}
                        onClick={(e) => e.stopPropagation()}
                        className="mt-1 h-4 w-4 rounded border-zinc-600 bg-[#09090b] text-blue-600 focus:ring-blue-500 shrink-0"
                      />
                      <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className={`inline-flex items-center gap-1 text-[10px] font-mono font-bold px-2 py-0.5 rounded border ${
                            isCritical
                              ? "bg-rose-950/40 border-rose-900/60 text-rose-300"
                              : "bg-amber-950/40 border-amber-900/60 text-amber-300"
                          }`}>
                            <ShieldAlert className="h-3 w-3" />
                            DESIGN AUDIT · {fix.faultClass.toUpperCase()}
                          </span>
                          <span className="text-xs font-bold font-mono text-white">
                            {fix.targetTable}
                          </span>
                          <span className="text-xs font-mono text-amber-300 font-semibold">
                            ({(fix.targetColumns || []).join(", ")})
                          </span>
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[#18181b] border border-[#27272a] text-emerald-300">
                            {fix.healthImpactLabel}
                          </span>
                        </div>
                        <p className="text-[11px] text-zinc-400">
                          {fix.summary} · <span className="font-mono text-zinc-500">{fix.affectedRows}</span>
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0 pl-7 lg:pl-0">
                      <CopyDdlButton text={fix.displaySql} />
                    </div>
                  </div>

                  <div className="mt-2.5 ml-7 rounded border border-[#232329] bg-[#09090b] px-3 py-2 flex items-center gap-2 min-w-0">
                    <Code2 className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                    <code className="text-[11px] font-mono text-amber-300 truncate">
                      {fix.displaySql}
                    </code>
                  </div>
                </div>
              );
            })}

            {/* Workload Simulation Approved Index Recommendations */}
            {approvedRecs.map((rec) => {
              const checked = selectedIndexIds.has(rec.id);
              return (
                <div
                  key={rec.id}
                  onClick={() => !committing && toggleIndexSelect(rec.id)}
                  className={`p-4 transition cursor-pointer ${
                    checked ? "bg-emerald-950/10 hover:bg-emerald-950/15" : "bg-[#111114] hover:bg-[#151519]"
                  }`}
                >
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={committing}
                        onChange={() => toggleIndexSelect(rec.id)}
                        onClick={(e) => e.stopPropagation()}
                        className="mt-1 h-4 w-4 rounded border-zinc-600 bg-[#09090b] text-blue-600 focus:ring-blue-500 shrink-0"
                      />
                      <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-emerald-950/40 border border-emerald-900/60 text-emerald-300">
                            APPROVED INDEX · +{rec.nwbSecHr}s/hr NWB
                          </span>
                          <span className="text-xs font-bold font-mono text-white">
                            {rec.targetTable}
                          </span>
                          <span className="text-xs font-mono text-cyan-400 font-semibold">
                            ({(rec.targetColumns || []).join(", ")})
                          </span>
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[#18181b] border border-[#27272a] text-cyan-300">
                            -{rec.costReductionPct}% cost ({rec.scanTransition})
                          </span>
                        </div>
                        <p className="text-[11px] text-zinc-400">{rec.source}</p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0 pl-7 lg:pl-0">
                      <CopyDdlButton text={rec.proposedIndex} />
                    </div>
                  </div>

                  <div className="mt-2.5 ml-7 rounded border border-[#232329] bg-[#09090b] px-3 py-2 flex items-center gap-2 min-w-0">
                    <Code2 className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                    <code className="text-[11px] font-mono text-emerald-300 truncate">
                      {rec.proposedIndex}
                    </code>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Recently Committed in Current Session (Rollback + Re-Download) */}
      {committedHistory.length > 0 && (
        <div className="rounded-md border border-[#232329] bg-[#111114] overflow-hidden">
          <div className="px-4 py-3 border-b border-[#232329] flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2">
              <Database className="h-4 w-4 text-blue-400" />
              <h3 className="text-xs font-bold uppercase tracking-wider text-white">
                Committed in Active Session ({committedHistory.length})
              </h3>
            </div>
            <div className="flex items-center gap-3">
              <span className="text-[11px] font-mono text-zinc-500">
                Reversible in session
              </span>
              <button
                type="button"
                onClick={() => exportOptimizedDbStream(exportFormat).catch((e) => setErrorMsg(e.message))}
                disabled={exporting || committing}
                className="console-btn-secondary px-3 py-1 text-[11px] font-mono inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                {exporting ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3 text-blue-400" />}
                <span>Download {optimizedBaseName}_optimized.{exportFormat}</span>
              </button>
            </div>
          </div>

          <div className="divide-y divide-[#1f1f24]">
            {committedHistory.map((item) => {
              const itemKey = `${item.id}:${item.schema}.${item.indexName}`;
              const isRollingBack = rollingBackKey === itemKey;
              return (
                <div
                  key={itemKey}
                  className="p-4 flex flex-col md:flex-row md:items-center justify-between gap-3 bg-[#0c0c0e]"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-emerald-950/40 border border-emerald-900/60 text-emerald-300">
                        {item.entryType === "structural" ? "STRUCTURAL FIX APPLIED" : "INDEX COMMITTED"}
                      </span>
                      <span className="text-xs font-mono font-bold text-white">
                        {item.indexName}
                      </span>
                      <span className="text-[11px] font-mono text-zinc-400">
                        on {item.targetTable} ({(item.targetColumns || []).join(", ")})
                      </span>
                    </div>
                    <p className="text-[11px] font-mono text-zinc-500 truncate">
                      {item.executedSql}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {item.rollbackSql && <CopyDdlButton text={item.rollbackSql} />}
                    {item.reversible && (
                      <button
                        type="button"
                        onClick={() => handleRollback(item)}
                        disabled={Boolean(rollingBackKey) || committing}
                        className="px-3 py-1.5 rounded border border-rose-900/60 bg-rose-950/30 hover:bg-rose-950/50 text-rose-300 text-xs font-mono inline-flex items-center gap-1.5 transition disabled:opacity-50"
                        title={item.rollbackSql || item.dropSql}
                      >
                        {isRollingBack ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RotateCcw className="h-3.5 w-3.5" />
                        )}
                        <span>{isRollingBack ? "Reverting..." : "Rollback"}</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
