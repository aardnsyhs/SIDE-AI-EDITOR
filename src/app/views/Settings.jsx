import React, { useState, useEffect, useSyncExternalStore } from 'react';
import {
  getAppInfo,
  getColabAuthStatus,
  getColabDriveStatus,
  setColabDriveBackupEnabled,
  setColabDriveArchiveSettings,
  setupColabDrive,
  onDriveArchiveEvent,
  saveColabOAuthConfig,
  startColabOAuth,
  getColabManualAuthUrl,
  completeColabOAuthCode,
  logoutColab,
  getColabBackend,
  setColabBackend,
  getColabVlmModel,
  setColabVlmModel,
  getColabWhisperModel,
  setColabWhisperModel,
  getColabCliStatus,
  logoutColabCli,
  getStorageSettings,
  chooseRendersDir,
  setRendersDir,
  setMediaAutoClean,
} from '../utils/electronClient';
import Card from '../components/Card';
import SectionHeader from '../components/SectionHeader';
import { colors, radii, spacing, typography } from '../theme';

// Busy + feedback live at module level: Setup Drive / Google sign-in
// run in the main process with no cancel IPC, so navigating away must
// not lose the lock or the result. Feedback is scoped to the section
// whose controls produced it and rendered exactly once, next to them.
let session = { busy: false, msg: null };
const sessionListeners = new Set();
function setSession(patch) {
  session = { ...session, ...patch };
  sessionListeners.forEach((fn) => fn());
}
function notify(scope, text, kind = 'info') {
  setSession({ msg: text ? { scope, text, kind } : null });
}
function ScopedMsg({ msg, scope }) {
  if (!msg || msg.scope !== scope) return null;
  return (
    <p
      style={{ ...styles.note, ...(msg.kind === 'error' ? { color: '#f87171' } : {}) }}
      role={msg.kind === 'error' ? 'alert' : 'status'}
    >
      {msg.text}
    </p>
  );
}

export default function Settings() {
  const [info, setInfo] = useState(null);
  const [error, setError] = useState(null);
  const [colabBackend, setColabBackendState] = useState('mcp');
  const [colabVlmModel, setColabVlmModelState] = useState('qwen3-vl-8b-bnb-4bit');
  const [colabWhisperModel, setColabWhisperModelState] = useState('large-v3');
  const [cliStatus, setCliStatus] = useState(null);
  const [colabStatus, setColabStatus] = useState(null);
  const [driveStatus, setDriveStatus] = useState(null);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [manualUrl, setManualUrl] = useState('');
  const [manualCode, setManualCode] = useState('');
  const { busy: colabBusy, msg } = useSyncExternalStore(
    (fn) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn); },
    () => session,
    () => session,
  );
  const setColabBusy = (busy) => setSession({ busy });
  const [storageSettings, setStorageSettings] = useState(null);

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
    getColabAuthStatus()
      .then((st) => {
        if (active && st) {
          setColabStatus(st);
          if (st.clientId) setClientId(st.clientId);
        }
      })
      .catch(() => {});
    getColabBackend()
      .then((res) => {
        if (active && res?.backend) setColabBackendState(res.backend);
      })
      .catch(() => {});
    getColabVlmModel()
      .then((res) => {
        if (active && res?.vlmModel) setColabVlmModelState(res.vlmModel);
      })
      .catch(() => {});
    getColabWhisperModel()
      .then((res) => {
        if (active && res?.whisperModel) setColabWhisperModelState(res.whisperModel);
      })
      .catch(() => {});
    getColabCliStatus()
      .then((res) => {
        if (active && res) setCliStatus(res);
      })
      .catch(() => {});
    getColabDriveStatus()
      .then((res) => {
        if (active && res) setDriveStatus(res);
      })
      .catch(() => {});
    getStorageSettings()
      .then((res) => {
        if (active && res) setStorageSettings(res);
      })
      .catch(() => {});
    const unsubscribeArchive = onDriveArchiveEvent((event) => {
      if (!active || !event) return;
      if (event.phase === 'completed') {
        notify('drive', `Job ${event.jobId} terarsip ke Drive (${event.archived} file terverifikasi${event.pruned ? `, ${event.pruned} file render lokal dihapus` : ''}).`);
        getColabDriveStatus().then((res) => { if (active && res) setDriveStatus(res); }).catch(() => {});
      } else if (event.phase === 'failed' || event.phase === 'not-ready') {
        notify('drive', `Arsip Drive job ${event.jobId} butuh perhatian: ${event.error || 'Drive belum siap. Tekan Setup Drive.'}`, 'error');
      } else if (event.phase === 'uploading') {
        notify('drive', `Mengarsip ${event.relativePath} (${event.uploadedBytes}/${event.totalBytes} byte)...`);
      }
    });
    return () => {
      active = false;
      if (typeof unsubscribeArchive === 'function') unsubscribeArchive();
    };
  }, []);

  const refreshDriveStatus = async () => {
    const res = await getColabDriveStatus();
    if (res) setDriveStatus(res);
    return res;
  };

  const handleSaveOAuthConfig = async (e) => {
    e.preventDefault();
    setColabBusy(true);
    notify('drive-auth', null);
    try {
      const res = await saveColabOAuthConfig({ clientId, clientSecret });
      setColabStatus(res);
      notify('drive-auth', 'Client ID OAuth tersimpan di credential storage OS.');
    } catch (err) {
      notify('drive-auth', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handleSignInColab = async () => {
    setColabBusy(true);
    notify('drive-auth', null);
    try {
      const res = await startColabOAuth();
      setColabStatus(res);
      setManualUrl('');
      setManualCode('');
      notify('drive-auth', 'Terhubung ke Google.');
      refreshDriveStatus().catch(() => {});
    } catch (err) {
      notify('drive-auth', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handlePrepareManualAuth = async () => {
    setColabBusy(true);
    notify('drive-auth', null);
    try {
      const res = await getColabManualAuthUrl();
      setManualUrl(res.authUrl);
    } catch (err) {
      notify('drive-auth', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handleCompleteManualCode = async () => {
    setColabBusy(true);
    notify('drive-auth', null);
    try {
      const res = await completeColabOAuthCode(manualCode);
      setColabStatus(res);
      setManualUrl('');
      setManualCode('');
      notify('drive-auth', 'Terhubung ke Google.');
      refreshDriveStatus().catch(() => {});
    } catch (err) {
      notify('drive-auth', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handleLogoutColab = async () => {
    setColabBusy(true);
    notify('drive-auth', null);
    try {
      const res = await logoutColab();
      // m20: the main process blocks logout while a Colab job runs.
      if (res && res.blocked) {
        notify('drive-auth', res.message || 'Job Colab masih berjalan. Tunggu selesai atau batalkan dulu, baru keluar.');
        return;
      }
      setColabStatus(res);
      notify('drive-auth', 'Keluar dari Google.');
      refreshDriveStatus().catch(() => {});
    } catch (err) {
      notify('drive-auth', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handleDriveToggle = async () => {
    setColabBusy(true);
    notify('drive', null);
    try {
      const res = await setColabDriveBackupEnabled(!driveStatus?.enabled);
      setDriveStatus(res);
      notify('drive', 
        res.enabled
          ? (res.ready
            ? 'Backup Drive menyala. Job Colab baru juga menyimpan salinan di Google Drive.'
            : 'Backup Drive menyala tapi Drive belum siap. Tekan Setup Drive untuk menyelesaikan.')
          : 'Backup Drive mati. Job tetap jalan dengan ketahanan lokal saja.',
      );
    } catch (err) {
      notify('drive', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handleSetupDrive = async () => {
    setColabBusy(true);
    notify('drive', null);
    try {
      const res = await setupColabDrive();
      setDriveStatus(res);
      const auth = await getColabAuthStatus();
      if (auth) setColabStatus(auth);
      notify('drive', 
        res.ready
          ? 'Drive siap. Backup dan auto-arsip menyala. Auto-hapus tetap mati sampai kamu menyalakannya.'
          : 'Setup Drive selesai tapi Drive belum siap. Lihat checklist di bawah.',
      );
    } catch (err) {
      notify('drive', err.message, 'error');
      refreshDriveStatus().catch(() => {});
    } finally {
      setColabBusy(false);
    }
  };

  const handleArchiveSetting = async (patch) => {
    setColabBusy(true);
    notify('drive', null);
    try {
      const res = await setColabDriveArchiveSettings(patch);
      setDriveStatus(res);
    } catch (err) {
      notify('drive', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handleBackendChange = async (nextBackend) => {
    setColabBusy(true);
    notify('colab', null);
    try {
      const res = await setColabBackend(nextBackend);
      setColabBackendState(res.backend);
      if (res.backend === 'cli-wsl') {
        const st = await getColabCliStatus();
        setCliStatus(st);
      }
      notify('colab', `Backend Colab diatur ke ${res.backend}.`);
    } catch (err) {
      notify('colab', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handleVlmModelChange = async (nextModel) => {
    setColabBusy(true);
    notify('colab', null);
    try {
      const res = await setColabVlmModel(nextModel);
      setColabVlmModelState(res.vlmModel);
      notify('colab', 
        res.vlmModel === 'qwen2.5-vl-7b'
          ? 'VLM Colab diatur ke fallback Qwen2.5-VL-7B untuk job baru.'
          : 'VLM Colab diatur ke Qwen3-VL-8B bnb-4bit untuk job baru.',
      );
    } catch (err) {
      notify('colab', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handleWhisperModelChange = async (nextModel) => {
    setColabBusy(true);
    notify('colab', null);
    try {
      const res = await setColabWhisperModel(nextModel);
      setColabWhisperModelState(res.whisperModel);
      notify('colab', 
        res.whisperModel === 'large-v3-turbo'
          ? 'Whisper diatur ke fallback large-v3-turbo untuk job baru.'
          : 'Whisper diatur ke large-v3 full untuk job baru.',
      );
    } catch (err) {
      notify('colab', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handleRefreshCliStatus = async () => {
    setColabBusy(true);
    notify('colab', null);
    try {
      const st = await getColabCliStatus();
      setCliStatus(st);
    } catch (err) {
      notify('colab', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handleCliLogout = async () => {
    if (!window.confirm('Keluar dari google-colab-cli di WSL2 (colab logout)?')) {
      return;
    }
    setColabBusy(true);
    notify('colab', null);
    try {
      const res = await logoutColabCli();
      // m20: the main process blocks logout while a Colab job runs.
      if (res && res.blocked) {
        notify('colab', res.message || 'Job Colab masih berjalan. Tunggu selesai atau batalkan dulu, baru keluar.');
        return;
      }
      const st = await getColabCliStatus();
      setCliStatus(st);
      notify('colab', 'Keluar dari Colab CLI di WSL2.');
    } catch (err) {
      notify('colab', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handleChooseRendersDir = async () => {
    setColabBusy(true);
    notify('storage', null);
    try {
      const res = await chooseRendersDir();
      setStorageSettings(res.settings);
      if (!res.canceled) {
        notify('storage', `Folder renders diatur ke ${res.settings.rendersDir}. Berlaku untuk render dan arsip berikutnya. Render lama tidak dipindah.`);
      }
    } catch (err) {
      notify('storage', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handleResetRendersDir = async () => {
    setColabBusy(true);
    notify('storage', null);
    try {
      const res = await setRendersDir(null);
      setStorageSettings(res.settings);
      notify('storage', `Folder renders direset ke default: ${res.settings.rendersDir}.`);
    } catch (err) {
      notify('storage', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  const handleMediaAutoClean = async (enabled) => {
    setColabBusy(true);
    notify('storage', null);
    try {
      const res = await setMediaAutoClean(enabled);
      setStorageSettings(res);
      notify('storage', 
        enabled
          ? 'Pembersihan media otomatis menyala. Salinan VOD hanya dihapus setelah arsip render-nya lolos verifikasi Drive, dan hanya bila tidak ada job lain yang masih membutuhkannya. Render ulang setelah itu butuh import ulang.'
          : 'Pembersihan media otomatis mati. Salinan VOD tetap di folder media.',
      );
    } catch (err) {
      notify('storage', err.message, 'error');
    } finally {
      setColabBusy(false);
    }
  };

  return (
    <div style={styles.page}>
      <header style={styles.header}>
        <h1 style={styles.h1}>Pengaturan</h1>
        <p style={styles.subtitle}>Metadata aplikasi, path penyimpanan lokal, dan tools media</p>
      </header>

      {error && <p style={styles.errMsg} role="alert">{error}</p>}
      {colabBusy && (
        <p style={styles.note} role="status">
          Operasi berjalan dan tidak bisa dibatalkan dari sini. Boleh pindah halaman, status dan hasilnya tetap tersimpan di halaman ini. Jangan tutup aplikasi sampai selesai.
        </p>
      )}

      <div style={styles.sectionsGrid}>
        <section style={styles.section} aria-labelledby="sec-about">
          <SectionHeader id="sec-about" title="Tentang" style={{ marginBottom: 0 }} />
          <Card style={styles.card}>
            <InfoRow label="Aplikasi" value="SIDE AI Video Editor" />
            <InfoRow label="Versi" value={info?.version ?? '--'} />
            <InfoRow label="Edisi" value="Desktop Studio" />
          </Card>
        </section>

        <section style={styles.section} aria-labelledby="sec-tools">
          <SectionHeader id="sec-tools" title="Tools Media" style={{ marginBottom: 0 }} />
          <Card style={styles.card}>
            <InfoRow
              label="FFprobe"
              value={info == null ? 'Mengecek...' : info.ffprobeAvailable ? 'Terdeteksi' : 'Tidak ditemukan'}
              highlight={info?.ffprobeAvailable === false ? 'error' : info?.ffprobeAvailable ? 'ok' : null}
            />
          </Card>
          {info?.ffprobeAvailable === false && (
            <p style={styles.warnMsg}>
              FFprobe tidak ditemukan di PATH. Probing dan import video tidak akan jalan. Install FFmpeg dan pastikan ada di PATH sistem.
            </p>
          )}
        </section>
      </div>

      <section style={styles.section} aria-labelledby="sec-paths">
        <SectionHeader id="sec-paths" title="Penyimpanan lokal" style={{ marginBottom: 0 }} />
        <Card style={styles.card}>
          <InfoRow label="Folder data aplikasi" value={info?.dataDir ?? '--'} mono />
          <InfoRow label="Folder media" value={info?.mediaDir ?? '--'} mono />
          <InfoRow label="Folder renders" value={storageSettings?.rendersDir ?? '--'} mono />
          <InfoRow
            label="Sumber folder renders"
            value={storageSettings == null ? 'Mengecek...' : storageSettings.rendersDirSource === 'user' ? 'Folder pilihan sendiri' : 'Default (out/renders)'}
          />
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', padding: '12px 18px' }}>
            <button type="button" disabled={colabBusy} onClick={handleChooseRendersDir} style={styles.btn}>
              Pilih folder renders
            </button>
            <button
              type="button"
              disabled={colabBusy || storageSettings?.rendersDirSource !== 'user'}
              onClick={handleResetRendersDir}
              style={styles.btn}
            >
              Reset ke default
            </button>
          </div>
          <label style={{ ...styles.rowLabel, display: 'flex', gap: 8, alignItems: 'center', padding: '0 18px 14px' }}>
            <input
              type="checkbox"
              checked={Boolean(storageSettings?.mediaAutoClean)}
              disabled={colabBusy}
              onChange={(e) => handleMediaAutoClean(e.target.checked)}
            />
            Bersihkan otomatis salinan VOD setelah arsip render-nya terverifikasi di Drive
          </label>
          <div style={{ padding: '0 18px 14px' }}>
            <ScopedMsg msg={msg} scope="storage" />
          </div>
        </Card>
        {storageSettings?.rendersDirError && (
          <p style={styles.warnMsg}>
            Folder renders tersimpan tidak bisa dipakai ({storageSettings.rendersDirError}). Folder default dipakai sampai kamu memilih folder yang valid.
          </p>
        )}
        <p style={styles.note}>
          Import salinan masuk ke folder media, import referensi tetap di tempatnya. Mengganti folder renders berlaku untuk render dan arsip berikutnya, render lama tidak dipindah. Lihat halaman Penyimpanan untuk ukuran dan status arsip per job.
        </p>
      </section>
      <section style={styles.section} aria-labelledby="sec-google-drive">
        <SectionHeader id="sec-google-drive" title="Akun Google & Drive" style={{ marginBottom: 0 }} />
        <div style={{ ...styles.card, padding: '14px 16px', gap: 12 }}>
          <InfoRow
            label="Koneksi Google"
            value={
              colabStatus?.authenticated
                ? 'Terhubung'
                : colabStatus?.tokenExpired
                  ? 'Token kedaluwarsa'
                  : 'Belum terhubung'
            }
            highlight={colabStatus?.authenticated ? 'ok' : colabStatus?.tokenExpired ? 'error' : null}
          />
          <form onSubmit={handleSaveOAuthConfig} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label style={styles.rowLabel} htmlFor="colab-client-id">
              OAuth Desktop Client ID
            </label>
            <input
              id="colab-client-id"
              type="text"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder="xxxxxxxx.apps.googleusercontent.com"
              disabled={colabBusy}
              style={styles.input}
            />
            <label style={styles.rowLabel} htmlFor="colab-client-secret">
              OAuth Client Secret (opsional untuk Desktop PKCE)
            </label>
            <input
              id="colab-client-secret"
              type="password"
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              placeholder={colabStatus?.hasClientSecret ? 'Tersimpan di safeStorage' : 'Opsional'}
              disabled={colabBusy}
              style={styles.input}
            />
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
              <button type="submit" disabled={colabBusy} style={styles.btn}>
                Simpan Konfigurasi OAuth
              </button>
              <button
                type="button"
                disabled={colabBusy || !colabStatus?.configured}
                onClick={handleSignInColab}
                style={styles.btnPrimary}
              >
                Masuk dengan Google
              </button>
              <button
                type="button"
                disabled={colabBusy || !colabStatus?.configured}
                onClick={handlePrepareManualAuth}
                style={styles.btn}
              >
                Fallback Kode Manual
              </button>
              {colabStatus?.authenticated && (
                <button type="button" disabled={colabBusy} onClick={handleLogoutColab} style={styles.btn}>
                  Keluar
                </button>
              )}
            </div>
          </form>
          <ScopedMsg msg={msg} scope="drive-auth" />

          {manualUrl && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 6 }}>
              <p style={styles.note}>
                Buka URL ini di browser, setujui akses, lalu tempel kode atau URL callback yang dikembalikan di bawah:
              </p>
              <input type="text" readOnly value={manualUrl} style={{ ...styles.input, ...styles.mono }} />
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  value={manualCode}
                  onChange={(e) => setManualCode(e.target.value)}
                  placeholder="Tempel kode otorisasi atau URL callback"
                  style={{ ...styles.input, flex: 1 }}
                />
                <button
                  type="button"
                  disabled={colabBusy || !manualCode.trim()}
                  onClick={handleCompleteManualCode}
                  style={styles.btnPrimary}
                >
                  Selesaikan
                </button>
              </div>
            </div>
          )}

          <div style={{ borderTop: '1px solid #262626', paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <InfoRow label="Client terkonfigurasi" value={driveStatus == null ? 'Mengecek...' : driveStatus.clientConfigured ? 'Ya' : 'Tidak'} highlight={driveStatus == null ? null : driveStatus.clientConfigured ? 'ok' : 'error'} />
            <InfoRow label="Sudah masuk" value={driveStatus == null ? 'Mengecek...' : driveStatus.authenticated ? 'Ya' : 'Tidak'} highlight={driveStatus == null ? null : driveStatus.authenticated ? 'ok' : 'error'} />
            <InfoRow label="Scope Drive diberikan" value={driveStatus == null ? 'Mengecek...' : driveStatus.driveScopeGranted ? 'Ya' : 'Tidak'} highlight={driveStatus == null ? null : driveStatus.driveScopeGranted ? 'ok' : 'error'} />
            <InfoRow label="Folder backup siap" value={driveStatus == null ? 'Mengecek...' : driveStatus.backupFolderReady ? driveStatus.folderName : 'Tidak'} highlight={driveStatus == null ? null : driveStatus.backupFolderReady ? 'ok' : 'error'} />
            <InfoRow label="Folder arsip siap" value={driveStatus == null ? 'Mengecek...' : driveStatus.archiveFolderReady ? driveStatus.archiveFolderName : 'Tidak'} highlight={driveStatus == null ? null : driveStatus.archiveFolderReady ? 'ok' : 'error'} />
            <InfoRow label="Drive siap" value={driveStatus == null ? 'Mengecek...' : driveStatus.ready ? 'Siap' : 'Belum siap'} highlight={driveStatus == null ? null : driveStatus.ready ? 'ok' : 'error'} />
            {driveStatus && (driveStatus.enabled || driveStatus.autoArchive) && !driveStatus.ready && (
              <div style={styles.warnMsg}>
                <strong>Backup atau auto-arsip Drive menyala, tapi Drive belum siap.</strong>
                {(driveStatus.issues || []).map((issue) => (
                  <div key={issue.code}>{issue.message}</div>
                ))}
                <div style={{ marginTop: 8 }}>
                  <button type="button" disabled={colabBusy} onClick={handleSetupDrive} style={styles.btnPrimary}>
                    Setup Drive
                  </button>
                </div>
              </div>
            )}
            {driveStatus && !driveStatus.enabled && !driveStatus.autoArchive && (driveStatus.issues || []).length > 0 && (
              <p style={styles.note}>
                {(driveStatus.issues || []).map((issue) => issue.message).join(' ')}
              </p>
            )}
            <label style={{ ...styles.rowLabel, display: 'flex', gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={Boolean(driveStatus?.enabled)} disabled={colabBusy} onChange={handleDriveToggle} />
              Backup Drive untuk artefak tahap Colab
            </label>
            <label style={{ ...styles.rowLabel, display: 'flex', gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={Boolean(driveStatus?.autoArchive)} disabled={colabBusy} onChange={(e) => handleArchiveSetting({ autoArchive: e.target.checked })} />
              Arsip otomatis hasil analisis dan render ke Drive
            </label>
            <label style={{ ...styles.rowLabel, display: 'flex', gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={Boolean(driveStatus?.autoPrune)} disabled={colabBusy} onChange={(e) => handleArchiveSetting({ autoPrune: e.target.checked })} />
              Hapus otomatis render lokal setelah verifikasi Drive
            </label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" disabled={colabBusy} onClick={handleSetupDrive} style={styles.btnPrimary}>
                Setup Drive
              </button>
            </div>
            <p style={styles.note}>
              Setup Drive akan memintamu masuk bila perlu, membuat atau memakai ulang folder backup dan arsip, lalu menyalakan backup plus auto-arsip. Auto-hapus tidak pernah dinyalakan oleh setup. File render lokal hanya dihapus setelah salinan Drive lolos verifikasi ukuran dan MD5.
            </p>
            <ScopedMsg msg={msg} scope="drive" />
          </div>
        </div>
      </section>
      <section style={styles.section} aria-labelledby="sec-colab">
        <SectionHeader id="sec-colab" title="Worker Google Colab" style={{ marginBottom: 0 }} />
        <div style={{ ...styles.card, padding: '14px 16px', gap: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <label style={styles.rowLabel} htmlFor="colab-backend-select">
              Backend Colab
            </label>
            <select
              id="colab-backend-select"
              value={colabBackend}
              disabled={colabBusy}
              onChange={(e) => handleBackendChange(e.target.value)}
              style={styles.input}
            >
              <option value="mcp">MCP (Cloud API)</option>
              <option value="cli-wsl">CLI via WSL2 (google-colab-cli)</option>
            </select>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <label style={styles.rowLabel} htmlFor="colab-vlm-model-select">
              Model Vision
            </label>
            <select
              id="colab-vlm-model-select"
              value={colabVlmModel}
              disabled={colabBusy}
              onChange={(e) => handleVlmModelChange(e.target.value)}
              style={styles.input}
            >
              <option value="qwen3-vl-8b-bnb-4bit">Qwen3-VL-8B bnb-4bit (default)</option>
              <option value="qwen2.5-vl-7b">Qwen2.5-VL-7B (fallback)</option>
            </select>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <label style={styles.rowLabel} htmlFor="colab-whisper-model-select">
              Model Transkripsi
            </label>
            <select
              id="colab-whisper-model-select"
              value={colabWhisperModel}
              disabled={colabBusy}
              onChange={(e) => handleWhisperModelChange(e.target.value)}
              style={styles.input}
            >
              <option value="large-v3">Whisper large-v3 full (default)</option>
              <option value="large-v3-turbo">Whisper large-v3-turbo (fallback)</option>
            </select>
          </div>

          <ScopedMsg msg={msg} scope="colab" />

          {colabBackend === 'cli-wsl' ? (
            <>
              <InfoRow
                label="Status WSL2 & CLI"
                value={
                  cliStatus == null
                    ? 'Mengecek...'
                    : !cliStatus.wslAvailable
                      ? 'WSL2 tidak tersedia'
                      : cliStatus.installed
                        ? `Versi ${cliStatus.version || 'terinstall'}`
                        : cliStatus.installed === null
                          ? cliStatus.error || 'status tidak diketahui, muat ulang untuk coba lagi'
                          : 'belum terinstall'
                }
                highlight={cliStatus?.installed ? 'ok' : cliStatus ? 'error' : null}
              />
              {cliStatus?.usageText && (
                <p style={{ ...styles.note, ...styles.mono }}>{cliStatus.usageText}</p>
              )}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" disabled={colabBusy} onClick={handleRefreshCliStatus} style={styles.btn}>
                  Muat Ulang Status CLI
                </button>
                <button type="button" disabled={colabBusy || !cliStatus?.installed} onClick={handleCliLogout} style={styles.btn}>
                  Keluar (colab logout)
                </button>
              </div>
            </>
          ) : (
            <>
          <InfoRow
            label="Status Koneksi"
            value={
              colabStatus?.authenticated
                ? 'Terhubung'
                : colabStatus?.tokenExpired
                  ? 'Token kedaluwarsa'
                  : 'Belum terhubung'
            }
            highlight={colabStatus?.authenticated ? 'ok' : colabStatus?.tokenExpired ? 'error' : null}
          />
            </>
          )}

        </div>
        <p style={styles.note}>
          {colabBackend === 'cli-wsl'
            ? 'Menjalankan google-colab-cli di dalam WSL2 (tanpa billing Cloud). Butuh uv + setup keyring keyrings.alt dan login browser lewat colab new di WSL.'
            : 'Butuh project Google Cloud dengan Colaboratory API aktif dan scope https://www.googleapis.com/auth/colaboratory. Token disimpan terenkripsi lewat Electron safeStorage.'}
        </p>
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
  page: { padding: '32px 32px 36px', display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 1180, width: '100%', margin: '0 auto' },
  header: {},
  h1: { ...typography.scale.h1, color: colors.text, margin: 0 },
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
    fontSize: typography.sizes.sm, color: '#fbbf24', background: colors.warningSurface,
    border: '1px solid rgba(251, 191, 36, 0.55)', borderRadius: radii.md, padding: '10px 14px', lineHeight: typography.lineHeights.normal,
  },
  errMsg: { fontSize: typography.sizes.base, color: '#f87171', background: colors.dangerSurface, border: '1px solid rgba(248, 113, 113, 0.55)', borderRadius: radii.md, padding: '10px 14px' },
  input: {
    background: '#0a0a0a',
    border: '1px solid #262626',
    borderRadius: 6,
    color: '#e5e5e5',
    fontSize: 12,
    padding: '7px 10px',
  },
  btn: {
    background: '#1a1a1a',
    border: '1px solid #333',
    borderRadius: 6,
    color: '#e5e5e5',
    fontSize: 12,
    fontWeight: 600,
    padding: '6px 12px',
    cursor: 'pointer',
  },
  btnPrimary: {
    background: '#f4f4f4',
    border: '1px solid #f4f4f4',
    borderRadius: 6,
    color: '#101010',
    fontSize: 12,
    fontWeight: 600,
    padding: '6px 12px',
    cursor: 'pointer',
  },
  sectionLabel: {
    fontSize: 11, fontWeight: 600, color: colors.textMuted,
    textTransform: 'uppercase', letterSpacing: '0.07em',
  },
};
