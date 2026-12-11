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
  normalizeUploadConcurrency,
  MAX_UPLOAD_CONCURRENCY,
} = require("../../electron/colab/cliClient");
const { createColabCliRunner } = require("../../electron/colab/cliRunner");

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
    "progress.json": { stage: "done", percent: 100, message: "Done" },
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
  const stopTiming = timings.find((l) => l.data.stage === "stop");
  assert.strictEqual(stopTiming.data.early, true);
  console.log("PASS runner overlap, early stop once, stage timings");
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-efficiency-"));
  try {
    await testParallelCapOrderingAndTiming(tmpDir);
    await testDefaultSequentialAndClamp(tmpDir);
    await testRetryAndAbort(tmpDir);
    await testCancel(tmpDir);
    await testRunnerOverlapEarlyStopAndTimings(tmpDir);
    console.log("\n5 passed, 0 failed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
