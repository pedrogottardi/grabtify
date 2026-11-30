/* Grabtify — self-update for the plugin itself.
 *
 * The bundled command-line tools live in %LOCALAPPDATA%\Grabtify\bin and are
 * replaced in place by js/updater.js without any prompt. The plugin's own files
 * are different: they sit in Resolve's Workflow Integration Plugins folder under
 * %PROGRAMDATA%, which only an elevated process may write.
 *
 * There are no GitHub releases here — the repository is the distribution: a
 * .bat that copies the files in Grabtify/ into place. So this module never
 * copies anything itself. It reads the version the repository declares, and on
 * update downloads the same zip GitHub hands out as "Download ZIP" and runs the
 * install.bat inside it, elevated. One install path: the installer users run by
 * hand, which is idempotent and keeps WorkflowIntegration.node.
 *
 * Publishing a version therefore means bumping "version" in Grabtify/package.json
 * (and <Version> in manifest.xml, which Resolve displays) and pushing to main.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const tools = require("./tools");
const updater = require("./updater");
const i18n = require("./i18n");

function t(key, vars) {
  return i18n.t(key, vars);
}

// Public repository the update comes from; a fork only has to change it here.
const REPO = "pedrogottardi/grabtify";
const BRANCH = "main";

// Mutable so a test harness can point it at a local server, like
// updater.LATEST_SOURCES.
const SOURCES = {
  // The declared version. raw.githubusercontent is a CDN, not the REST API, so
  // the 60 requests/hour limit never applies to update checks.
  manifest:
    "https://raw.githubusercontent.com/" + REPO + "/" + BRANCH + "/Grabtify/package.json",
  // Exactly the repository zip: install.bat at the root plus Grabtify/ inside,
  // which is the layout install.bat itself requires.
  archive: "https://github.com/" + REPO + "/archive/refs/heads/" + BRANCH + ".zip",
  page: "https://github.com/" + REPO,
};

// Version of the copy that is actually running: package.json travels with the
// plugin, so it is bumped once per release and read from disk at check time.
function currentVersion() {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(tools.pluginRoot(), "package.json"), "utf-8")
    );
    return String(pkg.version || "0").trim() || "0";
  } catch (e) {
    return "0";
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

// Version declared by the repository's main branch. The query string keeps the
// CDN from answering a cached copy right after a release was pushed.
async function latestVersion() {
  const text = await updater.requestText(
    SOURCES.manifest + (SOURCES.manifest.indexOf("?") === -1 ? "?" : "&") + "t=" + Date.now()
  );
  const pkg = parseJson(text);
  const version = pkg && String(pkg.version || "").trim();
  if (!version) throw new Error("unexpected package.json in the repository");
  return version;
}

// Same shape as one entry of updater.latestVersions(), so the panel renders the
// plugin row with the code it already has. Never throws: an unreachable host (or
// a repository with no package.json) reports { err } instead of breaking the
// whole check.
async function check() {
  const installed = currentVersion();
  const base = {
    id: "grabtify",
    installed: installed,
    latest: "",
    outdated: null,
    url: SOURCES.page,
    err: "",
  };
  try {
    const latest = await latestVersion();
    return Object.assign({}, base, {
      latest: latest,
      outdated: updater.versionCompare(installed, latest) < 0,
    });
  } catch (e) {
    return Object.assign({}, base, { err: String((e && e.message) || e) });
  }
}

// install.bat only works from the layout it ships with: itself at the root and
// the plugin in Grabtify/. A tree without that pair is not an installer we can
// hand off to.
function findInstaller(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return null;
  }
  const bat = path.join(dir, "install.bat");
  if (
    fs.existsSync(bat) &&
    fs.existsSync(path.join(dir, "Grabtify", "manifest.xml"))
  ) {
    return bat;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findInstaller(path.join(dir, entry.name));
    if (found) return found;
  }
  return null;
}

// Starts the installer with administrator rights. Start-Process returns as soon
// as the console is up, so this resolves while the install is still running —
// the user closes Resolve and lets the console finish.
function launchInstaller(installer) {
  return new Promise((resolve, reject) => {
    const script =
      "Start-Process -FilePath " + updater.psQuote(installer) +
      " -WorkingDirectory " + updater.psQuote(path.dirname(installer)) +
      " -Verb RunAs";
    let err = "";
    let proc;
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
      // Declining the UAC prompt lands here with PowerShell's own message.
      else reject(new Error(err.trim() || "elevation failed (exit " + code + ")"));
    });
  });
}

async function install() {
  if (!updater.IS_WIN) throw new Error(t("updates.macManual"));
  const workDir = path.join(os.tmpdir(), "grabtify-plugin-update");
  const zipPath = path.join(workDir, "grabtify.zip");
  const exDir = path.join(workDir, "pkg");

  // Leftovers from a previous run are dead weight and would mix two builds:
  // drop them before downloading anything.
  try {
    if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
  } catch (e) {
    // a locked leftover is retried next time; the download would fail loudly
  }
  fs.mkdirSync(workDir, { recursive: true });

  await updater.downloadFile(SOURCES.archive, zipPath);
  await updater.extractZip(zipPath, exDir);

  const installer = findInstaller(exDir);
  if (!installer) throw new Error(t("updates.pluginInstallerMissing"));

  // The extracted tree is deliberately kept: the elevated installer reads it
  // after this function returns.
  await launchInstaller(installer);
  return { ok: true, version: await latestVersion().catch(() => "") };
}

module.exports = {
  REPO,
  BRANCH,
  SOURCES,
  currentVersion,
  latestVersion,
  check,
  findInstaller,
  install,
};
