import { useState } from "react";
import {
  FileText, Search, Play, Clock, Database,
  TrendingUp, AlertTriangle, AlertCircle, CheckCircle, ArrowRight,
  Copy, Check, ChevronDown, ChevronUp, Filter, Activity, Terminal
} from "lucide-react";

function getHumanQueryName(query = "", table = "", queryType = "") {
  const q = query.toLowerCase();
  const tbl = (table || "").toLowerCase();

  // Known benchmark specializations
  if (tbl === "orders") {
    if (q.includes("customer_id")) return "Customer Order History Lookup";
    if (q.includes("order_status")) return "Order Status Filtering";
    if (q.includes("order_purchase_timestamp")) return "Order Date Range Scan";
    return "Orders Table Record Scan";
  }
  if (tbl === "order_items") {
    if (q.includes("order_id")) return "Order Line Items Retrieval";
    if (q.includes("product_id")) return "Product Order Association";
    if (q.includes("price")) return "Price & Freight Aggregation";
    return "Order Items Inventory Scan";
  }
  if (tbl === "products") {
    if (q.includes("category_name")) return "Product Category Search";
    return "Product Catalog Lookup";
  }
  if (tbl === "customers") {
    if (q.includes("customer_unique_id")) return "Customer Unique ID Verification";
    if (q.includes("zip_code") || q.includes("city")) return "Customer Geographic Search";
    return "Customer Profile Scan";
  }

  // Schema-agnostic dynamic naming for any relational database
  const readableTbl = tbl && tbl !== "other"
    ? tbl.split("_").map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ")
    : "Relation";

  if (q.includes("join")) return `${readableTbl} Relational Join`;
  if (q.includes("group by") || q.includes("count(") || q.includes("sum(")) return `${readableTbl} Aggregate Telemetry`;
  if (q.includes("where")) return `${readableTbl} Filtered Scan`;

  if (queryType === "SELECT") return `${readableTbl} Point / Range Read`;
  if (queryType === "INSERT") return `${readableTbl} Ingestion Write`;
  if (queryType === "UPDATE") return `${readableTbl} Record Mutation`;
  if (queryType === "DELETE") return `${readableTbl} Purge Operation`;
  return `${readableTbl} Statement`;
}

function getLatencyBadge(meanTime) {
  const ms = parseFloat(meanTime) || 0;
  if (ms < 2.0) {
    return {
      label: "Fast (<2ms)",
      badge: "border-emerald-900/60 bg-emerald-950/30 text-emerald-400",
      text: "text-emerald-400",
    };
  }
  if (ms < 10.0) {
    return {
      label: "Normal (2-10ms)",
      badge: "border-blue-900/60 bg-blue-950/30 text-blue-400",
      text: "text-blue-400",
    };
  }
  if (ms < 50.0) {
    return {
      label: "Noticeable (10-50ms)",
      badge: "border-amber-900/60 bg-amber-950/30 text-amber-400",
      text: "text-amber-400",
    };
  }
  return {
    label: "Slow (>50ms)",
    badge: "border-rose-900/60 bg-rose-950/30 text-rose-400",
    text: "text-rose-400",
  };
}

function CopySqlButton({ text }) {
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
      className="p-1 rounded border border-[#27272a] hover:border-zinc-500 bg-[#18181b] text-zinc-400 hover:text-zinc-200 transition"
      title="Copy raw SQL"
    >
      {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
    </button>
  );
}

export default function SlowQueryLogs({ queries = [], aggregate = {}, loading = false, onSimulateCandidate }) {
  const [search,      setSearch]      = useState("");
  const [typeFilter,  setTypeFilter]  = useState("ALL");
  const [sortBy,      setSortBy]      = useState("totalTime"); // totalTime | meanTime | calls
  const [expandedId,  setExpandedId]  = useState(null);

  const filtered = queries
    .filter(q => {
      if (typeFilter !== "ALL" && q.queryType !== typeFilter) return false;
      if (search && !q.query.toLowerCase().includes(search.toLowerCase()) && !q.table.toLowerCase().includes(search.toLowerCase())) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (sortBy === "meanTime") return parseFloat(b.meanTime || 0) - parseFloat(a.meanTime || 0);
      if (sortBy === "calls") return parseInt(b.calls || 0) - parseInt(a.calls || 0);
      return parseFloat(b.totalTime || 0) - parseFloat(a.totalTime || 0);
    });

  const avgLatency = aggregate?.avgMeanTime || 0;
  const criticalCount = aggregate?.criticalCount || 0;
  const totalCalls = aggregate?.totalCalls || 0;

  return (
    <div className="space-y-4">

      {/* Header & Primary Controls */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-blue-400" />
            <h2 className="text-sm font-bold text-white uppercase tracking-wider">Live Query Performance Ranking</h2>
            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[#18181b] border border-[#27272a] text-zinc-400">
              pg_stat_statements
            </span>
          </div>
          <p className="text-xs text-zinc-400 mt-0.5">
            Kernel execution telemetry filtered strictly for user relations. Click <strong>"Simulate"</strong> to price candidate indexes in Tab 3.
          </p>
        </div>

        {/* Search, Filter & Sort Bar */}
        <div className="flex items-center gap-2.5 flex-wrap">
          <div className="relative">
            <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-zinc-500" />
            <input
              type="text"
              placeholder="Search SQL or table..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              className="bg-[#111114] border border-[#232329] rounded-md pl-8 pr-3 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-blue-500 w-44 sm:w-52"
            />
          </div>

          <div className="flex items-center gap-1 border border-[#232329] rounded-md bg-[#111114] p-0.5">
            {["ALL", "SELECT", "INSERT", "UPDATE"].map(t => (
              <button
                key={t}
                onClick={() => setTypeFilter(t)}
                className={`px-2 py-1 text-[11px] font-semibold rounded transition ${
                  typeFilter === t
                    ? "bg-[#2563eb] text-white"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {t}
              </button>
            ))}
          </div>

          <select
            value={sortBy}
            onChange={e => setSortBy(e.target.value)}
            className="bg-[#111114] border border-[#232329] rounded-md px-2.5 py-1.5 text-xs text-zinc-300 focus:outline-none cursor-pointer"
          >
            <option value="totalTime">Sort: Total Exec Time</option>
            <option value="meanTime">Sort: Mean Latency</option>
            <option value="calls">Sort: Call Count</option>
          </select>
        </div>
      </div>

      {/* Aggregate Statistics Header */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="rounded-md border border-[#232329] bg-[#111114] p-3.5 text-center">
          <span className="text-[11px] font-mono text-zinc-400 uppercase">Total Executions</span>
          <p className="text-lg font-bold font-mono text-white mt-1 tabular-nums">{totalCalls.toLocaleString()}</p>
          <span className="text-[10px] font-mono text-zinc-500 block mt-0.5">Engine statement calls</span>
        </div>

        <div className="rounded-md border border-[#232329] bg-[#111114] p-3.5 text-center">
          <span className="text-[11px] font-mono text-zinc-400 uppercase">Average Latency</span>
          <p className={`text-lg font-bold font-mono mt-1 tabular-nums ${
            avgLatency < 5 ? "text-emerald-400" : avgLatency < 15 ? "text-blue-400" : "text-amber-400"
          }`}>
            {avgLatency} ms
          </p>
          <span className="text-[10px] font-mono text-zinc-500 block mt-0.5">Across user statements</span>
        </div>

        <div className="rounded-md border border-[#232329] bg-[#111114] p-3.5 text-center">
          <span className="text-[11px] font-mono text-zinc-400 uppercase">Slow Queries (&gt;100ms)</span>
          <p className={`text-lg font-bold font-mono mt-1 tabular-nums ${
            criticalCount > 0 ? "text-rose-400" : "text-emerald-400"
          }`}>
            {criticalCount}
          </p>
          <span className="text-[10px] font-mono text-zinc-500 block mt-0.5">
            {criticalCount > 0 ? "Needs tuning" : "Zero slow outliers"}
          </span>
        </div>

        <div className="rounded-md border border-[#232329] bg-[#111114] p-3.5 text-center">
          <span className="text-[11px] font-mono text-zinc-400 uppercase">Monitored Statements</span>
          <p className="text-lg font-bold font-mono text-zinc-200 mt-1 tabular-nums">{queries.length}</p>
          <span className="text-[10px] font-mono text-zinc-500 block mt-0.5">Active statements tracked</span>
        </div>
      </div>

      {/* Statements Table */}
      <div className="rounded-md border border-[#232329] bg-[#111114] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="border-b border-[#232329] bg-[#0c0c0e] text-zinc-400 font-mono uppercase tracking-wider text-[11px]">
                <th className="py-2.5 px-4">Statement Identification</th>
                <th className="py-2.5 px-4">Target Relation</th>
                <th className="py-2.5 px-4 text-center">Calls</th>
                <th className="py-2.5 px-4 text-right">Avg Latency</th>
                <th className="py-2.5 px-4 text-right">Total Time</th>
                <th className="py-2.5 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1f1f24] font-mono">
              {filtered.map((item, idx) => {
                const humanTitle = getHumanQueryName(item.query, item.table, item.queryType);
                const latency = getLatencyBadge(item.meanTime);

                return (
                  <tr key={item.id || idx} className="hover:bg-[#18181b]/50 transition-colors">
                    
                    {/* Fingerprint & Label */}
                    <td className="py-2.5 px-4 max-w-md">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className={`px-1.5 py-0.2 rounded text-[10px] font-bold ${
                            item.queryType === "SELECT"
                              ? "bg-blue-950/40 text-blue-300 border border-blue-900/60"
                              : item.queryType === "INSERT"
                              ? "bg-emerald-950/40 text-emerald-300 border border-emerald-900/60"
                              : item.queryType === "UPDATE"
                              ? "bg-amber-950/40 text-amber-300 border border-amber-900/60"
                              : "bg-[#18181b] text-zinc-400 border border-[#27272a]"
                          }`}>
                            {item.queryType}
                          </span>
                          <span className="font-semibold text-white text-xs font-sans">{humanTitle}</span>
                        </div>

                        <div className="flex items-center gap-2">
                          <code className="text-[11px] text-zinc-400 truncate block max-w-sm select-all">
                            {item.query}
                          </code>
                          <CopySqlButton text={item.query} />
                        </div>
                      </div>
                    </td>

                    {/* Target Table */}
                    <td className="py-2.5 px-4 font-semibold text-blue-400 whitespace-nowrap">
                      {item.table}
                      {item.realRowCount !== null && item.realRowCount !== undefined && (
                        <span className="text-[10px] text-zinc-500 block font-normal tabular-nums">
                          {item.realRowCount.toLocaleString()} rows
                        </span>
                      )}
                    </td>

                    {/* Call Count */}
                    <td className="py-2.5 px-4 text-center text-zinc-200 tabular-nums">
                      {parseInt(item.calls || 0).toLocaleString()}
                    </td>

                    {/* Avg Latency */}
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      <span className={`inline-block px-2 py-0.5 rounded text-[10px] font-bold border tabular-nums ${latency.badge}`}>
                        {parseFloat(item.meanTime || 0).toFixed(2)} ms
                      </span>
                    </td>

                    {/* Total Time */}
                    <td className="py-2.5 px-4 text-right text-zinc-200 whitespace-nowrap tabular-nums">
                      {parseFloat(item.totalTime || 0).toFixed(1)} ms
                    </td>

                    {/* Action Button */}
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      {item.queryType === "SELECT" && item.table !== "other" ? (
                        <button
                          onClick={() => onSimulateCandidate(item)}
                          className="console-btn-primary px-2.5 py-1 text-xs inline-flex items-center gap-1.5"
                          title="Simulate index in Tab 3 with zero risk"
                        >
                          <Play className="h-3 w-3 fill-white" />
                          <span>Simulate</span>
                        </button>
                      ) : (
                        <span className="text-xs text-zinc-600">—</span>
                      )}
                    </td>

                  </tr>
                );
              })}

              {filtered.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-zinc-500 text-xs font-mono">
                    No active user table statements found in pg_stat_statements.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

    </div>
  );
}
