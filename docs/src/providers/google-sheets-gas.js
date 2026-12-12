import { normalizePlanBundle } from "./provider-interface.js";

/**
 * First production SyncProvider implementation:
 * "Bring Your Own Google Sheet" via Google Apps Script JSON Web App (gas/Code.gs).
 *
 * Uses POST with Content-Type: text/plain;charset=utf-8 and redirect: "follow"
 * so iOS Safari and Chrome on iOS skip CORS preflight OPTIONS and never put PINs in URLs.
 */
export const googleSheetsGasProvider = {
  id: "google-sheets-gas",
  label: "Google Sheets (Apps Script)",
  description: "Connect your own Google Sheet using the PIN-protected Apps Script Web App URL.",
  configFields: [
    {
      key: "scriptUrl",
      label: "Apps Script Web App URL",
      type: "url",
      placeholder: "https://script.google.com/macros/s/.../exec",
      required: true,
      autocomplete: "off",
    },
    {
      key: "pin",
      label: "Personal PIN",
      type: "password",
      placeholder: "Enter your APP_PIN",
      required: true,
      secret: true,
      autocomplete: "current-password",
    },
  ],

  validateConfig(config) {
    if (!config || typeof config !== "object") {
      return { ok: false, error: "Missing configuration." };
    }
    const url = String(config.scriptUrl || "").trim();
    const pin = String(config.pin || "").trim();
    if (!url) {
      return { ok: false, error: "Please enter your Apps Script Web App URL." };
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, error: "Web App URL must be a valid https:// URL." };
    }
    if (parsed.protocol !== "https:") {
      return { ok: false, error: "Web App URL must use https://." };
    }
    if (pin.length < 4) {
      return { ok: false, error: "PIN must be at least 4 characters." };
    }
    return { ok: true };
  },

  parsePairPayload(obj) {
    if (!obj || typeof obj !== "object") return null;
    const scriptUrl = String(obj.scriptUrl || "").trim();
    const pin = String(obj.pin || "").trim();
    const check = this.validateConfig({ scriptUrl, pin });
    return check.ok ? { scriptUrl, pin } : null;
  },

  async pull(config, fetchImpl = globalThis.fetch) {
    const check = this.validateConfig(config);
    if (!check.ok) throw new Error(check.error);

    const data = await postGas_(
      config.scriptUrl.trim(),
      { pin: config.pin.trim(), action: "pull" },
      fetchImpl
    );

    return {
      bundle: normalizePlanBundle(data.bundle),
      logs: Array.isArray(data.logs) ? data.logs : [],
      hrSessions: Array.isArray(data.hrSessions) ? data.hrSessions : [],
      serverTime: String(data.serverTime || new Date().toISOString()),
    };
  },

  async push(config, records, fetchImpl = globalThis.fetch) {
    const check = this.validateConfig(config);
    if (!check.ok) throw new Error(check.error);

    const data = await postGas_(
      config.scriptUrl.trim(),
      {
        pin: config.pin.trim(),
        action: "push",
        records: Array.isArray(records) ? records : [],
      },
      fetchImpl
    );

    return {
      ok: true,
      synced: Number(data.synced || 0),
      skippedStale: Number(data.skipped_stale || 0),
      warnings: Array.isArray(data.warnings) ? data.warnings : [],
      serverTime: String(data.serverTime || new Date().toISOString()),
    };
  },

  async pushHr(config, sessions, fetchImpl = globalThis.fetch) {
    const check = this.validateConfig(config);
    if (!check.ok) throw new Error(check.error);

    const data = await postGas_(
      config.scriptUrl.trim(),
      {
        pin: config.pin.trim(),
        action: "push_hr",
        sessions: Array.isArray(sessions) ? sessions : [],
      },
      fetchImpl
    );

    return {
      ok: true,
      synced: Number(data.synced || 0),
      skippedStale: Number(data.skipped_stale || 0),
      warnings: Array.isArray(data.warnings) ? data.warnings : [],
      serverTime: String(data.serverTime || new Date().toISOString()),
    };
  },
};

async function postGas_(scriptUrl, payload, fetchImpl) {
  const res = await fetchImpl(scriptUrl, {
    method: "POST",
    headers: {
      "Content-Type": "text/plain;charset=utf-8",
    },
    body: JSON.stringify(payload),
    redirect: "follow",
  });

  const rawText = await res.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(
      "Apps Script returned non-JSON response. Verify Web App access is set to 'Anyone' and URL ends in /exec."
    );
  }

  if (!data || data.ok !== true) {
    const code = data && data.error ? data.error : "request_failed";
    if (code === "unauthorized") {
      throw new Error("Invalid PIN. Check your APP_PIN and try again.");
    }
    if (code === "pin_not_configured") {
      throw new Error("APP_PIN is not configured in Apps Script Project Settings -> Script Properties.");
    }
    throw new Error((data && data.message) || `Backend error: ${code}`);
  }
  return data;
}
