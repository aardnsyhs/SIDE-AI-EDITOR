"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn: spawnDefault } = require("child_process");
const { ColabMcpError, classifyColabError } = require("./mcpClient");

const WSL_PATH_PREAMBLE =
  'export PATH="$HOME/.local/bin:$HOME/.venv/colab-cli/bin:/usr/local/bin:$PATH"';

// Chunk size for uploadChunked. The Colab Contents API is unreliable above
// ~100 MB in a single request (field reports) with an effective limit around
// ~384 MiB, so a 317 MB VOD fails as one upload. 24 MiB matches the chunk
// size the MCP backend already proved against the same API.
const DEFAULT_CHUNK_BYTES = 24 * 1024 * 1024;

const PINNED_COLAB_PACKAGES = Object.freeze([
  "transformers==4.57.1",
  "accelerate==1.10.0",
  "bitsandbytes==0.48.0",
  "qwen-vl-utils==0.0.11",
  "opencv-python-headless==4.10.0.84",
]);

/**
 * Translate a Windows path (e.g. C:\Users\...\file.mp4) to a WSL2 /mnt/<drive>/... path.
 */
function toWslPath(winPath) {
  if (typeof winPath !== "string" || !winPath.trim()) {
    throw new Error("Path must be a non-empty string");
  }
  const trimmed = winPath.trim();
  const winMatch = trimmed.match(/^([A-Za-z]):[\\/](.*)$/);
  if (winMatch) {
    const drive = winMatch[1].toLowerCase();
    const rest = winMatch[2].replace(/\\/g, "/");
    return `/mnt/${drive}/${rest}`;
  }
  return trimmed.replace(/\\/g, "/");
}

/**
 * Sanitize jobId into a valid Colab CLI session name: `side-<sanitized>`.
 */
function sanitizeSessionName(jobId) {
  const clean = String(jobId || "job")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const name = `side-${clean || "job"}`;
  return name.slice(0, 63).replace(/-+$/g, "");
}

function shellQuote(arg) {
  const s = String(arg);
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

function classifyCliError(text, exitCode) {
  const raw = String(text || "").trim();
  const lower = raw.toLowerCase();

  if (
    lower.includes("wsl.exe") &&
    (lower.includes("enoent") || lower.includes("not recognized") || lower.includes("not installed"))
  ) {
    return new ColabMcpError(
      "WSL_MISSING",
      "WSL2 is not available on this Windows machine. Install WSL2 (wsl --install) to use the Colab CLI backend.",
    );
  }
  if (
    exitCode === 127 ||
    lower.includes("command not found: colab") ||
    lower.includes("colab: not found")
  ) {
    return new ColabMcpError(
      "CLI_NOT_INSTALLED",
      "google-colab-cli is not installed in WSL2. Run: uv tool install --force --with keyrings.alt google-colab-cli",
    );
  }
  if (
    lower.includes("accounts.google.com") ||
    lower.includes("not logged in") ||
    lower.includes("please authenticate") ||
    lower.includes("no credentials") ||
    lower.includes("re-authenticate") ||
    lower.includes("login required")
  ) {
    const urlMatch = raw.match(/https:\/\/accounts\.google\.com\/[^\s"']+/i);
    const err = new ColabMcpError(
      "CLI_NOT_LOGGED_IN",
      urlMatch
        ? `Colab CLI requires Google sign-in. Open ${urlMatch[0]} or run 'colab new' once in WSL.`
        : "Colab CLI is not logged in. Run 'colab new -s test --gpu T4' once in WSL to sign in.",
    );
    if (urlMatch) err.loginUrl = urlMatch[0];
    return err;
  }

  // Live 2026-12-10 (job mxhl0p9k): the CLI reports a lost session as
  // "[colab] Session '...' appears to be lost (404/401). Cleaning up."
  // That wording must map to RUNTIME_CRASH here, before the
  // classifyColabError fallback, whose 401 rule would otherwise win and
  // misclassify it as TOKEN_EXPIRED. Only "appears to be lost" with
  // session context matches; bare "404" or bare "lost" do not.
  if (
    lower.includes("session") &&
    (lower.includes("not found") ||
      lower.includes("does not exist") ||
      lower.includes("no active session") ||
      lower.includes("appears to be lost"))
  ) {
    return new ColabMcpError(
      "RUNTIME_CRASH",
      raw || "Colab CLI session disconnected or expired.",
    );
  }

  return classifyColabError(raw || `colab exited with code ${exitCode}`);
}

/**
 * Plan a chunked upload: split a file of fileSizeBytes into chunkBytes-sized
 * parts. Returns [{index, start, end, size}] with end exclusive, empty for a
 * zero-byte file. Pure math, no I/O, so tests can assert exact part counts
 * (a 317 MiB file at 24 MiB chunks is 14 parts).
 */
function planUploadChunks(fileSizeBytes, chunkBytes) {
  if (!Number.isInteger(fileSizeBytes) || fileSizeBytes < 0) {
    throw new Error("fileSizeBytes must be a non-negative integer");
  }
  if (!Number.isInteger(chunkBytes) || chunkBytes <= 0) {
    throw new Error("chunkBytes must be a positive integer");
  }
  const parts = [];
  for (let start = 0; start < fileSizeBytes; start += chunkBytes) {
    const end = Math.min(start + chunkBytes, fileSizeBytes);
    parts.push({ index: parts.length, start, end, size: end - start });
  }
  return parts;
}

/**
 * Remote path of one chunk part. Zero-padded to the width of partCount so
 * lexicographic order matches upload order (part01, part02, ... part14).
 */
function partRemotePath(remotePath, index, partCount) {
  const width = String(Math.max(partCount, 1)).length;
  return `${remotePath}.part${String(index + 1).padStart(width, "0")}`;
}

/**
 * Python snippet that reassembles chunk parts into the target file on the
 * runtime: copies each part in 1 MiB blocks, verifies the reassembled byte
 * count equals expectedSize (raises ValueError on mismatch), then deletes
 * the part files.
 */
function buildReassembleCode({ targetPath, partPaths, expectedSize }) {
  const lines = [
    "import os",
    `target = ${JSON.stringify(targetPath)}`,
    `parts = ${JSON.stringify(partPaths)}`,
    `expected = ${Number(expectedSize)}`,
    "with open(target, 'wb') as out:",
    "    for p in parts:",
    "        with open(p, 'rb') as src:",
    "            while True:",
    "                b = src.read(1024 * 1024)",
    "                if not b:",
    "                    break",
    "                out.write(b)",
    "actual = os.path.getsize(target)",
    "if actual != expected:",
    "    raise ValueError(f'reassembled size mismatch: got {actual}, expected {expected}')",
    "for p in parts:",
    "    try:",
    "        os.remove(p)",
    "    except OSError:",
    "        pass  # best-effort cleanup: the target is already verified",
    "print(f'REASSEMBLED {target} {actual} bytes from {len(parts)} parts')",
  ];
  return lines.join("\n");
}

/**
 * Create a WSL2-backed client for google-colab-cli (0.8.1+).
 */
function createColabCliClient(opts = {}) {
  const spawnFn = opts.spawn || spawnDefault;
  const log = opts.log || null;
  // Bound for the in-WSL orphan kill after a timeout (m6): short enough
  // that quit/cancel never waits long on a dead WSL, long enough for a
  // pkill plus a `colab sessions` verification listing.
  const killTimeoutMs =
    Number.isFinite(opts.killTimeoutMs) && opts.killTimeoutMs > 0
      ? opts.killTimeoutMs
      : 15_000;

  function logAt(level, msg, data) {
    if (log && typeof log[level] === "function") log[level](msg, data);
  }

  // m6: kill the `colab` process for one session inside WSL. Targeted
  // pkill by the unique session name (side-job-...), never `wsl
  // --terminate`, so other sessions and the distro are untouched. After
  // the kill, verify via the existing `colab sessions` listing and log
  // the result. Never throws: cleanup failure must never mask the
  // timeout/cancel error that triggered it.
  async function killSessionProcesses(sessionName) {
    if (!sessionName) return { attempted: false };
    let killResult;
    try {
      killResult = await runWslCommand(
        ["-e", "bash", "-c", `pkill -f ${shellQuote(sessionName)} || true`],
        { timeoutMs: killTimeoutMs },
      );
    } catch (err) {
      logAt("warn", "colab_wsl_orphan_kill_failed", {
        sessionName,
        error: err.message,
      });
      return { attempted: true, killed: false, error: err.message };
    }
    let sessionsOutput = null;
    try {
      const listed = await sessions();
      sessionsOutput = (listed.stdout || "").trim();
    } catch (err) {
      logAt("warn", "colab_wsl_orphan_verify_failed", {
        sessionName,
        error: err.message,
      });
    }
    const leftover =
      typeof sessionsOutput === "string" && sessionsOutput.includes(sessionName);
    logAt("debug", "colab_wsl_orphan_kill", {
      sessionName,
      killCode: killResult.code,
      leftover,
    });
    return {
      attempted: true,
      killed: true,
      killCode: killResult.code,
      leftover,
      sessionsOutput,
    };
  }

  function runWslCommand(wslArgs, { stdinText = null, timeoutMs = 120_000, onChild = null, killSessionName = null } = {}) {
    return new Promise((resolve, reject) => {
      const proc = spawnFn("wsl.exe", wslArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
      });
      if (typeof onChild === "function") onChild(proc);

      let stdout = "";
      let stderr = "";
      let settled = false;

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (settled) return;
              settled = true;
              try {
                proc.kill();
              } catch {
                // ignore kill error
              }
              // Killing wsl.exe does not kill the `colab` process inside
              // WSL, so it would linger as an orphan. Kill it in-WSL and
              // verify, then reject with the ORIGINAL timeout error:
              // cleanup failure must never mask the timeout.
              (async () => {
                if (killSessionName) {
                  try {
                    await killSessionProcesses(killSessionName);
                  } catch {
                    // ignore: the timeout below is the error that matters
                  }
                }
                reject(
                  new ColabMcpError(
                    "DEADLINE_EXCEEDED",
                    `WSL colab command timed out after ${Math.round(timeoutMs / 1000)}s.`,
                  ),
                );
              })();
            }, timeoutMs)
          : null;

      proc.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      proc.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });

      proc.on("error", (err) => {
        if (timer) clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(classifyCliError(`wsl.exe spawn error: ${err.message}`, -1));
      });

      proc.on("close", (code) => {
        if (timer) clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve({ code: code === null ? -1 : code, stdout, stderr });
      });

      if (stdinText !== null && proc.stdin) {
        proc.stdin.write(stdinText);
        proc.stdin.end();
      } else if (proc.stdin) {
        proc.stdin.end();
      }
    });
  }

  async function runColab(colabArgs, optsRun = {}) {
    const cmdLine = `${WSL_PATH_PREAMBLE}; colab ${colabArgs.map(shellQuote).join(" ")}`;
    // The -s session name identifies the in-WSL process to kill if this
    // call times out (m6): pkill targets that name only.
    const sIdx = colabArgs.indexOf("-s");
    const killSessionName =
      sIdx >= 0 && colabArgs[sIdx + 1] ? String(colabArgs[sIdx + 1]) : null;
    const res = await runWslCommand(["-e", "bash", "-c", cmdLine], {
      ...optsRun,
      killSessionName: optsRun.killSessionName || killSessionName,
    });
    if (res.code !== 0) {
      throw classifyCliError(`${res.stderr}\n${res.stdout}`, res.code);
    }
    return res;
  }

  async function checkWslAvailable() {
    try {
      const res = await runWslCommand(["--status"], { timeoutMs: 15_000 });
      return { available: res.code === 0, output: (res.stdout || res.stderr).trim() };
    } catch (err) {
      return { available: false, error: err.message };
    }
  }

  async function checkCliVersion() {
    try {
      const res = await runColab(["version"], { timeoutMs: 15_000 });
      const text = `${res.stdout}\n${res.stderr}`.trim();
      const match = text.match(/Version:\s*([^\s\r\n]+)/i);
      return {
        installed: true,
        version: match ? match[1] : text,
        raw: text,
      };
    } catch (err) {
      // A timeout is not "not installed": the CLI may just be slow. Report
      // it distinctly so callers do not tell the user to reinstall it.
      if (err && err.code === "DEADLINE_EXCEEDED") {
        return {
          installed: null,
          version: null,
          error: err.message,
          code: err.code,
          timedOut: true,
        };
      }
      return {
        installed: false,
        version: null,
        error: err.message,
        code: err.code,
      };
    }
  }

  async function newSession(sessionName, { gpu = "T4", timeoutMs = 660_000, onChild = null } = {}) {
    // Provisioning takes ~5 minutes; default timeout is 11 minutes (>= 10 min spec requirement).
    return await runColab(["new", "-s", sessionName, "--gpu", gpu], { timeoutMs, onChild });
  }

  async function upload(sessionName, localWinPath, remotePath, { timeoutMs = 300_000, onChild = null } = {}) {
    const wslLocal = toWslPath(localWinPath);
    return await runColab(["upload", "-s", sessionName, wslLocal, remotePath], {
      timeoutMs,
      onChild,
    });
  }

  /**
   * Upload a file that may exceed the Contents API single-request limit.
   * Files at most chunkBytes take the existing single `upload` path
   * unchanged. Larger files are split locally by the explicit byte
   * offsets in planUploadChunks (the whole file is never loaded into
   * memory), uploaded part by part, then reassembled on the runtime by a
   * Python snippet that verifies the byte count and deletes the parts.
   * Local temp parts are removed on success and on failure (best-effort).
   * Each part gets its own 300s timeout, so the overall call has no single
   * timeout that a 317 MB file could trip.
   */
  async function uploadChunked(
    sessionName,
    localWinPath,
    remotePath,
    {
      chunkBytes = DEFAULT_CHUNK_BYTES,
      timeoutMsPerChunk = 300_000,
      onProgress = null,
      onChild = null,
    } = {},
  ) {
    const size = fs.statSync(localWinPath).size;
    const plan = planUploadChunks(size, chunkBytes);
    if (plan.length <= 1) {
      return await upload(sessionName, localWinPath, remotePath, {
        timeoutMs: timeoutMsPerChunk,
        onChild,
      });
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-upload-"));
    try {
      const partLocalPaths = [];
      const partSizes = [];
      // Split by the explicit byte offsets in the plan (m9): each part is
      // read with fs.readSync at its exact [start, end), never by stream
      // chunk boundaries, so part contents are exact even if a stream
      // delivers short reads.
      const fd = fs.openSync(localWinPath, "r");
      try {
        for (const part of plan) {
          const buf = Buffer.allocUnsafe(part.size);
          let read = 0;
          while (read < part.size) {
            const n = fs.readSync(fd, buf, read, part.size - read, part.start + read);
            if (n === 0) {
              throw new Error(
                `Short read splitting ${localWinPath} at offset ${part.start + read}: expected ${part.size} bytes, got ${read}.`,
              );
            }
            read += n;
          }
          const partLocal = path.join(tmpDir, `part${String(part.index + 1).padStart(4, "0")}`);
          fs.writeFileSync(partLocal, buf);
          partLocalPaths.push(partLocal);
          partSizes.push(part.size);
        }
      } finally {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error: the parts are already written
        }
      }

      const partRemotePaths = partLocalPaths.map((_p, i) =>
        partRemotePath(remotePath, i, partLocalPaths.length),
      );

      // One full upload pass: each part gets up to 3 attempts (1s between
      // attempts), then the parts are reassembled on the runtime. A
      // reassembly verification failure retries the whole pass once; a
      // part that fails 3 times aborts the job, as before.
      let uploadedBytes = 0;
      async function attemptFullUpload() {
        uploadedBytes = 0;
        for (let i = 0; i < partLocalPaths.length; i += 1) {
          let lastPartError = null;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              await upload(sessionName, partLocalPaths[i], partRemotePaths[i], {
                timeoutMs: timeoutMsPerChunk,
                onChild,
              });
              lastPartError = null;
              break;
            } catch (partErr) {
              lastPartError = partErr;
              if (attempt < 2) {
                await new Promise((resolve) => setTimeout(resolve, 1000));
              }
            }
          }
          if (lastPartError) throw lastPartError;
          uploadedBytes += partSizes[i];
          if (typeof onProgress === "function") {
            onProgress({
              uploadedBytes,
              totalBytes: size,
              chunkIndex: i,
              chunkCount: partLocalPaths.length,
            });
          }
        }

        await execCode(
          sessionName,
          buildReassembleCode({
            targetPath: remotePath,
            partPaths: partRemotePaths,
            expectedSize: size,
          }),
          { timeoutMs: 120_000, onChild },
        );
      }

      let reassemblyFailed = false;
      try {
        await attemptFullUpload();
      } catch (uploadErr) {
        // Only a reassembly failure earns a full re-upload: the exec
        // step is the only part of the pass that can fail after every
        // part uploaded fine. A part failure already used its 3 attempts.
        reassemblyFailed = Boolean(
          uploadErr &&
            typeof uploadErr.message === "string" &&
            /reassembled size mismatch/i.test(uploadErr.message),
        );
        if (!reassemblyFailed) throw uploadErr;
      }
      if (reassemblyFailed) {
        await attemptFullUpload();
      }
      return { chunked: true, chunkCount: partLocalPaths.length, totalBytes: size };
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup; the OS temp dir reclaims leftovers.
      }
    }
  }

  async function download(sessionName, remotePath, localWinPath, { timeoutMs = 120_000, onChild = null } = {}) {
    const wslLocal = toWslPath(localWinPath);
    return await runColab(["download", "-s", sessionName, remotePath, wslLocal], {
      timeoutMs,
      onChild,
    });
  }

  async function install(
    sessionName,
    packages = PINNED_COLAB_PACKAGES,
    { timeoutMs = 600_000, onChild = null } = {},
  ) {
    return await runColab(["install", "-s", sessionName, ...packages], {
      timeoutMs,
      onChild,
    });
  }

  async function execCode(
    sessionName,
    pythonCode,
    { timeoutMs = 120_000, execTimeoutSec = 60, env = {}, onChild = null } = {},
  ) {
    const args = ["exec", "-s", sessionName, "--timeout", String(execTimeoutSec)];
    for (const [k, v] of Object.entries(env || {})) {
      args.push("--env", `${k}=${v}`);
    }
    return await runColab(args, { stdinText: pythonCode, timeoutMs, onChild });
  }

  async function stop(sessionName) {
    return await runColab(["stop", "-s", sessionName], { timeoutMs: 30_000 });
  }

  async function sessions() {
    return await runColab(["sessions"], { timeoutMs: 20_000 });
  }

  async function usage() {
    return await runColab(["usage"], { timeoutMs: 20_000 });
  }

  async function logout() {
    return await runColab(["logout"], { timeoutMs: 20_000 });
  }

  return {
    PINNED_COLAB_PACKAGES,
    checkWslAvailable,
    checkCliVersion,
    newSession,
    upload,
    uploadChunked,
    download,
    install,
    execCode,
    stop,
    sessions,
    usage,
    logout,
    runColab,
    killSessionProcesses,
  };
}

module.exports = {
  PINNED_COLAB_PACKAGES,
  DEFAULT_CHUNK_BYTES,
  toWslPath,
  sanitizeSessionName,
  shellQuote,
  classifyCliError,
  planUploadChunks,
  partRemotePath,
  buildReassembleCode,
  createColabCliClient,
};
