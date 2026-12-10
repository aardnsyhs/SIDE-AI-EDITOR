"use strict";

const fsDefault = require("fs");
const pathDefault = require("path");
const { createColabOAuthManager } = require("../colab/oauth");
const { createColabMcpClient } = require("../colab/mcpClient");
const { createColabRuntimeManager } = require("../colab/runtimeManager");
const { createColabAnalysisRunner } = require("../colab/colabRunner");
const { createColabCliClient } = require("../colab/cliClient");
const { createColabCliRunner } = require("../colab/cliRunner");

const VALID_COLAB_BACKENDS = new Set(["mcp", "cli-wsl"]);

/**
 * Register Colab MCP + CLI (WSL2) OAuth, runtime lifecycle, backend selection, and analysis IPC handlers.
 */
function registerColabIpc(ctx) {
  const { ipcMain, paths, shell, sendToRenderer, log, safeStorage } = ctx;
  const fs = ctx.fs || fsDefault;
  const path = ctx.path || pathDefault;
  const settingsPath = path.join(paths.DATA_DIR, "colab-settings.json");

  function readBackendSetting() {
    try {
      if (!fs.existsSync(settingsPath)) return "mcp";
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      return VALID_COLAB_BACKENDS.has(parsed?.colab_backend)
        ? parsed.colab_backend
        : "mcp";
    } catch {
      return "mcp";
    }
  }

  function writeBackendSetting(backend) {
    if (!VALID_COLAB_BACKENDS.has(backend)) {
      throw new Error(`Invalid colab_backend: ${backend}`);
    }
    let existing = {};
    try {
      if (fs.existsSync(settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          existing = parsed;
        }
      }
    } catch {
      existing = {};
    }
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const tmp = `${settingsPath}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ ...existing, colab_backend: backend }, null, 2),
      "utf8",
    );
    fs.renameSync(tmp, settingsPath);
    return backend;
  }

  // Duration prober for the shared VOD_TOO_LONG guard: ffprobe via the main
  // process context, parsed with parseProbedMeta. Returns seconds or null.
  // When the context does not provide ffprobe (tests), the guard fails
  // closed on unknown durations instead of uploading blindly.
  const probeDurationSec =
    typeof ctx.ffprobeExec === "function" && typeof ctx.parseProbedMeta === "function"
      ? async (vodPath) => {
          const meta = ctx.parseProbedMeta(await ctx.ffprobeExec(vodPath));
          return typeof meta.duration === "number" && Number.isFinite(meta.duration)
            ? meta.duration
            : null;
        }
      : null;

  const oauth =
    ctx.colabOAuth ||
    createColabOAuthManager({
      userDataDir: paths.DATA_DIR,
      safeStorage,
      openExternal: (url) => shell && shell.openExternal && shell.openExternal(url),
    });

  const mcp =
    ctx.colabMcp ||
    createColabMcpClient({
      getAccessToken: (forceRefresh) => oauth.getValidAccessToken(forceRefresh),
    });

  const runtimeManager =
    ctx.colabRuntimeManager || createColabRuntimeManager({});

  const runner =
    ctx.colabRunner ||
    createColabAnalysisRunner({
      oauth,
      mcp,
      runtimeManager,
      paths,
      sendToRenderer,
      log,
      probeDurationSec,
    });

  const cli = ctx.colabCli || createColabCliClient({ log });

  const cliRunner =
    ctx.colabCliRunner ||
    createColabCliRunner({
      cli,
      paths,
      sendToRenderer,
      log,
      probeDurationSec,
    });

  ipcMain.handle("colab:get-backend", async () => {
    return { backend: readBackendSetting() };
  });

  ipcMain.handle("colab:set-backend", async (_e, payload) => {
    const backend = payload && payload.backend;
    return { backend: writeBackendSetting(backend) };
  });

  ipcMain.handle("colab:get-cli-status", async () => {
    const wsl = await cli.checkWslAvailable();
    if (!wsl.available) {
      return {
        wslAvailable: false,
        installed: false,
        version: null,
        error: wsl.error || "WSL2 unavailable",
      };
    }
    const ver = await cli.checkCliVersion();
    let usageText = "";
    if (ver.installed) {
      try {
        const u = await cli.usage();
        usageText = (u.stdout || "").trim();
      } catch {
        usageText = "";
      }
    }
    // Note: google-colab-cli 0.8.1 `colab usage` omits the signed-in email; verify hoky230726@gmail.com manually in WSL.
    return {
      wslAvailable: true,
      installed: ver.installed,
      version: ver.version,
      raw: ver.raw || "",
      usageText,
      error: ver.error || null,
    };
  });

  // m20: a logout must never silently kill a running Colab job. Both
  // runners are checked in the main process (not renderer state, so a
  // stale renderer cannot bypass it). Blocked, with a clear message, is
  // the chosen behavior: no confirmation dance, the user waits or
  // cancels the job first. Runners without getAnyActiveJob (older mocks)
  // report no job rather than blocking every logout.
  function findActiveColabJob() {
    return (
      (typeof cliRunner.getAnyActiveJob === "function" &&
        cliRunner.getAnyActiveJob()) ||
      (typeof runner.getAnyActiveJob === "function" &&
        runner.getAnyActiveJob()) ||
      null
    );
  }

  function buildLogoutBlocked(active) {
    return {
      ok: false,
      blocked: true,
      jobId: active.jobId,
      vodId: active.vodId,
      backend: active.backend,
      message: `A Colab job is still running (job ${active.jobId}, ${active.backend}). Wait for it to finish or cancel it first, then sign out.`,
    };
  }

  ipcMain.handle("colab:cli-logout", async () => {
    const active = findActiveColabJob();
    if (active) return buildLogoutBlocked(active);
    await cliRunner.cleanupAll();
    await cli.logout();
    return { ok: true };
  });

  ipcMain.handle("colab:get-auth-status", async () => {
    return oauth.getAuthStatus();
  });

  ipcMain.handle("colab:save-oauth-config", async (_e, payload) => {
    const { clientId, clientSecret } = payload || {};
    return oauth.saveOAuthConfig({ clientId, clientSecret });
  });

  ipcMain.handle("colab:start-oauth", async () => {
    return await oauth.startInteractiveAuth();
  });

  ipcMain.handle("colab:get-manual-auth-url", async () => {
    return oauth.createManualAuthSession();
  });

  ipcMain.handle("colab:complete-oauth-code", async (_e, payload) => {
    const code = typeof payload === "string" ? payload : payload && payload.code;
    return await oauth.completeManualCode(code);
  });

  ipcMain.handle("colab:logout", async () => {
    const active = findActiveColabJob();
    if (active) return buildLogoutBlocked(active);
    await runtimeManager.cleanupAll(mcp);
    return oauth.logout();
  });

  ipcMain.handle("colab:start-analysis", async (_e, params) => {
    const backend = readBackendSetting();
    if (backend === "cli-wsl") {
      return await cliRunner.startColabJob(params || {});
    }
    return await runner.startColabJob(params || {});
  });

  ipcMain.handle("colab:cancel-analysis", async (_e, payload) => {
    const jobId = payload && payload.jobId;
    const cliRes = cliRunner.cancelColabJob(jobId);
    if (cliRes && cliRes.ok) return cliRes;
    return runner.cancelColabJob(jobId);
  });

  // Active Colab job lookup for the review workspace: the local worker
  // registry (vod:get-active-analysis) cannot see Colab jobs, which live in
  // the runners' own activeJobs maps. Returns inactive when nothing runs.
  ipcMain.handle("colab:get-active-job", async (_e, payload) => {
    const vodId =
      payload && typeof payload.vodId === "string" ? payload.vodId : null;
    const found =
      (vodId && typeof cliRunner.getActiveJobForVod === "function" &&
        cliRunner.getActiveJobForVod(vodId)) ||
      (vodId && typeof runner.getActiveJobForVod === "function" &&
        runner.getActiveJobForVod(vodId)) ||
      null;
    if (found) {
      return { active: true, jobId: found.jobId, vodId: found.vodId, backend: found.backend };
    }
    return { active: false, jobId: null, vodId: vodId || null, backend: null };
  });

  // Last polled progress for a Colab CLI job, so the review workspace can
  // restore the progress bar after remount instead of showing 0%. The file
  // is written by the CLI runner's poll loop (jobDir/colab_progress.json).
  // Returns progress: null when the file is missing or unparsable.
  ipcMain.handle("colab:get-last-progress", async (_e, payload) => {
    const jobId = payload && payload.jobId;
    const assertSafeJobId =
      (ctx.helpers && typeof ctx.helpers.assertSafeJobId === "function"
        ? ctx.helpers.assertSafeJobId
        : (id) => {
            if (typeof id !== "string" || !/^job_[a-zA-Z0-9_-]+$/.test(id)) {
              throw new Error(`Invalid job ID: ${id}`);
            }
          });
    assertSafeJobId(jobId);
    const progressPath = path.join(
      paths.ANALYSIS_CACHE_DIR,
      jobId,
      "colab_progress.json",
    );
    try {
      if (!fs.existsSync(progressPath)) return { progress: null };
      const parsed = JSON.parse(fs.readFileSync(progressPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { progress: null };
      }
      return {
        progress: {
          stage: typeof parsed.stage === "string" ? parsed.stage : null,
          percent:
            typeof parsed.percent === "number" && Number.isFinite(parsed.percent)
              ? parsed.percent
              : null,
          message: typeof parsed.message === "string" ? parsed.message : null,
        },
      };
    } catch {
      return { progress: null };
    }
  });

  ipcMain.handle("colab:cleanup-runtime", async () => {
    await Promise.allSettled([
      runtimeManager.cleanupAll(mcp),
      cliRunner.cleanupAll(),
    ]);
    return { ok: true };
  });

  return {
    oauth,
    mcp,
    runtimeManager,
    runner,
    cli,
    cliRunner,
  };
}

module.exports = {
  VALID_COLAB_BACKENDS,
  registerColabIpc,
};
