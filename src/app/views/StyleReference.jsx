import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Upload, Sparkles, RefreshCw, Lock, Film, Trash2, Play } from "lucide-react";
import Card from "../components/Card";
import SectionHeader from "../components/SectionHeader";
import { ELEMENT_LABELS } from "../components/review/referencePresetLabels";
import { colors, radii, spacing, typography } from "../theme";
import {
  ELEMENT_KEYS,
  BUILTIN_FUNNY_PRESET,
  IDENTITY_LOCK,
} from "../../../shared/referencePreset";

/**
 * Style Referensi page: the home for reference-video style presets.
 *
 * Owns the heavy workflow that used to sit inside Highlight Review:
 * import a reference clip, run Colab Omni analysis (hears audio + sees
 * frames), and list / inspect / manage the resulting presets.
 * Highlight Review keeps only a compact picker that applies a preset
 * (plus per-candidate element toggles) to the selected candidate.
 *
 * Identity lock is not editable here: side.ox watermark, Bungee
 * subtitles and grade always stay, whatever the reference suggests.
 *
 * Layout: fixed two-column grid sized for 1280x720. The page itself
 * never scrolls or stacks; the preset list and detail panel scroll
 * internally when they outgrow their column.
 */
// Import/analysis state lives at module level: analysis runs for
// minutes in the main process (no cancel IPC exists), so navigating
// away must not lose the busy lock, the chosen reference, or the
// result message. Returning to the page re-reads this session.
let session = {
  busy: false, importing: false, reference: null, status: "", statusKind: "info",
};
const sessionListeners = new Set();
function setSession(patch) {
  session = { ...session, ...patch };
  sessionListeners.forEach((fn) => fn());
}
function useStyleSession() {
  return useSyncExternalStore(
    (fn) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn); },
    () => session,
    () => session,
  );
}

export default function StyleReference() {
  const navigate = useNavigate();
  const [presets, setPresets] = useState([BUILTIN_FUNNY_PRESET]);
  const [selectedId, setSelectedId] = useState(BUILTIN_FUNNY_PRESET.preset_id);
  const { busy, importing, reference, status, statusKind } = useStyleSession();
  const setStatus = (text, kind = "info") => setSession({ status: text, statusKind: kind });
  const [renameDraft, setRenameDraft] = useState("");
  const api = typeof window !== "undefined" ? window.electronAPI : null;

  const selected = useMemo(
    () => presets.find((p) => p.preset_id === selectedId) || presets[0] || null,
    [presets, selectedId],
  );
  const isBuiltin = selected?.provenance?.backend === "builtin";

  const refreshPresets = useCallback(async () => {
    const res = await api?.listReferencePresets?.().catch(() => null);
    if (res?.ok && res.presets?.length) setPresets(res.presets);
  }, [api]);

  useEffect(() => {
    refreshPresets();
    const off = api?.onReferenceEvent?.((msg) => {
      if (msg?.message) setStatus(msg.message);
      if (msg?.stage === "error") setStatus(`Gagal: ${msg.error}`, "error");
    });
    return () => { if (typeof off === "function") off(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setRenameDraft(selected?.name || "");
  }, [selected?.preset_id]); // eslint-disable-line react-hooks/exhaustive-deps

  const importReference = async () => {
    if (!api || session.busy || session.importing) return;
    setSession({ importing: true });
    try {
      const res = await api.importReference();
      if (res?.ok) {
        setSession({ reference: res });
        setStatus(`Referensi terpilih: ${res.name}`);
      } else if (res?.canceled) {
        setStatus("Import dibatalkan, referensi sebelumnya tidak berubah.");
      } else {
        setStatus(`Import gagal: ${res?.error || "file tidak bisa dibaca"}`, "error");
      }
    } catch (err) {
      setStatus(`Import gagal: ${err?.message || err}`, "error");
    } finally {
      setSession({ importing: false });
    }
  };

  const analyze = async () => {
    if (!reference?.path || session.busy || session.importing) return;
    setSession({ busy: true });
    setStatus("Analisis referensi di Colab (Omni dengar audio + lihat frame)...");
    try {
      const res = await api?.analyzeReference?.(reference.path);
      if (res?.ok && res.preset) {
        setPresets((prev) => [
          ...prev.filter((p) => p.preset_id !== res.preset.preset_id),
          res.preset,
        ]);
        setSelectedId(res.preset.preset_id);
        setStatus(`Preset "${res.preset.name}" siap. Pakai di Highlight Review.`);
      } else {
        setStatus(`Gagal: ${res?.error || "tidak diketahui"} - preset bawaan tetap bisa dipakai.`, "error");
      }
    } catch (err) {
      setStatus(`Gagal: ${err?.message || err} - preset bawaan tetap bisa dipakai.`, "error");
    } finally {
      setSession({ busy: false });
    }
  };

  const renameSelected = async () => {
    const name = renameDraft.trim();
    if (!selected || isBuiltin || !name || name === selected.name) return;
    const res = await api?.saveReferencePreset?.({ ...selected, name });
    if (res?.ok && res.preset) {
      setPresets((prev) => prev.map((p) => (
        p.preset_id === res.preset.preset_id ? res.preset : p
      )));
      setStatus(`Preset diganti nama jadi "${res.preset.name}".`);
    } else {
      setStatus(`Gagal ganti nama: ${res?.error || "tidak diketahui"}`, "error");
    }
  };

  const deleteSelected = async () => {
    if (!selected || isBuiltin || session.busy) return;
    if (!window.confirm(`Hapus preset "${selected.name}"? Tindakan ini tidak bisa dibatalkan.`)) return;
    // No reference:delete-preset IPC exists yet and this page cannot
    // delete files itself. Say so plainly instead of pretending.
    if (typeof api?.deleteReferencePreset !== "function") {
      setStatus(
        "Preset belum bisa dihapus dari aplikasi: backend belum menyediakan IPC hapus preset. Preset tidak dihapus.",
        "error",
      );
      return;
    }
    try {
      const res = await api.deleteReferencePreset(selected.preset_id);
      if (res?.ok) {
        setPresets((prev) => prev.filter((preset) => preset.preset_id !== selected.preset_id));
        setSelectedId(BUILTIN_FUNNY_PRESET.preset_id);
        setStatus(`Preset "${selected.name}" dihapus.`);
      } else {
        setStatus(`Gagal hapus preset: ${res?.error || "tidak diketahui"}`, "error");
      }
    } catch (err) {
      setStatus(`Gagal hapus preset: ${err?.message || err}`, "error");
    }
  };

  const applySelected = () => {
    if (!selected) return;
    // Applying is per-candidate in Highlight Review. Record the choice
    // as the preferred preset and open Review; the picker there still
    // confirms it for the selected candidate.
    try {
      window.localStorage.setItem("side.preferredReferencePresetId", selected.preset_id);
    } catch { /* storage unavailable, navigation still works */ }
    navigate(`/review?presetId=${encodeURIComponent(selected.preset_id)}`);
  };

  return (
    <div style={styles.page}>
      <header style={styles.header}>
        <div style={styles.headerText}>
          <h1 style={styles.title}>Style Referensi</h1>
          <p style={styles.subtitle}>
            Import video referensi, analisis gayanya di Colab (Omni), lalu
            pakai preset-nya per kandidat di Highlight Review.
          </p>
        </div>
        <Link to="/review" style={styles.reviewLink}>
          <Film size={14} aria-hidden="true" />
          Ke Highlight Review
        </Link>
      </header>

      <div style={styles.grid}>
        <div style={styles.column}>
          <Card style={styles.card}>
            <SectionHeader title="Video Referensi" />
            <div style={styles.buttonRow}>
              <button
                type="button"
                style={styles.button}
                onClick={importReference}
                disabled={!api || busy || importing}
                title={busy ? "Analisis sedang berjalan" : undefined}
              >
                <Upload size={14} aria-hidden="true" />
                {importing ? "Membuka pemilih file..." : "Import video referensi"}
              </button>
              <button
                type="button"
                style={styles.primaryButton}
                onClick={analyze}
                disabled={!reference || busy || importing}
              >
                <Sparkles size={14} aria-hidden="true" />
                {busy ? "Menganalisis..." : "Analisis di Colab (Omni)"}
              </button>
            </div>
            <p style={styles.hint}>
              {reference
                ? `Terpilih: ${reference.name}`
                : "Belum ada referensi terpilih. File tetap di tempatnya, tidak disalin."}
            </p>
            {status && (
              <p
                style={{
                  ...styles.status,
                  ...(statusKind === "error" ? { color: "#f87171" } : {}),
                }}
                role={statusKind === "error" ? "alert" : "status"}
              >
                {status}
              </p>
            )}
            {busy && (
              <p style={styles.hint}>
                Analisis berjalan di background dan tidak bisa dibatalkan dari sini. Boleh pindah halaman, statusnya tetap tersimpan. Jangan tutup aplikasi sampai selesai.
              </p>
            )}
          </Card>

          <Card style={styles.card}>
            <SectionHeader
              title="Kunci Identitas (Identity Lock)"
              action={<Lock size={14} aria-hidden="true" color={colors.textMuted} />}
            />
            <p style={styles.hint}>
              Referensi hanya menyarankan gaya, tidak pernah mengganti brand.
              Watermark {IDENTITY_LOCK.watermark_text}, subtitle{" "}
              {IDENTITY_LOCK.subtitle_font}, dan grade {IDENTITY_LOCK.grade_id}{" "}
              terkunci di semua preset. Preset yang melanggar ditolak, bukan
              diubah diam-diam.
            </p>
          </Card>
        </div>

        <div style={styles.column}>
          <Card style={{ ...styles.card, ...styles.listCard }}>
            <SectionHeader
              title="Preset"
              action={(
                <button
                  type="button"
                  style={styles.iconButton}
                  onClick={refreshPresets}
                  disabled={!api || busy}
                  aria-label="Muat ulang daftar preset"
                  title="Muat ulang daftar preset"
                >
                  <RefreshCw size={14} aria-hidden="true" />
                </button>
              )}
            />
            <ul style={styles.presetList} aria-label="Daftar preset style referensi">
              {presets.map((preset) => {
                const activeCount = ELEMENT_KEYS.filter(
                  (key) => preset.elements?.[key]?.enabled,
                ).length;
                const isSelected = preset.preset_id === selected?.preset_id;
                return (
                  <li key={preset.preset_id}>
                    <button
                      type="button"
                      style={{
                        ...styles.presetRow,
                        ...(isSelected ? styles.presetRowActive : {}),
                      }}
                      onClick={() => setSelectedId(preset.preset_id)}
                      aria-pressed={isSelected}
                    >
                      <span style={styles.presetName}>{preset.name}</span>
                      <span style={styles.presetMeta}>
                        {preset.provenance?.backend || "manual"}
                        {" - "}
                        {activeCount}/{ELEMENT_KEYS.length} elemen aktif
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </Card>

          {selected && (
            <Card style={{ ...styles.card, ...styles.detailCard }}>
              <SectionHeader title={`Detail: ${selected.name}`} />
              <div style={styles.renameRow}>
                <input
                  style={styles.renameInput}
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  disabled={isBuiltin || !api || busy}
                  aria-label="Nama preset"
                />
                <button
                  type="button"
                  style={styles.button}
                  onClick={renameSelected}
                  disabled={isBuiltin || !api || busy || !renameDraft.trim()
                    || renameDraft.trim() === selected.name}
                >
                  Ganti nama
                </button>
              </div>
              {isBuiltin && (
                <p style={styles.hint}>Preset bawaan tidak bisa diganti nama atau dihapus.</p>
              )}
              <div style={{ ...styles.buttonRow, marginBottom: 10 }}>
                <button
                  type="button"
                  style={styles.primaryButton}
                  onClick={applySelected}
                >
                  <Play size={14} aria-hidden="true" />
                  Pakai di Highlight Review
                </button>
                <button
                  type="button"
                  style={styles.dangerButton}
                  onClick={deleteSelected}
                  disabled={isBuiltin || !api || busy}
                  title={isBuiltin ? "Preset bawaan tidak bisa dihapus" : undefined}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  Hapus preset
                </button>
              </div>
              <p style={styles.hint}>
                Penerapan preset per kandidat: tombol di atas membuka Highlight Review dengan preset ini sebagai pilihan, lalu konfirmasi di bar Style Referensi untuk kandidat terpilih.
              </p>
              <div style={styles.elementGrid}>
                {ELEMENT_KEYS.map((key) => {
                  const element = selected.elements?.[key] || {};
                  const params = Object.entries(element)
                    .filter(([k, v]) => k !== "enabled"
                      && (typeof v === "number" || typeof v === "string"
                        || typeof v === "boolean"))
                    .map(([k, v]) => `${k}: ${v}`)
                    .join(", ");
                  return (
                    <div key={key} style={styles.elementCell}>
                      <span style={styles.elementName}>
                        {ELEMENT_LABELS[key]}
                        {" "}
                        <span style={styles.elementState}>
                          {element.enabled ? "aktif" : "mati"}
                        </span>
                      </span>
                      {params && <span style={styles.elementParams}>{params}</span>}
                    </div>
                  );
                })}
              </div>
              {selected.notes && <p style={styles.hint}>{selected.notes}</p>}
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

const styles = {
  page: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
    padding: spacing.lg,
    gap: spacing.md,
    boxSizing: "border-box",
    overflow: "hidden",
    color: colors.text,
    fontFamily: typography.fontFamily,
  },
  header: {
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: spacing.md,
    flexShrink: 0,
  },
  headerText: { minWidth: 0 },
  title: { ...typography.scale.h2, margin: 0 },
  subtitle: {
    ...typography.scale.bodySmall,
    color: colors.textMuted,
    margin: "4px 0 0",
  },
  reviewLink: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
    padding: "7px 12px",
    borderRadius: radii.md,
    border: `1px solid ${colors.border}`,
    background: colors.surfaceRaised,
    color: colors.text,
    fontSize: typography.sizes.sm,
    fontWeight: typography.weights.medium,
    textDecoration: "none",
    whiteSpace: "nowrap",
  },
  grid: {
    display: "grid",
    gridTemplateColumns: "360px minmax(0, 1fr)",
    gap: spacing.md,
    flex: 1,
    minHeight: 0,
  },
  column: {
    display: "flex",
    flexDirection: "column",
    gap: spacing.md,
    minHeight: 0,
    minWidth: 0,
  },
  card: { padding: spacing.md, flexShrink: 0 },
  listCard: {
    display: "flex",
    flexDirection: "column",
    flex: "0 1 auto",
    minHeight: 0,
  },
  detailCard: { flex: 1, minHeight: 0, overflowY: "auto" },
  buttonRow: { display: "flex", gap: spacing.sm, flexWrap: "wrap" },
  button: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    padding: "7px 12px",
    borderRadius: radii.md,
    border: `1px solid ${colors.border}`,
    background: colors.surfaceRaised,
    color: colors.text,
    fontSize: typography.sizes.sm,
    fontWeight: typography.weights.medium,
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  primaryButton: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    padding: "7px 12px",
    borderRadius: radii.md,
    border: `1px solid ${colors.accent}`,
    background: colors.accent,
    color: colors.accentInk,
    fontSize: typography.sizes.sm,
    fontWeight: typography.weights.semibold,
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  dangerButton: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    padding: "7px 12px",
    borderRadius: radii.md,
    border: "1px solid rgba(248, 113, 113, 0.55)",
    background: colors.surfaceRaised,
    color: "#f87171",
    fontSize: typography.sizes.sm,
    fontWeight: typography.weights.medium,
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  iconButton: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 28,
    height: 28,
    borderRadius: radii.md,
    border: `1px solid ${colors.border}`,
    background: colors.surfaceRaised,
    color: colors.textMuted,
    cursor: "pointer",
  },
  hint: {
    ...typography.scale.caption,
    color: colors.textMuted,
    margin: "10px 0 0",
  },
  status: {
    ...typography.scale.caption,
    color: colors.textSecondary,
    margin: "8px 0 0",
  },
  presetList: {
    listStyle: "none",
    margin: 0,
    padding: 0,
    display: "grid",
    gap: 6,
    overflowY: "auto",
    minHeight: 0,
  },
  presetRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.sm,
    width: "100%",
    padding: "8px 10px",
    borderRadius: radii.md,
    border: `1px solid ${colors.border}`,
    background: colors.surfaceRaised,
    color: colors.text,
    cursor: "pointer",
    textAlign: "left",
    boxSizing: "border-box",
  },
  presetRowActive: {
    background: colors.accentSurface,
    borderColor: colors.borderStrong,
  },
  presetName: {
    fontSize: typography.sizes.base,
    fontWeight: typography.weights.medium,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  presetMeta: {
    fontSize: typography.sizes.xs,
    color: colors.textMuted,
    whiteSpace: "nowrap",
    flexShrink: 0,
  },
  renameRow: { display: "flex", gap: spacing.sm, marginBottom: 10 },
  renameInput: {
    flex: 1,
    minWidth: 0,
    padding: "7px 10px",
    borderRadius: radii.md,
    border: `1px solid ${colors.border}`,
    background: colors.surfaceSunken,
    color: colors.text,
    fontSize: typography.sizes.sm,
  },
  elementGrid: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    gap: 6,
  },
  elementCell: {
    display: "flex",
    flexDirection: "column",
    gap: 2,
    padding: "6px 8px",
    borderRadius: radii.sm,
    background: colors.surfaceSunken,
    minWidth: 0,
  },
  elementName: {
    fontSize: typography.sizes.sm,
    fontWeight: typography.weights.medium,
  },
  elementState: { color: colors.textMuted, fontWeight: typography.weights.regular },
  elementParams: {
    fontSize: typography.sizes.xs,
    color: colors.textMuted,
    overflowWrap: "anywhere",
  },
};
