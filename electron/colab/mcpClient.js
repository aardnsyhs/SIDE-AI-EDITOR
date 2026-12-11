"use strict";

const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const {
  StreamableHTTPClientTransport,
} = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { redactSensitiveText } = require("./redact");

const COLAB_MCP_ENDPOINT = "https://colaboratory.googleapis.com/mcp";
const ALLOWED_TOOLS = Object.freeze([
  "list_runtime_specs",
  "list_runtimes",
  "list_sessions",
  "create_runtime",
  "create_session",
  "execute_code",
  "get_runtime",
  "delete_session",
  "delete_runtime",
]);

class ColabMcpError extends Error {
  constructor(code, message, options) {
    super(redactSensitiveText(message), options);
    this.name = "ColabMcpError";
    this.code = code;
    // Structured diagnostic fields (commandName, operation, sessionName,
    // timeoutMs) ride along without entering the message text. loginUrl
    // is deliberately NOT set here: classifyCliError attaches it as a
    // property for the sign-in UI action, and it must never be logged.
    if (options && typeof options === "object") {
      for (const field of ["commandName", "operation", "sessionName", "timeoutMs"]) {
        if (options[field] !== undefined) this[field] = options[field];
      }
    }
  }
}

function classifyColabError(errOrText) {
  const msg = String(
    (errOrText && (errOrText.message || errOrText.error)) || errOrText || "",
  );
  const upper = msg.toUpperCase();
  if (
    upper.includes("FAILED_PRECONDITION") ||
    upper.includes("QUOTA") ||
    upper.includes("CAPACITY") ||
    upper.includes("NO GPU")
  ) {
    return new ColabMcpError(
      "FAILED_PRECONDITION",
      msg || "No Colab T4 capacity or quota exhausted.",
    );
  }
  if (upper.includes("RESOURCE_EXHAUSTED") || upper.includes("429") || upper.includes("RATE LIMIT")) {
    return new ColabMcpError(
      "RESOURCE_EXHAUSTED",
      msg || "Colab API rate limit reached.",
    );
  }
  if (/\b408\b/.test(msg) || upper.includes("REQUEST TIMEOUT")) {
    return new ColabMcpError(
      "HTTP_408",
      msg || "Colab request timed out (HTTP 408).",
    );
  }
  if (upper.includes("DEADLINE_EXCEEDED") || upper.includes("504") || upper.includes("TIMEOUT")) {
    return new ColabMcpError(
      "DEADLINE_EXCEEDED",
      msg || "Colab execution call timed out (DEADLINE_EXCEEDED).",
    );
  }
  if (
    upper.includes("UNAUTHENTICATED") ||
    upper.includes("401") ||
    upper.includes("TOKEN_EXPIRED") ||
    upper.includes("INVALID_CREDENTIALS") ||
    upper.includes("INVALID_GRANT")
  ) {
    return new ColabMcpError(
      "TOKEN_EXPIRED",
      msg || "Colab authentication token expired.",
    );
  }
  // Kernel failures only match specific kernel-death phrasing. A bare
  // "KERNEL" mention (a filename, a log line, a config key) is not a
  // runtime crash: the old pattern matched any message containing KERNEL.
  if (
    upper.includes("OOM") ||
    upper.includes("OUT OF MEMORY") ||
    upper.includes("KERNEL DIED") ||
    upper.includes("KERNEL CRASHED") ||
    upper.includes("KERNEL RESTARTED") ||
    upper.includes("DEAD KERNEL") ||
    upper.includes("NO KERNEL") ||
    upper.includes("KERNEL CONNECTION LOST") ||
    upper.includes("KERNEL FAILED") ||
    upper.includes("KERNEL DISCONNECTED") ||
    upper.includes("SESSION NOT FOUND") ||
    upper.includes("RUNTIME CRASH") ||
    upper.includes("SIGKILL")
  ) {
    return new ColabMcpError(
      "RUNTIME_CRASH",
      msg || "Colab runtime crashed or ran out of RAM.",
    );
  }
  // Transport / HTTP failures, each with a distinct code so the UI can
  // tell the user whether to retry, re-authenticate, or free disk space.
  if (
    upper.includes("NO SPACE LEFT ON DEVICE") ||
    upper.includes("ENOSPC") ||
    upper.includes("DISK FULL")
  ) {
    return new ColabMcpError(
      "DISK_FULL",
      msg || "No space left on device.",
    );
  }
  if (
    upper.includes("ECONNRESET") ||
    upper.includes("SOCKET HANG UP") ||
    upper.includes("ECONNABORTED") ||
    upper.includes("ETIMEDOUT")
  ) {
    return new ColabMcpError(
      "CONNECTION_RESET",
      msg || "Connection to Colab was reset.",
    );
  }
  if (upper.includes("EACCES") || upper.includes("PERMISSION DENIED")) {
    return new ColabMcpError(
      "PERMISSION_DENIED",
      msg || "Permission denied.",
    );
  }
  if (/\b403\b/.test(msg) || upper.includes("FORBIDDEN")) {
    return new ColabMcpError(
      "HTTP_403",
      msg || "Colab request forbidden (HTTP 403).",
    );
  }
  if (/\b500\b/.test(msg) || upper.includes("INTERNAL SERVER ERROR")) {
    return new ColabMcpError(
      "HTTP_500",
      msg || "Colab server error (HTTP 500).",
    );
  }
  if (/\b502\b/.test(msg) || upper.includes("BAD GATEWAY")) {
    return new ColabMcpError(
      "HTTP_502",
      msg || "Colab bad gateway (HTTP 502).",
    );
  }
  if (/\b503\b/.test(msg) || upper.includes("SERVICE UNAVAILABLE")) {
    return new ColabMcpError(
      "HTTP_503",
      msg || "Colab service unavailable (HTTP 503).",
    );
  }
  if (/\b5\d\d\b/.test(msg)) {
    return new ColabMcpError(
      "HTTP_5XX",
      msg || "Colab server error (HTTP 5xx).",
    );
  }
  return new ColabMcpError("COLAB_MCP_ERROR", msg || "Colab MCP call failed.");
}

function parseToolResult(result) {
  if (!result) return null;
  if (result.structuredContent !== undefined) {
    if (result.isError) {
      throw classifyColabError(JSON.stringify(result.structuredContent));
    }
    return result.structuredContent;
  }
  const textParts = Array.isArray(result.content)
    ? result.content
        .filter((item) => item && item.type === "text" && typeof item.text === "string")
        .map((item) => item.text)
    : [];
  const joined = textParts.join("\n").trim();
  if (result.isError) {
    throw classifyColabError(joined || "Colab MCP tool returned an error.");
  }
  if (!joined) return {};
  try {
    return JSON.parse(joined);
  } catch {
    return { text: joined };
  }
}

/**
 * Create a scoped MCP client for Google Colab (Streamable HTTP, v1beta tool surface).
 */
function createColabMcpClient(opts = {}) {
  const endpoint = opts.endpoint || COLAB_MCP_ENDPOINT;
  const getAccessToken = opts.getAccessToken;
  const clientFactory =
    opts.clientFactory ||
    (() => new Client({ name: "side-ai-editor", version: "1.0.0" }));
  const transportFactory =
    opts.transportFactory ||
    ((url, requestInit) => new StreamableHTTPClientTransport(url, { requestInit }));

  let activeClient = null;
  let activeTransport = null;
  let activeToken = null;

  async function ensureConnected(forceReconnect = false) {
    if (typeof getAccessToken !== "function") {
      throw new ColabMcpError("TOKEN_EXPIRED", "Missing OAuth access token provider.");
    }
    const token = await getAccessToken(forceReconnect);
    if (activeClient && !forceReconnect && token === activeToken) {
      return activeClient;
    }
    await close();
    const transport = transportFactory(new URL(endpoint), {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    const client = clientFactory();
    await client.connect(transport);
    activeClient = client;
    activeTransport = transport;
    activeToken = token;
    return client;
  }

  async function callTool(name, args = {}) {
    if (!ALLOWED_TOOLS.includes(name)) {
      throw new ColabMcpError("DISALLOWED_TOOL", `Tool not in Colab spec allowlist: ${name}`);
    }
    try {
      const client = await ensureConnected(false);
      const raw = await client.callTool({ name, arguments: args });
      return parseToolResult(raw);
    } catch (err) {
      const classified = err instanceof ColabMcpError ? err : classifyColabError(err);
      if (classified.code === "TOKEN_EXPIRED") {
        // Refresh token and reconnect once before propagating TOKEN_EXPIRED.
        const client = await ensureConnected(true);
        const retryRaw = await client.callTool({ name, arguments: args });
        return parseToolResult(retryRaw);
      }
      throw classified;
    }
  }

  async function close() {
    if (activeTransport && typeof activeTransport.close === "function") {
      try {
        await activeTransport.close();
      } catch {
        // ignore close errors
      }
    }
    if (activeClient && typeof activeClient.close === "function") {
      try {
        await activeClient.close();
      } catch {
        // ignore close errors
      }
    }
    activeClient = null;
    activeTransport = null;
    activeToken = null;
  }

  return {
    COLAB_MCP_ENDPOINT: endpoint,
    ALLOWED_TOOLS,
    callTool,
    close,
    listRuntimeSpecs: () => callTool("list_runtime_specs", {}),
    listRuntimes: () => callTool("list_runtimes", {}),
    listSessions: (args) => callTool("list_sessions", args),
    createRuntime: (args) => callTool("create_runtime", args),
    getRuntime: (args) => callTool("get_runtime", args),
    deleteRuntime: (args) => callTool("delete_runtime", args),
    createSession: (args) => callTool("create_session", args),
    deleteSession: (args) => callTool("delete_session", args),
    executeCode: (args) => callTool("execute_code", args),
  };
}

module.exports = {
  COLAB_MCP_ENDPOINT,
  ALLOWED_TOOLS,
  ColabMcpError,
  classifyColabError,
  redactSensitiveText,
  createColabMcpClient,
};
