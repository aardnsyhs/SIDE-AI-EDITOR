import React, { useState } from 'react';
import {
  CheckCircle2,
  AlertCircle,
  FileCheck,
  Download,
  Film,
} from 'lucide-react';
import { colors, shadows } from '../../theme';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';

export default function ExportHandoffModal({
  isOpen,
  onClose,
  approvedCandidates = [],
  vod = null,
  jobId = null,
  onConfirmExport,
  onStartRender = null,
}) {
  const [isExporting, setIsExporting] = useState(false);
  const [exportResult, setExportResult] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);

  const totalDuration = approvedCandidates.reduce(
    (sum, c) => sum + Math.max(0, c.trim_end_sec - c.trim_start_sec),
    0
  );

  const handleExport = async () => {
    setIsExporting(true);
    setErrorMsg(null);
    try {
      const res = await onConfirmExport();
      setExportResult(res);
    } catch (err) {
      setErrorMsg(err.message || 'Export failed');
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-w-[540px] gap-0 overflow-hidden p-0">
        <DialogHeader
          className="flex-row items-center justify-between space-y-0 pr-12 text-left"
          style={styles.header}
        >
          <DialogTitle style={styles.title}>
            <span style={styles.titleGroup}>
              <FileCheck size={16} aria-hidden="true" style={{ color: colors.accent }} />
              Export Renderer Handoff Contract
            </span>
          </DialogTitle>
        </DialogHeader>

        {/* Modal Body */}
        <div style={styles.body}>
          {exportResult ? (
            <div style={styles.successState}>
              <CheckCircle2 size={36} aria-hidden="true" style={{ color: colors.success }} />
              <h4 style={styles.successHeading}>Handoff Contract Exported</h4>
              <p style={styles.successText}>
                {exportResult.candidateCount || approvedCandidates.length} approved moments exported to:
              </p>
              <code style={styles.pathCode}>{exportResult.handoffPath}</code>
              <p style={styles.infoNote}>
                Ready for Intel QSV FFmpeg pipeline (default) or Remotion compositor.
              </p>
            </div>
          ) : (
            <>
              <DialogDescription style={styles.description}>
                Compiles approved roleplay moments into a validated handoff contract (`render_handoff.json`)
                with exact trim boundaries, 9:16 portrait framing coordinates, and brand typography anchors.
              </DialogDescription>

              {/* Summary Metrics */}
              <div style={styles.statsGrid}>
                <div style={styles.statItem}>
                  <span style={styles.statLabel}>Approved Moments</span>
                  <span style={styles.statValue}>{approvedCandidates.length}</span>
                </div>
                <div style={styles.statItem}>
                  <span style={styles.statLabel}>Total Render Duration</span>
                  <span style={styles.statValue}>{totalDuration.toFixed(1)}s</span>
                </div>
                <div style={styles.statItem}>
                  <span style={styles.statLabel}>Target Format</span>
                  <span style={styles.statValue}>1080x1920 @ 60fps</span>
                </div>
              </div>

              {/* Candidate List Preview */}
              <div style={styles.previewList}>
                <h4 style={styles.previewHeading}>Moments to Render:</h4>
                <ul style={styles.candidatesUl} role="list">
                  {approvedCandidates.map((c, idx) => (
                    <li key={c.id || idx} style={styles.candidateRow}>
                      <Film size={16} aria-hidden="true" style={{ color: colors.accent }} />
                      <span style={styles.candScenario}>{c.scenario}</span>
                      <span style={styles.candTimes}>
                        {c.trim_start_sec.toFixed(1)}s &rarr; {c.trim_end_sec.toFixed(1)}s ({Math.max(0, c.trim_end_sec - c.trim_start_sec).toFixed(1)}s)
                      </span>
                      <span style={styles.candCrop}>
                        Crop X: {Math.round((c.crop_offset_x ?? 0.5) * 100)}%
                      </span>
                    </li>
                  ))}
                </ul>
              </div>

              {/* Invariants Checklist */}
              <div style={styles.checklist}>
                <div style={styles.checkItem}>
                  <CheckCircle2 size={16} aria-hidden="true" style={{ color: colors.success }} />
                  <span>3-Band Layout: Top 460px, Center 1000px, Bottom 460px</span>
                </div>
                <div style={styles.checkItem}>
                  <CheckCircle2 size={16} aria-hidden="true" style={{ color: colors.success }} />
                  <span>Brand Watermark: Montserrat Bold 38px at Y=428</span>
                </div>
                <div style={styles.checkItem}>
                  <CheckCircle2 size={16} aria-hidden="true" style={{ color: colors.success }} />
                  <span>Brand Subtitles: Bungee Regular 54px at Y=1562</span>
                </div>
              </div>

              {errorMsg && (
                <div style={styles.errorBanner} role="alert">
                  <AlertCircle size={16} aria-hidden="true" />
                  <span>{errorMsg}</span>
                </div>
              )}
            </>
          )}
        </div>

        {/* Modal Footer */}
        <DialogFooter style={styles.footer}>
          {exportResult ? (
            <div style={{ display: 'flex', gap: 10, width: '100%', justifyContent: 'flex-end' }}>
              <button style={styles.cancelBtn} onClick={onClose}>
                Close
              </button>
              {onStartRender && (
                <button
                  style={styles.primaryBtn}
                  onClick={() => {
                    onClose();
                    onStartRender();
                  }}
                >
                  <Film size={16} aria-hidden="true" />
                  <span>Render Branded MP4s Now</span>
                </button>
              )}
            </div>
          ) : (
            <>
              <button style={styles.cancelBtn} onClick={onClose} disabled={isExporting}>
                Cancel
              </button>
              <button
                style={styles.primaryBtn}
                onClick={handleExport}
                disabled={isExporting || approvedCandidates.length === 0}
              >
                <Download size={16} aria-hidden="true" />
                <span>{isExporting ? 'Exporting...' : 'Export Handoff Contract'}</span>
              </button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const styles = {
  backdrop: {
    position: 'fixed',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    background: 'rgba(0, 0, 0, 0.75)',
    backdropFilter: 'blur(3px)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 100,
  },
  modalCard: {
    width: '90%',
    maxWidth: 540,
    background: colors.surface,
    border: `1px solid ${colors.border}`,
    borderRadius: 8,
    boxShadow: '0 8px 30px rgba(0,0,0,0.8)',
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
  },
  header: {
    padding: '14px 18px',
    borderBottom: `1px solid ${colors.border}`,
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    background: colors.surfaceRaised,
  },
  titleGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
  },
  title: {
    fontSize: 14,
    fontWeight: 700,
    color: colors.text,
    margin: 0,
  },
  closeBtn: {
    background: 'transparent',
    border: 'none',
    color: colors.textMuted,
    cursor: 'pointer',
    padding: 4,
  },
  body: {
    padding: '16px 18px',
    display: 'flex',
    flexDirection: 'column',
    gap: 14,
    maxHeight: '70vh',
    overflowY: 'auto',
  },
  description: {
    fontSize: 12,
    color: colors.textMuted,
    lineHeight: 1.4,
  },
  statsGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, 1fr)',
    gap: 8,
    background: colors.surface,
    padding: '10px 12px',
    borderRadius: 6,
    border: `1px solid ${colors.border}`,
  },
  statItem: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
  },
  statLabel: {
    fontSize: 10,
    color: colors.textSubtle,
  },
  statValue: {
    fontSize: 13,
    fontWeight: 700,
    color: colors.accent,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
  },
  previewList: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
  },
  previewHeading: {
    fontSize: 11,
    fontWeight: 700,
    color: colors.text,
    margin: 0,
  },
  candidatesUl: {
    listStyle: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    maxHeight: 120,
    overflowY: 'auto',
  },
  candidateRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    background: colors.surfaceRaised,
    padding: '4px 8px',
    borderRadius: 4,
    fontSize: 11,
  },
  candScenario: {
    fontWeight: 600,
    color: colors.text,
    minWidth: 100,
  },
  candTimes: {
    color: colors.textMuted,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
    flex: 1,
  },
  candCrop: {
    color: colors.textSubtle,
    fontSize: 10,
  },
  checklist: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    padding: '8px 10px',
    background: colors.surface,
    borderRadius: 6,
    border: `1px solid ${colors.border}`,
  },
  checkItem: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    fontSize: 11,
    color: colors.textMuted,
  },
  errorBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    background: colors.dangerSurface,
    border: `1px solid ${colors.danger}`,
    color: colors.danger,
    padding: '8px 10px',
    borderRadius: 6,
    fontSize: 12,
  },
  successState: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    textAlign: 'center',
    gap: 8,
    padding: '16px 0',
  },
  successHeading: {
    fontSize: 15,
    fontWeight: 700,
    color: colors.text,
    margin: 0,
  },
  successText: {
    fontSize: 12,
    color: colors.textMuted,
  },
  pathCode: {
    fontSize: 11,
    fontFamily: 'monospace',
    background: colors.background,
    border: `1px solid ${colors.border}`,
    color: colors.success,
    padding: '4px 8px',
    borderRadius: 4,
    maxWidth: '100%',
    overflowX: 'auto',
  },
  infoNote: {
    fontSize: 11,
    color: colors.textSubtle,
  },
  footer: {
    padding: '12px 18px',
    borderTop: `1px solid ${colors.border}`,
    display: 'flex',
    justifyContent: 'flex-end',
    gap: 8,
    background: colors.surfaceRaised,
  },
  cancelBtn: {
    background: colors.border,
    border: `1px solid ${colors.borderStrong}`,
    color: colors.text,
    padding: '6px 12px',
    borderRadius: 4,
    fontSize: 12,
    cursor: 'pointer',
  },
  primaryBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    background: colors.accentHover,
    border: `1px solid ${colors.accent}`,
    color: colors.accentInk,
    padding: '6px 12px',
    borderRadius: 4,
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
  },
};
