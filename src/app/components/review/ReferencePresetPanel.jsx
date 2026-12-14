import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "../ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Switch } from "../ui/switch";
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
  // UIUX P1: bar preset dilipat secara default supaya preview lebih besar.
  const [expanded, setExpanded] = useState(false);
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
    <section aria-label="Preset style referensi" style={styles.bar}>
      <strong style={styles.label}>Style Referensi</strong>
      {!expanded && (
        <span style={styles.collapsedSummary} data-testid="preset-collapsed-summary">
          {activePreset ? activePreset.name : "Tanpa preset"}
          {effective ? ` · elemen ${activeCount}/${ELEMENT_KEYS.length}` : ""}
        </span>
      )}
      <button
        type="button"
        data-testid="preset-expand-btn"
        style={styles.expandBtn}
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        title={expanded ? "Lipat bar preset" : "Buka pilihan preset dan elemen"}
      >
        {expanded ? "Lipat" : "Atur preset"}
      </button>
      {/* Tetap di DOM saat dilipat (hidden) supaya state select tidak hilang. */}
      <div hidden={!expanded} aria-hidden={!expanded} style={{ display: expanded ? "contents" : "none" }}>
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
        <Popover>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-label="Toggle elemen preset"
              style={styles.summary}
            >
              Elemen ({activeCount}/{ELEMENT_KEYS.length})
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-72" aria-label="Elemen preset style">
            <div style={styles.popoverGrid}>
              {ELEMENT_KEYS.map((key) => (
                <label key={key} style={styles.toggleLabel}>
                  <Switch
                    checked={Boolean(effective.elements[key].enabled)}
                    onCheckedChange={(checked) => toggle(key, checked)}
                    aria-label={ELEMENT_LABELS[key]}
                  />
                  {ELEMENT_LABELS[key]}
                </label>
              ))}
            </div>
          </PopoverContent>
        </Popover>
      )}
      <Link to="/style-reference" style={styles.link}>
        Kelola preset
      </Link>
      </div>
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
  collapsedSummary: {
    fontSize: typography.sizes.sm,
    color: colors.textSecondary,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  expandBtn: {
    fontSize: typography.sizes.sm,
    fontWeight: 600,
    padding: "3px 8px",
    borderRadius: radii.sm,
    border: `1px solid ${colors.border}`,
    background: colors.surfaceRaised,
    color: colors.text,
    cursor: "pointer",
    flexShrink: 0,
    marginLeft: "auto",
  },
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
  popoverGrid: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    gap: "8px 14px",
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
