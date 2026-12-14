import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { HardDrive, RefreshCw } from 'lucide-react';
import {
  archiveColabJob,
  bulkPruneVerifiedRenders,
  getStorageOverview,
  onDriveArchiveEvent,
  openJobInDrive,
  pruneArchivedColabJob,
  restoreArchivedJob,
} from '../utils/electronClient';
import Card from '../components/Card';
import { colors, radii, spacing, typography } from '../theme';

function fmtSize(bytes) {
  if (bytes == null) return '--';
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

const ARCHIVE_LABELS = {
  'not-archived': 'Belum diarsip',
  verified: 'Terverifikasi',
  partial: 'Sebagian',
  failed: 'Gagal',
  empty: 'Manifest kosong',
  'manifest-corrupt': 'Manifest rusak, arsip ulang untuk rebuild dari Drive',
};

const LOCATION_LABELS = {
  'local-only': 'Lokal saja',
  both: 'Lokal + Drive',
  'drive-only': 'Drive saja',
};

// Busy/message state lives at module level so a long archive/restore
// keeps its lock and its result when the user navigates away and back
// (the IPC itself keeps running in the main process; there is no
// cancel IPC for archive/restore, so the honest affordance is a
// persistent lock + status, not a fake cancel button).
let session = { busyJobs: {}, bulkBusy: false, msg: null };
const sessionListeners = new Set();
function setSession(patch) {
  session = { ...session, ...patch };
  sessionListeners.forEach((fn) => fn());
}
function useStorageSession() {
  return useSyncExternalStore(
    (fn) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn); },
    () => session,
    () => session,
  );
}

export default function Storage() {
  const [overview, setOverview] = useState(null);
  const [error, setError] = useState(null);
  const { busyJobs, bulkBusy, msg } = useStorageSession();
  const setMsg = (text) => setSession({ msg: text });
  const anyBusy = bulkBusy || Object.keys(busyJobs).length > 0;

  const load = useCallback(() => {
    getStorageOverview()
      .then((res) => {
        setOverview(res);
        setError(null);
      })
      .catch((e) => setError(e.message));
  }, []);

  useEffect(() => {
    load();
    const unsubscribe = onDriveArchiveEvent((event) => {
      if (!event) return;
      if (event.phase === 'uploading') {
        setMsg(`Mengarsip ${event.relativePath} (${fmtSize(event.uploadedBytes)} dari ${fmtSize(event.totalBytes)})...`);
      } else if (event.phase === 'file-restored') {
        setMsg(`Restore ${event.relativePath} selesai dan terverifikasi.`);
      } else if (
        ['completed', 'failed', 'restore-completed', 'restore-failed', 'pruned', 'media-cleaned'].includes(event.phase)
      ) {
        setMsg(
          event.phase === 'media-cleaned'
            ? 'Media copy dibersihkan setelah arsip render terverifikasi.'
            : `Job ${event.jobId}: ${{ completed: 'arsip selesai', failed: 'arsip gagal', 'restore-completed': 'restore selesai', 'restore-failed': 'restore gagal', pruned: 'render lokal dihapus' }[event.phase] || event.phase}${event.error ? `, ${event.error}` : ''}.`,
        );
        load();
      }
    });
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [load]);

  async function runJobAction(jobId, action, label) {
    if (session.busyJobs[jobId] || session.bulkBusy) return;
    setSession({ busyJobs: { ...session.busyJobs, [jobId]: label }, msg: null });
    try {
      const res = await action(jobId);
      if (res && res.ok === false) {
        setMsg(`${label} ${jobId} gagal: ${res.error || (res.failures && res.failures[0] && res.failures[0].error) || 'lihat status job'}.`);
      } else {
        setMsg(`${label} ${jobId} selesai.`);
      }
    } catch (e) {
      setMsg(`${label} ${jobId} gagal: ${e.message}`);
    } finally {
      const next = { ...session.busyJobs };
      delete next[jobId];
      setSession({ busyJobs: next });
      load();
    }
  }

  async function handleBulkPrune() {
    if (!overview || overview.prunableBytes <= 0) return;
    const confirmed = window.confirm(
      `Hapus render lokal terverifikasi dari ${overview.prunableJobs} job (${fmtSize(overview.prunableBytes)})? Salinan Drive tetap ada dan bisa di-restore dari halaman ini.`,
    );
    if (!confirmed || Object.keys(session.busyJobs).length > 0) return;
    setSession({ bulkBusy: true, msg: null });
    try {
      const res = await bulkPruneVerifiedRenders();
      setMsg(res.ok === false ? `Pembersihan massal: ${res.pruned} file dihapus, sisanya dilewati. ${res.error || ''}` : `Pembersihan massal selesai: ${res.pruned} file render lokal dihapus.`);
    } catch (e) {
      setMsg(`Pembersihan massal gagal: ${e.message}`);
    } finally {
      setSession({ bulkBusy: false });
      load();
    }
  }

  return (
    <div style={styles.page}>
      <header style={styles.header}>
        <div>
          <h1 style={styles.h1}>Penyimpanan (Storage)</h1>
          <p style={styles.subtitle}>
            Ukuran lokal per kategori dan status arsip Drive per job. Laptop adalah workspace, Drive adalah penyimpanan permanen.
          </p>
        </div>
        <button
          type="button"
          style={styles.btn}
          onClick={load}
          disabled={anyBusy}
          title={anyBusy ? 'Tunggu operasi berjalan selesai dulu' : undefined}
        >
          <RefreshCw size={14} aria-hidden="true" /> Muat ulang
        </button>
      </header>

      {error && <p style={styles.errMsg} role="alert">{error}</p>}
            {msg && <p style={styles.note} role="status">{msg}</p>}
      {anyBusy && (
        <p style={styles.note} role="status">
          Operasi berjalan di background dan tidak bisa dibatalkan dari sini. Boleh pindah halaman, statusnya tetap tersimpan di sini. Jangan tutup aplikasi sampai selesai.
        </p>
      )}
      {!overview && !error && <p style={styles.note}>Memindai storage...</p>}

      {overview && (
        <>
          <div style={styles.categoryGrid}>
            {overview.categories.map((cat) => (
              <Card key={cat.key} style={styles.categoryCard}>
                <span style={styles.categoryLabel}>{cat.label}</span>
                <span style={styles.categorySize}>{fmtSize(cat.bytes)}</span>
                <span style={styles.categoryMeta}>{cat.files} file</span>
              </Card>
            ))}
          </div>
          <p style={styles.note}>
            Folder renders aktif: <span style={styles.mono}>{overview.rendersDir}</span>. Render lama di folder renders sebelumnya tetap terhitung, bisa di-prune dan di-restore dari halaman ini.
          </p>
          <div style={styles.bulkRow}>
            <span style={styles.note}>
              Render lokal yang sudah terverifikasi di Drive: {fmtSize(overview.prunableBytes)} dari {overview.prunableJobs} job.
            </span>
            <button
              type="button"
              style={styles.btn}
              disabled={anyBusy || overview.prunableBytes <= 0}
              onClick={handleBulkPrune}
              title={anyBusy ? 'Ada operasi lain yang sedang berjalan' : overview.prunableBytes <= 0 ? 'Tidak ada render terverifikasi yang bisa di-prune' : undefined}
            >
              {bulkBusy ? 'Membersihkan...' : 'Bersihkan semua render terverifikasi'}
            </button>
          </div>

          <Card style={styles.tableCard}>
            <div style={styles.tableHead}>
              <span>Job</span>
              <span>Analisis</span>
              <span>Renders lokal</span>
              <span>Status arsip</span>
              <span>Lokasi</span>
              <span>Aksi</span>
            </div>
            {overview.jobs.length === 0 && (
              <p style={{ ...styles.note, padding: '14px 16px' }}>
                Belum ada job analisis atau render.
              </p>
            )}
            {overview.jobs.map((job) => {
              const busyLabel = busyJobs[job.jobId];
              const busy = Boolean(busyLabel) || bulkBusy;
              const canRestore = job.hasManifest && job.verifiedFiles > 0;
              const canPrune = job.prunableBytes > 0;
              const canOpen = job.hasManifest && job.verifiedFiles > 0;
              return (
                <div key={job.jobId} style={styles.tableRow}>
                  <span style={styles.mono} title={job.jobId}>{job.jobId}</span>
                  <span>{fmtSize(job.analysisBytes)}</span>
                  <span>{fmtSize(job.renderBytes)}</span>
                  <span style={{ color: job.archiveStatus === 'verified' ? '#4ade80' : ['failed', 'manifest-corrupt'].includes(job.archiveStatus) ? '#f87171' : job.archiveStatus === 'partial' ? '#fbbf24' : colors.text }}>
                    {ARCHIVE_LABELS[job.archiveStatus] || job.archiveStatus}
                    {job.verifiedFiles > 0 ? ` (${job.verifiedFiles} file)` : ''}
                    {job.lastError ? <span style={styles.jobError}>{job.lastError}</span> : null}
                  </span>
                  <span>{LOCATION_LABELS[job.location] || job.location}</span>
                  <span style={styles.actions}>
                    <button
                      type="button"
                      style={styles.smallBtn}
                      disabled={busy}
                      onClick={() => runJobAction(job.jobId, (id) => archiveColabJob(id, false), 'Arsip')}
                    >
                      {busyLabel === 'Arsip' ? 'Mengarsip...' : 'Arsip'}
                    </button>
                    <button
                      type="button"
                      style={styles.smallBtn}
                      disabled={busy || !canRestore}
                      title={!canRestore ? 'Tidak ada manifest arsip terverifikasi untuk job ini' : undefined}
                      onClick={() => runJobAction(job.jobId, restoreArchivedJob, 'Restore')}
                    >
                      {busyLabel === 'Restore' ? 'Me-restore...' : 'Restore'}
                    </button>
                    <button
                      type="button"
                      style={styles.smallBtn}
                      disabled={busy || !canPrune}
                      title={!canPrune ? 'Render job ini belum terverifikasi di Drive' : undefined}
                      onClick={() => {
                        if (window.confirm(`Hapus render lokal ${job.jobId} (${fmtSize(job.prunableBytes)})? Salinan Drive tetap ada.`)) {
                          runJobAction(job.jobId, pruneArchivedColabJob, 'Hapus lokal');
                        }
                      }}
                    >
                      {busyLabel === 'Hapus lokal' ? 'Menghapus...' : 'Hapus lokal'}
                    </button>
                    <button
                      type="button"
                      style={styles.smallBtn}
                      disabled={busy || !canOpen}
                      title={!canOpen ? 'Folder Drive job ini belum tercatat' : undefined}
                      onClick={() => runJobAction(job.jobId, openJobInDrive, 'Buka di Drive')}
                    >
                      {busyLabel === 'Buka di Drive' ? 'Membuka...' : 'Drive'}
                    </button>
                  </span>
                </div>
              );
            })}
          </Card>
          <p style={styles.note}>
            <HardDrive size={13} aria-hidden="true" /> Prune hanya menghapus render lokal yang salinan Drive-nya lolos verifikasi size dan MD5. Restore mengunduh kembali file yang hilang dan menolak unduhan yang gagal verifikasi.
          </p>
        </>
      )}
    </div>
  );
}

const styles = {
  page: { padding: '28px 32px 32px', display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 1180, width: '100%', margin: '0 auto', overflowY: 'auto' },
  header: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: spacing.lg },
  h1: { ...typography.scale.h1, color: colors.text, margin: 0 },
  subtitle: { fontSize: typography.sizes.base, color: colors.textMuted, margin: '4px 0 0', lineHeight: typography.lineHeights.normal },
  categoryGrid: { display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: 12 },
  categoryCard: { background: colors.surface, border: `1px solid ${colors.border}`, borderRadius: radii.lg, padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 2 },
  categoryLabel: { fontSize: typography.sizes.sm, color: colors.textMuted },
  categorySize: { fontSize: typography.sizes.lg, fontWeight: typography.weights.bold, color: colors.text },
  categoryMeta: { fontSize: typography.sizes.sm, color: colors.textMuted },
  bulkRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: spacing.lg },
  tableCard: { background: colors.surface, border: `1px solid ${colors.border}`, borderRadius: radii.lg, padding: 0, overflow: 'hidden' },
  tableHead: {
    display: 'grid', gridTemplateColumns: 'minmax(170px, 1.6fr) 0.8fr 0.9fr 1.2fr 0.9fr 1.8fr', gap: 12,
    padding: '10px 16px', borderBottom: `1px solid ${colors.border}`,
    fontSize: typography.sizes.sm, color: colors.textMuted, fontWeight: typography.weights.semibold,
  },
  tableRow: {
    display: 'grid', gridTemplateColumns: 'minmax(170px, 1.6fr) 0.8fr 0.9fr 1.2fr 0.9fr 1.8fr', gap: 12,
    padding: '10px 16px', borderBottom: `1px solid ${colors.border}`,
    fontSize: typography.sizes.sm, color: colors.text, alignItems: 'center',
  },
  actions: { display: 'flex', gap: 6, flexWrap: 'wrap' },
  btn: {
    display: 'inline-flex', alignItems: 'center', gap: 6,
    background: colors.surfaceRaised, border: `1px solid ${colors.borderStrong}`,
    borderRadius: radii.md, color: colors.text, fontSize: typography.sizes.sm,
    fontWeight: typography.weights.semibold, padding: '7px 12px', cursor: 'pointer',
  },
  smallBtn: {
    background: colors.surfaceRaised, border: `1px solid ${colors.border}`,
    borderRadius: radii.sm, color: colors.text, fontSize: typography.sizes.sm,
    padding: '4px 9px', cursor: 'pointer',
  },
  mono: { fontFamily: typography.monoFamily, fontSize: typography.sizes.xs, color: colors.textMuted, wordBreak: 'break-all' },
  note: { fontSize: typography.sizes.sm, color: colors.textMuted, lineHeight: typography.lineHeights.normal, margin: 0 },
  errMsg: { fontSize: typography.sizes.base, color: '#f87171', background: colors.dangerSurface, border: '1px solid rgba(248, 113, 113, 0.55)', borderRadius: radii.md, padding: '10px 14px', margin: 0 },
  jobError: { display: 'block', color: '#f87171', fontSize: typography.sizes.xs, marginTop: 2 },
};
