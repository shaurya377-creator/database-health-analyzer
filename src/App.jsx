import { useState, useCallback, useEffect } from "react";
import TopNav from "./components/TopNav";
import TabNav from "./components/TabNav";
import Overview from "./components/Overview";
import SchemaAuditor from "./components/SchemaAuditor";
import NWBSimulator from "./components/NWBSimulator";
import CommitPanel from "./components/CommitPanel";
import SlowQueryLogs from "./components/SlowQueryLogs";
import ImportDatabaseModal from "./components/ImportDatabaseModal";
import AiAssistant from "./components/AiAssistant";
import {
  API,
  apiFetch,
  useOverview,
  useDesignAudit,
  useSlowQueries,
  useBackendHealth,
} from "./hooks/useApi";

export default function App() {
  const [activeTab, setActiveTab] = useState("overview");
  const [isAuditing, setIsAuditing] = useState(false);
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [isAiChatOpen, setIsAiChatOpen] = useState(false);
  const [singleCandidate, setSingleCandidate] = useState(null);

  // ── Unmounted Startup State: activeDatabase starts as null ───────────────────
  // The user MUST initialize/mount a target database first. Zero auto-loaded history.
  const [activeDatabase, setActiveDatabase] = useState(null);
  const [isCheckingSession, setIsCheckingSession] = useState(true);

  // Probe backend for existing session on page refresh
  useEffect(() => {
    apiFetch(`${API}/databases`)
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        // If there was an active session database, we can adopt it, otherwise keep null
        if (data?.activeSessionDb) {
          setActiveDatabase(data.activeSessionDb);
        }
      })
      .catch(() => {})
      .finally(() => {
        setIsCheckingSession(false);
      });
  }, []);

  // ── Module Hooks scoped strictly to activeDatabase ──────────────────────────
  const backendOnline = useBackendHealth();
  const { data: overview, loading: overviewLoading, refetch: refetchOverview } = useOverview(activeDatabase);
  const { data: auditData, loading: auditLoading, refetch: refetchAudit }       = useDesignAudit(activeDatabase);
  const { data: slowData, loading: slowLoading, refetch: refetchSlow }          = useSlowQueries(activeDatabase);

  // ── Global Re-Audit Handler ────────────────────────────────────────────────
  const handleGlobalAudit = useCallback(async () => {
    if (!activeDatabase) return;
    setIsAuditing(true);
    try {
      await Promise.all([
        refetchOverview(),
        refetchAudit(),
        refetchSlow(),
      ]);
    } finally {
      setTimeout(() => setIsAuditing(false), 500);
    }
  }, [activeDatabase, refetchOverview, refetchAudit, refetchSlow]);

  // When database mount/preset completes (activeDatabase state change triggers hooks cleanly)
  const handleMountSuccess = async (mountedDb) => {
    setActiveDatabase(mountedDb);
    setSingleCandidate(null);
    setActiveTab("overview");
    setIsImportModalOpen(false);
  };

  // From Tab 4: Load candidate directly into Tab 3 In-Memory Rehearsal
  const handleSimulateFromLogs = (queryItem) => {
    setSingleCandidate(queryItem);
    setActiveTab("simulation");
  };

  // 1. Initial Loading Screen while probing backend
  if (isCheckingSession) {
    return (
      <div className="min-h-screen bg-[#09090b] text-zinc-200 flex items-center justify-center font-mono text-xs">
        <div className="flex items-center gap-2">
          <div className="h-3 w-3 rounded-full bg-blue-500 animate-ping" />
          <span>Connecting to PostgreSQL 16 Kernel...</span>
        </div>
      </div>
    );
  }

  // 2. Unmounted Startup State: Dedicated Target Database Initialization Workspace
  if (!activeDatabase) {
    return (
      <div className="min-h-screen bg-[#09090b] text-zinc-100 flex flex-col font-sans">
        <header className="border-b border-[#232329] bg-[#111114] px-6 py-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h1 className="text-xs font-bold text-white tracking-tight">Database Health Analyzer</h1>
            <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-[#18181b] border border-[#27272a] text-zinc-400">
              PostgreSQL 16
            </span>
          </div>
          <div className="flex items-center gap-2 text-xs font-mono text-zinc-400">
            <span className="h-2 w-2 rounded-full bg-emerald-400" />
            <span>Engine Ready</span>
          </div>
        </header>

        <main className="flex-1 flex items-center justify-center p-6">
          <div className="max-w-4xl w-full">
            <ImportDatabaseModal
              isOpen={true}
              isFullScreen={false}
              activeDatabase={activeDatabase}
              onClose={() => {}}
              onImportSuccess={handleMountSuccess}
            />
          </div>
        </main>
      </div>
    );
  }

  // 3. Active Mounted Database: Enterprise Developer Console
  return (
    <div className="min-h-screen bg-[#09090b] text-zinc-100 flex flex-col font-sans">
      
      {/* Top Navigation Bar */}
      <TopNav
        currentDb={activeDatabase}
        dbSize={overview?.databaseSize}
        onSwitchDb={() => setIsImportModalOpen(true)}
        switching={false}
        onRunAudit={handleGlobalAudit}
        isAuditing={isAuditing}
        backendOnline={backendOnline}
        healthScore={overview?.healthScore ?? null}
        overviewData={overview}
        auditData={auditData}
        onOpenImport={() => setIsImportModalOpen(true)}
        onOpenAiChat={() => setIsAiChatOpen(true)}
      />

      {/* 4-Tab Specification Navigation */}
      <TabNav activeTab={activeTab} onTabChange={setActiveTab} />

      {/* Main Tab Panels */}
      <main className="mx-auto max-w-screen-2xl w-full px-6 py-4 flex-1">
        
        {/* Tab 1: Overview */}
        {activeTab === "overview" && (
          <Overview
            overview={overview}
            auditData={auditData}
            slowData={slowData}
            loading={overviewLoading || isAuditing}
            onNavigateTab={setActiveTab}
          />
        )}

        {/* Tab 2: Design Audit (5 Fault Classes) */}
        {activeTab === "audit" && (
          <SchemaAuditor
            patterns={auditData?.patterns || []}
            loading={auditLoading || isAuditing}
          />
        )}

        {/* Tab 3: Workload Simulation & NWB Engine */}
        {activeTab === "simulation" && (
          <NWBSimulator
            activeDatabase={activeDatabase}
            singleStatementCandidate={singleCandidate}
            onClearSingleCandidate={() => setSingleCandidate(null)}
          />
        )}

        {/* Tab 4: Commit Approved Indexes & Migration Export */}
        {activeTab === "commit" && (
          <CommitPanel
            activeDatabase={activeDatabase}
            onCommitSuccess={handleGlobalAudit}
            onNavigateTab={setActiveTab}
          />
        )}

        {/* Tab 5: Slow Query Logs (pg_stat_statements) */}
        {activeTab === "queries" && (
          <SlowQueryLogs
            queries={slowData?.queries || []}
            aggregate={slowData?.aggregate || {}}
            loading={slowLoading || isAuditing}
            onSimulateCandidate={handleSimulateFromLogs}
          />
        )}

      </main>

      {/* Database Switcher Modal */}
      {isImportModalOpen && (
        <ImportDatabaseModal
          isOpen={isImportModalOpen}
          isFullScreen={false}
          activeDatabase={activeDatabase}
          onClose={() => setIsImportModalOpen(false)}
          onImportSuccess={handleMountSuccess}
        />
      )}

      {/* Read-Only AI Diagnostic Advisor Drawer */}
      <AiAssistant
        isOpen={isAiChatOpen}
        onOpenChange={setIsAiChatOpen}
        activeDatabase={activeDatabase}
        activeTab={activeTab}
        healthScore={overview?.healthScore ?? null}
      />

    </div>
  );
}
