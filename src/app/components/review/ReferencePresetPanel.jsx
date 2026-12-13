import React, { useEffect, useState } from "react";
import {
  ELEMENT_KEYS,
  BUILTIN_FUNNY_PRESET,
  applyElementToggles,
} from "../../../../shared/referencePreset";

const LABELS = {
  hook: "Hook", cut: "Cut rhythm", zoom: "Punch zoom", flash: "Flash",
  tint: "Tint", sticker: "Sticker", onomatopoeia: "Onomatopoeia",
  replay: "Replay", sfx: "SFX", subtitle: "Subtitle pop",
};

/**
 * Reference-video style preset controls: import a reference clip, run
 * Colab Omni analysis (hears audio + sees frames), pick a preset
 * (built-in funny measured from kuclip0, or analyzed), toggle elements.
 * Identity lock is not editable here: side.ox watermark, Bungee
 * subtitles and grade always stay.
 */
export default function ReferencePresetPanel({ candidate, onChange }) {
  const [presets, setPresets] = useState([BUILTIN_FUNNY_PRESET]);
  const [reference, setReference] = useState(null);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const api = typeof window !== "undefined" ? window.electronAPI : null;

  const activePreset = candidate?.reference_preset || null;
  const toggles = candidate?.reference_toggles || {};

  useEffect(() => {
    let alive = true;
    api?.listReferencePresets?.().then((res) => {
      if (alive && res?.ok && res.presets?.length) setPresets(res.presets);
    }).catch(() => {});
    const off = api?.onReferenceEvent?.((msg) => {
      if (msg?.message) setStatus(msg.message);
      if (msg?.stage === "error") setStatus(`Gagal: ${msg.error}`);
    });
    return () => { alive = false; if (typeof off === "function") off(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!candidate) return null;

  const pickPreset = (presetId) => {
    const preset = presets.find((p) => p.preset_id === presetId) || null;
    onChange(preset, {});
  };

  const toggle = (key, enabled) => {
    onChange(activePreset, { ...toggles, [key]: enabled });
  };

  const importReference = async () => {
    const res = await api?.importReference?.();
    if (res?.ok) {
      setReference(res);
      setStatus(`Referensi: ${res.name}`);
    }
  };

  const analyze = async () => {
    if (!reference?.path || busy) return;
    setBusy(true);
    setStatus("Analisis referensi di Colab (Omni dengar audio + lihat frame)…");
    try {
      const res = await api?.analyzeReference?.(reference.path);
      if (res?.ok && res.preset) {
        setPresets((prev) => [...prev.filter((p) => p.preset_id !== res.preset.preset_id), res.preset]);
        onChange(res.preset, {});
        setStatus(`Preset "${res.preset.name}" siap.`);
      } else {
        setStatus(`Gagal: ${res?.error || "tidak diketahui"} — preset bawaan tetap bisa dipakai.`);
      }
    } finally {
      setBusy(false);
    }
  };

  const effective = activePreset ? applyElementToggles(activePreset, toggles) : null;

  return (
    <section aria-label="Reference style preset" style={{ padding: 12, display: "grid", gap: 8 }}>
      <strong>Style Referensi</strong>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" onClick={importReference} disabled={!api}>
          Import video referensi
        </button>
        <button type="button" onClick={analyze} disabled={!reference || busy}>
          {busy ? "Menganalisis…" : "Analisis di Colab (Omni)"}
        </button>
      </div>
      <label>
        Preset{" "}
        <select
          value={activePreset?.preset_id || ""}
          onChange={(e) => pickPreset(e.target.value)}
          aria-label="Pilih preset style referensi"
        >
          <option value="">Tanpa preset</option>
          {presets.map((p) => (
            <option key={p.preset_id} value={p.preset_id}>{p.name}</option>
          ))}
        </select>
      </label>
      {effective && (
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4 }}>
          {ELEMENT_KEYS.map((key) => (
            <label key={key} style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                type="checkbox"
                checked={Boolean(effective.elements[key].enabled)}
                onChange={(e) => toggle(key, e.target.checked)}
              />
              {LABELS[key]}
            </label>
          ))}
        </div>
      )}
      <small>Watermark [ SIDE ] • oX, subtitle Bungee, dan grade terkunci (identity lock).</small>
      {status && <small role="status">{status}</small>}
    </section>
  );
}
