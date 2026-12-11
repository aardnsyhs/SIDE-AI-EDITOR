"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn: spawnDefault } = require("child_process");
const {
  ColabMcpError,
  classifyColabError,
  plainColabErrorMessage,
  isDnsResolutionError,
  isTransientColabError,
  redactSensitiveText,
} = require("./mcpClient");

const WSL_PATH_PREAMBLE =
  'export PATH="$HOME/.local/bin:$HOME/.venv/colab-cli/bin:/usr/local/bin:$PATH"';

// Chunk size for uploadChunked. The Colab Contents API is unreliable above
// ~100 MB in a single request (field reports) with an effective limit around
// ~384 MiB, so a 317 MB VOD fails as one upload. 24 MiB matches the chunk
// size the MCP backend already proved against the same API.
const DEFAULT_CHUNK_BYTES = 24 * 1024 * 1024;

// Bounded parallel part uploads (efficiency, 2026-12-11). Each part is a
// distinct remote path on the Contents API, so parts are independent
// idempotent overwrites. The client default stays sequential (1): the
// production runner opts in explicitly because it owns multi-child cancel
// tracking. The cap matches the repo background-concurrency ceiling (4);
// the runner uses 3 so one slow part cannot monopolize the uplink and a
// failure abort still bounds wasted attempts.
const MAX_UPLOAD_CONCURRENCY = 4;
const RUNNER_UPLOAD_CONCURRENCY = 3;

function normalizeUploadConcurrency(value) {
  if (!Number.isFinite(value)) return 1;
  return Math.min(MAX_UPLOAD_CONCURRENCY, Math.max(1, Math.floor(value)));
}

const PINNED_COLAB_PACKAGES = Object.freeze([
  "transformers==4.57.1",
  "accelerate==1.10.0",
  "bitsandbytes==0.48.0",
  "qwen-vl-utils==0.0.14",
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

function classifyCliError(text, exitCode, { stage = null } = {}) {
  const raw = String(text || "").trim();
  const lower = raw.toLowerCase();
  // Message is the plain sentence; raw stderr/traceback is detail for
  // logs only, never the user-facing message.
  const plain = (code, detail) =>
    new ColabMcpError(
      code,
      plainColabErrorMessage(code, { backend: "cli-wsl", stage }),
      {
        detail: detail === undefined ? raw : detail,
        failedStage: stage || undefined,
      },
    );

  if (
    lower.includes("wsl.exe") &&
    (lower.includes("enoent") || lower.includes("not recognized") || lower.includes("not installed"))
  ) {
    return plain("WSL_MISSING");
  }
  if (
    exitCode === 127 ||
    lower.includes("command not found: colab") ||
    lower.includes("colab: not found")
  ) {
    return plain("CLI_NOT_INSTALLED");
  }
  // DNS before login/session wording: a name-resolution traceback can
  // embed proxy and account URLs, and its TimeoutSauce wording must
  // not mask the root cause (live job mxiz7gmc).
  if (isDnsResolutionError(raw)) {
    const err = classifyColabError(raw);
    err.message = plainColabErrorMessage("DNS_RESOLUTION_FAILED", {
      backend: "cli-wsl",
    });
    return err;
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
    // The sign-in URL stays on err.loginUrl for the UI action only. The
    // message and detail never embed it: messages reach logs and
    // checkpoint.json, and OAuth URLs carry sensitive query parameters.
    const err = plain(
      "CLI_NOT_LOGGED_IN",
      "Colab CLI requires Google sign-in in WSL.",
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
    return plain("RUNTIME_CRASH");
  }

  const classified = classifyColabError(raw || `colab exited with code ${exitCode}`);
  // Backend wording for the codes whose fix differs on the CLI path.
  classified.message = plainColabErrorMessage(classified.code, {
    backend: "cli-wsl",
    stage,
  });
  if (stage) classified.failedStage = stage;
  return classified;
}

/**
 * Safe one-line description of a colab CLI invocation for timeout and
 * retry diagnostics: subcommand, session, and the remote path where one
 * exists. Never stdin code, env values, or local filesystem paths.
 */
function describeColabCommand(colabArgs, operationOverride) {
  const args = Array.isArray(colabArgs) ? colabArgs.map(String) : [];
  const sub = args[0] || "unknown";
  const sIdx = args.indexOf("-s");
  const sessionName = sIdx >= 0 && args[sIdx + 1] ? args[sIdx + 1] : null;
  let remotePath = null;
  if (sub === "upload") remotePath = args[args.length - 1] || null;
  if (sub === "download") {
    const positional = args.filter((a, i) => i > 0 && a !== "-s" && a !== sessionName);
    remotePath = positional[0] || null;
  }
  const operation = operationOverride || `colab ${sub}`;
  const parts = [operation];
  if (sessionName) parts.push(`session=${sessionName}`);
  if (remotePath && remotePath.startsWith("/content/")) {
    parts.push(`remote=${remotePath}`);
  }
  if (sub === "install") {
    const pkgs = args.filter((a, i) => i > 0 && a !== "-s" && a !== sessionName);
    parts.push(`packages=${pkgs.length}`);
  }
  return { commandName: parts.join(" "), operation, sessionName };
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
  // Transient-retry pacing. Injectable so tests never sleep for real;
  // production backoff is 1s, then 2s, then 4s (base doubling).
  const defaultSleepFn =
    typeof opts.sleepFn === "function"
      ? opts.sleepFn
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const defaultRetryBackoffMs =
    Number.isFinite(opts.retryBackoffMs) && opts.retryBackoffMs >= 0
      ? opts.retryBackoffMs
      : 1000;

  /**
   * Bounded retry for idempotent operations only. Callers opt in per
   * operation (see the audit in docs/colab-cli-wsl-spec.md): uploads and
   * downloads overwrite the same destination, status reads are pure,
   * install is idempotent. Never used for newSession (could provision a
   * duplicate runtime), the pipeline launch exec, logout, or arbitrary
   * execCode. Cancellation is checked before every retry so a cancel
   * during backoff spawns no further child.
   */
  async function withTransientRetry(label, fn, retryOpts = {}) {
    const maxAttempts =
      Number.isInteger(retryOpts.maxAttempts) && retryOpts.maxAttempts > 0
        ? retryOpts.maxAttempts
        : 3;
    const sleepFn =
      typeof retryOpts.sleepFn === "function" ? retryOpts.sleepFn : defaultSleepFn;
    const backoffBaseMs =
      Number.isFinite(retryOpts.retryBackoffMs) && retryOpts.retryBackoffMs >= 0
        ? retryOpts.retryBackoffMs
        : defaultRetryBackoffMs;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await fn(attempt);
      } catch (err) {
        lastErr = err;
        const canceled =
          typeof retryOpts.isCanceled === "function" && retryOpts.isCanceled();
        if (
          canceled ||
          attempt >= maxAttempts ||
          !isTransientColabError(err, { retryTimeout: retryOpts.retryTimeout !== false })
        ) {
          throw err;
        }
        const backoffMs = backoffBaseMs * 2 ** (attempt - 1);
        logAt("warn", "colab_cli_transient_retry", {
          command: label,
          attempt,
          maxAttempts,
          code: err && err.code ? err.code : null,
          backoffMs,
          // Log-only diagnostic: full redacted detail, not the plain
          // user sentence.
          error: redactSensitiveText(
            err && (err.detail || err.message) ? err.detail || err.message : String(err),
          ),
        });
        await sleepFn(backoffMs);
        if (typeof retryOpts.isCanceled === "function" && retryOpts.isCanceled()) {
          throw err;
        }
      }
    }
    throw lastErr;
  }

  function logAt(level, msg, data) {
    if (log && typeof log[level] === "function") log[level](msg, data);
  }

  // m6: kill the `colab` process for one session inside WSL. Targeted
  // pkill by the unique session name (side-job-...), never `wsl
  // --terminate`, so other sessions and the distro are untouched. After
  // the kill, verify via the existing `colab sessions` listing and log
  // the result. Never throws: cleanup failure must never mask the
  // timeout/cancel error that triggered it.
  async function killSessionProcesses(sessionName, { verify = true } = {}) {
    if (!sessionName) return { attempted: false };
    let killResult;
    try {
      killResult = await runWslCommand(
        ["-e", "bash", "-c", `pkill -f ${shellQuote(sessionName)} || true`],
        {
          timeoutMs: killTimeoutMs,
          commandName: `wsl pkill session=${sessionName}`,
          operation: "wsl pkill",
          sessionName,
        },
      );
    } catch (err) {
      logAt("warn", "colab_wsl_orphan_kill_failed", {
        sessionName,
        error: redactSensitiveText(err.message),
      });
      return { attempted: true, killed: false, error: redactSensitiveText(err.message) };
    }
    // verify:false skips the sessions listing (upload-abort path: the
    // session is about to be stopped anyway, and the caller must not
    // wait on a verification round trip).
    let sessionsOutput = null;
    try {
      const listed = verify ? await sessions({ maxAttempts: 1 }) : null;
      sessionsOutput = listed ? (listed.stdout || "").trim() : null;
    } catch (err) {
      logAt("warn", "colab_wsl_orphan_verify_failed", {
        sessionName,
        error: redactSensitiveText(err.message),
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

  function runWslCommand(
    wslArgs,
    {
      stdinText = null,
      timeoutMs = 120_000,
      onChild = null,
      killSessionName = null,
      commandName = null,
      operation = null,
      sessionName = null,
    } = {},
  ) {
    const safeCommandName = commandName || "wsl command";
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
                    `WSL colab command timed out after ${Math.round(timeoutMs / 1000)}s: ${safeCommandName}.`,
                    {
                      commandName: safeCommandName,
                      operation: operation || safeCommandName,
                      sessionName: sessionName || killSessionName || null,
                      timeoutMs,
                    },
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
        const spawnErr = classifyCliError(
          `wsl.exe spawn error (${safeCommandName}): ${err.message}`,
          -1,
        );
        spawnErr.commandName = safeCommandName;
        spawnErr.operation = operation || safeCommandName;
        reject(spawnErr);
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
    const described = describeColabCommand(colabArgs, optsRun.operation);
    // The -s session name identifies the in-WSL process to kill if this
    // call times out (m6): pkill targets that name only.
    const killSessionName = described.sessionName;
    const wslOpts = { ...optsRun };
    delete wslOpts.operation;
    const res = await runWslCommand(["-e", "bash", "-c", cmdLine], {
      ...wslOpts,
      killSessionName: optsRun.killSessionName || killSessionName,
      commandName: described.commandName,
      operation: described.operation,
      sessionName: described.sessionName,
    });
    if (res.code !== 0) {
      const classified = classifyCliError(`${res.stderr}\n${res.stdout}`, res.code);
      classified.commandName = described.commandName;
      classified.operation = described.operation;
      if (described.sessionName) classified.sessionName = described.sessionName;
      throw classified;
    }
    return res;
  }

  async function checkWslAvailable({ timeoutMs = 15_000, ...retryOpts } = {}) {
    try {
      // Pure status read: one transient retry, then report as before.
      const res = await withTransientRetry(
        "wsl --status",
        () =>
          runWslCommand(["--status"], {
            timeoutMs,
            commandName: "wsl --status",
            operation: "wsl --status",
          }),
        { maxAttempts: 2, ...retryOpts },
      );
      return { available: res.code === 0, output: (res.stdout || res.stderr).trim() };
    } catch (err) {
      const classified = classifyCliError(err && err.message ? err.message : String(err), -1);
      return {
        available: false,
        error: classified.message,
        code: err && err.code ? err.code : classified.code,
        detail: redactSensitiveText((err && (err.detail || err.message)) || ""),
      };
    }
  }

  async function checkCliVersion({ timeoutMs = 15_000, ...retryOpts } = {}) {
    try {
      // Pure status read, and a false "not installed" verdict blocks
      // the whole job, so transient failures (DNS included) get the
      // same 3 total attempts as install.
      const res = await withTransientRetry(
        "colab version",
        () => runColab(["version"], { timeoutMs }),
        { maxAttempts: 3, ...retryOpts },
      );
      const text = `${res.stdout}\n${res.stderr}`.trim();
      const match = text.match(/Version:\s*([^\s\r\n]+)/i);
      return {
        installed: true,
        version: match ? match[1] : text,
        raw: text,
      };
    } catch (err) {
      const code = err && err.code ? err.code : null;
      const detail = redactSensitiveText((err && (err.detail || err.message)) || "");
      // Only a proven missing binary is "not installed". A timeout, a
      // DNS failure, or any other error says nothing about whether the
      // CLI exists, so installed stays null and callers must not tell
      // the user to reinstall it.
      if (code === "CLI_NOT_INSTALLED") {
        return {
          installed: false,
          version: null,
          error: plainColabErrorMessage(code, { backend: "cli-wsl" }),
          code,
          detail,
        };
      }
      return {
        installed: null,
        version: null,
        error: plainColabErrorMessage(code || "COLAB_CLI_ERROR", {
          backend: "cli-wsl",
        }),
        code,
        detail,
        commandName: (err && err.commandName) || "colab version",
        timedOut: code === "DEADLINE_EXCEEDED",
      };
    }
  }

  async function newSession(sessionName, { gpu = "T4", timeoutMs = 660_000, onChild = null } = {}) {
    // Provisioning takes ~5 minutes; default timeout is 11 minutes (>= 10 min spec requirement).
    // No transient retry: a timed-out provision may still create the
    // runtime, and a blind retry could orphan a duplicate session. The
    // timeout error names the command instead.
    return await runColab(["new", "-s", sessionName, "--gpu", gpu], {
      timeoutMs,
      onChild,
      operation: "colab new",
    });
  }

  async function upload(
    sessionName,
    localWinPath,
    remotePath,
    { timeoutMs = 300_000, onChild = null, ...retryOpts } = {},
  ) {
    const wslLocal = toWslPath(localWinPath);
    // Idempotent overwrite of the same remote path: transient failures
    // (HTTP 5xx/408/429, connection reset, timeout) retry up to 3 total
    // attempts. Callers with their own retry loop (chunk parts) pass
    // maxAttempts: 1 so attempts never multiply.
    return await withTransientRetry(
      describeColabCommand(["upload", "-s", sessionName, wslLocal, remotePath]).commandName,
      () =>
        runColab(["upload", "-s", sessionName, wslLocal, remotePath], {
          timeoutMs,
          onChild,
        }),
      retryOpts,
    );
  }

  // Known-permanent codes that must not burn part attempts. Unknown
  // codes retry: the part overwrite is idempotent and the Contents
  // API has a history of unclassified transient failures.
  const PERMANENT_PART_CODES = new Set([
    "HTTP_403",
    "TOKEN_EXPIRED",
    "CLI_NOT_LOGGED_IN",
    "CLI_NOT_INSTALLED",
    "WSL_MISSING",
    "RUNTIME_CRASH",
    "DISK_FULL",
    "PERMISSION_DENIED",
    "FAILED_PRECONDITION",
    "GPU_OOM",
    "VOD_TOO_LONG",
    "ALREADY_RUNNING",
    "DISALLOWED_TOOL",
  ]);
  function partRetryable(err) {
    if (isTransientColabError(err)) return true;
    return !(err && PERMANENT_PART_CODES.has(err.code));
  }

  /**
   * Upload a file that may exceed the Contents API single-request limit.
   * Files at most chunkBytes take the existing single `upload` path
   * unchanged. Larger files are split by the explicit byte offsets in
   * planUploadChunks (the whole file is never loaded into memory),
   * uploaded part by part, then reassembled on the runtime by a Python
   * snippet that verifies the byte count and deletes the parts.
   *
   * Efficiency (2026-12-11): opts.concurrency > 1 uploads independent
   * parts in parallel (bounded, see MAX_UPLOAD_CONCURRENCY). Each worker
   * materializes only its own part file, so local temp disk is bounded by
   * concurrency x chunkBytes instead of a full second copy of the file,
   * and splitting overlaps the network instead of preceding it. A part
   * file is deleted as soon as its part lands; a reassembly-failure
   * re-upload re-materializes parts from the source offsets.
   *
   * Failure semantics per part: up to 3 attempts on transient or
   * unknown failures (DNS included, 1s between attempts; a part
   * overwrite is idempotent, so an unclassified Contents error is
   * worth retrying, while a known permanent error fails the part at
   * once), plain upload capped at 1 attempt so attempts
   * never multiply, and exactly one full re-upload on a reassembly size
   * mismatch. When a part exhausts its attempts (or cancel is observed),
   * workers claim no new parts and start no new retries; attempts already
   * in flight settle (cancel also kills tracked children / pkill in the
   * runner), then the first failure is thrown and reassembly never runs.
   * Progress reports cumulative uploadedBytes (monotonic) with the index
   * of the part that just landed, which may complete out of order.
   * Each part gets its own timeout, so the overall call has no single
   * timeout that a 317 MB file could trip.
   */
  async function uploadChunked(
    sessionName,
    localWinPath,
    remotePath,
    {
      chunkBytes = DEFAULT_CHUNK_BYTES,
      timeoutMsPerChunk = 300_000,
      concurrency = 1,
      onProgress = null,
      onChild = null,
      isCanceled = null,
      sleepFn = null,
      retryBackoffMs = null,
    } = {},
  ) {
    // An abort already signalled before the first byte (user cancel or
    // the runner's install-failure abort) spawns no child at all.
    if (typeof isCanceled === "function" && isCanceled()) {
      const err = new Error("Chunked upload canceled before it started.");
      err.code = "CANCELED";
      throw err;
    }
    const size = fs.statSync(localWinPath).size;
    const plan = planUploadChunks(size, chunkBytes);
    if (plan.length <= 1) {
      // Small file: plain upload owns the transient retry (3 attempts).
      return await upload(sessionName, localWinPath, remotePath, {
        timeoutMs: timeoutMsPerChunk,
        onChild,
        isCanceled,
        sleepFn,
        retryBackoffMs,
      });
    }
    const workerCount = Math.min(
      normalizeUploadConcurrency(concurrency),
      plan.length,
    );
    const startedAt = performance.now();
    let totalAttempts = 0;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-upload-"));
    try {
      const partRemotePaths = plan.map((part) =>
        partRemotePath(remotePath, part.index, plan.length),
      );

      // Materialize one part by its explicit [start, end) offsets (m9):
      // fs.readSync at exact positions, never stream chunk boundaries.
      // Synchronous reads on a shared fd are atomic in the JS thread, so
      // parallel workers cannot interleave a read.
      function materializePart(fd, part) {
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
        const partLocal = path.join(
          tmpDir,
          `part${String(part.index + 1).padStart(4, "0")}`,
        );
        fs.writeFileSync(partLocal, buf);
        return partLocal;
      }

      // One full upload pass, then reassembly. Returns nothing on
      // success; throws the first part failure (or the reassembly error).
      async function attemptFullUpload() {
        let uploadedBytes = 0;
        let nextIndex = 0;
        let firstFailure = null;
        const canceled = () =>
          typeof isCanceled === "function" && isCanceled();
        const aborted = () => firstFailure !== null || canceled();

        const fd = fs.openSync(localWinPath, "r");
        try {
          async function worker() {
            while (!aborted()) {
              const i = nextIndex;
              nextIndex += 1;
              if (i >= plan.length) return;
              const part = plan[i];
              let partLocal = null;
              try {
                partLocal = materializePart(fd, part);
                let lastPartError = null;
                for (let attempt = 0; attempt < 3; attempt += 1) {
                  if (attempt > 0 && (aborted() || !partRetryable(lastPartError))) break;
                  try {
                    totalAttempts += 1;
                    await upload(sessionName, partLocal, partRemotePaths[i], {
                      timeoutMs: timeoutMsPerChunk,
                      onChild,
                      maxAttempts: 1,
                    });
                    lastPartError = null;
                    break;
                  } catch (partErr) {
                    lastPartError = partErr;
                    // Known-permanent part failures (403, session
                    // lost, disk full) must not burn 3 attempts per
                    // part. DNS counts as transient, so a WSL DNS flap
                    // retries the part instead of failing the job.
                    if (attempt < 2 && !aborted() && partRetryable(partErr)) {
                      const partSleep =
                        typeof sleepFn === "function" ? sleepFn : defaultSleepFn;
                      await partSleep(
                        Number.isFinite(retryBackoffMs) && retryBackoffMs >= 0
                          ? retryBackoffMs
                          : 1000,
                      );
                    }
                  }
                }
                if (lastPartError) {
                  // Only an exhausted part (or a cancel-interrupted one
                  // whose error is the real cause) aborts the pass. A
                  // part stopped purely by another part's failure keeps
                  // firstFailure as that earlier error.
                  if (!firstFailure && !canceled()) firstFailure = lastPartError;
                  return;
                }
                uploadedBytes += part.size;
                if (typeof onProgress === "function") {
                  onProgress({
                    uploadedBytes,
                    totalBytes: size,
                    chunkIndex: i,
                    chunkCount: plan.length,
                  });
                }
              } catch (err) {
                if (!firstFailure) firstFailure = err;
                return;
              } finally {
                if (partLocal) {
                  try {
                    fs.rmSync(partLocal, { force: true });
                  } catch {
                    // Best-effort: the temp dir removal below is the backstop.
                  }
                }
              }
            }
          }
          await Promise.all(
            Array.from({ length: workerCount }, () => worker()),
          );
        } finally {
          try {
            fs.closeSync(fd);
          } catch {
            // ignore close error: the parts are already uploaded
          }
        }
        if (firstFailure) throw firstFailure;
        if (canceled()) {
          const err = new Error("Chunked upload canceled before all parts landed.");
          err.code = "CANCELED";
          throw err;
        }
        if (uploadedBytes !== size) {
          // Defensive: workers only stop early on failure/cancel, both
          // handled above, so a short total here means a logic bug.
          // Fail closed instead of reassembling a partial upload.
          throw new Error(
            `Chunked upload incomplete: ${uploadedBytes} of ${size} bytes landed.`,
          );
        }

        // Reassembly is a deterministic overwrite plus size verify, so a
        // transient exec failure may retry. A size mismatch is not
        // transient and still earns exactly one full re-upload below.
        // partRemotePaths stays in plan order regardless of the order
        // parts landed in, so reassembly order is unchanged.
        await execCode(
          sessionName,
          buildReassembleCode({
            targetPath: remotePath,
            partPaths: partRemotePaths,
            expectedSize: size,
          }),
          {
            timeoutMs: 120_000,
            onChild,
            operation: "colab exec reassemble-upload",
            retryTransient: true,
            isCanceled,
            sleepFn,
            retryBackoffMs,
          },
        );
      }

      let reassemblyFailed = false;
      try {
        await attemptFullUpload();
      } catch (uploadErr) {
        // Only a reassembly failure earns a full re-upload: the exec
        // step is the only part of the pass that can fail after every
        // part uploaded fine. A part failure already used its 3 attempts.
        // The mismatch text lives in detail now that message is the
        // plain sentence; check both so the one re-upload still fires.
        reassemblyFailed = Boolean(
          uploadErr &&
            /reassembled size mismatch/i.test(
              `${uploadErr.detail || ""}\n${uploadErr.message || ""}`,
            ),
        );
        if (!reassemblyFailed) throw uploadErr;
      }
      if (reassemblyFailed) {
        await attemptFullUpload();
      }
      const durationMs = Math.round(performance.now() - startedAt);
      logAt("info", "colab_cli_upload_chunked_timing", {
        sessionName,
        chunkCount: plan.length,
        totalBytes: size,
        concurrency: workerCount,
        attempts: totalAttempts,
        durationMs,
        throughputMiBps:
          durationMs > 0
            ? Math.round((size / 1024 / 1024 / (durationMs / 1000)) * 100) / 100
            : null,
        outcome: "ok",
      });
      return { chunked: true, chunkCount: plan.length, totalBytes: size };
    } catch (err) {
      logAt("info", "colab_cli_upload_chunked_timing", {
        sessionName,
        chunkCount: plan.length,
        totalBytes: size,
        concurrency: workerCount,
        attempts: totalAttempts,
        durationMs: Math.round(performance.now() - startedAt),
        outcome:
          err && err.code === "CANCELED" ? "canceled" : "error",
        code: err && err.code ? err.code : null,
      });
      throw err;
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup; the OS temp dir reclaims leftovers.
      }
    }
  }

  async function download(
    sessionName,
    remotePath,
    localWinPath,
    { timeoutMs = 120_000, onChild = null, ...retryOpts } = {},
  ) {
    const wslLocal = toWslPath(localWinPath);
    // Idempotent overwrite of the same local path: transient retry by
    // default. Poll, checkpoint, and final-download callers own their
    // own retry cadence and pass maxAttempts: 1 so attempts never
    // multiply and poll strike counting stays exact.
    return await withTransientRetry(
      describeColabCommand(["download", "-s", sessionName, remotePath, wslLocal])
        .commandName,
      () =>
        runColab(["download", "-s", sessionName, remotePath, wslLocal], {
          timeoutMs,
          onChild,
        }),
      retryOpts,
    );
  }

  async function install(
    sessionName,
    packages = PINNED_COLAB_PACKAGES,
    { timeoutMs = 600_000, onChild = null, ...retryOpts } = {},
  ) {
    // Package install is idempotent, so transient transport/server
    // failures retry up to 3 total attempts (1s/2s backoff). DNS
    // failures are fast and never reached the runtime, so the extra
    // attempt is cheap insurance against a WSL DNS flap (live job
    // mxiz7gmc). A true 600s timeout still does not retry: doubling
    // that wait helps nobody and the named timeout is diagnosable.
    return await withTransientRetry(
      describeColabCommand(["install", "-s", sessionName, ...packages]).commandName,
      () =>
        runColab(["install", "-s", sessionName, ...packages], {
          timeoutMs,
          onChild,
        }),
      { maxAttempts: 3, retryTimeout: false, ...retryOpts },
    );
  }

  async function execCode(
    sessionName,
    pythonCode,
    {
      timeoutMs = 120_000,
      execTimeoutSec = 60,
      env = {},
      onChild = null,
      operation = "colab exec",
      retryTransient = false,
      ...retryOpts
    } = {},
  ) {
    const args = ["exec", "-s", sessionName, "--timeout", String(execTimeoutSec)];
    for (const [k, v] of Object.entries(env || {})) {
      args.push("--env", `${k}=${v}`);
    }
    // Arbitrary code never retries by default: the caller must opt in
    // with retryTransient for a provably idempotent snippet (ensure
    // output dir, reassemble upload). The launch exec and the state
    // probe stay single-attempt. Env values and stdin code never enter
    // the command description.
    const run = () =>
      runColab(args, { stdinText: pythonCode, timeoutMs, onChild, operation });
    if (!retryTransient) return await run();
    return await withTransientRetry(
      describeColabCommand(args, operation).commandName,
      run,
      retryOpts,
    );
  }

  async function stop(sessionName) {
    // No retry here: quit cleanup already retries a failed stop, and a
    // stop timeout is not job-critical. The error names the command.
    return await runColab(["stop", "-s", sessionName], { timeoutMs: 30_000 });
  }

  async function sessions({ timeoutMs = 20_000, ...retryOpts } = {}) {
    return await withTransientRetry(
      "colab sessions",
      () => runColab(["sessions"], { timeoutMs }),
      { maxAttempts: 2, ...retryOpts },
    );
  }

  async function usage({ timeoutMs = 20_000, ...retryOpts } = {}) {
    return await withTransientRetry(
      "colab usage",
      () => runColab(["usage"], { timeoutMs }),
      { maxAttempts: 2, ...retryOpts },
    );
  }

  async function logout() {
    // Auth side effect, not job-critical: no retry, named timeout.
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
  MAX_UPLOAD_CONCURRENCY,
  RUNNER_UPLOAD_CONCURRENCY,
  normalizeUploadConcurrency,
  toWslPath,
  sanitizeSessionName,
  shellQuote,
  classifyCliError,
  isTransientColabError,
  describeColabCommand,
  planUploadChunks,
  partRemotePath,
  buildReassembleCode,
  createColabCliClient,
};
