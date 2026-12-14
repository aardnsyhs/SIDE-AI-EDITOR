"use strict";

// Non-secret app settings shared by main, Colab IPC, and storage IPC.
// Stored in colab-settings.json next to the other non-secret settings
// so existing installs keep one settings file. Secrets never go here.

const fsDefault = require("fs");
const pathDefault = require("path");

function settingsFilePath(dataDir, pathApi = pathDefault) {
  return pathApi.join(dataDir, "colab-settings.json");
}

function readAppSettings(dataDir, fsApi = fsDefault, pathApi = pathDefault) {
  try {
    const file = settingsFilePath(dataDir, pathApi);
    if (!fsApi.existsSync(file)) return {};
    const parsed = JSON.parse(fsApi.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

function writeAppSettings(dataDir, patch, fsApi = fsDefault, pathApi = pathDefault) {
  const file = settingsFilePath(dataDir, pathApi);
  const next = { ...readAppSettings(dataDir, fsApi, pathApi), ...patch };
  fsApi.mkdirSync(pathApi.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fsApi.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  fsApi.renameSync(tmp, file);
  return next;
}

function isInsideDir(candidate, dir, pathApi = pathDefault) {
  const resolved = pathApi.resolve(candidate);
  const base = pathApi.resolve(dir);
  return resolved === base || resolved.startsWith(base + pathApi.sep);
}

// Validate a user-chosen renders directory. Fail closed: absolute path,
// never inside the media or analysis data dirs (prune and archive scan
// those trees, a renders root inside them would confuse both), the
// folder is created when missing and must accept a write probe. The
// existing contents are never touched.
function validateRendersDir(candidate, opts = {}) {
  const fs = opts.fs || fsDefault;
  const path = opts.path || pathDefault;
  if (typeof candidate !== "string" || !candidate.trim()) {
    throw new Error("Renders folder path is required.");
  }
  if (!path.isAbsolute(candidate.trim())) {
    throw new Error("Renders folder must be an absolute path.");
  }
  const resolved = path.resolve(candidate.trim());
  for (const [label, dir] of [
    ["media", opts.mediaDir],
    ["analysis", opts.analysisDir],
  ]) {
    if (dir && isInsideDir(resolved, dir, path)) {
      throw new Error(
        `Renders folder must not be inside the ${label} data directory (${dir}).`,
      );
    }
  }
  try {
    fs.mkdirSync(resolved, { recursive: true });
  } catch (err) {
    throw new Error(
      `Renders folder cannot be created: ${resolved} (${err.message})`,
      { cause: err },
    );
  }
  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error(`Renders folder is not a directory: ${resolved}`);
  }
  const probe = path.join(resolved, ".side-renders-write-probe");
  try {
    fs.writeFileSync(probe, "ok", "utf8");
    fs.rmSync(probe, { force: true });
  } catch (err) {
    throw new Error(
      `Renders folder is not writable: ${resolved} (${err.message})`,
      { cause: err },
    );
  }
  return resolved;
}

// Resolve the active renders dir: smoke mode always wins, then a valid
// user setting, then the default. An invalid stored setting falls back
// to the default and reports why, never silently renders elsewhere.
function resolveRendersDir(opts = {}) {
  const { defaultDir, smokeDir, isSmokeMode } = opts;
  if (isSmokeMode) {
    return { rendersDir: smokeDir, source: "smoke", configuredDir: null, error: null };
  }
  const configured =
    typeof opts.configuredDir === "string" && opts.configuredDir.trim()
      ? opts.configuredDir.trim()
      : null;
  if (!configured) {
    return { rendersDir: defaultDir, source: "default", configuredDir: null, error: null };
  }
  try {
    const validated = validateRendersDir(configured, opts);
    return { rendersDir: validated, source: "user", configuredDir: validated, error: null };
  } catch (err) {
    return {
      rendersDir: defaultDir,
      source: "default",
      configuredDir: configured,
      error: err.message,
    };
  }
}

module.exports = {
  settingsFilePath,
  readAppSettings,
  writeAppSettings,
  isInsideDir,
  validateRendersDir,
  resolveRendersDir,
};
