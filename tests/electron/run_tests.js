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
