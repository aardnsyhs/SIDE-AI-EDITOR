import React, { useState, useEffect } from 'react';
import { Upload, FileVideo, CheckCircle, XCircle, AlertTriangle } from 'lucide-react';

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
    if (!window.electronAPI) return;
    setPhase('selecting');
    try {
      const file = await window.electronAPI.openFileDialog();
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
      const meta = await window.electronAPI.probeVideo(filePath);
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
      const result = await window.electronAPI.importVod(selectedFile.filePath);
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
          <FileVideo size={36} color="#2a2a2a" aria-hidden="true" />
          <p style={styles.dropLabel}>Select a local video file to import</p>
          <p style={styles.dropSub}>MP4, MKV, MOV, AVI, WebM, TS and other FFmpeg-readable formats</p>
          <button
            style={styles.selectBtn}
            onClick={handleSelectFile}
            disabled={phase === 'selecting'}
            aria-busy={phase === 'selecting'}
          >
            <Upload size={14} aria-hidden="true" />
            {phase === 'selecting' ? 'Opening...' : 'Choose File'}
          </button>
        </div>
      )}

      {/* Validating */}
      {phase === 'validating' && (
        <StatusCard icon={null} title="Validating file..." subtitle="Running FFprobe to extract metadata." busy />
      )}

      {/* Ready to import - show file info + confirm */}
      {isReady && selectedFile && probedMeta && (
        <div style={styles.infoCard}>
          <div style={styles.infoHeader}>
            <FileVideo size={18} color="#60a5fa" aria-hidden="true" />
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
            <button style={styles.cancelBtn} onClick={reset}>Cancel</button>
            <button style={styles.importBtn} onClick={handleImport}>
              Import to Library
            </button>
          </div>
        </div>
      )}

      {/* Importing */}
      {phase === 'importing' && (
        <StatusCard icon={null} title="Importing..." subtitle="Copying file and extracting thumbnail. This may take a moment for large VODs." busy />
      )}

      {/* Success */}
      {phase === 'done' && importedVod && (
        <div style={styles.resultCard}>
          <CheckCircle size={28} color="#4ade80" aria-hidden="true" />
          <div>
            <p style={styles.resultTitle}>Import complete</p>
            <p style={styles.resultSub}>{importedVod.originalName} is now in your library.</p>
          </div>
          <button style={styles.importBtn} onClick={reset}>Import another</button>
        </div>
      )}

      {/* Duplicate */}
      {phase === 'duplicate' && importedVod && (
        <div style={{ ...styles.resultCard, borderColor: '#854d0e' }}>
          <AlertTriangle size={28} color="#facc15" aria-hidden="true" />
          <div>
            <p style={styles.resultTitle}>Already imported</p>
            <p style={styles.resultSub}>This file is already in the library as "{importedVod.originalName}".</p>
          </div>
          <button style={styles.importBtn} onClick={reset}>OK</button>
        </div>
      )}

      {/* Error */}
      {phase === 'error' && (
        <div style={{ ...styles.resultCard, borderColor: '#7f1d1d', background: '#0d0505' }}>
          <XCircle size={28} color="#f87171" aria-hidden="true" />
          <div>
            <p style={styles.resultTitle}>Import failed</p>
            <p style={styles.resultSub}>{errorMsg}</p>
          </div>
          <button style={styles.cancelBtn} onClick={reset}>Dismiss</button>
        </div>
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
  h1: { fontSize: 20, fontWeight: 600, color: '#e5e5e5', letterSpacing: '-0.01em' },

  dropZone: {
    border: '2px dashed #222', borderRadius: 10, padding: '48px 32px',
    display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12,
    background: '#0d0d0d',
  },
  dropLabel: { fontSize: 15, color: '#888', fontWeight: 500 },
  dropSub: { fontSize: 12, color: '#444', textAlign: 'center', maxWidth: 360 },
  selectBtn: {
    display: 'flex', alignItems: 'center', gap: 8,
    background: '#1d4ed8', color: '#fff', border: 'none',
    borderRadius: 6, padding: '9px 20px', fontSize: 13, fontWeight: 500, cursor: 'pointer', marginTop: 4,
  },

  infoCard: {
    background: '#111', border: '1px solid #1f1f1f', borderRadius: 8, padding: '20px 24px',
    display: 'flex', flexDirection: 'column', gap: 16,
  },
  infoHeader: { display: 'flex', alignItems: 'center', gap: 10 },
  infoFileName: { fontSize: 14, fontWeight: 600, color: '#e5e5e5', wordBreak: 'break-all' },
  metaGrid: { display: 'grid', gridTemplateColumns: 'auto 1fr', rowGap: 6, columnGap: 20 },
  metaLabel: { fontSize: 12, color: '#555' },
  metaValue: { fontSize: 12, color: '#aaa', fontVariantNumeric: 'tabular-nums' },
  actions: { display: 'flex', gap: 10, justifyContent: 'flex-end', paddingTop: 4 },
  cancelBtn: {
    background: 'transparent', border: '1px solid #2a2a2a', color: '#888',
    borderRadius: 6, padding: '8px 16px', fontSize: 13, cursor: 'pointer',
  },
  importBtn: {
    background: '#1d4ed8', color: '#fff', border: 'none',
    borderRadius: 6, padding: '8px 16px', fontSize: 13, fontWeight: 500, cursor: 'pointer',
  },

  resultCard: {
    display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 12,
    background: '#0d1a0d', border: '1px solid #14532d', borderRadius: 8, padding: '24px',
  },
  resultTitle: { fontSize: 15, fontWeight: 600, color: '#e5e5e5' },
  resultSub: { fontSize: 13, color: '#888', marginTop: 2 },

  statusCard: {
    display: 'flex', alignItems: 'center', gap: 14,
    background: '#111', border: '1px solid #1f1f1f', borderRadius: 8, padding: '20px 24px',
  },
  statusTitle: { fontSize: 14, fontWeight: 600, color: '#e5e5e5' },
  statusSub: { fontSize: 12, color: '#666', marginTop: 3 },
  spinner: {
    width: 20, height: 20, border: '2px solid #222',
    borderTopColor: '#3b82f6', borderRadius: '50%',
    animation: 'spin 0.8s linear infinite', flexShrink: 0,
  },
};
