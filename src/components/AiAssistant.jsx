import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import {
  Bot,
  X,
  Send,
  Loader2,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  AlertCircle,
  Trash2,
  Sparkles,
  ChevronRight,
} from "lucide-react";

import { API, apiFetch } from "../hooks/useApi";

const TAB_LABELS = {
  overview:   "Overview",
  audit:      "Design Audit",
  simulation: "Workload Simulation",
  commit:     "Commit",
  queries:    "Query Listing",
};

function getQuickPrompts(activeTab, healthScore) {
  switch (activeTab) {
    case "audit":
      return [
        "Explain the Design Audit faults detected on this database.",
        "Why is a Missing Primary Key marked CRITICAL?",
        "Is the Nullable Boolean remediation safe for existing data?",
      ];
    case "simulation":
      return [
        "Why did Workload Simulation REJECT some index candidates?",
        "How does LightGBM calculate Read Gain vs Write Penalty (NWB)?",
        "Which approved index gives the biggest speedup here?",
      ];
    case "commit":
      return [
        "What changes will apply if I click Commit & Download Optimized DB?",
        "How does the Primary Key fix choose natural vs surrogate keys?",
        "Should I export as .sql or .dump for this database?",
      ];
    case "queries":
      return [
        "Which query in Query Listing is my biggest bottleneck?",
        "How do I interpret calls, mean latency, and buffer hit %?",
        "Which slow queries benefit most from Simulate?",
      ];
    default:
      return [
        `Why is my composite Health Score ${healthScore ?? "--"}/100?`,
        "What should I prioritize fixing first on this database?",
        "Explain what my Read/Write workload chart is showing.",
      ];
  }
}

/**
 * Lightweight safe formatter for inline `code`, **bold**, and fenced ```sql blocks without external deps.
 */
function FormattedReply({ text }) {
  const blocks = String(text || "").split(/(```[\s\S]*?```)/g);
  return (
    <div className="space-y-2 text-xs leading-relaxed text-zinc-200 whitespace-pre-wrap break-words">
      {blocks.map((block, idx) => {
        if (block.startsWith("```") && block.endsWith("```")) {
          const inner = block.replace(/^```[a-zA-Z0-9_-]*\n?/, "").replace(/```$/, "").trim();
          return (
            <pre
              key={idx}
              className="rounded border border-[#27272a] bg-[#09090b] px-2.5 py-2 font-mono text-[11px] text-emerald-300 overflow-x-auto"
            >
              <code>{inner}</code>
            </pre>
          );
        }

        const inlineParts = block.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
        return (
          <span key={idx}>
            {inlineParts.map((part, pIdx) => {
              if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
                return (
                  <code
                    key={pIdx}
                    className="px-1 py-0.5 rounded bg-[#18181b] border border-[#27272a] font-mono text-[11px] text-cyan-300"
                  >
                    {part.slice(1, -1)}
                  </code>
                );
              }
              if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
                return (
                  <strong key={pIdx} className="font-semibold text-white">
                    {part.slice(2, -2)}
                  </strong>
                );
              }
              return part;
            })}
          </span>
        );
      })}
    </div>
  );
}

export default function AiAssistant({
  isOpen,
  onOpenChange,
  activeDatabase,
  activeTab,
  healthScore,
}) {
  const [status, setStatus] = useState(null);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const scrollRef = useRef(null);
  const inputRef = useRef(null);

  const checkAiStatus = useCallback(async () => {
    setCheckingStatus(true);
    try {
      const res = await apiFetch(`${API}/chat/status`);
      const json = await res.json();
      if (res.ok) setStatus(json);
    } catch (_) {
    } finally {
      setCheckingStatus(false);
    }
  }, []);

  useEffect(() => {
    checkAiStatus();
  }, [checkAiStatus, isOpen]);

  // Reset conversation cleanly when switching active databases
  useEffect(() => {
    setMessages([]);
    setErrorMsg("");
  }, [activeDatabase]);

  useEffect(() => {
    if (isOpen) {
      setTimeout(() => inputRef.current?.focus(), 80);
    }
  }, [isOpen]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, sending]);

  const quickPrompts = useMemo(
    () => getQuickPrompts(activeTab, healthScore),
    [activeTab, healthScore]
  );

  const sendQuestion = async (questionText) => {
    const cleanText = String(questionText ?? input).trim();
    if (!cleanText || sending) return;

    const userMsg = { role: "user", content: cleanText, ts: Date.now() };
    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    setInput("");
    setErrorMsg("");
    setSending(true);

    try {
      const res = await apiFetch(`${API}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          activeTab,
          messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
        }),
      });
      const data = await res.json();

      if (!res.ok) {
        if (data.code === "API_KEY_MISSING") {
          setStatus((prev) => ({ ...(prev || {}), configured: false }));
        }
        throw new Error(data.error || `HTTP ${res.status}`);
      }

      setStatus((prev) => ({
        ...(prev || {}),
        configured: true,
        model: data.model || prev?.model,
        providerHost: data.providerHost || prev?.providerHost,
      }));

      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: data.reply,
          model: data.model,
          ts: Date.now(),
        },
      ]);
    } catch (err) {
      setErrorMsg(err.message || "Unable to reach AI Diagnostic Advisor.");
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendQuestion();
    }
  };

  return (
    <>
      {/* Floating Consultation Trigger Button (bottom-right) */}
      {!isOpen && (
        <button
          type="button"
          onClick={() => onOpenChange(true)}
          className="fixed bottom-5 right-5 z-40 inline-flex items-center gap-2 rounded-full border border-blue-700/70 bg-[#111114] hover:bg-[#18181f] px-4 py-2.5 text-xs font-semibold text-white shadow-2xl shadow-black/60 transition"
          title="Ask AI Diagnostic Advisor about this database"
        >
          <Bot className="h-4 w-4 text-blue-400" />
          <span>AI Advisor</span>
          <span
            className={`h-2 w-2 rounded-full ${
              status?.configured ? "bg-emerald-400" : "bg-amber-400"
            }`}
          />
        </button>
      )}

      {/* Slide-Over Consultation Drawer */}
      {isOpen && (
        <div className="fixed inset-y-0 right-0 z-50 w-full sm:w-[440px] border-l border-[#232329] bg-[#0c0c0e] shadow-2xl flex flex-col">
          {/* Header */}
          <div className="px-4 py-3.5 border-b border-[#232329] bg-[#111114] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="h-8 w-8 rounded-md bg-[#18181b] border border-[#27272a] flex items-center justify-center text-blue-400 shrink-0">
                <Bot className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="text-xs font-bold text-white truncate">AI Diagnostic Advisor</h2>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-950/40 border border-emerald-900/60 text-emerald-300 shrink-0">
                    Read-Only
                  </span>
                </div>
                <p className="text-[10px] font-mono text-zinc-400 truncate mt-0.5">
                  {activeDatabase || "No DB"} · Viewing {TAB_LABELS[activeTab] || activeTab}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {messages.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setMessages([]);
                    setErrorMsg("");
                  }}
                  className="p-1.5 rounded text-zinc-400 hover:text-white hover:bg-[#18181b] transition"
                  title="Clear conversation"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="p-1.5 rounded text-zinc-400 hover:text-white hover:bg-[#18181b] transition"
                title="Close AI Advisor"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Scope + Provider Status Bar */}
          <div className="px-4 py-2 border-b border-[#1f1f24] bg-[#09090b] flex items-center justify-between gap-2 text-[10px] font-mono">
            <span className="inline-flex items-center gap-1.5 text-zinc-400">
              <ShieldCheck className="h-3 w-3 text-blue-400" />
              Explains dashboard &amp; SQL consultations only
            </span>
            <button
              type="button"
              onClick={checkAiStatus}
              disabled={checkingStatus}
              className="inline-flex items-center gap-1 text-zinc-400 hover:text-zinc-200 transition"
              title="Refresh provider connection status"
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  status?.configured ? "bg-emerald-400" : "bg-amber-400"
                }`}
              />
              <span>
                {status?.configured ? (status.model || "Connected") : "Key Missing"}
              </span>
              <RefreshCw className={`h-2.5 w-2.5 ml-0.5 ${checkingStatus ? "animate-spin" : ""}`} />
            </button>
          </div>

          {/* API Key Setup Notice when missing */}
          {status && !status.configured && (
            <div className="mx-4 mt-3 rounded-md border border-amber-900/60 bg-amber-950/20 p-3 text-xs space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-amber-300 inline-flex items-center gap-1.5">
                  <KeyRound className="h-3.5 w-3.5" />
                  Free API Key Needed
                </span>
                <button
                  type="button"
                  onClick={checkAiStatus}
                  className="text-[10px] font-mono px-2 py-0.5 rounded border border-amber-800/70 bg-amber-950/40 text-amber-200 hover:bg-amber-900/40 transition"
                >
                  Recheck Key
                </button>
              </div>
              <p className="text-[11px] text-zinc-300 leading-relaxed">
                Add your provider key to{" "}
                <code className="px-1 py-0.5 rounded bg-[#18181b] font-mono text-[10px]">
                  AI_API_KEY=...
                </code>{" "}
                inside <span className="font-mono text-zinc-200">server/.env</span>. Takes effect immediately without restarting.
              </p>
            </div>
          )}

          {/* Chat Message Thread */}
          <div ref={scrollRef} className="flex-1 overflow-y-auto p-4 space-y-3">
            {messages.length === 0 ? (
              <div className="space-y-4 pt-2">
                <div className="rounded-md border border-[#232329] bg-[#111114] p-3.5 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
                    <Sparkles className="h-3.5 w-3.5 text-blue-400" />
                    <span>Grounded in Live Telemetry</span>
                  </div>
                  <p className="text-[11px] text-zinc-400 leading-relaxed">
                    Ask anything about your active database (<span className="font-mono text-zinc-300">{activeDatabase || "none"}</span>), Design Audit faults, LightGBM NWB math, EXPLAIN plans, or pending commits.
                  </p>
                </div>

                <div className="space-y-2">
                  <p className="text-[10px] font-mono uppercase tracking-wider text-zinc-500">
                    Suggested Questions · {TAB_LABELS[activeTab] || activeTab}
                  </p>
                  {quickPrompts.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => sendQuestion(prompt)}
                      disabled={sending}
                      className="w-full text-left p-2.5 rounded-md border border-[#232329] bg-[#111114] hover:border-blue-800 hover:bg-[#15151a] text-xs text-zinc-300 flex items-center justify-between gap-2 transition disabled:opacity-50"
                    >
                      <span>{prompt}</span>
                      <ChevronRight className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m, idx) => (
                <div
                  key={idx}
                  className={`rounded-md border p-3 ${
                    m.role === "user"
                      ? "ml-6 border-blue-900/60 bg-blue-950/20 text-zinc-100"
                      : "mr-4 border-[#232329] bg-[#111114] text-zinc-200"
                  }`}
                >
                  <div className="flex items-center justify-between mb-1 text-[10px] font-mono text-zinc-500">
                    <span className={m.role === "user" ? "text-blue-400 font-semibold" : "text-emerald-400 font-semibold"}>
                      {m.role === "user" ? "You" : "AI Advisor"}
                    </span>
                    {m.model && <span>{m.model}</span>}
                  </div>
                  <FormattedReply text={m.content} />
                </div>
              ))
            )}

            {sending && (
              <div className="mr-4 rounded-md border border-[#232329] bg-[#111114] p-3 flex items-center gap-2 text-xs font-mono text-zinc-400">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400" />
                <span>Inspecting live telemetry &amp; formulating advice...</span>
              </div>
            )}

            {errorMsg && (
              <div className="rounded-md border border-rose-900/60 bg-rose-950/30 p-3 text-xs text-rose-300 flex items-start gap-2">
                <AlertCircle className="h-4 w-4 text-rose-400 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
            )}
          </div>

          {/* Input Composer */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              sendQuestion();
            }}
            className="p-3 border-t border-[#232329] bg-[#111114] space-y-2"
          >
            <div className="flex gap-2 items-end">
              <textarea
                ref={inputRef}
                rows={2}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                maxLength={1200}
                placeholder={`Ask about ${TAB_LABELS[activeTab] || "this database"}...`}
                className="flex-1 resize-none rounded-md border border-[#27272a] bg-[#09090b] px-3 py-2 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-blue-500"
              />
              <button
                type="submit"
                disabled={!input.trim() || sending}
                className="console-btn-primary px-3 py-2.5 text-xs inline-flex items-center justify-center disabled:opacity-50 shrink-0"
                title="Send question"
              >
                {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              </button>
            </div>
            <p className="text-[10px] font-mono text-zinc-500 flex justify-between">
              <span>Enter to send · Shift+Enter for new line</span>
              <span>{input.length}/1200</span>
            </p>
          </form>
        </div>
      )}
    </>
  );
}
