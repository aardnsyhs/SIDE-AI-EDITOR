import React, { useState, useEffect } from 'react';
import { getAppInfo } from '../utils/electronClient';
import Card from '../components/Card';
import SectionHeader from '../components/SectionHeader';
import { colors, radii, spacing, typography } from '../theme';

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
        <p style={styles.subtitle}>Application metadata, local storage paths, and media tooling</p>
      </header>

      {error && <p style={styles.errMsg}>{error}</p>}

      <div style={styles.sectionsGrid}>
        <section style={styles.section} aria-labelledby="sec-about">
          <SectionHeader id="sec-about" title="About" style={{ marginBottom: 0 }} />
          <Card style={styles.card}>
            <InfoRow label="Application" value="SIDE AI Video Editor" />
            <InfoRow label="Version" value={info?.version ?? '--'} />
            <InfoRow label="Edition" value="Desktop Studio" />
          </Card>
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
    </div>
  );
}

function InfoRow({ label, value, mono, highlight }) {
  const valueStyle = {
    ...styles.rowValue,
    ...(mono ? styles.mono : {}),
    ...(highlight === 'ok' ? { color: colors.successSoft } : {}),
    ...(highlight === 'error' ? { color: colors.dangerSoft } : {}),
  };
  return (
    <div style={styles.row}>
      <dt style={styles.rowLabel}>{label}</dt>
      <dd style={valueStyle}>{value}</dd>
    </div>
  );
}

const styles = {
  page: { padding: '32px 32px 36px', display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 1180, width: '100%', margin: '0 auto' },
  header: {},
  h1: { fontSize: 32, fontWeight: 800, color: colors.text, letterSpacing: '-0.03em', lineHeight: 1.05, margin: 0 },
  subtitle: { fontSize: typography.sizes.base, color: colors.textMuted, margin: '8px 0 0', lineHeight: typography.lineHeights.normal },
  sectionsGrid: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: 20,
    alignItems: 'start',
  },
  section: { display: 'flex', flexDirection: 'column', gap: spacing.sm, minWidth: 0 },
  card: {
    background: colors.surface, border: `1px solid ${colors.border}`, borderRadius: radii.lg,
    padding: '4px 0', display: 'flex', flexDirection: 'column', boxShadow: 'none',
  },
  row: {
    display: 'flex', justifyContent: 'space-between', gap: spacing.lg, alignItems: 'baseline',
    padding: '12px 18px', borderBottom: `1px solid ${colors.border}`,
  },
  rowLabel: { fontSize: typography.sizes.base, color: colors.textMuted, flexShrink: 0 },
  rowValue: { fontSize: typography.sizes.base, color: colors.text, textAlign: 'right', wordBreak: 'break-all', fontWeight: typography.weights.medium },
  mono: { fontFamily: typography.monoFamily, fontSize: typography.sizes.xs, color: colors.textMuted, fontWeight: typography.weights.regular },
  note: { fontSize: typography.sizes.sm, color: colors.textMuted, lineHeight: typography.lineHeights.normal, margin: '2px 0 0' },
  warnMsg: {
    fontSize: typography.sizes.sm, color: colors.warningSoft, background: colors.warningSurface,
    border: `1px solid ${colors.warningStrong}`, borderRadius: radii.md, padding: '10px 14px', lineHeight: typography.lineHeights.normal,
  },
  errMsg: { fontSize: typography.sizes.base, color: colors.dangerSoft, background: colors.dangerSurface, border: `1px solid ${colors.dangerStrong}`, borderRadius: radii.md, padding: '10px 14px' },
};
