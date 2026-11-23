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

function fileFingerprint(filePath) {
  const BUF = 1024 * 1024;
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(BUF);
  const bytesRead = fs.readSync(fd, buf, 0, BUF, 0);
  fs.closeSync(fd);
  return crypto.createHash('sha256').update(buf.slice(0, bytesRead)).digest('hex');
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

// ---- Tests ----------------------------------------------------------------

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.message}`);
    failed++;
  }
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

// Summary
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
