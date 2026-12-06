import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Film, Upload } from 'lucide-react';
import MediaPlaceholder from '../components/MediaPlaceholder';
import StatusBadge from '../components/StatusBadge';
import Card from '../components/Card';
import AppButton from '../components/AppButton';
import SectionHeader from '../components/SectionHeader';
import EmptyState from '../components/EmptyState';
import { listVods } from '../utils/electronClient';
import { colors, radii, spacing, typography } from '../theme';

function fmt(seconds) {
  if (seconds == null) return '--:--';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function fmtSize(bytes) {
  if (bytes == null) return '--';
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(1)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(0)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

function fmtDate(iso) {
  if (!iso) return '--';
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export default function Dashboard() {
  const [vods, setVods] = useState(null);
  const [error, setError] = useState(null);
  const navigate = useNavigate();

  useEffect(() => {
    let active = true;
    listVods()
      .then((list) => {
        if (active) setVods(list);
      })
      .catch((e) => {
        if (active) {
          setError(e.message);
          setVods([]);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const totalDuration = vods ? vods.reduce((a, v) => a + (v.meta?.duration || 0), 0) : 0;

  return (
    <div style={styles.page}>
      <header style={styles.header}>
        <div>
          <h1 style={styles.h1}>Dashboard</h1>
          <p style={styles.subtitle}>Local GTA V RP vertical video studio</p>
        </div>
        {vods !== null && vods.length > 0 && (
          <AppButton variant="primary" size="sm" onClick={() => navigate('/import')}>
            <Upload size={13} aria-hidden="true" />
            Import VOD
          </AppButton>
        )}
      </header>

      <section style={styles.statsRow} aria-label="Library summary">
        <Stat label="VODs imported" value={vods ? vods.length : '--'} />
        <Stat label="Total footage" value={vods ? fmt(totalDuration) : '--'} />
        <Stat label="Status" value={error ? 'Error' : 'Ready'} />
      </section>

      {error && <p style={styles.errMsg}>Could not load library: {error}</p>}

      <section style={styles.section}>
        <SectionHeader title="Recent imports" />
        {vods === null && <p style={styles.muted}>Loading...</p>}
        {vods !== null && vods.length === 0 && (
          <Card style={styles.emptyCard}>
            <EmptyState
              icon={Film}
              title="No VODs imported yet"
              description="Import a local GTA V RP recording to detect highlight moments, edit subtitles, and render 9:16 clips."
              style={{ padding: '12px 4px' }}
              action={(
                <div style={styles.emptyActions}>
                  <AppButton variant="primary" onClick={() => navigate('/import')}>
                    <Upload size={14} aria-hidden="true" />
                    Import your first VOD
                  </AppButton>
                  <AppButton variant="secondary" onClick={() => navigate('/settings')}>
                    Check Tools &amp; Storage
                  </AppButton>
                </div>
              )}
            />
          </Card>
        )}
        {vods !== null && vods.length > 0 && (
          <ul style={styles.recentList} role="list">
            {vods.slice(-5).reverse().map((v) => (
              <Card key={v.id} as="li" style={styles.recentItem}>
                <MediaPlaceholder size={56} />
                <div style={styles.recentMeta}>
                  <span style={styles.recentName}>{v.originalName}</span>
                  <span style={styles.recentSub}>
                    {fmt(v.meta?.duration)} &middot; {v.meta?.width}x{v.meta?.height} &middot; {fmtSize(v.meta?.fileSize)}
                  </span>
                </div>
                <StatusBadge status={v.status} />
                <AppButton
                  variant="accent"
                  size="sm"
                  onClick={() => navigate(`/review?vodId=${encodeURIComponent(v.id)}`)}
                  aria-label={`Review highlights for ${v.originalName}`}
                >
                  Review
                </AppButton>
                <span style={styles.recentDate}>{fmtDate(v.importedAt)}</span>
              </Card>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function Stat({ label, value }) {
  return (
    <Card style={styles.stat}>
      <span style={styles.statValue}>{value}</span>
      <span style={styles.statLabel}>{label}</span>
    </Card>
  );
}

const styles = {
  page: { padding: '36px 40px', display: 'flex', flexDirection: 'column', gap: spacing.xl, maxWidth: 960 },
  header: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: spacing.lg },
  h1: { fontSize: typography.sizes.xxl, fontWeight: typography.weights.semibold, color: colors.text, letterSpacing: '-0.02em', lineHeight: typography.lineHeights.tight, margin: 0 },
  subtitle: { fontSize: typography.sizes.base, color: colors.textMuted, margin: '4px 0 0', lineHeight: typography.lineHeights.normal },
  statsRow: { display: 'flex', gap: spacing.lg },
  stat: {
    flex: 1, background: colors.surface, border: `1px solid ${colors.border}`, borderRadius: radii.lg,
    padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: spacing.xs, boxShadow: 'none',
  },
  statValue: { fontSize: typography.sizes.xxl, fontWeight: typography.weights.semibold, color: colors.text, fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.02em' },
  statLabel: { fontSize: typography.sizes.sm, color: colors.textMuted },
  section: {},
  muted: { fontSize: typography.sizes.base, color: colors.textMuted },
  emptyCard: {
    background: colors.surface, border: `1px solid ${colors.border}`, borderRadius: radii.xl, padding: '28px 28px',
  },
  emptyActions: { display: 'flex', alignItems: 'center', gap: spacing.md, marginTop: spacing.xs },
  recentList: { listStyle: 'none', display: 'flex', flexDirection: 'column', gap: spacing.sm },
  recentItem: {
    display: 'flex', alignItems: 'center', gap: spacing.md,
    background: colors.surface, border: `1px solid ${colors.border}`, borderRadius: radii.lg, padding: '12px 16px',
  },
  recentMeta: { flex: 1, display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 },
  recentName: { fontSize: typography.sizes.md, color: colors.text, fontWeight: typography.weights.medium, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  recentSub: { fontSize: typography.sizes.sm, color: colors.textMuted, fontVariantNumeric: 'tabular-nums' },
  recentDate: { fontSize: typography.sizes.xs, color: colors.textSubtle, flexShrink: 0 },
  errMsg: { fontSize: typography.sizes.base, color: colors.dangerSoft, background: colors.dangerSurface, border: `1px solid ${colors.dangerStrong}`, borderRadius: radii.md, padding: '10px 14px' },
};
