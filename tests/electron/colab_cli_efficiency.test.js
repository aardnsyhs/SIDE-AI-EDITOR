"use strict";
/**
 * Focused efficiency tests for area G (2026-12-11): bounded parallel
 * chunk upload, upload/install overlap, early session release, and
 * stage timing logs. Standalone on purpose (no shared harness edit):
 *   node tests/electron/colab_cli_efficiency.test.js
 * Mocks model the real CLI boundary: one wsl.exe spawn per colab
 * subcommand, part identity from the remote .partN path in the command.
 */
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
// cliClient transitively requires mcpClient, which imports the MCP SDK
// at load time. These tests never touch MCP, so stub the SDK when
// node_modules is absent (focused runs without a full install).
try {
  require.resolve("@modelcontextprotocol/sdk/client/index.js");
} catch {
  const Module = require("module");
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request.startsWith("@modelcontextprotocol/sdk/")) {
      return { Client: class {}, StreamableHTTPClientTransport: class {} };
    }
    return originalLoad.call(this, request, ...rest);
  };
}
const {
  createColabCliClient,
  classifyCliError,
  isTransientColabError,
  normalizeUploadConcurrency,
  MAX_UPLOAD_CONCURRENCY,
} = require("../../electron/colab/cliClient");
const {
  createColabCliRunner,
  sanitizeModelTimingsForLog,
  mergeModelTimingFields,
  sanitizeSliceTimingForLog,
} = require("../../electron/colab/cliRunner");
const {
  classifyColabError,
  createColabMcpClient,
  sanitizeColabErrorMessage,
} = require("../../electron/colab/mcpClient");
const {
  createColabAnalysisRunner,
  probeMcpPipelineState,
} = require("../../electron/colab/colabRunner");
const { createColabRuntimeManager } = require("../../electron/colab/runtimeManager");
const { reconcileColabJob } = require("../../electron/colab/reconciler");
const { listAnalysisJobs } = require("../../electron/ipc/vodIpc");

// Live job mxiz7gmc shape: WSL DNS failure whose traceback also carries
// TimeoutSauce/ConnectTimeoutError wording and a token-bearing URL.
const DNS_TRACEBACK = [
  "Traceback (most recent call last):",
  '  File "/home/user/.venv/lib/urllib3/connectionpool.py", line 788, in urlopen',
  "urllib3.exceptions.NameResolutionError: Failed to resolve host 'runtime.example' ([Errno -2] Name or service not known)",
  "socket.gaierror: [Errno -2] Name or service not known",
  "urllib3.exceptions.ConnectTimeoutError: Connection timed out (TimeoutSauce)",
  "GET https://runtime.example/api/contents/x?colab-runtime-proxy-token=DUMMY_PROXY_TOKEN",
].join("\n");
const DNS_PLAIN_WSL = "DNS gagal di WSL, periksa koneksi atau jalankan ulang.";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Mock spawn: uploads take uploadDelayMs, fail per failParts map
// (partNumber -> remaining failures, Infinity = always), exec is the
// reassembly step. Tracks in-flight uploads and per-part attempts.
function buildClient({ uploadDelayMs = 15, failParts = {}, logLines = [] } = {}) {
  const state = {
    inFlight: 0,
    maxInFlight: 0,
    attemptsByPart: {},
    uploadedByPart: {},
    execCount: 0,
    reassembleStdin: "",
    uploadOrder: [],
  };
  const client = createColabCliClient({
    sleepFn: async () => {},
    log: {
      info: (msg, data) => logLines.push({ msg, data }),
      warn: (msg, data) => logLines.push({ msg, data }),
      error: (msg, data) => logLines.push({ msg, data }),
      debug: () => {},
    },
    spawn: (exe, args) => {
      assert.strictEqual(exe, "wsl.exe");
      const cmd = args[3] || "";
      const proc = new EventEmitter();
      proc.stdin = {
        write: (t) => {
          state.reassembleStdin += String(t);
        },
        end: () => {},
      };
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      const partMatch = cmd.match(/\.part(\d+)'/);
      if (cmd.includes("colab 'upload'") && partMatch) {
        const part = Number(partMatch[1]);
        state.inFlight += 1;
        state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
        state.attemptsByPart[part] = (state.attemptsByPart[part] || 0) + 1;
        state.uploadOrder.push(part);
        const localMatch = cmd.match(/'([^']*\/part\d+)'/);
        if (localMatch && fs.existsSync(localMatch[1])) {
          state.uploadedByPart[part] = fs.readFileSync(localMatch[1]);
        }
        setTimeout(() => {
          state.inFlight -= 1;
          if ((failParts[part] || 0) > 0) {
            failParts[part] -= 1;
            proc.stderr.emit("data", "HTTP 500 Internal Server Error");
            proc.emit("close", 1);
          } else {
            proc.emit("close", 0);
          }
        }, uploadDelayMs);
      } else if (cmd.includes("colab 'exec'")) {
        state.execCount += 1;
        setImmediate(() => proc.emit("close", 0));
      } else {
        setImmediate(() => proc.emit("close", 0));
      }
      return proc;
    },
  });
  return { client, state };
}

async function testParallelCapOrderingAndTiming(tmpDir) {
  const filePath = path.join(tmpDir, "big.mp4");
  const content = Buffer.from(Array.from({ length: 144 }, (_v, i) => i % 251));
  fs.writeFileSync(filePath, content);
  const logLines = [];
  const { client, state } = buildClient({ logLines });
  const progress = [];
  const started = Date.now();
  const result = await client.uploadChunked("side-job-eff", filePath, "/content/big.mp4", {
    chunkBytes: 24, // 6 parts
    concurrency: 3,
    retryBackoffMs: 0,
    onProgress: (p) => progress.push(p),
  });
  const elapsed = Date.now() - started;
  assert.deepStrictEqual(result, { chunked: true, chunkCount: 6, totalBytes: 144 });
  assert.ok(state.maxInFlight <= 3, `cap respected, saw ${state.maxInFlight}`);
  assert.ok(state.maxInFlight >= 2, `actually parallel, saw ${state.maxInFlight}`);
  // 6 parts x 15ms sequential would be >=90ms; 3 workers ~= 2 waves.
  assert.ok(elapsed < 85, `parallel wall time ${elapsed}ms beats sequential floor`);
  // Reassembly order is plan order regardless of landing order.
  const partOrder = [...state.reassembleStdin.matchAll(/big\.mp4\.part(\d+)/g)].map((m) =>
    Number(m[1]),
  );
  assert.deepStrictEqual(partOrder, [1, 2, 3, 4, 5, 6]);
  assert.strictEqual(state.execCount, 1);
  // Byte ranges reconstruct the source exactly.
  const rebuilt = Buffer.concat([1, 2, 3, 4, 5, 6].map((n) => state.uploadedByPart[n]));
  assert.ok(rebuilt.equals(content), "parts reconstruct source bytes");
  // Progress is cumulative and monotonic, ending at total.
  assert.strictEqual(progress.length, 6);
  for (let i = 1; i < progress.length; i += 1) {
    assert.ok(progress[i].uploadedBytes > progress[i - 1].uploadedBytes);
  }
  assert.strictEqual(progress[5].uploadedBytes, 144);
  // Timing log shape.
  const timing = logLines.find((l) => l.msg === "colab_cli_upload_chunked_timing");
  assert.ok(timing, "chunked timing logged");
  assert.strictEqual(timing.data.concurrency, 3);
  assert.strictEqual(timing.data.chunkCount, 6);
  assert.strictEqual(timing.data.attempts, 6);
  assert.strictEqual(timing.data.outcome, "ok");
  assert.ok(Number.isFinite(timing.data.durationMs) && timing.data.durationMs >= 0);
  assert.ok(!JSON.stringify(timing.data).includes(tmpDir), "no local path in timing log");
  console.log("PASS parallel cap, ordering, progress, timing log");
}

async function testDefaultSequentialAndClamp(tmpDir) {
  assert.strictEqual(normalizeUploadConcurrency(undefined), 1);
  assert.strictEqual(normalizeUploadConcurrency(0), 1);
  assert.strictEqual(normalizeUploadConcurrency(99), MAX_UPLOAD_CONCURRENCY);
  const filePath = path.join(tmpDir, "seq.mp4");
  fs.writeFileSync(filePath, Buffer.alloc(72, 7));
  const { client, state } = buildClient({ uploadDelayMs: 5 });
  await client.uploadChunked("side-job-eff", filePath, "/content/seq.mp4", {
    chunkBytes: 24,
    retryBackoffMs: 0,
  });
  assert.strictEqual(state.maxInFlight, 1, "client default stays sequential");
  assert.deepStrictEqual(state.uploadOrder, [1, 2, 3]);
  console.log("PASS default sequential, concurrency clamp");
}

async function testRetryAndAbort(tmpDir) {
  const filePath = path.join(tmpDir, "retry.mp4");
  fs.writeFileSync(filePath, Buffer.alloc(144, 9));
  // Part 2 fails twice, then lands: per-part attempts stay <= 3.
  const flaky = buildClient({ uploadDelayMs: 2, failParts: { 2: 2 } });
  await flaky.client.uploadChunked("side-job-eff", filePath, "/content/retry.mp4", {
    chunkBytes: 24,
    concurrency: 3,
    retryBackoffMs: 0,
  });
  assert.strictEqual(flaky.state.attemptsByPart[2], 3);
  assert.strictEqual(flaky.state.execCount, 1);
  // Every part always fails: first wave exhausts, abort claims no new
  // parts, reassembly never runs, no part exceeds 3 attempts.
  const dead = buildClient({
    uploadDelayMs: 2,
    failParts: { 1: Infinity, 2: Infinity, 3: Infinity, 4: Infinity, 5: Infinity, 6: Infinity },
  });
  await assert.rejects(
    () =>
      dead.client.uploadChunked("side-job-eff", filePath, "/content/retry.mp4", {
        chunkBytes: 24,
        concurrency: 3,
        retryBackoffMs: 0,
      }),
    (err) => err.code === "HTTP_500",
  );
  const attemptedParts = Object.keys(dead.state.attemptsByPart).map(Number);
  assert.ok(attemptedParts.length <= 3, `abort bounds waste, attempted ${attemptedParts}`);
  for (const n of attemptedParts) {
    assert.ok(dead.state.attemptsByPart[n] <= 3, `part ${n} attempts bounded`);
  }
  assert.strictEqual(dead.state.execCount, 0, "no reassembly after part failure");
  console.log("PASS per-part retry cap and failure abort");
}

async function testCancel(tmpDir) {
  const filePath = path.join(tmpDir, "cancel.mp4");
  fs.writeFileSync(filePath, Buffer.alloc(144, 3));
  const { client, state } = buildClient({ uploadDelayMs: 10 });
  let canceled = false;
  await assert.rejects(
    () =>
      client.uploadChunked("side-job-eff", filePath, "/content/cancel.mp4", {
        chunkBytes: 24,
        concurrency: 2,
        retryBackoffMs: 0,
        isCanceled: () => canceled,
        onProgress: () => {
          canceled = true; // cancel after the first part lands
        },
      }),
    (err) => err.code === "CANCELED",
  );
  assert.strictEqual(state.execCount, 0, "no reassembly after cancel");
  assert.ok(
    Object.keys(state.attemptsByPart).length <= 3,
    "cancel claims no further parts beyond in-flight",
  );
  console.log("PASS cancel stops new claims, no reassembly");
}

function writeArtifact(dest, fileName) {
  const jobId = dest.split(path.sep).slice(-3)[0];
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const bodies = {
    "whisper.json": {
      model: "m",
      language: "indonesian",
      text: "halo",
      segments: [{ start_sec: 0, end_sec: 1, text: "halo", words: [] }],
    },
    "qwen_raw.json": {
      model: "m",
      quantization: "4-bit",
      raw: "{}",
      parsed: {
        kategori_utama: "seru",
        skor: { lucu: 1, seru: 8, romantis: 0 },
        layak_render: true,
        ringkasan_visual: "aksi",
        hud_verbatim: [],
        hud_events: [],
        proper_noun_corrections: [],
      },
    },
    "candidates.json": { job_id: jobId, candidates: [{ candidate_id: "c1" }] },
    ".done": { job_id: jobId, candidates: 1 },
    "progress.json": {
      stage: "done",
      percent: 100,
      message: "Done",
      timings_sec: {
        whisper_download_sec: 12.345,
        whisper_load_sec: 3.2,
        qwen_download_sec: 45.678,
        qwen_load_sec: 9.1,
      },
      model_timings: {
        whisper: {
          model_id: "openai/whisper-large-v3-turbo",
          download_sec: 12.345,
          load_sec: 3.2,
          downloaded_bytes: 1620000000,
          snapshot_bytes: 1620000000,
          download_status: "ok",
          load_includes_download: false,
        },
        qwen: {
          model_id: "Qwen/Qwen2.5-VL-7B-Instruct",
          download_sec: 45.678,
          load_sec: 9.1,
          downloaded_bytes: 16600000000,
          snapshot_bytes: 16600000000,
          download_status: "ok",
          load_includes_download: false,
        },
      },
    },
  };
  fs.writeFileSync(dest, JSON.stringify(bodies[fileName]));
}

async function testRunnerOverlapEarlyStopAndTimings(tmpDir) {
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const order = [];
  const logLines = [];
  let stopCount = 0;
  let uploadConcurrencySeen = null;
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      sessions: async () => ({ stdout: "side-other\n" }),
      newSession: async () => order.push("new"),
      uploadChunked: async (_s, _local, _remote, optsArg) => {
        uploadConcurrencySeen = optsArg.concurrency;
        order.push("upload:start");
        await sleep(40);
        order.push("upload:end");
      },
      install: async () => {
        order.push("install:start");
        await sleep(10);
        order.push("install:end");
      },
      upload: async () => {},
      execCode: async () => ({ stdout: "RUNTIME_ID=12345678-abcd\n" }),
      download: async (_s, remote, dest) => {
        writeArtifact(dest, path.basename(remote));
      },
      stop: async () => {
        stopCount += 1;
        order.push("stop");
      },
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: () => {},
    log: {
      info: (msg, data) => logLines.push({ msg, data }),
      warn: (msg, data) => logLines.push({ msg, data }),
      error: (msg, data) => logLines.push({ msg, data }),
    },
    sleepFn: async () => {},
    pollIntervalMs: 1,
    notebookCommit: "bac12611",
    spawn: (_exe, args) => {
      order.push(`spawn:${path.basename(args[0])}`);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  const { jobId } = await runner.startColabJob({
    vodId: "vod_eff",
    vodPath,
    durationSec: 120,
  });
  for (let i = 0; i < 100 && runner.isJobActive(jobId); i += 1) await sleep(20);
  assert.ok(!runner.isJobActive(jobId), "job finished");
  // Overlap: install started before upload ended.
  assert.ok(
    order.indexOf("install:start") < order.indexOf("upload:end"),
    `install overlapped upload: ${order.join(",")}`,
  );
  assert.strictEqual(uploadConcurrencySeen, 3, "runner opts into bounded parallelism");
  // Early release: stop before local merge, exactly once.
  assert.ok(
    order.indexOf("stop") < order.indexOf("spawn:merge_colab_candidates.py"),
    `session released before merge: ${order.join(",")}`,
  );
  assert.strictEqual(stopCount, 1, "no redundant second stop");
  // Stage timing lines for every required stage, structured fields.
  const timings = logLines.filter((l) => l.msg === "colab_cli_stage_timing");
  const stages = timings.map((l) => l.data.stage);
  for (const stage of ["preflight", "provision", "upload", "install", "launch", "poll", "download", "merge", "import", "stop"]) {
    assert.ok(stages.includes(stage), `timing for ${stage} in ${stages.join(",")}`);
  }
  for (const line of timings) {
    assert.strictEqual(line.data.jobId, jobId);
    assert.ok(Number.isFinite(line.data.durationMs) && line.data.durationMs >= 0);
    assert.ok(["ok", "error", "canceled"].includes(line.data.outcome));
    assert.ok(!JSON.stringify(line.data).includes(tmpDir), "no local path in timing");
  }
  const uploadTiming = timings.find((l) => l.data.stage === "upload");
  assert.strictEqual(uploadTiming.data.overlapped, true);
  assert.strictEqual(uploadTiming.data.concurrency, 3);
  const pollTiming = timings.find((l) => l.data.stage === "poll");
  assert.ok(pollTiming.data.pollCount >= 1);
  assert.strictEqual(pollTiming.data.whisperDownloadMs, 12345);
  assert.strictEqual(pollTiming.data.whisperLoadMs, 3200);
  assert.strictEqual(pollTiming.data.whisperDownloadedBytes, 1620000000);
  assert.strictEqual(pollTiming.data.whisperSnapshotBytes, 1620000000);
  assert.strictEqual(pollTiming.data.qwenDownloadMs, 45678);
  assert.strictEqual(pollTiming.data.qwenLoadMs, 9100);
  assert.strictEqual(pollTiming.data.qwenDownloadedBytes, 16600000000);
  assert.strictEqual(pollTiming.data.qwenSnapshotBytes, 16600000000);
  assert.strictEqual(pollTiming.data.whisperDownloadStatus, "ok");
  assert.strictEqual(pollTiming.data.whisperLoadIncludesDownload, false);
  assert.strictEqual(pollTiming.data.qwenDownloadStatus, "ok");
  assert.strictEqual(pollTiming.data.qwenLoadIncludesDownload, false);
  const modelTimingLogs = logLines.filter((l) => l.msg === "colab_cli_model_timing");
  assert.strictEqual(modelTimingLogs.length, 1);
  assert.strictEqual(modelTimingLogs[0].data.whisperDownloadStatus, "ok");
  // Remote progress is untrusted: malformed measurements become null,
  // and legacy progress without model_timings adds no invented fields.
  assert.strictEqual(sanitizeModelTimingsForLog(undefined), null);
  assert.deepStrictEqual(
    sanitizeModelTimingsForLog({
      whisper: {
        download_sec: -1,
        load_sec: "3",
        downloaded_bytes: 1.5,
        snapshot_bytes: -2,
      },
      qwen: null,
    }),
    {
      whisperDownloadMs: null,
      whisperLoadMs: null,
      whisperDownloadedBytes: null,
      whisperSnapshotBytes: null,
      whisperDownloadStatus: null,
      whisperLoadIncludesDownload: null,
      qwenDownloadMs: null,
      qwenLoadMs: null,
      qwenDownloadedBytes: null,
      qwenSnapshotBytes: null,
      qwenDownloadStatus: null,
      qwenLoadIncludesDownload: null,
      qwenDeviceMapAllCuda: null,
      qwenDeviceMapDevices: null,
      qwenModelDtype: null,
      qwenAttnImplementation: null,
    },
  );
  const stopTiming = timings.find((l) => l.data.stage === "stop");
  assert.strictEqual(stopTiming.data.early, true);
  console.log("PASS runner overlap, early stop once, stage timings");
}


function buildSpawnClient(handler, logLines = []) {
  const calls = [];
  const client = createColabCliClient({
    sleepFn: async () => {},
    retryBackoffMs: 1,
    killTimeoutMs: 30,
    log: {
      info: (msg, data) => logLines.push({ msg, data }),
      warn: (msg, data) => logLines.push({ msg, data }),
      error: (msg, data) => logLines.push({ msg, data }),
      debug: () => {},
    },
    spawn: (_exe, args) => {
      const cmd = args[3] || args.join(" ");
      calls.push(cmd);
      const proc = new EventEmitter();
      proc.stdin = { write: () => {}, end: () => {} };
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      const action = handler(cmd, calls.length) || {};
      if (!action.hang) {
        setImmediate(() => {
          if (action.stderr) proc.stderr.emit("data", action.stderr);
          if (action.stdout) proc.stdout.emit("data", action.stdout);
          proc.emit("close", action.code === undefined ? 0 : action.code);
        });
      }
      return proc;
    },
  });
  const count = (needle) => calls.filter((c) => c.includes(needle)).length;
  return { client, calls, count };
}

async function testDnsClassificationPlainAndLegacy(tmpDir) {
  for (const err of [classifyCliError(DNS_TRACEBACK, 1), classifyColabError(DNS_TRACEBACK)]) {
    assert.strictEqual(err.code, "DNS_RESOLUTION_FAILED");
    assert.ok(!err.message.includes("Traceback"), "message is not the traceback");
    assert.ok(!err.message.includes("\n"), "message is one line");
    assert.ok(err.detail.includes("NameResolutionError"), "detail keeps diagnostic");
    assert.ok(err.detail.includes("https://runtime.example/api/contents/x"), "detail keeps redacted URL");
    assert.ok(!err.detail.includes("DUMMY_PROXY_TOKEN"), "token redacted from detail");
    assert.ok(!err.message.includes("DUMMY_PROXY_TOKEN"));
  }
  assert.strictEqual(classifyCliError(DNS_TRACEBACK, 1).message, DNS_PLAIN_WSL);
  // Node fetch shape: code and cause carry the DNS evidence.
  const fetchErr = new TypeError("fetch failed");
  fetchErr.cause = Object.assign(new Error("getaddrinfo ENOTFOUND runtime.example"), {
    code: "ENOTFOUND",
  });
  assert.strictEqual(classifyColabError(fetchErr).code, "DNS_RESOLUTION_FAILED");
  for (const shape of [
    "Temporary failure in name resolution",
    "curl: (6) Could not resolve host: runtime.example",
    "getaddrinfo EAI_AGAIN runtime.example",
    "java.net.UnknownHostException: runtime.example",
  ]) {
    assert.strictEqual(classifyColabError(shape).code, "DNS_RESOLUTION_FAILED", shape);
  }
  // Dependency/module resolution is not DNS.
  for (const shape of [
    "failed to resolve dependency tree",
    "could not resolve module './x'",
    "resolution failed for package foo",
  ]) {
    assert.notStrictEqual(classifyColabError(shape).code, "DNS_RESOLUTION_FAILED", shape);
  }
  assert.strictEqual(
    isTransientColabError(classifyColabError(DNS_TRACEBACK), { retryTimeout: false }),
    true,
    "DNS retries even where timeouts do not",
  );
  assert.strictEqual(
    isTransientColabError(classifyColabError("DEADLINE_EXCEEDED"), { retryTimeout: false }),
    false,
  );
  // Legacy checkpoint sanitization: traceback collapses, short plain stays.
  assert.strictEqual(
    sanitizeColabErrorMessage(DNS_TRACEBACK, { backend: "cli-wsl", source: "colab" }),
    DNS_PLAIN_WSL,
  );
  assert.strictEqual(sanitizeColabErrorMessage("boom", { source: "colab" }), "boom");
  const jobId = "job_vod_legacy_dns";
  const jobDir = path.join(tmpDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, "checkpoint.json"),
    JSON.stringify({
      job_id: jobId,
      vod_id: "vod_legacy",
      status: "FAILED",
      source: "colab",
      backend: "cli-wsl",
      error_message: DNS_TRACEBACK,
    }),
  );
  const rec = reconcileColabJob(jobId, {
    fs,
    path,
    cacheDir: tmpDir,
    isJobLive: () => false,
  });
  assert.strictEqual(rec.errorMessage, DNS_PLAIN_WSL);
  const listed = listAnalysisJobs({ fs, path, cacheDir: tmpDir, vodId: "vod_legacy" });
  assert.strictEqual(listed[0].errorMessage, DNS_PLAIN_WSL);
  console.log("PASS DNS classification, plain message, detail, legacy sanitization");
}

async function testDnsRetryIdempotentAndPermanent() {
  // Install: DNS twice, then success (3 total attempts).
  let installSeen = 0;
  const flaky = buildSpawnClient((cmd) => {
    if (!cmd.includes("colab 'install'")) return { code: 0 };
    installSeen += 1;
    return installSeen <= 2 ? { code: 1, stderr: DNS_TRACEBACK } : { code: 0 };
  });
  await flaky.client.install("side-job-dns");
  assert.strictEqual(installSeen, 3);
  // Install: DNS exhausts the bounded attempts.
  const dead = buildSpawnClient((cmd) =>
    cmd.includes("colab 'install'") ? { code: 1, stderr: DNS_TRACEBACK } : { code: 0 },
  );
  await assert.rejects(
    () => dead.client.install("side-job-dns"),
    (err) => err.code === "DNS_RESOLUTION_FAILED" && err.message === DNS_PLAIN_WSL,
  );
  assert.strictEqual(dead.count("colab 'install'"), 3);
  // Install: a true timeout does not retry; a permanent error does not retry.
  const hung = buildSpawnClient((cmd) =>
    cmd.includes("colab 'install'") ? { hang: true } : { code: 0 },
  );
  await assert.rejects(
    () => hung.client.install("side-job-dns", undefined, { timeoutMs: 30 }),
    (err) => err.code === "DEADLINE_EXCEEDED",
  );
  assert.strictEqual(hung.count("colab 'install'"), 1, "install timeout single attempt");
  const forbidden = buildSpawnClient(() => ({ code: 1, stderr: "403 Forbidden" }));
  await assert.rejects(
    () => forbidden.client.install("side-job-dns"),
    (err) => err.code === "HTTP_403",
  );
  assert.strictEqual(forbidden.count("colab 'install'"), 1, "permanent install no retry");

  // Sessions / upload / download reads and overwrites retry DNS.
  let sessionsSeen = 0;
  const sess = buildSpawnClient((cmd) => {
    if (!cmd.includes("colab 'sessions'")) return { code: 0 };
    sessionsSeen += 1;
    return sessionsSeen === 1
      ? { code: 1, stderr: DNS_TRACEBACK }
      : { code: 0, stdout: "side-other\n" };
  });
  assert.ok((await sess.client.sessions()).stdout.includes("side-other"));
  assert.strictEqual(sessionsSeen, 2);
  let uploadSeen = 0;
  const up = buildSpawnClient((cmd) => {
    if (!cmd.includes("colab 'upload'")) return { code: 0 };
    uploadSeen += 1;
    return uploadSeen === 1 ? { code: 1, stderr: DNS_TRACEBACK } : { code: 0 };
  });
  await up.client.upload("side-job-dns", "/tmp/x.json", "/content/output/x.json");
  assert.strictEqual(uploadSeen, 2);
  let downloadSeen = 0;
  const dl = buildSpawnClient((cmd) => {
    if (!cmd.includes("colab 'download'")) return { code: 0 };
    downloadSeen += 1;
    return downloadSeen === 1 ? { code: 1, stderr: DNS_TRACEBACK } : { code: 0 };
  });
  await dl.client.download("side-job-dns", "/content/output/x.json", "/tmp/x.json");
  assert.strictEqual(downloadSeen, 2);

  // Version-check DNS: unknown, never "not installed", bounded attempts.
  const ver = buildSpawnClient(() => ({ code: 1, stderr: DNS_TRACEBACK }));
  const verResult = await ver.client.checkCliVersion();
  assert.strictEqual(verResult.installed, null);
  assert.strictEqual(verResult.code, "DNS_RESOLUTION_FAILED");
  assert.strictEqual(verResult.error, DNS_PLAIN_WSL);
  assert.strictEqual(ver.count("colab 'version'"), 3);
  assert.ok(!JSON.stringify(verResult).includes("DUMMY_PROXY_TOKEN"));

  // Non-idempotent operations never blind-retry DNS.
  const nonIdem = buildSpawnClient(() => ({ code: 1, stderr: DNS_TRACEBACK }));
  await assert.rejects(() => nonIdem.client.newSession("side-job-dns"), (e) => e.code === "DNS_RESOLUTION_FAILED");
  await assert.rejects(
    () => nonIdem.client.execCode("side-job-dns", "print(1)"),
    (e) => e.code === "DNS_RESOLUTION_FAILED",
  );
  await assert.rejects(() => nonIdem.client.stop("side-job-dns"), (e) => e.code === "DNS_RESOLUTION_FAILED");
  await assert.rejects(() => nonIdem.client.logout(), (e) => e.code === "DNS_RESOLUTION_FAILED");
  assert.strictEqual(nonIdem.count("colab 'new'"), 1);
  assert.strictEqual(nonIdem.count("colab 'exec'"), 1);
  assert.strictEqual(nonIdem.count("colab 'stop'"), 1);
  assert.strictEqual(nonIdem.count("colab 'logout'"), 1);
  // Opt-in idempotent exec retries DNS.
  let execSeen = 0;
  const optIn = buildSpawnClient((cmd) => {
    if (!cmd.includes("colab 'exec'")) return { code: 0 };
    execSeen += 1;
    return execSeen === 1 ? { code: 1, stderr: DNS_TRACEBACK } : { code: 0 };
  });
  await optIn.client.execCode("side-job-dns", "import os", { retryTransient: true });
  assert.strictEqual(execSeen, 2);
  console.log("PASS DNS retry on idempotent ops, no retry on permanent/non-idempotent");
}

async function testChunkPartDnsAndPermanent(tmpDir) {
  const filePath = path.join(tmpDir, "parts.mp4");
  fs.writeFileSync(filePath, Buffer.alloc(48, 5));
  let uploadSeen = 0;
  let execSeen = 0;
  const flaky = buildSpawnClient((cmd) => {
    if (cmd.includes("colab 'exec'")) {
      execSeen += 1;
      return { code: 0 };
    }
    if (cmd.includes("colab 'upload'")) {
      uploadSeen += 1;
      return uploadSeen === 1 ? { code: 1, stderr: DNS_TRACEBACK } : { code: 0 };
    }
    return { code: 0 };
  });
  await flaky.client.uploadChunked("side-job-dns", filePath, "/content/parts.mp4", {
    chunkBytes: 24,
    concurrency: 1,
    retryBackoffMs: 0,
  });
  assert.strictEqual(uploadSeen, 3, "part 1 DNS retry plus part 2");
  assert.strictEqual(execSeen, 1, "reassembly ran");
  const permanent = buildSpawnClient((cmd) =>
    cmd.includes("colab 'upload'") ? { code: 1, stderr: "403 Forbidden" } : { code: 0 },
  );
  await assert.rejects(
    () =>
      permanent.client.uploadChunked("side-job-dns", filePath, "/content/parts.mp4", {
        chunkBytes: 24,
        concurrency: 1,
        retryBackoffMs: 0,
      }),
    (err) => err.code === "HTTP_403",
  );
  assert.strictEqual(permanent.count("colab 'upload'"), 1, "permanent part fails at once, no new claims");
  assert.strictEqual(permanent.count("colab 'exec'"), 0, "no reassembly after part failure");
  console.log("PASS chunk part DNS retry, permanent part single attempt");
}

async function waitForEvent(events, name, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = events.find((e) => e.event === name);
    if (found) return found;
    await sleep(10);
  }
  return null;
}

async function testRunnerInstallFailureAbortsUpload(tmpDir) {
  const vodPath = path.join(tmpDir, "abort.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const events = [];
  const logLines = [];
  let uploadChildKilled = false;
  let killSessionArgs = null;
  let stopCount = 0;
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      sessions: async () => ({ stdout: "side-other\n" }),
      newSession: async () => {},
      uploadChunked: async (_s, _local, _remote, optsArg) => {
        // Only settles when the tracked child is killed or the abort
        // flag is observed; otherwise it would run for 10s.
        await new Promise((resolve, reject) => {
          const canceled = () => {
            const err = new Error("Chunked upload canceled.");
            err.code = "CANCELED";
            reject(err);
          };
          optsArg.onChild({
            kill: () => {
              uploadChildKilled = true;
              canceled();
            },
            once: () => {},
          });
          const poll = setInterval(() => {
            if (optsArg.isCanceled()) {
              clearInterval(poll);
              canceled();
            }
          }, 5);
          setTimeout(() => {
            clearInterval(poll);
            resolve();
          }, 10_000).unref();
        });
      },
      install: async () => {
        await sleep(20);
        throw classifyCliError(DNS_TRACEBACK, 1);
      },
      killSessionProcesses: async (sessionName, optsArg) => {
        killSessionArgs = [sessionName, optsArg];
        return { attempted: true, killed: true };
      },
      download: async () => {},
      stop: async () => {
        stopCount += 1;
      },
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    log: {
      info: (msg, data) => logLines.push({ msg, data }),
      warn: (msg, data) => logLines.push({ msg, data }),
      error: (msg, data) => logLines.push({ msg, data }),
    },
    sleepFn: async () => {},
    pollIntervalMs: 1,
    notebookCommit: "bac12611",
  });
  const started = Date.now();
  const { jobId } = await runner.startColabJob({
    vodId: "vod_abort",
    vodPath,
    durationSec: 120,
  });
  const errEvent = await waitForEvent(events, "error");
  const elapsed = Date.now() - started;
  assert.ok(errEvent, "job failed");
  assert.ok(elapsed < 2000, `failed promptly (${elapsed}ms), did not wait for upload`);
  assert.strictEqual(uploadChildKilled, true, "tracked upload child killed");
  assert.ok(killSessionArgs && killSessionArgs[1].verify === false, "in-WSL kill without verify wait");
  assert.strictEqual(errEvent.data.errorCode, "DNS_RESOLUTION_FAILED", "install error wins over upload CANCELED");
  assert.strictEqual(errEvent.data.error, DNS_PLAIN_WSL);
  assert.strictEqual(errEvent.data.message, DNS_PLAIN_WSL);
  assert.strictEqual(errEvent.data.fallbackHint, "", "no duplicated hint sentence");
  assert.strictEqual(errEvent.data.retryable, true);
  const checkpoint = JSON.parse(
    fs.readFileSync(path.join(tmpDir, jobId, "checkpoint.json"), "utf8"),
  );
  assert.strictEqual(checkpoint.status, "FAILED");
  assert.strictEqual(checkpoint.error_message, DNS_PLAIN_WSL);
  const failLog = logLines.find((l) => l.msg === "colab_cli_job_failed");
  assert.ok(failLog.data.detail.includes("NameResolutionError"), "log keeps detail");
  assert.ok(failLog.data.detail.includes("https://runtime.example/api/contents/x"));
  assert.ok(!JSON.stringify({ checkpoint, events, logLines }).includes("DUMMY_PROXY_TOKEN"));
  assert.ok(stopCount >= 1, "session stopped");
  console.log("PASS install failure aborts overlapped upload promptly, plain surface");
}

async function testRunnerUploadFirstPrecedenceAndMcpPlain(tmpDir) {
  const vodPath = path.join(tmpDir, "precedence.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const events = [];
  let killSessionCalls = 0;
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      sessions: async () => ({ stdout: "side-other\n" }),
      newSession: async () => {},
      uploadChunked: async () => {
        throw classifyCliError("403 Forbidden", 1);
      },
      install: async () => {
        await sleep(30);
        throw classifyCliError(DNS_TRACEBACK, 1);
      },
      killSessionProcesses: async () => {
        killSessionCalls += 1;
      },
      download: async () => {},
      stop: async () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    log: { info: () => {}, warn: () => {}, error: () => {} },
    sleepFn: async () => {},
    pollIntervalMs: 1,
    notebookCommit: "bac12611",
  });
  await runner.startColabJob({ vodId: "vod_prec", vodPath, durationSec: 120 });
  const errEvent = await waitForEvent(events, "error");
  assert.ok(errEvent);
  assert.strictEqual(errEvent.data.errorCode, "HTTP_403", "upload-first failure wins");
  assert.strictEqual(killSessionCalls, 0, "no upload abort when upload failed first");

  // MCP runner: same plain contract, generic DNS wording (no WSL).
  const mcpEvents = [];
  const mcpLogs = [];
  const mcpRunner = createColabAnalysisRunner({
    oauth: { getValidAccessToken: async () => "tok" },
    mcp: {},
    runtimeManager: {
      ensureT4Runtime: async () => {
        throw classifyColabError(DNS_TRACEBACK);
      },
      scheduleIdleCleanup: () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => mcpEvents.push(msg),
    log: {
      info: (msg, data) => mcpLogs.push({ msg, data }),
      warn: (msg, data) => mcpLogs.push({ msg, data }),
      error: (msg, data) => mcpLogs.push({ msg, data }),
    },
    sleepFn: async () => {},
    pollIntervalMs: 1,
  });
  const { jobId } = await mcpRunner.startColabJob({
    vodId: "vod_mcp_dns",
    vodPath,
    durationSec: 120,
  });
  const mcpErr = await waitForEvent(mcpEvents, "error");
  assert.ok(mcpErr);
  assert.strictEqual(mcpErr.data.errorCode, "DNS_RESOLUTION_FAILED");
  assert.strictEqual(mcpErr.data.error, "DNS gagal, periksa koneksi atau jalankan ulang.");
  assert.strictEqual(mcpErr.data.fallbackHint, "");
  const checkpoint = JSON.parse(
    fs.readFileSync(path.join(tmpDir, jobId, "checkpoint.json"), "utf8"),
  );
  assert.strictEqual(checkpoint.error_message, mcpErr.data.error);
  const failLog = mcpLogs.find((l) => l.msg === "colab_job_failed");
  assert.ok(failLog.data.detail.includes("NameResolutionError"));
  assert.ok(!JSON.stringify({ checkpoint, mcpEvents, mcpLogs }).includes("DUMMY_PROXY_TOKEN"));
  console.log("PASS upload-first precedence, MCP plain job error");
}

async function testMcpReadRetryAndContentsTransfer(tmpDir) {
  const counts = {};
  const dnsError = () => {
    const err = new TypeError("fetch failed");
    err.cause = Object.assign(new Error("getaddrinfo ENOTFOUND runtime.example"), {
      code: "ENOTFOUND",
    });
    return err;
  };
  const mcp = createColabMcpClient({
    getAccessToken: async () => "tok",
    sleepFn: async () => {},
    retryBackoffMs: 1,
    transportFactory: () => ({ close: async () => {} }),
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      callTool: async ({ name }) => {
        counts[name] = (counts[name] || 0) + 1;
        if (name === "list_runtimes" && counts[name] <= 2) throw dnsError();
        if (name !== "list_runtimes") throw dnsError();
        return { structuredContent: { runtimes: [] } };
      },
    }),
  });
  assert.deepStrictEqual(await mcp.listRuntimes(), { runtimes: [] });
  assert.strictEqual(counts.list_runtimes, 3, "MCP read retries DNS");
  await assert.rejects(() => mcp.createSession({}), (e) => e.code === "DNS_RESOLUTION_FAILED");
  assert.strictEqual(counts.create_session, 1, "create_session no blind retry");
  await assert.rejects(() => mcp.executeCode({}), (e) => e.code === "DNS_RESOLUTION_FAILED");
  assert.strictEqual(counts.execute_code, 1, "arbitrary exec no blind retry");
  await mcp.close();

  // Read-shaped probe exec retries DNS at the runner layer.
  let probeSeen = 0;
  const probe = await probeMcpPipelineState(
    {
      executeCode: async () => {
        probeSeen += 1;
        if (probeSeen === 1) throw dnsError();
        return {
          stdout: JSON.stringify({
            exists: { "progress.json": true },
            progress: {},
            runtime_id: "12345678-abcd",
          }),
        };
      },
    },
    { session: "sessions/x", sleepFn: async () => {} },
  );
  assert.strictEqual(probe.alive, true);
  assert.strictEqual(probeSeen, 2);

  // Contents transfer: download retries transient, upload retries DNS.
  let downloadSeen = 0;
  const dlManager = createColabRuntimeManager({
    sleepFn: async () => {},
    retryBackoffMs: 1,
    fetchFn: async () => {
      downloadSeen += 1;
      if (downloadSeen === 1) throw dnsError();
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => Buffer.from("hello"),
        text: async () => "",
      };
    },
  });
  const dest = path.join(tmpDir, "contents-download.txt");
  await dlManager.downloadFileFromRuntime(
    { url: "https://runtime.example", token: "tok" },
    "output/x.txt",
    dest,
    null,
  );
  assert.strictEqual(downloadSeen, 2);
  assert.strictEqual(fs.readFileSync(dest, "utf8"), "hello");
  let uploadSeen = 0;
  const upManager = createColabRuntimeManager({
    sleepFn: async () => {},
    retryBackoffMs: 1,
    fetchFn: async () => {
      uploadSeen += 1;
      if (uploadSeen === 1) throw dnsError();
      return { ok: true, status: 200, text: async () => "" };
    },
  });
  const src = path.join(tmpDir, "contents-upload.txt");
  fs.writeFileSync(src, "hello");
  await upManager.uploadFileToRuntime(
    { url: "https://runtime.example", token: "tok" },
    "x.txt",
    src,
    null,
  );
  assert.strictEqual(uploadSeen, 2);
  let forbiddenSeen = 0;
  const forbManager = createColabRuntimeManager({
    sleepFn: async () => {},
    fetchFn: async () => {
      forbiddenSeen += 1;
      return { ok: false, status: 403, text: async () => "Forbidden" };
    },
  });
  await assert.rejects(
    () =>
      forbManager.downloadFileFromRuntime(
        { url: "https://runtime.example", token: "tok" },
        "output/x.txt",
        dest,
        null,
      ),
    (e) => e.code === "HTTP_403",
  );
  assert.strictEqual(forbiddenSeen, 1, "permanent contents download no retry");
  console.log("PASS MCP read retry, probe retry, contents transfer retry");
}

function testTimingSanitizeAndMergeUnits() {
  // Status and load flag are validated, not passed through raw.
  const sanitized = sanitizeModelTimingsForLog({
    whisper: {
      download_sec: 12.5,
      load_sec: 3,
      downloaded_bytes: 200,
      snapshot_bytes: 100,
      download_status: "ok",
      load_includes_download: false,
    },
    qwen: {
      download_sec: 1,
      load_sec: null,
      downloaded_bytes: 10,
      snapshot_bytes: 10,
      download_status: "bogus",
      load_includes_download: "no",
      device_map_all_cuda: true,
      device_map_devices: ["cuda:0"],
      model_dtype: "torch.float16",
      attn_implementation: "sdpa",
    },
  });
  assert.strictEqual(sanitized.whisperDownloadStatus, "ok");
  assert.strictEqual(sanitized.whisperLoadIncludesDownload, false);
  assert.strictEqual(sanitized.qwenDownloadStatus, null);
  assert.strictEqual(sanitized.qwenLoadIncludesDownload, null);
  assert.strictEqual(sanitized.qwenDeviceMapAllCuda, true);
  assert.deepStrictEqual(sanitized.qwenDeviceMapDevices, ["cuda:0"]);
  assert.strictEqual(sanitized.qwenModelDtype, "torch.float16");
  assert.strictEqual(sanitized.qwenAttnImplementation, "sdpa");
  // Placement junk from the remote worker becomes honest nulls.
  const junkPlacement = sanitizeModelTimingsForLog({
    qwen: {
      device_map_all_cuda: "yes",
      device_map_devices: ["cuda:0", "evil; rm -rf"],
      model_dtype: "float16; DROP",
      attn_implementation: 42,
    },
  });
  assert.strictEqual(junkPlacement.qwenDeviceMapAllCuda, null);
  assert.strictEqual(junkPlacement.qwenDeviceMapDevices, null);
  assert.strictEqual(junkPlacement.qwenModelDtype, null);
  assert.strictEqual(junkPlacement.qwenAttnImplementation, null);
  // Later nulls never erase earned records; non-null (incl. false) wins.
  const merged = mergeModelTimingFields(sanitized, {
    whisperDownloadMs: null,
    whisperDownloadStatus: null,
    whisperLoadIncludesDownload: null,
    qwenDownloadStatus: "failed",
    qwenLoadIncludesDownload: true,
  });
  assert.strictEqual(merged.whisperDownloadMs, 12500);
  assert.strictEqual(merged.whisperDownloadStatus, "ok");
  assert.strictEqual(merged.whisperLoadIncludesDownload, false);
  assert.strictEqual(merged.qwenDownloadStatus, "failed");
  assert.strictEqual(merged.qwenLoadIncludesDownload, true);
  // Slice timing whitelist: numeric fields only, honest nulls.
  assert.strictEqual(sanitizeSliceTimingForLog(null), null);
  assert.strictEqual(sanitizeSliceTimingForLog({ unrelated: 1 }), null);
  assert.deepStrictEqual(
    sanitizeSliceTimingForLog({
      frame_extract_sec: 1.5,
      frame_wait_sec: 0.25,
      qwen_generate_sec: 90,
      prompt_tokens: 4590,
      generated_tokens: 210,
      qwen_retry_count: 1,
      generation_tokens_per_sec: 2.333,
      hook_generate_sec: "fast",
      evil: "x",
    }),
    {
      frameExtractSec: 1.5,
      frameWaitSec: 0.25,
      qwenGenerateSec: 90,
      hookGenerateSec: null,
      promptTokens: 4590,
      generatedTokens: 210,
      qwenRetryCount: 1,
      generationTokensPerSec: 2.333,
    },
  );
  console.log("PASS timing sanitize and merge units");
}

async function testRunnerTimingLogsOnChange(tmpDir) {
  const vodPath = path.join(tmpDir, "timing-logs.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const logLines = [];
  const whisperTiming = {
    download_sec: 12.5,
    load_sec: 3,
    downloaded_bytes: 200,
    snapshot_bytes: 100,
    download_status: "ok",
    load_includes_download: false,
  };
  const sliceOne = {
    frame_extract_sec: 1,
    qwen_generate_sec: 90,
    prompt_tokens: 4590,
    generated_tokens: 210,
    qwen_retry_count: 0,
    generation_tokens_per_sec: 2.333,
  };
  const progressSequence = [
    {
      stage: "analyzing",
      percent: 66,
      message: "Qwen slice 1/3 done (0-180s).",
      slices_completed: 1,
      slices_total: 3,
      slice_timings: sliceOne,
      model_timings: { whisper: whisperTiming, qwen: null },
    },
    // Identical timing payload: must dedupe, no second log lines.
    {
      stage: "analyzing",
      percent: 66,
      message: "Qwen slice 1/3 done (0-180s).",
      slices_completed: 1,
      slices_total: 3,
      slice_timings: sliceOne,
      model_timings: { whisper: whisperTiming, qwen: null },
    },
    {
      stage: "analyzing",
      percent: 77,
      message: "Qwen slice 2/3 done (150-330s).",
      slices_completed: 2,
      slices_total: 3,
      slice_timings: { ...sliceOne, generated_tokens: 180, qwen_retry_count: 1 },
      // Whisper nulls must not erase the earned record; qwen appears.
      model_timings: {
        whisper: null,
        qwen: {
          download_sec: 45,
          load_sec: 9,
          downloaded_bytes: 1000,
          snapshot_bytes: 1000,
          download_status: "ok",
          load_includes_download: false,
        },
      },
    },
  ];
  let progressPolls = 0;
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      sessions: async () => ({ stdout: "side-other\n" }),
      newSession: async () => {},
      uploadChunked: async () => {},
      install: async () => {},
      upload: async () => {},
      execCode: async () => ({ stdout: "RUNTIME_ID=12345678-abcd\n" }),
      download: async (_s, remote, dest) => {
        const base = path.basename(remote);
        if (base === "progress.json" && progressPolls < progressSequence.length) {
          const payload = progressSequence[progressPolls];
          progressPolls += 1;
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(
            dest,
            JSON.stringify({
              ...payload,
              heartbeat_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            }),
          );
          return;
        }
        writeArtifact(dest, base);
      },
      stop: async () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: () => {},
    log: {
      info: (msg, data) => logLines.push({ msg, data }),
      warn: (msg, data) => logLines.push({ msg, data }),
      error: (msg, data) => logLines.push({ msg, data }),
    },
    sleepFn: async () => {},
    pollIntervalMs: 1,
    notebookCommit: "bac12611",
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  const { jobId } = await runner.startColabJob({
    vodId: "vod_timing_logs",
    vodPath,
    durationSec: 411,
  });
  for (let i = 0; i < 200 && runner.isJobActive(jobId); i += 1) await sleep(20);
  assert.ok(!runner.isJobActive(jobId), "job finished");

  const modelLogs = logLines.filter((l) => l.msg === "colab_cli_model_timing");
  // Poll 1 earns whisper, poll 2 dedupes, poll 3 adds qwen while
  // keeping whisper, done poll overwrites with final values.
  assert.strictEqual(modelLogs.length, 3, JSON.stringify(modelLogs));
  assert.strictEqual(modelLogs[0].data.whisperDownloadStatus, "ok");
  assert.strictEqual(modelLogs[0].data.qwenDownloadStatus, null);
  assert.strictEqual(modelLogs[1].data.whisperDownloadedBytes, 200);
  assert.strictEqual(modelLogs[1].data.whisperDownloadStatus, "ok");
  assert.strictEqual(modelLogs[1].data.qwenDownloadStatus, "ok");
  assert.strictEqual(modelLogs[1].data.qwenLoadIncludesDownload, false);
  // downloaded 200 > snapshot 100 * 1.05 warns exactly once.
  const warns = logLines.filter(
    (l) => l.msg === "colab_cli_model_timing_bytes_mismatch",
  );
  assert.strictEqual(warns.length, 1);
  assert.strictEqual(warns[0].data.model, "whisper");
  assert.strictEqual(warns[0].data.downloadedBytes, 200);
  assert.strictEqual(warns[0].data.snapshotBytes, 100);
  // One slice timing log per new slice, deduped on the repeat poll.
  const sliceLogs = logLines.filter((l) => l.msg === "colab_cli_slice_timing");
  assert.strictEqual(sliceLogs.length, 2, JSON.stringify(sliceLogs));
  assert.strictEqual(sliceLogs[0].data.slicesCompleted, 1);
  assert.strictEqual(sliceLogs[0].data.promptTokens, 4590);
  assert.strictEqual(sliceLogs[0].data.generatedTokens, 210);
  assert.strictEqual(sliceLogs[0].data.qwenRetryCount, 0);
  assert.strictEqual(sliceLogs[1].data.slicesCompleted, 2);
  assert.strictEqual(sliceLogs[1].data.generatedTokens, 180);
  assert.strictEqual(sliceLogs[1].data.qwenRetryCount, 1);
  console.log("PASS runner timing logs on change, dedupe, byte mismatch warn");
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-efficiency-"));
  try {
    await testParallelCapOrderingAndTiming(tmpDir);
    await testDefaultSequentialAndClamp(tmpDir);
    await testRetryAndAbort(tmpDir);
    await testCancel(tmpDir);
    await testRunnerOverlapEarlyStopAndTimings(tmpDir);
    await testDnsClassificationPlainAndLegacy(tmpDir);
    await testDnsRetryIdempotentAndPermanent();
    await testChunkPartDnsAndPermanent(tmpDir);
    await testRunnerInstallFailureAbortsUpload(tmpDir);
    await testRunnerUploadFirstPrecedenceAndMcpPlain(tmpDir);
    await testMcpReadRetryAndContentsTransfer(tmpDir);
    testTimingSanitizeAndMergeUnits();
    await testRunnerTimingLogsOnChange(tmpDir);
    console.log("\n13 passed, 0 failed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
