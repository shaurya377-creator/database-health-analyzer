import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, PieChart, Pie, Cell
} from "recharts";
import { Activity, Database, Layers, Info } from "lucide-react";

const CustomTooltip = ({ active, payload, label }) => {
  if (active && payload && payload.length) {
    const reads = payload.find(p => p.dataKey === "readTuples")?.value || 0;
    const writes = payload.find(p => p.dataKey === "writeMutations")?.value || 0;
    const live = payload.find(p => p.dataKey === "liveRows")?.value || 0;

    return (
      <div className="rounded-md border border-[#27272a] bg-[#111114] p-3 shadow-xl text-xs font-mono">
        <p className="text-xs font-bold text-white mb-2 flex items-center gap-1.5 border-b border-[#232329] pb-1.5">
          <Database className="h-3.5 w-3.5 text-blue-400" />
          <span>table: {label}</span>
        </p>
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-4">
            <span className="text-zinc-400">Read Tuples (Fetched):</span>
            <span className="text-blue-400 font-bold tabular-nums">{reads.toLocaleString()}</span>
          </div>
          <div className="flex items-center justify-between gap-4">
            <span className="text-zinc-400">Write Mutations (DML):</span>
            <span className="text-rose-400 font-bold tabular-nums">{writes.toLocaleString()}</span>
          </div>
          <div className="flex items-center justify-between gap-4 pt-1 border-t border-[#232329] text-[11px]">
            <span className="text-zinc-500">Live Table Tuples:</span>
            <span className="text-zinc-300 font-semibold tabular-nums">{live.toLocaleString()}</span>
          </div>
        </div>
      </div>
    );
  }
  return null;
};

export default function WorkloadChart({ workload = {}, tableActivity = [] }) {
  const readPct  = workload?.reads  ?? 70;
  const writePct = workload?.writes ?? 30;
  const rawReads = workload?.rawReads ?? 0;
  const rawWrites = workload?.rawWrites ?? 0;
  const totalOps = workload?.totalOps ?? (rawReads + rawWrites);

  const donutData = [
    { name: "SELECT (Reads)",       value: readPct,  color: "#2563eb", count: rawReads },
    { name: "MUTATIONS (Writes)",   value: writePct, color: "#f43f5e", count: rawWrites },
  ];

  const chartData = (tableActivity && tableActivity.length > 0) ? tableActivity : [];

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
      
      {/* 1. Dynamic Read vs. Write Balance */}
      <div className="rounded-md border border-[#232329] bg-[#111114] p-5 flex flex-col justify-between">
        <div>
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-mono font-semibold uppercase tracking-wider text-zinc-400">
              Workload Split
            </span>
            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[#18181b] border border-[#27272a] text-blue-400 font-semibold">
              {readPct >= 65 ? "Read-Dominant" : writePct >= 50 ? "Write-Heavy" : "Balanced"}
            </span>
          </div>
          <p className="text-sm font-bold text-white mt-1">Operational Read vs. Write Ratio</p>
          <p className="text-xs text-zinc-400 mt-0.5">
            Computed directly from <code className="text-zinc-300 font-mono">pg_stat_user_tables</code>
          </p>
        </div>

        <div className="flex items-center gap-4 my-3">
          <div className="w-28 h-28 shrink-0">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={donutData}
                  cx="50%"
                  cy="50%"
                  innerRadius={36}
                  outerRadius={52}
                  paddingAngle={3}
                  dataKey="value"
                >
                  {donutData.map((entry, index) => (
                    <Cell key={index} fill={entry.color} stroke="#111114" strokeWidth={2} />
                  ))}
                </Pie>
              </PieChart>
            </ResponsiveContainer>
          </div>

          <div className="space-y-3 flex-1 min-w-0">
            {donutData.map((d) => (
              <div key={d.name}>
                <div className="flex items-center justify-between mb-1">
                  <div className="flex items-center gap-1.5 truncate">
                    <span className="h-2 w-2 rounded-full shrink-0" style={{ background: d.color }} />
                    <span className="text-xs text-zinc-300 truncate font-mono">{d.name}</span>
                  </div>
                  <span className="text-xs font-bold font-mono ml-2 shrink-0 tabular-nums" style={{ color: d.color }}>
                    {d.value}%
                  </span>
                </div>
                <div className="h-1.5 rounded-full bg-[#18181b] overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all duration-500"
                    style={{ width: `${d.value}%`, background: d.color }}
                  />
                </div>
                <div className="flex justify-between text-[10px] font-mono text-zinc-500 mt-0.5">
                  <span>Exact Ops:</span>
                  <span className="tabular-nums text-zinc-400">{d.count.toLocaleString()}</span>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-md border border-[#232329] bg-[#0c0c0e] p-3 text-xs text-zinc-400 flex items-start gap-2">
          <Info className="h-4 w-4 text-blue-400 shrink-0 mt-0.5" />
          <p className="leading-relaxed text-[11px]">
            {readPct >= 65
              ? `Cluster is read-dominant (${readPct}% reads across ${rawReads.toLocaleString()} ops). Candidate indexes will yield net speedups with low write friction.`
              : `High mutation activity (${writePct}% writes across ${rawWrites.toLocaleString()} ops). Secondary indexes require strict write-penalty evaluation.`}
          </p>
        </div>
      </div>

      {/* 2. Real Per-Table Workload & Tuple Activity Profile */}
      <div className="rounded-md border border-[#232329] bg-[#111114] p-5 lg:col-span-2 flex flex-col justify-between">
        <div>
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-mono font-semibold uppercase tracking-wider text-zinc-400">
              Per-Table I/O Telemetry
            </span>
            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[#18181b] border border-[#27272a] text-zinc-400">
              {chartData.length} User Tables
            </span>
          </div>
          <div className="flex items-center justify-between mt-1 flex-wrap gap-2">
            <p className="text-sm font-bold text-white">Table Read Tuples vs. Write Mutations</p>
            <div className="flex items-center gap-4 text-xs font-mono">
              <span className="flex items-center gap-1.5 text-blue-400">
                <span className="h-2 w-2 rounded-full bg-blue-500" />
                Read Tuples
              </span>
              <span className="flex items-center gap-1.5 text-rose-400">
                <span className="h-2 w-2 rounded-full bg-rose-500" />
                Write Mutations
              </span>
            </div>
          </div>
        </div>

        {chartData.length === 0 ? (
          <div className="h-48 flex items-center justify-center text-xs text-zinc-500 font-mono">
            Introspecting schema tables in pg_stat_user_tables...
          </div>
        ) : (
          <div className="h-52 w-full mt-4">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={chartData}
                margin={{ top: 10, right: 10, left: 0, bottom: 25 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#232329" vertical={false} />
                <XAxis
                  dataKey="tableName"
                  stroke="#52525b"
                  tick={{ fill: "#a1a1aa", fontSize: 11, fontFamily: "JetBrains Mono" }}
                  interval={0}
                  angle={-15}
                  textAnchor="end"
                />
                <YAxis
                  stroke="#52525b"
                  tick={{ fill: "#71717a", fontSize: 10, fontFamily: "JetBrains Mono" }}
                  tickFormatter={(v) => v >= 1000 ? `${(v / 1000).toFixed(0)}k` : v}
                />
                <Tooltip content={<CustomTooltip />} />
                <Bar dataKey="readTuples" fill="#2563eb" radius={[3, 3, 0, 0]} maxBarSize={40} />
                <Bar dataKey="writeMutations" fill="#f43f5e" radius={[3, 3, 0, 0]} maxBarSize={40} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}

        <div className="pt-2 border-t border-[#1f1f24] flex items-center justify-between text-[11px] font-mono text-zinc-500">
          <span>X-Axis: Dynamic User Tables in Connected Database</span>
          <span className="tabular-nums">Total Operations: {totalOps.toLocaleString()}</span>
        </div>
      </div>

    </div>
  );
}
