/* Grabtify — bump the plugin version and publish it.
 *
 * There is no build and no GitHub release: the repository itself is the update
 * channel (js/plugin_update.js reads Grabtify/package.json from the main branch
 * and downloads the branch zip). Publishing is therefore a version bump plus a
 * push. This script does the bump in the two files that must agree — the one
 * the updater reads and the one Resolve displays — runs the checks, and prints
 * the git commands. It never commits or pushes on its own.
 *
 * Lives in dev/, which install.bat excludes from the installed plugin.
 *
 *   npm run release -- 1.1
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync, execSync } = require("child_process");
const updater = require("../js/updater");

const ROOT = path.join(__dirname, "..");
const PKG = path.join(ROOT, "package.json");
const MANIFEST = path.join(ROOT, "manifest.xml");
const VERSION_RE = /^\d+\.\d+(\.\d+)?$/;

function fail(message) {
  console.error("release: " + message);
  process.exit(1);
}

function currentVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG, "utf-8"));
    return String(pkg.version || "").trim();
  } catch (e) {
    fail("could not read " + PKG + ": " + e.message);
  }
}

function bumped(next, before) {
  const pkg = JSON.parse(before.pkg);
  pkg.version = next;
  const re = /(<Version>)([^<]*)(<\/Version>)/;
  if (before.manifest.search(re) === -1) fail("manifest.xml has no <Version> element");
  return {
    pkg: JSON.stringify(pkg, null, 2) + "\n",
    manifest: before.manifest.replace(re, "$1" + next + "$3"),
  };
}

function run(cmd, args, opts) {
  execFileSync(cmd, args, Object.assign({ cwd: ROOT, stdio: "inherit" }, opts || {}));
}

// npm is npm.cmd on Windows, which Node can only start through a shell. A
// local npm script name has no user input, so running the string form is safe
// and avoids execFileSync's shell-with-args deprecation warning.
function runNpmScript(name) {
  if (process.platform === "win32") {
    execSync("npm run " + name, { cwd: ROOT, stdio: "inherit" });
  } else {
    run("npm", ["run", name]);
  }
}

const next = String(process.argv[2] || "").trim();
if (!next || next === "-h" || next === "--help") {
  console.log("usage: npm run release -- <version>     e.g. npm run release -- 1.1");
  process.exit(next ? 0 : 1);
}
if (!VERSION_RE.test(next)) {
  fail('invalid version "' + next + '" — expected something like 1.1 or 1.1.0');
}

const installed = currentVersion();
if (updater.versionCompare(installed, next) >= 0) {
  fail("new version " + next + " must be greater than the current " + installed);
}

const before = {
  pkg: fs.readFileSync(PKG, "utf-8"),
  manifest: fs.readFileSync(MANIFEST, "utf-8"),
};
const after = bumped(next, before);
fs.writeFileSync(PKG, after.pkg, "utf-8");
fs.writeFileSync(MANIFEST, after.manifest, "utf-8");
console.log("release: " + installed + " -> " + next);

try {
  runNpmScript("check");
  run(process.execPath, ["--test", "dev/test"]);
} catch (e) {
  // A version that does not pass the checks must never become "the latest".
  fs.writeFileSync(PKG, before.pkg, "utf-8");
  fs.writeFileSync(MANIFEST, before.manifest, "utf-8");
  fail("checks failed — version rolled back to " + installed);
}

console.log("");
console.log("release: checks passed. Publish with:");
console.log("  git add -A");
console.log('  git commit -m "Release ' + next + '"');
console.log("  git push origin main");
console.log("");
console.log("Pushing to main is the deploy: users pick the new version up on their next check.");
