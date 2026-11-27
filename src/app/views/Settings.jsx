import React, { useState, useEffect } from 'react';
import { FolderOpen } from 'lucide-react';
import { getAppInfo } from '../utils/electronClient';

export default function Settings() {
  const [info, setInfo] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    getAppInfo()
      .then((res) => {
        if (active) setInfo(res);
      })
      .catch((e) => {
        if (active) {
          setError(e.message);
          setInfo({ version: '--', dataDir: '--', mediaDir: '--', ffprobeAvailable: false });
        }
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <div style={styles.page}>
      <header style={styles.header}>
        <h1 style={styles.h1}>Settings</h1>
      </header>

      {error && <p style={styles.errMsg}>{error}</p>}

      <section style={styles.section} aria-labelledby="sec-about">
        <h2 style={styles.sectionLabel} id="sec-about">About</h2>
        <div style={styles.card}>
          <InfoRow label="Application" value="SIDE AI Video Editor" />
          <InfoRow label="Version" value={info?.version ?? '--'} />
          <InfoRow label="Phase" value="3A: Desktop Foundation" />
        </div>
      </section>

      <section style={styles.section} aria-labelledby="sec-paths">
        <h2 style={styles.sectionLabel} id="sec-paths">Local storage</h2>
        <div style={styles.card}>
          <InfoRow label="App data directory" value={info?.dataDir ?? '--'} mono />
          <InfoRow label="Media directory" value={info?.mediaDir ?? '--'} mono />
        </div>
        <p style={styles.note}>
          Imported VODs are copied into the media directory. Thumbnails and the VOD registry are stored alongside them. These directories are managed by the application.
        </p>
      </section>

      <section style={styles.section} aria-labelledby="sec-tools">
        <h2 style={styles.sectionLabel} id="sec-tools">Tools</h2>
        <div style={styles.card}>
          <InfoRow
            label="FFprobe"
            value={info == null ? 'Checking...' : info.ffprobeAvailable ? 'Available' : 'Not found'}
            highlight={info?.ffprobeAvailable === false ? 'error' : info?.ffprobeAvailable ? 'ok' : null}
          />
        </div>
        {info?.ffprobeAvailable === false && (
          <p style={styles.warnMsg}>
            FFprobe was not found on PATH. Video probing and import will not work. Install FFmpeg and ensure it is on the system PATH.
          </p>
        )}
      </section>
    </div>
  );
}

function InfoRow({ label, value, mono, highlight }) {
  const valueStyle = {
    ...styles.rowValue,
    ...(mono ? styles.mono : {}),
    ...(highlight === 'ok' ? { color: '#4ade80' } : {}),
    ...(highlight === 'error' ? { color: '#f87171' } : {}),
  };
  return (
    <div style={styles.row}>
      <dt style={styles.rowLabel}>{label}</dt>
      <dd style={valueStyle}>{value}</dd>
    </div>
  );
}

const styles = {
  page: { padding: '28px 32px', display: 'flex', flexDirection: 'column', gap: 24, maxWidth: 600 },
  header: {},
  h1: { fontSize: 20, fontWeight: 600, color: '#e5e5e5', letterSpacing: '-0.01em' },
  section: { display: 'flex', flexDirection: 'column', gap: 8 },
  sectionLabel: {
    fontSize: 11, fontWeight: 600, color: '#555',
    textTransform: 'uppercase', letterSpacing: '0.07em',
  },
  card: {
    background: '#111', border: '1px solid #1f1f1f', borderRadius: 8,
    padding: '4px 0', display: 'flex', flexDirection: 'column',
  },
  row: {
    display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'baseline',
    padding: '10px 16px', borderBottom: '1px solid #161616',
  },
  rowLabel: { fontSize: 13, color: '#888', flexShrink: 0 },
  rowValue: { fontSize: 13, color: '#ccc', textAlign: 'right', wordBreak: 'break-all' },
  mono: { fontFamily: 'monospace', fontSize: 11, color: '#777' },
  note: { fontSize: 12, color: '#444', lineHeight: 1.5 },
  warnMsg: {
    fontSize: 12, color: '#fbbf24', background: '#1c1206',
    border: '1px solid #78350f', borderRadius: 6, padding: '10px 14px',
  },
  errMsg: { fontSize: 13, color: '#f87171', background: '#450a0a', borderRadius: 6, padding: '10px 14px' },
};
