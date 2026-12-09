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

  const cli = ctx.colabCli || createColabCliClient({});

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

  ipcMain.handle("colab:cli-logout", async () => {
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
