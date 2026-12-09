"use strict";

const fs = require("fs");
const path = require("path");
const { ColabMcpError } = require("./mcpClient");

const DEFAULT_IDLE_DELETE_MS = 10 * 60 * 1000;

function extractConnectionInfo(runtimeObj) {
  if (!runtimeObj || typeof runtimeObj !== "object") return null;
  const info =
    runtimeObj.connectionInfo ||
    runtimeObj.connection_info ||
    (runtimeObj.runtime &&
      (runtimeObj.runtime.connectionInfo || runtimeObj.runtime.connection_info)) ||
    null;
  if (!info || !info.url || !info.token) return null;
  return {
    url: String(info.url).replace(/\/+$/, ""),
    token: String(info.token),
  };
}

function extractRuntimeName(runtimeObj) {
  if (!runtimeObj || typeof runtimeObj !== "object") return "";
  return (
    runtimeObj.name ||
    runtimeObj.runtimeName ||
    runtimeObj.runtime_name ||
    (runtimeObj.runtime && runtimeObj.runtime.name) ||
    ""
  );
}

function isT4Runtime(rt) {
  const text = JSON.stringify(rt || {}).toUpperCase();
  return text.includes("T4");
}

function isIdleOrReadyRuntime(rt) {
  const state = String((rt && (rt.state || rt.status)) || "").toUpperCase();
  if (!state) return true;
  return !state.includes("DELET") && !state.includes("ERROR") && !state.includes("FAILED");
}

/**
 * Manage Colab T4 runtime reuse, Jupyter Contents/files HTTP transfer, and cleanup.
 */
function createColabRuntimeManager(opts = {}) {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const fsApi = opts.fs || fs;
  const idleDeleteMs = Number.isFinite(opts.idleDeleteMs)
    ? opts.idleDeleteMs
    : DEFAULT_IDLE_DELETE_MS;

  const trackedRuntimes = new Set();
  const idleTimers = new Map();

  function cancelIdleCleanup(runtimeName) {
    const timer = idleTimers.get(runtimeName);
    if (timer) {
      clearTimeout(timer);
      idleTimers.delete(runtimeName);
    }
  }

  function scheduleIdleCleanup(runtimeName, mcp, delayMs = idleDeleteMs) {
    if (!runtimeName || !mcp) return;
    cancelIdleCleanup(runtimeName);
    const timer = setTimeout(async () => {
      idleTimers.delete(runtimeName);
      try {
        await mcp.deleteRuntime({ runtimeName });
      } catch {
        // Ignore cleanup failure on already-expired runtime
      } finally {
        trackedRuntimes.delete(runtimeName);
      }
    }, delayMs);
    if (typeof timer.unref === "function") timer.unref();
    idleTimers.set(runtimeName, timer);
  }

  async function ensureT4Runtime(mcp, { forceNew = false } = {}) {
    if (!forceNew) {
      const listRes = await mcp.listRuntimes();
      const runtimes = Array.isArray(listRes?.runtimes)
        ? listRes.runtimes
        : Array.isArray(listRes)
          ? listRes
          : [];
      const reusable = runtimes.find((rt) => isT4Runtime(rt) && isIdleOrReadyRuntime(rt));
      if (reusable) {
        const runtimeName = extractRuntimeName(reusable);
        cancelIdleCleanup(runtimeName);
        trackedRuntimes.add(runtimeName);
        let conn = extractConnectionInfo(reusable);
        if (!conn) {
          const fresh = await mcp.getRuntime({ runtimeName });
          conn = extractConnectionInfo(fresh);
        }
        return { runtimeName, connectionInfo: conn, reused: true };
      }
    }

    const specsRes = await mcp.listRuntimeSpecs();
    const specs = Array.isArray(specsRes?.runtimeSpecs)
      ? specsRes.runtimeSpecs
      : Array.isArray(specsRes?.specs)
        ? specsRes.specs
        : Array.isArray(specsRes)
          ? specsRes
          : [];
    const t4Spec = specs.find((s) => isT4Runtime(s));
    if (!t4Spec) {
      throw new ColabMcpError(
        "FAILED_PRECONDITION",
        "No T4 GPU runtime spec available on your Colab account.",
      );
    }

    const specName = t4Spec.name || t4Spec.id || t4Spec.accelerator || "GPU_T4";
    const created = await mcp.createRuntime({ runtimeSpec: specName });
    const runtimeName = extractRuntimeName(created);
    if (!runtimeName) {
      throw new ColabMcpError(
        "COLAB_MCP_ERROR",
        "Colab create_runtime did not return a runtime name.",
      );
    }
    trackedRuntimes.add(runtimeName);
    cancelIdleCleanup(runtimeName);
    let conn = extractConnectionInfo(created);
    if (!conn) {
      const fresh = await mcp.getRuntime({ runtimeName });
      conn = extractConnectionInfo(fresh);
    }
    return { runtimeName, connectionInfo: conn, reused: false };
  }

  async function refreshConnectionInfo(mcp, runtimeName) {
    const fresh = await mcp.getRuntime({ runtimeName });
    const conn = extractConnectionInfo(fresh);
    if (!conn) {
      throw new ColabMcpError(
        "COLAB_MCP_ERROR",
        `Colab get_runtime did not return connectionInfo for ${runtimeName}.`,
      );
    }
    return conn;
  }

  async function uploadFileToRuntime(
    connectionInfo,
    remoteFilename,
    localFilePath,
    refreshFn,
  ) {
    if (!connectionInfo || !connectionInfo.url || !connectionInfo.token) {
      throw new ColabMcpError(
        "COLAB_MCP_ERROR",
        "Missing runtime connectionInfo for file upload.",
      );
    }
    const bytes = fsApi.readFileSync(localFilePath);
    const body = JSON.stringify({
      type: "file",
      format: "base64",
      content: bytes.toString("base64"),
    });
    const cleanName = String(remoteFilename).replace(/^\/+/, "");

    let activeConn = connectionInfo;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const url = `${activeConn.url}/api/contents/content/${encodeURIComponent(cleanName)}`;
      const res = await fetchFn(url, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-Colab-Runtime-Proxy-Token": activeConn.token,
        },
        body,
      });
      if ((res.status === 401 || res.status === 403) && attempt === 0 && refreshFn) {
        activeConn = await refreshFn();
        continue;
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new ColabMcpError(
          res.status === 429 ? "RESOURCE_EXHAUSTED" : "COLAB_UPLOAD_FAILED",
          `Failed uploading ${cleanName} to Colab runtime (${res.status}): ${errText}`,
        );
      }
      return activeConn;
    }
    return activeConn;
  }

  async function downloadFileFromRuntime(
    connectionInfo,
    remoteRelativePath,
    localDestPath,
    refreshFn,
  ) {
    if (!connectionInfo || !connectionInfo.url || !connectionInfo.token) {
      throw new ColabMcpError(
        "COLAB_MCP_ERROR",
        "Missing runtime connectionInfo for file download.",
      );
    }
    const cleanPath = String(remoteRelativePath).replace(/^\/+/, "");
    let activeConn = connectionInfo;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const url = `${activeConn.url}/files/content/${cleanPath}`;
      const res = await fetchFn(url, {
        method: "GET",
        headers: {
          "X-Colab-Runtime-Proxy-Token": activeConn.token,
        },
      });
      if ((res.status === 401 || res.status === 403) && attempt === 0 && refreshFn) {
        activeConn = await refreshFn();
        continue;
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new ColabMcpError(
          "COLAB_DOWNLOAD_FAILED",
          `Failed downloading ${cleanPath} from Colab runtime (${res.status}): ${errText}`,
        );
      }
      const arr = Buffer.from(await res.arrayBuffer());
      fsApi.mkdirSync(path.dirname(localDestPath), { recursive: true });
      const tmp = `${localDestPath}.tmp`;
      fsApi.writeFileSync(tmp, arr);
      fsApi.renameSync(tmp, localDestPath);
      return activeConn;
    }
    return activeConn;
  }

  async function deleteRuntimeNow(mcp, runtimeName) {
    if (!runtimeName) return;
    cancelIdleCleanup(runtimeName);
    trackedRuntimes.delete(runtimeName);
    try {
      await mcp.deleteRuntime({ runtimeName });
    } catch {
      // Ignore already deleted runtime
    }
  }

  async function cleanupAll(mcp) {
    const names = [...trackedRuntimes];
    for (const name of names) {
      await deleteRuntimeNow(mcp, name);
    }
  }

  return {
    ensureT4Runtime,
    refreshConnectionInfo,
    uploadFileToRuntime,
    downloadFileFromRuntime,
    scheduleIdleCleanup,
    cancelIdleCleanup,
    deleteRuntimeNow,
    cleanupAll,
    _trackedRuntimes: trackedRuntimes,
  };
}

module.exports = {
  DEFAULT_IDLE_DELETE_MS,
  extractConnectionInfo,
  extractRuntimeName,
  createColabRuntimeManager,
};
