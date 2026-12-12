/**
 * Backend-agnostic SyncProvider contract and canonical PlanBundle v1.0 helpers.
 * Any future backend (Supabase, Firebase, SQLite/REST, etc.) implements this interface
 * so the UI, logging, timer, and offline queue require zero changes.
 */

export const PLAN_SCHEMA_VERSION = "1.0";

export const DEFAULT_META = Object.freeze({
  app_title: "Workout PWA",
  cycle_label: "",
  active_week: 1,
  available_weeks: [],
  unit: "kg",
  effort_label: "RPE",
  alt_mode: null,
  hr_zones: null,
  checkin_schema: {
    statuses: ["done", "partial", "express", "skipped", "swapped"],
    metrics: [],
    feeling: { key: "feeling", label: "Feeling", min: 1, max: 5 },
    notes_placeholder: "Session notes, highlights, or adjustments...",
  },
});

/**
 * Validate that an object conforms to the SyncProvider interface.
 */
export function assertValidProvider(provider) {
  const requiredStrings = ["id", "label", "description"];
  for (const key of requiredStrings) {
    if (!provider || typeof provider[key] !== "string" || !provider[key].trim()) {
      throw new Error(`SyncProvider missing non-empty string field '${key}'.`);
    }
  }
  if (!Array.isArray(provider.configFields)) {
    throw new Error(`SyncProvider '${provider.id}' must define configFields array.`);
  }
  const requiredFns = ["validateConfig", "parsePairPayload", "pull", "push"];
  for (const fn of requiredFns) {
    if (typeof provider[fn] !== "function") {
      throw new Error(`SyncProvider '${provider.id}' missing method '${fn}()'.`);
    }
  }
  return provider;
}

/**
 * Validate and normalize a canonical PlanBundle v1.0 payload from any provider.
 */
export function normalizePlanBundle(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("PlanBundle must be an object.");
  }
  const version = String(raw.schema_version || (raw.meta && raw.meta.schema_version) || "");
  if (version !== PLAN_SCHEMA_VERSION) {
    throw new Error(`Unsupported PlanBundle schema_version '${version}' (expected '${PLAN_SCHEMA_VERSION}').`);
  }
  if (!Array.isArray(raw.weeks)) {
    throw new Error("PlanBundle must include a weeks array.");
  }

  const rawMeta = raw.meta && typeof raw.meta === "object" ? raw.meta : {};
  const rawCheckin = rawMeta.checkin_schema && typeof rawMeta.checkin_schema === "object" ? rawMeta.checkin_schema : {};
  const weeks = raw.weeks.slice().sort((a, b) => Number(a.week) - Number(b.week));
  const availableWeeks = weeks.map((w) => Number(w.week));
  const defaultActiveWeek = availableWeeks.length ? Math.max(...availableWeeks) : 1;

  return {
    schema_version: PLAN_SCHEMA_VERSION,
    generated_at: String(raw.generated_at || ""),
    meta: {
      app_title: String(rawMeta.app_title || DEFAULT_META.app_title),
      cycle_label: String(rawMeta.cycle_label || ""),
      active_week: Number(rawMeta.active_week || defaultActiveWeek),
      available_weeks: availableWeeks,
      unit: String(rawMeta.unit || DEFAULT_META.unit),
      effort_label: String(rawMeta.effort_label || DEFAULT_META.effort_label),
      alt_mode: rawMeta.alt_mode && rawMeta.alt_mode.enabled ? { ...rawMeta.alt_mode } : null,
      hr_zones:
        rawMeta.hr_zones && typeof rawMeta.hr_zones === "object"
          ? { ...rawMeta.hr_zones }
          : null,
      checkin_schema: {
        statuses:
          Array.isArray(rawCheckin.statuses) && rawCheckin.statuses.length
            ? rawCheckin.statuses.map(String)
            : DEFAULT_META.checkin_schema.statuses,
        metrics: Array.isArray(rawCheckin.metrics) ? rawCheckin.metrics : [],
        feeling: rawCheckin.feeling === null ? null : rawCheckin.feeling || DEFAULT_META.checkin_schema.feeling,
        notes_placeholder: String(rawCheckin.notes_placeholder || DEFAULT_META.checkin_schema.notes_placeholder),
      },
    },
    benchmarks: Array.isArray(raw.benchmarks) ? raw.benchmarks : [],
    weeks,
  };
}

/**
 * Encode { providerId, config, hrProviderId?, hrConfig? } into a compact #pair=<base64url> fragment.
 */
export function encodePairFragment(providerId, config, hrBundle = null) {
  const payload = { providerId, config };
  if (hrBundle && typeof hrBundle === "object" && hrBundle.hrProviderId && hrBundle.hrConfig) {
    payload.hrProviderId = String(hrBundle.hrProviderId);
    payload.hrConfig = hrBundle.hrConfig;
  }
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `#pair=${b64}`;
}

/**
 * Decode a #pair=<base64url> hash string back into { providerId, config, hrProviderId?, hrConfig? } or null.
 */
export function decodePairFragment(hashStr) {
  const s = String(hashStr || "").trim();
  const match = s.match(/^#?pair=([A-Za-z0-9_-]+)$/);
  if (!match) return null;
  try {
    let b64 = match[1].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4 !== 0) b64 += "=";
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed.providerId !== "string" || !parsed.config || typeof parsed.config !== "object") {
      return null;
    }
    const out = { providerId: parsed.providerId, config: parsed.config };
    if (typeof parsed.hrProviderId === "string" && parsed.hrConfig && typeof parsed.hrConfig === "object") {
      out.hrProviderId = parsed.hrProviderId;
      out.hrConfig = parsed.hrConfig;
    }
    return out;
  } catch {
    return null;
  }
}
