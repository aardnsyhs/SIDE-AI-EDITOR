import React, { useState, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { RefreshCw, Trash2, AlertCircle, Film, Upload } from "lucide-react";
import MediaPlaceholder from "../components/MediaPlaceholder";
import StatusBadge from "../components/StatusBadge";
import Card from "../components/Card";
import { Button } from "../components/ui/button";
import EmptyState from "../components/EmptyState";
import { Skeleton } from "../components/ui/skeleton";
import {
  listVods,
  getThumbnailData,
  deleteVodRecord,
  relinkVod,
} from "../utils/electronClient";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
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

function VodCard({ vod, onDelete, onRelinked }) {
  const [thumb, setThumb] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleteError, setDeleteError] = useState(null);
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

  // Destructive confirm lives in an AlertDialog (replaces window.confirm);
  // a failed delete stays visible as a persistent inline error in the card
  // (replaces window.alert) so the failure is not lost when a dialog closes.
  const [relinking, setRelinking] = useState(false);
  const sourceStatus = vod.sourceStatus;
  const sourceProblem =
    sourceStatus && sourceStatus.status !== "ok" ? sourceStatus : null;

  async function handleRelink() {
    setDeleteError(null);
    setRelinking(true);
    try {
      const res = await relinkVod(vod.id);
      if (res.ok && onRelinked) onRelinked();
    } catch (e) {
      setDeleteError(`Relink failed: ${e.message}`);
    } finally {
      setRelinking(false);
    }
  }

  async function handleDelete() {
    setDeleteError(null);
    setDeleting(true);
    try {
      await deleteVodRecord(vod.id);
      onDelete(vod.id);
    } catch (e) {
      setDeleteError(`Delete failed: ${e.message}`);
      setDeleting(false);
    }
  }

  return (
    <>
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
        <span style={styles.durBadge}>{fmt(vod.meta?.duration)}</span>
      </div>
      <div style={styles.cardBody}>
        <p style={styles.cardName} title={vod.originalName}>
          {vod.originalName}
        </p>
        <span style={styles.cardMeta}>
          {vod.meta?.width && vod.meta?.height
            ? `${vod.meta.width}x${vod.meta.height}`
            : "--"}
          {` \u00b7 `}
          {vod.meta?.fps ? `${vod.meta.fps} fps` : "--"}
          {` \u00b7 `}
          {fmtSize(vod.meta?.fileSize)}
        </span>
        <span style={styles.cardSub}>
          Imported {fmtDate(vod.importedAt)} &middot;{" "}
          {vod.analysisJobs?.length || 0} job
          {(vod.analysisJobs?.length || 0) === 1 ? "" : "s"}
        </span>
        <span style={styles.cardSub}>
          {vod.importMode === "reference" ? "Reference (tanpa salin)" : "Copy"}
          {vod.mediaCleanedAt ? " \u00b7 media copy dibersihkan, re-import untuk render lagi" : ""}
        </span>
        {sourceProblem && (
          <p style={styles.deleteError} role="alert">
            {sourceProblem.message}
          </p>
        )}
        {vod.analysisJobs?.length > 0 && (
          <div
            style={styles.jobs}
            aria-label={`Analysis jobs for ${vod.originalName}`}
          >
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
                  {job.needsRecovery ? " \u00b7 Recovery needed" : ""}
                </span>
                <span style={styles.jobMeta}>
                  {job.updatedAt ? fmtDate(job.updatedAt) : "Date unavailable"}
                  {job.hasCandidateResults ? "" : " \u00b7 Results unavailable"}
                </span>
              </button>
            ))}
          </div>
        )}
        <div style={styles.cardFooter}>
          <StatusBadge status={vod.status} />
          <div style={styles.footerActions}>
            <Button
              type="button"
              variant="default"
              size="sm"
              style={styles.reviewBtn}
              className="h-auto leading-normal"
              onClick={() =>
                navigate(`/review?vodId=${encodeURIComponent(vod.id)}`)
              }
              aria-label={`Review highlights for ${vod.originalName}`}
            >
              <Film size={16} aria-hidden="true" />
              Review
            </Button>
            {vod.importMode === "reference" && sourceProblem && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                style={styles.deleteBtn}
                className="h-auto leading-normal"
                onClick={handleRelink}
                disabled={relinking}
                aria-label={`Relink ${vod.originalName}`}
              >
                {relinking ? "Relinking..." : "Relink"}
              </Button>
            )}
            <Button
              type="button"
              variant="danger"
              size="sm"
              style={styles.deleteBtn}
              className="h-auto leading-normal"
              onClick={() => setConfirmOpen(true)}
              disabled={deleting}
              aria-label={`Remove ${vod.originalName}`}
            >
              <Trash2 size={16} aria-hidden="true" />
              {deleting ? "Removing..." : "Remove"}
            </Button>
          </div>
        </div>
        {deleteError && (
          <p style={styles.deleteError} role="alert">
            {deleteError}
          </p>
        )}
      </div>
    </Card>
    <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove this VOD?</AlertDialogTitle>
          <AlertDialogDescription>
            {vod.importMode === "reference"
              ? `Remove "${vod.originalName}" from the library? The original file stays untouched, only the library record and thumbnail are removed.`
              : `Remove "${vod.originalName}" from the library? The stored copy will be deleted.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={handleDelete}>Remove</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    </>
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
          <Button
            type="button"
            variant="ghost"
            size="sm"
            style={styles.refreshBtn}
            className="h-auto leading-normal"
            onClick={load}
            aria-label="Refresh library"
          >
            <RefreshCw size={16} aria-hidden="true" />
            Refresh
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            className="h-[30px] px-2.5 font-semibold gap-1.5 border border-primary"
            onClick={() => navigate("/import")}
          >
            <Upload size={16} aria-hidden="true" />
            Import VOD
          </Button>
        </div>
      </header>

      {error && (
        <div style={styles.errorBanner} role="alert">
          <AlertCircle size={16} aria-hidden="true" />
          <span>Failed to load library: {error}</span>
        </div>
      )}

      {vods === null && (
        <ul style={styles.grid} role="list" aria-label="Loading library">
          {[0, 1, 2].map((i) => (
            <li key={i}>
              <div style={styles.card}>
                <Skeleton className="aspect-video w-full rounded-none" />
                <div style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 8 }}>
                  <Skeleton className="h-4 w-3/4" />
                  <Skeleton className="h-3 w-1/2" />
                  <Skeleton className="h-3 w-2/3" />
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {vods !== null && vods.length === 0 && !error && (
        <Card style={styles.emptyCard}>
          <EmptyState
            icon={Film}
            title="No VODs in library"
            description="Use Import VOD to add footage."
            style={styles.empty}
            action={
              <Button type="button" variant="default" className="h-[39px] font-semibold gap-1.5 border border-primary" onClick={() => navigate("/import")}>
                <Upload size={16} aria-hidden="true" />
                Import VOD
              </Button>
            }
          />
        </Card>
      )}

      {vods !== null && vods.length > 0 && (
        <ul style={styles.grid} role="list" aria-label="Imported VODs">
          {vods.map((v) => (
            <li key={v.id}>
              <VodCard vod={v} onDelete={handleDelete} onRelinked={load} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const styles = {
  page: {
    padding: "32px 32px 36px",
    display: "flex",
    flexDirection: "column",
    gap: 28,
    maxWidth: 1180,
    width: "100%",
    margin: "0 auto",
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
    ...typography.scale.h1,
    color: colors.text,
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
  emptyHeading: { ...typography.scale.title, color: colors.textSubtle },
  emptyText: { fontSize: 13, color: colors.textSubtle },
  grid: {
    listStyle: "none",
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))",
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
    height: "100%",
    transition: "border-color 0.15s, box-shadow 0.15s",
  },
  cardHover: {
    borderColor: colors.borderStrong,
    boxShadow: shadows.md,
  },
  cardThumb: {
    position: "relative",
    aspectRatio: "16 / 9",
    background: colors.background,
    display: "flex",
    justifyContent: "center",
    alignItems: "center",
    padding: 0,
    overflow: "hidden",
  },
  thumbImg: {
    position: "absolute",
    inset: 0,
    width: "100%",
    height: "100%",
    display: "block",
    objectFit: "cover",
  },
  durBadge: {
    position: "absolute",
    right: 8,
    bottom: 8,
    background: "rgba(0, 0, 0, 0.78)",
    fontSize: 11,
    fontWeight: 700,
    fontFamily: typography.monoFamily,
    fontVariantNumeric: 'tabular-nums',
    padding: "3px 7px",
    borderRadius: radii.sm,
    color: colors.text,
  },
  cardBody: {
    padding: "14px 16px",
    display: "flex",
    flexDirection: "column",
    gap: 5,
    flex: 1,
  },
  cardName: {
    ...typography.scale.title,
    color: colors.text,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  cardMeta: {
    color: colors.textMuted,
    ...typography.scale.control,
    display: "block",
  },
  cardSub: {
    color: colors.textSubtle,
    ...typography.scale.control,
    fontWeight: 400,
    display: "block",
  },
  jobs: {
    display: "flex",
    flexDirection: "column",
    gap: 4,
    maxHeight: 128,
    overflowY: "auto",
    marginTop: 5,
  },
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
  deleteError: {
    color: colors.dangerSoft,
    fontSize: 12,
    padding: "0 16px 12px",
    margin: 0,
  },
};
