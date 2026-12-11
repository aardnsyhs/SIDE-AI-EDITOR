"use strict";

// Phase 3 durability: provision a short-lived Drive access token to a
// Colab runtime. Shared by the CLI and MCP runners so both backends
// provision the same way.
//
// The refresh token NEVER leaves the local machine: the caller passes a
// getTokenFn that returns a fresh access token (from the OAuth manager),
// this helper writes it to a local temp file in the job dir, uploads
// that file to the runtime, and deletes the local temp file in a
// finally. The token value must never appear in any log line: callers
// pass a log object, but this helper only ever logs that provisioning
// happened, never the token itself.
//
// Returns { provisioned: true } or { provisioned: false, error }.
// A provisioning failure is non-fatal to the job: the runner continues
// without Drive backup (the pipeline args simply omit --drive-backup).

const fsDefault = require("fs");
const { redactSensitiveText } = require("./redact");
const os = require("os");
const pathDefault = require("path");

const DRIVE_TOKEN_REMOTE_PATH = "/content/.drive_access_token";

async function provisionDriveToken(opts = {}) {
  const {
    getTokenFn,
    uploadFn,
    sessionName,
    remotePath = DRIVE_TOKEN_REMOTE_PATH,
    jobDir,
    fsApi,
    log,
    jobId,
  } = opts;
  const fs = fsApi || fsDefault;
  const path = pathDefault;
  if (typeof getTokenFn !== "function") {
    return { provisioned: false, error: "No Drive token provider configured." };
  }
  if (typeof uploadFn !== "function") {
    return { provisioned: false, error: "No Drive token upload function configured." };
  }
  let token;
  try {
    token = await getTokenFn();
  } catch (err) {
    return {
      provisioned: false,
      error: `Could not get a Drive access token: ${redactSensitiveText(err && err.message ? err.message : String(err))}`,
    };
  }
  if (typeof token !== "string" || !token.trim()) {
    return { provisioned: false, error: "Drive access token provider returned no token." };
  }
  const dir = jobDir || os.tmpdir();
  const localPath = path.join(dir, ".drive_access_token.tmp");
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(localPath, token, { mode: 0o600 });
    if (typeof fs.chmodSync === "function") {
      try {
        fs.chmodSync(localPath, 0o600);
      } catch {
        // Best-effort: the write mode above already restricts the file.
      }
    }
    await uploadFn(localPath, remotePath, sessionName);
    if (log && typeof log.info === "function") {
      log.info("colab_drive_token_provisioned", {
        jobId: jobId || null,
        remotePath,
      });
    }
    return { provisioned: true };
  } catch (err) {
    return {
      provisioned: false,
      error: `Could not provision the Drive access token: ${redactSensitiveText(err && err.message ? err.message : String(err))}`,
    };
  } finally {
    try {
      fs.unlinkSync(localPath);
    } catch {
      // Best-effort cleanup: the temp file holds a short-lived token
      // and the job dir is local, but leaving it behind is still
      // avoided whenever the unlink works.
    }
  }
}

module.exports = {
  DRIVE_TOKEN_REMOTE_PATH,
  provisionDriveToken,
};
