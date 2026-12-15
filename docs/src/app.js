import { createStore } from "./store.js";
import { getDefaultProviderId, getProvider, listProviders } from "./providers/provider-registry.js";
import {
  classifyDisplayBullet,
  computeBenchmarkPercentages,
  computeDayKpi,
  formatExerciseDisplay,
  groupBlockItems,
  isDayCoreComplete,
  resolveDefaultDayKey,
  shouldShowAltToggle,
  shouldShowExpressToggle,
} from "./day-view.js";
import {
  appendQuickTag,
  blockLogKey,
  buildBlockLogRecord,
  buildCheckinLogRecord,
  buildExerciseLogRecord,
  checkinLogKey,
  computeReadinessBadge,
  displayLoadInputValue,
  exerciseLogKey,
  extractTargetFillValue,
  formatStoredLoad,
  parseLoadInputConfig,
} from "./logging.js";
import {
  createTimerEngine,
  deriveDayTimerPresets,
  playToneBurst,
  TIMER_PRESETS,
  unlockAudio,
} from "./timer.js";
import { getDefaultHrAdapterId, getHrAdapter, listHrAdapters } from "./hr/hr-registry.js";
import { applyManualMetconSegment, detectWorkoutSegments } from "./hr/hr-segments.js";
import { buildHrChartModel, getPrimaryMetconSegment, renderHrCard, renderHrPickerModalBody } from "./hr/hr-view.js";

const store = createStore();
const timer = createTimerEngine();

const THEME_STORAGE_KEY = "workout_pwa_theme_v1";
const HR_AUTH_PENDING_KEY = "workout_pwa_hr_auth_pending_v1";
const HR_AUTH_PENDING_TTL_MS = 10 * 60 * 1000;
const ISOLATED_OAUTH_STATE_RE = /^ghv4:[0-9a-f]{24}$/;
const MAX_CHECKIN_CHIPS = 20;
const FOREGROUND_REFRESH_COOLDOWN_MS = 30_000;

const SUN_SVG = `<svg class="theme-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`;
const MOON_SVG = `<svg class="theme-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;

// Ephemeral UI state (modal focus, expanded cues, wake lock)
const ui = {
  expandedCues: new Set(),
  showHiddenOptBlocks: false,
  notesTarget: null, // { kind: "exercise"|"checkin", ... }
  notesExpanded: false,
  timerInterval: null,
  lastTimerRound: null,
  lastTimerPhaseIndex: null,
  lastTimerFinished: false,
  dayTimerPresets: [],
  wakeLockEnabled: false,
  wakeLockSentinel: null,
  toastTimer: null,
  hrSyncBusy: false,
  hrAdjustOpen: false,
  hrAdjustDraft: null, // { sessionId, startMin, endMin, linkedBlockKey }
  hrChartCache: null, // { key, model }
  hrPickerShowAll: false,
  lastModalTrigger: null,
  lastForegroundRefreshAt: 0,
  swReg: null,
};

// Cached DOM refs
const el = {
  setupView: document.getElementById("setup-view"),
  mainView: document.getElementById("main-view"),
  setupForm: document.getElementById("setup-form"),
  providerSelect: document.getElementById("provider-select"),
  providerDesc: document.getElementById("provider-desc"),
  providerFields: document.getElementById("provider-fields"),
  setupError: document.getElementById("setup-error"),
  setupConnectBtn: document.getElementById("setup-connect-btn"),
  setupDemoBtn: document.getElementById("setup-demo-btn"),

  appTitle: document.getElementById("app-title"),
  weekSelect: document.getElementById("week-select"),
  syncPill: document.getElementById("sync-pill"),
  syncLabel: document.getElementById("sync-label"),
  btnBenchmarks: document.getElementById("btn-benchmarks"),
  btnTimerToggle: document.getElementById("btn-timer-toggle"),
  btnThemeToggle: document.getElementById("btn-theme-toggle"),
  btnSettings: document.getElementById("btn-settings"),
  dayPills: document.getElementById("day-pills"),
  dayKpi: document.getElementById("day-kpi"),
  toggleExpress: document.getElementById("toggle-express"),
  toggleAlt: document.getElementById("toggle-alt"),
  dayContent: document.getElementById("day-content"),

  timerDrawer: document.getElementById("timer-drawer"),
  timerWorkoutLabel: document.getElementById("timer-workout-label"),
  timerWorkoutWrap: document.getElementById("timer-workout-wrap"),
  timerWorkoutPresets: document.getElementById("timer-workout-presets"),
  timerPresets: document.getElementById("timer-presets"),
  timerContext: document.getElementById("timer-context"),
  timerPhasePill: document.getElementById("timer-phase-pill"),
  timerReadout: document.getElementById("timer-readout"),
  timerSub: document.getElementById("timer-sub"),
  timerStartBtn: document.getElementById("timer-start-btn"),
  timerResetBtn: document.getElementById("timer-reset-btn"),
  timerCloseBtn: document.getElementById("timer-close-btn"),
  timerWakelock: document.getElementById("timer-wakelock"),

  notesModal: document.getElementById("notes-modal"),
  notesSheet: document.getElementById("notes-modal-sheet"),
  notesTitle: document.getElementById("notes-modal-title"),
  notesSub: document.getElementById("notes-modal-sub"),
  notesQuickTags: document.getElementById("notes-quick-tags"),
  notesTextarea: document.getElementById("notes-textarea"),
  notesExpandBtn: document.getElementById("notes-expand-btn"),
  notesSaveBtn: document.getElementById("notes-save-btn"),
  notesCancelBtn: document.getElementById("notes-cancel-btn"),

  benchmarksModal: document.getElementById("benchmarks-modal"),
  benchmarksBody: document.getElementById("benchmarks-body"),
  benchCloseBtn: document.getElementById("bench-close-btn"),

  settingsModal: document.getElementById("settings-modal"),
  settingsProviderLabel: document.getElementById("settings-provider-label"),
  settingsLastSync: document.getElementById("settings-last-sync"),
  settingsOutboxCount: document.getElementById("settings-outbox-count"),
  settingsRefreshBtn: document.getElementById("settings-refresh-btn"),
  settingsReloadAppBtn: document.getElementById("settings-reload-app-btn"),
  settingsCopyPairBtn: document.getElementById("settings-copy-pair-btn"),
  settingsFeedback: document.getElementById("settings-feedback"),
  settingsDisconnectBtn: document.getElementById("settings-disconnect-btn"),
  settingsCloseBtn: document.getElementById("settings-close-btn"),

  hrAuthBanner: document.getElementById("hr-auth-banner"),
  hrAuthBannerText: document.getElementById("hr-auth-banner-text"),
  hrAuthBannerClose: document.getElementById("hr-auth-banner-close"),

  hrAdapterSelect: document.getElementById("hr-adapter-select"),
  hrAdapterFields: document.getElementById("hr-adapter-fields"),
  settingsHrDesc: document.getElementById("settings-hr-desc"),
  settingsHrSaveBtn: document.getElementById("settings-hr-save-btn"),
  settingsHrSyncBtn: document.getElementById("settings-hr-sync-btn"),
  settingsHrClearBtn: document.getElementById("settings-hr-clear-btn"),
  settingsHrFeedback: document.getElementById("settings-hr-feedback"),

  hrPickerModal: document.getElementById("hr-picker-modal"),
  hrPickerTitle: document.getElementById("hr-picker-title"),
  hrPickerSub: document.getElementById("hr-picker-sub"),
  hrPickerCloseBtn: document.getElementById("hr-picker-close-btn"),
  hrPickerAllTypes: document.getElementById("hr-picker-all-types"),
  hrPickerSyncBtn: document.getElementById("hr-picker-sync-btn"),
  hrPickerBody: document.getElementById("hr-picker-body"),

  updateBanner: document.getElementById("update-banner"),
  updateBannerBtn: document.getElementById("update-banner-btn"),

  toast: document.getElementById("toast"),
};

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showToast(msg, durationMs = 2400) {
  el.toast.textContent = msg;
  el.toast.classList.remove("hidden");
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => el.toast.classList.add("hidden"), durationMs);
}

function getPendingCount(state = store.getState()) {
  if (typeof store.getPendingCount === "function") {
    return store.getPendingCount();
  }
  return (
    Object.keys((state && state.outbox) || {}).length +
    Object.keys((state && state.hrOutbox) || {}).length
  );
}

function renderSyncPill(state) {
  const pendingCount = getPendingCount(state);
  el.syncPill.className = "sync-pill";
  if (state.providerId === "local-demo") {
    el.syncPill.classList.add("sync-synced");
    el.syncLabel.textContent = "Demo";
    el.syncPill.title = "Offline Demo mode";
  } else if (state.syncState === "saving") {
    el.syncPill.classList.add("sync-saving");
    el.syncLabel.textContent = "Saving…";
    el.syncPill.title = "Syncing with backend…";
  } else if (state.syncError || state.syncState === "error") {
    el.syncPill.classList.add("sync-error");
    el.syncLabel.textContent = "Sync Error";
    el.syncPill.title = state.syncError || "Sync error — tap to retry";
  } else if (pendingCount > 0) {
    el.syncPill.classList.add("sync-pending");
    el.syncLabel.textContent = `Pending (${pendingCount})`;
    el.syncPill.title = `${pendingCount} unsynced change${pendingCount === 1 ? "" : "s"} — tap to sync`;
  } else {
    el.syncPill.classList.add("sync-synced");
    el.syncLabel.textContent = "Synced";
    el.syncPill.title = "Tap to sync / refresh";
  }
}

function isModalOpen(modalEl) {
  return Boolean(modalEl && !modalEl.classList.contains("hidden"));
}

function isAnyModalOpen() {
  return [el.notesModal, el.benchmarksModal, el.settingsModal, el.hrPickerModal].some(isModalOpen);
}

function isTimerRunning() {
  try {
    return Boolean(timer.getSnapshot().running);
  } catch {
    return false;
  }
}

function rememberModalTrigger() {
  if (document.activeElement && document.activeElement !== document.body) {
    ui.lastModalTrigger = document.activeElement;
  }
}

function restoreModalTrigger() {
  const trigger = ui.lastModalTrigger;
  ui.lastModalTrigger = null;
  if (trigger && trigger.isConnected && typeof trigger.focus === "function") {
    try {
      trigger.focus({ preventScroll: true });
    } catch {
      // ignore focus errors
    }
  }
}

function closeModal(modalEl) {
  if (!modalEl || modalEl.classList.contains("hidden")) return;
  modalEl.classList.add("hidden");
  restoreModalTrigger();
}

function showUpdateReadyBanner() {
  if (el.updateBanner) {
    el.updateBanner.classList.remove("hidden");
  } else {
    showToast("Update ready — tap Check for Update in Settings to reload", 5000);
  }
}

/* ---------------- Theme (Dark / Light) ---------------- */

function getSavedTheme() {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

function applyTheme(theme) {
  const mode = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = mode;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // ignore
  }
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", mode === "light" ? "#f1f5f9" : "#0b1120");
  }
  if (el.btnThemeToggle) {
    // Crisp monochrome white Sun SVG in dark mode; monochrome Moon SVG in light mode
    el.btnThemeToggle.innerHTML = mode === "light" ? MOON_SVG : SUN_SVG;
    el.btnThemeToggle.setAttribute(
      "aria-label",
      mode === "light" ? "Switch to dark theme" : "Switch to light theme"
    );
  }
}

/* ---------------- Setup / Pairing ---------------- */

function renderSetupProviders(selectedId = getDefaultProviderId(), prefillConfig = {}) {
  const list = listProviders({ includeDemo: false });
  el.providerSelect.innerHTML = list
    .map((p) => `<option value="${esc(p.id)}" ${p.id === selectedId ? "selected" : ""}>${esc(p.label)}</option>`)
    .join("");
  renderProviderFields(el.providerSelect.value, prefillConfig);
}

function renderProviderFields(providerId, prefillConfig = {}) {
  const provider = getProvider(providerId);
  if (!provider) return;
  el.providerDesc.textContent = provider.description;
  el.providerFields.innerHTML = provider.configFields
    .map(
      (f) => `
      <label class="field-label" for="cfg-${esc(f.key)}">${esc(f.label)}</label>
      <input
        id="cfg-${esc(f.key)}"
        name="${esc(f.key)}"
        type="${esc(f.type || "text")}"
        class="input-control"
        placeholder="${esc(f.placeholder || "")}"
        value="${esc(prefillConfig[f.key] || "")}"
        autocomplete="${esc(f.autocomplete || "off")}"
        ${f.required ? "required" : ""}
      />`
    )
    .join("");
}

async function handlePairSubmit(ev) {
  ev.preventDefault();
  el.setupError.classList.add("hidden");
  const providerId = el.providerSelect.value;
  const provider = getProvider(providerId);
  if (!provider) return;

  const config = {};
  for (const f of provider.configFields) {
    const input = document.getElementById(`cfg-${f.key}`);
    config[f.key] = input ? input.value.trim() : "";
  }

  const check = provider.validateConfig(config);
  if (!check.ok) {
    el.setupError.textContent = check.error;
    el.setupError.classList.remove("hidden");
    return;
  }

  el.setupConnectBtn.disabled = true;
  el.setupConnectBtn.textContent = "Connecting...";
  try {
    await store.connect(providerId, config);
    showToast("Connected & plan synced!");
  } catch (err) {
    el.setupError.textContent = err && err.message ? err.message : String(err);
    el.setupError.classList.remove("hidden");
  } finally {
    el.setupConnectBtn.disabled = false;
    el.setupConnectBtn.textContent = "Connect & Sync Plan";
  }
}

async function handleTryDemo() {
  el.setupError.classList.add("hidden");
  el.setupDemoBtn.disabled = true;
  try {
    await store.connect("local-demo", {});
    showToast("Loaded offline demo workout");
  } catch (err) {
    el.setupError.textContent = err && err.message ? err.message : String(err);
    el.setupError.classList.remove("hidden");
  } finally {
    el.setupDemoBtn.disabled = false;
  }
}

/* ---------------- Main Render ---------------- */

function getActiveWeekObj(state) {
  if (!state.bundle || !state.bundle.weeks.length) return null;
  return (
    state.bundle.weeks.find((w) => Number(w.week) === Number(state.activeWeek)) ||
    state.bundle.weeks[state.bundle.weeks.length - 1]
  );
}

function render(state) {
  if (!state.bundle || !state.providerId) {
    el.setupView.classList.remove("hidden");
    el.mainView.classList.add("hidden");
    document.title = "Workout Coach PWA";
    return;
  }

  el.setupView.classList.add("hidden");
  el.mainView.classList.remove("hidden");

  const { bundle, logsByKey, expressMode, altMode } = state;
  const meta = bundle.meta;
  const weekObj = getActiveWeekObj(state);
  if (!weekObj) return;

  const activeDayKey = resolveDefaultDayKey(weekObj, logsByKey, state.dayOverride);
  const dayObj = weekObj.days.find((d) => d.day_key === activeDayKey) || weekObj.days[0];

  // Header & Title
  el.appTitle.textContent = meta.app_title;
  document.title = meta.app_title;

  // Week Selector (desc order so newest week is top; compact W1/W2 label prevents mobile wrap)
  const sortedWeeks = bundle.weeks.slice().sort((a, b) => Number(b.week) - Number(a.week));
  el.weekSelect.innerHTML = sortedWeeks
    .map(
      (w) =>
        `<option value="${esc(w.week)}" ${Number(w.week) === Number(weekObj.week) ? "selected" : ""}>W${esc(
          w.week
        )}</option>`
    )
    .join("");

  // Sync status pill (counts both workout log outbox and HR outbox)
  renderSyncPill(state);

  // Benchmarks button visibility
  el.btnBenchmarks.classList.toggle("hidden", !bundle.benchmarks || bundle.benchmarks.length === 0);

  // Day switcher pills
  el.dayPills.innerHTML = weekObj.days
    .map((d) => {
      const active = d.day_key === dayObj.day_key;
      const done = isDayCoreComplete(weekObj.week, d, logsByKey);
      return `<button type="button" class="day-pill ${active ? "active" : ""}" data-day-key="${esc(d.day_key)}"${
        active ? ' aria-current="page"' : ""
      }>
        ${done ? '<span class="day-dot" role="img" aria-label="Completed"></span>' : ""}
        <span>${esc(d.short_label || d.label)}</span>
      </button>`;
    })
    .join("");

  // Mode toggles & KPI
  const kpi = computeDayKpi(weekObj.week, dayObj, logsByKey, { expressMode });
  el.dayKpi.textContent = `${kpi.done}/${kpi.total} Done (${kpi.pct}%)`;

  const showExp = shouldShowExpressToggle(weekObj);
  el.toggleExpress.classList.toggle("hidden", !showExp);
  el.toggleExpress.setAttribute("aria-pressed", String(expressMode));

  const showAlt = shouldShowAltToggle(meta, weekObj);
  el.toggleAlt.classList.toggle("hidden", !showAlt);
  el.toggleAlt.textContent = (meta.alt_mode && meta.alt_mode.short_label) || "Alt Swap";
  el.toggleAlt.setAttribute("aria-pressed", String(altMode));

  // Render Active Day Content (never clobber an actively focused numeric input mid-keystroke)
  const typingInDayInput =
    document.activeElement &&
    el.dayContent.contains(document.activeElement) &&
    document.activeElement.matches("[data-log-field]");
  if (!typingInDayInput) {
    renderDayContent(state, weekObj, dayObj, meta, logsByKey, { expressMode, altMode });
  }
  renderSettingsMeta(state);
}

function renderDayContent(state, weekObj, dayObj, meta, logsByKey, { expressMode, altMode }) {
  const parts = [];

  // 1. Day Header Banner
  parts.push(`
    <section class="day-banner-card">
      <h2 class="day-banner-title">${esc(dayObj.banner || dayObj.label)}</h2>
      ${dayObj.cue ? `<p class="day-banner-cue">${esc(dayObj.cue)}</p>` : ""}
      ${expressMode && dayObj.express_tip ? `<div class="express-banner">⚡ ${esc(dayObj.express_tip)}</div>` : ""}
      ${
        altMode && meta.alt_mode && meta.alt_mode.banner
          ? `<div class="alert alert-amber">${esc(meta.alt_mode.banner)}</div>`
          : ""
      }
    </section>
  `);

  // 2. Workout Blocks + Coordinated Day Timer Presets
  const dayTimerPresets = deriveDayTimerPresets(dayObj);
  ui.dayTimerPresets = dayTimerPresets;
  const timerByBlockKey = new Map(dayTimerPresets.map((p) => [p.sourceBlockKey, p]));

  const hiddenOptBlocks = [];
  for (const blk of dayObj.blocks || []) {
    const isOpt = String(blk.tag || "CORE").toUpperCase() === "OPT";
    if (expressMode && isOpt && !ui.showHiddenOptBlocks) {
      hiddenOptBlocks.push(blk);
      continue;
    }
    const blockTimer = timerByBlockKey.get(String(blk.block_key || "")) || null;
    parts.push(renderBlockCard(weekObj, dayObj, blk, meta, logsByKey, { altMode, blockTimer }));
  }

  if (hiddenOptBlocks.length > 0) {
    parts.push(`
      <button type="button" class="opt-reveal-btn" data-action="reveal-opt">
        + Show ${hiddenOptBlocks.length} hidden [OPT] block${hiddenOptBlocks.length > 1 ? "s" : ""}
      </button>
    `);
  } else if (expressMode && ui.showHiddenOptBlocks) {
    parts.push(`
      <button type="button" class="opt-reveal-btn" data-action="hide-opt">
        Hide [OPT] blocks (Express)
      </button>
    `);
  }

  // 3. Heart Rate Progress Card (rendered when HR is configured, demo mode, or session attached)
  const hrSession = store.getHrSessionForDay(weekObj.week, dayObj.day_key);
  const hrHtml = renderHrCard({
    session: hrSession,
    hrConfigured: Boolean(state.hrProviderId && state.hrConfig),
    isDemo: state.providerId === "local-demo",
    syncBusy: ui.hrSyncBusy,
    totalSyncedCount: Object.keys(state.hrSessionsById || {}).length,
    dayObj,
    hrZones: meta.hr_zones || null,
    adjustOpen: ui.hrAdjustOpen && Boolean(hrSession),
    adjustDraft:
      ui.hrAdjustDraft && hrSession && ui.hrAdjustDraft.sessionId === hrSession.hr_workout_id
        ? ui.hrAdjustDraft
        : null,
  });
  if (hrHtml) {
    parts.push(hrHtml);
  }

  // 4. Configurable Daily Check-In Card
  parts.push(renderCheckinCard(weekObj, dayObj, meta, logsByKey));

  el.dayContent.innerHTML = parts.join("");
  if (el.timerDrawer && !el.timerDrawer.classList.contains("hidden")) {
    renderTimerPresets();
  }
}

function collectBlockNotesInfo(weekObj, dayObj, blk, logsByKey) {
  const items = Array.isArray(blk.items) ? blk.items : [];
  if (!items.length) return { targetRowIdx: 0, text: "", preview: "" };
  const primary = items[0];
  const primaryLog = logsByKey[exerciseLogKey(weekObj.week, dayObj.day_key, blk.block_key, primary.row_idx)] || {};
  const primaryText = String(primaryLog.notes || "").trim();

  // Gather any legacy notes stored on secondary rows so nothing is ever hidden
  const otherNotes = [];
  let fallbackRowIdx = primary.row_idx;
  for (const it of items.slice(1)) {
    const rec = logsByKey[exerciseLogKey(weekObj.week, dayObj.day_key, blk.block_key, it.row_idx)];
    const txt = rec && rec.notes ? String(rec.notes).trim() : "";
    if (txt) {
      if (!primaryText && otherNotes.length === 0) fallbackRowIdx = it.row_idx;
      otherNotes.push({ label: it.clean_name || it.display_title || it.exercise, text: txt });
    }
  }

  if (primaryText) {
    const combinedPreview = otherNotes.length
      ? `${primaryText} · ${otherNotes.map((n) => `${n.label}: ${n.text}`).join(" · ")}`
      : primaryText;
    return { targetRowIdx: primary.row_idx, text: primaryText, preview: combinedPreview };
  }
  if (otherNotes.length === 1) {
    return { targetRowIdx: fallbackRowIdx, text: otherNotes[0].text, preview: otherNotes[0].text };
  }
  if (otherNotes.length > 1) {
    const preview = otherNotes.map((n) => `${n.label}: ${n.text}`).join(" · ");
    return { targetRowIdx: primary.row_idx, text: "", preview };
  }
  return { targetRowIdx: primary.row_idx, text: "", preview: "" };
}

function renderBlockCard(weekObj, dayObj, blk, meta, logsByKey, { altMode, blockTimer = null }) {
  const bKey = blockLogKey(weekObj.week, dayObj.day_key, blk.block_key);
  const bLog = logsByKey[bKey];
  const isDone = Boolean(bLog && bLog.done === true);
  const isOpt = String(blk.tag || "CORE").toUpperCase() === "OPT";
  const formatLabel =
    blk.format && blk.format !== "straight_sets" && blk.format !== "notes_block"
      ? String(blk.format).replaceAll("_", " ").toUpperCase()
      : "";

  const groups = groupBlockItems(blk.items || []);
  const isCompactList = groups.length >= 2 || (groups.length === 1 && groups[0].type === "wave");

  // Collect block-level extra details (history, FBB track tags, Express trims, overflow cues)
  const blockDetailEntries = [];
  for (const it of blk.items || []) {
    const fmt = formatExerciseDisplay(it, meta);
    if (fmt.extraDetails) {
      blockDetailEntries.push({
        label: (blk.items || []).length > 1 ? fmt.name || it.exercise : "",
        text: fmt.extraDetails,
      });
    }
  }
  const detailCueId = `blk|${weekObj.week}|${dayObj.day_key}|${blk.block_key}`;
  const detailsOpen = ui.expandedCues.has(detailCueId);

  const itemsHtml = isCompactList
    ? `<div class="ex-group-list">${groups
        .map((grp) => renderItemGroup(weekObj, dayObj, blk, grp, meta, logsByKey, { compactRow: true }))
        .join("")}</div>`
    : groups
        .map((grp) => renderItemGroup(weekObj, dayObj, blk, grp, meta, logsByKey, { compactRow: false }))
        .join("");

  // Single shared block notes button + optional block-level Details toggle (zero per-exercise comment bloat!)
  const notesInfo = collectBlockNotesInfo(weekObj, dayObj, blk, logsByKey);
  const hasNotes = Boolean(notesInfo.preview);
  const notesBtnLabel = hasNotes
    ? notesInfo.preview
    : (blk.items || []).length > 1
    ? "✎ Block notes..."
    : "✎ Tap to write notes...";
  const showFooterNotes = (blk.items || []).length > 0;
  const detailsBtnHtml = blockDetailEntries.length
    ? `<button
        type="button"
        class="block-details-btn ${detailsOpen ? "is-open" : ""}"
        data-action="toggle-cue"
        data-cue-id="${esc(detailCueId)}"
        aria-expanded="${detailsOpen}"
      >${detailsOpen ? "Details ▴" : "Details ▾"}</button>`
    : "";
  const detailsDrawerHtml =
    blockDetailEntries.length && detailsOpen
      ? `<div class="block-details-drawer">${blockDetailEntries
          .map(
            (d) =>
              `<div class="block-detail-row">${
                d.label ? `<strong class="block-detail-label">${esc(d.label)}:</strong> ` : ""
              }${esc(d.text)}</div>`
          )
          .join("")}</div>`
      : "";

  const footerHtml =
    showFooterNotes || detailsBtnHtml
      ? `<div class="block-footer-bar">
          ${
            showFooterNotes
              ? `<button
                  type="button"
                  class="notes-trigger-btn ${hasNotes ? "has-notes" : ""}"
                  data-action="open-ex-notes"
                  data-block-key="${esc(blk.block_key)}"
                  data-row-idx="${esc(notesInfo.targetRowIdx)}"
                >${esc(notesBtnLabel)}</button>`
              : ""
          }
          ${detailsBtnHtml}
        </div>
        ${detailsDrawerHtml}`
      : "";

  const swapLabelRaw = (meta.alt_mode && meta.alt_mode.short_label) || "Alt";

  return `
    <article class="block-card ${isDone ? "is-done" : ""} ${isCompactList ? "is-compact-multi" : ""}" data-block-key="${esc(blk.block_key)}">
      <div class="block-header">
        <div class="block-title-wrap">
          <div class="block-badges">
            <span class="badge ${isOpt ? "badge-opt" : "badge-core"}">${isOpt ? "OPT" : "CORE"}</span>
            ${formatLabel ? `<span class="badge badge-format">${esc(formatLabel)}</span>` : ""}
            ${
              blockTimer
                ? `<button type="button" class="block-timer-chip" data-action="load-block-timer" data-block-key="${esc(
                    blk.block_key
                  )}" aria-label="Load timer ${esc(blockTimer.label)} for ${esc(blk.title)}" title="Load timer for this block">⏱ ${esc(
                    blockTimer.label
                  )}</button>`
                : ""
            }
          </div>
          <h3 class="block-title">${esc(blk.title)}</h3>
        </div>
        <button
          type="button"
          class="done-btn ${isDone ? "checked" : ""}"
          data-action="toggle-block-done"
          data-block-key="${esc(blk.block_key)}"
          aria-pressed="${isDone}"
        >
          ${isDone ? "✓ Done" : "Done"}
        </button>
      </div>
      <div class="block-body">
        ${
          altMode && blk.alt_swap
            ? `<div class="alt-swap-box"><strong>${esc(swapLabelRaw)}:</strong> ${esc(blk.alt_swap)}</div>`
            : ""
        }
        ${itemsHtml}
        ${footerHtml}
      </div>
    </article>
  `;
}

function renderBulletFlowLines(lines) {
  return (lines || [])
    .map((ln) => {
      const b = classifyDisplayBullet(ln);
      if (b.kind === "branch") {
        return `<div class="ex-bullet-branch">
          <div class="ex-condition">${esc(b.condition)}</div>
          <div class="ex-bullet-head">${esc(b.title)}</div>
        </div>`;
      }
      if (b.kind === "head") {
        return `<div class="ex-bullet-head">${esc(b.text)}</div>`;
      }
      if (b.kind === "sub") {
        return `<div class="ex-bullet-sub">◦ ${esc(b.text)}</div>`;
      }
      return `<div class="ex-line-bullet">• ${esc(b.text)}</div>`;
    })
    .join("");
}

function renderItemGroup(weekObj, dayObj, blk, grp, meta, logsByKey, { compactRow = false } = {}) {
  if (grp.type === "wave") {
    const first = grp.items[0];
    const headerLines = (first.display_lines || []).map((ln, idx) =>
      idx === 0
        ? `<div class="ex-wave-header">${esc(ln)}</div>`
        : `<div class="ex-line-bullet">${esc(ln)}</div>`
    );
    const waveRowsHtml = grp.items
      .map((item) => renderExerciseControls(weekObj, dayObj, blk, item, meta, logsByKey, { compactWave: true }))
      .join("");
    return `<div class="ex-row ex-wave-wrap">${headerLines.join("")}${waveRowsHtml}</div>`;
  }

  const item = grp.items[0];
  const fmt = formatExerciseDisplay(item, meta);
  const rowCls = compactRow ? "ex-row" : "ex-item";

  if (fmt.isBulletFlow) {
    const headerHtml = fmt.condition ? `<div class="ex-condition">${esc(fmt.condition)}</div>` : "";
    const bulletsHtml = renderBulletFlowLines(fmt.lines);
    const rxStrip =
      fmt.rxInline || fmt.rpeLabel
        ? `<div class="ex-rx-row">
            ${fmt.rxInline ? `<span class="ex-rx-inline">${esc(fmt.rxInline)}</span>` : ""}
            ${fmt.rpeLabel ? `<span class="ex-rpe-badge">${esc(fmt.rpeLabel)}</span>` : ""}
          </div>`
        : "";
    const noteHtml = fmt.shortCue ? `<div class="ex-note-line">${esc(fmt.shortCue)}</div>` : "";
    return `<div class="${rowCls}">
      ${headerHtml}
      <div class="ex-lines">${bulletsHtml}</div>
      ${rxStrip}
      ${noteHtml}
      ${renderExerciseControls(weekObj, dayObj, blk, item, meta, logsByKey, { compactWave: false, inlineRxRendered: true })}
    </div>`;
  }

  return `<div class="${rowCls}">
    ${fmt.condition ? `<div class="ex-condition">${esc(fmt.condition)}</div>` : ""}
    <div class="ex-headline">
      <span class="ex-name">${esc(fmt.name)}</span>
      ${fmt.rxInline ? `<span class="ex-rx-inline">${esc(fmt.rxInline)}</span>` : ""}
      ${fmt.rpeLabel ? `<span class="ex-rpe-badge">${esc(fmt.rpeLabel)}</span>` : ""}
    </div>
    ${fmt.shortCue ? `<div class="ex-note-line">${esc(fmt.shortCue)}</div>` : ""}
    ${renderExerciseControls(weekObj, dayObj, blk, item, meta, logsByKey, { compactWave: false, inlineRxRendered: true })}
  </div>`;
}

function renderExerciseControls(
  weekObj,
  dayObj,
  blk,
  item,
  meta,
  logsByKey,
  { compactWave, inlineRxRendered = false }
) {
  const exKey = exerciseLogKey(weekObj.week, dayObj.day_key, blk.block_key, item.row_idx);
  const exLog = logsByKey[exKey] || {};
  const fmt = formatExerciseDisplay(item, meta);
  const loadCfg = parseLoadInputConfig(item.target_load, meta.unit || "kg");
  const loadInputVal = displayLoadInputValue(exLog.actual_load || "", loadCfg.storePrefix);

  let rxRowHtml = "";
  if (!inlineRxRendered) {
    const rxPills = [];
    if (fmt.rxInline) {
      rxPills.push(`<span class="ex-rx-inline">${esc(fmt.rxInline)}</span>`);
    }
    if (fmt.rpeLabel) {
      rxPills.push(`<span class="ex-rpe-badge">${esc(fmt.rpeLabel)}</span>`);
    }
    rxRowHtml = rxPills.length ? `<div class="ex-rx-row">${rxPills.join("")}</div>` : "";
    if (fmt.shortCue) {
      rxRowHtml += `<div class="ex-note-line">${esc(fmt.shortCue)}</div>`;
    }
  }

  const hideNumericInputs = blk.format === "notes_block";
  const domRowKey = `${weekObj.week}-${dayObj.day_key}-${blk.block_key}-${item.row_idx}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  const loadInputId = `log-load-${domRowKey}`;
  const effortInputId = `log-effort-${domRowKey}`;
  const loadAria = `${fmt.name || item.exercise} actual ${meta.unit || "load"}`;
  const effortAria = `${fmt.name || item.exercise} actual ${meta.effort_label || "RPE"}`;

  return `
    ${rxRowHtml}
    ${
      hideNumericInputs
        ? ""
        : `<div class="log-inputs-row ${loadCfg.fillStore ? "" : "no-fill"}">
      <div class="input-chip">
        ${loadCfg.prefix ? `<span class="input-affix input-prefix">${esc(loadCfg.prefix)}</span>` : ""}
        <input
          id="${esc(loadInputId)}"
          type="text"
          inputmode="${esc(loadCfg.inputMode)}"
          class="chip-input"
          aria-label="${esc(loadAria)}"
          data-log-field="actual_load"
          data-store-prefix="${esc(loadCfg.storePrefix)}"
          data-block-key="${esc(blk.block_key)}"
          data-row-idx="${esc(item.row_idx)}"
          placeholder="${esc(loadCfg.placeholder)}"
          value="${esc(loadInputVal)}"
        />
        ${loadCfg.suffix ? `<span class="input-affix input-suffix">${esc(loadCfg.suffix)}</span>` : ""}
      </div>
      <div class="input-chip input-chip-effort">
        <span class="input-affix input-prefix">${esc(meta.effort_label || "RPE")}</span>
        <input
          id="${esc(effortInputId)}"
          type="text"
          inputmode="decimal"
          class="chip-input"
          aria-label="${esc(effortAria)}"
          data-log-field="actual_effort"
          data-block-key="${esc(blk.block_key)}"
          data-row-idx="${esc(item.row_idx)}"
          placeholder="${esc(item.target_effort || "—")}"
          value="${esc(exLog.actual_effort || "")}"
        />
      </div>
      ${
        loadCfg.fillStore
          ? `<button type="button" class="fill-target-btn" data-action="fill-target" data-block-key="${esc(
              blk.block_key
            )}" data-row-idx="${esc(item.row_idx)}" data-fill-val="${esc(loadCfg.fillStore)}">= ${esc(loadCfg.fillDisplay)}</button>`
          : ""
      }
    </div>`
    }
  `;
}

function renderCheckinCard(weekObj, dayObj, meta, logsByKey) {
  const schema = meta.checkin_schema || {};
  const cKey = checkinLogKey(weekObj.week, dayObj.day_key);
  const cLog = logsByKey[cKey] || { day_status: "", metrics: {}, feeling: null, notes: "" };
  const badge = computeReadinessBadge(cLog.metrics || {}, schema);

  const statusesHtml = (schema.statuses || [])
    .map(
      (st) => `
      <button
        type="button"
        class="status-pill ${cLog.day_status === st ? "selected" : ""}"
        data-action="checkin-status"
        data-status="${esc(st)}"
        aria-pressed="${cLog.day_status === st}"
      >${esc(String(st).replaceAll("_", " "))}</button>`
    )
    .join("");

  const metricsHtml = (schema.metrics || [])
    .map((m) => {
      const curVal = cLog.metrics && cLog.metrics[m.key] !== undefined ? Number(cLog.metrics[m.key]) : null;
      const minVal = Number.isFinite(Number(m.min)) ? Math.trunc(Number(m.min)) : 0;
      const rawMaxVal = Number.isFinite(Number(m.max)) ? Math.trunc(Number(m.max)) : minVal + 5;
      const maxVal = Math.min(rawMaxVal, minVal + MAX_CHECKIN_CHIPS - 1);
      const chips = [];
      for (let v = minVal; v <= maxVal; v++) {
        let selCls = "";
        if (curVal === v) {
          if (m.red_at !== undefined && v >= Number(m.red_at)) selCls = "selected-red";
          else if (m.amber_at !== undefined && v >= Number(m.amber_at)) selCls = "selected-amber";
          else if (m.amber_at !== undefined) selCls = "selected-green";
          else selCls = "selected-primary";
        }
        chips.push(
          `<button type="button" class="score-chip ${selCls}" data-action="checkin-metric" data-metric-key="${esc(
            m.key
          )}" data-score="${esc(v)}" aria-pressed="${curVal === v}">${esc(v)}</button>`
        );
      }
      const gridCls = maxVal - minVal <= 5 ? "metric-chips metric-chips-5" : "metric-chips";
      return `
        <div>
          <div class="checkin-section-label">
            <span>${esc(m.label)} (${esc(m.min)}–${esc(m.max)})</span>
            <span>${curVal !== null ? `${esc(curVal)}/${esc(m.max)}` : "Unlogged"}</span>
          </div>
          <div class="${gridCls}">${chips.join("")}</div>
        </div>
      `;
    })
    .join("");

  let feelingHtml = "";
  if (schema.feeling) {
    const fDef = schema.feeling;
    const fVal = cLog.feeling !== null && cLog.feeling !== undefined ? Number(cLog.feeling) : null;
    const fMinLabel = fDef.min !== undefined && fDef.min !== null && fDef.min !== "" ? fDef.min : 1;
    const fMaxLabel = fDef.max !== undefined && fDef.max !== null && fDef.max !== "" ? fDef.max : 5;
    const fMin = Number.isFinite(Number(fMinLabel)) ? Math.trunc(Number(fMinLabel)) : 1;
    const fRawMax = Number.isFinite(Number(fMaxLabel)) ? Math.trunc(Number(fMaxLabel)) : fMin + 4;
    const fMax = Math.min(fRawMax, fMin + MAX_CHECKIN_CHIPS - 1);
    const fChips = [];
    for (let v = fMin; v <= fMax; v++) {
      fChips.push(
        `<button type="button" class="score-chip ${fVal === v ? "selected-primary" : ""}" data-action="checkin-feeling" data-score="${esc(
          v
        )}" aria-pressed="${fVal === v}">${esc(v)}</button>`
      );
    }
    feelingHtml = `
      <div>
        <div class="checkin-section-label">
          <span>${esc(fDef.label || "Feeling")} (${esc(fMinLabel)}–${esc(fMaxLabel)})</span>
          <span>${fVal !== null ? `${esc(fVal)}/${esc(fMaxLabel)}` : "Unlogged"}</span>
        </div>
        <div class="metric-chips metric-chips-5">${fChips.join("")}</div>
      </div>
    `;
  }

  const hasNotes = Boolean(cLog.notes && cLog.notes.trim());

  return `
    <section class="checkin-card" aria-label="Daily Check-In">
      <div class="checkin-head">
        <h2>Daily Check-In — ${esc(dayObj.short_label || dayObj.label)}</h2>
        <span class="readiness-badge readiness-${esc(badge.level)}">${esc(badge.label)}</span>
      </div>

      <div>
        <div class="checkin-section-label"><span>Day Status</span></div>
        <div class="status-pills">${statusesHtml}</div>
      </div>

      ${metricsHtml}
      ${feelingHtml}

      <div>
        <div class="checkin-section-label"><span>Session Notes</span></div>
        <button
          type="button"
          class="notes-trigger-btn ${hasNotes ? "has-notes" : ""}"
          data-action="open-checkin-notes"
        >${hasNotes ? esc(cLog.notes) : esc(schema.notes_placeholder || "Tap to write multi-line session notes...")}</button>
      </div>

      <button type="button" class="btn btn-primary btn-full" data-action="sync-checkin-now">
        Save &amp; Sync Check-In
      </button>
    </section>
  `;
}

/* ---------------- Notes Modal (Half-Screen + Synchronous iOS Keyboard + VisualViewport) ---------------- */

function openNotesModal(target) {
  rememberModalTrigger();
  ui.notesTarget = target;
  ui.notesExpanded = false;
  el.notesSheet.classList.remove("is-expanded");
  if (el.notesExpandBtn) {
    el.notesExpandBtn.setAttribute("aria-pressed", "false");
    el.notesExpandBtn.textContent = "⤢";
  }
  el.notesTitle.textContent = target.title;
  el.notesSub.textContent = target.subtitle || "";
  el.notesTextarea.value = target.initialText || "";

  const tags = Array.isArray(target.quickTags) ? target.quickTags : [];
  if (tags.length > 0) {
    el.notesQuickTags.innerHTML = tags
      .map((t) => `<button type="button" class="quick-tag-chip" data-quick-tag="${esc(t)}">+ ${esc(t)}</button>`)
      .join("");
    el.notesQuickTags.classList.remove("hidden");
  } else {
    el.notesQuickTags.innerHTML = "";
    el.notesQuickTags.classList.add("hidden");
  }

  el.notesModal.classList.remove("hidden");
  syncNotesViewportHeight();

  // MUST call focus() synchronously inside the tap gesture so iOS Safari/Chrome opens the keyboard immediately
  el.notesTextarea.focus({ preventScroll: true });
  const endPos = el.notesTextarea.value.length;
  try {
    el.notesTextarea.setSelectionRange(endPos, endPos);
  } catch {
    // ignore on unsupported inputs
  }
}

function closeNotesModal() {
  ui.notesTarget = null;
  ui.notesExpanded = false;
  el.notesTextarea.blur();
  el.notesModal.classList.add("hidden");
  el.notesModal.style.height = "";
  el.notesModal.style.top = "";
  el.notesSheet.style.height = "";
  el.notesSheet.classList.remove("is-expanded");
  restoreModalTrigger();
}

function dismissNotesModal() {
  if (ui.notesTarget && el.notesTextarea.value !== (ui.notesTarget.initialText || "")) {
    persistNotesDraft(false);
  }
  closeNotesModal();
  render(store.getState());
}

function persistNotesDraft(immediate = false) {
  if (!ui.notesTarget) return;
  const state = store.getState();
  const weekObj =
    ui.notesTarget.week !== undefined && state.bundle && Array.isArray(state.bundle.weeks)
      ? state.bundle.weeks.find((w) => Number(w.week) === Number(ui.notesTarget.week))
      : getActiveWeekObj(state);
  if (!weekObj) return;
  const targetDayKey =
    ui.notesTarget.dayKey || resolveDefaultDayKey(weekObj, state.logsByKey, state.dayOverride);
  const dayObj = weekObj.days.find((d) => d.day_key === targetDayKey);
  if (!dayObj) return;

  const text = el.notesTextarea.value;
  if (ui.notesTarget.kind === "exercise") {
    const blk = dayObj.blocks.find((b) => b.block_key === ui.notesTarget.blockKey);
    const item = blk && blk.items.find((it) => it.row_idx === ui.notesTarget.rowIdx);
    if (!blk || !item) return;
    const prev = state.logsByKey[exerciseLogKey(weekObj.week, dayObj.day_key, blk.block_key, item.row_idx)] || {};
    store.upsertLocalLog(
      buildExerciseLogRecord({
        week: weekObj.week,
        dayKey: dayObj.day_key,
        blockKey: blk.block_key,
        rowIdx: item.row_idx,
        exercise: item.exercise,
        actualLoad: prev.actual_load || "",
        actualEffort: prev.actual_effort || "",
        notes: text,
        visualRow: item.visual_row,
        visualNotesRow: item.visual_notes_row,
        visualTab: weekObj.visual_tab,
        expressMode: state.expressMode,
        altMode: state.altMode,
      }),
      { immediate }
    );
  } else if (ui.notesTarget.kind === "checkin") {
    const prev = state.logsByKey[checkinLogKey(weekObj.week, dayObj.day_key)] || {};
    store.upsertLocalLog(
      buildCheckinLogRecord({
        week: weekObj.week,
        dayKey: dayObj.day_key,
        dayStatus: prev.day_status || "",
        metrics: prev.metrics || {},
        feeling: prev.feeling ?? null,
        notes: text,
        visualRow: dayObj.visual_checkin_row,
        visualTab: weekObj.visual_tab,
        expressMode: state.expressMode,
        altMode: state.altMode,
      }),
      { immediate }
    );
  }
}

function syncNotesViewportHeight() {
  if (el.notesModal.classList.contains("hidden")) return;
  if (window.visualViewport) {
    const vv = window.visualViewport;
    const keyboardOpen = vv.height < window.innerHeight * 0.8;
    // Anchor modal backdrop directly to the visible viewport above the iOS keyboard
    el.notesModal.style.top = `${Math.max(0, Math.round(vv.offsetTop))}px`;
    el.notesModal.style.height = `${Math.round(vv.height)}px`;
    if (ui.notesExpanded) {
      el.notesSheet.style.height = `${Math.floor(vv.height * 0.94)}px`;
    } else if (keyboardOpen) {
      // Half-screen feel: fill visible area cleanly above the keyboard (~45-50% of physical screen)
      el.notesSheet.style.height = `${Math.min(Math.floor(vv.height * 0.92), Math.floor(window.innerHeight * 0.52))}px`;
    } else {
      el.notesSheet.style.height = `${Math.floor(vv.height * 0.52)}px`;
    }
  }
}

/* ---------------- Benchmarks Modal ---------------- */

function renderBenchmarksModal() {
  rememberModalTrigger();
  const state = store.getState();
  const benches = (state.bundle && state.bundle.benchmarks) || [];
  el.benchmarksBody.innerHTML = benches
    .map((b) => {
      const pcts = computeBenchmarkPercentages(b);
      const grid = pcts.length
        ? `<div class="bench-grid">${pcts
            .map(
              (p) =>
                `<div class="bench-cell"><span class="bench-pct">${esc(p.pct)}%</span><span class="bench-val">${esc(
                  p.label
                )}</span></div>`
            )
            .join("")}</div>`
        : "";
      return `
        <div class="bench-card">
          <div class="bench-top">
            <span class="bench-move">${esc(b.movement)}</span>
            <span class="bench-max">${esc(b.working_max ?? "—")} ${esc(b.unit || "")}${
              b.all_time_pr ? ` · PR ${esc(b.all_time_pr)}` : ""
            }</span>
          </div>
          <div class="muted-sm">${esc(b.category)}${b.confidence ? ` · ${esc(b.confidence)}` : ""}${
            b.round_step ? ` · ${esc(b.round_step)} ${esc(b.unit)} step` : ""
          }</div>
          ${grid}
        </div>
      `;
    })
    .join("");
  el.benchmarksModal.classList.remove("hidden");
}

/* ---------------- Settings Modal ---------------- */

function renderSettingsMeta(state) {
  const provider = store.getActiveProvider();
  el.settingsProviderLabel.textContent = provider ? provider.label : "Not connected";
  el.settingsLastSync.textContent = state.lastSyncedAt
    ? new Date(state.lastSyncedAt).toLocaleString()
    : "Not synced yet";
  const pendingTotal = getPendingCount(state);
  el.settingsOutboxCount.textContent = String(pendingTotal);
  el.settingsCopyPairBtn.classList.toggle("hidden", state.providerId === "local-demo");
  renderSettingsHrSection(state);
}

function renderSettingsHrSection(state) {
  if (!el.hrAdapterSelect || !el.hrAdapterFields) return;
  const adapters = listHrAdapters();
  const activeId = state.hrProviderId || el.hrAdapterSelect.value || getDefaultHrAdapterId();
  if (!el.hrAdapterSelect.options.length) {
    el.hrAdapterSelect.innerHTML = adapters
      .map((a) => `<option value="${esc(a.id)}">${esc(a.label)}</option>`)
      .join("");
  }
  el.hrAdapterSelect.value = activeId;
  renderHrAdapterFields(activeId, state.hrProviderId === activeId ? state.hrConfig || {} : {});

  const configured = Boolean(state.hrProviderId && state.hrConfig);
  if (el.settingsHrSyncBtn) el.settingsHrSyncBtn.classList.toggle("hidden", !configured);
  if (el.settingsHrClearBtn) el.settingsHrClearBtn.classList.toggle("hidden", !configured);
}

function renderHrAdapterFields(adapterId, prefill = {}) {
  const adapter = getHrAdapter(adapterId);
  if (!adapter || !el.hrAdapterFields) return;
  if (el.settingsHrDesc) el.settingsHrDesc.textContent = adapter.description;
  // Avoid clobbering user typing inside the Settings HR fields
  if (document.activeElement && el.hrAdapterFields.contains(document.activeElement)) {
    return;
  }
  el.hrAdapterFields.innerHTML = adapter.configFields
    .map(
      (f) => `
      <label class="field-label" for="hr-cfg-${esc(f.key)}">${esc(f.label)}</label>
      <input
        id="hr-cfg-${esc(f.key)}"
        name="${esc(f.key)}"
        type="${esc(f.type || "text")}"
        class="input-control"
        placeholder="${esc(f.placeholder || "")}"
        value="${esc(prefill[f.key] ?? "")}"
        autocomplete="${esc(f.autocomplete || "off")}"
        ${f.required ? "required" : ""}
      />`
    )
    .join("");
}

function showHrAuthBanner(msg) {
  if (!el.hrAuthBanner || !el.hrAuthBannerText) return;
  el.hrAuthBannerText.textContent = msg;
  el.hrAuthBanner.classList.remove("hidden");
}

function generateOAuthState(prefix = "ghv4") {
  const arr = new Uint8Array(12);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
  }
  return `${prefix}:${Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function buildWeekDaysLookup(bundle) {
  const map = {};
  for (const wk of (bundle && bundle.weeks) || []) {
    for (const d of wk.days || []) {
      map[`${wk.week}|${d.day_key}`] = d.short_label || d.label;
    }
  }
  return map;
}

function openHrPickerModal() {
  const ctx = getCurrentContext();
  if (!ctx || !el.hrPickerModal) return;
  if (el.hrPickerModal.classList.contains("hidden")) {
    rememberModalTrigger();
  }
  const { state, weekObj, dayObj } = ctx;
  el.hrPickerTitle.textContent = `Match HR — ${dayObj.short_label || dayObj.label}`;
  el.hrPickerSub.textContent = `${weekObj.label} · pick a synced workout to attach`;
  if (el.hrPickerAllTypes) el.hrPickerAllTypes.checked = ui.hrPickerShowAll;
  if (el.hrPickerSyncBtn) {
    el.hrPickerSyncBtn.classList.toggle("hidden", !(state.hrProviderId && state.hrConfig));
  }
  el.hrPickerBody.innerHTML = renderHrPickerModalBody({
    sessions: Object.values(state.hrSessionsById || {}),
    activeWeek: weekObj.week,
    activeDayKey: dayObj.day_key,
    showAllTypes: ui.hrPickerShowAll,
    weekDaysLookup: buildWeekDaysLookup(state.bundle),
  });
  el.hrPickerModal.classList.remove("hidden");
}

async function triggerHrSync({ includeAllTypes = false } = {}) {
  const state = store.getState();
  const adapter = store.getActiveHrAdapter();
  if (!adapter || !state.hrConfig) {
    showToast("Configure a Heart Rate Source in Settings first");
    return;
  }
  if (!navigator.onLine) {
    showToast("You are offline — connect to sync HR workouts");
    return;
  }
  if (!adapter.hasValidSession(state.hrConfig)) {
    const nonce = generateOAuthState("ghv4");
    const ctx = getCurrentContext();
    try {
      localStorage.setItem(
        HR_AUTH_PENDING_KEY,
        JSON.stringify({
          adapterId: adapter.id,
          state: nonce,
          includeAllTypes: Boolean(includeAllTypes),
          week: ctx ? ctx.weekObj.week : state.activeWeek,
          dayKey: ctx ? ctx.dayObj.day_key : "",
          createdAt: Date.now(),
        })
      );
    } catch {
      // ignore storage errors
    }
    const returnUrl = window.location.origin + window.location.pathname;
    adapter.beginAuth(state.hrConfig, { returnUrl, state: nonce });
    return;
  }

  ui.hrSyncBusy = true;
  render(store.getState());
  try {
    if (state.providerId && state.providerId !== "local-demo") {
      await store.refresh().catch(() => {});
    }
    const latestState = store.getState();
    const hrConfig = latestState.hrConfig || state.hrConfig;
    const hrZones = (latestState.bundle && latestState.bundle.meta && latestState.bundle.meta.hr_zones) || null;
    const fetched = await adapter.fetchWorkouts(hrConfig, {
      includeAllTypes: Boolean(includeAllTypes),
      hrZones,
    });
    const updated = store.upsertLocalHrSessions(fetched, { immediate: false });
    const flushRes = await store.flushOutbox();
    if (flushRes && flushRes.ok === false) {
      showToast(
        flushRes.error || "HR fetched locally, but Sheet sync failed — will retry",
        4200
      );
    } else {
      showToast(
        updated.length
          ? `Synced ${updated.length} HR workout${updated.length === 1 ? "" : "s"}!`
          : "No new HR workouts in lookback window"
      );
    }
    if (el.hrPickerModal && !el.hrPickerModal.classList.contains("hidden")) {
      openHrPickerModal();
    }
  } catch (err) {
    if (err && (err.authError || err.authRequired)) {
      adapter.clearSession();
      showToast(err.message || "Session expired — tap Sync HR to sign in again", 3600);
    } else {
      showToast(err && err.message ? err.message : "HR sync failed", 3600);
    }
  } finally {
    ui.hrSyncBusy = false;
    render(store.getState());
  }
}

function readValidPendingHrAuth() {
  try {
    const raw = localStorage.getItem(HR_AUTH_PENDING_KEY);
    if (!raw) return null;
    localStorage.removeItem(HR_AUTH_PENDING_KEY);
    const parsed = JSON.parse(raw);
    const createdAt = Number(parsed && parsed.createdAt);
    if (!parsed || !Number.isFinite(createdAt) || Date.now() - createdAt > HR_AUTH_PENDING_TTL_MS) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function prepareHrOAuthCallbackOnBoot() {
  const fullHref = window.location.href;
  const hasOAuthHash =
    window.location.hash &&
    (window.location.hash.includes("access_token=") || window.location.hash.includes("error="));
  const hasOAuthQueryErr = window.location.search && window.location.search.includes("error=");
  if (!hasOAuthHash && !hasOAuthQueryErr) {
    return null;
  }

  // Immediately scrub access_token / error fragment from browser history
  if (window.history && window.history.replaceState) {
    window.history.replaceState(null, "", window.location.pathname);
  }

  const pending = readValidPendingHrAuth();
  const state = store.getState();
  const adapterId = (pending && pending.adapterId) || state.hrProviderId || getDefaultHrAdapterId();
  const adapter = getHrAdapter(adapterId);
  if (!adapter) return null;

  const isIsolatedSheet = !pending;
  const expectedState = pending && pending.state ? pending.state : null;
  const authRes = adapter.completeAuthFromUrl(fullHref, expectedState);
  if (!authRes.handled) return null;

  if (!authRes.ok) {
    adapter.clearSession();
    showHrAuthBanner(authRes.error || "Heart-rate sign-in failed.");
    return { handled: true, run: null };
  }

  // Validate state strictly (both isolated iOS SFSafariViewController sheet and same-context pending)
  const returnedState = String(authRes.state || "");
  if (isIsolatedSheet && !ISOLATED_OAUTH_STATE_RE.test(returnedState)) {
    adapter.clearSession();
    showHrAuthBanner("Unexpected OAuth state. Please tap Sync HR again from the app.");
    return { handled: true, run: null };
  }
  if (!isIsolatedSheet && expectedState && returnedState !== expectedState) {
    adapter.clearSession();
    showHrAuthBanner("OAuth state mismatch. Please tap Sync HR again from the app.");
    return { handled: true, run: null };
  }

  // If this context is unpaired (e.g. Safari sheet hasn't been quick-paired yet), guide user cleanly
  if (!state.providerId || !state.hrProviderId || !state.hrConfig) {
    showHrAuthBanner(
      "Google Health signed in inside Safari sheet. Paste your Quick-Pair Link in Safari once so Home Screen HR sync saves straight to your Sheet—or run Sync HR in Chrome on iOS and tap Refresh in your Home Screen app."
    );
    return { handled: true, run: null };
  }

  return {
    handled: true,
    run: () => handleHrOAuthCallbackOnBoot({ adapter, authRes, pending, isIsolatedSheet }),
  };
}

async function handleHrOAuthCallbackOnBoot({ adapter, authRes, pending, isIsolatedSheet }) {
  const initialState = store.getState();
  // Complete HR fetch + push straight to Google Sheet (runs after first render)
  ui.hrSyncBusy = true;
  render(initialState);
  try {
    if (initialState.providerId && initialState.providerId !== "local-demo") {
      await store.refresh().catch(() => {});
    }
    const latestState = store.getState();
    const hrConfig = latestState.hrConfig || initialState.hrConfig;
    const hrZones = (latestState.bundle && latestState.bundle.meta && latestState.bundle.meta.hr_zones) || null;
    const fetchOpts = {
      includeAllTypes: Boolean(pending && pending.includeAllTypes),
      hrZones,
    };
    if (authRes && authRes.token) {
      fetchOpts.accessToken = authRes.token;
    }
    const fetched = await adapter.fetchWorkouts(hrConfig, fetchOpts);
    const updated = store.upsertLocalHrSessions(fetched, { immediate: false });
    const flushRes = await store.flushOutbox();
    if (flushRes && flushRes.ok === false) {
      showHrAuthBanner(
        flushRes.error ||
          "HR fetched locally, but could not save to your Sheet yet. Check your Apps Script deployment or PIN and retry."
      );
    } else if (isIsolatedSheet) {
      showHrAuthBanner(
        updated.length
          ? `Synced ${updated.length} HR workout${updated.length === 1 ? "" : "s"} to your Sheet! Tap Done above to return to your Home Screen app.`
          : "No new HR workouts found in lookback window. Tap Done above to return to your Home Screen app."
      );
    } else {
      showToast(
        updated.length
          ? `Synced ${updated.length} HR workout${updated.length === 1 ? "" : "s"}!`
          : "No new HR workouts in lookback window"
      );
    }
  } catch (err) {
    if (err && (err.authError || err.authRequired)) {
      adapter.clearSession();
    }
    showHrAuthBanner(err && err.message ? err.message : "Could not fetch Google Health workouts.");
  } finally {
    ui.hrSyncBusy = false;
    render(store.getState());
  }
}

function getCachedHrChartModel(session, hrZones) {
  const zonesKey = hrZones
    ? `${hrZones.hr_max ?? ""}|${hrZones.hr_rest ?? ""}|${hrZones.z1_max ?? ""}|${hrZones.z2_max ?? ""}|${hrZones.z3_max ?? ""}|${hrZones.z4_max ?? ""}`
    : "";
  const cacheKey = `${session.hr_workout_id}|${session.updated_at || ""}|${zonesKey}`;
  if (ui.hrChartCache && ui.hrChartCache.key === cacheKey) {
    return ui.hrChartCache.model;
  }
  const model = buildHrChartModel(session, hrZones);
  ui.hrChartCache = { key: cacheKey, model };
  return model;
}

function updateHrChartScrub(chartWrap, clientX) {
  const sessionId = chartWrap.dataset.hrChart;
  const state = store.getState();
  const session = state.hrSessionsById && state.hrSessionsById[sessionId];
  if (!session) return;

  const svg = chartWrap.querySelector(".hr-chart-svg");
  const readout = chartWrap.querySelector("[data-hr-scrub-readout]");
  const vLine = chartWrap.querySelector(".hr-scrub-line");
  const dot = chartWrap.querySelector(".hr-scrub-dot");
  if (!svg || !readout || !vLine || !dot) return;

  const rect = svg.getBoundingClientRect();
  if (!rect.width) return;

  const hrZones = (state.bundle && state.bundle.meta && state.bundle.meta.hr_zones) || null;
  const model = getCachedHrChartModel(session, hrZones);
  if (!model || !model.plotW) return;
  const svgX = ((clientX - rect.left) / rect.width) * model.width;
  const ratio = (svgX - model.pad.left) / model.plotW;
  const pt = model.sampleAtRatio(ratio);
  if (!pt) return;

  vLine.setAttribute("x1", pt.x.toFixed(1));
  vLine.setAttribute("x2", pt.x.toFixed(1));
  vLine.classList.remove("hidden");

  if (pt.bpm !== null && pt.y !== null) {
    dot.setAttribute("cx", pt.x.toFixed(1));
    dot.setAttribute("cy", pt.y.toFixed(1));
    dot.classList.remove("hidden");
    readout.textContent = `${pt.offsetLabel} · ${pt.bpm} bpm · ${pt.zone}${pt.inMetcon ? " · Metcon" : ""}`;
  } else {
    dot.classList.add("hidden");
    readout.textContent = `${pt.offsetLabel} · No HR sample`;
  }
}

/* ---------------- Timer UI ---------------- */

function renderTimerPresets() {
  const mode = timer.getMode();
  const cur = timer.getPreset();

  const dayPresets = Array.isArray(ui.dayTimerPresets) ? ui.dayTimerPresets : [];
  if (el.timerWorkoutLabel) {
    el.timerWorkoutLabel.textContent = dayPresets.length > 0 ? "This Workout" : "Workout Timer";
  }
  if (el.timerWorkoutWrap && el.timerWorkoutPresets) {
    el.timerWorkoutWrap.classList.toggle("hidden", dayPresets.length === 0);
    el.timerWorkoutPresets.innerHTML = dayPresets
      .map(
        (p) =>
          `<button type="button" class="timer-workout-btn ${p.id === cur.id ? "active" : ""}" data-workout-block-key="${esc(
            p.sourceBlockKey
          )}" title="${esc(p.blockTitle || p.label)}">${p.shortPrefix ? `${esc(p.shortPrefix)} · ` : ""}${esc(
            p.label
          )}</button>`
      )
      .join("");
  }

  document.querySelectorAll(".timer-mode-btn").forEach((b) => {
    const active = b.dataset.timerMode === mode;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  });
  el.timerPresets.innerHTML = (TIMER_PRESETS[mode] || [])
    .map(
      (p) =>
        `<button type="button" class="timer-preset-btn ${p.id === cur.id ? "active" : ""}" data-preset-id="${esc(
          p.id
        )}">${esc(p.label)}</button>`
    )
    .join("");
}

function openAndLoadBlockTimer(blockKey) {
  const preset = (ui.dayTimerPresets || []).find((p) => p.sourceBlockKey === String(blockKey || ""));
  if (!preset) return;

  el.timerDrawer.classList.remove("hidden");
  el.btnTimerToggle.classList.add("active");
  el.btnTimerToggle.setAttribute("aria-expanded", "true");

  const snap = timer.getSnapshot();
  const sameBlockAlreadyRunning = snap.running && snap.preset && snap.preset.id === preset.id;
  if (!sameBlockAlreadyRunning) {
    timer.loadPreset(preset);
    stopTimerTicker();
    ui.lastTimerRound = null;
    ui.lastTimerPhaseIndex = null;
    ui.lastTimerFinished = false;
  } else {
    ensureTimerTicker();
  }

  renderTimerPresets();
  tickTimerUi();
  if (typeof el.timerDrawer.scrollIntoView === "function") {
    el.timerDrawer.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}

function stopTimerTicker() {
  if (ui.timerInterval) {
    clearInterval(ui.timerInterval);
    ui.timerInterval = null;
  }
}

function tickTimerUi() {
  const snap = timer.getSnapshot();
  el.timerReadout.textContent = snap.displayClock;
  el.timerSub.textContent = snap.subtitle;
  el.timerStartBtn.textContent = snap.running ? "Pause" : snap.finished ? "Restart" : "Start";

  if (el.timerContext) {
    const ctxTitle = snap.preset && snap.preset.blockTitle ? snap.preset.blockTitle : "";
    el.timerContext.textContent = ctxTitle;
    el.timerContext.classList.toggle("hidden", !ctxTitle);
  }

  if (el.timerPhasePill) {
    const showPhase = snap.mode === "interval" || (snap.mode === "for_time" && (snap.running || snap.finished));
    el.timerPhasePill.classList.toggle("hidden", !showPhase);
    el.timerPhasePill.classList.toggle("phase-work", showPhase && snap.phaseKind === "work");
    el.timerPhasePill.classList.toggle("phase-rest", showPhase && snap.phaseKind === "rest");
    if (showPhase) {
      el.timerPhasePill.textContent = snap.phaseLabel || (snap.phaseKind === "rest" ? "REST" : "WORK");
    }
  }

  el.timerDrawer.classList.toggle("timer-done", snap.finished);
  el.timerDrawer.classList.toggle("timer-phase-work", !snap.finished && snap.running && snap.phaseKind === "work");
  el.timerDrawer.classList.toggle("timer-phase-rest", !snap.finished && snap.running && snap.phaseKind === "rest");

  if (snap.mode === "emom" && snap.running && ui.lastTimerRound !== null && snap.currentRound !== ui.lastTimerRound) {
    playToneBurst(1, 740);
  } else if (
    snap.mode === "interval" &&
    snap.running &&
    ui.lastTimerPhaseIndex !== null &&
    snap.phaseIndex !== ui.lastTimerPhaseIndex
  ) {
    if (snap.phaseKind === "rest") {
      playToneBurst(1, 520);
    } else {
      playToneBurst(2, 880);
    }
  }
  if (snap.finished && !ui.lastTimerFinished) {
    playToneBurst(3, 980);
    if (navigator.vibrate) navigator.vibrate([150, 80, 150]);
  }
  if (snap.finished || !snap.running) {
    stopTimerTicker();
  }
  ui.lastTimerRound = snap.currentRound;
  ui.lastTimerPhaseIndex = snap.phaseIndex;
  ui.lastTimerFinished = snap.finished;
}

function ensureTimerTicker() {
  if (!ui.timerInterval) {
    ui.timerInterval = setInterval(tickTimerUi, 200);
  }
}

async function applyWakeLock(enable) {
  ui.wakeLockEnabled = enable;
  el.timerWakelock.setAttribute("aria-pressed", String(enable));
  if (!("wakeLock" in navigator)) {
    if (enable) showToast("Screen Wake Lock not supported on this browser");
    return;
  }
  try {
    if (enable) {
      ui.wakeLockSentinel = await navigator.wakeLock.request("screen");
    } else if (ui.wakeLockSentinel) {
      await ui.wakeLockSentinel.release();
      ui.wakeLockSentinel = null;
    }
  } catch {
    // Browser may deny wake lock if battery saver is active
  }
}

/* ---------------- Event Delegation ---------------- */

function getCurrentContext() {
  const state = store.getState();
  const weekObj = getActiveWeekObj(state);
  if (!weekObj) return null;
  const activeDayKey = resolveDefaultDayKey(weekObj, state.logsByKey, state.dayOverride);
  const dayObj = weekObj.days.find((d) => d.day_key === activeDayKey);
  return dayObj ? { state, weekObj, dayObj } : null;
}

el.providerSelect.addEventListener("change", () => renderProviderFields(el.providerSelect.value));
el.setupForm.addEventListener("submit", handlePairSubmit);
el.setupDemoBtn.addEventListener("click", handleTryDemo);

el.weekSelect.addEventListener("change", () => {
  ui.showHiddenOptBlocks = false;
  ui.hrAdjustOpen = false;
  ui.hrAdjustDraft = null;
  store.setActiveWeek(el.weekSelect.value);
});

el.dayPills.addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-day-key]");
  if (!btn) return;
  ui.showHiddenOptBlocks = false;
  ui.hrAdjustOpen = false;
  ui.hrAdjustDraft = null;
  store.setSelectedDay(btn.dataset.dayKey);
});

el.toggleExpress.addEventListener("click", () => {
  ui.showHiddenOptBlocks = false;
  store.toggleExpressMode();
});

el.toggleAlt.addEventListener("click", () => store.toggleAltMode());

el.syncPill.addEventListener("click", async () => {
  if (store.getState().providerId === "local-demo") {
    showToast("Offline Demo mode — open Settings to connect Google Sheets");
    return;
  }
  const ok = await store.refresh();
  showToast(ok ? "Synced with backend" : store.getState().syncError || "Sync failed (saved locally)");
});

el.btnBenchmarks.addEventListener("click", renderBenchmarksModal);
el.benchCloseBtn.addEventListener("click", () => closeModal(el.benchmarksModal));
el.benchmarksModal.addEventListener("click", (ev) => {
  if (ev.target === el.benchmarksModal) closeModal(el.benchmarksModal);
});

if (el.btnThemeToggle) {
  el.btnThemeToggle.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    applyTheme(next);
  });
}

el.btnTimerToggle.addEventListener("click", () => {
  const isNowHidden = el.timerDrawer.classList.toggle("hidden");
  el.btnTimerToggle.classList.toggle("active", !isNowHidden);
  el.btnTimerToggle.setAttribute("aria-expanded", String(!isNowHidden));
  if (!isNowHidden) {
    renderTimerPresets();
    tickTimerUi();
    if (timer.getSnapshot().running) {
      ensureTimerTicker();
    }
  } else {
    stopTimerTicker();
  }
});

el.timerCloseBtn.addEventListener("click", () => {
  el.timerDrawer.classList.add("hidden");
  el.btnTimerToggle.classList.remove("active");
  el.btnTimerToggle.setAttribute("aria-expanded", "false");
  stopTimerTicker();
});

document.querySelectorAll(".timer-mode-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    timer.setMode(btn.dataset.timerMode);
    stopTimerTicker();
    ui.lastTimerRound = null;
    ui.lastTimerPhaseIndex = null;
    ui.lastTimerFinished = false;
    renderTimerPresets();
    tickTimerUi();
  });
});

if (el.timerWorkoutPresets) {
  el.timerWorkoutPresets.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-workout-block-key]");
    if (!btn) return;
    openAndLoadBlockTimer(btn.dataset.workoutBlockKey);
  });
}

el.timerPresets.addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-preset-id]");
  if (!btn) return;
  timer.setPreset(btn.dataset.presetId);
  stopTimerTicker();
  ui.lastTimerRound = null;
  ui.lastTimerPhaseIndex = null;
  ui.lastTimerFinished = false;
  renderTimerPresets();
  tickTimerUi();
});

el.timerStartBtn.addEventListener("click", () => {
  unlockAudio();
  const snap = timer.getSnapshot();
  if (snap.running) {
    timer.pause();
    stopTimerTicker();
  } else {
    ui.lastTimerFinished = false;
    ui.lastTimerRound = snap.currentRound;
    ui.lastTimerPhaseIndex = snap.phaseIndex;
    timer.start();
    ensureTimerTicker();
  }
  tickTimerUi();
});

el.timerResetBtn.addEventListener("click", () => {
  timer.reset();
  stopTimerTicker();
  ui.lastTimerRound = null;
  ui.lastTimerPhaseIndex = null;
  ui.lastTimerFinished = false;
  tickTimerUi();
});

el.timerWakelock.addEventListener("click", () => applyWakeLock(!ui.wakeLockEnabled));

// Day content clicks (block done, fill target, swaps, notes triggers, check-in chips)
el.dayContent.addEventListener("click", async (ev) => {
  const target = ev.target.closest("[data-action]");
  if (!target) return;
  const ctx = getCurrentContext();
  if (!ctx) return;
  const { state, weekObj, dayObj } = ctx;
  const action = target.dataset.action;

  if (action === "toggle-block-done") {
    const blk = dayObj.blocks.find((b) => b.block_key === target.dataset.blockKey);
    if (!blk) return;
    const prev = state.logsByKey[blockLogKey(weekObj.week, dayObj.day_key, blk.block_key)];
    const nextDone = !(prev && prev.done === true);
    store.upsertLocalLog(
      buildBlockLogRecord({
        week: weekObj.week,
        dayKey: dayObj.day_key,
        blockKey: blk.block_key,
        blockTitle: blk.title,
        done: nextDone,
        visualRow: blk.visual_checkbox_row,
        visualTab: weekObj.visual_tab,
        expressMode: state.expressMode,
        altMode: state.altMode,
      }),
      { immediate: true }
    );
  } else if (action === "load-block-timer") {
    openAndLoadBlockTimer(target.dataset.blockKey);
  } else if (action === "toggle-cue") {
    const cid = target.dataset.cueId;
    if (ui.expandedCues.has(cid)) ui.expandedCues.delete(cid);
    else ui.expandedCues.add(cid);
    render(store.getState());
  } else if (action === "reveal-opt") {
    ui.showHiddenOptBlocks = true;
    render(store.getState());
  } else if (action === "hide-opt") {
    ui.showHiddenOptBlocks = false;
    render(store.getState());
  } else if (action === "fill-target") {
    const blkKey = target.dataset.blockKey;
    const rowIdx = Number(target.dataset.rowIdx);
    const blk = dayObj.blocks.find((b) => b.block_key === blkKey);
    const item = blk && blk.items.find((it) => it.row_idx === rowIdx);
    if (!blk || !item) return;
    const prev = state.logsByKey[exerciseLogKey(weekObj.week, dayObj.day_key, blkKey, rowIdx)] || {};
    store.upsertLocalLog(
      buildExerciseLogRecord({
        week: weekObj.week,
        dayKey: dayObj.day_key,
        blockKey: blkKey,
        rowIdx,
        exercise: item.exercise,
        actualLoad: target.dataset.fillVal,
        actualEffort: prev.actual_effort || "",
        notes: prev.notes || "",
        visualRow: item.visual_row,
        visualNotesRow: item.visual_notes_row,
        visualTab: weekObj.visual_tab,
        expressMode: state.expressMode,
        altMode: state.altMode,
      }),
      { immediate: false }
    );
  } else if (action === "open-ex-notes") {
    const blkKey = target.dataset.blockKey;
    const rowIdx = Number(target.dataset.rowIdx);
    const blk = dayObj.blocks.find((b) => b.block_key === blkKey);
    const item = blk && blk.items.find((it) => it.row_idx === rowIdx);
    if (!blk || !item) return;
    const prev = state.logsByKey[exerciseLogKey(weekObj.week, dayObj.day_key, blkKey, rowIdx)] || {};
    const isMultiItem = (blk.items || []).length > 1;
    openNotesModal({
      kind: "exercise",
      week: weekObj.week,
      dayKey: dayObj.day_key,
      blockKey: blkKey,
      rowIdx,
      title: isMultiItem ? blk.title : item.clean_name || item.display_title || item.exercise,
      subtitle: isMultiItem ? `${dayObj.short_label} · Shared block notes` : `${blk.title} · ${dayObj.short_label}`,
      initialText: prev.notes || "",
      quickTags: [],
    });
  } else if (action === "open-checkin-notes") {
    const prev = state.logsByKey[checkinLogKey(weekObj.week, dayObj.day_key)] || {};
    openNotesModal({
      kind: "checkin",
      week: weekObj.week,
      dayKey: dayObj.day_key,
      title: `Session Notes — ${dayObj.short_label || dayObj.label}`,
      subtitle: weekObj.label,
      initialText: prev.notes || "",
      quickTags: dayObj.quick_tags || [],
    });
  } else if (action === "checkin-status") {
    const prev = state.logsByKey[checkinLogKey(weekObj.week, dayObj.day_key)] || {};
    const nextStatus = prev.day_status === target.dataset.status ? "" : target.dataset.status;
    store.upsertLocalLog(
      buildCheckinLogRecord({
        week: weekObj.week,
        dayKey: dayObj.day_key,
        dayStatus: nextStatus,
        metrics: prev.metrics || {},
        feeling: prev.feeling ?? null,
        notes: prev.notes || "",
        visualRow: dayObj.visual_checkin_row,
        visualTab: weekObj.visual_tab,
        expressMode: state.expressMode,
        altMode: state.altMode,
      }),
      { immediate: false }
    );
  } else if (action === "checkin-metric") {
    const prev = state.logsByKey[checkinLogKey(weekObj.week, dayObj.day_key)] || {};
    const mKey = target.dataset.metricKey;
    const score = Number(target.dataset.score);
    const nextMetrics = { ...(prev.metrics || {}) };
    // Tapping an already selected score clears it back to blank (UNKNOWN)
    if (nextMetrics[mKey] === score) delete nextMetrics[mKey];
    else nextMetrics[mKey] = score;

    store.upsertLocalLog(
      buildCheckinLogRecord({
        week: weekObj.week,
        dayKey: dayObj.day_key,
        dayStatus: prev.day_status || "",
        metrics: nextMetrics,
        feeling: prev.feeling ?? null,
        notes: prev.notes || "",
        visualRow: dayObj.visual_checkin_row,
        visualTab: weekObj.visual_tab,
        expressMode: state.expressMode,
        altMode: state.altMode,
      }),
      { immediate: false }
    );
  } else if (action === "checkin-feeling") {
    const prev = state.logsByKey[checkinLogKey(weekObj.week, dayObj.day_key)] || {};
    const score = Number(target.dataset.score);
    const nextFeeling = prev.feeling === score ? null : score;
    store.upsertLocalLog(
      buildCheckinLogRecord({
        week: weekObj.week,
        dayKey: dayObj.day_key,
        dayStatus: prev.day_status || "",
        metrics: prev.metrics || {},
        feeling: nextFeeling,
        notes: prev.notes || "",
        visualRow: dayObj.visual_checkin_row,
        visualTab: weekObj.visual_tab,
        expressMode: state.expressMode,
        altMode: state.altMode,
      }),
      { immediate: false }
    );
  } else if (action === "sync-checkin-now") {
    const res = await store.flushOutbox();
    showToast(
      res && res.ok && res.pendingLeft === 0
        ? "Check-in saved & synced!"
        : "Saved locally — will retry when online"
    );
  } else if (action === "hr-sync-now") {
    await triggerHrSync({ includeAllTypes: false });
  } else if (action === "hr-open-picker") {
    openHrPickerModal();
  } else if (action === "hr-toggle-adjust") {
    const hrSession = store.getHrSessionForDay(weekObj.week, dayObj.day_key);
    if (!hrSession) return;
    ui.hrAdjustOpen = !ui.hrAdjustOpen;
    if (ui.hrAdjustOpen) {
      const metcon = getPrimaryMetconSegment(hrSession);
      const durMin = Math.max(2, Math.round((hrSession.duration_sec || 0) / 60));
      const startMin = metcon ? Math.round(metcon.start_offset_sec / 60) : Math.max(0, Math.round(durMin * 0.6));
      const endMin = metcon ? Math.round(metcon.end_offset_sec / 60) : Math.min(durMin, startMin + 12);
      ui.hrAdjustDraft = {
        sessionId: hrSession.hr_workout_id,
        startMin,
        endMin: Math.max(startMin + 1, endMin),
        linkedBlockKey: (metcon && metcon.linked_block_key) || "",
      };
    } else {
      ui.hrAdjustDraft = null;
    }
    render(store.getState());
  } else if (action === "hr-step-start" || action === "hr-step-end") {
    const hrSession = store.getHrSessionForDay(weekObj.week, dayObj.day_key);
    if (!hrSession || !ui.hrAdjustDraft) return;
    const durMin = Math.max(2, Math.round((hrSession.duration_sec || 0) / 60));
    const delta = Number(target.dataset.delta || 0);
    if (action === "hr-step-start") {
      ui.hrAdjustDraft.startMin = Math.max(0, Math.min(ui.hrAdjustDraft.endMin - 1, ui.hrAdjustDraft.startMin + delta));
    } else {
      ui.hrAdjustDraft.endMin = Math.max(ui.hrAdjustDraft.startMin + 1, Math.min(durMin, ui.hrAdjustDraft.endMin + delta));
    }
    const sel = document.getElementById("hr-adj-block");
    if (sel) ui.hrAdjustDraft.linkedBlockKey = sel.value;
    render(store.getState());
  } else if (action === "hr-save-segment") {
    const hrSession = store.getHrSessionForDay(weekObj.week, dayObj.day_key);
    if (!hrSession || !ui.hrAdjustDraft) return;
    const sel = document.getElementById("hr-adj-block");
    const linkedBlockKey = sel ? sel.value : ui.hrAdjustDraft.linkedBlockKey || "";
    const hrZones = (state.bundle && state.bundle.meta && state.bundle.meta.hr_zones) || null;
    const segs = applyManualMetconSegment(hrSession, {
      startMin: ui.hrAdjustDraft.startMin,
      endMin: ui.hrAdjustDraft.endMin,
      linkedBlockKey,
      hrZones,
    });
    ui.hrAdjustOpen = false;
    ui.hrAdjustDraft = null;
    store.updateHrSessionSegments(hrSession.hr_workout_id, segs);
    showToast("Metcon segment saved!");
  } else if (action === "hr-auto-segment") {
    const hrSession = store.getHrSessionForDay(weekObj.week, dayObj.day_key);
    if (!hrSession) return;
    const hrZones = (state.bundle && state.bundle.meta && state.bundle.meta.hr_zones) || null;
    const dayLogs = Object.values(state.logsByKey || {}).filter(
      (r) => r && Number(r.week) === Number(weekObj.week) && String(r.day_key) === String(dayObj.day_key)
    );
    const segs = detectWorkoutSegments(hrSession, { dayPlan: dayObj, dayLogs, hrZones });
    ui.hrAdjustOpen = false;
    ui.hrAdjustDraft = null;
    store.updateHrSessionSegments(hrSession.hr_workout_id, segs);
    showToast(segs.length ? "Re-detected Metcon segment" : "No Metcon segment auto-detected");
  } else if (action === "hr-clear-segment") {
    const hrSession = store.getHrSessionForDay(weekObj.week, dayObj.day_key);
    if (!hrSession) return;
    ui.hrAdjustOpen = false;
    ui.hrAdjustDraft = null;
    store.updateHrSessionSegments(hrSession.hr_workout_id, []);
    showToast("Metcon segment cleared");
  } else if (action === "hr-unlink") {
    const hrSession = store.getHrSessionForDay(weekObj.week, dayObj.day_key);
    if (!hrSession) return;
    ui.hrAdjustOpen = false;
    ui.hrAdjustDraft = null;
    store.unlinkHrSession(hrSession.hr_workout_id);
    showToast("HR workout unlinked from this day");
  }
});

// Interactive touch & pointer scrubbing on the inline SVG HR chart
el.dayContent.addEventListener("pointerdown", (ev) => {
  const wrap = ev.target.closest(".hr-chart-wrap");
  if (!wrap) return;
  if (typeof wrap.setPointerCapture === "function") {
    try {
      wrap.setPointerCapture(ev.pointerId);
    } catch {
      // ignore synthetic or unsupported pointer capture
    }
  }
  updateHrChartScrub(wrap, ev.clientX);
});

el.dayContent.addEventListener("pointermove", (ev) => {
  if (ev.buttons === 0 && ev.pointerType === "mouse") return;
  const wrap = ev.target.closest(".hr-chart-wrap");
  if (!wrap) return;
  updateHrChartScrub(wrap, ev.clientX);
});

function releaseHrScrubCapture(ev) {
  const wrap = ev.target && typeof ev.target.closest === "function" ? ev.target.closest(".hr-chart-wrap") : null;
  if (wrap && typeof wrap.releasePointerCapture === "function") {
    try {
      if (typeof wrap.hasPointerCapture !== "function" || wrap.hasPointerCapture(ev.pointerId)) {
        wrap.releasePointerCapture(ev.pointerId);
      }
    } catch {
      // ignore
    }
  }
}

el.dayContent.addEventListener("pointerup", releaseHrScrubCapture);
el.dayContent.addEventListener("pointercancel", releaseHrScrubCapture);

let suppressNextRender = false;
function runWithoutRender(fn) {
  suppressNextRender = true;
  try {
    return fn();
  } finally {
    suppressNextRender = false;
  }
}

// Exercise numeric input changes (debounced localStorage + background sync without re-rendering focused input!)
el.dayContent.addEventListener("input", (ev) => {
  const input = ev.target.closest("[data-log-field]");
  if (!input) return;
  const ctx = getCurrentContext();
  if (!ctx) return;
  const { state, weekObj, dayObj } = ctx;
  const blkKey = input.dataset.blockKey;
  const rowIdx = Number(input.dataset.rowIdx);
  const field = input.dataset.logField;
  const blk = dayObj.blocks.find((b) => b.block_key === blkKey);
  const item = blk && blk.items.find((it) => it.row_idx === rowIdx);
  if (!blk || !item) return;

  const prev = state.logsByKey[exerciseLogKey(weekObj.week, dayObj.day_key, blkKey, rowIdx)] || {};
  const storePrefix = input.dataset.storePrefix || "";
  const nextLoad = field === "actual_load" ? formatStoredLoad(input.value, storePrefix) : prev.actual_load || "";
  const nextEffort = field === "actual_effort" ? input.value : prev.actual_effort || "";

  // Temporarily avoid DOM clobber while typing inside input (always reset flag via try/finally)
  runWithoutRender(() => {
    store.upsertLocalLog(
      buildExerciseLogRecord({
        week: weekObj.week,
        dayKey: dayObj.day_key,
        blockKey: blkKey,
        rowIdx,
        exercise: item.exercise,
        actualLoad: nextLoad,
        actualEffort: nextEffort,
        notes: prev.notes || "",
        visualRow: item.visual_row,
        visualNotesRow: item.visual_notes_row,
        visualTab: weekObj.visual_tab,
        expressMode: state.expressMode,
        altMode: state.altMode,
      }),
      { immediate: false }
    );
  });
  // Still refresh just the sync status pill (preserving Demo / Sync Error rules)
  renderSyncPill(store.getState());
});

// Notes modal events
el.notesTextarea.addEventListener("input", () => {
  runWithoutRender(() => persistNotesDraft(false));
});

el.notesQuickTags.addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-quick-tag]");
  if (!btn) return;
  el.notesTextarea.value = appendQuickTag(el.notesTextarea.value, btn.dataset.quickTag);
  runWithoutRender(() => persistNotesDraft(false));
  el.notesTextarea.focus();
});

el.notesSaveBtn.addEventListener("click", () => {
  persistNotesDraft(true);
  closeNotesModal();
  render(store.getState());
  showToast("Notes saved");
});

el.notesCancelBtn.addEventListener("click", dismissNotesModal);

if (el.notesExpandBtn) {
  el.notesExpandBtn.addEventListener("click", () => {
    ui.notesExpanded = !ui.notesExpanded;
    el.notesSheet.classList.toggle("is-expanded", ui.notesExpanded);
    el.notesExpandBtn.setAttribute("aria-pressed", String(ui.notesExpanded));
    el.notesExpandBtn.textContent = ui.notesExpanded ? "⤡" : "⤢";
    syncNotesViewportHeight();
    el.notesTextarea.focus({ preventScroll: true });
  });
}

el.notesModal.addEventListener("click", (ev) => {
  if (ev.target === el.notesModal) {
    dismissNotesModal();
  }
});

if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", syncNotesViewportHeight);
  window.visualViewport.addEventListener("scroll", syncNotesViewportHeight);
}

// Settings modal events
el.btnSettings.addEventListener("click", () => {
  rememberModalTrigger();
  el.settingsFeedback.classList.add("hidden");
  renderSettingsMeta(store.getState());
  el.settingsModal.classList.remove("hidden");
});

el.settingsCloseBtn.addEventListener("click", () => closeModal(el.settingsModal));
el.settingsModal.addEventListener("click", (ev) => {
  if (ev.target === el.settingsModal) closeModal(el.settingsModal);
});

el.settingsRefreshBtn.addEventListener("click", async () => {
  el.settingsRefreshBtn.disabled = true;
  const ok = await store.refresh();
  el.settingsRefreshBtn.disabled = false;
  el.settingsFeedback.textContent = ok
    ? "Plan refreshed and outbox synced."
    : store.getState().syncError || "Refresh failed — offline cache kept.";
  el.settingsFeedback.classList.remove("hidden");
});

if (el.settingsReloadAppBtn) {
  el.settingsReloadAppBtn.addEventListener("click", async () => {
    if (!navigator.onLine) {
      showToast("You are offline — connect to check for app updates", 3200);
      return;
    }
    el.settingsReloadAppBtn.disabled = true;
    el.settingsReloadAppBtn.textContent = "Checking for update…";
    try {
      await store.flushOutbox().catch(() => {});
      if ("serviceWorker" in navigator) {
        const regs = ui.swReg ? [ui.swReg] : await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.update()));
      }
    } catch {
      // Proceed to reload when online even if SW update check throws
    }
    window.location.reload();
  });
}

if (el.updateBannerBtn) {
  el.updateBannerBtn.addEventListener("click", () => {
    window.location.reload();
  });
}

el.settingsCopyPairBtn.addEventListener("click", async () => {
  const url = store.buildQuickPairUrl(window.location.href);
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    el.settingsFeedback.textContent =
      "Quick-Pair link copied (includes your PIN — keep private)! Paste it in Safari or Chrome to pair instantly.";
  } catch {
    el.settingsFeedback.textContent = url;
  }
  el.settingsFeedback.classList.remove("hidden");
});

el.settingsDisconnectBtn.addEventListener("click", () => {
  const pending = getPendingCount();
  const confirmMsg =
    pending > 0
      ? `Disconnect this backend and clear local cached plan from this device? ${pending} unsynced ${
          pending === 1 ? "change" : "changes"
        } will be lost.`
      : "Disconnect this backend and clear local cached plan from this device?";
  if (!window.confirm(confirmMsg)) {
    return;
  }
  store.disconnect();
  closeModal(el.settingsModal);
  renderSetupProviders();
  showToast("Disconnected");
});

// Settings HR Adapter controls
if (el.hrAuthBannerClose) {
  el.hrAuthBannerClose.addEventListener("click", () => el.hrAuthBanner.classList.add("hidden"));
}

if (el.hrAdapterSelect) {
  el.hrAdapterSelect.addEventListener("change", () => {
    const st = store.getState();
    const id = el.hrAdapterSelect.value;
    renderHrAdapterFields(id, st.hrProviderId === id ? st.hrConfig || {} : {});
  });
}

if (el.settingsHrSaveBtn) {
  el.settingsHrSaveBtn.addEventListener("click", () => {
    const adapterId = el.hrAdapterSelect.value;
    const adapter = getHrAdapter(adapterId);
    if (!adapter) return;
    const cfg = {};
    for (const f of adapter.configFields) {
      const inp = document.getElementById(`hr-cfg-${f.key}`);
      cfg[f.key] = inp ? inp.value.trim() : "";
    }
    const check = adapter.validateConfig(cfg);
    if (!check.ok) {
      el.settingsHrFeedback.textContent = check.error;
      el.settingsHrFeedback.classList.remove("hidden");
      return;
    }
    store.setHrConfig(adapterId, cfg);
    el.settingsHrFeedback.textContent = "Heart Rate source saved! Copy your Quick-Pair Link if you use both Chrome and Home Screen.";
    el.settingsHrFeedback.classList.remove("hidden");
    showToast("Heart Rate source saved");
  });
}

if (el.settingsHrSyncBtn) {
  el.settingsHrSyncBtn.addEventListener("click", async () => {
    closeModal(el.settingsModal);
    await triggerHrSync({ includeAllTypes: false });
  });
}

if (el.settingsHrClearBtn) {
  el.settingsHrClearBtn.addEventListener("click", () => {
    store.clearHrConfig();
    el.settingsHrFeedback.textContent = "Heart Rate source cleared from this device.";
    el.settingsHrFeedback.classList.remove("hidden");
    showToast("Heart Rate source cleared");
  });
}

// HR Workout Picker Modal events
if (el.hrPickerCloseBtn) {
  el.hrPickerCloseBtn.addEventListener("click", () => closeModal(el.hrPickerModal));
}
if (el.hrPickerModal) {
  el.hrPickerModal.addEventListener("click", (ev) => {
    if (ev.target === el.hrPickerModal) closeModal(el.hrPickerModal);
  });
}
if (el.hrPickerAllTypes) {
  el.hrPickerAllTypes.addEventListener("change", () => {
    ui.hrPickerShowAll = Boolean(el.hrPickerAllTypes.checked);
    openHrPickerModal();
  });
}
if (el.hrPickerSyncBtn) {
  el.hrPickerSyncBtn.addEventListener("click", async () => {
    await triggerHrSync({ includeAllTypes: ui.hrPickerShowAll });
  });
}
if (el.hrPickerBody) {
  el.hrPickerBody.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-hr-pick-id]");
    if (!btn) return;
    const ctx = getCurrentContext();
    if (!ctx) return;
    store.matchHrSessionToDay(btn.dataset.hrPickId, ctx.weekObj.week, ctx.dayObj.day_key, {
      linkStatus: "manual",
      recomputeSegments: true,
    });
    closeModal(el.hrPickerModal);
    showToast("HR workout attached!");
  });
}

// Global keyboard accessibility: Escape dismisses the topmost open modal
document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  if (isModalOpen(el.notesModal)) {
    ev.preventDefault();
    dismissNotesModal();
  } else if (isModalOpen(el.hrPickerModal)) {
    ev.preventDefault();
    closeModal(el.hrPickerModal);
  } else if (isModalOpen(el.settingsModal)) {
    ev.preventDefault();
    closeModal(el.settingsModal);
  } else if (isModalOpen(el.benchmarksModal)) {
    ev.preventDefault();
    closeModal(el.benchmarksModal);
  }
});

function maybeBackgroundRefresh() {
  const st = store.getState();
  if (!st.providerId || st.providerId === "local-demo" || !navigator.onLine) return;
  const now = Date.now();
  if (now - ui.lastForegroundRefreshAt < FOREGROUND_REFRESH_COOLDOWN_MS) return;
  if (isModalOpen(el.notesModal)) return;
  ui.lastForegroundRefreshAt = now;
  store.refresh();
}

// Lifecycle: auto-flush outbox on hide, refresh plan/HR & check SW updates on resume across Chrome/Home Screen
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    store.flushOutbox();
  } else if (document.visibilityState === "visible") {
    if (ui.wakeLockEnabled) applyWakeLock(true);
    if (ui.swReg) ui.swReg.update().catch(() => {});
    if (getPendingCount() > 0) {
      store.flushOutbox();
    }
    maybeBackgroundRefresh();
  }
});

window.addEventListener("online", () => {
  store.flushOutbox();
  maybeBackgroundRefresh();
});

store.subscribe((nextState) => {
  if (suppressNextRender) {
    suppressNextRender = false;
    return;
  }
  render(nextState);
});

/* ---------------- Bootstrap ---------------- */

async function init() {
  const hadController = Boolean("serviceWorker" in navigator && navigator.serviceWorker.controller);

  applyTheme(getSavedTheme());
  renderSetupProviders();

  // Handle #pair=<base64url> quick-pair fragment and immediately scrub it from browser history
  if (window.location.hash && window.location.hash.startsWith("#pair=")) {
    const parsed = store.parseQuickPairHash(window.location.hash);
    if (window.history && window.history.replaceState) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
    if (parsed) {
      renderSetupProviders(parsed.providerId, parsed.config);
      try {
        const hrOpts =
          parsed.hrProviderId && parsed.hrConfig
            ? { hrProviderId: parsed.hrProviderId, hrConfig: parsed.hrConfig }
            : null;
        await store.connect(parsed.providerId, parsed.config, hrOpts);
        showToast(hrOpts ? "Paired backend + Heart Rate source!" : "Paired via Quick-Pair link!");
      } catch (err) {
        el.setupError.textContent = err && err.message ? err.message : String(err);
        el.setupError.classList.remove("hidden");
      }
    } else {
      const errMsg = "Invalid or corrupted Quick-Pair link. Please copy a fresh link from Settings.";
      el.setupError.textContent = errMsg;
      el.setupError.classList.remove("hidden");
      showToast(errMsg, 4000);
    }
  }

  // Synchronously detect & validate Google Health OAuth callback (scrubbing URL) without blocking first render
  const oauthTask = prepareHrOAuthCallbackOnBoot();

  render(store.getState());

  if (oauthTask && typeof oauthTask.run === "function") {
    // Non-blocking: first render is already painted
    oauthTask.run();
  } else if (!oauthTask) {
    // Background refresh when already paired (never blocks instant cached render!)
    const cur = store.getState();
    if (cur.providerId && cur.providerId !== "local-demo" && navigator.onLine) {
      ui.lastForegroundRefreshAt = Date.now();
      store.refresh();
    }
  }

  // Register Service Worker for offline shell caching & safe auto-activate updates across Chrome + Home Screen
  if ("serviceWorker" in navigator) {
    let reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || reloading) return;
      if (isAnyModalOpen() || isTimerRunning()) {
        showUpdateReadyBanner();
        return;
      }
      reloading = true;
      window.location.reload();
    });
    navigator.serviceWorker
      .register("./sw.js")
      .then((reg) => {
        ui.swReg = reg;
        reg.update().catch(() => {});
      })
      .catch(() => {});
  }
}

init();
