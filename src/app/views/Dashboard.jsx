import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Film, Upload, Play, ArrowRight, Check } from 'lucide-react';
import MediaPlaceholder from '../components/MediaPlaceholder';
import StatusBadge from '../components/StatusBadge';
import { Button } from '../components/ui/button';
import EmptyState from '../components/EmptyState';
import { Skeleton } from '../components/ui/skeleton';
import { listVods, getThumbnailData, getAppInfo } from '../utils/electronClient';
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
  return new Date(iso).toLocaleDateString('id-ID', { year: 'numeric', month: 'short', day: 'numeric' });
}

function VodThumbCard({ vod, onOpen }) {
  const [thumb, setThumb] = useState(null);

  useEffect(() => {
    if (!vod.hasThumbnail) return undefined;
    let active = true;
    getThumbnailData(vod.id)
      .then((data) => {
        if (active && data) setThumb(data);
      })
      .catch(() => {
        if (active) setThumb(null);
      });
    return () => {
      active = false;
    };
  }, [vod.id, vod.hasThumbnail]);

  return (
    <button
      type="button"
      style={styles.vodCard}
      onClick={() => onOpen(vod.id)}
      aria-label={`Review highlight ${vod.originalName}`}
    >
      <div style={styles.vodThumbWrap}>
        {thumb ? (
          <img src={thumb} alt={vod.originalName} style={styles.vodThumbImg} />
        ) : (
          <MediaPlaceholder size={280} />
        )}
        <span style={styles.vodDurBadge}>{fmt(vod.meta?.duration)}</span>
      </div>
      <div style={styles.vodBody}>
        <b style={styles.vodTitle} title={vod.originalName}>{vod.originalName}</b>
        <small style={styles.vodMeta}>
          {vod.meta?.width || '--'}x{vod.meta?.height || '--'} &middot; {vod.meta?.fps || '--'} fps &middot; {fmtSize(vod.meta?.fileSize)}
        </small>
        <div style={styles.vodFoot}>
          <StatusBadge status={vod.status} />
          <span style={styles.vodJobs}>
            {vod.analysisJobs?.length || 0} job analisis
          </span>
        </div>
      </div>
    </button>
  );
}

export default function Dashboard() {
  const [vods, setVods] = useState(null);
  const [heroThumb, setHeroThumb] = useState(null);
  const [appInfo, setAppInfo] = useState(null);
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
    getAppInfo()
      .then((info) => {
        if (active) setAppInfo(info);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const recentVods = vods ? vods.slice(-6).reverse() : [];
  const heroVod = recentVods.length > 0 ? recentVods[0] : null;

  useEffect(() => {
    if (!heroVod?.hasThumbnail) {
      setHeroThumb(null);
      return undefined;
    }
    let active = true;
    getThumbnailData(heroVod.id)
      .then((data) => {
        if (active && data) setHeroThumb(data);
      })
      .catch(() => {
        if (active) setHeroThumb(null);
      });
    return () => {
      active = false;
    };
  }, [heroVod?.id, heroVod?.hasThumbnail]);

  const totalDuration = vods ? vods.reduce((a, v) => a + (v.meta?.duration || 0), 0) : 0;
  const totalJobs = vods ? vods.reduce((a, v) => a + (v.analysisJobs?.length || 0), 0) : 0;
  // Honest pipeline state for the hero VOD: Plane 1 counts as done only
  // when an analysis job actually reached COMPLETED. A VOD merely
  // existing in the library proves nothing about analysis.
  const heroJobs = heroVod?.analysisJobs || [];
  const plane1Done = heroJobs.some((j) => j.status === 'COMPLETED');
  const plane1Running = !plane1Done
    && heroJobs.some((j) => ['RUNNING', 'PENDING', 'QUEUED'].includes(j.status));
  const completedJobs = vods
    ? vods.reduce((a, v) => a + (v.analysisJobs || []).filter((j) => j.status === 'COMPLETED').length, 0)
    : 0;

  return (
    <div style={styles.page}>
      <div style={styles.inner}>
        {/* Header */}
        <header style={styles.header}>
          <div>
            <h1 style={styles.h1}>Dashboard</h1>
            <p style={styles.subtitle}>Studio lokal klip vertikal GTA V RP</p>
          </div>
          <div style={styles.headerActions}>
            <Button type="button" variant="ghost" className="h-[39px] gap-1.5 border border-transparent" onClick={() => navigate('/settings')}>
              Cek Tools &amp; Penyimpanan
            </Button>
            <Button type="button" variant="default" className="h-[39px] font-semibold gap-1.5 border border-primary" onClick={() => navigate('/import')}>
              <Upload size={20} aria-hidden="true" />
              Import VOD
            </Button>
          </div>
        </header>

        {/* Stats Row: single hairline-separated row of 32px numbers.
            Each stat is a button that navigates to the view it summarises. */}
        <style>{`
          .stat-cell-btn { background: transparent; }
          .stat-cell-btn:hover { background: ${colors.surface}; }
          .stat-cell-btn:focus-visible { outline: 2px solid ${colors.sky}; outline-offset: 2px; }
        `}</style>
        <section style={styles.statsRow} aria-label="Ringkasan koleksi">
          <StatCell
            label="VOD terimport"
            value={vods ? vods.length : '--'}
            first
            onClick={() => navigate('/library')}
            ariaLabel="VOD terimport, buka Koleksi VOD"
            title="Buka Koleksi VOD"
          />
          <StatCell
            label="Total durasi"
            value={vods ? fmt(totalDuration) : '--'}
            onClick={() => navigate('/library')}
            ariaLabel="Total durasi, buka Koleksi VOD"
            title="Buka Koleksi VOD"
          />
          <StatCell
            label="Job analisis"
            value={vods ? totalJobs : '--'}
            onClick={() =>
              heroVod
                ? navigate(`/review?vodId=${encodeURIComponent(heroVod.id)}`)
                : navigate('/review')
            }
            ariaLabel="Job analisis, buka Highlight Review"
            title="Buka Highlight Review"
          />
          <StatCell
            label="Job selesai"
            value={vods ? completedJobs : '--'}
            onClick={() => navigate('/review')}
            ariaLabel="Job analisis selesai, buka Highlight Review"
            title="Buka Highlight Review"
          />
        </section>

        {error && <p style={styles.errMsg} role="alert">Koleksi gagal dimuat: {error}</p>}

        {/* Hero Section */}
        {vods === null && (
          <section style={styles.heroCard} aria-label="Memuat dashboard">
            <Skeleton className="min-h-[250px] rounded-none" />
            <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12 }}>
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-7 w-3/4" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          </section>
        )}
        {vods !== null && heroVod ? (
          <section style={styles.heroCard} aria-label="Lanjutkan review">
            <div style={styles.heroThumb}>
              {heroThumb ? (
                <img src={heroThumb} alt={heroVod.originalName} style={styles.heroThumbImg} />
              ) : (
                <MediaPlaceholder size={380} />
              )}
              {heroVod.meta?.height && (
                <span style={styles.heroRes}>
                  {heroVod.meta.height}p{heroVod.meta?.fps ? Math.round(heroVod.meta.fps) : ''}
                </span>
              )}
              <span style={styles.heroDur}>{fmt(heroVod.meta?.duration)}</span>
            </div>
            <div style={styles.heroBody}>
              <div style={styles.chipRow}>
                <span style={{ ...styles.chip, ...styles.chipLight }}>
                  {plane1Done ? 'LANJUTKAN REVIEW' : 'VOD TERBARU'}
                </span>
                {heroVod.meta?.videoCodec && (
                  <span style={styles.chip}>{heroVod.meta.videoCodec}</span>
                )}
                <span style={styles.chip}>{fmtSize(heroVod.meta?.fileSize)}</span>
              </div>
              <h2 style={styles.heroTitle}>{heroVod.originalName}</h2>
              <p style={styles.heroDesc}>
                {plane1Done
                  ? 'Analisis Plane 1 selesai. Review momen terdeteksi, atur crop 9:16 dan trim, edit subtitle, lalu render klip vertikal terverifikasi QA.'
                  : plane1Running
                    ? 'Analisis Plane 1 masih berjalan untuk VOD ini. Buka Highlight Review untuk melihat progresnya.'
                    : 'VOD ini belum dianalisis. Jalankan analisis Plane 1 dari Highlight Review untuk mendeteksi momen highlight.'}
              </p>
              <div style={styles.pipe}>
                <span style={styles.pipeStep}>
                  <span style={styles.pipeDotDone}><Check size={12} aria-hidden="true" /></span>
                  Import
                </span>
                <span style={styles.pipeLineDone} />
                <span style={{ ...styles.pipeStep, ...(plane1Done || plane1Running ? {} : { color: colors.textMuted }) }}>
                  {plane1Done ? (
                    <span style={styles.pipeDotDone}><Check size={12} aria-hidden="true" /></span>
                  ) : plane1Running ? (
                    <span style={styles.pipeDotNow}>2</span>
                  ) : (
                    <span style={styles.pipeDotTodo}>2</span>
                  )}
                  Plane 1{plane1Running ? ' (berjalan)' : ''}
                </span>
                <span style={plane1Done ? styles.pipeLineDone : styles.pipeLine} />
                <span style={{ ...styles.pipeStep, ...(plane1Done ? {} : { color: colors.textMuted }) }}>
                  <span style={plane1Done ? styles.pipeDotNow : styles.pipeDotTodo}>3</span>
                  Review
                </span>
                <span style={styles.pipeLine} />
                <span style={{ ...styles.pipeStep, color: colors.textMuted }}>
                  <span style={styles.pipeDotTodo}>4</span>
                  Render
                </span>
              </div>
              <div style={styles.heroActions}>
                <Button
                  type="button"
                  variant="default"
                  className="h-[39px] font-semibold gap-1.5 border border-primary"
                  onClick={() => navigate(`/review?vodId=${encodeURIComponent(heroVod.id)}`)}
                >
                  <Play size={20} aria-hidden="true" />
                  {plane1Done ? 'Lanjut Review' : plane1Running ? 'Lihat Progres Analisis' : 'Mulai Analisis'}
                </Button>
                <Button type="button" variant="secondary" className="h-[39px] gap-1.5" onClick={() => navigate('/library')}>
                  Buka di Koleksi
                </Button>
              </div>
            </div>
          </section>
        ) : (
          vods !== null && (
            <section style={styles.emptyHero} aria-label="Mulai">
              <EmptyState
                icon={Film}
                title="Belum ada VOD terimport"
                description="Import rekaman GTA V RP lokal untuk mendeteksi momen highlight, edit subtitle, dan render klip 9:16."
                style={{ padding: 0 }}
                action={(
                  <div style={styles.heroActions}>
                    <Button type="button" variant="default" className="h-[39px] font-semibold gap-1.5 border border-primary" onClick={() => navigate('/import')}>
                      <Upload size={20} aria-hidden="true" />
                      Import VOD pertama
                    </Button>
                    <Button type="button" variant="secondary" className="h-[39px] gap-1.5" onClick={() => navigate('/settings')}>
                      Cek Tools &amp; Penyimpanan
                    </Button>
                  </div>
                )}
              />
            </section>
          )
        )}

        {/* Recent VODs 6-card grid */}
        <section aria-label="VOD Terbaru">
          <div style={styles.sectionHead}>
            <h3 style={styles.sectionTitle}>VOD Terbaru</h3>
            <button
              type="button"
              style={styles.sectionLink}
              onClick={() => navigate('/library')}
            >
              <span>Lihat semua</span>
              <ArrowRight size={16} aria-hidden="true" />
            </button>
          </div>
          {vods === null && (
            <div style={styles.vodGrid} aria-label="Memuat VOD">
              {[0, 1, 2].map((i) => (
                <div key={i} style={styles.vodCard}>
                  <Skeleton className="aspect-video w-full rounded-none" />
                  <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <Skeleton className="h-4 w-3/4" />
                    <Skeleton className="h-3 w-1/2" />
                  </div>
                </div>
              ))}
            </div>
          )}
          {vods !== null && recentVods.length === 0 && (
            <div style={styles.emptyGridNote}>
              <span style={styles.muted}>Rekaman yang diimport akan muncul di sini sebagai kartu akses cepat.</span>
            </div>
          )}
          {vods !== null && recentVods.length > 0 && (
            <div style={styles.vodGrid}>
              {recentVods.map((v) => (
                <VodThumbCard
                  key={v.id}
                  vod={v}
                  onOpen={(id) => navigate(`/review?vodId=${encodeURIComponent(id)}`)}
                />
              ))}
            </div>
          )}
        </section>

        {/* Lower 2-column panels */}
        <div style={styles.grid2}>
          <section style={styles.panel} aria-label="VOD terakhir diimport">
            <div style={styles.sectionHead}>
              <h3 style={styles.panelTitle}>VOD Terakhir Diimport</h3>
              <span style={styles.badge}>BUKAN ANTRIAN RENDER</span>
            </div>
            {recentVods.length === 0 ? (
              <p style={styles.panelNote}>
                Belum ada VOD. Import VOD, jalankan analisis, lalu approve minimal satu kandidat untuk mulai render MP4 9:16.
              </p>
            ) : (
              <div>
                {recentVods.slice(0, 4).map((v) => (
                  <div key={v.id} style={styles.tapeRow}>
                    <div style={styles.tapeIcon}>
                      <Film size={16} color={colors.textMuted} aria-hidden="true" />
                    </div>
                    <div style={styles.tapeMeta}>
                      <b style={styles.tapeName}>{v.originalName}</b>
                      <small style={styles.tapeSub}>
                        {fmtDate(v.importedAt)} &middot; {fmt(v.meta?.duration)}
                      </small>
                    </div>
                    <StatusBadge status={v.status} />
                  </div>
                ))}
              </div>
            )}
          </section>

          <section style={styles.panel} aria-label="Aktivitas Terakhir">
            <div style={styles.sectionHead}>
              <h3 style={styles.panelTitle}>Aktivitas Terakhir</h3>
            </div>
            <div style={styles.actList}>
              <div style={styles.actRow}>
                <span style={{ ...styles.actDot, background: error ? colors.statusDotError : vods ? colors.statusDotReady : colors.textMuted }} />
                <div style={styles.actText}>
                  <b>{error ? 'Koleksi gagal dimuat' : 'Koleksi lokal'}</b>
                  <span>{error ? error : vods ? `${vods.length} VOD terdaftar di workspace lokal` : 'Memuat registry...'}</span>
                </div>
              </div>
              <div style={styles.actRow}>
                <span style={{ ...styles.actDot, background: appInfo == null ? colors.textMuted : appInfo.ffprobeAvailable ? colors.statusDotReady : colors.statusDotError }} />
                <div style={styles.actText}>
                  <b>FFprobe</b>
                  <span>{appInfo == null ? 'Mengecek...' : appInfo.ffprobeAvailable ? 'Terdeteksi, import dan probing bisa jalan' : 'Tidak ditemukan di PATH, import tidak akan jalan'}</span>
                </div>
              </div>
            </div>
            <div style={styles.toolRow}>
              <div style={styles.toolCard}>
                <b>
                  <span style={{ ...styles.actDot, background: appInfo == null ? colors.textMuted : appInfo.ffprobeAvailable ? colors.statusDotReady : colors.statusDotError }} />
                  FFprobe
                </b>
                <small>{appInfo == null ? 'Mengecek...' : appInfo.ffprobeAvailable ? 'Terdeteksi' : 'Tidak ditemukan'}</small>
              </div>
              {/* FFmpeg and Whisper are NOT probed on this page, so no
                  green dot: neutral state with where to verify. */}
              <div style={styles.toolCard}>
                <b>
                  <span style={{ ...styles.actDot, background: colors.textMuted }} />
                  FFmpeg
                </b>
                <small>Tidak dicek di sini</small>
              </div>
              <div style={styles.toolCard}>
                <b>
                  <span style={{ ...styles.actDot, background: colors.textMuted }} />
                  Whisper
                </b>
                <small>Jalan di Colab, lihat Pengaturan</small>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function StatCell({ label, value, first = false, onClick, ariaLabel, title }) {
  return (
    <button
      type="button"
      className="stat-cell-btn"
      style={{
        ...styles.statCell,
        ...(first ? styles.statCellFirst : {}),
        borderTop: 'none',
        borderRight: 'none',
        borderBottom: 'none',
        textAlign: 'left',
        font: 'inherit',
        cursor: 'pointer',
      }}
      onClick={onClick}
      aria-label={ariaLabel || label}
      title={title}
    >
      <b style={styles.statValue}>{value}</b>
      <span style={styles.statLabel}>{label}</span>
    </button>
  );
}

const styles = {
  page: {
    flex: 1,
    minWidth: 0,
    background: colors.background,
  },
  inner: {
    maxWidth: 1180,
    width: '100%',
    margin: '0 auto',
    padding: '20px 24px 24px',
    display: 'flex',
    flexDirection: 'column',
    gap: 20,
  },
  header: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: spacing.md,
    alignItems: 'flex-end',
    justifyContent: 'space-between',
  },
  headerActions: {
    display: 'flex',
    gap: 10,
    flexWrap: 'wrap',
  },
  h1: {
    ...typography.scale.h1,
    color: colors.text,
    margin: 0,
  },
  subtitle: {
    fontSize: typography.sizes.base,
    color: colors.textMuted,
    margin: '8px 0 0',
    lineHeight: typography.lineHeights.normal,
  },
  statsRow: {
    display: 'grid',
    gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
    borderTop: `1px solid ${colors.borderStrong}`,
    borderBottom: `1px solid ${colors.borderStrong}`,
    padding: '16px 0',
  },
  statCell: {
    padding: '0 24px',
    borderLeft: `1px solid ${colors.border}`,
    minWidth: 0,
  },
  statCellFirst: {
    paddingLeft: 0,
    borderLeft: 0,
  },
  statValue: {
    ...typography.scale.display,
    display: 'block',
    color: colors.text,
  },
  statLabel: {
    ...typography.scale.label,
    color: colors.textMuted,
    display: 'block',
    marginTop: 8,
  },
  errMsg: {
    fontSize: typography.sizes.base,
    color: '#f87171',
    background: colors.surfaceRaised,
    border: '1px solid rgba(248, 113, 113, 0.55)',
    borderRadius: radii.lg,
    padding: '10px 14px',
  },
  heroCard: {
    display: 'grid',
    gridTemplateColumns: '380px minmax(0, 1fr)',
    borderRadius: radii.xl,
    overflow: 'hidden',
    border: `1px solid ${colors.borderStrong}`,
    background: colors.surface,
  },
  heroThumb: {
    position: 'relative',
    minHeight: 200,
    background: colors.background,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  heroThumbImg: {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    objectFit: 'cover',
  },
  heroRes: {
    position: 'absolute',
    left: 14,
    top: 14,
    background: 'rgba(0, 0, 0, 0.75)',
    padding: '4px 9px',
    borderRadius: radii.md,
    fontSize: 11,
    fontWeight: 700,
    color: colors.text,
    zIndex: 2,
  },
  heroDur: {
    position: 'absolute',
    left: 14,
    bottom: 14,
    background: 'rgba(0, 0, 0, 0.75)',
    padding: '5px 10px',
    borderRadius: radii.md,
    fontSize: 12,
    fontWeight: 700,
    fontFamily: typography.monoFamily,
    color: colors.text,
    zIndex: 2,
  },
  heroBody: {
    padding: 20,
    minWidth: 0,
  },
  chipRow: {
    display: 'flex',
    gap: 8,
    flexWrap: 'wrap',
    marginBottom: 12,
  },
  chip: {
    fontSize: 11,
    fontWeight: 700,
    padding: '4px 10px',
    borderRadius: radii.pill,
    background: colors.surfaceTint,
    color: colors.textMuted,
    border: `1px solid ${colors.border}`,
  },
  chipLight: {
    background: colors.surfaceRaised,
    borderColor: colors.borderStrong,
    color: colors.text,
  },
  heroTitle: {
    fontSize: 22,
    fontWeight: 700,
    letterSpacing: '-0.02em',
    lineHeight: 1.15,
    margin: '0 0 8px',
    color: colors.text,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  heroDesc: {
    color: colors.textMuted,
    fontSize: typography.sizes.base,
    lineHeight: 1.6,
    margin: '0 0 16px',
    maxWidth: '58ch',
  },
  pipe: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    marginBottom: 16,
  },
  pipeStep: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    ...typography.scale.control,
    fontWeight: 600,
    color: colors.text,
  },
  pipeDotDone: {
    width: 22,
    height: 22,
    borderRadius: '50%',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: colors.textSecondary,
    color: colors.accentInk,
  },
  pipeDotNow: {
    width: 22,
    height: 22,
    borderRadius: '50%',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 11,
    background: colors.white,
    color: colors.accentInk,
  },
  pipeDotTodo: {
    width: 22,
    height: 22,
    borderRadius: '50%',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 11,
    background: colors.surfaceTint,
    color: colors.textMuted,
  },
  pipeLine: {
    width: 28,
    height: 2,
    background: colors.surfaceTint,
    margin: '0 10px',
  },
  pipeLineDone: {
    width: 28,
    height: 2,
    background: colors.textSecondary,
    margin: '0 10px',
  },
  heroActions: {
    display: 'flex',
    gap: 10,
    flexWrap: 'wrap',
  },
  emptyHero: {
    background: colors.surface,
    border: `1px solid ${colors.borderStrong}`,
    borderRadius: radii.lg,
    padding: '20px 20px',
  },
  sectionHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  sectionTitle: {
    margin: 0,
    fontSize: 17,
    fontWeight: 700,
    letterSpacing: '-0.01em',
    lineHeight: 1.25,
    color: colors.text,
  },
  sectionLink: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    fontSize: 13,
    fontWeight: 600,
    lineHeight: 1.4,
    color: colors.text,
    background: 'transparent',
    border: 'none',
    padding: 0,
    cursor: 'pointer',
  },
  muted: {
    fontSize: typography.sizes.base,
    color: colors.textMuted,
  },
  emptyGridNote: {
    background: colors.surface,
    border: `1px solid ${colors.border}`,
    borderRadius: radii.lg,
    padding: '18px 20px',
  },
  vodGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    gap: 16,
  },
  vodCard: {
    background: colors.surface,
    border: `1px solid ${colors.border}`,
    borderRadius: radii.lg,
    overflow: 'hidden',
    textAlign: 'left',
    padding: 0,
    color: colors.text,
    width: '100%',
    cursor: 'pointer',
  },
  vodThumbWrap: {
    position: 'relative',
    aspectRatio: '16 / 9',
    background: colors.background,
    overflow: 'hidden',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  vodThumbImg: {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    objectFit: 'cover',
  },
  vodDurBadge: {
    position: 'absolute',
    right: 8,
    bottom: 8,
    background: 'rgba(0, 0, 0, 0.78)',
    fontSize: 11,
    fontWeight: 700,
    fontFamily: typography.monoFamily,
    padding: '3px 7px',
    borderRadius: radii.sm,
    color: colors.text,
  },
  vodBody: {
    padding: 12,
  },
  vodTitle: {
    fontSize: 13.5,
    display: 'block',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    color: colors.text,
  },
  vodMeta: {
    color: colors.textMuted,
    fontSize: 11.5,
    fontWeight: 600,
    display: 'block',
    marginTop: 5,
  },
  vodFoot: {
    marginTop: 10,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  vodJobs: {
    fontSize: 12,
    fontWeight: 700,
    color: colors.textMuted,
  },
  grid2: {
    display: 'grid',
    gridTemplateColumns: '1.4fr 1fr',
    gap: 16,
  },
  panel: {
    background: colors.surface,
    border: `1px solid ${colors.border}`,
    borderRadius: radii.lg,
    padding: 16,
    minWidth: 0,
  },
  panelTitle: {
    margin: 0,
    ...typography.scale.title,
    color: colors.text,
  },
  panelNote: {
    fontSize: 13,
    color: colors.textMuted,
    lineHeight: 1.55,
    margin: 0,
  },
  badge: {
    ...typography.scale.micro,
    fontSize: 10.5,
    padding: '4px 9px',
    borderRadius: radii.pill,
    background: colors.surfaceTint,
    color: colors.textMuted,
  },
  tapeRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    padding: '12px 0',
    borderBottom: `1px solid ${colors.border}`,
  },
  tapeIcon: {
    width: 36,
    height: 36,
    borderRadius: radii.md,
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  tapeMeta: {
    flex: 1,
    minWidth: 0,
  },
  tapeName: {
    fontSize: 13,
    display: 'block',
    color: colors.text,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  tapeSub: {
    fontSize: 11.5,
    color: colors.textMuted,
    fontWeight: 600,
  },
  actList: {
    display: 'flex',
    flexDirection: 'column',
  },
  actRow: {
    display: 'flex',
    gap: 12,
    alignItems: 'center',
    padding: '12px 0',
    borderBottom: `1px solid ${colors.border}`,
    fontSize: 13,
  },
  actDot: {
    width: 7,
    height: 7,
    borderRadius: '50%',
    display: 'inline-block',
    flexShrink: 0,
  },
  actText: {
    flex: 1,
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    fontSize: 13,
    color: colors.text,
  },
  toolRow: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    gap: 12,
    marginTop: 14,
  },
  toolCard: {
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    borderRadius: radii.md,
    padding: 12,
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    fontSize: 12,
    color: colors.text,
  },
};
