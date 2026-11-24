/**
 * Node.js tests for the Electron main-process helpers.
 * These run without launching a BrowserWindow - they test the pure logic
 * in main.js by requiring the helper functions in isolation.
 *
 * Run: node tests/electron/run_tests.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

// ---- Inline the helper functions from main.js so we can test them without
//      booting Electron (app.getPath() is unavailable outside Electron).

function parseProbedMeta(raw) {
  const videoStream = (raw.streams || []).find((s) => s.codec_type === 'video');
  const audioStream = (raw.streams || []).find((s) => s.codec_type === 'audio');
  const fmt = raw.format || {};
  if (!videoStream) throw new Error('No video stream found in file');
  let fps = null;
  const rFrameRate = videoStream.r_frame_rate || videoStream.avg_frame_rate;
  if (rFrameRate && rFrameRate.includes('/')) {
    const [n, d] = rFrameRate.split('/').map(Number);
    if (d !== 0) fps = Math.round((n / d) * 100) / 100;
  }
  return {
    duration: parseFloat(fmt.duration) || parseFloat(videoStream.duration) || null,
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
    if (fs.existsSync(regFile)) return JSON.parse(fs.readFileSync(regFile, 'utf8'));
  } catch {}
  return { version: 1, vods: [] };
}

function saveRegistry(reg, regFile) {
  const tmp = regFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2), 'utf8');
  fs.renameSync(tmp, regFile);
}

function computeHeaderFingerprint(filePath) {
  const BUF = 1024 * 1024;
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(BUF);
  const bytesRead = fs.readSync(fd, buf, 0, BUF, 0);
  fs.closeSync(fd);
  return crypto.createHash('sha256').update(buf.subarray(0, bytesRead)).digest('hex');
}

function computeFullSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function checkDuplicate(filePath, reg) {
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const headerFingerprint = computeHeaderFingerprint(filePath);

  const candidates = reg.vods.filter((v) => {
    const vSize = v.meta?.fileSize || v.fileSize;
    return vSize === fileSize || (v.headerFingerprint && v.headerFingerprint === headerFingerprint);
  });

  if (candidates.length === 0) return { duplicate: false };

  const fullSha256 = await computeFullSha256(filePath);
  for (const candidate of candidates) {
    let candidateSha = candidate.sha256;
    if (!candidateSha && candidate.storedPath && fs.existsSync(candidate.storedPath)) {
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
    throw new Error('Destination path escapes media directory');
  }
}

function assertSafeDataPath(targetPath, dataDir) {
  if (!targetPath) return;
  const resolved = path.resolve(targetPath);
  const base = path.resolve(dataDir);
  if (!resolved.startsWith(base + path.sep) && resolved !== base) {
    throw new Error('Target path escapes application data directory');
  }
}

function assertSafeJobId(jobId) {
  if (typeof jobId !== 'string' || !/^job_[a-zA-Z0-9_-]+$/.test(jobId)) {
    throw new Error(`Invalid job ID: ${jobId}`);
  }
}

function terminateProcessTree(worker) {
  if (!worker || !worker.pid) return;
  worker.terminated = true;
  if (typeof worker.kill === 'function') {
    try { worker.kill(); } catch {}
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

console.log('\nElectron helper unit tests\n');

// parseProbedMeta
test('parseProbedMeta: extracts video fields', () => {
  const raw = {
    streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1' }],
    format: { duration: '120.5', size: '500000000', format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
  };
  const meta = parseProbedMeta(raw);
  assert.strictEqual(meta.width, 1920);
  assert.strictEqual(meta.height, 1080);
  assert.strictEqual(meta.fps, 30);
  assert.strictEqual(meta.videoCodec, 'h264');
  assert.ok(meta.duration > 0);
});

test('parseProbedMeta: handles 29.97 fps fraction', () => {
  const raw = {
    streams: [{ codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, r_frame_rate: '30000/1001' }],
    format: { duration: '60', size: '1000', format_name: 'matroska,webm' },
  };
  const meta = parseProbedMeta(raw);
  assert.ok(meta.fps > 29 && meta.fps < 30, `fps was ${meta.fps}`);
});

test('parseProbedMeta: extracts audio fields when present', () => {
  const raw = {
    streams: [
      { codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, r_frame_rate: '60/1' },
      { codec_type: 'audio', codec_name: 'aac', channels: 2, sample_rate: '48000' },
    ],
    format: { duration: '30', size: '100000', format_name: 'mp4' },
  };
  const meta = parseProbedMeta(raw);
  assert.strictEqual(meta.audioCodec, 'aac');
  assert.strictEqual(meta.audioChannels, 2);
  assert.strictEqual(meta.audioSampleRate, 48000);
});

test('parseProbedMeta: null audio when no audio stream', () => {
  const raw = {
    streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '25/1' }],
    format: { duration: '10', size: '5000', format_name: 'mp4' },
  };
  const meta = parseProbedMeta(raw);
  assert.strictEqual(meta.audioCodec, null);
  assert.strictEqual(meta.audioChannels, null);
});

test('parseProbedMeta: throws when no video stream', () => {
  const raw = { streams: [{ codec_type: 'audio', codec_name: 'mp3' }], format: {} };
  assert.throws(() => parseProbedMeta(raw), /No video stream/);
});

// Registry
test('loadRegistry: returns default on missing file', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const regFile = path.join(tmpDir, 'vod-registry.json');
  const reg = loadRegistry(regFile);
  assert.deepStrictEqual(reg, { version: 1, vods: [] });
  fs.rmSync(tmpDir, { recursive: true });
});

test('saveRegistry and loadRegistry: round-trip', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const regFile = path.join(tmpDir, 'vod-registry.json');
  const reg = { version: 1, vods: [{ id: 'vod_001', originalName: 'test.mp4', status: 'imported' }] };
  saveRegistry(reg, regFile);
  const loaded = loadRegistry(regFile);
  assert.strictEqual(loaded.vods[0].id, 'vod_001');
  fs.rmSync(tmpDir, { recursive: true });
});

test('saveRegistry: corrupted file returns default on next load', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const regFile = path.join(tmpDir, 'vod-registry.json');
  fs.writeFileSync(regFile, 'NOT JSON }{{{', 'utf8');
  const reg = loadRegistry(regFile);
  assert.deepStrictEqual(reg, { version: 1, vods: [] });
  fs.rmSync(tmpDir, { recursive: true });
});

// fileFingerprint
test('fileFingerprint: same content produces same hash', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const f1 = path.join(tmpDir, 'a.bin');
  const f2 = path.join(tmpDir, 'b.bin');
  const data = crypto.randomBytes(2048);
  fs.writeFileSync(f1, data);
  fs.writeFileSync(f2, data);
  assert.strictEqual(fileFingerprint(f1), fileFingerprint(f2));
  fs.rmSync(tmpDir, { recursive: true });
});

test('fileFingerprint: different content produces different hash', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const f1 = path.join(tmpDir, 'a.bin');
  const f2 = path.join(tmpDir, 'b.bin');
  fs.writeFileSync(f1, crypto.randomBytes(2048));
  fs.writeFileSync(f2, crypto.randomBytes(2048));
  assert.notStrictEqual(fileFingerprint(f1), fileFingerprint(f2));
  fs.rmSync(tmpDir, { recursive: true });
});

// assertSafeDest
test('assertSafeDest: valid path inside media dir passes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const mediaDir = path.join(tmpDir, 'media');
  const dest = path.join(mediaDir, 'sub', 'file.mp4');
  // Should not throw.
  assertSafeDest(dest, mediaDir);
  fs.rmSync(tmpDir, { recursive: true });
});

test('assertSafeDest: path traversal is rejected', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const mediaDir = path.join(tmpDir, 'media');
  const malicious = path.join(mediaDir, '..', '..', 'etc', 'passwd');
  assert.throws(() => assertSafeDest(malicious, mediaDir), /escapes media directory/);
  fs.rmSync(tmpDir, { recursive: true });
});

test('assertSafeDataPath: valid path inside data dir passes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const target = path.join(tmpDir, 'media', 'test.mp4');
  assertSafeDataPath(target, tmpDir);
  fs.rmSync(tmpDir, { recursive: true });
});

test('assertSafeDataPath: path traversal is rejected', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const malicious = path.join(tmpDir, '..', 'escaped.txt');
  assert.throws(() => assertSafeDataPath(malicious, tmpDir), /escapes application data directory/);
  fs.rmSync(tmpDir, { recursive: true });
});

// assertSafeJobId tests (Task 01)
test('assertSafeJobId: valid job IDs pass', () => {
  assert.doesNotThrow(() => assertSafeJobId('job_vod1_123456'));
  assert.doesNotThrow(() => assertSafeJobId('job_abc-def_ghi-789'));
  assert.doesNotThrow(() => assertSafeJobId('job_test_VOD_001'));
});

test('assertSafeJobId: empty or non-string IDs rejected', () => {
  assert.throws(() => assertSafeJobId(''), /Invalid job ID/);
  assert.throws(() => assertSafeJobId(null), /Invalid job ID/);
  assert.throws(() => assertSafeJobId(undefined), /Invalid job ID/);
  assert.throws(() => assertSafeJobId(12345), /Invalid job ID/);
});

test('assertSafeJobId: relative and parent traversal rejected', () => {
  assert.throws(() => assertSafeJobId('../job_123'), /Invalid job ID/);
  assert.throws(() => assertSafeJobId('../../etc/passwd'), /Invalid job ID/);
  assert.throws(() => assertSafeJobId('job_123/../../escaped'), /Invalid job ID/);
});

test('assertSafeJobId: Windows style traversal rejected', () => {
  assert.throws(() => assertSafeJobId('..\\job_123'), /Invalid job ID/);
  assert.throws(() => assertSafeJobId('job_123\\..\\..\\escaped'), /Invalid job ID/);
});

test('assertSafeJobId: absolute paths rejected', () => {
  assert.throws(() => assertSafeJobId('/job_123'), /Invalid job ID/);
  assert.throws(() => assertSafeJobId('C:\\job_123'), /Invalid job ID/);
});

test('assertSafeJobId: special shell characters rejected', () => {
  assert.throws(() => assertSafeJobId('job_123;rm -rf'), /Invalid job ID/);
  assert.throws(() => assertSafeJobId('job_123&calc'), /Invalid job ID/);
  assert.throws(() => assertSafeJobId('job_123$FOO'), /Invalid job ID/);
  assert.throws(() => assertSafeJobId('job 123'), /Invalid job ID/);
});

// Worker lifecycle tests (Task 02)
test('worker lifecycle: terminateProcessTree handles null and dead workers safely', () => {
  assert.doesNotThrow(() => terminateProcessTree(null));
  assert.doesNotThrow(() => terminateProcessTree({}));
  assert.doesNotThrow(() => terminateProcessTree({ pid: 0 }));
});

test('worker lifecycle: terminateAllWorkers cleans up multiple active workers', () => {
  const map = new Map();
  const w1 = { pid: 1001, kill: () => { w1.killed = true; } };
  const w2 = { pid: 1002, kill: () => { w2.killed = true; } };
  map.set('job_1', w1);
  map.set('job_2', w2);

  assert.strictEqual(map.size, 2);
  terminateAllWorkers(map);
  assert.strictEqual(map.size, 0);
  assert.strictEqual(w1.terminated, true);
  assert.strictEqual(w2.terminated, true);
});

test('worker lifecycle: repeated terminateAllWorkers is idempotent', () => {
  const map = new Map();
  assert.doesNotThrow(() => terminateAllWorkers(map));
  assert.doesNotThrow(() => terminateAllWorkers(map));
  assert.strictEqual(map.size, 0);
});

// Listener isolation test (Task 05)
test('onAnalysisEvent: listener cleanup removes only specific subscriber without affecting others', () => {
  const EventEmitter = require('events');
  const mockIpc = new EventEmitter();

  function subscribe(ipc, cb) {
    const handler = (_e, msg) => cb(msg);
    ipc.on('vod:analysis-event', handler);
    return () => ipc.removeListener('vod:analysis-event', handler);
  }

  const events1 = [];
  const events2 = [];

  const unsub1 = subscribe(mockIpc, (msg) => events1.push(msg));
  const unsub2 = subscribe(mockIpc, (msg) => events2.push(msg));

  mockIpc.emit('vod:analysis-event', null, { stage: 'EVENT_1' });
  assert.strictEqual(events1.length, 1);
  assert.strictEqual(events2.length, 1);

  unsub1();

  mockIpc.emit('vod:analysis-event', null, { stage: 'EVENT_2' });
  assert.strictEqual(events1.length, 1, 'Subscriber 1 should NOT receive event after unsubscribing');
  assert.strictEqual(events2.length, 2, 'Subscriber 2 MUST continue receiving events');

  assert.doesNotThrow(() => unsub1());

  unsub2();
  mockIpc.emit('vod:analysis-event', null, { stage: 'EVENT_3' });
  assert.strictEqual(events2.length, 2, 'Subscriber 2 should NOT receive events after unsubscribing');
});

// Full SHA-256 and duplicate verification tests
test('computeFullSha256: hashes complete stream correctly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const f = path.join(tmpDir, 'sample.bin');
  const data = Buffer.from('HelloWorldFromSideAiVideoEditor');
  fs.writeFileSync(f, data);
  const expectedHash = crypto.createHash('sha256').update(data).digest('hex');
  const actualHash = await computeFullSha256(f);
  assert.strictEqual(actualHash, expectedHash);
  fs.rmSync(tmpDir, { recursive: true });
});

test('duplicate check: files sharing initial 1 MB but different remainder are NOT duplicates', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const f1 = path.join(tmpDir, 'video1.mp4');
  const f2 = path.join(tmpDir, 'video2.mp4');

  // Shared 1 MB header
  const sharedHeader = crypto.randomBytes(1024 * 1024);
  const tail1 = Buffer.from('STREAM_A_TAIL_DIFFERENT_CONTENT_11111');
  const tail2 = Buffer.from('STREAM_B_TAIL_DIFFERENT_CONTENT_22222');

  fs.writeFileSync(f1, Buffer.concat([sharedHeader, tail1]));
  fs.writeFileSync(f2, Buffer.concat([sharedHeader, tail2]));

  // Preliminary header fingerprints must match
  const hp1 = computeHeaderFingerprint(f1);
  const hp2 = computeHeaderFingerprint(f2);
  assert.strictEqual(hp1, hp2, 'Header fingerprints should match for identical 1 MB prefix');

  // Full SHA-256 must differ
  const sha1 = await computeFullSha256(f1);
  const sha2 = await computeFullSha256(f2);
  assert.notStrictEqual(sha1, sha2, 'Full SHA-256 must differ for different tail contents');

  // Register f1 in registry
  const reg = {
    version: 1,
    vods: [{
      id: 'vod_001',
      originalName: 'video1.mp4',
      storedPath: f1,
      sha256: sha1,
      headerFingerprint: hp1,
      meta: { fileSize: fs.statSync(f1).size },
    }],
  };

  // Checking f2 against reg must return duplicate: false
  const res = await checkDuplicate(f2, reg);
  assert.strictEqual(res.duplicate, false, 'Files with identical header but different body must NOT be classified as duplicate');

  fs.rmSync(tmpDir, { recursive: true });
});

test('duplicate check: byte-identical files ARE classified as duplicate', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const f1 = path.join(tmpDir, 'source.mp4');
  const f2 = path.join(tmpDir, 'copy.mp4');

  const content = crypto.randomBytes(2 * 1024 * 1024); // 2 MB
  fs.writeFileSync(f1, content);
  fs.writeFileSync(f2, content);

  const sha1 = await computeFullSha256(f1);
  const hp1 = computeHeaderFingerprint(f1);

  const reg = {
    version: 1,
    vods: [{
      id: 'vod_orig',
      originalName: 'source.mp4',
      storedPath: f1,
      sha256: sha1,
      headerFingerprint: hp1,
      meta: { fileSize: content.length },
    }],
  };

  const res = await checkDuplicate(f2, reg);
  assert.strictEqual(res.duplicate, true, 'Byte-identical content must be classified as duplicate');
  assert.strictEqual(res.vod.id, 'vod_orig');

  fs.rmSync(tmpDir, { recursive: true });
});

test('duplicate check: different file sizes are eliminated without false positive', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const f1 = path.join(tmpDir, 'small.mp4');
  const f2 = path.join(tmpDir, 'large.mp4');

  fs.writeFileSync(f1, crypto.randomBytes(1000));
  fs.writeFileSync(f2, crypto.randomBytes(2000));

  const sha1 = await computeFullSha256(f1);
  const hp1 = computeHeaderFingerprint(f1);

  const reg = {
    version: 1,
    vods: [{
      id: 'vod_small',
      originalName: 'small.mp4',
      storedPath: f1,
      sha256: sha1,
      headerFingerprint: hp1,
      meta: { fileSize: 1000 },
    }],
  };

  const res = await checkDuplicate(f2, reg);
  assert.strictEqual(res.duplicate, false);

  fs.rmSync(tmpDir, { recursive: true });
});

test('source preservation: original file stat and hash remain unmodified', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-test-'));
  const f = path.join(tmpDir, 'original.mp4');
  const data = crypto.randomBytes(5000);
  fs.writeFileSync(f, data);

  const statBefore = fs.statSync(f);
  const hashBefore = await computeFullSha256(f);

  // Run duplicate check against empty and populated registry
  await checkDuplicate(f, { version: 1, vods: [] });
  await checkDuplicate(f, {
    version: 1,
    vods: [{ id: 'other', storedPath: f, sha256: hashBefore, meta: { fileSize: 5000 } }],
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
} = require(path.join(__dirname, '../../electron/review_helpers'));

test('validateReviewState: accepts valid review state', () => {
  const valid = {
    version: 1,
    job_id: 'job_test_001',
    candidates: {
      cand_1: {
        status: 'APPROVED',
        trim_start_sec: 10.0,
        trim_end_sec: 45.0,
        crop_offset_x: 0.52,
        notes: 'High action pursuit',
      },
      cand_2: {
        status: 'REJECTED',
        trim_start_sec: 50.0,
        trim_end_sec: 75.0,
        crop_offset_x: 0.50,
      },
    },
  };
  assert.strictEqual(validateReviewState(valid), true);
});

test('validateReviewState: rejects invalid status', () => {
  const invalid = {
    version: 1,
    job_id: 'job_test_001',
    candidates: {
      cand_1: { status: 'MAYBE' },
    },
  };
  assert.throws(() => validateReviewState(invalid), /Invalid status/);
});

test('validateReviewState: rejects invalid trim bounds (trim_end <= trim_start)', () => {
  const invalid = {
    version: 1,
    job_id: 'job_test_001',
    candidates: {
      cand_1: {
        status: 'APPROVED',
        trim_start_sec: 30.0,
        trim_end_sec: 25.0,
      },
    },
  };
  assert.throws(() => validateReviewState(invalid), /must be greater than trim_start_sec/);
});

test('validateReviewState: rejects invalid crop offset', () => {
  const invalid = {
    version: 1,
    job_id: 'job_test_001',
    candidates: {
      cand_1: {
        status: 'APPROVED',
        trim_start_sec: 0.0,
        trim_end_sec: 15.0,
        crop_offset_x: 1.5,
      },
    },
  };
  assert.throws(() => validateReviewState(invalid), /between 0\.0 and 1\.0/);
});

test('validateHandoffContract: accepts valid handoff payload', () => {
  const valid = {
    job_id: 'job_test_001',
    vod_id: 'vod_123',
    source_path: 'D:/media/vod.mp4',
    source_duration_sec: 120.0,
    approved_candidates: [
      {
        candidate_id: 'cand_1',
        scenario: 'VEHICLE_PURSUIT',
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

test('validateHandoffContract: rejects empty approved candidates', () => {
  const invalid = {
    job_id: 'job_test_001',
    vod_id: 'vod_123',
    source_path: 'D:/media/vod.mp4',
    approved_candidates: [],
  };
  assert.throws(() => validateHandoffContract(invalid), /at least one approved candidate/);
});

test('validateHandoffContract: rejects candidate exceeding source duration', () => {
  const invalid = {
    job_id: 'job_test_001',
    vod_id: 'vod_123',
    source_path: 'D:/media/vod.mp4',
    approved_candidates: [
      {
        candidate_id: 'cand_1',
        trim_start_sec: 10.0,
        trim_end_sec: 150.0,
      },
    ],
  };
  assert.throws(() => validateHandoffContract(invalid, { duration: 60.0 }), /exceeds source duration/);
});

test('validateHandoffContract: rejects invalid brand layout band coordinates', () => {
  const invalid = {
    job_id: 'job_test_001',
    vod_id: 'vod_123',
    source_path: 'D:/media/vod.mp4',
    approved_candidates: [
      {
        candidate_id: 'cand_1',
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
  assert.throws(() => validateHandoffContract(invalid, { duration: 60.0 }), /top_band_px must be 460/);
});

test('resolveMediaFile: resolves registered VOD path', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-media-'));
  const dummyFile = path.join(tmpDir, 'test_vod.mp4');
  fs.writeFileSync(dummyFile, 'test-bytes');

  const reg = {
    version: 1,
    vods: [{ id: 'vod_safe_1', storedPath: dummyFile }],
  };

  const resolved = resolveMediaFile('vod-media://vod/vod_safe_1', reg, tmpDir);
  assert.strictEqual(resolved, path.resolve(dummyFile));

  fs.rmSync(tmpDir, { recursive: true });
});

test('resolveMediaFile: rejects unknown VOD ID', () => {
  const reg = { version: 1, vods: [] };
  const resolved = resolveMediaFile('vod-media://vod/nonexistent', reg, 'D:/media');
  assert.strictEqual(resolved, null);
});

test('resolveMediaFile: rejects directory traversal attacks on media endpoint', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-media-'));
  const reg = { version: 1, vods: [] };

  assert.strictEqual(resolveMediaFile('vod-media://media/..%2F..%2Fwindows%2Fsystem.ini', reg, tmpDir), null);
  assert.strictEqual(resolveMediaFile('vod-media://media/../../secret.txt', reg, tmpDir), null);

  fs.rmSync(tmpDir, { recursive: true });
});

// ---- Candidate Synthesizer & Review Workflow Tests (Slice 3B.4) ------------

const { synthesizeCandidates } = require(path.join(__dirname, '../../src/app/utils/candidateSynthesizer'));

test('synthesizeCandidates: generates multimodal candidates with attached evidence', () => {
  const visualEvidence = {
    correlated_moments: [
      {
        moment_id: 'moment_10_40',
        start_sec: 10.0,
        end_sec: 40.0,
        duration_sec: 30.0,
        scenario_type: 'VEHICLE_PURSUIT',
        concordance: 'CONCORDANT',
        overall_confidence: 0.91,
      },
    ],
  };

  const detailedEvidence = {
    speech_segments: [
      { start_sec: 12.0, end_sec: 18.0, text: 'Suspect vehicle heading north!' },
      { start_sec: 25.0, end_sec: 30.0, text: 'Requesting pit maneuver permission.' },
      { start_sec: 75.0, end_sec: 80.0, text: 'Completely outside moment.' },
    ],
    acoustic_events: [
      { start_sec: 11.0, end_sec: 35.0, display_name: 'Siren', peak_score: 0.94 },
      { start_sec: 60.0, end_sec: 65.0, display_name: 'Screaming', peak_score: 0.8 },
    ],
  };

  const results = synthesizeCandidates(null, detailedEvidence, visualEvidence, null);

  assert.strictEqual(results.length, 1);
  const m = results[0];
  assert.strictEqual(m.id, 'moment_10_40');
  assert.strictEqual(m.scenario, 'VEHICLE_PURSUIT');
  assert.strictEqual(m.concordance, 'CONCORDANT');
  assert.strictEqual(m.status, 'PENDING');
  assert.strictEqual(m.original_start_sec, 10.0);
  assert.strictEqual(m.original_end_sec, 40.0);
  assert.strictEqual(m.trim_start_sec, 10.0);
  assert.strictEqual(m.trim_end_sec, 40.0);
  assert.strictEqual(m.crop_offset_x, 0.50);

  // Attached evidence in range
  assert.strictEqual(m.speech_segments.length, 2);
  assert.strictEqual(m.speech_segments[0].text, 'Suspect vehicle heading north!');
  assert.strictEqual(m.acoustic_events.length, 1);
  assert.strictEqual(m.acoustic_events[0].display_name, 'Siren');
});

test('synthesizeCandidates: fallback to coarse triage intervals when no visual evidence', () => {
  const triageLedger = {
    triage_intervals: [
      {
        interval_idx: 0,
        start_sec: 0.0,
        end_sec: 15.0,
        duration_sec: 15.0,
        pacing_tier: 'P1_DENSE',
        heuristic_score: 0.85,
      },
      {
        interval_idx: 1,
        start_sec: 15.0,
        end_sec: 30.0,
        duration_sec: 15.0,
        pacing_tier: 'P3_SPARSE', // should be excluded from candidate moments
        heuristic_score: 0.2,
      },
      {
        interval_idx: 2,
        start_sec: 30.0,
        end_sec: 45.0,
        duration_sec: 15.0,
        pacing_tier: 'P2_PACED',
        heuristic_score: 0.65,
      },
    ],
  };

  const results = synthesizeCandidates(triageLedger, null, null, null);
  assert.strictEqual(results.length, 2);
  assert.strictEqual(results[0].original_start_sec, 0.0);
  assert.strictEqual(results[0].scenario, 'CONFRONTATION');
  assert.strictEqual(results[1].original_start_sec, 30.0);
  assert.strictEqual(results[1].scenario, 'AMBIENT_TRANSITION');
});

test('synthesizeCandidates: preserves user review edits without mutating AI bounds', () => {
  const visualEvidence = {
    correlated_moments: [
      {
        moment_id: 'moment_10_40',
        start_sec: 10.0,
        end_sec: 40.0,
        duration_sec: 30.0,
        scenario_type: 'COMBAT',
        concordance: 'CONCORDANT',
        overall_confidence: 0.88,
      },
    ],
  };

  const reviewState = {
    candidates: {
      moment_10_40: {
        status: 'APPROVED',
        trim_start_sec: 14.2,
        trim_end_sec: 36.5,
        crop_offset_x: 0.68,
        notes: 'Intense firefight near legion square',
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
  assert.strictEqual(m.status, 'APPROVED');
  assert.strictEqual(m.trim_start_sec, 14.2);
  assert.strictEqual(m.trim_end_sec, 36.5);
  assert.strictEqual(m.crop_offset_x, 0.68);
  assert.strictEqual(m.notes, 'Intense firefight near legion square');
});

test('synthesizeCandidates: safe confidence and scenario fallbacks (Task C)', () => {
  // Case 1: Path 0 Canonical with missing confidence & missing scenario
  const canonicalMissing = {
    candidates: [
      {
        candidate_id: 'cand_empty_fields',
        window_start_sec: 20.0,
        window_end_sec: 50.0,
        core_start_sec: 25.0,
        core_end_sec: 45.0,
        actual_pre_margin_sec: 5.0,
        actual_post_margin_sec: 5.0,
        // confidence and scenario omitted
      },
      {
        candidate_id: 'cand_valid_fields',
        scenario: 'POLICE_ENCOUNTER',
        confidence: 0.85,
        ranking_score: 0.90,
        window_start_sec: 60.0,
        window_end_sec: 90.0,
      },
    ],
  };

  const res0 = synthesizeCandidates(null, null, null, null, canonicalMissing);
  assert.strictEqual(res0.length, 2);
  const c0 = res0.find((x) => x.id === 'cand_empty_fields');
  assert.strictEqual(c0.confidence, null);
  assert.strictEqual(c0.overall_confidence, null);
  assert.strictEqual(c0.scenario, 'UNKNOWN');
  assert.strictEqual(c0.actual_pre_margin_sec, 5.0);
  assert.strictEqual(c0.actual_post_margin_sec, 5.0);

  const c0Valid = res0.find((x) => x.id === 'cand_valid_fields');
  assert.strictEqual(c0Valid.confidence, 0.85);
  assert.strictEqual(c0Valid.scenario, 'POLICE_ENCOUNTER');

  // Case 2: Path 1 Visual Fallback with missing scenario & null confidence
  const visualFallback = {
    correlated_moments: [
      {
        moment_id: 'mom_fallback',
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
  assert.strictEqual(res1[0].scenario, 'UNKNOWN'); // Must NOT default to 'CONFRONTATION'

  // Case 3: Path 2 Coarse Fallback with missing heuristic_score
  const triageFallback = {
    triage_intervals: [
      {
        interval_idx: 0,
        start_sec: 0.0,
        end_sec: 10.0,
        pacing_tier: 'P1_DENSE',
        // heuristic_score omitted
      },
    ],
  };
  const res2 = synthesizeCandidates(triageFallback, null, null, null, null);
  assert.strictEqual(res2.length, 1);
  assert.strictEqual(res2[0].confidence, null); // Must NOT invent 0.75 or 0.80
});

test('review workflow: end-to-end load, review, and handoff contract export', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-review-test-'));
  const jobId = 'job_e2e_review_test';
  const jobDir = path.join(tmpDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });

  // 1. Simulate synthesized candidates
  const visualEvidence = {
    correlated_moments: [
      {
        moment_id: 'mom_1',
        start_sec: 5.0,
        end_sec: 35.0,
        scenario_type: 'VEHICLE_PURSUIT',
        concordance: 'CONCORDANT',
        overall_confidence: 0.92,
      },
      {
        moment_id: 'mom_2',
        start_sec: 40.0,
        end_sec: 70.0,
        scenario_type: 'CONFRONTATION',
        concordance: 'AUDIO_ONLY',
        overall_confidence: 0.78,
      },
    ],
  };

  const candidates = synthesizeCandidates(null, null, visualEvidence, null);
  assert.strictEqual(candidates.length, 2);

  // 2. User approves mom_1 with custom trim and crop
  candidates[0].status = 'APPROVED';
  candidates[0].trim_start_sec = 8.0;
  candidates[0].trim_end_sec = 32.0;
  candidates[0].crop_offset_x = 0.55;
  candidates[0].notes = 'Great chase sequence';

  // mom_2 remains PENDING or REJECTED
  candidates[1].status = 'REJECTED';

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
  const reviewStatePath = path.join(jobDir, 'review_state.json');
  fs.writeFileSync(reviewStatePath, JSON.stringify(reviewStateToSave, null, 2));
  assert.strictEqual(fs.existsSync(reviewStatePath), true);

  // 4. Generate handoff contract for approved moments
  const approvedList = candidates.filter((c) => c.status === 'APPROVED');
  assert.strictEqual(approvedList.length, 1);

  const handoffPayload = {
    job_id: jobId,
    vod_id: 'vod_test_123',
    source_path: path.join(tmpDir, 'source.mp4'),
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
        font: 'Bungee',
      },
      notes: c.notes,
    })),
  };

  assert.strictEqual(validateHandoffContract(handoffPayload, { duration: 100.0 }), true);
  const handoffPath = path.join(jobDir, 'render_handoff.json');
  fs.writeFileSync(handoffPath, JSON.stringify(handoffPayload, null, 2));

  // 5. Verify exported file
  assert.strictEqual(fs.existsSync(handoffPath), true);
  const readBack = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
  assert.strictEqual(readBack.approved_candidates.length, 1);
  assert.strictEqual(readBack.approved_candidates[0].candidate_id, 'mom_1');
  assert.strictEqual(readBack.approved_candidates[0].trim_start_sec, 8.0);
  assert.strictEqual(readBack.approved_candidates[0].trim_end_sec, 32.0);
  assert.strictEqual(readBack.approved_candidates[0].crop_9_16.top_band_px, 460);
  assert.strictEqual(readBack.approved_candidates[0].crop_9_16.center_band_px, 1000);
  assert.strictEqual(readBack.approved_candidates[0].crop_9_16.bottom_band_px, 460);
  assert.strictEqual(readBack.approved_candidates[0].watermark.anchor_y, 428);
  assert.strictEqual(readBack.approved_candidates[0].subtitle.anchor_y, 1562);

  fs.rmSync(tmpDir, { recursive: true });
});

test('render handoff and output discovery contract validation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-render-test-'));
  const jobId = 'job_render_discovery_001';
  const outDir = path.join(tmpDir, 'renders', jobId);
  fs.mkdirSync(outDir, { recursive: true });

  // Simulate rendered MP4 output files
  const mp4_1 = path.join(outDir, 'cand_1.mp4');
  const mp4_2 = path.join(outDir, 'cand_2.mp4');
  fs.writeFileSync(mp4_1, 'dummy video content 1');
  fs.writeFileSync(mp4_2, 'dummy video content 2');

  const files = fs.readdirSync(outDir).filter((f) => f.endsWith('.mp4'));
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

  assert.strictEqual(outputs[0].filename, 'cand_1.mp4');
  assert.strictEqual(outputs[1].filename, 'cand_2.mp4');
  assert.strictEqual(outputs[0].sizeBytes > 0, true);

  fs.rmSync(tmpDir, { recursive: true });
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
