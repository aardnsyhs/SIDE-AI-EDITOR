import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ELEMENT_LABELS } from "./referencePresetLabels";
import { colors, radii, typography } from "../../theme";
import {
  ELEMENT_KEYS,
  BUILTIN_FUNNY_PRESET,
  applyElementToggles,
} from "../../../../shared/referencePreset";

/**
 * Compact reference-style picker for Highlight Review: one fixed-height
 * bar (preset select + element toggles popover + link). Importing a
 * reference, Colab Omni analysis, and preset management live on the
 * Style Referensi page (/style-reference); this bar only applies a
 * preset and per-candidate element toggles to the selected candidate,
 * so the center column never stacks panels under the player.
 */
export default function ReferencePresetPanel({ candidate, onChange }) {
  const [presets, setPresets] = useState([BUILTIN_FUNNY_PRESET]);
  const api = typeof window !== "undefined" ? window.electronAPI : null;

  const activePreset = candidate?.reference_preset || null;
  const toggles = candidate?.reference_toggles || {};

  useEffect(() => {
    let alive = true;
    api?.listReferencePresets?.().then((res) => {
      if (alive && res?.ok && res.presets?.length) setPresets(res.presets);
    }).catch(() => {});
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!candidate) return null;

  // A preset applied earlier may no longer be listed (renamed/removed);
  // keep it selectable so the bar never silently drops the choice.
  const options = activePreset
    && !presets.some((p) => p.preset_id === activePreset.preset_id)
    ? [...presets, activePreset]
    : presets;

  const pickPreset = (presetId) => {
    const preset = options.find((p) => p.preset_id === presetId) || null;
    onChange(preset, {});
  };

  const toggle = (key, enabled) => {
    onChange(activePreset, { ...toggles, [key]: enabled });
  };

  const effective = activePreset ? applyElementToggles(activePreset, toggles) : null;
  const activeCount = effective
    ? ELEMENT_KEYS.filter((key) => effective.elements[key].enabled).length
    : 0;

  return (
    <section aria-label="Reference style preset" style={styles.bar}>
      <strong style={styles.label}>Style Referensi</strong>
      <select
        style={styles.select}
        value={activePreset?.preset_id || ""}
        onChange={(e) => pickPreset(e.target.value)}
        aria-label="Pilih preset style referensi"
      >
        <option value="">Tanpa preset</option>
        {options.map((p) => (
          <option key={p.preset_id} value={p.preset_id}>{p.name}</option>
        ))}
      </select>
      {effective && (
        <details style={styles.details}>
          <summary style={styles.summary} aria-label="Toggle elemen preset">
            Elemen ({activeCount}/{ELEMENT_KEYS.length})
          </summary>
          <div style={styles.popover}>
            {ELEMENT_KEYS.map((key) => (
              <label key={key} style={styles.toggleLabel}>
                <input
                  type="checkbox"
                  checked={Boolean(effective.elements[key].enabled)}
                  onChange={(e) => toggle(key, e.target.checked)}
                />
                {ELEMENT_LABELS[key]}
              </label>
            ))}
          </div>
        </details>
      )}
      <Link to="/style-reference" style={styles.link}>
        Kelola preset
      </Link>
    </section>
  );
}

const styles = {
  bar: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: 8,
    height: 36,
    flexShrink: 0,
    padding: "0 10px",
    borderRadius: radii.md,
    border: `1px solid ${colors.border}`,
    background: colors.surface,
    color: colors.text,
    fontFamily: typography.fontFamily,
    whiteSpace: "nowrap",
    maxWidth: "100%",
    boxSizing: "border-box",
  },
  label: { fontSize: typography.sizes.sm, flexShrink: 0 },
  select: {
    minWidth: 0,
    maxWidth: 220,
    padding: "4px 6px",
    borderRadius: radii.sm,
    border: `1px solid ${colors.border}`,
    background: colors.surfaceRaised,
    color: colors.text,
    fontSize: typography.sizes.sm,
  },
  details: { position: "relative", flexShrink: 0 },
  summary: {
    fontSize: typography.sizes.sm,
    color: colors.textSecondary,
    cursor: "pointer",
    listStyle: "none",
  },
  popover: {
    position: "absolute",
    bottom: "calc(100% + 10px)",
    right: 0,
    zIndex: 30,
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    gap: "6px 14px",
    padding: 12,
    borderRadius: radii.md,
    border: `1px solid ${colors.borderStrong}`,
    background: colors.surfaceRaised,
    boxShadow: "0 12px 32px rgba(0, 0, 0, 0.55)",
  },
  toggleLabel: {
    display: "flex",
    gap: 6,
    alignItems: "center",
    fontSize: typography.sizes.sm,
  },
  link: {
    fontSize: typography.sizes.sm,
    color: colors.textSecondary,
    textDecoration: "underline",
    flexShrink: 0,
  },
};
