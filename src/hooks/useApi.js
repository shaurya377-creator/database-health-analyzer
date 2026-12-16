import { useState, useEffect, useCallback } from "react";

const rawApi = (import.meta.env.VITE_API_URL || "").trim().replace(/\/+$/, "");
export const API = rawApi
  ? (rawApi.endsWith("/api") ? rawApi : `${rawApi}/api`)
  : "/api";

const IS_REMOTE_API = /^https?:\/\//i.test(API);

// ── Generic API Fetch Hook ───────────────────────────────────────────────────
export function useApiData(endpoint, fallback = null, deps = [], enabled = true) {
  const [data,    setData]    = useState(null);
  const [loading, setLoading] = useState(Boolean(enabled));
  const [error,   setError]   = useState(null);
  const [source,  setSource]  = useState(enabled ? "loading" : "idle");

  const fetchData = useCallback(async (signal = null) => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const timeoutSig = AbortSignal.timeout(IS_REMOTE_API ? 45000 : 15000);
      const sig = signal && typeof AbortSignal.any === "function"
        ? AbortSignal.any([signal, timeoutSig])
        : (signal || timeoutSig);
      const res = await fetch(endpoint, { signal: sig });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      setData(json);
      setSource(json.source || "postgresql");
    } catch (err) {
      if (err?.name === "AbortError") return;
      console.warn(`[useApi] ${endpoint} failed (${err.message})`);
      if (fallback) setData(fallback);
      setSource("error");
      setError(err.message);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [endpoint, enabled, ...deps]);

  useEffect(() => {
    if (!enabled) return;
    const ctrl = new AbortController();
    fetchData(ctrl.signal);
    return () => ctrl.abort();
  }, [fetchData, enabled]);

  return { data, loading, error, source, refetch: () => fetchData(null) };
}

// ── Database Switcher Hook ────────────────────────────────────────────────────
export function useDatabases() {
  const [databases, setDatabases] = useState([]);
  const [currentDb, setCurrentDb] = useState("");
  const [loading,   setLoading]   = useState(true);
  const [switching, setSwitching] = useState(false);
  const [error,     setError]     = useState(null);

  const fetchDatabases = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`${API}/databases`, { signal: AbortSignal.timeout(IS_REMOTE_API ? 45000 : 6000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      setDatabases(json.databases || []);
      setCurrentDb(json.currentDatabase || "");
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  const switchDb = useCallback(async (targetDatabase) => {
    if (!targetDatabase || targetDatabase === currentDb) return;
    setSwitching(true);
    try {
      const res = await fetch(`${API}/databases/switch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ database: targetDatabase }),
        signal: AbortSignal.timeout(10000),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setCurrentDb(json.database);
      await fetchDatabases();
      return json;
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setSwitching(false);
    }
  }, [currentDb, fetchDatabases]);

  useEffect(() => { fetchDatabases(); }, [fetchDatabases]);

  return { databases, currentDb, loading, switching, error, switchDb, refetch: fetchDatabases };
}

// ── Specialized Hooks ─────────────────────────────────────────────────────────
export function useOverview(dbKey = "") {
  return useApiData(`${API}/health?db=${encodeURIComponent(dbKey || "")}`, null, [dbKey], Boolean(dbKey));
}

export function useDesignAudit(dbKey = "") {
  return useApiData(`${API}/antipatterns?db=${encodeURIComponent(dbKey || "")}`, { patterns: [] }, [dbKey], Boolean(dbKey));
}

export function useSlowQueries(dbKey = "") {
  return useApiData(`${API}/queries/slow?db=${encodeURIComponent(dbKey || "")}`, { queries: [] }, [dbKey], Boolean(dbKey));
}

export function useBackendHealth() {
  const [online, setOnline] = useState(null);

  useEffect(() => {
    fetch(`${API}/healthz`, { signal: AbortSignal.timeout(IS_REMOTE_API ? 45000 : 3000) })
      .then(r => setOnline(r.ok))
      .catch(() => setOnline(false));
  }, []);

  return online;
}