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
    // detail carries the full redacted raw stderr/traceback for logs
    // only: message stays a plain user-facing sentence, and checkpoint
    // or renderer surfaces must never read detail.
    if (options && typeof options === "object") {
      for (const field of ["commandName", "operation", "sessionName", "timeoutMs", "failedStage"]) {
        if (options[field] !== undefined) this[field] = options[field];
      }
      if (options.detail !== undefined && options.detail !== null) {
        this.detail = redactSensitiveText(options.detail);
      }
    }
  }
}

/**
 * One plain sentence per error code, naming the cause and the next
 * action. This is the only text checkpoint.json and the renderer get
 * for a failed Colab job; the full redacted diagnostic stays in
 * err.detail and reaches log.error only. The CLI backend gets the WSL
 * wording for DNS and sign-in, because that is where the fix happens.
 */
function plainColabErrorMessage(code, { backend = null, stage = null } = {}) {
  const cli = backend === "cli-wsl";
  if (/^HTTP_5\d\d$/.test(String(code || ""))) {
    return `Server Colab bermasalah (${String(code).replace("HTTP_", "HTTP ")}), tunggu sebentar lalu jalankan ulang.`;
  }
  switch (code) {
    case "DNS_RESOLUTION_FAILED":
      return cli
        ? "DNS gagal di WSL, periksa koneksi atau jalankan ulang."
        : "DNS gagal, periksa koneksi atau jalankan ulang.";
    case "GPU_OOM": {
      // Name the stage that actually failed: a transcribing-stage
      // OOM must not present as an analyzing failure (mxj9937j).
      const where =
        stage === "transcribing"
          ? "saat transkripsi"
          : stage === "analyzing"
            ? "saat analisis"
            : "saat analisis";
      return `Memori GPU Colab habis ${where}, coba lagi atau pilih Whisper large-v3-turbo di Settings lalu jalankan ulang.`;
    }
    case "FAILED_PRECONDITION":
      return "Kapasitas GPU Colab tidak tersedia, coba lagi nanti.";
    case "RESOURCE_EXHAUSTED":
      return "Batas permintaan Colab tercapai, tunggu sebentar lalu jalankan ulang.";
    case "HTTP_408":
      return "Colab tidak merespons tepat waktu (HTTP 408), jalankan ulang analisisnya.";
    case "DEADLINE_EXCEEDED":
      return "Permintaan ke Colab kehabisan waktu, jalankan ulang analisisnya.";
    case "TOKEN_EXPIRED":
      return cli
        ? "Sesi Google untuk google-colab-cli kedaluwarsa, jalankan colab new -s test --gpu T4 di WSL untuk masuk lagi lalu jalankan ulang."
        : "Sesi Google Colab kedaluwarsa, masuk lagi lalu jalankan ulang.";
    case "CLI_NOT_LOGGED_IN":
      return "google-colab-cli belum masuk akun Google, jalankan colab new -s test --gpu T4 di WSL untuk masuk lalu jalankan ulang.";
    case "CLI_NOT_INSTALLED":
      return "google-colab-cli belum terpasang di WSL2, jalankan uv tool install --force --with keyrings.alt google-colab-cli lalu jalankan ulang.";
    case "WSL_MISSING":
      return "WSL2 belum tersedia, jalankan wsl --install dan pasang Ubuntu lalu jalankan ulang.";
    case "RUNTIME_CRASH":
      return "Runtime Colab terputus, jalankan ulang analisisnya.";
    case "DISK_FULL":
      return "Ruang penyimpanan penuh, kosongkan ruang atau pakai potongan video lebih kecil lalu jalankan ulang.";
    case "CONNECTION_RESET":
      return "Koneksi ke Colab terputus, periksa koneksi lalu jalankan ulang.";
    case "PERMISSION_DENIED":
      return "Colab menolak akses, periksa akun Google dan izin file lalu jalankan ulang.";
    case "HTTP_403":
      return "Colab menolak permintaan (HTTP 403), periksa akun Google lalu jalankan ulang.";
    case "HTTP_500":
    case "HTTP_502":
    case "HTTP_503":
    case "HTTP_5XX":
      return `Server Colab bermasalah (${String(code).replace("HTTP_", "HTTP ")}), tunggu sebentar lalu jalankan ulang.`;
    case "PIPELINE_TIMEOUT":
      return "Pipeline Colab berhenti merespons, jalankan ulang analisisnya.";
    case "LAUNCH_UNKNOWN":
      return "Status peluncuran Colab tidak dapat dipastikan, periksa runtime sebelum menjalankan ulang.";
    case "VOD_TOO_LONG":
      return "Video terlalu panjang untuk Colab, potong maksimal 10 menit lalu jalankan ulang.";
    case "ALREADY_RUNNING":
      return "Analisis Colab untuk video ini masih berjalan, tunggu selesai atau batalkan dulu.";
    case "COLAB_UPLOAD_FAILED":
      return "Unggahan ke Colab gagal, periksa koneksi lalu jalankan ulang.";
    case "COLAB_DOWNLOAD_FAILED":
      return "Unduhan dari Colab gagal, periksa koneksi lalu jalankan ulang.";
    case "CANCELED":
      return "Analisis Colab dibatalkan, jalankan ulang bila masih diperlukan.";
    default:
      return "Analisis Colab gagal, periksa log lalu jalankan ulang.";
  }
}

// DNS/name-resolution failures, grounded in the shapes Python
// (urllib3/socket), Node (fetch/dns), curl, and Chromium actually emit.
// Deliberately narrow: "failed to resolve" only counts with a host/name
// object, so dependency or module resolution errors never match.
const DNS_ERROR_PATTERN =
  /\bNameResolutionError\b|\bgaierror\b|\bgetaddrinfo\b|\bEAI_AGAIN\b|\bENOTFOUND\b|\bUnknownHostException\b|\bERR_NAME_NOT_RESOLVED\b|\bDNS_PROBE_FINISHED_NXDOMAIN\b|name or service not known|temporary failure in name resolution|nodename nor servname provided|(?:failed|could not|couldn't|cannot|can't|unable) to resolve (?:the )?(?:host|hostname|domain|name)\b|could(?:n't| not) resolve host/i;

function isDnsResolutionError(errOrText) {
  if (errOrText && errOrText.code === "DNS_RESOLUTION_FAILED") return true;
  return DNS_ERROR_PATTERN.test(collectErrorText(errOrText));
}

/**
 * Transient transport/server failures worth a bounded retry on
 * idempotent operations only. Permanent failures never retry: auth,
 * session lost, disk full, permission, quota, missing WSL/CLI, other
 * 4xx. opts.retryTimeout=false excludes DEADLINE_EXCEEDED (install: a
 * 600s timeout retry would double a long wait), but DNS always counts
 * as transient: a name-resolution failure is fast, the request never
 * reached the server, and WSL DNS flaps recover on their own (live
 * job mxiz7gmc, where the traceback's TimeoutSauce wording used to
 * mask the DNS root cause as a deadline).
 */
function isTransientColabError(err, { retryTimeout = true } = {}) {
  const code = err && err.code ? String(err.code) : "";
  if (code === "DNS_RESOLUTION_FAILED") return true;
  if (code === "DEADLINE_EXCEEDED") return retryTimeout;
  return (
    code === "CONNECTION_RESET" ||
    code === "RESOURCE_EXHAUSTED" ||
    code === "HTTP_408" ||
    code.startsWith("HTTP_5")
  );
}

// Flatten an error (or raw text) into the diagnostic string the
// classifier reads: message plus code plus the cause chain, because a
// Node fetch DNS failure surfaces as "fetch failed" with the real
// ENOTFOUND/getaddrinfo text only on err.cause.
function collectErrorText(errOrText) {
  if (typeof errOrText === "string") return errOrText;
  if (!errOrText || typeof errOrText !== "object") {
    return errOrText == null ? "" : String(errOrText);
  }
  const parts = [];
  const seen = new Set();
  let cur = errOrText;
  for (let depth = 0; cur && typeof cur === "object" && depth < 5; depth += 1) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const message =
      typeof cur.message === "string"
        ? cur.message
        : typeof cur.error === "string"
          ? cur.error
          : "";
    if (message && !parts.includes(message)) parts.push(message);
    if (typeof cur.code === "string" && cur.code && !message.includes(cur.code)) {
      parts.push(cur.code);
    }
    cur = cur.cause;
  }
  return parts.join("\n");
}

function classifyColabError(errOrText) {
  // Already classified: preserve code, plain message, and detail
  // instead of reclassifying the plain sentence (which would lose the
  // code, since the sentence deliberately carries no raw markers).
  if (errOrText instanceof ColabMcpError) return errOrText;
  const msg = collectErrorText(errOrText);
  const upper = msg.toUpperCase();
  // The message is always the plain one-sentence form; the full
  // redacted raw text rides in detail for logs only.
  const classified = (code) =>
    new ColabMcpError(code, plainColabErrorMessage(code), {
      detail: msg || plainColabErrorMessage(code),
    });
  // DNS first, before quota/timeout/HTTP rules: the live WSL DNS
  // traceback (job mxiz7gmc) also contains TimeoutSauce and
  // ConnectTimeoutError wording plus proxy URLs, and the generic
  // timeout rule used to claim it as DEADLINE_EXCEEDED, which install
  // then refused to retry.
  if (DNS_ERROR_PATTERN.test(msg)) {
    return classified("DNS_RESOLUTION_FAILED");
  }
  if (upper.includes("ALREADY_RUNNING") || upper.includes("ALREADY RUNNING FOR THIS VOD")) {
    return classified("ALREADY_RUNNING");
  }
  if (
    upper.includes("LAUNCH_UNKNOWN") ||
    upper.includes("SESSION STATE COULD NOT BE VERIFIED")
  ) {
    return classified("LAUNCH_UNKNOWN");
  }
  if (
    upper.includes("PIPELINE_TIMEOUT") ||
    upper.includes("PIPELINE STOPPED RESPONDING") ||
    upper.includes("PIPELINE DID NOT FINISH")
  ) {
    return classified("PIPELINE_TIMEOUT");
  }
  if (
    upper.includes("VOD_TOO_LONG") ||
    upper.includes("EXCEEDS COLAB SLICE LIMIT") ||
    upper.includes("COULD NOT DETERMINE VOD DURATION")
  ) {
    return classified("VOD_TOO_LONG");
  }
  // CUDA OOM before the capacity rule: the PyTorch OOM text contains
  // "total capacity of 14.56 GiB", which the CAPACITY rule below used
  // to claim as FAILED_PRECONDITION (live job mxj7wt88), telling the
  // user GPU capacity was unavailable when memory was exhausted.
  if (
    upper.includes("CUDA OUT OF MEMORY") ||
    upper.includes("OUTOFMEMORYERROR") ||
    upper.includes("CUDA ERROR: OUT OF MEMORY")
  ) {
    return classified("GPU_OOM");
  }
  if (
    upper.includes("FAILED_PRECONDITION") ||
    upper.includes("QUOTA") ||
    upper.includes("CAPACITY") ||
    upper.includes("NO GPU")
  ) {
    return classified("FAILED_PRECONDITION");
  }
  if (upper.includes("RESOURCE_EXHAUSTED") || upper.includes("429") || upper.includes("RATE LIMIT")) {
    return classified("RESOURCE_EXHAUSTED");
  }
  if (/\b408\b/.test(msg) || upper.includes("REQUEST TIMEOUT")) {
    return classified("HTTP_408");
  }
  if (upper.includes("DEADLINE_EXCEEDED") || upper.includes("504") || upper.includes("TIMEOUT")) {
    return classified("DEADLINE_EXCEEDED");
  }
  if (
    upper.includes("UNAUTHENTICATED") ||
    upper.includes("401") ||
    upper.includes("TOKEN_EXPIRED") ||
    upper.includes("INVALID_CREDENTIALS") ||
    upper.includes("INVALID_GRANT")
  ) {
    return classified("TOKEN_EXPIRED");
  }
  if (
    upper.includes("CLI_NOT_LOGGED_IN") ||
    upper.includes("NOT LOGGED IN") ||
    upper.includes("REQUIRES GOOGLE SIGN-IN")
  ) {
    return classified("CLI_NOT_LOGGED_IN");
  }
  if (
    upper.includes("CLI_NOT_INSTALLED") ||
    upper.includes("GOOGLE-COLAB-CLI IS NOT INSTALLED") ||
    upper.includes("COMMAND NOT FOUND: COLAB")
  ) {
    return classified("CLI_NOT_INSTALLED");
  }
  if (
    upper.includes("WSL_MISSING") ||
    upper.includes("WSL2 IS NOT AVAILABLE") ||
    upper.includes("INSTALL WSL2")
  ) {
    return classified("WSL_MISSING");
  }
  // Kernel failures only match specific kernel-death phrasing. A bare
  // "KERNEL" mention (a filename, a log line, a config key) is not a
  // runtime crash: the old pattern matched any message containing KERNEL.
  if (
    /\bOOM\b/.test(msg) ||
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
    return classified("RUNTIME_CRASH");
  }
  // Transport / HTTP failures, each with a distinct code so the UI can
  // tell the user whether to retry, re-authenticate, or free disk space.
  if (
    upper.includes("NO SPACE LEFT ON DEVICE") ||
    upper.includes("ENOSPC") ||
    upper.includes("DISK FULL") ||
    upper.includes("DISK IS FULL")
  ) {
    return classified("DISK_FULL");
  }
  if (
    upper.includes("ECONNRESET") ||
    upper.includes("SOCKET HANG UP") ||
    upper.includes("ECONNABORTED") ||
    upper.includes("ETIMEDOUT")
  ) {
    return classified("CONNECTION_RESET");
  }
  if (upper.includes("EACCES") || upper.includes("PERMISSION DENIED")) {
    return classified("PERMISSION_DENIED");
  }
  if (/\b403\b/.test(msg) || upper.includes("FORBIDDEN")) {
    return classified("HTTP_403");
  }
  if (/\b500\b/.test(msg) || upper.includes("INTERNAL SERVER ERROR")) {
    return classified("HTTP_500");
  }
  if (/\b502\b/.test(msg) || upper.includes("BAD GATEWAY")) {
    return classified("HTTP_502");
  }
  if (/\b503\b/.test(msg) || upper.includes("SERVICE UNAVAILABLE")) {
    return classified("HTTP_503");
  }
  if (/\b5\d\d\b/.test(msg)) {
    return classified("HTTP_5XX");
  }
  return classified("COLAB_MCP_ERROR");
}

/**
 * Sanitize a legacy checkpoint error_message for display. Checkpoints
 * written before the plain-message contract can carry a raw multi-line
 * traceback or stderr dump (live job mxiz7gmc: 17k characters); those
 * collapse to the plain sentence for the classified code. A short
 * already-plain single-line message is preserved as written, so
 * authored notes survive. Redaction always applies.
 */
function sanitizeColabErrorMessage(text, { backend = null, source = null } = {}) {
  if (typeof text !== "string" || !text.trim()) return null;
  const redacted = redactSensitiveText(text.trim());
  const classified = classifyColabError(redacted);
  const isColab = source === "colab" || Boolean(backend);
  const plain =
    classified.code === "COLAB_MCP_ERROR" && !isColab
      ? "Analisis gagal, periksa log lalu jalankan ulang."
      : plainColabErrorMessage(classified.code, { backend });
  if (redacted === plain) return plain;
  const sentenceEnds = (redacted.match(/[.!?]+(?=\s|$)/g) || []).length;
  const rawDump =
    redacted.includes("\n") ||
    redacted.length > 240 ||
    sentenceEnds > 1 ||
    /https?:\/\//i.test(redacted) ||
    /traceback|file "[^"]+", line \d+|\bat\s+\S+\s*\([^)]*:\d+:\d+\)/i.test(redacted) ||
    classified.code !== "COLAB_MCP_ERROR";
  return rawDump ? plain : redacted.replace(/\s+/g, " ");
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
  const sleepFn =
    typeof opts.sleepFn === "function"
      ? opts.sleepFn
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const retryBackoffMs =
    Number.isFinite(opts.retryBackoffMs) && opts.retryBackoffMs >= 0
      ? opts.retryBackoffMs
      : 1000;
  // Idempotent MCP reads retry transient failures (DNS included) up to
  // 3 total attempts. create_*, delete_*, and execute_code never retry
  // here: execute_code is arbitrary code, and a blind resend could run
  // a launch twice. Read-shaped execute_code (polls, probes) retries at
  // the runner layer, which knows the snippet is a pure read.
  // RESOURCE_EXHAUSTED is excluded at this layer because the runner
  // already owns the rate-limit retry around provisioning; retrying in
  // both layers would multiply attempts.
  const READ_TOOLS = new Set([
    "list_runtime_specs",
    "list_runtimes",
    "list_sessions",
    "get_runtime",
  ]);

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
    activeClient = client;
    activeTransport = transport;
    activeToken = token;
    try {
      await client.connect(transport);
    } catch (err) {
      // A failed connect (DNS included) must not leave a half-open
      // client cached as if it were usable.
      await close();
      throw err;
    }
    return client;
  }

  async function callToolOnce(name, args) {
    try {
      const client = await ensureConnected(false);
      const raw = await client.callTool({ name, arguments: args });
      return parseToolResult(raw);
    } catch (err) {
      const classified = classifyColabError(err);
      if (classified.code === "TOKEN_EXPIRED") {
        // Refresh token and reconnect once before propagating TOKEN_EXPIRED.
        // The server rejected the first call on auth, so the resend is
        // the first call that can take effect.
        try {
          const client = await ensureConnected(true);
          const retryRaw = await client.callTool({ name, arguments: args });
          return parseToolResult(retryRaw);
        } catch (retryErr) {
          throw classifyColabError(retryErr);
        }
      }
      throw classified;
    }
  }

  async function callTool(name, args = {}) {
    if (!ALLOWED_TOOLS.includes(name)) {
      throw new ColabMcpError("DISALLOWED_TOOL", `Tool not in Colab spec allowlist: ${name}`);
    }
    const maxAttempts = READ_TOOLS.has(name) ? 3 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await callToolOnce(name, args);
      } catch (err) {
        const classified = classifyColabError(err);
        if (
          attempt >= maxAttempts ||
          classified.code === "RESOURCE_EXHAUSTED" ||
          !isTransientColabError(classified)
        ) {
          throw classified;
        }
        await sleepFn(retryBackoffMs * 2 ** (attempt - 1));
      }
    }
    throw new ColabMcpError("COLAB_MCP_ERROR", plainColabErrorMessage("COLAB_MCP_ERROR"));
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
  plainColabErrorMessage,
  sanitizeColabErrorMessage,
  isDnsResolutionError,
  isTransientColabError,
  collectErrorText,
  redactSensitiveText,
  createColabMcpClient,
};
