import test from "node:test";
import assert from "node:assert/strict";

import {
  assertValidHrAdapter,
  computeHrRecovery1m,
  deriveLocalDateIso,
  HR_SCHEMA_VERSION,
  normalizeHeartRateSession,
  parseUtcOffsetSeconds,
  resolveHrZones,
} from "../docs/src/hr/hr-interface.js";
import { getHrAdapter, listHrAdapters, registerHrAdapter } from "../docs/src/hr/hr-registry.js";
import {
  buildGoogleHealthAuthUrl,
  extractGoogleHealthWorkoutId,
  GOOGLE_HEALTH_SCOPES,
  googleHealthV4Adapter,
} from "../docs/src/hr/google-health-v4.js";

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test("hr-registry registers google-health-v4 and validates custom adapters", () => {
  const gh = getHrAdapter("google-health-v4");
  assert.ok(gh, "google-health-v4 should be pre-registered");
  assert.ok(listHrAdapters().some((a) => a.id === "google-health-v4"));

  assert.throws(() => assertValidHrAdapter({ id: "broken" }), /missing non-empty string field/i);

  const custom = {
    id: "test-mock-hr",
    label: "Test Mock HR",
    description: "Synthetic test adapter",
    configFields: [],
    validateConfig: () => ({ ok: true }),
    hasValidSession: () => true,
    beginAuth: () => {},
    completeAuthFromUrl: () => ({ ok: false, handled: false }),
    clearSession: () => {},
    fetchWorkouts: async () => [],
  };
  registerHrAdapter(custom);
  assert.equal(getHrAdapter("test-mock-hr").label, "Test Mock HR");
});

test("deriveLocalDateIso respects UTC offset across midnight boundaries", () => {
  assert.equal(parseUtcOffsetSeconds("7200s"), 7200);
  assert.equal(parseUtcOffsetSeconds("-18000s"), -18000);
  assert.equal(parseUtcOffsetSeconds("+02:00"), 7200);

  // 2026-12-09 22:30Z + 2h = 2026-12-10 00:30 local -> must be 2026-12-10!
  assert.equal(deriveLocalDateIso("2026-12-09T22:30:00Z", 7200), "2026-12-10");
  // Early morning 04:43Z + 2h = 06:43 local
  assert.equal(deriveLocalDateIso("2026-12-06T04:43:29Z", 7200), "2026-12-06");
});

test("normalizeHeartRateSession sorts reverse-chronological ~5s points, bins to 15s, and computes recovery & zones", () => {
  const startMs = Date.parse("2026-12-10T13:35:00Z");
  // Build 3 minutes of reverse-chronological 5-second points:
  // min 0..1: 120 bpm, min 1..2: 160 bpm (peak), min 2..3: drops to 130 bpm (1m HRR = 30 bpm)
  const rawSamples = [];
  for (let sec = 0; sec < 180; sec += 5) {
    const bpm = sec < 60 ? 120 : sec < 120 ? 160 : 130;
    rawSamples.push({
      time_iso: new Date(startMs + sec * 1000).toISOString(),
      bpm,
    });
  }
  rawSamples.reverse(); // Mirror Google Health API reverse-chronological order

  const zones = resolveHrZones({ hr_max: 176 });
  assert.equal(zones.hr_max, 176);

  const session = normalizeHeartRateSession(
    {
      hr_workout_id: "gh:999",
      source: "google-health-v4",
      activity_type: "WORKOUT",
      display_name: "Workout",
      start_iso: "2026-12-10T13:35:00Z",
      end_iso: "2026-12-10T13:38:00Z",
      utc_offset_sec: 7200,
      active_kcal: 85,
      raw_samples: rawSamples,
    },
    zones
  );

  assert.equal(session.schema_version, HR_SCHEMA_VERSION);
  assert.equal(session.date_iso, "2026-12-10");
  assert.equal(session.sample_step_sec, 15);
  assert.equal(session.hr_samples.length, 12); // 180s / 15s
  assert.equal(session.hr_samples[0], 120);
  assert.equal(session.hr_samples[5], 160);
  assert.equal(session.hr_samples[10], 130);
  assert.equal(session.min_hr, 120);
  assert.equal(session.max_hr, 160);
  assert.equal(session.hr_recovery_1m, 30);
  assert.equal(session.zones_sec.z5, 60); // 160 >= 90% of 176 (158)
  assert.equal(computeHrRecovery1m([120, 125]), null); // too short

  // Peak mid-metcon (170), finish 1 min later at 165, then recover to 135 over next 60s -> HRR-1m = 30 bpm
  const rampCurve = [
    150, 155, 170, 170, // mid-metcon peak
    166, 166, 165, 165, // final working minute
    152, 144, 138, 135, 135, // post-metcon recovery
  ];
  const hrr = computeHrRecovery1m(rampCurve, 15);
  assert.ok(hrr >= 26 && hrr <= 32, `Expected post-metcon HRR ~30 bpm, got ${hrr}`);
});

test("google-health-v4 OAuth URL uses health-only scopes without prompt=consent and completes callback cleanly", () => {
  const url = buildGoogleHealthAuthUrl({
    clientId: "example-client.apps.googleusercontent.com",
    redirectUri: "https://example.github.io/app/",
    state: "nonce-abc",
  });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("response_type"), "token");
  assert.equal(parsed.searchParams.get("prompt"), null);
  assert.equal(parsed.searchParams.get("scope"), GOOGLE_HEALTH_SCOPES.join(" "));
  assert.equal(parsed.searchParams.get("state"), "nonce-abc");

  const storage = makeMemoryStorage();
  const mismatch = googleHealthV4Adapter.completeAuthFromUrl(
    "https://example.github.io/app/#access_token=tok123&expires_in=3600&state=wrong",
    "nonce-abc",
    { storage }
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.handled, true);

  const ok = googleHealthV4Adapter.completeAuthFromUrl(
    "https://example.github.io/app/#access_token=tok123&expires_in=3600&state=nonce-abc",
    "nonce-abc",
    { storage, nowMs: 1_000_000 }
  );
  assert.equal(ok.ok, true);
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage, nowMs: 1_100_000 }), true);
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage, nowMs: 5_000_000 }), false);
});

test("google-health-v4 fetches paginated exercises & reverse-sorted HR points, filtering WALKING by default", async () => {
  const storage = makeMemoryStorage();
  googleHealthV4Adapter.completeAuthFromUrl(
    "https://example.github.io/app/#access_token=live_tok&expires_in=3600&state=st1",
    "st1",
    { storage }
  );

  const requestedUrls = [];
  const mockFetch = async (url, opts) => {
    requestedUrls.push({ url, auth: opts.headers.Authorization });
    if (url.includes("/exercise/dataPoints")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          dataPoints: [
            {
              name: "users/1/dataTypes/exercise/dataPoints/walk1",
              exercise: {
                interval: {
                  startTime: "2026-12-09T09:00:00Z",
                  startUtcOffset: "7200s",
                  endTime: "2026-12-09T10:00:00Z",
                },
                exerciseType: "WALKING",
                displayName: "Walk",
                metricsSummary: { caloriesKcal: 180 },
              },
            },
            {
              name: "users/1/dataTypes/exercise/dataPoints/gym1",
              exercise: {
                interval: {
                  startTime: "2026-12-10T13:35:00Z",
                  startUtcOffset: "7200s",
                  endTime: "2026-12-10T13:37:00Z",
                },
                exerciseType: "WORKOUT",
                displayName: "Workout",
                metricsSummary: { caloriesKcal: 412, averageHeartRateBeatsPerMinute: "115" },
              },
            },
          ],
        }),
      };
    }
    if (url.includes("/heart-rate/dataPoints") && !url.includes("pageToken=p2")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          dataPoints: [
            { heartRate: { sampleTime: { physicalTime: "2026-12-10T13:36:55Z" }, beatsPerMinute: "140" } },
            { heartRate: { sampleTime: { physicalTime: "2026-12-10T13:36:30Z" }, beatsPerMinute: "136" } },
          ],
          nextPageToken: "p2",
        }),
      };
    }
    if (url.includes("pageToken=p2")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          dataPoints: [
            { heartRate: { sampleTime: { physicalTime: "2026-12-10T13:35:30Z" }, beatsPerMinute: "104" } },
            { heartRate: { sampleTime: { physicalTime: "2026-12-10T13:35:05Z" }, beatsPerMinute: "100" } },
          ],
        }),
      };
    }
    throw new Error("Unexpected URL " + url);
  };

  const cfg = { clientId: "demo-123.apps.googleusercontent.com", lookbackDays: 14 };
  const workouts = await googleHealthV4Adapter.fetchWorkouts(
    cfg,
    { startDateIso: "2026-12-01", includeAllTypes: false, hrZones: { hr_max: 176 }, storage },
    mockFetch
  );

  assert.equal(workouts.length, 1); // WALKING filtered out
  assert.equal(workouts[0].hr_workout_id, "gh:gym1");
  assert.equal(workouts[0].date_iso, "2026-12-10");
  assert.equal(workouts[0].min_hr, 100);
  assert.equal(workouts[0].max_hr, 140);
  assert.equal(workouts[0].hr_samples[0], 100); // Sorted chronologically!
  assert.equal(workouts[0].hr_samples[workouts[0].hr_samples.length - 1], 140);
  assert.ok(requestedUrls.some((r) => r.url.includes("civil_start_time")));
  assert.ok(requestedUrls.some((r) => r.url.includes("pageToken=p2")));
});

test("google-health-v4 clears cached token on HTTP 401/403 auth error", async () => {
  const storage = makeMemoryStorage();
  googleHealthV4Adapter.completeAuthFromUrl(
    "https://example.github.io/app/#access_token=bad_tok&expires_in=3600&state=s",
    "s",
    { storage }
  );
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage }), true);

  const mock401 = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ error: { message: "Invalid Credentials" } }),
  });

  await assert.rejects(
    () =>
      googleHealthV4Adapter.fetchWorkouts(
        { clientId: "demo-123.apps.googleusercontent.com" },
        { startDateIso: "2026-12-01", storage },
        mock401
      ),
    /expired/i
  );
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage }), false);
});

test("resolveHrZones preserves custom pcts on double resolution and guards non-monotonic bounds", () => {
  const custom = resolveHrZones({ hr_max: 180, z1_max: 0.55, z2_max: 0.65, z3_max: 0.75, z4_max: 0.85 });
  assert.deepEqual(custom.bounds, { z1_max: 99, z2_max: 117, z3_max: 135, z4_max: 153 });

  const reResolved = resolveHrZones(custom);
  assert.deepEqual(reResolved.bounds, custom.bounds);
  assert.deepEqual(reResolved.pcts, custom.pcts);

  // Non-monotonic pcts fall back cleanly to defaults
  const invalid = resolveHrZones({ hr_max: 180, z1_max: 0.85, z2_max: 0.65 });
  assert.deepEqual(invalid.bounds, { z1_max: 108, z2_max: 126, z3_max: 144, z4_max: 162 });
});

test("computeHrRecovery1m handles terminal peaks, single-bin PPG spikes, and non-recovering curves", () => {
  // Peak in final 45s with earlier warm-up bump -> must return null (not 25 from early bump)
  const terminalPeak = [100, 100, 125, 125, 100, 100, 100, 100, 100, 100, 100, 100, 175, 175, 175];
  assert.equal(computeHrRecovery1m(terminalPeak, 15), null);

  // Single-bin PPG spike flanked by nulls -> ignored; measures real 150 -> 125 recovery instead
  const ppgSpike = [100, 100, null, 185, null, 100, 100, 100, 100, 100, 150, 150, 150, 150, 125, 125, 125, 125];
  assert.equal(computeHrRecovery1m(ppgSpike, 15), 25);

  // Monotonically rising or flat curves -> null (never 0 / "-0 bpm")
  assert.equal(computeHrRecovery1m([110, 115, 120, 125, 130, 135, 140, 145, 150, 155, 160, 165], 15), null);
  assert.equal(computeHrRecovery1m(Array(12).fill(135), 15), null);
});

test("normalizeHeartRateSession clamps endMs boundary, filters out-of-window points, scales gap interpolation, and preserves dismissed/segments_cleared", () => {
  // Exact endMs sample is retained in final bin, while out-of-window samples are excluded
  const bounded = normalizeHeartRateSession({
    hr_workout_id: "t-bound",
    start_iso: "2026-12-10T10:00:00Z",
    end_iso: "2026-12-10T10:01:00Z",
    raw_samples: [
      { time_iso: "2026-12-10T09:55:00Z", bpm: 55 },
      { time_iso: "2026-12-10T10:00:00Z", bpm: 100 },
      { time_iso: "2026-12-10T10:01:00Z", bpm: 180 },
      { time_iso: "2026-12-10T10:05:00Z", bpm: 215 },
    ],
  });
  assert.equal(bounded.min_hr, 100);
  assert.equal(bounded.max_hr, 180);
  assert.equal(bounded.hr_samples[0], 100);
  assert.equal(bounded.hr_samples[3], 180);

  // Symmetric endpoint weighting at 1s cadence: [100, 160, 160] -> 140
  const sym = normalizeHeartRateSession({
    hr_workout_id: "t-sym",
    start_iso: "2026-12-10T10:00:00Z",
    end_iso: "2026-12-10T10:00:10Z",
    raw_samples: [
      { time_iso: "2026-12-10T10:00:00Z", bpm: 100 },
      { time_iso: "2026-12-10T10:00:01Z", bpm: 160 },
      { time_iso: "2026-12-10T10:00:02Z", bpm: 160 },
    ],
  });
  assert.equal(sym.avg_hr, 140);

  // Gap interpolation scales by stepSec: 90s gap at 30s step stays null (not interpolated)
  const step30 = normalizeHeartRateSession({
    hr_workout_id: "t-30s",
    start_iso: "2026-12-10T10:00:00Z",
    end_iso: "2026-12-10T10:03:00Z",
    sample_step_sec: 30,
    raw_samples: [
      { time_iso: "2026-12-10T10:00:05Z", bpm: 100 },
      { time_iso: "2026-12-10T10:02:10Z", bpm: 160 },
    ],
  });
  assert.deepEqual(step30.hr_samples, [100, null, null, null, 160, null]);

  // Pre-binned hr_samples filters out-of-range BPMs, preserves dismissed & segments_cleared, extracts embedded ISO offset
  const preBinned = normalizeHeartRateSession({
    hr_workout_id: "t-pre",
    start_iso: "2026-12-10T01:30:00+02:00",
    end_iso: "2026-12-10T01:31:00+02:00",
    hr_samples: [10, 120, 300, 140],
    link_status: "dismissed",
    linked_week: 2,
    linked_day_key: "thursday",
    segments_cleared: true,
  });
  assert.equal(preBinned.date_iso, "2026-12-10");
  assert.deepEqual(preBinned.hr_samples, [null, 120, null, 140]);
  assert.equal(preBinned.link_status, "dismissed");
  assert.equal(preBinned.linked_week, null);
  assert.equal(preBinned.linked_day_key, "");
  assert.equal(preBinned.segments_cleared, true);
});

test("hr-registry trims adapter.id on registration", () => {
  const padded = {
    id: "  trimmed-mock-hr  ",
    label: "Trimmed Mock",
    description: "Trim test",
    configFields: [],
    validateConfig: () => ({ ok: true }),
    hasValidSession: () => true,
    beginAuth: () => {},
    completeAuthFromUrl: () => ({ ok: false, handled: false }),
    clearSession: () => {},
    fetchWorkouts: async () => [],
  };
  registerHrAdapter(padded);
  assert.equal(getHrAdapter("trimmed-mock-hr").label, "Trimmed Mock");
});

test("google-health-v4 validates state/scope/expires_in before caching token and accepts lookbackDays: null", () => {
  assert.equal(
    googleHealthV4Adapter.validateConfig({ clientId: "demo.apps.googleusercontent.com", lookbackDays: null }).ok,
    true
  );

  const storage = makeMemoryStorage();
  // Isolated sheet (expectedState=null) rejects weak state and NEVER caches token
  const badIsolated = googleHealthV4Adapter.completeAuthFromUrl(
    "https://example.github.io/app/#access_token=evil_tok&expires_in=3600&state=ghv4:short",
    null,
    { storage }
  );
  assert.equal(badIsolated.ok, false);
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage }), false);

  // Valid 24-hex state passes isolated-sheet check
  const validState = "ghv4:0123456789abcdef01234567";
  // Partial granular consent scope is rejected without caching
  const partialScope = googleHealthV4Adapter.completeAuthFromUrl(
    `https://example.github.io/app/#access_token=part_tok&expires_in=3600&state=${validState}&scope=${encodeURIComponent(GOOGLE_HEALTH_SCOPES[0])}`,
    null,
    { storage }
  );
  assert.equal(partialScope.ok, false);
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage }), false);

  // expires_in=0 is rejected without caching
  const zeroExp = googleHealthV4Adapter.completeAuthFromUrl(
    `https://example.github.io/app/#access_token=zero_tok&expires_in=0&state=${validState}`,
    null,
    { storage }
  );
  assert.equal(zeroExp.ok, false);
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage }), false);

  // Full scopes + expires_in=60 is valid immediately at nowMs
  const ok60 = googleHealthV4Adapter.completeAuthFromUrl(
    `https://example.github.io/app/#access_token=ok_tok&expires_in=60&state=${validState}&scope=${encodeURIComponent(GOOGLE_HEALTH_SCOPES.join(" "))}`,
    null,
    { storage, nowMs: 1_000_000 }
  );
  assert.equal(ok60.ok, true);
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage, nowMs: 1_000_000 }), true);
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage, nowMs: 1_050_000 }), false);
});

test("extractGoogleHealthWorkoutId handles trailing slashes, distinct dataSources, and start/end fallback", () => {
  assert.equal(
    extractGoogleHealthWorkoutId({ name: "users/1/dataTypes/exercise/dataPoints/999/" }),
    "gh:999"
  );
  const idA = extractGoogleHealthWorkoutId({ name: "users/1/dataSources/apple/dataPoints/42" });
  const idB = extractGoogleHealthWorkoutId({ name: "users/1/dataSources/fitbit/dataPoints/42" });
  assert.notEqual(idA, idB);
  assert.equal(
    extractGoogleHealthWorkoutId({
      exercise: { interval: { startTime: "2026-12-10T10:00:00Z", endTime: "2026-12-10T11:00:00Z" } },
    }),
    "gh:2026-12-10T10:00:00Z_2026-12-10T11:00:00Z"
  );
});

test("google-health-v4 sorts newest-first, includes cardio types, retries 429, keeps partial workouts, paginates >5 HR pages, and preserves token on 403 quota", async () => {
  const storage = makeMemoryStorage();
  googleHealthV4Adapter.completeAuthFromUrl(
    "https://example.github.io/app/#access_token=tok_live&expires_in=3600&state=s1",
    "s1",
    { storage }
  );

  let exCalls = 0;
  let hrFailCalls = 0;
  const mockFetch = async (url) => {
    if (url.includes("/exercise/dataPoints")) {
      exCalls += 1;
      if (exCalls === 1) {
        return { ok: false, status: 429, headers: new Map([["Retry-After", "0"]]), json: async () => ({ error: { message: "Too Many Requests" } }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          dataPoints: [
            {
              name: "users/1/dataTypes/exercise/dataPoints/older_row",
              exercise: {
                interval: { startTime: "2026-12-09T08:00:00Z", startUtcOffset: "0s", endTime: "2026-12-09T08:30:00Z" },
                exerciseType: "ROWING",
                displayName: "Row",
              },
            },
            {
              name: "users/1/dataTypes/exercise/dataPoints/broken_mid",
              exercise: {
                interval: { startTime: "2026-12-10T08:00:00Z", startUtcOffset: "0s", endTime: "2026-12-10T08:30:00Z" },
                exerciseType: "RUNNING",
                displayName: "Run",
              },
            },
            {
              name: "users/1/dataTypes/exercise/dataPoints/newest_wod",
              exercise: {
                interval: { startTime: "2026-12-11T10:00:00Z", startUtcOffset: "0s", endTime: "2026-12-11T10:07:00Z" },
                exerciseType: "WORKOUT",
                displayName: "WOD",
              },
            },
          ],
        }),
      };
    }
    // Fail middle workout with 500 -> should still keep partial results!
    if (url.includes("2026-12-10T08%3A00%3A00Z")) {
      hrFailCalls += 1;
      return { ok: false, status: 500, json: async () => ({ error: { message: "Transient failure" } }) };
    }
    // Paginate 7 pages of HR for newest_wod (beyond old 5-page cap!)
    if (url.includes("2026-12-11T10%3A00%3A00Z")) {
      const m = url.match(/pageToken=p(\d+)/);
      const pg = m ? Number(m[1]) : 1;
      const secOffset = (7 - pg) * 60;
      const ts = new Date(Date.parse("2026-12-11T10:00:05Z") + secOffset * 1000).toISOString();
      return {
        ok: true,
        status: 200,
        json: async () => ({
          dataPoints: [{ heartRate: { sampleTime: { physicalTime: ts }, beatsPerMinute: String(110 + (7 - pg) * 5) } }],
          ...(pg < 7 ? { nextPageToken: `p${pg + 1}` } : {}),
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        dataPoints: [{ heartRate: { sampleTime: { physicalTime: "2026-12-09T08:10:00Z" }, beatsPerMinute: "135" } }],
      }),
    };
  };

  const sessions = await googleHealthV4Adapter.fetchWorkouts(
    { clientId: "demo-123.apps.googleusercontent.com" },
    { startDateIso: "2026-12-01", storage },
    mockFetch
  );
  assert.equal(exCalls, 2); // Retried 429 once
  assert.equal(hrFailCalls, 1);
  assert.equal(sessions.length, 2); // Partial results preserved (newest_wod + older_row)
  assert.equal(sessions[0].hr_workout_id, "gh:newest_wod"); // Newest-first order!
  assert.equal(sessions[1].hr_workout_id, "gh:older_row"); // ROWING included by default!
  assert.equal(sessions[0].hr_samples[0], 110); // Page 7 (earliest minute) was fetched!

  // 403 quota error must NOT evict cached OAuth token
  const mock403Quota = async () => ({
    ok: false,
    status: 403,
    json: async () => ({ error: { message: "Quota exceeded", errors: [{ reason: "rateLimitExceeded" }] } }),
  });
  await assert.rejects(
    () =>
      googleHealthV4Adapter.fetchWorkouts(
        { clientId: "demo-123.apps.googleusercontent.com" },
        { startDateIso: "2026-12-01", storage },
        mock403Quota
      ),
    /rate limit/i
  );
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage }), true);
});
