/**
 * Google Health API v4 direct browser-CORS HrAcquisitionAdapter.
 *
 * Verified behavior (https://health.googleapis.com/v4/):
 * - Supports direct browser CORS fetch with a clean health-only OAuth 2.0 access token.
 * - Rejects mixed tokens containing non-health scopes (so we request ONLY the 2 readonly
 *   googlehealth scopes).
 * - exercise/dataPoints filters via `exercise.interval.civil_start_time >= "YYYY-MM-DDT00:00:00"`.
 * - heart-rate/dataPoints filters via `heart_rate.sample_time.physical_time >= "<start>"
 *   AND heart_rate.sample_time.physical_time < "<end+1s>"` and returns samples newest-first.
 * - Uses same-tab OAuth 2.0 implicit token redirect (`response_type=token`, no client secret,
 *   no `prompt=consent`) so it works cleanly on iOS Chrome and avoids GIS popup failures on
 *   iOS Home Screen standalone PWAs while staying in GCP Testing mode with zero 7-day token rot.
 */

import {
  DEFAULT_SAMPLE_STEP_SEC,
  normalizeHeartRateSession,
  parseUtcOffsetSeconds,
} from "./hr-interface.js";

const API_BASE = "https://health.googleapis.com/v4/users/me/dataTypes";
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_STORAGE_KEY = "workout_pwa_gh_token_v1";
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const OAUTH_STATE_RE = /^ghv4:[0-9a-f]{24}$/;
const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
const MAX_EXERCISE_PAGES = 20;
const MAX_HR_PAGES = 50;

export const GOOGLE_HEALTH_SCOPES = Object.freeze([
  "https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly",
  "https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly",
]);

const PASSIVE_EXERCISE_TYPES = new Set(["WALKING"]);

function getSessionStore(storage) {
  if (storage) return storage;
  try {
    return globalThis.sessionStorage || null;
  } catch {
    return null;
  }
}

function readCachedToken(storage, nowMs = Date.now()) {
  const store = getSessionStore(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(TOKEN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.accessToken !== "string" || !parsed.accessToken) return null;
    const bufferMs = Number.isFinite(Number(parsed.bufferMs)) ? Math.max(0, Number(parsed.bufferMs)) : 60_000;
    if (Number(parsed.expiresAt || 0) <= nowMs + bufferMs) {
      store.removeItem(TOKEN_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeCachedToken(storage, accessToken, expiresInSec = 3600, nowMs = Date.now()) {
  const store = getSessionStore(storage);
  if (!store) return;
  const sec = Number(expiresInSec);
  if (!Number.isFinite(sec) || sec <= 0) return;
  const ttlMs = Math.round(sec) * 1000;
  const bufferMs = Math.min(60_000, Math.floor(ttlMs / 4));
  try {
    store.setItem(
      TOKEN_STORAGE_KEY,
      JSON.stringify({
        accessToken: String(accessToken),
        expiresAt: nowMs + ttlMs,
        bufferMs,
      })
    );
  } catch {
    // Ignore storage quota errors in restricted WebViews
  }
}

export function clearCachedToken(storage) {
  const store = getSessionStore(storage);
  if (!store) return;
  try {
    store.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

/**
 * Build Google OAuth 2.0 authorization URL (clean health-only scopes, NO prompt=consent).
 */
export function buildGoogleHealthAuthUrl({ clientId, redirectUri, state, loginHint = "" }) {
  const params = new URLSearchParams({
    client_id: String(clientId || "").trim(),
    redirect_uri: String(redirectUri || "").trim(),
    response_type: "token",
    scope: GOOGLE_HEALTH_SCOPES.join(" "),
    state: String(state || "").trim(),
    include_granted_scopes: "false",
  });
  if (loginHint && String(loginHint).trim()) {
    params.set("login_hint", String(loginHint).trim());
  }
  return `${AUTH_ENDPOINT}?${params.toString()}`;
}

/**
 * Extract stable short ID from Google Health resource name:
 * "users/123/dataTypes/exercise/dataPoints/1000000000000000001" -> "gh:1000000000000000001"
 */
export function extractGoogleHealthWorkoutId(dp) {
  const rawName = String((dp && dp.name) || "").trim();
  if (rawName) {
    const parts = rawName.split("/").filter(Boolean);
    const tail = parts[parts.length - 1];
    if (tail) {
      const dsIdx = parts.indexOf("dataSources");
      const ds = dsIdx >= 0 && dsIdx + 1 < parts.length - 1 ? parts[dsIdx + 1] : "";
      return ds ? `gh:${ds}:${tail}` : `gh:${tail}`;
    }
  }
  const ex = (dp && dp.exercise) || {};
  const iv = ex.interval || {};
  if (iv.startTime) {
    return iv.endTime ? `gh:${iv.startTime}_${iv.endTime}` : `gh:${iv.startTime}`;
  }
  return "gh:unknown";
}

/**
 * Extract BPM and physical timestamp from a Google Health heart-rate dataPoint.
 */
function parseHeartRatePoint(dp) {
  if (!dp || typeof dp !== "object") return null;
  const hr = dp.heartRate && typeof dp.heartRate === "object" ? dp.heartRate : dp;
  const st = hr.sampleTime && typeof hr.sampleTime === "object" ? hr.sampleTime : {};
  const timeIso = typeof st.physicalTime === "string" ? st.physicalTime : typeof hr.sampleTime === "string" ? hr.sampleTime : "";
  const bpm = Number(hr.beatsPerMinute);
  if (!timeIso || !Number.isFinite(bpm)) return null;
  return { time_iso: timeIso, bpm };
}

function addOneSecondIso(isoStr) {
  const ms = Date.parse(String(isoStr || ""));
  if (!Number.isFinite(ms)) return String(isoStr || "");
  return new Date(ms + 1000).toISOString();
}

function isQuotaOrRateLimitError(errBody, detail) {
  const reason =
    (errBody &&
      errBody.error &&
      Array.isArray(errBody.error.errors) &&
      errBody.error.errors[0] &&
      errBody.error.errors[0].reason) ||
    "";
  const statusStr = (errBody && errBody.error && errBody.error.status) || "";
  return /rate.?limit|quota|too.?many|resource_exhausted/i.test(`${reason} ${statusStr} ${detail || ""}`);
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function apiGetJson(url, token, fetchImpl, storage, { timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, retryDelayMs = 250 } = {}) {
  const maxAttempts = 2; // Initial request + 1 retry on 429 / 503
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    let res;
    try {
      const opts = {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
        },
      };
      if (controller) opts.signal = controller.signal;
      res = await fetchImpl(url, opts);
    } catch (fetchErr) {
      if (fetchErr && fetchErr.name === "AbortError") {
        throw new Error("Google Health request timed out. Please try again.");
      }
      throw fetchErr;
    } finally {
      if (timer) clearTimeout(timer);
    }

    if ((res.status === 429 || res.status === 503) && attempt < maxAttempts) {
      let waitMs = retryDelayMs;
      const retryAfter = res.headers && typeof res.headers.get === "function" ? res.headers.get("Retry-After") : null;
      const retryAfterSec = retryAfter !== null && retryAfter !== "" ? Number(retryAfter) : NaN;
      if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
        waitMs = Math.min(3000, Math.round(retryAfterSec * 1000));
      }
      await sleepMs(waitMs);
      continue;
    }

    if (res.status === 401 || res.status === 403) {
      let errBody = null;
      let detail = "";
      try {
        errBody = await res.json();
        detail = (errBody && errBody.error && errBody.error.message) || "";
      } catch {
        // ignore
      }
      if (res.status === 403 && isQuotaOrRateLimitError(errBody, detail)) {
        const err = new Error(`Google Health rate limit exceeded (403)${detail ? `: ${detail}` : ""}`);
        err.status = 403;
        throw err;
      }
      clearCachedToken(storage);
      const err = new Error(
        res.status === 401
          ? "Google Health session expired. Tap Sync HR to sign in again."
          : `Google Health access denied (${res.status})${detail ? `: ${detail}` : ""}`
      );
      err.status = res.status;
      err.authError = true;
      throw err;
    }

    if (!res.ok) {
      let detail = "";
      try {
        const errBody = await res.json();
        detail = (errBody && errBody.error && errBody.error.message) || "";
      } catch {
        // ignore
      }
      const err = new Error(`Google Health API error (${res.status})${detail ? `: ${detail}` : ""}`);
      err.status = res.status;
      throw err;
    }

    return res.json();
  }
}

export const googleHealthV4Adapter = {
  id: "google-health-v4",
  label: "Google Health (Apple Health / Fitbit)",
  description:
    "Direct browser sync from Google Health API v4 (Apple Watch via Google Health iOS app). Requires your own Google Cloud Web OAuth Client ID.",
  configFields: [
    {
      key: "clientId",
      label: "Google OAuth Web Client ID",
      type: "text",
      placeholder: "<your-client-id>.apps.googleusercontent.com",
      required: true,
      autocomplete: "off",
    },
    {
      key: "lookbackDays",
      label: "Sync Window (days)",
      type: "number",
      placeholder: "14",
      required: false,
      autocomplete: "off",
    },
  ],

  validateConfig(config) {
    if (!config || typeof config !== "object") {
      return { ok: false, error: "Missing Google Health configuration." };
    }
    const clientId = String(config.clientId || "").trim();
    if (!clientId) {
      return { ok: false, error: "Please enter your Google OAuth Web Client ID." };
    }
    if (!/^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/i.test(clientId)) {
      return {
        ok: false,
        error: "Client ID should end with .apps.googleusercontent.com.",
      };
    }
    const days =
      config.lookbackDays !== undefined && config.lookbackDays !== null && config.lookbackDays !== ""
        ? Number(config.lookbackDays)
        : 14;
    if (!Number.isFinite(days) || days < 1 || days > 60) {
      return { ok: false, error: "Sync window must be between 1 and 60 days." };
    }
    return { ok: true };
  },

  hasValidSession(_config, { storage, nowMs } = {}) {
    return Boolean(readCachedToken(storage, nowMs));
  },

  beginAuth(config, { returnUrl, state, navigate } = {}) {
    const check = this.validateConfig(config);
    if (!check.ok) throw new Error(check.error);
    const cleanReturn = String(returnUrl || "").split("#")[0].split("?")[0];
    const url = buildGoogleHealthAuthUrl({
      clientId: config.clientId,
      redirectUri: cleanReturn,
      state,
    });
    if (typeof navigate === "function") {
      navigate(url);
    } else if (globalThis.location && typeof globalThis.location.assign === "function") {
      globalThis.location.assign(url);
    }
    return url;
  },

  completeAuthFromUrl(urlString, expectedState = null, { storage, nowMs = Date.now() } = {}) {
    const s = String(urlString || "");
    const hashIdx = s.indexOf("#");
    const hashPart = hashIdx >= 0 ? s.slice(hashIdx + 1) : "";
    const queryIdx = s.indexOf("?");
    const queryPart =
      queryIdx >= 0 ? s.slice(queryIdx + 1, hashIdx >= 0 ? hashIdx : undefined) : "";

    const hashParams = new URLSearchParams(hashPart);
    const queryParams = new URLSearchParams(queryPart);

    const errCode = hashParams.get("error") || queryParams.get("error");
    if (errCode) {
      const desc = hashParams.get("error_description") || queryParams.get("error_description") || "";
      return {
        ok: false,
        handled: true,
        error: errCode === "access_denied" ? "Google Health sign-in was cancelled." : `${errCode}${desc ? `: ${desc}` : ""}`,
      };
    }

    const accessToken = hashParams.get("access_token");
    if (!accessToken) {
      return { ok: false, handled: false };
    }

    const returnedState = hashParams.get("state") || "";
    const stateValid = expectedState
      ? returnedState === expectedState
      : OAUTH_STATE_RE.test(returnedState);
    if (!stateValid) {
      clearCachedToken(storage);
      return {
        ok: false,
        handled: true,
        error: "OAuth state mismatch. Please tap Sync HR again.",
      };
    }

    const rawScope = hashParams.get("scope");
    if (rawScope !== null && rawScope.trim() !== "") {
      const granted = new Set(rawScope.trim().split(/\s+/));
      const missingScope = GOOGLE_HEALTH_SCOPES.some((sc) => !granted.has(sc));
      if (missingScope) {
        clearCachedToken(storage);
        return {
          ok: false,
          handled: true,
          error:
            "Missing required Google Health permissions. Please allow both Activity & Fitness and Health Metrics, then tap Sync HR again.",
        };
      }
    }

    const rawExpires = hashParams.get("expires_in");
    const parsedExpires = rawExpires !== null && rawExpires !== "" ? Number(rawExpires) : 3600;
    if (!Number.isFinite(parsedExpires) || parsedExpires <= 0) {
      clearCachedToken(storage);
      return {
        ok: false,
        handled: true,
        error: "Google Health returned an expired access token. Please tap Sync HR again.",
      };
    }

    const expiresIn = Math.round(parsedExpires);
    writeCachedToken(storage, accessToken, expiresIn, nowMs);
    return {
      ok: true,
      handled: true,
      token: accessToken,
      expiresIn,
      state: returnedState,
    };
  },

  clearSession({ storage } = {}) {
    clearCachedToken(storage);
  },

  async fetchWorkouts(
    config,
    { startDateIso, endDateIso, includeAllTypes = false, hrZones = null, accessToken = null, storage = null } = {},
    fetchImpl = globalThis.fetch
  ) {
    const check = this.validateConfig(config);
    if (!check.ok) throw new Error(check.error);

    const cached = accessToken ? { accessToken } : readCachedToken(storage);
    if (!cached || !cached.accessToken) {
      const err = new Error("Google Health authorization required.");
      err.authRequired = true;
      throw err;
    }
    const token = cached.accessToken;

    const rawStart = String(startDateIso || "").trim();
    const startDay = ISO_DATE_RE.test(rawStart)
      ? rawStart
      : defaultStartDateIso(Number(config.lookbackDays || 14));
    const rawEnd = String(endDateIso || "").trim();
    const endDay = ISO_DATE_RE.test(rawEnd) ? rawEnd : "";

    // 1. Fetch exercises via civil_start_time filter (paginated)
    const exFilterParts = [`exercise.interval.civil_start_time >= "${startDay}T00:00:00"`];
    if (endDay) {
      exFilterParts.push(`exercise.interval.civil_start_time < "${nextCalendarDay(endDay)}T00:00:00"`);
    }
    const exFilter = encodeURIComponent(exFilterParts.join(" AND "));

    const rawExercises = [];
    let exPageToken = null;
    for (let page = 0; page < MAX_EXERCISE_PAGES; page++) {
      let url = `${API_BASE}/exercise/dataPoints?pageSize=50&filter=${exFilter}`;
      if (exPageToken) url += `&pageToken=${encodeURIComponent(exPageToken)}`;
      const data = await apiGetJson(url, token, fetchImpl, storage);
      if (Array.isArray(data.dataPoints)) {
        rawExercises.push(...data.dataPoints);
      }
      exPageToken = data.nextPageToken || null;
      if (!exPageToken) break;
    }

    // Exclude passive WALKING sessions by default unless user requested all types
    const filteredExercises = rawExercises.filter((dp) => {
      const ex = (dp && dp.exercise) || {};
      const type = String(ex.exerciseType || "WORKOUT").toUpperCase();
      return includeAllTypes || !PASSIVE_EXERCISE_TYPES.has(type);
    });

    // Sort newest first so latest workouts are processed and auto-matched first
    filteredExercises.sort((a, b) => {
      const rawA = String((a && a.exercise && a.exercise.interval && a.exercise.interval.startTime) || "");
      const rawB = String((b && b.exercise && b.exercise.interval && b.exercise.interval.startTime) || "");
      const ta = Date.parse(rawA);
      const tb = Date.parse(rawB);
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
        return tb - ta;
      }
      return rawB.localeCompare(rawA);
    });

    const sessions = [];
    let firstWorkoutErr = null;
    for (const dp of filteredExercises) {
      const ex = dp.exercise || {};
      const iv = ex.interval || {};
      if (!iv.startTime || !iv.endTime) continue;

      const hrFilter = encodeURIComponent(
        `heart_rate.sample_time.physical_time >= "${iv.startTime}" AND heart_rate.sample_time.physical_time < "${addOneSecondIso(iv.endTime)}"`
      );
      const rawPoints = [];
      let hrPageToken = null;
      try {
        for (let pg = 0; pg < MAX_HR_PAGES; pg++) {
          let hrUrl = `${API_BASE}/heart-rate/dataPoints?pageSize=2000&filter=${hrFilter}`;
          if (hrPageToken) hrUrl += `&pageToken=${encodeURIComponent(hrPageToken)}`;
          const hrData = await apiGetJson(hrUrl, token, fetchImpl, storage);
          for (const p of Array.isArray(hrData.dataPoints) ? hrData.dataPoints : []) {
            const parsed = parseHeartRatePoint(p);
            if (parsed) rawPoints.push(parsed);
          }
          hrPageToken = hrData.nextPageToken || null;
          if (!hrPageToken) break;
        }
      } catch (err) {
        if (err && err.authError) throw err;
        if (!firstWorkoutErr) firstWorkoutErr = err;
        continue;
      }

      const ms = ex.metricsSummary || {};
      const session = normalizeHeartRateSession(
        {
          hr_workout_id: extractGoogleHealthWorkoutId(dp),
          source: "google-health-v4",
          activity_type: ex.exerciseType || "WORKOUT",
          display_name: ex.displayName || "Workout",
          start_iso: iv.startTime,
          end_iso: iv.endTime,
          utc_offset_sec: parseUtcOffsetSeconds(iv.startUtcOffset ?? iv.endUtcOffset),
          active_kcal: ms.caloriesKcal,
          summary_avg_hr: ms.averageHeartRateBeatsPerMinute,
          sample_step_sec: DEFAULT_SAMPLE_STEP_SEC,
          raw_samples: rawPoints,
          updated_at: new Date().toISOString(),
        },
        hrZones
      );
      sessions.push(session);
    }

    if (sessions.length === 0 && firstWorkoutErr) {
      throw firstWorkoutErr;
    }

    return sessions;
  },
};

function defaultStartDateIso(daysBack, now = new Date()) {
  const d = new Date(now.getTime());
  d.setDate(d.getDate() - Math.max(1, Math.round(Number(daysBack) || 14)));
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function nextCalendarDay(dateIso) {
  const m = String(dateIso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateIso;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1));
  return dt.toISOString().slice(0, 10);
}
