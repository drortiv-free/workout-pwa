# Workout PWA — Offline-First Mobile Viewer & Logger

A zero-dependency, offline-first Progressive Web App (PWA) for viewing today's workout and logging results comfortably on iOS and Android.

- **Zero personal data in the repo:** Hosted statically on GitHub Pages with generic branding. All workouts, benchmarks, and logs stay strictly in your own private backend.
- **Method- and schedule-agnostic:** Driven entirely by a canonical `PlanBundle v1.0` JSON schema supporting Olympic weightlifting waves, strength, bodybuilding supersets/circuits, CrossFit EMOMs/AMRAPs/For Time, arbitrary weekday mappings or sequential splits, custom Express/Alternate-Mode toggles, per-day quick tags, optional HR zones, and configurable check-in metrics.
- **Pluggable Backend Interface (`SyncProvider`):** The PWA UI, offline outbox, and timer talk exclusively to `docs/src/providers/`. First production adapter: **"Bring Your Own Google Sheet" (`google-sheets-gas`)** via Google Apps Script.

---

## Quick Setup — Connect Your Own Google Sheet (BYOS, ~5 min)

### 1. Prepare Your Google Sheet
- **If using an automated coach sync script:** Run your sheet sync script (`sync_gsheet.py`) — it automatically creates the hidden `AppPlan` tab, the 19-column `AppLogs` tab, and the hidden 22-column `AppHeartRate` tab alongside your visual tracker tabs.
- **If starting from scratch (or sharing with a friend):**
  1. Create a new blank Google Sheet and open **Extensions → Apps Script**.
  2. Paste [`gas/Code.gs`](gas/Code.gs) and save.
  3. Because the Apps Script editor's **Run** button cannot pass arguments to `initStarterSheets(...)`, temporarily add this 3-line wrapper at the bottom of `Code.gs`, paste [`templates/starter-plan.json`](templates/starter-plan.json) inside `STARTER_JSON`, run `seedStarterSheet` once, and then delete the wrapper:
     ```javascript
     function seedStarterSheet() {
       const STARTER_JSON = /* paste full contents of templates/starter-plan.json here */;
       return initStarterSheets(STARTER_JSON);
     }
     ```

### 2. Deploy the Apps Script Bridge (`gas/Code.gs`)
1. In your Google Sheet, open **Extensions → Apps Script**.
2. Replace `Code.gs` with the full contents of [`gas/Code.gs`](gas/Code.gs) and click **Save**.
3. Set your personal PIN (never hardcode it in `Code.gs`; use 8+ characters for stronger security):
   - Open **Project Settings** (gear icon) → **Script Properties** → **Add script property**:
     - **Property:** `APP_PIN`
     - **Value:** your secret PIN (at least 4 characters; 8+ recommended)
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
   - *Security note:* Your Quick-Pair Link embeds your Web App URL and `APP_PIN` inside the `#pair=` URL fragment. Treat it as private — never share it with other people or commit it to a repository.

---

## Optional Heart Rate Progress & Auto-Metcon Sync (Google Health API v4)

The PWA supports an optional, pluggable Heart Rate acquisition layer (`docs/src/hr/`) that stays hidden until configured. The first built-in adapter (`google-health-v4`) pulls post-workout Apple Watch / Fitbit sessions directly over browser CORS at $0 cost and stores compact 15-second curves + auto-detected Metcon segments in a hidden `AppHeartRate` tab in your Google Sheet.

### Setup (~3 min, zero secrets in repo)
1. **Update existing Google Sheets (if upgrading an older deployment):**
   - Paste the latest [`gas/Code.gs`](gas/Code.gs) into **Extensions → Apps Script** and publish a **New version** under **Deploy → Manage deployments → Edit**.
   - If using an automated coach sync script, re-run `sync_gsheet.py` so `AppPlan` includes `meta.hr_zones` and the hidden `AppHeartRate` tab is initialized (otherwise `Code.gs` auto-creates `AppHeartRate` on first HR sync).
2. **Link Apple Watch → Google Health (iPhone):** Open the **Google Health** iOS app → **Connections → Apps and services → Apple Health** → allow **Workouts** and **Heart Rate**.
3. **Create a personal Google Cloud Web OAuth Client:**
   - Enable **Google Health API** (`health.googleapis.com`) in your Google Cloud project.
   - Configure **Google Auth Platform** (*External*, **Testing** mode, add your Gmail under **Test users**, add scopes `googlehealth.activity_and_fitness.readonly` and `googlehealth.health_metrics_and_measurements.readonly`).
   - Create a **Web application** OAuth Client ID and add your GitHub Pages origin (`https://<username>.github.io`) to **Authorized JavaScript origins** and your exact PWA URL (`https://<username>.github.io/<repo>/`) to **Authorized redirect URIs**.
4. **Configure in PWA Settings:** Open **⚙ Settings → ♥ Heart Rate Sync**, paste your Web OAuth Client ID, and tap **Save HR Source**.
5. **Using both Chrome on iOS and Home Screen icon:** Tap **Copy Quick-Pair Link** after saving your HR source and open it once in each context (and once in Safari if you want to trigger **Sync HR** directly from the Home Screen icon). Both contexts automatically stay in sync via `AppLogs` and `AppHeartRate` on Refresh and resume.

### Adding Another HR Acquisition Adapter Later
1. Implement `HrAcquisitionAdapter` in `docs/src/hr/<your-source>.js` (`id`, `label`, `description`, `configFields`, `validateConfig`, `hasValidSession`, `beginAuth`, `completeAuthFromUrl`, `clearSession`, `fetchWorkouts`).
2. Register it in `docs/src/hr/hr-registry.js` and add the new file to `PRECACHE_ASSETS` in `docs/sw.js`.
3. Storage (`AppHeartRate`), day matching, SVG charting, and automatic Metcon segment detection work unchanged.

---

## Sharing With Another Athlete

Because the static app has zero personal data, sharing takes 2 minutes:
1. Send them your GitHub Pages URL and a link to [`gas/Code.gs`](gas/Code.gs) + [`templates/starter-plan.json`](templates/starter-plan.json).
2. They paste `Code.gs` into **their own** Google Sheet, set **their own** `APP_PIN`, deploy their own Web App URL, and pair the exact same hosted PWA.
3. Zero data is ever shared between users.

---

## Adding Another Backend Later (Supabase, Firebase, REST API)

1. Implement the `SyncProvider` contract in `docs/src/providers/<your-backend>.js` (`id`, `label`, `description`, `configFields`, `validateConfig`, `parsePairPayload`, `pull`, `push`, and optional `pushHr`).
2. Register it in `docs/src/providers/provider-registry.js` and add the new file to `PRECACHE_ASSETS` in `docs/sw.js`.
3. Zero changes are needed in UI, logging, timer, or offline sync code.

---

## Local Development, Testing & Git Hooks

This repository uses zero runtime or dev dependencies (`docs/` remains 100% static HTML/CSS/ESM) and runs on **Node.js 20+**.

### Enable Permanent Pre-Commit & Pre-Push Hooks (One-Time Setup)

```powershell
# Configure git to use the versioned .githooks/ directory
npm run setup:hooks
# (Equivalent raw command: git config core.hooksPath .githooks)
```

- **`pre-commit` (<3s fast gate):** Blocks private/ignored paths (`openspec/`, `.agents/`, `.env*`), validates ESM (`docs/src/`, `tests/`, `scripts/`), classic scripts (`docs/sw.js`, `gas/Code.gs`), and JSON syntax, runs the Zero-PII & secret guard (`tests/test_zero_pii.mjs`), verifies bidirectional `docs/` ↔ `docs/sw.js` precache sync, and verifies `docs/starter-plan.json` ↔ `templates/starter-plan.json` schema & parity.
- **`pre-push` (full gate):** Runs all pre-commit checks plus the complete PWA & Apps Script unit test suite (`tests/test_*.mjs`), plus strict OpenSpec validation and companion Python coaching unit tests when present on your machine (automatically skipped on machines without them).

### Commands

```powershell
# Run all PWA & Apps Script unit tests (works on PowerShell, Git Bash, macOS, Linux)
npm test

# Run individual verification gates manually
npm run check:pre-commit
npm run check:pre-push
npm run check:pii
npm run check:precache

# Optional escape hatches when needed:
#   SKIP_COACH_TESTS=1 git push    (skip local companion Python tests)
#   git commit --no-verify         (bypass hooks in emergencies)

# Serve the static PWA locally for mobile viewport testing
py -m http.server 8080 --directory docs
```
