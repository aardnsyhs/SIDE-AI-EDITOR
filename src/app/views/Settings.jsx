import React, { useState, useEffect } from 'react';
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
  const [colabBusy, setColabBusy] = useState(false);
  const [colabMsg, setColabMsg] = useState(null);
  const [archiveMsg, setArchiveMsg] = useState(null);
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
        setArchiveMsg(`Archived ${event.jobId} to Drive (${event.archived} files verified${event.pruned ? `, ${event.pruned} render files pruned` : ''}).`);
        getColabDriveStatus().then((res) => { if (active && res) setDriveStatus(res); }).catch(() => {});
      } else if (event.phase === 'failed' || event.phase === 'not-ready') {
        setArchiveMsg(`Drive archive needs attention for ${event.jobId}: ${event.error || 'Drive is not ready. Press Setup Drive.'}`);
      } else if (event.phase === 'uploading') {
        setArchiveMsg(`Archiving ${event.relativePath} (${event.uploadedBytes}/${event.totalBytes} bytes)...`);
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
    setColabMsg(null);
    try {
      const res = await saveColabOAuthConfig({ clientId, clientSecret });
      setColabStatus(res);
      setColabMsg('OAuth Client ID saved in OS credential storage.');
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handleSignInColab = async () => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await startColabOAuth();
      setColabStatus(res);
      setManualUrl('');
      setManualCode('');
      setColabMsg('Connected to Google.');
      refreshDriveStatus().catch(() => {});
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handlePrepareManualAuth = async () => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await getColabManualAuthUrl();
      setManualUrl(res.authUrl);
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handleCompleteManualCode = async () => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await completeColabOAuthCode(manualCode);
      setColabStatus(res);
      setManualUrl('');
      setManualCode('');
      setColabMsg('Connected to Google.');
      refreshDriveStatus().catch(() => {});
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handleLogoutColab = async () => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await logoutColab();
      // m20: the main process blocks logout while a Colab job runs.
      if (res && res.blocked) {
        setColabMsg(res.message || 'A Colab job is still running. Wait for it to finish or cancel it first, then sign out.');
        return;
      }
      setColabStatus(res);
      setColabMsg('Signed out from Google.');
      refreshDriveStatus().catch(() => {});
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handleDriveToggle = async () => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await setColabDriveBackupEnabled(!driveStatus?.enabled);
      setDriveStatus(res);
      setColabMsg(
        res.enabled
          ? (res.ready
            ? 'Drive backup turned on. New Colab jobs will also keep an off-machine copy in Google Drive.'
            : 'Drive backup is on but Drive is not ready yet. Press Setup Drive to finish.')
          : 'Drive backup turned off. Jobs keep working on local durability alone.',
      );
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handleSetupDrive = async () => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await setupColabDrive();
      setDriveStatus(res);
      const auth = await getColabAuthStatus();
      if (auth) setColabStatus(auth);
      setColabMsg(
        res.ready
          ? 'Drive is ready. Backup and auto-archive are on. Auto-prune stays off until you turn it on.'
          : 'Drive setup finished but Drive is not ready yet. See the checklist below.',
      );
    } catch (err) {
      setColabMsg(err.message);
      refreshDriveStatus().catch(() => {});
    } finally {
      setColabBusy(false);
    }
  };

  const handleArchiveSetting = async (patch) => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await setColabDriveArchiveSettings(patch);
      setDriveStatus(res);
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handleBackendChange = async (nextBackend) => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await setColabBackend(nextBackend);
      setColabBackendState(res.backend);
      if (res.backend === 'cli-wsl') {
        const st = await getColabCliStatus();
        setCliStatus(st);
      }
      setColabMsg(`Colab backend set to ${res.backend}.`);
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handleVlmModelChange = async (nextModel) => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await setColabVlmModel(nextModel);
      setColabVlmModelState(res.vlmModel);
      setColabMsg(
        res.vlmModel === 'qwen2.5-vl-7b'
          ? 'Colab VLM set to Qwen2.5-VL-7B fallback for new jobs.'
          : 'Colab VLM set to Qwen3-VL-8B bnb-4bit for new jobs.',
      );
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handleWhisperModelChange = async (nextModel) => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await setColabWhisperModel(nextModel);
      setColabWhisperModelState(res.whisperModel);
      setColabMsg(
        res.whisperModel === 'large-v3-turbo'
          ? 'Whisper set to large-v3-turbo fallback for new jobs.'
          : 'Whisper set to large-v3 full for new jobs.',
      );
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handleRefreshCliStatus = async () => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const st = await getColabCliStatus();
      setCliStatus(st);
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handleCliLogout = async () => {
    if (!window.confirm('Sign out of google-colab-cli in WSL2 (colab logout)?')) {
      return;
    }
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await logoutColabCli();
      // m20: the main process blocks logout while a Colab job runs.
      if (res && res.blocked) {
        setColabMsg(res.message || 'A Colab job is still running. Wait for it to finish or cancel it first, then sign out.');
        return;
      }
      const st = await getColabCliStatus();
      setCliStatus(st);
      setColabMsg('Signed out from Colab CLI in WSL2.');
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handleChooseRendersDir = async () => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await chooseRendersDir();
      setStorageSettings(res.settings);
      if (!res.canceled) {
        setColabMsg(`Renders folder set to ${res.settings.rendersDir}. Applies to the next render and archive. Existing renders are not moved.`);
      }
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handleResetRendersDir = async () => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await setRendersDir(null);
      setStorageSettings(res.settings);
      setColabMsg(`Renders folder reset to the default: ${res.settings.rendersDir}.`);
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

  const handleMediaAutoClean = async (enabled) => {
    setColabBusy(true);
    setColabMsg(null);
    try {
      const res = await setMediaAutoClean(enabled);
      setStorageSettings(res);
      setColabMsg(
        enabled
          ? 'Media auto-clean on. A copied VOD is deleted only after its render archive passes Drive verification, and only when no other job still needs it. Rendering again then needs a re-import.'
          : 'Media auto-clean off. Copied VODs stay in the media directory.',
      );
    } catch (err) {
      setColabMsg(err.message);
    } finally {
      setColabBusy(false);
    }
  };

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
          <InfoRow label="Renders directory" value={storageSettings?.rendersDir ?? '--'} mono />
          <InfoRow
            label="Renders source"
            value={storageSettings == null ? 'Checking...' : storageSettings.rendersDirSource === 'user' ? 'Custom folder' : 'Default (out/renders)'}
          />
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', padding: '12px 18px' }}>
            <button type="button" disabled={colabBusy} onClick={handleChooseRendersDir} style={styles.btn}>
              Choose renders folder
            </button>
            <button
              type="button"
              disabled={colabBusy || storageSettings?.rendersDirSource !== 'user'}
              onClick={handleResetRendersDir}
              style={styles.btn}
            >
              Reset to default
            </button>
          </div>
          <label style={{ ...styles.rowLabel, display: 'flex', gap: 8, alignItems: 'center', padding: '0 18px 14px' }}>
            <input
              type="checkbox"
              checked={Boolean(storageSettings?.mediaAutoClean)}
              disabled={colabBusy}
              onChange={(e) => handleMediaAutoClean(e.target.checked)}
            />
            Auto-clean copied VOD after its render archive is verified in Drive
          </label>
        </Card>
        {storageSettings?.rendersDirError && (
          <p style={styles.warnMsg}>
            Saved renders folder is unusable ({storageSettings.rendersDirError}). The default folder is in use until you pick a valid one.
          </p>
        )}
        <p style={styles.note}>
          Copy imports land in the media directory, reference imports stay in place. Changing the renders folder applies to the next render and archive, existing renders are not moved. See the Storage page for sizes and per-job archive state.
        </p>
      </section>
      <section style={styles.section} aria-labelledby="sec-google-drive">
        <SectionHeader id="sec-google-drive" title="Google Account & Drive" style={{ marginBottom: 0 }} />
        <div style={{ ...styles.card, padding: '14px 16px', gap: 12 }}>
          <InfoRow
            label="Google Connection"
            value={
              colabStatus?.authenticated
                ? 'Connected'
                : colabStatus?.tokenExpired
                  ? 'Token expired'
                  : 'Not connected'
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
              style={styles.input}
            />
            <label style={styles.rowLabel} htmlFor="colab-client-secret">
              OAuth Client Secret (optional for Desktop PKCE)
            </label>
            <input
              id="colab-client-secret"
              type="password"
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              placeholder={colabStatus?.hasClientSecret ? 'Stored in safeStorage' : 'Optional'}
              style={styles.input}
            />
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
              <button type="submit" disabled={colabBusy} style={styles.btn}>
                Save OAuth Config
              </button>
              <button
                type="button"
                disabled={colabBusy || !colabStatus?.configured}
                onClick={handleSignInColab}
                style={styles.btnPrimary}
              >
                Sign in with Google
              </button>
              <button
                type="button"
                disabled={colabBusy || !colabStatus?.configured}
                onClick={handlePrepareManualAuth}
                style={styles.btn}
              >
                Manual Code Fallback
              </button>
              {colabStatus?.authenticated && (
                <button type="button" disabled={colabBusy} onClick={handleLogoutColab} style={styles.btn}>
                  Sign Out
                </button>
              )}
            </div>
          </form>

          {manualUrl && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 6 }}>
              <p style={styles.note}>
                Open this URL in your browser, approve access, then paste the returned code or callback URL below:
              </p>
              <input type="text" readOnly value={manualUrl} style={{ ...styles.input, ...styles.mono }} />
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  value={manualCode}
                  onChange={(e) => setManualCode(e.target.value)}
                  placeholder="Paste authorization code or callback URL"
                  style={{ ...styles.input, flex: 1 }}
                />
                <button
                  type="button"
                  disabled={colabBusy || !manualCode.trim()}
                  onClick={handleCompleteManualCode}
                  style={styles.btnPrimary}
                >
                  Complete
                </button>
              </div>
            </div>
          )}

          <div style={{ borderTop: '1px solid #262626', paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <InfoRow label="Client configured" value={driveStatus == null ? 'Checking...' : driveStatus.clientConfigured ? 'Yes' : 'No'} highlight={driveStatus?.clientConfigured ? 'ok' : 'error'} />
            <InfoRow label="Signed in" value={driveStatus == null ? 'Checking...' : driveStatus.authenticated ? 'Yes' : 'No'} highlight={driveStatus?.authenticated ? 'ok' : 'error'} />
            <InfoRow label="Drive scope granted" value={driveStatus == null ? 'Checking...' : driveStatus.driveScopeGranted ? 'Yes' : 'No'} highlight={driveStatus?.driveScopeGranted ? 'ok' : 'error'} />
            <InfoRow label="Backup folder ready" value={driveStatus == null ? 'Checking...' : driveStatus.backupFolderReady ? driveStatus.folderName : 'No'} highlight={driveStatus?.backupFolderReady ? 'ok' : 'error'} />
            <InfoRow label="Archive folder ready" value={driveStatus == null ? 'Checking...' : driveStatus.archiveFolderReady ? driveStatus.archiveFolderName : 'No'} highlight={driveStatus?.archiveFolderReady ? 'ok' : 'error'} />
            <InfoRow label="Drive ready" value={driveStatus == null ? 'Checking...' : driveStatus.ready ? 'Ready' : 'Not ready'} highlight={driveStatus?.ready ? 'ok' : 'error'} />
            {driveStatus && (driveStatus.enabled || driveStatus.autoArchive) && !driveStatus.ready && (
              <div style={styles.warnMsg}>
                <strong>Drive backup or auto-archive is on, but Drive is not ready.</strong>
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
              Drive backup for Colab stage artifacts
            </label>
            <label style={{ ...styles.rowLabel, display: 'flex', gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={Boolean(driveStatus?.autoArchive)} disabled={colabBusy} onChange={(e) => handleArchiveSetting({ autoArchive: e.target.checked })} />
              Auto-archive analysis results and renders to Drive
            </label>
            <label style={{ ...styles.rowLabel, display: 'flex', gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={Boolean(driveStatus?.autoPrune)} disabled={colabBusy} onChange={(e) => handleArchiveSetting({ autoPrune: e.target.checked })} />
              Auto-prune local renders after Drive verification
            </label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" disabled={colabBusy} onClick={handleSetupDrive} style={styles.btnPrimary}>
                Setup Drive
              </button>
            </div>
            <p style={styles.note}>
              Setup Drive signs you in if needed, creates or reuses the backup and archive folders, and turns on backup plus auto-archive. Auto-prune is never turned on by setup. Local render files are deleted only after the Drive copy passes size and MD5 verification.
            </p>
            {archiveMsg && <p style={styles.note}>{archiveMsg}</p>}
            {colabMsg && <p style={styles.note}>{colabMsg}</p>}
          </div>
        </div>
      </section>
      <section style={styles.section} aria-labelledby="sec-colab">
        <SectionHeader id="sec-colab" title="Google Colab Worker" style={{ marginBottom: 0 }} />
        <div style={{ ...styles.card, padding: '14px 16px', gap: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <label style={styles.rowLabel} htmlFor="colab-backend-select">
              Colab Backend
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
              Vision Model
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
              Transcription Model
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

          {colabBackend === 'cli-wsl' ? (
            <>
              <InfoRow
                label="WSL2 & CLI Status"
                value={
                  cliStatus == null
                    ? 'Checking...'
                    : !cliStatus.wslAvailable
                      ? 'WSL2 unavailable'
                      : cliStatus.installed
                        ? `Version ${cliStatus.version || 'installed'}`
                        : cliStatus.installed === null
                          ? cliStatus.error || 'status unknown, refresh to retry'
                          : 'not installed'
                }
                highlight={cliStatus?.installed ? 'ok' : cliStatus ? 'error' : null}
              />
              {cliStatus?.usageText && (
                <p style={{ ...styles.note, ...styles.mono }}>{cliStatus.usageText}</p>
              )}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" disabled={colabBusy} onClick={handleRefreshCliStatus} style={styles.btn}>
                  Refresh CLI Status
                </button>
                <button type="button" disabled={colabBusy || !cliStatus?.installed} onClick={handleCliLogout} style={styles.btn}>
                  Sign Out (colab logout)
                </button>
              </div>
              {colabMsg && <p style={styles.note}>{colabMsg}</p>}
            </>
          ) : (
            <>
          <InfoRow
            label="Connection Status"
            value={
              colabStatus?.authenticated
                ? 'Connected'
                : colabStatus?.tokenExpired
                  ? 'Token expired'
                  : 'Not connected'
            }
            highlight={colabStatus?.authenticated ? 'ok' : colabStatus?.tokenExpired ? 'error' : null}
          />
          {colabMsg && <p style={styles.note}>{colabMsg}</p>}
            </>
          )}

        </div>
        <p style={styles.note}>
          {colabBackend === 'cli-wsl'
            ? 'Runs google-colab-cli inside WSL2 (no Cloud billing required). Requires uv + keyrings.alt keyring setup and browser login via colab new in WSL.'
            : 'Requires a Google Cloud project with the Colaboratory API enabled and scope https://www.googleapis.com/auth/colaboratory. Tokens are stored encrypted via Electron safeStorage.'}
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
    fontSize: typography.sizes.sm, color: colors.warningSoft, background: colors.warningSurface,
    border: `1px solid ${colors.warningStrong}`, borderRadius: radii.md, padding: '10px 14px', lineHeight: typography.lineHeights.normal,
  },
  errMsg: { fontSize: typography.sizes.base, color: colors.dangerSoft, background: colors.dangerSurface, border: `1px solid ${colors.dangerStrong}`, borderRadius: radii.md, padding: '10px 14px' },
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
    fontSize: 11, fontWeight: 600, color: '#555',
    textTransform: 'uppercase', letterSpacing: '0.07em',
  },
};
