"use strict";

const { createColabOAuthManager } = require("../colab/oauth");
const { createColabMcpClient } = require("../colab/mcpClient");
const { createColabRuntimeManager } = require("../colab/runtimeManager");
const { createColabAnalysisRunner } = require("../colab/colabRunner");

/**
 * Register Colab MCP OAuth, runtime lifecycle, and remote analysis IPC handlers.
 */
function registerColabIpc(ctx) {
  const { ipcMain, paths, shell, sendToRenderer, log, safeStorage } = ctx;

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
    return await runner.startColabJob(params || {});
  });

  ipcMain.handle("colab:cancel-analysis", async (_e, payload) => {
    const jobId = payload && payload.jobId;
    return runner.cancelColabJob(jobId);
  });

  ipcMain.handle("colab:cleanup-runtime", async () => {
    await runtimeManager.cleanupAll(mcp);
    return { ok: true };
  });

  return {
    oauth,
    mcp,
    runtimeManager,
    runner,
  };
}

module.exports = { registerColabIpc };
