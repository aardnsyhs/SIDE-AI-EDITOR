import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import MediaPlaceholder from '../components/MediaPlaceholder';
import StatusBadge from '../components/StatusBadge';
import { listVods } from '../utils/electronClient';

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
        <h1 style={styles.h1}>Dashboard</h1>
      </header>

      <section style={styles.statsRow} aria-label="Library summary">
        <Stat label="VODs imported" value={vods ? vods.length : '--'} />
        <Stat label="Total footage" value={vods ? fmt(totalDuration) : '--'} />
        <Stat label="Phase" value="3A" />
      </section>

      {error && <p style={styles.errMsg}>Could not load library: {error}</p>}

      <section style={styles.section}>
        <h2 style={styles.h2}>Recent imports</h2>
        {vods === null && <p style={styles.muted}>Loading...</p>}
        {vods !== null && vods.length === 0 && (
          <div style={styles.empty}>
            <p style={styles.emptyText}>No VODs imported yet.</p>
            <button style={styles.ctaBtn} onClick={() => navigate('/import')}>
              Import your first VOD
            </button>
          </div>
        )}
        {vods !== null && vods.length > 0 && (
          <ul style={styles.recentList} role="list">
            {vods.slice(-5).reverse().map((v) => (
              <li key={v.id} style={styles.recentItem}>
                <MediaPlaceholder size={56} />
                <div style={styles.recentMeta}>
                  <span style={styles.recentName}>{v.originalName}</span>
                  <span style={styles.recentSub}>
                    {fmt(v.meta?.duration)} &middot; {v.meta?.width}x{v.meta?.height} &middot; {fmtSize(v.meta?.fileSize)}
                  </span>
                </div>
                <StatusBadge status={v.status} />
                <button
                  style={styles.reviewBtn}
                  onClick={() => navigate(`/review?vodId=${encodeURIComponent(v.id)}`)}
                  aria-label={`Review highlights for ${v.originalName}`}
                >
                  Review
                </button>
                <span style={styles.recentDate}>{fmtDate(v.importedAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function Stat({ label, value }) {
  return (
    <div style={styles.stat}>
      <span style={styles.statValue}>{value}</span>
      <span style={styles.statLabel}>{label}</span>
    </div>
  );
}

const styles = {
  page: { padding: '28px 32px', display: 'flex', flexDirection: 'column', gap: 28 },
  header: {},
  h1: { fontSize: 20, fontWeight: 600, color: '#e5e5e5', letterSpacing: '-0.01em' },
  h2: { fontSize: 13, fontWeight: 600, color: '#888', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 12 },
  statsRow: { display: 'flex', gap: 16 },
  stat: {
    flex: 1, background: '#111', border: '1px solid #1f1f1f', borderRadius: 8,
    padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 4,
  },
  statValue: { fontSize: 24, fontWeight: 700, color: '#e5e5e5', fontVariantNumeric: 'tabular-nums' },
  statLabel: { fontSize: 12, color: '#555' },
  section: {},
  muted: { fontSize: 13, color: '#555' },
  empty: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 12, padding: '20px 0' },
  emptyText: { fontSize: 13, color: '#555' },
  ctaBtn: {
    background: '#1d4ed8', color: '#fff', border: 'none', borderRadius: 6,
    padding: '8px 16px', fontSize: 13, fontWeight: 500, cursor: 'pointer',
  },
  recentList: { listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 8 },
  recentItem: {
    display: 'flex', alignItems: 'center', gap: 12,
    background: '#111', border: '1px solid #1f1f1f', borderRadius: 6, padding: '10px 14px',
  },
  recentMeta: { flex: 1, display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
  recentName: { fontSize: 13, color: '#e5e5e5', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  recentSub: { fontSize: 11, color: '#555', fontVariantNumeric: 'tabular-nums' },
  recentDate: { fontSize: 11, color: '#444', flexShrink: 0 },
  reviewBtn: {
    background: '#0284c7', border: '1px solid #38bdf8', color: '#ffffff',
    borderRadius: 4, padding: '4px 8px', fontSize: 11, cursor: 'pointer', fontWeight: 600,
  },
  errMsg: { fontSize: 13, color: '#f87171', background: '#450a0a', borderRadius: 6, padding: '10px 14px' },
};
