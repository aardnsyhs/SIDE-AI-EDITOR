import React, { useState, useEffect } from 'react';
import { Upload, FileVideo, CheckCircle, XCircle, AlertTriangle } from 'lucide-react';
import { openFileDialog, probeVideo, importVod } from '../utils/electronClient';
import Card from '../components/Card';
import { Button } from '../components/ui/button';
import { colors, radii, spacing, typography } from '../theme';

function fmtSize(bytes) {
  if (bytes == null) return '--';
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(0)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

function fmt(seconds) {
  if (seconds == null) return '--:--';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

// Phase states: idle | selecting | validating | importing | done | error | duplicate
export default function ImportVod() {
  const [phase, setPhase] = useState('idle');
  const [selectedFile, setSelectedFile] = useState(null); // { filePath, fileName, fileSize }
  const [probedMeta, setProbedMeta] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [importedVod, setImportedVod] = useState(null);
  const [importMode, setImportMode] = useState('copy');

  // Wire File > Import VOD menu shortcut: handled in App.jsx via navigate('/import'),
  // which remounts this component, so we just need to auto-open on first render
  // only if triggered by the menu. We handle it in App.jsx instead.

  function reset() {
    setPhase('idle');
    setSelectedFile(null);
    setProbedMeta(null);
    setErrorMsg('');
    setImportedVod(null);
  }

  async function handleSelectFile() {
    setPhase('selecting');
    try {
      const file = await openFileDialog();
      if (!file) { setPhase('idle'); return; } // user cancelled
      setSelectedFile(file);
      await validateFile(file.filePath);
    } catch (e) {
      setPhase('error');
      setErrorMsg(e.message || 'Unknown error selecting file');
    }
  }

  async function validateFile(filePath) {
    setPhase('validating');
    try {
      const meta = await probeVideo(filePath);
      setProbedMeta(meta);
      setPhase('ready'); // internal name: ready to import
    } catch (e) {
      setPhase('error');
      setErrorMsg(`Validation failed: ${e.message}`);
    }
  }

  async function handleImport() {
    if (!selectedFile) return;
    setPhase('importing');
    try {
      const result = await importVod(selectedFile.filePath, importMode);
      setImportedVod(result.vod);
      setPhase(result.duplicate ? 'duplicate' : 'done');
    } catch (e) {
      setPhase('error');
      setErrorMsg(`Import failed: ${e.message}`);
    }
  }

  const isReady = phase === 'ready';
  const isBusy = ['selecting', 'validating', 'importing'].includes(phase);

  return (
    <div style={styles.page}>
      <header style={styles.header}>
        <h1 style={styles.h1}>Import VOD</h1>
        <p style={styles.subtitle}>Add a local GTA V RP stream recording to your workspace library</p>
      </header>

      {/* Idle / file picker */}
      {(phase === 'idle' || phase === 'selecting') && (
        <div style={styles.dropZone}>
          <FileVideo size={40} color={colors.textMuted} aria-hidden="true" />
          <p style={styles.dropLabel}>Select a local video file to import</p>
          <p style={styles.dropSub}>MP4, MKV, MOV, AVI, WebM, TS and other FFmpeg-readable formats</p>
          <Button
            type="button"
            variant="default"
            style={styles.selectBtn}
            className="h-auto leading-normal"
            onClick={handleSelectFile}
            disabled={phase === 'selecting'}
            aria-busy={phase === 'selecting'}
          >
            <Upload size={20} aria-hidden="true" />
            {phase === 'selecting' ? 'Opening...' : 'Choose File'}
          </Button>
        </div>
      )}

      {/* How import works (static guide, no logic) */}
      {(phase === 'idle' || phase === 'selecting') && (
        <div style={styles.steps} aria-label="How import works">
          <div style={styles.step}>
            <span style={styles.stepNum}>1</span>
            <div>
              <b style={styles.stepTitle}>Choose a file</b>
              <span style={styles.stepText}>Pick a local GTA V RP recording from your disk.</span>
            </div>
          </div>
          <div style={styles.step}>
            <span style={styles.stepNum}>2</span>
            <div>
              <b style={styles.stepTitle}>Validate</b>
              <span style={styles.stepText}>FFprobe reads format, duration, and codecs.</span>
            </div>
          </div>
          <div style={styles.step}>
            <span style={styles.stepNum}>3</span>
            <div>
              <b style={styles.stepTitle}>Import</b>
              <span style={styles.stepText}>Copy it into the library, or reference it in place without copying.</span>
            </div>
          </div>
        </div>
      )}

      {/* Validating */}
      {phase === 'validating' && (
        <StatusCard icon={null} title="Validating file..." subtitle="Running FFprobe to extract metadata." busy />
      )}

      {/* Ready to import - show file info + confirm */}
      {isReady && selectedFile && probedMeta && (
        <Card style={styles.infoCard}>
          <div style={styles.infoHeader}>
            <FileVideo size={16} color={colors.accentSoft} aria-hidden="true" />
            <span style={styles.infoFileName}>{selectedFile.fileName}</span>
          </div>
          <dl style={styles.metaGrid}>
            <MetaItem label="File size" value={fmtSize(selectedFile.fileSize)} />
            <MetaItem label="Duration" value={fmt(probedMeta.duration)} />
            <MetaItem label="Resolution" value={probedMeta.width && probedMeta.height ? `${probedMeta.width} x ${probedMeta.height}` : '--'} />
            <MetaItem label="Frame rate" value={probedMeta.fps ? `${probedMeta.fps} fps` : '--'} />
            <MetaItem label="Video codec" value={probedMeta.videoCodec || '--'} />
            <MetaItem label="Audio codec" value={probedMeta.audioCodec || 'None'} />
            {probedMeta.audioChannels != null && (
              <MetaItem label="Audio channels" value={probedMeta.audioChannels} />
            )}
            {probedMeta.formatName && (
              <MetaItem label="Container" value={probedMeta.formatName} />
            )}
          </dl>
          <fieldset style={styles.modeFieldset}>
            <legend style={styles.metaLabel}>Import mode</legend>
            <label style={styles.modeOption}>
              <input
                type="radio"
                name="import-mode"
                value="copy"
                checked={importMode === 'copy'}
                onChange={() => setImportMode('copy')}
              />
              <span><b>Copy</b> (default): file disalin ke media directory, aman kalau file asli dipindah.</span>
            </label>
            <label style={styles.modeOption}>
              <input
                type="radio"
                name="import-mode"
                value="reference"
                checked={importMode === 'reference'}
                onChange={() => setImportMode('reference')}
              />
              <span><b>Reference</b>: tanpa salin, hemat disk. File asli harus tetap di tempatnya, kalau dipindah atau berubah app akan minta relink.</span>
            </label>
          </fieldset>
          <div style={styles.actions}>
            <Button type="button" variant="secondary" style={styles.cancelBtn} className="h-auto gap-1.5 leading-normal" onClick={reset}>Cancel</Button>
            <Button type="button" variant="default" style={styles.importBtn} className="h-auto gap-1.5 leading-normal" onClick={handleImport}>
              Import to Library
            </Button>
          </div>
        </Card>
      )}

      {/* Importing */}
      {phase === 'importing' && (
        <StatusCard icon={null} title="Importing..." subtitle={importMode === 'reference' ? 'Recording the reference and extracting thumbnail. No copy is made.' : 'Copying file and extracting thumbnail. This may take a moment for large VODs.'} busy />
      )}

      {/* Success */}
      {phase === 'done' && importedVod && (
        <Card style={styles.resultCard}>
          <CheckCircle size={28} color={colors.successSoft} aria-hidden="true" />
          <div>
            <p style={styles.resultTitle}>Import complete</p>
            <p style={styles.resultSub}>{importedVod.originalName} is now in your library.</p>
          </div>
          <Button type="button" variant="default" style={styles.importBtn} className="h-auto gap-1.5 leading-normal" onClick={reset}>Import another</Button>
        </Card>
      )}

      {/* Duplicate */}
      {phase === 'duplicate' && importedVod && (
        <Card style={{ ...styles.resultCard, borderColor: colors.warningSurface }}>
          <AlertTriangle size={28} color={colors.warningSoft} aria-hidden="true" />
          <div>
            <p style={styles.resultTitle}>Already imported</p>
            <p style={styles.resultSub}>This file is already in the library as "{importedVod.originalName}".</p>
          </div>
          <Button type="button" variant="default" style={styles.importBtn} className="h-auto gap-1.5 leading-normal" onClick={reset}>OK</Button>
        </Card>
      )}

      {/* Error */}
      {phase === 'error' && (
        <Card style={{ ...styles.resultCard, borderColor: colors.dangerStrong, background: colors.dangerSurface }}>
          <XCircle size={28} color={colors.dangerSoft} aria-hidden="true" />
          <div>
            <p style={styles.resultTitle}>Import failed</p>
            <p style={styles.resultSub}>{errorMsg}</p>
          </div>
          <Button type="button" variant="secondary" style={styles.cancelBtn} className="h-auto gap-1.5 leading-normal" onClick={reset}>Dismiss</Button>
        </Card>
      )}
    </div>
  );
}

function MetaItem({ label, value }) {
  return (
    <>
      <dt style={styles.metaLabel}>{label}</dt>
      <dd style={styles.metaValue}>{value}</dd>
    </>
  );
}

function StatusCard({ title, subtitle, busy }) {
  return (
    <div style={styles.statusCard} role="status" aria-busy={busy} aria-label={title}>
      {busy && <div style={styles.spinner} aria-hidden="true" />}
      <div>
        <p style={styles.statusTitle}>{title}</p>
        {subtitle && <p style={styles.statusSub}>{subtitle}</p>}
      </div>
    </div>
  );
}

const styles = {
  page: { padding: '32px 32px 36px', display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 1180, width: '100%', margin: '0 auto' },
  header: {},
  h1: { ...typography.scale.h1, color: colors.text, margin: 0 },
  subtitle: { fontSize: typography.sizes.base, color: colors.textMuted, margin: '4px 0 0', lineHeight: typography.lineHeights.normal },

  dropZone: {
    border: `1.5px dashed ${colors.borderStrong}`, borderRadius: radii.xl, padding: '64px 32px',
    display: 'flex', flexDirection: 'column', alignItems: 'center', gap: spacing.md,
    background: colors.surface,
  },
  dropLabel: { fontSize: typography.sizes.lg, color: colors.text, fontWeight: typography.weights.semibold, margin: 0 },
  dropSub: { fontSize: typography.sizes.base, color: colors.textMuted, textAlign: 'center', maxWidth: 420, lineHeight: typography.lineHeights.normal, margin: 0 },
  selectBtn: {
    display: 'flex', alignItems: 'center', gap: spacing.sm,
    background: colors.accentHover, color: colors.accentInk, border: `1px solid ${colors.accentHover}`,
    borderRadius: radii.md, padding: '9px 20px', fontSize: typography.sizes.base, fontWeight: typography.weights.semibold, cursor: 'pointer', marginTop: spacing.xs,
  },

  steps: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    gap: 16,
  },
  step: {
    display: 'flex',
    gap: 12,
    alignItems: 'flex-start',
    background: colors.surface,
    border: `1px solid ${colors.border}`,
    borderRadius: radii.lg,
    padding: '16px 18px',
  },
  stepNum: {
    width: 24,
    height: 24,
    flexShrink: 0,
    borderRadius: '50%',
    background: colors.accentSurface,
    border: `1px solid ${colors.borderStrong}`,
    color: colors.text,
    fontSize: 12,
    fontWeight: 700,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepTitle: { fontSize: typography.sizes.base, fontWeight: typography.weights.semibold, color: colors.text, display: 'block' },
  stepText: { fontSize: typography.sizes.sm, color: colors.textMuted, lineHeight: typography.lineHeights.normal, display: 'block', marginTop: 2 },

  infoCard: {
    background: colors.surface, border: `1px solid ${colors.border}`, borderRadius: radii.lg, padding: '20px 24px',
    display: 'flex', flexDirection: 'column', gap: spacing.lg, maxWidth: 720,
  },
  infoHeader: { display: 'flex', alignItems: 'center', gap: 10 },
  infoFileName: { fontSize: typography.sizes.md, fontWeight: typography.weights.semibold, color: colors.text, wordBreak: 'break-all' },
  metaGrid: { display: 'grid', gridTemplateColumns: 'auto 1fr', rowGap: 8, columnGap: 24 },
  metaLabel: { fontSize: typography.sizes.sm, color: colors.textMuted },
  metaValue: { fontSize: typography.sizes.sm, color: colors.text, fontVariantNumeric: 'tabular-nums' },
  actions: { display: 'flex', gap: 10, justifyContent: 'flex-end', paddingTop: 4 },
  modeFieldset: { border: `1px solid ${colors.border}`, borderRadius: radii.md, padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 8 },
  modeOption: { display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: typography.sizes.sm, color: colors.textMuted, lineHeight: typography.lineHeights.normal, cursor: 'pointer' },
  cancelBtn: {
    background: colors.surfaceRaised, border: `1px solid ${colors.border}`, color: colors.textSecondary,
    borderRadius: radii.md, padding: '8px 16px', fontSize: typography.sizes.base, cursor: 'pointer',
  },
  importBtn: {
    background: colors.accentHover, color: colors.accentInk, border: `1px solid ${colors.accentHover}`,
    borderRadius: radii.md, padding: '8px 16px', fontSize: typography.sizes.base, fontWeight: typography.weights.semibold, cursor: 'pointer',
  },

  resultCard: {
    display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: spacing.md,
    background: colors.successSurface, border: `1px solid ${colors.successStrong}`, borderRadius: radii.lg, padding: '24px', maxWidth: 720,
  },
  resultTitle: { fontSize: typography.sizes.lg, fontWeight: typography.weights.semibold, color: colors.text },
  resultSub: { fontSize: typography.sizes.base, color: colors.textMuted, marginTop: 2, lineHeight: typography.lineHeights.normal },

  statusCard: {
    display: 'flex', alignItems: 'center', gap: 14,
    background: colors.surface, border: `1px solid ${colors.border}`, borderRadius: 8, padding: '20px 24px', maxWidth: 720,
  },
  statusTitle: { fontSize: 14, fontWeight: 600, color: colors.text },
  statusSub: { fontSize: 12, color: colors.textSubtle, marginTop: 3 },
  spinner: {
    width: 20, height: 20, border: `2px solid ${colors.border}`,
    borderTopColor: colors.accentHover, borderRadius: '50%',
    animation: 'spin 0.8s linear infinite', flexShrink: 0,
  },
};
