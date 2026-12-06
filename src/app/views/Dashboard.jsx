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
import { colors } from '../theme';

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
              style={{ padding: 0 }}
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
  page: { padding: '28px 32px', display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 960 },
  header: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 },
  h1: { fontSize: 22, fontWeight: 600, color: colors.text, letterSpacing: '-0.015em', margin: 0 },
  subtitle: { fontSize: 13, color: colors.textMuted, margin: '4px 0 0' },
  h2: { fontSize: 13, fontWeight: 600, color: colors.textMuted, textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 12 },
  statsRow: { display: 'flex', gap: 16 },
  stat: {
    flex: 1, background: colors.surface, border: `1px solid ${colors.border}`, borderRadius: 8,
    padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 6,
  },
  statValue: { fontSize: 24, fontWeight: 700, color: colors.text, fontVariantNumeric: 'tabular-nums' },
  statLabel: { fontSize: 12, color: colors.textMuted },
  section: {},
  muted: { fontSize: 13, color: colors.textMuted },
  emptyCard: {
    background: colors.surface, border: `1px solid ${colors.border}`, borderRadius: 10, padding: '28px 24px',
  },
  emptyActions: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 6 },
  empty: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 12, padding: '20px 0' },
  emptyText: { fontSize: 13, color: colors.textMuted },
  ctaBtn: {
    background: colors.hex_1d4ed8, color: colors.hex_fff, border: 'none', borderRadius: 6,
    padding: '8px 16px', fontSize: 13, fontWeight: 500, cursor: 'pointer',
  },
  recentList: { listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 8 },
  recentItem: {
    display: 'flex', alignItems: 'center', gap: 12,
    background: colors.surface, border: `1px solid ${colors.border}`, borderRadius: 8, padding: '12px 16px',
  },
  recentMeta: { flex: 1, display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 },
  recentName: { fontSize: 13, color: colors.text, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  recentSub: { fontSize: 12, color: colors.textMuted, fontVariantNumeric: 'tabular-nums' },
  recentDate: { fontSize: 11, color: colors.hex_71717a, flexShrink: 0 },
  reviewBtn: {
    background: colors.hex_0284c7, border: `1px solid ${colors.accent}`, color: colors.white,
    borderRadius: 4, padding: '4px 8px', fontSize: 11, cursor: 'pointer', fontWeight: 600,
  },
  errMsg: { fontSize: 13, color: colors.hex_f87171, background: colors.hex_450a0a, borderRadius: 6, padding: '10px 14px' },
};
