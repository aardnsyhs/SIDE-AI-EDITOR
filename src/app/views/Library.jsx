import React, { useState, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { RefreshCw, Trash2, AlertCircle, Film, Upload } from "lucide-react";
import MediaPlaceholder from "../components/MediaPlaceholder";
import StatusBadge from "../components/StatusBadge";
import Card from "../components/Card";
import AppButton from "../components/AppButton";
import EmptyState from "../components/EmptyState";
import {
  listVods,
  getThumbnailData,
  deleteVodRecord,
} from "../utils/electronClient";
import { colors, radii, shadows, spacing, typography } from '../theme';

function fmt(seconds) {
  if (seconds == null) return "--:--";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

function fmtSize(bytes) {
  if (bytes == null) return "--";
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(1)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(0)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

function fmtDate(iso) {
  if (!iso) return "--";
  return new Date(iso).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function VodCard({ vod, onDelete }) {
  const [thumb, setThumb] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [hovered, setHovered] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    if (!vod.hasThumbnail) return;
    let active = true;
    getThumbnailData(vod.id)
      .then((data) => {
        if (active && data) setThumb(data);
      })
      .catch(() => {
        if (active) setThumb(null);
      });
    return () => {
      active = false;
    };
  }, [vod.id, vod.hasThumbnail]);

  async function handleDelete() {
    if (
      !window.confirm(
        `Remove "${vod.originalName}" from the library? The stored copy will be deleted.`,
      )
    )
      return;
    setDeleting(true);
    try {
      await deleteVodRecord(vod.id);
      onDelete(vod.id);
    } catch (e) {
      alert(`Delete failed: ${e.message}`);
      setDeleting(false);
    }
  }

  return (
    <Card
      as="article"
      style={{
        ...styles.card,
        ...(hovered ? styles.cardHover : {}),
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      aria-label={vod.originalName}
    >
      <div style={styles.cardThumb}>
        {thumb ? (
          <img
            src={thumb}
            alt={`Thumbnail for ${vod.originalName}`}
            style={styles.thumbImg}
            width="160"
            height="90"
          />
        ) : (
          <MediaPlaceholder size={160} />
        )}
      </div>
      <div style={styles.cardBody}>
        <p style={styles.cardName} title={vod.originalName}>
          {vod.originalName}
        </p>
        <dl style={styles.meta}>
          <MetaRow label="Duration" value={fmt(vod.meta?.duration)} />
          <MetaRow
            label="Resolution"
            value={
              vod.meta?.width && vod.meta?.height
                ? `${vod.meta.width}x${vod.meta.height}`
                : "--"
            }
          />
          <MetaRow
            label="Frame rate"
            value={vod.meta?.fps ? `${vod.meta.fps} fps` : "--"}
          />
          <MetaRow label="Codec" value={vod.meta?.videoCodec || "--"} />
          <MetaRow
            label="Audio"
            value={
              vod.meta?.audioCodec
                ? `${vod.meta.audioCodec}${vod.meta.audioChannels ? ` (${vod.meta.audioChannels}ch)` : ""}`
                : "None"
            }
          />
          <MetaRow label="File size" value={fmtSize(vod.meta?.fileSize)} />
          <MetaRow label="Imported" value={fmtDate(vod.importedAt)} />
        </dl>
        {vod.analysisJobs?.length > 0 && (
          <div
            style={styles.jobs}
            aria-label={`Analysis jobs for ${vod.originalName}`}
          >
            <p style={styles.jobsHeading}>Analysis jobs</p>
            {vod.analysisJobs.map((job) => (
              <button
                key={job.jobId}
                style={styles.jobBtn}
                onClick={() =>
                  navigate(
                    `/review?vodId=${encodeURIComponent(vod.id)}&jobId=${encodeURIComponent(job.jobId)}`,
                  )
                }
                aria-label={`Open ${job.status} analysis job for ${vod.originalName}${job.needsRecovery ? ", recovery needed" : ""}`}
              >
                <span>
                  {job.status}
                  {job.needsRecovery ? " · Recovery needed" : ""}
                </span>
                <span style={styles.jobMeta}>
                  {job.updatedAt ? fmtDate(job.updatedAt) : "Date unavailable"}
                  {job.hasCandidateResults ? "" : " · Results unavailable"}
                </span>
              </button>
            ))}
          </div>
        )}
        <div style={styles.cardFooter}>
          <StatusBadge status={vod.status} />
          <div style={styles.footerActions}>
            <AppButton
              variant="primary"
              size="sm"
              style={styles.reviewBtn}
              onClick={() =>
                navigate(`/review?vodId=${encodeURIComponent(vod.id)}`)
              }
              aria-label={`Review highlights for ${vod.originalName}`}
            >
              <Film size={16} aria-hidden="true" />
              Review
            </AppButton>
            <AppButton
              variant="danger"
              size="sm"
              style={styles.deleteBtn}
              onClick={handleDelete}
              disabled={deleting}
              aria-label={`Remove ${vod.originalName}`}
            >
              <Trash2 size={16} aria-hidden="true" />
              {deleting ? "Removing..." : "Remove"}
            </AppButton>
          </div>
        </div>
      </div>
    </Card>
  );
}

function MetaRow({ label, value }) {
  return (
    <div style={styles.metaRow}>
      <dt style={styles.metaLabel}>{label}</dt>
      <dd style={styles.metaValue}>{value}</dd>
    </div>
  );
}

export default function Library() {
  const [vods, setVods] = useState(null);
  const [error, setError] = useState(null);
  const navigate = useNavigate();

  const load = useCallback(() => {
    setError(null);
    listVods()
      .then(setVods)
      .catch((e) => {
        setError(e.message);
        setVods([]);
      });
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  function handleDelete(id) {
    setVods((prev) => prev.filter((v) => v.id !== id));
  }

  return (
    <div style={styles.page}>
      <header style={styles.header}>
        <div>
          <h1 style={styles.h1}>VOD Library</h1>
          <p style={styles.subtitle}>Manage imported GTA V RP recordings and analysis jobs</p>
        </div>
        <div style={styles.headerActions}>
          <AppButton
            variant="ghost"
            size="sm"
            style={styles.refreshBtn}
            onClick={load}
            aria-label="Refresh library"
          >
            <RefreshCw size={16} aria-hidden="true" />
            Refresh
          </AppButton>
          <AppButton
            variant="primary"
            size="sm"
            onClick={() => navigate("/import")}
          >
            <Upload size={16} aria-hidden="true" />
            Import VOD
          </AppButton>
        </div>
      </header>

      {error && (
        <div style={styles.errorBanner} role="alert">
          <AlertCircle size={16} aria-hidden="true" />
          <span>Failed to load library: {error}</span>
        </div>
      )}

      {vods === null && <p style={styles.loading}>Loading library...</p>}

      {vods !== null && vods.length === 0 && !error && (
        <Card style={styles.emptyCard}>
          <EmptyState
            icon={Film}
            title="No VODs in library"
            description="Use Import VOD to add footage."
            style={styles.empty}
            action={
              <AppButton variant="primary" onClick={() => navigate("/import")}>
                <Upload size={16} aria-hidden="true" />
                Import VOD
              </AppButton>
            }
          />
        </Card>
      )}

      {vods !== null && vods.length > 0 && (
        <ul style={styles.grid} role="list" aria-label="Imported VODs">
          {vods.map((v) => (
            <li key={v.id}>
              <VodCard vod={v} onDelete={handleDelete} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const styles = {
  page: {
    padding: "36px 40px",
    display: "flex",
    flexDirection: "column",
    gap: spacing.xl,
    maxWidth: 1120,
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.lg,
  },
  headerActions: {
    display: "flex",
    alignItems: "center",
    gap: spacing.sm,
  },
  h1: {
    fontSize: typography.sizes.xxl,
    fontWeight: typography.weights.semibold,
    color: colors.text,
    letterSpacing: "-0.02em",
    lineHeight: typography.lineHeights.tight,
    margin: 0,
  },
  subtitle: {
    fontSize: typography.sizes.base,
    color: colors.textMuted,
    margin: "4px 0 0",
    lineHeight: typography.lineHeights.normal,
  },
  refreshBtn: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    background: "transparent",
    border: `1px solid ${colors.border}`,
    color: colors.textMuted,
    borderRadius: 6,
    padding: "6px 12px",
    fontSize: 12,
    cursor: "pointer",
  },
  errorBanner: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    background: colors.dangerSurface,
    color: colors.dangerSoft,
    border: `1px solid ${colors.dangerStrong}`,
    borderRadius: 6,
    padding: "10px 14px",
    fontSize: 13,
  },
  loading: { fontSize: 13, color: colors.textSubtle, padding: "20px 0" },
  emptyCard: {
    background: colors.surface,
    border: `1px solid ${colors.border}`,
    borderRadius: radii.xl,
    padding: "32px 28px",
  },
  empty: {
    display: "flex",
    flexDirection: "column",
    gap: 10,
    padding: "8px 0",
    alignItems: "flex-start",
  },
  emptyHeading: { fontSize: 15, color: colors.textSubtle, fontWeight: 500 },
  emptyText: { fontSize: 13, color: colors.textSubtle },
  grid: {
    listStyle: "none",
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
    gap: 16,
  },
  card: {
    background: colors.surface,
    border: `1px solid ${colors.border}`,
    borderRadius: radii.lg,
    padding: 0,
    overflow: "hidden",
    display: "flex",
    flexDirection: "column",
    transition: "border-color 0.15s, box-shadow 0.15s",
  },
  cardHover: {
    borderColor: colors.borderStrong,
    boxShadow: shadows.md,
  },
  cardThumb: {
    background: colors.background,
    display: "flex",
    justifyContent: "center",
    alignItems: "center",
    padding: 0,
  },
  thumbImg: {
    width: "100%",
    height: "auto",
    display: "block",
    objectFit: "cover",
    aspectRatio: "16/9",
  },
  cardBody: {
    padding: "14px 16px",
    display: "flex",
    flexDirection: "column",
    gap: 10,
    flex: 1,
  },
  cardName: {
    fontSize: 13,
    fontWeight: 600,
    color: colors.text,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  meta: { display: "flex", flexDirection: "column", gap: 4 },
  metaRow: { display: "flex", justifyContent: "space-between", gap: 8 },
  metaLabel: { fontSize: 11, color: colors.textMuted, flexShrink: 0 },
  metaValue: {
    fontSize: 11,
    color: colors.text,
    textAlign: "right",
    fontVariantNumeric: "tabular-nums",
    wordBreak: "break-word",
  },
  jobs: {
    display: "flex",
    flexDirection: "column",
    gap: 4,
    maxHeight: 128,
    overflowY: "auto",
  },
  jobsHeading: { fontSize: 11, color: colors.textMuted, fontWeight: 600 },
  jobBtn: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    background: colors.surface,
    border: `1px solid ${colors.border}`,
    color: colors.text,
    borderRadius: 4,
    minHeight: 32,
    padding: "5px 8px",
    fontSize: 11,
    cursor: "pointer",
    textAlign: "left",
  },
  jobMeta: {
    color: colors.textMuted,
    textAlign: "right",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  cardFooter: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: "auto",
  },
  footerActions: { display: "flex", alignItems: "center", gap: 6 },
  reviewBtn: {
    display: "flex",
    alignItems: "center",
    gap: 5,
    background: colors.accentHover,
    border: `1px solid ${colors.accent}`,
    color: colors.accentInk,
    borderRadius: 4,
    padding: "4px 8px",
    fontSize: 11,
    cursor: "pointer",
    fontWeight: 600,
  },
  deleteBtn: {
    display: "flex",
    alignItems: "center",
    gap: 5,
    background: "transparent",
    border: `1px solid ${colors.border}`,
    color: colors.textSubtle,
    borderRadius: 4,
    padding: "4px 8px",
    fontSize: 11,
    cursor: "pointer",
  },
};
