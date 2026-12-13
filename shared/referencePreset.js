'use strict';

/**
 * Reference-video style preset: backend-agnostic schema v1.
 *
 * A preset captures HOW a reference clip is edited (hook, cut rhythm,
 * zoom, flash, tint, sticker, onomatopoeia, replay, SFX, subtitle
 * behaviour) so the same style can be applied to a reviewed candidate.
 * The schema is deliberately backend-agnostic: a preset produced by the
 * Colab Qwen2.5-Omni thinker, by a future offline Kaggle Qwen3-Omni
 * notebook, or by hand all validate through this one module, and the
 * deterministic preview/export path only ever consumes the validated
 * preset plus deriveEffectEvents() output. Model output is untrusted
 * input: validateReferencePreset() rejects out-of-range values instead
 * of clamping silently, and identity-lock fields can never be
 * overridden by a preset (side.ox watermark, Bungee subtitles, grade,
 * subtitle anchor stay owned by config/typography.json + layout).
 */

const PRESET_SCHEMA_VERSION = 1;

const ELEMENT_KEYS = [
  'hook',
  'cut',
  'zoom',
  'flash',
  'tint',
  'sticker',
  'onomatopoeia',
  'replay',
  'sfx',
  'subtitle',
];

// Identity lock: a reference may suggest style, never brand. Any preset
// carrying different values is rejected, not silently rewritten.
const IDENTITY_LOCK = Object.freeze({
  watermark_text: '[ SIDE ] • oX',
  subtitle_font: 'Bungee',
  subtitle_anchor_y: 1562,
  grade_id: 'side-ox',
});

const BACKENDS = ['builtin', 'manual', 'colab-qwen2.5-omni', 'kaggle-qwen3-omni'];

const ELEMENT_DEFAULTS = {
  hook: { enabled: true, duration_sec: 1.5, style: 'pre-clip-beat' },
  cut: { enabled: true, median_shot_sec: 2.5, min_shot_sec: 0.8, rapid_burst: false },
  zoom: { enabled: true, punch_scale: 1.12, punch_hold_sec: 0.6, slow_push_total: 0.06 },
  flash: { enabled: false, duration_sec: 0.12, color: '#ffffff', opacity: 0.55, every_nth_cut: 3 },
  tint: { enabled: false, color: '#7dff8a', opacity: 0.28, duration_sec: 0.35, mode: 'punch' },
  sticker: { enabled: false, kind: 'emoji-text', scale: 1.0, position: 'top-right' },
  onomatopoeia: {
    enabled: false,
    words: ['bhaaap', 'zhaaang', 'duk', 'wush'],
    rotation_deg: -8,
    duration_sec: 0.7,
    every_nth_cut: 2,
  },
  replay: { enabled: false, tail_sec: 2.5, speed: 0.5 },
  sfx: { enabled: true, kinds: ['pop', 'whoosh'], gain_db: -14, duck_bgm: true },
  subtitle: { enabled: true, word_pop_scale: 1.08, keyword_color: '#ffb020', max_words_per_card: 4 },
};

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function checkNumber(errors, path, value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    errors.push(`${path} must be a number in [${min}, ${max}]`);
  }
}

/**
 * Validate an untrusted preset object. Returns { ok, errors }.
 * Unknown top-level keys are rejected so model hallucination cannot
 * smuggle new behaviour into the deterministic renderer.
 */
function validateReferencePreset(preset) {
  const errors = [];
  if (!isPlainObject(preset)) return { ok: false, errors: ['preset must be an object'] };
  const allowedTop = new Set([
    'schema_version', 'preset_id', 'name', 'style_label', 'elements',
    'identity_lock', 'provenance', 'notes',
  ]);
  for (const key of Object.keys(preset)) {
    if (!allowedTop.has(key)) errors.push(`unknown top-level key: ${key}`);
  }
  if (preset.schema_version !== PRESET_SCHEMA_VERSION) {
    errors.push(`schema_version must be ${PRESET_SCHEMA_VERSION}`);
  }
  if (typeof preset.preset_id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(preset.preset_id)) {
    errors.push('preset_id must be a lowercase slug');
  }
  if (typeof preset.name !== 'string' || preset.name.trim().length === 0 || preset.name.length > 80) {
    errors.push('name must be a non-empty string <= 80 chars');
  }
  if (preset.identity_lock != null) {
    if (!isPlainObject(preset.identity_lock)) {
      errors.push('identity_lock must be an object');
    } else {
      for (const [k, v] of Object.entries(IDENTITY_LOCK)) {
        if (preset.identity_lock[k] != null && preset.identity_lock[k] !== v) {
          errors.push(`identity_lock.${k} is locked to ${JSON.stringify(v)}`);
        }
      }
    }
  }
  if (preset.provenance != null) {
    if (!isPlainObject(preset.provenance)) {
      errors.push('provenance must be an object');
    } else if (preset.provenance.backend != null && !BACKENDS.includes(preset.provenance.backend)) {
      errors.push(`provenance.backend must be one of ${BACKENDS.join(', ')}`);
    }
  }
  if (!isPlainObject(preset.elements)) {
    errors.push('elements must be an object');
    return { ok: false, errors };
  }
  for (const key of Object.keys(preset.elements)) {
    if (!ELEMENT_KEYS.includes(key)) errors.push(`unknown element: ${key}`);
  }
  const el = preset.elements;
  for (const key of ELEMENT_KEYS) {
    const e = el[key];
    if (e == null) continue;
    if (!isPlainObject(e)) { errors.push(`elements.${key} must be an object`); continue; }
    if (e.enabled != null && typeof e.enabled !== 'boolean') {
      errors.push(`elements.${key}.enabled must be boolean`);
    }
  }
  if (el.hook) checkNumber(errors, 'elements.hook.duration_sec', el.hook.duration_sec ?? 1.5, 0.5, 3);
  if (el.cut) {
    checkNumber(errors, 'elements.cut.median_shot_sec', el.cut.median_shot_sec ?? 2.5, 0.4, 12);
    checkNumber(errors, 'elements.cut.min_shot_sec', el.cut.min_shot_sec ?? 0.8, 0.2, 4);
  }
  if (el.zoom) {
    // Punch zoom cap mirrors the fake-cut rule: never excessive.
    checkNumber(errors, 'elements.zoom.punch_scale', el.zoom.punch_scale ?? 1.12, 1, 1.35);
    checkNumber(errors, 'elements.zoom.slow_push_total', el.zoom.slow_push_total ?? 0.06, 0, 0.12);
  }
  if (el.flash) {
    checkNumber(errors, 'elements.flash.duration_sec', el.flash.duration_sec ?? 0.12, 0.04, 0.5);
    checkNumber(errors, 'elements.flash.opacity', el.flash.opacity ?? 0.55, 0, 1);
  }
  if (el.tint) {
    checkNumber(errors, 'elements.tint.opacity', el.tint.opacity ?? 0.28, 0, 0.7);
    checkNumber(errors, 'elements.tint.duration_sec', el.tint.duration_sec ?? 0.35, 0.05, 2);
  }
  if (el.onomatopoeia) {
    const words = el.onomatopoeia.words ?? [];
    if (!Array.isArray(words) || words.length === 0 || words.length > 12 ||
        words.some((w) => typeof w !== 'string' || w.length === 0 || w.length > 16)) {
      errors.push('elements.onomatopoeia.words must be 1-12 short strings');
    }
    checkNumber(errors, 'elements.onomatopoeia.rotation_deg', el.onomatopoeia.rotation_deg ?? -8, -30, 30);
  }
  if (el.replay) {
    checkNumber(errors, 'elements.replay.tail_sec', el.replay.tail_sec ?? 2.5, 0.5, 6);
    checkNumber(errors, 'elements.replay.speed', el.replay.speed ?? 0.5, 0.25, 1);
  }
  if (el.sfx) checkNumber(errors, 'elements.sfx.gain_db', el.sfx.gain_db ?? -14, -30, -3);
  if (el.subtitle) {
    checkNumber(errors, 'elements.subtitle.word_pop_scale', el.subtitle.word_pop_scale ?? 1.08, 1, 1.2);
    checkNumber(errors, 'elements.subtitle.max_words_per_card', el.subtitle.max_words_per_card ?? 4, 1, 8);
  }
  return { ok: errors.length === 0, errors };
}

/** Fill defaults, force identity lock, return a fresh normalized preset. */
function normalizeReferencePreset(preset) {
  const { ok, errors } = validateReferencePreset(preset);
  if (!ok) throw new Error(`invalid reference preset: ${errors.join('; ')}`);
  const elements = {};
  for (const key of ELEMENT_KEYS) {
    elements[key] = { ...ELEMENT_DEFAULTS[key], ...(preset.elements[key] || {}) };
  }
  return {
    schema_version: PRESET_SCHEMA_VERSION,
    preset_id: preset.preset_id,
    name: preset.name.trim(),
    style_label: typeof preset.style_label === 'string' ? preset.style_label : 'custom',
    elements,
    identity_lock: { ...IDENTITY_LOCK },
    provenance: isPlainObject(preset.provenance) ? { ...preset.provenance } : { backend: 'manual' },
    notes: typeof preset.notes === 'string' ? preset.notes.slice(0, 500) : '',
  };
}

/** Apply per-element user toggles ({flash:false,...}) without mutating. */
function applyElementToggles(preset, toggles) {
  const normalized = normalizeReferencePreset(preset);
  if (isPlainObject(toggles)) {
    for (const key of ELEMENT_KEYS) {
      if (typeof toggles[key] === 'boolean') normalized.elements[key].enabled = toggles[key];
    }
  }
  return normalized;
}

function round3(n) { return Math.round(n * 1000) / 1000; }

/**
 * Deterministic effect events on the EDITED timeline (seconds, hook
 * included when enabled). This is the single source of truth consumed
 * by BOTH the preview overlay (MasterPlayer) and the export filter
 * graph (scripts/reference_preset.py mirrors this derivation and the
 * handoff carries these exact events), so preview/export cannot drift.
 *
 * editPointsSec: edited-timeline cut/dialogue-restart times.
 */
function deriveEffectEvents(preset, { durationSec = 30, editPointsSec = [] } = {}) {
  const p = normalizeReferencePreset(preset);
  const el = p.elements;
  const dur = Math.max(0.1, Number(durationSec) || 0.1);
  const hookSec = el.hook.enabled ? el.hook.duration_sec : 0;
  const points = [...new Set((editPointsSec || [])
    .filter((t) => typeof t === 'number' && Number.isFinite(t) && t > hookSec && t < dur)
    .map(round3))].sort((a, b) => a - b);
  const events = [];
  points.forEach((at, idx) => {
    if (el.zoom.enabled && idx % 2 === 0) {
      events.push({ kind: 'zoom', at_sec: at, scale: el.zoom.punch_scale, duration_sec: el.zoom.punch_hold_sec });
    }
    if (el.flash.enabled && (idx + 1) % Math.max(1, el.flash.every_nth_cut || 3) === 0) {
      events.push({ kind: 'flash', at_sec: at, duration_sec: el.flash.duration_sec, color: el.flash.color, opacity: el.flash.opacity });
    }
    if (el.tint.enabled && (idx + 1) % Math.max(1, el.flash.every_nth_cut || 3) === 0) {
      events.push({ kind: 'tint', at_sec: at, duration_sec: el.tint.duration_sec, color: el.tint.color, opacity: el.tint.opacity });
    }
    if (el.onomatopoeia.enabled && idx % Math.max(1, el.onomatopoeia.every_nth_cut || 2) === 0) {
      const words = el.onomatopoeia.words;
      events.push({
        kind: 'onomatopoeia', at_sec: at, duration_sec: el.onomatopoeia.duration_sec,
        text: words[(idx / Math.max(1, el.onomatopoeia.every_nth_cut || 2)) % words.length | 0],
        rotation_deg: el.onomatopoeia.rotation_deg,
      });
    }
    if (el.sfx.enabled) {
      events.push({ kind: 'sfx', at_sec: at, sfx_kind: idx % 2 === 0 ? 'pop' : 'whoosh', gain_db: el.sfx.gain_db });
    }
    if (el.sticker.enabled && idx === 0) {
      events.push({ kind: 'sticker', at_sec: at, duration_sec: 1.2, sticker_kind: el.sticker.kind, position: el.sticker.position, scale: el.sticker.scale });
    }
  });
  if (el.replay.enabled && dur > el.replay.tail_sec + hookSec + 1) {
    events.push({ kind: 'replay', at_sec: round3(dur - el.replay.tail_sec), duration_sec: el.replay.tail_sec, speed: el.replay.speed });
  }
  return events.sort((a, b) => a.at_sec - b.at_sec || a.kind.localeCompare(b.kind));
}

/**
 * Built-in funny preset, measured from the kuclip0 reference file
 * (32.27s, 576x1024@30, 14 scene cuts >0.3 threshold => median shot
 * ~2.3s, rapid burst 23.0-24.9s, green tint flash ~14s, desaturated
 * flash ~12s, rotated onomatopoeia "bhaaap"/"zhaaang", punch zooms,
 * -14.3 LUFS). Reference subtitles/watermark are NOT copied: identity
 * lock keeps Bungee subtitles and the side.ox watermark.
 */
const BUILTIN_FUNNY_PRESET = normalizeReferencePreset({
  schema_version: 1,
  preset_id: 'funny-kuclip',
  name: 'Funny (kuclip style)',
  style_label: 'funny',
  elements: {
    hook: { enabled: true, duration_sec: 1.5, style: 'pre-clip-beat' },
    cut: { enabled: true, median_shot_sec: 2.3, min_shot_sec: 0.5, rapid_burst: true },
    zoom: { enabled: true, punch_scale: 1.15, punch_hold_sec: 0.6, slow_push_total: 0.06 },
    flash: { enabled: true, duration_sec: 0.12, color: '#ffffff', opacity: 0.5, every_nth_cut: 3 },
    tint: { enabled: true, color: '#7dff8a', opacity: 0.28, duration_sec: 0.35, mode: 'punch' },
    sticker: { enabled: false, kind: 'emoji-text', scale: 1.0, position: 'top-right' },
    onomatopoeia: {
      enabled: true, words: ['bhaaap', 'zhaaang', 'duk', 'wush'],
      rotation_deg: -8, duration_sec: 0.7, every_nth_cut: 2,
    },
    replay: { enabled: true, tail_sec: 2.5, speed: 0.5 },
    sfx: { enabled: true, kinds: ['pop', 'whoosh'], gain_db: -14, duck_bgm: true },
    subtitle: { enabled: true, word_pop_scale: 1.08, keyword_color: '#ffb020', max_words_per_card: 4 },
  },
  provenance: { backend: 'builtin', measured_from: 'kuclip0 reference (32.27s, 14 cuts)' },
  notes: 'Measured locally with ffprobe/scene-detect/loudnorm; no model call.',
});

module.exports = {
  PRESET_SCHEMA_VERSION,
  ELEMENT_KEYS,
  ELEMENT_DEFAULTS,
  IDENTITY_LOCK,
  BACKENDS,
  validateReferencePreset,
  normalizeReferencePreset,
  applyElementToggles,
  deriveEffectEvents,
  BUILTIN_FUNNY_PRESET,
};
