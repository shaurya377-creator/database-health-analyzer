import { useState, useEffect, useMemo } from "react";
import {
  Gauge, HardDrive, Database, Layers,
  TrendingUp, ShieldCheck, AlertTriangle, AlertCircle, Clock,
  ArrowRight, Activity, Zap, CheckCircle2, ChevronRight,
  Sliders, Cpu, Terminal, ShieldAlert, Loader2
} from "lucide-react";
import HealthScoreGauge, { getScoreConfig, getMetricColor } from "./overview/HealthScoreGauge";
import WorkloadChart from "./overview/WorkloadChart";
import { API, apiFetch } from "../hooks/useApi";

function summarizeFaultCounts(patterns = [], criticalCount = 0, warningCount = 0) {
  if (patterns.length > 0) {
    const byClass = new Map();
    for (const p of patterns) {
      const cls = p.faultClass || "Schema Issue";
      byClass.set(cls, (byClass.get(cls) || 0) + 1);
    }
    const parts = [...byClass.entries()]
      .slice(0, 3)
      .map(([cls, count]) => `${count} ${cls}${count > 1 ? "s" : ""}`);
    return parts.join(", ");
  }
  const bits = [];
  if (criticalCount > 0) bits.push(`${criticalCount} critical fault${criticalCount > 1 ? "s" : ""}`);
  if (warningCount > 0) bits.push(`${warningCount} warning${warningCount > 1 ? "s" : ""}`);
  return bits.join(" and ");
}

function getBannerConfig(score, cacheHitPct, criticalCount, warningCount, patterns = [], currentDb = "database", totalRows = 0, scannedTables = 0) {
  const faultSummary = summarizeFaultCounts(patterns, criticalCount, warningCount);
  const scaleText = `${scannedTables} user relation${scannedTables === 1 ? "" : "s"} (${totalRows.toLocaleString()} live rows)`;

  if (score >= 80) {
    return {
      border: "border-emerald-900/60 bg-emerald-950/20",
      iconBox: "bg-emerald-950/40 border-emerald-800 text-emerald-400",
      icon: <CheckCircle2 className="h-5 w-5" />,
      title: `Optimal Health on "${currentDb}" — Operating Efficiently`,
      description: `Scanned ${scaleText} at ${score}/100 with a ${cacheHitPct}% buffer cache hit ratio. ${
        faultSummary
          ? `Identified ${faultSummary} available for targeted tuning.`
          : "All scanned relations adhere to primary key, foreign key, and index coverage checks."
      }`,
    };
  }
  if (score >= 60) {
    return {
      border: "border-blue-900/60 bg-blue-950/20",
      iconBox: "bg-blue-950/40 border-blue-800 text-blue-400",
      icon: <CheckCircle2 className="h-5 w-5" />,
      title: `Good Baseline Health on "${currentDb}" — Actionable Gains Available`,
      description: `Scanned ${scaleText} at ${score}/100 (${cacheHitPct}% RAM cache hit). ${
        faultSummary ? `Audit detected ${faultSummary}.` : "Review workload rehearsal for targeted query speedups."
      }`,
    };
  }
  if (score >= 40) {
    return {
      border: "border-amber-900/60 bg-amber-950/20",
      iconBox: "bg-amber-950/40 border-amber-800 text-amber-400",
      icon: <AlertTriangle className="h-5 w-5" />,
      title: `Needs Attention on "${currentDb}" — Structural & Index Gaps`,
      description: `Health is degraded at ${score}/100 across ${scaleText}. ${
        faultSummary ? `Detected ${faultSummary} contributing to sequential scan overhead.` : "Sequential scans are elevating planner cost."
      }`,
    };
  }
  return {
    border: "border-rose-900/60 bg-rose-950/20",
    iconBox: "bg-rose-950/40 border-rose-800 text-rose-400",
    icon: <AlertCircle className="h-5 w-5" />,
    title: `Critical Bottlenecks Detected on "${currentDb}"`,
    description: `Health score is critical at ${score}/100 across ${scaleText}. ${
      faultSummary ? `Active issues: ${faultSummary}.` : "Severe structural defects and sequential scans require immediate remediation."
    }`,
  };
}

const TONE_CLASSES = {
  rose: {
    border: "hover:border-rose-700",
    badge: "bg-rose-950/40 text-rose-300 border-rose-900/60",
    chevron: "group-hover:text-rose-400",
  },
  amber: {
    border: "hover:border-amber-700",
    badge: "bg-amber-950/40 text-amber-300 border-amber-900/60",
    chevron: "group-hover:text-amber-400",
  },
  blue: {
    border: "hover:border-blue-700",
    badge: "bg-blue-950/40 text-blue-300 border-blue-900/60",
    chevron: "group-hover:text-blue-400",
  },
  emerald: {
    border: "hover:border-emerald-700",
    badge: "bg-emerald-950/40 text-emerald-300 border-emerald-900/60",
    chevron: "group-hover:text-emerald-400",
  },
  zinc: {
    border: "hover:border-zinc-600",
    badge: "bg-[#18181b] text-zinc-300 border-[#27272a]",
    chevron: "group-hover:text-zinc-200",
  },
};

function buildDynamicActionPlan({
  patterns = [],
  tunerData = null,
  tunerLoading = false,
  slowQueries = [],
  tableActivity = [],
  workload = {},
  subScores = {},
  currentDb = "database",
}) {
  const items = [];

  // 1. Critical schema defects (Missing PK, >50% bloat, etc.) — one distinct card per critical fault
  const criticalPatterns = patterns.filter(p => p.severity === "CRITICAL");
  for (const cp of criticalPatterns.slice(0, 2)) {
    items.push({
      key: `crit-${cp.faultClass}-${cp.table}-${cp.column || ""}`,
      priority: 100,
      tone: "rose",
      badge: `CRITICAL · ${cp.faultClass}`,
      title: `Fix "${cp.table}"${cp.column && cp.column !== "(all columns)" ? ` (${cp.column})` : ""}`,
      description: `${cp.issue} (${cp.affectedRows || "active table"}). ${
        cp.faultClass === "Missing Primary Key"
          ? "Add a PRIMARY KEY to enable row identity and prevent O(n) scans."
          : cp.impact || "Immediate structural remediation recommended."
      }`,
      tab: "audit",
    });
  }

  // 2. Top Approved ML NWB Index Proposals (actual simulation results for THIS DB)
  const recs = tunerData?.recommendations || [];
  const approvedRecs = recs.filter(r => r.verdict === "APPROVED");
  const rejectedRecs = recs.filter(r => r.verdict === "REJECTED");

  if (tunerLoading && !tunerData) {
    items.push({
      key: "sim-loading",
      priority: 92,
      tone: "blue",
      badge: "ML REHEARSAL · Running",
      title: `Simulating Index Paths on "${currentDb}"`,
      description: "Executing ephemeral EXPLAIN plans and LightGBM Net Workload Benefit scoring across detected table predicates...",
      tab: "simulation",
      isLoading: true,
    });
  } else {
    for (const rec of approvedRecs.slice(0, 2)) {
      const cols = (rec.targetColumns || []).join(", ");
      const transition = rec.scanTransition || "Planner upgrade";
      items.push({
        key: `nwb-app-${rec.targetTable}-${cols}`,
        priority: 95 - approvedRecs.indexOf(rec) * 5,
        tone: "blue",
        badge: `INDEX GAIN · +${rec.nwbSecHr}s/hr NWB`,
        title: `Index "${rec.targetTable}" (${cols})`,
        description: `${transition} cuts query cost by -${rec.costReductionPct}% (${rec.beforePlan?.totalCost ?? "?"} → ${rec.afterPlan?.totalCost ?? "?"}), net +${rec.nwbSecHr}s/hr after write overhead.`,
        tab: "simulation",
      });
    }
  }

  // 3. Remaining distinct Warning Fault Classes (Unindexed FK, Redundant Index, Nullable Boolean, Table Bloat)
  const warningPatterns = patterns.filter(p => p.severity !== "CRITICAL");
  const groupedWarnings = new Map();
  for (const wp of warningPatterns) {
    const cls = wp.faultClass || "Schema Warning";
    if (!groupedWarnings.has(cls)) groupedWarnings.set(cls, []);
    groupedWarnings.get(cls).push(wp);
  }

  for (const [faultClass, group] of groupedWarnings.entries()) {
    const first = group[0];
    const targetNames = [...new Set(group.map(g =>
      g.column ? `${g.table}.${g.column}` : g.table
    ))];
    const previewList = targetNames.slice(0, 2).join(", ") + (targetNames.length > 2 ? ` +${targetNames.length - 2} more` : "");

    let title = `${faultClass}: ${previewList}`;
    let desc = first.description || first.issue;
    if (group.length > 1) {
      title = `${group.length} ${faultClass}s Detected`;
      desc = `Affects ${previewList}. First impact: ${first.issue} on "${first.table}" (${first.affectedRows || "active"}).`;
    } else if (faultClass === "Redundant Index") {
      desc = `Drop redundant index on "${first.table}" (${first.affectedRows || "duplicate B-tree"}) to eliminate double write overhead.`;
    } else if (faultClass === "Unindexed Foreign Key") {
      desc = `Column "${first.table}.${first.column}" (${first.affectedRows}) has no leading index for joins or cascading deletes.`;
    } else if (faultClass === "Nullable Boolean") {
      desc = `Add DEFAULT FALSE / NOT NULL on "${first.table}.${first.column}" (${first.affectedRows}) to prevent three-valued logic bugs.`;
    } else if (faultClass === "Table Bloat") {
      desc = `Run VACUUM on "${first.table}" (${first.affectedRows}) to reclaim dead tuple space.`;
    }

    items.push({
      key: `warn-${faultClass}`,
      priority: faultClass === "Unindexed Foreign Key" ? 82 : faultClass === "Table Bloat" ? 80 : 72,
      tone: "amber",
      badge: `${group.length > 1 ? `${group.length}× ` : ""}${faultClass}`,
      title,
      description: desc,
      tab: "audit",
    });
  }

  // 4. Slow Query Latency Outliers from pg_stat_statements
  const slowOutliers = slowQueries.filter(q => parseFloat(q.meanTime || 0) > 10);
  if (slowOutliers.length > 0) {
    const topQ = slowOutliers[0];
    items.push({
      key: `slow-${topQ.id}`,
      priority: parseFloat(topQ.meanTime || 0) > 100 ? 94 : 78,
      tone: parseFloat(topQ.meanTime || 0) > 100 ? "rose" : "amber",
      badge: `LATENCY · ${parseFloat(topQ.meanTime).toFixed(1)}ms avg`,
      title: `Slow Query on "${topQ.table || "cluster"}"`,
      description: `${slowOutliers.length} statement${slowOutliers.length > 1 ? "s exceed" : " exceeds"} 10ms mean latency (${topQ.calls} calls, ${topQ.totalTime}ms total). Rehearse an index directly from Query Listing.`,
      tab: "queries",
    });
  } else if (slowQueries.length > 0) {
    const heaviest = [...slowQueries].sort((a, b) => parseFloat(b.totalTime || 0) - parseFloat(a.totalTime || 0))[0];
    if (heaviest && parseFloat(heaviest.totalTime || 0) > 0) {
      items.push({
        key: `heavy-q-${heaviest.id}`,
        priority: 45,
        tone: "zinc",
        badge: `TOP QUERY · ${heaviest.totalTime}ms total`,
        title: `Most Active SQL: "${heaviest.table || heaviest.queryType}"`,
        description: `Executed ${heaviest.calls}× at ${parseFloat(heaviest.meanTime || 0).toFixed(2)}ms avg latency (${heaviest.cache_hit_pct ?? "100"}% buffer hit). Inspect or run ad-hoc EXPLAIN simulation.`,
        tab: "queries",
      });
    }
  }

  // 5. Rejected Write-Contention Guardrails (only when this DB actually rejected candidates due to writes)
  const writeRejected = rejectedRecs.filter(r =>
    r.verdictLabel?.includes("WRITE PENALTY") || r.writePenaltySecHr > r.readGainSecHr
  );
  if (writeRejected.length > 0) {
    const rej = writeRejected[0];
    items.push({
      key: `guard-${rej.targetTable}-${(rej.targetColumns || []).join(",")}`,
      priority: 65,
      tone: "rose",
      badge: `GUARDRAIL · ${rej.writeFreqPerHour?.toLocaleString?.() || rej.writeFreqPerHour} writes/hr`,
      title: `Blocked Index on "${rej.targetTable}"`,
      description: `NWB rejected indexing (${(rej.targetColumns || []).join(", ")}) because write penalty (-${rej.writePenaltySecHr}s/hr) outweighs read gain (+${rej.readGainSecHr}s/hr).`,
      tab: "simulation",
    });
  }

  // 6. Live Table Bloat / Vacuum Signal from tableActivity (even if <20% formal fault threshold, if >=5%)
  const bloatedTbl = [...tableActivity]
    .filter(t => parseFloat(t.deadRatio || 0) >= 5)
    .sort((a, b) => parseFloat(b.deadRatio) - parseFloat(a.deadRatio))[0];
  if (bloatedTbl && !groupedWarnings.has("Table Bloat")) {
    items.push({
      key: `vacuum-${bloatedTbl.tableName}`,
      priority: bloatedTbl.deadRatio >= 20 ? 85 : 58,
      tone: bloatedTbl.deadRatio >= 20 ? "rose" : "amber",
      badge: `VACUUM · ${bloatedTbl.deadRatio}% Dead Tuples`,
      title: `Maintain "${bloatedTbl.tableName}"`,
      description: `Relation has ${bloatedTbl.deadTuples?.toLocaleString?.() || bloatedTbl.deadTuples} dead tuples (${bloatedTbl.deadRatio}% of live rows). Run VACUUM ANALYZE to keep planner stats sharp.`,
      tab: "audit",
    });
  }

  // 7. Verified / Workload Profile Fallback Card(s) only when fewer than 3 database findings exist
  if (items.length < 3 && tableActivity.length > 0) {
    const busiest = tableActivity[0];
    const isReadDominant = (workload.reads ?? 50) >= 70;
    items.push({
      key: `workload-profile-${busiest.tableName}`,
      priority: 30,
      tone: "zinc",
      badge: `WORKLOAD · ${workload.reads ?? 0}% READ / ${workload.writes ?? 0}% WRITE`,
      title: `Busiest Relation: "${busiest.tableName}"`,
      description: `${(busiest.readTuples || 0).toLocaleString()} read tuples and ${(busiest.writeMutations || 0).toLocaleString()} mutations (${busiest.idxScans || 0} idx / ${busiest.seqScans || 0} seq scans). ${
        isReadDominant ? "Read-heavy traffic favors selective covering indexes." : "Write-intensive pattern requires lean index maintenance."
      }`,
      tab: "simulation",
    });
  }

  if (items.length < 3 && !tunerLoading && approvedRecs.length === 0) {
    items.push({
      key: "sim-verified-clean",
      priority: 25,
      tone: "emerald",
      badge: `REHEARSAL · ${tunerData?.candidateCount ?? 0} Evaluated`,
      title: `Access Paths Verified on "${currentDb}"`,
      description: tunerData?.candidateCount > 0
        ? `Evaluated ${tunerData.candidateCount} index candidate(s) with LightGBM NWB scoring; no further beneficial B-tree indexes required.`
        : "No unindexed scan bottlenecks detected across current catalog relations or statement telemetry.",
      tab: "simulation",
    });
  }

  if (items.length < 3 && patterns.length === 0 && (subScores.absentKeysHealth ?? 25) === 25) {
    items.push({
      key: "schema-verified-clean",
      priority: 20,
      tone: "emerald",
      badge: "INTEGRITY · 25/25",
      title: `Clean Relational Schema on "${currentDb}"`,
      description: `Zero missing primary keys, unindexed foreign keys, redundant indexes, or bloat warnings across ${tableActivity.length} user table(s).`,
      tab: "audit",
    });
  }

  // Deduplicate by key, sort descending by priority, keep up to 6 distinct DB-specific items
  const seen = new Set();
  return items
    .sort((a, b) => b.priority - a.priority)
    .filter((item) => {
      if (seen.has(item.key)) return false;
      seen.add(item.key);
      return true;
    })
    .slice(0, 6);
}

export default function Overview({
  overview,
  auditData,
  slowData,
  loading,
  onNavigateTab
}) {
  const [tunerData, setTunerData] = useState(null);
  const [tunerLoading, setTunerLoading] = useState(true);

  // Fetch full simulation recommendations for this specific mounted database
  useEffect(() => {
    let isMounted = true;
    setTunerLoading(true);
    setTunerData(null);

    apiFetch(`${API}/autotuner/candidates`)
      .then(res => res.ok ? res.json() : { recommendations: [] })
      .then(data => {
        if (!isMounted) return;
        setTunerData(data);
      })
      .catch(() => {
        if (isMounted) setTunerData({ recommendations: [] });
      })
      .finally(() => {
        if (isMounted) setTunerLoading(false);
      });
    return () => { isMounted = false; };
  }, [overview?.database, overview?.healthScore]);

  const healthScore = overview?.healthScore ?? 80;
  const subScores = overview?.subScores || {
    indexEfficiency:  25.0,
    tableBloatHealth: 25.0,
    absentKeysHealth: 25.0,
    slowQueryHealth:  25.0,
  };

  const scannedTables = overview?.scannedTables ?? 0;
  const rawTotalRows  = overview?.totalRows ?? 0;
  const totalRows     = rawTotalRows.toLocaleString();
  const databaseSize  = overview?.databaseSize ?? "—";
  const cacheHitPct   = overview?.cacheHitPct ?? 95.0;
  const patterns      = auditData?.patterns || [];
  const criticalCount = overview?.criticalCount ?? 0;
  const warningCount  = overview?.warningCount ?? 0;
  const totalAlerts   = patterns.length > 0 ? patterns.length : (overview?.alerts ?? (criticalCount + warningCount));
  const workload      = overview?.workload || { reads: 70, writes: 30 };
  const tableActivity = overview?.tableActivity || [];
  const currentDb     = overview?.database || "database";
  const slowQueries   = slowData?.queries || [];

  // Derive actual active schemas dynamically (handles multi-schema DBs like media/analytics/catalog)
  const schemaLabel = useMemo(() => {
    const schemas = new Set(
      tableActivity.map((t) => {
        const name = t.tableName || "";
        return name.includes(".") ? name.split(".")[0] : "public";
      })
    );
    if (schemas.size === 0) return "user schemas";
    const list = [...schemas];
    if (list.length === 1) return `in ${list[0]} schema`;
    return `across ${list.slice(0, 3).join(", ")}${list.length > 3 ? ` +${list.length - 3}` : ""}`;
  }, [tableActivity]);

  const banner = getBannerConfig(
    healthScore,
    cacheHitPct,
    criticalCount,
    warningCount,
    patterns,
    currentDb,
    rawTotalRows,
    scannedTables
  );

  const actionItems = useMemo(() => buildDynamicActionPlan({
    patterns,
    tunerData,
    tunerLoading,
    slowQueries,
    tableActivity,
    workload,
    subScores,
    currentDb,
  }), [patterns, tunerData, tunerLoading, slowQueries, tableActivity, workload, subScores, currentDb]);

  const componentCards = [
    {
      id: "index",
      title: "Index Scan Efficiency",
      pts: subScores.indexEfficiency ?? 0,
      description: "Ratio of operational index scans vs sequential scans in pg_stat_user_tables.",
      humanRating: {
        Optimal: "Performing Efficiently",
        Good: "Acceptable latency with minor drift",
        "Needs Attention": "Sequential scans causing I/O overhead",
        "Critical Risk": "Major defect causing full table scans",
      },
    },
    {
      id: "bloat",
      title: "Table Bloat & Vacuum",
      pts: subScores.tableBloatHealth ?? 0,
      description: "Penalizes relations where dead tuple accumulation exceeds the 20% threshold.",
      humanRating: {
        Optimal: "Low dead tuple overhead",
        Good: "Acceptable dead tuple volume",
        "Needs Attention": "Moderate bloat accumulating",
        "Critical Risk": "Severe bloat requiring VACUUM",
      },
    },
    {
      id: "keys",
      title: "Key & Constraint Integrity",
      pts: subScores.absentKeysHealth ?? 0,
      description: "Deducts 10 pts per missing primary key and 5 pts per unindexed foreign key.",
      humanRating: {
        Optimal: "Full PK & FK Index Coverage",
        Good: "Minor foreign key index gaps",
        "Needs Attention": "Unindexed foreign keys causing slow joins",
        "Critical Risk": "Missing primary keys and unindexed relations",
      },
    },
    {
      id: "latency",
      title: "Query Latency Compliance",
      pts: subScores.slowQueryHealth ?? 0,
      description: "Monitors mean execution latency distribution from pg_stat_statements.",
      humanRating: {
        Optimal: "Sub-millisecond query execution",
        Good: "Queries executing within safe thresholds",
        "Needs Attention": "Mean latency exceeding safe 10ms threshold",
        "Critical Risk": "Outlier latency bottlenecks (>100ms)",
      },
    },
  ];

  return (
    <div className="space-y-4">

      {/* Executive Summary Banner */}
      <div className={`rounded-md border p-4 transition-all ${banner.border}`}>
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className={`h-9 w-9 rounded-md flex items-center justify-center shrink-0 border ${banner.iconBox}`}>
              {banner.icon}
            </div>
            <div className="space-y-0.5">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-sm font-bold text-white leading-tight">
                  {banner.title}
                </h2>
                <span className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-[#18181b] border border-[#27272a] text-zinc-300">
                  {currentDb}
                </span>
              </div>
              <p className="text-xs text-zinc-300 leading-relaxed max-w-4xl">
                {banner.description}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 self-start lg:self-center shrink-0">
            <button
              onClick={() => onNavigateTab("audit")}
              className="console-btn-secondary px-3 py-1.5 text-xs inline-flex items-center gap-1.5"
            >
              <span>{totalAlerts} Schema Findings</span>
              <ArrowRight className="h-3 w-3 text-zinc-400" />
            </button>
            <button
              onClick={() => onNavigateTab("simulation")}
              className="console-btn-primary px-3 py-1.5 text-xs inline-flex items-center gap-1.5"
            >
              <Cpu className="h-3.5 w-3.5" />
              <span>Simulate Fixes in Memory</span>
            </button>
          </div>
        </div>
      </div>

      {/* Primary Metrics Grid: Gauge + 4 Component Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-stretch">
        
        {/* Composite Health Score Gauge */}
        <div className="lg:col-span-1 rounded-md border border-[#232329] bg-[#111114] p-5 flex flex-col justify-between h-full">
          <HealthScoreGauge score={healthScore} subScores={subScores} />
          <div className="mt-3 pt-3 border-t border-[#1f1f24] text-center">
            <p className="text-[11px] font-mono text-zinc-500">
              Deterministic 4x25 catalog scoring algorithm
            </p>
          </div>
        </div>

        {/* 4 Component Readings (0–25 pts each) */}
        <div className="lg:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-3 h-full">
          {componentCards.map((card) => {
            const style = getMetricColor(card.pts, 25);
            const pct = Math.max(0, Math.min(100, (card.pts / 25) * 100));
            const ratingText = card.humanRating[style.status] || style.status;

            return (
              <div
                key={card.id}
                className="rounded-md border border-[#232329] bg-[#111114] p-4 flex flex-col justify-between h-full transition"
              >
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-zinc-300">{card.title}</span>
                    <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-[#18181b] border border-[#27272a] text-zinc-300">
                      {style.status}
                    </span>
                  </div>
                  <div className="flex items-baseline gap-2 mt-2">
                    <span className={`text-xl font-bold font-mono tabular-nums ${style.textClass}`}>
                      {card.pts.toFixed(1)}
                    </span>
                    <span className="text-xs text-zinc-500 font-mono">/ 25.0</span>
                  </div>
                </div>

                <div className="my-2.5">
                  <div className="h-1.5 rounded-full bg-[#18181b] overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-500 ${style.barBg}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>

                <div>
                  <p className="text-xs font-medium text-zinc-300">{ratingText}</p>
                  <p className="text-[11px] text-zinc-500 mt-0.5 leading-snug">
                    {card.description}
                  </p>
                </div>
              </div>
            );
          })}
        </div>

      </div>

      {/* Catalog Quick Stats Row */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: "Scanned Tables", value: scannedTables, sub: schemaLabel, icon: Layers, iconColor: "text-blue-400" },
          { label: "Database Size",  value: databaseSize,  sub: "pg_database_size", icon: HardDrive, iconColor: "text-zinc-300" },
          { label: "Total Row Volume", value: totalRows, sub: "live tuples counted", icon: Database, iconColor: "text-emerald-400" },
          { label: "Shared Buffer Hit", value: `${cacheHitPct}%`, sub: "served from RAM", icon: Zap, iconColor: "text-amber-400" },
        ].map(({ label, value, sub, icon: Icon, iconColor }) => (
          <div key={label} className="rounded-md border border-[#232329] bg-[#111114] p-3.5">
            <div className="flex items-center justify-between">
              <span className="text-xs text-zinc-400 font-medium">{label}</span>
              <Icon className={`h-4 w-4 ${iconColor}`} />
            </div>
            <p className="text-lg font-bold font-mono text-white mt-1 tabular-nums">{value}</p>
            <p className="text-[10px] font-mono text-zinc-500 mt-0.5">{sub}</p>
          </div>
        ))}
      </div>

      {/* Visual Workload Charts */}
      <WorkloadChart workload={workload} tableActivity={tableActivity} />

      {/* 100% Dynamic Recommended Action Plan Cards tailored to the active DB */}
      <div className="rounded-md border border-[#232329] bg-[#111114] p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <Sliders className="h-4 w-4 text-blue-400" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-white">
              Recommended Action Plan · <span className="text-blue-400 font-mono lowercase">{currentDb}</span>
            </h3>
          </div>
          <span className="text-[11px] font-mono text-zinc-500">
            {actionItems.length} DB-specific action{actionItems.length === 1 ? "" : "s"} prioritized from live telemetry
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
          {actionItems.map((item) => {
            const toneStyle = TONE_CLASSES[item.tone] || TONE_CLASSES.zinc;
            return (
              <div
                key={item.key}
                onClick={() => onNavigateTab(item.tab)}
                className={`p-3.5 rounded-md border border-[#232329] ${toneStyle.border} bg-[#0c0c0e] cursor-pointer transition space-y-1.5 group flex flex-col justify-between`}
              >
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className={`text-[10px] font-bold font-mono px-2 py-0.5 rounded border truncate ${toneStyle.badge}`}>
                      {item.badge}
                    </span>
                    {item.isLoading ? (
                      <Loader2 className="h-3.5 w-3.5 text-blue-400 animate-spin shrink-0" />
                    ) : (
                      <ChevronRight className={`h-3.5 w-3.5 text-zinc-500 shrink-0 transition ${toneStyle.chevron}`} />
                    )}
                  </div>
                  <p className="text-xs font-semibold text-white">
                    {item.title}
                  </p>
                  <p className="text-[11px] text-zinc-400 leading-relaxed font-mono">
                    {item.description}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      </div>

    </div>
  );
}
