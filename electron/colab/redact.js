"use strict";

/**
 * Redact secrets from text that may reach logs, checkpoint.json, or the
 * UI. Live 2026-12-11: a Contents API HTTP 500 embedded the full request
 * URL, whose query string carried the runtime proxy token. URL query
 * strings and fragments are stripped whole (host and path stay, they are
 * the diagnostic part), Bearer values and token/secret key-value forms
 * are masked. Central boundary: ColabMcpError and ColabAuthError apply
 * it to every message, and direct err.message logging sites call it too.
 * Kept dependency-free so oauth/drive modules can use it without pulling
 * in the MCP SDK.
 */
function redactSensitiveText(text) {
  let out = String(text == null ? "" : text);
  out = out.replace(
    /\bhttps?:\/\/[^\s"'<>]+/gi,
    (url) => url.split(/[?#]/)[0] + (/[?#]/.test(url) ? "?[redacted]" : ""),
  );
  out = out.replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [redacted]");
  out = out.replace(
    /\b([A-Za-z0-9_-]*(?:token|secret|password|passwd|api[_-]?key|authuser|authorization)[A-Za-z0-9_-]*)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"',;}&]+)/gi,
    "$1$2[redacted]",
  );
  return out;
}

module.exports = { redactSensitiveText };
