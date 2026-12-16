import { AlertTriangle, ChevronRight } from "lucide-react";

export default function AlertBanner({ onTabChange, alerts = 5, criticals = 2, warnings = 3 }) {
  return (
    <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 flex items-start gap-3">
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-500/10">
        <AlertTriangle className="h-4 w-4 text-amber-400" />
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-semibold text-amber-300">Immediate Action Required</p>
        <p className="text-xs text-slate-400 mt-0.5">
          Detected{" "}
          <button onClick={() => onTabChange("antipatterns")}
            className="font-semibold text-amber-400 underline decoration-dotted hover:text-amber-300">
            {alerts} schema anti-patterns
          </button>{" "}
          ({criticals} critical, {warnings} warnings) including{" "}
          <button onClick={() => onTabChange("workload")}
            className="font-semibold text-rose-400 underline decoration-dotted hover:text-rose-300">
            rejected index proposals
          </button>{" "}
          due to heavy Write Penalties. Fixing anti-patterns alone could recover{" "}
          <span className="text-emerald-400 font-semibold">+11.2 hrs/week</span>.
        </p>
      </div>
      <button onClick={() => onTabChange("antipatterns")}
        className="flex items-center gap-1 shrink-0 rounded-lg border border-amber-500/30 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-500/10 transition-colors">
        View Issues <ChevronRight className="h-3 w-3" />
      </button>
    </div>
  );
}
