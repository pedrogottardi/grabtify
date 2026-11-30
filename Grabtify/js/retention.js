/* Grabtify plugin — disk housekeeping.
 *
 * Two leaks this module closes:
 *   1. %TEMP% scratch: the datamosh pre-pass leaves grabtify-mosh-*.avi behind
 *      when a job is cancelled or crashes, and the installers/updater leave
 *      grabtify-*.zip copies around.
 *   2. The download folder: every job writes a new file next to the previous
 *      ones. Only files this plugin recorded in its own index are ever pruned,
 *      so user files in the same folder are never touched.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const settings = require("./settings");

const INDEX_NAME = "jobs.json";
const INDEX_LIMIT = 200;

// Scratch names created by pipeline.js (mosh prep) and the installers/updater.
const TEMP_PREFIXES = ["grabtify-mosh-", "grabtify-update", "grabtify-ffmpeg", "grabtify-deno"];
// A running job or update may still be using these; only much older leftovers
// are removed, and this normally runs at panel startup.
const TEMP_MIN_AGE_MS = 10 * 60 * 1000;

function indexPath() {
  return path.join(path.dirname(settings.settingsPath()), INDEX_NAME);
}

function loadIndex() {
  try {
    const raw = JSON.parse(fs.readFileSync(indexPath(), "utf-8"));
    if (!Array.isArray(raw)) return [];
    return raw.filter((e) => e && typeof e.path === "string").slice(-INDEX_LIMIT);
  } catch (e) {
    return [];
  }
}

function saveIndex(list) {
  try {
    fs.writeFileSync(indexPath(), JSON.stringify(list.slice(-INDEX_LIMIT), null, 2), "utf-8");
  } catch (e) {
    // best effort — housekeeping must never break a job
  }
}

// Records a successfully imported file. Kept after the fact even if the user
// deletes it, so the index always reflects "what this plugin produced".
function recordJob(filePath) {
  const p = String(filePath || "");
  if (!p) return;
  const list = loadIndex().filter((e) => e.path !== p);
  list.push({ path: p, at: Date.now() });
  saveIndex(list);
}

// Deletes the oldest recorded files beyond `keep` (0 = keep everything).
// Returns the paths actually removed.
function pruneJobs(keep) {
  const limit = typeof keep === "number" ? keep : Number(keep);
  if (!isFinite(limit) || limit <= 0) return [];
  const list = loadIndex();
  if (list.length <= limit) return [];
  const sorted = list.slice().sort((a, b) => (b.at || 0) - (a.at || 0));
  const keepSet = sorted.slice(0, limit);
  const dropSet = sorted.slice(limit);
  const removed = [];
  for (const entry of dropSet) {
    try {
      if (fs.existsSync(entry.path)) {
        fs.unlinkSync(entry.path);
        removed.push(entry.path);
      }
    } catch (e) {
      // locked or already gone — drop the entry anyway, the file is not ours
    }
  }
  saveIndex(keepSet);
  return removed;
}

// Removes stale scratch entries from the temp folder. Never throws.
function cleanupTemp(maxAgeMs) {
  const age = typeof maxAgeMs === "number" ? maxAgeMs : TEMP_MIN_AGE_MS;
  const now = Date.now();
  const removed = [];
  const dir = os.tmpdir();
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch (e) {
    return removed;
  }
  for (const name of entries) {
    if (!TEMP_PREFIXES.some((p) => name.indexOf(p) === 0)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (now - st.mtimeMs < age) continue; // possibly in use right now
      if (st.isDirectory()) fs.rmSync(full, { recursive: true, force: true });
      else fs.unlinkSync(full);
      removed.push(full);
    } catch (e) {
      // ignore — another process may own it
    }
  }
  return removed;
}

module.exports = {
  indexPath,
  loadIndex,
  recordJob,
  pruneJobs,
  cleanupTemp,
  TEMP_PREFIXES,
};
