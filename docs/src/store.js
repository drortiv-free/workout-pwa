import { getProvider } from "./providers/provider-registry.js";
import { decodePairFragment, encodePairFragment, normalizePlanBundle } from "./providers/provider-interface.js";
import { getHrAdapter } from "./hr/hr-registry.js";
import { detectWorkoutSegments } from "./hr/hr-segments.js";

export const STORAGE_KEY = "workout_pwa_state_v1";

const USER_OWNED_LINK_STATUSES = new Set(["manual", "dismissed"]);
const MAX_FLUSH_PASSES = 5;

export function localDateIso(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function normalizeScriptUrl(url) {
  const raw = String(url || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin.toLowerCase()}${cleanPath}${parsed.search}`;
  } catch {
    return raw.toLowerCase().replace(/\/+$/, "");
  }
}

export function isSameBackendConfig(providerIdA, cfgA, providerIdB, cfgB) {
  if (!providerIdA || providerIdA !== providerIdB) return false;
  if (providerIdA === "google-sheets-gas") {
    const urlA = normalizeScriptUrl(cfgA && cfgA.scriptUrl);
    const urlB = normalizeScriptUrl(cfgB && cfgB.scriptUrl);
    return Boolean(urlA) && urlA === urlB;
  }
  return JSON.stringify(cfgA || null) === JSON.stringify(cfgB || null);
}

export function createInitialState() {
  return {
    providerId: null,
    providerConfig: null,
    hrProviderId: null,
    hrConfig: null,
    bundle: null,
    logsByKey: {},
    outbox: {},
    hrSessionsById: {},
    hrOutbox: {},
    activeWeek: null,
    activeWeekPick: null, // { week, dateIso }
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

function hasConfirmedSegment(segments) {
  return Array.isArray(segments) && segments.some((seg) => seg && seg.user_confirmed === true);
}

/**
 * Pure merge helper: integrates remote HR sessions without clobbering pending hrOutbox edits
 * or losing local manual/dismissed links and user_confirmed/explicitly-cleared segments
 * against non-user remote auto-syncs.
 */
export function mergeRemoteHrSessions(localHrById, hrOutbox, remoteSessions) {
  const merged = { ...(localHrById || {}) };
  const pending = hrOutbox || {};
  for (const rec of Array.isArray(remoteSessions) ? remoteSessions : []) {
    if (!rec || !rec.hr_workout_id) continue;
    const id = String(rec.hr_workout_id);
    if (Object.prototype.hasOwnProperty.call(pending, id)) {
      continue; // Local unsynced HR edit always wins until flushed
    }
    const prev = merged[id];
    if (!prev) {
      merged[id] = rec;
      continue;
    }
    if (String(rec.updated_at || "") < String(prev.updated_at || "")) {
      continue;
    }

    const next = { ...rec };
    const prevLinkStatus = String(prev.link_status || "unlinked").trim().toLowerCase();
    const recLinkStatus = String(rec.link_status || "unlinked").trim().toLowerCase();
    const recLinkUserOwned = USER_OWNED_LINK_STATUSES.has(recLinkStatus) || rec.link_intent === "user";

    if (USER_OWNED_LINK_STATUSES.has(prevLinkStatus) && !recLinkUserOwned) {
      next.linked_week = prev.linked_week;
      next.linked_day_key = prev.linked_day_key;
      next.link_status = prevLinkStatus;
    }

    const prevConfirmed = hasConfirmedSegment(prev.segments);
    const recConfirmed = hasConfirmedSegment(rec.segments);
    const recCleared = Boolean(rec.segments_cleared);
    const recSegUserOwned = recConfirmed || recCleared || rec.segments_intent === "user";

    if (!recSegUserOwned) {
      if (prevConfirmed) {
        next.segments = prev.segments.map((s) => ({ ...s }));
        next.segments_cleared = false;
      } else if (prev.segments_cleared) {
        next.segments = [];
        next.segments_cleared = true;
      }
    }

    // Preserve local hr_samples if remote omitted them (e.g. lightweight server merge response)
    if ((!Array.isArray(next.hr_samples) || next.hr_samples.length === 0) && Array.isArray(prev.hr_samples) && prev.hr_samples.length > 0) {
      next.hr_samples = prev.hr_samples;
    }

    merged[id] = next;
  }
  return merged;
}

/**
 * Parse "YYYY-MM-DD to YYYY-MM-DD" week date_range strings into [startIso, endIso] or null.
 */
function parseWeekDateRange(dateRangeStr) {
  const m = String(dateRangeStr || "").match(/(\d{4}-\d{2}-\d{2})\s*(?:to|[–—-])\s*(\d{4}-\d{2}-\d{2})/);
  return m ? [m[1], m[2]] : null;
}

/**
 * Resolve default date_iso for a brand-new log record:
 * uses today when inside the week's date_range (or when unscheduled), and falls back to the
 * matching scheduled calendar date inside a past/future week's date_range.
 */
function inferLogDateIso(bundle, weekNum, dayKey, todayIso) {
  if (!bundle || !Array.isArray(bundle.weeks) || !weekNum) return todayIso;
  const wk = bundle.weeks.find((w) => Number(w.week) === Number(weekNum));
  if (!wk) return todayIso;
  const range = parseWeekDateRange(wk.date_range);
  if (!range) return todayIso;
  if (todayIso >= range[0] && todayIso <= range[1]) return todayIso;

  const day = Array.isArray(wk.days) ? wk.days.find((d) => String(d.day_key) === String(dayKey)) : null;
  const weekdays = day && Array.isArray(day.weekdays) ? day.weekdays : [];
  const startDt = new Date(`${range[0]}T12:00:00Z`);
  const endDt = new Date(`${range[1]}T12:00:00Z`);
  if (!Number.isNaN(startDt.getTime()) && !Number.isNaN(endDt.getTime()) && weekdays.length > 0) {
    for (let cur = new Date(startDt); cur <= endDt; cur.setUTCDate(cur.getUTCDate() + 1)) {
      if (weekdays.includes(cur.getUTCDay())) {
        return cur.toISOString().slice(0, 10);
      }
    }
  }
  return range[0] || todayIso;
}

/**
 * Find the best (week, day_key) match for a fetched HR session using:
 * 1. Existing AppLogs rows on the same local `date_iso` (exact match even if moved Tue PM <-> Wed AM;
 *    breaks ties by timestamp proximity to workout end_iso).
 * 2. Scheduled week `date_range` + day `weekdays` matching `date_iso`'s weekday.
 */
export function inferWorkoutDayMatch(hrSession, bundle, logsByKey) {
  if (!hrSession || !hrSession.date_iso || !bundle || !Array.isArray(bundle.weeks)) {
    return null;
  }
  const dateIso = String(hrSession.date_iso);
  const endMs = Date.parse(String(hrSession.end_iso || hrSession.start_iso || ""));

  // 1. Check logged AppLogs rows on the exact same local date_iso
  const loggedCandidates = new Map(); // "week|day_key" -> { week, dayKey, minDistMs, count }
  for (const rec of Object.values(logsByKey || {})) {
    if (!rec || String(rec.date_iso || "") !== dateIso) continue;
    if (!rec.week || !rec.day_key) continue;
    const k = `${rec.week}|${rec.day_key}`;
    const ts = Date.parse(String(rec.updated_at || ""));
    const dist = Number.isFinite(ts) && Number.isFinite(endMs) ? Math.abs(ts - endMs) : Number.MAX_SAFE_INTEGER;
    const prev = loggedCandidates.get(k);
    if (!prev) {
      loggedCandidates.set(k, { week: Number(rec.week), dayKey: String(rec.day_key), minDistMs: dist, count: 1 });
    } else {
      prev.count += 1;
      if (dist < prev.minDistMs) prev.minDistMs = dist;
    }
  }
  if (loggedCandidates.size > 0) {
    const sorted = [...loggedCandidates.values()].sort((a, b) => {
      if (a.minDistMs !== b.minDistMs) return a.minDistMs - b.minDistMs;
      return b.count - a.count;
    });
    return { week: sorted[0].week, dayKey: sorted[0].dayKey };
  }

  // 2. Fallback: match by week date_range + day weekdays[]
  const dt = new Date(`${dateIso}T12:00:00Z`);
  if (Number.isNaN(dt.getTime())) return null;
  const weekday = dt.getUTCDay(); // 0=Sun..6=Sat

  for (const wk of bundle.weeks) {
    const range = parseWeekDateRange(wk.date_range);
    if (!range) continue;
    if (dateIso < range[0] || dateIso > range[1]) continue;
    const days = Array.isArray(wk.days) ? wk.days : [];
    // Prefer exact single-weekday slot first, then multi-weekday flexible slots
    const exact = days.find((d) => Array.isArray(d.weekdays) && d.weekdays.length === 1 && d.weekdays[0] === weekday);
    if (exact) return { week: Number(wk.week), dayKey: String(exact.day_key) };
    const flex = days.find((d) => Array.isArray(d.weekdays) && d.weekdays.includes(weekday));
    if (flex) return { week: Number(wk.week), dayKey: String(flex.day_key) };
  }

  return null;
}

function findDayPlan(bundle, weekNum, dayKey) {
  if (!bundle || !Array.isArray(bundle.weeks) || !weekNum || !dayKey) return null;
  const wk = bundle.weeks.find((w) => Number(w.week) === Number(weekNum));
  if (!wk || !Array.isArray(wk.days)) return null;
  return wk.days.find((d) => String(d.day_key) === String(dayKey)) || null;
}

function collectDayLogs(logsByKey, weekNum, dayKey) {
  if (!weekNum || !dayKey) return [];
  return Object.values(logsByKey || {}).filter(
    (r) => r && Number(r.week) === Number(weekNum) && String(r.day_key) === String(dayKey)
  );
}

function resolveActiveWeekForDate(bundle, activeWeekPick, todayIso) {
  if (!bundle || !Array.isArray(bundle.weeks)) {
    return { activeWeek: null, activeWeekPick: null };
  }
  if (
    activeWeekPick &&
    activeWeekPick.dateIso === todayIso &&
    bundle.weeks.some((w) => Number(w.week) === Number(activeWeekPick.week))
  ) {
    return {
      activeWeek: Number(activeWeekPick.week),
      activeWeekPick,
    };
  }
  return {
    activeWeek: bundle.meta.active_week,
    activeWeekPick: null,
  };
}

function stripTransientHrFields(session) {
  if (!session || typeof session !== "object") return session;
  const { link_intent: _li, segments_intent: _si, ...clean } = session;
  return clean;
}

function hrSessionContentEquals(a, b) {
  if (!a || !b) return false;
  const scalarKeys = [
    "source",
    "activity_type",
    "display_name",
    "date_iso",
    "start_iso",
    "end_iso",
    "utc_offset_sec",
    "duration_sec",
    "linked_week",
    "linked_day_key",
    "link_status",
    "avg_hr",
    "max_hr",
    "min_hr",
    "active_kcal",
    "hr_recovery_1m",
    "sample_step_sec",
  ];
  for (const k of scalarKeys) {
    if ((a[k] ?? null) !== (b[k] ?? null)) return false;
  }
  if (Boolean(a.segments_cleared) !== Boolean(b.segments_cleared)) return false;
  if (JSON.stringify(a.zones_sec || null) !== JSON.stringify(b.zones_sec || null)) return false;
  if (JSON.stringify(a.segments || []) !== JSON.stringify(b.segments || [])) return false;
  if (JSON.stringify(a.hr_samples || []) !== JSON.stringify(b.hr_samples || [])) return false;
  return true;
}

function isQuotaError(err) {
  if (!err) return false;
  const name = String(err.name || "");
  return (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    err.code === 22 ||
    err.code === 1014 ||
    /quota/i.test(String(err.message || ""))
  );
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
  let flushAgain = false;
  let flushWaiters = [];
  let flushGeneration = 0;

  function loadState() {
    try {
      const raw = storage ? storage.getItem(STORAGE_KEY) : null;
      if (!raw) return createInitialState();
      const parsed = JSON.parse(raw);
      const base = createInitialState();
      const restored = { ...base, ...parsed };
      if (restored.bundle) {
        restored.bundle = normalizePlanBundle(restored.bundle);
        const todayIso = localDateIso(nowFn());
        if (restored.activeWeekPick && restored.activeWeekPick.dateIso !== todayIso) {
          restored.activeWeek = restored.bundle.meta.active_week;
          restored.activeWeekPick = null;
        }
      }
      if (!restored.hrSessionsById || typeof restored.hrSessionsById !== "object") {
        restored.hrSessionsById = {};
      }
      if (!restored.hrOutbox || typeof restored.hrOutbox !== "object") {
        restored.hrOutbox = {};
      }
      const isDemo = restored.providerId === "local-demo";
      const pendingCount = isDemo
        ? 0
        : Object.keys(restored.outbox || {}).length + Object.keys(restored.hrOutbox || {}).length;
      restored.syncState = pendingCount > 0 ? "pending" : "synced";
      restored.syncError = "";
      return restored;
    } catch {
      return createInitialState();
    }
  }

  function buildSnapshot(hrSessionsById = state.hrSessionsById) {
    return {
      providerId: state.providerId,
      providerConfig: state.providerConfig,
      hrProviderId: state.hrProviderId,
      hrConfig: state.hrConfig,
      bundle: state.bundle,
      logsByKey: state.logsByKey,
      outbox: state.outbox,
      hrSessionsById,
      hrOutbox: state.hrOutbox,
      activeWeek: state.activeWeek,
      activeWeekPick: state.activeWeekPick,
      dayOverride: state.dayOverride,
      expressMode: state.expressMode,
      altMode: state.altMode,
      lastSyncedAt: state.lastSyncedAt,
    };
  }

  function persist() {
    if (!storage) return true;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(buildSnapshot()));
      return true;
    } catch (err) {
      if (!isQuotaError(err)) {
        state = {
          ...state,
          syncError: "Could not save locally — keep this tab open until synced.",
        };
        return false;
      }

      // QuotaExceededError recovery: progressively evict hr_samples from oldest synced HR sessions
      // (unlinked/dismissed first, then oldest linked) without touching outbox or hrOutbox!
      const pendingIds = new Set(Object.keys(state.hrOutbox || {}));
      const trimmedHr = { ...state.hrSessionsById };
      const syncedWithSamples = Object.values(trimmedHr)
        .filter((s) => s && !pendingIds.has(s.hr_workout_id) && Array.isArray(s.hr_samples) && s.hr_samples.length > 0)
        .sort((a, b) => {
          const aUnlinked = !a.linked_week || a.link_status === "unlinked" || a.link_status === "dismissed" ? 0 : 1;
          const bUnlinked = !b.linked_week || b.link_status === "unlinked" || b.link_status === "dismissed" ? 0 : 1;
          if (aUnlinked !== bUnlinked) return aUnlinked - bUnlinked;
          return String(a.start_iso || "").localeCompare(String(b.start_iso || ""));
        });

      for (const s of syncedWithSamples) {
        trimmedHr[s.hr_workout_id] = { ...s, hr_samples: [] };
        try {
          storage.setItem(STORAGE_KEY, JSON.stringify(buildSnapshot(trimmedHr)));
          state = { ...state, hrSessionsById: trimmedHr };
          return true;
        } catch {
          // Continue evicting older cached HR samples
        }
      }

      state = {
        ...state,
        syncError: "Local storage full — tap Sync/Refresh to protect unsaved edits.",
      };
      return false;
    }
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

  function getActiveHrAdapter() {
    return state.hrProviderId ? getHrAdapter(state.hrProviderId) : null;
  }

  function totalPendingCount(outbox = state.outbox, hrOutbox = state.hrOutbox, providerId = state.providerId) {
    if (providerId === "local-demo") return 0;
    return Object.keys(outbox || {}).length + Object.keys(hrOutbox || {}).length;
  }

  function getPendingCount() {
    return totalPendingCount();
  }

  async function connect(providerId, config, hrOptions = null) {
    const provider = getProvider(providerId);
    if (!provider) {
      throw new Error(`Unknown sync provider: ${providerId}`);
    }
    const valid = provider.validateConfig(config);
    if (!valid.ok) {
      throw new Error(valid.error || "Invalid provider configuration.");
    }

    const res = await provider.pull(config, fetchImpl);
    const sameBackend = isSameBackendConfig(state.providerId, state.providerConfig, providerId, config);

    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (!sameBackend) {
      flushGeneration += 1;
    }

    const baseLogs = sameBackend ? state.logsByKey : {};
    const baseOutbox = sameBackend && providerId !== "local-demo" ? state.outbox : {};
    const baseHr = sameBackend ? state.hrSessionsById : {};
    const baseHrOutbox = sameBackend && providerId !== "local-demo" ? state.hrOutbox : {};

    const mergedLogs = mergeRemoteLogs(baseLogs, baseOutbox, res.logs);
    const mergedHr = mergeRemoteHrSessions(baseHr, baseHrOutbox, res.hrSessions || []);

    const todayIso = localDateIso(nowFn());
    const { activeWeek, activeWeekPick } = resolveActiveWeekForDate(
      res.bundle,
      sameBackend ? state.activeWeekPick : null,
      todayIso
    );

    const nextHrProviderId =
      hrOptions && hrOptions.hrProviderId
        ? hrOptions.hrProviderId
        : sameBackend
          ? state.hrProviderId
          : null;
    const nextHrConfig =
      hrOptions && hrOptions.hrConfig
        ? hrOptions.hrConfig
        : sameBackend
          ? state.hrConfig
          : null;

    const pendingCount = totalPendingCount(baseOutbox, baseHrOutbox, providerId);

    setState({
      providerId,
      providerConfig: config,
      hrProviderId: nextHrProviderId,
      hrConfig: nextHrConfig,
      bundle: res.bundle,
      logsByKey: mergedLogs,
      outbox: baseOutbox,
      hrSessionsById: mergedHr,
      hrOutbox: baseHrOutbox,
      activeWeek,
      activeWeekPick,
      lastSyncedAt: res.serverTime || nowFn().toISOString(),
      syncState: pendingCount > 0 ? "pending" : "synced",
      syncError: "",
    });
    return state;
  }

  async function refresh() {
    const provider = getActiveProvider();
    if (!provider || !state.providerConfig) return false;
    if (totalPendingCount() > 0) {
      await flushOutbox();
    }
    const gen = flushGeneration;
    const cfg = state.providerConfig;
    if (state.providerId !== "local-demo") {
      setState({ syncState: "saving", syncError: "" }, { save: false });
    }
    try {
      const res = await provider.pull(cfg, fetchImpl);
      if (gen !== flushGeneration) return false;
      const mergedLogs = mergeRemoteLogs(state.logsByKey, state.outbox, res.logs);
      const mergedHr = mergeRemoteHrSessions(state.hrSessionsById, state.hrOutbox, res.hrSessions || []);
      const todayIso = localDateIso(nowFn());
      const { activeWeek, activeWeekPick } = resolveActiveWeekForDate(res.bundle, state.activeWeekPick, todayIso);
      setState({
        bundle: res.bundle,
        logsByKey: mergedLogs,
        hrSessionsById: mergedHr,
        activeWeek,
        activeWeekPick,
        lastSyncedAt: res.serverTime || nowFn().toISOString(),
        syncState: totalPendingCount() > 0 ? "pending" : "synced",
        syncError: "",
      });
      return true;
    } catch (err) {
      if (gen !== flushGeneration) return false;
      setState(
        {
          syncState: totalPendingCount() > 0 ? "pending" : "error",
          syncError: err && err.message ? err.message : String(err),
        },
        { save: false }
      );
      return false;
    }
  }

  function upsertLocalLog(record, { immediate = false } = {}) {
    if (!record || !record.log_key) return;
    const now = nowFn();
    const ts = now.toISOString();
    const todayIso = localDateIso(now);
    const prev = state.logsByKey[record.log_key];
    const resolvedDateIso =
      record.date_iso ||
      (prev && prev.date_iso) ||
      inferLogDateIso(state.bundle, record.week, record.day_key, todayIso);

    const full = {
      ...record,
      date_iso: resolvedDateIso,
      updated_at: ts,
    };
    const nextLogs = { ...state.logsByKey, [full.log_key]: full };

    if (state.providerId === "local-demo") {
      setState({
        logsByKey: nextLogs,
        syncState: "synced",
        syncError: "",
      });
      return;
    }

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

  function setHrConfig(hrProviderId, hrConfig) {
    const adapter = getHrAdapter(hrProviderId);
    if (!adapter) {
      throw new Error(`Unknown HR adapter: ${hrProviderId}`);
    }
    const valid = adapter.validateConfig(hrConfig);
    if (!valid.ok) {
      throw new Error(valid.error || "Invalid HR adapter configuration.");
    }
    setState({
      hrProviderId: adapter.id,
      hrConfig: { ...hrConfig },
    });
    return state;
  }

  function clearHrConfig() {
    const adapter = getActiveHrAdapter();
    if (adapter && typeof adapter.clearSession === "function") {
      adapter.clearSession();
    }
    setState({
      hrProviderId: null,
      hrConfig: null,
    });
  }

  /**
   * Integrate freshly fetched HR sessions into local store + hrOutbox:
   * - Preserves existing manual & dismissed day links and user_confirmed / explicitly-cleared segments.
   * - Auto-matches unlinked WORKOUT sessions to days by date_iso when unoccupied.
   * - Runs automatic Metcon segment detection on sessions without user_confirmed or cleared segments.
   * - Skips bumping updated_at or re-pushing unchanged sessions.
   */
  function upsertLocalHrSessions(fetchedSessions, { immediate = true } = {}) {
    const list = Array.isArray(fetchedSessions) ? fetchedSessions : [];
    if (!list.length) return [];

    const ts = nowFn().toISOString();
    const nextHr = { ...state.hrSessionsById };
    const nextHrOutbox = { ...state.hrOutbox };
    const hrZones = (state.bundle && state.bundle.meta && state.bundle.meta.hr_zones) || null;
    const isDemo = state.providerId === "local-demo";

    // Track days already occupied by a manual or active auto session
    const occupiedDays = new Set();
    for (const existing of Object.values(nextHr)) {
      if (
        existing &&
        existing.linked_week &&
        existing.linked_day_key &&
        existing.link_status !== "unlinked" &&
        existing.link_status !== "dismissed"
      ) {
        occupiedDays.add(`${existing.linked_week}|${existing.linked_day_key}`);
      }
    }

    const updated = [];
    for (const raw of list) {
      if (!raw || !raw.hr_workout_id) continue;
      const id = String(raw.hr_workout_id);
      const prev = nextHr[id];
      const prevLinkStatus = prev ? String(prev.link_status || "unlinked").trim().toLowerCase() : "unlinked";

      const session = stripTransientHrFields({
        ...raw,
        hr_workout_id: id,
        updated_at: ts,
      });

      // Preserve existing manual, dismissed, or prior auto link
      if (prev && prevLinkStatus === "manual") {
        session.linked_week = prev.linked_week;
        session.linked_day_key = prev.linked_day_key;
        session.link_status = "manual";
      } else if (prev && prevLinkStatus === "dismissed") {
        session.linked_week = null;
        session.linked_day_key = "";
        session.link_status = "dismissed";
      } else if (prev && prev.linked_week && prev.linked_day_key && prevLinkStatus === "auto") {
        session.linked_week = prev.linked_week;
        session.linked_day_key = prev.linked_day_key;
        session.link_status = "auto";
      } else if (!session.linked_week || !session.linked_day_key) {
        // Auto-match gym workouts (never auto-attach WALKING over a gym day unless manually picked)
        if (String(session.activity_type || "WORKOUT").toUpperCase() !== "WALKING") {
          const match = inferWorkoutDayMatch(session, state.bundle, state.logsByKey);
          if (match) {
            const slotKey = `${match.week}|${match.dayKey}`;
            if (!occupiedDays.has(slotKey)) {
              session.linked_week = match.week;
              session.linked_day_key = match.dayKey;
              session.link_status = "auto";
              occupiedDays.add(slotKey);
            }
          }
        }
      }

      // Preserve user_confirmed or explicitly-cleared segments; otherwise run automatic detection
      const prevConfirmed = prev && hasConfirmedSegment(prev.segments);
      if (prevConfirmed) {
        session.segments = prev.segments.map((seg) => ({ ...seg }));
        session.segments_cleared = false;
      } else if (prev && prev.segments_cleared === true) {
        session.segments = [];
        session.segments_cleared = true;
      } else {
        const dayPlan = findDayPlan(state.bundle, session.linked_week, session.linked_day_key);
        const dayLogs = collectDayLogs(state.logsByKey, session.linked_week, session.linked_day_key);
        session.segments = detectWorkoutSegments(session, { dayPlan, dayLogs, hrZones });
        session.segments_cleared = false;
      }

      // Skip unchanged re-fetched sessions so updated_at doesn't churn on repeated Sync HR taps
      if (prev && hrSessionContentEquals(prev, session)) {
        continue;
      }

      nextHr[id] = session;
      if (!isDemo) {
        nextHrOutbox[id] = session;
      }
      updated.push(session);
    }

    if (!updated.length) return [];

    setState({
      hrSessionsById: nextHr,
      hrOutbox: nextHrOutbox,
      syncState: isDemo ? "synced" : "pending",
      syncError: "",
    });

    if (immediate && !isDemo) {
      flushOutbox();
    }
    return updated;
  }

  /**
   * Manually attach or reassign an HR session to (week, dayKey), dismissing any prior session on that day.
   */
  function matchHrSessionToDay(hrWorkoutId, week, dayKey, { linkStatus = "manual", recomputeSegments = true } = {}) {
    const id = String(hrWorkoutId || "").trim();
    const target = state.hrSessionsById[id];
    if (!target) return null;

    const ts = nowFn().toISOString();
    const nextHr = { ...state.hrSessionsById };
    const nextHrOutbox = { ...state.hrOutbox };
    const weekNum = Number(week);
    const dk = String(dayKey || "").trim();
    const isDemo = state.providerId === "local-demo";

    // Dismiss any different HR session currently attached to this exact (week, dayKey)
    for (const [otherId, other] of Object.entries(nextHr)) {
      if (
        otherId !== id &&
        other &&
        Number(other.linked_week) === weekNum &&
        String(other.linked_day_key) === dk
      ) {
        const dismissed = {
          ...other,
          linked_week: null,
          linked_day_key: "",
          link_status: "dismissed",
          updated_at: ts,
        };
        nextHr[otherId] = stripTransientHrFields(dismissed);
        if (!isDemo) {
          nextHrOutbox[otherId] = { ...dismissed, link_intent: "user" };
        }
      }
    }

    const updated = {
      ...target,
      linked_week: weekNum,
      linked_day_key: dk,
      link_status: linkStatus,
      updated_at: ts,
    };

    const hasConfirmed = hasConfirmedSegment(updated.segments);
    if (recomputeSegments && !hasConfirmed && !updated.segments_cleared) {
      const hrZones = (state.bundle && state.bundle.meta && state.bundle.meta.hr_zones) || null;
      const dayPlan = findDayPlan(state.bundle, weekNum, dk);
      const dayLogs = collectDayLogs(state.logsByKey, weekNum, dk);
      updated.segments = detectWorkoutSegments(updated, { dayPlan, dayLogs, hrZones });
    }

    const cleanUpdated = stripTransientHrFields(updated);
    nextHr[id] = cleanUpdated;
    if (!isDemo) {
      nextHrOutbox[id] = { ...cleanUpdated, link_intent: "user" };
    }

    setState({
      hrSessionsById: nextHr,
      hrOutbox: nextHrOutbox,
      syncState: isDemo ? "synced" : "pending",
      syncError: "",
    });
    if (!isDemo) {
      flushOutbox();
    }
    return cleanUpdated;
  }

  function unlinkHrSession(hrWorkoutId) {
    const id = String(hrWorkoutId || "").trim();
    const target = state.hrSessionsById[id];
    if (!target) return null;
    const ts = nowFn().toISOString();
    const isDemo = state.providerId === "local-demo";
    const cleanUpdated = stripTransientHrFields({
      ...target,
      linked_week: null,
      linked_day_key: "",
      link_status: "dismissed",
      updated_at: ts,
    });
    const nextHrOutbox = isDemo
      ? state.hrOutbox
      : { ...state.hrOutbox, [id]: { ...cleanUpdated, link_intent: "user" } };
    setState({
      hrSessionsById: { ...state.hrSessionsById, [id]: cleanUpdated },
      hrOutbox: nextHrOutbox,
      syncState: isDemo ? "synced" : "pending",
      syncError: "",
    });
    if (!isDemo) {
      flushOutbox();
    }
    return cleanUpdated;
  }

  function updateHrSessionSegments(hrWorkoutId, segments) {
    const id = String(hrWorkoutId || "").trim();
    const target = state.hrSessionsById[id];
    if (!target) return null;
    const ts = nowFn().toISOString();
    const isDemo = state.providerId === "local-demo";
    const cleanSegs = Array.isArray(segments) ? segments.map((s) => ({ ...s })) : [];
    const cleanUpdated = stripTransientHrFields({
      ...target,
      segments: cleanSegs,
      segments_cleared: cleanSegs.length === 0,
      updated_at: ts,
    });
    const nextHrOutbox = isDemo
      ? state.hrOutbox
      : { ...state.hrOutbox, [id]: { ...cleanUpdated, segments_intent: "user" } };
    setState({
      hrSessionsById: { ...state.hrSessionsById, [id]: cleanUpdated },
      hrOutbox: nextHrOutbox,
      syncState: isDemo ? "synced" : "pending",
      syncError: "",
    });
    if (!isDemo) {
      flushOutbox();
    }
    return cleanUpdated;
  }

  function getHrSessionForDay(week, dayKey) {
    const wk = Number(week);
    const dk = String(dayKey || "");
    const matches = Object.values(state.hrSessionsById || {}).filter(
      (s) =>
        s &&
        Number(s.linked_week) === wk &&
        String(s.linked_day_key) === dk &&
        s.link_status !== "unlinked" &&
        s.link_status !== "dismissed"
    );
    if (!matches.length) return null;
    matches.sort((a, b) => {
      if (a.link_status === "manual" && b.link_status !== "manual") return -1;
      if (b.link_status === "manual" && a.link_status !== "manual") return 1;
      return String(b.start_iso || "").localeCompare(String(a.start_iso || ""));
    });
    return matches[0];
  }

  async function runFlushLoop() {
    let totalLogSynced = 0;
    let totalHrSynced = 0;
    let lastResult = { ok: true, synced: 0, hrSynced: 0, pendingLeft: totalPendingCount() };

    try {
      for (let pass = 0; pass < MAX_FLUSH_PASSES; pass++) {
        const gen = flushGeneration;
        const provider = getActiveProvider();
        const cfg = state.providerConfig;
        const providerId = state.providerId;
        const logKeys = providerId === "local-demo" ? [] : Object.keys(state.outbox || {});
        const canPushHr = typeof provider.pushHr === "function";
        const hrKeys = providerId === "local-demo" || !canPushHr ? [] : Object.keys(state.hrOutbox || {});

        if (!provider || !cfg || (logKeys.length === 0 && hrKeys.length === 0)) {
          lastResult = {
            ok: true,
            synced: totalLogSynced,
            hrSynced: totalHrSynced,
            pendingLeft: totalPendingCount(),
          };
          break;
        }

        const logBatch = logKeys.map((k) => state.outbox[k]);
        const sentLogTs = {};
        for (const r of logBatch) sentLogTs[r.log_key] = r.updated_at;

        const hrBatch = hrKeys.map((k) => state.hrOutbox[k]);
        const sentHrTs = {};
        for (const s of hrBatch) sentHrTs[s.hr_workout_id] = s.updated_at;

        flushAgain = false;
        setState({ syncState: "saving", syncError: "" }, { save: false });

        let logErr = null;
        let hrErr = null;
        let lastServerTime = state.lastSyncedAt;

        // 1. Push AppLogs independently — clear succeeded log outbox IMMEDIATELY so HR errors never block logs
        if (logBatch.length > 0) {
          try {
            const res = await provider.push(cfg, logBatch, fetchImpl);
            if (gen !== flushGeneration) {
              return { ok: false, synced: totalLogSynced, hrSynced: totalHrSynced, pendingLeft: totalPendingCount(), error: "Disconnected" };
            }
            totalLogSynced += Number(res.synced || 0);
            lastServerTime = res.serverTime || lastServerTime;

            const remainingLogs = { ...state.outbox };
            for (const key of Object.keys(sentLogTs)) {
              if (remainingLogs[key] && remainingLogs[key].updated_at === sentLogTs[key]) {
                delete remainingLogs[key];
              }
            }
            setState({
              outbox: remainingLogs,
              lastSyncedAt: lastServerTime || nowFn().toISOString(),
            });
          } catch (err) {
            if (gen !== flushGeneration) {
              return { ok: false, synced: totalLogSynced, hrSynced: totalHrSynced, pendingLeft: totalPendingCount(), error: "Disconnected" };
            }
            logErr = err && err.message ? err.message : String(err);
          }
        }

        // 2. Push AppHeartRate independently
        if (hrBatch.length > 0 && typeof provider.pushHr === "function") {
          try {
            const hrRes = await provider.pushHr(cfg, hrBatch, fetchImpl);
            if (gen !== flushGeneration) {
              return { ok: false, synced: totalLogSynced, hrSynced: totalHrSynced, pendingLeft: totalPendingCount(), error: "Disconnected" };
            }
            totalHrSynced += Number(hrRes.synced || 0);
            lastServerTime = hrRes.serverTime || lastServerTime;

            const remainingHr = { ...state.hrOutbox };
            const nextHrSessions = { ...state.hrSessionsById };
            for (const key of Object.keys(sentHrTs)) {
              if (remainingHr[key] && remainingHr[key].updated_at === sentHrTs[key]) {
                delete remainingHr[key];
              }
            }
            if (Array.isArray(hrRes.mergedSessions) && hrRes.mergedSessions.length > 0) {
              for (const srv of hrRes.mergedSessions) {
                if (!srv || !srv.hr_workout_id) continue;
                const id = String(srv.hr_workout_id);
                if (Object.prototype.hasOwnProperty.call(remainingHr, id)) continue;
                const prev = nextHrSessions[id];
                if (prev) {
                  nextHrSessions[id] = stripTransientHrFields({
                    ...prev,
                    ...srv,
                    hr_samples: prev.hr_samples,
                  });
                }
              }
            }
            setState({
              hrOutbox: remainingHr,
              hrSessionsById: nextHrSessions,
              lastSyncedAt: lastServerTime || nowFn().toISOString(),
            });
          } catch (err) {
            if (gen !== flushGeneration) {
              return { ok: false, synced: totalLogSynced, hrSynced: totalHrSynced, pendingLeft: totalPendingCount(), error: "Disconnected" };
            }
            hrErr = err && err.message ? err.message : String(err);
          }
        }

        if (gen !== flushGeneration) {
          return { ok: false, synced: totalLogSynced, hrSynced: totalHrSynced, pendingLeft: totalPendingCount(), error: "Disconnected" };
        }

        const pendingLeft = totalPendingCount();
        const combinedErr = [logErr, hrErr].filter(Boolean).join(" · ");

        if (combinedErr) {
          setState(
            {
              syncState: pendingLeft > 0 ? "pending" : "error",
              syncError: combinedErr,
            },
            { save: false }
          );
          lastResult = {
            ok: false,
            synced: totalLogSynced,
            hrSynced: totalHrSynced,
            pendingLeft,
            error: combinedErr,
          };
          break;
        }

        const flushablePending =
          providerId === "local-demo"
            ? 0
            : Object.keys(state.outbox || {}).length +
              (canPushHr ? Object.keys(state.hrOutbox || {}).length : 0);

        if ((flushAgain || flushablePending > 0) && pass < MAX_FLUSH_PASSES - 1) {
          continue;
        }

        setState(
          {
            syncState: pendingLeft > 0 ? "pending" : "synced",
            syncError: "",
          },
          { save: false }
        );
        lastResult = {
          ok: true,
          synced: totalLogSynced,
          hrSynced: totalHrSynced,
          pendingLeft,
        };
        break;
      }
      return lastResult;
    } finally {
      flushInFlight = null;
      flushAgain = false;
      const waiters = flushWaiters;
      flushWaiters = [];
      for (const resolve of waiters) {
        resolve(lastResult);
      }
    }
  }

  function flushOutbox() {
    if (flushInFlight) {
      flushAgain = true;
      return new Promise((resolve) => {
        flushWaiters.push(resolve);
      });
    }
    const provider = getActiveProvider();
    if (!provider || !state.providerConfig || totalPendingCount() === 0) {
      return Promise.resolve({ ok: true, synced: 0, hrSynced: 0, pendingLeft: 0 });
    }
    flushInFlight = runFlushLoop();
    return flushInFlight;
  }

  function setActiveWeek(weekNum) {
    const wk = Number(weekNum);
    setState({
      activeWeek: wk,
      activeWeekPick: {
        week: wk,
        dateIso: localDateIso(nowFn()),
      },
      dayOverride: null,
    });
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
    const hrBundle =
      state.hrProviderId && state.hrConfig
        ? { hrProviderId: state.hrProviderId, hrConfig: state.hrConfig }
        : null;
    return cleanBase + encodePairFragment(state.providerId, state.providerConfig, hrBundle);
  }

  function parseQuickPairHash(hashStr) {
    const decoded = decodePairFragment(hashStr);
    if (!decoded) return null;
    const provider = getProvider(decoded.providerId);
    if (!provider) return null;
    const cfg = provider.parsePairPayload(decoded.config);
    if (!cfg) return null;

    const out = { providerId: provider.id, config: cfg };
    if (decoded.hrProviderId && decoded.hrConfig) {
      const hrAdapter = getHrAdapter(decoded.hrProviderId);
      if (hrAdapter && hrAdapter.validateConfig(decoded.hrConfig).ok) {
        out.hrProviderId = hrAdapter.id;
        out.hrConfig = decoded.hrConfig;
      }
    }
    return out;
  }

  function disconnect() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    flushGeneration += 1;
    const hrAdapter = getActiveHrAdapter();
    if (hrAdapter && typeof hrAdapter.clearSession === "function") {
      hrAdapter.clearSession();
    }
    state = createInitialState();
    if (storage) storage.removeItem(STORAGE_KEY);
    notify();
  }

  return {
    getState,
    subscribe,
    getActiveProvider,
    getActiveHrAdapter,
    getPendingCount,
    connect,
    refresh,
    upsertLocalLog,
    setHrConfig,
    clearHrConfig,
    upsertLocalHrSessions,
    matchHrSessionToDay,
    unlinkHrSession,
    updateHrSessionSegments,
    getHrSessionForDay,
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
