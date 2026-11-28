/**
 * code.ml.ai Routine API client.
 *
 * Only the documented surface is used: POST {base}/api/routines/{id}/run with
 * `Authorization: Bearer <key>` and a body of `{"input": "<string>"}` up to 256 KB
 * (2026-11-28, https://code.ml.ai/docs/reference/api/run-routine). A 202 means a
 * run started; a 200 means the request duplicated an earlier run, so nothing new
 * was started. No run-status, cancel, retry or resume endpoint is assumed, so a
 * started run is reported as UNKNOWN, never SUCCESS.
 */

'use strict';

const { sha256 } = require('./ledger');
const { MAX_REQUEST_BYTES } = require('./routine_payload');

const DEFAULT_BASE_URL = 'https://code.ml.ai';
const DEFAULT_TIMEOUT_MS = 30000;
const RUN_PATH = (id) => `/api/routines/${encodeURIComponent(id)}/run`;

const OUTCOMES = Object.freeze({
  ACCEPTED_UNKNOWN: 'ACCEPTED_UNKNOWN',
  DUPLICATE_PRIOR_RUN: 'DUPLICATE_PRIOR_RUN',
  AUTH_FAILED: 'AUTH_FAILED',
  REJECTED: 'REJECTED',
  UNAVAILABLE: 'UNAVAILABLE',
  TIMEOUT: 'TIMEOUT',
  CREDENTIAL_MISSING: 'CREDENTIAL_MISSING',
  PAYLOAD_INVALID: 'PAYLOAD_INVALID',
  COMPLETED_WITH_STATUS: 'COMPLETED_WITH_STATUS',
});

const STATUS_BY_OUTCOME = Object.freeze({
  ACCEPTED_UNKNOWN: 'UNKNOWN',
  DUPLICATE_PRIOR_RUN: 'UNKNOWN',
  AUTH_FAILED: 'FAILED',
  REJECTED: 'FAILED',
  UNAVAILABLE: 'UNKNOWN',
  TIMEOUT: 'UNKNOWN',
  CREDENTIAL_MISSING: 'FAILED',
  PAYLOAD_INVALID: 'FAILED',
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

// The routine id becomes a URL path segment, so it is validated before any state
// is written. Slashes are tolerated (they are percent-encoded) but whitespace,
// control characters and a leading dash are not.
const ROUTINE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._~/:+-]{0,127}$/;

function isValidRoutineId(routineId) {
  return typeof routineId === 'string' && ROUTINE_ID_RE.test(routineId);
}

/**
 * Validate the routine configuration WITHOUT touching the network or the ledger.
 *
 * The controller calls this before it persists a pending-execution marker or
 * consumes a remediation round, so a missing or malformed ADS_ROUTINE_ID is a
 * controlled configuration error with no side effects.
 *
 * @returns {{ok: true} | {ok: false, code: string, detail: string}}
 */
function validateRoutineConfig({ routine_id: routineId } = {}) {
  if (routineId === undefined || routineId === null || String(routineId).trim() === '') {
    return {
      ok: false,
      code: 'ROUTINE_ID_MISSING',
      detail: 'ADS_ROUTINE_ID is not configured, so no routine can be dispatched',
    };
  }
  if (!isValidRoutineId(routineId)) {
    return {
      ok: false,
      code: 'ROUTINE_ID_INVALID',
      detail: 'ADS_ROUTINE_ID must be 1-128 characters of [A-Za-z0-9._~/:+-] and must not start with "-"',
    };
  }
  return { ok: true };
}

// The documented body is exactly {"input": "<string>"}, up to 256 KB: the run's
// event data is a string, not the payload object. Sending the v1 payload at the
// top level is the pilot blocker this guard stops from coming back. The string
// form of a body is validated by parsing it, then sent verbatim so retries keep
// byte-identical bodies.
function serializeBody(body) {
  if (body === undefined || body === null) {
    throw new Error('request body is required: refusing to dispatch an empty payload');
  }
  let parsed;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch (err) {
      throw new Error('request body must be JSON of the form {"input":"<string>"}', { cause: err });
    }
  } else {
    parsed = body;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('request body must be a JSON object of the form {"input":"<string>"}');
  }
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== 'input' || typeof parsed.input !== 'string' || parsed.input.length === 0) {
    throw new Error('request body must be exactly {"input":"<JSON string>"}; the v1 payload goes inside "input"');
  }
  const serialized = typeof body === 'string' ? body : JSON.stringify(parsed);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > MAX_REQUEST_BYTES) {
    throw new Error(`request body is ${bytes} bytes; the Routine API accepts up to ${MAX_REQUEST_BYTES} bytes (256 KB)`);
  }
  return serialized;
}

function buildRequest({ routineId, apiKey, baseUrl, eventKey: key, body }) {
  if (!isValidRoutineId(routineId)) {
    throw new Error('routineId is required and must satisfy the routine id format');
  }
  const url = `${(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')}${RUN_PATH(routineId)}`;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  // Documented Idempotency-Key: 1-100 characters of letters, digits and `. : _ -`;
  // the same key returns the first run (HTTP 200 duplicate). The controller's
  // execution key is a sha256 hex digest (64 lowercase characters), so it always
  // satisfies that grammar. Controller-side dedupe stays authoritative for the
  // ledger; this header is what stops a replayed dispatch from starting a run.
  if (key) headers['Idempotency-Key'] = key;
  return { url, method: 'POST', headers, body: serializeBody(body) };
}

/** Run id a response reports, if any: the documented 200 body carries an earlier run. */
function observedRunId(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const candidate =
    payload.run_id || payload.id || (payload.run && (payload.run.run_id || payload.run.id)) || null;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
}

function classifyHttp(status, payload) {
  if (status === 200) {
    // Documented: 200 is the duplicate answer, so the body describes a run that
    // already existed for this Idempotency-Key (or this body). Nothing new was
    // started, and the response may not identify that run, so this is UNKNOWN.
    const priorRunId = observedRunId(payload);
    const priorStatus = payload && payload.run && typeof payload.run.status === 'string' ? payload.run.status : null;
    const clues = [];
    if (priorRunId) clues.push(`earlier run reported as ${priorRunId}`);
    if (priorStatus) clues.push(`earlier run status ${priorStatus}`);
    return {
      outcome: OUTCOMES.DUPLICATE_PRIOR_RUN,
      detail: `API reported duplicate (HTTP 200): an earlier run already exists for this Idempotency-Key or body, so nothing new was started${
        clues.length > 0 ? `; ${clues.join(', ')}` : '; the response does not identify the original run, so its identity is UNKNOWN'
      }`,
    };
  }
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
  let request;
  try {
    request = buildRequest({ routineId, apiKey, baseUrl, eventKey: key, body });
  } catch (err) {
    // Fail closed: an unusable routine id or payload never reaches the network.
    return {
      routine_id: routineId || null,
      event_key: key || null,
      credential_fingerprint: credentialFingerprint(apiKey),
      request: null,
      dry_run: dryRun,
      outcome: OUTCOMES.PAYLOAD_INVALID,
      http_status: null,
      detail: redact(err && err.message ? err.message : String(err)),
    };
  }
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
          observedRunId(payload) ||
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

const BLOCKING_OUTCOMES = Object.freeze([
  OUTCOMES.AUTH_FAILED,
  OUTCOMES.REJECTED,
  OUTCOMES.CREDENTIAL_MISSING,
  OUTCOMES.PAYLOAD_INVALID,
]);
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
  isValidRoutineId,
  redact,
  statusForOutcome,
  validateRoutineConfig,
};
