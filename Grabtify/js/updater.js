/* Grabtify — binary update checker + in-app updater.
 *
 * Compares the bundled command-line tools (yt-dlp, ffmpeg, deno) against the
 * latest upstream version and, on Windows, replaces them in place inside the
 * per-user tools folder (%LOCALAPPDATA%\Grabtify\bin). Nothing here needs
 * administrator rights any more: the tools live in the user's own profile, so
 * there is no UAC prompt, no elevation helper and no marker-file handshake.
 *
 * Tool URLs come from tools-manifest.txt at the plugin root, which install.bat
 * also reads — one file describes where each binary comes from.
 */
"use strict";

const https = require("https");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const tools = require("./tools");
const i18n = require("./i18n");

function t(key, vars) {
  return i18n.t(key, vars);
}

const IS_WIN = process.platform === "win32";
const UA = "Grabtify/1.0";
const REDIRECT_LIMIT = 6;
const DOWNLOAD_TRIES = 3;

// Mirrors tools-manifest.txt. Only used when that file is missing or damaged,
// so a broken package can still update itself.
const FALLBACK_MANIFEST = [
  {
    id: "yt-dlp",
    kind: "yt-dlp",
    url: "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe",
    fallback: "",
    zip: false,
    files: ["yt-dlp.exe"],
  },
  {
    id: "deno",
    kind: "deno",
    url: "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip",
    fallback: "https://dl.deno.land/release/{ver}/deno-x86_64-pc-windows-msvc.zip",
    zip: true,
    files: ["deno.exe"],
  },
  {
    id: "ffmpeg",
    kind: "ffmpeg",
    url: "https://github.com/GyanD/codexffmpeg/releases/download/{ver}/ffmpeg-{ver}-essentials_build.zip",
    fallback: "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
    zip: true,
    files: ["ffmpeg.exe", "ffprobe.exe"],
  },
];

// ------------------------------------------------------------ http helpers --
function openHttp(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      reject(e);
      return;
    }
    const mod = u.protocol === "http:" ? http : https;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === "http:" ? 80 : 443),
        path: u.pathname + u.search,
        method: "GET",
        headers: { "User-Agent": UA },
      },
      (res) => resolve(res)
    );
    req.setTimeout(timeoutMs || 30000, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

async function followRedirects(startUrl, onResponse) {
  let cur = startUrl;
  for (let i = 0; i < REDIRECT_LIMIT; i++) {
    const res = await openHttp(cur);
    const code = res.statusCode || 0;
    if (code >= 300 && code < 400 && res.headers.location) {
      res.resume();
      cur = new URL(res.headers.location, cur).toString();
      continue;
    }
    if (code >= 400) {
      res.resume();
      throw new Error("HTTP " + code);
    }
    await onResponse(res, cur);
    return;
  }
  throw new Error("too many redirects");
}

async function requestText(url) {
  let data = "";
  await followRedirects(url, async (res) => {
    res.setEncoding("utf8");
    for await (const chunk of res) data += chunk;
  });
  return data;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Downloads to <dest>.part, checks the received size against Content-Length,
// then renames into place. A truncated transfer fails instead of leaving a
// half-written binary that later "works" until it does not.
function downloadOnce(url, destPath, onProgress) {
  const part = destPath + ".part";
  try {
    if (fs.existsSync(part)) fs.unlinkSync(part);
  } catch (e) {
    // ignore
  }
  return followRedirects(url, (res) => {
    return new Promise((resolve, reject) => {
      const total = parseInt(res.headers["content-length"] || "0", 10) || 0;
      let got = 0;
      let lastPct = -1;
      let settled = false;
      const out = fs.createWriteStream(part);
      function fail(err) {
        if (settled) return;
        settled = true;
        try { out.destroy(); } catch (e) { /* ignore */ }
        try { res.destroy(); } catch (e) { /* ignore */ }
        reject(err);
      }
      res.on("data", (chunk) => {
        got += chunk.length;
        if (total > 0 && typeof onProgress === "function") {
          const pct = Math.min(100, Math.round((got / total) * 100));
          if (pct !== lastPct) {
            lastPct = pct;
            onProgress(pct);
          }
        }
      });
      res.on("error", fail);
      out.on("error", fail);
      out.on("finish", () => {
        if (settled) return;
        if (got === 0) return fail(new Error("empty download"));
        if (total > 0 && got < total) {
          return fail(new Error("incomplete download (" + got + " of " + total + " bytes)"));
        }
        settled = true;
        try {
          fs.renameSync(part, destPath);
        } catch (e) {
          reject(e);
          return;
        }
        resolve();
      });
      res.pipe(out);
    });
  });
}

async function downloadFile(url, destPath, onProgress) {
  try {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
  } catch (e) {
    // createWriteStream below will report the real problem
  }
  let lastErr = null;
  for (let attempt = 1; attempt <= DOWNLOAD_TRIES; attempt++) {
    try {
      await downloadOnce(url, destPath, onProgress);
      return;
    } catch (e) {
      lastErr = e;
      try {
        if (fs.existsSync(destPath + ".part")) fs.unlinkSync(destPath + ".part");
      } catch (e2) {
        // ignore
      }
      if (attempt < DOWNLOAD_TRIES) await sleep(1000 * attempt);
    }
  }
  throw lastErr;
}

// Reads the release tag out of the redirect chain of a "latest/download" URL
// (github.com/.../releases/latest/download/x -> .../releases/download/<tag>/x).
// This replaces the REST API entirely: the API is limited to 60 requests/hour
// per IP and a failed lookup used to blank out every tool at once.
async function releaseTag(downloadUrl) {
  const chain = [downloadUrl];
  let cur = downloadUrl;
  for (let i = 0; i < REDIRECT_LIMIT; i++) {
    const res = await openHttp(cur);
    const code = res.statusCode || 0;
    const loc = res.headers.location;
    try { res.destroy(); } catch (e) { /* ignore */ }
    if (code >= 300 && code < 400 && loc) {
      cur = new URL(loc, cur).toString();
      chain.push(cur);
      continue;
    }
    if (code >= 400) throw new Error("HTTP " + code);
    break;
  }
  for (const u of chain) {
    const m = /\/releases\/download\/([^/]+)\//.exec(u);
    if (m) return decodeURIComponent(m[1]);
  }
  throw new Error("no release tag");
}

// How to ask each tool for its latest version.
const LATEST_STRATEGY = {
  "yt-dlp": (cfg) => releaseTag(cfg.url),
  deno: (cfg) =>
    releaseTag(cfg.url).catch(() =>
      requestText("https://dl.deno.land/release-latest.txt").then((s) => {
        const v = s.trim();
        if (!/^v?\d/.test(v)) throw new Error("no version");
        return v;
      })
    ),
  ffmpeg: () =>
    requestText("https://www.gyan.dev/ffmpeg/builds/release-version").then((s) => {
      const v = s.trim();
      if (!/^\d/.test(v)) throw new Error("no version");
      return v;
    }),
};

// --------------------------------------------------------------- manifest --
const MANIFEST_NAME = "tools-manifest.txt";

function parseManifest(text) {
  const rows = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.charAt(0) === "#") continue;
    const f = line.split("|");
    if (f.length < 6) continue;
    const id = f[0].trim();
    const kind = f[1].trim();
    const url = f[2].trim();
    const fallback = f[3].trim();
    const zip = f[4].trim() === "1";
    const files = f[5].split(",").map((s) => s.trim()).filter(Boolean);
    if (!id || !kind || !url || !files.length) continue;
    rows.push({ id: id, kind: kind, url: url, fallback: fallback, zip: zip, files: files });
  }
  return rows;
}

function loadManifest() {
  try {
    const p = path.join(tools.pluginRoot(), MANIFEST_NAME);
    if (fs.existsSync(p)) {
      const rows = parseManifest(fs.readFileSync(p, "utf-8"));
      if (rows.length) return rows;
    }
  } catch (e) {
    // fall through to the built-in copy
  }
  return FALLBACK_MANIFEST.map((r) =>
    Object.assign({}, r, { files: r.files.slice() })
  );
}

function buildSources(rows) {
  const out = {};
  for (const row of rows) {
    out[row.id] = Object.assign({}, row, {
      latest: () => {
        const strategy = LATEST_STRATEGY[row.kind];
        if (!strategy) return Promise.reject(new Error("unknown tool kind: " + row.kind));
        return strategy(row);
      },
    });
  }
  return out;
}

const LATEST_SOURCES = buildSources(loadManifest());
const TOOL_IDS = Object.keys(LATEST_SOURCES);

// --------------------------------------------------------------- zip/unzip --
// "tar" can resolve to GNU tar (Git for Windows' usr\bin): it cannot read zip
// at all, and it mistakes the "C:" in an absolute archive path for a remote
// host ("Cannot connect to C: resolve failed"). So tar runs from the archive's
// own folder with a bare file name, and any failure falls back to PowerShell's
// Expand-Archive, which always handles zip.
function runTar(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    let err = "";
    let proc;
    try {
      proc = spawn("tar", ["-xf", path.basename(zipPath), "-C", destDir], {
        cwd: path.dirname(zipPath),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      reject(e);
      return;
    }
    proc.stderr.on("data", (d) => { err += d; });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("tar exit " + code + ": " + err.trim()));
    });
  });
}

// Single-quoted PowerShell strings are literal: a quote inside the path is
// escaped by doubling it.
function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function runExpandArchive(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    let err = "";
    let proc;
    const script =
      "Expand-Archive -LiteralPath " + psQuote(zipPath) +
      " -DestinationPath " + psQuote(destDir) + " -Force";
    try {
      proc = spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
      );
    } catch (e) {
      reject(e);
      return;
    }
    proc.stderr.on("data", (d) => { err += d; });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("Expand-Archive exit " + code + ": " + err.trim()));
    });
  });
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  return runTar(zipPath, destDir).catch((tarErr) =>
    runExpandArchive(zipPath, destDir).catch((psErr) => {
      throw new Error(
        "could not extract " + path.basename(zipPath) + " (" +
        tarErr.message + "; " + psErr.message + ")"
      );
    })
  );
}

function findFile(dir, name) {
  if (!fs.existsSync(dir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return null;
  }
  for (const e of entries) {
    if (e.isFile() && e.name.toLowerCase() === name) return path.join(dir, e.name);
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const found = findFile(path.join(dir, e.name), name);
    if (found) return found;
  }
  return null;
}

// ------------------------------------------------------------ version logic --
// Extract a comparable version string from a tool's --version output.
function parseVersion(kind, raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  let m = null;
  if (kind === "deno") {
    m = /(\d+\.\d+(?:\.\d+)*)/.exec(s);
  } else if (kind === "ffmpeg") {
    // Release builds print "ffmpeg version 8.1.2-...". Git/nightly builds print
    // "ffmpeg version N-119000-..." which we cannot compare against a release,
    // so those are treated as "unknown" (parseVersion returns null).
    m = /ffmpeg version (\d+(?:\.\d+)*)/.exec(s) || /^(\d+(?:\.\d+)*)/.exec(s);
  } else {
    m = /^([0-9][0-9.]*)/.exec(s) || /([0-9][0-9.]*)/.exec(s);
  }
  return m ? m[1] : null;
}

function tokenize(v) {
  return String(v)
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map((x) => parseInt(x, 10));
}

function versionCompare(a, b) {
  const ta = tokenize(a);
  const tb = tokenize(b);
  const n = Math.max(ta.length, tb.length);
  for (let i = 0; i < n; i++) {
    const x = ta[i] || 0;
    const y = tb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

// Returns true when a newer version exists, false when current, null when the
// installed version cannot be parsed (never guess on unparsable versions).
function isOutdated(kind, installed, latest) {
  const a = parseVersion(kind, installed);
  const b = parseVersion(kind, latest);
  if (a === null || b === null) return null;
  return versionCompare(a, b) < 0;
}

// Query the latest version for every bundled tool. A failed network lookup
// reports { err } for that tool instead of throwing, so one blocked endpoint
// never breaks the whole check.
async function latestVersions() {
  const out = [];
  for (const id of TOOL_IDS) {
    const cfg = LATEST_SOURCES[id];
    const info = tools.checkTool(id);
    const resolved = tools.resolveTool(id);
    const installed = info.ok ? info.version : "";
    const bundled = !!resolved.bundled;
    try {
      const latest = await cfg.latest();
      out.push({
        id: id,
        kind: cfg.kind,
        installed: installed,
        latest: latest,
        outdated: isOutdated(cfg.kind, installed, latest),
        bundled: bundled,
        err: "",
      });
    } catch (e) {
      out.push({
        id: id,
        kind: cfg.kind,
        installed: installed,
        latest: "",
        outdated: null,
        bundled: bundled,
        err: String((e && e.message) || e),
      });
    }
  }
  return out;
}

// ------------------------------------------------------------- in-app update --
function expandUrl(url, ver) {
  return String(url || "").replace(/\{ver\}/g, ver || "");
}

// Sources to try, in order. A primary URL that needs {ver} is skipped when the
// version lookup failed, so the fallback still gets its chance.
function buildCandidates(cfg, ver) {
  const out = [];
  for (const u of [cfg.url, cfg.fallback]) {
    if (!u) continue;
    if (u.indexOf("{ver}") !== -1 && !ver) continue;
    out.push(expandUrl(u, ver));
  }
  return out;
}

async function latestOrEmpty(cfg) {
  try {
    return await cfg.latest();
  } catch (e) {
    return "";
  }
}

// A backup exists for exactly one reason: undoing a copy that turns out to be
// broken. It is kept only long enough to verify the new binary and then dropped
// — an earlier version left <file>.bak behind forever, which parked the size of
// ffmpeg + deno (~330 MB) in the user's profile per update.
const BACKUP_SUFFIX = ".bak";
const STAGE_SUFFIX = ".new";

// Only files this plugin installs are ever swept, so anything else the user
// keeps in the tools folder is out of reach even if it ends in ".bak".
const TOOL_FILES = new Set(
  TOOL_IDS.reduce((acc, id) => acc.concat(LATEST_SOURCES[id].files), [])
    .map((f) => f.toLowerCase())
);

function dropFile(p) {
  try {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (e) {
    // locked or already gone
  }
}

// Cleans up after an update that was interrupted (panel killed, machine off,
// antivirus). Called at panel startup and before every update:
//  - <name>.new: half-written staging file, always dead weight -> delete.
//  - <name>.bak with <name> present: the update finished -> delete.
//  - <name>.bak with <name> missing: it died mid-swap, so the parked copy IS
//    the working tool -> put it back.
// Never throws; a locked file is simply retried next start.
function sweepBackups(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (e) {
    return;
  }
  for (const name of entries) {
    const lower = name.toLowerCase();
    const suffix = lower.endsWith(BACKUP_SUFFIX)
      ? BACKUP_SUFFIX
      : lower.endsWith(STAGE_SUFFIX) ? STAGE_SUFFIX : "";
    if (!suffix || !TOOL_FILES.has(lower.slice(0, -suffix.length))) continue;
    const full = path.join(dir, name);
    const dst = full.slice(0, -suffix.length);
    try {
      if (suffix === STAGE_SUFFIX || fs.existsSync(dst)) fs.unlinkSync(full);
      else fs.renameSync(full, dst);
    } catch (e) {
      // ignore — another process may hold it
    }
  }
}

// Proves every swapped file starts, using each one's own version syntax.
// Checking the tool id alone would leave ffprobe.exe — the probe the panel
// relies on — unverified, because resolveTool() never picks it.
// Returns the first failure as { ok: false, file, err }, or { ok: true }.
function verifyInstalled(pairs) {
  for (const pair of pairs) {
    const name = path.basename(pair.dst);
    const chk = tools.checkPath(pair.dst, name.replace(/\.[^.]+$/, ""));
    if (!chk.ok) return { ok: false, file: name, err: chk.err || "?" };
  }
  return { ok: true };
}

// Installs the new binaries and verifies each of them by running its version
// command.
//
// The copy lands in <file>.new first and is swapped in with two renames, so the
// live file name is never absent while 150 MB are being written: with the old
// copy parked first, a slow or interrupted copy left resolveTool() falling back
// to a stale ProgramData copy or PATH for the duration. A failed verification
// puts the previous binary back; success drops the backup, leaving bin/ with
// nothing but the current binaries.
function applyWithRollback(id, pairs) {
  const applied = [];

  function restore() {
    for (let i = applied.length - 1; i >= 0; i--) {
      const b = applied[i];
      dropFile(b.dst);
      try {
        if (b.had) fs.renameSync(b.bak, b.dst);
      } catch (e) {
        // the .bak survives; sweepBackups() retries at the next start
      }
    }
  }

  try {
    for (const pair of pairs) {
      const name = path.basename(pair.dst);
      const bak = pair.dst + BACKUP_SUFFIX;
      const stage = pair.dst + STAGE_SUFFIX;
      dropFile(bak); // a stale backup would block the swap
      try {
        fs.copyFileSync(pair.src, stage);
      } catch (e) {
        dropFile(stage);
        throw new Error(t("updates.locked", [name, e.message]));
      }
      const had = fs.existsSync(pair.dst);
      try {
        if (had) fs.renameSync(pair.dst, bak);
        fs.renameSync(stage, pair.dst);
      } catch (e) {
        if (had) {
          try { fs.renameSync(bak, pair.dst); } catch (e2) { /* sweep retries */ }
        }
        dropFile(stage);
        throw new Error(t("updates.locked", [name, e.message]));
      }
      applied.push({ dst: pair.dst, bak: bak, had: had });
    }
    const chk = verifyInstalled(pairs);
    if (!chk.ok) throw new Error(t("updates.verifyFailed", [chk.file, chk.err]));
    for (const b of applied) dropFile(b.bak);
    return tools.checkTool(id);
  } catch (e) {
    restore();
    throw e;
  }
}

async function updateTool(id, workDir, onProgress) {
  const cfg = LATEST_SOURCES[id];
  const dl = path.join(workDir, id + (cfg.zip ? ".zip" : ".exe"));
  const ver = await latestOrEmpty(cfg);
  const urls = buildCandidates(cfg, ver);
  if (!urls.length) throw new Error("no download source for " + id);

  onProgress(id, "downloading", 0);
  let lastErr = null;
  let landed = false;
  for (const url of urls) {
    try {
      await downloadFile(url, dl, (pct) => onProgress(id, "downloading", pct));
      landed = true;
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!landed) throw lastErr;

  let srcFiles;
  if (cfg.zip) {
    onProgress(id, "extracting", null);
    const exDir = path.join(workDir, id);
    fs.mkdirSync(exDir, { recursive: true });
    await extractZip(dl, exDir);
    srcFiles = cfg.files.map((f) => findFile(exDir, f)).filter(Boolean);
  } else {
    srcFiles = [dl];
  }
  if (srcFiles.length !== cfg.files.length) {
    throw new Error(t("updates.missingFile", [id]));
  }

  onProgress(id, "applying", null);
  const binDir = tools.toolsDir();
  fs.mkdirSync(binDir, { recursive: true });
  const pairs = srcFiles.map((src, i) => ({
    src: src,
    dst: path.join(binDir, cfg.files[i]),
  }));
  const chk = applyWithRollback(id, pairs);
  onProgress(id, "done", null);
  return chk;
}

async function updateTools(ids, onProgress) {
  if (!IS_WIN) {
    return { winError: t("updates.macManual") };
  }
  const list = (ids || []).filter((id) => TOOL_IDS.indexOf(id) !== -1);
  const results = {};
  if (!list.length) return { results: results };
  const workDir = path.join(os.tmpdir(), "grabtify-update");
  try {
    // Retire whatever an interrupted run left behind before parking new ones.
    sweepBackups(tools.toolsDir());
    if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
    fs.mkdirSync(workDir, { recursive: true });
    for (const id of list) {
      try {
        const chk = await updateTool(id, workDir, onProgress);
        results[id] = { ok: chk.ok, version: chk.version, err: chk.err };
      } catch (e) {
        if (onProgress) onProgress(id, "failed", null);
        results[id] = { ok: false, version: "", err: String((e && e.message) || e) };
      }
    }
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
  return { results: results };
}

module.exports = {
  TOOL_IDS,
  LATEST_SOURCES,
  MANIFEST_NAME,
  parseManifest,
  loadManifest,
  parseVersion,
  versionCompare,
  isOutdated,
  latestVersions,
  updateTools,
  applyWithRollback,
  sweepBackups,
  extractZip,
  psQuote,
  releaseTag,
  requestText,
  downloadFile,
  IS_WIN,
};
