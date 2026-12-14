"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { redactSensitiveText } = require("./redact");

const COLAB_SCOPE = "https://www.googleapis.com/auth/colaboratory";
const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const ALL_SCOPES = [COLAB_SCOPE, DRIVE_FILE_SCOPE];
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const MANUAL_REDIRECT_URI = "http://127.0.0.1:1/callback";

class ColabAuthError extends Error {
  constructor(code, message, options) {
    super(redactSensitiveText(message), options);
    this.name = "ColabAuthError";
    this.code = code;
  }
}

function base64Url(buf) {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function createPkcePair() {
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(
    crypto.createHash("sha256").update(verifier).digest(),
  );
  return { verifier, challenge };
}

/**
 * Create Google OAuth manager with Electron safeStorage-backed token persistence.
 * Tokens are encrypted at rest and never written in plaintext or logged.
 */
function createColabOAuthManager(opts = {}) {
  const userDataDir = opts.userDataDir;
  const authFilePath = path.join(userDataDir, "colab-auth.enc");
  const safeStorage = opts.safeStorage;
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const openExternal = opts.openExternal;
  const fsApi = opts.fs || fs;

  let pendingPkce = null;
  let refreshInFlight = null;

  function assertSafeStorage() {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
      throw new ColabAuthError(
        "SAFE_STORAGE_UNAVAILABLE",
        "OS credential encryption (Electron safeStorage) is unavailable.",
      );
    }
  }

  function readStore() {
    if (!fsApi.existsSync(authFilePath)) return {};
    assertSafeStorage();
    const raw = fsApi.readFileSync(authFilePath);
    if (!raw || raw.length === 0) return {};
    const plain = safeStorage.decryptString(raw);
    const parsed = JSON.parse(plain);
    return parsed && typeof parsed === "object" ? parsed : {};
  }

  function writeStore(data) {
    assertSafeStorage();
    fsApi.mkdirSync(path.dirname(authFilePath), { recursive: true });
    const encrypted = safeStorage.encryptString(JSON.stringify(data));
    const tmpPath = `${authFilePath}.tmp`;
    fsApi.writeFileSync(tmpPath, encrypted);
    fsApi.renameSync(tmpPath, authFilePath);
  }

  // Every mutation re-reads the encrypted store immediately before
  // the synchronous write. Async token exchange therefore cannot
  // overwrite settings saved while the exchange was in flight, and
  // concurrent saves cannot lose each other's fields.
  function updateStore(mutator) {
    const store = readStore();
    const next = mutator({ ...store });
    writeStore(next);
    return next;
  }

  function saveOAuthConfig({ clientId, clientSecret }) {
    const cleanId = typeof clientId === "string" ? clientId.trim() : "";
    const cleanSecret =
      typeof clientSecret === "string" ? clientSecret.trim() : "";
    if (!cleanId) {
      throw new ColabAuthError(
        "INVALID_OAUTH_CONFIG",
        "Google OAuth Client ID is required.",
      );
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.apps\.googleusercontent\.com$/.test(cleanId)) {
      throw new ColabAuthError(
        "INVALID_OAUTH_CONFIG",
        "Google OAuth Client ID must be a Desktop client id ending in .apps.googleusercontent.com. Copy it from Google Cloud Console, APIs and Services, Credentials.",
      );
    }
    updateStore((store) => ({
      ...store,
      clientId: cleanId,
      // Re-saving the same client with a blank secret field keeps the
      // stored secret. A different client id clears it.
      clientSecret:
        cleanSecret ||
        (store.clientId === cleanId ? store.clientSecret || "" : ""),
    }));
    return getAuthStatus();
  }

  // Phase 3: driveScopeGranted is fail-closed. A store written before
  // Phase 3 has no scopes field, so it reports false until the user
  // re-signs in with the combined consent.
  function scopesIncludeDrive(store) {
    return Array.isArray(store.scopes) && store.scopes.includes(DRIVE_FILE_SCOPE);
  }

  function getAuthStatus() {
    let store = {};
    let storageAvailable = Boolean(
      safeStorage && safeStorage.isEncryptionAvailable(),
    );
    try {
      if (storageAvailable) store = readStore();
    } catch {
      store = {};
    }
    const hasClientConfig = Boolean(store.clientId);
    const hasRefreshToken = Boolean(store.refreshToken);
    const hasAccessToken = Boolean(store.accessToken);
    const expired = Boolean(
      store.expiresAt && Date.now() >= Number(store.expiresAt) - 60_000,
    );
    return {
      configured: hasClientConfig,
      clientId: store.clientId || "",
      hasClientSecret: Boolean(store.clientSecret),
      authenticated: Boolean(hasRefreshToken || (hasAccessToken && !expired)),
      tokenExpired: Boolean(hasAccessToken && expired && !hasRefreshToken),
      expiresAt: store.expiresAt || null,
      safeStorageAvailable: storageAvailable,
      driveScopeGranted: scopesIncludeDrive(store),
    };
  }

  // Phase 3: Drive backup settings live in the same encrypted store.
  // enabled defaults to false (off by default); folderId is null until
  // the user runs the Drive folder setup.
  function getDriveSettings() {
    let store = {};
    try {
      if (safeStorage && safeStorage.isEncryptionAvailable()) store = readStore();
    } catch {
      store = {};
    }
    return {
      enabled: store.driveBackupEnabled === true,
      folderId:
        typeof store.driveFolderId === "string" && store.driveFolderId
          ? store.driveFolderId
          : null,
      archiveFolderId:
        typeof store.driveArchiveFolderId === "string" && store.driveArchiveFolderId
          ? store.driveArchiveFolderId
          : null,
    };
  }

  function saveDriveSettings({ enabled, folderId, archiveFolderId } = {}) {
    // Validate before touching the store, then merge into a fresh read.
    const next = {};
    if (enabled !== undefined) {
      if (typeof enabled !== "boolean") {
        throw new ColabAuthError(
          "INVALID_DRIVE_SETTINGS",
          "Drive backup enabled must be a boolean.",
        );
      }
      next.driveBackupEnabled = enabled;
    }
    if (folderId !== undefined) {
      if (folderId !== null && (typeof folderId !== "string" || !folderId.trim())) {
        throw new ColabAuthError(
          "INVALID_DRIVE_SETTINGS",
          "Drive folder id must be a non-empty string or null.",
        );
      }
      next.driveFolderId = folderId === null ? null : folderId.trim();
    }
    if (archiveFolderId !== undefined) {
      if (
        archiveFolderId !== null &&
        (typeof archiveFolderId !== "string" || !archiveFolderId.trim())
      ) {
        throw new ColabAuthError(
          "INVALID_DRIVE_SETTINGS",
          "Drive archive folder id must be a non-empty string or null.",
        );
      }
      next.driveArchiveFolderId =
        archiveFolderId === null ? null : archiveFolderId.trim();
    }
    updateStore((store) => ({ ...store, ...next }));
    return getDriveSettings();
  }

  function buildAuthUrl({ clientId, redirectUri, challenge, state }) {
    const url = new URL(GOOGLE_AUTH_URL);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    // Phase 3: one consent requests both scopes, so a single sign-in
    // grants Colab and Drive file access together.
    url.searchParams.set("scope", ALL_SCOPES.join(" "));
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (state) url.searchParams.set("state", state);
    return url.toString();
  }

  async function exchangeTokenRequest(bodyParams) {
    const res = await fetchFn(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(bodyParams).toString(),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = { error: text };
    }
    if (!res.ok || json.error) {
      const code =
        json.error === "invalid_grant" ? "TOKEN_EXPIRED" : "OAUTH_EXCHANGE_FAILED";
      throw new ColabAuthError(
        code,
        `Google OAuth token error: ${json.error_description || json.error || res.status}`,
      );
    }
    return json;
  }

  // scopes: the scopes requested at consent time for this token
  // exchange, recorded in the store so getAuthStatus can report
  // driveScopeGranted. A refresh keeps the stored scopes (the refresh
  // response carries no scope list); pass scopes only at exchange time.
  function persistTokenResponse(tokenJson, scopes) {
    const expiresInSec = Number(tokenJson.expires_in || 3600);
    // The granted scope list in Google's response wins over what was
    // requested: a consent screen can grant less than asked, and
    // driveScopeGranted must report that honestly. Requested scopes
    // are only a fallback when Google returns no scope field.
    const grantedScopes =
      typeof tokenJson.scope === "string" && tokenJson.scope.trim()
        ? tokenJson.scope.trim().split(/\s+/)
        : Array.isArray(scopes) && scopes.length > 0
          ? [...scopes]
          : null;
    return updateStore((store) => {
      const updated = {
        ...store,
        accessToken: tokenJson.access_token,
        refreshToken: tokenJson.refresh_token || store.refreshToken || "",
        expiresAt: Date.now() + expiresInSec * 1000,
      };
      if (grantedScopes) updated.scopes = grantedScopes;
      return updated;
    });
  }

  /**
   * Prepare manual OAuth URL (fallback when loopback redirect is blocked).
   */
  function createManualAuthSession() {
    const store = readStore();
    if (!store.clientId) {
      throw new ColabAuthError(
        "NOT_CONFIGURED",
        "Configure Google OAuth Client ID in Settings first.",
      );
    }
    const { verifier, challenge } = createPkcePair();
    const state = base64Url(crypto.randomBytes(16));
    pendingPkce = {
      verifier,
      state,
      redirectUri: MANUAL_REDIRECT_URI,
      scopes: [...ALL_SCOPES],
      createdAt: Date.now(),
    };
    const authUrl = buildAuthUrl({
      clientId: store.clientId,
      redirectUri: MANUAL_REDIRECT_URI,
      challenge,
      state,
    });
    return { authUrl };
  }

  async function completeManualCode(rawInput) {
    const store = readStore();
    if (!store.clientId) {
      throw new ColabAuthError(
        "NOT_CONFIGURED",
        "Configure Google OAuth Client ID in Settings first.",
      );
    }
    if (!pendingPkce) {
      throw new ColabAuthError(
        "OAUTH_STATE_MISSING",
        "No pending manual OAuth request. Start Google sign-in first.",
      );
    }
    const trimmed = typeof rawInput === "string" ? rawInput.trim() : "";
    let code = trimmed;
    if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
      const parsed = new URL(trimmed);
      code = parsed.searchParams.get("code") || "";
    }
    if (!code) {
      throw new ColabAuthError(
        "INVALID_AUTH_CODE",
        "Paste the authorization code or callback URL from Google.",
      );
    }
    const params = {
      client_id: store.clientId,
      code,
      code_verifier: pendingPkce.verifier,
      redirect_uri: pendingPkce.redirectUri,
      grant_type: "authorization_code",
    };
    if (store.clientSecret) params.client_secret = store.clientSecret;
    const tokens = await exchangeTokenRequest(params);
    const scopes = pendingPkce.scopes;
    pendingPkce = null;
    persistTokenResponse(tokens, scopes);
    return getAuthStatus();
  }

  /**
   * Start interactive Google OAuth loopback flow on http://127.0.0.1:<port>/callback.
   */
  async function startInteractiveAuth({ timeoutMs = 180_000 } = {}) {
    const store = readStore();
    if (!store.clientId) {
      throw new ColabAuthError(
        "NOT_CONFIGURED",
        "Configure Google OAuth Client ID in Settings first.",
      );
    }

    const { verifier, challenge } = createPkcePair();
    const state = base64Url(crypto.randomBytes(16));

    return await new Promise((resolve, reject) => {
      let settled = false;
      const server = http.createServer(async (req, res) => {
        try {
          const reqUrl = new URL(req.url, "http://127.0.0.1");
          if (reqUrl.pathname !== "/callback") {
            res.writeHead(404);
            res.end("Not found");
            return;
          }
          const errParam = reqUrl.searchParams.get("error");
          const code = reqUrl.searchParams.get("code");
          const returnedState = reqUrl.searchParams.get("state");
          if (errParam) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end("<h3>Google sign-in failed. You can close this tab.</h3>");
            cleanup();
            if (!settled) {
              settled = true;
              reject(
                new ColabAuthError(
                  "OAUTH_DENIED",
                  `Google sign-in denied: ${errParam}`,
                ),
              );
            }
            return;
          }
          if (!code || returnedState !== state) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end("<h3>Invalid OAuth callback state.</h3>");
            cleanup();
            if (!settled) {
              settled = true;
              reject(
                new ColabAuthError(
                  "INVALID_OAUTH_CALLBACK",
                  "OAuth callback missing code or state mismatch.",
                ),
              );
            }
            return;
          }

          const addr = server.address();
          const redirectUri = `http://127.0.0.1:${addr.port}/callback`;
          const params = {
            client_id: store.clientId,
            code,
            code_verifier: verifier,
            redirect_uri: redirectUri,
            grant_type: "authorization_code",
          };
          if (store.clientSecret) params.client_secret = store.clientSecret;

          const tokens = await exchangeTokenRequest(params);
          persistTokenResponse(tokens, [...ALL_SCOPES]);
          pendingPkce = null;

          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            "<h3>SIDE AI Editor connected to Google Colab. You may close this tab.</h3>",
          );
          cleanup();
          if (!settled) {
            settled = true;
            resolve(getAuthStatus());
          }
        } catch (err) {
          cleanup();
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      });

      const timer = setTimeout(() => {
        cleanup();
        if (!settled) {
          settled = true;
          reject(
            new ColabAuthError(
              "OAUTH_TIMEOUT",
              "Google sign-in timed out. Use manual code fallback if loopback is blocked.",
            ),
          );
        }
      }, timeoutMs);

      function cleanup() {
        clearTimeout(timer);
        try {
          server.close();
        } catch {
          // ignore
        }
      }

      server.on("error", (err) => {
        cleanup();
        if (!settled) {
          settled = true;
          reject(
            new ColabAuthError(
              "LOOPBACK_BLOCKED",
              `Loopback OAuth listener failed (${err.message}). Use manual code fallback.`,
              { cause: err },
            ),
          );
        }
      });

      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        const redirectUri = `http://127.0.0.1:${addr.port}/callback`;
        pendingPkce = {
          verifier,
          state,
          redirectUri,
          scopes: [...ALL_SCOPES],
          createdAt: Date.now(),
        };
        const authUrl = buildAuthUrl({
          clientId: store.clientId,
          redirectUri,
          challenge,
          state,
        });
        if (typeof openExternal === "function") {
          Promise.resolve(openExternal(authUrl)).catch(() => {});
        }
      });
    });
  }

  /**
   * Return a valid access token, refreshing automatically when expired.
   */
  async function refreshAccessToken() {
    const store = readStore();
    if (!store.clientId) {
      throw new ColabAuthError(
        "NOT_CONFIGURED",
        "Google OAuth Client ID is not configured.",
      );
    }
    if (!store.refreshToken) {
      throw new ColabAuthError(
        "TOKEN_EXPIRED",
        "Google Colab token expired. Please sign in again.",
      );
    }
    const params = {
      client_id: store.clientId,
      refresh_token: store.refreshToken,
      grant_type: "refresh_token",
    };
    if (store.clientSecret) params.client_secret = store.clientSecret;
    try {
      const tokens = await exchangeTokenRequest(params);
      const updated = persistTokenResponse(tokens);
      return updated.accessToken;
    } catch (err) {
      // Merge into a fresh read: settings saved during the exchange
      // must survive the token clearing.
      try {
        updateStore((fresh) => ({ ...fresh, accessToken: "", expiresAt: 0 }));
      } catch {
        // The refresh error matters more than the clearing write.
      }
      throw new ColabAuthError(
        "TOKEN_EXPIRED",
        "Google Colab session expired and refresh failed. Please sign in again.",
        { cause: err },
      );
    }
  }

  async function getValidAccessToken(forceRefresh = false) {
    const store = readStore();
    if (!store.clientId) {
      throw new ColabAuthError(
        "NOT_CONFIGURED",
        "Google OAuth Client ID is not configured.",
      );
    }
    const stillValid =
      !forceRefresh &&
      store.accessToken &&
      store.expiresAt &&
      Date.now() < Number(store.expiresAt) - 60_000;
    if (stillValid) return store.accessToken;
    // Single-flight: concurrent callers (archive, setup, runners)
    // share one refresh instead of racing token writes.
    if (!refreshInFlight) {
      refreshInFlight = refreshAccessToken().finally(() => {
        refreshInFlight = null;
      });
    }
    return refreshInFlight;
  }

  /**
   * Return a valid access token that carries the Drive file scope.
   * Behaves like getValidAccessToken, but throws DRIVE_SCOPE_MISSING
   * (fail closed) when the stored token was consented before Phase 3
   * and has no recorded Drive scope. The user re-signs in to grant it.
   */
  async function getDriveAccessToken(forceRefresh = false) {
    const store = readStore();
    if (!scopesIncludeDrive(store)) {
      throw new ColabAuthError(
        "DRIVE_SCOPE_MISSING",
        "Google sign-in does not include Drive access. Sign in again to grant Drive backup scope.",
      );
    }
    return getValidAccessToken(forceRefresh);
  }

  function logout() {
    updateStore((store) => ({
      clientId: store.clientId || "",
      clientSecret: store.clientSecret || "",
    }));
    pendingPkce = null;
    return getAuthStatus();
  }

  return {
    COLAB_SCOPE,
    DRIVE_FILE_SCOPE,
    saveOAuthConfig,
    getAuthStatus,
    getDriveSettings,
    saveDriveSettings,
    createManualAuthSession,
    completeManualCode,
    startInteractiveAuth,
    getValidAccessToken,
    getDriveAccessToken,
    logout,
  };
}

module.exports = {
  COLAB_SCOPE,
  DRIVE_FILE_SCOPE,
  ColabAuthError,
  createColabOAuthManager,
};
