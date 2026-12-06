import React, { useState, useEffect } from 'react';
import { FolderOpen } from 'lucide-react';
import { getAppInfo } from '../utils/electronClient';
import Card from '../components/Card';
import SectionHeader from '../components/SectionHeader';
import { colors } from '../theme';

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
        <SectionHeader id="sec-about" title="About" style={{ marginBottom: 0 }} />
        <Card style={styles.card}>
          <InfoRow label="Application" value="SIDE AI Video Editor" />
          <InfoRow label="Version" value={info?.version ?? '--'} />
          <InfoRow label="Edition" value="Desktop Studio" />
        </Card>
      </section>

      <section style={styles.section} aria-labelledby="sec-paths">
        <SectionHeader id="sec-paths" title="Local storage" style={{ marginBottom: 0 }} />
        <Card style={styles.card}>
          <InfoRow label="App data directory" value={info?.dataDir ?? '--'} mono />
          <InfoRow label="Media directory" value={info?.mediaDir ?? '--'} mono />
        </Card>
        <p style={styles.note}>
          Imported VODs are copied into the media directory. Thumbnails and the VOD registry are stored alongside them. These directories are managed by the application.
        </p>
      </section>

      <section style={styles.section} aria-labelledby="sec-tools">
        <SectionHeader id="sec-tools" title="Tools" style={{ marginBottom: 0 }} />
        <Card style={styles.card}>
          <InfoRow
            label="FFprobe"
            value={info == null ? 'Checking...' : info.ffprobeAvailable ? 'Available' : 'Not found'}
            highlight={info?.ffprobeAvailable === false ? 'error' : info?.ffprobeAvailable ? 'ok' : null}
          />
        </Card>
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
    ...(highlight === 'ok' ? { color: colors.hex_4ade80 } : {}),
    ...(highlight === 'error' ? { color: colors.hex_f87171 } : {}),
  };
  return (
    <div style={styles.row}>
      <dt style={styles.rowLabel}>{label}</dt>
      <dd style={valueStyle}>{value}</dd>
    </div>
  );
}

const styles = {
  page: { padding: '28px 32px', display: 'flex', flexDirection: 'column', gap: 24, maxWidth: 720 },
  header: {},
  h1: { fontSize: 22, fontWeight: 600, color: colors.text, letterSpacing: '-0.015em' },
  section: { display: 'flex', flexDirection: 'column', gap: 10 },
  sectionLabel: {
    fontSize: 11, fontWeight: 600, color: colors.textMuted,
    textTransform: 'uppercase', letterSpacing: '0.07em',
  },
  card: {
    background: colors.surface, border: `1px solid ${colors.border}`, borderRadius: 8,
    padding: '4px 0', display: 'flex', flexDirection: 'column',
  },
  row: {
    display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'baseline',
    padding: '12px 16px', borderBottom: `1px solid ${colors.hex_1c1c1f}`,
  },
  rowLabel: { fontSize: 13, color: colors.textMuted, flexShrink: 0 },
  rowValue: { fontSize: 13, color: colors.text, textAlign: 'right', wordBreak: 'break-all' },
  mono: { fontFamily: 'monospace', fontSize: 11, color: colors.hex_a8a29e },
  note: { fontSize: 12, color: colors.hex_71717a, lineHeight: 1.5 },
  warnMsg: {
    fontSize: 12, color: colors.hex_fbbf24, background: colors.hex_1c1206,
    border: `1px solid ${colors.hex_78350f}`, borderRadius: 6, padding: '10px 14px',
  },
  errMsg: { fontSize: 13, color: colors.hex_f87171, background: colors.hex_450a0a, borderRadius: 6, padding: '10px 14px' },
};
