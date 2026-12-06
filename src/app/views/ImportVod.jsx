import React, { useState, useEffect } from 'react';
import { Upload, FileVideo, CheckCircle, XCircle, AlertTriangle } from 'lucide-react';
import { openFileDialog, probeVideo, importVod } from '../utils/electronClient';
import Card from '../components/Card';
import AppButton from '../components/AppButton';
import { colors } from '../theme';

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
      const result = await importVod(selectedFile.filePath);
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
      </header>

      {/* Idle / file picker */}
      {(phase === 'idle' || phase === 'selecting') && (
        <div style={styles.dropZone}>
          <FileVideo size={36} color={colors.textMuted} aria-hidden="true" />
          <p style={styles.dropLabel}>Select a local video file to import</p>
          <p style={styles.dropSub}>MP4, MKV, MOV, AVI, WebM, TS and other FFmpeg-readable formats</p>
          <AppButton
            variant="primary"
            style={styles.selectBtn}
            onClick={handleSelectFile}
            disabled={phase === 'selecting'}
            aria-busy={phase === 'selecting'}
          >
            <Upload size={14} aria-hidden="true" />
            {phase === 'selecting' ? 'Opening...' : 'Choose File'}
          </AppButton>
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
            <FileVideo size={18} color={colors.hex_60a5fa} aria-hidden="true" />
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
          <div style={styles.actions}>
            <AppButton variant="secondary" style={styles.cancelBtn} onClick={reset}>Cancel</AppButton>
            <AppButton variant="primary" style={styles.importBtn} onClick={handleImport}>
              Import to Library
            </AppButton>
          </div>
        </Card>
      )}

      {/* Importing */}
      {phase === 'importing' && (
        <StatusCard icon={null} title="Importing..." subtitle="Copying file and extracting thumbnail. This may take a moment for large VODs." busy />
      )}

      {/* Success */}
      {phase === 'done' && importedVod && (
        <Card style={styles.resultCard}>
          <CheckCircle size={28} color={colors.hex_4ade80} aria-hidden="true" />
          <div>
            <p style={styles.resultTitle}>Import complete</p>
            <p style={styles.resultSub}>{importedVod.originalName} is now in your library.</p>
          </div>
          <AppButton variant="primary" style={styles.importBtn} onClick={reset}>Import another</AppButton>
        </Card>
      )}

      {/* Duplicate */}
      {phase === 'duplicate' && importedVod && (
        <Card style={{ ...styles.resultCard, borderColor: colors.hex_854d0e }}>
          <AlertTriangle size={28} color={colors.hex_facc15} aria-hidden="true" />
          <div>
            <p style={styles.resultTitle}>Already imported</p>
            <p style={styles.resultSub}>This file is already in the library as "{importedVod.originalName}".</p>
          </div>
          <AppButton variant="primary" style={styles.importBtn} onClick={reset}>OK</AppButton>
        </Card>
      )}

      {/* Error */}
      {phase === 'error' && (
        <Card style={{ ...styles.resultCard, borderColor: colors.hex_7f1d1d, background: colors.hex_0d0505 }}>
          <XCircle size={28} color={colors.hex_f87171} aria-hidden="true" />
          <div>
            <p style={styles.resultTitle}>Import failed</p>
            <p style={styles.resultSub}>{errorMsg}</p>
          </div>
          <AppButton variant="secondary" style={styles.cancelBtn} onClick={reset}>Dismiss</AppButton>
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
  page: { padding: '28px 32px', display: 'flex', flexDirection: 'column', gap: 20, maxWidth: 640 },
  header: {},
  h1: { fontSize: 22, fontWeight: 600, color: colors.text, letterSpacing: '-0.015em' },

  dropZone: {
    border: `2px dashed ${colors.border}`, borderRadius: 10, padding: '48px 32px',
    display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12,
    background: colors.surface,
  },
  dropLabel: { fontSize: 15, color: colors.text, fontWeight: 500 },
  dropSub: { fontSize: 12, color: colors.textMuted, textAlign: 'center', maxWidth: 380 },
  selectBtn: {
    display: 'flex', alignItems: 'center', gap: 8,
    background: colors.hex_1d4ed8, color: colors.hex_fff, border: 'none',
    borderRadius: 6, padding: '9px 20px', fontSize: 13, fontWeight: 500, cursor: 'pointer', marginTop: 4,
  },

  infoCard: {
    background: colors.hex_111, border: `1px solid ${colors.hex_1f1f1f}`, borderRadius: 8, padding: '20px 24px',
    display: 'flex', flexDirection: 'column', gap: 16,
  },
  infoHeader: { display: 'flex', alignItems: 'center', gap: 10 },
  infoFileName: { fontSize: 14, fontWeight: 600, color: colors.hex_e5e5e5, wordBreak: 'break-all' },
  metaGrid: { display: 'grid', gridTemplateColumns: 'auto 1fr', rowGap: 6, columnGap: 20 },
  metaLabel: { fontSize: 12, color: colors.hex_555 },
  metaValue: { fontSize: 12, color: colors.hex_aaa, fontVariantNumeric: 'tabular-nums' },
  actions: { display: 'flex', gap: 10, justifyContent: 'flex-end', paddingTop: 4 },
  cancelBtn: {
    background: 'transparent', border: `1px solid ${colors.hex_2a2a2a}`, color: colors.hex_888,
    borderRadius: 6, padding: '8px 16px', fontSize: 13, cursor: 'pointer',
  },
  importBtn: {
    background: colors.hex_1d4ed8, color: colors.hex_fff, border: 'none',
    borderRadius: 6, padding: '8px 16px', fontSize: 13, fontWeight: 500, cursor: 'pointer',
  },

  resultCard: {
    display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 12,
    background: colors.hex_0d1a0d, border: `1px solid ${colors.hex_14532d}`, borderRadius: 8, padding: '24px',
  },
  resultTitle: { fontSize: 15, fontWeight: 600, color: colors.hex_e5e5e5 },
  resultSub: { fontSize: 13, color: colors.hex_888, marginTop: 2 },

  statusCard: {
    display: 'flex', alignItems: 'center', gap: 14,
    background: colors.hex_111, border: `1px solid ${colors.hex_1f1f1f}`, borderRadius: 8, padding: '20px 24px',
  },
  statusTitle: { fontSize: 14, fontWeight: 600, color: colors.hex_e5e5e5 },
  statusSub: { fontSize: 12, color: colors.hex_666, marginTop: 3 },
  spinner: {
    width: 20, height: 20, border: `2px solid ${colors.hex_222}`,
    borderTopColor: colors.hex_3b82f6, borderRadius: '50%',
    animation: 'spin 0.8s linear infinite', flexShrink: 0,
  },
};
