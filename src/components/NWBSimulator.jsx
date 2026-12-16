import { useState, useEffect, useCallback } from "react";
import {
  Cpu, Play, CheckCircle2, XCircle, ArrowRight, Copy, Check,
  Clock, TrendingUp, TrendingDown, ChevronDown, ChevronUp,
  AlertTriangle, RefreshCw, Loader2, Database, Code2, Info,
  Sliders, ShieldCheck, ShieldAlert, Filter, Zap
} from "lucide-react";

import { API, apiFetch } from "../hooks/useApi";

function CopyButton({ text, label = "Copy DDL" }) {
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
      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20 text-xs font-mono text-emerald-300 transition-colors shadow-sm"
      title="Copy Production Migration DDL"
    >
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      <span>{copied ? "Copied" : label}</span>
    </button>
  );
}

function formatRate(v) {
  const n = Math.abs(Number(v) || 0);
  if (n > 0 && n < 0.001) return n.toFixed(5);
  if (n > 0 && n < 0.01)  return n.toFixed(4);
  if (n > 0 && n < 0.1)   return n.toFixed(3);
  return n.toFixed(2);
}

function NWBMiniBar({ readGain, writePenalty, nwb }) {
  const max = Math.max(Math.abs(readGain), Math.abs(writePenalty), 0.1);
  return (
    <div className="space-y-2">
      <div>
        <div className="flex justify-between mb-1 text-[11px]">
          <span className="text-slate-400 font-medium">Read Acceleration Gain</span>
          <span className="font-mono text-emerald-400 font-bold">+{formatRate(readGain)} s/hr</span>
        </div>
        <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
          <div
            className="h-full bg-emerald-500 rounded-full transition-all duration-500"
            style={{ width: `${Math.min(100, (Math.max(0, readGain) / max) * 100)}%` }}
          />
        </div>
      </div>
      <div>
        <div className="flex justify-between mb-1 text-[11px]">
          <span className="text-slate-400 font-medium">Write Maintenance Penalty</span>
          <span className="font-mono text-rose-400 font-bold">-{formatRate(writePenalty)} s/hr</span>
        </div>
        <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
          <div
            className="h-full bg-rose-500 rounded-full transition-all duration-500"
            style={{ width: `${Math.min(100, (Math.max(0, writePenalty) / max) * 100)}%` }}
          />
        </div>
      </div>
      <div className="flex justify-between items-center pt-2 border-t border-slate-800 text-xs">
        <span className="font-semibold text-slate-300">Net Workload Benefit (NWB)</span>
        <span className={`font-mono font-bold text-sm ${nwb >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
          {nwb >= 0 ? "+" : "-"}{formatRate(nwb)} s/hr
        </span>
      </div>
    </div>
  );
}

function PrescriptionCard({ rec, rank }) {
  const [expanded, setExpanded] = useState(false);
  const isApproved = rec.verdict === "APPROVED";
  const isWriteGuardrail = rec.source?.includes("High-Write");
  const isRedundant = rec.source?.includes("Redundant");

  return (
    <div className={`rounded-2xl border transition-all duration-200 overflow-hidden ${
      isApproved
        ? "border-emerald-500/30 bg-emerald-500/5 hover:border-emerald-500/50"
        : "border-rose-500/25 bg-rose-500/5 hover:border-rose-500/40"
    }`}>
      {/* Primary Card Summary */}
      <div className="p-5">
        <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
          
          {/* Rank & Target Table */}
          <div className="flex items-start gap-3.5 flex-1 min-w-0">
            <div className={`w-8 h-8 rounded-xl flex items-center justify-center text-xs font-bold shrink-0 border ${
              isApproved
                ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300"
                : "bg-rose-500/20 border-rose-500/40 text-rose-300"
            }`}>
              #{rank}
            </div>

            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-bold text-white font-mono">{rec.targetTable}</span>
                <ArrowRight className="h-3 w-3 text-slate-500 shrink-0" />
                <span className="text-xs text-cyan-400 font-mono font-semibold">
                  ({(rec.targetColumns || []).join(", ")})
                </span>
                
                {/* Contextual Tag */}
                <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${
                  isApproved
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : isWriteGuardrail
                    ? "border-rose-500/30 bg-rose-500/10 text-rose-300"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                }`}>
                  {isApproved ? "Deployment Recommended" : isWriteGuardrail ? "Guardrail Protected" : "Redundancy Guardrail"}
                </span>
              </div>
              <p className="text-xs text-slate-400 truncate">{rec.source}</p>
            </div>
          </div>

          {/* Verdict Badge */}
          <div className="shrink-0 flex items-center gap-2">
            <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border ${
              isApproved
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300 shadow-sm shadow-emerald-950"
                : "border-rose-500/40 bg-rose-500/15 text-rose-300 shadow-sm shadow-rose-950"
            }`}>
              {isApproved ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
              {rec.verdictLabel || rec.verdict}
            </span>
          </div>
        </div>

        {/* Metrics Row: Cost Drop, Scan Shift, NWB */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-4">
          <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-3 text-center">
            <p className="text-[11px] text-slate-400 font-medium">Query Plan Cost</p>
            <p className={`text-lg font-bold font-mono mt-0.5 ${
              rec.costReductionPct >= 15 ? "text-cyan-400" : "text-slate-400"
            }`}>
              {rec.costReductionPct > 0 ? `-${rec.costReductionPct}%` : "0% (No benefit)"}
            </p>
            <span className="text-[10px] text-slate-500 block mt-0.5">
              {rec.beforePlan?.totalCost} → {rec.afterPlan?.totalCost} units
            </span>
          </div>

          <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-3 text-center">
            <p className="text-[11px] text-slate-400 font-medium">Access Path Shift</p>
            <p className="text-xs font-mono font-semibold text-slate-200 mt-1 leading-snug">
              {rec.scanTransition}
            </p>
            <span className="text-[10px] text-slate-500 block mt-0.5">
              {isApproved ? "Eliminates full table scan" : "Planner maintains current path"}
            </span>
          </div>

          <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-3 text-center">
            <p className="text-[11px] text-slate-400 font-medium">Net Workload Benefit</p>
            <p className={`text-lg font-bold font-mono mt-0.5 ${
              rec.nwbSecHr >= 0 ? "text-emerald-400" : "text-rose-400"
            }`}>
              {rec.nwbSecHr >= 0 ? "+" : ""}{rec.nwbSecHr.toFixed(2)} s/hr
            </p>
            <span className="text-[10px] text-slate-500 block mt-0.5">
              {rec.nwbSecHr >= 0 ? "Net latency saved per hour" : "Net degradation per hour"}
            </span>
          </div>
        </div>

        {/* Humanized Rationale Prose */}
        <div className="mt-3.5 flex items-start gap-2.5 text-xs text-slate-300 bg-slate-950/50 p-3 rounded-xl border border-slate-800/80">
          <Info className="h-4 w-4 text-cyan-400 shrink-0 mt-0.5" />
          <p className="leading-relaxed">{rec.reason}</p>
        </div>

        {/* Migration DDL */}
        {isApproved && (
          <div className="mt-3.5 rounded-xl bg-slate-950 border border-emerald-500/25 p-3.5 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold text-emerald-400 uppercase tracking-wider flex items-center gap-1.5">
                <Code2 className="h-3.5 w-3.5" />
                Production Remediation SQL
              </span>
              <CopyButton text={rec.migrationSql} />
            </div>
            <code className="text-xs font-mono text-emerald-300 break-all select-all block bg-slate-900/60 p-2.5 rounded-lg border border-slate-800">
              {rec.migrationSql}
            </code>
          </div>
        )}
      </div>

      {/* Collapsible EXPLAIN Query Plan Viewer */}
      <button
        onClick={() => setExpanded(v => !v)}
        className="w-full flex items-center justify-between px-5 py-2.5 border-t border-slate-800/70 text-xs text-slate-400 hover:text-slate-200 hover:bg-slate-900/40 transition-colors"
      >
        <span className="font-medium">Inspect Ephemeral EXPLAIN Plans &amp; Frequency Breakdown</span>
        {expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
      </button>

      {expanded && (
        <div className="px-5 pb-5 space-y-4 border-t border-slate-800/60 pt-4 bg-slate-950/30">
          
          {/* NWB Visual Mini-Bar */}
          <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-4">
            <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider mb-2.5">
              Net Workload Benefit Arithmetic Breakdown
            </p>
            <NWBMiniBar
              readGain={rec.readGainSecHr}
              writePenalty={rec.writePenaltySecHr}
              nwb={rec.nwbSecHr}
            />
            <div className="grid grid-cols-3 gap-2.5 mt-3.5 text-center text-xs">
              <div className="rounded-lg bg-slate-900/90 p-2.5 border border-slate-800">
                <span className="text-slate-500 block text-[10px]">Table Row Volume</span>
                <span className="font-mono font-bold text-slate-200">{(rec.actualRowCount || 0).toLocaleString()} rows</span>
              </div>
              <div className="rounded-lg bg-slate-900/90 p-2.5 border border-slate-800">
                <span className="text-slate-500 block text-[10px]">Estimated Reads / Hr</span>
                <span className="font-mono font-bold text-cyan-300">{(rec.readFreqPerHour || 0).toLocaleString()} q/hr</span>
              </div>
              <div className="rounded-lg bg-slate-900/90 p-2.5 border border-slate-800">
                <span className="text-slate-500 block text-[10px]">Estimated Writes / Hr</span>
                <span className="font-mono font-bold text-rose-300">{(rec.writeFreqPerHour || 0).toLocaleString()} w/hr</span>
              </div>
            </div>
          </div>

          {/* Before & After Plans */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 text-xs">
            <div className="rounded-xl border border-rose-500/20 bg-rose-500/5 p-3.5 space-y-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-rose-400">Baseline (No Index)</span>
              <div className="flex justify-between text-slate-400">
                <span>Planner Access:</span>
                <span className="font-mono font-semibold text-slate-200">{rec.beforePlan?.scanType}</span>
              </div>
              <div className="flex justify-between text-slate-400">
                <span>Planner Total Cost:</span>
                <span className="font-mono font-semibold text-slate-200">{rec.beforePlan?.totalCost?.toLocaleString()} units</span>
              </div>
            </div>

            <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-3.5 space-y-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-400">Simulated (Virtual Index)</span>
              <div className="flex justify-between text-slate-400">
                <span>Planner Access:</span>
                <span className="font-mono font-semibold text-emerald-300">{rec.afterPlan?.scanType}</span>
              </div>
              <div className="flex justify-between text-slate-400">
                <span>Planner Total Cost:</span>
                <span className="font-mono font-semibold text-emerald-300">{rec.afterPlan?.totalCost?.toLocaleString()} units</span>
              </div>
            </div>
          </div>

          {/* Simulation Mechanism Info */}
          <p className="text-[11px] text-slate-500 font-mono text-center pt-1">
            Zero-Disk Footprint: {rec.simulationMethod === "hypopg" ? "HypoPG Virtual Index in Memory" : "BEGIN → CREATE INDEX → EXPLAIN → ROLLBACK"}
          </p>
        </div>
      )}
    </div>
  );
}

export default function NWBSimulator({ activeDatabase = "ecommerce", singleStatementCandidate = null, onClearSingleCandidate }) {
  const [data,       setData]       = useState(null);
  const [loading,    setLoading]    = useState(false);
  const [error,      setError]      = useState(null);
  const [singleRes,  setSingleRes]  = useState(null);
  const [singleLoading, setSingleLoading] = useState(false);
  const [filterMode, setFilterMode] = useState("ALL"); // ALL | APPROVED | REJECTED

  // Run autonomous batch simulation
  const runSimulation = useCallback(async (force = false) => {
    setLoading(true);
    setError(null);
    try {
      const url = force ? `${API}/autotuner?force=true` : `${API}/autotuner`;
      const res = await apiFetch(url, { signal: AbortSignal.timeout(90000) });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setData(json);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  // Run single query simulation if candidate loaded from Tab 4
  const runSingleCandidateSimulation = useCallback(async (stmt) => {
    if (!stmt) return;
    setSingleLoading(true);
    try {
      const res = await apiFetch(`${API}/simulate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: stmt.query, table: stmt.table }),
        signal: AbortSignal.timeout(30000),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setSingleRes(json);
    } catch (err) {
      setError(`Single simulation failed: ${err.message}`);
    } finally {
      setSingleLoading(false);
    }
  }, []);

  useEffect(() => {
    runSimulation(false);
  }, [runSimulation]);

  useEffect(() => {
    if (singleStatementCandidate) {
      runSingleCandidateSimulation(singleStatementCandidate);
    }
  }, [singleStatementCandidate, runSingleCandidateSimulation]);

  const approved = data?.recommendations?.filter(r => r.verdict === "APPROVED") || [];
  const rejected = data?.recommendations?.filter(r => r.verdict === "REJECTED") || [];

  return (
    <div className="space-y-6">

      {/* Header & Primary Autonomous Trigger */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Cpu className="h-5 w-5 text-indigo-400" />
            <h2 className="text-base font-bold text-white">Autonomous Workload Simulation &amp; NWB Engine</h2>
            <span className="text-xs font-mono px-2 py-0.5 rounded-full border border-indigo-500/30 bg-indigo-500/10 text-indigo-300">
              Zero-Disk In-Memory Rehearsal
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-1">
            Active Target: <code className="text-cyan-400 font-mono font-bold">{activeDatabase}</code> · Synthesizes candidate indexes and prices Net Workload Benefit in-memory.
          </p>
        </div>

        <button
          onClick={() => runSimulation(true)}
          disabled={loading}
          className="flex items-center gap-2 rounded-xl bg-gradient-to-r from-indigo-600 to-purple-600 px-4 py-2.5 text-xs font-semibold text-white transition-all hover:from-indigo-500 hover:to-purple-500 hover:shadow-lg hover:shadow-indigo-500/20 disabled:opacity-50 shadow-md"
        >
          {loading ? (
            <><Loader2 className="h-4 w-4 animate-spin" /><span>Pricing Access Paths in Memory...</span></>
          ) : (
            <><Play className="h-4 w-4 fill-white" /><span>Run Autonomous Simulation</span></>
          )}
        </button>
      </div>

      {/* Humanized Zero-Risk Rehearsal Guarantee Box */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/40 p-4 flex items-center justify-between gap-4 flex-wrap text-xs">
        <div className="flex items-center gap-3">
          <div className="h-9 w-9 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <p className="font-semibold text-white">Zero Production Alteration Guarantee</p>
            <p className="text-slate-400 mt-0.5">
              Candidate indexes are priced inside ephemeral rollback transactions. No physical disk space is allocated, and no production tables are modified or locked.
            </p>
          </div>
        </div>

        {/* Filter Pills */}
        <div className="flex items-center gap-1.5 border border-slate-800 rounded-xl bg-slate-950/60 p-1">
          {[
            { id: "ALL", label: `All Candidates (${(data?.recommendations || []).length})` },
            { id: "APPROVED", label: `Approved (${approved.length})` },
            { id: "REJECTED", label: `Rejected (${rejected.length})` },
          ].map(f => (
            <button
              key={f.id}
              onClick={() => setFilterMode(f.id)}
              className={`px-3 py-1 rounded-lg text-xs font-semibold transition ${
                filterMode === f.id
                  ? "bg-slate-800 text-white shadow-sm"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {/* Single Candidate Banner (if loaded from Tab 4) */}
      {singleStatementCandidate && (
        <div className="rounded-2xl border border-indigo-500/30 bg-indigo-500/5 p-5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Sliders className="h-4 w-4 text-blue-400" />
              <span className="text-xs font-bold text-blue-300 uppercase tracking-wider">
                Specific Statement Candidate Rehearsal
              </span>
            </div>
            <button
              onClick={onClearSingleCandidate}
              className="text-xs text-slate-500 hover:text-slate-300"
            >
              ✕ Dismiss
            </button>
          </div>
          <p className="text-xs font-mono text-slate-300 bg-slate-950 p-2.5 rounded-xl border border-slate-800">
            {singleStatementCandidate.query}
          </p>
          {singleLoading && (
            <div className="flex items-center gap-2 text-xs text-indigo-300">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Executing in-memory rehearsal on selected statement...</span>
            </div>
          )}
          {singleRes && !singleLoading && (
            <PrescriptionCard rec={singleRes} rank="★" />
          )}
        </div>
      )}

      {/* Error Banner */}
      {error && (
        <div className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-4 flex items-start gap-3">
          <AlertTriangle className="h-5 w-5 text-rose-400 shrink-0 mt-0.5" />
          <div>
            <p className="text-sm font-semibold text-rose-300">Simulation Pipeline Error</p>
            <p className="text-xs text-slate-400 mt-1 font-mono">{error}</p>
          </div>
        </div>
      )}

      {/* Loading Skeleton */}
      {loading && !data && (
        <div className="rounded-2xl border border-slate-800 bg-slate-900/40 p-12 text-center space-y-3">
          <Loader2 className="h-8 w-8 text-indigo-400 animate-spin mx-auto" />
          <p className="text-sm font-semibold text-white">Synthesizing &amp; Rehearsing Candidate Access Paths</p>
          <p className="text-xs text-slate-400 max-w-md mx-auto">
            PostgreSQL query planner is pricing ephemeral indexes in memory. Zero physical disk changes.
          </p>
        </div>
      )}

      {/* Summary Stat Tiles */}
      {data && !loading && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <div className="rounded-2xl border border-cyan-500/20 bg-cyan-500/5 p-4 text-center">
            <span className="text-[11px] text-slate-400 uppercase font-semibold">Candidates Tested</span>
            <p className="text-2xl font-bold font-mono text-cyan-300 mt-1">{data.candidateCount}</p>
            <span className="text-[10px] text-slate-500 block mt-0.5">Across catalogs &amp; telemetry</span>
          </div>
          <div className="rounded-2xl border border-emerald-500/20 bg-emerald-500/5 p-4 text-center">
            <span className="text-[11px] text-slate-400 uppercase font-semibold">Approved Indexes</span>
            <p className="text-2xl font-bold font-mono text-emerald-300 mt-1">{data.approvedCount}</p>
            <span className="text-[10px] text-slate-500 block mt-0.5">Net positive workload gain</span>
          </div>
          <div className="rounded-2xl border border-rose-500/20 bg-rose-500/5 p-4 text-center">
            <span className="text-[11px] text-slate-400 uppercase font-semibold">Rejected Proposals</span>
            <p className="text-2xl font-bold font-mono text-rose-300 mt-1">{data.rejectedCount}</p>
            <span className="text-[10px] text-slate-500 block mt-0.5">Write penalties &amp; redundancy</span>
          </div>
          <div className="rounded-2xl border border-indigo-500/20 bg-indigo-500/5 p-4 text-center">
            <span className="text-[11px] text-slate-400 uppercase font-semibold">Rehearsal Time</span>
            <p className="text-2xl font-bold font-mono text-indigo-300 mt-1">{((data.elapsedMs || 0)/1000).toFixed(1)}s</p>
            <span className="text-[10px] text-slate-500 block mt-0.5">In-memory execution</span>
          </div>
        </div>
      )}

      {/* Ranked Prescription List */}
      {data && !loading && (
        <div className="space-y-6">
          
          {/* Approved Proposals */}
          {(filterMode === "ALL" || filterMode === "APPROVED") && approved.length > 0 && (
            <div className="space-y-3.5">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                <h3 className="text-xs font-bold uppercase tracking-wider text-emerald-400">
                  Approved for Production — High Net Workload Benefit ({approved.length})
                </h3>
              </div>
              {approved.map((rec, i) => (
                <PrescriptionCard key={rec.id} rec={rec} rank={i + 1} />
              ))}
            </div>
          )}

          {/* Rejected Proposals */}
          {(filterMode === "ALL" || filterMode === "REJECTED") && rejected.length > 0 && (
            <div className="space-y-3.5">
              <div className="flex items-center gap-2">
                <XCircle className="h-4 w-4 text-rose-400" />
                <h3 className="text-xs font-bold uppercase tracking-wider text-rose-400">
                  Rejected Proposals — Guardrails &amp; Redundant Index Warnings ({rejected.length})
                </h3>
              </div>
              {rejected.map((rec, i) => (
                <PrescriptionCard key={rec.id} rec={rec} rank={approved.length + i + 1} />
              ))}
            </div>
          )}

          {approved.length === 0 && rejected.length === 0 && (
            <div className="rounded-2xl border border-slate-800 bg-slate-900/30 p-12 text-center space-y-2">
              <CheckCircle2 className="h-10 w-10 text-emerald-400 mx-auto mb-2" />
              <p className="text-base font-semibold text-white">Database Appears Well-Indexed</p>
              <p className="text-xs text-slate-400 max-w-md mx-auto">
                No unindexed foreign keys or slow queries identified that meet the 15% cost reduction and positive NWB threshold.
              </p>
            </div>
          )}
        </div>
      )}

    </div>
  );
}
