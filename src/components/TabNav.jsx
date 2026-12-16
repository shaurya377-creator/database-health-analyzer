import { LayoutDashboard, ShieldAlert, Cpu, GitCommitHorizontal, FileText } from "lucide-react";

const tabs = [
  { id: "overview",   label: "Overview",            icon: LayoutDashboard,     description: "Composite Health & Metrics" },
  { id: "audit",      label: "Design Audit",        icon: ShieldAlert,         description: "5 Schema Fault Classes" },
  { id: "simulation", label: "Workload Simulation", icon: Cpu,                 description: "In-Memory Rehearsal & NWB" },
  { id: "commit",     label: "Commit",              icon: GitCommitHorizontal, description: "Apply Approved Indexes & Export" },
  { id: "queries",    label: "Query Listing",       icon: FileText,            description: "pg_stat_statements Ranking" },
];

export default function TabNav({ activeTab, onTabChange }) {
  return (
    <div className="border-b border-[#232329] bg-[#111114]">
      <div className="mx-auto max-w-screen-2xl px-6">
        <nav className="flex gap-1">
          {tabs.map(({ id, label, icon: Icon }) => {
            const isActive = activeTab === id;
            return (
              <button
                key={id}
                onClick={() => onTabChange(id)}
                className={`relative flex items-center gap-2 px-3.5 py-3 text-xs font-semibold transition-all ${
                  isActive
                    ? "text-white"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Icon className={`h-3.5 w-3.5 ${isActive ? "text-blue-500" : "text-zinc-500"}`} />
                <span>{label}</span>
                {isActive && (
                  <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-600" />
                )}
              </button>
            );
          })}
        </nav>
      </div>
    </div>
  );
}
