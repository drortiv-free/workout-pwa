#!/usr/bin/env node
/**
 * Zero-dependency repo verification runner for pre-commit, pre-push, and local CI.
 * Runs cleanly on Node 20+ across Windows (PowerShell/Git Bash), macOS, and Linux.
 *
 * Subcommands:
 *   node scripts/check.mjs syntax      Validate ESM (.js/.mjs), classic scripts (sw.js, Code.gs), and JSON
 *   node scripts/check.mjs staged      Check staged files for blocked private paths, large binaries, and PII/secrets
 *   node scripts/check.mjs pii         Run zero-PII, secret guard, precache sync, and starter-plan parity tests
 *   node scripts/check.mjs precache    Bidirectional docs/ vs docs/sw.js PRECACHE_ASSETS + manifest icons check
 *   node scripts/check.mjs plan        Validate starter-plan.json parity & canonical PlanBundle v1.0 schema
 *   node scripts/check.mjs test        Run all PWA & Apps Script unit tests (tests/test_*.mjs)
 *   node scripts/check.mjs openspec    Run strict OpenSpec validation when openspec/ and CLI are available
 *   node scripts/check.mjs coach       Run companion Python coaching tests when present on this machine
 *   node scripts/check.mjs pre-commit  Fast commit gate (<3s): staged + syntax + pii + precache + plan
 *   node scripts/check.mjs pre-push    Full push gate: staged + syntax + precache + plan + test + openspec + coach
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { normalizePlanBundle } from "../docs/src/providers/provider-interface.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const BLOCKED_STAGED_PREFIXES = ["openspec/", ".agents/", "node_modules/"];
const BLOCKED_STAGED_FILE_RE = /(?:^|\/)(?:\.env(?:\..+)?|.*\.local\..+)$/i;
const TEXT_EXT_RE = /\.(?:html|css|js|mjs|cjs|json|gs|md|sh|txt|yml|yaml|gitattributes|gitignore)$/i;
const MAX_STAGED_BYTES = 1024 * 1024; // 1 MB

// Constructed without literal sensitive tokens/names so this file scans cleanly too
const STAGED_SECRET_PATTERNS = [
  { label: "email address", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { label: "Google Sheet URL ID", re: /spreadsheets\/d\/[A-Za-z0-9_-]{20,}/ },
  {
    label: "bare Sheet/Drive ID assignment",
    re: /(?:sheet_id|spreadsheet_id|folder_id|tracker_sheet_id)\s*[:=]\s*["'][A-Za-z0-9_-]{25,}["']/i,
  },
  { label: "Apps Script deployment URL", re: /script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}/ },
  { label: "Google OAuth Client ID", re: /\b\d{10,}-[A-Za-z0-9]{10,}\.apps\.googleusercontent\.com\b/i },
  { label: "Google OAuth Client Secret", re: new RegExp("\\bGO" + "CSPX-[A-Za-z0-9_-]{16,}\\b") },
  { label: "Google API Key", re: new RegExp("\\bAI" + "za[0-9A-Za-z_-]{35}\\b") },
  { label: "Google OAuth Access Token", re: new RegExp("\\bya" + "29\\.[0-9A-Za-z._-]{20,}\\b") },
  { label: "Google OAuth Refresh Token", re: /\b1\/\/[0-9A-Za-z_-]{20,}\b/ },
  { label: "GitHub Token", re: new RegExp("\\b(?:gh" + "[pousr]_[A-Za-z0-9]{30,}|github_" + "pat_[A-Za-z0-9_]{20,})\\b") },
  { label: "Private Key block", re: new RegExp("-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRI" + "VATE KEY-----") },
  { label: "Quick-Pair fragment payload", re: /#pair=[A-Za-z0-9_-]{40,}/ },
  { label: "Windows user path", re: new RegExp("[A-Za-z]:[\\\\/]Use" + "rs[\\\\/]", "i") },
  { label: "Local GoogleDrive path", re: new RegExp("[A-Za-z]:[\\\\/]Google" + "Drive", "i") },
  { label: "POSIX user home path", re: new RegExp("(?:^|[\\s\"'`(])\\/(?:Use" + "rs|ho" + "me)\\/[A-Za-z0-9._-]+\\/") },
  { label: "Personal athlete name", re: new RegExp("\\bDr" + "or\\b", "i") },
];

function walkFiles(dir, predicate = () => true) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, predicate));
    } else if (predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function relPath(absPath) {
  return path.relative(REPO_ROOT, absPath).replace(/\\/g, "/");
}

function runCommand(cmd, args, { cwd = REPO_ROOT, inherit = true, env = process.env } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: inherit ? "inherit" : "pipe",
  });
  return res;
}

function checkSyntax() {
  const esmFiles = [
    ...walkFiles(path.join(REPO_ROOT, "docs", "src"), (_p, n) => /\.m?js$/i.test(n)),
    ...walkFiles(path.join(REPO_ROOT, "tests"), (_p, n) => /\.m?js$/i.test(n)),
    ...walkFiles(path.join(REPO_ROOT, "scripts"), (_p, n) => /\.m?js$/i.test(n)),
  ];

  for (const file of esmFiles) {
    const res = runCommand(process.execPath, ["--check", file], { inherit: false });
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || "").trim();
      throw new Error(`ESM syntax check failed for ${relPath(file)}:\n${detail}`);
    }
  }

  // Classic (non-module) scripts: Service Worker & Apps Script must parse cleanly without ESM import/export
  const classicScripts = [
    path.join(REPO_ROOT, "docs", "sw.js"),
    path.join(REPO_ROOT, "gas", "Code.gs"),
  ];
  for (const file of classicScripts) {
    if (!fs.existsSync(file)) continue;
    const src = fs.readFileSync(file, "utf8");
    try {
      new vm.Script(src, { filename: relPath(file) });
    } catch (err) {
      throw new Error(`Classic script syntax check failed for ${relPath(file)}: ${err.message}`);
    }
  }

  const jsonFiles = [
    path.join(REPO_ROOT, "package.json"),
    path.join(REPO_ROOT, "docs", "manifest.json"),
    path.join(REPO_ROOT, "docs", "starter-plan.json"),
    path.join(REPO_ROOT, "templates", "starter-plan.json"),
  ];
  for (const file of jsonFiles) {
    if (!fs.existsSync(file)) continue;
    try {
      JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      throw new Error(`Invalid JSON in ${relPath(file)}: ${err.message}`);
    }
  }

  return `${esmFiles.length} ESM, ${classicScripts.length} classic (sw.js/Code.gs), ${jsonFiles.length} JSON valid`;
}

function checkStagedFiles() {
  const gitRes = runCommand("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR"], {
    inherit: false,
  });
  if (gitRes.error || gitRes.status !== 0) {
    return "skipped (not in a git working tree or git unavailable)";
  }
  const staged = gitRes.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (staged.length === 0) {
    return "0 staged files";
  }

  for (const rel of staged) {
    const norm = rel.replace(/\\/g, "/");
    for (const prefix of BLOCKED_STAGED_PREFIXES) {
      if (norm.startsWith(prefix)) {
        throw new Error(`Blocked private/ignored path staged for commit: ${norm}`);
      }
    }
    if (BLOCKED_STAGED_FILE_RE.test(norm)) {
      throw new Error(`Blocked local/env secret file staged for commit: ${norm}`);
    }

    const abs = path.join(REPO_ROOT, norm);
    if (fs.existsSync(abs) && !norm.startsWith("docs/icons/")) {
      const size = fs.statSync(abs).size;
      if (size > MAX_STAGED_BYTES) {
        throw new Error(
          `Staged file exceeds 1 MB limit (${(size / 1024 / 1024).toFixed(2)} MB): ${norm}`
        );
      }
    }

    const isHookFile = norm.startsWith(".githooks/");
    if (TEXT_EXT_RE.test(norm) || isHookFile) {
      // Read exact staged blob from git index so unstaged edits don't hide staged leaks
      const blobRes = runCommand("git", ["show", `:${norm}`], { inherit: false });
      const content =
        blobRes.status === 0
          ? blobRes.stdout
          : fs.existsSync(abs)
            ? fs.readFileSync(abs, "utf8")
            : "";

      if (isHookFile && content.includes("\r\n")) {
        throw new Error(`Git hook file must use LF line endings (found CRLF): ${norm}`);
      }

      for (const { label, re } of STAGED_SECRET_PATTERNS) {
        if (re.test(content)) {
          throw new Error(`Staged file ${norm} matched forbidden pattern (${label})`);
        }
      }
    }
  }

  return `${staged.length} staged file(s) clean`;
}

function checkPrecacheSync() {
  const docsDir = path.join(REPO_ROOT, "docs");
  const swPath = path.join(docsDir, "sw.js");
  const swSrc = fs.readFileSync(swPath, "utf8");
  const match = swSrc.match(/PRECACHE_ASSETS\s*=\s*\[([\s\S]*?)\];/);
  if (!match) {
    throw new Error("PRECACHE_ASSETS array not found in docs/sw.js");
  }

  const listed = [...match[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
  const listedSet = new Set(listed.filter((rel) => rel !== "./"));

  const diskFiles = walkFiles(docsDir)
    .map((abs) => "./" + path.relative(docsDir, abs).replace(/\\/g, "/"))
    .filter((rel) => rel !== "./sw.js");
  const diskSet = new Set(diskFiles);

  const missingOnDisk = [...listedSet].filter((rel) => !diskSet.has(rel));
  const missingFromPrecache = [...diskSet].filter((rel) => !listedSet.has(rel));

  if (missingOnDisk.length > 0) {
    throw new Error(`docs/sw.js PRECACHE_ASSETS references missing files: ${missingOnDisk.join(", ")}`);
  }
  if (missingFromPrecache.length > 0) {
    throw new Error(
      `Files in docs/ missing from docs/sw.js PRECACHE_ASSETS: ${missingFromPrecache.join(", ")}`
    );
  }

  // Verify manifest.json icons exist
  const manifest = JSON.parse(fs.readFileSync(path.join(docsDir, "manifest.json"), "utf8"));
  const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
  if (icons.length === 0) {
    throw new Error("docs/manifest.json has no icons defined");
  }
  for (const icon of icons) {
    const iconAbs = path.resolve(docsDir, String(icon.src || ""));
    if (!fs.existsSync(iconAbs)) {
      throw new Error(`docs/manifest.json icon missing on disk: ${icon.src}`);
    }
  }

  return `${listedSet.size} precached assets in exact bidirectional sync + ${icons.length} manifest icons verified`;
}

function checkStarterPlan() {
  const docsPlanPath = path.join(REPO_ROOT, "docs", "starter-plan.json");
  const tplPlanPath = path.join(REPO_ROOT, "templates", "starter-plan.json");
  const docsRaw = fs.readFileSync(docsPlanPath, "utf8").replace(/\r\n/g, "\n");
  const tplRaw = fs.readFileSync(tplPlanPath, "utf8").replace(/\r\n/g, "\n");

  if (docsRaw !== tplRaw) {
    throw new Error("docs/starter-plan.json and templates/starter-plan.json have drifted out of parity");
  }

  const parsed = JSON.parse(docsRaw);
  const norm = normalizePlanBundle(parsed);
  if (!norm.weeks.length) {
    throw new Error("starter-plan.json must contain at least one week");
  }
  for (const wk of norm.weeks) {
    if (!Array.isArray(wk.days) || wk.days.length === 0) {
      throw new Error(`starter-plan.json week ${wk.week} must contain at least one day`);
    }
    for (const day of wk.days) {
      if (!day.day_key || !Array.isArray(day.blocks) || day.blocks.length === 0) {
        throw new Error(`starter-plan.json day '${day.day_key}' must contain at least one block`);
      }
      for (const blk of day.blocks) {
        if (!blk.block_key || !blk.title || !Array.isArray(blk.items) || blk.items.length === 0) {
          throw new Error(`starter-plan.json block '${blk.block_key}' on '${day.day_key}' is missing items`);
        }
      }
    }
  }

  return `PlanBundle v${norm.schema_version} valid (${norm.weeks.length} wk, ${norm.weeks[0].days.length} days, docs/templates in parity)`;
}

function checkPiiTests() {
  const target = path.join(REPO_ROOT, "tests", "test_zero_pii.mjs");
  const res = runCommand(process.execPath, ["--test", target], { inherit: true });
  if (res.status !== 0) {
    throw new Error("tests/test_zero_pii.mjs failed");
  }
  return "zero-PII & repo hygiene test suite passed";
}

function runAllNodeTests() {
  const testsDir = path.join(REPO_ROOT, "tests");
  const testFiles = fs
    .readdirSync(testsDir)
    .filter((name) => /^test_.*\.mjs$/i.test(name))
    .sort()
    .map((name) => path.join(testsDir, name));

  if (testFiles.length === 0) {
    throw new Error("No test_*.mjs files found in tests/");
  }

  const res = runCommand(process.execPath, ["--test", ...testFiles], { inherit: true });
  if (res.status !== 0) {
    throw new Error(`Node unit tests failed (exit ${res.status})`);
  }
  return `${testFiles.length} test files passed`;
}

function resolveOpenSpecInvocation() {
  // 1. Direct Node entrypoint from Windows global npm prefix (bypasses PowerShell .ps1 policy & cmd.exe)
  const npmRoots = [];
  if (process.env.APPDATA) {
    npmRoots.push(path.join(process.env.APPDATA, "npm"));
  }
  npmRoots.push(path.join(os.homedir(), ".npm-global", "lib"));
  for (const root of npmRoots) {
    const jsEntry = path.join(root, "node_modules", "@fission-ai", "openspec", "bin", "openspec.js");
    if (fs.existsSync(jsEntry)) {
      return { cmd: process.execPath, argsPrefix: [jsEntry] };
    }
  }

  // 2. Fallback to openspec on PATH (POSIX or cmd shim)
  const pathEntries = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    const jsEntry = path.join(dir, "node_modules", "@fission-ai", "openspec", "bin", "openspec.js");
    if (fs.existsSync(jsEntry)) {
      return { cmd: process.execPath, argsPrefix: [jsEntry] };
    }
    if (process.platform !== "win32") {
      const bin = path.join(dir, "openspec");
      if (fs.existsSync(bin)) {
        return { cmd: bin, argsPrefix: [] };
      }
    } else {
      const cmdShim = path.join(dir, "openspec.cmd");
      if (fs.existsSync(cmdShim)) {
        return { cmd: "cmd.exe", argsPrefix: ["/d", "/s", "/c", cmdShim] };
      }
    }
  }
  return null;
}

function checkOpenSpec() {
  const openspecDir = path.join(REPO_ROOT, "openspec");
  if (!fs.existsSync(openspecDir)) {
    return "skipped (openspec/ directory not present)";
  }
  const inv = resolveOpenSpecInvocation();
  if (!inv) {
    return "skipped (openspec CLI not installed)";
  }
  const res = runCommand(inv.cmd, [...inv.argsPrefix, "validate", "--all", "--strict"], {
    inherit: true,
  });
  if (res.status !== 0) {
    throw new Error("OpenSpec strict validation failed");
  }
  return "openspec validate --all --strict passed";
}

function resolvePythonCommand() {
  if (process.platform === "win32") {
    const candidates = ["py"];
    if (process.env.LOCALAPPDATA) {
      const launcher = path.join(process.env.LOCALAPPDATA, "Programs", "Python", "Launcher", "py.exe");
      if (fs.existsSync(launcher)) candidates.push(launcher);
    }
    for (const pyCmd of candidates) {
      const probe = runCommand(pyCmd, ["--version"], { inherit: false });
      if (!probe.error && probe.status === 0) return pyCmd;
    }
    return null;
  }

  for (const pyCmd of ["python3", "python"]) {
    const probe = runCommand(pyCmd, ["--version"], { inherit: false });
    if (!probe.error && probe.status === 0) return pyCmd;
  }
  return null;
}

function resolveCoachScriptsDir() {
  if (process.env.COACH_TESTS_DIR && fs.existsSync(process.env.COACH_TESTS_DIR)) {
    return path.resolve(process.env.COACH_TESTS_DIR);
  }
  const pluginsDir = path.join(os.homedir(), ".gemini", "config", "plugins");
  if (!fs.existsSync(pluginsDir)) return null;

  for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const scriptsDir = path.join(pluginsDir, entry.name, "scripts");
    if (
      fs.existsSync(path.join(scriptsDir, "sync_gsheet.py")) &&
      fs.existsSync(path.join(scriptsDir, "test_sync_app_plan.py"))
    ) {
      return scriptsDir;
    }
  }
  return null;
}

function checkCoachTests() {
  if (process.env.SKIP_COACH_TESTS === "1") {
    return "skipped (SKIP_COACH_TESTS=1)";
  }
  const scriptsDir = resolveCoachScriptsDir();
  if (!scriptsDir) {
    return "skipped (companion coaching plugin not present on this machine)";
  }
  const pyCmd = resolvePythonCommand();
  if (!pyCmd) {
    return "skipped (Python runtime not found)";
  }
  const res = runCommand(pyCmd, ["-m", "unittest", "discover", "-s", scriptsDir, "-p", "test_*.py"], {
    cwd: scriptsDir,
    inherit: true,
  });
  if (res.status !== 0) {
    throw new Error("Companion coaching Python unit tests failed");
  }
  return "companion Python coaching tests passed";
}

function runSteps(label, steps) {
  const started = Date.now();
  console.log(`\n[check] Running ${label}...`);
  for (const [name, fn] of steps) {
    const t0 = Date.now();
    const summary = fn();
    const ms = Date.now() - t0;
    console.log(`[check] PASS ${name} (${ms}ms) — ${summary}`);
  }
  console.log(`[check] ${label} OK in ${Date.now() - started}ms\n`);
}

const cmd = String(process.argv[2] || "test").trim().toLowerCase();

const COMMANDS = {
  syntax: [["syntax", checkSyntax]],
  staged: [["staged", checkStagedFiles]],
  pii: [["pii", checkPiiTests]],
  precache: [["precache", checkPrecacheSync]],
  plan: [["plan", checkStarterPlan]],
  test: [["test", runAllNodeTests]],
  openspec: [["openspec", checkOpenSpec]],
  coach: [["coach", checkCoachTests]],
  "pre-commit": [
    ["staged", checkStagedFiles],
    ["syntax", checkSyntax],
    ["pii", checkPiiTests],
    ["precache", checkPrecacheSync],
    ["plan", checkStarterPlan],
  ],
  "pre-push": [
    ["staged", checkStagedFiles],
    ["syntax", checkSyntax],
    ["precache", checkPrecacheSync],
    ["plan", checkStarterPlan],
    ["test", runAllNodeTests],
    ["openspec", checkOpenSpec],
    ["coach", checkCoachTests],
  ],
};

if (!Object.prototype.hasOwnProperty.call(COMMANDS, cmd)) {
  console.error(`Unknown check command '${cmd}'. Valid commands: ${Object.keys(COMMANDS).join(", ")}`);
  process.exit(2);
}

try {
  runSteps(cmd, COMMANDS[cmd]);
} catch (err) {
  console.error(`\n[check] FAIL: ${err && err.message ? err.message : String(err)}\n`);
  process.exit(1);
}
