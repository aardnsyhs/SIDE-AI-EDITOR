/**
 * code.ml.ai Routine API client.
 *
 * Only the documented surface is used: POST {base}/api/routines/{id}/run with
 * `Authorization: Bearer <key>`. No run-status, cancel, retry or resume endpoint
 * is assumed, so an accepted request is reported as UNKNOWN, never SUCCESS.
 */

'use strict';

const { sha256 } = require('./ledger');

const DEFAULT_BASE_URL = 'https://code.ml.ai';
const DEFAULT_TIMEOUT_MS = 30000;
const RUN_PATH = (id) => `/api/routines/${encodeURIComponent(id)}/run`;

const OUTCOMES = Object.freeze({
  ACCEPTED_UNKNOWN: 'ACCEPTED_UNKNOWN',
  AUTH_FAILED: 'AUTH_FAILED',
  REJECTED: 'REJECTED',
  UNAVAILABLE: 'UNAVAILABLE',
  TIMEOUT: 'TIMEOUT',
  CREDENTIAL_MISSING: 'CREDENTIAL_MISSING',
  COMPLETED_WITH_STATUS: 'COMPLETED_WITH_STATUS',
});

const STATUS_BY_OUTCOME = Object.freeze({
  ACCEPTED_UNKNOWN: 'UNKNOWN',
  AUTH_FAILED: 'FAILED',
  REJECTED: 'FAILED',
  UNAVAILABLE: 'UNKNOWN',
  TIMEOUT: 'UNKNOWN',
  CREDENTIAL_MISSING: 'FAILED',
  COMPLETED_WITH_STATUS: 'COMPLETED',
});

const SECRET_PATTERNS = [
  /mlai_sk_[A-Za-z0-9_-]+/g,
  /github_pat_[A-Za-z0-9_]+/g,
  /gh[pousr]_[A-Za-z0-9]{16,}/g,
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
];

function redact(value) {
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined) return '';
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '***REDACTED***');
  return text.length > 2000 ? `${text.slice(0, 2000)}...<truncated>` : text;
}

/** Fingerprint a credential so evidence can prove which key was used without revealing it. */
function credentialFingerprint(secret) {
  if (typeof secret !== 'string' || secret.length === 0) return null;
  return `sha256:${sha256(secret).slice(0, 12)}`;
}

function buildRequest({ routineId, apiKey, baseUrl, eventKey: key, body }) {
  if (typeof routineId !== 'string' || routineId.length === 0) {
    throw new Error('routineId is required');
  }
  const url = `${(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')}${RUN_PATH(routineId)}`;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  // Sent for observability only. Controller-side dedupe is authoritative because
  // the API's Idempotency-Key semantics are undocumented and untested.
  if (key) headers['Idempotency-Key'] = key;
  const payload = body === undefined ? {} : body;
  return { url, method: 'POST', headers, body: JSON.stringify(payload) };
}

function classifyHttp(status, payload) {
  if (status >= 200 && status < 300) {
    const runStatus = payload && payload.run && typeof payload.run.status === 'string' ? payload.run.status : null;
    if (runStatus === 'completed') {
      return { outcome: OUTCOMES.COMPLETED_WITH_STATUS, detail: 'response reported run.status=completed' };
    }
    return {
      outcome: OUTCOMES.ACCEPTED_UNKNOWN,
      detail: 'request accepted; no documented run-status endpoint exists, outcome undetermined',
    };
  }
  if (status === 401 || status === 403) {
    return { outcome: OUTCOMES.AUTH_FAILED, detail: `credential rejected (HTTP ${status})` };
  }
  if (status === 409) {
    return { outcome: OUTCOMES.REJECTED, detail: 'API reported a conflict (HTTP 409)' };
  }
  if (status >= 400 && status < 500) {
    return { outcome: OUTCOMES.REJECTED, detail: `request rejected (HTTP ${status})` };
  }
  return { outcome: OUTCOMES.UNAVAILABLE, detail: `upstream error (HTTP ${status})` };
}

/**
 * Invoke the routine once. Never throws for expected failures; returns evidence.
 */
async function invokeRoutine({
  routineId,
  apiKey,
  baseUrl,
  eventKey: key,
  body,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  dryRun = false,
} = {}) {
  const request = buildRequest({ routineId, apiKey, baseUrl, eventKey: key, body });
  const base = {
    routine_id: routineId,
    event_key: key || null,
    credential_fingerprint: credentialFingerprint(apiKey),
    request: {
      method: request.method,
      url: request.url,
      headers: Object.keys(request.headers),
      body: redact(request.body),
    },
    dry_run: dryRun,
  };
  if (dryRun) {
    return { ...base, outcome: OUTCOMES.ACCEPTED_UNKNOWN, http_status: null, detail: 'dry run: no request sent' };
  }
  if (!apiKey) {
    return {
      ...base,
      outcome: OUTCOMES.CREDENTIAL_MISSING,
      http_status: null,
      detail: 'ADS_ROUTINE_API_KEY is not configured; routine not invoked',
    };
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('invokeRoutine requires fetch');
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: controller ? controller.signal : undefined,
    });
    const rawText = typeof response.text === 'function' ? await response.text() : '';
    let payload = null;
    try {
      payload = rawText ? JSON.parse(rawText) : null;
    } catch (_err) {
      payload = null;
    }
    const verdict = classifyHttp(response.status, payload);
    return {
      ...base,
      outcome: verdict.outcome,
      http_status: response.status,
      detail: verdict.detail,
      response: {
        body: redact(rawText),
        request_id:
          (payload && (payload.run_id || payload.id)) ||
          (response.headers && typeof response.headers.get === 'function'
            ? response.headers.get('x-request-id')
            : null),
      },
    };
  } catch (err) {
    const aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
    return {
      ...base,
      outcome: aborted ? OUTCOMES.TIMEOUT : OUTCOMES.UNAVAILABLE,
      http_status: null,
      detail: aborted ? `request timed out after ${timeoutMs}ms` : `transport error: ${redact(err && err.message ? err.message : String(err))}`,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function statusForOutcome(outcome) {
  return STATUS_BY_OUTCOME[outcome] || 'UNKNOWN';
}

const BLOCKING_OUTCOMES = Object.freeze([OUTCOMES.AUTH_FAILED, OUTCOMES.REJECTED, OUTCOMES.CREDENTIAL_MISSING]);
const RETRYABLE_OUTCOMES = Object.freeze([OUTCOMES.UNAVAILABLE, OUTCOMES.TIMEOUT]);

module.exports = {
  BLOCKING_OUTCOMES,
  DEFAULT_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  OUTCOMES,
  RETRYABLE_OUTCOMES,
  STATUS_BY_OUTCOME,
  buildRequest,
  classifyHttp,
  credentialFingerprint,
  invokeRoutine,
  redact,
  statusForOutcome,
};
