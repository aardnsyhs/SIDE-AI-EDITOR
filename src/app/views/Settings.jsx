import React, { useState, useEffect } from 'react';
import { FolderOpen } from 'lucide-react';
import {
  getAppInfo,
  getColabAuthStatus,
  saveColabOAuthConfig,
  startColabOAuth,
  getColabManualAuthUrl,
  completeColabOAuthCode,
  logoutColab,
} from '../utils/electronClient';

export default function Settings() {
  const [info, setInfo] = useState(null);
  const [error, setError] = useState(null);
  const [colabStatus, setColabStatus] = useState(null);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [manualUrl, setManualUrl] = useState('');
  const [manualCode, setManualCode] = useState('');
  const [colabBusy, setColabBusy] = useState(false);
  const [colabMsg, setColabMsg] = useState(null);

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
    return () => {
      active = false;
    };
  }, []);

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
      setColabMsg('Connected to Google Colab MCP.');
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
      setColabMsg('Connected to Google Colab MCP.');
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
      setColabStatus(res);
      setColabMsg('Signed out from Google Colab MCP.');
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

      <section style={styles.section} aria-labelledby="sec-colab">
        <h2 style={styles.sectionLabel} id="sec-colab">Google Colab MCP</h2>
        <div style={{ ...styles.card, padding: '14px 16px', gap: 12 }}>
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

          {colabMsg && <p style={styles.note}>{colabMsg}</p>}
        </div>
        <p style={styles.note}>
          Requires a Google Cloud project with the Colaboratory API enabled and scope https://www.googleapis.com/auth/colaboratory. Tokens are stored encrypted via Electron safeStorage.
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
};
