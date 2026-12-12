import { getProvider } from "./providers/provider-registry.js";
import { decodePairFragment, encodePairFragment, normalizePlanBundle } from "./providers/provider-interface.js";

export const STORAGE_KEY = "workout_pwa_state_v1";

export function localDateIso(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function createInitialState() {
  return {
    providerId: null,
    providerConfig: null,
    bundle: null,
    logsByKey: {},
    outbox: {},
    activeWeek: null,
    dayOverride: null, // { dateIso, dayKey }
    expressMode: false,
    altMode: false,
    lastSyncedAt: null,
    syncState: "synced", // synced | saving | pending | error
    syncError: "",
  };
}

/**
 * Pure merge helper: integrates remote logs without EVER clobbering pending outbox edits
 * or overwriting newer local timestamps.
 */
export function mergeRemoteLogs(localLogsByKey, outbox, remoteLogs) {
  const merged = { ...(localLogsByKey || {}) };
  const pending = outbox || {};
  for (const rec of Array.isArray(remoteLogs) ? remoteLogs : []) {
    if (!rec || !rec.log_key) continue;
    const key = String(rec.log_key);
    if (Object.prototype.hasOwnProperty.call(pending, key)) {
      continue; // Local unsynced edit always wins until flushed
    }
    const prev = merged[key];
    if (!prev || String(rec.updated_at || "") >= String(prev.updated_at || "")) {
      merged[key] = rec;
    }
  }
  return merged;
}

export function createStore({
  storage = globalThis.localStorage,
  fetchImpl = globalThis.fetch ? globalThis.fetch.bind(globalThis) : undefined,
  debounceMs = 1500,
  nowFn = () => new Date(),
} = {}) {
  let state = loadState();
  const listeners = new Set();
  let debounceTimer = null;
  let flushInFlight = null;

  function loadState() {
    try {
      const raw = storage ? storage.getItem(STORAGE_KEY) : null;
      if (!raw) return createInitialState();
      const parsed = JSON.parse(raw);
      const base = createInitialState();
      const restored = { ...base, ...parsed };
      if (restored.bundle) {
        restored.bundle = normalizePlanBundle(restored.bundle);
      }
      restored.syncState = Object.keys(restored.outbox || {}).length > 0 ? "pending" : "synced";
      restored.syncError = "";
      return restored;
    } catch {
      return createInitialState();
    }
  }

  function persist() {
    if (!storage) return;
    const snapshot = {
      providerId: state.providerId,
      providerConfig: state.providerConfig,
      bundle: state.bundle,
      logsByKey: state.logsByKey,
      outbox: state.outbox,
      activeWeek: state.activeWeek,
      dayOverride: state.dayOverride,
      expressMode: state.expressMode,
      altMode: state.altMode,
      lastSyncedAt: state.lastSyncedAt,
    };
    storage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  }

  function notify() {
    for (const fn of listeners) {
      fn(state);
    }
  }

  function setState(patch, { save = true } = {}) {
    state = { ...state, ...patch };
    if (save) persist();
    notify();
  }

  function getState() {
    return state;
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function getActiveProvider() {
    return state.providerId ? getProvider(state.providerId) : null;
  }

  async function connect(providerId, config) {
    const provider = getProvider(providerId);
    if (!provider) {
      throw new Error(`Unknown sync provider: ${providerId}`);
    }
    const valid = provider.validateConfig(config);
    if (!valid.ok) {
      throw new Error(valid.error || "Invalid provider configuration.");
    }

    const res = await provider.pull(config, fetchImpl);
    const sameBackend =
      state.providerId === providerId &&
      JSON.stringify(state.providerConfig) === JSON.stringify(config);

    const baseLogs = sameBackend ? state.logsByKey : {};
    const baseOutbox = sameBackend ? state.outbox : {};
    const mergedLogs = mergeRemoteLogs(baseLogs, baseOutbox, res.logs);
    const activeWeek = res.bundle.meta.active_week;

    setState({
      providerId,
      providerConfig: config,
      bundle: res.bundle,
      logsByKey: mergedLogs,
      outbox: baseOutbox,
      activeWeek:
        sameBackend &&
        state.activeWeek &&
        res.bundle.weeks.some((w) => Number(w.week) === Number(state.activeWeek))
          ? state.activeWeek
          : activeWeek,
      lastSyncedAt: res.serverTime || nowFn().toISOString(),
      syncState: Object.keys(baseOutbox).length > 0 ? "pending" : "synced",
      syncError: "",
    });
    return state;
  }

  async function refresh() {
    const provider = getActiveProvider();
    if (!provider || !state.providerConfig) return false;
    // Flush pending edits first if any
    if (Object.keys(state.outbox).length > 0) {
      await flushOutbox();
    }
    setState({ syncState: "saving", syncError: "" }, { save: false });
    try {
      const res = await provider.pull(state.providerConfig, fetchImpl);
      const mergedLogs = mergeRemoteLogs(state.logsByKey, state.outbox, res.logs);
      const weekExists = res.bundle.weeks.some((w) => Number(w.week) === Number(state.activeWeek));
      setState({
        bundle: res.bundle,
        logsByKey: mergedLogs,
        activeWeek: weekExists ? state.activeWeek : res.bundle.meta.active_week,
        lastSyncedAt: res.serverTime || nowFn().toISOString(),
        syncState: Object.keys(state.outbox).length > 0 ? "pending" : "synced",
        syncError: "",
      });
      return true;
    } catch (err) {
      setState(
        {
          syncState: Object.keys(state.outbox).length > 0 ? "pending" : "error",
          syncError: err && err.message ? err.message : String(err),
        },
        { save: false }
      );
      return false;
    }
  }

  function upsertLocalLog(record, { immediate = false } = {}) {
    if (!record || !record.log_key) return;
    const ts = nowFn().toISOString();
    const full = {
      ...record,
      date_iso: record.date_iso || localDateIso(nowFn()),
      updated_at: ts,
    };
    const nextLogs = { ...state.logsByKey, [full.log_key]: full };
    const nextOutbox = { ...state.outbox, [full.log_key]: full };
    setState({
      logsByKey: nextLogs,
      outbox: nextOutbox,
      syncState: "pending",
      syncError: "",
    });

    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (immediate) {
      flushOutbox();
    } else if (debounceMs > 0) {
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        flushOutbox();
      }, debounceMs);
    }
  }

  async function flushOutbox() {
    if (flushInFlight) return flushInFlight;
    const provider = getActiveProvider();
    const keys = Object.keys(state.outbox);
    if (!provider || !state.providerConfig || keys.length === 0) {
      return { ok: true, synced: 0 };
    }

    const batch = keys.map((k) => state.outbox[k]);
    const sentTimestamps = {};
    for (const r of batch) sentTimestamps[r.log_key] = r.updated_at;

    setState({ syncState: "saving", syncError: "" }, { save: false });

    flushInFlight = (async () => {
      try {
        const res = await provider.push(state.providerConfig, batch, fetchImpl);
        // Only remove keys from outbox that were not edited again while in flight
        const remaining = { ...state.outbox };
        for (const key of Object.keys(sentTimestamps)) {
          if (remaining[key] && remaining[key].updated_at === sentTimestamps[key]) {
            delete remaining[key];
          }
        }
        const pendingLeft = Object.keys(remaining).length;
        setState({
          outbox: remaining,
          lastSyncedAt: res.serverTime || nowFn().toISOString(),
          syncState: pendingLeft > 0 ? "pending" : "synced",
          syncError: "",
        });
        return res;
      } catch (err) {
        setState(
          {
            syncState: "pending",
            syncError: err && err.message ? err.message : String(err),
          },
          { save: false }
        );
        return { ok: false, error: err && err.message ? err.message : String(err) };
      } finally {
        flushInFlight = null;
      }
    })();

    return flushInFlight;
  }

  function setActiveWeek(weekNum) {
    setState({ activeWeek: Number(weekNum), dayOverride: null });
  }

  function setSelectedDay(dayKey) {
    setState({
      dayOverride: {
        dateIso: localDateIso(nowFn()),
        dayKey: String(dayKey),
      },
    });
  }

  function toggleExpressMode() {
    setState({ expressMode: !state.expressMode });
  }

  function toggleAltMode() {
    setState({ altMode: !state.altMode });
  }

  function buildQuickPairUrl(baseHref) {
    if (!state.providerId || !state.providerConfig) return "";
    const cleanBase = String(baseHref || "").split("#")[0];
    return cleanBase + encodePairFragment(state.providerId, state.providerConfig);
  }

  function parseQuickPairHash(hashStr) {
    const decoded = decodePairFragment(hashStr);
    if (!decoded) return null;
    const provider = getProvider(decoded.providerId);
    if (!provider) return null;
    const cfg = provider.parsePairPayload(decoded.config);
    return cfg ? { providerId: provider.id, config: cfg } : null;
  }

  function disconnect() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    state = createInitialState();
    if (storage) storage.removeItem(STORAGE_KEY);
    notify();
  }

  return {
    getState,
    subscribe,
    getActiveProvider,
    connect,
    refresh,
    upsertLocalLog,
    flushOutbox,
    setActiveWeek,
    setSelectedDay,
    toggleExpressMode,
    toggleAltMode,
    buildQuickPairUrl,
    parseQuickPairHash,
    disconnect,
  };
}
