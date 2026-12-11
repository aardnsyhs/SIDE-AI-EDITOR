"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  ColabMcpError,
  classifyColabError,
  plainColabErrorMessage,
  isTransientColabError,
} = require("./mcpClient");

const DEFAULT_IDLE_DELETE_MS = 10 * 60 * 1000;
// 24 MiB raw bytes (~32 MB base64 JSON), safely under Jupyter/Colab 50 MB chunk limit
const DEFAULT_UPLOAD_CHUNK_BYTES = 24 * 1024 * 1024;

function extractConnectionInfo(runtimeObj) {
  if (!runtimeObj || typeof runtimeObj !== "object") return null;
  const info = runtimeObj.connectionInfo || null;
  if (!info || !info.url || !info.token) return null;
  return {
    url: String(info.url).replace(/\/+$/, ""),
    token: String(info.token),
  };
}

function isT4Runtime(rt) {
  return Boolean(rt && rt.runtimeSpec && rt.runtimeSpec.accelerator === "T4");
}

function isEligibleT4Spec(spec) {
  return Boolean(
    spec &&
      spec.eligible !== false &&
      spec.key &&
      spec.key.accelerator === "T4",
  );
}

/**
 * Manage Colab T4 runtime reuse, chunked Jupyter Contents/files HTTP transfer, and cleanup.
 */
function createColabRuntimeManager(opts = {}) {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const fsApi = opts.fs || fs;
  const idleDeleteMs = Number.isFinite(opts.idleDeleteMs)
    ? opts.idleDeleteMs
    : DEFAULT_IDLE_DELETE_MS;
  const uploadChunkBytes = Number.isFinite(opts.uploadChunkBytes)
    ? opts.uploadChunkBytes
    : DEFAULT_UPLOAD_CHUNK_BYTES;
  const sleepFn =
    typeof opts.sleepFn === "function"
      ? opts.sleepFn
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const retryBackoffMs =
    Number.isFinite(opts.retryBackoffMs) && opts.retryBackoffMs >= 0
      ? opts.retryBackoffMs
      : 1000;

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
        await mcp.deleteRuntime({ name: runtimeName, allowMissing: true });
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
      const runtimes = Array.isArray(listRes && listRes.runtimes)
        ? listRes.runtimes
        : [];
      for (const rt of runtimes) {
        if (!isT4Runtime(rt) || !rt.name) continue;
        let idle = true;
        if (typeof mcp.listSessions === "function") {
          try {
            const sessRes = await mcp.listSessions({ parent: rt.name });
            const sessions = Array.isArray(sessRes && sessRes.sessions)
              ? sessRes.sessions
              : [];
            idle = sessions.length === 0;
          } catch {
            idle = true;
          }
        }
        if (!idle) continue;

        const runtimeName = rt.name;
        cancelIdleCleanup(runtimeName);
        trackedRuntimes.add(runtimeName);
        let conn = extractConnectionInfo(rt);
        if (!conn) {
          const fresh = await mcp.getRuntime({ name: runtimeName });
          conn = extractConnectionInfo(fresh);
        }
        return { runtimeName, connectionInfo: conn, reused: true };
      }
    }

    const specsRes = await mcp.listRuntimeSpecs();
    const specs = Array.isArray(specsRes && specsRes.runtimeSpecs)
      ? specsRes.runtimeSpecs
      : [];
    const t4Spec = specs.find(isEligibleT4Spec);
    if (!t4Spec) {
      throw new ColabMcpError(
        "FAILED_PRECONDITION",
        "No eligible T4 GPU runtime spec available on your Colab account.",
      );
    }

    const created = await mcp.createRuntime({
      runtime: { runtimeSpec: t4Spec.key },
      requestId: crypto.randomUUID(),
    });
    const runtimeName = created && created.name ? String(created.name) : "";
    if (!runtimeName) {
      throw new ColabMcpError(
        "COLAB_MCP_ERROR",
        "Colab create_runtime did not return a runtime resource name.",
      );
    }
    trackedRuntimes.add(runtimeName);
    cancelIdleCleanup(runtimeName);
    let conn = extractConnectionInfo(created);
    if (!conn) {
      const fresh = await mcp.getRuntime({ name: runtimeName });
      conn = extractConnectionInfo(fresh);
    }
    return { runtimeName, connectionInfo: conn, reused: false };
  }

  async function refreshConnectionInfo(mcp, runtimeName) {
    const fresh = await mcp.getRuntime({ name: runtimeName });
    const conn = extractConnectionInfo(fresh);
    if (!conn) {
      throw new ColabMcpError(
        "COLAB_MCP_ERROR",
        `Colab get_runtime did not return connectionInfo for ${runtimeName}.`,
      );
    }
    return conn;
  }

  // HTTP status to error code for Contents transfers. The response
  // body is diagnostic detail for logs only; message stays plain.
  function contentsHttpError(kind, cleanName, status, errText) {
    const code =
      status === 429
        ? "RESOURCE_EXHAUSTED"
        : status === 408
          ? "HTTP_408"
          : status === 403
            ? "HTTP_403"
            : status >= 500 && status <= 599
              ? `HTTP_${status}`
              : kind === "upload"
                ? "COLAB_UPLOAD_FAILED"
                : "COLAB_DOWNLOAD_FAILED";
    const known = ["RESOURCE_EXHAUSTED", "HTTP_408", "HTTP_403"].includes(code) ||
      /^HTTP_5\d\d$/.test(code);
    return new ColabMcpError(
      known ? code : kind === "upload" ? "COLAB_UPLOAD_FAILED" : "COLAB_DOWNLOAD_FAILED",
      plainColabErrorMessage(
        known ? code : kind === "upload" ? "COLAB_UPLOAD_FAILED" : "COLAB_DOWNLOAD_FAILED",
      ),
      {
        detail: `Failed ${kind === "upload" ? "uploading" : "downloading"} ${cleanName} ${kind === "upload" ? "to" : "from"} Colab runtime (${status}): ${errText || ""}`,
      },
    );
  }

  function contentsFetchError(kind, cleanName, err) {
    const classified = classifyColabError(err);
    if (classified.code !== "COLAB_MCP_ERROR") return classified;
    const code = kind === "upload" ? "COLAB_UPLOAD_FAILED" : "COLAB_DOWNLOAD_FAILED";
    return new ColabMcpError(code, plainColabErrorMessage(code), {
      detail: `${cleanName}: ${classified.detail || classified.message}`,
    });
  }

  async function putChunkWithRefresh(
    activeConn,
    cleanName,
    payloadObj,
    refreshFn,
  ) {
    let conn = activeConn;
    const body = JSON.stringify(payloadObj);
    let refreshed = false;
    // A DNS failure means the request never reached the runtime, so
    // resending the same chunk cannot duplicate an append; that is
    // the only transport failure retried here. Ambiguous failures
    // (reset, 5xx) keep single-attempt semantics for chunked uploads.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const url = `${conn.url}/api/contents/content/${encodeURIComponent(cleanName)}`;
      let res;
      try {
        res = await fetchFn(url, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "X-Colab-Runtime-Proxy-Token": conn.token,
          },
          body,
        });
      } catch (err) {
        const classified = contentsFetchError("upload", cleanName, err);
        if (attempt < 3 && classified.code === "DNS_RESOLUTION_FAILED") {
          await sleepFn(retryBackoffMs * 2 ** (attempt - 1));
          continue;
        }
        throw classified;
      }
      if ((res.status === 401 || res.status === 403) && !refreshed && refreshFn) {
        refreshed = true;
        conn = await refreshFn();
        continue;
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw contentsHttpError("upload", cleanName, res.status, errText);
      }
      return conn;
    }
    return conn;
  }

  /**
   * Stream local file from disk and upload via Jupyter Contents API in <50 MB chunks.
   */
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
    const cleanName = String(remoteFilename).replace(/^\/+/, "");
    const stat = fsApi.statSync(localFilePath);
    const totalSize = stat.size;
    let activeConn = connectionInfo;

    if (totalSize <= uploadChunkBytes) {
      const bytes = fsApi.readFileSync(localFilePath);
      return await putChunkWithRefresh(
        activeConn,
        cleanName,
        {
          type: "file",
          format: "base64",
          content: bytes.toString("base64"),
        },
        refreshFn,
      );
    }

    const totalChunks = Math.ceil(totalSize / uploadChunkBytes);
    const fd = fsApi.openSync(localFilePath, "r");
    try {
      for (let i = 0; i < totalChunks; i += 1) {
        const offset = i * uploadChunkBytes;
        const len = Math.min(uploadChunkBytes, totalSize - offset);
        const buf = Buffer.allocUnsafe(len);
        const bytesRead = fsApi.readSync(fd, buf, 0, len, offset);
        const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);
        const isLast = i === totalChunks - 1;
        activeConn = await putChunkWithRefresh(
          activeConn,
          cleanName,
          {
            type: "file",
            format: "base64",
            chunk: isLast ? -1 : i + 1,
            content: slice.toString("base64"),
          },
          refreshFn,
        );
      }
    } finally {
      fsApi.closeSync(fd);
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
    let refreshed = false;
    // GET overwrite of the same local path is idempotent: transient
    // failures (DNS included) retry up to 3 total attempts, plus one
    // connection refresh on 401/403 as before.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const url = `${activeConn.url}/files/content/${cleanPath}`;
      let res;
      try {
        res = await fetchFn(url, {
          method: "GET",
          headers: {
            "X-Colab-Runtime-Proxy-Token": activeConn.token,
          },
        });
      } catch (err) {
        const classified = contentsFetchError("download", cleanPath, err);
        if (attempt < 3 && isTransientColabError(classified)) {
          await sleepFn(retryBackoffMs * 2 ** (attempt - 1));
          continue;
        }
        throw classified;
      }
      if ((res.status === 401 || res.status === 403) && !refreshed && refreshFn) {
        refreshed = true;
        activeConn = await refreshFn();
        continue;
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        const classified = contentsHttpError("download", cleanPath, res.status, errText);
        if (attempt < 3 && isTransientColabError(classified)) {
          await sleepFn(retryBackoffMs * 2 ** (attempt - 1));
          continue;
        }
        throw classified;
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
      await mcp.deleteRuntime({ name: runtimeName, allowMissing: true });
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
    DEFAULT_UPLOAD_CHUNK_BYTES,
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
  DEFAULT_UPLOAD_CHUNK_BYTES,
  extractConnectionInfo,
  createColabRuntimeManager,
};
