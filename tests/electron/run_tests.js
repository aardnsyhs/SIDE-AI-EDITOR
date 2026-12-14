/**
 * Node.js tests for the Electron main-process helpers.
 * These run without launching a BrowserWindow - they test the pure logic
 * in main.js by requiring the helper functions in isolation.
 *
 * Run: node tests/electron/run_tests.js
 */

"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

// ---- Inline the helper functions from main.js so we can test them without
//      booting Electron (app.getPath() is unavailable outside Electron).

function parseProbedMeta(raw) {
  const videoStream = (raw.streams || []).find((s) => s.codec_type === "video");
  const audioStream = (raw.streams || []).find((s) => s.codec_type === "audio");
  const fmt = raw.format || {};
  if (!videoStream) throw new Error("No video stream found in file");
  let fps = null;
  const rFrameRate = videoStream.r_frame_rate || videoStream.avg_frame_rate;
  if (rFrameRate && rFrameRate.includes("/")) {
    const [n, d] = rFrameRate.split("/").map(Number);
    if (d !== 0) fps = Math.round((n / d) * 100) / 100;
  }
  return {
    duration:
      parseFloat(fmt.duration) || parseFloat(videoStream.duration) || null,
    width: videoStream.width || null,
    height: videoStream.height || null,
    fps,
    videoCodec: videoStream.codec_name || null,
    audioCodec: audioStream ? audioStream.codec_name : null,
    audioChannels: audioStream ? audioStream.channels : null,
    audioSampleRate: audioStream ? parseInt(audioStream.sample_rate) : null,
    fileSize: parseInt(fmt.size) || null,
    formatName: fmt.format_name || null,
  };
}

function loadRegistry(regFile) {
  try {
    if (fs.existsSync(regFile))
      return JSON.parse(fs.readFileSync(regFile, "utf8"));
  } catch {}
  return { version: 1, vods: [] };
}

function saveRegistry(reg, regFile) {
  const tmp = regFile + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2), "utf8");
  fs.renameSync(tmp, regFile);
}

function computeHeaderFingerprint(filePath) {
  const BUF = 1024 * 1024;
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.alloc(BUF);
  const bytesRead = fs.readSync(fd, buf, 0, BUF, 0);
  fs.closeSync(fd);
  return crypto
    .createHash("sha256")
    .update(buf.subarray(0, bytesRead))
    .digest("hex");
}

function computeFullSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function checkDuplicate(filePath, reg) {
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const headerFingerprint = computeHeaderFingerprint(filePath);

  const candidates = reg.vods.filter((v) => {
    const vSize = v.meta?.fileSize || v.fileSize;
    return (
      vSize === fileSize ||
      (v.headerFingerprint && v.headerFingerprint === headerFingerprint)
    );
  });

  if (candidates.length === 0) return { duplicate: false };

  const fullSha256 = await computeFullSha256(filePath);
  for (const candidate of candidates) {
    let candidateSha = candidate.sha256;
    if (
      !candidateSha &&
      candidate.storedPath &&
      fs.existsSync(candidate.storedPath)
    ) {
      candidateSha = await computeFullSha256(candidate.storedPath);
    }
    if (candidateSha === fullSha256) {
      return { duplicate: true, vod: candidate };
    }
  }
  return { duplicate: false, fullSha256 };
}

function fileFingerprint(filePath) {
  return computeHeaderFingerprint(filePath);
}

function assertSafeDest(destPath, mediaDir) {
  const resolved = path.resolve(destPath);
  const base = path.resolve(mediaDir);
  if (!resolved.startsWith(base + path.sep) && resolved !== base) {
    throw new Error("Destination path escapes media directory");
  }
}

function assertSafeDataPath(targetPath, dataDir) {
  if (!targetPath) return;
  const resolved = path.resolve(targetPath);
  const base = path.resolve(dataDir);
  if (!resolved.startsWith(base + path.sep) && resolved !== base) {
    throw new Error("Target path escapes application data directory");
  }
}

function assertSafeJobId(jobId) {
  if (typeof jobId !== "string" || !/^job_[a-zA-Z0-9_-]+$/.test(jobId)) {
    throw new Error(`Invalid job ID: ${jobId}`);
  }
}

function terminateProcessTree(worker) {
  if (!worker || !worker.pid) return;
  worker.terminated = true;
  if (typeof worker.kill === "function") {
    try {
      worker.kill();
    } catch {}
  }
}

function terminateAllWorkers(workersMap) {
  for (const [jobId, worker] of workersMap.entries()) {
    try {
      terminateProcessTree(worker);
    } catch {}
  }
  workersMap.clear();
}

// ---- Tests ----------------------------------------------------------------

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

console.log("\nElectron helper unit tests\n");

// parseProbedMeta
test("parseProbedMeta: extracts video fields", () => {
  const raw = {
    streams: [
      {
        codec_type: "video",
        codec_name: "h264",
        width: 1920,
        height: 1080,
        r_frame_rate: "30/1",
      },
    ],
    format: {
      duration: "120.5",
      size: "500000000",
      format_name: "mov,mp4,m4a,3gp,3g2,mj2",
    },
  };
  const meta = parseProbedMeta(raw);
  assert.strictEqual(meta.width, 1920);
  assert.strictEqual(meta.height, 1080);
  assert.strictEqual(meta.fps, 30);
  assert.strictEqual(meta.videoCodec, "h264");
  assert.ok(meta.duration > 0);
});

test("parseProbedMeta: handles 29.97 fps fraction", () => {
  const raw = {
    streams: [
      {
        codec_type: "video",
        codec_name: "h264",
        width: 1280,
        height: 720,
        r_frame_rate: "30000/1001",
      },
    ],
    format: { duration: "60", size: "1000", format_name: "matroska,webm" },
  };
  const meta = parseProbedMeta(raw);
  assert.ok(meta.fps > 29 && meta.fps < 30, `fps was ${meta.fps}`);
});

test("parseProbedMeta: extracts audio fields when present", () => {
  const raw = {
    streams: [
      {
        codec_type: "video",
        codec_name: "h264",
        width: 1280,
        height: 720,
        r_frame_rate: "60/1",
      },
      {
        codec_type: "audio",
        codec_name: "aac",
        channels: 2,
        sample_rate: "48000",
      },
    ],
    format: { duration: "30", size: "100000", format_name: "mp4" },
  };
  const meta = parseProbedMeta(raw);
  assert.strictEqual(meta.audioCodec, "aac");
  assert.strictEqual(meta.audioChannels, 2);
  assert.strictEqual(meta.audioSampleRate, 48000);
});

test("parseProbedMeta: null audio when no audio stream", () => {
  const raw = {
    streams: [
      {
        codec_type: "video",
        codec_name: "h264",
        width: 1920,
        height: 1080,
        r_frame_rate: "25/1",
      },
    ],
    format: { duration: "10", size: "5000", format_name: "mp4" },
  };
  const meta = parseProbedMeta(raw);
  assert.strictEqual(meta.audioCodec, null);
  assert.strictEqual(meta.audioChannels, null);
});

test("parseProbedMeta: throws when no video stream", () => {
  const raw = {
    streams: [{ codec_type: "audio", codec_name: "mp3" }],
    format: {},
  };
  assert.throws(() => parseProbedMeta(raw), /No video stream/);
});

// Registry
test("loadRegistry: returns default on missing file", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const regFile = path.join(tmpDir, "vod-registry.json");
  const reg = loadRegistry(regFile);
  assert.deepStrictEqual(reg, { version: 1, vods: [] });
  fs.rmSync(tmpDir, { recursive: true });
});

test("saveRegistry and loadRegistry: round-trip", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const regFile = path.join(tmpDir, "vod-registry.json");
  const reg = {
    version: 1,
    vods: [{ id: "vod_001", originalName: "test.mp4", status: "imported" }],
  };
  saveRegistry(reg, regFile);
  const loaded = loadRegistry(regFile);
  assert.strictEqual(loaded.vods[0].id, "vod_001");
  fs.rmSync(tmpDir, { recursive: true });
});

test("saveRegistry: corrupted file returns default on next load", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const regFile = path.join(tmpDir, "vod-registry.json");
  fs.writeFileSync(regFile, "NOT JSON }{{{", "utf8");
  const reg = loadRegistry(regFile);
  assert.deepStrictEqual(reg, { version: 1, vods: [] });
  fs.rmSync(tmpDir, { recursive: true });
});

// fileFingerprint
test("fileFingerprint: same content produces same hash", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const f1 = path.join(tmpDir, "a.bin");
  const f2 = path.join(tmpDir, "b.bin");
  const data = crypto.randomBytes(2048);
  fs.writeFileSync(f1, data);
  fs.writeFileSync(f2, data);
  assert.strictEqual(fileFingerprint(f1), fileFingerprint(f2));
  fs.rmSync(tmpDir, { recursive: true });
});

test("fileFingerprint: different content produces different hash", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const f1 = path.join(tmpDir, "a.bin");
  const f2 = path.join(tmpDir, "b.bin");
  fs.writeFileSync(f1, crypto.randomBytes(2048));
  fs.writeFileSync(f2, crypto.randomBytes(2048));
  assert.notStrictEqual(fileFingerprint(f1), fileFingerprint(f2));
  fs.rmSync(tmpDir, { recursive: true });
});

// assertSafeDest
test("assertSafeDest: valid path inside media dir passes", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const mediaDir = path.join(tmpDir, "media");
  const dest = path.join(mediaDir, "sub", "file.mp4");
  // Should not throw.
  assertSafeDest(dest, mediaDir);
  fs.rmSync(tmpDir, { recursive: true });
});

test("assertSafeDest: path traversal is rejected", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const mediaDir = path.join(tmpDir, "media");
  const malicious = path.join(mediaDir, "..", "..", "etc", "passwd");
  assert.throws(
    () => assertSafeDest(malicious, mediaDir),
    /escapes media directory/,
  );
  fs.rmSync(tmpDir, { recursive: true });
});

test("assertSafeDataPath: valid path inside data dir passes", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const target = path.join(tmpDir, "media", "test.mp4");
  assertSafeDataPath(target, tmpDir);
  fs.rmSync(tmpDir, { recursive: true });
});

test("assertSafeDataPath: path traversal is rejected", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const malicious = path.join(tmpDir, "..", "escaped.txt");
  assert.throws(
    () => assertSafeDataPath(malicious, tmpDir),
    /escapes application data directory/,
  );
  fs.rmSync(tmpDir, { recursive: true });
});

// assertSafeJobId tests (Task 01)
test("assertSafeJobId: valid job IDs pass", () => {
  assert.doesNotThrow(() => assertSafeJobId("job_vod1_123456"));
  assert.doesNotThrow(() => assertSafeJobId("job_abc-def_ghi-789"));
  assert.doesNotThrow(() => assertSafeJobId("job_test_VOD_001"));
});

test("assertSafeJobId: empty or non-string IDs rejected", () => {
  assert.throws(() => assertSafeJobId(""), /Invalid job ID/);
  assert.throws(() => assertSafeJobId(null), /Invalid job ID/);
  assert.throws(() => assertSafeJobId(undefined), /Invalid job ID/);
  assert.throws(() => assertSafeJobId(12345), /Invalid job ID/);
});

test("assertSafeJobId: relative and parent traversal rejected", () => {
  assert.throws(() => assertSafeJobId("../job_123"), /Invalid job ID/);
  assert.throws(() => assertSafeJobId("../../etc/passwd"), /Invalid job ID/);
  assert.throws(
    () => assertSafeJobId("job_123/../../escaped"),
    /Invalid job ID/,
  );
});

test("assertSafeJobId: Windows style traversal rejected", () => {
  assert.throws(() => assertSafeJobId("..\\job_123"), /Invalid job ID/);
  assert.throws(
    () => assertSafeJobId("job_123\\..\\..\\escaped"),
    /Invalid job ID/,
  );
});

test("assertSafeJobId: absolute paths rejected", () => {
  assert.throws(() => assertSafeJobId("/job_123"), /Invalid job ID/);
  assert.throws(() => assertSafeJobId("C:\\job_123"), /Invalid job ID/);
});

test("assertSafeJobId: special shell characters rejected", () => {
  assert.throws(() => assertSafeJobId("job_123;rm -rf"), /Invalid job ID/);
  assert.throws(() => assertSafeJobId("job_123&calc"), /Invalid job ID/);
  assert.throws(() => assertSafeJobId("job_123$FOO"), /Invalid job ID/);
  assert.throws(() => assertSafeJobId("job 123"), /Invalid job ID/);
});

// Worker lifecycle tests (Task 02)
test("worker lifecycle: terminateProcessTree handles null and dead workers safely", () => {
  assert.doesNotThrow(() => terminateProcessTree(null));
  assert.doesNotThrow(() => terminateProcessTree({}));
  assert.doesNotThrow(() => terminateProcessTree({ pid: 0 }));
});

test("worker lifecycle: terminateAllWorkers cleans up multiple active workers", () => {
  const map = new Map();
  const w1 = {
    pid: 1001,
    kill: () => {
      w1.killed = true;
    },
  };
  const w2 = {
    pid: 1002,
    kill: () => {
      w2.killed = true;
    },
  };
  map.set("job_1", w1);
  map.set("job_2", w2);

  assert.strictEqual(map.size, 2);
  terminateAllWorkers(map);
  assert.strictEqual(map.size, 0);
  assert.strictEqual(w1.terminated, true);
  assert.strictEqual(w2.terminated, true);
});

test("worker lifecycle: repeated terminateAllWorkers is idempotent", () => {
  const map = new Map();
  assert.doesNotThrow(() => terminateAllWorkers(map));
  assert.doesNotThrow(() => terminateAllWorkers(map));
  assert.strictEqual(map.size, 0);
});

// Listener isolation test (Task 05)
test("onAnalysisEvent: listener cleanup removes only specific subscriber without affecting others", () => {
  const EventEmitter = require("events");
  const mockIpc = new EventEmitter();

  function subscribe(ipc, cb) {
    const handler = (_e, msg) => cb(msg);
    ipc.on("vod:analysis-event", handler);
    return () => ipc.removeListener("vod:analysis-event", handler);
  }

  const events1 = [];
  const events2 = [];

  const unsub1 = subscribe(mockIpc, (msg) => events1.push(msg));
  const unsub2 = subscribe(mockIpc, (msg) => events2.push(msg));

  mockIpc.emit("vod:analysis-event", null, { stage: "EVENT_1" });
  assert.strictEqual(events1.length, 1);
  assert.strictEqual(events2.length, 1);

  unsub1();

  mockIpc.emit("vod:analysis-event", null, { stage: "EVENT_2" });
  assert.strictEqual(
    events1.length,
    1,
    "Subscriber 1 should NOT receive event after unsubscribing",
  );
  assert.strictEqual(
    events2.length,
    2,
    "Subscriber 2 MUST continue receiving events",
  );

  assert.doesNotThrow(() => unsub1());

  unsub2();
  mockIpc.emit("vod:analysis-event", null, { stage: "EVENT_3" });
  assert.strictEqual(
    events2.length,
    2,
    "Subscriber 2 should NOT receive events after unsubscribing",
  );
});

// Full SHA-256 and duplicate verification tests
test("computeFullSha256: hashes complete stream correctly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const f = path.join(tmpDir, "sample.bin");
  const data = Buffer.from("HelloWorldFromSideAiVideoEditor");
  fs.writeFileSync(f, data);
  const expectedHash = crypto.createHash("sha256").update(data).digest("hex");
  const actualHash = await computeFullSha256(f);
  assert.strictEqual(actualHash, expectedHash);
  fs.rmSync(tmpDir, { recursive: true });
});

test("duplicate check: files sharing initial 1 MB but different remainder are NOT duplicates", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const f1 = path.join(tmpDir, "video1.mp4");
  const f2 = path.join(tmpDir, "video2.mp4");

  // Shared 1 MB header
  const sharedHeader = crypto.randomBytes(1024 * 1024);
  const tail1 = Buffer.from("STREAM_A_TAIL_DIFFERENT_CONTENT_11111");
  const tail2 = Buffer.from("STREAM_B_TAIL_DIFFERENT_CONTENT_22222");

  fs.writeFileSync(f1, Buffer.concat([sharedHeader, tail1]));
  fs.writeFileSync(f2, Buffer.concat([sharedHeader, tail2]));

  // Preliminary header fingerprints must match
  const hp1 = computeHeaderFingerprint(f1);
  const hp2 = computeHeaderFingerprint(f2);
  assert.strictEqual(
    hp1,
    hp2,
    "Header fingerprints should match for identical 1 MB prefix",
  );

  // Full SHA-256 must differ
  const sha1 = await computeFullSha256(f1);
  const sha2 = await computeFullSha256(f2);
  assert.notStrictEqual(
    sha1,
    sha2,
    "Full SHA-256 must differ for different tail contents",
  );

  // Register f1 in registry
  const reg = {
    version: 1,
    vods: [
      {
        id: "vod_001",
        originalName: "video1.mp4",
        storedPath: f1,
        sha256: sha1,
        headerFingerprint: hp1,
        meta: { fileSize: fs.statSync(f1).size },
      },
    ],
  };

  // Checking f2 against reg must return duplicate: false
  const res = await checkDuplicate(f2, reg);
  assert.strictEqual(
    res.duplicate,
    false,
    "Files with identical header but different body must NOT be classified as duplicate",
  );

  fs.rmSync(tmpDir, { recursive: true });
});

test("duplicate check: byte-identical files ARE classified as duplicate", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const f1 = path.join(tmpDir, "source.mp4");
  const f2 = path.join(tmpDir, "copy.mp4");

  const content = crypto.randomBytes(2 * 1024 * 1024); // 2 MB
  fs.writeFileSync(f1, content);
  fs.writeFileSync(f2, content);

  const sha1 = await computeFullSha256(f1);
  const hp1 = computeHeaderFingerprint(f1);

  const reg = {
    version: 1,
    vods: [
      {
        id: "vod_orig",
        originalName: "source.mp4",
        storedPath: f1,
        sha256: sha1,
        headerFingerprint: hp1,
        meta: { fileSize: content.length },
      },
    ],
  };

  const res = await checkDuplicate(f2, reg);
  assert.strictEqual(
    res.duplicate,
    true,
    "Byte-identical content must be classified as duplicate",
  );
  assert.strictEqual(res.vod.id, "vod_orig");

  fs.rmSync(tmpDir, { recursive: true });
});

test("duplicate check: different file sizes are eliminated without false positive", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const f1 = path.join(tmpDir, "small.mp4");
  const f2 = path.join(tmpDir, "large.mp4");

  fs.writeFileSync(f1, crypto.randomBytes(1000));
  fs.writeFileSync(f2, crypto.randomBytes(2000));

  const sha1 = await computeFullSha256(f1);
  const hp1 = computeHeaderFingerprint(f1);

  const reg = {
    version: 1,
    vods: [
      {
        id: "vod_small",
        originalName: "small.mp4",
        storedPath: f1,
        sha256: sha1,
        headerFingerprint: hp1,
        meta: { fileSize: 1000 },
      },
    ],
  };

  const res = await checkDuplicate(f2, reg);
  assert.strictEqual(res.duplicate, false);

  fs.rmSync(tmpDir, { recursive: true });
});

test("source preservation: original file stat and hash remain unmodified", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-test-"));
  const f = path.join(tmpDir, "original.mp4");
  const data = crypto.randomBytes(5000);
  fs.writeFileSync(f, data);

  const statBefore = fs.statSync(f);
  const hashBefore = await computeFullSha256(f);

  // Run duplicate check against empty and populated registry
  await checkDuplicate(f, { version: 1, vods: [] });
  await checkDuplicate(f, {
    version: 1,
    vods: [
      {
        id: "other",
        storedPath: f,
        sha256: hashBefore,
        meta: { fileSize: 5000 },
      },
    ],
  });

  const statAfter = fs.statSync(f);
  const hashAfter = await computeFullSha256(f);

  assert.strictEqual(statBefore.size, statAfter.size);
  assert.strictEqual(statBefore.mtimeMs, statAfter.mtimeMs);
  assert.strictEqual(hashBefore, hashAfter);

  fs.rmSync(tmpDir, { recursive: true });
});

// ---- Review Workspace & Handoff Contract Tests (Slice 3B.4) ----------------

const {
  validateReviewState,
  validateHandoffContract,
  resolveMediaFile,
  BRAND_INVARIANTS,
} = require(path.join(__dirname, "../../electron/review_helpers"));

test("validateReviewState: accepts valid review state", () => {
  const valid = {
    version: 1,
    job_id: "job_test_001",
    candidates: {
      cand_1: {
        status: "APPROVED",
        trim_start_sec: 10.0,
        trim_end_sec: 45.0,
        crop_offset_x: 0.52,
        notes: "High action pursuit",
      },
      cand_2: {
        status: "REJECTED",
        trim_start_sec: 50.0,
        trim_end_sec: 75.0,
        crop_offset_x: 0.5,
      },
    },
  };
  assert.strictEqual(validateReviewState(valid), true);
});

test("validateReviewState: rejects invalid status", () => {
  const invalid = {
    version: 1,
    job_id: "job_test_001",
    candidates: {
      cand_1: { status: "MAYBE" },
    },
  };
  assert.throws(() => validateReviewState(invalid), /Invalid status/);
});

test("validateReviewState: rejects invalid trim bounds (trim_end <= trim_start)", () => {
  const invalid = {
    version: 1,
    job_id: "job_test_001",
    candidates: {
      cand_1: {
        status: "APPROVED",
        trim_start_sec: 30.0,
        trim_end_sec: 25.0,
      },
    },
  };
  assert.throws(
    () => validateReviewState(invalid),
    /must be greater than trim_start_sec/,
  );
});

test("validateReviewState: rejects invalid crop offset", () => {
  const invalid = {
    version: 1,
    job_id: "job_test_001",
    candidates: {
      cand_1: {
        status: "APPROVED",
        trim_start_sec: 0.0,
        trim_end_sec: 15.0,
        crop_offset_x: 1.5,
      },
    },
  };
  assert.throws(() => validateReviewState(invalid), /between 0\.0 and 1\.0/);
});

test("validateHandoffContract: accepts valid handoff payload", () => {
  const valid = {
    job_id: "job_test_001",
    vod_id: "vod_123",
    source_path: "D:/media/vod.mp4",
    source_duration_sec: 120.0,
    approved_candidates: [
      {
        candidate_id: "cand_1",
        scenario: "VEHICLE_PURSUIT",
        confidence: 0.88,
        original_start_sec: 10.0,
        original_end_sec: 40.0,
        trim_start_sec: 12.0,
        trim_end_sec: 38.0,
        crop_9_16: {
          x_offset_pct: 0.5,
          top_band_px: 460,
          center_band_px: 1000,
          bottom_band_px: 460,
        },
      },
    ],
  };
  assert.strictEqual(validateHandoffContract(valid, { duration: 120.0 }), true);
});

test("validateHandoffContract: rejects empty approved candidates", () => {
  const invalid = {
    job_id: "job_test_001",
    vod_id: "vod_123",
    source_path: "D:/media/vod.mp4",
    approved_candidates: [],
  };
  assert.throws(
    () => validateHandoffContract(invalid),
    /at least one approved candidate/,
  );
});

test("validateHandoffContract: rejects candidate exceeding source duration", () => {
  const invalid = {
    job_id: "job_test_001",
    vod_id: "vod_123",
    source_path: "D:/media/vod.mp4",
    approved_candidates: [
      {
        candidate_id: "cand_1",
        trim_start_sec: 10.0,
        trim_end_sec: 150.0,
      },
    ],
  };
  assert.throws(
    () => validateHandoffContract(invalid, { duration: 60.0 }),
    /exceeds source duration/,
  );
});

test("validateHandoffContract: rejects invalid brand layout band coordinates", () => {
  const invalid = {
    job_id: "job_test_001",
    vod_id: "vod_123",
    source_path: "D:/media/vod.mp4",
    approved_candidates: [
      {
        candidate_id: "cand_1",
        trim_start_sec: 5.0,
        trim_end_sec: 25.0,
        crop_9_16: {
          top_band_px: 300, // PRD requires 460
          center_band_px: 1000,
          bottom_band_px: 460,
        },
      },
    ],
  };
  assert.throws(
    () => validateHandoffContract(invalid, { duration: 60.0 }),
    /top_band_px must be 460/,
  );
});

test("resolveMediaFile: resolves registered VOD path", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-media-"));
  const dummyFile = path.join(tmpDir, "test_vod.mp4");
  fs.writeFileSync(dummyFile, "test-bytes");

  const reg = {
    version: 1,
    vods: [{ id: "vod_safe_1", storedPath: dummyFile }],
  };

  const resolved = resolveMediaFile("vod-media://vod/vod_safe_1", reg, tmpDir);
  assert.strictEqual(resolved, path.resolve(dummyFile));

  fs.rmSync(tmpDir, { recursive: true });
});

test("resolveMediaFile: rejects unknown VOD ID", () => {
  const reg = { version: 1, vods: [] };
  const resolved = resolveMediaFile(
    "vod-media://vod/nonexistent",
    reg,
    "D:/media",
  );
  assert.strictEqual(resolved, null);
});

test("resolveMediaFile: rejects directory traversal attacks on media endpoint", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-media-"));
  const reg = { version: 1, vods: [] };

  assert.strictEqual(
    resolveMediaFile(
      "vod-media://media/..%2F..%2Fwindows%2Fsystem.ini",
      reg,
      tmpDir,
    ),
    null,
  );
  assert.strictEqual(
    resolveMediaFile("vod-media://media/../../secret.txt", reg, tmpDir),
    null,
  );

  fs.rmSync(tmpDir, { recursive: true });
});

// ---- Candidate Synthesizer & Review Workflow Tests (Slice 3B.4) ------------

const { synthesizeCandidates } = require(
  path.join(__dirname, "../../src/app/utils/candidateSynthesizer"),
);

test("synthesizeCandidates: generates multimodal candidates with attached evidence", () => {
  const visualEvidence = {
    correlated_moments: [
      {
        moment_id: "moment_10_40",
        start_sec: 10.0,
        end_sec: 40.0,
        duration_sec: 30.0,
        scenario_type: "VEHICLE_PURSUIT",
        concordance: "CONCORDANT",
        overall_confidence: 0.91,
      },
    ],
  };

  const detailedEvidence = {
    speech_segments: [
      {
        start_sec: 12.0,
        end_sec: 18.0,
        text: "Suspect vehicle heading north!",
      },
      {
        start_sec: 25.0,
        end_sec: 30.0,
        text: "Requesting pit maneuver permission.",
      },
      { start_sec: 75.0, end_sec: 80.0, text: "Completely outside moment." },
    ],
    acoustic_events: [
      {
        start_sec: 11.0,
        end_sec: 35.0,
        display_name: "Siren",
        peak_score: 0.94,
      },
      {
        start_sec: 60.0,
        end_sec: 65.0,
        display_name: "Screaming",
        peak_score: 0.8,
      },
    ],
  };

  const results = synthesizeCandidates(
    null,
    detailedEvidence,
    visualEvidence,
    null,
  );

  assert.strictEqual(results.length, 1);
  const m = results[0];
  assert.strictEqual(m.id, "moment_10_40");
  assert.strictEqual(m.scenario, "VEHICLE_PURSUIT");
  assert.strictEqual(m.concordance, "CONCORDANT");
  assert.strictEqual(m.status, "PENDING");
  assert.strictEqual(m.original_start_sec, 10.0);
  assert.strictEqual(m.original_end_sec, 40.0);
  assert.strictEqual(m.trim_start_sec, 10.0);
  assert.strictEqual(m.trim_end_sec, 40.0);
  assert.strictEqual(m.crop_offset_x, 0.5);

  // Attached evidence in range
  assert.strictEqual(m.speech_segments.length, 2);
  assert.strictEqual(
    m.speech_segments[0].text,
    "Suspect vehicle heading north!",
  );
  assert.strictEqual(m.acoustic_events.length, 1);
  assert.strictEqual(m.acoustic_events[0].display_name, "Siren");
});

test("synthesizeCandidates: fallback to coarse triage intervals when no visual evidence", () => {
  const triageLedger = {
    duration_sec: 50.0,
    sub_interval_s: 10,
    intervals: [
      {
        index: 0,
        start_sec: 0.0,
        end_sec: 10.0,
        priority: "P1_MULTIMODAL",
      },
      {
        index: 1,
        start_sec: 10.0,
        end_sec: 20.0,
        priority: "P2B_SILENT_ACTION", // excluded
      },
      {
        index: 2,
        start_sec: 20.0,
        end_sec: 30.0,
        priority: "P3_AMBIENT", // excluded
      },
      {
        index: 3,
        start_sec: 30.0,
        end_sec: 45.0,
        priority: "P2A_DIALOGUE",
      },
    ],
  };

  const results = synthesizeCandidates(triageLedger, null, null, null);
  assert.strictEqual(results.length, 2);
  assert.strictEqual(results[0].id, "iv_0_0.0");
  assert.strictEqual(results[0].original_start_sec, 0.0);
  assert.strictEqual(results[0].scenario, "UNKNOWN");
  assert.strictEqual(results[0].confidence, null);
  assert.strictEqual(results[0].ranking_score, 0.0);
  assert.strictEqual(results[1].id, "iv_3_30.0");
  assert.strictEqual(results[1].original_start_sec, 30.0);
  assert.strictEqual(results[1].scenario, "UNKNOWN");
  assert.strictEqual(results[1].confidence, null);
  assert.strictEqual(results[1].ranking_score, 0.0);

  // Legacy triage_intervals key must NOT be read by Path 2
  const legacyOnly = synthesizeCandidates({
    triage_intervals: [{ interval_idx: 0, start_sec: 0.0, end_sec: 15.0, pacing_tier: "P1_DENSE" }],
  }, null, null, null);
  assert.strictEqual(legacyOnly.length, 0);
});

test("synthesizeCandidates: preserves user review edits without mutating AI bounds", () => {
  const visualEvidence = {
    correlated_moments: [
      {
        moment_id: "moment_10_40",
        start_sec: 10.0,
        end_sec: 40.0,
        duration_sec: 30.0,
        scenario_type: "COMBAT",
        concordance: "CONCORDANT",
        overall_confidence: 0.88,
      },
    ],
  };

  const reviewState = {
    candidates: {
      moment_10_40: {
        status: "APPROVED",
        trim_start_sec: 14.2,
        trim_end_sec: 36.5,
        crop_offset_x: 0.68,
        notes: "Intense firefight near legion square",
      },
    },
  };

  const results = synthesizeCandidates(null, null, visualEvidence, reviewState);
  assert.strictEqual(results.length, 1);
  const m = results[0];

  // Invariant check: AI bounds are NEVER modified
  assert.strictEqual(m.original_start_sec, 10.0);
  assert.strictEqual(m.original_end_sec, 40.0);

  // User edits are reflected
  assert.strictEqual(m.status, "APPROVED");
  assert.strictEqual(m.trim_start_sec, 14.2);
  assert.strictEqual(m.trim_end_sec, 36.5);
  assert.strictEqual(m.crop_offset_x, 0.68);
  assert.strictEqual(m.notes, "Intense firefight near legion square");
});

test("synthesizeCandidates: safe confidence and scenario fallbacks (Task C)", () => {
  // Case 1: Path 0 Canonical with missing confidence & missing scenario
  const canonicalMissing = {
    candidates: [
      {
        candidate_id: "cand_empty_fields",
        window_start_sec: 20.0,
        window_end_sec: 50.0,
        core_start_sec: 25.0,
        core_end_sec: 45.0,
        actual_pre_margin_sec: 5.0,
        actual_post_margin_sec: 5.0,
        // confidence and scenario omitted
      },
      {
        candidate_id: "cand_valid_fields",
        scenario: "POLICE_ENCOUNTER",
        confidence: 0.85,
        ranking_score: 0.9,
        window_start_sec: 60.0,
        window_end_sec: 90.0,
      },
    ],
  };

  const res0 = synthesizeCandidates(null, null, null, null, canonicalMissing);
  assert.strictEqual(res0.length, 2);
  const c0 = res0.find((x) => x.id === "cand_empty_fields");
  assert.strictEqual(c0.confidence, null);
  assert.strictEqual(c0.overall_confidence, null);
  assert.strictEqual(c0.scenario, "UNKNOWN");
  assert.strictEqual(c0.actual_pre_margin_sec, 5.0);
  assert.strictEqual(c0.actual_post_margin_sec, 5.0);

  const c0Valid = res0.find((x) => x.id === "cand_valid_fields");
  assert.strictEqual(c0Valid.confidence, 0.85);
  assert.strictEqual(c0Valid.scenario, "POLICE_ENCOUNTER");

  // Case 2: Path 1 Visual Fallback with missing scenario & null confidence
  const visualFallback = {
    correlated_moments: [
      {
        moment_id: "mom_fallback",
        start_sec: 10.0,
        end_sec: 40.0,
        confidence: null,
        // scenario_type and primary_scenario omitted
      },
    ],
  };
  const res1 = synthesizeCandidates(null, null, visualFallback, null, null);
  assert.strictEqual(res1.length, 1);
  assert.strictEqual(res1[0].confidence, null);
  assert.strictEqual(res1[0].scenario, "UNKNOWN"); // Must NOT default to 'CONFRONTATION'

  // Case 3: Path 2 Coarse Fallback keeps confidence null, ranking_score 0.0, and preserves explicit scenario
  const triageFallback = {
    intervals: [
      {
        index: 0,
        start_sec: 0.0,
        end_sec: 10.0,
        priority: "P1_MULTIMODAL",
      },
      {
        index: 1,
        start_sec: 10.0,
        end_sec: 20.0,
        priority: "P2A_DIALOGUE",
        scenario: "VEHICLE_PURSUIT",
      },
    ],
  };
  const res2 = synthesizeCandidates(triageFallback, null, null, null, null);
  assert.strictEqual(res2.length, 2);
  assert.strictEqual(res2[0].confidence, null);
  assert.strictEqual(res2[0].ranking_score, 0.0);
  assert.strictEqual(res2[0].scenario, "UNKNOWN");
  assert.strictEqual(res2[1].scenario, "VEHICLE_PURSUIT");
});

test("review workflow: end-to-end load, review, and handoff contract export", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-review-test-"));
  const jobId = "job_e2e_review_test";
  const jobDir = path.join(tmpDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });

  // 1. Simulate synthesized candidates
  const visualEvidence = {
    correlated_moments: [
      {
        moment_id: "mom_1",
        start_sec: 5.0,
        end_sec: 35.0,
        scenario_type: "VEHICLE_PURSUIT",
        concordance: "CONCORDANT",
        overall_confidence: 0.92,
      },
      {
        moment_id: "mom_2",
        start_sec: 40.0,
        end_sec: 70.0,
        scenario_type: "CONFRONTATION",
        concordance: "AUDIO_ONLY",
        overall_confidence: 0.78,
      },
    ],
  };

  const candidates = synthesizeCandidates(null, null, visualEvidence, null);
  assert.strictEqual(candidates.length, 2);

  // 2. User approves mom_1 with custom trim and crop
  candidates[0].status = "APPROVED";
  candidates[0].trim_start_sec = 8.0;
  candidates[0].trim_end_sec = 32.0;
  candidates[0].crop_offset_x = 0.55;
  candidates[0].notes = "Great chase sequence";

  // mom_2 remains PENDING or REJECTED
  candidates[1].status = "REJECTED";

  // 3. Save review state
  const reviewStateToSave = {
    version: 1,
    job_id: jobId,
    updated_at: new Date().toISOString(),
    candidates: {
      mom_1: {
        status: candidates[0].status,
        trim_start_sec: candidates[0].trim_start_sec,
        trim_end_sec: candidates[0].trim_end_sec,
        crop_offset_x: candidates[0].crop_offset_x,
        notes: candidates[0].notes,
      },
      mom_2: {
        status: candidates[1].status,
      },
    },
  };

  assert.strictEqual(validateReviewState(reviewStateToSave), true);
  const reviewStatePath = path.join(jobDir, "review_state.json");
  fs.writeFileSync(reviewStatePath, JSON.stringify(reviewStateToSave, null, 2));
  assert.strictEqual(fs.existsSync(reviewStatePath), true);

  // 4. Generate handoff contract for approved moments
  const approvedList = candidates.filter((c) => c.status === "APPROVED");
  assert.strictEqual(approvedList.length, 1);

  const handoffPayload = {
    job_id: jobId,
    vod_id: "vod_test_123",
    source_path: path.join(tmpDir, "source.mp4"),
    source_duration_sec: 100.0,
    approved_candidates: approvedList.map((c) => ({
      candidate_id: c.id,
      scenario: c.scenario,
      confidence: c.confidence,
      concordance: c.concordance,
      original_start_sec: c.original_start_sec,
      original_end_sec: c.original_end_sec,
      trim_start_sec: c.trim_start_sec,
      trim_end_sec: c.trim_end_sec,
      crop_9_16: {
        x_offset_pct: c.crop_offset_x,
        top_band_px: BRAND_INVARIANTS.layout.topBandPx,
        center_band_px: BRAND_INVARIANTS.layout.centerBandPx,
        bottom_band_px: BRAND_INVARIANTS.layout.bottomBandPx,
      },
      watermark: {
        text: BRAND_INVARIANTS.watermark.text,
        anchor_y: BRAND_INVARIANTS.watermark.anchorY,
      },
      subtitle: {
        anchor_y: BRAND_INVARIANTS.subtitle.anchorY,
        font: "Bungee",
      },
      notes: c.notes,
    })),
  };

  assert.strictEqual(
    validateHandoffContract(handoffPayload, { duration: 100.0 }),
    true,
  );
  const handoffPath = path.join(jobDir, "render_handoff.json");
  fs.writeFileSync(handoffPath, JSON.stringify(handoffPayload, null, 2));

  // 5. Verify exported file
  assert.strictEqual(fs.existsSync(handoffPath), true);
  const readBack = JSON.parse(fs.readFileSync(handoffPath, "utf8"));
  assert.strictEqual(readBack.approved_candidates.length, 1);
  assert.strictEqual(readBack.approved_candidates[0].candidate_id, "mom_1");
  assert.strictEqual(readBack.approved_candidates[0].trim_start_sec, 8.0);
  assert.strictEqual(readBack.approved_candidates[0].trim_end_sec, 32.0);
  assert.strictEqual(
    readBack.approved_candidates[0].crop_9_16.top_band_px,
    460,
  );
  assert.strictEqual(
    readBack.approved_candidates[0].crop_9_16.center_band_px,
    1000,
  );
  assert.strictEqual(
    readBack.approved_candidates[0].crop_9_16.bottom_band_px,
    460,
  );
  assert.strictEqual(readBack.approved_candidates[0].watermark.anchor_y, 428);
  assert.strictEqual(readBack.approved_candidates[0].subtitle.anchor_y, 1562);

  fs.rmSync(tmpDir, { recursive: true });
});

test("render handoff and output discovery contract validation", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-render-test-"));
  const jobId = "job_render_discovery_001";
  const outDir = path.join(tmpDir, "renders", jobId);
  fs.mkdirSync(outDir, { recursive: true });

  // Simulate rendered MP4 output files
  const mp4_1 = path.join(outDir, "cand_1.mp4");
  const mp4_2 = path.join(outDir, "cand_2.mp4");
  fs.writeFileSync(mp4_1, "dummy video content 1");
  fs.writeFileSync(mp4_2, "dummy video content 2");

  const files = fs.readdirSync(outDir).filter((f) => f.endsWith(".mp4"));
  assert.strictEqual(files.length, 2);

  const outputs = files.map((f) => {
    const p = path.join(outDir, f);
    const s = fs.statSync(p);
    return {
      filename: f,
      filePath: p,
      sizeBytes: s.size,
    };
  });

  assert.strictEqual(outputs[0].filename, "cand_1.mp4");
  assert.strictEqual(outputs[1].filename, "cand_2.mp4");
  assert.strictEqual(outputs[0].sizeBytes > 0, true);

  fs.rmSync(tmpDir, { recursive: true });
});

// ---- Phase 4B: Worker Lifecycle, Progress & Review Workspace Unit Tests ----

function formatAnalysisStage(stage) {
  if (!stage) return "Preparing";
  switch (stage.toUpperCase()) {
    case "PREPARING":
      return "Stage 0: Preparing Media";
    case "COARSE_MULTI_MODAL_ANALYSIS":
      return "Stage 1: Coarse Multi-Modal Analysis";
    case "MULTI_MODAL_TRIAGE":
      return "Stage 2: Multi-Modal Triage";
    case "DETAILED_ANALYSIS":
      return "Stage 3: Detailed Speech & Acoustic Analysis";
    case "VISUAL_SCENE_PROBING":
      return "Stage 4: Visual Scene Probing";
    case "HIGHLIGHT_SCORING":
      return "Stage 5: Candidate Highlight Scoring";
    case "COMPLETED":
      return "Analysis Completed";
    case "COMPLETED_EMPTY":
      return "Analysis Completed, No Candidates";
    case "PARTIAL":
      return "Analysis Partially Completed";
    case "PAUSED":
      return "Analysis Paused";
    case "PAUSING":
      return "Pausing Analysis...";
    case "CANCELING":
      return "Canceling Analysis...";
    case "CANCELED":
      return "Analysis Canceled";
    case "FAILED":
      return "Analysis Failed";
    default:
      return stage.replace(/_/g, " ");
  }
}

function createWorkerManager(cacheDir) {
  const activeWorkers = new Map();
  const activeWorkersByVod = new Map();

  function startAnalysis({ vodId, jobId, worker, resumeJobId }) {
    if (activeWorkersByVod.has(vodId)) {
      const existingJobId = activeWorkersByVod.get(vodId);
      const existingWorker = activeWorkers.get(existingJobId);
      if (
        existingWorker &&
        !existingWorker.killed &&
        !existingWorker.terminated &&
        existingWorker.exitCode === null
      ) {
        throw new Error(
          `An analysis worker is already active for this VOD (job: ${existingJobId})`,
        );
      }
      activeWorkersByVod.delete(vodId);
      if (existingJobId) activeWorkers.delete(existingJobId);
    }

    if (resumeJobId && cacheDir) {
      const chkPath = path.join(cacheDir, resumeJobId, "checkpoint.json");
      if (!fs.existsSync(chkPath)) {
        throw new Error(
          `Cannot resume job ${resumeJobId}: checkpoint file not found`,
        );
      }
      const cp = JSON.parse(fs.readFileSync(chkPath, "utf8"));
      if (cp.job_id && cp.job_id !== resumeJobId) {
        throw new Error(
          `Cannot resume job ${resumeJobId}: checkpoint job_id mismatch`,
        );
      }
      if (cp.vod_id && cp.vod_id !== vodId) {
        throw new Error(
          `Cannot resume job ${resumeJobId}: checkpoint vod_id mismatch`,
        );
      }
      if (cp.status === "CANCELED") {
        throw new Error(
          `Cannot resume job ${resumeJobId}: job has been canceled`,
        );
      }
      if (cp.status === "COMPLETED") {
        throw new Error(
          `Cannot resume job ${resumeJobId}: job has already completed`,
        );
      }
      if (cp.status === "FAILED") {
        throw new Error(`Cannot resume job ${resumeJobId}: job has failed`);
      }
      if (cp.status !== "PAUSED") {
        throw new Error(
          `Cannot resume job ${resumeJobId}: job is not in PAUSED state (${cp.status})`,
        );
      }
    }

    activeWorkers.set(jobId, worker);
    activeWorkersByVod.set(vodId, jobId);
    return { jobId };
  }

  function getActiveAnalysis({ vodId, jobId }) {
    if (vodId) {
      const activeJobId = activeWorkersByVod.get(vodId);
      if (activeJobId) {
        const worker = activeWorkers.get(activeJobId);
        if (
          worker &&
          !worker.killed &&
          !worker.terminated &&
          worker.exitCode === null
        ) {
          return { active: true, jobId: activeJobId, vodId, pid: worker.pid };
        }
      }
      return { active: false };
    }
    if (jobId) {
      const worker = activeWorkers.get(jobId);
      if (
        worker &&
        !worker.killed &&
        !worker.terminated &&
        worker.exitCode === null
      ) {
        return { active: true, jobId, pid: worker.pid };
      }
      return { active: false };
    }
    return { active: false };
  }

  function pauseAnalysis(jobId) {
    const worker = activeWorkers.get(jobId);
    if (!worker || worker.killed || worker.terminated) {
      throw new Error(
        `Cannot pause: no active worker process found for job ${jobId}`,
      );
    }
    if (worker.stdin && typeof worker.stdin.write === "function") {
      worker.stdin.write(JSON.stringify({ command: "pause" }) + "\n");
    }
    return { ok: true, jobId, status: "pause_requested" };
  }

  function cancelAnalysis(jobId) {
    const worker = activeWorkers.get(jobId);
    const isLiveWorker = !!(
      worker &&
      !worker.killed &&
      !worker.terminated &&
      worker.exitCode === null
    );
    if (isLiveWorker) {
      if (worker.stdin && typeof worker.stdin.write === "function") {
        worker.stdin.write(JSON.stringify({ command: "cancel" }) + "\n");
      }
      return { ok: true, jobId, status: "cancel_requested", signalSent: true };
    }

    if (cacheDir) {
      const chkPath = path.join(cacheDir, jobId, "checkpoint.json");
      if (!fs.existsSync(chkPath)) {
        activeWorkers.delete(jobId);
        return {
          ok: false,
          jobId,
          error: `Checkpoint not found for job ${jobId}`,
        };
      }

      const cp = JSON.parse(fs.readFileSync(chkPath, "utf8"));
      if (cp.job_id && cp.job_id !== jobId) {
        return {
          ok: false,
          jobId,
          error: `Checkpoint job_id mismatch: expected ${jobId}, found ${cp.job_id}`,
        };
      }
      const vodId = cp.vod_id || null;

      const cleanVodMapping = () => {
        if (vodId && activeWorkersByVod.get(vodId) === jobId) {
          activeWorkersByVod.delete(vodId);
        }
        activeWorkers.delete(jobId);
      };

      if (cp.status === "PAUSED") {
        cp.status = "CANCELED";
        cp.updated_at = new Date().toISOString();
        fs.writeFileSync(chkPath, JSON.stringify(cp, null, 2), "utf8");
        cleanVodMapping();
        return { ok: true, jobId, status: "CANCELED", signalSent: false };
      }

      if (cp.status === "CANCELED") {
        cleanVodMapping();
        return { ok: true, jobId, status: "CANCELED", signalSent: false };
      }

      if (cp.status === "COMPLETED") {
        return {
          ok: false,
          jobId,
          status: "COMPLETED",
          error: `Cannot cancel job ${jobId}: job has already completed`,
          signalSent: false,
        };
      }

      if (cp.status === "FAILED") {
        return {
          ok: false,
          jobId,
          status: "FAILED",
          error: `Cannot cancel job ${jobId}: job has already failed`,
          signalSent: false,
        };
      }

      // Stale RUNNING or active checkpoint with no live worker process:
      // Must not be silently treated as confirmed paused job. Explicitly mark as FAILED.
      cp.status = "FAILED";
      cp.error = "Worker process not active for running job";
      cp.updated_at = new Date().toISOString();
      fs.writeFileSync(chkPath, JSON.stringify(cp, null, 2), "utf8");
      cleanVodMapping();
      return {
        ok: false,
        jobId,
        status: "FAILED",
        error: "Worker process not active for running job",
        signalSent: false,
      };
    }

    if (!worker || worker.exitCode !== null || worker.killed) {
      activeWorkers.delete(jobId);
    }

    return { ok: true, jobId, status: "CANCELED", signalSent: false };
  }

  return {
    activeWorkers,
    activeWorkersByVod,
    startAnalysis,
    getActiveAnalysis,
    pauseAnalysis,
    cancelAnalysis,
  };
}

test("formatAnalysisStage: maps all pipeline stages and terminal states to clean labels", () => {
  assert.strictEqual(
    formatAnalysisStage("PREPARING"),
    "Stage 0: Preparing Media",
  );
  assert.strictEqual(
    formatAnalysisStage("COARSE_MULTI_MODAL_ANALYSIS"),
    "Stage 1: Coarse Multi-Modal Analysis",
  );
  assert.strictEqual(
    formatAnalysisStage("MULTI_MODAL_TRIAGE"),
    "Stage 2: Multi-Modal Triage",
  );
  assert.strictEqual(
    formatAnalysisStage("DETAILED_ANALYSIS"),
    "Stage 3: Detailed Speech & Acoustic Analysis",
  );
  assert.strictEqual(
    formatAnalysisStage("VISUAL_SCENE_PROBING"),
    "Stage 4: Visual Scene Probing",
  );
  assert.strictEqual(
    formatAnalysisStage("HIGHLIGHT_SCORING"),
    "Stage 5: Candidate Highlight Scoring",
  );
  assert.strictEqual(formatAnalysisStage("COMPLETED"), "Analysis Completed");
  assert.strictEqual(
    formatAnalysisStage("COMPLETED_EMPTY"),
    "Analysis Completed, No Candidates",
  );
  assert.strictEqual(
    formatAnalysisStage("PARTIAL"),
    "Analysis Partially Completed",
  );
  assert.strictEqual(formatAnalysisStage("PAUSED"), "Analysis Paused");
  assert.strictEqual(formatAnalysisStage("CANCELED"), "Analysis Canceled");
  assert.strictEqual(formatAnalysisStage("FAILED"), "Analysis Failed");
  assert.strictEqual(formatAnalysisStage(null), "Preparing");
  assert.strictEqual(formatAnalysisStage("CUSTOM_PHASE"), "CUSTOM PHASE");
});

test("worker lifecycle: prevent duplicate active worker for same VOD", () => {
  const manager = createWorkerManager();
  const worker1 = {
    pid: 101,
    killed: false,
    terminated: false,
    exitCode: null,
  };
  const worker2 = {
    pid: 102,
    killed: false,
    terminated: false,
    exitCode: null,
  };

  // First worker starts cleanly
  manager.startAnalysis({
    vodId: "vod_alpha",
    jobId: "job_alpha_01",
    worker: worker1,
  });
  assert.strictEqual(
    manager.activeWorkersByVod.get("vod_alpha"),
    "job_alpha_01",
  );

  // Attempt duplicate for same VOD must throw
  assert.throws(() => {
    manager.startAnalysis({
      vodId: "vod_alpha",
      jobId: "job_alpha_02",
      worker: worker2,
    });
  }, /already active for this VOD/);

  // Different VOD starts without issue
  const worker3 = {
    pid: 103,
    killed: false,
    terminated: false,
    exitCode: null,
  };
  manager.startAnalysis({
    vodId: "vod_beta",
    jobId: "job_beta_01",
    worker: worker3,
  });
  assert.strictEqual(manager.activeWorkersByVod.get("vod_beta"), "job_beta_01");
});

test("worker lifecycle: allow new worker after previous worker exits", () => {
  const manager = createWorkerManager();
  const worker1 = {
    pid: 201,
    killed: false,
    terminated: false,
    exitCode: null,
  };
  manager.startAnalysis({
    vodId: "vod_gamma",
    jobId: "job_gamma_01",
    worker: worker1,
  });

  // Simulate worker exit
  worker1.exitCode = 0;

  // Next worker for same VOD should now succeed
  const worker2 = {
    pid: 202,
    killed: false,
    terminated: false,
    exitCode: null,
  };
  const res = manager.startAnalysis({
    vodId: "vod_gamma",
    jobId: "job_gamma_02",
    worker: worker2,
  });
  assert.strictEqual(res.jobId, "job_gamma_02");
  assert.strictEqual(
    manager.activeWorkersByVod.get("vod_gamma"),
    "job_gamma_02",
  );
});

test("worker lifecycle: getActiveAnalysis queries running worker state", () => {
  const manager = createWorkerManager();
  const worker = { pid: 301, killed: false, terminated: false, exitCode: null };
  manager.startAnalysis({ vodId: "vod_delta", jobId: "job_delta_01", worker });

  // Query by VOD ID
  const vodQuery = manager.getActiveAnalysis({ vodId: "vod_delta" });
  assert.strictEqual(vodQuery.active, true);
  assert.strictEqual(vodQuery.jobId, "job_delta_01");
  assert.strictEqual(vodQuery.pid, 301);

  // Query by Job ID
  const jobQuery = manager.getActiveAnalysis({ jobId: "job_delta_01" });
  assert.strictEqual(jobQuery.active, true);
  assert.strictEqual(jobQuery.pid, 301);

  // Query non-existent
  const missingVod = manager.getActiveAnalysis({ vodId: "vod_unknown" });
  assert.strictEqual(missingVod.active, false);

  const missingJob = manager.getActiveAnalysis({ jobId: "job_unknown" });
  assert.strictEqual(missingJob.active, false);
});

test("worker lifecycle: pauseAnalysis writes JSON command to worker stdin", () => {
  const manager = createWorkerManager();
  let writtenData = "";
  const worker = {
    pid: 401,
    killed: false,
    terminated: false,
    exitCode: null,
    stdin: {
      write: (data) => {
        writtenData += data;
      },
    },
  };
  manager.startAnalysis({ vodId: "vod_epsilon", jobId: "job_eps_01", worker });

  const res = manager.pauseAnalysis("job_eps_01");
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.status, "pause_requested");
  assert.strictEqual(writtenData, '{"command":"pause"}\n');
});

test("onAnalysisEvent: isolates progress events by job_id", () => {
  const activeJobId = "job_target_001";
  let processedEvent = null;

  function handleEvent(msg) {
    if (!msg) return;
    const eventJobId = msg.data?.job_id;
    if (eventJobId && activeJobId && eventJobId !== activeJobId) {
      return; // Filtered out
    }
    processedEvent = msg;
  }

  // Event from different job must be ignored
  handleEvent({
    event: "progress",
    data: { job_id: "job_stale_999", percent: 45, stage: "MULTI_MODAL_TRIAGE" },
  });
  assert.strictEqual(processedEvent, null);

  // Event from active job must pass through
  handleEvent({
    event: "progress",
    data: { job_id: "job_target_001", percent: 94, stage: "HIGHLIGHT_SCORING" },
  });
  assert.notStrictEqual(processedEvent, null);
  assert.strictEqual(processedEvent.data.percent, 94);
  assert.strictEqual(processedEvent.data.stage, "HIGHLIGHT_SCORING");
});

test("onAnalysisEvent: transitions correctly on complete, canceled, paused, and error", () => {
  let state = {
    isAnalyzing: false,
    status: "IDLE",
    percent: 0,
    stage: "",
    message: "",
  };

  function reducer(msg) {
    if (msg.event === "progress") {
      state.isAnalyzing = true;
      state.status = "RUNNING";
      state.percent = Math.round(msg.data.percent);
      state.stage = msg.data.stage;
      state.message = msg.data.message;
    } else if (msg.event === "complete") {
      state.isAnalyzing = false;
      state.status = "COMPLETED";
      state.percent = 100;
      state.stage = "COMPLETED";
      state.message = "Analysis complete";
    } else if (msg.event === "paused") {
      state.isAnalyzing = false;
      state.status = "PAUSED";
      state.stage = "PAUSED";
      state.message = msg.data?.message || "Analysis paused by user";
    } else if (msg.event === "canceled") {
      state.isAnalyzing = false;
      state.status = "CANCELED";
      state.stage = "CANCELED";
      state.message = msg.data?.message || "Worker execution canceled";
    } else if (msg.event === "error") {
      state.isAnalyzing = false;
      state.status = "FAILED";
      state.stage = "FAILED";
      state.message = msg.data?.message || "Worker error";
    }
  }

  // 1. Progress in Stage 5
  reducer({
    event: "progress",
    data: {
      job_id: "job_1",
      percent: 97.2,
      stage: "HIGHLIGHT_SCORING",
      message: "Scoring candidate windows",
    },
  });
  assert.strictEqual(state.isAnalyzing, true);
  assert.strictEqual(state.status, "RUNNING");
  assert.strictEqual(state.percent, 97);
  assert.strictEqual(state.stage, "HIGHLIGHT_SCORING");

  // 2. Pause
  reducer({
    event: "paused",
    data: { job_id: "job_1", message: "Analysis paused by user" },
  });
  assert.strictEqual(state.isAnalyzing, false);
  assert.strictEqual(state.status, "PAUSED");

  // 3. Resume & complete
  reducer({ event: "complete", data: { job_id: "job_1" } });
  assert.strictEqual(state.isAnalyzing, false);
  assert.strictEqual(state.status, "COMPLETED");
  assert.strictEqual(state.percent, 100);

  // 4. Cancel
  reducer({ event: "canceled", data: { job_id: "job_1" } });
  assert.strictEqual(state.status, "CANCELED");

  // 5. Error
  reducer({
    event: "error",
    data: { job_id: "job_1", message: "Out of memory" },
  });
  assert.strictEqual(state.status, "FAILED");
  assert.strictEqual(state.message, "Out of memory");
});

// ---- Phase 4B Targeted Paused-Cancel Regression Tests ----

test("lifecycle: running worker -> Pause -> confirmed PAUSED", () => {
  const manager = createWorkerManager();
  let written = "";
  const worker = {
    pid: 501,
    killed: false,
    terminated: false,
    exitCode: null,
    stdin: {
      write: (d) => {
        written += d;
      },
    },
  };
  manager.startAnalysis({ vodId: "vod_p1", jobId: "job_p1", worker });
  const res = manager.pauseAnalysis("job_p1");
  assert.strictEqual(res.ok, true);
  assert.strictEqual(written, '{"command":"pause"}\n');

  // Authoritative event confirmation
  let uiState = { status: "RUNNING", stage: "PAUSING" };
  function onEvent(msg) {
    if (msg.event === "paused") {
      uiState.status = "PAUSED";
      uiState.stage = "PAUSED";
    }
  }
  onEvent({ event: "paused", data: { job_id: "job_p1" } });
  assert.strictEqual(uiState.status, "PAUSED");
  assert.strictEqual(uiState.stage, "PAUSED");
});

test("lifecycle: paused worker -> Cancel -> persisted CANCELED", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-cancel-test-"));
  const jobDir = path.join(tmpDir, "job_paused_01");
  fs.mkdirSync(jobDir, { recursive: true });

  const chkPath = path.join(jobDir, "checkpoint.json");
  fs.writeFileSync(
    chkPath,
    JSON.stringify(
      {
        job_id: "job_paused_01",
        vod_id: "vod_target",
        status: "PAUSED",
      },
      null,
      2,
    ),
  );

  const manager = createWorkerManager(tmpDir);
  // Worker process has already exited after pause
  const res = manager.cancelAnalysis("job_paused_01");
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.status, "CANCELED");

  // Verify checkpoint.json on disk updated to CANCELED
  const readBack = JSON.parse(fs.readFileSync(chkPath, "utf8"));
  assert.strictEqual(readBack.status, "CANCELED");
  assert.ok(readBack.updated_at);

  fs.rmSync(tmpDir, { recursive: true });
});

test("lifecycle: paused worker -> Cancel -> Resume attempt is rejected", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-resume-test-"));
  const jobDir = path.join(tmpDir, "job_paused_02");
  fs.mkdirSync(jobDir, { recursive: true });

  const chkPath = path.join(jobDir, "checkpoint.json");
  fs.writeFileSync(
    chkPath,
    JSON.stringify(
      {
        job_id: "job_paused_02",
        vod_id: "vod_target_2",
        status: "PAUSED",
      },
      null,
      2,
    ),
  );

  const manager = createWorkerManager(tmpDir);
  manager.cancelAnalysis("job_paused_02");

  // Resume attempt on canceled job must throw
  const worker = { pid: 601, killed: false, terminated: false, exitCode: null };
  assert.throws(() => {
    manager.startAnalysis({
      vodId: "vod_target_2",
      jobId: "job_paused_02",
      resumeJobId: "job_paused_02",
      worker,
    });
  }, /Cannot resume job.*canceled/);

  fs.rmSync(tmpDir, { recursive: true });
});

test("lifecycle: repeated cancellation remains safe and idempotent", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-idem-test-"));
  const jobDir = path.join(tmpDir, "job_idem_01");
  fs.mkdirSync(jobDir, { recursive: true });

  const chkPath = path.join(jobDir, "checkpoint.json");
  fs.writeFileSync(
    chkPath,
    JSON.stringify(
      {
        job_id: "job_idem_01",
        vod_id: "vod_idem",
        status: "PAUSED",
      },
      null,
      2,
    ),
  );

  const manager = createWorkerManager(tmpDir);
  const res1 = manager.cancelAnalysis("job_idem_01");
  assert.strictEqual(res1.ok, true);

  const res2 = manager.cancelAnalysis("job_idem_01");
  assert.strictEqual(res2.ok, true);

  const readBack = JSON.parse(fs.readFileSync(chkPath, "utf8"));
  assert.strictEqual(readBack.status, "CANCELED");

  fs.rmSync(tmpDir, { recursive: true });
});

test("lifecycle: canceling an old job cannot affect a newer job on the same VOD", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-ownership-test-"));
  const jobDir1 = path.join(tmpDir, "job_old_1");
  fs.mkdirSync(jobDir1, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir1, "checkpoint.json"),
    JSON.stringify({
      job_id: "job_old_1",
      vod_id: "vod_shared",
      status: "PAUSED",
    }),
  );

  const manager = createWorkerManager(tmpDir);
  // Worker 2 is currently running for the same VOD
  const worker2 = {
    pid: 702,
    killed: false,
    terminated: false,
    exitCode: null,
  };
  manager.startAnalysis({
    vodId: "vod_shared",
    jobId: "job_new_2",
    worker: worker2,
  });
  assert.strictEqual(manager.activeWorkersByVod.get("vod_shared"), "job_new_2");

  // Cancel old job
  const res = manager.cancelAnalysis("job_old_1");
  assert.strictEqual(res.ok, true);

  // Newer worker mapping MUST remain untouched
  assert.strictEqual(manager.activeWorkersByVod.get("vod_shared"), "job_new_2");
  assert.strictEqual(manager.activeWorkers.has("job_new_2"), true);

  fs.rmSync(tmpDir, { recursive: true });
});

test("lifecycle: UI does not display terminal PAUSED/CANCELED status before confirmation", async () => {
  let uiState = { status: "RUNNING", stage: "RUNNING", error: null };

  // Simulated pause click handler
  async function handlePauseClick(api) {
    const prevStage = uiState.stage;
    const prevStatus = uiState.status;
    uiState.stage = "PAUSING";
    try {
      await api.pause();
      // Terminal state NOT set here; wait for onEvent
    } catch (err) {
      uiState.error =
        "Failed to pause analysis: " + (err.message || "Unknown error");
      uiState.stage = prevStage;
      uiState.status = prevStatus;
    }
  }

  // Simulated cancel click handler
  async function handleCancelClick(api) {
    const prevStage = uiState.stage;
    const prevStatus = uiState.status;
    uiState.stage = "CANCELING";
    try {
      await api.cancel();
      // Terminal state NOT set here; wait for onEvent
    } catch (err) {
      uiState.error =
        "Failed to cancel analysis: " + (err.message || "Unknown error");
      uiState.stage = prevStage;
      uiState.status = prevStatus;
    }
  }

  // 1. Pause clicked: stage is PAUSING, status is still RUNNING
  let pauseResolved = false;
  const mockApi = {
    pause: () =>
      new Promise((r) => {
        pauseResolved = true;
        r();
      }),
    cancel: () => Promise.resolve(),
  };

  await handlePauseClick(mockApi);
  assert.strictEqual(pauseResolved, true);
  assert.strictEqual(uiState.stage, "PAUSING");
  assert.strictEqual(uiState.status, "RUNNING"); // NOT terminal PAUSED yet

  // 2. Authoritative event arrives
  uiState.status = "PAUSED";
  uiState.stage = "PAUSED";
  assert.strictEqual(uiState.status, "PAUSED");

  // 3. Cancel clicked: stage is CANCELING, status is still PAUSED
  await handleCancelClick(mockApi);
  assert.strictEqual(uiState.stage, "CANCELING");
  assert.strictEqual(uiState.status, "PAUSED"); // NOT terminal CANCELED yet

  // 4. Authoritative event arrives
  uiState.status = "CANCELED";
  uiState.stage = "CANCELED";
  assert.strictEqual(uiState.status, "CANCELED");

  // 5. Error handling: if API fails, terminal state is never displayed
  uiState = {
    status: "RUNNING",
    stage: "COARSE_MULTI_MODAL_ANALYSIS",
    error: null,
  };
  const failingApi = {
    cancel: () => Promise.reject(new Error("IPC failed")),
  };
  await handleCancelClick(failingApi);
  assert.strictEqual(uiState.status, "RUNNING");
  assert.strictEqual(uiState.stage, "COARSE_MULTI_MODAL_ANALYSIS");
  assert.strictEqual(uiState.error, "Failed to cancel analysis: IPC failed");
});

test("lifecycle: canceling a completed job does not overwrite COMPLETED", () => {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "side-complete-cancel-"),
  );
  const jobDir = path.join(tmpDir, "job_completed_01");
  fs.mkdirSync(jobDir, { recursive: true });

  const chkPath = path.join(jobDir, "checkpoint.json");
  fs.writeFileSync(
    chkPath,
    JSON.stringify(
      {
        job_id: "job_completed_01",
        vod_id: "vod_done",
        status: "COMPLETED",
        updated_at: "2026-11-24T12:00:00.000Z",
      },
      null,
      2,
    ),
  );

  const manager = createWorkerManager(tmpDir);
  const res = manager.cancelAnalysis("job_completed_01");
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.status, "COMPLETED");
  assert.match(res.error, /already completed/);

  // Checkpoint MUST remain COMPLETED and unmodified
  const readBack = JSON.parse(fs.readFileSync(chkPath, "utf8"));
  assert.strictEqual(readBack.status, "COMPLETED");
  assert.strictEqual(readBack.updated_at, "2026-11-24T12:00:00.000Z");

  fs.rmSync(tmpDir, { recursive: true });
});

test("lifecycle: canceling a failed job does not overwrite FAILED", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-failed-cancel-"));
  const jobDir = path.join(tmpDir, "job_failed_01");
  fs.mkdirSync(jobDir, { recursive: true });

  const chkPath = path.join(jobDir, "checkpoint.json");
  fs.writeFileSync(
    chkPath,
    JSON.stringify(
      {
        job_id: "job_failed_01",
        vod_id: "vod_err",
        status: "FAILED",
        error: "Out of memory during triage",
        updated_at: "2026-11-24T12:00:00.000Z",
      },
      null,
      2,
    ),
  );

  const manager = createWorkerManager(tmpDir);
  const res = manager.cancelAnalysis("job_failed_01");
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.status, "FAILED");
  assert.match(res.error, /already failed/);

  // Checkpoint MUST remain FAILED and unmodified
  const readBack = JSON.parse(fs.readFileSync(chkPath, "utf8"));
  assert.strictEqual(readBack.status, "FAILED");
  assert.strictEqual(readBack.error, "Out of memory during triage");
  assert.strictEqual(readBack.updated_at, "2026-11-24T12:00:00.000Z");

  fs.rmSync(tmpDir, { recursive: true });
});

test("lifecycle: stale RUNNING checkpoint with no active worker is handled safely", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-stale-running-"));
  const jobDir = path.join(tmpDir, "job_stale_01");
  fs.mkdirSync(jobDir, { recursive: true });

  const chkPath = path.join(jobDir, "checkpoint.json");
  fs.writeFileSync(
    chkPath,
    JSON.stringify(
      {
        job_id: "job_stale_01",
        vod_id: "vod_stale",
        status: "COARSE_MULTI_MODAL_ANALYSIS",
      },
      null,
      2,
    ),
  );

  const manager = createWorkerManager(tmpDir);
  // No active worker process in manager.activeWorkers
  const res = manager.cancelAnalysis("job_stale_01");
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.status, "FAILED");
  assert.match(res.error, /Worker process not active/);

  // Checkpoint MUST be explicitly marked FAILED rather than silently treated as paused
  const readBack = JSON.parse(fs.readFileSync(chkPath, "utf8"));
  assert.strictEqual(readBack.status, "FAILED");
  assert.match(readBack.error, /Worker process not active/);

  // Subsequent resume attempt MUST be rejected
  const worker = { pid: 901, killed: false, terminated: false, exitCode: null };
  assert.throws(() => {
    manager.startAnalysis({
      vodId: "vod_stale",
      jobId: "job_stale_01",
      resumeJobId: "job_stale_01",
      worker,
    });
  }, /Cannot resume job.*failed/);

  fs.rmSync(tmpDir, { recursive: true });
});

test("lifecycle: concurrent or sequential cancel/resume cannot violate terminal-state guarantees", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-race-term-"));
  const manager = createWorkerManager(tmpDir);

  // 1. Paused job -> Cancel -> Resume attempt fails with canceled error
  const jobDir1 = path.join(tmpDir, "job_race_01");
  fs.mkdirSync(jobDir1, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir1, "checkpoint.json"),
    JSON.stringify({
      job_id: "job_race_01",
      vod_id: "vod_race_1",
      status: "PAUSED",
    }),
  );

  const cancelRes = manager.cancelAnalysis("job_race_01");
  assert.strictEqual(cancelRes.ok, true);
  assert.strictEqual(cancelRes.status, "CANCELED");

  const worker1 = {
    pid: 911,
    killed: false,
    terminated: false,
    exitCode: null,
  };
  assert.throws(() => {
    manager.startAnalysis({
      vodId: "vod_race_1",
      jobId: "job_race_01",
      resumeJobId: "job_race_01",
      worker: worker1,
    });
  }, /Cannot resume job.*canceled/);

  // 2. Completed job cannot be canceled or resumed
  const jobDir2 = path.join(tmpDir, "job_race_02");
  fs.mkdirSync(jobDir2, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir2, "checkpoint.json"),
    JSON.stringify({
      job_id: "job_race_02",
      vod_id: "vod_race_2",
      status: "COMPLETED",
    }),
  );

  const compCancelRes = manager.cancelAnalysis("job_race_02");
  assert.strictEqual(compCancelRes.ok, false);
  assert.strictEqual(compCancelRes.status, "COMPLETED");

  assert.throws(() => {
    manager.startAnalysis({
      vodId: "vod_race_2",
      jobId: "job_race_02",
      resumeJobId: "job_race_02",
      worker: worker1,
    });
  }, /Cannot resume job.*completed/);

  // 3. Resume launched first -> active worker -> cancel routes to live worker
  const jobDir3 = path.join(tmpDir, "job_race_03");
  fs.mkdirSync(jobDir3, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir3, "checkpoint.json"),
    JSON.stringify({
      job_id: "job_race_03",
      vod_id: "vod_race_3",
      status: "PAUSED",
    }),
  );

  let cancelCmdWritten = false;
  const liveWorker = {
    pid: 912,
    killed: false,
    terminated: false,
    exitCode: null,
    stdin: {
      write: (d) => {
        if (d.includes("cancel")) cancelCmdWritten = true;
      },
    },
  };
  manager.startAnalysis({
    vodId: "vod_race_3",
    jobId: "job_race_03",
    resumeJobId: "job_race_03",
    worker: liveWorker,
  });
  assert.strictEqual(manager.activeWorkers.has("job_race_03"), true);

  const activeCancelRes = manager.cancelAnalysis("job_race_03");
  assert.strictEqual(activeCancelRes.ok, true);
  assert.strictEqual(activeCancelRes.signalSent, true);
  assert.strictEqual(cancelCmdWritten, true);

  fs.rmSync(tmpDir, { recursive: true });
});

test("lifecycle: existing running-worker cancellation still works", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-running-cancel-"));
  const jobDir = path.join(tmpDir, "job_run_01");
  fs.mkdirSync(jobDir, { recursive: true });

  const chkPath = path.join(jobDir, "checkpoint.json");
  fs.writeFileSync(
    chkPath,
    JSON.stringify(
      {
        job_id: "job_run_01",
        vod_id: "vod_running",
        status: "COARSE_MULTI_MODAL_ANALYSIS",
      },
      null,
      2,
    ),
  );

  const manager = createWorkerManager(tmpDir);
  let written = "";
  const worker = {
    pid: 801,
    killed: false,
    terminated: false,
    exitCode: null,
    stdin: {
      write: (d) => {
        written += d;
        // In real execution, worker process receives cancel command and transitions checkpoint
        const cp = JSON.parse(fs.readFileSync(chkPath, "utf8"));
        cp.status = "CANCELED";
        fs.writeFileSync(chkPath, JSON.stringify(cp, null, 2), "utf8");
      },
    },
  };
  manager.startAnalysis({ vodId: "vod_running", jobId: "job_run_01", worker });

  const res = manager.cancelAnalysis("job_run_01");
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.signalSent, true);
  assert.strictEqual(written, '{"command":"cancel"}\n');

  const readBack = JSON.parse(fs.readFileSync(chkPath, "utf8"));
  assert.strictEqual(readBack.status, "CANCELED");

  fs.rmSync(tmpDir, { recursive: true });
});

// ---- Phase 4C.1: Subtitle Data Model, Validation & Handoff Wiring Tests ----

const {
  buildSubtitleCardsFromSpeech,
  validateSubtitleCards,
  createManualSubtitleCard,
  insertSubtitleCardSorted,
  updateSubtitleCard,
  splitSubtitleCard,
  mergeSubtitleCards,
  deleteSubtitleCard,
  projectSubtitleCardsForHandoff,
} = require(path.join(__dirname, "../../src/app/utils/subtitleUtils"));

test("phase 4c.1: extracts nested intervals[].speech_segments in candidateSynthesizer", () => {
  const detailedEvidence = {
    schema_kind: "detailed_analysis_evidence",
    intervals: [
      {
        interval_index: 0,
        start_sec: 10.0,
        end_sec: 30.0,
        speech_segments: [
          {
            start_sec: 12.0,
            end_sec: 16.0,
            text: "Warga jangan lari ke tol paleto",
            words: [
              {
                word: "Warga",
                start_sec: 12.0,
                end_sec: 12.4,
                token_probability: 0.9,
              },
              {
                word: "jangan",
                start_sec: 12.5,
                end_sec: 13.0,
                token_probability: 0.9,
              },
              {
                word: "lari",
                start_sec: 13.1,
                end_sec: 13.5,
                token_probability: 0.9,
              },
              {
                word: "ke",
                start_sec: 13.6,
                end_sec: 13.8,
                token_probability: 0.9,
              },
              {
                word: "tol",
                start_sec: 13.9,
                end_sec: 14.3,
                token_probability: 0.9,
              },
              {
                word: "paleto",
                start_sec: 14.4,
                end_sec: 15.8,
                token_probability: 0.9,
              },
            ],
          },
        ],
        acoustic_events: [
          {
            start_sec: 11.0,
            end_sec: 14.0,
            display_name: "Siren",
            peak_score: 0.9,
          },
        ],
      },
      {
        interval_index: 1,
        start_sec: 30.0,
        end_sec: 50.0,
        speech_segments: [
          { start_sec: 42.0, end_sec: 45.0, text: "Outside window" },
        ],
      },
    ],
  };

  const visualEvidence = {
    correlated_moments: [
      {
        moment_id: "mom_nested_1",
        start_sec: 10.0,
        end_sec: 30.0,
        scenario_type: "POLICE_ENCOUNTER",
        overall_confidence: 0.88,
      },
    ],
  };

  const candidates = synthesizeCandidates(
    null,
    detailedEvidence,
    visualEvidence,
    null,
  );
  assert.strictEqual(candidates.length, 1);
  assert.strictEqual(candidates[0].speech_segments.length, 1);
  assert.strictEqual(
    candidates[0].speech_segments[0].text,
    "Warga jangan lari ke tol paleto",
  );
  assert.strictEqual(candidates[0].acoustic_events.length, 1);
  assert.strictEqual(candidates[0].subtitle_cards.length, 1);
  assert.strictEqual(candidates[0].subtitle_cards[0].start_sec, 12.0);
  assert.strictEqual(candidates[0].subtitle_cards[0].end_sec, 15.2); // absorbed-pause cap: last word 14.4+0.8
  assert.strictEqual(candidates[0].has_custom_subtitles, false);
});

test("phase 4c.1: AI card generation uses word-level timing and 3-6 word grouping", () => {
  const segs = [
    {
      start_sec: 5.0,
      end_sec: 14.0,
      text: "satu dua tiga empat lima enam tujuh delapan sembilan",
      words: [
        { word: "satu", start_sec: 5.1, end_sec: 5.5 },
        { word: "dua", start_sec: 5.6, end_sec: 6.0 },
        { word: "tiga", start_sec: 6.1, end_sec: 6.5 },
        { word: "empat", start_sec: 6.6, end_sec: 7.0 },
        { word: "lima", start_sec: 7.5, end_sec: 8.0 },
        { word: "enam", start_sec: 8.1, end_sec: 8.5 },
        { word: "tujuh", start_sec: 8.6, end_sec: 9.0 },
        { word: "delapan", start_sec: 9.1, end_sec: 9.5 },
        { word: "sembilan", start_sec: 9.6, end_sec: 10.2 },
      ],
    },
  ];

  const cards = buildSubtitleCardsFromSpeech(segs);
  // 9 words splits as [4, 5] so every card stays inside 3-6 words.
  assert.strictEqual(cards.length, 2);
  assert.strictEqual(cards[0].id, "sub-1");
  assert.strictEqual(cards[0].source, "ai");
  assert.strictEqual(cards[0].start_sec, 5.1);
  assert.strictEqual(cards[0].end_sec, 7.0);
  assert.strictEqual(cards[0].words.length, 4);
  assert.strictEqual(cards[1].id, "sub-2");
  assert.strictEqual(cards[1].start_sec, 7.5);
  assert.strictEqual(cards[1].end_sec, 10.2);
  assert.strictEqual(cards[1].words.length, 5);
  assert.strictEqual(validateSubtitleCards(cards), true);
});

test("phase 4c.1: deterministic fallback when word-level timing is unavailable", () => {
  const segs = [
    {
      start_sec: 20.0,
      end_sec: 28.0,
      text: "one two three four five six seven eight",
    },
  ];
  const cardsA = buildSubtitleCardsFromSpeech(segs);
  const cardsB = buildSubtitleCardsFromSpeech(segs);

  assert.deepStrictEqual(cardsA, cardsB);
  assert.strictEqual(cardsA.length, 2);
  assert.strictEqual(cardsA[0].start_sec, 20.0);
  assert.strictEqual(cardsA[0].end_sec, 24.0);
  assert.strictEqual(cardsA[0].words, undefined);
  assert.strictEqual(cardsA[1].start_sec, 24.0);
  assert.strictEqual(cardsA[1].end_sec, 28.0);
  assert.strictEqual(validateSubtitleCards(cardsA), true);
});

test("phase 4c.1: manual subtitle card creation on zero-speech candidate", () => {
  const visualEvidence = {
    correlated_moments: [
      {
        moment_id: "mom_silent_action",
        start_sec: 10.0,
        end_sec: 35.0,
        scenario_type: "VEHICLE_PURSUIT",
        overall_confidence: 0.7,
      },
    ],
  };
  const cands = synthesizeCandidates(null, null, visualEvidence, null);
  assert.strictEqual(cands[0].speech_segments.length, 0);
  assert.deepStrictEqual(cands[0].subtitle_cards, []);

  const manual = createManualSubtitleCard(
    { start_sec: 12.5, end_sec: 15.0, text: "KABUR PAK" },
    cands[0].subtitle_cards,
  );
  assert.strictEqual(manual.source, "manual");
  const nextCards = insertSubtitleCardSorted(cands[0].subtitle_cards, manual);
  assert.strictEqual(nextCards.length, 1);
  assert.strictEqual(nextCards[0].text, "KABUR PAK");
  assert.strictEqual(validateSubtitleCards(nextCards), true);
});

test("phase 4c.1: timestamp, duration, overlap, and word-level validation", () => {
  assert.throws(
    () =>
      validateSubtitleCards([
        { id: "s1", start_sec: -1, end_sec: 2, text: "bad", source: "ai" },
      ]),
    /start_sec/,
  );

  assert.throws(
    () =>
      validateSubtitleCards([
        { id: "s1", start_sec: NaN, end_sec: 2, text: "bad", source: "ai" },
      ]),
    /start_sec/,
  );

  assert.throws(
    () =>
      validateSubtitleCards([
        {
          id: "s1",
          start_sec: 5.0,
          end_sec: 5.05,
          text: "short",
          source: "manual",
        },
      ]),
    /Duration too short/,
  );

  assert.throws(
    () =>
      validateSubtitleCards([
        {
          id: "s1",
          start_sec: 5.0,
          end_sec: 7.0,
          text: "   ",
          source: "manual",
        },
      ]),
    /cannot be empty/,
  );

  assert.throws(
    () =>
      validateSubtitleCards([
        {
          id: "s1",
          start_sec: 5.0,
          end_sec: 7.0,
          text: "hi",
          source: "unknown",
        },
      ]),
    /Invalid source/,
  );

  // Overlap detection
  assert.throws(
    () =>
      validateSubtitleCards([
        { id: "s1", start_sec: 1.0, end_sec: 4.0, text: "first", source: "ai" },
        {
          id: "s2",
          start_sec: 3.5,
          end_sec: 6.0,
          text: "second",
          source: "ai",
        },
      ]),
    /Overlapping/,
  );

  // Word-level timing out of card bounds
  assert.throws(
    () =>
      validateSubtitleCards([
        {
          id: "s1",
          start_sec: 2.0,
          end_sec: 4.0,
          text: "word out",
          source: "ai",
          words: [{ word: "word", start_sec: 1.5, end_sec: 2.5 }],
        },
      ]),
    /outside card bounds/,
  );

  // Word-level inverted timing
  assert.throws(
    () =>
      validateSubtitleCards([
        {
          id: "s1",
          start_sec: 2.0,
          end_sec: 4.0,
          text: "word inv",
          source: "ai",
          words: [{ word: "word", start_sec: 3.0, end_sec: 2.5 }],
        },
      ]),
    /must be >= start_sec/,
  );

  // Review state validator catches overlapping subtitle cards
  assert.throws(
    () =>
      validateReviewState({
        version: 1,
        job_id: "job_val_test",
        candidates: {
          c1: {
            status: "APPROVED",
            subtitle_cards: [
              {
                id: "s1",
                start_sec: 1.0,
                end_sec: 3.0,
                text: "A",
                source: "ai",
              },
              {
                id: "s2",
                start_sec: 2.5,
                end_sec: 4.0,
                text: "B",
                source: "ai",
              },
            ],
          },
        },
      }),
    /Overlapping/,
  );
});

test("phase 4c.1: editing utilities, review persistence, explicit empty array, and AI immutability", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p4c1-persist-"));
  const detailedEvidence = {
    schema_kind: "detailed_analysis_evidence",
    intervals: [
      {
        interval_index: 0,
        speech_segments: [
          { start_sec: 10.0, end_sec: 14.0, text: "sultan ketilang di paleto" },
        ],
      },
    ],
  };
  const aiSnapshot = JSON.stringify(detailedEvidence);

  const visualEvidence = {
    correlated_moments: [
      {
        moment_id: "cand_p4c1",
        start_sec: 10.0,
        end_sec: 30.0,
        scenario_type: "POLICE_ENCOUNTER",
        overall_confidence: 0.9,
      },
    ],
  };

  // Initial load without subtitle_cards in reviewState -> AI defaults generated
  const initialCands = synthesizeCandidates(
    null,
    detailedEvidence,
    visualEvidence,
    null,
  );
  assert.strictEqual(initialCands[0].subtitle_cards.length, 1);
  assert.strictEqual(initialCands[0].has_custom_subtitles, false);

  // Edit text, split, merge, then persist to review_state.json
  let edited = updateSubtitleCard(initialCands[0].subtitle_cards, "sub-1", {
    text: "sultan kena tilang di paleto",
  });
  edited = splitSubtitleCard(edited, "sub-1", 12.0);
  assert.strictEqual(edited.length, 2);
  assert.strictEqual(edited[0].id, "sub-1");
  edited = mergeSubtitleCards(edited, "sub-1");
  assert.strictEqual(edited.length, 1);
  assert.strictEqual(edited[0].id, "sub-1");
  assert.strictEqual(edited[0].text, "sultan kena tilang di paleto");

  const reviewStatePath = path.join(tmpDir, "review_state.json");
  const savedReview = {
    version: 1,
    job_id: "job_p4c1",
    candidates: {
      cand_p4c1: {
        status: "APPROVED",
        trim_start_sec: 10.0,
        trim_end_sec: 25.0,
        subtitle_cards: edited,
      },
    },
  };
  assert.strictEqual(validateReviewState(savedReview), true);
  fs.writeFileSync(
    reviewStatePath,
    JSON.stringify(savedReview, null, 2),
    "utf8",
  );

  // Reload and verify edits survive even when re-synthesized against AI evidence
  const reloadedReview = JSON.parse(fs.readFileSync(reviewStatePath, "utf8"));
  const reloadedCands = synthesizeCandidates(
    null,
    detailedEvidence,
    visualEvidence,
    reloadedReview,
  );
  assert.strictEqual(reloadedCands[0].has_custom_subtitles, true);
  assert.strictEqual(
    reloadedCands[0].subtitle_cards[0].text,
    "sultan kena tilang di paleto",
  );
  assert.strictEqual(
    reloadedCands[0].speech_segments[0].text,
    "sultan ketilang di paleto",
  );
  assert.strictEqual(JSON.stringify(detailedEvidence), aiSnapshot);

  // Explicit empty array survives reload and prevents AI regeneration
  const clearedCards = deleteSubtitleCard(
    reloadedCands[0].subtitle_cards,
    "sub-1",
  );
  assert.deepStrictEqual(clearedCards, []);
  const clearedReview = {
    version: 1,
    job_id: "job_p4c1",
    candidates: {
      cand_p4c1: {
        status: "APPROVED",
        trim_start_sec: 10.0,
        trim_end_sec: 25.0,
        subtitle_cards: clearedCards,
      },
    },
  };
  assert.strictEqual(validateReviewState(clearedReview), true);
  const afterClearCands = synthesizeCandidates(
    null,
    detailedEvidence,
    visualEvidence,
    clearedReview,
  );
  assert.strictEqual(afterClearCands[0].has_custom_subtitles, true);
  assert.deepStrictEqual(afterClearCands[0].subtitle_cards, []);

  fs.rmSync(tmpDir, { recursive: true });
});

test("phase 4c.1: trim intersection, VOD-to-clip conversion, 60fps frames, and handoff validation", () => {
  const vodCards = [
    {
      id: "c_before",
      start_sec: 2.0,
      end_sec: 8.0,
      text: "before trim",
      source: "ai",
    },
    {
      id: "c_edge_tiny",
      start_sec: 9.0,
      end_sec: 10.02,
      text: "negligible edge",
      source: "ai",
    },
    {
      id: "c_left_partial",
      start_sec: 9.5,
      end_sec: 12.0,
      text: "halo masuk bro",
      source: "manual",
      words: [
        { word: "halo", start_sec: 9.5, end_sec: 9.9 },
        { word: "masuk", start_sec: 9.9, end_sec: 10.5 },
        { word: "bro", start_sec: 11.0, end_sec: 11.8 },
      ],
    },
    {
      id: "c_inside",
      start_sec: 12.5,
      end_sec: 15.0,
      text: "gaspoll terus",
      source: "ai",
    },
    {
      id: "c_right_partial",
      start_sec: 19.0,
      end_sec: 23.0,
      text: "henti dulu",
      source: "manual",
    },
    {
      id: "c_after",
      start_sec: 25.0,
      end_sec: 28.0,
      text: "after trim",
      source: "ai",
    },
  ];

  // Trim interval [10.0, 20.0] -> duration 10.0s (600 frames)
  const projected = projectSubtitleCardsForHandoff(vodCards, 10.0, 20.0, 60);
  assert.strictEqual(projected.length, 3);

  assert.strictEqual(projected[0].id, "c_left_partial");
  assert.strictEqual(projected[0].vod_start_sec, 10.0);
  assert.strictEqual(projected[0].vod_end_sec, 12.0);
  assert.strictEqual(projected[0].start_sec, 0.0);
  assert.strictEqual(projected[0].end_sec, 2.0);
  assert.strictEqual(projected[0].startFrame, 0);
  assert.strictEqual(projected[0].endFrame, 120);
  assert.strictEqual(projected[0].text, "HALO MASUK BRO");
  assert.strictEqual(projected[0].words.length, 2);
  assert.strictEqual(projected[0].words[0].word, "MASUK");
  assert.strictEqual(projected[0].words[0].vod_start_sec, 10.0);
  assert.strictEqual(projected[0].words[0].vod_end_sec, 10.5);
  assert.strictEqual(projected[0].words[0].start_sec, 0.0);
  assert.strictEqual(projected[0].words[0].end_sec, 0.5);
  assert.strictEqual(projected[0].words[0].startFrame, 0);
  assert.strictEqual(projected[0].words[0].endFrame, 30);
  assert.strictEqual(projected[0].words[1].word, "BRO");
  assert.strictEqual(projected[0].words[1].vod_start_sec, 11.0);
  assert.strictEqual(projected[0].words[1].startFrame, 60);
  assert.strictEqual(projected[0].words[1].endFrame, 108);

  assert.strictEqual(projected[1].id, "c_inside");
  // AI card carries the +0.15s Whisper bias correction into handoff.
  assert.strictEqual(projected[1].start_sec, 2.65);
  assert.strictEqual(projected[1].end_sec, 5.15);
  assert.strictEqual(projected[1].startFrame, 159);
  assert.strictEqual(projected[1].endFrame, 309);
  assert.strictEqual(projected[1].text, "GASPOLL TERUS");

  assert.strictEqual(projected[2].id, "c_right_partial");
  assert.strictEqual(projected[2].vod_start_sec, 19.0);
  assert.strictEqual(projected[2].vod_end_sec, 20.0);
  assert.strictEqual(projected[2].start_sec, 9.0);
  assert.strictEqual(projected[2].end_sec, 10.0);
  assert.strictEqual(projected[2].startFrame, 540);
  assert.strictEqual(projected[2].endFrame, 600);
  assert.strictEqual(projected[2].text, "HENTI DULU");

  const handoffPayload = {
    job_id: "job_handoff_p4c1",
    vod_id: "vod_1",
    source_path: "D:/media/vod.mp4",
    source_duration_sec: 40.0,
    approved_candidates: [
      {
        candidate_id: "cand_1",
        trim_start_sec: 10.0,
        trim_end_sec: 20.0,
        crop_9_16: {
          x_offset_pct: 0.5,
          top_band_px: 460,
          center_band_px: 1000,
          bottom_band_px: 460,
        },
        subtitle_cards: projected,
      },
    ],
  };
  assert.strictEqual(
    validateHandoffContract(handoffPayload, { duration: 40.0 }),
    true,
  );

  // Explicit empty subtitle_cards array passes handoff contract validation
  handoffPayload.approved_candidates[0].subtitle_cards = [];
  assert.strictEqual(
    validateHandoffContract(handoffPayload, { duration: 40.0 }),
    true,
  );
});

// ---- Phase 4C.2: Interactive Subtitle Editor UI, Word-Level Sync & Lifecycle Safety Tests ----

const {
  resetSubtitleCardToAi,
  findActiveSubtitleSync,
  nudgeSubtitleCardTiming,
  resolveSplitTargetSec,
  suggestManualCardBounds,
  getSubtitleCardWarnings,
} = require(path.join(__dirname, "../../src/app/utils/subtitleUtils"));

const {
  buildReviewStatePayload,
  createReviewPersistenceController,
  mergeLoadedCandidatesWithLocalEdits,
} = require(path.join(__dirname, "../../src/app/utils/reviewPersistence"));

function loadJsxComponentForTest(relPath) {
  const absPath = path.resolve(__dirname, relPath);
  const Module = require("module");
  const babel = require("@babel/core");
  const mod = new Module(absPath, module);
  mod.filename = absPath;
  mod.paths = Module._nodeModulePaths(path.dirname(absPath));
  const src = fs.readFileSync(absPath, "utf8");
  const compiled = babel.transformSync(src, {
    filename: absPath,
    presets: [
      ["@babel/preset-env", { modules: "commonjs" }],
      ["@babel/preset-react", { runtime: "automatic" }],
    ],
  });
  const localRequire = (reqPath) => {
    if (/\.(ttf|woff2?|otf)$/i.test(reqPath)) {
      return `assets/fonts/${path.basename(reqPath)}`;
    }
    if (reqPath.startsWith(".")) {
      const candidate = path.resolve(path.dirname(absPath), reqPath);
      if (fs.existsSync(candidate + ".jsx")) {
        return loadJsxComponentForTest(
          path.relative(__dirname, candidate + ".jsx"),
        );
      }
      return require(candidate);
    }
    return require(reqPath);
  };
  const fn = new Function(
    "exports",
    "require",
    "module",
    "__filename",
    "__dirname",
    compiled.code,
  );
  fn(mod.exports, localRequire, mod, absPath, path.dirname(absPath));
  return mod.exports.default || mod.exports;
}

const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

test("phase 4c.2: inline text editing commits changes and drops stale word timings", () => {
  const initial = [
    {
      id: "sub-1",
      start_sec: 10.0,
      end_sec: 13.0,
      text: "warga stop sini",
      source: "ai",
      words: [
        { word: "warga", start_sec: 10.0, end_sec: 10.8 },
        { word: "stop", start_sec: 11.0, end_sec: 11.8 },
        { word: "sini", start_sec: 12.0, end_sec: 12.9 },
      ],
    },
  ];
  const edited = updateSubtitleCard(initial, "sub-1", {
    text: "warga berhenti sekarang",
  });
  assert.strictEqual(edited[0].text, "warga berhenti sekarang");
  assert.strictEqual(edited[0].words, undefined);
  assert.throws(
    () => updateSubtitleCard(initial, "sub-1", { text: "   " }),
    /cannot be empty/,
  );
});

test("phase 4c.2: adding manual cards sorts chronologically and enforces non-overlap validation", () => {
  const base = [
    {
      id: "sub-1",
      start_sec: 10.0,
      end_sec: 12.0,
      text: "kartu satu",
      source: "ai",
    },
    {
      id: "sub-2",
      start_sec: 16.0,
      end_sec: 18.0,
      text: "kartu dua",
      source: "ai",
    },
  ];
  const middle = createManualSubtitleCard(
    { start_sec: 13.0, end_sec: 15.0, text: "sisipan manual" },
    base,
  );
  const sorted = insertSubtitleCardSorted(base, middle);
  assert.deepStrictEqual(
    sorted.map((c) => c.id),
    ["sub-1", "sub-manual-1", "sub-2"],
  );
  assert.strictEqual(sorted[1].source, "manual");

  const badOverlap = createManualSubtitleCard(
    { start_sec: 11.5, end_sec: 14.0, text: "tabrakan" },
    base,
  );
  assert.throws(
    () => insertSubtitleCardSorted(base, badOverlap),
    /Overlapping/,
  );
});

test("phase 4c.2: deleting cards removes target and preserves explicit empty array", () => {
  const cards = [
    { id: "sub-1", start_sec: 5.0, end_sec: 7.0, text: "satu", source: "ai" },
    { id: "sub-2", start_sec: 8.0, end_sec: 10.0, text: "dua", source: "ai" },
  ];
  const afterFirst = deleteSubtitleCard(cards, "sub-1");
  assert.strictEqual(afterFirst.length, 1);
  assert.strictEqual(afterFirst[0].id, "sub-2");

  const afterAll = deleteSubtitleCard(afterFirst, "sub-2");
  assert.deepStrictEqual(afterAll, []);
  assert.throws(() => deleteSubtitleCard(afterAll, "missing"), /not found/);
});

test("phase 4c.2: splitting cards at midpoint and playhead distributes text and words cleanly", () => {
  const cards = [
    {
      id: "sub-1",
      start_sec: 10.0,
      end_sec: 14.0,
      text: "satu dua tiga empat",
      source: "ai",
      words: [
        { word: "satu", start_sec: 10.0, end_sec: 10.8 },
        { word: "dua", start_sec: 10.9, end_sec: 11.7 },
        { word: "tiga", start_sec: 12.1, end_sec: 12.9 },
        { word: "empat", start_sec: 13.0, end_sec: 13.9 },
      ],
    },
  ];
  const splitPlay = splitSubtitleCard(cards, "sub-1", 12.0);
  assert.strictEqual(splitPlay.length, 2);
  assert.strictEqual(splitPlay[0].text, "satu dua");
  assert.strictEqual(splitPlay[0].end_sec, 12.0);
  assert.strictEqual(splitPlay[0].words.length, 2);
  assert.strictEqual(splitPlay[1].text, "tiga empat");
  assert.strictEqual(splitPlay[1].start_sec, 12.0);
  assert.strictEqual(splitPlay[1].words.length, 2);

  // Single-word card rejects splitting cleanly
  assert.throws(
    () =>
      splitSubtitleCard(
        [
          {
            id: "s1",
            start_sec: 1.0,
            end_sec: 3.0,
            text: "GASPOLL",
            source: "manual",
          },
        ],
        "s1",
        2.0,
      ),
    /at least 2 words/,
  );
});

test("phase 4c.2: merging cards combines text, preserves bounds, and concats word timings", () => {
  const cards = [
    {
      id: "sub-1",
      start_sec: 10.0,
      end_sec: 12.0,
      text: "ayo jalan",
      source: "ai",
      words: [
        { word: "ayo", start_sec: 10.0, end_sec: 10.8 },
        { word: "jalan", start_sec: 10.9, end_sec: 11.8 },
      ],
    },
    {
      id: "sub-2",
      start_sec: 12.2,
      end_sec: 14.0,
      text: "ke kota",
      source: "manual",
      words: [
        { word: "ke", start_sec: 12.2, end_sec: 12.8 },
        { word: "kota", start_sec: 12.9, end_sec: 13.9 },
      ],
    },
  ];
  const merged = mergeSubtitleCards(cards, "sub-1");
  assert.strictEqual(merged.length, 1);
  assert.strictEqual(merged[0].start_sec, 10.0);
  assert.strictEqual(merged[0].end_sec, 14.0);
  assert.strictEqual(merged[0].text, "ayo jalan ke kota");
  assert.strictEqual(merged[0].source, "manual");
  assert.strictEqual(merged[0].words.length, 4);
  assert.throws(
    () => mergeSubtitleCards(merged, "sub-1"),
    /missing following card/,
  );
});

test("phase 4c.2: resetting AI-derived cards restores original AI timing, text, and words", () => {
  const speechSegments = [
    {
      start_sec: 10.0,
      end_sec: 14.0,
      text: "polisi datang cepat",
      words: [
        { word: "polisi", start_sec: 10.2, end_sec: 11.0 },
        { word: "datang", start_sec: 11.2, end_sec: 12.0 },
        { word: "cepat", start_sec: 12.2, end_sec: 13.5 },
      ],
    },
  ];
  const aiCards = buildSubtitleCardsFromSpeech(speechSegments);
  let edited = updateSubtitleCard(aiCards, "sub-1", {
    text: "edited manual text",
    start_sec: 10.5,
    end_sec: 13.0,
  });
  assert.strictEqual(edited[0].words, undefined);

  const restored = resetSubtitleCardToAi(edited, "sub-1", speechSegments);
  assert.strictEqual(restored[0].text, "polisi datang cepat");
  assert.strictEqual(restored[0].start_sec, 10.2);
  assert.strictEqual(restored[0].end_sec, 13.0); // absorbed-pause cap: 12.2+0.8
  assert.strictEqual(restored[0].words.length, 3);

  const withManual = insertSubtitleCardSorted(
    restored,
    createManualSubtitleCard(
      { start_sec: 14.0, end_sec: 16.0, text: "tambahan" },
      restored,
    ),
  );
  assert.throws(
    () => resetSubtitleCardToAi(withManual, "sub-manual-1", speechSegments),
    /Original AI content unavailable/,
  );
});

test("phase 4c.2: start/end timing edits and 0.1s increments enforce valid bounds", () => {
  const cards = [
    {
      id: "sub-1",
      start_sec: 10.0,
      end_sec: 12.0,
      text: "cek waktu",
      source: "ai",
      words: [
        { word: "cek", start_sec: 10.1, end_sec: 10.8 },
        { word: "waktu", start_sec: 11.0, end_sec: 11.9 },
      ],
    },
    {
      id: "sub-2",
      start_sec: 12.1,
      end_sec: 14.0,
      text: "berikut",
      source: "ai",
    },
  ];

  // Widening start by -0.1s preserves valid word timings
  const widened = nudgeSubtitleCardTiming(cards, "sub-1", "start_sec", -0.1);
  assert.strictEqual(widened[0].start_sec, 9.9);
  assert.strictEqual(widened[0].words.length, 2);

  // Pushing end into adjacent card (+0.2s -> 12.2s > 12.1s) rejects overlap cleanly
  assert.throws(
    () => nudgeSubtitleCardTiming(widened, "sub-1", "end_sec", 0.2),
    /Overlapping/,
  );

  // Shrinking below minimum 0.1s card duration fails validation
  assert.throws(
    () => updateSubtitleCard(cards, "sub-1", { end_sec: 10.05 }),
    /Duration too short/,
  );

  // Warning detection flags long lines and out-of-trim cards
  const warnLong = getSubtitleCardWarnings(
    {
      id: "w1",
      start_sec: 35.0,
      end_sec: 37.0,
      text: "teks sangat panjang sekali melebihi batas karakter ideal",
      source: "manual",
    },
    10.0,
    25.0,
  );
  assert.ok(warnLong.some((w) => w.code === "OUTSIDE_TRIM"));
  assert.ok(warnLong.some((w) => w.code === "LINE_TOO_LONG"));
});

test("phase 4c.2: playhead-based split and manual bound suggestion respect card and gap limits", () => {
  const cards = [
    {
      id: "sub-1",
      start_sec: 10.0,
      end_sec: 14.0,
      text: "kiri kanan",
      source: "ai",
    },
    {
      id: "sub-2",
      start_sec: 17.0,
      end_sec: 19.0,
      text: "lanjut bro",
      source: "ai",
    },
  ];

  // Playhead inside split bounds -> split uses exact playhead
  const inside = resolveSplitTargetSec(cards[0], 11.35);
  assert.strictEqual(inside.canSplit, true);
  assert.strictEqual(inside.usesPlayhead, true);
  assert.strictEqual(inside.targetSec, 11.35);

  // Playhead outside card -> falls back to midpoint
  const outside = resolveSplitTargetSec(cards[0], 20.0);
  assert.strictEqual(outside.canSplit, true);
  assert.strictEqual(outside.usesPlayhead, false);
  assert.strictEqual(outside.targetSec, 12.0);

  // Manual slot suggestion picks non-overlapping gap at playhead 14.5
  const suggested = suggestManualCardBounds(cards, 14.5, 10.0, 25.0, 60.0);
  assert.strictEqual(suggested.start_sec, 14.5);
  assert.strictEqual(suggested.end_sec, 16.5);
  const manual = createManualSubtitleCard(
    { ...suggested, text: "jeda aman" },
    cards,
  );
  const inserted = insertSubtitleCardSorted(cards, manual);
  assert.strictEqual(inserted.length, 3);
});

test("phase 4c.2: active-card playback synchronization matches half-open bounds cleanly", () => {
  const cards = [
    { id: "sub-1", start_sec: 10.0, end_sec: 12.0, text: "satu", source: "ai" },
    { id: "sub-2", start_sec: 12.0, end_sec: 15.0, text: "dua", source: "ai" },
  ];

  assert.deepStrictEqual(findActiveSubtitleSync(cards, 9.5), {
    activeCardId: null,
    activeCardIndex: -1,
    activeWordIndex: -1,
  });
  assert.strictEqual(findActiveSubtitleSync(cards, 10.0).activeCardId, "sub-1");
  assert.strictEqual(
    findActiveSubtitleSync(cards, 11.99).activeCardId,
    "sub-1",
  );
  // At exact boundary 12.0s, half-open [10,12) hands off cleanly to sub-2 without double activation
  assert.strictEqual(findActiveSubtitleSync(cards, 12.0).activeCardId, "sub-2");
  assert.strictEqual(findActiveSubtitleSync(cards, 15.0).activeCardId, null);
});

test("phase 4c.2: active-word synchronization and SubtitleEditorPanel highlight rendering", () => {
  const cards = [
    {
      id: "sub-1",
      start_sec: 10.0,
      end_sec: 13.0,
      text: "gas pol terus",
      source: "ai",
      words: [
        { word: "gas", start_sec: 10.0, end_sec: 10.8 },
        { word: "pol", start_sec: 11.0, end_sec: 11.8 },
        { word: "terus", start_sec: 12.0, end_sec: 12.9 },
      ],
    },
  ];
  const syncWord1 = findActiveSubtitleSync(cards, 11.25);
  assert.strictEqual(syncWord1.activeCardId, "sub-1");
  assert.strictEqual(syncWord1.activeWordIndex, 1);

  const SubtitleEditorPanel = loadJsxComponentForTest(
    "../../src/app/components/review/SubtitleEditorPanel.jsx",
  );
  const html = renderToStaticMarkup(
    React.createElement(SubtitleEditorPanel, {
      candidate: {
        id: "cand-sync",
        trim_start_sec: 8.0,
        trim_end_sec: 16.0,
        speech_segments: [
          {
            start_sec: 10.0,
            end_sec: 13.0,
            text: "gas pol terus",
            words: cards[0].words,
          },
        ],
        subtitle_cards: cards,
        has_custom_subtitles: false,
      },
      currentPlaySec: 11.25,
      onSeek: () => {},
      onUpdateSubtitleCards: () => {},
    }),
  );
  assert.ok(html.includes("PLAYING"));
  assert.ok(html.includes("Seek to word pol at 11.00 seconds"));
  assert.ok(html.includes("text-decoration:underline"));

  // EvidenceInspector includes Subtitles tab alongside immutable Dialogue tab
  const EvidenceInspector = loadJsxComponentForTest(
    "../../src/app/components/review/EvidenceInspector.jsx",
  );
  const inspectorHtml = renderToStaticMarkup(
    React.createElement(EvidenceInspector, {
      candidate: {
        id: "cand-sync",
        scenario: "VEHICLE_PURSUIT",
        concordance: "CONCORDANT",
        trim_start_sec: 8.0,
        trim_end_sec: 16.0,
        speech_segments: [
          { start_sec: 10.0, end_sec: 13.0, text: "gas pol terus" },
        ],
        acoustic_events: [],
        subtitle_cards: cards,
      },
      currentPlaySec: 11.25,
      onSeek: () => {},
      onUpdateNotes: () => {},
      onUpdateSubtitleCards: () => {},
    }),
  );
  assert.ok(inspectorHtml.includes("Subtitles (1)"));
  assert.ok(inspectorHtml.includes("Dialogue (1)"));
});

test("phase 4c.2: click-to-seek renders card/word seek triggers and monotonic repeated seeks", () => {
  const seekLog = [];
  let seq = 0;
  function emitSeek(sec) {
    seq += 1;
    seekLog.push({ sec, seq });
  }
  emitSeek(12.0);
  emitSeek(12.0);
  assert.strictEqual(seekLog.length, 2);
  assert.notStrictEqual(seekLog[0].seq, seekLog[1].seq);

  const SubtitleEditorPanel = loadJsxComponentForTest(
    "../../src/app/components/review/SubtitleEditorPanel.jsx",
  );
  const html = renderToStaticMarkup(
    React.createElement(SubtitleEditorPanel, {
      candidate: {
        id: "cand-seek",
        trim_start_sec: 10.0,
        trim_end_sec: 20.0,
        speech_segments: [],
        subtitle_cards: [
          {
            id: "sub-1",
            start_sec: 12.0,
            end_sec: 14.5,
            text: "belok kiri",
            source: "ai",
            words: [
              { word: "belok", start_sec: 12.0, end_sec: 13.0 },
              { word: "kiri", start_sec: 13.1, end_sec: 14.4 },
            ],
          },
        ],
      },
      currentPlaySec: 12.2,
      onSeek: emitSeek,
      onUpdateSubtitleCards: () => {},
    }),
  );
  assert.ok(
    html.includes('aria-label="Seek to subtitle card 1 at 12.00 seconds"'),
  );
  assert.ok(html.includes('aria-label="Seek to word kiri at 13.10 seconds"'));
});

test("phase 4c.2: behavior without word-level timing retains card sync without inventing words", () => {
  const segOnlyCard = [
    {
      id: "sub-1",
      start_sec: 20.0,
      end_sec: 24.0,
      text: "kalimat tanpa kata",
      source: "ai",
    },
  ];
  const sync = findActiveSubtitleSync(segOnlyCard, 21.5);
  assert.strictEqual(sync.activeCardId, "sub-1");
  assert.strictEqual(sync.activeWordIndex, -1);
  assert.strictEqual(segOnlyCard[0].words, undefined);

  const SubtitleEditorPanel = loadJsxComponentForTest(
    "../../src/app/components/review/SubtitleEditorPanel.jsx",
  );
  const html = renderToStaticMarkup(
    React.createElement(SubtitleEditorPanel, {
      candidate: {
        id: "cand-no-words",
        trim_start_sec: 18.0,
        trim_end_sec: 26.0,
        speech_segments: [
          { start_sec: 20.0, end_sec: 24.0, text: "kalimat tanpa kata" },
        ],
        subtitle_cards: segOnlyCard,
      },
      currentPlaySec: 21.5,
      onSeek: () => {},
      onUpdateSubtitleCards: () => {},
    }),
  );
  assert.ok(html.includes("PLAYING"));
  assert.ok(html.includes("Card sync only (no word timestamps)"));
  assert.ok(!html.includes('aria-label="Word timestamps"'));
});

test("phase 4c.2: zero-speech manual editing empty state, full CRUD, and handoff export", () => {
  const visual = {
    correlated_moments: [
      {
        moment_id: "cand_zero",
        start_sec: 10.0,
        end_sec: 30.0,
        scenario_type: "VEHICLE_PURSUIT",
        overall_confidence: 0.75,
      },
    ],
  };
  const cands = synthesizeCandidates(null, null, visual, null);
  assert.strictEqual(cands[0].speech_segments.length, 0);
  assert.deepStrictEqual(cands[0].subtitle_cards, []);

  const SubtitleEditorPanel = loadJsxComponentForTest(
    "../../src/app/components/review/SubtitleEditorPanel.jsx",
  );
  const emptyHtml = renderToStaticMarkup(
    React.createElement(SubtitleEditorPanel, {
      candidate: cands[0],
      currentPlaySec: 12.0,
      onSeek: () => {},
      onUpdateSubtitleCards: () => {},
    }),
  );
  assert.ok(emptyHtml.includes("Zero-speech clip: no detected speech."));
  assert.ok(emptyHtml.includes("Add Manual Subtitle"));

  // Full manual edit cycle: create -> edit -> split -> merge -> delete -> export
  let cards = insertSubtitleCardSorted(
    [],
    createManualSubtitleCard(
      { start_sec: 12.0, end_sec: 16.0, text: "sirine keras banget" },
      [],
    ),
  );
  cards = updateSubtitleCard(cards, cards[0].id, { text: "kejar terus pak" });
  cards = splitSubtitleCard(cards, cards[0].id, 14.0);
  assert.strictEqual(cards.length, 2);
  cards = mergeSubtitleCards(cards, cards[0].id);
  assert.strictEqual(cards.length, 1);

  const projected = projectSubtitleCardsForHandoff(cards, 10.0, 25.0, 60);
  assert.strictEqual(projected.length, 1);
  assert.strictEqual(projected[0].source, "manual");
  assert.strictEqual(projected[0].text, "KEJAR TERUS PAK");
  assert.strictEqual(projected[0].startFrame, 120);
  assert.strictEqual(projected[0].endFrame, 360);

  const deletedAll = deleteSubtitleCard(cards, cards[0].id);
  assert.deepStrictEqual(deletedAll, []);
});

test("phase 4c.2: review-state persistence, validation, and full reload roundtrip", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p4c2-roundtrip-"));
  const reviewPath = path.join(tmpDir, "review_state.json");

  const persistence = createReviewPersistenceController({
    saveFn: async (jobId, payload) => {
      validateReviewState(payload);
      fs.writeFileSync(reviewPath, JSON.stringify(payload, null, 2), "utf8");
    },
  });

  const detailed = {
    intervals: [
      {
        interval_index: 0,
        speech_segments: [
          { start_sec: 5.0, end_sec: 9.0, text: "awal mula cerita" },
        ],
      },
    ],
  };
  const visual = {
    correlated_moments: [
      {
        moment_id: "c_rt",
        start_sec: 5.0,
        end_sec: 20.0,
        scenario_type: "COMBAT",
        overall_confidence: 0.85,
      },
    ],
  };

  const cands = synthesizeCandidates(null, detailed, visual, null);
  cands[0].subtitle_cards = updateSubtitleCard(
    cands[0].subtitle_cards,
    "sub-1",
    { text: "teks editor final" },
  );
  cands[0].has_custom_subtitles = true;

  await persistence.scheduleSave("job_rt", cands, "sub-1");
  await persistence.flush("job_rt");

  const diskReview = JSON.parse(fs.readFileSync(reviewPath, "utf8"));
  const reloaded = synthesizeCandidates(null, detailed, visual, diskReview);
  assert.strictEqual(reloaded[0].has_custom_subtitles, true);
  assert.strictEqual(reloaded[0].subtitle_cards[0].text, "teks editor final");

  fs.rmSync(tmpDir, { recursive: true });
});

test("phase 4c.2: explicit empty subtitle_cards array survives persistence and export", async () => {
  const detailed = {
    speech_segments: [
      { start_sec: 10.0, end_sec: 14.0, text: "jangan munculkan lagi" },
    ],
  };
  const visual = {
    correlated_moments: [
      {
        moment_id: "c_empty",
        start_sec: 10.0,
        end_sec: 20.0,
        scenario_type: "CONFRONTATION",
        overall_confidence: 0.9,
      },
    ],
  };
  const cands = synthesizeCandidates(null, detailed, visual, null);
  cands[0].status = "APPROVED";
  cands[0].subtitle_cards = deleteSubtitleCard(
    cands[0].subtitle_cards,
    "sub-1",
  );
  cands[0].has_custom_subtitles = true;

  const payload = buildReviewStatePayload("job_empty_p4c2", cands);
  assert.strictEqual(validateReviewState(payload), true);
  assert.deepStrictEqual(payload.candidates.c_empty.subtitle_cards, []);

  const reloaded = synthesizeCandidates(null, detailed, visual, payload);
  assert.strictEqual(reloaded[0].has_custom_subtitles, true);
  assert.deepStrictEqual(reloaded[0].subtitle_cards, []);

  const projected = projectSubtitleCardsForHandoff(
    reloaded[0].subtitle_cards,
    10.0,
    20.0,
    60,
  );
  assert.deepStrictEqual(projected, []);
});

test("phase 4c.2: stale async save isolation, candidate switch, and analysis event protection", async () => {
  const savedWrites = [];
  let releaseFirstWrite;
  let callNum = 0;

  const persistence = createReviewPersistenceController({
    saveFn: async (jobId, payload) => {
      callNum += 1;
      const myCall = callNum;
      if (myCall === 1) {
        await new Promise((resolve) => {
          releaseFirstWrite = resolve;
        });
      }
      savedWrites.push(payload.candidates.cand_1.subtitle_cards[0].text);
    },
  });

  const makeCands = (text) => [
    {
      id: "cand_1",
      status: "APPROVED",
      trim_start_sec: 10.0,
      trim_end_sec: 20.0,
      crop_offset_x: 0.5,
      notes: "",
      has_custom_subtitles: true,
      subtitle_cards: [
        { id: "sub-1", start_sec: 11.0, end_sec: 13.0, text, source: "manual" },
      ],
    },
  ];

  // Trigger write 1 (blocks on slow I/O), then rapid edits 2 and 3 while write 1 is in flight
  const p1 = persistence.scheduleSave(
    "job_race",
    makeCands("edit_1_stale"),
    "cand_1",
  );
  const p2 = persistence.scheduleSave(
    "job_race",
    makeCands("edit_2_skipped"),
    "cand_1",
  );
  const p3 = persistence.scheduleSave(
    "job_race",
    makeCands("edit_3_newest"),
    "cand_1",
  );

  // While write 1 hasn't settled, merging against stale background analysis load protects cand_1's edit_3_newest
  const revSnapshot = 0;
  const dirtyIds = persistence.getDirtyCandidateIds("job_race", revSnapshot);
  assert.strictEqual(dirtyIds.has("cand_1"), true);

  const staleLoadedFromAnalysis = makeCands("stale_disk_or_ai");
  const protectedMerge = mergeLoadedCandidatesWithLocalEdits(
    staleLoadedFromAnalysis,
    makeCands("edit_3_newest"),
    dirtyIds,
  );
  assert.strictEqual(protectedMerge[0].subtitle_cards[0].text, "edit_3_newest");

  releaseFirstWrite();
  await Promise.all([p1, p2, p3]);
  await persistence.flush("job_race");

  // Single-flight coalesced edit_2_skipped and wrote edit_3_newest last
  assert.deepStrictEqual(savedWrites, ["edit_1_stale", "edit_3_newest"]);
});

test("phase 4c.2: pending-save flushing before export guarantees latest subtitle cards in handoff", async () => {
  const persistedOnDisk = new Map();
  const persistence = createReviewPersistenceController({
    saveFn: async (jobId, payload) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      persistedOnDisk.set(jobId, JSON.parse(JSON.stringify(payload)));
    },
  });

  const cands = [
    {
      id: "cand_exp",
      status: "APPROVED",
      trim_start_sec: 10.0,
      trim_end_sec: 20.0,
      crop_offset_x: 0.5,
      notes: "",
      has_custom_subtitles: true,
      subtitle_cards: [
        {
          id: "sub-1",
          start_sec: 12.0,
          end_sec: 15.0,
          text: "sebelum export",
          source: "manual",
        },
      ],
    },
  ];

  // Queue delayed save right before flushing for export
  const pendingPromise = persistence.scheduleSave("job_exp", cands, "cand_exp");
  assert.strictEqual(persistedOnDisk.has("job_exp"), false);

  await persistence.flush("job_exp");
  await pendingPromise;
  assert.strictEqual(
    persistedOnDisk.get("job_exp").candidates.cand_exp.subtitle_cards[0].text,
    "sebelum export",
  );

  const handoffCards = projectSubtitleCardsForHandoff(
    cands[0].subtitle_cards,
    10.0,
    20.0,
    60,
  );
  const handoff = {
    job_id: "job_exp",
    vod_id: "vod_exp",
    source_path: "D:/media/vod_exp.mp4",
    source_duration_sec: 40.0,
    approved_candidates: [
      {
        candidate_id: "cand_exp",
        trim_start_sec: 10.0,
        trim_end_sec: 20.0,
        crop_9_16: {
          x_offset_pct: 0.5,
          top_band_px: 460,
          center_band_px: 1000,
          bottom_band_px: 460,
        },
        subtitle_cards: handoffCards,
      },
    ],
  };
  assert.strictEqual(
    validateHandoffContract(handoff, { duration: 40.0 }),
    true,
  );
  assert.strictEqual(
    handoff.approved_candidates[0].subtitle_cards[0].text,
    "SEBELUM EXPORT",
  );
});

test("phase 4c.2: full editing session preserves AI detailed_evidence and speech_segments immutability", () => {
  const detailedEvidence = {
    schema_kind: "detailed_analysis_evidence",
    intervals: [
      {
        interval_index: 0,
        speech_segments: [
          {
            start_sec: 10.0,
            end_sec: 15.0,
            text: "original ai dialogue satu dua",
            words: [
              { word: "original", start_sec: 10.0, end_sec: 11.0 },
              { word: "ai", start_sec: 11.1, end_sec: 12.0 },
              { word: "dialogue", start_sec: 12.1, end_sec: 13.0 },
              { word: "satu", start_sec: 13.1, end_sec: 14.0 },
              { word: "dua", start_sec: 14.1, end_sec: 14.9 },
            ],
          },
        ],
      },
    ],
  };
  const visualEvidence = {
    correlated_moments: [
      {
        moment_id: "cand_imm",
        start_sec: 10.0,
        end_sec: 25.0,
        scenario_type: "POLICE_ENCOUNTER",
        overall_confidence: 0.92,
      },
    ],
  };
  const evidenceSnapshot = JSON.stringify(detailedEvidence);
  const cands = synthesizeCandidates(
    null,
    detailedEvidence,
    visualEvidence,
    null,
  );
  const segSnapshot = JSON.stringify(cands[0].speech_segments);

  let cards = updateSubtitleCard(cands[0].subtitle_cards, "sub-1", {
    text: "user rewritten line",
  });
  cards = nudgeSubtitleCardTiming(cards, "sub-1", "end_sec", 0.1);
  cards = insertSubtitleCardSorted(
    cards,
    createManualSubtitleCard(
      { start_sec: 16.0, end_sec: 18.0, text: "extra note" },
      cards,
    ),
  );
  cards = mergeSubtitleCards(cards, "sub-1");
  // Pause-aware grouping may make the first cards narrower than the old
  // fixed-count grouping; split the merged card at its actual midpoint.
  cards = splitSubtitleCard(
    cards,
    "sub-1",
    (cards[0].start_sec + cards[0].end_sec) / 2,
  );
  cards = deleteSubtitleCard(cards, cards[1].id);
  projectSubtitleCardsForHandoff(cards, 10.0, 25.0, 60);

  assert.strictEqual(JSON.stringify(detailedEvidence), evidenceSnapshot);
  assert.strictEqual(JSON.stringify(cands[0].speech_segments), segSnapshot);
});

test("phase 4c.2 regression: HighlightReviewWorkspace mounts cleanly inside MemoryRouter context", () => {
  const { MemoryRouter, Routes, Route } = require("react-router-dom");
  const HighlightReviewWorkspace = loadJsxComponentForTest(
    "../../src/app/views/HighlightReviewWorkspace.jsx",
  );

  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/review?vodId=vod_smoke_reg&jobId=job_smoke_reg"] },
      React.createElement(
        Routes,
        null,
        React.createElement(Route, {
          path: "/review",
          element: React.createElement(HighlightReviewWorkspace),
        }),
      ),
    ),
  );

  assert.ok(html.includes("Highlight Review Workspace"));
  assert.ok(html.includes("Candidate Moments"));
  assert.ok(
    html.includes(
      "Select a candidate moment to inspect evidence and edit subtitles.",
    ),
  );
});

// ---- Phase 4C.3: Live 9:16 Player Subtitle Overlay Tests ----

test("phase 4c.3: CropGuide916 uses frozen config/typography.json and config/layout.json values and Bungee Regular font", () => {
  const layoutConfig = require(
    path.join(__dirname, "../../config/layout.json"),
  );
  const typoConfig = require(
    path.join(__dirname, "../../config/typography.json"),
  );
  const CropGuide916 = loadJsxComponentForTest(
    "../../src/app/components/review/CropGuide916.jsx",
  );

  const html = renderToStaticMarkup(
    React.createElement(CropGuide916, {
      cropOffsetX: 0.5,
      showOverlay: true,
      showGuides: true,
      activeSubtitleCard: {
        id: "sub-live-1",
        start_sec: 1.0,
        end_sec: 3.0,
        text: "halo warga paleto",
        source: "manual",
      },
    }),
  );

  // Uses real Bungee-Regular.ttf @font-face (never Impact approximation)
  assert.ok(html.includes("Bungee-Regular.ttf"));
  assert.ok(
    html.includes(`font-family:'${typoConfig.subtitles.font_family}'`) ||
      html.includes(typoConfig.subtitles.font_family),
  );
  assert.ok(!html.includes("Impact"));
  assert.ok(!html.includes("SAMPLE SUBTITLE"));

  // Exact frozen 1080x1920 virtual stage geometry and subtitle anchor_y / font_size / margins
  assert.ok(html.includes(`width:${layoutConfig.canvas.width}px`));
  assert.ok(html.includes(`height:${layoutConfig.canvas.height}px`));
  assert.ok(html.includes(`top:${typoConfig.subtitles.anchor_y}px`));
  assert.ok(html.includes(`font-size:${typoConfig.subtitles.font_size_px}px`));
  assert.ok(html.includes(`max-width:${typoConfig.subtitles.max_width_px}px`));
  assert.ok(html.includes(`text-transform:uppercase`));
  assert.ok(html.includes(`top:${typoConfig.watermark.anchor_y}px`));
  assert.ok(html.includes("halo warga paleto"));
  assert.ok(html.includes(typoConfig.watermark.text));
});

test("phase 4c.3: CropGuide916 omits subtitle overlay cleanly when activeSubtitleCard is null or empty", () => {
  const CropGuide916 = loadJsxComponentForTest(
    "../../src/app/components/review/CropGuide916.jsx",
  );

  const nullHtml = renderToStaticMarkup(
    React.createElement(CropGuide916, {
      cropOffsetX: 0.5,
      showOverlay: true,
      showGuides: true,
      activeSubtitleCard: null,
    }),
  );
  assert.ok(!nullHtml.includes('data-testid="live-subtitle-overlay"'));
  assert.ok(!nullHtml.includes("SAMPLE SUBTITLE"));

  const blankHtml = renderToStaticMarkup(
    React.createElement(CropGuide916, {
      cropOffsetX: 0.5,
      showOverlay: true,
      showGuides: true,
      activeSubtitleCard: {
        id: "sub-empty",
        start_sec: 0,
        end_sec: 2,
        text: "   ",
        source: "manual",
      },
    }),
  );
  assert.ok(!blankHtml.includes('data-testid="live-subtitle-overlay"'));
});

test("phase 4c.3: MasterPlayer syncs active subtitle card at initial playback, segment-only, and explicit empty state", () => {
  const MasterPlayer = loadJsxComponentForTest(
    "../../src/app/components/review/MasterPlayer.jsx",
  );

  // Manual card covering t=0 displays immediately at initial playhead
  // (AI cards shift +0.15s for the Whisper bias, covered elsewhere)
  const withCardAtZero = renderToStaticMarkup(
    React.createElement(MasterPlayer, {
      src: "vod-media://vod/vod_test",
      trimStartSec: 0,
      trimEndSec: 15,
      cropOffsetX: 0.5,
      subtitleCards: [
        {
          id: "sub-0",
          start_sec: 0.0,
          end_sec: 3.0,
          text: "kalimat pembuka rp",
          source: "manual",
        },
      ],
    }),
  );
  assert.ok(withCardAtZero.includes('data-testid="live-subtitle-overlay"'));
  assert.ok(withCardAtZero.includes("KALIMAT PEMBUKA RP")); // canonical uppercase parity

  // Explicit empty subtitle_cards renders zero overlay subtitle elements
  const withEmptyArray = renderToStaticMarkup(
    React.createElement(MasterPlayer, {
      src: "vod-media://vod/vod_test",
      trimStartSec: 0,
      trimEndSec: 15,
      cropOffsetX: 0.5,
      subtitleCards: [],
    }),
  );
  assert.ok(!withEmptyArray.includes('data-testid="live-subtitle-overlay"'));
  assert.ok(!withEmptyArray.includes("SAMPLE SUBTITLE"));
});

test("Block 1: default render engine is ffmpeg, QA gating fails closed, and safe output path checks hold", () => {
  const {
    DEFAULT_RENDER_ENGINE,
    VALID_RENDER_ENGINES,
    resolveSafeRenderOutputPath,
    buildRenderCompletionSummary,
    enrichRenderOutputsWithResults,
    canSaveApprovedRenderCopy,
  } = require("../../electron/review_helpers");

  assert.strictEqual(DEFAULT_RENDER_ENGINE, "ffmpeg");
  assert.deepStrictEqual(VALID_RENDER_ENGINES, ["ffmpeg", "remotion"]);

  // Path containment checks
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "side-render-paths-"));
  const validPath = resolveSafeRenderOutputPath(
    tmpRoot,
    "job_123",
    "cand_1_vertical.mp4",
  );
  assert.strictEqual(
    validPath,
    path.resolve(tmpRoot, "job_123", "cand_1_vertical.mp4"),
  );
  assert.throws(
    () => resolveSafeRenderOutputPath(tmpRoot, "../evil", "clip.mp4"),
    /Invalid job ID/,
  );
  assert.throws(
    () => resolveSafeRenderOutputPath(tmpRoot, "job_123", "../evil.mp4"),
    /Invalid render output filename/,
  );
  assert.throws(
    () => resolveSafeRenderOutputPath(tmpRoot, "job_123", "sub/clip.mp4"),
    /Invalid render output filename/,
  );
  assert.throws(
    () => resolveSafeRenderOutputPath(tmpRoot, "job_123", "clip.txt"),
    /Invalid render output filename/,
  );
  fs.rmSync(tmpRoot, { recursive: true, force: true });

  // QA completion summary fails closed when any gate fails or payload is empty
  const emptySummary = buildRenderCompletionSummary({ renders: [] });
  assert.strictEqual(emptySummary.allPassed, false);
  assert.strictEqual(emptySummary.status, "QA_FAILED");

  const mixedSummary = buildRenderCompletionSummary({
    renders: [
      {
        candidate_id: "cand_ok",
        status: "SUCCESS",
        output_path: "D:/out/renders/job_1/cand_ok_vertical.mp4",
        encoder: "h264_qsv",
        engine: "ffmpeg_ass",
        qa_passed: true,
        qa_result: {
          status: "PASS",
          passed: true,
          seven_gates: {
            gate_1_container_and_codec: { status: "PASS", passed: true },
          },
        },
      },
      {
        candidate_id: "cand_bad",
        status: "SUCCESS",
        output_path: "D:/out/renders/job_1/cand_bad_vertical.mp4",
        encoder: "h264_qsv",
        engine: "ffmpeg_ass",
        qa_passed: false,
        qa_result: {
          status: "FAIL",
          passed: false,
          seven_gates: {
            gate_1_container_and_codec: { status: "PASS", passed: true },
            gate_4_audio_compliance: { status: "FAIL", passed: false },
          },
        },
      },
    ],
  });
  assert.strictEqual(mixedSummary.allPassed, false);
  assert.strictEqual(mixedSummary.status, "QA_FAILED");
  assert.strictEqual(mixedSummary.passedCount, 1);
  assert.strictEqual(mixedSummary.failedCount, 1);
  assert.deepStrictEqual(mixedSummary.renders[1].failed_gates, [
    "gate_4_audio_compliance (FAIL)",
  ]);

  // Enrich fail-closed when QA metadata is missing vs persisted
  const outputsWithoutDoc = enrichRenderOutputsWithResults(
    [{ filename: "cand_ok_vertical.mp4", filePath: "x", sizeBytes: 100 }],
    null,
  );
  assert.strictEqual(outputsWithoutDoc[0].qa_passed, false);
  assert.strictEqual(outputsWithoutDoc[0].qa_status, "UNVERIFIED");
  assert.strictEqual(canSaveApprovedRenderCopy(outputsWithoutDoc[0]), false);

  const outputsWithDoc = enrichRenderOutputsWithResults(
    [
      { filename: "cand_ok_vertical.mp4", filePath: "x", sizeBytes: 100 },
      { filename: "cand_bad_vertical.mp4", filePath: "y", sizeBytes: 100 },
    ],
    mixedSummary,
  );
  assert.strictEqual(outputsWithDoc[0].qa_passed, true);
  assert.strictEqual(outputsWithDoc[0].approved_export_eligible, true);
  assert.strictEqual(canSaveApprovedRenderCopy(outputsWithDoc[0]), true);
  assert.strictEqual(outputsWithDoc[1].qa_passed, false);
  assert.strictEqual(outputsWithDoc[1].approved_export_eligible, false);
  assert.strictEqual(canSaveApprovedRenderCopy(outputsWithDoc[1]), false);
});

test("Block 1: UI workspace defaults to ffmpeg, blocks false completion on QA failure, and preload exposes delivery IPC", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const workspaceAbs = path.join(
    repoRoot,
    "src",
    "app",
    "views",
    "HighlightReviewWorkspace.jsx",
  );
  const babel = require("@babel/core");
  const compiled = babel.transformFileSync(workspaceAbs, {
    presets: [
      [
        "@babel/preset-env",
        { targets: { node: "current" }, modules: "commonjs" },
      ],
      ["@babel/preset-react", { runtime: "classic" }],
    ],
  });
  const mod = { exports: {} };
  const localRequire = (reqPath) => {
    if (/\.(ttf|woff2?|otf)$/i.test(reqPath))
      return `assets/fonts/${path.basename(reqPath)}`;
    if (reqPath.startsWith(".")) {
      const candidate = path.resolve(path.dirname(workspaceAbs), reqPath);
      if (fs.existsSync(candidate + ".jsx")) {
        return loadJsxComponentForTest(
          path.relative(__dirname, candidate + ".jsx"),
        );
      }
      return require(candidate);
    }
    return require(reqPath);
  };
  const fn = new Function(
    "exports",
    "require",
    "module",
    "__filename",
    "__dirname",
    compiled.code,
  );
  fn(mod.exports, localRequire, mod, workspaceAbs, path.dirname(workspaceAbs));

  const {
    DEFAULT_UI_RENDER_ENGINE,
    summarizeRenderPayload,
    default: HighlightReviewWorkspace,
  } = mod.exports;

  assert.strictEqual(DEFAULT_UI_RENDER_ENGINE, "ffmpeg");
  assert.strictEqual(
    summarizeRenderPayload({ renders: [] }).status,
    "QA_FAILED",
  );

  // Mount workspace UI and verify rendered engine selector defaults to ffmpeg
  const { MemoryRouter } = require("react-router-dom");
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(HighlightReviewWorkspace),
    ),
  );
  assert.ok(html.includes('aria-label="Render Engine"'));
  assert.ok(
    html.includes(
      '<option value="ffmpeg" selected="">FFmpeg QSV (Default)</option>',
    ),
  );

  const qaFail = summarizeRenderPayload({
    renders: [
      {
        candidate_id: "cand_1",
        status: "SUCCESS",
        qa_passed: false,
        qa_result: {
          status: "FAIL",
          seven_gates: { gate_6_subtitles: { status: "FAIL", passed: false } },
        },
      },
    ],
  });
  assert.strictEqual(qaFail.allPassed, false);
  assert.strictEqual(qaFail.status, "QA_FAILED");
  assert.deepStrictEqual(qaFail.renders[0].failed_gates, [
    "gate_6_subtitles (FAIL)",
  ]);

  const qaPass = summarizeRenderPayload({
    renders: [
      {
        candidate_id: "cand_1",
        status: "SUCCESS",
        qa_passed: true,
        qa_result: {
          status: "PASS",
          seven_gates: { gate_6_subtitles: { status: "PASS", passed: true } },
        },
      },
    ],
  });
  assert.strictEqual(qaPass.allPassed, true);
  assert.strictEqual(qaPass.status, "COMPLETED");

  // Verify preload and main expose minimal export delivery, BGM picker, & ffmpeg default cleanly
  const preloadSrc = fs.readFileSync(
    path.join(repoRoot, "electron", "preload.js"),
    "utf8",
  );
  assert.ok(preloadSrc.includes("revealRenderOutput:"));
  assert.ok(preloadSrc.includes("saveRenderCopy:"));
  assert.ok(preloadSrc.includes("selectBgmFile:"));
  const mainSrc = fs.readFileSync(
    path.join(repoRoot, "electron", "main.js"),
    "utf8",
  );
  const renderIpcSrc = fs.readFileSync(
    path.join(repoRoot, "electron", "ipc", "renderIpc.js"),
    "utf8",
  );
  assert.ok(renderIpcSrc.includes("engine = DEFAULT_RENDER_ENGINE"));
  assert.ok(renderIpcSrc.includes("ipcMain.handle('vod:reveal-render-output'"));
  assert.ok(renderIpcSrc.includes("ipcMain.handle('vod:save-render-copy'"));
  assert.ok(renderIpcSrc.includes("ipcMain.handle('vod:select-bgm-file'"));
  assert.ok(renderIpcSrc.includes("'--bgm'"));
  assert.ok(mainSrc.includes("registerRenderIpc"));
  assert.ok(html.includes('aria-label="Select Background Music Audio"'));

  const rh = require("../../electron/review_helpers");
  assert.strictEqual(
    rh.validateBgmPathFormat("C:\\music\\lofi_track.mp3"),
    "C:\\music\\lofi_track.mp3",
  );
  assert.throws(
    () => rh.validateBgmPathFormat("C:\\music\\bad.exe"),
    /Unsupported BGM audio format/,
  );
  assert.throws(
    () =>
      rh.validateHandoffContract({
        job_id: "j1",
        vod_id: "v1",
        source_path: "vod.mp4",
        bgm_path: "bad.txt",
        approved_candidates: [
          { candidate_id: "c1", trim_start_sec: 0, trim_end_sec: 5 },
        ],
      }),
    /Unsupported BGM audio format/,
  );
});

test("Release blocker regression: buildRenderWorkerEnv injects PYTHONPATH without duplicates and Python orchestrator launches outside repo root", () => {
  const { buildRenderWorkerEnv } = require("../../electron/review_helpers");
  const { spawnSync } = require("child_process");
  const repoRoot = path.resolve(__dirname, "..", "..");

  const envFresh = buildRenderWorkerEnv({ CUSTOM_FLAG: "keep_me" }, repoRoot);
  assert.strictEqual(envFresh.CUSTOM_FLAG, "keep_me");
  assert.strictEqual(envFresh.OMP_NUM_THREADS, "4");
  assert.strictEqual(envFresh.MKL_NUM_THREADS, "4");
  assert.strictEqual(envFresh.OPENBLAS_NUM_THREADS, "4");
  assert.strictEqual(envFresh.PYTHONUNBUFFERED, "1");
  assert.strictEqual(envFresh.PYTHONPATH, repoRoot);

  const existingExtra = path.resolve(os.tmpdir(), "extra_py_lib");
  const envMerged = buildRenderWorkerEnv(
    { PYTHONPATH: existingExtra },
    repoRoot,
  );
  assert.strictEqual(
    envMerged.PYTHONPATH,
    `${repoRoot}${path.delimiter}${existingExtra}`,
  );

  const envNoDup = buildRenderWorkerEnv(
    { PYTHONPATH: `${repoRoot}${path.delimiter}${existingExtra}` },
    repoRoot,
  );
  assert.strictEqual(
    envNoDup.PYTHONPATH,
    `${repoRoot}${path.delimiter}${existingExtra}`,
  );

  // Spawn configured project Python with Electron-constructed env from os.tmpdir()
  const venvPython = path.join(
    repoRoot,
    ".venv-intelligence",
    "Scripts",
    "python.exe",
  );
  const orchestratorScript = path.join(
    repoRoot,
    "scripts",
    "render_orchestrator.py",
  );
  assert.ok(
    fs.existsSync(venvPython),
    "Configured .venv-intelligence Python must exist",
  );
  const baseEnvCopy = { ...process.env };
  delete baseEnvCopy.PYTHONPATH;
  const workerEnv = buildRenderWorkerEnv(baseEnvCopy, repoRoot);
  const res = spawnSync(venvPython, [orchestratorScript, "--help"], {
    cwd: os.tmpdir(),
    env: workerEnv,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.strictEqual(
    res.status,
    0,
    `Expected exit 0, got ${res.status}: ${res.stderr}`,
  );
  assert.ok(
    !String(res.stderr || "").includes("ModuleNotFoundError"),
    res.stderr,
  );
  assert.ok(
    String(res.stdout || "").includes("--handoff"),
    "Expected render_orchestrator CLI help output",
  );

  const mainSrc = fs.readFileSync(
    path.join(repoRoot, "electron", "main.js"),
    "utf8",
  );
  assert.ok(mainSrc.includes("buildRenderWorkerEnv(process.env, REPO_ROOT)"));
});

test("Stage 4C.1 regression: createMediaProtocolHandler serves 200, 206 Partial Content, 416, 404, 500, and passes real Electron 45.4.1 protocol integration", async () => {
  const {
    createMediaProtocolHandler,
  } = require("../../electron/review_helpers");
  const { spawnSync } = require("child_process");
  const repoRoot = path.resolve(__dirname, "..", "..");
  const fixtureMp4 = path.join(repoRoot, "tests", "fixtures", "test_clip.mp4");
  assert.ok(
    fs.existsSync(fixtureMp4),
    "Expected tests/fixtures/test_clip.mp4 to exist",
  );
  const fixtureBytes = fs.readFileSync(fixtureMp4);
  const totalSize = fixtureBytes.length;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-proto-"));
  const loggedErrors = [];
  const handler = createMediaProtocolHandler({
    loadRegistry: () => ({
      version: 1,
      vods: [{ id: "vod_ok", storedPath: fixtureMp4 }],
    }),
    mediaDir: tmpDir,
    onError: (err) => loggedErrors.push(err),
  });

  // 1. Unit checks against handler directly
  const okRes = await handler({
    url: "vod-media://vod/vod_ok",
    headers: new Headers(),
  });
  assert.strictEqual(okRes.status, 200);
  assert.strictEqual(okRes.headers.get("accept-ranges"), "bytes");
  assert.strictEqual(okRes.headers.get("content-length"), String(totalSize));
  assert.strictEqual(okRes.headers.get("content-type"), "video/mp4");
  const okBody = Buffer.from(await okRes.arrayBuffer());
  assert.strictEqual(okBody.length, totalSize);

  const rangeRes = await handler({
    url: "vod-media://vod/vod_ok",
    headers: new Headers({ Range: "bytes=0-1023" }),
  });
  assert.strictEqual(rangeRes.status, 206);
  assert.strictEqual(
    rangeRes.headers.get("content-range"),
    `bytes 0-1023/${totalSize}`,
  );
  assert.strictEqual(rangeRes.headers.get("content-length"), "1024");
  const rangeBody = Buffer.from(await rangeRes.arrayBuffer());
  assert.strictEqual(rangeBody.length, 1024);
  assert.ok(rangeBody.equals(fixtureBytes.subarray(0, 1024)));

  const oobRes = await handler({
    url: "vod-media://vod/vod_ok",
    headers: new Headers({
      Range: `bytes=${totalSize + 500}-${totalSize + 1500}`,
    }),
  });
  assert.strictEqual(oobRes.status, 416);
  assert.strictEqual(
    oobRes.headers.get("content-range"),
    `bytes */${totalSize}`,
  );

  const notFoundRes = await handler({
    url: "vod-media://vod/missing_vod",
    headers: new Headers(),
  });
  assert.strictEqual(notFoundRes.status, 404);

  const traversalRes = await handler({
    url: "vod-media://media/../../package.json",
    headers: new Headers(),
  });
  assert.strictEqual(traversalRes.status, 404);

  const failingHandler = createMediaProtocolHandler({
    loadRegistry: () => {
      throw new Error("corrupt registry");
    },
    mediaDir: tmpDir,
    onError: (err) => loggedErrors.push(err),
  });
  const errRes = await failingHandler({
    url: "vod-media://vod/vod_ok",
    headers: new Headers(),
  });
  assert.strictEqual(errRes.status, 500);
  assert.strictEqual(loggedErrors.length, 1);

  // 2. Real Electron 45.4.1 protocol.handle + scheme privileges + video seek integration test
  const electronExe = path.join(
    repoRoot,
    "node_modules",
    "electron",
    "dist",
    "electron.exe",
  );
  assert.ok(
    fs.existsSync(electronExe),
    "Expected Electron 45.4.1 binary to exist",
  );
  const probeScript = path.join(tmpDir, "electron_proto_probe.js");
  fs.writeFileSync(
    probeScript,
    [
      "const { app, BrowserWindow, protocol, net } = require('electron');",
      "const { createMediaProtocolHandler } = require(process.env.SIDE_REVIEW_HELPERS);",
      "protocol.registerSchemesAsPrivileged([{",
      "  scheme: 'vod-media',",
      "  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true },",
      "}]);",
      "app.whenReady().then(async () => {",
      '  const reg = { version: 1, vods: [{ id: "vod_real", storedPath: process.env.SIDE_FIXTURE_MP4 }] };',
      "  protocol.handle('vod-media', createMediaProtocolHandler({ loadRegistry: () => reg, mediaDir: process.env.SIDE_MEDIA_DIR }));",
      '  const r200 = await net.fetch("vod-media://vod/vod_real");',
      "  const b200 = Buffer.from(await r200.arrayBuffer());",
      '  const r206 = await net.fetch("vod-media://vod/vod_real", { headers: { Range: "bytes=0-1023" } });',
      "  const b206 = Buffer.from(await r206.arrayBuffer());",
      '  const r416 = await net.fetch("vod-media://vod/vod_real", { headers: { Range: "bytes=9999999-10000999" } });',
      '  const rMiss = await net.fetch("vod-media://vod/unknown_id");',
      '  const rTrav1 = await net.fetch("vod-media://media/..%2F..%2Fpackage.json");',
      '  const rTrav2 = await net.fetch("vod-media://otherhost/package.json");',
      "  const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });",
      '  await win.loadURL("data:text/html," + encodeURIComponent("<!doctype html><html><body><video id=\\"v\\" preload=\\"metadata\\"></video></body></html>"));',
      "  const videoSeek = await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {",
      '    const v = document.getElementById("v");',
      '    const timer = setTimeout(() => reject(new Error("video timeout")), 10000);',
      '    v.addEventListener("error", () => { clearTimeout(timer); reject(new Error("video error: " + (v.error && v.error.message))); });',
      '    v.addEventListener("loadedmetadata", () => {',
      "      v.currentTime = Math.min(1.0, Math.max(0.1, v.duration / 2));",
      "    });",
      '    v.addEventListener("seeked", () => {',
      "      clearTimeout(timer);",
      "      resolve({ duration: v.duration, currentTime: v.currentTime, seekableEnd: v.seekable.length ? v.seekable.end(0) : 0 });",
      "    });",
      '    v.src = "vod-media://vod/vod_real";',
      "  })`);",
      "  console.log(JSON.stringify({",
      "    electronVersion: process.versions.electron,",
      '    r200: { status: r200.status, acceptRanges: r200.headers.get("accept-ranges"), cl: r200.headers.get("content-length"), ct: r200.headers.get("content-type"), bodyLen: b200.length },',
      '    r206: { status: r206.status, cr: r206.headers.get("content-range"), cl: r206.headers.get("content-length"), bodyLen: b206.length },',
      '    r416: { status: r416.status, cr: r416.headers.get("content-range") },',
      "    rMissStatus: rMiss.status,",
      "    rTrav1Status: rTrav1.status,",
      "    rTrav2Status: rTrav2.status,",
      "    videoSeek,",
      "  }));",
      "  app.quit();",
      "}).catch((err) => { console.error(err); process.exit(1); });",
    ].join("\n"),
    "utf8",
  );

  const probeEnv = {
    ...process.env,
    SIDE_REVIEW_HELPERS: path.join(repoRoot, "electron", "review_helpers.js"),
    SIDE_FIXTURE_MP4: fixtureMp4,
    SIDE_MEDIA_DIR: tmpDir,
  };
  delete probeEnv.ELECTRON_RUN_AS_NODE;

  const eRes = spawnSync(electronExe, [probeScript], {
    cwd: repoRoot,
    env: probeEnv,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.strictEqual(
    eRes.status,
    0,
    `Electron probe failed (${eRes.status}): ${eRes.stderr}`,
  );
  const lines = String(eRes.stdout || "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  const summary = JSON.parse(lines[lines.length - 1]);
  assert.strictEqual(summary.electronVersion, "45.4.1");
  assert.strictEqual(summary.r200.status, 200);
  assert.strictEqual(summary.r200.acceptRanges, "bytes");
  assert.strictEqual(summary.r200.cl, String(totalSize));
  assert.strictEqual(summary.r200.bodyLen, totalSize);
  assert.strictEqual(summary.r206.status, 206);
  assert.strictEqual(summary.r206.cr, `bytes 0-1023/${totalSize}`);
  assert.strictEqual(summary.r206.cl, "1024");
  assert.strictEqual(summary.r206.bodyLen, 1024);
  assert.strictEqual(summary.r416.status, 416);
  assert.strictEqual(summary.r416.cr, `bytes */${totalSize}`);
  assert.strictEqual(summary.rMissStatus, 404);
  assert.strictEqual(summary.rTrav1Status, 404);
  assert.strictEqual(summary.rTrav2Status, 404);
  assert.ok(summary.videoSeek.duration > 0, "Expected finite video duration");
  assert.ok(summary.videoSeek.seekableEnd > 0, "Expected seekable media range");
  assert.ok(
    summary.videoSeek.currentTime > 0,
    "Expected video seek to advance currentTime",
  );

  const mainSrc = fs.readFileSync(
    path.join(repoRoot, "electron", "main.js"),
    "utf8",
  );
  assert.ok(
    mainSrc.includes("proto.handle("),
    "Expected Electron 45+ protocol.handle usage in main.js",
  );
  assert.ok(
    !mainSrc.includes("registerFileProtocol"),
    "Deprecated registerFileProtocol must not appear in main.js",
  );

  const pkg = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  );
  assert.strictEqual(pkg.allowScripts["electron@31.7.7"], undefined);
  assert.strictEqual(pkg.allowScripts["electron@45.4.1"], true);

  const remotionCfg = fs.readFileSync(
    path.join(repoRoot, "remotion.config.ts"),
    "utf8",
  );
  assert.ok(remotionCfg.includes("REMOTION_BROWSER_EXECUTABLE"));
  assert.ok(remotionCfg.includes("fs.existsSync"));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});


test("Stage 4D regression: Electron structured logger and hardened timeout/error-handling guards", () => {
  const { createLogger } = require("../../electron/review_helpers");
  const repoRoot = path.resolve(__dirname, "..", "..");

  const records = [];
  const sink = {
    debug: (m) => records.push(["debug", m]),
    info: (m) => records.push(["info", m]),
    warn: (m) => records.push(["warn", m]),
    error: (m) => records.push(["error", m]),
  };

  const prevDebug = process.env.SIDE_DEBUG;
  const prevLevel = process.env.SIDE_LOG_LEVEL;
  try {
    delete process.env.SIDE_DEBUG;
    delete process.env.SIDE_LOG_LEVEL;
    const log = createLogger("test-scope", sink);
    log.debug("hidden_debug");
    log.info("visible_info");
    log.warn("visible_warn");
    log.error("visible_error");
    assert.strictEqual(records.length, 3);
    assert.ok(records[0][1].includes("[INFO] [test-scope] visible_info"));
    assert.ok(records[1][1].includes("[WARN] [test-scope] visible_warn"));
    assert.ok(records[2][1].includes("[ERROR] [test-scope] visible_error"));

    process.env.SIDE_DEBUG = "1";
    log.debug("shown_debug");
    assert.strictEqual(records.length, 4);
    assert.ok(records[3][1].includes("[DEBUG] [test-scope] shown_debug"));
  } finally {
    if (prevDebug === undefined) delete process.env.SIDE_DEBUG;
    else process.env.SIDE_DEBUG = prevDebug;
    if (prevLevel === undefined) delete process.env.SIDE_LOG_LEVEL;
    else process.env.SIDE_LOG_LEVEL = prevLevel;
  }

  const mainSrc = fs.readFileSync(
    path.join(repoRoot, "electron", "main.js"),
    "utf8",
  );
  const analysisIpcSrc = fs.readFileSync(
    path.join(repoRoot, "electron", "ipc", "analysisIpc.js"),
    "utf8",
  );
  assert.ok(mainSrc.includes("createLogger("));
  assert.ok(mainSrc.includes("MAX_FFPROBE_STDIO_BYTES"));
  assert.ok(mainSrc.includes("{ cause: err }"));
  assert.ok(analysisIpcSrc.includes("clearTimeout(killTimer)"));
});

test("Block 4E-4: process_registry enforces worker/renderer lifecycle, partial-failure resilience, and idempotency", () => {
  const { createProcessRegistry } = require("../../electron/process_registry");
  const termCalls = [];
  const logErrors = [];
  const reg = createProcessRegistry({
    terminateTreeFn: (proc) => {
      termCalls.push(proc.pid);
      if (proc.shouldThrow) throw new Error(`kill failed for ${proc.pid}`);
    },
    logger: {
      debug() {},
      info() {},
      warn() {},
      error(msg) {
        logErrors.push(msg);
      },
    },
  });

  const w1 = { pid: 101, exitCode: null, killed: false, shouldThrow: true };
  const w2 = { pid: 102, exitCode: null, killed: false };
  const r1 = { pid: 201, exitCode: null, killed: false };
  reg.registerWorker("job_v1_a", "vod_1", w1);
  reg.registerWorker("job_v2_a", "vod_2", w2);
  reg.registerRenderer("job_r1", r1);

  assert.strictEqual(reg.hasWorker("job_v1_a"), true);
  assert.strictEqual(reg.getActiveJobIdForVod("vod_1"), "job_v1_a");
  assert.strictEqual(reg.hasRenderer("job_r1"), true);
  assert.deepStrictEqual(reg.getCounts(), {
    workers: 2,
    vodMappings: 2,
    renderers: 1,
  });

  // Replacement on same vodId cleans prior job mapping cleanly
  const w3 = { pid: 103, exitCode: null, killed: false };
  reg.registerWorker("job_v1_b", "vod_1", w3);
  assert.strictEqual(reg.hasWorker("job_v1_a"), false);
  assert.strictEqual(reg.getActiveJobIdForVod("vod_1"), "job_v1_b");

  // Re-add throwing worker to verify terminateAll continues cleanup despite errors
  reg.registerWorker("job_v3_throw", "vod_3", w1);
  reg.terminateAll();
  assert.deepStrictEqual(
    termCalls.sort((a, b) => a - b),
    [101, 102, 103, 201],
  );
  assert.ok(logErrors.some((m) => m.includes("job_v3_throw")));
  assert.deepStrictEqual(reg.getCounts(), {
    workers: 0,
    vodMappings: 0,
    renderers: 0,
  });

  // Repeated terminateAll is safe and idempotent
  reg.terminateAll();
  assert.strictEqual(termCalls.length, 4);
});

test("Block 4E-4: main.js exports compatibility, 26-channel 1:1 IPC mapping, and app shutdown hooks", () => {
  const Module = require("module");
  const { EventEmitter } = require("events");
  const repoRoot = path.resolve(__dirname, "..", "..");
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), "side-main-di-"));

  const registeredHandlers = new Map();
  const duplicateChannels = [];
  const appEvents = new EventEmitter();
  const mockIpcMain = {
    handle(channel, fn) {
      if (registeredHandlers.has(channel)) duplicateChannels.push(channel);
      registeredHandlers.set(channel, fn);
    },
  };
  const mockElectron = {
    app: {
      getPath: () => tmpUserData,
      getVersion: () => "1.0.0-test",
      whenReady: () => ({ then: () => {} }),
      on: (evt, fn) => appEvents.on(evt, fn),
      quit: () => {},
    },
    BrowserWindow: function MockWindow() {},
    ipcMain: mockIpcMain,
    dialog: {
      showOpenDialog: async () => ({ canceled: true }),
      showSaveDialog: async () => ({ canceled: true }),
    },
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
    protocol: { registerSchemesAsPrivileged: () => {}, handle: () => true },
    shell: { showItemInFolder: () => {}, openPath: async () => "", openExternal: async () => {} },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(s, "utf8"),
      decryptString: (b) => b.toString("utf8"),
    },
  };

  const mainPath = require.resolve("../../electron/main");
  delete require.cache[mainPath];
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return mockElectron;
    return origLoad.call(this, request, parent, isMain);
  };

  let mainExports;
  try {
    mainExports = require(mainPath);
    const { registerVodIpc } = require("../../electron/ipc/vodIpc");
    const { registerAnalysisIpc } = require("../../electron/ipc/analysisIpc");
    const { registerReviewIpc } = require("../../electron/ipc/reviewIpc");
    const { registerRenderIpc } = require("../../electron/ipc/renderIpc");
    const { registerColabIpc } = require("../../electron/ipc/colabIpc");

    const ctx = mainExports.createIpcContext({ ipcMain: mockIpcMain });
    registerVodIpc(ctx);
    registerAnalysisIpc(ctx);
    registerReviewIpc(ctx);
    registerRenderIpc(ctx);
    registerColabIpc(ctx);

    for (const key of [
      "assertSafeJobId",
      "terminateProcessTree",
      "terminateAllWorkers",
      "_activeWorkers",
      "sendToRenderer",
      "createIpcContext",
      "JOB_ARTIFACT_FILES",
      "BRAND_INVARIANTS",
      "validateReviewState",
      "validateHandoffContract",
      "resolveMediaFile",
      "registerMediaProtocol",
      "MEDIA_DIR",
      "DATA_DIR",
    ]) {
      assert.ok(key in mainExports, `Missing main.js export: ${key}`);
    }

    // Verify 1:1 preload channel inventory
    const preloadSrc = fs.readFileSync(
      path.join(repoRoot, "electron", "preload.js"),
      "utf8",
    );
    const invokeMatches = [
      ...preloadSrc.matchAll(/ipcRenderer\.invoke\('([^']+)'/g),
    ].map((m) => m[1]);
    assert.strictEqual(
      invokeMatches.length,
      52,
      `Expected 52 preload channels, got ${invokeMatches.length}`,
    );
    assert.deepStrictEqual(duplicateChannels, []);
    for (const ch of invokeMatches) {
      assert.ok(
        registeredHandlers.has(ch),
        `Missing handler for preload channel: ${ch}`,
      );
    }
    assert.strictEqual(registeredHandlers.size, invokeMatches.length);

    // Verify shutdown hooks clear legacy _activeWorkers map
    mainExports._activeWorkers.set("job_quit_test", { pid: 0 });
    appEvents.emit("before-quit");
    assert.strictEqual(mainExports._activeWorkers.size, 0);
  } finally {
    Module._load = origLoad;
    delete require.cache[mainPath];
    fs.rmSync(tmpUserData, { recursive: true, force: true });
  }
});

test("P0: analysis job discovery restores completed jobs and isolates corrupt or stale metadata", () => {
  const { listAnalysisJobs } = require("../../electron/ipc/vodIpc");
  const cacheDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "side-job-discovery-"),
  );
  const writeJobFile = (jobId, name, value) => {
    const jobDir = path.join(cacheDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(jobDir, name), value, "utf8");
  };

  try {
    writeJobFile(
      "job_vod_a_old",
      "checkpoint.json",
      JSON.stringify({
        job_id: "job_vod_a_old",
        vod_id: "vod_a",
        status: "COMPLETED",
        updated_at: "2026-01-01T00:00:00.000Z",
      }),
    );
    writeJobFile("job_vod_a_old", "candidate_highlights.json", "{}");
    writeJobFile("job_vod_a_recover", "checkpoint.json", "{corrupt");
    writeJobFile(
      "job_vod_a_recover",
      "worker_args.json",
      JSON.stringify({
        job_id: "job_vod_a_recover",
        vod_id: "vod_a",
      }),
    );
    writeJobFile(
      "job_vod_a_missing_status",
      "checkpoint.json",
      JSON.stringify({
        job_id: "job_vod_a_missing_status",
        vod_id: "vod_a",
      }),
    );
    writeJobFile(
      "job_vod_a_missing_status",
      "worker_args.json",
      JSON.stringify({
        job_id: "job_vod_a_missing_status",
        vod_id: "vod_a",
      }),
    );
    writeJobFile(
      "job_vod_b_other",
      "checkpoint.json",
      JSON.stringify({
        job_id: "job_vod_b_other",
        vod_id: "vod_b",
        status: "COMPLETED",
      }),
    );
    writeJobFile(
      "job_vod_a_stale",
      "checkpoint.json",
      JSON.stringify({
        job_id: "job_vod_b_other",
        vod_id: "vod_a",
        status: "COMPLETED",
      }),
    );

    const jobs = listAnalysisJobs({ fs, path, cacheDir, vodId: "vod_a" });
    assert.deepStrictEqual(jobs.map((job) => job.jobId).sort(), [
      "job_vod_a_missing_status",
      "job_vod_a_old",
      "job_vod_a_recover",
    ]);
    assert.deepStrictEqual(
      jobs.find((job) => job.jobId === "job_vod_a_old"),
      {
        jobId: "job_vod_a_old",
        status: "COMPLETED",
        updatedAt: "2026-01-01T00:00:00.000Z",
        hasCandidateResults: true,
        needsRecovery: false,
        source: null,
        backend: null,
        errorMessage: null,
        health: "HEALTHY",
        derivedCompleted: false,
        lastVerifiedStage: null,
        retryFromStage: null,
        retryFromScratch: true,
        reattachOffer: false,
      },
    );
    assert.strictEqual(
      jobs.find((job) => job.jobId === "job_vod_a_recover").status,
      "UNKNOWN",
    );
    assert.strictEqual(
      jobs.find((job) => job.jobId === "job_vod_a_recover").needsRecovery,
      true,
    );
    assert.strictEqual(
      jobs.find((job) => job.jobId === "job_vod_a_missing_status")
        .needsRecovery,
      true,
    );
    assert.deepStrictEqual(
      listAnalysisJobs({ fs, path, cacheDir, vodId: "vod_b" }).map(
        (job) => job.jobId,
      ),
      ["job_vod_b_other"],
    );
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("P1: trim boundaries stay within source, preserve minimum duration, and cap at 90 seconds", () => {
  const { clampTrimRange } = require("../../src/app/utils/trimUtils");
  assert.deepStrictEqual(
    clampTrimRange({
      trimStartSec: 20,
      trimEndSec: 40,
      totalDurationSec: 120,
      edge: "start",
      pointerSec: 60,
    }),
    { trimStartSec: 25, trimEndSec: 40 },
    "the start handle cannot cross the end or reduce duration below 15 seconds",
  );
  assert.deepStrictEqual(
    clampTrimRange({
      trimStartSec: 20,
      trimEndSec: 40,
      totalDurationSec: 120,
      edge: "end",
      pointerSec: 0,
    }),
    { trimStartSec: 20, trimEndSec: 35 },
    "the end handle cannot cross the start or reduce duration below 15 seconds",
  );
  assert.deepStrictEqual(
    clampTrimRange({
      trimStartSec: 0,
      trimEndSec: 100,
      totalDurationSec: 100,
      edge: "end",
      pointerSec: 100,
    }),
    { trimStartSec: 0, trimEndSec: 90 },
    "the maximum clip duration is 90 seconds",
  );
  assert.deepStrictEqual(
    clampTrimRange({ trimStartSec: 3, trimEndSec: 8, totalDurationSec: 20 }),
    { trimStartSec: 3, trimEndSec: 18 },
    "invalid loaded trims are expanded to the minimum where source bounds allow",
  );
  assert.deepStrictEqual(
    clampTrimRange({
      trimStartSec: 0,
      trimEndSec: 8,
      totalDurationSec: 10,
      edge: "end",
      pointerSec: 1,
    }),
    { trimStartSec: 0, trimEndSec: 10 },
    "short sources are bounded by their full available duration",
  );
});

test("Block 4E-4: sendToRenderer guards destroyed/null windows and preserves unexpected errors", () => {
  const Module = require("module");
  const mockElectron = {
    app: {
      getPath: () => os.tmpdir(),
      getVersion: () => "1.0.0",
      whenReady: () => ({ then: () => {} }),
      on: () => {},
    },
    BrowserWindow: function MockWindow() {},
    ipcMain: { handle: () => {} },
    dialog: {},
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
    protocol: { registerSchemesAsPrivileged: () => {}, handle: () => true },
    shell: {},
  };
  const mainPath = require.resolve("../../electron/main");
  delete require.cache[mainPath];
  const origLoad = Module._load;
  Module._load = (req, parent, isMain) =>
    req === "electron"
      ? mockElectron
      : origLoad.call(this, req, parent, isMain);

  try {
    const { sendToRenderer } = require(mainPath);
    assert.strictEqual(
      sendToRenderer(null, "vod:render-event", { ok: 1 }),
      false,
    );
    assert.strictEqual(
      sendToRenderer(
        {
          isDestroyed: () => true,
          webContents: {
            send: () => {
              throw new Error("must not run");
            },
          },
        },
        "vod:render-event",
        {},
      ),
      false,
    );
    assert.strictEqual(
      sendToRenderer({ isDestroyed: () => false }, "vod:render-event", {}),
      false,
    );
    assert.strictEqual(
      sendToRenderer(
        {
          isDestroyed: () => false,
          webContents: {
            isDestroyed: () => true,
            send: () => {
              throw new Error("must not run");
            },
          },
        },
        "vod:render-event",
        {},
      ),
      false,
    );

    const delivered = [];
    const ok = sendToRenderer(
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: (ch, payload) => delivered.push([ch, payload]),
        },
      },
      "vod:analysis-event",
      { event: "progress", percent: 50 },
    );
    assert.strictEqual(ok, true);
    assert.deepStrictEqual(delivered, [
      ["vod:analysis-event", { event: "progress", percent: 50 }],
    ]);

    // Expected TOCTOU destroyed race returns false safely
    assert.strictEqual(
      sendToRenderer(
        {
          isDestroyed: () => false,
          webContents: {
            isDestroyed: () => false,
            send: () => {
              throw new Error("Object has been destroyed");
            },
          },
        },
        "vod:render-event",
        {},
      ),
      false,
    );

    // Unexpected errors are NOT swallowed
    assert.throws(
      () =>
        sendToRenderer(
          {
            isDestroyed: () => false,
            webContents: {
              isDestroyed: () => false,
              send: () => {
                throw new TypeError("Cannot clone payload");
              },
            },
          },
          "vod:render-event",
          {},
        ),
      /Cannot clone payload/,
    );
  } finally {
    Module._load = origLoad;
    delete require.cache[mainPath];
  }
});

test("Block 4E-4: direct analysisIpc and renderIpc handlers enforce compatibility, stdout flushing, logging, and QA gates", async () => {
  const { EventEmitter } = require("events");
  const { createProcessRegistry } = require("../../electron/process_registry");
  const { registerAnalysisIpc } = require("../../electron/ipc/analysisIpc");
  const {
    registerRenderIpc,
    readRenderResultsDoc,
    writeRenderResultsDoc,
  } = require("../../electron/ipc/renderIpc");
  const rh = require("../../electron/review_helpers");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-ipc-di-"));
  const cacheDir = path.join(tmpDir, "cache");
  const rendersDir = path.join(tmpDir, "renders");
  const repoRoot = path.resolve(__dirname, "..", "..");
  const vodFile = path.join(tmpDir, "vod.mp4");
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(rendersDir, { recursive: true });
  fs.writeFileSync(vodFile, "fake-vod");

  const killedPids = [];
  const reg = createProcessRegistry({
    terminateTreeFn: (p) => killedPids.push(p.pid),
  });
  const handlers = new Map();
  const sentEvents = [];
  const logRecords = [];
  const spawned = [];

  function makeFakeProc(pid) {
    const proc = new EventEmitter();
    proc.pid = pid;
    proc.exitCode = null;
    proc.killed = false;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = {
      written: [],
      write(chunk) {
        this.written.push(chunk);
      },
    };
    return proc;
  }

  let nextPid = 500;
  const ctx = {
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    dialog: {
      showOpenDialog: async () => ({ canceled: true }),
      showSaveDialog: async () => ({ canceled: true }),
    },
    shell: { showItemInFolder: () => {}, openPath: async () => "" },
    spawn: (cmd, args, opts) => {
      const p = makeFakeProc(nextPid++);
      spawned.push({ cmd, args, opts, proc: p });
      return p;
    },
    registry: reg,
    paths: {
      ANALYSIS_CACHE_DIR: cacheDir,
      RENDERS_DIR: rendersDir,
      REPO_ROOT: repoRoot,
      SIDE_CACHE_MODEL_DIR: path.join(tmpDir, "models"),
      VENV_INTEL_PYTHON: "python.exe",
      ANALYSIS_WORKER: "analysis_worker.py",
      RENDER_ORCHESTRATOR: "render_orchestrator.py",
    },
    helpers: {
      assertSafeJobId: (j) => {
        if (typeof j !== "string" || !/^job_[a-zA-Z0-9_-]+$/.test(j))
          throw new Error(`Invalid job ID: ${j}`);
      },
      buildWorkerEnv: () => rh.buildRenderWorkerEnv({ CUSTOM: "1" }, repoRoot),
      ffprobeExec: async () => ({ streams: [] }),
      ...rh,
    },
    sendToRenderer: (ch, payload) => sentEvents.push([ch, payload]),
    getMainWindow: () => null,
    log: {
      debug() {},
      info(m) {
        logRecords.push(["info", m]);
      },
      warn(m) {
        logRecords.push(["warn", m]);
      },
      error(m) {
        logRecords.push(["error", m]);
      },
    },
  };

  registerAnalysisIpc(ctx);
  registerRenderIpc(ctx);

  try {
    // 1. vod:get-active-analysis inactive contract
    const getActive = handlers.get("vod:get-active-analysis");
    assert.deepStrictEqual(await getActive(null, { vodId: "vod_none" }), {
      isAnalyzing: false,
      active: false,
      jobId: null,
      vodId: null,
    });

    // 2. vod:start-analysis + active contract + env + unterminated final stdout flush on close
    const startAnalysis = handlers.get("vod:start-analysis");
    const started = await startAnalysis(null, {
      vodId: "vod_1",
      vodPath: vodFile,
      durationSec: 20,
    });
    assert.strictEqual(spawned[0].opts.env.PYTHONPATH, repoRoot);

    const activeByVod = await getActive(null, { vodId: "vod_1" });
    assert.deepStrictEqual(activeByVod, {
      isAnalyzing: true,
      active: true,
      jobId: started.jobId,
      vodId: "vod_1",
    });
    const activeByJob = await getActive(null, { jobId: started.jobId });
    assert.deepStrictEqual(activeByJob, {
      isAnalyzing: true,
      active: true,
      jobId: started.jobId,
      vodId: null,
    });

    // Emit final unterminated stdout JSON line before close
    spawned[0].proc.stdout.emit(
      "data",
      Buffer.from('{"event":"complete","data":{"ok":true}}'),
    );
    spawned[0].proc.exitCode = 0;
    spawned[0].proc.emit("close", 0);
    assert.ok(
      sentEvents.some(
        ([ch, ev]) =>
          ch === "vod:analysis-event" &&
          ev.event === "complete" &&
          ev.data.ok === true,
      ),
    );
    assert.strictEqual(reg.hasWorker(started.jobId), false);

    // 3. vod:cancel-analysis live worker stdin + registry cleanup on PAUSED checkpoint
    const started2 = await startAnalysis(null, {
      vodId: "vod_2",
      vodPath: vodFile,
      durationSec: 20,
    });
    const cancelRes = await handlers.get("vod:cancel-analysis")(null, {
      jobId: started2.jobId,
    });
    assert.strictEqual(cancelRes.status, "cancel_requested");
    assert.ok(spawned[1].proc.stdin.written[0].includes('"cancel"'));
    spawned[1].proc.exitCode = 0;
    spawned[1].proc.emit("close", 0);

    for (const status of ["COMPLETED_EMPTY", "PARTIAL"]) {
      const terminalJobId = `job_terminal_${status.toLowerCase()}`;
      const terminalDir = path.join(cacheDir, terminalJobId);
      fs.mkdirSync(terminalDir, { recursive: true });
      const checkpointPath = path.join(terminalDir, "checkpoint.json");
      fs.writeFileSync(
        checkpointPath,
        JSON.stringify({ job_id: terminalJobId, vod_id: "vod_2", status }),
        "utf8",
      );
      const result = await handlers.get("vod:cancel-analysis")(null, {
        jobId: terminalJobId,
      });
      assert.strictEqual(result.status, status);
      assert.match(result.error, /already terminal/);
      assert.strictEqual(
        JSON.parse(fs.readFileSync(checkpointPath, "utf8")).status,
        status,
      );
    }

    // 4. vod:start-render + stderr structured logger + unterminated completed JSON + atomic results + save copy protection
    const jobRender = "job_render_test";
    const jobCacheDir = path.join(cacheDir, jobRender);
    fs.mkdirSync(jobCacheDir, { recursive: true });
    fs.writeFileSync(
      path.join(jobCacheDir, "render_handoff.json"),
      JSON.stringify({
        job_id: jobRender,
        vod_id: "vod_1",
        source_path: vodFile,
        approved_candidates: [
          { candidate_id: "c1", trim_start_sec: 0, trim_end_sec: 16 },
        ],
      }),
    );

    const rStart = await handlers.get("vod:start-render")(null, {
      jobId: jobRender,
      engine: "ffmpeg",
    });
    assert.strictEqual(rStart.ok, true);
    assert.strictEqual(reg.hasRenderer(jobRender), true);
    assert.strictEqual(spawned[2].opts.env.PYTHONPATH, repoRoot);

    spawned[2].proc.stderr.emit(
      "data",
      Buffer.from("non-fatal encoder diagnostic"),
    );
    assert.ok(
      logRecords.some(
        ([lvl, msg]) =>
          lvl === "error" &&
          msg.includes(`[renderer:${jobRender}] non-fatal encoder diagnostic`),
      ),
    );

    // Unterminated trailing completed JSON flushed on close writes render_results.json before render_finished
    const mp4Name = "c1.mp4";
    const mp4Path = path.join(rendersDir, jobRender, mp4Name);
    fs.writeFileSync(mp4Path, "mp4-data");
    spawned[2].proc.stdout.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          event: "completed",
          renders: [
            {
              output_path: mp4Path,
              candidate_id: "c1",
              status: "SUCCESS",
              qa_passed: true,
              qa_status: "PASS",
            },
          ],
        }),
      ),
    );
    spawned[2].proc.exitCode = 0;
    spawned[2].proc.emit("close", 0);

    assert.strictEqual(reg.hasRenderer(jobRender), false);
    const savedDoc = readRenderResultsDoc(path.join(rendersDir, jobRender));
    assert.strictEqual(savedDoc.last_run.allPassed, true);
    assert.strictEqual(savedDoc.renders[0].filename, mp4Name);

    const finishEv = sentEvents.find(
      ([ch, ev]) => ch === "vod:render-event" && ev.event === "render_finished",
    );
    assert.ok(finishEv && finishEv[1].allPassed === true);

    // saveRenderCopy succeeds when approved and rejects unapproved outputs
    const destCopy = path.join(tmpDir, "approved_copy.mp4");
    const copyRes = await handlers.get("vod:save-render-copy")(null, {
      jobId: jobRender,
      filename: mp4Name,
      destinationPath: destCopy,
    });
    assert.strictEqual(copyRes.qa_passed, true);
    assert.ok(fs.existsSync(destCopy));

    const badMp4 = "unverified.mp4";
    fs.writeFileSync(path.join(rendersDir, jobRender, badMp4), "bad-mp4");
    await assert.rejects(
      () =>
        handlers.get("vod:save-render-copy")(null, {
          jobId: jobRender,
          filename: badMp4,
          destinationPath: path.join(tmpDir, "blocked.mp4"),
        }),
      /not QA-approved/,
    );

    // 5. vod:cancel-render terminates active renderer and clears registry
    await handlers.get("vod:start-render")(null, {
      jobId: jobRender,
      engine: "ffmpeg",
    });
    assert.strictEqual(reg.hasRenderer(jobRender), true);
    const cancelRenderRes = await handlers.get("vod:cancel-render")(null, {
      jobId: jobRender,
    });
    assert.deepStrictEqual(cancelRenderRes, { ok: true });
    assert.strictEqual(reg.hasRenderer(jobRender), false);
    assert.ok(killedPids.includes(spawned[3].proc.pid));

    // 6. writeRenderResultsDoc atomic write failure preservation & corrupt doc fallback
    const badDir = path.join(rendersDir, jobRender);
    fs.writeFileSync(path.join(badDir, "render_results.json"), "{broken-json");
    assert.strictEqual(readRenderResultsDoc(badDir), null);
    writeRenderResultsDoc(
      badDir,
      jobRender,
      rh.buildRenderCompletionSummary({
        renders: [
          {
            output_path: mp4Path,
            candidate_id: "c1",
            status: "SUCCESS",
            qa_passed: true,
          },
        ],
      }),
    );
    const validRawBeforeFail = fs.readFileSync(
      path.join(badDir, "render_results.json"),
      "utf8",
    );
    assert.strictEqual(readRenderResultsDoc(badDir).job_id, jobRender);

    const failingFs = {
      existsSync: (p) => fs.existsSync(p),
      readFileSync: (p, enc) => fs.readFileSync(p, enc),
      writeFileSync: (p, data, enc) => fs.writeFileSync(p, data, enc),
      renameSync: () => {
        throw new Error("EPERM simulated atomic rename failure");
      },
    };
    assert.throws(
      () =>
        writeRenderResultsDoc(
          badDir,
          jobRender,
          rh.buildRenderCompletionSummary({
            renders: [
              { output_path: mp4Path, status: "FAILED", qa_passed: false },
            ],
          }),
          failingFs,
        ),
      /EPERM simulated atomic rename failure/,
    );
    assert.strictEqual(
      fs.readFileSync(path.join(badDir, "render_results.json"), "utf8"),
      validRawBeforeFail,
    );
  } finally {
    reg.terminateAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Block 4E-5: shared/subtitleUtils preserves 46 exports, shim identity, extractAcousticEvents, and Node/DOM independence", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const sharedPath = path.join(repoRoot, "shared", "subtitleUtils.js");
  const shimPath = path.join(
    repoRoot,
    "src",
    "app",
    "utils",
    "subtitleUtils.js",
  );

  const sharedMod = require(sharedPath);
  const shimMod = require(shimPath);

  const expectedExports = [
    "MIN_CARD_DURATION_SEC",
    "MIN_INTERSECTION_SEC",
    "MIN_WORDS_PER_CARD",
    "MAX_WORDS_PER_CARD",
    "MAX_RECOMMENDED_CHARS",
    "cloneSubtitleCards",
    "extractSpeechSegments",
    "extractAcousticEvents",
    "buildSubtitleCardsFromSpeech",
    "validateSubtitleCard",
    "validateSubtitleCards",
    "createManualSubtitleCard",
    "insertSubtitleCardSorted",
    "updateSubtitleCard",
    "splitSubtitleCard",
    "mergeSubtitleCards",
    "deleteSubtitleCard",
    "resetSubtitleCardToAi",
    "findActiveSubtitleSync",
    "nudgeSubtitleCardTiming",
    "resolveSplitTargetSec",
    "suggestManualCardBounds",
    "getSubtitleCardWarnings",
    "projectSubtitleCardsForHandoff",
    "CARD_END_HOLD_SEC",
    "MAX_WORD_DISPLAY_SEC",
    "WORDLESS_MAX_SEC_PER_WORD",
    "WORDLESS_MIN_DISPLAY_SEC",
    "WHISPER_TIMESTAMP_BIAS_SEC",
    "MIN_WORD_DURATION_SEC",
    "sanitizeTimedWords",
    "wordTimingShiftSec",
    "cardTimingCorrected",
    "effectiveWordEndSec",
    "cardDisplayEndSec",
    "wordsAlignWithText",
    "normalizeSubtitleCardsForDisplay",
    "shiftSubtitleCards",
    "SNAP_THRESHOLD_SEC",
    "HOOK_KINETIC",
    "collectSpeechOnsets",
    "snapToSpeechOnset",
    "shiftSubtitleCard",
    "applyWordEdit",
    "hookWordKineticState",
    "buildHookWordTimings",
  ];

  assert.strictEqual(Object.keys(sharedMod).length, 46);
  assert.deepStrictEqual(
    Object.keys(sharedMod).sort(),
    [...expectedExports].sort(),
  );
  assert.strictEqual(
    shimMod,
    sharedMod,
    "Compatibility shim must return exact same module object",
  );
  for (const key of expectedExports) {
    assert.strictEqual(
      shimMod[key],
      sharedMod[key],
      `Shim export mismatch for ${key}`,
    );
  }

  // Verify shared/subtitleUtils.js loads cleanly in isolated VM with zero browser/DOM/React/Electron globals
  const vm = require("vm");
  const sharedSrc = fs.readFileSync(sharedPath, "utf8");
  const sandbox = { module: { exports: {} }, exports: {} };
  vm.runInNewContext(sharedSrc, sandbox);
  assert.strictEqual(Object.keys(sandbox.module.exports).length, 46);

  // Direct extractAcousticEvents coverage (top-level, nested intervals, combined, empty/invalid inputs)
  assert.deepStrictEqual(sharedMod.extractAcousticEvents(null), []);
  assert.deepStrictEqual(sharedMod.extractAcousticEvents({}), []);
  assert.deepStrictEqual(sharedMod.extractAcousticEvents("not-an-object"), []);
  const topEv = { type: "siren", start_sec: 1.0, end_sec: 3.0 };
  const ivEv1 = { type: "gunshot", start_sec: 12.0, end_sec: 12.4 };
  const ivEv2 = { type: "scream", start_sec: 18.0, end_sec: 19.2 };
  assert.deepStrictEqual(
    sharedMod.extractAcousticEvents({
      acoustic_events: [topEv],
      intervals: [
        null,
        { acoustic_events: [ivEv1] },
        { speech_segments: [] },
        { acoustic_events: [ivEv2] },
      ],
    }),
    [topEv, ivEv1, ivEv2],
  );

  // Verify electron/review_helpers.js imports directly from ../shared/subtitleUtils rather than src/app/
  const reviewHelpersSrc = fs.readFileSync(
    path.join(repoRoot, "electron", "review_helpers.js"),
    "utf8",
  );
  assert.ok(reviewHelpersSrc.includes("require('../shared/subtitleUtils')"));
  assert.ok(!reviewHelpersSrc.includes("src/app/utils/subtitleUtils"));

  // Functional check through both sharedMod and shimMod
  assert.strictEqual(
    sharedMod.validateSubtitleCards([
      { id: "s1", start_sec: 1, end_sec: 2, text: "GAS", source: "manual" },
    ]),
    true,
  );
  assert.strictEqual(
    shimMod.findActiveSubtitleSync(
      [{ id: "s1", start_sec: 1, end_sec: 2, text: "GAS", source: "manual" }],
      1.5,
    ).activeCardId,
    "s1",
  );
});

// ---- Block 4E-6: Type-Safe Electron IPC Client & Runtime Contract Validation ----

test("Block 4E-6: electron-api.d.ts, preload.js, and electronClient cover all 56 properties with zero raw UI calls", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const preloadSrc = fs.readFileSync(
    path.join(repoRoot, "electron", "preload.js"),
    "utf8",
  );
  const dtsSrc = fs.readFileSync(
    path.join(repoRoot, "src", "types", "electron-api.d.ts"),
    "utf8",
  );
  const client = require(
    path.join(repoRoot, "src", "app", "utils", "electronClient"),
  );

  const expectedPreloadProps = [
    "openFileDialog",
    "probeVideo",
    "importVod",
    "listVods",
    "deleteVodRecord",
    "getThumbnailData",
    "getAppInfo",
    "startAnalysis",
    "cancelAnalysis",
    "pauseAnalysis",
    "getActiveAnalysis",
    "getTriageLedger",
    "getDetailedEvidence",
    "getVisualEvidence",
    "getCandidateHighlights",
    "getAnalysisStatus",
    "getReviewState",
    "saveReviewState",
    "exportRendererHandoff",
    "getRendererHandoff",
    "getVideoUrl",
    "selectBgmFile",
    "startRender",
    "cancelRender",
    "getRenderOutputs",
    "revealRenderOutput",
    "saveRenderCopy",
    "onRenderEvent",
    "onAnalysisEvent",
    "onMenuImportVod",
    "getColabAuthStatus",
    "getColabDriveStatus",
    "setColabDriveBackupEnabled",
    "setupColabDriveFolder",
    "saveColabOAuthConfig",
    "startColabOAuth",
    "getColabManualAuthUrl",
    "completeColabOAuthCode",
    "logoutColab",
    "startColabAnalysis",
    "cancelColabAnalysis",
    "getActiveColabJob",
    "getLastColabProgress",
    "cleanupColabRuntime",
    "getColabBackend",
    "setColabBackend",
    "getColabVlmModel",
    "setColabVlmModel",
    "getColabWhisperModel",
    "setColabWhisperModel",
    "getColabCliStatus",
    "logoutColabCli",
    "reconcileColabJob",
    "reattachColabJob",
    "stopOrphanedRuntime",
    "getStartupReconciliation",
  ];
  assert.strictEqual(expectedPreloadProps.length, 56);

  // Extract exposed keys from contextBridge.exposeInMainWorld('electronAPI', { ... })
  const bridgeBlockMatch = preloadSrc.match(
    /exposeInMainWorld\('electronAPI',\s*\{([\s\S]*?)\n\}\);/,
  );
  assert.ok(
    bridgeBlockMatch,
    "Expected electronAPI bridge block in preload.js",
  );
  const preloadKeys = [];
  for (const line of bridgeBlockMatch[1].split(/\r?\n/)) {
    const m = line.match(/^\s{2}([a-zA-Z0-9_]+):/);
    if (m) preloadKeys.push(m[1]);
  }
  assert.deepStrictEqual(
    [...preloadKeys].sort(),
    [...expectedPreloadProps].sort(),
  );

  // Extract interface ElectronAPI methods from electron-api.d.ts
  const dtsBlockMatch = dtsSrc.match(
    /export interface ElectronAPI \{([\s\S]*?)\n\}/,
  );
  assert.ok(
    dtsBlockMatch,
    "Expected export interface ElectronAPI in electron-api.d.ts",
  );
  const dtsKeys = [];
  for (const line of dtsBlockMatch[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    const m = trimmed.match(/^([a-zA-Z0-9_]+)\s*\(/);
    if (m) dtsKeys.push(m[1]);
  }
  assert.deepStrictEqual([...dtsKeys].sort(), [...expectedPreloadProps].sort());

  // Verify electronClient exposes all 49 methods plus contract utilities
  for (const prop of expectedPreloadProps) {
    assert.strictEqual(
      typeof client[prop],
      "function",
      `electronClient missing ${prop}`,
    );
  }
  assert.strictEqual(typeof client.createElectronClient, "function");
  assert.strictEqual(typeof client.ElectronIpcError, "function");
  assert.strictEqual(typeof client.wrapIpcError, "function");
  assert.strictEqual(typeof client.isBridgeAvailable, "function");

  // Verify zero remaining raw window.electronAPI calls in migrated src/app/ consumers
  const scanDirs = [
    path.join(repoRoot, "src", "app", "App.jsx"),
    path.join(repoRoot, "src", "app", "views"),
    path.join(repoRoot, "src", "app", "components"),
  ];
  for (const target of scanDirs) {
    const stat = fs.statSync(target);
    const files = stat.isDirectory()
      ? fs
          .readdirSync(target, { recursive: true })
          .map((f) => path.join(target, f))
          .filter((p) => /\.[jt]sx?$/.test(p) && fs.statSync(p).isFile())
      : [target];
    for (const fp of files) {
      const text = fs.readFileSync(fp, "utf8");
      assert.ok(
        !text.includes("electronAPI"),
        `Unexpected raw electronAPI reference in ${path.relative(repoRoot, fp)}`,
      );
    }
  }
});

test("Block 4E-6: electronClient validates runtime contracts, fallbacks, fail-closed actions, and nested boundaries", async () => {
  const {
    createElectronClient,
    ERROR_CODES,
  } = require("../../src/app/utils/electronClient");

  // 1. Bridge absent: approved read fallbacks succeed, mutating/dialog/probe calls fail closed
  const noBridge = createElectronClient({ getBridge: () => undefined });
  assert.strictEqual(noBridge.isBridgeAvailable(), false);
  assert.deepStrictEqual(await noBridge.listVods(), []);
  assert.deepStrictEqual(await noBridge.getRenderOutputs("job_1"), []);
  assert.deepStrictEqual(await noBridge.getActiveAnalysis({ vodId: "v1" }), {
    isAnalyzing: false,
    active: false,
    jobId: null,
    vodId: null,
  });
  assert.deepStrictEqual(await noBridge.getAppInfo(), {
    version: "dev",
    dataDir: "--",
    mediaDir: "--",
    ffprobeAvailable: false,
  });
  assert.strictEqual(await noBridge.getThumbnailData("v1"), null);
  assert.strictEqual(await noBridge.getTriageLedger("job_1"), null);
  assert.strictEqual(await noBridge.getAnalysisStatus("job_1"), null);
  assert.strictEqual(await noBridge.getRendererHandoff("job_1"), null);
  assert.deepStrictEqual(await noBridge.getReviewState("job_1"), {
    version: 1,
    job_id: "job_1",
    updated_at: null,
    candidates: {},
  });
  assert.strictEqual(
    noBridge.getVideoUrl("vod a/b"),
    "vod-media://vod/vod%20a%2Fb",
  );
  assert.throws(
    () => noBridge.getVideoUrl("   "),
    (err) => err.code === ERROR_CODES.INVALID_ARGUMENT,
  );

  for (const call of [
    () => noBridge.openFileDialog(),
    () => noBridge.probeVideo("a.mp4"),
    () => noBridge.importVod("a.mp4"),
    () => noBridge.deleteVodRecord("v1"),
    () => noBridge.startAnalysis({ vodId: "v1", vodPath: "a.mp4" }),
    () => noBridge.cancelAnalysis("job_1"),
    () => noBridge.pauseAnalysis("job_1"),
    () =>
      noBridge.saveReviewState("job_1", {
        version: 1,
        job_id: "job_1",
        candidates: {},
      }),
    () => noBridge.exportRendererHandoff("job_1", {}),
    () => noBridge.selectBgmFile(),
    () => noBridge.startRender({ jobId: "job_1" }),
    () => noBridge.cancelRender("job_1"),
    () => noBridge.revealRenderOutput({ jobId: "job_1" }),
    () => noBridge.saveRenderCopy({ jobId: "job_1", filename: "a.mp4" }),
  ]) {
    await assert.rejects(
      call,
      (err) => err.code === ERROR_CODES.BRIDGE_UNAVAILABLE,
    );
  }

  // Missing method on existing bridge -> METHOD_UNAVAILABLE for mutating
  const emptyBridge = createElectronClient({ getBridge: () => ({}) });
  assert.strictEqual(emptyBridge.isBridgeAvailable(), true);
  await assert.rejects(
    () => emptyBridge.importVod("a.mp4"),
    (err) => err.code === ERROR_CODES.METHOD_UNAVAILABLE,
  );
  assert.deepStrictEqual(await emptyBridge.listVods(), []);

  // 2. Active bridge responses, strict schemas, legacy compatibility, cancellations, and rejections
  const validProbe = {
    duration: 120.5,
    width: 1920,
    height: 1080,
    fps: 60,
    videoCodec: "h264",
    audioCodec: null,
    audioChannels: null,
    audioSampleRate: Number.NaN,
    fileSize: 1024,
    formatName: null,
  };
  const validOutput = {
    filename: "c1.mp4",
    filePath: "D:/out/c1.mp4",
    sizeBytes: 5000,
    createdAt: "2026-11-27T00:00:00Z",
    candidate_id: "c1",
    status: "SUCCESS",
    encoder: "h264_qsv",
    engine: "ffmpeg",
    bgm_applied: false,
    qa_passed: true,
    qa_status: "PASS",
    failed_gates: [],
    seven_gates: {
      gate_1_container_and_codec: { status: "PASS", passed: true },
      gate_7_duration: { status: "PASS", passed: true, mode: "production" },
    },
    approved_export_eligible: true,
    extraFutureField: 42,
  };

  let mockHandlers = {};
  const client = createElectronClient({ getBridge: () => mockHandlers });

  // listVods valid (empty + legacy partial meta + extra unknown field) & malformed
  mockHandlers.listVods = async () => [];
  assert.deepStrictEqual(await client.listVods(), []);
  mockHandlers.listVods = async () => [
    {
      id: "v_legacy",
      originalName: "old.mp4",
      hasThumbnail: false,
      meta: null,
      legacyTag: "ok",
    },
    {
      id: "v_partial",
      originalName: "part.mp4",
      hasThumbnail: true,
      meta: { fileSize: 999 },
      analysisJobs: [
        {
          jobId: "job_v_partial_1",
          status: "COMPLETED",
          updatedAt: null,
          hasCandidateResults: true,
          needsRecovery: false,
        },
      ],
    },
  ];
  assert.strictEqual((await client.listVods()).length, 2);
  assert.strictEqual(
    (await client.listVods())[1].analysisJobs[0].jobId,
    "job_v_partial_1",
  );
  for (const bad of [
    null,
    {},
    [{ id: "", originalName: "x", hasThumbnail: false }],
    [{ id: "v1", originalName: "x" }],
    [
      {
        id: "v1",
        originalName: "x",
        hasThumbnail: true,
        meta: { duration: Infinity },
      },
    ],
    [
      {
        id: "v1",
        originalName: "x",
        hasThumbnail: true,
        analysisJobs: [
          {
            jobId: "../job",
            status: "COMPLETED",
            updatedAt: null,
            hasCandidateResults: true,
            needsRecovery: false,
          },
        ],
      },
    ],
  ]) {
    mockHandlers.listVods = async () => bad;
    await assert.rejects(
      () => client.listVods(),
      (err) => err.code === ERROR_CODES.MALFORMED_RESPONSE,
    );
  }
  // Backend rejection is NOT hidden into []
  mockHandlers.listVods = async () => {
    throw new Error("disk read failure");
  };
  await assert.rejects(
    () => client.listVods(),
    (err) =>
      err.code === ERROR_CODES.IPC_REJECTED &&
      err.message === "disk read failure",
  );

  // getRenderOutputs valid & malformed
  mockHandlers.getRenderOutputs = async () => [validOutput];
  assert.strictEqual((await client.getRenderOutputs("job_1")).length, 1);
  for (const bad of [
    null,
    {},
    [{}],
    [{ ...validOutput, sizeBytes: -1 }],
    [{ ...validOutput, failed_gates: [123] }],
    [{ ...validOutput, seven_gates: [] }],
  ]) {
    mockHandlers.getRenderOutputs = async () => bad;
    await assert.rejects(
      () => client.getRenderOutputs("job_1"),
      (err) => err.code === ERROR_CODES.MALFORMED_RESPONSE,
    );
  }
  mockHandlers.getRenderOutputs = async () => {
    throw new Error("scan failed");
  };
  await assert.rejects(
    () => client.getRenderOutputs("job_1"),
    (err) => err.code === ERROR_CODES.IPC_REJECTED,
  );

  // probeVideo valid (silent + NaN audioSampleRate quirk) & malformed
  mockHandlers.probeVideo = async () => validProbe;
  assert.strictEqual((await client.probeVideo("x.mp4")).width, 1920);
  mockHandlers.probeVideo = async () => ({ duration: 10 });
  await assert.rejects(
    () => client.probeVideo("x.mp4"),
    (err) => err.code === ERROR_CODES.MALFORMED_RESPONSE,
  );

  // importVod duplicate=false requires full meta, duplicate=true tolerates legacy meta
  mockHandlers.importVod = async () => ({
    duplicate: false,
    vod: {
      id: "v1",
      originalName: "a.mp4",
      storedPath: "D:/a.mp4",
      status: "imported",
      meta: validProbe,
    },
  });
  assert.strictEqual((await client.importVod("a.mp4")).duplicate, false);
  mockHandlers.importVod = async () => ({
    duplicate: true,
    vod: { id: "v_dup", originalName: "old.mp4", meta: { fileSize: 500 } },
  });
  assert.strictEqual((await client.importVod("a.mp4")).duplicate, true);
  mockHandlers.importVod = async () => ({
    duplicate: false,
    vod: {
      id: "v1",
      originalName: "a.mp4",
      storedPath: "D:/a.mp4",
      status: "imported",
      meta: { fileSize: 500 },
    },
  });
  await assert.rejects(
    () => client.importVod("a.mp4"),
    (err) => err.code === ERROR_CODES.MALFORMED_RESPONSE,
  );

  // getActiveAnalysis strict parity
  mockHandlers.getActiveAnalysis = async () => ({
    isAnalyzing: true,
    active: true,
    jobId: "job_1",
    vodId: null,
  });
  assert.strictEqual(
    (await client.getActiveAnalysis({ jobId: "job_1" })).active,
    true,
  );
  for (const bad of [
    { isAnalyzing: true, jobId: "job_1", vodId: null },
    { active: true, jobId: "job_1", vodId: null },
    { isAnalyzing: true, active: false, jobId: "job_1", vodId: null },
    { isAnalyzing: true, active: true, jobId: null, vodId: null },
    { isAnalyzing: false, active: false },
  ]) {
    mockHandlers.getActiveAnalysis = async () => bad;
    await assert.rejects(
      () => client.getActiveAnalysis(),
      (err) => err.code === ERROR_CODES.MALFORMED_RESPONSE,
    );
  }

  // getAnalysisStatus completed_chunk_indices
  for (const okCp of [
    null,
    { job_id: "j1", vod_id: "v1", status: "RUNNING" },
    {
      job_id: "j1",
      vod_id: "v1",
      status: "RUNNING",
      completed_chunk_indices: [],
    },
    {
      job_id: "j1",
      vod_id: "v1",
      status: "COMPLETED",
      completed_chunk_indices: [0, 1],
    },
  ]) {
    mockHandlers.getAnalysisStatus = async () => okCp;
    await client.getAnalysisStatus("j1");
  }
  for (const badIdx of [null, [-1], [1.5], ["0"], {}]) {
    mockHandlers.getAnalysisStatus = async () => ({
      job_id: "j1",
      vod_id: "v1",
      status: "RUNNING",
      completed_chunk_indices: badIdx,
    });
    await assert.rejects(
      () => client.getAnalysisStatus("j1"),
      (err) => err.code === ERROR_CODES.MALFORMED_RESPONSE,
    );
  }

  // getReviewState exact nullable + opaque inner card rules + non-mutation
  const validReview = {
    version: 1,
    job_id: "job_1",
    updated_at: null,
    candidates: {
      c_empty: {},
      c_nulls: {
        status: null,
        trim_start_sec: null,
        trim_end_sec: null,
        crop_offset_x: null,
        notes: null,
      },
      c_custom: {
        status: "APPROVED",
        trim_start_sec: 1,
        trim_end_sec: 10,
        crop_offset_x: 0.5,
        notes: "nice chase",
        futureField: { nested: true },
        subtitle_cards: [
          {
            id: "s1",
            text: "HALO",
            start_sec: 2.0,
            end_sec: 4.0,
            legacyVersion: 1,
          },
        ],
      },
      c_cleared: { subtitle_cards: [] },
    },
  };
  const snapshotBefore = JSON.stringify(validReview);
  mockHandlers.getReviewState = async () => validReview;
  assert.strictEqual((await client.getReviewState("job_1")).job_id, "job_1");
  assert.strictEqual(JSON.stringify(validReview), snapshotBefore);

  for (const badCand of [
    "not-obj",
    { status: "" },
    { status: 0 },
    { status: false },
    { status: "MAYBE" },
    { trim_start_sec: Number.NaN },
    { trim_start_sec: -1 },
    { trim_start_sec: 10, trim_end_sec: 5 },
    { crop_offset_x: 1.5 },
    { notes: 123 },
    { subtitle_cards: null },
    { subtitle_cards: "bad" },
    { subtitle_cards: [null] },
  ]) {
    mockHandlers.getReviewState = async () => ({
      version: 1,
      job_id: "job_1",
      candidates: { c1: badCand },
    });
    await assert.rejects(
      () => client.getReviewState("job_1"),
      (err) => err.code === ERROR_CODES.MALFORMED_RESPONSE,
    );
  }

  // getRendererHandoff nested crop_9_16 & subtitle_cards
  mockHandlers.getRendererHandoff = async () => ({
    job_id: "job_1",
    approved_candidates: [
      {
        candidate_id: "c1",
        trim_start_sec: 1,
        trim_end_sec: 20,
        crop_9_16: null,
      },
      {
        candidate_id: "c2",
        trim_start_sec: 25,
        trim_end_sec: 45,
        crop_9_16: {
          x_offset_pct: 0.5,
          top_band_px: 460,
          center_band_px: 1000,
          bottom_band_px: 460,
        },
        subtitle_cards: [
          {
            id: "s1",
            text: "GAS",
            startFrame: 0,
            endFrame: 60,
            source: "manual",
            words: [],
          },
        ],
      },
    ],
  });
  assert.strictEqual(
    (await client.getRendererHandoff("job_1")).approved_candidates.length,
    2,
  );
  for (const badHandoff of [
    { job_id: "job_1", approved_candidates: [] },
    {
      job_id: "job_1",
      approved_candidates: [
        {
          candidate_id: "c1",
          trim_start_sec: 1,
          trim_end_sec: 10,
          crop_9_16: { top_band_px: 300 },
        },
      ],
    },
    {
      job_id: "job_1",
      approved_candidates: [
        {
          candidate_id: "c1",
          trim_start_sec: 1,
          trim_end_sec: 10,
          subtitle_cards: null,
        },
      ],
    },
    {
      job_id: "job_1",
      approved_candidates: [
        {
          candidate_id: "c1",
          trim_start_sec: 1,
          trim_end_sec: 10,
          subtitle_cards: [
            { id: "s1", text: "x", startFrame: 10, endFrame: 10 },
          ],
        },
      ],
    },
  ]) {
    mockHandlers.getRendererHandoff = async () => badHandoff;
    await assert.rejects(
      () => client.getRendererHandoff("job_1"),
      (err) => err.code === ERROR_CODES.MALFORMED_RESPONSE,
    );
  }

  // Cancellations, business refusals, and QA fail-closed response checks
  mockHandlers.openFileDialog = async () => null;
  assert.strictEqual(await client.openFileDialog(), null);
  mockHandlers.selectBgmFile = async () => ({ canceled: true });
  assert.deepStrictEqual(await client.selectBgmFile(), { canceled: true });
  mockHandlers.cancelAnalysis = async () => ({
    ok: false,
    jobId: "job_1",
    status: "COMPLETED",
    error: "Already completed",
  });
  assert.strictEqual((await client.cancelAnalysis("job_1")).ok, false);
  mockHandlers.saveRenderCopy = async () => ({ ok: false, canceled: true });
  assert.deepStrictEqual(
    await client.saveRenderCopy({ jobId: "job_1", filename: "a.mp4" }),
    { ok: false, canceled: true },
  );
  mockHandlers.saveRenderCopy = async () => ({
    ok: true,
    destinationPath: "D:/x.mp4",
    filename: "x.mp4",
    qa_passed: false,
  });
  await assert.rejects(
    () => client.saveRenderCopy({ jobId: "job_1", filename: "x.mp4" }),
    (err) => err.code === ERROR_CODES.MALFORMED_RESPONSE,
  );
});

test("Block 4E-6: wrapIpcError preserves exact .cause and never throws on adversarial rejection values", async () => {
  const {
    createElectronClient,
    wrapIpcError,
    ElectronIpcError,
    ERROR_CODES,
  } = require("../../src/app/utils/electronClient");

  const existing = new ElectronIpcError(
    ERROR_CODES.MALFORMED_RESPONSE,
    "probeVideo",
    "keep me",
  );
  assert.strictEqual(wrapIpcError("probeVideo", existing), existing);

  const circular = { name: "circ" };
  circular.self = circular;
  const throwingGetters = {
    get message() {
      throw new Error("getter boom");
    },
    get error() {
      throw new Error("error getter boom");
    },
    toJSON() {
      throw new Error("toJSON boom");
    },
    [Symbol.toPrimitive]() {
      throw new Error("toPrimitive boom");
    },
    get [Symbol.toStringTag]() {
      throw new Error("toStringTag boom");
    },
  };
  const revoked = Proxy.revocable({ a: 1 }, {});
  revoked.revoke();
  const hostileInstanceof = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error("getPrototypeOf trap boom");
      },
    },
  );
  Object.defineProperty(throwingGetters, Symbol.hasInstance, {
    value() {
      throw new Error("hasInstance boom");
    },
  });

  const hostileCases = [
    new Error("backend boom"),
    "string rejection",
    "   ",
    null,
    undefined,
    { message: "obj msg" },
    { error: "obj err" },
    { id: 1, big: BigInt(42) },
    circular,
    throwingGetters,
    revoked.proxy,
    hostileInstanceof,
    Symbol("sym_err"),
  ];

  for (const val of hostileCases) {
    const wrapped = wrapIpcError("importVod", val);
    assert.ok(wrapped instanceof ElectronIpcError);
    assert.strictEqual(wrapped.code, ERROR_CODES.IPC_REJECTED);
    assert.strictEqual(wrapped.method, "importVod");
    assert.strictEqual(wrapped.cause, val);
    assert.strictEqual(typeof wrapped.message, "string");
    assert.ok(wrapped.message.length > 0);

    const client = createElectronClient({
      getBridge: () => ({
        importVod: async () => {
          throw val;
        },
      }),
    });
    await assert.rejects(
      () => client.importVod("a.mp4"),
      (err) =>
        err instanceof ElectronIpcError &&
        err.code === ERROR_CODES.IPC_REJECTED &&
        err.cause === val,
    );
  }
});

test("Block 4E-6: subscription lifecycle covers all 3 channels, malformed unsub, throwing cleanup, and reporting failures", () => {
  const {
    createElectronClient,
    ERROR_CODES,
  } = require("../../src/app/utils/electronClient");

  // 1. Bridge absent -> no listener registered, idempotent cleanup, metadata false/null
  const noBridge = createElectronClient({ getBridge: () => undefined });
  for (const subMethod of [
    "onAnalysisEvent",
    "onRenderEvent",
    "onMenuImportVod",
  ]) {
    assert.throws(
      () => noBridge[subMethod]("not-a-fn"),
      (err) => err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    const unsub = noBridge[subMethod](() => {});
    assert.strictEqual(unsub.hasUnsubscribeHandle, false);
    assert.strictEqual(unsub.physicalRemovalSucceeded, false);
    assert.strictEqual(unsub.contractViolation, null);
    assert.strictEqual(unsub.reportingError, null);
    unsub();
    unsub();
  }

  // 2. Normal 3-channel lifecycle preserving payload args & <= 1 physical listener across cycles
  for (const [subMethod, sampleArgs] of [
    [
      "onAnalysisEvent",
      [{ event: "progress", data: { job_id: "j1", percent: 50 } }],
    ],
    ["onRenderEvent", [{ event: "progress", candidate_id: "c1", percent: 80 }]],
    ["onMenuImportVod", [{ senderId: 1 }]],
  ]) {
    let listeners = [];
    let unsubCalls = 0;
    const bridge = {
      [subMethod]: (fn) => {
        listeners.push(fn);
        return () => {
          unsubCalls++;
          listeners = listeners.filter((l) => l !== fn);
        };
      },
    };
    const client = createElectronClient({ getBridge: () => bridge });
    const received = [];
    const unsub = client[subMethod]((...args) => received.push(args));
    assert.strictEqual(listeners.length, 1);
    assert.strictEqual(unsub.hasUnsubscribeHandle, true);
    assert.strictEqual(unsub.physicalRemovalSucceeded, false);
    listeners[0](...sampleArgs);
    assert.deepStrictEqual(received, [sampleArgs]);

    unsub();
    assert.strictEqual(unsub.physicalRemovalSucceeded, true);
    assert.strictEqual(listeners.length, 0);
    assert.strictEqual(unsubCalls, 1);
    // Repeated cleanup is strict no-op
    unsub();
    assert.strictEqual(unsubCalls, 1);
  }

  // 3. Registration attaches listener then throws synchronously -> callback becomes inert
  let leakedListener = null;
  let postThrowFired = false;
  const throwingRegClient = createElectronClient({
    getBridge: () => ({
      onAnalysisEvent: (fn) => {
        leakedListener = fn;
        throw new Error("attach fail");
      },
    }),
  });
  assert.throws(
    () =>
      throwingRegClient.onAnalysisEvent(() => {
        postThrowFired = true;
      }),
    (err) =>
      err.code === ERROR_CODES.IPC_REJECTED && err.message === "attach fail",
  );
  assert.strictEqual(typeof leakedListener, "function");
  leakedListener({ event: "progress" });
  assert.strictEqual(postThrowFired, false);

  // 4. Malformed non-function unsubscribe -> reported violation, inert after cleanup, physicalRemovalSucceeded=false
  const violations = [];
  let dangling = null;
  let cbCount = 0;
  const badUnsubClient = createElectronClient({
    getBridge: () => ({
      onRenderEvent: (fn) => {
        dangling = fn;
        return { notCallable: true };
      },
    }),
    onContractViolation: (err) => violations.push(err),
  });
  const badHandle = badUnsubClient.onRenderEvent(() => {
    cbCount++;
  });
  assert.strictEqual(badHandle.hasUnsubscribeHandle, false);
  assert.strictEqual(badHandle.physicalRemovalSucceeded, false);
  assert.strictEqual(
    badHandle.contractViolation.code,
    ERROR_CODES.MALFORMED_RESPONSE,
  );
  assert.strictEqual(violations.length, 1);
  dangling({ event: "progress" });
  assert.strictEqual(cbCount, 1);
  badHandle();
  badHandle();
  dangling({ event: "completed" });
  assert.strictEqual(cbCount, 1);
  assert.strictEqual(badHandle.physicalRemovalSucceeded, false);

  // 5. Valid unsub throws + onContractViolation throws + fallback console.error throws -> cleanup never throws
  let unsubInvokeCount = 0;
  let throwCbCount = 0;
  let dangling2 = null;
  const origConsoleError = console.error;
  console.error = () => {
    throw new Error("console sink broken");
  };
  try {
    const throwingUnsubClient = createElectronClient({
      getBridge: () => ({
        onMenuImportVod: (fn) => {
          dangling2 = fn;
          return () => {
            unsubInvokeCount++;
            throw new Error("unsub crash");
          };
        },
      }),
      onContractViolation: () => {
        throw new Error("reporter crash");
      },
    });
    const h = throwingUnsubClient.onMenuImportVod(() => {
      throwCbCount++;
    });
    assert.strictEqual(h.hasUnsubscribeHandle, true);
    h();
    h();
    assert.strictEqual(unsubInvokeCount, 1);
    assert.strictEqual(h.physicalRemovalSucceeded, false);
    assert.strictEqual(h.contractViolation.code, ERROR_CODES.IPC_REJECTED);
    assert.strictEqual(h.reportingError.message, "reporter crash");
    dangling2({});
    assert.strictEqual(throwCbCount, 0);
  } finally {
    console.error = origConsoleError;
  }
});

test("Block 4E-6: migrated JSX views load cleanly via Babel without bridge and Library catches thumbnail errors", async () => {
  const { MemoryRouter } = require("react-router-dom");
  const AppComp = loadJsxComponentForTest("../../src/app/App.jsx");
  assert.strictEqual(
    typeof AppComp,
    "function",
    "App.jsx must compile cleanly and export component function",
  );
  for (const viewRel of [
    "../../src/app/views/Dashboard.jsx",
    "../../src/app/views/ImportVod.jsx",
    "../../src/app/views/Library.jsx",
    "../../src/app/views/Settings.jsx",
  ]) {
    const Comp = loadJsxComponentForTest(viewRel);
    const html = renderToStaticMarkup(
      React.createElement(MemoryRouter, null, React.createElement(Comp)),
    );
    assert.ok(
      typeof html === "string" && html.length > 0,
      `Expected markup for ${viewRel}`,
    );
  }
  const librarySrc = fs.readFileSync(
    path.join(__dirname, "../../src/app/views/Library.jsx"),
    "utf8",
  );
  assert.ok(
    librarySrc.includes(".catch("),
    "Library.jsx must explicitly catch thumbnail IPC rejections",
  );
  const appSrc = fs.readFileSync(
    path.join(__dirname, "../../src/app/App.jsx"),
    "utf8",
  );
  assert.ok(
    appSrc.includes("return onMenuImportVod("),
    "App.jsx must return unsubscribe cleanup directly",
  );
});

test("Stage 4F Phase 2: smoke_runner QA verdict (B1/B2/B3), real-profile guard, and Windows preflight", () => {
  const Module = require("module");
  const smokePath = require.resolve("../../electron/smoke_runner");
  delete require.cache[smokePath];
  const origLoad = Module._load;
  Module._load = (req, parent, isMain) => (req === "electron" ? { app: {} } : origLoad.call(this, req, parent, isMain));

  let smoke;
  try {
    smoke = require(smokePath);
  } finally {
    Module._load = origLoad;
    delete require.cache[smokePath];
  }

  // B1/B2/B3: extractRenderQaVerdict reads renders array, enforces last_run.allPassed & 7 gates
  assert.strictEqual(smoke.extractRenderQaVerdict(null, "moment_pursuit_01").ready, false);
  assert.strictEqual(smoke.extractRenderQaVerdict({ version: 1, renders: [] }, "moment_pursuit_01").ready, false);
  assert.strictEqual(
    smoke.extractRenderQaVerdict(
      {
        version: 1,
        last_run: { allPassed: true },
        renders: [{ candidate_id: "moment_pursuit_01", qa_status: "UNVERIFIED", qa_passed: false }],
      },
      "moment_pursuit_01",
    ).ready,
    false,
  );

  const allPassSevenGates = {
    gate_1_container_and_codec: { status: "PASS", passed: true },
    gate_2_geometry: { status: "PASS", passed: true },
    gate_3_frame_rate: { status: "PASS", passed: true },
    gate_4_audio_compliance: { status: "PASS", passed: true },
    gate_5_watermark: { status: "PASS", passed: true },
    gate_6_subtitles: { status: "PASS", passed: true },
    gate_7_duration: { status: "PASS", passed: true },
  };
  const validDoc = {
    version: 1,
    job_id: "job_test_smoke",
    updated_at: "2026-12-06T00:00:00.000Z",
    last_run: { totalCount: 1, passedCount: 1, failedCount: 0, allPassed: true, status: "COMPLETED" },
    renders: [
      {
        candidate_id: "moment_pursuit_01",
        qa_passed: true,
        qa_status: "PASS",
        failed_gates: [],
        seven_gates: allPassSevenGates,
      },
    ],
  };
  const passVerdict = smoke.extractRenderQaVerdict(validDoc, "moment_pursuit_01");
  assert.strictEqual(passVerdict.ready, true);
  assert.strictEqual(passVerdict.lastRunAllPassed, true);
  assert.strictEqual(passVerdict.sevenGatesPassed, true);
  assert.strictEqual(passVerdict.passed, true);

  // B3: dropping last_run.allPassed fails verdict even if candidate record passed
  const droppedAllPassed = { ...validDoc, last_run: { allPassed: false } };
  assert.strictEqual(smoke.extractRenderQaVerdict(droppedAllPassed, "moment_pursuit_01").passed, false);

  // Profile isolation guard: rejects production Roaming AppData path, accepts isolated tmpdir
  const fakeAppData = path.join("C:", "Users", "Test", "AppData", "Roaming");
  assert.throws(
    () => smoke.assertIsolatedSmokeUserData(path.join(fakeAppData, "side-ai-video-editor"), fakeAppData, "side-ai-video-editor"),
    /Refusing to run smoke test against production userData/,
  );
  const isolated = smoke.assertIsolatedSmokeUserData(path.join(os.tmpdir(), "side-editor-smoke-unit"), fakeAppData, "side-ai-video-editor");
  assert.ok(isolated.includes("side-editor-smoke-unit"));

  // Windows preflight: fails fast when binary is missing on win32, or rejects non-win32 cleanly
  if (process.platform === "win32") {
    assert.throws(
      () => smoke.runSmokePreflight(path.resolve(__dirname, "../.."), () => ({ status: 1 })),
      /missing or failed pre-flight/,
    );
  } else {
    assert.throws(
      () => smoke.runSmokePreflight(path.resolve(__dirname, "../.."), () => ({ status: 1 })),
      /Windows-only/,
    );
  }
});

test("Colab MCP: OAuth safeStorage encryption, token refresh, and TOKEN_EXPIRED failure", async () => {
  const { createColabOAuthManager, ColabAuthError } = require("../../electron/colab/oauth");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-oauth-"));
  const fakeSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from("ENC:" + Buffer.from(s, "utf8").toString("base64"), "utf8"),
    decryptString: (b) => {
      const raw = b.toString("utf8");
      assert.ok(raw.startsWith("ENC:"));
      return Buffer.from(raw.slice(4), "base64").toString("utf8");
    },
  };

  let refreshMode = "ok";
  const oauth = createColabOAuthManager({
    userDataDir: tmpDir,
    safeStorage: fakeSafeStorage,
    fetchFn: async (_url, init) => {
      const body = String(init.body || "");
      if (body.includes("grant_type=authorization_code")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              access_token: "access_1",
              refresh_token: "refresh_1",
              expires_in: 3600,
            }),
        };
      }
      if (refreshMode === "fail") {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: "invalid_grant" }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            access_token: "access_refreshed",
            expires_in: 3600,
          }),
      };
    },
  });

  oauth.saveOAuthConfig({ clientId: "client-123.apps.googleusercontent.com" });
  const { authUrl } = oauth.createManualAuthSession();
  assert.ok(authUrl.includes("scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcolaboratory"));
  const status = await oauth.completeManualCode("code_abc");
  assert.strictEqual(status.authenticated, true);

  // Verify token is encrypted on disk (not plaintext)
  const rawDisk = fs.readFileSync(path.join(tmpDir, "colab-auth.enc"), "utf8");
  assert.ok(!rawDisk.includes("access_1"));
  assert.ok(!rawDisk.includes("refresh_1"));

  assert.strictEqual(await oauth.getValidAccessToken(false), "access_1");
  assert.strictEqual(await oauth.getValidAccessToken(true), "access_refreshed");

  refreshMode = "fail";
  await assert.rejects(
    () => oauth.getValidAccessToken(true),
    (err) => err instanceof ColabAuthError && err.code === "TOKEN_EXPIRED",
  );
  fs.rmSync(tmpDir, { recursive: true, force: true });
});


test("Colab MCP: runtimeManager matches runtimeSpec.accelerator===T4, checks list_sessions, chunks uploads, and cleans up", async () => {
  const { createColabRuntimeManager } = require("../../electron/colab/runtimeManager");
  const { classifyColabError } = require("../../electron/colab/mcpClient");
  assert.strictEqual(classifyColabError("FAILED_PRECONDITION: quota exceeded").code, "FAILED_PRECONDITION");
  assert.strictEqual(classifyColabError("RESOURCE_EXHAUSTED 429").code, "RESOURCE_EXHAUSTED");
  assert.strictEqual(classifyColabError("DEADLINE_EXCEEDED").code, "DEADLINE_EXCEEDED");
  assert.strictEqual(classifyColabError("Out of memory SIGKILL").code, "RUNTIME_CRASH");

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const mcpCalls = [];
  const deleted = [];
  let sessionListMode = "busy";

  const fakeMcp = {
    listRuntimes: async (args) => {
      mcpCalls.push(["list_runtimes", args]);
      return {
        runtimes: [
          {
            name: "runtimes/rt-cpu",
            runtimeSpec: { accelerator: "NONE", shape: "SHAPE_STANDARD", variant: "VARIANT_CPU" },
            connectionInfo: { url: "https://cpu.example", token: "tok_cpu", expireTime: "2026-12-10T00:00:00Z" },
          },
          {
            name: "runtimes/rt-t4-1",
            runtimeSpec: { accelerator: "T4", shape: "SHAPE_STANDARD", variant: "VARIANT_GPU" },
            connectionInfo: { url: "https://rt.example", token: "tok_old", expireTime: "2026-12-10T00:00:00Z" },
          },
        ],
      };
    },
    listSessions: async (args) => {
      mcpCalls.push(["list_sessions", args]);
      assert.strictEqual(args.parent, "runtimes/rt-t4-1");
      return sessionListMode === "busy"
        ? { sessions: [{ name: "runtimes/rt-t4-1/sessions/active" }] }
        : { sessions: [] };
    },
    listRuntimeSpecs: async (args) => {
      mcpCalls.push(["list_runtime_specs", args]);
      return {
        runtimeSpecs: [
          { eligible: true, key: { accelerator: "NONE", shape: "SHAPE_STANDARD", variant: "VARIANT_CPU" } },
          { eligible: true, key: { accelerator: "T4", shape: "SHAPE_STANDARD", variant: "VARIANT_GPU" } },
        ],
      };
    },
    createRuntime: async (args) => {
      mcpCalls.push(["create_runtime", args]);
      assert.strictEqual(args.runtime.runtimeSpec.accelerator, "T4");
      assert.ok(UUID_RE.test(args.requestId), "create_runtime requestId must be UUIDv4");
      return {
        name: "runtimes/rt-t4-new",
        runtimeSpec: args.runtime.runtimeSpec,
        connectionInfo: { url: "https://new.example", token: "tok_new", expireTime: "2026-12-10T00:00:00Z" },
      };
    },
    getRuntime: async (args) => {
      mcpCalls.push(["get_runtime", args]);
      assert.ok(typeof args.name === "string" && args.name.startsWith("runtimes/"));
      return {
        name: args.name,
        connectionInfo: { url: "https://rt.example", token: "tok_fresh", expireTime: "2026-12-10T00:00:00Z" },
      };
    },
    deleteRuntime: async (args) => {
      mcpCalls.push(["delete_runtime", args]);
      assert.ok(typeof args.name === "string" && args.name.startsWith("runtimes/"));
      deleted.push(args.name);
      return {};
    },
  };

  const requests = [];
  const rm = createColabRuntimeManager({
    uploadChunkBytes: 4, // Force multi-chunk upload in test
    fetchFn: async (url, init) => {
      const parsedBody = init.body ? JSON.parse(init.body) : null;
      requests.push({
        url,
        method: init.method,
        token: init.headers["X-Colab-Runtime-Proxy-Token"],
        chunk: parsedBody ? parsedBody.chunk : undefined,
      });
      if (init.headers["X-Colab-Runtime-Proxy-Token"] === "tok_old") {
        return { ok: false, status: 401, text: async () => "expired" };
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => Buffer.from('{"ok":true}', "utf8"),
        text: async () => "{}",
      };
    },
  });

  // Busy T4 runtime -> creates a new T4 runtime
  const rtNew = await rm.ensureT4Runtime(fakeMcp);
  assert.strictEqual(rtNew.reused, false);
  assert.strictEqual(rtNew.runtimeName, "runtimes/rt-t4-new");

  // Idle T4 runtime -> reuses runtimes/rt-t4-1
  sessionListMode = "idle";
  const rtReuse = await rm.ensureT4Runtime(fakeMcp);
  assert.strictEqual(rtReuse.reused, true);
  assert.strictEqual(rtReuse.runtimeName, "runtimes/rt-t4-1");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-rm-"));
  const upFile = path.join(tmpDir, "slice.mp4");
  const downFile = path.join(tmpDir, "candidates.json");
  fs.writeFileSync(upFile, Buffer.from("0123456789")); // 10 bytes -> chunks 1, 2, -1 at 4B/chunk

  const conn2 = await rm.uploadFileToRuntime(
    rtReuse.connectionInfo,
    "slice.mp4",
    upFile,
    () => rm.refreshConnectionInfo(fakeMcp, rtReuse.runtimeName),
  );
  assert.strictEqual(conn2.token, "tok_fresh");
  assert.deepStrictEqual(
    requests.filter((r) => r.method === "PUT" && r.token === "tok_fresh").map((r) => r.chunk),
    [1, 2, -1],
  );

  await rm.downloadFileFromRuntime(conn2, "output/candidates.json", downFile);
  assert.strictEqual(fs.readFileSync(downFile, "utf8"), '{"ok":true}');

  await rm.cleanupAll(fakeMcp);
  assert.deepStrictEqual(deleted.sort(), ["runtimes/rt-t4-1", "runtimes/rt-t4-new"]);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});


test("Colab MCP: colabRunner enforces live MCP wire shapes, PIPELINE_TIMEOUT, VOD_TOO_LONG, and listAnalysisJobs discovery", async () => {
  const { createColabAnalysisRunner } = require("../../electron/colab/colabRunner");
  const { ColabMcpError } = require("../../electron/colab/mcpClient");
  const { listAnalysisJobs } = require("../../electron/ipc/vodIpc");
  const { EventEmitter } = require("events");

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-runner-"));
  const vodPath = path.join(tmpDir, "subslice_180s.mp4");
  fs.writeFileSync(vodPath, Buffer.from("video"));

  const events = [];
  const spawned = [];
  const execCalls = [];
  const createSessionCalls = [];
  const deleteSessionCalls = [];
  let createAttempts = 0;

  const fakeMcp = {
    createSession: async (args) => {
      createSessionCalls.push(args);
      assert.ok(typeof args.parent === "string" && args.parent.startsWith("runtimes/"));
      return { name: `${args.parent}/sessions/sess_live_1` };
    },
    deleteSession: async (args) => {
      deleteSessionCalls.push(args);
      assert.ok(typeof args.name === "string" && args.name.includes("/sessions/"));
      return {};
    },
    executeCode: async (args) => {
      execCalls.push(args);
      assert.ok(typeof args.session === "string" && args.session.includes("/sessions/"));
      assert.strictEqual(args.runtime, undefined);
      assert.strictEqual(args.runtimeName, undefined);
      assert.strictEqual(args.sessionId, undefined);
      assert.ok(UUID_RE.test(args.executionId), `executionId must be UUIDv4: ${args.executionId}`);

      if (execCalls.length === 1 && args.code.includes("subprocess.Popen")) {
        throw new ColabMcpError("RUNTIME_CRASH", "kernel died OOM");
      }
      if (args.code.includes("progress.json")) {
        return {
          stdout: JSON.stringify({
            done: true,
            progress: { stage: "done", percent: 100, message: "Done" },
          }),
        };
      }
      return { stdout: "LAUNCHED pid=123" };
    },
  };

  const fakeRm = {
    ensureT4Runtime: async () => {
      createAttempts += 1;
      return {
        runtimeName: `runtimes/rt_${createAttempts}`,
        connectionInfo: { url: "https://rt.example", token: "tok" },
      };
    },
    refreshConnectionInfo: async () => ({ url: "https://rt.example", token: "tok" }),
    uploadFileToRuntime: async (c) => c,
    downloadFileFromRuntime: async (c, _remote, dest) => {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, "{}");
      return c;
    },
    scheduleIdleCleanup: () => {},
  };

  const runner = createColabAnalysisRunner({
    oauth: { getValidAccessToken: async () => "tok" },
    mcp: fakeMcp,
    runtimeManager: fakeRm,
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    sleepFn: async () => {},
    pollIntervalMs: 1,
    notebookCommit: "6ec21baa",
    spawn: (exe, args) => {
      spawned.push({ exe, script: path.basename(args[0]) });
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });

  // Rejects long un-sliced VODs cleanly
  await assert.rejects(
    () => runner.startColabJob({ vodId: "vod_long", vodPath, durationSec: 1800 }),
    (err) => err instanceof ColabMcpError && err.code === "VOD_TOO_LONG",
  );

  const { ok, jobId } = await runner.startColabJob({
    vodId: "vod_180s",
    vodPath,
    durationSec: 180,
  });
  assert.strictEqual(ok, true);
  assert.ok(jobId.startsWith("job_vod_180s_"));

  for (let i = 0; i < 40; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.strictEqual(createAttempts, 2);
  assert.strictEqual(createSessionCalls.length, 2);
  assert.strictEqual(deleteSessionCalls.length, 2);
  assert.deepStrictEqual(
    spawned.map((s) => s.script),
    ["merge_colab_candidates.py", "import_colab_transcript.py"],
  );
  assert.ok(events.some((e) => e.event === "complete" && e.data.status === "COMPLETED"));

  // Verify listAnalysisJobs discovers the Colab job via checkpoint.json
  const discovered = listAnalysisJobs({ cacheDir: tmpDir, vodId: "vod_180s" });
  assert.strictEqual(discovered.length, 1);
  assert.strictEqual(discovered[0].jobId, jobId);
  assert.strictEqual(discovered[0].status, "COMPLETED");

  // Verify PIPELINE_TIMEOUT when maxPolls expires without .done
  const timeoutEvents = [];
  const timeoutRunner = createColabAnalysisRunner({
    oauth: { getValidAccessToken: async () => "tok" },
    mcp: {
      createSession: async ({ parent }) => ({ name: `${parent}/sessions/s_to` }),
      deleteSession: async () => ({}),
      executeCode: async ({ code }) =>
        code.includes("progress.json")
          ? { stdout: JSON.stringify({ done: false, progress: { stage: "transcribing", percent: 25 } }) }
          : { stdout: "LAUNCHED" },
    },
    runtimeManager: fakeRm,
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => timeoutEvents.push(msg),
    sleepFn: async () => {},
    pollIntervalMs: 1,
    maxPolls: 2,
    notebookCommit: "6ec21baa",
  });
  await timeoutRunner.startColabJob({ vodId: "vod_timeout", vodPath, durationSec: 180 });
  for (let i = 0; i < 40; i++) {
    if (timeoutEvents.some((e) => e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(
    timeoutEvents.some((e) => e.event === "error" && e.data.errorCode === "PIPELINE_TIMEOUT"),
    "Expected PIPELINE_TIMEOUT error event",
  );

  fs.rmSync(tmpDir, { recursive: true, force: true });
});


test("TECH-01-HOOK-ANCHOR: synthesizer, persistence, and EvidenceInspector carry and edit hook_text", () => {
  const { synthesizeCandidates } = require("../../src/app/utils/candidateSynthesizer");
  const { createReviewPersistenceController } = require("../../src/app/utils/reviewPersistence");
  const EvidenceInspector = loadJsxComponentForTest(
    "../../src/app/components/review/EvidenceInspector.jsx",
  );

  const synth = synthesizeCandidates(
    null,
    null,
    null,
    {
      job_id: "job_hook_1",
      candidates: {
        "colab-slice-001": {
          status: "PENDING",
          trim_start_sec: 1,
          trim_end_sec: 20,
          crop_offset_x: 0.5,
          hook_text: "UDAH SAMA-SAMA SUKA TAPI NGGAK ADA KEPASTIAN?",
        },
      },
    },
    {
      candidates: [
        {
          candidate_id: "colab-slice-001",
          scenario: "CONFRONTATION",
          ranking_score: 0.9,
          core_start_sec: 1,
          core_end_sec: 20,
          window_start_sec: 0,
          window_end_sec: 30,
          speech_segments: [],
        },
      ],
    },
  );
  assert.strictEqual(
    synth[0].hook_text,
    "UDAH SAMA-SAMA SUKA TAPI NGGAK ADA KEPASTIAN?",
  );

  let savedPayload = null;
  const persistence = createReviewPersistenceController({
    saveFn: async (_jobId, payload) => {
      savedPayload = payload;
      return { ok: true };
    },
  });
  persistence.scheduleSave("job_hook_1", synth, "colab-slice-001");
  return persistence.flush("job_hook_1").then(() => {
    assert.strictEqual(
      savedPayload.candidates["colab-slice-001"].hook_text,
      "UDAH SAMA-SAMA SUKA TAPI NGGAK ADA KEPASTIAN?",
    );
    const html = renderToStaticMarkup(
      React.createElement(EvidenceInspector, {
        candidate: synth[0],
        onUpdateNotes: () => {},
        onUpdateHookText: () => {},
      }),
    );
    assert.ok(html.includes("Select a candidate") === false);
  });
});

test("Colab CLI (WSL2): toWslPath, sanitizeSessionName, classifyCliError, cliRunner, and colabIpc backend switch", async () => {
  const {
    toWslPath,
    sanitizeSessionName,
    classifyCliError,
    createColabCliClient,
  } = require("../../electron/colab/cliClient");
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { registerColabIpc } = require("../../electron/ipc/colabIpc");
  const { EventEmitter } = require("events");

  // 1. WSL path translation
  assert.strictEqual(toWslPath("C:\\Users\\Ardiansyah\\clip.mp4"), "/mnt/c/Users/Ardiansyah/clip.mp4");
  assert.strictEqual(toWslPath("D:\\SIDE-AI-EDITOR\\My Slice 01\\subslice_180s.mp4"), "/mnt/d/SIDE-AI-EDITOR/My Slice 01/subslice_180s.mp4");
  assert.strictEqual(toWslPath("/mnt/d/already/wsl.mp4"), "/mnt/d/already/wsl.mp4");

  // 2. Session name sanitization
  assert.strictEqual(sanitizeSessionName("job_vod_123_abc"), "side-job-vod-123-abc");

  // 3. Error classification
  assert.strictEqual(classifyCliError("zsh:1: command not found: colab", 127).code, "CLI_NOT_INSTALLED");
  assert.strictEqual(classifyCliError("wsl.exe ENOENT", -1).code, "WSL_MISSING");
  const loginErr = classifyCliError("Please open https://accounts.google.com/o/oauth2/auth?foo=1 to authenticate", 1);
  assert.strictEqual(loginErr.code, "CLI_NOT_LOGGED_IN");
  assert.strictEqual(loginErr.loginUrl, "https://accounts.google.com/o/oauth2/auth?foo=1");
  assert.strictEqual(classifyCliError("FAILED_PRECONDITION: no GPU capacity", 1).code, "FAILED_PRECONDITION");
  assert.strictEqual(classifyCliError("RESOURCE_EXHAUSTED 429", 1).code, "RESOURCE_EXHAUSTED");
  // Sequential jobs: failure detail and stage come from that job's
  // own runtime output, never carried from the previous job
  // (live mxj9937j surfaced mxj8j1k4's byte-identical OOM detail).
  const oomA = classifyCliError("CUDA out of memory. 14.20 GiB allocated job A", 1, { stage: "analyzing" });
  const oomB = classifyCliError("CUDA out of memory. 3.40 GiB allocated job B", 1, { stage: "transcribing" });
  assert.strictEqual(oomA.code, "GPU_OOM");
  assert.strictEqual(oomB.code, "GPU_OOM");
  assert.ok(oomA.detail.includes("job A") && !oomA.detail.includes("job B"));
  assert.ok(oomB.detail.includes("job B") && !oomB.detail.includes("job A"));
  assert.strictEqual(oomA.failedStage, "analyzing");
  assert.strictEqual(oomB.failedStage, "transcribing");
  assert.ok(oomA.message.includes("saat analisis"));
  assert.ok(oomB.message.includes("saat transkripsi"));

  // 4. cliClient command building via mocked wsl.exe spawn
  const wslCalls = [];
  const client = createColabCliClient({
    spawn: (exe, args) => {
      assert.strictEqual(exe, "wsl.exe");
      wslCalls.push(args);
      const proc = new EventEmitter();
      proc.stdin = { write: () => {}, end: () => {} };
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => {
        if (args.join(" ").includes("version")) {
          proc.stdout.emit("data", "Version: 0.8.1\n");
        }
        proc.emit("close", 0);
      });
      return proc;
    },
  });
  const ver = await client.checkCliVersion();
  assert.strictEqual(ver.installed, true);
  assert.strictEqual(ver.version, "0.8.1");
  await client.upload("side-job-1", "D:\\clips\\my clip.mp4", "/content/my clip.mp4");
  const uploadCmd = wslCalls[wslCalls.length - 1][3];
  assert.ok(uploadCmd.includes("'/mnt/d/clips/my clip.mp4'"));

  // 5. cliRunner full mocked lifecycle + cleanup
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-cli-"));
  const vodPath = path.join(tmpDir, "fresh_slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));

  const cliStages = [];
  const events = [];
  const spawned = [];
  const fakeCli = {
    checkWslAvailable: async () => ({ available: true }),
    checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
    newSession: async (s, optsArg) => {
      assert.ok(optsArg.timeoutMs >= 600_000, "new timeout must be >= 10 minutes");
      cliStages.push(["new", s]);
    },
    upload: async (s, _local, remote) => cliStages.push(["upload", s, remote]),
    uploadChunked: async (s, _local, remote) => cliStages.push(["upload", s, remote]),
    install: async (s) => cliStages.push(["install", s]),
    execCode: async (s) => cliStages.push(["exec", s]),
    download: async (s, remote, localDest) => {
      cliStages.push(["download", s, remote]);
      fs.mkdirSync(path.dirname(localDest), { recursive: true });
      if (remote.endsWith("progress.json")) {
        fs.writeFileSync(localDest, JSON.stringify({ stage: "done", percent: 100, message: "Done" }));
      } else {
        writeValidColabArtifact(localDest, path.basename(remote), tmpDir);
      }
    },
    stop: async (s) => cliStages.push(["stop", s]),
  };

  const cliRunner = createColabCliRunner({
    cli: fakeCli,
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    sleepFn: async () => {},
    pollIntervalMs: 1,
    notebookCommit: "bac12611",
    spawn: (_exe, args) => {
      spawned.push(path.basename(args[0]));
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });

  const { ok, jobId } = await cliRunner.startColabJob({
    vodId: "vod_fresh",
    vodPath,
    durationSec: 120,
  });
  assert.strictEqual(ok, true);
  for (let i = 0; i < 40; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(events.some((e) => e.event === "complete" && e.data.backend === "cli-wsl"));
  assert.deepStrictEqual(spawned, ["merge_colab_candidates.py", "import_colab_transcript.py"]);
  assert.ok(cliStages.some((x) => x[0] === "stop" && x[1] === sanitizeSessionName(jobId)));

  // 6. colabIpc backend switch (default mcp -> cli-wsl -> mcp)
  const handlers = new Map();
  let mcpStarted = 0;
  let cliStarted = 0;
  registerColabIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    paths: { DATA_DIR: tmpDir },
    colabOAuth: { getAuthStatus: () => ({ configured: false }) },
    colabMcp: {},
    colabRuntimeManager: { cleanupAll: async () => {} },
    colabRunner: {
      startColabJob: async () => { mcpStarted += 1; return { ok: true, jobId: "job_mcp" }; },
      cancelColabJob: () => ({ ok: false }),
    },
    colabCli: fakeCli,
    colabCliRunner: {
      startColabJob: async () => { cliStarted += 1; return { ok: true, jobId: "job_cli" }; },
      cancelColabJob: () => ({ ok: false }),
      cleanupAll: async () => {},
    },
  });
  assert.deepStrictEqual(await handlers.get("colab:get-backend")(), { backend: "mcp" });
  await handlers.get("colab:start-analysis")(null, {});
  assert.strictEqual(mcpStarted, 1);
  assert.strictEqual(cliStarted, 0);

  await handlers.get("colab:set-backend")(null, { backend: "cli-wsl" });
  assert.deepStrictEqual(await handlers.get("colab:get-backend")(), { backend: "cli-wsl" });
  await handlers.get("colab:start-analysis")(null, {});
  assert.strictEqual(mcpStarted, 1);
  assert.strictEqual(cliStarted, 1);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Colab CLI (WSL2) audit fixes: M1 stale poll fail-fast, M2 signal sentinel, M4 pipeline.log capture, M6 stop retry, M9 settings merge", async () => {
  const { createColabCliClient } = require("../../electron/colab/cliClient");
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { registerColabIpc } = require("../../electron/ipc/colabIpc");
  const { EventEmitter } = require("events");

  // M2: signal-kill resolves code -1 instead of 0
  const sigClient = createColabCliClient({
    spawn: () => {
      const proc = new EventEmitter();
      proc.stdin = { write: () => {}, end: () => {} };
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", null));
      return proc;
    },
  });
  await assert.rejects(
    () => sigClient.runColab(["version"]),
    (err) => err.detail.includes("exited with code -1"),
  );

  // M9: writeBackendSetting preserves existing keys
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-minors-"));
  const settingsPath = path.join(tmpDir, "colab-settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify({ custom_note: "keep_me", colab_backend: "mcp" }));
  const handlers = new Map();
  registerColabIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    paths: { DATA_DIR: tmpDir },
    colabOAuth: { getAuthStatus: () => ({ configured: false }) },
    colabMcp: {},
    colabRuntimeManager: { cleanupAll: async () => {} },
    colabRunner: { startColabJob: async () => ({}), cancelColabJob: () => ({ ok: false }) },
    colabCli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      usage: async () => ({ stdout: "Balance: 0.0\n" }),
    },
    colabCliRunner: { startColabJob: async () => ({}), cancelColabJob: () => ({ ok: false }), cleanupAll: async () => {} },
  });
  await handlers.get("colab:set-backend")(null, { backend: "cli-wsl" });
  const savedSettings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  assert.strictEqual(savedSettings.custom_note, "keep_me");
  assert.strictEqual(savedSettings.colab_backend, "cli-wsl");
  // VLM model setting: default Qwen3, fallback persists without
  // clobbering sibling keys, invalid values fail closed.
  assert.deepStrictEqual(await handlers.get("colab:get-vlm-model")(), {
    vlmModel: "qwen3-vl-8b-bnb-4bit",
  });
  assert.deepStrictEqual(
    await handlers.get("colab:set-vlm-model")(null, { vlmModel: "qwen2.5-vl-7b" }),
    { vlmModel: "qwen2.5-vl-7b" },
  );
  const savedVlmSettings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  assert.strictEqual(savedVlmSettings.custom_note, "keep_me");
  assert.strictEqual(savedVlmSettings.colab_backend, "cli-wsl");
  assert.strictEqual(savedVlmSettings.vlm_model, "qwen2.5-vl-7b");
  await assert.rejects(
    () => handlers.get("colab:set-vlm-model")(null, { vlmModel: "someone/else" }),
    /Invalid vlm_model/,
  );

  // M1 + M4 + M6: fail fast after 3 download errors, capture pipeline.log on failure, retry stop if first stop fails
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const events = [];
  let stopAttempts = 0;
  let downloadedLog = false;
  let dlPollCount = 0;

  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      newSession: async () => {},
      upload: async () => {},
      uploadChunked: async () => {},
      install: async () => {},
      execCode: async () => {},
      download: async (_s, remote, dest) => {
        if (remote.endsWith("pipeline.log")) {
          downloadedLog = true;
          fs.writeFileSync(dest, "Traceback: simulated");
          return;
        }
        dlPollCount += 1;
        if (dlPollCount === 1) {
          fs.writeFileSync(dest, JSON.stringify({ stage: "analyzing", percent: 55 }));
          return;
        }
        throw new Error("transient network drop");
      },
      stop: async () => {
        stopAttempts += 1;
        if (stopAttempts === 1) throw new Error("stop hiccup");
      },
    },
    paths: { ANALYSIS_CACHE_DIR: tmpDir, REPO_ROOT: path.resolve(__dirname, "../..") },
    sendToRenderer: (_ch, msg) => events.push(msg),
    sleepFn: async () => {},
    pollIntervalMs: 1,
    maxPolls: 50,
    maxConsecutiveDownloadFailures: 3,
  });

  await runner.startColabJob({ vodId: "vod_m1", vodPath, durationSec: 15 });
  for (let i = 0; i < 40; i++) {
    if (events.some((e) => e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  // Phase 1: the poll-driven checkpoint download for whisper.json adds
  // one download call after the first successful poll, so the fast-fail
  // bound is 5, not 4.
  assert.ok(dlPollCount <= 5, `Expected fast fail on download errors, got ${dlPollCount}`);
  assert.strictEqual(downloadedLog, true);
  assert.strictEqual(stopAttempts, 1);
  // M6: cleanupAll retries stop because first stop failed
  await runner.cleanupAll();
  assert.strictEqual(stopAttempts, 2);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Colab CLI (WSL2) F1: cancel during in-flight CLI rejection returns CANCELED without pipeline.log download", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-f1-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));

  const events = [];
  let downloadCalls = 0;
  let rejectUpload;
  const uploadStarted = new Promise((resolve) => {
    var _resolveStart = resolve;
    global.__f1ResolveStart = _resolveStart;
  });

  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      newSession: async () => {},
      uploadChunked: () =>
        new Promise((_resolve, reject) => {
          rejectUpload = reject;
          global.__f1ResolveStart();
        }),
      download: async () => {
        downloadCalls += 1;
      },
      stop: async () => {},
    },
    paths: { ANALYSIS_CACHE_DIR: tmpDir, REPO_ROOT: path.resolve(__dirname, "../..") },
    sendToRenderer: (_ch, msg) => events.push(msg),
    sleepFn: async () => {},
  });

  const { jobId } = await runner.startColabJob({ vodId: "vod_f1", vodPath, durationSec: 15 });
  await uploadStarted;
  runner.cancelColabJob(jobId);
  rejectUpload(new Error("killed by cancel"));

  for (let i = 0; i < 40; i++) {
    if (events.some((e) => e.event === "canceled" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const cp = JSON.parse(fs.readFileSync(path.join(tmpDir, jobId, "checkpoint.json"), "utf8"));
  assert.strictEqual(cp.status, "CANCELED");
  assert.strictEqual(downloadCalls, 0);
  assert.ok(events.some((e) => e.event === "canceled"));
  assert.strictEqual(events.some((e) => e.event === "error"), false);

  delete global.__f1ResolveStart;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Colab CLI (WSL2) chunked upload: plan, part naming, reassembly code, single-path small file, multi-part upload, failure cleanup", async () => {
  const {
    DEFAULT_CHUNK_BYTES,
    planUploadChunks,
    partRemotePath,
    buildReassembleCode,
    createColabCliClient,
  } = require("../../electron/colab/cliClient");
  const { EventEmitter } = require("events");

  // 1. planUploadChunks math
  const mib = 1024 * 1024;
  assert.strictEqual(DEFAULT_CHUNK_BYTES, 24 * mib);
  const plan317 = planUploadChunks(317 * mib, 24 * mib);
  assert.strictEqual(plan317.length, 14);
  assert.strictEqual(plan317[0].size, 24 * mib);
  assert.strictEqual(plan317[13].size, 5 * mib);
  assert.strictEqual(plan317[13].end, 317 * mib);
  assert.deepStrictEqual(
    planUploadChunks(48 * mib, 24 * mib).map((p) => p.size),
    [24 * mib, 24 * mib],
  );
  assert.strictEqual(planUploadChunks(5, 24 * mib).length, 1);
  assert.deepStrictEqual(planUploadChunks(0, 24 * mib), []);
  assert.throws(() => planUploadChunks(100, 0), /positive integer/);
  assert.throws(() => planUploadChunks(-1, 24 * mib), /non-negative integer/);

  // 2. partRemotePath zero-padding
  assert.strictEqual(partRemotePath("/content/clip.mp4", 0, 14), "/content/clip.mp4.part01");
  assert.strictEqual(partRemotePath("/content/clip.mp4", 13, 14), "/content/clip.mp4.part14");
  assert.strictEqual(partRemotePath("/content/clip.mp4", 0, 1), "/content/clip.mp4.part1");

  // 3. buildReassembleCode content
  const code = buildReassembleCode({
    targetPath: "/content/clip.mp4",
    partPaths: ["/content/clip.mp4.part01", "/content/clip.mp4.part02"],
    expectedSize: 100,
  });
  assert.ok(code.includes('target = "/content/clip.mp4"'));
  assert.ok(code.includes('"/content/clip.mp4.part01"'));
  assert.ok(code.includes("expected = 100"));
  assert.ok(code.includes("if actual != expected:"));
  assert.ok(code.includes("raise ValueError"));
  assert.ok(code.includes("os.remove(p)"));

  // 4. Mocked wsl.exe spawn capturing every call + stdin
  function buildMockClient({ failUploadAt = -1, failUploadEvery = false, failExec = false } = {}) {
    const calls = [];
    let uploadCount = 0;
    const client = createColabCliClient({
      spawn: (exe, args) => {
        assert.strictEqual(exe, "wsl.exe");
        const cmd = args[3] || "";
        const call = { cmd, stdin: "" };
        calls.push(call);
        const proc = new EventEmitter();
        proc.stdin = {
          write: (text) => {
            call.stdin += String(text);
          },
          end: () => {},
        };
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {};
        setImmediate(() => {
          const isUpload = cmd.includes("colab 'upload'");
          const isExec = cmd.includes("colab 'exec'");
          if (isUpload) {
            uploadCount += 1;
            if (failUploadEvery || uploadCount === failUploadAt) {
              proc.stderr.emit("data", "400 Client Error: Bad Request");
              proc.emit("close", 1);
              return;
            }
          }
          if (isExec && failExec) {
            proc.stderr.emit("data", "ValueError: reassembled size mismatch");
            proc.emit("close", 1);
            return;
          }
          proc.emit("close", 0);
        });
        return proc;
      },
    });
    return { client, calls };
  }

  function listUploadTmpDirs() {
    return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("side-colab-upload-"));
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-chunked-"));
  const baselineTmpDirs = listUploadTmpDirs();

  // 5. Small file takes the single-upload path unchanged
  const smallPath = path.join(tmpDir, "small.mp4");
  fs.writeFileSync(smallPath, Buffer.from("abcde"));
  const small = buildMockClient();
  await small.client.uploadChunked("side-job-1", smallPath, "/content/small.mp4");
  assert.strictEqual(small.calls.length, 1);
  assert.ok(small.calls[0].cmd.includes("colab 'upload'"));
  assert.ok(small.calls[0].cmd.includes("'/content/small.mp4'"));
  assert.deepStrictEqual(listUploadTmpDirs(), baselineTmpDirs);

  // 6. Multi-part upload: 100-byte file at 24-byte chunks is 5 parts + reassembly
  const bigPath = path.join(tmpDir, "big.mp4");
  fs.writeFileSync(bigPath, Buffer.alloc(100, 0x61));
  const big = buildMockClient();
  const progress = [];
  const result = await big.client.uploadChunked("side-job-1", bigPath, "/content/big.mp4", {
    chunkBytes: 24,
    onProgress: (p) => progress.push(p),
  });
  assert.deepStrictEqual(result, { chunked: true, chunkCount: 5, totalBytes: 100 });
  const uploadCalls = big.calls.filter((c) => c.cmd.includes("colab 'upload'"));
  const execCalls = big.calls.filter((c) => c.cmd.includes("colab 'exec'"));
  assert.strictEqual(uploadCalls.length, 5);
  assert.strictEqual(execCalls.length, 1);
  assert.ok(uploadCalls[0].cmd.includes("'/content/big.mp4.part1'"));
  assert.ok(uploadCalls[4].cmd.includes("'/content/big.mp4.part5'"));
  const reassembleStdin = execCalls[0].stdin;
  assert.ok(reassembleStdin.includes('target = "/content/big.mp4"'));
  assert.ok(reassembleStdin.includes("expected = 100"));
  assert.ok(reassembleStdin.includes('"/content/big.mp4.part1"'));
  assert.ok(reassembleStdin.includes('"/content/big.mp4.part5"'));
  assert.strictEqual(progress.length, 5);
  assert.strictEqual(progress[4].uploadedBytes, 100);
  assert.strictEqual(progress[4].totalBytes, 100);
  assert.strictEqual(progress[4].chunkCount, 5);
  assert.deepStrictEqual(listUploadTmpDirs(), baselineTmpDirs);

  // 7. Failure on every upload rejects after the per-part retries and
  // cleans up the temp dir (Phase 1: a part gets 3 attempts, so a
  // single flaked upload no longer fails the job; see the Phase 1
  // per-part retry test below for the succeed-after-retry case).
  const failing = buildMockClient({ failUploadEvery: true });
  await assert.rejects(
    () =>
      failing.client.uploadChunked("side-job-1", bigPath, "/content/big.mp4", {
        chunkBytes: 24,
      }),
    (err) => /Bad Request|exited with code 1/.test(err.detail || err.message),
  );
  assert.deepStrictEqual(listUploadTmpDirs(), baselineTmpDirs);

  // 8. Reassembly exec failure rejects (byte-count mismatch path)
  const badReassemble = buildMockClient({ failExec: true });
  await assert.rejects(
    () =>
      badReassemble.client.uploadChunked("side-job-1", bigPath, "/content/big.mp4", {
        chunkBytes: 24,
      }),
    (err) => /mismatch|exited with code 1/.test(err.detail || err.message),
  );
  assert.deepStrictEqual(listUploadTmpDirs(), baselineTmpDirs);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Colab CLI (WSL2) fail-closed duration guard: resolveSliceDurationSec and runner-level rejection/probe", async () => {
  const { resolveSliceDurationSec } = require("../../electron/colab/colabRunner");
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");

  // 1. Known durations pass or reject at the 600s limit
  assert.strictEqual(
    await resolveSliceDurationSec({
      vodPath: "D:\\clip.mp4",
      durationSec: 120,
      probeDurationSec: null,
    }),
    120,
  );
  assert.strictEqual(
    await resolveSliceDurationSec({
      vodPath: "D:\\clip.mp4",
      durationSec: 600,
      probeDurationSec: null,
    }),
    600,
  );
  await assert.rejects(
    () =>
      resolveSliceDurationSec({
        vodPath: "D:\\clip.mp4",
        durationSec: 601,
        probeDurationSec: null,
      }),
    (err) => err.code === "VOD_TOO_LONG",
  );

  // 2. Unknown duration: probe resolves it
  assert.strictEqual(
    await resolveSliceDurationSec({
      vodPath: "D:\\clip.mp4",
      durationSec: undefined,
      probeDurationSec: async () => 180,
    }),
    180,
  );
  await assert.rejects(
    () =>
      resolveSliceDurationSec({
        vodPath: "D:\\clip.mp4",
        durationSec: undefined,
        probeDurationSec: async () => 900,
      }),
    (err) => err.code === "VOD_TOO_LONG",
  );

  // 3. Unknown duration: probe fails, returns nothing, or is absent -> fail closed
  await assert.rejects(
    () =>
      resolveSliceDurationSec({
        vodPath: "D:\\clip.mp4",
        durationSec: undefined,
        probeDurationSec: async () => {
          throw new Error("ffprobe boom");
        },
      }),
    (err) => err.code === "VOD_TOO_LONG" && /ffprobe boom/.test(err.message),
  );
  await assert.rejects(
    () =>
      resolveSliceDurationSec({
        vodPath: "D:\\clip.mp4",
        durationSec: undefined,
        probeDurationSec: async () => null,
      }),
    (err) => err.code === "VOD_TOO_LONG",
  );
  await assert.rejects(
    () =>
      resolveSliceDurationSec({
        vodPath: "D:\\clip.mp4",
        durationSec: undefined,
        probeDurationSec: null,
      }),
    (err) => err.code === "VOD_TOO_LONG",
  );

  // 4. Runner level: unknown duration with no prober rejects before any CLI call
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-guard-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  let cliCalls = 0;
  const countingCli = {
    checkWslAvailable: async () => {
      cliCalls += 1;
      return { available: true };
    },
    checkCliVersion: async () => {
      cliCalls += 1;
      return { installed: true, version: "0.8.1" };
    },
    newSession: async () => {
      cliCalls += 1;
    },
    uploadChunked: async () => {
      cliCalls += 1;
    },
    install: async () => {
      cliCalls += 1;
    },
    execCode: async () => {
      cliCalls += 1;
    },
    download: async () => {
      cliCalls += 1;
    },
    stop: async () => {
      cliCalls += 1;
    },
  };
  const guardedRunner = createColabCliRunner({
    cli: countingCli,
    paths: { ANALYSIS_CACHE_DIR: tmpDir, REPO_ROOT: path.resolve(__dirname, "../..") },
    sendToRenderer: () => {},
    sleepFn: async () => {},
  });
  await assert.rejects(
    () => guardedRunner.startColabJob({ vodId: "vod_guard", vodPath }),
    (err) => err.code === "VOD_TOO_LONG",
  );
  assert.strictEqual(cliCalls, 0);

  // 5. Runner level: unknown duration with a prober returning 120s proceeds
  const events = [];
  const probeRunner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      newSession: async () => {},
      uploadChunked: async () => {},
      install: async () => {},
      execCode: async () => {},
      download: async (_s, remote, localDest) => {
        fs.mkdirSync(path.dirname(localDest), { recursive: true });
        if (remote.endsWith("progress.json")) {
          fs.writeFileSync(
            localDest,
            JSON.stringify({ stage: "done", percent: 100, message: "Done" }),
          );
        } else {
          writeValidColabArtifact(localDest, path.basename(remote), tmpDir);
        }
      },
      stop: async () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    sleepFn: async () => {},
    pollIntervalMs: 1,
    notebookCommit: "bac12611",
    probeDurationSec: async () => 120,
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  const { ok } = await probeRunner.startColabJob({ vodId: "vod_probe", vodPath });
  assert.strictEqual(ok, true);
  for (let i = 0; i < 40; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(events.some((e) => e.event === "complete" && e.data.backend === "cli-wsl"));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Phase 1 durability: valid stage artifacts for mocked downloads. The
// runner verifies every downloaded artifact (JSON shape, job_id where
// the artifact carries one), so mocks must write real artifacts, not
// "{}". The jobId comes from the RUNNING checkpoint the runner wrote
// at start, which the mock reads at download time.
function jobIdFromCheckpointDir(cacheDir) {
  try {
    for (const name of fs.readdirSync(cacheDir)) {
      const cp = path.join(cacheDir, name, "checkpoint.json");
      if (fs.existsSync(cp)) {
        const data = JSON.parse(fs.readFileSync(cp, "utf8"));
        if (data && data.job_id) return data.job_id;
      }
    }
  } catch {
    // ignore: fall through to the placeholder below
  }
  return "job_unknown";
}

function writeValidColabArtifact(dest, fileName, cacheDir) {
  const jobId = jobIdFromCheckpointDir(cacheDir);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let content;
  if (fileName === "whisper.json") {
    content = {
      model: "openai/whisper-large-v3-turbo",
      language: "indonesian",
      text: "halo dunia",
      segments: [
        {
          start_sec: 0,
          end_sec: 1,
          text: "halo dunia",
          words: [{ word: "halo", start_sec: 0, end_sec: 1 }],
        },
      ],
    };
  } else if (fileName === "qwen_raw.json") {
    // Real schema v2 shape, attention fields included: the live
    // mxj2srbr job was thrown away at final download because the
    // runner whitelist lacked attention_line/attention_start_detik
    // while the pipeline writes them in the mirror and every slice.
    const parsed = {
      kategori_utama: "grup",
      skor: { lucu: 1, grup: 8, romantis: 0, konfrontasi: 2, aksi: 0, kejar_kejaran: 0, polisi: 0 },
      layak_render: true,
      ringkasan_visual: "grup ngobrol",
      hud_verbatim: [],
      hud_events: [],
      proper_noun_corrections: [],
      momen_mulai_detik: 12,
      momen_selesai_detik: 42,
      attention_line: "kamu berani menantang aku sekarang",
      attention_start_detik: 12.5,
      limitations: [],
    };
    content = {
      model: "Qwen/Qwen2.5-VL-7B-Instruct",
      quantization: "4-bit",
      raw: JSON.stringify(parsed),
      parsed,
      hook_text: "Berani menantang?",
      frame_times_sec: [18, 54, 90, 126, 162],
      duration_sec: 180,
      schema_version: 2,
      complete: true,
      slice_sec: 180,
      slice_overlap_sec: 30,
      n_frames: 5,
      slices: [
        {
          slice_index: 0,
          slice_start_sec: 0,
          slice_end_sec: 180,
          raw: JSON.stringify(parsed),
          parsed,
          hook_text: "Berani menantang?",
          frame_times_sec: [18, 54, 90, 126, 162],
          timings_sec: { qwen_generate_sec: 30 },
        },
      ],
      timings_sec: { pipeline_total_sec: 60 },
      model_timings: { whisper: null, qwen: null },
    };
  } else if (fileName === "candidates.json") {
    content = {
      job_id: jobId,
      vod_id: jobId,
      generator_version: "colab-plane1-v2",
      candidates: [{ candidate_id: `colab-${jobId}-001`, attention_line: "kamu berani menantang aku sekarang", attention_start_sec: 12.5, attention_offset_sec: 0.5 }],
      summary: { total: 1, layak_render: true },
    };
  } else if (fileName === ".done") {
    content = { job_id: jobId, candidates: 1, layak_render: true };
  } else if (fileName === "progress.json") {
    content = { stage: "done", percent: 100, message: "Done" };
  } else {
    content = {};
  }
  fs.writeFileSync(dest, JSON.stringify(content));
}

// Shared harness for the Colab CLI state-probe tests: runs one full mocked
// job where progress.json downloads succeed once (55%), then fail 3 times
// with a 404, so the poll loop reaches the state probe. Callers control the
// launch stdout (RUNTIME_ID line), the probe exec behavior, and what later
// downloads do, so each test drives one probe branch to its terminal event.
// maxResumes is 0 here on purpose: probe tests isolate probe behavior,
// and the resume loop has its own harness below.
async function runColabProbeScenario({ launchStdout, probeFn, downloadFn, logLines, wslAvailable = true }) {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-probe-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const events = [];
  let execCalls = 0;
  let dlPollCount = 0;
  let wslCheckCount = 0;
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => {
        // wslAvailable may be a function of the call count, so a test can
        // model WSL dying mid-run (alive at the start, dead at probe time).
        wslCheckCount += 1;
        const avail =
          typeof wslAvailable === "function" ? wslAvailable(wslCheckCount) : wslAvailable;
        return avail
          ? { available: true }
          : { available: false, error: "wsl.exe not found" };
      },
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      newSession: async () => {},
      upload: async () => {},
      uploadChunked: async () => {},
      install: async () => {},
      execCode: async () => {
        execCalls += 1;
        if (execCalls === 1) return { stdout: launchStdout || "" };
        return probeFn(execCalls);
      },
      download: async (_s, remote, dest) => {
        if (remote.endsWith("pipeline.log")) {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, "log");
          return;
        }
        if (remote.endsWith("progress.json")) {
          dlPollCount += 1;
          return downloadFn(remote, dest, dlPollCount);
        }
        writeValidColabArtifact(dest, path.basename(remote), tmpDir);
      },
      stop: async () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    log: logLines
      ? {
          info: (msg, data) => logLines.push({ level: "info", msg, data }),
          warn: (msg, data) => logLines.push({ level: "warn", msg, data }),
          error: (msg, data) => logLines.push({ level: "error", msg, data }),
        }
      : undefined,
    sleepFn: async () => {},
    pollIntervalMs: 1,
    maxPolls: 50,
    maxConsecutiveDownloadFailures: 3,
    maxResumes: 0,
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  const { jobId } = await runner.startColabJob({
    vodId: "vod_probe",
    vodPath,
    durationSec: 120,
  });
  for (let i = 0; i < 60; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const errEvent = events.find((e) => e.event === "error");
  const completeEvent = events.find((e) => e.event === "complete");
  const checkpoint = JSON.parse(
    fs.readFileSync(path.join(tmpDir, jobId, "checkpoint.json"), "utf8"),
  );
  const result = { errEvent, completeEvent, execCalls, dlPollCount, checkpoint, events };
  fs.rmSync(tmpDir, { recursive: true, force: true });
  return result;
}

function probeDownload404AfterFirst(_remote, dest, count) {
  if (count === 1) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, JSON.stringify({ stage: "analyzing", percent: 55 }));
    return;
  }
  throw new Error("File or directory not found: /content/output/progress.json");
}

function probeDownloadRecoverAfterThree(_remote, dest, count) {
  if (count === 1) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, JSON.stringify({ stage: "analyzing", percent: 55 }));
    return;
  }
  if (count <= 4) {
    throw new Error("File or directory not found: /content/output/progress.json");
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, JSON.stringify({ stage: "done", percent: 100, message: "Done" }));
}

const PROBE_BOOT_ID_A = "aaaaaaaa-1111-2222-3333-444444444444";
const PROBE_BOOT_ID_B = "bbbbbbbb-5555-6666-7777-888888888888";

function probeStateStdout(state) {
  return { stdout: `${JSON.stringify(state)}\n` };
}

function probeLinesFor(logLines) {
  return logLines.filter((l) => l.msg === "colab_cli_probe_result");
}

test("Colab CLI state probe: replaced runtime (live mxhipx1d scenario) fails RUNTIME_CRASH and logs the probe", async () => {
  const logLines = [];
  // Exact live shape: polls succeeded at 55%, then 3 download 404s; the
  // probe exec SUCCEEDS on a fresh runtime with no progress.json, no
  // marker, no pipeline, and an empty output dir.
  const result = await runColabProbeScenario({
    launchStdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=123\n`,
    probeFn: async () =>
      probeStateStdout({
        progress_exists: false,
        listing: [],
        pipeline_alive: false,
        runtime_id: null,
      }),
    downloadFn: probeDownload404AfterFirst,
    logLines,
  });
  assert.ok(result.errEvent, "expected an error event for the replaced runtime");
  assert.strictEqual(result.errEvent.data.errorCode, "RUNTIME_CRASH");
  assert.strictEqual(result.errEvent.data.error, "Runtime Colab terputus, jalankan ulang analisisnya.");
  assert.ok(logLines.some((l) => l.msg === "colab_cli_job_failed" && l.data.detail.includes("restarted or replaced")), "detail stays in log");
  assert.strictEqual(result.errEvent.data.retryable, true);
  assert.strictEqual(result.checkpoint.status, "FAILED");
  assert.strictEqual(result.execCalls, 2, "launch + one state probe");
  assert.strictEqual(result.dlPollCount, 4, "1 success + 3 consecutive failures");
  const probeLines = probeLinesFor(logLines);
  assert.strictEqual(probeLines.length, 1, "exactly one probe log line");
  assert.strictEqual(probeLines[0].data.conclusion, "runtime_crash");
  assert.strictEqual(probeLines[0].data.reason, "runtime_replaced");
  assert.strictEqual(probeLines[0].data.progressExists, false);
  assert.strictEqual(probeLines[0].data.runtimeId, null);
  assert.strictEqual(probeLines[0].data.launchRuntimeId, PROBE_BOOT_ID_A);
});

test("Colab CLI state probe: dead session with the exact live wording fails RUNTIME_CRASH", async () => {
  const { ColabMcpError } = require("../../electron/colab/mcpClient");
  const { classifyCliError } = require("../../electron/colab/cliClient");
  // The exact string the live WSL check printed for the dead mxhipx1d session.
  const liveWording =
    "[colab] Session 'side-job-vod-1796806951424-013psy-mxhipx1d' not found.";
  // The real classifier, not a hand-picked matching string, must map it.
  assert.strictEqual(classifyCliError(liveWording, 1).code, "RUNTIME_CRASH");
  const logLines = [];
  const result = await runColabProbeScenario({
    launchStdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=123\n`,
    probeFn: async () => {
      throw new ColabMcpError("RUNTIME_CRASH", liveWording);
    },
    downloadFn: probeDownload404AfterFirst,
    logLines,
  });
  assert.ok(result.errEvent, "expected an error event for the dead session");
  assert.strictEqual(result.errEvent.data.errorCode, "RUNTIME_CRASH");
  assert.strictEqual(result.errEvent.data.error, "Runtime Colab terputus, jalankan ulang analisisnya.");
  assert.ok(logLines.some((l) => l.msg === "colab_cli_job_failed" && l.data.detail.includes("reclaimed")), "detail stays in log");
  assert.strictEqual(result.errEvent.data.retryable, true);
  assert.strictEqual(result.execCalls, 2, "launch + one state probe");
  const probeLines = probeLinesFor(logLines);
  assert.strictEqual(probeLines.length, 1, "exactly one probe log line");
  assert.strictEqual(probeLines[0].data.conclusion, "runtime_crash");
  assert.strictEqual(probeLines[0].data.reason, "probe_exec_session_dead");
});

test("Colab CLI state probe: healthy runtime resumes polling and completes", async () => {
  const logLines = [];
  const result = await runColabProbeScenario({
    launchStdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=123\n`,
    probeFn: async () =>
      probeStateStdout({
        progress_exists: true,
        listing: ["progress.json", "pipeline.log"],
        pipeline_alive: true,
        runtime_id: PROBE_BOOT_ID_A,
      }),
    downloadFn: probeDownloadRecoverAfterThree,
    logLines,
  });
  assert.ok(result.completeEvent, "expected the job to complete after resume");
  assert.strictEqual(result.checkpoint.status, "COMPLETED");
  assert.strictEqual(result.execCalls, 2, "launch + one state probe, no re-probe");
  assert.strictEqual(result.dlPollCount, 5, "1 success + 3 failures + 1 recovered poll");
  const probeLines = probeLinesFor(logLines);
  assert.strictEqual(probeLines.length, 1, "exactly one probe log line");
  assert.strictEqual(probeLines[0].data.outcome, "resume");
  assert.strictEqual(probeLines[0].data.conclusion, "healthy_runtime");
  assert.strictEqual(probeLines[0].data.progressExists, true);
  assert.strictEqual(probeLines[0].data.pipelineAlive, true);
});

test("Colab CLI state probe: inconclusive probe (timeout or unparseable output) keeps the original download error and logs it", async () => {
  const { ColabMcpError } = require("../../electron/colab/mcpClient");

  // Probe exec times out.
  const timeoutLines = [];
  const timedOut = await runColabProbeScenario({
    launchStdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=123\n`,
    probeFn: async () => {
      throw new ColabMcpError(
        "DEADLINE_EXCEEDED",
        "WSL colab command timed out after 30s.",
      );
    },
    downloadFn: probeDownload404AfterFirst,
    logLines: timeoutLines,
  });
  assert.ok(timedOut.errEvent, "expected an error event for the timed-out probe");
  assert.strictEqual(timedOut.errEvent.data.errorCode, "COLAB_CLI_ERROR");
  assert.strictEqual(timedOut.errEvent.data.error, "Analisis Colab gagal, periksa log lalu jalankan ulang.");
  assert.ok(timeoutLines.some((l) => l.msg === "colab_cli_job_failed" && l.data.detail.includes("File or directory not found")), "detail stays in log");
  const timeoutProbeLines = probeLinesFor(timeoutLines);
  assert.strictEqual(timeoutProbeLines.length, 1, "exactly one probe log line");
  assert.strictEqual(timeoutProbeLines[0].data.conclusion, "inconclusive");
  assert.strictEqual(timeoutProbeLines[0].data.reason, "probe_exec_failed");
  assert.strictEqual(timeoutProbeLines[0].data.probeCode, "DEADLINE_EXCEEDED");

  // Probe exec succeeds but prints no JSON (old print-only shape).
  const unparseableLines = [];
  const unparseable = await runColabProbeScenario({
    launchStdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=123\n`,
    probeFn: async () => ({}),
    downloadFn: probeDownload404AfterFirst,
    logLines: unparseableLines,
  });
  assert.ok(unparseable.errEvent, "expected an error event for the unparseable probe");
  assert.strictEqual(unparseable.errEvent.data.errorCode, "COLAB_CLI_ERROR");
  assert.strictEqual(unparseable.errEvent.data.error, "Analisis Colab gagal, periksa log lalu jalankan ulang.");
  assert.ok(unparseableLines.some((l) => l.msg === "colab_cli_job_failed" && l.data.detail.includes("File or directory not found")), "detail stays in log");
  const unparseableProbeLines = probeLinesFor(unparseableLines);
  assert.strictEqual(unparseableProbeLines.length, 1, "exactly one probe log line");
  assert.strictEqual(unparseableProbeLines[0].data.conclusion, "inconclusive");
  assert.strictEqual(unparseableProbeLines[0].data.reason, "probe_output_unparseable");
});

test("Colab CLI state probe: boot_id mismatch fails RUNTIME_CRASH", async () => {
  const logLines = [];
  const result = await runColabProbeScenario({
    launchStdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=123\n`,
    probeFn: async () =>
      probeStateStdout({
        progress_exists: false,
        listing: [],
        pipeline_alive: false,
        runtime_id: PROBE_BOOT_ID_B,
      }),
    downloadFn: probeDownload404AfterFirst,
    logLines,
  });
  assert.ok(result.errEvent, "expected an error event for the mismatched boot_id");
  assert.strictEqual(result.errEvent.data.errorCode, "RUNTIME_CRASH");
  assert.strictEqual(result.errEvent.data.error, "Runtime Colab terputus, jalankan ulang analisisnya.");
  assert.ok(logLines.some((l) => l.msg === "colab_cli_job_failed" && l.data.detail.includes("restarted or replaced")), "detail stays in log");
  assert.strictEqual(result.checkpoint.status, "FAILED");
  const probeLines = probeLinesFor(logLines);
  assert.strictEqual(probeLines.length, 1, "exactly one probe log line");
  assert.strictEqual(probeLines[0].data.conclusion, "runtime_crash");
  assert.strictEqual(probeLines[0].data.reason, "runtime_replaced");
  assert.strictEqual(probeLines[0].data.runtimeId, PROBE_BOOT_ID_B);
  assert.strictEqual(probeLines[0].data.launchRuntimeId, PROBE_BOOT_ID_A);
});

test("Colab CLI state probe: file present but pipeline dead resumes polling and completes", async () => {
  const logLines = [];
  const result = await runColabProbeScenario({
    launchStdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=123\n`,
    probeFn: async () =>
      probeStateStdout({
        progress_exists: true,
        listing: ["progress.json"],
        pipeline_alive: false,
        runtime_id: PROBE_BOOT_ID_A,
      }),
    downloadFn: probeDownloadRecoverAfterThree,
    logLines,
  });
  assert.ok(
    result.completeEvent,
    "expected the job to complete after resume with a dead pipeline",
  );
  assert.strictEqual(result.checkpoint.status, "COMPLETED");
  assert.strictEqual(result.execCalls, 2, "launch + one state probe, no re-probe");
  const probeLines = probeLinesFor(logLines);
  assert.strictEqual(probeLines.length, 1, "exactly one probe log line");
  assert.strictEqual(probeLines[0].data.outcome, "resume");
  assert.strictEqual(probeLines[0].data.conclusion, "file_present_pipeline_dead");
});

test("Colab CLI state probe: never-downloaded progress skips the probe and warns about the missing launch runtime id", async () => {
  const logLines = [];
  const result = await runColabProbeScenario({
    launchStdout: "",
    probeFn: async () => {
      throw new Error("probe must not run when nothing was ever downloaded");
    },
    downloadFn: (_remote, _dest, _count) => {
      throw new Error("File or directory not found: /content/output/progress.json");
    },
    logLines,
  });
  assert.ok(result.errEvent, "expected an error event for the never-downloaded run");
  assert.strictEqual(result.errEvent.data.errorCode, "COLAB_CLI_ERROR");
  assert.strictEqual(result.errEvent.data.error, "Analisis Colab gagal, periksa log lalu jalankan ulang.");
  assert.ok(logLines.some((l) => l.msg === "colab_cli_job_failed" && l.data.detail.includes("File or directory not found")), "detail stays in log");
  assert.strictEqual(result.execCalls, 1, "launch only, no state probe");
  assert.strictEqual(result.dlPollCount, 3);
  assert.strictEqual(probeLinesFor(logLines).length, 0, "no probe ran, so no probe log line");
  const missingIdWarn = logLines.find((l) => l.msg === "colab_cli_runtime_id_missing");
  assert.ok(missingIdWarn, "expected a warning that no launch runtime id was captured");
});


// ---- Phase 1 durability tests (2026-12-10) ----

// Resume harness: like runColabProbeScenario, but the mock cli tracks
// attempts (one newSession per attempt) and drives each attempt from a
// plan: "crash" (one 55% poll, then 3 download 404s, probe throws the
// real session-lost RUNTIME_CRASH) or "done" (first poll already done).
// The runner under test owns the resume loop; the harness only records
// session names, restores, launch code, and downloads.
async function runColabResumeScenario({
  plan,
  logLines,
  sessionsStdout,
  maxResumes = 2,
  // Restore-upload failure plan, driven through the REAL cli client
  // (fake wsl.exe spawn) so the transient retry under test is the
  // production one, not a mock of it. Shape:
  // { failures: { "whisper.json": 1 | Infinity } } fails that many
  // restore upload attempts with a realistic Contents API HTTP 500
  // whose URL carries a dummy proxy token query.
  restoreFailures = null,
  ensureDirFails = false,
  corruptWhisperBeforeResume = false,
}) {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { classifyCliError, createColabCliClient } = require("../../electron/colab/cliClient");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-resume-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const events = [];
  const newSessionNames = [];
  const uploads = [];
  const launchCodes = [];
  const downloadCalls = [];
  const calls = [];
  const restoreUploadAttempts = {};
  let lastCrashAttempt = 0;
  let crashPolls = 0;
  // Real client for restore uploads only: its spawn fails per
  // restoreFailures with the live HTTP 500 shape (dummy token only).
  const restoreClient = createColabCliClient({
    sleepFn: async () => {},
    retryBackoffMs: 1,
    log: logLines
      ? {
          info: (msg, data) => logLines.push({ level: "info", msg, data }),
          warn: (msg, data) => logLines.push({ level: "warn", msg, data }),
          error: (msg, data) => logLines.push({ level: "error", msg, data }),
        }
      : undefined,
    spawn: (_exe, args) => {
      const cmd = args[3] || "";
      const proc = new EventEmitter();
      proc.stdin = { write: () => {}, end: () => {} };
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      setImmediate(() => {
        const match = cmd.match(/'\/content\/output\/([^']+)'/);
        const fileName = match ? match[1] : "unknown";
        restoreUploadAttempts[fileName] =
          (restoreUploadAttempts[fileName] || 0) + 1;
        calls.push(`restore-upload:${fileName}#${restoreUploadAttempts[fileName]}`);
        const allowedFailures =
          restoreFailures && restoreFailures[fileName] !== undefined
            ? restoreFailures[fileName]
            : 0;
        if (restoreUploadAttempts[fileName] <= allowedFailures) {
          proc.stderr.emit(
            "data",
            `HTTP 500 Internal Server Error for url: https://runtime.example/api/contents/content/output/${fileName}?authuser=0&colab-runtime-proxy-token=DUMMY_PROXY_TOKEN`,
          );
          proc.emit("close", 1);
          return;
        }
        proc.emit("close", 0);
      });
      return proc;
    },
  });
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      sessions: async () => ({
        stdout:
          typeof sessionsStdout === "function"
            ? sessionsStdout(tmpDir)
            : sessionsStdout || "side-other\n",
      }),
      newSession: async (name) => {
        newSessionNames.push(name);
        if (corruptWhisperBeforeResume && name.endsWith("-r1")) {
          for (const jobEntry of fs.readdirSync(tmpDir)) {
            const whisperPath = path.join(
              tmpDir, jobEntry, "colab_jobs", jobEntry, "output", "whisper.json",
            );
            if (fs.existsSync(whisperPath)) {
              fs.writeFileSync(whisperPath, "{corrupt");
            }
          }
        }
      },
      upload: async (session, local, remote, uploadOpts) => {
        // Snapshot restore payloads at upload time: the local copy is
        // overwritten later (partial qwen_raw.json becomes complete),
        // so assertions need what actually went to the fresh runtime.
        let content = null;
        if (remote.startsWith("/content/output/")) {
          try {
            content = fs.readFileSync(local, "utf8");
          } catch {
            content = null;
          }
        }
        uploads.push({ session, local, remote, content });
        calls.push(`upload:${remote}`);
        if (restoreFailures && remote.startsWith("/content/output/")) {
          return restoreClient.upload(session, local, remote, uploadOpts || {});
        }
        return undefined;
      },
      uploadChunked: async () => {},
      install: async () => {},
      execCode: async (_session, code) => {
        if (typeof code === "string" && code.includes("OUTPUT_DIR_READY")) {
          calls.push("exec:ensure-output-dir");
          if (ensureDirFails) {
            throw classifyCliError(
              "HTTP 500 Internal Server Error for url: https://runtime.example/api/contents/content/output?authuser=0&colab-runtime-proxy-token=DUMMY_PROXY_TOKEN",
              1,
            );
          }
          return { stdout: "OUTPUT_DIR_READY\n" };
        }
        if (typeof code === "string" && code.includes("/content/colab_pipeline.py")) {
          calls.push("exec:launch");
          launchCodes.push({ session: _session, code });
          return { stdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=123\n` };
        }
        // State probe: a crashing attempt throws the real session-lost
        // error, built by the real classifier, not a hand-picked code.
        const attempt = newSessionNames.length;
        if (
          plan[attempt - 1] === "crash" ||
          plan[attempt - 1] === "crash-validate" ||
          plan[attempt - 1] === "crash-partial"
        ) {
          throw classifyCliError(
            "[colab] Session 'side-job-x' appears to be lost (404/401). Cleaning up.",
            1,
          );
        }
        return probeStateStdout({
          progress_exists: true,
          listing: ["progress.json"],
          pipeline_alive: true,
          runtime_id: PROBE_BOOT_ID_A,
        });
      },
      download: async (_s, remote, dest) => {
        downloadCalls.push(remote);
        if (remote.endsWith("pipeline.log")) {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, "log");
          return;
        }
        if (!remote.endsWith("progress.json")) {
          // crash-partial: attempt 1 serves the partial qwen_raw.json
          // the pipeline wrote after slice 1 of 3 (complete=false);
          // the resumed attempt serves the complete file.
          if (path.basename(remote) === "qwen_raw.json" && plan.includes("crash-partial")) {
            const attempt = newSessionNames.length;
            const parsed = {
              kategori_utama: "grup",
              skor: { lucu: 1, grup: 8 },
              layak_render: true,
              ringkasan_visual: "grup ngobrol",
              hud_verbatim: [],
              hud_events: [],
              proper_noun_corrections: [],
              attention_line: "kamu berani menantang aku sekarang",
              attention_start_detik: 12.5,
            };
            const sliceEntry = (i) => ({
              slice_index: i,
              slice_start_sec: i * 150,
              slice_end_sec: i * 150 + 180,
              raw: "{}",
              parsed,
              hook_text: "",
              frame_times_sec: [i * 150 + 10],
              timings_sec: {},
            });
            const complete = attempt >= 2;
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(
              dest,
              JSON.stringify({
                model: "Qwen/Qwen2.5-VL-7B-Instruct",
                quantization: "4-bit",
                raw: "{}",
                parsed,
                hook_text: "",
                frame_times_sec: [10],
                duration_sec: 411.3,
                schema_version: 2,
                complete,
                slices: complete ? [sliceEntry(0), sliceEntry(1), sliceEntry(2)] : [sliceEntry(0)],
              }),
            );
            return;
          }
          writeValidColabArtifact(dest, path.basename(remote), tmpDir);
          return;
        }
        const attempt = newSessionNames.length;
        if (
          plan[attempt - 1] === "crash" ||
          plan[attempt - 1] === "crash-validate" ||
          plan[attempt - 1] === "crash-partial"
        ) {
          // Per-attempt counter: every crashing attempt observes one
          // successful poll, then 3 failures that trigger the probe.
          if (attempt !== lastCrashAttempt) {
            lastCrashAttempt = attempt;
            crashPolls = 0;
          }
          crashPolls += 1;
          if (crashPolls === 1) {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            const stage =
              plan[attempt - 1] === "crash-validate" ? "validating" : "analyzing";
            const progress =
              plan[attempt - 1] === "crash-partial"
                ? {
                    stage,
                    percent: 66,
                    message: "Qwen slice 1/3 done (0-180s).",
                    slices_completed: 1,
                    slices_total: 3,
                  }
                : { stage, percent: 55 };
            fs.writeFileSync(dest, JSON.stringify(progress));
            return;
          }
          throw new Error("File or directory not found: /content/output/progress.json");
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, JSON.stringify({ stage: "done", percent: 100, message: "Done" }));
      },
      stop: async () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    log: logLines
      ? {
          info: (msg, data) => logLines.push({ level: "info", msg, data }),
          warn: (msg, data) => logLines.push({ level: "warn", msg, data }),
          error: (msg, data) => logLines.push({ level: "error", msg, data }),
        }
      : undefined,
    sleepFn: async () => {},
    pollIntervalMs: 1,
    maxPolls: 50,
    maxConsecutiveDownloadFailures: 3,
    maxResumes,
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  const { jobId } = await runner.startColabJob({
    vodId: "vod_resume",
    vodPath,
    durationSec: 120,
  });
  for (let i = 0; i < 60; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const errEvent = events.find((e) => e.event === "error");
  const completeEvent = events.find((e) => e.event === "complete");
  const checkpoint = JSON.parse(
    fs.readFileSync(path.join(tmpDir, jobId, "checkpoint.json"), "utf8"),
  );
  return {
    errEvent,
    completeEvent,
    checkpoint,
    events,
    jobId,
    tmpDir,
    newSessionNames,
    uploads,
    launchCodes,
    downloadCalls,
    calls,
    restoreUploadAttempts,
  };
}

test("Phase 1 classifier: exact live mxhl0p9k session-lost wording maps to RUNTIME_CRASH, probe end-to-end fails RUNTIME_CRASH with one probe line", async () => {
  const { classifyCliError } = require("../../electron/colab/cliClient");
  // Exact string from live job mxhl0p9k (2026-12-10 20:17-20:34 WIB).
  const liveWording =
    "[colab] Session 'side-job-vod-1796806951424-013psy-mxhl0p9k' appears to be lost (404/401). Cleaning up.";
  assert.strictEqual(classifyCliError(liveWording, 1).code, "RUNTIME_CRASH");
  const logLines = [];
  const result = await runColabProbeScenario({
    launchStdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=123\n`,
    probeFn: async () => {
      // Built by the real classifier, not a hand-picked code.
      throw classifyCliError(liveWording, 1);
    },
    downloadFn: probeDownload404AfterFirst,
    logLines,
  });
  assert.ok(result.errEvent, "expected an error event for the lost session");
  assert.strictEqual(result.errEvent.data.errorCode, "RUNTIME_CRASH");
  assert.strictEqual(result.errEvent.data.retryable, true);
  assert.strictEqual(result.execCalls, 2, "launch + one state probe");
  const probeLines = probeLinesFor(logLines);
  assert.strictEqual(probeLines.length, 1, "exactly one probe log line");
  assert.strictEqual(probeLines[0].data.conclusion, "runtime_crash");
  assert.strictEqual(probeLines[0].data.reason, "probe_exec_session_dead");
  assert.ok(
    probeLines[0].data.probeError && probeLines[0].data.probeError.includes("appears to be lost"),
    "probe log keeps the live wording",
  );
});

test("Phase 1 classifier: genuine token-expiry wording does not map to RUNTIME_CRASH", async () => {
  const { classifyCliError } = require("../../electron/colab/cliClient");
  // The task's example string hits the pre-existing CLI_NOT_LOGGED_IN
  // branch ("re-authenticate") before the session branch, so it must map
  // to a login error, not RUNTIME_CRASH and not TOKEN_EXPIRED. This
  // documents the discrepancy instead of forcing the wrong code.
  assert.strictEqual(
    classifyCliError("google-colab-cli token expired, please re-authenticate", 1).code,
    "CLI_NOT_LOGGED_IN",
  );
  // A 401 token-expiry string with no login-branch trigger still maps to
  // TOKEN_EXPIRED, proving the session-lost fix did not swallow it.
  assert.strictEqual(
    classifyCliError("Colab API error 401: token expired, please sign in again", 1).code,
    "TOKEN_EXPIRED",
  );
  // And the session-lost string keeps winning over the 401 rule.
  assert.strictEqual(
    classifyCliError(
      "[colab] Session 'side-job-x' appears to be lost (404/401). Cleaning up.",
      1,
    ).code,
    "RUNTIME_CRASH",
  );
});

test("Phase 1 manifest: poll-driven stage downloads record verified entries with sha256 and runtime_id; a corrupt download is retried on the next poll", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");
  const crypto = require("crypto");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-manifest-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const events = [];
  const logLines = [];
  let progressPolls = 0;
  let whisperAttempts = 0;
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      sessions: async () => ({ stdout: "side-other\n" }),
      newSession: async () => {},
      upload: async () => {},
      uploadChunked: async () => {},
      install: async () => {},
      execCode: async () => {},
      download: async (_s, remote, dest) => {
        if (remote.endsWith("pipeline.log")) {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, "log");
          return;
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (remote.endsWith("progress.json")) {
          progressPolls += 1;
          const stage = progressPolls >= 3 ? "done" : "analyzing";
          const percent = progressPolls >= 3 ? 100 : 55;
          fs.writeFileSync(dest, JSON.stringify({ stage, percent, message: "Working" }));
          return;
        }
        if (path.basename(remote) === "whisper.json") {
          whisperAttempts += 1;
          if (whisperAttempts === 1) {
            // First checkpoint download is corrupt: not recorded verified.
            fs.writeFileSync(dest, "{bad json");
            return;
          }
        }
        writeValidColabArtifact(dest, path.basename(remote), tmpDir);
      },
      stop: async () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    log: {
      info: (msg, data) => logLines.push({ level: "info", msg, data }),
      warn: (msg, data) => logLines.push({ level: "warn", msg, data }),
      error: (msg, data) => logLines.push({ level: "error", msg, data }),
    },
    sleepFn: async () => {},
    pollIntervalMs: 1,
    maxPolls: 50,
    maxConsecutiveDownloadFailures: 3,
    maxResumes: 0,
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  const { jobId } = await runner.startColabJob({
    vodId: "vod_manifest",
    vodPath,
    durationSec: 120,
  });
  for (let i = 0; i < 60; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  try {
    assert.ok(events.some((e) => e.event === "complete"), "job must complete after the retry");
    assert.strictEqual(whisperAttempts, 2, "corrupt whisper retried on the next poll");
    const verifyWarn = logLines.find(
      (l) => l.msg === "colab_cli_checkpoint_verify_failed" && l.data.fileName === "whisper.json",
    );
    assert.ok(verifyWarn, "corrupt checkpoint download logs a verify warning");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(tmpDir, jobId, "colab_checkpoints.json"), "utf8"),
    );
    const whisper = manifest.find((e) => path.basename(e.artifact) === "whisper.json");
    assert.ok(whisper, "manifest has a whisper.json entry");
    assert.strictEqual(whisper.verified, true);
    assert.strictEqual(whisper.stage, "transcribing");
    assert.strictEqual(whisper.artifact, "/content/output/whisper.json");
    assert.strictEqual(whisper.runtime_id, null, "launch printed no RUNTIME_ID in this mock");
    const localBytes = fs.readFileSync(whisper.local_path);
    assert.strictEqual(whisper.bytes, localBytes.length);
    assert.strictEqual(
      whisper.sha256,
      crypto.createHash("sha256").update(localBytes).digest("hex"),
    );
    assert.ok(Number.isFinite(Date.parse(whisper.downloaded_at)), "downloaded_at is ISO-8601");
    const qwen = manifest.find((e) => path.basename(e.artifact) === "qwen_raw.json");
    assert.ok(qwen && qwen.verified === true, "qwen_raw.json recorded verified at done");
    const doneEntry = manifest.find((e) => path.basename(e.artifact) === ".done");
    assert.ok(doneEntry && doneEntry.verified === true, ".done recorded verified at done");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 1 checkpoint download: creates colab_jobs/<jobId>/output on a fresh job (live ENOENT regression, mxiokgvy)", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-ckptdir-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const events = [];
  const logLines = [];
  let progressPolls = 0;
  const artifactDownloads = {};
  // Valid artifact shapes, mirroring writeValidColabArtifact, but written
  // WITHOUT creating the destination directory: the real colab CLI does
  // not mkdir the download target, and the older mocks hid the bug by
  // mkdir-ing in the mock itself. On a fresh job colab_jobs/<jobId>/output
  // does not exist during polling, so the runner must create it or every
  // checkpoint download throws ENOENT exactly as live.
  const writeArtifactLikeRealCli = (dest, fileName) => {
    const jobId = jobIdFromCheckpointDir(tmpDir);
    let content;
    if (fileName === "whisper.json") {
      content = {
        model: "openai/whisper-large-v3-turbo",
        language: "indonesian",
        text: "halo dunia",
        segments: [
          {
            start_sec: 0,
            end_sec: 1,
            text: "halo dunia",
            words: [{ word: "halo", start_sec: 0, end_sec: 1 }],
          },
        ],
      };
    } else if (fileName === "qwen_raw.json") {
      content = {
        model: "Qwen/Qwen2.5-VL-7B-Instruct",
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
      };
    } else if (fileName === "candidates.json") {
      content = {
        job_id: jobId,
        vod_id: jobId,
        generator_version: "colab-plane1-v2",
        candidates: [{ candidate_id: `colab-${jobId}-001`, attention_line: "kamu berani menantang aku sekarang", attention_start_sec: 12.5, attention_offset_sec: 0.5 }],
        summary: { total: 1, layak_render: true },
      };
    } else if (fileName === ".done") {
      content = { job_id: jobId, candidates: 1, layak_render: true };
    } else if (fileName === "progress.json") {
      content = { stage: "done", percent: 100, message: "Done" };
    } else {
      content = {};
    }
    fs.writeFileSync(dest, JSON.stringify(content));
  };
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      sessions: async () => ({ stdout: "side-other\n" }),
      newSession: async () => {},
      upload: async () => {},
      uploadChunked: async () => {},
      install: async () => {},
      execCode: async () => {},
      download: async (_s, remote, dest) => {
        if (remote.endsWith("pipeline.log")) {
          fs.writeFileSync(dest, "log");
          return;
        }
        if (remote.endsWith("progress.json") && !dest.includes("colab_jobs")) {
          progressPolls += 1;
          const stage = progressPolls >= 3 ? "done" : "analyzing";
          const percent = progressPolls >= 3 ? 100 : 55;
          fs.writeFileSync(dest, JSON.stringify({ stage, percent, message: "Working" }));
          return;
        }
        const fileName = path.basename(remote);
        artifactDownloads[fileName] = (artifactDownloads[fileName] || 0) + 1;
        writeArtifactLikeRealCli(dest, fileName);
      },
      stop: async () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    log: {
      info: (msg, data) => logLines.push({ level: "info", msg, data }),
      warn: (msg, data) => logLines.push({ level: "warn", msg, data }),
      error: (msg, data) => logLines.push({ level: "error", msg, data }),
    },
    sleepFn: async () => {},
    pollIntervalMs: 1,
    maxPolls: 50,
    maxConsecutiveDownloadFailures: 3,
    maxResumes: 0,
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  const { jobId } = await runner.startColabJob({
    vodId: "vod_ckptdir",
    vodPath,
    durationSec: 120,
  });
  for (let i = 0; i < 60; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  try {
    assert.ok(events.some((e) => e.event === "complete"), "job must complete");
    const failed = logLines.filter((l) => l.msg === "colab_cli_checkpoint_download_failed");
    assert.strictEqual(
      failed.length,
      0,
      `no checkpoint download may fail on a fresh job, got ${JSON.stringify(failed)}`,
    );
    // Each artifact downloaded exactly once: the poll-time checkpoint
    // landed, so the final repair pass had nothing to re-download.
    // Without the fix the whisper checkpoint fails every poll and the
    // final pass downloads it again.
    assert.strictEqual(artifactDownloads["whisper.json"], 1, "whisper checkpoint landed during polling");
    assert.strictEqual(artifactDownloads["qwen_raw.json"], 1);
    assert.strictEqual(artifactDownloads["candidates.json"], 1);
    assert.strictEqual(artifactDownloads[".done"], 1);
    const localWhisper = path.join(tmpDir, jobId, "colab_jobs", jobId, "output", "whisper.json");
    assert.ok(fs.existsSync(localWhisper), "checkpoint file exists in the created output dir");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(tmpDir, jobId, "colab_checkpoints.json"), "utf8"),
    );
    const whisper = manifest.find((e) => path.basename(e.artifact) === "whisper.json");
    assert.ok(whisper && whisper.verified === true, "whisper.json recorded verified");
    assert.strictEqual(whisper.local_path, localWhisper);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 1 resume: RUNTIME_CRASH after a whisper checkpoint resumes as side-<jobId>-r1 with --resume-from-stage analyze and restores whisper.json", async () => {
  const { sanitizeSessionName } = require("../../electron/colab/cliClient");
  const logLines = [];
  const result = await runColabResumeScenario({
    plan: ["crash", "done"],
    logLines,
  });
  try {
    assert.ok(result.completeEvent, "resumed job must complete");
    assert.strictEqual(result.checkpoint.status, "COMPLETED");
    assert.strictEqual(result.newSessionNames.length, 2, "attempt 1 + one resume");
    assert.strictEqual(result.newSessionNames[0], sanitizeSessionName(result.jobId));
    assert.strictEqual(
      result.newSessionNames[1],
      sanitizeSessionName(`${result.jobId}-r1`),
      "resume session is side-<jobId>-r1",
    );
    assert.strictEqual(result.launchCodes.length, 2, "one launch per attempt");
    assert.ok(
      result.launchCodes[1].code.includes("--resume-from-stage") &&
        result.launchCodes[1].code.includes("analyze"),
      "resume launch passes --resume-from-stage analyze",
    );
    assert.ok(
      !result.launchCodes[0].code.includes("--resume-from-stage"),
      "first launch is a full run",
    );
    const restore = result.uploads.find((u) => u.remote === "/content/output/whisper.json");
    assert.ok(restore, "verified whisper.json restored to the fresh runtime");
    assert.strictEqual(restore.session, result.newSessionNames[1]);
    assert.ok(
      restore.local.endsWith(path.join("colab_jobs", result.jobId, "output", "whisper.json")),
      "restore reads the checkpointed local copy",
    );
    const resumeLine = logLines.find((l) => l.msg === "colab_cli_resume_attempt");
    assert.ok(resumeLine, "resume is logged");
    assert.strictEqual(resumeLine.data.attempt, 1);
    assert.strictEqual(resumeLine.data.resumeStage, "analyze");
    assert.deepStrictEqual(resumeLine.data.plannedSkippedStages, ["transcribing"]);
  } finally {
    fs.rmSync(result.tmpDir, { recursive: true, force: true });
  }
});

test("Partial checkpoint: reclaim after slice 1 of 3 downloads the partial during polling and resume restores it for reuse", async () => {
  const logLines = [];
  const result = await runColabResumeScenario({
    plan: ["crash-partial", "done"],
    logLines,
  });
  try {
    assert.ok(result.completeEvent, "resumed job must complete");
    assert.strictEqual(result.checkpoint.status, "COMPLETED");
    // The partial was pulled during analyzing, before the reclaim:
    // qwen_raw.json downloads once as partial, once as complete.
    const qwenDownloads = result.downloadCalls.filter((r) =>
      r.endsWith("/qwen_raw.json"),
    );
    assert.strictEqual(qwenDownloads.length, 2, "partial during poll + complete at done");
    // Resume derives analyze (not validate) from a partial checkpoint.
    const resumeLine = logLines.find((l) => l.msg === "colab_cli_resume_attempt");
    assert.ok(resumeLine, "resume is logged");
    assert.strictEqual(resumeLine.data.resumeStage, "analyze");
    assert.deepStrictEqual(resumeLine.data.plannedSkippedStages, ["transcribing"]);
    assert.ok(
      result.launchCodes[1].code.includes("--resume-from-stage") &&
        result.launchCodes[1].code.includes("analyze"),
      "resume launch passes --resume-from-stage analyze",
    );
    // Both whisper and the 1-slice partial qwen_raw.json restore to
    // the fresh runtime, so the pipeline reuses slice 1 and only runs
    // slices 2-3 (pipeline-side reuse is covered in
    // test_analyze_resume_reuses_partial_slices).
    const whisperRestore = result.uploads.find(
      (u) => u.remote === "/content/output/whisper.json",
    );
    assert.ok(whisperRestore, "whisper.json restored");
    const qwenRestore = result.uploads.find(
      (u) => u.remote === "/content/output/qwen_raw.json",
    );
    assert.ok(qwenRestore, "partial qwen_raw.json restored");
    assert.strictEqual(qwenRestore.session, result.newSessionNames[1]);
    const restoredQwen = JSON.parse(qwenRestore.content);
    assert.strictEqual(restoredQwen.complete, false, "restored file is the partial");
    assert.strictEqual(restoredQwen.slices.length, 1, "restored partial carries slice 1");
    assert.strictEqual(restoredQwen.slices[0].slice_index, 0);
    // Final manifest records the complete file, all 3 slices.
    const manifest = JSON.parse(
      fs.readFileSync(path.join(result.tmpDir, result.jobId, "colab_checkpoints.json"), "utf8"),
    );
    const qwen = manifest.find((e) => path.basename(e.artifact) === "qwen_raw.json");
    assert.ok(qwen && qwen.verified === true, "qwen_raw.json verified");
    assert.strictEqual(qwen.complete, true);
    assert.strictEqual(qwen.slices_completed, 3);
    const localQwen = JSON.parse(fs.readFileSync(qwen.local_path, "utf8"));
    assert.strictEqual(localQwen.complete, true, "local copy is the complete file");
    assert.strictEqual(localQwen.slices.length, 3);
  } finally {
    fs.rmSync(result.tmpDir, { recursive: true, force: true });
  }
});

test("Phase 1 retry budget: two RUNTIME_CRASHes resume twice, the third fails the job with no third resume", async () => {
  const logLines = [];
  const result = await runColabResumeScenario({
    plan: ["crash", "crash", "crash"],
    logLines,
    maxResumes: 2,
  });
  try {
    assert.ok(result.errEvent, "expected an error event after the budget is spent");
    assert.strictEqual(result.errEvent.data.errorCode, "RUNTIME_CRASH");
    assert.strictEqual(result.checkpoint.status, "FAILED");
    assert.strictEqual(result.newSessionNames.length, 3, "base + r1 + r2, no r3");
    assert.ok(result.newSessionNames[1].endsWith("-r1"));
    assert.ok(result.newSessionNames[2].endsWith("-r2"));
    assert.strictEqual(result.launchCodes.length, 3);
    const resumeLines = logLines.filter((l) => l.msg === "colab_cli_resume_attempt");
    assert.strictEqual(resumeLines.length, 2, "exactly two resumes logged");
    assert.strictEqual(resumeLines[0].data.attempt, 1);
    assert.strictEqual(resumeLines[1].data.attempt, 2);
  } finally {
    fs.rmSync(result.tmpDir, { recursive: true, force: true });
  }
});

test("Phase 1 collision check: a sessions listing containing the name fails closed before provision", async () => {
  const { sanitizeSessionName } = require("../../electron/colab/cliClient");
  const logLines = [];
  // The listing is built from the RUNNING checkpoint the runner wrote,
  // so it names the exact session the runner is about to provision.
  const sessionsStdout = (cacheDir) => {
    const jobId = jobIdFromCheckpointDir(cacheDir);
    return `${sanitizeSessionName(jobId)}\nside-other\n`;
  };
  const result = await runColabResumeScenario({
    plan: ["done"],
    logLines,
    sessionsStdout,
    maxResumes: 0,
  });
  try {
    assert.ok(result.errEvent, "expected an error event for the collision");
    assert.strictEqual(result.errEvent.data.errorCode, "COLAB_CLI_ERROR");
    assert.strictEqual(result.errEvent.data.error, "Analisis Colab gagal, periksa log lalu jalankan ulang.");
  assert.ok(logLines.some((l) => l.msg === "colab_cli_job_failed" && l.data.detail.includes("already exists")), "detail stays in log");
    assert.strictEqual(result.checkpoint.status, "FAILED");
    assert.strictEqual(result.newSessionNames.length, 0, "newSession never called");
    assert.strictEqual(result.launchCodes.length, 0, "nothing launched");
    const checkLine = logLines.find((l) => l.msg === "colab_cli_session_collision_check");
    assert.ok(checkLine, "collision check is logged");
    assert.strictEqual(checkLine.data.collided, true);
    assert.strictEqual(checkLine.data.sessionName, sanitizeSessionName(result.jobId));
  } finally {
    fs.rmSync(result.tmpDir, { recursive: true, force: true });
  }
});

test("Phase 1 WSL distinction: inconclusive probe plus dead WSL fails WSL_MISSING with install guidance", async () => {
  const { ColabMcpError } = require("../../electron/colab/mcpClient");
  const logLines = [];
  // WSL is alive at the start (so the job provisions and polls) and dead
  // by the time the inconclusive probe asks: the runner must tell a dead
  // WSL apart from a dead Colab runtime.
  const result = await runColabProbeScenario({
    launchStdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=123\n`,
    probeFn: async () => {
      throw new ColabMcpError(
        "DEADLINE_EXCEEDED",
        "WSL colab command timed out after 30s.",
      );
    },
    downloadFn: probeDownload404AfterFirst,
    logLines,
    wslAvailable: (callCount) => callCount === 1,
  });
  assert.ok(result.errEvent, "expected an error event for dead WSL");
  assert.strictEqual(result.errEvent.data.errorCode, "WSL_MISSING");
  assert.ok(result.errEvent.data.error.includes("wsl --install"));
  assert.strictEqual(result.checkpoint.status, "FAILED");
  const probeLines = probeLinesFor(logLines);
  assert.strictEqual(probeLines.length, 2, "inconclusive line plus WSL-dead line");
  assert.strictEqual(probeLines[0].data.conclusion, "inconclusive");
  assert.strictEqual(probeLines[0].data.reason, "probe_exec_failed");
  assert.strictEqual(probeLines[1].data.conclusion, "inconclusive");
  assert.strictEqual(probeLines[1].data.reason, "probe_inconclusive_wsl_dead");
  assert.ok(probeLines[1].data.wslError, "WSL error is logged");
});

test("Phase 1 deriveResumeStage: pure mapping over verified manifest entries", async () => {
  const { deriveResumeStage } = require("../../electron/colab/cliRunner");
  const entry = (fileName, verified) => ({
    stage: "transcribing",
    artifact: `/content/output/${fileName}`,
    local_path: `/tmp/${fileName}`,
    bytes: 10,
    sha256: "abc",
    downloaded_at: "2026-12-10T00:00:00.000Z",
    runtime_id: "boot-a",
    verified,
  });
  assert.strictEqual(deriveResumeStage([]), "transcribe");
  assert.strictEqual(deriveResumeStage([entry("whisper.json", false)]), "transcribe");
  assert.strictEqual(deriveResumeStage([entry("whisper.json", true)]), "analyze");
  assert.strictEqual(
    deriveResumeStage([entry("whisper.json", true), entry("qwen_raw.json", true)]),
    "validate",
  );
  assert.strictEqual(deriveResumeStage([entry("qwen_raw.json", true)]), "validate");
  assert.strictEqual(deriveResumeStage([entry("candidates.json", true)]), "validate");
  assert.strictEqual(
    deriveResumeStage([
      entry("whisper.json", true),
      entry("qwen_raw.json", true),
      entry("candidates.json", true),
    ]),
    "validate",
  );
  // A partial qwen_raw.json (complete=false) derives analyze, never
  // validate, with or without a whisper checkpoint beside it.
  const partialQwen = { ...entry("qwen_raw.json", true), complete: false, slices_completed: 1 };
  assert.strictEqual(deriveResumeStage([entry("whisper.json", true), partialQwen]), "analyze");
  assert.strictEqual(deriveResumeStage([partialQwen]), "analyze");
  const completeQwen = { ...entry("qwen_raw.json", true), complete: true, slices_completed: 3 };
  assert.strictEqual(deriveResumeStage([entry("whisper.json", true), completeQwen]), "validate");
  // Effective stage: analyze with only the partial restored stays
  // analyze (pipeline re-transcribes, then reuses finished slices).
  const { computeEffectiveResumeStage } = require("../../electron/colab/cliRunner");
  assert.strictEqual(
    computeEffectiveResumeStage("analyze", { "whisper.json": false, "qwen_raw.json": true }),
    "analyze",
  );
  assert.strictEqual(
    computeEffectiveResumeStage("analyze", { "whisper.json": false, "qwen_raw.json": false }),
    "transcribe",
  );
});

test("Phase 1 per-part upload retry: a part failing twice then succeeding completes, a part failing 3 times rejects, a reassembly failure retries the full upload once", async () => {
  const { createColabCliClient } = require("../../electron/colab/cliClient");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-retry-"));

  function buildRetryMockClient({ failUploadCalls = [], failExecCalls = [] } = {}) {
    const counts = { upload: 0, exec: 0 };
    const client = createColabCliClient({
      spawn: (exe, args) => {
        assert.strictEqual(exe, "wsl.exe");
        const cmd = args[3] || "";
        const proc = new EventEmitter();
        proc.stdin = { write: () => {}, end: () => {} };
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {};
        setImmediate(() => {
          const isUpload = cmd.includes("colab 'upload'");
          const isExec = cmd.includes("colab 'exec'");
          if (isUpload) {
            counts.upload += 1;
            if (failUploadCalls.includes(counts.upload)) {
              proc.stderr.emit("data", "400 Client Error: Bad Request");
              proc.emit("close", 1);
              return;
            }
          }
          if (isExec) {
            counts.exec += 1;
            if (failExecCalls.includes(counts.exec)) {
              proc.stderr.emit("data", "ValueError: reassembled size mismatch: got 10, expected 48");
              proc.emit("close", 1);
              return;
            }
          }
          proc.emit("close", 0);
        });
        return proc;
      },
    });
    return { client, counts };
  }

  function listUploadTmpDirs() {
    return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("side-colab-upload-"));
  }

  const bigPath = path.join(tmpDir, "big.mp4");
  fs.writeFileSync(bigPath, Buffer.alloc(48, 7));
  const baselineTmpDirs = listUploadTmpDirs();

  // Part 1 fails twice (1s sleep between attempts), then succeeds.
  const flaky = buildRetryMockClient({ failUploadCalls: [1, 2] });
  const flakyRes = await flaky.client.uploadChunked("side-job-1", bigPath, "/content/big.mp4", {
    chunkBytes: 24,
  });
  assert.strictEqual(flakyRes.chunkCount, 2);
  assert.strictEqual(flaky.counts.upload, 4, "part1 x3 attempts + part2 x1");
  assert.strictEqual(flaky.counts.exec, 1, "one reassembly");

  // Part 1 fails all 3 attempts: the job aborts, temp dir cleaned.
  const failing = buildRetryMockClient({ failUploadCalls: [1, 2, 3] });
  await assert.rejects(
    () =>
      failing.client.uploadChunked("side-job-1", bigPath, "/content/big.mp4", {
        chunkBytes: 24,
      }),
    (err) => /Bad Request|exited with code 1/.test(err.detail || err.message),
  );
  assert.strictEqual(failing.counts.upload, 3, "no 4th attempt for a dead part");
  assert.deepStrictEqual(listUploadTmpDirs(), baselineTmpDirs);

  // Reassembly fails once: the full upload (both parts) runs a second time.
  const badReassemble = buildRetryMockClient({ failExecCalls: [1] });
  const retryRes = await badReassemble.client.uploadChunked(
    "side-job-1",
    bigPath,
    "/content/big.mp4",
    { chunkBytes: 24 },
  );
  assert.strictEqual(retryRes.chunkCount, 2);
  assert.strictEqual(badReassemble.counts.upload, 4, "two parts x two passes");
  assert.strictEqual(badReassemble.counts.exec, 2, "failed reassembly + retry");
  assert.deepStrictEqual(listUploadTmpDirs(), baselineTmpDirs);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Phase 1 final-download repair: verified local copies skip download, a failed checkpoint download is repaired, a corrupt local copy is replaced", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");

  async function runRepairScenario(mode) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-repair-"));
    const vodPath = path.join(tmpDir, "slice.mp4");
    fs.writeFileSync(vodPath, Buffer.from("mp4"));
    const events = [];
    let progressPolls = 0;
    const downloadCounts = {};
    const runner = createColabCliRunner({
      cli: {
        checkWslAvailable: async () => ({ available: true }),
        checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
        sessions: async () => ({ stdout: "side-other\n" }),
        newSession: async () => {},
        upload: async () => {},
        uploadChunked: async () => {},
        install: async () => {},
        execCode: async () => {},
        download: async (_s, remote, dest) => {
          if (remote.endsWith("pipeline.log")) {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(dest, "log");
            return;
          }
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          if (remote.endsWith("progress.json")) {
            progressPolls += 1;
            const done = progressPolls >= 2;
            fs.writeFileSync(
              dest,
              JSON.stringify({
                stage: done ? "done" : "analyzing",
                percent: done ? 100 : 55,
                message: "Working",
              }),
            );
            return;
          }
          const base = path.basename(remote);
          downloadCounts[base] = (downloadCounts[base] || 0) + 1;
          if (mode === "failed-checkpoint" && base === "qwen_raw.json" && downloadCounts[base] === 1) {
            throw new Error("transient download flake");
          }
          if (mode === "corrupt-local" && base === "candidates.json" && downloadCounts[base] === 1) {
            fs.writeFileSync(dest, "{bad json");
            return;
          }
          writeValidColabArtifact(dest, base, tmpDir);
        },
        stop: async () => {},
      },
      paths: {
        ANALYSIS_CACHE_DIR: tmpDir,
        REPO_ROOT: path.resolve(__dirname, "../.."),
        VENV_INTEL_PYTHON: process.execPath,
      },
      sendToRenderer: (_ch, msg) => events.push(msg),
      sleepFn: async () => {},
      pollIntervalMs: 1,
      maxPolls: 50,
      maxConsecutiveDownloadFailures: 3,
      maxResumes: 0,
      spawn: (_exe, _args) => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setImmediate(() => proc.emit("close", 0));
        return proc;
      },
    });
    const { jobId } = await runner.startColabJob({
      vodId: "vod_repair",
      vodPath,
      durationSec: 120,
    });
    for (let i = 0; i < 60; i++) {
      if (events.some((e) => e.event === "complete" || e.event === "error")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const result = { events, jobId, tmpDir, downloadCounts };
    if (!events.some((e) => e.event === "complete")) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    return result;
  }

  // Verified local copies: each artifact downloaded exactly once, in the
  // poll loop; the repair pass skips them all.
  const skipped = await runRepairScenario("skip");
  try {
    assert.ok(skipped.events.some((e) => e.event === "complete"), "skip run must complete");
    assert.deepStrictEqual(skipped.downloadCounts, {
      "whisper.json": 1,
      "qwen_raw.json": 1,
      "candidates.json": 1,
      ".done": 1,
    });
  } finally {
    fs.rmSync(skipped.tmpDir, { recursive: true, force: true });
  }

  // Failed checkpoint download: qwen_raw.json is repaired in the final
  // pass and the job still completes.
  const repaired = await runRepairScenario("failed-checkpoint");
  try {
    assert.ok(repaired.events.some((e) => e.event === "complete"), "repair run must complete");
    assert.strictEqual(repaired.downloadCounts["qwen_raw.json"], 2);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(repaired.tmpDir, repaired.jobId, "colab_checkpoints.json"), "utf8"),
    );
    const qwen = manifest.find((e) => path.basename(e.artifact) === "qwen_raw.json");
    assert.ok(qwen && qwen.verified === true, "repaired qwen recorded verified");
  } finally {
    fs.rmSync(repaired.tmpDir, { recursive: true, force: true });
  }

  // Corrupt local copy: candidates.json is re-downloaded and replaced.
  const replaced = await runRepairScenario("corrupt-local");
  try {
    assert.ok(replaced.events.some((e) => e.event === "complete"), "replace run must complete");
    assert.strictEqual(replaced.downloadCounts["candidates.json"], 2);
    const finalCandidates = JSON.parse(
      fs.readFileSync(
        path.join(replaced.tmpDir, replaced.jobId, "colab_jobs", replaced.jobId, "output", "candidates.json"),
        "utf8",
      ),
    );
    assert.strictEqual(finalCandidates.job_id, replaced.jobId, "final copy carries this job_id");
  } finally {
    fs.rmSync(replaced.tmpDir, { recursive: true, force: true });
  }
});


test("Colab CLI duplicate guard: second start for the same VOD rejects ALREADY_RUNNING, getActiveJobForVod tracks the live job", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-dup-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const events = [];
  let installResolve;
  const installGate = new Promise((resolve) => {
    installResolve = resolve;
  });
  const downloadAttempts = {};
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      newSession: async () => {},
      upload: async () => {},
      uploadChunked: async () => {},
      install: async () => installGate,
      execCode: async () => {},
      download: async (_s, remote, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (remote.endsWith("progress.json")) {
          fs.writeFileSync(dest, JSON.stringify({ stage: "done", percent: 100, message: "Done" }));
        } else {
          const base = path.basename(remote);
          downloadAttempts[base] = (downloadAttempts[base] || 0) + 1;
          // First candidates.json download flakes once: the retry must save it.
          if (base === "candidates.json" && downloadAttempts[base] === 1) {
            throw new Error("transient download flake");
          }
          writeValidColabArtifact(dest, base, tmpDir);
        }
      },
      stop: async () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    sleepFn: async () => {},
    pollIntervalMs: 1,
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });

  // Two concurrent starts for the same VOD: exactly one wins.
  const [first, second] = await Promise.allSettled([
    runner.startColabJob({ vodId: "vod_dup", vodPath, durationSec: 120 }),
    runner.startColabJob({ vodId: "vod_dup", vodPath, durationSec: 120 }),
  ]);
  const winner = first.status === "fulfilled" ? first.value : second.value;
  const loser = first.status === "rejected" ? first.reason : second.reason;
  assert.strictEqual(winner.ok, true);
  assert.strictEqual(loser.code, "ALREADY_RUNNING");
  assert.deepStrictEqual(runner.getActiveJobForVod("vod_dup"), {
    jobId: winner.jobId,
    vodId: "vod_dup",
    backend: "cli-wsl",
  });
  assert.strictEqual(runner.getActiveJobForVod("vod_other"), null);

  // Sequential duplicate while the first job is gated on install.
  await assert.rejects(
    () => runner.startColabJob({ vodId: "vod_dup", vodPath, durationSec: 120 }),
    (err) => err.code === "ALREADY_RUNNING",
  );

  installResolve();
  for (let i = 0; i < 40; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(events.some((e) => e.event === "complete" && e.data.backend === "cli-wsl"));
  assert.strictEqual(downloadAttempts["candidates.json"], 2, "download stage retried the flake");
  assert.strictEqual(runner.getActiveJobForVod("vod_dup"), null);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Colab slice guard: durationSec 0 or negative is unknown, probes, and rejects when unresolvable", async () => {
  const { resolveSliceDurationSec } = require("../../electron/colab/colabRunner");
  const { ColabMcpError } = require("../../electron/colab/mcpClient");
  const vodPath = "/tmp/fake-slice.mp4";
  const isTooLong = (err) => err instanceof ColabMcpError && err.code === "VOD_TOO_LONG";

  await assert.rejects(
    () => resolveSliceDurationSec({ vodPath, durationSec: 0, probeDurationSec: async () => null }),
    isTooLong,
  );
  assert.strictEqual(
    await resolveSliceDurationSec({ vodPath, durationSec: 0, probeDurationSec: async () => 120 }),
    120,
  );
  assert.strictEqual(
    await resolveSliceDurationSec({ vodPath, durationSec: -5, probeDurationSec: async () => 180 }),
    180,
  );
  await assert.rejects(
    () => resolveSliceDurationSec({ vodPath, durationSec: undefined, probeDurationSec: async () => 0 }),
    isTooLong,
  );
  await assert.rejects(
    () => resolveSliceDurationSec({
      vodPath,
      durationSec: 0,
      probeDurationSec: async () => { throw new Error("ffprobe boom"); },
    }),
    isTooLong,
  );
  assert.strictEqual(
    await resolveSliceDurationSec({
      vodPath,
      durationSec: 600,
      probeDurationSec: async () => { throw new Error("probe must not run for known durations"); },
    }),
    600,
  );
});

test("Colab CLI poll hardening: corrupt progress.json fails after 3 strikes, empty download counts as a failure, polled percent never goes backwards", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");

  async function runPollScenario(kind) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-poll-"));
    const vodPath = path.join(tmpDir, "slice.mp4");
    fs.writeFileSync(vodPath, Buffer.from("mp4"));
    const events = [];
    let dlPollCount = 0;
    const runner = createColabCliRunner({
      cli: {
        checkWslAvailable: async () => ({ available: true }),
        checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
        newSession: async () => {},
        upload: async () => {},
        uploadChunked: async () => {},
        install: async () => {},
        execCode: async () => {},
        download: async (_s, remote, dest) => {
          if (remote.endsWith("pipeline.log")) {
            fs.writeFileSync(dest, "log");
            return;
          }
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          if (!remote.endsWith("progress.json")) {
            // Stage-artifact downloads (poll-driven checkpoints and the
            // final repair pass) get valid artifacts, not progress JSON.
            writeValidColabArtifact(dest, path.basename(remote), tmpDir);
            return;
          }
          dlPollCount += 1;
          if (kind === "corrupt") {
            fs.writeFileSync(dest, "{not json");
            return;
          }
          if (kind === "empty") {
            return;
          }
          if (kind === "stale-error") {
            // Re-analysis on a reused runtime: first poll reads the
            // previous job's legacy error progress (no job_id, OOM
            // detail), then this job's own done progress. The stale
            // error must never fail this job (live mxjwnkha).
            if (dlPollCount === 1) {
              fs.writeFileSync(dest, JSON.stringify({
                stage: "error",
                percent: 0,
                error: "CUDA out of memory. 14.20 GiB allocated stale job",
              }));
              return;
            }
            fs.writeFileSync(dest, JSON.stringify({ stage: "done", percent: 100, message: "Done" }));
            return;
          }
          // monotonic: raw percents go 15 -> 55 -> 100 (first poll below launch 35)
          const stage = dlPollCount === 1
            ? { stage: "transcribing", percent: 15 }
            : dlPollCount === 2
              ? { stage: "analyzing", percent: 55 }
              : { stage: "done", percent: 100, message: "Done" };
          fs.writeFileSync(dest, JSON.stringify(stage));
        },
        stop: async () => {},
      },
      paths: {
        ANALYSIS_CACHE_DIR: tmpDir,
        REPO_ROOT: path.resolve(__dirname, "../.."),
        VENV_INTEL_PYTHON: process.execPath,
      },
      sendToRenderer: (_ch, msg) => events.push(msg),
      sleepFn: async () => {},
      pollIntervalMs: 1,
      maxPolls: 50,
      maxConsecutiveDownloadFailures: 3,
      spawn: (_exe, _args) => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setImmediate(() => proc.emit("close", 0));
        return proc;
      },
    });
    await runner.startColabJob({ vodId: "vod_poll", vodPath, durationSec: 120 });
    for (let i = 0; i < 40; i++) {
      if (events.some((e) => e.event === "error" || e.event === "complete")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const result = { events, dlPollCount };
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return result;
  }

  const corrupt = await runPollScenario("corrupt");
  const corruptErr = corrupt.events.find((e) => e.event === "error");
  assert.ok(corruptErr, "expected an error event for corrupt progress.json");
  assert.strictEqual(corruptErr.data.error, "Analisis Colab gagal, periksa log lalu jalankan ulang.");
  assert.strictEqual(corrupt.dlPollCount, 3);

  const empty = await runPollScenario("empty");
  const emptyErr = empty.events.find((e) => e.event === "error");
  assert.ok(emptyErr, "expected an error event for empty downloads");
  assert.strictEqual(emptyErr.data.error, "Analisis Colab gagal, periksa log lalu jalankan ulang.");
  assert.strictEqual(empty.dlPollCount, 3);

  const stale = await runPollScenario("stale-error");
  assert.ok(
    stale.events.some((e) => e.event === "complete"),
    "stale legacy error progress must not fail a re-analysis job",
  );
  assert.ok(!stale.events.some((e) => e.event === "error"));

  const mono = await runPollScenario("monotonic");
  assert.ok(mono.events.some((e) => e.event === "complete"));
  const percents = mono.events
    .filter((e) => e.event === "progress")
    .map((e) => e.data.percent);
  assert.ok(percents.length > 0, "expected progress events");
  for (let i = 1; i < percents.length; i++) {
    assert.ok(
      percents[i] >= percents[i - 1],
      `percent went backwards: ${percents[i - 1]} -> ${percents[i]}`,
    );
  }
  assert.ok(!percents.includes(15), "raw 15% poll must be clamped to the 35% launch level");
});

test("runPythonWorker times out a hung worker and reports it", async () => {
  const { runPythonWorker } = require("../../electron/colab/colabRunner");
  const { EventEmitter } = require("events");
  const hangingSpawn = () => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => proc.emit("close", -1);
    return proc;
  };
  await assert.rejects(
    () => runPythonWorker(hangingSpawn, "python", ["merge_colab_candidates.py"], "/tmp", { timeoutMs: 50 }),
    /timed out after 50ms/,
  );
});

test("Colab IPC: get-active-job reports the live CLI job, get-last-progress reads colab_progress.json", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { registerColabIpc } = require("../../electron/ipc/colabIpc");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-ipc-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const events = [];
  let installResolve;
  const installGate = new Promise((resolve) => {
    installResolve = resolve;
  });
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      newSession: async () => {},
      upload: async () => {},
      uploadChunked: async () => {},
      install: async () => installGate,
      execCode: async () => {},
      download: async (_s, remote, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (remote.endsWith("progress.json")) {
          fs.writeFileSync(dest, JSON.stringify({ stage: "done", percent: 100, message: "Done" }));
        } else {
          writeValidColabArtifact(dest, path.basename(remote), tmpDir);
        }
      },
      stop: async () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    sleepFn: async () => {},
    pollIntervalMs: 1,
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  const handlers = new Map();
  registerColabIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    paths: { DATA_DIR: tmpDir, ANALYSIS_CACHE_DIR: tmpDir },
    helpers: {
      assertSafeJobId: (id) => {
        if (typeof id !== "string" || !/^job_[a-zA-Z0-9_-]+$/.test(id)) {
          throw new Error(`Invalid job ID: ${id}`);
        }
      },
    },
    colabOAuth: { getAuthStatus: () => ({ configured: false }) },
    colabMcp: {},
    colabRuntimeManager: { cleanupAll: async () => {} },
    colabRunner: {
      startColabJob: async () => ({}),
      cancelColabJob: () => ({ ok: false }),
      getActiveJobForVod: () => null,
    },
    colabCli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      usage: async () => ({ stdout: "" }),
    },
    colabCliRunner: runner,
  });

  assert.deepStrictEqual(
    await handlers.get("colab:get-active-job")(null, { vodId: "vod_ipc" }),
    {
      active: false,
      jobId: null,
      vodId: "vod_ipc",
      backend: null,
      status: null,
      health: null,
      reconciled: false,
      hasCandidateResults: false,
      needsRecovery: false,
      errorMessage: null,
      lastVerifiedStage: null,
      retryFromStage: null,
      retryFromScratch: true,
      derivedCompleted: false,
      canReattach: false,
      reattachOffer: false,
      reattachNeedsProbe: false,
      orphaned: false,
    },
  );
  const { jobId } = await runner.startColabJob({ vodId: "vod_ipc", vodPath, durationSec: 120 });
  assert.deepStrictEqual(
    await handlers.get("colab:get-active-job")(null, { vodId: "vod_ipc" }),
    {
      active: true,
      jobId,
      vodId: "vod_ipc",
      backend: "cli-wsl",
      status: "RUNNING",
      health: "HEALTHY",
      reconciled: true,
      hasCandidateResults: false,
      needsRecovery: false,
      errorMessage: null,
      lastVerifiedStage: null,
      retryFromStage: "transcribe",
      retryFromScratch: true,
      derivedCompleted: false,
      canReattach: false,
      reattachOffer: false,
      reattachNeedsProbe: false,
      orphaned: false,
    },
  );

  fs.writeFileSync(
    path.join(tmpDir, jobId, "colab_progress.json"),
    JSON.stringify({ stage: "analyzing", percent: 55, message: "Analyzing" }),
  );
  assert.deepStrictEqual(
    await handlers.get("colab:get-last-progress")(null, { jobId }),
    { progress: { stage: "analyzing", percent: 55, message: "Analyzing" } },
  );
  assert.deepStrictEqual(
    await handlers.get("colab:get-last-progress")(null, { jobId: "job_vod_ipc_nope" }),
    { progress: null },
  );
  await assert.rejects(
    () => handlers.get("colab:get-last-progress")(null, { jobId: "../../etc" }),
    /Invalid job ID/,
  );

  installResolve();
  for (let i = 0; i < 40; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(events.some((e) => e.event === "complete"));
  // After completion the reconciled state reports the COMPLETED job
  // (status, health, last verified stage from the manifest) instead of
  // reading as inactive with no explanation.
  assert.deepStrictEqual(
    await handlers.get("colab:get-active-job")(null, { vodId: "vod_ipc" }),
    {
      active: false,
      jobId,
      vodId: "vod_ipc",
      backend: "cli-wsl",
      status: "COMPLETED",
      health: "HEALTHY",
      reconciled: true,
      hasCandidateResults: false,
      needsRecovery: false,
      errorMessage: null,
      lastVerifiedStage: "done",
      retryFromStage: "validate",
      retryFromScratch: false,
      derivedCompleted: false,
      canReattach: false,
      reattachOffer: false,
      reattachNeedsProbe: false,
      orphaned: false,
    },
  );

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("listAnalysisJobs surfaces source, backend, and errorMessage from the checkpoint", async () => {
  const { listAnalysisJobs } = require("../../electron/ipc/vodIpc");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-job-fields-"));
  const jobDir = path.join(cacheDir, "job_vod_f_failed");
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, "checkpoint.json"),
    JSON.stringify({
      job_id: "job_vod_f_failed",
      vod_id: "vod_f",
      status: "FAILED",
      source: "colab",
      backend: "cli-wsl",
      error_message: "Colab runtime disconnected...",
      updated_at: "2026-12-10T11:16:22.000Z",
    }),
  );
  const jobs = listAnalysisJobs({ fs, path, cacheDir, vodId: "vod_f" });
  assert.strictEqual(jobs.length, 1);
  assert.deepStrictEqual(jobs[0], {
    jobId: "job_vod_f_failed",
    status: "FAILED",
    health: "UNKNOWN",
    updatedAt: "2026-12-10T11:16:22.000Z",
    hasCandidateResults: false,
    needsRecovery: false,
    derivedCompleted: false,
    lastVerifiedStage: null,
    retryFromStage: null,
    retryFromScratch: true,
    reattachOffer: false,
    source: "colab",
    backend: "cli-wsl",
    errorMessage: "Colab runtime disconnected...",
  });
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("Colab M3 heartbeat staleness (CLI): stale heartbeat with successful downloads fails PIPELINE_TIMEOUT; fresh heartbeat, percent change, and missing heartbeat_at do not trip", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");

  async function runHeartbeatScenario(mode) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-hb-"));
    const vodPath = path.join(tmpDir, "slice.mp4");
    fs.writeFileSync(vodPath, Buffer.from("mp4"));
    const events = [];
    // Fake clock: each poll sleep advances it 30s, so staleness is
    // deterministic without waiting real minutes.
    let nowMs = 1_000_000;
    let pollCount = 0;
    const runner = createColabCliRunner({
      cli: {
        checkWslAvailable: async () => ({ available: true }),
        checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
        newSession: async () => {},
        upload: async () => {},
        uploadChunked: async () => {},
        install: async () => {},
        execCode: async () => {},
        download: async (_s, remote, dest) => {
          if (remote.endsWith("pipeline.log")) {
            fs.writeFileSync(dest, "log");
            return;
          }
          pollCount += 1;
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          if (!remote.endsWith("progress.json")) {
            // Stage-artifact downloads (poll-driven checkpoints and the
            // final repair pass) get valid artifacts, not progress JSON.
            writeValidColabArtifact(dest, path.basename(remote), tmpDir);
            return;
          }
          if (mode === "stale") {
            fs.writeFileSync(dest, JSON.stringify({
              stage: "analyzing", percent: 55, message: "Analyzing",
              heartbeat_at: "2026-12-10T11:00:00Z",
            }));
          } else if (mode === "fresh") {
            const prog = pollCount >= 4
              ? { stage: "done", percent: 100, message: "Done", heartbeat_at: new Date(nowMs).toISOString() }
              : { stage: "analyzing", percent: 55, message: "Analyzing", heartbeat_at: new Date(nowMs).toISOString() };
            fs.writeFileSync(dest, JSON.stringify(prog));
          } else if (mode === "percent-change") {
            const prog = pollCount >= 4
              ? { stage: "done", percent: 100, message: "Done", heartbeat_at: "2026-12-10T11:00:00Z" }
              : { stage: "analyzing", percent: 50 + pollCount, message: "Analyzing", heartbeat_at: "2026-12-10T11:00:00Z" };
            fs.writeFileSync(dest, JSON.stringify(prog));
          } else {
            // missing: no heartbeat_at at all, identical progress each poll
            fs.writeFileSync(dest, JSON.stringify({ stage: "analyzing", percent: 55, message: "Analyzing" }));
          }
        },
        stop: async () => {},
      },
      paths: {
        ANALYSIS_CACHE_DIR: tmpDir,
        REPO_ROOT: path.resolve(__dirname, "../.."),
        VENV_INTEL_PYTHON: process.execPath,
      },
      sendToRenderer: (_ch, msg) => events.push(msg),
      sleepFn: async () => { nowMs += 30_000; },
      pollIntervalMs: 1,
      maxPolls: mode === "missing" ? 3 : 50,
      maxConsecutiveDownloadFailures: 3,
      nowFn: () => nowMs,
      heartbeatStaleAfterMs: 60_000,
      spawn: (_exe, _args) => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setImmediate(() => proc.emit("close", 0));
        return proc;
      },
    });
    const { jobId } = await runner.startColabJob({ vodId: "vod_hb", vodPath, durationSec: 120 });
    for (let i = 0; i < 40; i++) {
      if (events.some((e) => e.event === "error" || e.event === "complete")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const result = { events, pollCount, jobId };
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return result;
  }

  // Stale: identical progress + identical heartbeat for 90s of polls.
  const stale = await runHeartbeatScenario("stale");
  const staleErr = stale.events.find((e) => e.event === "error");
  assert.ok(staleErr, "expected an error event for the stale heartbeat");
  assert.strictEqual(staleErr.data.errorCode, "PIPELINE_TIMEOUT");
assert.strictEqual(staleErr.data.error, "Pipeline Colab berhenti merespons, jalankan ulang analisisnya.");
  assert.strictEqual(stale.pollCount, 5, "1 arming poll + 1 checkpoint download + 3 polls to exceed 60s idle");

  // Fresh: heartbeat advances every poll, job completes.
  const fresh = await runHeartbeatScenario("fresh");
  assert.ok(fresh.events.some((e) => e.event === "complete"), "fresh heartbeat must not trip");
  assert.ok(!fresh.events.some((e) => e.event === "error"));

  // Percent change resets the clock even with a frozen heartbeat_at.
  const changing = await runHeartbeatScenario("percent-change");
  assert.ok(changing.events.some((e) => e.event === "complete"), "percent change must reset the staleness clock");
  assert.ok(!changing.events.some((e) => e.event === "error"));

  // Missing heartbeat_at: the tracker never arms, so the job fails only
  // on the plain maxPolls timeout, never on the heartbeat message.
  const missing = await runHeartbeatScenario("missing");
  const missingErr = missing.events.find((e) => e.event === "error");
  assert.ok(missingErr, "expected an error event for the missing-heartbeat run");
  assert.strictEqual(missingErr.data.errorCode, "PIPELINE_TIMEOUT");
assert.strictEqual(missingErr.data.error, "Pipeline Colab berhenti merespons, jalankan ulang analisisnya.");
});

test("Colab M3 heartbeat staleness (MCP): stale heartbeat fails PIPELINE_TIMEOUT, a job without heartbeat_at still completes", async () => {
  const { createColabAnalysisRunner } = require("../../electron/colab/colabRunner");
  const { EventEmitter } = require("events");

  async function runMcpHeartbeat(mode) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-hb-mcp-"));
    const vodPath = path.join(tmpDir, "slice.mp4");
    fs.writeFileSync(vodPath, Buffer.from("video"));
    const events = [];
    let nowMs = 1_000_000;
    let pollCount = 0;
    const fakeRm = {
      ensureT4Runtime: async () => ({
        runtimeName: "runtimes/rt_hb",
        connectionInfo: { url: "https://rt.example", token: "tok" },
      }),
      refreshConnectionInfo: async () => ({ url: "https://rt.example", token: "tok" }),
      uploadFileToRuntime: async (c) => c,
      downloadFileFromRuntime: async (c, _remote, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, "{}");
        return c;
      },
      scheduleIdleCleanup: () => {},
    };
    const runner = createColabAnalysisRunner({
      oauth: { getValidAccessToken: async () => "tok" },
      mcp: {
        createSession: async ({ parent }) => ({ name: `${parent}/sessions/s_hb` }),
        deleteSession: async () => ({}),
        executeCode: async ({ code }) => {
          if (code.includes("subprocess.Popen")) return { stdout: "LAUNCHED pid=1" };
          pollCount += 1;
          if (mode === "stale") {
            return { stdout: JSON.stringify({ done: false, progress: { stage: "analyzing", percent: 55, message: "Analyzing", heartbeat_at: "2026-12-10T11:00:00Z" } }) };
          }
          const prog = pollCount >= 2
            ? { stage: "done", percent: 100, message: "Done" }
            : { stage: "analyzing", percent: 55, message: "Analyzing" };
          return { stdout: JSON.stringify({ done: pollCount >= 2, progress: prog }) };
        },
      },
      runtimeManager: fakeRm,
      paths: {
        ANALYSIS_CACHE_DIR: tmpDir,
        REPO_ROOT: path.resolve(__dirname, "../.."),
        VENV_INTEL_PYTHON: process.execPath,
      },
      sendToRenderer: (_ch, msg) => events.push(msg),
      sleepFn: async () => { nowMs += 30_000; },
      pollIntervalMs: 1,
      maxPolls: 50,
      nowFn: () => nowMs,
      heartbeatStaleAfterMs: 60_000,
      notebookCommit: "bac12611",
      spawn: (_exe, _args) => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setImmediate(() => proc.emit("close", 0));
        return proc;
      },
    });
    await runner.startColabJob({ vodId: "vod_hb_mcp", vodPath, durationSec: 180 });
    for (let i = 0; i < 40; i++) {
      if (events.some((e) => e.event === "error" || e.event === "complete")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const result = { events, pollCount };
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return result;
  }

  const stale = await runMcpHeartbeat("stale");
  const staleErr = stale.events.find((e) => e.event === "error");
  assert.ok(staleErr, "expected an error event for the stale MCP heartbeat");
  assert.strictEqual(staleErr.data.errorCode, "PIPELINE_TIMEOUT");
  assert.strictEqual(staleErr.data.error, "Pipeline Colab berhenti merespons, jalankan ulang analisisnya.");

  const missing = await runMcpHeartbeat("missing");
  assert.ok(missing.events.some((e) => e.event === "complete"), "a job without heartbeat_at must still complete");
  assert.ok(!missing.events.some((e) => e.event === "error"));
});

test("Colab M4 launch retry double-send: ambiguous launch error probes first, launches exactly once when the pipeline is already running, relaunches only when the probe proves nothing runs, and idempotent poll reads still retry", async () => {
  const { createColabAnalysisRunner } = require("../../electron/colab/colabRunner");
  const { ColabMcpError } = require("../../electron/colab/mcpClient");
  const { EventEmitter } = require("events");

  async function runLaunchScenario(mode) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-m4-"));
    const vodPath = path.join(tmpDir, "slice.mp4");
    fs.writeFileSync(vodPath, Buffer.from("video"));
    const events = [];
    let launchCalls = 0;
    let pollCalls = 0;
    let probeCalls = 0;
    let pollDeadlineThrown = false;
    const fakeRm = {
      ensureT4Runtime: async () => ({
        runtimeName: "runtimes/rt_m4",
        connectionInfo: { url: "https://rt.example", token: "tok" },
      }),
      refreshConnectionInfo: async () => ({ url: "https://rt.example", token: "tok" }),
      uploadFileToRuntime: async (c) => c,
      downloadFileFromRuntime: async (c, _remote, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, "{}");
        return c;
      },
      scheduleIdleCleanup: () => {},
    };
    const runner = createColabAnalysisRunner({
      oauth: { getValidAccessToken: async () => "tok" },
      mcp: {
        createSession: async ({ parent }) => ({ name: `${parent}/sessions/s_m4` }),
        deleteSession: async () => ({}),
        executeCode: async ({ code }) => {
          // Probe code is the only one mentioning qwen_raw.json.
          if (code.includes("qwen_raw.json")) {
            probeCalls += 1;
            const running = mode === "already-running";
            return {
              stdout: JSON.stringify({
                exists: {
                  "progress.json": running,
                  ".done": false,
                  "candidates.json": false,
                  "whisper.json": false,
                  "qwen_raw.json": false,
                },
                progress: running
                  ? { stage: "transcribing", percent: 15, message: "Transcribing" }
                  : {},
              }),
            };
          }
          if (code.includes("subprocess.Popen")) {
            launchCalls += 1;
            if (mode === "already-running" && launchCalls === 1) {
              throw new ColabMcpError("DEADLINE_EXCEEDED", "execute_code deadline exceeded");
            }
            if (mode === "nothing-running" && launchCalls === 1) {
              throw new ColabMcpError("RESOURCE_EXHAUSTED", "429 rate limit");
            }
            return { stdout: "LAUNCHED pid=1" };
          }
          // Poll code.
          pollCalls += 1;
          if (mode === "poll-retry" && !pollDeadlineThrown) {
            pollDeadlineThrown = true;
            throw new ColabMcpError("DEADLINE_EXCEEDED", "poll deadline exceeded");
          }
          return { stdout: JSON.stringify({ done: true, progress: { stage: "done", percent: 100, message: "Done" } }) };
        },
      },
      runtimeManager: fakeRm,
      paths: {
        ANALYSIS_CACHE_DIR: tmpDir,
        REPO_ROOT: path.resolve(__dirname, "../.."),
        VENV_INTEL_PYTHON: process.execPath,
      },
      sendToRenderer: (_ch, msg) => events.push(msg),
      sleepFn: async () => {},
      pollIntervalMs: 1,
      maxPolls: 10,
      notebookCommit: "bac12611",
      spawn: (_exe, _args) => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setImmediate(() => proc.emit("close", 0));
        return proc;
      },
    });
    await runner.startColabJob({ vodId: "vod_m4", vodPath, durationSec: 180 });
    for (let i = 0; i < 40; i++) {
      if (events.some((e) => e.event === "error" || e.event === "complete")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const result = { events, launchCalls, pollCalls, probeCalls };
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return result;
  }

  // Deadline on launch, probe proves the pipeline is already running:
  // exactly one launch attempt, job completes from the running pipeline.
  const running = await runLaunchScenario("already-running");
  assert.strictEqual(running.launchCalls, 1, "launch must be attempted exactly once");
  assert.strictEqual(running.probeCalls, 1, "an ambiguous launch error must probe before any resend");
  assert.ok(running.events.some((e) => e.event === "complete"), "job must complete from the already-running pipeline");
  assert.ok(!running.events.some((e) => e.event === "error"));

  // Rate limit on launch, probe proves nothing is running: one careful
  // relaunch is allowed, and only then.
  const nothing = await runLaunchScenario("nothing-running");
  assert.strictEqual(nothing.launchCalls, 2, "relaunch is allowed only after the probe proves nothing runs");
  assert.strictEqual(nothing.probeCalls, 1);
  assert.ok(nothing.events.some((e) => e.event === "complete"));
  assert.ok(!nothing.events.some((e) => e.event === "error"));

  // Idempotent poll reads still retry after a deadline.
  const pollRetry = await runLaunchScenario("poll-retry");
  assert.strictEqual(pollRetry.launchCalls, 1);
  assert.strictEqual(pollRetry.pollCalls, 2, "the poll read must be retried after a deadline");
  assert.ok(pollRetry.events.some((e) => e.event === "complete"));
});

test("Colab m6 WSL timeout orphan: a timed-out WSL call kills the in-WSL process by session name and verifies via the sessions listing, and cleanup failure never masks the timeout", async () => {
  const { createColabCliClient } = require("../../electron/colab/cliClient");
  const { EventEmitter } = require("events");

  // Mock wsl.exe: the first colab call hangs forever, pkill and
  // `colab sessions` answer immediately (or hang, per scenario).
  function buildMockClient({ pkillHangs = false } = {}) {
    const calls = [];
    const client = createColabCliClient({
      killTimeoutMs: 60,
      spawn: (exe, args) => {
        const cmd = args[3] || "";
        calls.push(cmd);
        const proc = new EventEmitter();
        proc.stdin = { write: () => {}, end: () => {} };
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {};
        setImmediate(() => {
          if (cmd.includes("pkill")) {
            if (!pkillHangs) proc.emit("close", 0);
            return;
          }
          if (cmd.includes("colab 'sessions'")) {
            proc.stdout.emit("data", "side-job-other\n");
            proc.emit("close", 0);
            return;
          }
          // Anything else hangs: no close event, the timeout must fire.
        });
        return proc;
      },
    });
    return { client, calls };
  }

  // Timeout path: the hanging `colab new` times out, then pkill runs
  // for that session name and the sessions listing verifies the kill.
  const hanging = buildMockClient();
  await assert.rejects(
    () => hanging.client.newSession("side-job-m6", { timeoutMs: 60 }),
    (err) => err.code === "DEADLINE_EXCEEDED",
  );
  assert.ok(
    hanging.calls.some((c) => c.includes("pkill -f 'side-job-m6'")),
    `expected an in-WSL pkill for the session, got: ${hanging.calls.join(" | ")}`,
  );
  assert.ok(
    !hanging.calls.some((c) => c.includes("--terminate")),
    "must prefer targeted pkill over terminating the whole distro",
  );
  assert.ok(
    hanging.calls.some((c) => c.includes("colab 'sessions'")),
    "expected a sessions listing to verify no leftover session",
  );

  // Cleanup failure must not mask the original timeout: even when pkill
  // itself hangs (and its own short timeout fires), the rejection is
  // still the original DEADLINE_EXCEEDED.
  const failingCleanup = buildMockClient({ pkillHangs: true });
  await assert.rejects(
    () => failingCleanup.client.newSession("side-job-m6b", { timeoutMs: 60 }),
    (err) => err.code === "DEADLINE_EXCEEDED",
  );

  // Direct killSessionProcesses: pkill issued, sessions listing shows the
  // session is gone (leftover false).
  const direct = buildMockClient();
  const killed = await direct.client.killSessionProcesses("side-job-m6c");
  assert.strictEqual(killed.attempted, true);
  assert.strictEqual(killed.killed, true);
  assert.strictEqual(killed.leftover, false);
  assert.ok(direct.calls.some((c) => c.includes("pkill -f 'side-job-m6c'")));
  assert.deepStrictEqual(
    await direct.client.killSessionProcesses(null),
    { attempted: false },
  );
});

test("Colab m16 stage-aware retry: a live session with outputs resumes polling without relaunch; a dead session restarts from scratch", async () => {
  const { createColabAnalysisRunner } = require("../../electron/colab/colabRunner");
  const { ColabMcpError } = require("../../electron/colab/mcpClient");
  const { EventEmitter } = require("events");

  async function runResumeScenario(mode) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-m16-"));
    const vodPath = path.join(tmpDir, "slice.mp4");
    fs.writeFileSync(vodPath, Buffer.from("video"));
    const events = [];
    let createSessionCalls = 0;
    let launchCalls = 0;
    let pollCalls = 0;
    let ensureCalls = 0;
    let forceNewFlags = [];
    const fakeRm = {
      ensureT4Runtime: async (_mcp, { forceNew = false } = {}) => {
        ensureCalls += 1;
        forceNewFlags.push(forceNew);
        return {
          runtimeName: "runtimes/rt_m16",
          connectionInfo: { url: "https://rt.example", token: "tok" },
        };
      },
      refreshConnectionInfo: async () => ({ url: "https://rt.example", token: "tok" }),
      uploadFileToRuntime: async (c) => c,
      downloadFileFromRuntime: async (c, _remote, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, "{}");
        return c;
      },
      scheduleIdleCleanup: () => {},
    };
    const runner = createColabAnalysisRunner({
      oauth: { getValidAccessToken: async () => "tok" },
      mcp: {
        createSession: async ({ parent }) => {
          createSessionCalls += 1;
          return { name: `${parent}/sessions/s_m16_${createSessionCalls}` };
        },
        deleteSession: async () => ({}),
        executeCode: async ({ code }) => {
          if (code.includes("qwen_raw.json")) {
            // Probe: alive with outputs in "alive" mode, dead in "dead" mode.
            if (mode === "dead") {
              throw new ColabMcpError("RUNTIME_CRASH", "session not found");
            }
            return {
              stdout: JSON.stringify({
                exists: {
                  "progress.json": true,
                  ".done": false,
                  "candidates.json": false,
                  "whisper.json": false,
                  "qwen_raw.json": false,
                },
                progress: { stage: "analyzing", percent: 55, message: "Analyzing" },
              }),
            };
          }
          if (code.includes("subprocess.Popen")) {
            launchCalls += 1;
            return { stdout: "LAUNCHED pid=1" };
          }
          pollCalls += 1;
          // First poll of the first attempt crashes mid-poll.
          if (pollCalls === 1) {
            throw new ColabMcpError("RUNTIME_CRASH", "kernel died OOM");
          }
          return { stdout: JSON.stringify({ done: true, progress: { stage: "done", percent: 100, message: "Done" } }) };
        },
      },
      runtimeManager: fakeRm,
      paths: {
        ANALYSIS_CACHE_DIR: tmpDir,
        REPO_ROOT: path.resolve(__dirname, "../.."),
        VENV_INTEL_PYTHON: process.execPath,
      },
      sendToRenderer: (_ch, msg) => events.push(msg),
      sleepFn: async () => {},
      pollIntervalMs: 1,
      maxPolls: 10,
      notebookCommit: "bac12611",
      spawn: (_exe, _args) => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setImmediate(() => proc.emit("close", 0));
        return proc;
      },
    });
    await runner.startColabJob({ vodId: "vod_m16", vodPath, durationSec: 180 });
    for (let i = 0; i < 60; i++) {
      if (events.some((e) => e.event === "error" || e.event === "complete")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const result = { events, createSessionCalls, launchCalls, pollCalls, ensureCalls, forceNewFlags };
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return result;
  }

  // Alive with outputs: the poll crash resumes in the same session, no
  // relaunch and no fresh runtime.
  const alive = await runResumeScenario("alive");
  assert.ok(alive.events.some((e) => e.event === "complete"), "resumed job must complete");
  assert.strictEqual(alive.createSessionCalls, 1, "must not create a new session when resuming");
  assert.strictEqual(alive.launchCalls, 1, "must not relaunch the pipeline when resuming");
  assert.strictEqual(alive.ensureCalls, 1, "must not provision a fresh runtime when resuming");
  assert.strictEqual(alive.pollCalls, 2, "one crashed poll + one resumed poll");

  // Dead session: the probe proves the session is gone, so the job
  // restarts from scratch with a forced-new runtime.
  const dead = await runResumeScenario("dead");
  assert.ok(dead.events.some((e) => e.event === "complete"), "restarted job must complete");
  assert.strictEqual(dead.createSessionCalls, 2, "dead session must create a new session");
  assert.strictEqual(dead.launchCalls, 2, "dead session must relaunch the pipeline");
  assert.deepStrictEqual(dead.forceNewFlags, [false, true], "restart must force a new runtime");
});

test("Colab m7 error classification: narrow KERNEL pattern plus HTTP 403/500/502/503, disk-full, connection-reset, and permission mappings", async () => {
  const { classifyColabError } = require("../../electron/colab/mcpClient");
  const { classifyCliError } = require("../../electron/colab/cliClient");
  const { buildErrorHint } = require("../../electron/colab/colabRunner");
  const { buildCliErrorHint } = require("../../electron/colab/cliRunner");

  // Specific kernel failures still classify as RUNTIME_CRASH.
  assert.strictEqual(classifyColabError("kernel died OOM").code, "RUNTIME_CRASH");
  assert.strictEqual(classifyColabError("Kernel crashed, restarting").code, "RUNTIME_CRASH");
  assert.strictEqual(classifyColabError("no kernel available").code, "RUNTIME_CRASH");
  assert.strictEqual(classifyColabError("kernel connection lost").code, "RUNTIME_CRASH");
  assert.strictEqual(classifyColabError("out of memory").code, "RUNTIME_CRASH");
  // Live job mxj7wt88: CUDA OOM text contains "total capacity", which
  // must not classify as FAILED_PRECONDITION (GPU capacity).
  const oom = classifyColabError(
    "CUDA out of memory. Tried to allocate 128.00 MiB. GPU 0 has a total capacity of 14.56 GiB of which 13.81 MiB is free.",
  );
  assert.strictEqual(oom.code, "GPU_OOM");
  assert.match(oom.message, /Memori GPU Colab habis/);
  assert.match(oom.message, /large-v3-turbo/);
  const { plainColabErrorMessage } = require("../../electron/colab/mcpClient");
  assert.match(plainColabErrorMessage("GPU_OOM"), /Memori GPU/);
  // Menu labels name the path; tooltip must not claim turbo default.
  const workspaceSrc = fs.readFileSync(
    path.join(__dirname, "../../src/app/views/HighlightReviewWorkspace.jsx"),
    "utf8",
  );
  assert.match(workspaceSrc, /Analisis Lokal \(Re-analyze\)/);
  assert.match(workspaceSrc, /Analisis di Colab/);
  assert.doesNotMatch(workspaceSrc, /Whisper large-v3-turbo \+ selected Qwen/);

  // Incidental KERNEL mentions must NOT classify as a kernel error.
  assert.strictEqual(
    classifyColabError("see KERNEL notes in kernel_notes.txt for details").code,
    "COLAB_MCP_ERROR",
  );
  assert.strictEqual(
    classifyColabError("my KERNEL log file mentions kernels all day").code,
    "COLAB_MCP_ERROR",
  );
  assert.strictEqual(
    classifyColabError("KERNEL_VERSION=6.8.0 in env dump").code,
    "COLAB_MCP_ERROR",
  );

  // HTTP failures, each with a distinct code.
  assert.strictEqual(classifyColabError("request failed: 403 Forbidden").code, "HTTP_403");
  assert.strictEqual(classifyColabError("500 Internal Server Error").code, "HTTP_500");
  assert.strictEqual(classifyColabError("502 Bad Gateway from proxy").code, "HTTP_502");
  assert.strictEqual(classifyColabError("503 Service Unavailable").code, "HTTP_503");

  // Disk full, connection reset, permission errors.
  assert.strictEqual(classifyColabError("write failed: No space left on device").code, "DISK_FULL");
  assert.strictEqual(classifyColabError("ENOSPC: no space left on device").code, "DISK_FULL");
  assert.strictEqual(classifyColabError("read ECONNRESET").code, "CONNECTION_RESET");
  assert.strictEqual(classifyColabError("socket hang up").code, "CONNECTION_RESET");
  assert.strictEqual(classifyColabError("EACCES: permission denied, open '/content/x'").code, "PERMISSION_DENIED");
  assert.strictEqual(classifyColabError("Permission denied (publickey)").code, "PERMISSION_DENIED");

  // The CLI classifier inherits the same mappings through its fallback.
  assert.strictEqual(classifyCliError("HTTP 503 Service Unavailable", 1).code, "HTTP_503");
  assert.strictEqual(classifyCliError("No space left on device", 1).code, "DISK_FULL");
  assert.strictEqual(classifyCliError("read ECONNRESET", 1).code, "CONNECTION_RESET");

  // Each new code has a distinct hint; server/reset errors are
  // retryable, auth/disk/permission errors are not.
  assert.strictEqual(buildErrorHint("HTTP_403").retryable, false);
  assert.ok(buildErrorHint("HTTP_403").fallbackHint.includes("403"));
  assert.strictEqual(buildErrorHint("HTTP_500").retryable, true);
  assert.strictEqual(buildErrorHint("HTTP_502").retryable, true);
  assert.strictEqual(buildErrorHint("HTTP_503").retryable, true);
  assert.strictEqual(buildErrorHint("DISK_FULL").retryable, false);
  assert.strictEqual(buildErrorHint("CONNECTION_RESET").retryable, true);
  assert.strictEqual(buildErrorHint("PERMISSION_DENIED").retryable, false);
  assert.notStrictEqual(
    buildErrorHint("HTTP_500").fallbackHint,
    buildErrorHint("HTTP_502").fallbackHint,
  );
  assert.notStrictEqual(
    buildErrorHint("HTTP_502").fallbackHint,
    buildErrorHint("HTTP_503").fallbackHint,
  );
  // The CLI hint builder falls through to the shared hints.
  assert.strictEqual(buildCliErrorHint("HTTP_503").retryable, true);
  assert.strictEqual(buildCliErrorHint("DISK_FULL").retryable, false);
});

test("Colab m8 quit cleanup: waits for session stops, proceeds after the timeout, and never blocks quit on a cleanup failure", async () => {
  const {
    DEFAULT_QUIT_CLEANUP_TIMEOUT_MS,
    waitForCleanupWithTimeout,
    createQuitCleanupHandler,
  } = require("../../electron/quitCleanup");

  assert.strictEqual(DEFAULT_QUIT_CLEANUP_TIMEOUT_MS, 30_000);

  // Fast cleanup: completes.
  assert.deepStrictEqual(
    await waitForCleanupWithTimeout(async () => {}, { timeoutMs: 1000 }),
    { completed: true, timedOut: false },
  );

  // Hung cleanup: times out and reports it instead of hanging.
  const hung = await waitForCleanupWithTimeout(() => new Promise(() => {}), { timeoutMs: 50 });
  assert.deepStrictEqual(hung, { completed: false, timedOut: true });

  // Rejecting cleanup: resolves as not-completed with the error, no throw.
  const failing = await waitForCleanupWithTimeout(
    async () => { throw new Error("stop boom"); },
    { timeoutMs: 1000 },
  );
  assert.strictEqual(failing.completed, false);
  assert.strictEqual(failing.timedOut, false);
  assert.strictEqual(failing.error.message, "stop boom");

  // Handler: prevents the first quit, waits for cleanup, then quits.
  let cleanupFinished = false;
  let quitCalls = 0;
  let preventCalls = 0;
  const handler = createQuitCleanupHandler({
    cleanupFn: async () => {
      await new Promise((r) => setTimeout(r, 20));
      cleanupFinished = true;
    },
    quitFn: () => { quitCalls += 1; },
    timeoutMs: 1000,
  });
  await handler({ preventDefault: () => { preventCalls += 1; } });
  assert.strictEqual(preventCalls, 1);
  assert.strictEqual(cleanupFinished, true, "quit must wait for cleanup to finish");
  assert.strictEqual(quitCalls, 1);

  // Second before-quit (from the handler's own quit): no re-cleanup.
  await handler({ preventDefault: () => { preventCalls += 1; } });
  assert.strictEqual(preventCalls, 1, "the second quit must not preventDefault again");
  assert.strictEqual(quitCalls, 1, "the second quit must not re-run cleanup");

  // Handler with a hung cleanup: quits anyway after the timeout.
  let quitAfterTimeout = 0;
  const hungHandler = createQuitCleanupHandler({
    cleanupFn: () => new Promise(() => {}),
    quitFn: () => { quitAfterTimeout += 1; },
    timeoutMs: 50,
  });
  await hungHandler({ preventDefault: () => {} });
  assert.strictEqual(quitAfterTimeout, 1, "a hung cleanup must not block quit forever");
});

test("Colab m9 chunk offsets: planUploadChunks covers the file with exact offsets and no gaps or overlaps, and upload reads the correct byte ranges", async () => {
  const {
    DEFAULT_CHUNK_BYTES,
    planUploadChunks,
    createColabCliClient,
  } = require("../../electron/colab/cliClient");
  const { EventEmitter } = require("events");

  const mib = 1024 * 1024;
  assert.strictEqual(DEFAULT_CHUNK_BYTES, 24 * mib);

  function assertContiguous(plan, fileSize) {
    let cursor = 0;
    for (const part of plan) {
      assert.strictEqual(part.start, cursor, `gap or overlap before part ${part.index}`);
      assert.strictEqual(part.end - part.start, part.size);
      assert.ok(part.size > 0 || fileSize === 0);
      cursor = part.end;
    }
    assert.strictEqual(cursor, fileSize, "last part must end exactly at the file size");
  }

  // Exact multiple of the chunk size: no short last part, no extra part.
  const exact = planUploadChunks(48 * mib, 24 * mib);
  assert.strictEqual(exact.length, 2);
  assert.deepStrictEqual(exact, [
    { index: 0, start: 0, end: 24 * mib, size: 24 * mib },
    { index: 1, start: 24 * mib, end: 48 * mib, size: 24 * mib },
  ]);
  assertContiguous(exact, 48 * mib);

  // Non-multiple: short last part, still contiguous.
  const uneven = planUploadChunks(50 * mib, 24 * mib);
  assert.strictEqual(uneven.length, 3);
  assert.strictEqual(uneven[2].start, 48 * mib);
  assert.strictEqual(uneven[2].end, 50 * mib);
  assert.strictEqual(uneven[2].size, 2 * mib);
  assertContiguous(uneven, 50 * mib);
  assertContiguous(planUploadChunks(317 * mib, 24 * mib), 317 * mib);

  // Upload reads the correct byte ranges: a 25-byte file with distinct
  // bytes per offset, split at 10-byte chunks, must upload exactly
  // bytes [0,10), [10,20), [20,25). The mock reads each temp part file
  // at upload time, before the temp dir is cleaned up.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-m9-"));
  const filePath = path.join(tmpDir, "ranged.bin");
  const content = Buffer.from(Array.from({ length: 25 }, (_v, i) => i));
  fs.writeFileSync(filePath, content);
  const uploadedParts = [];
  let reassembleStdin = "";
  const client = createColabCliClient({
    spawn: (exe, args) => {
      const cmd = args[3] || "";
      const proc = new EventEmitter();
      proc.stdin = {
        write: (text) => { reassembleStdin += String(text); },
        end: () => {},
      };
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      setImmediate(() => {
        if (cmd.includes("colab 'upload'")) {
          const m = cmd.match(/'([^']*\/side-colab-upload-[^']+\/part\d+)'/);
          assert.ok(m, `expected a temp part path in upload cmd: ${cmd}`);
          uploadedParts.push(fs.readFileSync(m[1]));
        }
        proc.emit("close", 0);
      });
      return proc;
    },
  });
  const result = await client.uploadChunked("side-job-m9", filePath, "/content/ranged.bin", {
    chunkBytes: 10,
  });
  assert.deepStrictEqual(result, { chunked: true, chunkCount: 3, totalBytes: 25 });
  assert.strictEqual(uploadedParts.length, 3);
  assert.deepStrictEqual([...uploadedParts[0]], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepStrictEqual([...uploadedParts[1]], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  assert.deepStrictEqual([...uploadedParts[2]], [20, 21, 22, 23, 24]);
  assert.ok(reassembleStdin.includes("expected = 25"));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Colab m20 logout guard: logout is blocked while a Colab job is active (both backends), allowed when no job is active, and the blocked CLI shape passes the electronClient validator", async () => {
  const { registerColabIpc } = require("../../electron/ipc/colabIpc");
  const { createElectronClient } = require("../../src/app/utils/electronClient");

  function buildHandlers({ activeCliJob, activeMcpJob }) {
    const handlers = new Map();
    let oauthLogoutCalls = 0;
    let runtimeCleanupCalls = 0;
    let cliCleanupCalls = 0;
    let cliLogoutCalls = 0;
    registerColabIpc({
      ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
      paths: { DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-m20-")) },
      colabOAuth: {
        getAuthStatus: () => ({ configured: true, authenticated: false }),
        logout: () => { oauthLogoutCalls += 1; return { configured: true, authenticated: false }; },
      },
      colabMcp: {},
      colabRuntimeManager: {
        cleanupAll: async () => { runtimeCleanupCalls += 1; },
      },
      colabRunner: {
        startColabJob: async () => ({}),
        cancelColabJob: () => ({ ok: false }),
        getActiveJobForVod: () => null,
        getAnyActiveJob: () => activeMcpJob,
      },
      colabCli: {
        checkWslAvailable: async () => ({ available: true }),
        checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
        usage: async () => ({ stdout: "" }),
        logout: async () => { cliLogoutCalls += 1; return { ok: true }; },
      },
      colabCliRunner: {
        startColabJob: async () => ({}),
        cancelColabJob: () => ({ ok: false }),
        getActiveJobForVod: () => null,
        getAnyActiveJob: () => activeCliJob,
        cleanupAll: async () => { cliCleanupCalls += 1; },
      },
    });
    return {
      handlers,
      counts: () => ({ oauthLogoutCalls, runtimeCleanupCalls, cliCleanupCalls, cliLogoutCalls }),
    };
  }

  // Active CLI job: both logouts blocked, nothing cleaned up or logged out.
  const busy = buildHandlers({
    activeCliJob: { jobId: "job_vod_x_1", vodId: "vod_x", backend: "cli-wsl" },
    activeMcpJob: null,
  });
  const blockedMcp = await busy.handlers.get("colab:logout")();
  assert.strictEqual(blockedMcp.blocked, true);
  assert.strictEqual(blockedMcp.ok, false);
  assert.strictEqual(blockedMcp.jobId, "job_vod_x_1");
  assert.strictEqual(blockedMcp.backend, "cli-wsl");
  assert.ok(blockedMcp.message.includes("still running"));
  assert.ok(blockedMcp.message.includes("cancel it first"));
  const blockedCli = await busy.handlers.get("colab:cli-logout")();
  assert.strictEqual(blockedCli.blocked, true);
  assert.strictEqual(blockedCli.jobId, "job_vod_x_1");
  assert.deepStrictEqual(busy.counts(), {
    oauthLogoutCalls: 0,
    runtimeCleanupCalls: 0,
    cliCleanupCalls: 0,
    cliLogoutCalls: 0,
  });

  // Active MCP job blocks too, with the MCP backend named.
  const busyMcp = buildHandlers({
    activeCliJob: null,
    activeMcpJob: { jobId: "job_vod_y_2", vodId: "vod_y", backend: "mcp" },
  });
  const blockedMcp2 = await busyMcp.handlers.get("colab:logout")();
  assert.strictEqual(blockedMcp2.blocked, true);
  assert.strictEqual(blockedMcp2.backend, "mcp");
  assert.strictEqual(busyMcp.counts().oauthLogoutCalls, 0);

  // No active job: both logouts proceed.
  const idle = buildHandlers({ activeCliJob: null, activeMcpJob: null });
  const okMcp = await idle.handlers.get("colab:logout")();
  assert.strictEqual(okMcp.authenticated, false);
  const okCli = await idle.handlers.get("colab:cli-logout")();
  assert.deepStrictEqual(okCli, { ok: true });
  assert.deepStrictEqual(idle.counts(), {
    oauthLogoutCalls: 1,
    runtimeCleanupCalls: 1,
    cliCleanupCalls: 1,
    cliLogoutCalls: 1,
  });

  // The blocked CLI shape passes the renderer-side validator (it used to
  // require { ok: true } and would have rejected a blocked logout).
  const client = createElectronClient({
    getBridge: () => ({
      logoutColabCli: async () => ({
        ok: false,
        blocked: true,
        jobId: "job_vod_x_1",
        vodId: "vod_x",
        backend: "cli-wsl",
        message: "A Colab job is still running.",
      }),
    }),
  });
  const validated = await client.logoutColabCli();
  assert.strictEqual(validated.blocked, true);
  assert.strictEqual(validated.jobId, "job_vod_x_1");
});

test("Stale RUNNING after app restart: a RUNNING checkpoint with no live job reads as UNKNOWN with a recovery notice, a live job still reads RUNNING, COMPLETED/FAILED are untouched", async () => {
  const { listAnalysisJobs, registerVodIpc } = require("../../electron/ipc/vodIpc");

  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-job-stale-"));
  function writeJob(jobId, status, extra = {}) {
    const jobDir = path.join(cacheDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(
      path.join(jobDir, "checkpoint.json"),
      JSON.stringify({
        job_id: jobId,
        vod_id: "vod_stale",
        status,
        source: "colab",
        backend: "cli-wsl",
        updated_at: "2026-12-10T11:00:00.000Z",
        ...extra,
      }),
    );
  }
  writeJob("job_vod_stale_running", "RUNNING");
  writeJob("job_vod_stale_done", "COMPLETED");
  writeJob("job_vod_stale_failed", "FAILED", { error_message: "boom" });

  // No live job: RUNNING reconciles to UNKNOWN, checkpoint untouched.
  const reconciled = listAnalysisJobs({
    fs, path, cacheDir, vodId: "vod_stale", isJobLive: () => false,
  });
  assert.strictEqual(reconciled.length, 3);
  const running = reconciled.find((j) => j.jobId === "job_vod_stale_running");
  assert.strictEqual(running.status, "UNKNOWN");
  assert.strictEqual(running.needsRecovery, true);
  assert.ok(running.errorMessage.includes("outcome is unknown"));
  assert.ok(running.errorMessage.includes("start a new analysis"));
  const onDisk = JSON.parse(
    fs.readFileSync(path.join(cacheDir, "job_vod_stale_running", "checkpoint.json"), "utf8"),
  );
  assert.strictEqual(onDisk.status, "RUNNING", "reconciliation is computed at read time, never persisted");

  // COMPLETED and FAILED are untouched by the reconciliation.
  assert.strictEqual(reconciled.find((j) => j.jobId === "job_vod_stale_done").status, "COMPLETED");
  assert.strictEqual(reconciled.find((j) => j.jobId === "job_vod_stale_failed").status, "FAILED");
  assert.strictEqual(reconciled.find((j) => j.jobId === "job_vod_stale_failed").errorMessage, "boom");

  // A genuinely live job still reads RUNNING.
  const live = listAnalysisJobs({
    fs, path, cacheDir, vodId: "vod_stale",
    isJobLive: (jobId) => jobId === "job_vod_stale_running",
  });
  assert.strictEqual(live.find((j) => j.jobId === "job_vod_stale_running").status, "RUNNING");
  assert.strictEqual(live.find((j) => j.jobId === "job_vod_stale_running").needsRecovery, false);

  // No liveness probe wired (old behavior): RUNNING stays RUNNING.
  const unwired = listAnalysisJobs({ fs, path, cacheDir, vodId: "vod_stale" });
  assert.strictEqual(unwired.find((j) => j.jobId === "job_vod_stale_running").status, "RUNNING");

  // list-vods passes ctx.isAnalysisJobLive through to the same logic.
  const handlers = new Map();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-job-stale-vod-"));
  registerVodIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    dialog: {},
    app: { getVersion: () => "0.0.0-test" },
    paths: {
      DATA_DIR: dataDir,
      MEDIA_DIR: dataDir,
      THUMB_DIR: dataDir,
      ANALYSIS_CACHE_DIR: cacheDir,
    },
    registry: { terminateProcessTree: () => {}, terminateAll: () => {} },
    helpers: {
      loadRegistry: () => ({ version: 1, vods: [{ id: "vod_stale" }] }),
      saveRegistry: () => {},
      ffprobeExec: async () => ({}),
      parseProbedMeta: () => ({}),
      extractThumbnail: async () => null,
      computeHeaderFingerprint: () => "",
      computeFullSha256: async () => "",
      assertSafeDest: () => {},
      assertSafeDataPath: () => {},
    },
    log: { warn: () => {}, error: () => {}, debug: () => {} },
    isAnalysisJobLive: () => false,
  });
  const vods = await handlers.get("list-vods")();
  assert.strictEqual(vods.length, 1);
  assert.strictEqual(vods[0].analysisJobs.length, 3);
  assert.strictEqual(
    vods[0].analysisJobs.find((j) => j.jobId === "job_vod_stale_running").status,
    "UNKNOWN",
  );

  fs.rmSync(cacheDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// ---- Phase 2 durability: reconciler + session record ----------------------

function p2Iso(offsetMs) {
  return new Date(Date.now() + offsetMs).toISOString();
}

function p2Checkpoint(jobId, vodId, status, extra = {}) {
  return {
    job_id: jobId,
    vod_id: vodId,
    status,
    source: "colab",
    backend: "cli-wsl",
    updated_at: p2Iso(0),
    ...extra,
  };
}

function p2Session(extra = {}) {
  return {
    runtime_id: PROBE_BOOT_ID_A,
    session_name: "side-job-vod-p2-test",
    runtime_name: null,
    attempt: 0,
    backend: "cli-wsl",
    provisioned_at: p2Iso(-600_000),
    last_seen_at: p2Iso(-60_000),
    last_stage: "analyzing",
    last_heartbeat_at: p2Iso(-60_000),
    checkpoint_manifest: "/tmp/colab_checkpoints.json",
    analysis_owner: "colab:job_vod_p2_test",
    ...extra,
  };
}

function p2ManifestEntry(fileName, stage, verified = true) {
  return {
    stage,
    artifact: `/content/output/${fileName}`,
    local_path: `/tmp/${fileName}`,
    bytes: 10,
    sha256: "abc",
    downloaded_at: p2Iso(0),
    runtime_id: PROBE_BOOT_ID_A,
    verified,
  };
}

function writeP2Job(cacheDir, jobId, { checkpoint, manifest, session, outputs } = {}) {
  const jobDir = path.join(cacheDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  if (checkpoint !== undefined) {
    fs.writeFileSync(
      path.join(jobDir, "checkpoint.json"),
      typeof checkpoint === "string" ? checkpoint : JSON.stringify(checkpoint),
    );
  }
  if (manifest !== undefined) {
    fs.writeFileSync(
      path.join(jobDir, "colab_checkpoints.json"),
      typeof manifest === "string" ? manifest : JSON.stringify(manifest),
    );
  }
  if (session !== undefined) {
    fs.writeFileSync(
      path.join(jobDir, "colab_session.json"),
      typeof session === "string" ? session : JSON.stringify(session),
    );
  }
  if (outputs) {
    if (outputs.candidates !== undefined) {
      fs.writeFileSync(
        path.join(jobDir, "candidate_highlights.json"),
        typeof outputs.candidates === "string"
          ? outputs.candidates
          : JSON.stringify(outputs.candidates),
      );
    }
    if (outputs.review !== undefined) {
      fs.writeFileSync(
        path.join(jobDir, "review_state.json"),
        typeof outputs.review === "string"
          ? outputs.review
          : JSON.stringify(outputs.review),
      );
    }
  }
  return jobDir;
}

test("Phase 2 session record: round-trip, atomic write leaves no temp file, corrupt record fails closed", () => {
  const {
    readSessionRecord,
    writeSessionRecord,
    updateSessionRecord,
    sessionRecordPath,
  } = require("../../electron/colab/sessionRecord");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-session-"));
  const jobDir = path.join(tmpDir, "job_vod_p2_a");
  try {
    const missing = readSessionRecord(fs, jobDir);
    assert.strictEqual(missing.record, null);
    assert.strictEqual(missing.error, "missing");
    const record = {
      runtime_id: PROBE_BOOT_ID_A,
      session_name: "side-job-vod-p2-a",
      runtime_name: null,
      attempt: 0,
      backend: "cli-wsl",
      provisioned_at: p2Iso(-600_000),
      last_seen_at: p2Iso(0),
      last_stage: "analyzing",
      last_heartbeat_at: p2Iso(0),
      checkpoint_manifest: path.join(jobDir, "colab_checkpoints.json"),
      analysis_owner: "colab:job_vod_p2_a",
    };
    writeSessionRecord(fs, jobDir, record);
    assert.ok(
      !fs.existsSync(`${sessionRecordPath(jobDir)}.tmp`),
      "atomic write leaves no temp file",
    );
    const read = readSessionRecord(fs, jobDir);
    assert.strictEqual(read.error, null);
    assert.deepStrictEqual(read.record, record);
    const updated = updateSessionRecord(fs, jobDir, { last_stage: "done" });
    assert.strictEqual(updated.record.last_stage, "done");
    assert.strictEqual(
      updated.record.runtime_id,
      PROBE_BOOT_ID_A,
      "update merges, never drops identity",
    );
    assert.strictEqual(updated.hadCorrupt, false);
    fs.writeFileSync(sessionRecordPath(jobDir), "{not json");
    const corrupt = readSessionRecord(fs, jobDir);
    assert.strictEqual(corrupt.record, null);
    assert.strictEqual(corrupt.error, "corrupt");
    const repaired = updateSessionRecord(fs, jobDir, {
      backend: "mcp",
      session_name: "s",
      runtime_id: null,
    });
    assert.strictEqual(repaired.hadCorrupt, true, "an update over a corrupt record reports it");
    assert.strictEqual(repaired.record.backend, "mcp");
    assert.strictEqual(
      repaired.record.last_stage,
      undefined,
      "a corrupt record is discarded, never merged with garbage",
    );
    fs.writeFileSync(
      sessionRecordPath(jobDir),
      JSON.stringify({ backend: "not-a-backend", session_name: "s" }),
    );
    assert.strictEqual(
      readSessionRecord(fs, jobDir).error,
      "corrupt",
      "a wrong backend type fails closed",
    );
    assert.throws(
      () => writeSessionRecord(fs, jobDir, { backend: "bogus" }),
      /invalid Colab session record/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 2 reconciler: live runner reads RUNNING HEALTHY; detached live with fresh heartbeat offers re-attach; probe match confirms, mismatch refuses as RESTARTED", async () => {
  const { reconcileColabJob, confirmReattach } = require("../../electron/colab/reconciler");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-reconcile-"));
  try {
    const jobId = "job_vod_p2_live";
    writeP2Job(cacheDir, jobId, {
      checkpoint: p2Checkpoint(jobId, "vod_p2", "RUNNING"),
      manifest: [p2ManifestEntry("whisper.json", "transcribing")],
      session: p2Session(),
    });
    const deps = { fs, path, cacheDir, nowFn: () => Date.now() };
    const live = reconcileColabJob(jobId, { ...deps, isJobLive: () => true });
    assert.strictEqual(live.status, "RUNNING");
    assert.strictEqual(live.health, "HEALTHY");
    assert.strictEqual(live.active, true);
    assert.strictEqual(live.needsRecovery, false);
    assert.strictEqual(
      live.reattachOffer,
      false,
      "a live job never offers re-attach: the session is already owned",
    );
    const detached = reconcileColabJob(jobId, { ...deps, isJobLive: () => false });
    assert.strictEqual(detached.status, "RUNNING");
    assert.strictEqual(detached.reattachOffer, true);
    assert.strictEqual(detached.reattachNeedsProbe, true);
    assert.strictEqual(
      detached.canReattach,
      false,
      "re-attach is offered, never pre-confirmed without a probe",
    );
    assert.strictEqual(detached.lastVerifiedStage, "transcribing");
    assert.strictEqual(detached.retryFromStage, "analyze");
    assert.strictEqual(detached.retryFromScratch, false);
    const confirmed = await confirmReattach(jobId, {
      ...deps,
      probe: async () => ({ alive: true, runtimeId: PROBE_BOOT_ID_A, hasOutputs: true }),
    });
    assert.strictEqual(confirmed.confirmed, true);
    assert.strictEqual(confirmed.reason, "runtime-id-match");
    assert.strictEqual(confirmed.health, "HEALTHY");
    const mismatch = await confirmReattach(jobId, {
      ...deps,
      probe: async () => ({ alive: true, runtimeId: PROBE_BOOT_ID_B, hasOutputs: true }),
    });
    assert.strictEqual(mismatch.confirmed, false);
    assert.strictEqual(mismatch.reason, "runtime-id-mismatch");
    assert.strictEqual(mismatch.health, "RESTARTED");
    const dead = await confirmReattach(jobId, {
      ...deps,
      probe: async () => ({ alive: false, runtimeId: null, hasOutputs: false }),
    });
    assert.strictEqual(dead.confirmed, false);
    assert.strictEqual(dead.reason, "runtime-dead");
    assert.strictEqual(dead.health, "DEAD");
    const inconclusive = await confirmReattach(jobId, {
      ...deps,
      probe: async () => null,
    });
    assert.strictEqual(inconclusive.confirmed, false);
    assert.strictEqual(inconclusive.reason, "probe-inconclusive");
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("Phase 2 reconciler: stale heartbeat reads UNKNOWN ORPHANED with recovery notice and last verified stage", () => {
  const { reconcileColabJob } = require("../../electron/colab/reconciler");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-orphan-"));
  try {
    const jobId = "job_vod_p2_orphan";
    writeP2Job(cacheDir, jobId, {
      checkpoint: p2Checkpoint(jobId, "vod_p2", "RUNNING"),
      manifest: [
        p2ManifestEntry("whisper.json", "transcribing"),
        p2ManifestEntry("qwen_raw.json", "analyzing"),
      ],
      session: p2Session({
        last_seen_at: p2Iso(-900_000),
        last_heartbeat_at: p2Iso(-900_000),
      }),
    });
    const rec = reconcileColabJob(jobId, {
      fs,
      path,
      cacheDir,
      isJobLive: () => false,
      nowFn: () => Date.now(),
    });
    assert.strictEqual(rec.status, "UNKNOWN");
    assert.strictEqual(rec.health, "ORPHANED");
    assert.strictEqual(rec.orphaned, true);
    assert.strictEqual(rec.needsRecovery, true);
    assert.ok(rec.errorMessage.includes("outcome is unknown"));
    assert.strictEqual(rec.lastVerifiedStage, "analyzing");
    assert.strictEqual(rec.retryFromStage, "validate");
    assert.strictEqual(rec.reattachOffer, true, "an orphan can still be probed for re-attach");
    const jobId2 = "job_vod_p2_nosession";
    writeP2Job(cacheDir, jobId2, {
      checkpoint: p2Checkpoint(jobId2, "vod_p2", "RUNNING"),
      manifest: [p2ManifestEntry("whisper.json", "transcribing")],
    });
    const rec2 = reconcileColabJob(jobId2, {
      fs,
      path,
      cacheDir,
      isJobLive: () => false,
      nowFn: () => Date.now(),
    });
    assert.strictEqual(rec2.status, "UNKNOWN");
    assert.strictEqual(rec2.health, "UNKNOWN");
    assert.strictEqual(rec2.orphaned, false);
    assert.strictEqual(rec2.reattachOffer, false);
    assert.strictEqual(rec2.lastVerifiedStage, "transcribing");
    assert.ok(rec2.errorMessage.includes("Last verified stage: transcribing"));
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("Phase 2 reconciler: FAILED with a manifest resumes from the last verified stage; FAILED without one restarts from scratch and says so", () => {
  const { reconcileColabJob } = require("../../electron/colab/reconciler");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-failed-"));
  try {
    const withManifest = "job_vod_p2_failed_m";
    writeP2Job(cacheDir, withManifest, {
      checkpoint: p2Checkpoint(withManifest, "vod_p2", "FAILED", {
        error_message: "Colab runtime disconnected...",
      }),
      manifest: [
        p2ManifestEntry("whisper.json", "transcribing"),
        p2ManifestEntry("qwen_raw.json", "analyzing"),
      ],
      session: p2Session(),
    });
    const rec = reconcileColabJob(withManifest, {
      fs,
      path,
      cacheDir,
      isJobLive: () => false,
      nowFn: () => Date.now(),
    });
    assert.strictEqual(rec.status, "FAILED");
    assert.strictEqual(rec.retryFromStage, "validate");
    assert.strictEqual(rec.retryFromScratch, false);
    assert.strictEqual(rec.errorMessage, "Colab runtime disconnected...");
    assert.strictEqual(rec.needsRecovery, false);
    const withoutManifest = "job_vod_p2_failed_n";
    writeP2Job(cacheDir, withoutManifest, {
      checkpoint: p2Checkpoint(withoutManifest, "vod_p2", "FAILED", {
        error_message: "boom",
      }),
    });
    const rec2 = reconcileColabJob(withoutManifest, {
      fs,
      path,
      cacheDir,
      isJobLive: () => false,
      nowFn: () => Date.now(),
    });
    assert.strictEqual(rec2.status, "FAILED");
    assert.strictEqual(rec2.retryFromStage, "transcribe");
    assert.strictEqual(rec2.retryFromScratch, true);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("Phase 2 reconciler: valid outputs derive COMPLETED with provenance; COMPLETED stays COMPLETED with missing outputs", () => {
  const { reconcileColabJob } = require("../../electron/colab/reconciler");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-derived-"));
  try {
    const derivedId = "job_vod_p2_derived";
    writeP2Job(cacheDir, derivedId, {
      checkpoint: p2Checkpoint(derivedId, "vod_p2", "RUNNING"),
      outputs: {
        candidates: { candidates: [{ candidate_id: "c1" }] },
        review: { version: 1, job_id: derivedId, candidates: {} },
      },
    });
    const rec = reconcileColabJob(derivedId, {
      fs,
      path,
      cacheDir,
      isJobLive: () => false,
      nowFn: () => Date.now(),
    });
    assert.strictEqual(rec.status, "COMPLETED");
    assert.strictEqual(rec.derivedCompleted, true);
    assert.ok(rec.derivedProvenance.includes("derived from valid outputs"));
    assert.strictEqual(rec.hasCandidateResults, true);
    assert.strictEqual(rec.needsRecovery, false);
    const partialId = "job_vod_p2_partial";
    writeP2Job(cacheDir, partialId, {
      checkpoint: p2Checkpoint(partialId, "vod_p2", "RUNNING"),
      outputs: { candidates: { candidates: [{ candidate_id: "c1" }] } },
    });
    const partial = reconcileColabJob(partialId, {
      fs,
      path,
      cacheDir,
      isJobLive: () => false,
      nowFn: () => Date.now(),
    });
    assert.strictEqual(partial.status, "UNKNOWN", "candidates without review_state never derive COMPLETED");
    assert.strictEqual(partial.derivedCompleted, false);
    const doneId = "job_vod_p2_done";
    writeP2Job(cacheDir, doneId, {
      checkpoint: p2Checkpoint(doneId, "vod_p2", "COMPLETED"),
    });
    const done = reconcileColabJob(doneId, {
      fs,
      path,
      cacheDir,
      isJobLive: () => false,
      nowFn: () => Date.now(),
    });
    assert.strictEqual(done.status, "COMPLETED", "COMPLETED stays COMPLETED even with outputs deleted");
    assert.strictEqual(done.hasCandidateResults, false);
    assert.strictEqual(done.derivedCompleted, false);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("Phase 2 reconciler: absent backend with source colab means mcp (D-1); corrupt session never offers re-attach; missing .done contents never verify a stage", async () => {
  const { reconcileColabJob, confirmReattach } = require("../../electron/colab/reconciler");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-d1-"));
  try {
    const mcpId = "job_vod_p2_mcp";
    writeP2Job(cacheDir, mcpId, {
      checkpoint: {
        job_id: mcpId,
        vod_id: "vod_p2",
        status: "FAILED",
        source: "colab",
        error_message: "boom",
      },
    });
    const mcp = reconcileColabJob(mcpId, {
      fs,
      path,
      cacheDir,
      isJobLive: () => false,
      nowFn: () => Date.now(),
    });
    assert.strictEqual(mcp.backend, "mcp", "D-1: absent backend plus source colab means mcp");
    const corruptId = "job_vod_p2_corrupt";
    writeP2Job(cacheDir, corruptId, {
      checkpoint: p2Checkpoint(corruptId, "vod_p2", "RUNNING"),
      session: "{not json",
    });
    const corrupt = reconcileColabJob(corruptId, {
      fs,
      path,
      cacheDir,
      isJobLive: () => false,
      nowFn: () => Date.now(),
    });
    assert.strictEqual(corrupt.status, "UNKNOWN");
    assert.strictEqual(corrupt.reattachOffer, false, "a corrupt record offers nothing");
    assert.strictEqual(corrupt.sessionRecord.corrupt, true);
    const noConfirm = await confirmReattach(corruptId, {
      fs,
      path,
      cacheDir,
      probe: async () => ({ alive: true, runtimeId: PROBE_BOOT_ID_A, hasOutputs: true }),
    });
    assert.strictEqual(noConfirm.confirmed, false);
    assert.strictEqual(noConfirm.reason, "no-session-record");
    const doneId = "job_vod_p2_nodone";
    writeP2Job(cacheDir, doneId, {
      checkpoint: p2Checkpoint(doneId, "vod_p2", "RUNNING"),
      manifest: [
        p2ManifestEntry("whisper.json", "transcribing"),
        p2ManifestEntry(".done", "done", false),
      ],
    });
    const nodone = reconcileColabJob(doneId, {
      fs,
      path,
      cacheDir,
      isJobLive: () => false,
      nowFn: () => Date.now(),
    });
    assert.strictEqual(
      nodone.lastVerifiedStage,
      "transcribing",
      "an unverified .done entry never marks the done stage verified",
    );
    assert.strictEqual(nodone.retryFromStage, "analyze");
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("Phase 2 analysisOwner: a RUNNING colab checkpoint with a live job blocks, a stale one does not; a live local job blocks; cross-backend duplicate starts reject ALREADY_RUNNING", async () => {
  const { findAnalysisOwner } = require("../../electron/colab/analysisOwner");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-owner-"));
  try {
    writeP2Job(cacheDir, "job_vod_p2_owner", {
      checkpoint: {
        job_id: "job_vod_p2_owner",
        vod_id: "vod_p2",
        status: "RUNNING",
        source: "colab",
        backend: "cli-wsl",
        analysis_owner: "colab:job_vod_p2_owner",
      },
    });
    assert.strictEqual(
      findAnalysisOwner({ fs, path, cacheDir, vodId: "vod_p2", isJobLive: () => true }),
      "colab:job_vod_p2_owner",
    );
    assert.strictEqual(
      findAnalysisOwner({ fs, path, cacheDir, vodId: "vod_p2", isJobLive: () => false }),
      null,
      "a stale RUNNING checkpoint never blocks",
    );
    assert.strictEqual(
      findAnalysisOwner({ fs, path, cacheDir, vodId: "vod_p2", isLocalLive: () => "job_local_1" }),
      "local",
    );
    assert.strictEqual(
      findAnalysisOwner({ fs, path, cacheDir, vodId: "vod_other", isJobLive: () => true }),
      null,
    );
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-owner-run-"));
    const vodPath = path.join(tmpDir, "slice.mp4");
    fs.writeFileSync(vodPath, Buffer.from("mp4"));
    const { createColabCliRunner } = require("../../electron/colab/cliRunner");
    const cliRunner = createColabCliRunner({
      cli: {},
      paths: { ANALYSIS_CACHE_DIR: tmpDir, REPO_ROOT: path.resolve(__dirname, "../..") },
      checkAnalysisOwner: () => "local",
    });
    await assert.rejects(
      () => cliRunner.startColabJob({ vodId: "vod_p2", vodPath, durationSec: 120 }),
      (err) => err.code === "ALREADY_RUNNING",
    );
    const { createColabAnalysisRunner } = require("../../electron/colab/colabRunner");
    const mcpRunner = createColabAnalysisRunner({
      oauth: {},
      mcp: {},
      runtimeManager: {},
      paths: { ANALYSIS_CACHE_DIR: tmpDir },
      checkAnalysisOwner: () => "colab:job_other",
    });
    await assert.rejects(
      () => mcpRunner.startColabJob({ vodId: "vod_p2", vodPath, durationSec: 120 }),
      (err) => err.code === "ALREADY_RUNNING",
    );
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("Phase 2 local start: a live Colab owner blocks vod:start-analysis with ALREADY_RUNNING", async () => {
  const { registerAnalysisIpc } = require("../../electron/ipc/analysisIpc");
  const handlers = new Map();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-local-"));
  const vodPath = path.join(tmpDir, "vod.mp4");
  fs.writeFileSync(vodPath, "x");
  registerAnalysisIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      SIDE_CACHE_MODEL_DIR: tmpDir,
      VENV_INTEL_PYTHON: process.execPath,
      ANALYSIS_WORKER: path.join(tmpDir, "worker.py"),
    },
    registry: {
      getActiveJobIdForVod: () => null,
      getWorker: () => null,
      isProcessLive: () => false,
      removeWorker: () => {},
      registerWorker: () => {},
    },
    helpers: {
      assertSafeJobId: (id) => {
        if (!/^job_[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid job ID");
      },
      buildWorkerEnv: () => ({}),
    },
    log: { error: () => {}, debug: () => {} },
    checkAnalysisOwner: () => "colab:job_vod_x",
  });
  await assert.rejects(
    () => handlers.get("vod:start-analysis")(null, { vodId: "vod_x", vodPath }),
    (err) => err.code === "ALREADY_RUNNING",
  );
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Phase 2 free-space preflight: DISK_FULL reports the path and the free-space figure; sufficient space passes; a CLI start fails DISK_FULL before uploading", async () => {
  const { checkFreeSpace, assertFreeSpace } = require("../../electron/colab/colabRunner");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-disk-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  try {
    const tinyFs = {
      ...fs,
      statfsSync: () => ({ bavail: 10, bsize: 4096, bfree: 10 }),
    };
    const res = checkFreeSpace(tinyFs, tmpDir, 1024);
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.code, "DISK_FULL");
    assert.strictEqual(res.path, tmpDir);
    assert.strictEqual(res.freeBytes, 40960);
    assert.throws(
      () => assertFreeSpace(tinyFs, tmpDir, 1024),
      (err) =>
        err.code === "DISK_FULL" &&
        err.message.includes(tmpDir) &&
        err.message.includes("40.0 KiB"),
    );
    const bigFs = {
      ...fs,
      statfsSync: () => ({ bavail: 100000000, bsize: 4096, bfree: 100000000 }),
    };
    assert.strictEqual(checkFreeSpace(bigFs, tmpDir, 1024).ok, true);
    assert.strictEqual(
      checkFreeSpace(fs, tmpDir, 1024).ok,
      true,
      "the real fs reports free space for an existing dir",
    );
    const { createColabCliRunner } = require("../../electron/colab/cliRunner");
    const events = [];
    const calls = { newSession: 0, upload: 0 };
    const runner = createColabCliRunner({
      cli: {
        checkWslAvailable: async () => ({ available: true }),
        checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
        sessions: async () => ({ stdout: "side-other\n" }),
        newSession: async () => {
          calls.newSession += 1;
        },
        upload: async () => {
          calls.upload += 1;
        },
        uploadChunked: async () => {
          calls.upload += 1;
        },
        install: async () => {},
        execCode: async () => ({ stdout: "" }),
        download: async (_s, remote, dest) => {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, "log");
        },
        stop: async () => {},
      },
      fs: tinyFs,
      paths: {
        ANALYSIS_CACHE_DIR: tmpDir,
        REPO_ROOT: path.resolve(__dirname, "../.."),
        VENV_INTEL_PYTHON: process.execPath,
      },
      sendToRenderer: (_ch, msg) => events.push(msg),
      sleepFn: async () => {},
      pollIntervalMs: 1,
      maxPolls: 5,
      spawn: (_exe, _args) => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setImmediate(() => proc.emit("close", 0));
        return proc;
      },
    });
    await runner.startColabJob({ vodId: "vod_disk", vodPath, durationSec: 120 });
    for (let i = 0; i < 40; i++) {
      if (events.some((e) => e.event === "error" || e.event === "complete")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const errEvent = events.find((e) => e.event === "error");
    assert.ok(errEvent, "expected an error event for the full disk");
    assert.strictEqual(errEvent.data.errorCode, "DISK_FULL");
    assert.ok(errEvent.data.error.includes("Ruang penyimpanan penuh"), "DISK_FULL plain sentence");
    assert.ok(!errEvent.data.error.includes(tmpDir), "path stays in log detail only");
    assert.strictEqual(calls.upload, 0, "the upload never starts on a full disk");
    assert.strictEqual(calls.newSession, 1, "provisioning happens before the upload preflight");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 2 heartbeat reset (F9 automated): a power-resume baseline reset forgives one sleep gap but staleness still trips afterwards", () => {
  const { createHeartbeatTracker } = require("../../electron/colab/colabRunner");
  let nowMs = 1_000_000;
  const tracker = createHeartbeatTracker({ nowFn: () => nowMs, staleAfterMs: 60_000 });
  tracker.observe({
    stage: "analyzing",
    percent: 55,
    message: "Analyzing",
    heartbeat_at: "2026-12-10T11:00:00Z",
  });
  nowMs += 30_000;
  assert.strictEqual(tracker.check().stale, false);
  nowMs += 400_000;
  assert.strictEqual(tracker.check().stale, true, "without a reset the sleep gap trips staleness");
  tracker.reset();
  assert.strictEqual(tracker.check().stale, false, "a power-resume reset forgives exactly the gap");
  assert.strictEqual(tracker.check().minutes, 0);
  nowMs += 90_000;
  assert.strictEqual(tracker.check().stale, true, "the tracker keeps working from the new baseline");
});

test("Phase 2 heartbeat reset (F9 runner): resetHeartbeatBaselines resets the active poll tracker", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-hbreset-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const events = [];
  let sleepCount = 0;
  let resetResult = null;
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      sessions: async () => ({ stdout: "side-other\n" }),
      newSession: async () => {},
      upload: async () => {},
      uploadChunked: async () => {},
      install: async () => {},
      execCode: async () => ({ stdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=123\n` }),
      download: async (_s, remote, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (remote.endsWith("pipeline.log")) {
          fs.writeFileSync(dest, "log");
          return;
        }
        if (remote.endsWith("progress.json")) {
          fs.writeFileSync(dest, JSON.stringify({ stage: "done", percent: 100, message: "Done" }));
          return;
        }
        writeValidColabArtifact(dest, path.basename(remote), tmpDir);
      },
      stop: async () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    log: { info: () => {}, warn: () => {}, error: () => {} },
    sleepFn: async () => {
      sleepCount += 1;
      if (sleepCount === 1) resetResult = runner.resetHeartbeatBaselines();
    },
    pollIntervalMs: 1,
    maxPolls: 50,
    maxResumes: 0,
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  await runner.startColabJob({ vodId: "vod_hbreset", vodPath, durationSec: 120 });
  for (let i = 0; i < 40; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  try {
    assert.ok(events.some((e) => e.event === "complete"), "job must complete");
    assert.strictEqual(resetResult, 1, "one active poll tracker is reset mid-run");
    assert.strictEqual(
      runner.resetHeartbeatBaselines(),
      0,
      "no tracker remains after the job ends",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 2 quit cleanup (F6 automated): quit cleanup stops sessions within budget and the reconciler derives the state on restart", async () => {
  const { createQuitCleanupHandler } = require("../../electron/quitCleanup");
  const { reconcileColabJob } = require("../../electron/colab/reconciler");
  const stops = [];
  let quitCalled = false;
  const handler = createQuitCleanupHandler({
    cleanupFn: () =>
      Promise.allSettled([
        (async () => {
          stops.push("cli");
        })(),
        (async () => {
          stops.push("mcp");
        })(),
      ]),
    quitFn: () => {
      quitCalled = true;
    },
    timeoutMs: 5000,
    log: { warn: () => {} },
  });
  await handler({ preventDefault: () => {} });
  assert.deepStrictEqual(stops.sort(), ["cli", "mcp"]);
  assert.strictEqual(quitCalled, true, "quit proceeds after cleanup");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-quit-"));
  try {
    const jobId = "job_vod_p2_quit";
    writeP2Job(cacheDir, jobId, {
      checkpoint: p2Checkpoint(jobId, "vod_p2", "RUNNING"),
      manifest: [p2ManifestEntry("whisper.json", "transcribing")],
    });
    const rec = reconcileColabJob(jobId, {
      fs,
      path,
      cacheDir,
      isJobLive: () => false,
      nowFn: () => Date.now(),
    });
    assert.strictEqual(rec.status, "UNKNOWN");
    assert.strictEqual(rec.lastVerifiedStage, "transcribing");
    assert.strictEqual(rec.retryFromStage, "analyze");
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("Phase 2 IPC: reconcile-job returns reconciled state; reattach-job confirms by probe and resumes; stop-orphaned-runtime needs explicit confirmation", async () => {
  const { registerColabIpc } = require("../../electron/ipc/colabIpc");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-ipc-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const jobId = "job_vod_p2_ipc";
  const sessionName = "side-job-vod-p2-ipc";
  const jobDir = path.join(tmpDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, "checkpoint.json"),
    JSON.stringify({
      job_id: jobId,
      vod_id: "vod_p2",
      vod_path: vodPath,
      status: "RUNNING",
      source: "colab",
      backend: "cli-wsl",
      created_at: p2Iso(0),
    }),
  );
  fs.writeFileSync(
    path.join(jobDir, "colab_session.json"),
    JSON.stringify(p2Session({ session_name: sessionName })),
  );
  let reattached = null;
  let stoppedCli = null;
  const handlers = new Map();
  registerColabIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    paths: { DATA_DIR: tmpDir, ANALYSIS_CACHE_DIR: tmpDir },
    helpers: {
      assertSafeJobId: (id) => {
        if (typeof id !== "string" || !/^job_[a-zA-Z0-9_-]+$/.test(id)) {
          throw new Error(`Invalid job ID: ${id}`);
        }
      },
    },
    colabOAuth: { getAuthStatus: () => ({ configured: false }) },
    colabMcp: {},
    colabRuntimeManager: { cleanupAll: async () => {}, scheduleIdleCleanup: () => {} },
    colabRunner: {
      startColabJob: async () => ({}),
      cancelColabJob: () => ({ ok: false }),
      getActiveJobForVod: () => null,
      getAnyActiveJob: () => null,
      isJobActive: () => false,
      reattachColabJob: async () => {
        reattached = "mcp";
        return { ok: true, jobId };
      },
    },
    colabCli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      usage: async () => ({ stdout: "" }),
      execCode: async () => ({
        stdout:
          `${JSON.stringify({
            progress_exists: true,
            listing: ["progress.json"],
            pipeline_alive: true,
            runtime_id: PROBE_BOOT_ID_A,
          })}\n`,
      }),
      stop: async (name) => {
        stoppedCli = name;
      },
    },
    colabCliRunner: {
      startColabJob: async () => ({}),
      cancelColabJob: () => ({ ok: false }),
      getActiveJobForVod: () => null,
      getAnyActiveJob: () => null,
      isJobActive: () => false,
      reattachColabJob: async () => {
        reattached = "cli";
        return { ok: true, jobId };
      },
    },
  });
  try {
    const rec = await handlers.get("colab:reconcile-job")(null, { jobId });
    assert.strictEqual(rec.status, "RUNNING");
    assert.strictEqual(rec.reattachOffer, true);
    const reattach = await handlers.get("colab:reattach-job")(null, { jobId });
    assert.strictEqual(reattach.ok, true);
    assert.strictEqual(reattach.backend, "cli-wsl");
    assert.strictEqual(reattached, "cli");
    const unconfirmed = await handlers.get("colab:stop-orphaned-runtime")(null, { jobId });
    assert.strictEqual(unconfirmed.ok, false);
    assert.strictEqual(unconfirmed.needsConfirmation, true);
    assert.strictEqual(stoppedCli, null, "no stop happens without explicit confirmation");
    const stopped = await handlers.get("colab:stop-orphaned-runtime")(null, {
      jobId,
      confirm: true,
    });
    assert.strictEqual(stopped.ok, true);
    assert.strictEqual(stopped.sessionName, sessionName);
    assert.strictEqual(stoppedCli, sessionName);
    const startup = await handlers.get("colab:get-startup-reconciliation")(null);
    assert.strictEqual(startup.jobs.length, 1);
    assert.strictEqual(startup.jobs[0].jobId, jobId);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 2 listAnalysisJobs: valid outputs derive COMPLETED with provenance; a PAUSED local job passes through unchanged", () => {
  const { listAnalysisJobs } = require("../../electron/ipc/vodIpc");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-list-"));
  try {
    const derivedDir = path.join(cacheDir, "job_vod_p2_derived");
    fs.mkdirSync(derivedDir, { recursive: true });
    fs.writeFileSync(
      path.join(derivedDir, "checkpoint.json"),
      JSON.stringify({
        job_id: "job_vod_p2_derived",
        vod_id: "vod_p2",
        status: "RUNNING",
        source: "colab",
        backend: "cli-wsl",
        updated_at: p2Iso(0),
      }),
    );
    fs.writeFileSync(
      path.join(derivedDir, "candidate_highlights.json"),
      JSON.stringify({ candidates: [{ candidate_id: "c1" }] }),
    );
    fs.writeFileSync(
      path.join(derivedDir, "review_state.json"),
      JSON.stringify({ version: 1, job_id: "job_vod_p2_derived", candidates: {} }),
    );
    const pausedDir = path.join(cacheDir, "job_vod_p2_paused");
    fs.mkdirSync(pausedDir, { recursive: true });
    fs.writeFileSync(
      path.join(pausedDir, "checkpoint.json"),
      JSON.stringify({
        job_id: "job_vod_p2_paused",
        vod_id: "vod_p2",
        status: "PAUSED",
        source: "local",
        updated_at: p2Iso(0),
      }),
    );
    const jobs = listAnalysisJobs({
      fs,
      path,
      cacheDir,
      vodId: "vod_p2",
      isJobLive: () => false,
    });
    const derived = jobs.find((j) => j.jobId === "job_vod_p2_derived");
    assert.strictEqual(derived.status, "COMPLETED");
    assert.strictEqual(derived.derivedCompleted, true);
    assert.strictEqual(derived.needsRecovery, false);
    assert.strictEqual(derived.hasCandidateResults, true);
    const paused = jobs.find((j) => j.jobId === "job_vod_p2_paused");
    assert.strictEqual(paused.status, "PAUSED");
    assert.strictEqual(paused.derivedCompleted, false);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("Phase 2 MCP launch: the launch writes the .runtime_id marker and persists runtime/session names in the session record", async () => {
  const { createColabAnalysisRunner } = require("../../electron/colab/colabRunner");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-mcp-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("video"));
  const events = [];
  let launchCode = null;
  let pollCount = 0;
  const fakeRm = {
    ensureT4Runtime: async () => ({
      runtimeName: "runtimes/rt_p2",
      connectionInfo: { url: "https://rt.example", token: "tok" },
    }),
    refreshConnectionInfo: async () => ({ url: "https://rt.example", token: "tok" }),
    uploadFileToRuntime: async (c) => c,
    downloadFileFromRuntime: async (c, _remote, dest) => {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, "{}");
      return c;
    },
    scheduleIdleCleanup: () => {},
  };
  const runner = createColabAnalysisRunner({
    oauth: { getValidAccessToken: async () => "tok" },
    mcp: {
      createSession: async ({ parent }) => ({ name: `${parent}/sessions/s_p2` }),
      deleteSession: async () => ({}),
      executeCode: async ({ code }) => {
        if (code.includes("subprocess.Popen")) {
          launchCode = code;
          return { stdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=1` };
        }
        pollCount += 1;
        const prog =
          pollCount >= 2
            ? { stage: "done", percent: 100, message: "Done", heartbeat_at: p2Iso(0) }
            : { stage: "analyzing", percent: 55, message: "Analyzing", heartbeat_at: p2Iso(0) };
        return { stdout: JSON.stringify({ done: pollCount >= 2, progress: prog }) };
      },
    },
    runtimeManager: fakeRm,
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    sleepFn: async () => {},
    pollIntervalMs: 1,
    maxPolls: 50,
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
    vodId: "vod_mcp_p2",
    vodPath,
    durationSec: 180,
  });
  for (let i = 0; i < 40; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  try {
    assert.ok(events.some((e) => e.event === "complete"), "MCP job must complete");
    assert.ok(launchCode && launchCode.includes(".runtime_id"), "launch writes the .runtime_id marker");
    assert.ok(launchCode.includes("RUNTIME_ID="), "launch prints RUNTIME_ID");
    const record = JSON.parse(
      fs.readFileSync(path.join(tmpDir, jobId, "colab_session.json"), "utf8"),
    );
    assert.strictEqual(record.backend, "mcp");
    assert.strictEqual(record.runtime_name, "runtimes/rt_p2");
    assert.strictEqual(record.session_name, "runtimes/rt_p2/sessions/s_p2");
    assert.strictEqual(record.runtime_id, PROBE_BOOT_ID_A);
    assert.strictEqual(record.analysis_owner, `colab:${jobId}`);
    assert.strictEqual(record.last_stage, "done");
    const checkpoint = JSON.parse(
      fs.readFileSync(path.join(tmpDir, jobId, "checkpoint.json"), "utf8"),
    );
    assert.strictEqual(checkpoint.analysis_owner, `colab:${jobId}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 2 CLI session record: a completed job leaves a record with the launch runtime id, backend, and last stage", async () => {
  const { sanitizeSessionName } = require("../../electron/colab/cliClient");
  const result = await runColabResumeScenario({ plan: ["done"], logLines: [] });
  try {
    assert.ok(result.completeEvent, "job must complete");
    const record = JSON.parse(
      fs.readFileSync(path.join(result.tmpDir, result.jobId, "colab_session.json"), "utf8"),
    );
    assert.strictEqual(record.backend, "cli-wsl");
    assert.strictEqual(record.runtime_id, PROBE_BOOT_ID_A);
    assert.strictEqual(record.session_name, sanitizeSessionName(result.jobId));
    assert.strictEqual(record.attempt, 0);
    assert.strictEqual(record.analysis_owner, `colab:${result.jobId}`);
    assert.strictEqual(record.last_stage, "done");
    assert.ok(record.provisioned_at, "provisioned_at is recorded");
    assert.ok(record.checkpoint_manifest.endsWith("colab_checkpoints.json"));
    assert.strictEqual(result.checkpoint.analysis_owner, `colab:${result.jobId}`);
  } finally {
    fs.rmSync(result.tmpDir, { recursive: true, force: true });
  }
});

test("Phase 2 CLI re-attach: a probe-confirmed session resumes polling and completes without re-provisioning", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { sanitizeSessionName } = require("../../electron/colab/cliClient");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p2-cli-reattach-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const jobId = "job_vod_p2_reattach";
  const jobDir = path.join(tmpDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, "checkpoint.json"),
    JSON.stringify({
      job_id: jobId,
      vod_id: "vod_p2",
      vod_path: vodPath,
      status: "RUNNING",
      source: "colab",
      backend: "cli-wsl",
      created_at: p2Iso(0),
    }),
  );
  fs.writeFileSync(
    path.join(jobDir, "colab_session.json"),
    JSON.stringify(p2Session({ session_name: sanitizeSessionName(jobId) })),
  );
  const events = [];
  const calls = { newSession: 0, upload: 0, install: 0, execCode: 0 };
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      newSession: async () => {
        calls.newSession += 1;
      },
      upload: async () => {
        calls.upload += 1;
      },
      uploadChunked: async () => {
        calls.upload += 1;
      },
      install: async () => {
        calls.install += 1;
      },
      execCode: async () => {
        calls.execCode += 1;
        return { stdout: "" };
      },
      download: async (_s, remote, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (remote.endsWith("progress.json")) {
          fs.writeFileSync(dest, JSON.stringify({ stage: "done", percent: 100, message: "Done" }));
          return;
        }
        if (remote.endsWith("pipeline.log")) {
          fs.writeFileSync(dest, "log");
          return;
        }
        writeValidColabArtifact(dest, path.basename(remote), tmpDir);
      },
      stop: async () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    sleepFn: async () => {},
    pollIntervalMs: 1,
    maxPolls: 50,
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  const started = await runner.reattachColabJob({ jobId });
  assert.strictEqual(started.jobId, jobId);
  for (let i = 0; i < 60; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  try {
    assert.ok(events.some((e) => e.event === "complete"), "re-attached job must complete");
    assert.strictEqual(calls.newSession, 0, "re-attach never provisions a new session");
    assert.strictEqual(calls.upload, 0, "re-attach never re-uploads");
    assert.strictEqual(calls.install, 0, "re-attach never re-installs");
    assert.strictEqual(calls.execCode, 0, "re-attach never relaunches");
    const checkpoint = JSON.parse(
      fs.readFileSync(path.join(jobDir, "checkpoint.json"), "utf8"),
    );
    assert.strictEqual(checkpoint.status, "COMPLETED");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---- Phase 3 durability: Drive API off-machine copy --------------------

test("Phase 3 oauth: combined consent requests both scopes, records scopes at exchange, legacy store reports driveScopeGranted false", async () => {
  const { createColabOAuthManager, ColabAuthError, DRIVE_FILE_SCOPE } = require("../../electron/colab/oauth");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-oauth-p3-"));
  const fakeSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from("ENC:" + Buffer.from(s, "utf8").toString("base64"), "utf8"),
    decryptString: (b) => {
      const raw = b.toString("utf8");
      assert.ok(raw.startsWith("ENC:"));
      return Buffer.from(raw.slice(4), "base64").toString("utf8");
    },
  };
  const oauth = createColabOAuthManager({
    userDataDir: tmpDir,
    safeStorage: fakeSafeStorage,
    fetchFn: async (_url, init) => {
      const body = String(init.body || "");
      if (body.includes("grant_type=authorization_code")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ access_token: "access_1", refresh_token: "refresh_1", expires_in: 3600 }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: "access_refreshed", expires_in: 3600 }),
      };
    },
  });
  try {
    oauth.saveOAuthConfig({ clientId: "client-123.apps.googleusercontent.com" });
    const { authUrl } = oauth.createManualAuthSession();
    assert.ok(authUrl.includes("scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcolaboratory"));
    assert.ok(
      authUrl.includes(encodeURIComponent(DRIVE_FILE_SCOPE)),
      "consent requests the Drive file scope too",
    );
    const status = await oauth.completeManualCode("code_abc");
    assert.strictEqual(status.authenticated, true);
    assert.strictEqual(status.driveScopeGranted, true, "scopes recorded at exchange");
    assert.strictEqual(await oauth.getDriveAccessToken(false), "access_1");
    assert.strictEqual(await oauth.getDriveAccessToken(true), "access_refreshed");

    // Drive settings round-trip in the same encrypted store.
    assert.deepStrictEqual(oauth.getDriveSettings(), { enabled: false, folderId: null, archiveFolderId: null });
    assert.deepStrictEqual(oauth.saveDriveSettings({ enabled: true, folderId: "folder-1" }), {
      enabled: true,
      folderId: "folder-1",
      archiveFolderId: null,
    });
    assert.deepStrictEqual(oauth.getDriveSettings(), { enabled: true, folderId: "folder-1", archiveFolderId: null });
    assert.throws(
      () => oauth.saveDriveSettings({ enabled: "yes" }),
      (err) => err instanceof ColabAuthError && err.code === "INVALID_DRIVE_SETTINGS",
    );
    assert.throws(
      () => oauth.saveDriveSettings({ folderId: "" }),
      (err) => err instanceof ColabAuthError && err.code === "INVALID_DRIVE_SETTINGS",
    );

    // Legacy store: a token consented before Phase 3 has no scopes
    // field, so Drive reports not granted (fail closed) until re-sign-in.
    const legacyStore = {
      clientId: "client-123.apps.googleusercontent.com",
      refreshToken: "refresh_1",
      accessToken: "access_1",
      expiresAt: Date.now() + 3600_000,
    };
    fs.writeFileSync(
      path.join(tmpDir, "colab-auth.enc"),
      fakeSafeStorage.encryptString(JSON.stringify(legacyStore)),
    );
    const legacy = createColabOAuthManager({
      userDataDir: tmpDir,
      safeStorage: fakeSafeStorage,
      fetchFn: async () => {
        throw new Error("must not refresh for the scope check");
      },
    });
    assert.strictEqual(legacy.getAuthStatus().driveScopeGranted, false);
    assert.strictEqual(legacy.getAuthStatus().authenticated, true);
    assert.deepStrictEqual(legacy.getDriveSettings(), { enabled: false, folderId: null, archiveFolderId: null });
    await assert.rejects(
      () => legacy.getDriveAccessToken(false),
      (err) => err instanceof ColabAuthError && err.code === "DRIVE_SCOPE_MISSING",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 3 session record: drive_backup_enabled and drive_folder_id validate; old records without them stay valid", () => {
  const { isValidSessionRecord } = require("../../electron/colab/sessionRecord");
  assert.strictEqual(isValidSessionRecord({}), true);
  assert.strictEqual(
    isValidSessionRecord({ drive_backup_enabled: true, drive_folder_id: "folder-1" }),
    true,
  );
  assert.strictEqual(
    isValidSessionRecord({ drive_backup_enabled: false, drive_folder_id: null }),
    true,
  );
  assert.strictEqual(isValidSessionRecord({ drive_backup_enabled: "yes" }), false);
  assert.strictEqual(isValidSessionRecord({ drive_backup_enabled: 1 }), false);
  assert.strictEqual(isValidSessionRecord({ drive_folder_id: 123 }), false);
  assert.strictEqual(isValidSessionRecord({ drive_folder_id: "" }), true, "empty string is a string, not a type error");
});

test("Phase 3 manifest: recordVerifiedArtifact merges Drive info and keeps a prior Drive copy on re-record", () => {
  const { recordVerifiedArtifact, readCheckpointManifest } = require("../../electron/colab/cliRunner");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p3-manifest-"));
  const jobDir = path.join(tmpDir, "job_p3_manifest");
  fs.mkdirSync(jobDir, { recursive: true });
  const localPath = path.join(jobDir, "whisper.json");
  fs.writeFileSync(
    localPath,
    JSON.stringify({
      model: "openai/whisper-large-v3-turbo",
      language: "indonesian",
      text: "halo dunia",
      segments: [{ start_sec: 0, end_sec: 1, text: "halo dunia", words: [] }],
    }),
  );
  try {
    const first = recordVerifiedArtifact(fs, jobDir, "whisper.json", localPath, "job_p3_manifest", "runtime-1", {
      file_id: "drive-1",
      verified: true,
    });
    assert.ok(first, "verified artifact records");
    assert.strictEqual(first.drive_file_id, "drive-1");
    assert.strictEqual(first.drive_verified, true);
    // Re-record without Drive info: the known off-machine copy is kept.
    const second = recordVerifiedArtifact(fs, jobDir, "whisper.json", localPath, "job_p3_manifest", "runtime-1");
    assert.strictEqual(second.drive_file_id, "drive-1");
    assert.strictEqual(second.drive_verified, true);
    // A newer Drive copy replaces the old one.
    const third = recordVerifiedArtifact(fs, jobDir, "whisper.json", localPath, "job_p3_manifest", "runtime-2", {
      file_id: "drive-2",
      verified: false,
    });
    assert.strictEqual(third.drive_file_id, "drive-2");
    assert.strictEqual(third.drive_verified, false);
    const entries = readCheckpointManifest(fs, jobDir);
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].drive_file_id, "drive-2");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 3 driveApi: createDriveFolder reuses a listed folder and creates when missing; download writes bytes; meta and 401/404 errors", async () => {
  const { createDriveFolder, downloadDriveFile, getDriveFileMeta, DriveApiError } = require("../../electron/colab/driveApi");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p3-driveapi-"));
  try {
    const calls = [];
    const listThenCreate = async (url, init) => {
      calls.push({ url, method: init.method || "GET" });
      if (url.includes("/files?q=")) {
        return { ok: true, status: 200, json: async () => ({ files: [] }) };
      }
      if (url.endsWith("/files")) {
        const body = JSON.parse(init.body);
        assert.strictEqual(body.mimeType, "application/vnd.google-apps.folder");
        return { ok: true, status: 200, json: async () => ({ id: "folder-new", name: body.name }) };
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    assert.strictEqual(
      await createDriveFolder(listThenCreate, "tok", "SIDE AI Editor Colab backups"),
      "folder-new",
    );

    const listHit = async (url) => {
      if (url.includes("/files?q=")) {
        return { ok: true, status: 200, json: async () => ({ files: [{ id: "folder-old", name: "x" }] }) };
      }
      throw new Error("must not create when the folder is listed");
    };
    assert.strictEqual(await createDriveFolder(listHit, "tok", "SIDE AI Editor Colab backups"), "folder-old");

    const dest = path.join(tmpDir, "out", "whisper.json");
    const downloadFetch = async (url, init) => {
      assert.ok(url.includes("/files/file-1?alt=media"));
      assert.strictEqual(init.headers.Authorization, "Bearer tok");
      return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('{"a":1}') };
    };
    assert.deepStrictEqual(await downloadDriveFile(downloadFetch, "tok", "file-1", dest), { bytes: 7 });
    assert.strictEqual(fs.readFileSync(dest, "utf8"), '{"a":1}');
    assert.ok(!fs.existsSync(`${dest}.tmp`), "atomic write leaves no temp file");

    const metaFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: "file-1", name: "whisper.json", size: "7", md5Checksum: "abc" }),
    });
    assert.deepStrictEqual(await getDriveFileMeta(metaFetch, "tok", "file-1"), {
      id: "file-1",
      name: "whisper.json",
      mimeType: null,
      size: 7,
      md5Checksum: "abc",
      parents: [],
      createdTime: null,
      modifiedTime: null,
      trashed: false,
    });

    const authFetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
    await assert.rejects(
      () => getDriveFileMeta(authFetch, "tok", "file-1"),
      (err) => err instanceof DriveApiError && err.code === "DRIVE_AUTH",
    );
    const notFoundFetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
    await assert.rejects(
      () => downloadDriveFile(notFoundFetch, "tok", "gone", dest),
      (err) => err instanceof DriveApiError && err.code === "DRIVE_NOT_FOUND",
    );
    await assert.rejects(
      () => createDriveFolder(listThenCreate, "tok", "   "),
      (err) => err instanceof DriveApiError,
    );
    void calls;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 3 driveProvision: provisions via upload, deletes the local temp file, never logs the token; upload failure reports unprovisioned", async () => {
  const { provisionDriveToken } = require("../../electron/colab/driveProvision");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p3-provision-"));
  const jobDir = path.join(tmpDir, "job_p3");
  fs.mkdirSync(jobDir, { recursive: true });
  const logLines = [];
  const log = {
    info: (msg, data) => logLines.push({ level: "info", msg, data }),
    warn: (msg, data) => logLines.push({ level: "warn", msg, data }),
    error: (msg, data) => logLines.push({ level: "error", msg, data }),
  };
  const token = "secret-drive-token-xyz";
  try {
    let uploadedContent = null;
    let uploadedRemote = null;
    const ok = await provisionDriveToken({
      getTokenFn: async () => token,
      uploadFn: async (localPath, remotePath, sessionName) => {
        assert.strictEqual(sessionName, "side-job_p3");
        uploadedContent = fs.readFileSync(localPath, "utf8");
        uploadedRemote = remotePath;
      },
      sessionName: "side-job_p3",
      remotePath: "/content/.drive_access_token",
      jobDir,
      fsApi: fs,
      log,
      jobId: "job_p3",
    });
    assert.deepStrictEqual(ok, { provisioned: true });
    assert.strictEqual(uploadedContent, token);
    assert.strictEqual(uploadedRemote, "/content/.drive_access_token");
    assert.strictEqual(fs.existsSync(path.join(jobDir, ".drive_access_token.tmp")), false);
    assert.ok(
      !JSON.stringify(logLines).includes(token),
      "the token value must never appear in any log line",
    );
    assert.ok(
      logLines.some((l) => l.msg === "colab_drive_token_provisioned"),
      "provisioning is logged without the token",
    );

    const failing = await provisionDriveToken({
      getTokenFn: async () => token,
      uploadFn: async () => {
        throw new Error("upload exploded");
      },
      jobDir,
      fsApi: fs,
      log,
      jobId: "job_p3",
    });
    assert.strictEqual(failing.provisioned, false);
    assert.ok(failing.error.includes("upload exploded"));
    assert.strictEqual(fs.existsSync(path.join(jobDir, ".drive_access_token.tmp")), false);

    const noToken = await provisionDriveToken({
      getTokenFn: async () => "",
      uploadFn: async () => {},
      jobDir,
      fsApi: fs,
      log,
      jobId: "job_p3",
    });
    assert.strictEqual(noToken.provisioned, false);
    assert.strictEqual(fs.existsSync(path.join(jobDir, ".drive_access_token.tmp")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 3 restoreFromDrive: downloads a verified Drive copy, refuses a sha mismatch or a 404", async () => {
  const { restoreFromDrive } = require("../../electron/colab/cliRunner");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p3-restore-"));
  const crypto = require("crypto");
  try {
    const content = Buffer.from('{"model":"m","language":"id","text":"halo","segments":[{"start_sec":0,"end_sec":1}]}');
    // A whisper-shaped payload so the sha check is the only gate here.
    const sha = crypto.createHash("sha256").update(content).digest("hex");
    const entry = { drive_file_id: "drive-9", drive_verified: true, sha256: sha };
    const dest = path.join(tmpDir, "whisper.json");
    const logLines = [];
    const log = { info: (m, d) => logLines.push({ m, d }), warn: (m, d) => logLines.push({ m, d }) };
    const goodFetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => content });
    const ok = await restoreFromDrive({
      fetchFn: goodFetch,
      getDriveAccessToken: async () => "tok",
      fsApi: fs,
      log,
      jobId: "job_p3",
      fileName: "whisper.json",
      entry,
      localPath: dest,
    });
    assert.deepStrictEqual(ok, { ok: true });
    assert.strictEqual(fs.readFileSync(dest, "utf8"), content.toString("utf8"));
    assert.ok(logLines.some((l) => l.m === "colab_cli_drive_restore" && l.d.ok === true));

    const tampered = await restoreFromDrive({
      fetchFn: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from("tampered") }),
      getDriveAccessToken: async () => "tok",
      fsApi: fs,
      log,
      jobId: "job_p3",
      fileName: "whisper.json",
      entry,
      localPath: path.join(tmpDir, "whisper2.json"),
    });
    assert.strictEqual(tampered.ok, false);
    assert.ok(tampered.reason.includes("sha256"));

    const gone = await restoreFromDrive({
      fetchFn: async () => ({ ok: false, status: 404, json: async () => ({}) }),
      getDriveAccessToken: async () => "tok",
      fsApi: fs,
      log,
      jobId: "job_p3",
      fileName: "whisper.json",
      entry,
      localPath: path.join(tmpDir, "whisper3.json"),
    });
    assert.strictEqual(gone.ok, false);
    assert.ok(gone.reason.includes("404"));

    const noDrive = await restoreFromDrive({
      fetchFn: goodFetch,
      getDriveAccessToken: async () => "tok",
      fsApi: fs,
      log,
      jobId: "job_p3",
      fileName: "whisper.json",
      entry: { sha256: sha },
      localPath: path.join(tmpDir, "whisper4.json"),
    });
    assert.strictEqual(noDrive.ok, false);
    assert.ok(noDrive.reason.includes("no verified Drive copy"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 3 CLI poll: prog.drive_backup merges into manifest entries", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p3-poll-merge-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const events = [];
  const logLines = [];
  let progressPolls = 0;
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      sessions: async () => ({ stdout: "side-other\n" }),
      newSession: async () => {},
      upload: async () => {},
      uploadChunked: async () => {},
      install: async () => {},
      execCode: async () => ({ stdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=1` }),
      download: async (_s, remote, dest) => {
        if (remote.endsWith("pipeline.log")) {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, "log");
          return;
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (remote.endsWith("progress.json")) {
          progressPolls += 1;
          const done = progressPolls >= 2;
          fs.writeFileSync(
            dest,
            JSON.stringify({
              stage: done ? "done" : "analyzing",
              percent: done ? 100 : 55,
              message: "Working",
              drive_backup: {
                "whisper.json": { file_id: "drive-whisper", verified: true, uploaded_at: "2026-12-11T00:00:00Z" },
                "qwen_raw.json": { file_id: "drive-qwen", verified: true, uploaded_at: "2026-12-11T00:00:00Z" },
              },
            }),
          );
          return;
        }
        writeValidColabArtifact(dest, path.basename(remote), tmpDir);
      },
      stop: async () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    log: {
      info: (msg, data) => logLines.push({ level: "info", msg, data }),
      warn: (msg, data) => logLines.push({ level: "warn", msg, data }),
      error: (msg, data) => logLines.push({ level: "error", msg, data }),
    },
    sleepFn: async () => {},
    pollIntervalMs: 1,
    maxPolls: 50,
    maxConsecutiveDownloadFailures: 3,
    maxResumes: 0,
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  const { jobId } = await runner.startColabJob({ vodId: "vod_p3_merge", vodPath, durationSec: 120 });
  for (let i = 0; i < 60; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  try {
    assert.ok(events.some((e) => e.event === "complete"), "job must complete");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(tmpDir, jobId, "colab_checkpoints.json"), "utf8"),
    );
    const whisper = manifest.find((e) => path.basename(e.artifact) === "whisper.json");
    assert.ok(whisper && whisper.verified === true);
    assert.strictEqual(whisper.drive_file_id, "drive-whisper");
    assert.strictEqual(whisper.drive_verified, true);
    const qwen = manifest.find((e) => path.basename(e.artifact) === "qwen_raw.json");
    assert.strictEqual(qwen.drive_file_id, "drive-qwen");
    // Drive backup was never enabled for this run: the session record
    // says so, and the poll merge still recorded the ids the pipeline
    // reported (the merge is about what the runtime did, not the toggle).
    const record = JSON.parse(
      fs.readFileSync(path.join(tmpDir, jobId, "colab_session.json"), "utf8"),
    );
    assert.strictEqual(record.drive_backup_enabled, false);
    assert.strictEqual(record.drive_folder_id, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 3 CLI drive enabled: provisions a fresh token per attempt, passes --drive-backup to the pipeline, and never logs the token", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p3-cli-drive-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const events = [];
  const logLines = [];
  const token = "drive-token-secret-xyz";
  let launchCode = null;
  let tokenUploadContent = null;
  let tokenUploadRemote = null;
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      sessions: async () => ({ stdout: "side-other\n" }),
      newSession: async () => {},
      upload: async (_s, localWinPath, remotePath) => {
        if (remotePath === "/content/.drive_access_token") {
          tokenUploadContent = fs.readFileSync(localWinPath, "utf8");
          tokenUploadRemote = remotePath;
        }
      },
      uploadChunked: async () => {},
      install: async () => {},
      execCode: async (_s, code) => {
        launchCode = code;
        return { stdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=1` };
      },
      download: async (_s, remote, dest) => {
        if (remote.endsWith("pipeline.log")) {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, "log");
          return;
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (remote.endsWith("progress.json")) {
          fs.writeFileSync(dest, JSON.stringify({ stage: "done", percent: 100, message: "Done" }));
          return;
        }
        writeValidColabArtifact(dest, path.basename(remote), tmpDir);
      },
      stop: async () => {},
    },
    getDriveAccessToken: async () => token,
    getDriveSettings: () => ({ enabled: true, folderId: "folder-1" }),
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    log: {
      info: (msg, data) => logLines.push({ level: "info", msg, data }),
      warn: (msg, data) => logLines.push({ level: "warn", msg, data }),
      error: (msg, data) => logLines.push({ level: "error", msg, data }),
    },
    sleepFn: async () => {},
    pollIntervalMs: 1,
    maxPolls: 50,
    maxConsecutiveDownloadFailures: 3,
    maxResumes: 0,
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  const { jobId } = await runner.startColabJob({ vodId: "vod_p3_drive", vodPath, durationSec: 120 });
  for (let i = 0; i < 60; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  try {
    assert.ok(events.some((e) => e.event === "complete"), "job must complete");
    assert.strictEqual(tokenUploadContent, token, "the fresh token reached the runtime");
    assert.strictEqual(tokenUploadRemote, "/content/.drive_access_token");
    assert.ok(launchCode && launchCode.includes("drive_backup.py"), "uploader transmitted in the launch snippet");
    assert.ok(launchCode.includes("'--drive-backup'"), "pipeline gets --drive-backup");
    assert.ok(launchCode.includes("'--drive-folder-id'"), "pipeline gets --drive-folder-id");
    assert.ok(launchCode.includes("folder-1"), "pipeline gets the configured folder id");
    assert.ok(launchCode.includes("os.chmod('/content/.drive_access_token', 0o600)"), "token file is chmod 600 on the runtime");
    assert.ok(launchCode.includes("'--vlm-model', \"qwen3-vl-8b-bnb-4bit\""), "pipeline gets the default Qwen3 VLM");
    assert.ok(
      !JSON.stringify(logLines).includes(token),
      "the token value must never appear in any log line",
    );
    assert.strictEqual(
      fs.existsSync(path.join(tmpDir, jobId, ".drive_access_token.tmp")),
      false,
      "the local temp token file is deleted",
    );
    const record = JSON.parse(
      fs.readFileSync(path.join(tmpDir, jobId, "colab_session.json"), "utf8"),
    );
    assert.strictEqual(record.drive_backup_enabled, true);
    assert.strictEqual(record.drive_folder_id, "folder-1");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 3 MCP drive enabled: uploads drive_backup.py and the token, passes --drive-backup, and logs observed drive_backup file ids", async () => {
  const { createColabAnalysisRunner } = require("../../electron/colab/colabRunner");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p3-mcp-drive-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("video"));
  const events = [];
  const logLines = [];
  const token = "drive-token-secret-xyz";
  let launchCode = null;
  let pollCount = 0;
  const uploadedNames = [];
  const fakeRm = {
    ensureT4Runtime: async () => ({
      runtimeName: "runtimes/rt_p3",
      connectionInfo: { url: "https://rt.example", token: "tok" },
    }),
    refreshConnectionInfo: async () => ({ url: "https://rt.example", token: "tok" }),
    uploadFileToRuntime: async (c, remoteFilename) => {
      uploadedNames.push(remoteFilename);
      return c;
    },
    downloadFileFromRuntime: async (c, _remote, dest) => {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, "{}");
      return c;
    },
    scheduleIdleCleanup: () => {},
  };
  const runner = createColabAnalysisRunner({
    oauth: {
      getValidAccessToken: async () => "tok",
      getDriveAccessToken: async () => token,
      getDriveSettings: () => ({ enabled: true, folderId: "folder-1" }),
    },
    mcp: {
      createSession: async ({ parent }) => ({ name: `${parent}/sessions/s_p3` }),
      deleteSession: async () => ({}),
      executeCode: async ({ code }) => {
        if (code.includes("subprocess.Popen")) {
          launchCode = code;
          return { stdout: `RUNTIME_ID=${PROBE_BOOT_ID_A}\nLAUNCHED pid=1` };
        }
        pollCount += 1;
        const prog =
          pollCount >= 2
            ? { stage: "done", percent: 100, message: "Done", heartbeat_at: p2Iso(0) }
            : {
                stage: "analyzing",
                percent: 55,
                message: "Analyzing",
                heartbeat_at: p2Iso(0),
                drive_backup: {
                  "whisper.json": { file_id: "drive-w", verified: true, uploaded_at: "2026-12-11T00:00:00Z" },
                },
              };
        return { stdout: JSON.stringify({ done: pollCount >= 2, progress: prog }) };
      },
    },
    runtimeManager: fakeRm,
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: (_ch, msg) => events.push(msg),
    log: {
      info: (msg, data) => logLines.push({ level: "info", msg, data }),
      warn: (msg, data) => logLines.push({ level: "warn", msg, data }),
      error: (msg, data) => logLines.push({ level: "error", msg, data }),
    },
    sleepFn: async () => {},
    pollIntervalMs: 1,
    maxPolls: 50,
    notebookCommit: "bac12611",
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  const { jobId } = await runner.startColabJob({ vodId: "vod_mcp_p3", vodPath, durationSec: 180 });
  for (let i = 0; i < 40; i++) {
    if (events.some((e) => e.event === "complete" || e.event === "error")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  try {
    assert.ok(events.some((e) => e.event === "complete"), "MCP job must complete");
    assert.ok(uploadedNames.includes("drive_backup.py"), "uploader uploaded alongside the pipeline");
    assert.ok(uploadedNames.includes(".drive_access_token"), "token file uploaded to the runtime");
    assert.ok(launchCode && launchCode.includes("'--drive-backup'"), "pipeline gets --drive-backup");
    assert.ok(launchCode.includes("folder-1"), "pipeline gets the configured folder id");
    assert.ok(launchCode.includes("'--vlm-model', \"qwen3-vl-8b-bnb-4bit\""), "pipeline gets the default Qwen3 VLM");
    const logged = logLines.find((l) => l.msg === "colab_mcp_drive_backup");
    assert.ok(logged, "observed Drive backup file ids are logged");
    assert.deepStrictEqual(logged.data.files, { "whisper.json": "drive-w" });
    assert.ok(
      !JSON.stringify(logLines).includes(token),
      "the token value must never appear in any log line",
    );
    assert.strictEqual(
      fs.existsSync(path.join(tmpDir, jobId, ".drive_access_token.tmp")),
      false,
      "the local temp token file is deleted",
    );
    const record = JSON.parse(
      fs.readFileSync(path.join(tmpDir, jobId, "colab_session.json"), "utf8"),
    );
    assert.strictEqual(record.drive_backup_enabled, true);
    assert.strictEqual(record.drive_folder_id, "folder-1");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 3 IPC: get-drive-status, set-drive-backup-enabled validation, setup-drive-folder", async () => {
  const { registerColabIpc } = require("../../electron/ipc/colabIpc");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-p3-ipc-"));
  const handlers = new Map();
  let driveSettings = { enabled: false, folderId: null };
  let driveScopeGranted = true;
  const driveFetch = async (url, init) => {
    if (url.includes("/files?q=")) {
      return { ok: true, status: 200, json: async () => ({ files: [] }) };
    }
    if (url.endsWith("/files") && init.method === "POST") {
      const body = JSON.parse(init.body);
      assert.ok(
        ["SIDE AI Editor Colab backups", "SIDE-AI-EDITOR-archive"].includes(body.name),
        `unexpected folder ${body.name}`,
      );
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: body.name === "SIDE-AI-EDITOR-archive" ? "archive-new" : "folder-new",
          name: body.name,
        }),
      };
    }
    throw new Error(`unexpected drive fetch ${url}`);
  };
  const register = () =>
    registerColabIpc({
      ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
      paths: { DATA_DIR: tmpDir, ANALYSIS_CACHE_DIR: tmpDir },
      driveFetch,
      colabOAuth: {
        getAuthStatus: () => ({ configured: true, authenticated: true, driveScopeGranted }),
        getDriveSettings: () => ({ ...driveSettings }),
        saveDriveSettings: (patch) => {
          driveSettings = { ...driveSettings, ...patch };
          return { ...driveSettings };
        },
        getDriveAccessToken: async () => "tok",
      },
      colabMcp: {},
      colabRuntimeManager: { cleanupAll: async () => {} },
      colabRunner: { startColabJob: async () => ({}), cancelColabJob: () => ({ ok: false }) },
      colabCli: { checkWslAvailable: async () => ({ available: true }) },
      colabCliRunner: { startColabJob: async () => ({}), cancelColabJob: () => ({ ok: false }), cleanupAll: async () => {} },
    });
  try {
    register();
    const initialStatus = await handlers.get("colab:get-drive-status")();
    assert.strictEqual(initialStatus.enabled, false);
    assert.strictEqual(initialStatus.folderId, null);
    assert.strictEqual(initialStatus.folderName, "SIDE AI Editor Colab backups");
    assert.strictEqual(initialStatus.archiveFolderName, "SIDE-AI-EDITOR-archive");
    assert.strictEqual(initialStatus.clientConfigured, true);
    assert.strictEqual(initialStatus.ready, false);
    assert.deepStrictEqual(
      initialStatus.issues.map((issue) => issue.code),
      ["BACKUP_FOLDER_MISSING", "ARCHIVE_FOLDER_MISSING"],
    );
    await assert.rejects(
      handlers.get("colab:set-drive-backup-enabled")(null, { enabled: "yes" }),
      /requires \{ enabled: boolean \}/,
    );
    await assert.rejects(
      handlers.get("colab:set-drive-backup-enabled")(null, {}),
      /requires \{ enabled: boolean \}/,
    );
    const enabled = await handlers.get("colab:set-drive-backup-enabled")(null, { enabled: true });
    assert.strictEqual(enabled.enabled, true);
    assert.strictEqual(enabled.folderId, null);
    const setup = await handlers.get("colab:setup-drive-folder")();
    assert.strictEqual(setup.folderId, "folder-new");
    assert.strictEqual(setup.archiveFolderId, "archive-new");
    assert.strictEqual(setup.ready, true);
    assert.strictEqual(setup.enabled, true, "setup enables backup");
    assert.strictEqual(setup.autoArchive, true, "setup enables auto-archive");
    assert.strictEqual(setup.autoPrune, false, "setup never enables auto-prune");
    assert.deepStrictEqual(driveSettings, {
      enabled: true,
      folderId: "folder-new",
      archiveFolderId: "archive-new",
    });

    // Without Drive scope, setup reports the missing scope in status
    // instead of failing silently.
    driveScopeGranted = false;
    const notReady = await handlers.get("colab:get-drive-status")();
    assert.strictEqual(notReady.ready, false);
    assert.deepStrictEqual(
      notReady.issues.map((issue) => issue.code),
      ["DRIVE_SCOPE_MISSING"],
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Resume-restore resilience: HTTP 500 restore upload retries, ensure-dir runs first, job resumes analyze, dummy token never surfaces", async () => {
  const logLines = [];
  const result = await runColabResumeScenario({
    plan: ["crash", "done"],
    logLines,
    restoreFailures: { "whisper.json": 1 },
  });
  try {
    assert.ok(result.completeEvent, "job must complete after one transient restore failure");
    assert.strictEqual(result.checkpoint.status, "COMPLETED");
    assert.strictEqual(
      result.restoreUploadAttempts["whisper.json"],
      2,
      "one HTTP 500 plus one successful retry",
    );
    const ensureIdx = result.calls.indexOf("exec:ensure-output-dir");
    const firstRestoreIdx = result.calls.indexOf("restore-upload:whisper.json#1");
    assert.ok(ensureIdx >= 0, "ensure-dir exec ran on the resume attempt");
    assert.ok(
      firstRestoreIdx > ensureIdx,
      `ensure-dir must precede the first restore upload, calls: ${result.calls.join(", ")}`,
    );
    assert.ok(
      result.launchCodes[1].code.includes("--resume-from-stage") &&
        result.launchCodes[1].code.includes("analyze"),
      "successful restore keeps the analyze resume",
    );
    const effective = logLines.find((l) => l.msg === "colab_cli_restore_effective_stage");
    assert.ok(effective, "effective stage is logged");
    assert.strictEqual(effective.data.effectiveStage, "analyze");
    assert.deepStrictEqual(effective.data.skippedStages, ["transcribing"]);
    const surfaced = JSON.stringify({ logLines, events: result.events, checkpoint: result.checkpoint });
    assert.ok(!surfaced.includes("DUMMY_PROXY_TOKEN"), "dummy proxy token must not surface");
    assert.ok(!surfaced.includes("colab-runtime-proxy-token"), "token query must not surface");
    assert.ok(!surfaced.includes("authuser"), "authuser query must not surface");
  } finally {
    fs.rmSync(result.tmpDir, { recursive: true, force: true });
  }
});

test("Resume-restore resilience: persistent restore failure downgrades analyze to transcribe and the job still completes", async () => {
  const logLines = [];
  const result = await runColabResumeScenario({
    plan: ["crash", "done"],
    logLines,
    restoreFailures: { "whisper.json": Infinity },
  });
  try {
    assert.ok(result.completeEvent, "restore failure must never kill the job");
    assert.strictEqual(result.checkpoint.status, "COMPLETED");
    assert.strictEqual(
      result.restoreUploadAttempts["whisper.json"],
      3,
      "bounded at 3 total upload attempts",
    );
    assert.ok(
      !result.launchCodes[1].code.includes("--resume-from-stage"),
      "downgraded launch is a full transcribe run with no resume flag",
    );
    const failed = logLines.find((l) => l.msg === "colab_cli_restore_failed");
    assert.ok(failed, "restore failure is logged");
    assert.strictEqual(failed.data.fileName, "whisper.json");
    assert.strictEqual(failed.data.code, "HTTP_500");
    const effective = logLines.find((l) => l.msg === "colab_cli_restore_effective_stage");
    assert.strictEqual(effective.data.requestedStage, "analyze");
    assert.strictEqual(effective.data.effectiveStage, "transcribe");
    assert.deepStrictEqual(effective.data.skippedStages, []);
    assert.deepStrictEqual(effective.data.failedFiles, ["whisper.json"]);
    const record = JSON.parse(
      fs.readFileSync(path.join(result.tmpDir, result.jobId, "colab_session.json"), "utf8"),
    );
    assert.strictEqual(record.requested_resume_stage, "analyze");
    assert.strictEqual(record.effective_resume_stage, "transcribe");
    const surfaced = JSON.stringify({ logLines, events: result.events, checkpoint: result.checkpoint });
    assert.ok(!surfaced.includes("DUMMY_PROXY_TOKEN"), "dummy proxy token must not surface");
  } finally {
    fs.rmSync(result.tmpDir, { recursive: true, force: true });
  }
});

test("Resume-restore resilience: validate dependencies downgrade correctly (qwen fail to analyze, whisper fail to transcribe)", async () => {
  const { computeEffectiveResumeStage } = require("../../electron/colab/cliRunner");
  assert.strictEqual(computeEffectiveResumeStage("validate", { "whisper.json": true, "qwen_raw.json": true }), "validate");
  assert.strictEqual(computeEffectiveResumeStage("validate", { "whisper.json": true, "qwen_raw.json": false }), "analyze");
  assert.strictEqual(computeEffectiveResumeStage("validate", { "whisper.json": false, "qwen_raw.json": true }), "transcribe");
  assert.strictEqual(computeEffectiveResumeStage("analyze", { "whisper.json": false }), "transcribe");
  assert.strictEqual(computeEffectiveResumeStage("transcribe", {}), "transcribe");

  const qwenLog = [];
  const qwenFail = await runColabResumeScenario({
    plan: ["crash-validate", "done"],
    logLines: qwenLog,
    restoreFailures: { "qwen_raw.json": Infinity },
  });
  try {
    assert.ok(qwenFail.completeEvent, "qwen restore failure must not kill the job");
    assert.ok(
      qwenFail.launchCodes[1].code.includes("--resume-from-stage") &&
        qwenFail.launchCodes[1].code.includes("analyze") &&
        !qwenFail.launchCodes[1].code.includes("validate"),
      "validate downgrades to analyze when only qwen restore fails",
    );
    const effective = qwenLog.find((l) => l.msg === "colab_cli_restore_effective_stage");
    assert.strictEqual(effective.data.requestedStage, "validate");
    assert.strictEqual(effective.data.effectiveStage, "analyze");
  } finally {
    fs.rmSync(qwenFail.tmpDir, { recursive: true, force: true });
  }

  const whisperLog = [];
  const whisperFail = await runColabResumeScenario({
    plan: ["crash-validate", "done"],
    logLines: whisperLog,
    restoreFailures: { "whisper.json": Infinity },
  });
  try {
    assert.ok(whisperFail.completeEvent, "whisper restore failure must not kill the job");
    assert.ok(
      !whisperFail.launchCodes[1].code.includes("--resume-from-stage"),
      "validate downgrades to transcribe when whisper restore fails, even though qwen restored",
    );
    const effective = whisperLog.find((l) => l.msg === "colab_cli_restore_effective_stage");
    assert.strictEqual(effective.data.effectiveStage, "transcribe");
    assert.deepStrictEqual(effective.data.restoredFiles, ["qwen_raw.json"]);
  } finally {
    fs.rmSync(whisperFail.tmpDir, { recursive: true, force: true });
  }
});

test("Resume-restore resilience: corrupt local whisper and failed ensure-dir both fall back without killing the job", async () => {
  const corruptLog = [];
  const corrupt = await runColabResumeScenario({
    plan: ["crash", "done"],
    logLines: corruptLog,
    corruptWhisperBeforeResume: true,
  });
  try {
    assert.ok(corrupt.completeEvent, "corrupt local copy must downgrade, not kill");
    assert.ok(
      !corrupt.launchCodes[1].code.includes("--resume-from-stage"),
      "missing/corrupt restore skip downgrades to transcribe",
    );
    assert.ok(
      corruptLog.some((l) => l.msg === "colab_cli_restore_skipped"),
      "the skip is logged",
    );
    const effective = corruptLog.find((l) => l.msg === "colab_cli_restore_effective_stage");
    assert.strictEqual(effective.data.effectiveStage, "transcribe");
  } finally {
    fs.rmSync(corrupt.tmpDir, { recursive: true, force: true });
  }

  const ensureLog = [];
  const ensure = await runColabResumeScenario({
    plan: ["crash", "done"],
    logLines: ensureLog,
    ensureDirFails: true,
    restoreFailures: { "whisper.json": 0 },
  });
  try {
    assert.ok(ensure.completeEvent, "ensure-dir failure alone must not kill the job");
    assert.ok(
      ensure.launchCodes[1].code.includes("analyze"),
      "uploads still proceed after an ensure-dir failure",
    );
    const warn = ensureLog.find((l) => l.msg === "colab_cli_restore_ensure_dir_failed");
    assert.ok(warn, "ensure-dir failure is logged");
    assert.ok(!JSON.stringify(ensureLog).includes("DUMMY_PROXY_TOKEN"));
  } finally {
    fs.rmSync(ensure.tmpDir, { recursive: true, force: true });
  }
});

test("Colab error redaction: contents URL query, Bearer, and key-value secrets stripped; loginUrl kept as property only", async () => {
  const { classifyCliError } = require("../../electron/colab/cliClient");
  const { classifyColabError, ColabMcpError, redactSensitiveText } = require("../../electron/colab/mcpClient");
  const contents =
    "HTTP 500 Internal Server Error for url: https://runtime.example/api/contents/content/output/whisper.json?authuser=0&colab-runtime-proxy-token=DUMMY_PROXY_TOKEN";
  for (const err of [classifyCliError(contents, 1), classifyColabError(contents)]) {
    assert.strictEqual(err.code, "HTTP_500");
    // Plain one-sentence message; redacted URL lives in detail (logs).
    assert.strictEqual(
      err.message,
      "Server Colab bermasalah (HTTP 500), tunggu sebentar lalu jalankan ulang.",
    );
    assert.ok(err.detail.includes("https://runtime.example/api/contents/content/output/whisper.json"));
    assert.ok(!err.message.includes("DUMMY_PROXY_TOKEN"));
    assert.ok(!err.detail.includes("DUMMY_PROXY_TOKEN"));
    assert.ok(!err.detail.includes("colab-runtime-proxy-token"));
    assert.ok(!err.detail.includes("authuser"));
  }
  const bearer = classifyColabError("401 with Authorization: Bearer DUMMY_BEARER and access_token=DUMMY_KV");
  assert.ok(!bearer.message.includes("DUMMY_BEARER"));
  assert.ok(!bearer.message.includes("DUMMY_KV"));
  assert.ok(!bearer.detail.includes("DUMMY_BEARER"));
  assert.ok(!bearer.detail.includes("DUMMY_KV"));
  const direct = new ColabMcpError("HTTP_503", "503 at https://h.example/p?token=DUMMY_DIRECT");
  assert.ok(!direct.message.includes("DUMMY_DIRECT"));
  assert.strictEqual(
    redactSensitiveText("token expired, please sign in"),
    "token expired, please sign in",
    "prose without a value is untouched",
  );
  const login = classifyCliError(
    "Please open https://accounts.google.com/o/oauth2/auth?foo=1 to authenticate",
    1,
  );
  assert.strictEqual(login.code, "CLI_NOT_LOGGED_IN");
  assert.strictEqual(login.loginUrl, "https://accounts.google.com/o/oauth2/auth?foo=1");
  assert.ok(!login.message.includes("foo=1"), "message must not embed the sign-in query");
  assert.strictEqual(classifyColabError("HTTP 408 Request Timeout").code, "HTTP_408");
  assert.strictEqual(classifyColabError("HTTP 501 Not Implemented").code, "HTTP_5XX");
});

test("Colab job failure surface: plain sentence in checkpoint and event, redacted detail in log only", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-redact-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const events = [];
  const logLines = [];
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      sessions: async () => ({ stdout: "side-other\n" }),
      newSession: async () => {
        throw new Error(
          "boom https://runtime.example/api/contents/x?colab-runtime-proxy-token=DUMMY_PROXY_TOKEN",
        );
      },
      stop: async () => {},
      download: async () => {},
    },
    paths: { ANALYSIS_CACHE_DIR: tmpDir, REPO_ROOT: path.resolve(__dirname, "../..") },
    sendToRenderer: (_ch, msg) => events.push(msg),
    log: {
      info: (msg, data) => logLines.push({ msg, data }),
      warn: (msg, data) => logLines.push({ msg, data }),
      error: (msg, data) => logLines.push({ msg, data }),
    },
    sleepFn: async () => {},
    pollIntervalMs: 1,
  });
  try {
    const { jobId } = await runner.startColabJob({ vodId: "vod_redact", vodPath, durationSec: 15 });
    for (let i = 0; i < 40; i++) {
      if (events.some((e) => e.event === "error")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const checkpoint = JSON.parse(
      fs.readFileSync(path.join(tmpDir, jobId, "checkpoint.json"), "utf8"),
    );
    assert.strictEqual(checkpoint.status, "FAILED");
    const surfaced = JSON.stringify({ logLines, events, checkpoint });
    assert.ok(!surfaced.includes("DUMMY_PROXY_TOKEN"), "token must not reach any surface");
    assert.strictEqual(
      checkpoint.error_message,
      "Analisis Colab gagal, periksa log lalu jalankan ulang.",
    );
    const errEvent = events.find((e) => e.event === "error");
    assert.strictEqual(errEvent.data.error, checkpoint.error_message);
    assert.strictEqual(errEvent.data.message, checkpoint.error_message);
    assert.strictEqual(errEvent.data.fallbackHint, "", "no duplicated hint sentence");
    const failLog = logLines.find((l) => l.msg === "colab_cli_job_failed");
    assert.ok(
      failLog.data.detail.includes("https://runtime.example/api/contents/x"),
      "redacted URL stays in log detail",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Colab CLI transient retry and timeout naming: upload/download/sessions retry, permanent errors do not, timeout names the command without secrets", async () => {
  const { createColabCliClient } = require("../../electron/colab/cliClient");
  const { EventEmitter } = require("events");

  function buildClient(handler, logLines) {
    const calls = [];
    const client = createColabCliClient({
      sleepFn: async () => {},
      retryBackoffMs: 1,
      killTimeoutMs: 30,
      log: logLines
        ? { warn: (msg, data) => logLines.push({ msg, data }), info: () => {}, error: () => {}, debug: () => {} }
        : undefined,
      spawn: (_exe, args) => {
        const cmd = args[3] || args.join(" ");
        calls.push(cmd);
        const proc = new EventEmitter();
        proc.stdin = { write: () => {}, end: () => {} };
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {};
        const action = handler(cmd, calls.length);
        if (action && action.hang) return proc;
        setImmediate(() => {
          if (action && action.stderr) proc.stderr.emit("data", action.stderr);
          if (action && action.stdout) proc.stdout.emit("data", action.stdout);
          proc.emit("close", action && action.code !== undefined ? action.code : 0);
        });
        return proc;
      },
    });
    return { client, calls };
  }

  // Upload: HTTP 500 with a dummy-token contents URL twice, then success.
  const retryLog = [];
  let uploadSeen = 0;
  const up = buildClient((cmd) => {
    if (!cmd.includes("colab 'upload'")) return { code: 0 };
    uploadSeen += 1;
    if (uploadSeen <= 2) {
      return {
        code: 1,
        stderr:
          "HTTP 500 Internal Server Error for url: https://runtime.example/api/contents/content/output/whisper.json?authuser=0&colab-runtime-proxy-token=DUMMY_PROXY_TOKEN",
      };
    }
    return { code: 0 };
  }, retryLog);
  await up.client.upload("side-job-t", "/tmp/whisper.json", "/content/output/whisper.json");
  assert.strictEqual(uploadSeen, 3, "two transient failures plus success");
  assert.strictEqual(retryLog.filter((l) => l.msg === "colab_cli_transient_retry").length, 2);
  assert.ok(!JSON.stringify(retryLog).includes("DUMMY_PROXY_TOKEN"));

  // Permanent error: no retry.
  let forbiddenSeen = 0;
  const forb = buildClient(() => {
    forbiddenSeen += 1;
    return { code: 1, stderr: "403 Forbidden" };
  });
  await assert.rejects(
    () => forb.client.upload("side-job-t", "/tmp/x.json", "/content/output/x.json"),
    (err) => err.code === "HTTP_403" && err.commandName.includes("colab upload"),
  );
  assert.strictEqual(forbiddenSeen, 1, "403 must not retry");

  // Download: connection reset then success.
  let downloadSeen = 0;
  const dl = buildClient(() => {
    downloadSeen += 1;
    return downloadSeen === 1 ? { code: 1, stderr: "read ECONNRESET" } : { code: 0 };
  });
  await dl.client.download("side-job-t", "/content/output/progress.json", "/tmp/progress.json");
  assert.strictEqual(downloadSeen, 2);

  // Sessions (safe read): first attempt hangs past a tiny timeout, retry succeeds.
  let sessionsSeen = 0;
  const sess = buildClient((cmd) => {
    if (cmd.includes("colab 'sessions'")) {
      sessionsSeen += 1;
      if (sessionsSeen === 1) return { hang: true };
      return { code: 0, stdout: "side-other\n" };
    }
    return { code: 0 };
  });
  const listed = await sess.client.sessions({ timeoutMs: 30 });
  assert.strictEqual(sessionsSeen, 2, "timed-out sessions read retries once");
  assert.ok(listed.stdout.includes("side-other"));

  // Timeout naming: exec with secret stdin and env must name the
  // operation and session, and leak neither secret.
  const execHang = buildClient(() => ({ hang: true }));
  await assert.rejects(
    () =>
      execHang.client.execCode("side-job-t", "print('DUMMY_STDIN_SECRET')", {
        timeoutMs: 30,
        operation: "colab exec launch-pipeline",
        env: { SOME_TOKEN: "DUMMY_ENV_SECRET" },
      }),
    (err) => {
      assert.strictEqual(err.code, "DEADLINE_EXCEEDED");
      assert.ok(err.message.includes("colab exec launch-pipeline"), err.message);
      assert.ok(err.message.includes("session=side-job-t"), err.message);
      assert.ok(!err.message.includes("DUMMY_STDIN_SECRET"));
      assert.ok(!err.message.includes("DUMMY_ENV_SECRET"));
      assert.strictEqual(err.operation, "colab exec launch-pipeline");
      assert.strictEqual(err.sessionName, "side-job-t");
      assert.strictEqual(err.timeoutMs, 30);
      return true;
    },
  );

  // Chunk parts: persistent HTTP 500 stays at 3 attempts total, never 3x3.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-partbound-"));
  try {
    const bigPath = path.join(tmpDir, "big.mp4");
    fs.writeFileSync(bigPath, Buffer.alloc(48, 7));
    let partSeen = 0;
    const parts = buildClient((cmd) => {
      if (cmd.includes("colab 'upload'")) {
        partSeen += 1;
        return { code: 1, stderr: "HTTP 500 Internal Server Error" };
      }
      return { code: 0 };
    });
    await assert.rejects(
      () => parts.client.uploadChunked("side-job-t", bigPath, "/content/big.mp4", { chunkBytes: 24 }),
      (err) => err.code === "HTTP_500",
    );
    assert.strictEqual(partSeen, 3, "part loop owns retry: 3 total, not 9");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});



test("Colab DNS failure (mxiz7gmc): classification beats timeout wording, install retries, upload aborts, plain surface", async () => {
  const {
    createColabCliClient,
    classifyCliError,
    isTransientColabError,
  } = require("../../electron/colab/cliClient");
  const { classifyColabError, sanitizeColabErrorMessage } = require("../../electron/colab/mcpClient");
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");
  const traceback = [
    "Traceback (most recent call last):",
    "urllib3.exceptions.NameResolutionError: Failed to resolve host 'runtime.example' ([Errno -2] Name or service not known)",
    "socket.gaierror: [Errno -2] Name or service not known",
    "urllib3.exceptions.ConnectTimeoutError: Connection timed out (TimeoutSauce)",
    "GET https://runtime.example/api/contents/x?colab-runtime-proxy-token=DUMMY_PROXY_TOKEN",
  ].join("\n");
  const plainWsl = "DNS gagal di WSL, periksa koneksi atau jalankan ulang.";
  const classified = classifyCliError(traceback, 1);
  assert.strictEqual(classified.code, "DNS_RESOLUTION_FAILED");
  assert.strictEqual(classified.message, plainWsl);
  assert.ok(classified.detail.includes("NameResolutionError"));
  assert.ok(!classified.detail.includes("DUMMY_PROXY_TOKEN"));
  assert.strictEqual(classifyColabError(traceback).code, "DNS_RESOLUTION_FAILED");
  assert.notStrictEqual(
    classifyColabError("failed to resolve dependency tree").code,
    "DNS_RESOLUTION_FAILED",
  );
  assert.strictEqual(isTransientColabError(classified, { retryTimeout: false }), true);
  assert.strictEqual(
    sanitizeColabErrorMessage(traceback, { backend: "cli-wsl", source: "colab" }),
    plainWsl,
    "legacy traceback checkpoint sanitizes to the plain sentence",
  );

  function buildClient(handler) {
    const calls = [];
    const client = createColabCliClient({
      sleepFn: async () => {},
      retryBackoffMs: 1,
      killTimeoutMs: 30,
      spawn: (_exe, args) => {
        const cmd = args[3] || args.join(" ");
        calls.push(cmd);
        const proc = new EventEmitter();
        proc.stdin = { write: () => {}, end: () => {} };
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {};
        const action = handler(cmd) || {};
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
    return { client, count: (n) => calls.filter((c) => c.includes(n)).length };
  }

  // Install retries DNS to success, exhausts bounded, never retries a
  // true timeout or a permanent error.
  let installSeen = 0;
  const flaky = buildClient((cmd) => {
    if (!cmd.includes("colab 'install'")) return { code: 0 };
    installSeen += 1;
    return installSeen <= 2 ? { code: 1, stderr: traceback } : { code: 0 };
  });
  await flaky.client.install("side-job-dns");
  assert.strictEqual(installSeen, 3);
  const dead = buildClient((cmd) =>
    cmd.includes("colab 'install'") ? { code: 1, stderr: traceback } : { code: 0 },
  );
  await assert.rejects(
    () => dead.client.install("side-job-dns"),
    (err) => err.code === "DNS_RESOLUTION_FAILED" && err.message === plainWsl,
  );
  assert.strictEqual(dead.count("colab 'install'"), 3);
  const hung = buildClient((cmd) =>
    cmd.includes("colab 'install'") ? { hang: true } : { code: 0 },
  );
  await assert.rejects(
    () => hung.client.install("side-job-dns", undefined, { timeoutMs: 30 }),
    (err) => err.code === "DEADLINE_EXCEEDED",
  );
  assert.strictEqual(hung.count("colab 'install'"), 1);
  // Version-check DNS is unknown, not "not installed".
  const ver = buildClient(() => ({ code: 1, stderr: traceback }));
  const verResult = await ver.client.checkCliVersion();
  assert.strictEqual(verResult.installed, null);
  assert.strictEqual(verResult.code, "DNS_RESOLUTION_FAILED");
  assert.strictEqual(ver.count("colab 'version'"), 3);
  // Non-idempotent newSession never blind-retries.
  const nonIdem = buildClient(() => ({ code: 1, stderr: traceback }));
  await assert.rejects(
    () => nonIdem.client.newSession("side-job-dns"),
    (err) => err.code === "DNS_RESOLUTION_FAILED",
  );
  assert.strictEqual(nonIdem.count("colab 'new'"), 1);

  // Install failure aborts the overlapped upload promptly; the
  // install error wins and the surface is one plain sentence.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-dns-abort-"));
  try {
    const vodPath = path.join(tmpDir, "slice.mp4");
    fs.writeFileSync(vodPath, Buffer.from("mp4"));
    const events = [];
    const logLines = [];
    let uploadChildKilled = false;
    let killVerify = null;
    const runner = createColabCliRunner({
      cli: {
        checkWslAvailable: async () => ({ available: true }),
        checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
        sessions: async () => ({ stdout: "side-other\n" }),
        newSession: async () => {},
        uploadChunked: async (_s, _local, _remote, optsArg) => {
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
          await new Promise((r) => setTimeout(r, 20));
          throw classifyCliError(traceback, 1);
        },
        killSessionProcesses: async (_sessionName, optsArg) => {
          killVerify = optsArg && optsArg.verify;
          return { attempted: true, killed: true };
        },
        download: async () => {},
        stop: async () => {},
      },
      paths: { ANALYSIS_CACHE_DIR: tmpDir, REPO_ROOT: path.resolve(__dirname, "../..") },
      sendToRenderer: (_ch, msg) => events.push(msg),
      log: {
        info: (msg, data) => logLines.push({ msg, data }),
        warn: (msg, data) => logLines.push({ msg, data }),
        error: (msg, data) => logLines.push({ msg, data }),
      },
      sleepFn: async () => {},
      pollIntervalMs: 1,
    });
    const started = Date.now();
    const { jobId } = await runner.startColabJob({
      vodId: "vod_dns_abort",
      vodPath,
      durationSec: 120,
    });
    let errEvent = null;
    for (let i = 0; i < 200 && !errEvent; i++) {
      errEvent = events.find((e) => e.event === "error") || null;
      if (!errEvent) await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(errEvent, "job failed");
    assert.ok(Date.now() - started < 2000, "did not wait for the full upload");
    assert.strictEqual(uploadChildKilled, true);
    assert.strictEqual(killVerify, false);
    assert.strictEqual(errEvent.data.errorCode, "DNS_RESOLUTION_FAILED");
    assert.strictEqual(errEvent.data.error, plainWsl);
    assert.strictEqual(errEvent.data.fallbackHint, "");
    const checkpoint = JSON.parse(
      fs.readFileSync(path.join(tmpDir, jobId, "checkpoint.json"), "utf8"),
    );
    assert.strictEqual(checkpoint.error_message, plainWsl);
    const failLog = logLines.find((l) => l.msg === "colab_cli_job_failed");
    assert.ok(failLog.data.detail.includes("NameResolutionError"));
    assert.ok(!JSON.stringify({ checkpoint, events, logLines }).includes("DUMMY_PROXY_TOKEN"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("integration: crop guides default off, word sync and null candidate fields are honest", () => {
  const CropGuide916 = loadJsxComponentForTest(
    "../../src/app/components/review/CropGuide916.jsx",
  );
  const card = {
    id: "sub-sync",
    start_sec: 10,
    end_sec: 12,
    text: "bang tunggu dulu",
    source: "ai",
    words: [
      { word: "bang", start_sec: 10, end_sec: 10.2 },
      { word: "tunggu", start_sec: 10.25, end_sec: 10.55 },
      { word: "dulu", start_sec: 10.6, end_sec: 10.9 },
    ],
  };
  const defaultHtml = renderToStaticMarkup(
    React.createElement(CropGuide916, {
      cropOffsetX: Number.NaN,
      showOverlay: true,
      activeSubtitleCard: card,
      activeWordIndex: 1,
    }),
  );
  assert.ok(!defaultHtml.includes("TOP MATTE"));
  assert.ok(!defaultHtml.includes("CENTER SHARP"));
  assert.ok(!defaultHtml.includes("NaN%"));
  assert.ok(defaultHtml.includes('data-testid="live-subtitle-active-word"'));
  assert.ok(defaultHtml.includes('data-active-word-index="1"'));
  assert.ok(defaultHtml.includes("bang tunggu dulu"));

  const guidedHtml = renderToStaticMarkup(
    React.createElement(CropGuide916, {
      cropOffsetX: null,
      showOverlay: true,
      showGuides: true,
      activeSubtitleCard: { ...card, text: "edited words here" },
      activeWordIndex: 1,
    }),
  );
  assert.ok(guidedHtml.includes("TOP MATTE"));
  assert.ok(guidedHtml.includes("CENTER SHARP"));
  assert.ok(!guidedHtml.includes('data-testid="live-subtitle-active-word"'));
  assert.ok(!guidedHtml.includes("NaN%"));

  const MasterPlayer = loadJsxComponentForTest(
    "../../src/app/components/review/MasterPlayer.jsx",
  );
  const playerHtml = renderToStaticMarkup(
    React.createElement(MasterPlayer, {
      src: "vod-media://vod/vod_test",
      trimStartSec: 0,
      trimEndSec: 15,
      cropOffsetX: 0.5,
      subtitleCards: [card],
    }),
  );
  assert.ok(!playerHtml.includes("TOP MATTE"));
  assert.ok(playerHtml.includes('aria-pressed="false"'));

  const CandidateQueue = loadJsxComponentForTest(
    "../../src/app/components/review/CandidateQueue.jsx",
  );
  const queueHtml = renderToStaticMarkup(
    React.createElement(CandidateQueue, {
      candidates: [
        null,
        {
          id: "cand-nulls",
          scenario: null,
          confidence: null,
          concordance: null,
          trim_start_sec: null,
          trim_end_sec: null,
          status: "PENDING",
          speech_segments: [{ text: "halo grup" }],
        },
      ],
      selectedCandidateId: "cand-nulls",
    }),
  );
  assert.ok(queueHtml.includes("UNKNOWN"));
  assert.ok(queueHtml.includes("N/A"));
  assert.ok(queueHtml.includes("--:--"));
  assert.ok(!queueHtml.includes("CONCORDANT"));
});


test("qwen_raw verification accepts real schema v2 attention fields, partial and complete (mxj2srbr regression)", () => {
  const { verifyArtifactObject } = require("../../electron/colab/cliRunner");
  const parsed = {
    kategori_utama: "grup",
    skor: { lucu: 1, grup: 8, romantis: 0, konfrontasi: 2, aksi: 0, kejar_kejaran: 0, polisi: 0 },
    layak_render: true,
    ringkasan_visual: "grup ngobrol",
    hud_verbatim: ["chat"],
    hud_events: ["HUD_CHAT_LOG"],
    proper_noun_corrections: [{ asli: "bastian", koreksi: "Bastian" }],
    momen_mulai_detik: 12,
    momen_selesai_detik: 42,
    attention_line: "kamu berani menantang aku sekarang",
    attention_start_detik: 12.5,
    limitations: ["catatan"],
  };
  const slice = (i) => ({
    slice_index: i,
    slice_start_sec: i * 150,
    slice_end_sec: i * 150 + 180,
    raw: JSON.stringify(parsed),
    parsed,
    hook_text: "Berani menantang?",
    frame_times_sec: [18, 54, 90, 126, 162],
    timings_sec: { qwen_generate_sec: 30, prompt_tokens: 4000 },
  });
  const base = {
    model: "Qwen/Qwen2.5-VL-7B-Instruct",
    quantization: "4-bit",
    raw: JSON.stringify(parsed),
    parsed,
    hook_text: "Berani menantang?",
    frame_times_sec: [18, 54, 90, 126, 162],
    duration_sec: 411.3,
    schema_version: 2,
    slice_sec: 180,
    slice_overlap_sec: 30,
    n_frames: 5,
    timings_sec: { pipeline_total_sec: 300 },
    model_timings: { whisper: null, qwen: null },
  };
  assert.deepStrictEqual(
    verifyArtifactObject("qwen_raw.json", { ...base, complete: true, slices: [slice(0), slice(1), slice(2)] }, "job_attention"),
    { ok: true },
    "complete file with attention fields verifies",
  );
  assert.deepStrictEqual(
    verifyArtifactObject("qwen_raw.json", { ...base, complete: false, slices: [slice(0)] }, "job_attention"),
    { ok: true },
    "partial file with attention fields verifies",
  );
  // Typed validation, not blanket allow-all.
  for (const bad of [
    { ...parsed, attention_line: 42 },
    { ...parsed, attention_line: "   " },
    { ...parsed, attention_start_detik: "12.5" },
    { ...parsed, attention_start_detik: -1 },
    { ...parsed, momen_mulai_detik: Number.NaN },
    { ...parsed, field_baru_tidak_dikenal: true },
    { ...parsed, hud_events: ["HUD_TIDAK_VALID"] },
  ]) {
    const result = verifyArtifactObject(
      "qwen_raw.json",
      { ...base, complete: true, parsed: bad, slices: [slice(0)] },
      "job_attention",
    );
    assert.strictEqual(result.ok, false, JSON.stringify(bad));
  }
  // Drift inside slices[].parsed is caught too, not only the mirror.
  const driftedSlice = slice(0);
  driftedSlice.parsed = { ...parsed, attention_start_detik: "nanti" };
  assert.strictEqual(
    verifyArtifactObject("qwen_raw.json", { ...base, complete: false, slices: [driftedSlice] }, "job_attention").ok,
    false,
  );
});

test("local recovery imports a recent FAILED job whose pipeline finished (mxj2srbr)", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-recover-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4"));
  const oldJobId = "job_vod_recover_mxj2srbr";
  const jobDir = path.join(tmpDir, oldJobId);
  const outputDir = path.join(jobDir, "colab_jobs", oldJobId, "output");
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, "checkpoint.json"),
    JSON.stringify({
      job_id: oldJobId,
      vod_id: "vod_recover",
      vod_path: vodPath,
      status: "FAILED",
      source: "colab",
      backend: "cli-wsl",
      created_at: new Date().toISOString(),
    }),
  );
  for (const fileName of ["candidates.json", "whisper.json", ".done", "progress.json"]) {
    writeValidColabArtifact(path.join(outputDir, fileName), fileName, tmpDir);
  }
  // candidates/.done carry the job id from the checkpoint dir scan;
  // rewrite them bound to the old job exactly as the pipeline wrote.
  for (const fileName of ["candidates.json", ".done"]) {
    const filePath = path.join(outputDir, fileName);
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    data.job_id = oldJobId;
    if (fileName === "candidates.json") {
      data.vod_id = oldJobId;
      data.candidates[0].candidate_id = `colab-${oldJobId}-001`;
    }
    fs.writeFileSync(filePath, JSON.stringify(data));
  }
  const events = [];
  const spawnCalls = [];
  let newSessions = 0;
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      sessions: async () => ({ stdout: "side-other\n" }),
      newSession: async () => { newSessions += 1; },
      upload: async () => {},
      uploadChunked: async () => {},
      install: async () => {},
      execCode: async () => ({}),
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
    spawn: (_exe, args) => {
      spawnCalls.push(path.basename(args[0]));
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  try {
    const started = await runner.startColabJob({
      vodId: "vod_recover",
      vodPath,
      durationSec: 411.3,
    });
    assert.strictEqual(started.ok, true);
    assert.strictEqual(started.jobId, oldJobId, "recovery reuses the finished job");
    assert.strictEqual(started.recovered, true);
    assert.strictEqual(newSessions, 0, "no Colab session provisioned for recovery");
    assert.deepStrictEqual(spawnCalls, [
      "merge_colab_candidates.py",
      "import_colab_transcript.py",
    ]);
    const checkpoint = JSON.parse(
      fs.readFileSync(path.join(jobDir, "checkpoint.json"), "utf8"),
    );
    assert.strictEqual(checkpoint.status, "COMPLETED");
    assert.ok(events.some((e) => e.event === "complete"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("local recovery matches re-imported source file under a new vodId (mxj5f6s3)", async () => {
  const { createColabCliRunner } = require("../../electron/colab/cliRunner");
  const { EventEmitter } = require("events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-colab-reimport-"));
  const vodPath = path.join(tmpDir, "slice.mp4");
  fs.writeFileSync(vodPath, Buffer.from("mp4-content"));
  const oldJobId = "job_vod_old_mxj2srbr";
  const jobDir = path.join(tmpDir, oldJobId);
  const outputDir = path.join(jobDir, "colab_jobs", oldJobId, "output");
  fs.mkdirSync(outputDir, { recursive: true });
  // Legacy checkpoint: previous vodId, no recorded file identity.
  fs.writeFileSync(
    path.join(jobDir, "checkpoint.json"),
    JSON.stringify({
      job_id: oldJobId,
      vod_id: "vod_old_import",
      vod_path: vodPath,
      status: "FAILED",
      source: "colab",
      backend: "cli-wsl",
      created_at: new Date().toISOString(),
    }),
  );
  for (const fileName of ["candidates.json", "whisper.json", ".done", "progress.json"]) {
    writeValidColabArtifact(path.join(outputDir, fileName), fileName, tmpDir);
  }
  for (const fileName of ["candidates.json", ".done"]) {
    const filePath = path.join(outputDir, fileName);
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    data.job_id = oldJobId;
    if (fileName === "candidates.json") {
      data.vod_id = oldJobId;
      data.total_duration_sec = 411.3;
      data.candidates[0].candidate_id = `colab-${oldJobId}-001`;
    }
    fs.writeFileSync(filePath, JSON.stringify(data));
  }
  let newSessions = 0;
  const logLines = [];
  const runner = createColabCliRunner({
    cli: {
      checkWslAvailable: async () => ({ available: true }),
      checkCliVersion: async () => ({ installed: true, version: "0.8.1" }),
      sessions: async () => ({ stdout: "" }),
      newSession: async () => { newSessions += 1; },
      upload: async () => {},
      uploadChunked: async () => {},
      install: async () => {},
      execCode: async () => ({}),
      download: async () => {},
      stop: async () => {},
    },
    paths: {
      ANALYSIS_CACHE_DIR: tmpDir,
      REPO_ROOT: path.resolve(__dirname, "../.."),
      VENV_INTEL_PYTHON: process.execPath,
    },
    sendToRenderer: () => {},
    log: {
      info: (event, fields) => logLines.push({ event, fields }),
      warn: () => {},
      error: () => {},
    },
    sleepFn: async () => {},
    pollIntervalMs: 1,
    spawn: (_exe, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      setImmediate(() => proc.emit("close", 0));
      return proc;
    },
  });
  try {
    // Re-import minted a new vodId for the same source file.
    const started = await runner.startColabJob({
      vodId: "vod_new_import",
      vodPath,
      durationSec: 411.3,
    });
    assert.strictEqual(started.recovered, true, "recovery matches by source path");
    assert.strictEqual(started.jobId, oldJobId);
    assert.strictEqual(newSessions, 0, "no fresh Colab session paid");
    const recovered = logLines.find(
      (l) => l.event === "colab_cli_local_recovery_completed",
    );
    assert.strictEqual(recovered.fields.matchedBy, "source_path");
    const checkpoint = JSON.parse(
      fs.readFileSync(path.join(jobDir, "checkpoint.json"), "utf8"),
    );
    assert.strictEqual(checkpoint.status, "COMPLETED");
    assert.strictEqual(checkpoint.vod_id, "vod_new_import");
    assert.strictEqual(
      checkpoint.vod_file_size,
      Buffer.from("mp4-content").length,
      "source identity recorded for future matches",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("integration: taxonomy checkpoint validation and metadata pass-through", () => {
  const { verifyArtifactObject } = require("../../electron/colab/cliRunner");
  const skor = {
    lucu: 1,
    grup: 7,
    romantis: 0,
    konfrontasi: 2,
    aksi: 0,
    kejar_kejaran: 0,
    polisi: 0,
  };
  for (const kategori of ["grup", "kejar_kejaran", "polisi"]) {
    const result = verifyArtifactObject(
      "qwen_raw.json",
      {
        model: "Qwen/Qwen2.5-VL-7B-Instruct",
        quantization: "4bit",
        raw: "{}",
        complete: false,
        duration_sec: 411.3,
        schema_version: 2,
        slices: [
          {
            slice_index: 0,
            slice_start_sec: 0,
            slice_end_sec: 180,
            raw: "{}",
            parsed: {
              kategori_utama: kategori,
              skor,
              layak_render: true,
              ringkasan_visual: "grup ngobrol",
              hud_verbatim: [],
              hud_events: [],
              proper_noun_corrections: [],
              momen_mulai_detik: 12,
              momen_selesai_detik: 42,
              attention_line: "kamu berani menantang aku sekarang",
              attention_start_detik: 12.5,
            },
            hook_text: "",
            frame_times_sec: [18, 54, 90, 126, 162],
            timings_sec: {},
          },
        ],
        parsed: {
          kategori_utama: kategori,
          skor,
          layak_render: true,
          ringkasan_visual: "grup ngobrol",
          hud_verbatim: [],
          hud_events: [],
          proper_noun_corrections: [],
          momen_mulai_detik: 12,
          momen_selesai_detik: 42,
          attention_line: "kamu berani menantang aku sekarang",
          attention_start_detik: 12.5,
        },
      },
      "job_taxonomy",
    );
    assert.deepStrictEqual(result, { ok: true }, kategori);
  }
  const rejected = verifyArtifactObject(
    "qwen_raw.json",
    {
      model: "Qwen/Qwen2.5-VL-7B-Instruct",
      quantization: "4bit",
      raw: "{}",
      parsed: {
        kategori_utama: "aneh",
        skor,
        layak_render: false,
        ringkasan_visual: "x",
        hud_verbatim: [],
        hud_events: [],
        proper_noun_corrections: [],
      },
    },
    "job_taxonomy",
  );
  assert.strictEqual(rejected.ok, false);

  const { synthesizeCandidates } = require("../../src/app/utils/candidateSynthesizer");
  const synthesized = synthesizeCandidates(null, null, null, null, {
    candidates: [
      {
        candidate_id: "cand-group",
        scenario: "GROUP_INTERACTION",
        confidence: null,
        concordance: null,
        ranking_score: 0.7,
        window_start_sec: 100,
        window_end_sec: 145,
        core_start_sec: 105,
        core_end_sec: 140,
        beat_times_sec: [112.5],
        emphasis_words: ["KABUR"],
        speech_segments: [],
      },
    ],
  });
  assert.strictEqual(synthesized[0].scenario, "GROUP_INTERACTION");
  assert.strictEqual(synthesized[0].concordance, null);
  assert.deepStrictEqual(synthesized[0].beat_times_sec, [112.5]);
  assert.deepStrictEqual(synthesized[0].emphasis_words, ["KABUR"]);

  const {
    cloneSubtitleCards,
    projectSubtitleCardsForHandoff,
  } = require("../../shared/subtitleUtils");
  const cards = [
    {
      id: "sub-meta",
      start_sec: 10,
      end_sec: 12,
      text: "ayo kabur",
      source: "ai",
      emphasis_words: ["KABUR"],
      words: [
        { word: "ayo", start_sec: 10, end_sec: 10.3 },
        { word: "kabur", start_sec: 10.4, end_sec: 10.9, emphasis: true },
      ],
    },
  ];
  assert.deepStrictEqual(cloneSubtitleCards(cards)[0].emphasis_words, ["KABUR"]);
  assert.strictEqual(cloneSubtitleCards(cards)[0].words[1].emphasis, true);
  const projected = projectSubtitleCardsForHandoff(cards, 10, 12, 60);
  assert.deepStrictEqual(projected[0].emphasis_words, ["KABUR"]);
});

test("Workstream 1: WYSIWYG 9:16 preview projects watermark (y=428) and subtitle (y=1562) inside viewport at 1280x720", () => {
  const layoutConfig = require(path.join(__dirname, "../../config/layout.json"));
  const typoConfig = require(path.join(__dirname, "../../config/typography.json"));
  const CropGuide916 = loadJsxComponentForTest("../../src/app/components/review/CropGuide916.jsx");
  const MasterPlayer = loadJsxComponentForTest("../../src/app/components/review/MasterPlayer.jsx");

  const cropHtml = renderToStaticMarkup(
    React.createElement(CropGuide916, {
      cropOffsetX: 0.25,
      showOverlay: true,
      showWatermark: true,
      activeSubtitleCard: { id: "sub-w1", start_sec: 1, end_sec: 3, text: "halo warga", source: "ai" },
    }),
  );
  // Stage top must be 0px (not -460*scale), so watermark y=428 and subtitle y=1562 stay inside 9:16 viewport
  assert.ok(cropHtml.includes("top:0px") || cropHtml.includes("top:0;"));
  assert.ok(!cropHtml.includes("top:-"));

  // Geometric projection check at 1280x720 CSS (upper zone ~360px -> viewport H=311px, W=174.9px)
  const viewportHeight = 311;
  const viewportWidth = viewportHeight * (9 / 16);
  const scale = viewportWidth / layoutConfig.canvas.width;
  const wmY = typoConfig.watermark.anchor_y * scale;
  const subY = typoConfig.subtitles.anchor_y * scale;
  assert.ok(wmY > 0 && wmY < viewportHeight, `Watermark Y=${wmY} must be inside [0, ${viewportHeight}]`);
  assert.ok(subY > 0 && subY < viewportHeight, `Subtitle Y=${subY} must be inside [0, ${viewportHeight}]`);

  // MasterPlayer renders 9:16 composition viewport when Komposisi mode is active
  const prevSess = global.sessionStorage;
  global.sessionStorage = { getItem: (k) => (k === "side_preview_mode_v2" ? "composition" : null), setItem: () => {} };
  try {
    const playerHtml = renderToStaticMarkup(
      React.createElement(MasterPlayer, {
        src: "file:///tmp/test.mp4",
        cropOffsetX: 0.25,
        subtitleCards: [{ id: "sub-w1", start_sec: 1, end_sec: 3, text: "halo warga", source: "ai" }],
      }),
    );
    assert.ok(playerHtml.includes("aspect-ratio:9 / 16"));
    assert.ok(playerHtml.includes('data-testid="preview-sharp-band"'));
    assert.ok(playerHtml.includes("object-position:25% 50%"));
  } finally {
    global.sessionStorage = prevSess;
  }
});

test("Workstream 2: context lead-in, summary, secondary signal, and KONTEKS preview/timeline rendering", () => {
  const { synthesizeCandidates } = require("../../src/app/utils/candidateSynthesizer");
  const CandidateQueue = loadJsxComponentForTest("../../src/app/components/review/CandidateQueue.jsx");
  const TrimTimeline = loadJsxComponentForTest("../../src/app/components/review/TrimTimeline.jsx");
  const EvidenceInspector = loadJsxComponentForTest("../../src/app/components/review/EvidenceInspector.jsx");
  const CropGuide916 = loadJsxComponentForTest("../../src/app/components/review/CropGuide916.jsx");

  const synthesized = synthesizeCandidates(
    null,
    null,
    null,
    { candidates: { "ctx-cand-1": { context_summary: 'Konteks: "Bonar tanya sewa (edited)"' } } },
    {
      candidates: [
        {
          candidate_id: "ctx-cand-1",
          window_start_sec: 40,
          window_end_sec: 65,
          core_start_sec: 50,
          core_end_sec: 65,
          suggested_trim_in_sec: 40,
          suggested_trim_out_sec: 65,
          context_start_sec: 40,
          context_end_sec: 50,
          context_missing: false,
          context_summary: 'Konteks: "Bonar tanya uang sewa"',
          secondary_signals: ["tawa terdeteksi"],
          scenario: "CONFRONTATION",
          ranking_score: 0.85,
          speech_segments: [{ start_sec: 40, end_sec: 65, text: "bonar tanya uang sewa" }],
        },
      ],
    },
  );
  assert.strictEqual(synthesized.length, 1);
  assert.strictEqual(synthesized[0].trim_start_sec, 40);
  assert.strictEqual(synthesized[0].context_start_sec, 40);
  assert.strictEqual(synthesized[0].context_end_sec, 50);
  assert.strictEqual(synthesized[0].context_summary, 'Konteks: "Bonar tanya sewa (edited)"');
  assert.deepStrictEqual(synthesized[0].secondary_signals, ["tawa terdeteksi"]);

  const queueHtml = renderToStaticMarkup(
    React.createElement(CandidateQueue, {
      candidates: synthesized,
      selectedCandidateId: "ctx-cand-1",
      onSelectCandidate: () => {},
      onStatusChange: () => {},
    }),
  );
  assert.ok(queueHtml.includes('data-testid="candidate-context-summary"'));
  assert.ok(queueHtml.includes("KONTEKS:"));
  assert.ok(queueHtml.includes("tawa terdeteksi"));

  const timelineHtml = renderToStaticMarkup(
    React.createElement(TrimTimeline, {
      currentSec: 44,
      totalDurationSec: 100,
      originalStartSec: 40,
      originalEndSec: 65,
      trimStartSec: 40,
      trimEndSec: 65,
      coreStartSec: 50,
      contextMissing: false,
      onTrimChange: () => {},
      onSeek: () => {},
    }),
  );
  assert.ok(timelineHtml.includes('data-testid="timeline-context-segment"'));
  assert.ok(timelineHtml.includes("KONTEKS"));

  const cropCtxHtml = renderToStaticMarkup(
    React.createElement(CropGuide916, {
      cropOffsetX: 0.5,
      showOverlay: true,
      isContextSegment: true,
    }),
  );
  assert.ok(cropCtxHtml.includes('data-testid="preview-context-badge"'));

  const inspHtml = renderToStaticMarkup(
    React.createElement(EvidenceInspector, {
      candidate: synthesized[0],
      activeTab: "NOTES",
    }),
  );
  assert.ok(inspHtml.includes('data-testid="context-summary-input"'));
  assert.ok(inspHtml.includes("tawa terdeteksi"));
});

test("Workstream 3: editedTimeline SSOT (HOOK + KONTEKS + CORE + dead-air trim), monotonic retimed subtitles, and UI rendering", () => {
  const {
    buildEditedTimeline,
    editedTimeToSourceTime,
    sourceTimeToEditedTime,
  } = require("../../shared/editedTimeline");
  const TrimTimeline = loadJsxComponentForTest("../../src/app/components/review/TrimTimeline.jsx");
  const CropGuide916 = loadJsxComponentForTest("../../src/app/components/review/CropGuide916.jsx");
  const MasterPlayer = loadJsxComponentForTest("../../src/app/components/review/MasterPlayer.jsx");

  // Source [40..65] (25s raw): gap between word1 end 44.0 and word2 start 49.0 is 5.0s (> 1.2s dead air)
  const cards = [
    {
      id: "c-ctx",
      start_sec: 40.5,
      end_sec: 44.0,
      text: "bonar datang",
      words: [
        { word: "bonar", start_sec: 40.5, end_sec: 42.0 },
        { word: "datang", start_sec: 42.1, end_sec: 44.0 },
      ],
    },
    {
      id: "c-core",
      start_sec: 49.0,
      end_sec: 64.5,
      text: "bayar sekarang",
      words: [
        { word: "bayar", start_sec: 49.0, end_sec: 55.0 },
        { word: "sekarang", start_sec: 55.1, end_sec: 64.5 },
      ],
    },
  ];

  const tl = buildEditedTimeline({
    trimStartSec: 40,
    trimEndSec: 65,
    coreStartSec: 49,
    contextMissing: false,
    hookText: "KENAPA MARAH?",
    subtitleCards: cards,
  });

  // 1.5s HOOK + 2 non-contiguous source segments (dead air 44.2..48.8 trimmed out, 0.2s padding preserved)
  assert.strictEqual(tl.hookDurationSec, 1.5);
  assert.strictEqual(tl.isNonContiguous, true);
  assert.strictEqual(tl.render_segments.length, 2);
  assert.strictEqual(tl.render_segments[0].start_sec, 40);
  assert.strictEqual(tl.render_segments[0].end_sec, 44.2);
  assert.strictEqual(tl.render_segments[1].start_sec, 48.8);
  assert.strictEqual(tl.render_segments[1].end_sec, 65);
  assert.ok(tl.trimmedDeadAirSec > 4.0);

  // Edited duration = 1.5 + 4.2 + 16.2 = 21.9s (zero A/V seam drift)
  assert.strictEqual(tl.totalEditedSec, 21.9);

  // Subtitle cards shifted past 1.5s hook and monotonic
  assert.strictEqual(tl.editedSubtitleCards.length, 2);
  assert.ok(tl.editedSubtitleCards[0].start_sec >= 1.5);
  assert.ok(tl.editedSubtitleCards[1].start_sec > tl.editedSubtitleCards[0].end_sec);

  // Round-trip mapping across HOOK / KONTEKS / CORE
  assert.strictEqual(editedTimeToSourceTime(tl, 0.5).isHook, true);
  assert.strictEqual(editedTimeToSourceTime(tl, 2.0).isContext, true);
  assert.strictEqual(editedTimeToSourceTime(tl, 10.0).isContext, false);
  assert.strictEqual(sourceTimeToEditedTime(tl, 40.5), 2.0);

  // UI: TrimTimeline shows HOOK / KONTEKS / CORE segments and edited readout
  const tlHtml = renderToStaticMarkup(
    React.createElement(TrimTimeline, {
      currentSec: 42,
      totalDurationSec: 100,
      originalStartSec: 40,
      originalEndSec: 65,
      trimStartSec: 40,
      trimEndSec: 65,
      coreStartSec: 49,
      contextMissing: false,
      editedTimeline: tl,
      editedTimeSec: 2.0,
      onTrimChange: () => {},
      onSeek: () => {},
    }),
  );
  assert.ok(tlHtml.includes('data-testid="edited-timeline-track"'));
  assert.ok(tlHtml.includes('data-testid="timeline-hook-segment"'));
  assert.ok(tlHtml.includes('data-testid="timeline-context-segment"'));
  assert.ok(tlHtml.includes('data-testid="timeline-core-segment"'));
  assert.ok(tlHtml.includes('data-testid="edited-time-readout"'));

  // UI: CropGuide916 renders HOOK overlay and suppresses subtitles during hook beat
  const hookCropHtml = renderToStaticMarkup(
    React.createElement(CropGuide916, {
      cropOffsetX: 0.5,
      showOverlay: true,
      isHookSegment: true,
      hookText: "KENAPA MARAH?",
      activeSubtitleCard: tl.editedSubtitleCards[0],
    }),
  );
  assert.ok(hookCropHtml.includes('data-testid="preview-hook-overlay"'));
  assert.ok(!hookCropHtml.includes('data-testid="live-subtitle-overlay"'));

  // UI: MasterPlayer shows honest bumbu preview status
  const mpHtml = renderToStaticMarkup(
    React.createElement(MasterPlayer, {
      src: "file:///tmp/test.mp4",
      editedTimeline: tl,
    }),
  );
  assert.ok(mpHtml.includes('data-testid="bumbu-preview-note"'));
});

test("Workstream 4: Komposisi solid matte bands (no CSS blur), Komposisi/Footage mode toggle, and source_width_ratio crop box", () => {
  const layoutConfig = require(path.join(__dirname, "../../config/layout.json"));
  const CropGuide916 = loadJsxComponentForTest("../../src/app/components/review/CropGuide916.jsx");
  const MasterPlayer = loadJsxComponentForTest("../../src/app/components/review/MasterPlayer.jsx");

  // 1. Default Footage mode renders large 16:9 viewport without blur bg video + toggle buttons
  const prevStorage = global.sessionStorage;
  const store = {};
  global.sessionStorage = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
  };
  try {
    const footHtml = renderToStaticMarkup(
      React.createElement(MasterPlayer, {
        src: "file:///tmp/test.mp4",
        cropOffsetX: 0.5,
      }),
    );
    assert.ok(footHtml.includes('data-testid="preview-viewport-footage"'));
    assert.ok(footHtml.includes("aspect-ratio:16 / 9"));
    assert.ok(!footHtml.includes('data-testid="preview-blur-video"'));
    assert.ok(footHtml.includes('data-testid="preview-mode-toggle"'));
    assert.ok(footHtml.includes("Komposisi"));
    assert.ok(footHtml.includes("Footage"));

    // 2. Komposisi mode persisted renders solid matte bands, no CSS blur video
    store.side_preview_mode_v2 = "composition";
    const compHtml = renderToStaticMarkup(
      React.createElement(MasterPlayer, {
        src: "file:///tmp/test.mp4",
        cropOffsetX: 0.5,
      }),
    );
    assert.ok(compHtml.includes('data-testid="preview-viewport-916"'));
    assert.ok(!compHtml.includes('data-testid="preview-blur-video"'));
    assert.ok(compHtml.includes('data-testid="preview-matte-top"'));
    assert.ok(compHtml.includes('data-testid="preview-matte-bottom"'));
    assert.ok(!compHtml.includes("blur("));
  } finally {
    global.sessionStorage = prevStorage;
  }

  // 3. CropGuide916 in footage mode uses exact source_width_ratio (60.75%) and clamps subtitle inside crop box
  const sharp = layoutConfig.bands.center_sharp;
  const ratio = sharp.source_width_ratio || (sharp.width / sharp.height) / (16 / 9);
  const ratioPct = (ratio * 100).toFixed(2);
  const cgFootHtml = renderToStaticMarkup(
    React.createElement(CropGuide916, {
      cropOffsetX: 0.5,
      showOverlay: true,
      previewMode: "footage",
      activeSubtitleCard: { id: "s1", start_sec: 1, end_sec: 3, text: "halo", source: "ai" },
    }),
  );
  assert.ok(cgFootHtml.includes(`width:${ratioPct}`));
  assert.ok(cgFootHtml.includes('data-preview-mode="footage"'));
  assert.ok(cgFootHtml.includes('data-testid="live-subtitle-overlay"'));
});

test("Workstream 7: no CSS blur, timeline dock scrolls, no gimmick lanes, SFX toggle", () => {
  const fs = require("fs");
  const mp = fs.readFileSync(path.join(__dirname, "../../src/app/components/review/MasterPlayer.jsx"), "utf8");
  const cg = fs.readFileSync(path.join(__dirname, "../../src/app/components/review/CropGuide916.jsx"), "utf8");
  const ws = fs.readFileSync(path.join(__dirname, "../../src/app/views/HighlightReviewWorkspace.jsx"), "utf8");
  assert.ok(!mp.includes("blur("), "MasterPlayer must not use CSS blur");
  assert.ok(!cg.includes("backdropFilter"), "crop shade must be clean, no backdrop blur");
  assert.ok(ws.includes('overflowY: "auto"'), "timeline dock must scroll vertically");
  assert.ok(!ws.includes('height: dockHeight, overflow: "hidden"'), "explicit dock height must not cut off content");
  const TrimTimeline = loadJsxComponentForTest("../../src/app/components/review/TrimTimeline.jsx");
  const tlHtml = renderToStaticMarkup(React.createElement(TrimTimeline, {
    currentSec: 15, totalDurationSec: 100, originalStartSec: 10, originalEndSec: 40,
    trimStartSec: 10, trimEndSec: 40, onTrimChange: () => {}, onSeek: () => {}, onResetTrim: () => {},
  }));
  assert.ok(!tlHtml.includes(">V1<") && !tlHtml.includes(">A1<") && !tlHtml.includes(">BGM<"), "gimmick lanes removed");
  const typo = require(path.join(__dirname, "../../config/typography.json"));
  assert.strictEqual(typo.subtitles.font_size_px, 54, "PRD subtitle font size 54px");
  assert.strictEqual(typo.subtitles.anchor_y, 1562);
});

test("Workstream 5: interactive segment split/delete, subtitle track, zoom, and live subtitle style parity", () => {
  const {
    buildEditedTimeline,
    splitRenderSegmentAt,
    deleteRenderSegmentAt,
  } = require("../../shared/editedTimeline");
  const TrimTimeline = loadJsxComponentForTest("../../src/app/components/review/TrimTimeline.jsx");
  const EvidenceInspector = loadJsxComponentForTest("../../src/app/components/review/EvidenceInspector.jsx");
  const CropGuide916 = loadJsxComponentForTest("../../src/app/components/review/CropGuide916.jsx");

  const baseTl = buildEditedTimeline({
    trimStartSec: 10,
    trimEndSec: 40,
    coreStartSec: 20,
    contextMissing: false,
    hookText: "KENAPA?",
    subtitleCards: [{ id: "sub-1", start_sec: 10, end_sec: 40, text: "halo warga" }],
  });
  const splitSegs = splitRenderSegmentAt(baseTl, 16.5);
  assert.strictEqual(splitSegs.length, 2);
  assert.strictEqual(splitSegs[0].end_sec, 25);
  assert.strictEqual(splitSegs[1].start_sec, 25);

  const afterDel = deleteRenderSegmentAt(splitSegs, 0);
  assert.strictEqual(afterDel.length, 1);
  assert.strictEqual(afterDel[0].start_sec, 25);
  assert.strictEqual(deleteRenderSegmentAt(afterDel, 0), null);

  const tlAfterEdit = buildEditedTimeline({
    trimStartSec: 10,
    trimEndSec: 40,
    coreStartSec: 20,
    contextMissing: false,
    hookText: "KENAPA?",
    subtitleCards: [{ id: "sub-1", start_sec: 26, end_sec: 30, text: "inti" }],
    customRenderSegments: afterDel,
  });
  assert.strictEqual(tlAfterEdit.totalEditedSec, 16.5);

  const tlHtml = renderToStaticMarkup(
    React.createElement(TrimTimeline, {
      currentSec: 26,
      totalDurationSec: 100,
      originalStartSec: 10,
      originalEndSec: 40,
      trimStartSec: 10,
      trimEndSec: 40,
      editedTimeline: tlAfterEdit,
      editedTimeSec: 2.5,
      onTrimChange: () => {},
      onSeek: () => {},
      onSplitSegment: () => {},
      onDeleteSegment: () => {},
      onRetimeSubtitleCard: () => {},
    }),
  );
  assert.ok(tlHtml.includes('data-testid="timeline-subtitle-track"'));
  assert.ok(tlHtml.includes('data-testid="timeline-subtitle-block"'));
  assert.ok(tlHtml.includes('data-testid="timeline-split-btn"'));
  assert.ok(tlHtml.includes('data-testid="timeline-delete-seg-btn"'));
  assert.ok(tlHtml.includes('data-testid="timeline-zoom-in"'));

  const style = { fontSizePx: 64, textColor: "#FACC15", anchorY: 1480 };
  const inspHtml = renderToStaticMarkup(
    React.createElement(EvidenceInspector, {
      candidate: { id: "c1", subtitle_cards: [], speech_segments: [], subtitle_style: style },
      activeTab: "SUBTITLES",
      onUpdateSubtitleStyle: () => {},
    }),
  );
  assert.ok(inspHtml.includes('data-testid="subtitle-style-controls"'));

  const styledCropHtml = renderToStaticMarkup(
    React.createElement(CropGuide916, {
      cropOffsetX: 0.5,
      showOverlay: true,
      previewMode: "composition",
      subtitleStyle: style,
      activeSubtitleCard: { id: "s1", start_sec: 1, end_sec: 3, text: "halo", source: "ai" },
    }),
  );
  assert.ok(styledCropHtml.includes("font-size:64px"));
  assert.ok(styledCropHtml.includes("top:1480px"));
  assert.ok(styledCropHtml.includes("#FACC15"));
});

test("Workstream 6: layout overflow fix, HOOK label, waveform honesty, summary dedupe, and unspoken-word treatment", () => {
  const MasterPlayer = loadJsxComponentForTest("../../src/app/components/review/MasterPlayer.jsx");
  const TrimTimeline = loadJsxComponentForTest("../../src/app/components/review/TrimTimeline.jsx");
  const CandidateQueue = loadJsxComponentForTest("../../src/app/components/review/CandidateQueue.jsx");
  const CropGuide916 = loadJsxComponentForTest("../../src/app/components/review/CropGuide916.jsx");
  const EvidenceInspector = loadJsxComponentForTest("../../src/app/components/review/EvidenceInspector.jsx");
  const { buildEditedTimeline } = require("../../shared/editedTimeline");

  // 1. MasterPlayer wraps stage in flex:1 container and keeps controlsBar flex-wrap without hiding toggle
  const mpHtml = renderToStaticMarkup(
    React.createElement(MasterPlayer, { src: "file:///tmp/test.mp4" }),
  );
  assert.ok(mpHtml.includes('data-testid="master-player-stage"'));
  assert.ok(mpHtml.includes("flex-wrap:wrap"));
  assert.ok(!mpHtml.includes(".mp-rate-group"));

  // 2. TrimTimeline renders full HOOK 1.5s label (minWidth >= 64) and explicit illustrative waveform text
  const tl = buildEditedTimeline({
    trimStartSec: 10,
    trimEndSec: 40,
    hookText: "KENAPA?",
    subtitleCards: [{ id: "s1", start_sec: 10, end_sec: 40, text: "halo" }],
  });
  const tlHtml = renderToStaticMarkup(
    React.createElement(TrimTimeline, {
      currentSec: 12,
      totalDurationSec: 100,
      originalStartSec: 10,
      originalEndSec: 40,
      trimStartSec: 10,
      trimEndSec: 40,
      editedTimeline: tl,
      onTrimChange: () => {},
      onSeek: () => {},
    }),
  );
  assert.ok(tlHtml.includes("HOOK 1.5s"));
  assert.ok(tlHtml.includes('data-testid="waveform-illustrative-label"'));

  // 3. CandidateQueue does not duplicate speechText when context_summary is present
  const qHtml = renderToStaticMarkup(
    React.createElement(CandidateQueue, {
      candidates: [
        {
          id: "c1",
          scenario: "CONFRONTATION",
          trim_start_sec: 10,
          trim_end_sec: 30,
          context_summary: 'Konteks: "Bonar tanya sewa"',
          speech_segments: [{ start_sec: 10, end_sec: 20, text: "UNIQUE_SPEECH_DUPE_CHECK" }],
          status: "PENDING",
        },
      ],
      selectedCandidateId: "c1",
      onSelectCandidate: () => {},
      onStatusChange: () => {},
    }),
  );
  assert.ok(qHtml.includes("KONTEKS: &quot;Bonar tanya sewa&quot;") || qHtml.includes('KONTEKS: "Bonar tanya sewa"'));
  assert.ok(!qHtml.includes("UNIQUE_SPEECH_DUPE_CHECK"));

  // 4. Unspoken word treatment: dimmed (0.75), reveal (0), off (1)
  const wordCard = {
    id: "w1",
    start_sec: 1,
    end_sec: 4,
    text: "satu dua tiga",
    words: [
      { word: "satu", start_sec: 1, end_sec: 2 },
      { word: "dua", start_sec: 2, end_sec: 3 },
      { word: "tiga", start_sec: 3, end_sec: 4 },
    ],
  };
  const dimHtml = renderToStaticMarkup(
    React.createElement(CropGuide916, {
      showOverlay: true,
      activeSubtitleCard: wordCard,
      activeWordIndex: 0,
      subtitleStyle: { unspokenMode: "dimmed" },
    }),
  );
  assert.ok(dimHtml.includes('data-word-state="dimmed"'));
  assert.ok(dimHtml.includes("opacity:0.75"));

  const revHtml = renderToStaticMarkup(
    React.createElement(CropGuide916, {
      showOverlay: true,
      activeSubtitleCard: wordCard,
      activeWordIndex: 0,
      subtitleStyle: { unspokenMode: "reveal" },
    }),
  );
  assert.ok(revHtml.includes('data-word-state="reveal"'));
  assert.ok(revHtml.includes("opacity:0"));

  const inspHtml = renderToStaticMarkup(
    React.createElement(EvidenceInspector, {
      candidate: { id: "c1", subtitle_cards: [], speech_segments: [] },
      activeTab: "SUBTITLES",
      onUpdateSubtitleStyle: () => {},
    }),
  );
  assert.ok(inspHtml.includes('data-testid="unspoken-word-select"'));
});

test("Hotfix: HighlightReviewWorkspace renders non-blank and ReviewErrorBoundary catches render errors", () => {
  const { MemoryRouter } = require("react-router-dom");
  const HighlightReviewWorkspace = loadJsxComponentForTest(
    "../../src/app/views/HighlightReviewWorkspace.jsx",
  );
  const ReviewErrorBoundary = loadJsxComponentForTest(
    "../../src/app/components/ReviewErrorBoundary.jsx",
  );

  // 1. Mounting HighlightReviewWorkspace must not throw TDZ ReferenceError (e.g. handleSeek)
  const wsHtml = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/review?vodId=v1&jobId=j1"] },
      React.createElement(
        ReviewErrorBoundary,
        null,
        React.createElement(HighlightReviewWorkspace, null),
      ),
    ),
  );
  assert.ok(wsHtml.length > 0, "Workspace must render non-blank HTML");
  assert.ok(
    wsHtml.includes("Highlight Review Workspace") || wsHtml.includes("No Highlight Candidates"),
    "Workspace must render review shell instead of blank screen",
  );
  assert.ok(!wsHtml.includes('data-testid="review-error-boundary"'));

  // 2. Error boundary catches the exact crash case and renders a recoverable fallback
  const derived = ReviewErrorBoundary.getDerivedStateFromError(
    new ReferenceError("Cannot access 'handleSeek' before initialization"),
  );
  assert.ok(derived.error instanceof ReferenceError);
  const fallbackEl = ReviewErrorBoundary.prototype.render.call({
    state: derived,
    props: { children: null },
    setState: () => {},
  });
  const fallbackHtml = renderToStaticMarkup(fallbackEl);
  assert.ok(fallbackHtml.includes('data-testid="review-error-boundary"'));
  assert.ok(fallbackHtml.includes("Highlight Review failed to render"));
  assert.ok(fallbackHtml.includes("Cannot access &#x27;handleSeek&#x27; before initialization") || fallbackHtml.includes("Cannot access 'handleSeek' before initialization"));
  assert.ok(fallbackHtml.includes('data-testid="review-error-retry"'));
});

// ---- Style Referensi page (moved out of Highlight Review) ----

test("style-reference: page mounts at its route with import, Omni analysis, preset list, identity lock", () => {
  const { MemoryRouter, Routes, Route } = require("react-router-dom");
  const StyleReference = loadJsxComponentForTest(
    "../../src/app/views/StyleReference.jsx",
  );
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/style-reference"] },
      React.createElement(
        Routes,
        null,
        React.createElement(Route, {
          path: "/style-reference",
          element: React.createElement(StyleReference),
        }),
      ),
    ),
  );
  assert.ok(html.includes("Style Referensi"));
  assert.ok(html.includes("Import video referensi"));
  assert.ok(html.includes("Analisis di Colab (Omni)"));
  assert.ok(html.includes("Funny (kuclip style)")); // built-in preset listed
  assert.ok(html.includes("Identity Lock"));
  assert.ok(html.includes("[ SIDE ]")); // identity lock note
  assert.ok(html.includes('href="/review"')); // link back to Highlight Review
  // 1280x720 no-stacking layout: fixed two-column grid, page clips overflow
  assert.ok(html.includes("grid-template-columns:360px minmax(0, 1fr)"));
  assert.ok(html.includes("overflow:hidden"));
});

test("style-reference: sidebar links to the page and App registers the route", () => {
  const { MemoryRouter } = require("react-router-dom");
  const Sidebar = loadJsxComponentForTest("../../src/app/components/Sidebar.jsx");
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/style-reference"] },
      React.createElement(Sidebar),
    ),
  );
  assert.ok(html.includes('href="/style-reference"'));
  assert.ok(html.includes("Style Referensi"));
  const appSrc = fs.readFileSync(
    path.join(__dirname, "../../src/app/App.jsx"), "utf8",
  );
  assert.ok(appSrc.includes('path="/style-reference"'));
  assert.ok(appSrc.includes("StyleReference"));
});

test("style-reference: Highlight Review keeps only the compact picker bar", () => {
  const { MemoryRouter } = require("react-router-dom");
  const ReferencePresetPanel = loadJsxComponentForTest(
    "../../src/app/components/review/ReferencePresetPanel.jsx",
  );
  const { BUILTIN_FUNNY_PRESET } = require(
    path.join(__dirname, "../../shared/referencePreset"),
  );
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/review"] },
      React.createElement(ReferencePresetPanel, {
        candidate: {
          id: "cand-1",
          reference_preset: BUILTIN_FUNNY_PRESET,
          reference_toggles: { flash: false },
        },
        onChange: () => {},
      }),
    ),
  );
  assert.ok(html.includes("Pilih preset style referensi"));
  assert.ok(html.includes("Funny (kuclip style)"));
  assert.ok(html.includes("Elemen (")); // toggles popover summary
  assert.ok(html.includes('href="/style-reference"')); // manage link
  assert.ok(html.includes("height:36px")); // fixed-height bar, no stacking
  // Heavy workflow moved out: no import / analysis controls in Review
  assert.ok(!html.includes("Import video referensi"));
  assert.ok(!html.includes("Analisis di Colab"));
  // No candidate, no bar (player keeps the full column)
  const empty = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/review"] },
      React.createElement(ReferencePresetPanel, {
        candidate: null,
        onChange: () => {},
      }),
    ),
  );
  assert.strictEqual(empty, "");
});

// ---- Drive setup and archive service (Phase A+B) -----------------------

test("Drive oauth: invalid Client ID is rejected fail closed", () => {
  const { createColabOAuthManager, ColabAuthError } = require("../../electron/colab/oauth");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-drive-clientid-"));
  const fakeSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value, "utf8"),
    decryptString: (buf) => buf.toString("utf8"),
  };
  try {
    const oauth = createColabOAuthManager({ userDataDir: tmpDir, safeStorage: fakeSafeStorage });
    for (const bad of ["client-123", "x@example.com", "a.apps.googleusercontent.com.evil.test", ""]) {
      assert.throws(
        () => oauth.saveOAuthConfig({ clientId: bad }),
        (err) => err instanceof ColabAuthError && err.code === "INVALID_OAUTH_CONFIG",
      );
    }
    oauth.saveOAuthConfig({ clientId: " 123-abc.apps.googleusercontent.com ", clientSecret: "secret-1" });
    assert.strictEqual(oauth.getAuthStatus().clientId, "123-abc.apps.googleusercontent.com");
    assert.strictEqual(oauth.getAuthStatus().hasClientSecret, true);
    oauth.saveOAuthConfig({ clientId: "123-abc.apps.googleusercontent.com", clientSecret: "" });
    assert.strictEqual(oauth.getAuthStatus().hasClientSecret, true, "blank secret re-save keeps stored secret");
    oauth.saveOAuthConfig({ clientId: "456-def.apps.googleusercontent.com", clientSecret: "" });
    assert.strictEqual(oauth.getAuthStatus().hasClientSecret, false, "new client id clears old secret");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Drive api: resumable upload honors 308 Range resume offsets", async () => {
  const { uploadDriveFileResumable } = require("../../electron/colab/driveApi");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-drive-upload-"));
  const localPath = path.join(tmpDir, "clip.mp4");
  fs.writeFileSync(localPath, Buffer.alloc(600 * 1024, 7));
  const ranges = [];
  let putCount = 0;
  const fetchFn = async (url, init) => {
    if (url.includes("uploadType=resumable")) {
      assert.strictEqual(init.headers["X-Upload-Content-Length"], String(600 * 1024));
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => (name === "location" ? "https://upload.example/session-1" : null) },
        json: async () => ({}),
      };
    }
    assert.strictEqual(url, "https://upload.example/session-1");
    ranges.push(init.headers["Content-Range"]);
    putCount += 1;
    if (putCount === 1) {
      return { ok: false, status: 308, headers: { get: (name) => (name === "range" ? "bytes=0-131071" : null) }, json: async () => ({}) };
    }
    if (putCount === 2) {
      return { ok: false, status: 308, headers: { get: (name) => (name === "range" ? "bytes=0-393215" : null) }, json: async () => ({}) };
    }
    return {
      ok: true,
      status: 201,
      headers: { get: () => null },
      json: async () => ({ id: "file-1", name: "clip.mp4", size: String(600 * 1024), md5Checksum: "abc" }),
    };
  };
  try {
    const result = await uploadDriveFileResumable(fetchFn, "tok", {
      localPath,
      name: "clip.mp4",
      parentId: "folder-1",
      chunkBytes: 256 * 1024,
      sleepFn: async () => {},
    });
    assert.strictEqual(result.id, "file-1");
    assert.deepStrictEqual(ranges, [
      `bytes 0-${256 * 1024 - 1}/${600 * 1024}`,
      `bytes 131072-${131072 + 256 * 1024 - 1}/${600 * 1024}`,
      `bytes 393216-${600 * 1024 - 1}/${600 * 1024}`,
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Drive api: resumable upload retries 5xx then succeeds", async () => {
  const { uploadDriveFileResumable } = require("../../electron/colab/driveApi");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-drive-retry-"));
  const localPath = path.join(tmpDir, "whisper.json");
  fs.writeFileSync(localPath, "{\"ok\":true}");
  let initiateCount = 0;
  let putCount = 0;
  const fetchFn = async (url) => {
    if (url.includes("uploadType=resumable")) {
      initiateCount += 1;
      if (initiateCount === 1) {
        return { ok: false, status: 500, headers: { get: () => null }, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => "https://upload.example/session-retry" },
        json: async () => ({}),
      };
    }
    putCount += 1;
    if (putCount === 1) {
      return { ok: false, status: 503, headers: { get: () => null }, json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ id: "file-retry", size: "11", md5Checksum: "abc" }),
    };
  };
  try {
    const result = await uploadDriveFileResumable(fetchFn, "tok", {
      localPath,
      name: "whisper.json",
      sleepFn: async () => {},
    });
    assert.strictEqual(result.id, "file-retry");
    assert.strictEqual(initiateCount, 2);
    assert.strictEqual(putCount, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeFakeDriveFetch(options = {}) {
  const folders = new Map();
  const files = new Map();
  const sessions = new Map();
  let folderSeq = 0;
  let fileSeq = 0;
  let uploadCount = 0;
  let stampSeq = 0;
  const nextStamp = () => new Date(Date.UTC(2026, 0, 1) + (++stampSeq) * 1000).toISOString();
  folders.set("archive-root", { id: "archive-root", name: "SIDE-AI-EDITOR-archive", mimeType: "application/vnd.google-apps.folder", parents: [], createdTime: nextStamp(), modifiedTime: nextStamp() });
  const fetchFn = async (url, init = {}) => {
    const method = init.method || "GET";
    if (url.startsWith("https://upload.example/")) {
      const session = sessions.get(url);
      const range = init.headers["Content-Range"];
      const match = range.match(/bytes (\d+)-(\d+)\/(\d+)/);
      if (match) {
        const start = Number(match[1]);
        const body = Buffer.from(init.body);
        body.copy(session.buffer, start);
        session.received = Math.max(session.received, start + body.length);
        if (session.received < session.total) {
          return { ok: false, status: 308, headers: { get: (n) => (n === "range" ? `bytes=0-${session.received - 1}` : null) }, json: async () => ({}) };
        }
      }
      const id = session.existingId || `file-${++fileSeq}`;
      const md5 = crypto.createHash("md5").update(session.buffer).digest("hex");
      files.set(id, {
        id,
        name: session.name,
        mimeType: session.mimeType,
        parents: session.parents,
        size: String(session.total),
        md5Checksum: options.wrongMd5 ? "0".repeat(32) : md5,
        createdTime: nextStamp(),
        modifiedTime: nextStamp(),
        buffer: Buffer.from(session.buffer),
      });
      return { ok: true, status: 201, headers: { get: () => null }, json: async () => files.get(id) };
    }
    if (url.includes("uploadType=resumable")) {
      uploadCount += 1;
      const metadata = JSON.parse(init.body);
      const total = Number(init.headers["X-Upload-Content-Length"]);
      const existingMatch = url.match(/\/files\/([^?]+)\?uploadType=resumable/);
      const sessionUrl = `https://upload.example/session-${uploadCount}`;
      sessions.set(sessionUrl, {
        name: metadata.name,
        mimeType: metadata.mimeType,
        parents: metadata.parents || [],
        existingId: existingMatch ? decodeURIComponent(existingMatch[1]) : null,
        total,
        buffer: Buffer.alloc(total),
        received: 0,
      });
      return { ok: true, status: 200, headers: { get: (n) => (n === "location" ? sessionUrl : null) }, json: async () => ({}) };
    }
    if (url.includes("/files?q=")) {
      const q = decodeURIComponent(new URL(url).searchParams.get("q") || "");
      const nameMatch = q.match(/name='([^']+)'/);
      const parentMatch = q.match(/'([^']+)' in parents/);
      const all = [...folders.values(), ...files.values()];
      const matched = all.filter((item) =>
        (!nameMatch || item.name === nameMatch[1]) &&
        (!parentMatch || (item.parents || []).includes(parentMatch[1])),
      );
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ files: matched }) };
    }
    if (method === "POST" && url.endsWith("/drive/v3/files")) {
      const metadata = JSON.parse(init.body);
      const id = `folder-${++folderSeq}`;
      folders.set(id, { id, name: metadata.name, mimeType: metadata.mimeType, parents: metadata.parents || [], createdTime: nextStamp(), modifiedTime: nextStamp() });
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ id, name: metadata.name }) };
    }
    const deleteMatch = method === "DELETE" && url.match(/\/files\/([^?]+)$/);
    if (deleteMatch) {
      const id = decodeURIComponent(deleteMatch[1]);
      const existed = files.delete(id) || folders.delete(id);
      return { ok: existed, status: existed ? 204 : 404, headers: { get: () => null }, json: async () => ({}) };
    }
    const downloadMatch = url.match(/\/files\/([^?]+)\?alt=media/);
    if (downloadMatch) {
      const item = files.get(decodeURIComponent(downloadMatch[1]));
      if (!item) return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
      const content = options.corruptDownload
        ? Buffer.from("corrupt-content!")
        : item.buffer || Buffer.alloc(0);
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({}),
        arrayBuffer: async () =>
          content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength),
      };
    }
    const metaMatch = url.match(/\/files\/([^?]+)\?fields=/);
    if (metaMatch) {
      const item = files.get(decodeURIComponent(metaMatch[1])) || folders.get(decodeURIComponent(metaMatch[1]));
      if (!item) return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => item };
    }
    throw new Error(`unexpected fake Drive fetch ${method} ${url}`);
  };
  return { fetchFn, folders, files, getUploadCount: () => uploadCount };
}

test("Drive archive: verified archive prunes only renders, re-archive is idempotent, secrets excluded", async () => {
  const { createDriveArchiveService } = require("../../electron/colab/driveArchive");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-drive-archive-"));
  const analysisRoot = path.join(tmpDir, "vod-analysis");
  const rendersRoot = path.join(tmpDir, "renders");
  const jobId = "job_test1";
  fs.mkdirSync(path.join(analysisRoot, jobId), { recursive: true });
  fs.mkdirSync(path.join(rendersRoot, jobId), { recursive: true });
  fs.writeFileSync(path.join(analysisRoot, jobId, "whisper.json"), "{\"text\":\"halo\"}");
  fs.writeFileSync(path.join(analysisRoot, jobId, "colab-auth.enc"), "secret-token-material");
  fs.writeFileSync(path.join(rendersRoot, jobId, "clip.mp4"), Buffer.alloc(300 * 1024, 3));
  const fake = makeFakeDriveFetch();
  const oauth = {
    getDriveAccessToken: async () => "tok",
    getDriveSettings: () => ({ enabled: true, folderId: "backup", archiveFolderId: "archive-root" }),
  };
  const service = createDriveArchiveService({
    oauth,
    paths: { ANALYSIS_CACHE_DIR: analysisRoot, RENDERS_DIR: rendersRoot },
    fetchFn: fake.fetchFn,
  });
  try {
    const first = await service.archiveJob(jobId, { prune: true });
    assert.strictEqual(first.ok, true, JSON.stringify(first.failures));
    assert.strictEqual(first.archived, 2);
    assert.strictEqual(first.pruned, 1);
    assert.strictEqual(fs.existsSync(path.join(rendersRoot, jobId, "clip.mp4")), false, "verified render pruned");
    assert.strictEqual(fs.existsSync(path.join(analysisRoot, jobId, "whisper.json")), true, "analysis artifact kept locally");
    const manifestPath = path.join(analysisRoot, jobId, "archive_state.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.strictEqual(fs.existsSync(`${manifestPath}.tmp`), false, "atomic manifest leaves no temp file");
    assert.ok(!JSON.stringify(manifest).includes("secret-token-material"));
    assert.ok(!manifest.files.some((entry) => entry.relative_path.includes("colab-auth")));
    const renderEntry = manifest.files.find((entry) => entry.kind === "render");
    assert.strictEqual(renderEntry.status, "verified");
    assert.ok(renderEntry.pruned_at);
    assert.ok(renderEntry.drive_file_id);
    assert.strictEqual(renderEntry.md5.length, 32);

    const uploadsBefore = fake.getUploadCount();
    const second = await service.archiveJob(jobId, { prune: true });
    assert.strictEqual(second.ok, true, JSON.stringify(second.failures));
    assert.strictEqual(fake.getUploadCount(), uploadsBefore, "re-archive reuses verified copies, no duplicate upload");
    assert.strictEqual(second.pruned, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Drive archive: MD5 mismatch fails, keeps local render, prune does nothing", async () => {
  const { createDriveArchiveService } = require("../../electron/colab/driveArchive");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-drive-mismatch-"));
  const analysisRoot = path.join(tmpDir, "vod-analysis");
  const rendersRoot = path.join(tmpDir, "renders");
  const jobId = "job_mismatch";
  fs.mkdirSync(path.join(analysisRoot, jobId), { recursive: true });
  fs.mkdirSync(path.join(rendersRoot, jobId), { recursive: true });
  const renderPath = path.join(rendersRoot, jobId, "clip.mp4");
  fs.writeFileSync(renderPath, Buffer.alloc(1024, 9));
  const fake = makeFakeDriveFetch({ wrongMd5: true });
  const service = createDriveArchiveService({
    oauth: {
      getDriveAccessToken: async () => "tok",
      getDriveSettings: () => ({ archiveFolderId: "archive-root" }),
    },
    paths: { ANALYSIS_CACHE_DIR: analysisRoot, RENDERS_DIR: rendersRoot },
    fetchFn: fake.fetchFn,
  });
  try {
    const result = await service.archiveJob(jobId, { prune: true });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.pruned, 0);
    assert.strictEqual(fs.existsSync(renderPath), true, "unverified render is never pruned");
    const status = service.getJobArchiveStatus(jobId);
    assert.strictEqual(status.failed, 1);
    assert.ok(status.lastError.includes("verification"));
    const prune = await service.pruneJob(jobId);
    assert.strictEqual(prune.pruned, 0);
    assert.strictEqual(fs.existsSync(renderPath), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Drive archive: jobId path traversal is rejected", async () => {
  const { createDriveArchiveService, DriveArchiveError } = require("../../electron/colab/driveArchive");
  const service = createDriveArchiveService({
    oauth: { getDriveAccessToken: async () => "tok", getDriveSettings: () => ({ archiveFolderId: "x" }) },
    paths: { ANALYSIS_CACHE_DIR: "/tmp/analysis", RENDERS_DIR: "/tmp/renders" },
    fetchFn: async () => { throw new Error("must not fetch"); },
  });
  for (const bad of ["../evil", "job_../evil", "job_a/b", "job_a\\b", "", "vod_1"]) {
    await assert.rejects(
      () => service.archiveJob(bad),
      (err) => err instanceof DriveArchiveError && err.code === "INVALID_JOB_ID",
    );
    assert.throws(
      () => service.getJobArchiveStatus(bad),
      (err) => err instanceof DriveArchiveError && err.code === "INVALID_JOB_ID",
    );
  }
});

test("Drive setup: status issues are actionable and Setup Drive is idempotent", async () => {
  const { registerColabIpc } = require("../../electron/ipc/colabIpc");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-drive-setup-"));
  const handlers = new Map();
  const fake = makeFakeDriveFetch();
  let auth = { configured: false, authenticated: false, driveScopeGranted: false, clientId: "", hasClientSecret: false };
  let driveSettings = { enabled: true, folderId: null, archiveFolderId: null };
  const oauth = {
    getAuthStatus: () => ({ ...auth }),
    getDriveSettings: () => ({ ...driveSettings }),
    saveDriveSettings: (patch) => { driveSettings = { ...driveSettings, ...patch }; return { ...driveSettings }; },
    startInteractiveAuth: async () => { auth = { ...auth, authenticated: true, driveScopeGranted: true }; return { ...auth }; },
    getDriveAccessToken: async () => "tok",
    getValidAccessToken: async () => "tok",
  };
  const runnerStub = { getAnyActiveJob: () => null, isJobActive: () => false, cleanupAll: async () => {} };
  try {
    registerColabIpc({
      ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
      paths: {
        DATA_DIR: tmpDir,
        ANALYSIS_CACHE_DIR: path.join(tmpDir, "vod-analysis"),
        RENDERS_DIR: path.join(tmpDir, "renders"),
      },
      shell: { openExternal: async () => {} },
      sendToRenderer: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
      safeStorage: { isEncryptionAvailable: () => true },
      registry: null,
      colabOAuth: oauth,
      colabRunner: runnerStub,
      colabCliRunner: runnerStub,
      colabCli: { checkWslAvailable: async () => ({ available: false }) },
      driveFetch: fake.fetchFn,
    });
    const status = await handlers.get("colab:get-drive-status")();
    assert.strictEqual(status.ready, false);
    assert.strictEqual(status.enabled, true, "enabled but not ready is visible, not silent");
    assert.deepStrictEqual(status.issues.map((issue) => issue.code), ["CLIENT_NOT_CONFIGURED"]);
    await assert.rejects(
      () => handlers.get("colab:setup-drive")(),
      (err) => err.code === "DRIVE_CLIENT_NOT_CONFIGURED",
    );
    auth = { ...auth, configured: true, clientId: "123-abc.apps.googleusercontent.com" };
    const ready = await handlers.get("colab:setup-drive")();
    assert.strictEqual(ready.ready, true, JSON.stringify(ready.issues));
    assert.strictEqual(ready.enabled, true);
    assert.strictEqual(ready.autoArchive, true);
    assert.strictEqual(ready.autoPrune, false, "setup never enables auto-prune");
    assert.ok(ready.folderId && ready.archiveFolderId);
    const again = await handlers.get("colab:setup-drive")();
    assert.strictEqual(again.ready, true);
    assert.strictEqual(again.folderId, ready.folderId, "setup reuses folders");
    assert.strictEqual(again.archiveFolderId, ready.archiveFolderId);
    const toggled = await handlers.get("colab:set-drive-archive-settings")(null, { autoPrune: true });
    assert.strictEqual(toggled.autoPrune, true);
    await assert.rejects(
      () => handlers.get("colab:set-drive-archive-settings")(null, { autoPrune: "yes" }),
      /autoPrune must be a boolean/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


// ---- Phase C: storage scan, restore, bulk prune -----------------------

function makeStorageFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-storage-"));
  const paths = {
    DATA_DIR: tmpDir,
    MEDIA_DIR: path.join(tmpDir, "media"),
    ANALYSIS_CACHE_DIR: path.join(tmpDir, "vod-analysis"),
    THUMB_DIR: path.join(tmpDir, "thumbnails"),
    RENDERS_DIR: path.join(tmpDir, "renders"),
  };
  for (const dir of Object.values(paths)) fs.mkdirSync(dir, { recursive: true });
  return { tmpDir, paths };
}

function writeManifestFixture(paths, jobId, files, extra = {}) {
  const dir = path.join(paths.ANALYSIS_CACHE_DIR, jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "archive_state.json"),
    JSON.stringify({ version: 1, job_id: jobId, updated_at: null, last_error: extra.last_error || null, files }, null, 2),
  );
}

test("Storage scan: categories and job states local-only, both, drive-only, failed", () => {
  const { scanStorage } = require("../../electron/storageService");
  const { tmpDir, paths } = makeStorageFixture();
  try {
    fs.writeFileSync(path.join(paths.MEDIA_DIR, "vod.mp4"), Buffer.alloc(100));
    fs.writeFileSync(path.join(paths.THUMB_DIR, "vod.jpg"), Buffer.alloc(10));
    fs.writeFileSync(path.join(paths.DATA_DIR, "vod-registry.json"), "{}");
    // local only
    fs.mkdirSync(path.join(paths.ANALYSIS_CACHE_DIR, "job_local"), { recursive: true });
    fs.writeFileSync(path.join(paths.ANALYSIS_CACHE_DIR, "job_local", "whisper.json"), "{}");
    fs.mkdirSync(path.join(paths.RENDERS_DIR, "job_local"), { recursive: true });
    fs.writeFileSync(path.join(paths.RENDERS_DIR, "job_local", "a.mp4"), Buffer.alloc(50));
    // both, verified, prunable
    fs.mkdirSync(path.join(paths.RENDERS_DIR, "job_both"), { recursive: true });
    fs.writeFileSync(path.join(paths.RENDERS_DIR, "job_both", "b.mp4"), Buffer.alloc(60));
    writeManifestFixture(paths, "job_both", [
      { relative_path: "b.mp4", kind: "render", drive_file_id: "f1", size: 60, md5: "a302a771ee0e3127b8950f0a67d17e49", status: "verified", pruned_at: null },
    ]);
    // drive only, pruned
    writeManifestFixture(paths, "job_drive", [
      { relative_path: "c.mp4", kind: "render", drive_file_id: "f2", size: 70, md5: "y", status: "verified", pruned_at: "2026-12-14T00:00:00.000Z" },
    ]);
    // failed manifest
    writeManifestFixture(paths, "job_failed", [
      { relative_path: "d.mp4", kind: "render", drive_file_id: null, size: null, md5: null, status: "failed", pruned_at: null, error: "boom" },
    ], { last_error: "boom" });

    const overview = scanStorage({ paths });
    const byKey = Object.fromEntries(overview.categories.map((c) => [c.key, c]));
    assert.strictEqual(byKey.media.bytes, 100);
    assert.strictEqual(byKey.thumbnails.bytes, 10);
    assert.strictEqual(byKey.renders.bytes, 110);
    assert.ok(byKey.registry.bytes > 0);
    const byJob = Object.fromEntries(overview.jobs.map((j) => [j.jobId, j]));
    assert.strictEqual(byJob.job_local.location, "local-only");
    assert.strictEqual(byJob.job_local.archiveStatus, "not-archived");
    assert.strictEqual(byJob.job_both.location, "both");
    assert.strictEqual(byJob.job_both.archiveStatus, "verified");
    assert.strictEqual(byJob.job_both.prunableBytes, 60);
    assert.strictEqual(byJob.job_drive.location, "drive-only");
    assert.strictEqual(byJob.job_drive.prunedFiles, 1);
    assert.strictEqual(byJob.job_failed.archiveStatus, "failed");
    assert.strictEqual(byJob.job_failed.lastError, "boom");
    assert.strictEqual(overview.prunableBytes, 60);
    assert.strictEqual(overview.prunableJobs, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Drive restore: downloads missing, verifies, idempotent, corrupt rejected, traversal rejected", async () => {
  const { createDriveArchiveService } = require("../../electron/colab/driveArchive");
  const { tmpDir, paths } = makeStorageFixture();
  const jobId = "job_restore1";
  try {
    fs.mkdirSync(path.join(paths.ANALYSIS_CACHE_DIR, jobId), { recursive: true });
    fs.mkdirSync(path.join(paths.RENDERS_DIR, jobId), { recursive: true });
    fs.writeFileSync(path.join(paths.ANALYSIS_CACHE_DIR, jobId, "whisper.json"), "{\"text\":\"halo\"}");
    fs.writeFileSync(path.join(paths.RENDERS_DIR, jobId, "clip.mp4"), Buffer.alloc(2048, 7));
    const fake = makeFakeDriveFetch();
    const oauth = {
      getDriveAccessToken: async () => "tok",
      getDriveSettings: () => ({ archiveFolderId: "archive-root" }),
    };
    const service = createDriveArchiveService({ oauth, paths, fetchFn: fake.fetchFn });
    const archived = await service.archiveJob(jobId, { prune: true });
    assert.strictEqual(archived.ok, true, JSON.stringify(archived.failures));
    assert.strictEqual(fs.existsSync(path.join(paths.RENDERS_DIR, jobId, "clip.mp4")), false, "render pruned");

    const restored = await service.restoreJob(jobId);
    assert.strictEqual(restored.ok, true, JSON.stringify(restored.failures));
    assert.strictEqual(restored.restored, 1, "only the missing render downloads");
    assert.strictEqual(restored.skipped, 1, "existing analysis file skipped");
    assert.strictEqual(fs.statSync(path.join(paths.RENDERS_DIR, jobId, "clip.mp4")).size, 2048);
    const manifest = JSON.parse(fs.readFileSync(path.join(paths.ANALYSIS_CACHE_DIR, jobId, "archive_state.json"), "utf8"));
    const renderEntry = manifest.files.find((f) => f.kind === "render");
    assert.strictEqual(renderEntry.pruned_at, null);
    assert.ok(renderEntry.restored_at, "restored_at recorded");

    const again = await service.restoreJob(jobId);
    assert.strictEqual(again.ok, true);
    assert.strictEqual(again.restored, 0, "idempotent");
    assert.strictEqual(again.skipped, 2);

    // Corrupt download: prune again, restore with corrupt content.
    await service.pruneJob(jobId);
    const corruptService = createDriveArchiveService({
      oauth,
      paths,
      fetchFn: makeFakeDriveFetch({ corruptDownload: true }).fetchFn,
    });
    // The corrupt fake has no files, so point its files at the real fake
    // by reusing the real fetch with a wrapper that corrupts alt=media.
    const corruptingFetch = async (url, init) => {
      if (String(url).includes("alt=media")) {
        const bad = Buffer.from("corrupt-content!");
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({}),
          arrayBuffer: async () => bad.buffer.slice(bad.byteOffset, bad.byteOffset + bad.byteLength),
        };
      }
      return fake.fetchFn(url, init);
    };
    void corruptService;
    const badService = createDriveArchiveService({ oauth, paths, fetchFn: corruptingFetch });
    const bad = await badService.restoreJob(jobId);
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(
      fs.existsSync(path.join(paths.RENDERS_DIR, jobId, "clip.mp4")),
      false,
      "corrupt download does not stay behind",
    );
    assert.strictEqual(
      fs.existsSync(path.join(paths.RENDERS_DIR, jobId, "clip.mp4.restore-tmp")),
      false,
      "temp file cleaned",
    );

    // Traversal in manifest relative_path is rejected per file.
    const manifestPath = path.join(paths.ANALYSIS_CACHE_DIR, jobId, "archive_state.json");
    const doc = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    doc.files.push({
      relative_path: "../escape.mp4",
      kind: "render",
      drive_file_id: "file-x",
      size: 1,
      md5: "z",
      status: "verified",
      pruned_at: null,
    });
    fs.writeFileSync(manifestPath, JSON.stringify(doc));
    const traversal = await service.restoreJob(jobId);
    assert.strictEqual(traversal.ok, false);
    assert.ok(traversal.failures.some((f) => /unsafe|escapes/.test(f.error)));
    assert.strictEqual(fs.existsSync(path.join(paths.RENDERS_DIR, "escape.mp4")), false);
    await assert.rejects(() => service.restoreJob("../evil"), /Invalid job ID/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Drive bulk prune: only verified renders across jobs", async () => {
  const { createDriveArchiveService } = require("../../electron/colab/driveArchive");
  const { tmpDir, paths } = makeStorageFixture();
  try {
    const fake = makeFakeDriveFetch();
    const oauth = {
      getDriveAccessToken: async () => "tok",
      getDriveSettings: () => ({ archiveFolderId: "archive-root" }),
    };
    const service = createDriveArchiveService({ oauth, paths, fetchFn: fake.fetchFn });
    for (const jobId of ["job_ok", "job_bad"]) {
      fs.mkdirSync(path.join(paths.ANALYSIS_CACHE_DIR, jobId), { recursive: true });
      fs.mkdirSync(path.join(paths.RENDERS_DIR, jobId), { recursive: true });
      fs.writeFileSync(path.join(paths.RENDERS_DIR, jobId, "clip.mp4"), Buffer.alloc(64, 5));
      const archived = await service.archiveJob(jobId, { prune: false });
      assert.strictEqual(archived.ok, true, JSON.stringify(archived.failures));
    }
    // Tamper one local render after archiving: bulk prune must keep it.
    fs.writeFileSync(path.join(paths.RENDERS_DIR, "job_bad", "clip.mp4"), Buffer.alloc(64, 6));
    const result = await service.bulkPruneVerified();
    assert.strictEqual(result.pruned, 1);
    assert.strictEqual(result.ok, false, "skipped tampered render is reported, not hidden");
    assert.ok(result.skipped.some((skip) => skip.jobId === "job_bad"));
    assert.strictEqual(fs.existsSync(path.join(paths.RENDERS_DIR, "job_ok", "clip.mp4")), false);
    assert.strictEqual(fs.existsSync(path.join(paths.RENDERS_DIR, "job_bad", "clip.mp4")), true, "changed render kept");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---- Phase D: renders dir, reference import, media auto-clean ---------

test("Renders dir setting: validation, fallback, reset, smoke wins", () => {
  const { validateRendersDir, resolveRendersDir, writeAppSettings, readAppSettings } = require("../../electron/appSettings");
  const { tmpDir, paths } = makeStorageFixture();
  try {
    const custom = path.join(tmpDir, "my-renders");
    assert.strictEqual(
      validateRendersDir(custom, { mediaDir: paths.MEDIA_DIR, analysisDir: paths.ANALYSIS_CACHE_DIR }),
      custom,
    );
    assert.ok(fs.existsSync(custom), "folder created");
    assert.throws(() => validateRendersDir("relative/path", {}), /absolute/);
    assert.throws(
      () => validateRendersDir(path.join(paths.MEDIA_DIR, "renders"), { mediaDir: paths.MEDIA_DIR, analysisDir: paths.ANALYSIS_CACHE_DIR }),
      /overlap the media/,
    );
    assert.throws(
      () => validateRendersDir(path.join(paths.ANALYSIS_CACHE_DIR, "renders"), { mediaDir: paths.MEDIA_DIR, analysisDir: paths.ANALYSIS_CACHE_DIR }),
      /overlap the analysis/,
    );
    const fallback = resolveRendersDir({
      defaultDir: paths.RENDERS_DIR,
      configuredDir: path.join(paths.MEDIA_DIR, "renders"),
      mediaDir: paths.MEDIA_DIR,
      analysisDir: paths.ANALYSIS_CACHE_DIR,
    });
    assert.strictEqual(fallback.rendersDir, paths.RENDERS_DIR);
    assert.ok(fallback.error, "fallback reports why");
    const smoke = resolveRendersDir({
      defaultDir: paths.RENDERS_DIR,
      smokeDir: path.join(tmpDir, "smoke-renders"),
      isSmokeMode: true,
      configuredDir: custom,
    });
    assert.strictEqual(smoke.source, "smoke");
    writeAppSettings(paths.DATA_DIR, { renders_dir: custom });
    assert.strictEqual(readAppSettings(paths.DATA_DIR).renders_dir, custom);
    writeAppSettings(paths.DATA_DIR, { renders_dir: null });
    assert.strictEqual(readAppSettings(paths.DATA_DIR).renders_dir, null, "reset clears the setting");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Reference import: registry, resolver, moved/changed detection, delete keeps source", async () => {
  const { registerVodIpc } = require("../../electron/ipc/vodIpc");
  const { resolveVodMediaPath, checkVodSource } = require("../../electron/vodMedia");
  const { tmpDir, paths } = makeStorageFixture();
  const sourceDir = path.join(tmpDir, "originals");
  fs.mkdirSync(sourceDir, { recursive: true });
  const sourcePath = path.join(sourceDir, "vod-reference.mp4");
  fs.writeFileSync(sourcePath, Buffer.alloc(4096, 3));
  const handlers = new Map();
  let registry = { version: 1, vods: [] };
  const ctx = {
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    app: { getVersion: () => "test" },
    paths,
    registry: { terminateProcessTree: () => {} },
    helpers: {
      loadRegistry: () => registry,
      saveRegistry: (reg) => { registry = reg; },
      ffprobeExec: async () => ({
        format: { duration: "60", size: "4096", format_name: "mov" },
        streams: [{ codec_type: "video", width: 1920, height: 1080, r_frame_rate: "60/1", codec_name: "h264" }],
      }),
      parseProbedMeta: () => ({ duration: 60, width: 1920, height: 1080, fps: 60, videoCodec: "h264", audioCodec: null, audioChannels: null, audioSampleRate: null, fileSize: 4096, formatName: "mov" }),
      extractThumbnail: async () => null,
      computeHeaderFingerprint: () => "header-fp",
      computeFullSha256: async () => "full-sha",
      assertSafeDest: () => {},
      assertSafeDataPath: (target) => {
        if (!path.resolve(target).startsWith(path.resolve(paths.DATA_DIR) + path.sep)) {
          throw new Error("escapes data dir");
        }
      },
    },
    log: { warn: () => {} },
  };
  try {
    registerVodIpc(ctx);
    const imported = await handlers.get("import-vod")(null, { filePath: sourcePath, mode: "reference" });
    assert.strictEqual(imported.duplicate, false);
    assert.strictEqual(imported.vod.importMode, "reference");
    assert.strictEqual(imported.vod.sourcePath, sourcePath);
    assert.strictEqual(imported.vod.sourceSize, 4096);
    assert.ok(imported.vod.sourceFingerprint, "partial fingerprint recorded");
    assert.deepStrictEqual(fs.readdirSync(paths.MEDIA_DIR), [], "no copy made");
    assert.strictEqual(resolveVodMediaPath(imported.vod, paths.MEDIA_DIR), sourcePath);
    assert.strictEqual(checkVodSource(imported.vod, { mediaDir: paths.MEDIA_DIR }).status, "ok");

    const listed = await handlers.get("list-vods")();
    assert.strictEqual(listed[0].sourceStatus.status, "ok");
    assert.strictEqual(listed[0].storedPath, sourcePath);

    // Changed content, same size: fingerprint catches it.
    fs.writeFileSync(sourcePath, Buffer.alloc(4096, 9));
    assert.strictEqual(checkVodSource(imported.vod, { mediaDir: paths.MEDIA_DIR }).status, "changed");
    await assert.rejects(
      () => handlers.get("relink-vod")(null, { vodId: imported.vod.id, filePath: sourcePath }),
      /fingerprint does not match/,
    );
    // Restore original content, relink from a moved location works.
    fs.writeFileSync(sourcePath, Buffer.alloc(4096, 3));
    const movedPath = path.join(sourceDir, "moved.mp4");
    fs.renameSync(sourcePath, movedPath);
    assert.strictEqual(checkVodSource(imported.vod, { mediaDir: paths.MEDIA_DIR }).status, "missing");
    const relinked = await handlers.get("relink-vod")(null, { vodId: imported.vod.id, filePath: movedPath });
    assert.strictEqual(relinked.ok, true);
    assert.strictEqual(relinked.vod.sourcePath, movedPath);
    assert.strictEqual(relinked.vod.sourceStatus.status, "ok");

    await handlers.get("delete-vod-record")(null, imported.vod.id);
    assert.strictEqual(fs.existsSync(movedPath), true, "delete never removes the reference source");
    assert.strictEqual(registry.vods.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Media auto-clean: only after verified render archive, never on failure or reference", () => {
  const { maybeCleanMediaCopy } = require("../../electron/mediaAutoClean");
  const { tmpDir, paths } = makeStorageFixture();
  const jobId = "job_clean1";
  try {
    const mediaPath = path.join(paths.MEDIA_DIR, "vod.mp4");
    fs.writeFileSync(mediaPath, Buffer.alloc(100));
    fs.mkdirSync(path.join(paths.ANALYSIS_CACHE_DIR, jobId), { recursive: true });
    fs.writeFileSync(
      path.join(paths.ANALYSIS_CACHE_DIR, jobId, "checkpoint.json"),
      JSON.stringify({ vod_id: "vod_1" }),
    );
    let registry = {
      version: 1,
      vods: [{ id: "vod_1", importMode: "copy", storedPath: mediaPath }],
    };
    const deps = {
      jobId,
      analysisRoot: paths.ANALYSIS_CACHE_DIR,
      mediaDir: paths.MEDIA_DIR,
      loadRegistry: () => registry,
      saveRegistry: (reg) => { registry = reg; },
    };
    const verified = {
      ok: true,
      manifest: { files: [{ kind: "render", status: "verified" }] },
    };
    assert.strictEqual(maybeCleanMediaCopy({ ...deps, enabled: false, archiveResult: verified }).cleaned, false);
    assert.strictEqual(
      maybeCleanMediaCopy({ ...deps, enabled: true, archiveResult: { ok: false, manifest: verified.manifest } }).cleaned,
      false,
      "failed archive never cleans",
    );
    assert.strictEqual(
      maybeCleanMediaCopy({
        ...deps,
        enabled: true,
        archiveResult: { ok: true, manifest: { files: [{ kind: "render", status: "failed" }] } },
      }).cleaned,
      false,
      "unverified render never cleans",
    );
    assert.strictEqual(fs.existsSync(mediaPath), true);
    const cleaned = maybeCleanMediaCopy({ ...deps, enabled: true, archiveResult: verified });
    assert.strictEqual(cleaned.cleaned, true);
    assert.strictEqual(fs.existsSync(mediaPath), false);
    assert.ok(registry.vods[0].mediaCleanedAt, "cleanup recorded in registry");

    // Reference mode is never cleaned.
    const refPath = path.join(tmpDir, "ref.mp4");
    fs.writeFileSync(refPath, Buffer.alloc(10));
    registry = {
      version: 1,
      vods: [{ id: "vod_1", importMode: "reference", sourcePath: refPath, storedPath: refPath }],
    };
    assert.strictEqual(maybeCleanMediaCopy({ ...deps, enabled: true, archiveResult: verified }).cleaned, false);
    assert.strictEqual(fs.existsSync(refPath), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("storage: page renders categories, jobs, and actions; sidebar and route wired", () => {
  const { MemoryRouter, Routes, Route } = require("react-router-dom");
  const Storage = loadJsxComponentForTest("../../src/app/views/Storage.jsx");
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/storage"] },
      React.createElement(
        Routes,
        null,
        React.createElement(Route, { path: "/storage", element: React.createElement(Storage) }),
      ),
    ),
  );
  assert.ok(html.includes("Storage"));
  assert.ok(html.includes("Memindai storage"));
  const appSrc = fs.readFileSync(path.join(__dirname, "../../src/app/App.jsx"), "utf8");
  assert.ok(appSrc.includes('path="/storage"'));
  const sidebarSrc = fs.readFileSync(path.join(__dirname, "../../src/app/components/Sidebar.jsx"), "utf8");
  assert.ok(sidebarSrc.includes("'/storage'"));
  assert.ok(!html.includes("blur"), "no CSS blur");
});


// ---- Audit fixes: prune re-verification, Drive manifest, roots ------

function makeArchiveServiceFixture() {
  const { tmpDir, paths } = makeStorageFixture();
  const fake = makeFakeDriveFetch();
  const oauth = {
    getDriveAccessToken: async () => "tok",
    getDriveSettings: () => ({ archiveFolderId: "archive-root" }),
  };
  const { createDriveArchiveService } = require("../../electron/colab/driveArchive");
  const service = createDriveArchiveService({ oauth, paths, fetchFn: fake.fetchFn });
  return { tmpDir, paths, fake, oauth, service, createDriveArchiveService };
}

function writeJobFiles(paths, jobId, renderBytes = Buffer.alloc(128, 4)) {
  fs.mkdirSync(path.join(paths.ANALYSIS_CACHE_DIR, jobId), { recursive: true });
  fs.mkdirSync(path.join(paths.RENDERS_DIR, jobId), { recursive: true });
  fs.writeFileSync(path.join(paths.ANALYSIS_CACHE_DIR, jobId, "whisper.json"), "{\"text\":\"halo\"}");
  fs.writeFileSync(path.join(paths.RENDERS_DIR, jobId, "clip.mp4"), renderBytes);
  return path.join(paths.RENDERS_DIR, jobId, "clip.mp4");
}

test("P1-1 prune re-verifies local MD5, Drive meta, and prunableBytes", async () => {
  const { tmpDir, paths, fake, service } = makeArchiveServiceFixture();
  const { scanStorage } = require("../../electron/storageService");
  const jobId = "job_prune_verify";
  try {
    const renderPath = writeJobFiles(paths, jobId);
    const archived = await service.archiveJob(jobId, { prune: false });
    assert.strictEqual(archived.ok, true, JSON.stringify(archived.failures));
    assert.strictEqual(scanStorage({ paths }).prunableBytes, 128);

    // Local file changed after archive: prune and prunableBytes refuse.
    fs.writeFileSync(renderPath, Buffer.alloc(128, 9));
    assert.strictEqual(scanStorage({ paths }).prunableBytes, 0, "stale manifest does not count as prunable");
    const tampered = await service.pruneJob(jobId);
    assert.strictEqual(tampered.ok, false);
    assert.strictEqual(tampered.pruned, 0);
    assert.strictEqual(fs.existsSync(renderPath), true, "changed local render kept");

    // Local restored, Drive copy deleted: prune refuses.
    fs.writeFileSync(renderPath, Buffer.alloc(128, 4));
    const manifest = JSON.parse(fs.readFileSync(path.join(paths.ANALYSIS_CACHE_DIR, jobId, "archive_state.json"), "utf8"));
    const renderEntry = manifest.files.find((f) => f.kind === "render");
    fake.files.delete(renderEntry.drive_file_id);
    const driveGone = await service.pruneJob(jobId);
    assert.strictEqual(driveGone.ok, false);
    assert.strictEqual(driveGone.pruned, 0);
    assert.strictEqual(fs.existsSync(renderPath), true, "render kept when Drive copy is gone");

    // Re-archive repairs the Drive copy, then prune succeeds.
    const repaired = await service.archiveJob(jobId, { prune: false });
    assert.strictEqual(repaired.ok, true, JSON.stringify(repaired.failures));
    const pruned = await service.pruneJob(jobId);
    assert.strictEqual(pruned.ok, true, JSON.stringify(pruned.skipped));
    assert.strictEqual(pruned.pruned, 1);
    assert.strictEqual(fs.existsSync(renderPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P1-2 manifest copies to Drive and rebuilds local corrupt or missing", async () => {
  const { tmpDir, paths, fake, service } = makeArchiveServiceFixture();
  const jobId = "job_manifest_rebuild";
  try {
    const renderPath = writeJobFiles(paths, jobId);
    const archived = await service.archiveJob(jobId, { prune: true });
    assert.strictEqual(archived.ok, true, JSON.stringify(archived.failures));
    assert.strictEqual(fs.existsSync(renderPath), false, "pruned after archive");
    const driveManifests = [...fake.files.values()].filter((f) => f.name === "archive_state.json");
    assert.strictEqual(driveManifests.length, 1, "exactly one Drive manifest copy");
    assert.ok(!driveManifests[0].buffer.toString("utf8").includes("secret"), "no secrets in Drive manifest");

    // Corrupt local manifest: restore rebuilds it from Drive.
    const manifestPath = path.join(paths.ANALYSIS_CACHE_DIR, jobId, "archive_state.json");
    fs.writeFileSync(manifestPath, "{corrupt");
    assert.strictEqual(service.getJobArchiveStatus(jobId).manifestState, "corrupt");
    const restored = await service.restoreJob(jobId);
    assert.strictEqual(restored.ok, true, JSON.stringify(restored.failures));
    assert.strictEqual(fs.existsSync(renderPath), true, "render restored via rebuilt manifest");
    const rebuilt = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.ok(rebuilt.files.some((f) => f.kind === "render" && f.status === "verified"));

    // Missing local manifest: prune rebuilds it from Drive too.
    fs.rmSync(manifestPath);
    const pruned = await service.pruneJob(jobId);
    assert.strictEqual(pruned.ok, true, JSON.stringify(pruned));
    assert.strictEqual(pruned.pruned, 1);
    assert.strictEqual(fs.existsSync(renderPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P1-3 transient failure preserves verified; 401 refreshes token once", async () => {
  const { tmpDir, paths, fake, oauth, service, createDriveArchiveService } = makeArchiveServiceFixture();
  const jobId = "job_transient";
  try {
    const renderPath = writeJobFiles(paths, jobId);
    assert.strictEqual((await service.archiveJob(jobId, { prune: false })).ok, true);
    const before = JSON.parse(fs.readFileSync(path.join(paths.ANALYSIS_CACHE_DIR, jobId, "archive_state.json"), "utf8"));
    const verifiedMd5 = before.files.find((f) => f.kind === "render").md5;

    // Local render changes, upload then fails transiently: the old
    // verified entry must survive, not downgrade to failed.
    fs.writeFileSync(renderPath, Buffer.alloc(128, 8));
    const failingFetch = async (url, init) => {
      if (String(url).includes("uploadType=resumable")) {
        return { ok: false, status: 503, headers: { get: () => null }, json: async () => ({}) };
      }
      return fake.fetchFn(url, init);
    };
    const failingService = createDriveArchiveService({ oauth, paths, fetchFn: failingFetch });
    const failed = await failingService.archiveJob(jobId, { prune: true });
    assert.strictEqual(failed.ok, false);
    const after = JSON.parse(fs.readFileSync(path.join(paths.ANALYSIS_CACHE_DIR, jobId, "archive_state.json"), "utf8"));
    const entry = after.files.find((f) => f.kind === "render");
    assert.strictEqual(entry.status, "verified", "verified entry preserved through transient failure");
    assert.strictEqual(entry.md5, verifiedMd5);
    assert.ok(entry.last_archive_error, "transient error recorded on the entry");
    assert.strictEqual(fs.existsSync(renderPath), true, "changed local render never pruned against old copy");

    // 401 on the first token: refresh once and succeed.
    let refreshCount = 0;
    const refreshingOauth = {
      getDriveAccessToken: async (force) => {
        if (force) { refreshCount += 1; return "tok-fresh"; }
        return "tok-stale";
      },
      getDriveSettings: () => ({ archiveFolderId: "archive-root" }),
    };
    const authFetch = async (url, init) => {
      if (init && init.headers && init.headers.Authorization === "Bearer tok-stale") {
        return { ok: false, status: 401, headers: { get: () => null }, json: async () => ({}) };
      }
      return fake.fetchFn(url, init);
    };
    const job2 = "job_token_refresh";
    writeJobFiles(paths, job2);
    const refreshingService = createDriveArchiveService({ oauth: refreshingOauth, paths, fetchFn: authFetch });
    const refreshed = await refreshingService.archiveJob(job2, { prune: false });
    assert.strictEqual(refreshed.ok, true, JSON.stringify(refreshed.failures));
    assert.strictEqual(refreshCount, 1, "exactly one token refresh");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P1-4 media auto-clean blocks referencing jobs and is crash-safe", () => {
  const { maybeCleanMediaCopy } = require("../../electron/mediaAutoClean");
  const { tmpDir, paths } = makeStorageFixture();
  const jobId = "job_clean_main";
  try {
    const mediaPath = path.join(paths.MEDIA_DIR, "vod.mp4");
    fs.writeFileSync(mediaPath, Buffer.alloc(100));
    fs.mkdirSync(path.join(paths.ANALYSIS_CACHE_DIR, jobId), { recursive: true });
    fs.writeFileSync(path.join(paths.ANALYSIS_CACHE_DIR, jobId, "checkpoint.json"), JSON.stringify({ vod_id: "vod_1" }));
    let registry = { version: 1, vods: [{ id: "vod_1", importMode: "copy", storedPath: mediaPath, sourceSize: 100 }] };
    let saveCount = 0;
    const deps = {
      jobId,
      analysisRoot: paths.ANALYSIS_CACHE_DIR,
      mediaDir: paths.MEDIA_DIR,
      loadRegistry: () => registry,
      saveRegistry: (reg) => { saveCount += 1; registry = JSON.parse(JSON.stringify(reg)); },
    };
    const verified = { ok: true, manifest: { files: [{ kind: "render", status: "verified" }] } };

    // Another job referencing the same VOD without a handoff blocks.
    const otherDir = path.join(paths.ANALYSIS_CACHE_DIR, "job_clean_other");
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, "checkpoint.json"), JSON.stringify({ vod_id: "vod_1" }));
    assert.strictEqual(maybeCleanMediaCopy({ ...deps, enabled: true, archiveResult: verified }).reason, "other-job-needs-media");
    assert.strictEqual(fs.existsSync(mediaPath), true);

    // Its renders verified in Drive: no longer blocks.
    writeManifestFixture(paths, "job_clean_other", [
      { relative_path: "clip.mp4", kind: "render", drive_file_id: "f", size: 1, md5: "x", status: "verified", pruned_at: null },
    ]);
    // Registry save failure before delete: file kept.
    const failingDeps = { ...deps, saveRegistry: () => { throw new Error("disk full"); } };
    assert.strictEqual(maybeCleanMediaCopy({ ...failingDeps, enabled: true, archiveResult: verified }).reason, "registry-save-failed");
    assert.strictEqual(fs.existsSync(mediaPath), true, "no delete when intent cannot be saved");

    const cleaned = maybeCleanMediaCopy({ ...deps, enabled: true, archiveResult: verified });
    assert.strictEqual(cleaned.cleaned, true);
    assert.strictEqual(fs.existsSync(mediaPath), false);
    assert.ok(saveCount >= 2, "intent saved before delete, completion saved after");
    assert.ok(registry.vods[0].mediaCleanedAt);
    assert.strictEqual(registry.vods[0].mediaCleanPendingAt, undefined);

    // Crash after intent, file already gone: next run finalizes.
    registry = { version: 1, vods: [{ id: "vod_1", importMode: "copy", storedPath: mediaPath, sourceSize: 100, mediaCleanPendingAt: "2026-12-14T00:00:00.000Z" }] };
    const finalized = maybeCleanMediaCopy({ ...deps, enabled: true, archiveResult: verified });
    assert.strictEqual(finalized.cleaned, true, "pending clean finalizes without the file");
    assert.ok(registry.vods[0].mediaCleanedAt);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P1-5 render start rewrites handoff source_path to the relinked path", async () => {
  const { EventEmitter } = require("events");
  const { registerRenderIpc } = require("../../electron/ipc/renderIpc");
  const rh = require("../../electron/review_helpers");
  const { computePartialFingerprint } = require("../../electron/vodMedia");
  const { tmpDir, paths } = makeStorageFixture();
  const jobId = "job_relink_render";
  try {
    const movedPath = path.join(tmpDir, "moved-vod.mp4");
    fs.writeFileSync(movedPath, Buffer.alloc(4096, 3));
    const identity = computePartialFingerprint(movedPath, fs);
    const record = {
      id: "vod_relink",
      importMode: "reference",
      sourcePath: movedPath,
      storedPath: movedPath,
      sourceSize: identity.size,
      sourceFingerprint: identity.fingerprint,
    };
    const jobDir = path.join(paths.ANALYSIS_CACHE_DIR, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const handoffPath = path.join(jobDir, "render_handoff.json");
    fs.writeFileSync(handoffPath, JSON.stringify({
      job_id: jobId,
      vod_id: "vod_relink",
      source_path: path.join(tmpDir, "old-location.mp4"),
      approved_candidates: [{ candidate_id: "c1" }],
    }));
    const handlers = new Map();
    const spawned = [];
    registerRenderIpc({
      ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
      dialog: { showOpenDialog: async () => ({ canceled: true }), showSaveDialog: async () => ({ canceled: true }) },
      shell: { showItemInFolder: () => {}, openPath: async () => "" },
      spawn: (cmd, args) => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        spawned.push({ cmd, args, proc });
        return proc;
      },
      registry: { hasRenderer: () => false, registerRenderer: () => {}, removeRenderer: () => {}, getRenderer: () => null },
      paths: { ...paths, VENV_INTEL_PYTHON: "python.exe", RENDER_ORCHESTRATOR: "render_orchestrator.py" },
      helpers: {
        ...rh,
        assertSafeJobId: () => {},
        buildWorkerEnv: () => ({}),
        ffprobeExec: async () => ({ streams: [] }),
        loadRegistry: () => ({ vods: [record] }),
      },
      sendToRenderer: () => {},
      getMainWindow: () => null,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const started = await handlers.get("vod:start-render")(null, { jobId, engine: "ffmpeg" });
    assert.strictEqual(started.ok, true);
    const handoff = JSON.parse(fs.readFileSync(handoffPath, "utf8"));
    assert.strictEqual(handoff.source_path, movedPath, "orchestrator reads the relinked path, not the stale one");
    assert.strictEqual(spawned.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P1-6 old renders root stays visible, prunable, restorable; no duplicates", async () => {
  const { tmpDir, paths, fake, oauth, createDriveArchiveService } = makeArchiveServiceFixture();
  const { scanStorage } = require("../../electron/storageService");
  const jobId = "job_old_root";
  try {
    const renderPath = writeJobFiles(paths, jobId);
    const service = createDriveArchiveService({ oauth, paths, fetchFn: fake.fetchFn });
    assert.strictEqual((await service.archiveJob(jobId, { prune: false })).ok, true);

    // Renders folder setting changes to a new empty root.
    const newRoot = path.join(tmpDir, "renders-new");
    fs.mkdirSync(newRoot, { recursive: true });
    const movedService = createDriveArchiveService({
      oauth,
      paths,
      fetchFn: fake.fetchFn,
      getRendersDir: () => newRoot,
    });
    const overview = scanStorage({ paths, getRendersDir: () => newRoot });
    const job = overview.jobs.find((j) => j.jobId === jobId);
    assert.ok(job, "old-root job visible in storage scan");
    assert.strictEqual(job.renderBytes, 128, "old-root render bytes counted");
    assert.strictEqual(job.prunableBytes, 128, "old-root render prunable");
    assert.ok(overview.categories.some((c) => c.key === "renders-old" && c.bytes >= 128));

    const uploadsBefore = fake.getUploadCount();
    const rearchived = await movedService.archiveJob(jobId, { prune: false });
    assert.strictEqual(rearchived.ok, true, JSON.stringify(rearchived.failures));
    assert.strictEqual(fake.getUploadCount(), uploadsBefore, "re-archive from old root uploads no duplicates");

    const pruned = await movedService.pruneJob(jobId);
    assert.strictEqual(pruned.ok, true, JSON.stringify(pruned.skipped));
    assert.strictEqual(fs.existsSync(renderPath), false, "pruned from the recorded old root");

    const restored = await movedService.restoreJob(jobId);
    assert.strictEqual(restored.ok, true, JSON.stringify(restored.failures));
    assert.strictEqual(fs.existsSync(renderPath), true, "restored back into the recorded old root");
    const again = await movedService.restoreJob(jobId);
    assert.strictEqual(again.ok, true);
    assert.strictEqual(again.restored, 0, "second restore downloads no duplicates");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P2 driveApi quota, pagination, 308 empty bound; honest zero archive/restore", async () => {
  const { findDriveChildren, uploadDriveFileResumable, DriveApiError } = require("../../electron/colab/driveApi");
  // Quota 403 with reason and bare 429 both stop with a clear code.
  const quotaFetch = async () => ({
    ok: false, status: 403, headers: { get: () => null },
    json: async () => ({ error: { errors: [{ reason: "storageQuotaExceeded" }] } }),
  });
  await assert.rejects(
    () => findDriveChildren(quotaFetch, "tok", "root", "x.json", { fileOnly: true }),
    (err) => err instanceof DriveApiError && err.code === "DRIVE_QUOTA" && /quota/i.test(err.message),
  );
  const rateFetch = async () => ({ ok: false, status: 429, headers: { get: () => null }, json: async () => ({}) });
  await assert.rejects(
    () => findDriveChildren(rateFetch, "tok", "root", "x.json", { fileOnly: true }),
    (err) => err.code === "DRIVE_QUOTA",
  );
  // Pagination follows nextPageToken.
  let page = 0;
  const pagingFetch = async () => {
    page += 1;
    if (page === 1) {
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ nextPageToken: "p2", files: [{ id: "a", name: "x.json", parents: ["root"] }] }) };
    }
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ files: [{ id: "b", name: "x.json", parents: ["root"] }] }) };
  };
  const children = await findDriveChildren(pagingFetch, "tok", "root", "x.json", { fileOnly: true });
  assert.deepStrictEqual(children.map((c) => c.id), ["a", "b"]);
  // 308 with no progress on an empty status query is bounded.
  const { tmpDir, paths, service } = makeArchiveServiceFixture();
  try {
    const localPath = path.join(tmpDir, "clip.mp4");
    fs.writeFileSync(localPath, Buffer.alloc(10, 1));
    let puts = 0;
    const stuckFetch = async (url) => {
      if (String(url).includes("uploadType=resumable")) {
        return { ok: true, status: 200, headers: { get: () => "https://upload.example/stuck" }, json: async () => ({}) };
      }
      puts += 1;
      return { ok: false, status: 308, headers: { get: (n) => (n === "range" ? "bytes=0-9" : null) }, json: async () => ({}) };
    };
    await assert.rejects(
      () => uploadDriveFileResumable(stuckFetch, "tok", { localPath, name: "clip.mp4", maxRetries: 2, sleepFn: async () => {} }),
      /stalled/,
    );
    assert.ok(puts <= 5, `308 loop bounded, got ${puts} puts`);
    // Zero archive and zero restore are honest failures.
    const emptyArchive = await service.archiveJob("job_nothing_here", { prune: false });
    assert.strictEqual(emptyArchive.ok, false);
    assert.strictEqual(emptyArchive.code, "DRIVE_ARCHIVE_EMPTY");
    const emptyRestore = await service.restoreJob("job_nothing_here");
    assert.strictEqual(emptyRestore.ok, false);
    void paths;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P2 oauth granted scope, single-flight refresh, store merge", async () => {
  const { createColabOAuthManager, DRIVE_FILE_SCOPE } = require("../../electron/colab/oauth");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-oauth-audit-"));
  const fakeSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value, "utf8"),
    decryptString: (buf) => buf.toString("utf8"),
  };
  try {
    let tokenCalls = 0;
    const fetchFn = async () => {
      tokenCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          access_token: "access-1",
          expires_in: 3600,
          // Google granted less than requested: no Drive scope.
          scope: "https://www.googleapis.com/auth/colaboratory",
        }),
      };
    };
    const oauth = createColabOAuthManager({ userDataDir: tmpDir, safeStorage: fakeSafeStorage, fetchFn });
    oauth.saveOAuthConfig({ clientId: "123-abc.apps.googleusercontent.com", clientSecret: "s" });
    // Seed a refresh token through a manual exchange would need PKCE;
    // instead verify granted-scope handling via refresh after seeding
    // the encrypted store the same way the manager writes it.
    const authFile = path.join(tmpDir, "colab-auth.enc");
    const store = JSON.parse(fs.readFileSync(authFile, "utf8"));
    store.refreshToken = "refresh-1";
    store.scopes = [DRIVE_FILE_SCOPE];
    fs.writeFileSync(authFile, JSON.stringify(store));
    const [a, b] = await Promise.all([oauth.getValidAccessToken(true), oauth.getValidAccessToken(true)]);
    assert.strictEqual(a, "access-1");
    assert.strictEqual(b, "access-1");
    assert.strictEqual(tokenCalls, 1, "concurrent refresh is single-flight");
    assert.strictEqual(oauth.getAuthStatus().driveScopeGranted, false, "granted scope wins over requested scope");
    await assert.rejects(() => oauth.getDriveAccessToken(), (err) => err.code === "DRIVE_SCOPE_MISSING");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P2 renders dir windows case, junction overlap, fingerprint fail-closed", () => {
  const { validateRendersDir, isInsideDir } = require("../../electron/appSettings");
  const { checkVodSource, validateRelinkCandidate } = require("../../electron/vodMedia");
  const { tmpDir, paths } = makeStorageFixture();
  try {
    // Windows case-insensitive containment.
    assert.strictEqual(
      isInsideDir("C:\\Data\\MEDIA\\renders", "c:\\data\\media", path.win32, "win32"),
      true,
    );
    assert.throws(
      () => validateRendersDir("C:\\Data\\MEDIA\\renders", {
        path: path.win32, platform: "win32", mediaDir: "c:\\data\\media", analysisDir: "c:\\data\\analysis",
        fs: { mkdirSync: () => {}, statSync: () => ({ isDirectory: () => true }), realpathSync: (p) => p, writeFileSync: () => {}, readFileSync: () => "ok", rmSync: () => {} },
      }),
      /overlap the media/,
    );
    // Junction/symlink into the media tree is rejected via realpath.
    const linkPath = path.join(tmpDir, "renders-link");
    try {
      fs.symlinkSync(paths.MEDIA_DIR, linkPath, "junction");
      assert.throws(
        () => validateRendersDir(linkPath, { mediaDir: paths.MEDIA_DIR, analysisDir: paths.ANALYSIS_CACHE_DIR }),
        /overlap the media/,
      );
    } catch (err) {
      if (!/overlap/.test(err.message) && err.code !== "EPERM") throw err;
    }
    // Legacy reference without fingerprint is unverified, relink refuses.
    const refPath = path.join(tmpDir, "legacy.mp4");
    fs.writeFileSync(refPath, Buffer.alloc(64, 2));
    const legacy = { id: "vod_legacy", importMode: "reference", sourcePath: refPath, sourceSize: 64 };
    assert.strictEqual(checkVodSource(legacy, { mediaDir: paths.MEDIA_DIR }).status, "unverified");
    assert.throws(() => validateRelinkCandidate(legacy, refPath, {}), /cannot be verified/);
    // Copy with recorded fingerprint: tampered copy is changed.
    const { computePartialFingerprint } = require("../../electron/vodMedia");
    const copyPath = path.join(paths.MEDIA_DIR, "copy.mp4");
    fs.writeFileSync(copyPath, Buffer.alloc(64, 2));
    const copyRecord = {
      id: "vod_copy", importMode: "copy", storedPath: copyPath,
      sourceSize: 64, sourceFingerprint: computePartialFingerprint(copyPath, fs).fingerprint,
    };
    assert.strictEqual(checkVodSource(copyRecord, { mediaDir: paths.MEDIA_DIR }).status, "ok");
    fs.writeFileSync(copyPath, Buffer.alloc(64, 7));
    assert.strictEqual(checkVodSource(copyRecord, { mediaDir: paths.MEDIA_DIR }).status, "changed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P2 setup drive single-flight and stale folder recreation", async () => {
  const { registerColabIpc } = require("../../electron/ipc/colabIpc");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-setup-audit-"));
  const handlers = new Map();
  const fake = makeFakeDriveFetch();
  let driveSettings = { enabled: false, folderId: "gone-folder", archiveFolderId: "gone-archive" };
  const oauth = {
    getAuthStatus: () => ({ configured: true, authenticated: true, driveScopeGranted: true, clientId: "123-abc.apps.googleusercontent.com" }),
    getDriveSettings: () => ({ ...driveSettings }),
    saveDriveSettings: (patch) => { driveSettings = { ...driveSettings, ...patch }; return { ...driveSettings }; },
    startInteractiveAuth: async () => { throw new Error("must not sign in again"); },
    getDriveAccessToken: async () => "tok",
    getValidAccessToken: async () => "tok",
  };
  const runnerStub = { getAnyActiveJob: () => null, isJobActive: () => false, cleanupAll: async () => {} };
  try {
    registerColabIpc({
      ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
      paths: { DATA_DIR: tmpDir, ANALYSIS_CACHE_DIR: path.join(tmpDir, "vod-analysis"), RENDERS_DIR: path.join(tmpDir, "renders") },
      shell: { openExternal: async () => {} },
      sendToRenderer: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
      safeStorage: { isEncryptionAvailable: () => true },
      registry: null,
      colabOAuth: oauth,
      colabRunner: runnerStub,
      colabCliRunner: runnerStub,
      colabCli: { checkWslAvailable: async () => ({ available: false }) },
      driveFetch: fake.fetchFn,
    });
    const [first, second] = await Promise.all([
      handlers.get("colab:setup-drive")(),
      handlers.get("colab:setup-drive")(),
    ]);
    assert.strictEqual(first.ready, true, JSON.stringify(first.issues));
    assert.strictEqual(second.archiveFolderId, first.archiveFolderId, "concurrent setup shares one run");
    assert.notStrictEqual(first.folderId, "gone-folder", "stale backup folder recreated");
    assert.notStrictEqual(first.archiveFolderId, "gone-archive", "stale archive folder recreated");
    assert.strictEqual(fake.folders.size, 2, "stale archive folder adopted by name, backup created, no duplicates");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test("Review edits: drag-shift snaps to speech onset, clamps to neighbours, offset persists on card", () => {
  const u = require("../../shared/subtitleUtils");
  const cards = [
    { id: "a", start_sec: 10, end_sec: 11, text: "halo dunia", source: "ai", timing_corrected: true,
      words: [{ word: "halo", start_sec: 10, end_sec: 10.4 }, { word: "dunia", start_sec: 10.5, end_sec: 11 }] },
    { id: "b", start_sec: 12, end_sec: 13, text: "gas", source: "ai", timing_corrected: true,
      words: [{ word: "gas", start_sec: 12, end_sec: 13 }] },
  ];
  const onsets = u.collectSpeechOnsets(cards, [{ start_sec: 10.5, end_sec: 11, text: "x" }]);
  assert.deepStrictEqual(onsets, [10, 10.5, 12]);
  // Drag +0.42: desired start 10.42 snaps to onset 10.5 within 0.25s.
  const snapped = u.shiftSubtitleCard(cards, "a", 0.42, { onsets });
  assert.strictEqual(snapped.snappedToSec, 10.5);
  assert.strictEqual(snapped.cards[0].start_sec, 10.5);
  assert.strictEqual(snapped.cards[0].end_sec, 11.5);
  assert.strictEqual(snapped.cards[0].words[1].start_sec, 11);
  assert.strictEqual(snapped.cards[0].timing_offset_sec, 0.5);
  // No snap outside threshold; clamp at neighbour (b starts 12, dur 1).
  const clamped = u.shiftSubtitleCard(snapped.cards, "a", 5, { onsets: [] });
  assert.strictEqual(clamped.cards[0].start_sec, 11);
  assert.strictEqual(clamped.cards[0].timing_offset_sec, 1);
  // Offset survives clone (review_state channel) and handoff projection.
  assert.strictEqual(u.cloneSubtitleCards(clamped.cards)[0].timing_offset_sec, 1);
  const projected = u.projectSubtitleCardsForHandoff(clamped.cards, 9, 14);
  assert.strictEqual(projected[0].start_sec, 2);
  assert.strictEqual(projected[0].timing_offset_sec, 1);
  // Shifting back to origin clears the offset record.
  const back = u.shiftSubtitleCard(clamped.cards, "a", -1, { onsets: [] });
  assert.strictEqual(back.cards[0].timing_offset_sec, undefined);
});

test("Review edits: per-word edit preserves timing, records word_edits, export uses edited text", () => {
  const u = require("../../shared/subtitleUtils");
  const cards = [
    { id: "a", start_sec: 10, end_sec: 11, text: "halo dunia", source: "ai", timing_corrected: true,
      words: [{ word: "halo", start_sec: 10, end_sec: 10.4 }, { word: "dunia", start_sec: 10.5, end_sec: 11 }] },
  ];
  const edited = u.applyWordEdit(cards, "a", 1, "semua");
  assert.strictEqual(edited[0].text, "halo semua");
  assert.strictEqual(edited[0].words[1].word, "semua");
  assert.strictEqual(edited[0].words[1].start_sec, 10.5);
  assert.deepStrictEqual(edited[0].word_edits, { 1: { text: "semua", original: "dunia" } });
  assert.deepStrictEqual(u.cloneSubtitleCards(edited)[0].word_edits, edited[0].word_edits);
  const projected = u.projectSubtitleCardsForHandoff(edited, 9, 12);
  assert.strictEqual(projected[0].text, "HALO SEMUA");
  assert.strictEqual(projected[0].words[1].word, "SEMUA");
  // Re-edit keeps original; editing back clears the record.
  const reEdited = u.applyWordEdit(edited, "a", 1, "kawan");
  assert.strictEqual(reEdited[0].word_edits[1].original, "dunia");
  assert.strictEqual(u.applyWordEdit(reEdited, "a", 1, "dunia")[0].word_edits, undefined);
  assert.throws(() => u.applyWordEdit(cards, "a", 0, "dua kata"), /single/);
  assert.throws(() => u.applyWordEdit(cards, "a", 5, "x"), /no timed word/);
});

test("Review edits: hook kinetic constants, word state/timings, no hook outline in preview", () => {
  const u = require("../../shared/subtitleUtils");
  assert.strictEqual(u.hookWordKineticState(0, 0).visible, true);
  assert.strictEqual(u.hookWordKineticState(2, 0.1).visible, false);
  const mid = u.hookWordKineticState(0, u.HOOK_KINETIC.popMs / 1000);
  assert.strictEqual(mid.scale, 1);
  assert.strictEqual(mid.translateYPx, 0);
  assert.strictEqual(mid.opacity, 1);
  const timings = u.buildHookWordTimings("gas sekarang juga", 1.5);
  assert.deepStrictEqual(timings.map((t) => t.start_sec), [0, 0.09, 0.18]);
  assert.strictEqual(timings[2].end_sec, 1.5);
  const cropSrc = fs.readFileSync(path.join(__dirname, "../../src/app/components/review/CropGuide916.jsx"), "utf8");
  assert.ok(!cropSrc.includes("WebkitTextStroke: '7px"), "hook must not carry black outline");
  assert.ok(cropSrc.includes("hookWordKineticState"));
  assert.ok(cropSrc.includes("preview-hook-word"));
});

test("Review edits: edit markers annotate/toggle and UI wiring is present", () => {
  const e = require("../../shared/editedTimeline");
  const events = [
    { kind: "sfx", sfx_kind: "pop", at_sec: 2 },
    { kind: "zoom", at_sec: 5 },
  ];
  const annotated = e.annotateEditMarkers(events, ["sfx:pop@2.000"]);
  assert.strictEqual(annotated[0].enabled, false);
  assert.strictEqual(annotated[1].enabled, true);
  assert.deepStrictEqual(e.toggleEditMarker(["sfx:pop@2.000"], "sfx:pop@2.000"), []);
  assert.deepStrictEqual(e.toggleEditMarker([], "zoom@5.000"), ["zoom@5.000"]);
  const trimSrc = fs.readFileSync(path.join(__dirname, "../../src/app/components/review/TrimTimeline.jsx"), "utf8");
  assert.ok(trimSrc.includes("timeline-edit-marker"));
  assert.ok(trimSrc.includes("onShiftSubtitleCard"));
  const panelSrc = fs.readFileSync(path.join(__dirname, "../../src/app/components/review/SubtitleEditorPanel.jsx"), "utf8");
  assert.ok(panelSrc.includes("word-edit-input"));
  assert.ok(panelSrc.includes("applyWordEdit"));
  const wsSrc = fs.readFileSync(path.join(__dirname, "../../src/app/views/HighlightReviewWorkspace.jsx"), "utf8");
  for (const key of ["disabled_edit_markers", "disabled_sfx_times_sec", "subtitle_timing_offsets", "hook_kinetic", "hook_words", "sfx_enabled"]) {
    assert.ok(wsSrc.includes(key), `export payload missing ${key}`);
  }
});


test("Manual cut: cut anywhere, ripple delete, piece edge trim, export/persistence parity, UI wiring", () => {
  const e = require("../../shared/editedTimeline");
  const base = { trimStartSec: 10, trimEndSec: 40, hookText: "H", subtitleCards: [{ id: "a", start_sec: 10, end_sec: 40, text: "x" }] };
  const tl = e.buildEditedTimeline(base); // hook 1.5 + one piece 10-40
  assert.deepStrictEqual(tl.render_segments, [{ start_sec: 10, end_sec: 40 }]);

  // Cut anywhere: 0.2s into the piece works (old 0.4s guard refused).
  const nearEdge = e.splitRenderSegmentAt(tl, 1.7);
  assert.deepStrictEqual(nearEdge, [{ start_sec: 10, end_sec: 10.2 }, { start_sec: 10.2, end_sec: 40 }]);
  // No cut on the hook or exactly on a piece boundary.
  assert.strictEqual(e.splitRenderSegmentAt(tl, 0.5), null);
  assert.strictEqual(e.splitRenderSegmentAt(tl, 1.5), null);
  // Mid cut, then cut again inside the second piece.
  const cut1 = e.splitRenderSegmentAt(tl, 16.5); // source 25
  const tl2 = e.buildEditedTimeline({ ...base, customRenderSegments: cut1 });
  const cut2 = e.splitRenderSegmentAt(tl2, 21.5); // source 30
  assert.strictEqual(cut2.length, 3);

  // Ripple delete: gap closes, total shrinks by the piece, pieces stay
  // contiguous on the edited timeline.
  const afterDel = e.deleteRenderSegmentAt(cut2, 1); // remove 25-30
  const tlDel = e.buildEditedTimeline({ ...base, customRenderSegments: afterDel });
  assert.strictEqual(tlDel.totalEditedSec, tl.totalEditedSec - 5);
  assert.strictEqual(tlDel.renderSegOffsets[1].edited_start_sec, tlDel.renderSegOffsets[0].edited_end_sec);

  // Piece-at-playhead lookup (hook = null).
  assert.strictEqual(e.renderSegmentIndexAtEditedSec(tlDel, 0.5), null);
  assert.strictEqual(e.renderSegmentIndexAtEditedSec(tlDel, 20), 1);

  // Edge trim: shrink, extend into gap, clamp at neighbour / bounds /
  // min duration, no-op and invalid return null (no undo entry).
  const pieces = [{ start_sec: 10, end_sec: 20 }, { start_sec: 25, end_sec: 40 }];
  assert.deepStrictEqual(e.trimRenderSegmentEdge(pieces, 0, "end", 18)[0], { start_sec: 10, end_sec: 18 });
  assert.deepStrictEqual(e.trimRenderSegmentEdge(pieces, 0, "end", 23)[0], { start_sec: 10, end_sec: 23 });
  assert.deepStrictEqual(e.trimRenderSegmentEdge(pieces, 0, "end", 30)[0], { start_sec: 10, end_sec: 25 });
  assert.deepStrictEqual(e.trimRenderSegmentEdge(pieces, 1, "start", 5)[1], { start_sec: 20, end_sec: 40 });
  assert.deepStrictEqual(
    e.trimRenderSegmentEdge(pieces, 1, "end", 99, { boundsEndSec: 40 }), null,
  );
  assert.deepStrictEqual(e.trimRenderSegmentEdge(pieces, 0, "start", 19.99)[0], { start_sec: 19.9, end_sec: 20 });
  assert.strictEqual(e.trimRenderSegmentEdge(pieces, 0, "end", 20), null);
  assert.strictEqual(e.trimRenderSegmentEdge(pieces, 9, "end", 20), null);
  assert.strictEqual(e.trimRenderSegmentEdge(pieces, 0, "middle", 20), null);
  // Trimmed pieces rebuild preview identically (parity source of truth).
  const trimmed = e.trimRenderSegmentEdge(pieces, 0, "end", 18);
  const tlTrim = e.buildEditedTimeline({ ...base, customRenderSegments: trimmed });
  assert.deepStrictEqual(tlTrim.render_segments, trimmed);

  // Persistence: custom_render_segments survives save payload + reload merge.
  const rp = require("../../src/app/utils/reviewPersistence");
  const cand = { id: "c1", status: "APPROVED", custom_render_segments: cut2 };
  const payload = rp.buildReviewStatePayload("job1", [cand]);
  const saved = JSON.stringify(payload);
  assert.ok(saved.includes("custom_render_segments"), "save payload keeps cut pieces");
  const merged = rp.mergeLoadedCandidatesWithLocalEdits([{ id: "c1", status: "PENDING" }], [cand], new Set(["c1"]));
  assert.deepStrictEqual(merged[0].custom_render_segments, cut2);

  // Export parity: handoff buildEditedTimeline must receive the pieces.
  const wsSrc = fs.readFileSync(path.join(__dirname, "../../src/app/views/HighlightReviewWorkspace.jsx"), "utf8");
  const exportBlock = wsSrc.slice(wsSrc.indexOf("approved_candidates:"));
  assert.ok(exportBlock.includes("customRenderSegments: c.custom_render_segments"),
    "export payload render_segments must come from manual cut pieces");
  assert.ok(wsSrc.includes('lower === "c"'), "C cuts at playhead");
  assert.ok(wsSrc.includes('"Delete"'), "Del ripple-deletes selected piece");
  assert.ok(wsSrc.includes("onCutAtPlayhead={handleSplitSegmentAtPlayhead}"));
  assert.ok(wsSrc.includes("onTrimSegmentEdge={handleTrimSegmentEdge}"));

  // UI: player cut button + preview context menu wiring, timeline Cut
  // button and draggable piece edges render.
  const MasterPlayer = loadJsxComponentForTest("../../src/app/components/review/MasterPlayer.jsx");
  const mpHtml = renderToStaticMarkup(React.createElement(MasterPlayer, {
    src: "file:///tmp/test.mp4", editedTimeline: tl,
    onCutAtPlayhead: () => {}, onDeleteSegmentAtPlayhead: () => {},
  }));
  assert.ok(mpHtml.includes('data-testid="player-cut-btn"'));
  const mpSrc = fs.readFileSync(path.join(__dirname, "../../src/app/components/review/MasterPlayer.jsx"), "utf8");
  assert.ok(mpSrc.includes("preview-cut-menu") && mpSrc.includes("onContextMenu"));
  const TrimTimeline = loadJsxComponentForTest("../../src/app/components/review/TrimTimeline.jsx");
  const tlHtml = renderToStaticMarkup(React.createElement(TrimTimeline, {
    currentSec: 26, totalDurationSec: 100, originalStartSec: 10, originalEndSec: 40,
    trimStartSec: 10, trimEndSec: 40, editedTimeline: tl2, editedTimeSec: 5,
    onTrimChange: () => {}, onSeek: () => {}, onSeekEdited: () => {},
    onSplitSegment: () => {}, onDeleteSegment: () => {}, onTrimSegmentEdge: () => {},
  }));
  assert.ok(tlHtml.includes('data-testid="timeline-split-btn"') && tlHtml.includes("Cut"));
  assert.ok(tlHtml.includes('data-testid="timeline-seg-edge-start"'));
  assert.ok(tlHtml.includes('data-testid="timeline-seg-edge-end"'));
});


// ---- UIUX P1 Highlight Review (appended) -------------------------------
test("UIUX P1: timeline fit default, lane labels, honest audio strip, BGM lane, empty state", () => {
  const TrimTimeline = loadJsxComponentForTest("../../src/app/components/review/TrimTimeline.jsx");
  const { buildEditedTimeline } = require("../../shared/editedTimeline");
  const tl = buildEditedTimeline({
    trimStartSec: 10, trimEndSec: 40, hookText: "KENAPA?",
    subtitleCards: [{ id: "s1", start_sec: 10, end_sec: 40, text: "halo" }],
  });
  const html = renderToStaticMarkup(React.createElement(TrimTimeline, {
    currentSec: 12, totalDurationSec: 100, originalStartSec: 10, originalEndSec: 40,
    trimStartSec: 10, trimEndSec: 40, editedTimeline: tl, editedTimeSec: 2,
    candidateId: "c1", hasCandidate: true,
    bgmFilename: "lagu.mp3", bgmDurationSec: 95,
    onTrimChange: () => {}, onSeek: () => {}, onSeekEdited: () => {},
    onShiftSubtitleCard: () => {}, onRetimeSubtitleCard: () => {},
  }));
  assert.ok(html.includes('data-testid="timeline-fit-btn"'), "fit button");
  assert.ok(html.includes('data-testid="timeline-follow-btn"'), "follow playhead toggle");
  assert.ok(html.includes("1x"), "zoom default fit 1x");
  for (const lane of ["Video", "Subtitle", "Trim", "Musik"]) {
    assert.ok(html.includes(`>${lane}<`), `lane label ${lane}`);
  }
  assert.ok(html.includes("Audio: data peak belum tersedia"), "honest audio empty strip");
  assert.ok(!html.includes("Illustrative waveform"), "no fake waveform label");
  assert.ok(html.includes('data-testid="bgm-filename-chip"') && html.includes("lagu.mp3"), "BGM filename chip");
  assert.ok(html.includes("Ducking otomatis saat render"), "BGM volume honestly disabled");
  assert.ok(html.includes('data-testid="timeline-subtitle-handle"'), "visible subtitle drag handles");
  const src = fs.readFileSync(path.join(__dirname, "../../src/app/components/review/TrimTimeline.jsx"), "utf8");
  assert.ok(!src.includes("waveformBars"), "fake waveform generator removed");
  assert.ok(src.includes("timeline-drag-readout"), "drag readout");
  const empty = renderToStaticMarkup(React.createElement(TrimTimeline, { hasCandidate: false }));
  assert.ok(empty.includes('data-testid="timeline-empty"'), "honest timeline empty state");
  assert.ok(empty.includes("Belum ada kandidat dipilih"));
});

test("UIUX P1: workspace in-flow panel, undo/redo, save indicator, status region, shortcut help", () => {
  const ws = fs.readFileSync(path.join(__dirname, "../../src/app/views/HighlightReviewWorkspace.jsx"), "utf8");
  // In-flow panel pushes preview, never overlays it.
  assert.ok(ws.includes('data-testid="inspector-panel"'));
  assert.ok(ws.includes("ResizablePanelGroup"), "resizable candidate/preview/inspector/timeline");
  assert.ok(ws.includes('orientation="vertical"') && ws.includes('orientation="horizontal"'));
  assert.ok(ws.includes("CommandDialog"), "command palette");
  assert.ok(ws.includes('data-testid="command-palette-btn"'));
  assert.ok(!ws.includes("inspectorDrawer"), "overlay drawer style removed");
  assert.ok(!ws.includes("translateX(calc(100%"), "no overlay drawer transform");
  for (const label of ["Subtitle", "Dialog", "Akustik", "Sintesis", "Hook"]) {
    assert.ok(ws.includes(`label: "${label}"`), `rail label ${label}`);
  }
  // Visible undo/redo + coalesced history per gesture.
  assert.ok(ws.includes('data-testid="review-undo-btn"'));
  assert.ok(ws.includes('data-testid="review-redo-btn"'));
  assert.ok(ws.includes("historyCoalesceRef"));
  for (const key of ["trim:", "crop:", "hook:", "notes:", "subtitle-style:", "subtitle-retime:"]) {
    assert.ok(ws.includes(key), `coalesce key ${key}`);
  }
  // Segment selection cleared on candidate switch.
  const selectBlock = ws.slice(ws.indexOf("const handleSelectCandidate"));
  assert.ok(selectBlock.slice(0, 600).includes("setSelectedSegIndex(null)"));
  // Global save indicator + loading + persistence error visible in header.
  assert.ok(ws.includes('data-testid="review-save-indicator"'));
  assert.ok(ws.includes("Gagal menyimpan"));
  assert.ok(ws.includes('data-testid="review-loading"'));
  assert.ok(ws.includes("Memuat data review"));
  // Single dismissible status region.
  assert.ok(ws.includes('data-testid="review-status-region"'));
  assert.ok(ws.includes("dismissNotice"));
  assert.ok(ws.includes("Tutup pemberitahuan"));
  // Contextual analyze CTA + BGM chip + shortcut help dialog.
  assert.ok(ws.includes('data-testid="header-analyze-cta"'));
  assert.ok(ws.includes('data-testid="bgm-header-chip"'));
  assert.ok(ws.includes('data-testid="shortcut-help-dialog"'));
  assert.ok(ws.includes('e.key === "?"'));
  // Semantic QA colors (not monochrome theme tokens).
  assert.ok(ws.includes('"#22c55e"') && ws.includes('"#ef4444"'));
  assert.ok(ws.includes("QA Lolos") && ws.includes("QA Gagal"));
  // shadcn components from existing src/app/components/ui.
  for (const imp of ["ui/dialog", "ui/skeleton", "ui/badge", "ui/button", "ui/dropdown-menu", "ui/tooltip", "ui/progress", "ui/resizable", "ui/command", "ui/alert", "ui/separator"]) {
    assert.ok(ws.includes(imp), `shadcn import ${imp}`);
  }
  const tlSrc = fs.readFileSync(path.join(__dirname, "../../src/app/components/review/TrimTimeline.jsx"), "utf8");
  for (const imp of ["../ui/button", "../ui/slider", "../ui/switch", "../ui/context-menu", "../ui/alert-dialog"]) {
    assert.ok(tlSrc.includes(imp), `shadcn import ${imp}`);
  }
});

test("UIUX P1: Space after Approve plays, one-row player controls, collapsible preset, active word contrast", () => {
  const queue = fs.readFileSync(path.join(__dirname, "../../src/app/components/review/CandidateQueue.jsx"), "utf8");
  assert.ok(queue.includes("e.currentTarget.blur()"), "approve/reject blur so Space plays");
  assert.ok(queue.includes("Setujui") && queue.includes("Momen Kandidat"));
  assert.ok(queue.includes('data-testid="empty-analyze-colab"'), "empty-state analyze CTA");
  const player = fs.readFileSync(path.join(__dirname, "../../src/app/components/review/MasterPlayer.jsx"), "utf8");
  assert.ok(player.includes('data-testid="player-more-controls-btn"'));
  assert.ok(player.includes('data-testid="player-secondary-controls"'));
  assert.ok(player.includes("showMoreControls"));
  assert.ok(player.includes("../ui/toggle-group"), "toggle group mode/speed");
  const preset = fs.readFileSync(path.join(__dirname, "../../src/app/components/review/ReferencePresetPanel.jsx"), "utf8");
  assert.ok(preset.includes('data-testid="preset-expand-btn"'));
  assert.ok(preset.includes('data-testid="preset-collapsed-summary"'));
  assert.ok(preset.includes("../ui/popover"), "popover preset elements");
  const CropGuide916 = loadJsxComponentForTest("../../src/app/components/review/CropGuide916.jsx");
  const html = renderToStaticMarkup(React.createElement(CropGuide916, {
    showOverlay: true,
    activeSubtitleCard: {
      id: "w1", start_sec: 1, end_sec: 4, text: "satu dua",
      words: [
        { word: "satu", start_sec: 1, end_sec: 2 },
        { word: "dua", start_sec: 2, end_sec: 4 },
      ],
    },
    activeWordIndex: 0,
  }));
  assert.ok(html.includes('data-testid="live-subtitle-active-word"'));
  assert.ok(html.includes("rgba(0, 0, 0, 0.88)"), "active word dark pill contrast");
});

// Summary runner
(async () => {
  let passed = 0;
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`  PASS  ${name}`);
      passed++;
    } catch (err) {
      console.error(`  FAIL  ${name}`);
      console.error(`        ${err.message}`);
      failed++;
    }
  }
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
})();

