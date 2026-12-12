import { getProvider } from "./providers/provider-registry.js";
import { decodePairFragment, encodePairFragment, normalizePlanBundle } from "./providers/provider-interface.js";
import { getHrAdapter } from "./hr/hr-registry.js";
import { detectWorkoutSegments } from "./hr/hr-segments.js";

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
    hrProviderId: null,
    hrConfig: null,
    bundle: null,
    logsByKey: {},
    outbox: {},
    hrSessionsById: {},
    hrOutbox: {},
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

/**
 * Pure merge helper: integrates remote HR sessions without clobbering pending hrOutbox edits
 * or losing manual links / user_confirmed segments.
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
    if (!prev || String(rec.updated_at || "") >= String(prev.updated_at || "")) {
      merged[id] = rec;
    }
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
      if (!restored.hrSessionsById || typeof restored.hrSessionsById !== "object") {
        restored.hrSessionsById = {};
      }
      if (!restored.hrOutbox || typeof restored.hrOutbox !== "object") {
        restored.hrOutbox = {};
      }
      const pendingCount =
        Object.keys(restored.outbox || {}).length + Object.keys(restored.hrOutbox || {}).length;
      restored.syncState = pendingCount > 0 ? "pending" : "synced";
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
      hrProviderId: state.hrProviderId,
      hrConfig: state.hrConfig,
      bundle: state.bundle,
      logsByKey: state.logsByKey,
      outbox: state.outbox,
      hrSessionsById: state.hrSessionsById,
      hrOutbox: state.hrOutbox,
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

  function getActiveHrAdapter() {
    return state.hrProviderId ? getHrAdapter(state.hrProviderId) : null;
  }

  function totalPendingCount(outbox = state.outbox, hrOutbox = state.hrOutbox) {
    return Object.keys(outbox || {}).length + Object.keys(hrOutbox || {}).length;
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
    const sameBackend =
      state.providerId === providerId &&
      JSON.stringify(state.providerConfig) === JSON.stringify(config);

    const baseLogs = sameBackend ? state.logsByKey : {};
    const baseOutbox = sameBackend ? state.outbox : {};
    const baseHr = sameBackend ? state.hrSessionsById : {};
    const baseHrOutbox = sameBackend ? state.hrOutbox : {};

    const mergedLogs = mergeRemoteLogs(baseLogs, baseOutbox, res.logs);
    const mergedHr = mergeRemoteHrSessions(baseHr, baseHrOutbox, res.hrSessions || []);
    const activeWeek = res.bundle.meta.active_week;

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
      activeWeek:
        sameBackend &&
        state.activeWeek &&
        res.bundle.weeks.some((w) => Number(w.week) === Number(state.activeWeek))
          ? state.activeWeek
          : activeWeek,
      lastSyncedAt: res.serverTime || nowFn().toISOString(),
      syncState: totalPendingCount(baseOutbox, baseHrOutbox) > 0 ? "pending" : "synced",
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
    setState({ syncState: "saving", syncError: "" }, { save: false });
    try {
      const res = await provider.pull(state.providerConfig, fetchImpl);
      const mergedLogs = mergeRemoteLogs(state.logsByKey, state.outbox, res.logs);
      const mergedHr = mergeRemoteHrSessions(state.hrSessionsById, state.hrOutbox, res.hrSessions || []);
      const weekExists = res.bundle.weeks.some((w) => Number(w.week) === Number(state.activeWeek));
      setState({
        bundle: res.bundle,
        logsByKey: mergedLogs,
        hrSessionsById: mergedHr,
        activeWeek: weekExists ? state.activeWeek : res.bundle.meta.active_week,
        lastSyncedAt: res.serverTime || nowFn().toISOString(),
        syncState: totalPendingCount() > 0 ? "pending" : "synced",
        syncError: "",
      });
      return true;
    } catch (err) {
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
   * - Preserves existing manual day links and user_confirmed segments.
   * - Auto-matches unlinked WORKOUT sessions to days by date_iso when unoccupied.
   * - Runs automatic Metcon segment detection on sessions without user_confirmed segments.
   */
  function upsertLocalHrSessions(fetchedSessions, { immediate = true } = {}) {
    const list = Array.isArray(fetchedSessions) ? fetchedSessions : [];
    if (!list.length) return [];

    const ts = nowFn().toISOString();
    const nextHr = { ...state.hrSessionsById };
    const nextHrOutbox = { ...state.hrOutbox };
    const hrZones = (state.bundle && state.bundle.meta && state.bundle.meta.hr_zones) || null;

    // Track days already occupied by a manual or existing session
    const occupiedDays = new Set();
    for (const existing of Object.values(nextHr)) {
      if (existing && existing.linked_week && existing.linked_day_key && existing.link_status !== "unlinked") {
        occupiedDays.add(`${existing.linked_week}|${existing.linked_day_key}`);
      }
    }

    const updated = [];
    for (const raw of list) {
      if (!raw || !raw.hr_workout_id) continue;
      const id = String(raw.hr_workout_id);
      const prev = nextHr[id];

      const session = {
        ...raw,
        updated_at: ts,
      };

      // Preserve existing manual link or prior auto link
      if (prev && prev.link_status === "manual") {
        session.linked_week = prev.linked_week;
        session.linked_day_key = prev.linked_day_key;
        session.link_status = "manual";
      } else if (prev && prev.linked_week && prev.linked_day_key && prev.link_status === "auto") {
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

      // Preserve user_confirmed segments; otherwise run two-signal automatic Metcon detection
      const prevConfirmed =
        prev && Array.isArray(prev.segments) && prev.segments.some((seg) => seg && seg.user_confirmed === true);
      if (prevConfirmed) {
        session.segments = prev.segments.map((seg) => ({ ...seg }));
      } else {
        const dayPlan = findDayPlan(state.bundle, session.linked_week, session.linked_day_key);
        const dayLogs = collectDayLogs(state.logsByKey, session.linked_week, session.linked_day_key);
        session.segments = detectWorkoutSegments(session, { dayPlan, dayLogs, hrZones });
      }

      nextHr[id] = session;
      nextHrOutbox[id] = session;
      updated.push(session);
    }

    if (!updated.length) return [];

    setState({
      hrSessionsById: nextHr,
      hrOutbox: nextHrOutbox,
      syncState: "pending",
      syncError: "",
    });

    if (immediate) {
      flushOutbox();
    }
    return updated;
  }

  /**
   * Manually attach or reassign an HR session to (week, dayKey), unlinking any prior session on that day.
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

    // Unlink any different HR session currently attached to this exact (week, dayKey)
    for (const [otherId, other] of Object.entries(nextHr)) {
      if (
        otherId !== id &&
        other &&
        Number(other.linked_week) === weekNum &&
        String(other.linked_day_key) === dk
      ) {
        const unlinked = {
          ...other,
          linked_week: null,
          linked_day_key: "",
          link_status: "unlinked",
          updated_at: ts,
        };
        nextHr[otherId] = unlinked;
        nextHrOutbox[otherId] = unlinked;
      }
    }

    const updated = {
      ...target,
      linked_week: weekNum,
      linked_day_key: dk,
      link_status: linkStatus,
      updated_at: ts,
    };

    const hasConfirmed =
      Array.isArray(updated.segments) && updated.segments.some((s) => s && s.user_confirmed === true);
    if (recomputeSegments && !hasConfirmed) {
      const hrZones = (state.bundle && state.bundle.meta && state.bundle.meta.hr_zones) || null;
      const dayPlan = findDayPlan(state.bundle, weekNum, dk);
      const dayLogs = collectDayLogs(state.logsByKey, weekNum, dk);
      updated.segments = detectWorkoutSegments(updated, { dayPlan, dayLogs, hrZones });
    }

    nextHr[id] = updated;
    nextHrOutbox[id] = updated;

    setState({
      hrSessionsById: nextHr,
      hrOutbox: nextHrOutbox,
      syncState: "pending",
      syncError: "",
    });
    flushOutbox();
    return updated;
  }

  function unlinkHrSession(hrWorkoutId) {
    const id = String(hrWorkoutId || "").trim();
    const target = state.hrSessionsById[id];
    if (!target) return null;
    const ts = nowFn().toISOString();
    const updated = {
      ...target,
      linked_week: null,
      linked_day_key: "",
      link_status: "unlinked",
      updated_at: ts,
    };
    setState({
      hrSessionsById: { ...state.hrSessionsById, [id]: updated },
      hrOutbox: { ...state.hrOutbox, [id]: updated },
      syncState: "pending",
      syncError: "",
    });
    flushOutbox();
    return updated;
  }

  function updateHrSessionSegments(hrWorkoutId, segments) {
    const id = String(hrWorkoutId || "").trim();
    const target = state.hrSessionsById[id];
    if (!target) return null;
    const ts = nowFn().toISOString();
    const updated = {
      ...target,
      segments: Array.isArray(segments) ? segments.map((s) => ({ ...s })) : [],
      updated_at: ts,
    };
    setState({
      hrSessionsById: { ...state.hrSessionsById, [id]: updated },
      hrOutbox: { ...state.hrOutbox, [id]: updated },
      syncState: "pending",
      syncError: "",
    });
    flushOutbox();
    return updated;
  }

  function getHrSessionForDay(week, dayKey) {
    const wk = Number(week);
    const dk = String(dayKey || "");
    const matches = Object.values(state.hrSessionsById || {}).filter(
      (s) => s && Number(s.linked_week) === wk && String(s.linked_day_key) === dk
    );
    if (!matches.length) return null;
    matches.sort((a, b) => {
      if (a.link_status === "manual" && b.link_status !== "manual") return -1;
      if (b.link_status === "manual" && a.link_status !== "manual") return 1;
      return String(b.start_iso || "").localeCompare(String(a.start_iso || ""));
    });
    return matches[0];
  }

  async function flushOutbox() {
    if (flushInFlight) return flushInFlight;
    const provider = getActiveProvider();
    const logKeys = Object.keys(state.outbox || {});
    const hrKeys = Object.keys(state.hrOutbox || {});
    if (!provider || !state.providerConfig || (logKeys.length === 0 && hrKeys.length === 0)) {
      return { ok: true, synced: 0, hrSynced: 0 };
    }

    const logBatch = logKeys.map((k) => state.outbox[k]);
    const sentLogTs = {};
    for (const r of logBatch) sentLogTs[r.log_key] = r.updated_at;

    const hrBatch = hrKeys.map((k) => state.hrOutbox[k]);
    const sentHrTs = {};
    for (const s of hrBatch) sentHrTs[s.hr_workout_id] = s.updated_at;

    setState({ syncState: "saving", syncError: "" }, { save: false });

    flushInFlight = (async () => {
      try {
        let logSynced = 0;
        let hrSynced = 0;
        let lastServerTime = state.lastSyncedAt;

        if (logBatch.length > 0) {
          const res = await provider.push(state.providerConfig, logBatch, fetchImpl);
          logSynced = Number(res.synced || 0);
          lastServerTime = res.serverTime || lastServerTime;
        }

        if (hrBatch.length > 0 && typeof provider.pushHr === "function") {
          const hrRes = await provider.pushHr(state.providerConfig, hrBatch, fetchImpl);
          hrSynced = Number(hrRes.synced || 0);
          lastServerTime = hrRes.serverTime || lastServerTime;
        }

        const remainingLogs = { ...state.outbox };
        for (const key of Object.keys(sentLogTs)) {
          if (remainingLogs[key] && remainingLogs[key].updated_at === sentLogTs[key]) {
            delete remainingLogs[key];
          }
        }

        const remainingHr = { ...state.hrOutbox };
        if (hrBatch.length > 0 && typeof provider.pushHr === "function") {
          for (const key of Object.keys(sentHrTs)) {
            if (remainingHr[key] && remainingHr[key].updated_at === sentHrTs[key]) {
              delete remainingHr[key];
            }
          }
        }

        const pendingLeft = totalPendingCount(remainingLogs, remainingHr);
        setState({
          outbox: remainingLogs,
          hrOutbox: remainingHr,
          lastSyncedAt: lastServerTime || nowFn().toISOString(),
          syncState: pendingLeft > 0 ? "pending" : "synced",
          syncError: "",
        });
        return { ok: true, synced: logSynced, hrSynced };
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
