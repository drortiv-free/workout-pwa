# Workout PWA — Offline-First Mobile Viewer & Logger

A zero-dependency, offline-first Progressive Web App (PWA) for viewing today's workout and logging results comfortably on iOS and Android.

- **Zero personal data in the repo:** Hosted statically on GitHub Pages with generic branding. All workouts, benchmarks, and logs stay strictly in your own private backend.
- **Method- and schedule-agnostic:** Driven entirely by a canonical `PlanBundle v1.0` JSON schema supporting Olympic weightlifting waves, strength, bodybuilding supersets/circuits, CrossFit EMOMs/AMRAPs/For Time, arbitrary weekday mappings or sequential splits, custom Express/Alternate-Mode toggles, per-day quick tags, and configurable check-in metrics.
- **Pluggable Backend Interface (`SyncProvider`):** The PWA UI, offline outbox, and timer talk exclusively to `docs/src/providers/`. First production adapter: **"Bring Your Own Google Sheet" (`google-sheets-gas`)** via Google Apps Script.

---

## Quick Setup — Connect Your Own Google Sheet (BYOS, ~5 min)

### 1. Prepare Your Google Sheet
- **If using an automated coach sync script:** Run your sheet sync script (`sync_gsheet.py`) — it automatically creates the hidden `AppPlan` tab and 19-column `AppLogs` tab alongside your visual tracker tabs.
- **If starting from scratch (or sharing with a friend):** Create a new blank Google Sheet, open **Extensions → Apps Script**, paste [`gas/Code.gs`](gas/Code.gs), and run `initStarterSheets(...)` with the contents of [`templates/starter-plan.json`](templates/starter-plan.json) (or edit `AppPlan` with your own `PlanBundle v1.0` JSON).

### 2. Deploy the Apps Script Bridge (`gas/Code.gs`)
1. In your Google Sheet, open **Extensions → Apps Script**.
2. Replace `Code.gs` with the full contents of [`gas/Code.gs`](gas/Code.gs) and click **Save**.
3. Set your personal PIN (never hardcode it in `Code.gs`):
   - Open **Project Settings** (gear icon) → **Script Properties** → **Add script property**:
     - **Property:** `APP_PIN`
     - **Value:** your secret PIN (at least 4 characters)
   - *(Alternatively, run `setAppPin("your-pin")` once from the editor, then clear it.)*
4. Click **Deploy → New deployment** → select type **Web app**:
   - **Execute as:** `Me`
   - **Who has access:** `Anyone` *(required so iOS Chrome/Safari fetches aren't blocked by Google login redirects; every request is verified against your `APP_PIN`)*
5. Authorize when prompted and copy the **Web app URL** (ends with `/exec`).

> **Note when updating `Code.gs` later:** Always deploy a **New version** under **Deploy → Manage deployments → Edit**.

### 3. Host the Static PWA on GitHub Pages
1. Push this repository to a public GitHub repo (all files in `docs/` contain **zero PII or secrets**).
2. In your GitHub repo, open **Settings → Pages**:
   - **Source:** Deploy from a branch
   - **Branch:** `main`, folder `/docs` → **Save**.
3. Open your GitHub Pages URL (`https://<username>.github.io/<repo>/`) on your iPhone.

### 4. Pair on iPhone (iOS Chrome & Home Screen PWA)
1. Open the GitHub Pages URL on your iPhone.
2. Enter your **Web App URL** and **PIN** → tap **Connect** (or tap **Try Demo Workout** to preview offline first).
3. **Recommended for the best gym-floor experience:** Tap **Share → Add to Home Screen** (supported in Safari and iOS 16.4+ Chrome).
   - *iOS note:* iOS isolates `localStorage` between Chrome tabs and Home Screen icons. Use Settings → **Copy Quick-Pair Link** if you want to pair both in one tap; all synced logs automatically merge from your Google Sheet (`AppLogs`).

---

## Optional Heart Rate Progress & Auto-Metcon Sync (Google Health API v4)

The PWA supports an optional, pluggable Heart Rate acquisition layer (`docs/src/hr/`) that stays hidden until configured. The first built-in adapter (`google-health-v4`) pulls post-workout Apple Watch / Fitbit sessions directly over browser CORS at $0 cost and stores compact 15-second curves + auto-detected Metcon segments in a hidden `AppHeartRate` tab in your Google Sheet.

### Setup (~3 min, zero secrets in repo)
1. **Link Apple Watch → Google Health (iPhone):** Open the **Google Health** iOS app → **Connections → Apps and services → Apple Health** → allow **Workouts** and **Heart Rate**.
2. **Create a personal Google Cloud Web OAuth Client:**
   - Enable **Google Health API** (`health.googleapis.com`) in your Google Cloud project.
   - Configure **Google Auth Platform** (*External*, **Testing** mode, add your Gmail under **Test users**, add scopes `googlehealth.activity_and_fitness.readonly` and `googlehealth.health_metrics_and_measurements.readonly`).
   - Create a **Web application** OAuth Client ID and add your GitHub Pages origin (`https://<username>.github.io`) to **Authorized JavaScript origins** and your exact PWA URL (`https://<username>.github.io/<repo>/`) to **Authorized redirect URIs**.
3. **Configure in PWA Settings:** Open **⚙ Settings → ♥ Heart Rate Sync**, paste your Web OAuth Client ID, and tap **Save HR Source**.
4. **Using both Chrome on iOS and Home Screen icon:** Tap **Copy Quick-Pair Link** after saving your HR source and open it once in each context (and once in Safari if you want to trigger **Sync HR** directly from the Home Screen icon). Both contexts automatically stay in sync via `AppLogs` and `AppHeartRate` on Refresh and resume.

### Adding Another HR Acquisition Adapter Later
1. Implement `HrAcquisitionAdapter` in `docs/src/hr/<your-source>.js` (`id`, `label`, `description`, `configFields`, `validateConfig`, `hasValidSession`, `beginAuth`, `completeAuthFromUrl`, `clearSession`, `fetchWorkouts`).
2. Register it in `docs/src/hr/hr-registry.js`.
3. Storage (`AppHeartRate`), day matching, SVG charting, and automatic Metcon segment detection work unchanged.

---

## Sharing With Another Athlete

Because the static app has zero personal data, sharing takes 2 minutes:
1. Send them your GitHub Pages URL and a link to [`gas/Code.gs`](gas/Code.gs) + [`templates/starter-plan.json`](templates/starter-plan.json).
2. They paste `Code.gs` into **their own** Google Sheet, set **their own** `APP_PIN`, deploy their own Web App URL, and pair the exact same hosted PWA.
3. Zero data is ever shared between users.

---

## Adding Another Backend Later (Supabase, Firebase, REST API)

1. Implement the `SyncProvider` contract in `docs/src/providers/<your-backend>.js` (`id`, `label`, `configFields`, `validateConfig`, `parsePairPayload`, `pull`, `push`).
2. Register it in `docs/src/providers/provider-registry.js`.
3. Zero changes are needed in UI, logging, timer, or offline sync code.

---

## Local Development & Tests

```powershell
# Run all PWA & Apps Script unit tests (Node 20+)
node --test tests/*.mjs

# Serve the static PWA locally for mobile viewport testing
py -m http.server 8080 --directory docs
```
