"use strict";

const { spawn: spawnDefault } = require("child_process");
const { ColabMcpError, classifyColabError } = require("./mcpClient");

const WSL_PATH_PREAMBLE =
  'export PATH="$HOME/.local/bin:$HOME/.venv/colab-cli/bin:/usr/local/bin:$PATH"';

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

  if (
    lower.includes("session") &&
    (lower.includes("not found") || lower.includes("does not exist") || lower.includes("no active session"))
  ) {
    return new ColabMcpError(
      "RUNTIME_CRASH",
      raw || "Colab CLI session disconnected or expired.",
    );
  }

  return classifyColabError(raw || `colab exited with code ${exitCode}`);
}

/**
 * Create a WSL2-backed client for google-colab-cli (0.8.1+).
 */
function createColabCliClient(opts = {}) {
  const spawnFn = opts.spawn || spawnDefault;

  function runWslCommand(wslArgs, { stdinText = null, timeoutMs = 120_000, onChild = null } = {}) {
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
              reject(
                new ColabMcpError(
                  "DEADLINE_EXCEEDED",
                  `WSL colab command timed out after ${Math.round(timeoutMs / 1000)}s.`,
                ),
              );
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
    const res = await runWslCommand(["-e", "bash", "-c", cmdLine], optsRun);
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
    download,
    install,
    execCode,
    stop,
    sessions,
    usage,
    logout,
    runColab,
  };
}

module.exports = {
  PINNED_COLAB_PACKAGES,
  toWslPath,
  sanitizeSessionName,
  shellQuote,
  classifyCliError,
  createColabCliClient,
};
