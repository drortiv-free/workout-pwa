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

export const GOOGLE_HEALTH_SCOPES = Object.freeze([
  "https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly",
  "https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly",
]);

const GYM_EXERCISE_TYPES = new Set([
  "WORKOUT",
  "STRENGTH_TRAINING",
  "WEIGHTS",
  "WEIGHTLIFTING",
  "CROSSFIT",
  "HIIT",
  "FUNCTIONAL_STRENGTH_TRAINING",
  "HIGH_INTENSITY_INTERVAL_TRAINING",
  "CIRCUIT_TRAINING",
  "CORE_TRAINING",
  "AEROBICS",
  "BOOTCAMP",
  "CALISTHENICS",
]);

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
    // Leave 60s safety buffer before expiry
    if (Number(parsed.expiresAt || 0) <= nowMs + 60_000) {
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
  const ttlMs = Math.max(60, Number(expiresInSec || 3600)) * 1000;
  try {
    store.setItem(
      TOKEN_STORAGE_KEY,
      JSON.stringify({
        accessToken: String(accessToken),
        expiresAt: nowMs + ttlMs,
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
 * "users/123/dataTypes/exercise/dataPoints/9051233790930589880" -> "gh:9051233790930589880"
 */
export function extractGoogleHealthWorkoutId(dp) {
  const rawName = String((dp && dp.name) || "").trim();
  if (rawName) {
    const parts = rawName.split("/");
    const tail = parts[parts.length - 1];
    if (tail) return `gh:${tail}`;
  }
  const ex = (dp && dp.exercise) || {};
  const iv = ex.interval || {};
  return `gh:${iv.startTime || "unknown"}`;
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

async function apiGetJson(url, token, fetchImpl, storage) {
  const res = await fetchImpl(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (res.status === 401 || res.status === 403) {
    clearCachedToken(storage);
    let detail = "";
    try {
      const errBody = await res.json();
      detail = (errBody && errBody.error && errBody.error.message) || "";
    } catch {
      // ignore
    }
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
    throw new Error(`Google Health API error (${res.status})${detail ? `: ${detail}` : ""}`);
  }

  return res.json();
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
    const days = config.lookbackDays !== undefined && config.lookbackDays !== "" ? Number(config.lookbackDays) : 14;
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
    if (expectedState && returnedState !== expectedState) {
      return {
        ok: false,
        handled: true,
        error: "OAuth state mismatch. Please tap Sync HR again.",
      };
    }

    const expiresIn = Number(hashParams.get("expires_in") || 3600);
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

    const startDay = String(startDateIso || "").trim() || defaultStartDateIso(Number(config.lookbackDays || 14));
    const endDay = String(endDateIso || "").trim();

    // 1. Fetch exercises via civil_start_time filter (paginated)
    const exFilterParts = [`exercise.interval.civil_start_time >= "${startDay}T00:00:00"`];
    if (endDay) {
      exFilterParts.push(`exercise.interval.civil_start_time < "${nextCalendarDay(endDay)}T00:00:00"`);
    }
    const exFilter = encodeURIComponent(exFilterParts.join(" AND "));

    const rawExercises = [];
    let exPageToken = null;
    for (let page = 0; page < 4; page++) {
      let url = `${API_BASE}/exercise/dataPoints?pageSize=25&filter=${exFilter}`;
      if (exPageToken) url += `&pageToken=${encodeURIComponent(exPageToken)}`;
      const data = await apiGetJson(url, token, fetchImpl, storage);
      if (Array.isArray(data.dataPoints)) {
        rawExercises.push(...data.dataPoints);
      }
      exPageToken = data.nextPageToken || null;
      if (!exPageToken) break;
    }

    // Filter to gym workouts unless user requested all types (e.g. WALKING)
    const filteredExercises = rawExercises.filter((dp) => {
      const ex = (dp && dp.exercise) || {};
      const type = String(ex.exerciseType || "WORKOUT").toUpperCase();
      return includeAllTypes || GYM_EXERCISE_TYPES.has(type);
    });

    // Sort newest first so latest workouts are processed cleanly
    filteredExercises.sort((a, b) => {
      const sa = String((a && a.exercise && a.exercise.interval && a.exercise.interval.startTime) || "");
      const sb = String((b && b.exercise && b.exercise.interval && b.exercise.interval.startTime) || "");
      return sa.localeCompare(sb);
    });

    const sessions = [];
    for (const dp of filteredExercises) {
      const ex = dp.exercise || {};
      const iv = ex.interval || {};
      if (!iv.startTime || !iv.endTime) continue;

      const hrFilter = encodeURIComponent(
        `heart_rate.sample_time.physical_time >= "${iv.startTime}" AND heart_rate.sample_time.physical_time < "${addOneSecondIso(iv.endTime)}"`
      );
      const rawPoints = [];
      let hrPageToken = null;
      for (let pg = 0; pg < 5; pg++) {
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

      const ms = ex.metricsSummary || {};
      const session = normalizeHeartRateSession(
        {
          hr_workout_id: extractGoogleHealthWorkoutId(dp),
          source: "google-health-v4",
          activity_type: ex.exerciseType || "WORKOUT",
          display_name: ex.displayName || "Workout",
          start_iso: iv.startTime,
          end_iso: iv.endTime,
          utc_offset_sec: parseUtcOffsetSeconds(iv.startUtcOffset),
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

    return sessions;
  },
};

function defaultStartDateIso(daysBack) {
  const d = new Date(Date.now() - Math.max(1, daysBack) * 24 * 3600 * 1000);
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
