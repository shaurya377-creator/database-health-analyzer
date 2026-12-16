export function getScoreConfig(score) {
  const s = Number(score) || 0;
  if (s >= 80) {
    return {
      tier: "optimal",
      label: "Optimal · Production Ready",
      color: "#10b981",
      badgeBg: "bg-emerald-950/40",
      badgeText: "text-emerald-400",
      border: "border-emerald-900/60",
    };
  }
  if (s >= 60) {
    return {
      tier: "good",
      label: "Good · Improvements Available",
      color: "#2563eb",
      badgeBg: "bg-blue-950/40",
      badgeText: "text-blue-400",
      border: "border-blue-900/60",
    };
  }
  if (s >= 40) {
    return {
      tier: "attention",
      label: "Needs Attention · At Risk",
      color: "#f59e0b",
      badgeBg: "bg-amber-950/40",
      badgeText: "text-amber-400",
      border: "border-amber-900/60",
    };
  }
  return {
    tier: "critical",
    label: "Critical · Action Required",
    color: "#f43f5e",
    badgeBg: "bg-rose-950/40",
    badgeText: "text-rose-400",
    border: "border-rose-900/60",
  };
}

export function getMetricColor(pts, max = 25) {
  const pct = (Number(pts) / max) * 100;
  if (pct >= 80) return { status: "Optimal", color: "#10b981", textClass: "text-emerald-400", barBg: "bg-emerald-500", border: "border-emerald-900/40", badge: "border-emerald-800 bg-emerald-950/40 text-emerald-400" };
  if (pct >= 60) return { status: "Good", color: "#2563eb", textClass: "text-blue-400", barBg: "bg-blue-600", border: "border-blue-900/40", badge: "border-blue-800 bg-blue-950/40 text-blue-400" };
  if (pct >= 40) return { status: "Needs Attention", color: "#f59e0b", textClass: "text-amber-400", barBg: "bg-amber-500", border: "border-amber-900/40", badge: "border-amber-800 bg-amber-950/40 text-amber-400" };
  return { status: "Critical Risk", color: "#f43f5e", textClass: "text-rose-400", barBg: "bg-rose-500", border: "border-rose-900/40", badge: "border-rose-800 bg-rose-950/40 text-rose-400" };
}

export default function HealthScoreGauge({ score, subScores = {} }) {
  const config = getScoreConfig(score);
  const clampedScore = Math.max(0, Math.min(100, Number(score) || 0));

  // Math for 240-degree SVG Arc Gauge
  // Center: (100, 90), Radius: 68
  // Circumference = 2 * PI * 68 = 427.256
  // 240-deg arc length = 427.256 * (240 / 360) = 284.838
  const totalCircumference = 427.256;
  const arcLength = 284.838;
  const filledLength = (clampedScore / 100) * arcLength;

  return (
    <div className="w-full flex flex-col items-center">
      
      {/* Title & Badge Header */}
      <div className="flex items-center justify-between w-full mb-1">
        <span className="text-[11px] font-mono font-semibold uppercase tracking-wider text-zinc-400">
          Health Assessment
        </span>
        <span className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded border ${config.border} ${config.badgeBg} ${config.badgeText}`}>
          {config.tier.toUpperCase()}
        </span>
      </div>

      {/* 240-Degree Industrial SVG Arc */}
      <div className="relative w-48 h-36 flex items-center justify-center my-1">
        <svg viewBox="0 0 200 160" className="w-full h-full overflow-visible">
          {/* Background Track Arc */}
          <circle
            cx="100"
            cy="90"
            r="68"
            fill="none"
            stroke="#1f1f24"
            strokeWidth="11"
            strokeLinecap="round"
            strokeDasharray={`${arcLength} ${totalCircumference}`}
            transform="rotate(150 100 90)"
          />

          {/* Dynamic Value Arc */}
          <circle
            cx="100"
            cy="90"
            r="68"
            fill="none"
            stroke={config.color}
            strokeWidth="11"
            strokeLinecap="round"
            strokeDasharray={`${filledLength} ${totalCircumference}`}
            transform="rotate(150 100 90)"
            style={{
              transition: "stroke-dasharray 0.8s cubic-bezier(0.16, 1, 0.3, 1), stroke 0.3s ease",
            }}
          />
        </svg>

        {/* Center Display Value */}
        <div className="absolute inset-0 flex flex-col items-center justify-center pt-5">
          <span className="text-4xl font-extrabold font-mono text-white tracking-tight tabular-nums">
            {clampedScore}
          </span>
          <span className="text-[11px] font-mono text-zinc-500 uppercase tracking-widest -mt-0.5">
            / 100 pts
          </span>
        </div>
      </div>

      {/* Plain-English Classification */}
      <div className="text-center mt-1">
        <p className="text-xs font-bold text-white tracking-tight">
          {config.label}
        </p>
        <p className="text-[11px] text-zinc-400 mt-0.5 font-mono">
          {clampedScore >= 80
            ? "Production stable: zero critical bottlenecks"
            : clampedScore >= 60
            ? "Rehearsal recommended: unindexed relations"
            : clampedScore >= 40
            ? "Noticeable query latency & sequential scans"
            : "Critical degradation: missing keys & high bloat"}
        </p>
      </div>

    </div>
  );
}
