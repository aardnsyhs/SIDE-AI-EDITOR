"use strict";

// Non-secret app settings shared by main, Colab IPC, and storage IPC.
// Stored in colab-settings.json next to the other non-secret settings
// so existing installs keep one settings file. Secrets never go here.

const crypto = require("crypto");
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

function isWindowsPath(pathApi, platform) {
  return platform === "win32" || pathApi === pathDefault.win32;
}

// Windows paths compare case-insensitively and accept both slash
// directions; a renders folder typed with different casing must not
// slip past the media/analysis overlap guard.
function normalizeForCompare(candidate, pathApi, platform) {
  let resolved = pathApi.resolve(candidate);
  if (isWindowsPath(pathApi, platform)) {
    resolved = resolved.replace(/\//g, "\\").toLowerCase();
  }
  return resolved;
}

function isInsideDir(candidate, dir, pathApi = pathDefault, platform) {
  if (!candidate || !dir) return false;
  const resolved = normalizeForCompare(candidate, pathApi, platform);
  const base = normalizeForCompare(dir, pathApi, platform);
  const sep = isWindowsPath(pathApi, platform) ? "\\" : pathApi.sep;
  return resolved === base || resolved.startsWith(base + sep);
}

function pathsOverlap(a, b, pathApi, platform) {
  return isInsideDir(a, b, pathApi, platform) || isInsideDir(b, a, pathApi, platform);
}

// Resolve symlinks/junctions for the existing part of a path, so a
// junction pointing into the media or analysis tree is caught even
// though its literal path looks unrelated.
function realpathOf(fs, pathApi, candidate) {
  let current = pathApi.resolve(candidate);
  const tail = [];
  for (;;) {
    try {
      if (typeof fs.realpathSync === "function") {
        const real = fs.realpathSync(current);
        return tail.length > 0 ? pathApi.join(real, ...tail.reverse()) : real;
      }
      return current;
    } catch {
      const parent = pathApi.dirname(current);
      if (parent === current) return pathApi.resolve(candidate);
      tail.push(pathApi.basename(current));
      current = parent;
    }
  }
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function assertWindowsSegments(candidate) {
  const segments = candidate.split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    if (/[. ]$/.test(segment) && segment !== "." && segment !== "..") {
      throw new Error(
        `Renders folder path has a segment ending in a dot or space, which Windows cannot use reliably: ${candidate}`,
      );
    }
    if (WINDOWS_RESERVED.test(segment)) {
      throw new Error(
        `Renders folder path uses a reserved Windows name (${segment}): ${candidate}`,
      );
    }
  }
}

// Validate a user-chosen renders directory. Fail closed: absolute
// path, never overlapping the media or analysis data dirs in either
// direction (literal, case-insensitive on Windows, and through
// symlinks/junctions), the folder is created when missing and must
// accept a unique write probe that is read back and removed. The
// existing contents are never touched.
function validateRendersDir(candidate, opts = {}) {
  const fs = opts.fs || fsDefault;
  const path = opts.path || pathDefault;
  const platform = opts.platform || process.platform;
  if (typeof candidate !== "string" || !candidate.trim()) {
    throw new Error("Renders folder path is required.");
  }
  const trimmed = candidate.trim();
  if (!path.isAbsolute(trimmed)) {
    throw new Error("Renders folder must be an absolute path.");
  }
  if (isWindowsPath(path, platform)) assertWindowsSegments(trimmed);
  const resolved = path.resolve(trimmed);
  const realCandidate = realpathOf(fs, path, resolved);
  for (const [label, dir] of [
    ["media", opts.mediaDir],
    ["analysis", opts.analysisDir],
  ]) {
    if (!dir) continue;
    const realDir = realpathOf(fs, path, dir);
    if (
      pathsOverlap(resolved, dir, path, platform) ||
      pathsOverlap(realCandidate, realDir, path, platform)
    ) {
      throw new Error(
        `Renders folder must not overlap the ${label} data directory (${dir}).`,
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
  // Re-check after creation: a junction created or swapped in during
  // validation must not redirect renders into a protected tree.
  const realAfterCreate = realpathOf(fs, path, resolved);
  for (const [label, dir] of [
    ["media", opts.mediaDir],
    ["analysis", opts.analysisDir],
  ]) {
    if (dir && pathsOverlap(realAfterCreate, realpathOf(fs, path, dir), path, platform)) {
      throw new Error(
        `Renders folder must not overlap the ${label} data directory (${dir}).`,
      );
    }
  }
  const probeName = `.side-renders-write-probe-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`;
  const probe = path.join(resolved, probeName);
  try {
    fs.writeFileSync(probe, "ok", { encoding: "utf8", flag: "wx" });
    const readBack = fs.readFileSync(probe, "utf8");
    if (readBack !== "ok") {
      throw new Error("write probe read-back mismatch");
    }
  } catch (err) {
    throw new Error(
      `Renders folder is not writable: ${resolved} (${err.message})`,
      { cause: err },
    );
  } finally {
    try {
      fs.rmSync(probe, { force: true });
    } catch {
      // A leftover uniquely-named probe is harmless; archive collect
      // ignores dotfiles outside the allowlist and .tmp-style names
      // are never render outputs.
    }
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
  pathsOverlap,
  realpathOf,
  validateRendersDir,
  resolveRendersDir,
};
