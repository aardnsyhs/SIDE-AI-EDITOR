'use strict';
/* Reference preset schema/events/IPC tests. Run: node tests/test_reference_preset.js */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  validateReferencePreset, normalizeReferencePreset, applyElementToggles,
  deriveEffectEvents, BUILTIN_FUNNY_PRESET, IDENTITY_LOCK, ELEMENT_KEYS,
} = require('../shared/referencePreset');

let passed = 0;
function check(name, fn) {
  try { fn(); passed += 1; console.log(`ok - ${name}`); }
  catch (err) { console.error(`FAIL - ${name}: ${err.message}`); process.exitCode = 1; }
}

check('builtin funny preset validates + identity locked', () => {
  assert.strictEqual(validateReferencePreset(BUILTIN_FUNNY_PRESET).ok, true);
  assert.deepStrictEqual(BUILTIN_FUNNY_PRESET.identity_lock, { ...IDENTITY_LOCK });
  assert.strictEqual(BUILTIN_FUNNY_PRESET.elements.cut.median_shot_sec, 2.3);
});

check('config JSON matches builtin preset exactly', () => {
  const json = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'config', 'reference_presets', 'funny-kuclip.json'), 'utf8'));
  assert.deepStrictEqual(json, JSON.parse(JSON.stringify(BUILTIN_FUNNY_PRESET)));
});

check('identity lock override rejected', () => {
  const bad = JSON.parse(JSON.stringify(BUILTIN_FUNNY_PRESET));
  bad.identity_lock.watermark_text = 'kuclip';
  assert.strictEqual(validateReferencePreset(bad).ok, false);
});

check('unknown element + out-of-range zoom rejected', () => {
  const bad = JSON.parse(JSON.stringify(BUILTIN_FUNNY_PRESET));
  bad.elements.laser = { enabled: true };
  bad.elements.zoom.punch_scale = 2.0;
  const res = validateReferencePreset(bad);
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.length >= 2);
});

check('kaggle backend provenance accepted (backend-agnostic)', () => {
  const p = JSON.parse(JSON.stringify(BUILTIN_FUNNY_PRESET));
  p.provenance = { backend: 'kaggle-qwen3-omni' };
  assert.strictEqual(validateReferencePreset(p).ok, true);
});

check('toggles disable elements without mutating original', () => {
  const out = applyElementToggles(BUILTIN_FUNNY_PRESET, { flash: false, tint: false });
  assert.strictEqual(out.elements.flash.enabled, false);
  assert.strictEqual(BUILTIN_FUNNY_PRESET.elements.flash.enabled, true);
  assert.deepStrictEqual(Object.keys(out.elements).sort(), [...ELEMENT_KEYS].sort());
});

check('deriveEffectEvents deterministic + respects toggles', () => {
  const pts = [2, 4, 6, 8, 10, 12];
  const a = deriveEffectEvents(BUILTIN_FUNNY_PRESET, { durationSec: 30, editPointsSec: pts });
  const b = deriveEffectEvents(BUILTIN_FUNNY_PRESET, { durationSec: 30, editPointsSec: pts });
  assert.deepStrictEqual(a, b);
  assert.ok(a.some((e) => e.kind === 'flash'));
  assert.ok(a.some((e) => e.kind === 'onomatopoeia' && e.text === 'bhaaap'));
  assert.ok(a.some((e) => e.kind === 'replay'));
  const noFlash = deriveEffectEvents(
    applyElementToggles(BUILTIN_FUNNY_PRESET, { flash: false, tint: false }),
    { durationSec: 30, editPointsSec: pts });
  assert.ok(!noFlash.some((e) => e.kind === 'flash' || e.kind === 'tint'));
});

check('normalize fills defaults for sparse model preset', () => {
  const sparse = {
    schema_version: 1, preset_id: 'model-x', name: 'Model X',
    elements: { flash: { enabled: true } },
    provenance: { backend: 'colab-qwen2.5-omni' },
  };
  const out = normalizeReferencePreset(sparse);
  assert.strictEqual(out.elements.flash.opacity, 0.55);
  assert.strictEqual(out.identity_lock.subtitle_font, 'Bungee');
});

async function ipcChecks() {
  const { registerReferenceIpc } = require('../electron/ipc/referenceIpc');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ref-preset-'));
  const handlers = {};
  const calls = [];
  const fakeCli = {
    newSession: async (...a) => calls.push(['new', ...a]),
    upload: async (...a) => calls.push(['upload', a[2]]),
    install: async (...a) => calls.push(['install', a[1]]),
    execCode: async () => calls.push(['exec']),
    download: async (_s, _r, local) => {
      fs.mkdirSync(path.dirname(local), { recursive: true });
      fs.writeFileSync(local, JSON.stringify({
        ...JSON.parse(JSON.stringify(BUILTIN_FUNNY_PRESET)),
        preset_id: 'analyzed-x', name: 'Analyzed X',
        provenance: { backend: 'colab-qwen2.5-omni' },
      }));
    },
    stop: async () => calls.push(['stop']),
  };
  registerReferenceIpc({
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    paths: { DATA_DIR: tmp, REPO_ROOT: path.join(__dirname, '..') },
    sendToRenderer: () => {},
    referenceCli: fakeCli,
  });
  const list = await handlers['reference:list-presets']();
  assert.strictEqual(list.presets[0].preset_id, 'funny-kuclip');
  passed += 1; console.log('ok - ipc list includes builtin');

  const refFile = path.join(tmp, 'ref.mp4');
  fs.writeFileSync(refFile, 'fake');
  const res = await handlers['reference:analyze'](null, { path: refFile });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(res.preset.preset_id, 'analyzed-x');
  assert.ok(calls.some((c) => c[0] === 'exec') && calls.some((c) => c[0] === 'stop'));
  assert.ok(fs.existsSync(path.join(tmp, 'reference-presets', 'analyzed-x.json')));
  passed += 1; console.log('ok - ipc analyze job saves validated preset + stops session');

  const bad = await handlers['reference:save-preset'](null, { preset: { schema_version: 9 } });
  assert.strictEqual(bad.ok, false);
  passed += 1; console.log('ok - ipc save rejects invalid preset');
}

ipcChecks().then(() => {
  console.log(`\n${passed} passed, ${process.exitCode ? 'FAILURES' : '0 failed'}`);
}).catch((err) => { console.error(err); process.exitCode = 1; });
