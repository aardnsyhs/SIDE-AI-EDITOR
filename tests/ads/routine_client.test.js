'use strict';

const assert = require('assert/strict');
const { test } = require('./harness');
const {
  OUTCOMES,
  buildRequest,
  classifyHttp,
  credentialFingerprint,
  invokeRoutine,
  isValidRoutineId,
  redact,
  statusForOutcome,
  validateRoutineConfig,
} = require('../../ads/controller/routine_client');
const { MAX_REQUEST_BYTES } = require('../../ads/controller/routine_payload');
const { sha256 } = require('../../ads/controller/ledger');
const { PLACEHOLDER_KEY } = require('./helpers');

const KEY = PLACEHOLDER_KEY;

// A minimal valid v1 payload, and the documented request body that carries it:
// {"input":"<JSON string>"} (https://code.ml.ai/docs/reference/api/run-routine).
// The payload's own contract is tested in tests/ads/payload.test.js.
const PAYLOAD = Object.freeze({
  schema_version: 1,
  kind: 'ads.remediation_request',
  work_block: { block_id: 'blk' },
  pull_request: { number: 3 },
  review: { reviewed_sha: 'a'.repeat(40), verdict: 'NOT_READY' },
});
const BODY = Object.freeze({ input: JSON.stringify(PAYLOAD) });

function invoke(options) {
  return invokeRoutine({ body: BODY, ...options });
}

function jsonResponse(status, payload, headers = {}) {
  return {
    status,
    headers: { get: (name) => headers[name.toLowerCase()] || null },
    text: async () => (payload === undefined ? '' : JSON.stringify(payload)),
  };
}

test('routine: request targets the documented run endpoint only', () => {
  const request = buildRequest({ routineId: 'abc-123', apiKey: KEY, eventKey: 'k1', body: BODY });
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://code.ml.ai/api/routines/abc-123/run');
  assert.equal(request.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(request.headers['Idempotency-Key'], 'k1');
  assert.deepEqual(JSON.parse(request.body), BODY, 'the documented body is sent verbatim');
  assert.deepEqual(Object.keys(request.headers).sort(), ['Accept', 'Content-Type', 'Idempotency-Key', 'Authorization'].sort());
});

test('routine: the body is exactly {"input":"<JSON string>"} as documented', () => {
  const request = buildRequest({ routineId: 'abc-123', apiKey: KEY, eventKey: 'k1', body: BODY });
  const sent = JSON.parse(request.body);
  assert.deepEqual(Object.keys(sent), ['input'], 'the outer body has one documented field');
  assert.equal(typeof sent.input, 'string', '"input" is the event data string');
  assert.deepEqual(JSON.parse(sent.input), PAYLOAD, '"input" parses back to the complete v1 payload');
  assert.equal(request.body, JSON.stringify(BODY), 'no extra top-level fields are invented');
});

test('routine: a payload sent at the top level is refused', () => {
  // Regression for the pilot blocker: the v1 object used to be the body itself.
  assert.throws(
    () => buildRequest({ routineId: 'abc-123', apiKey: KEY, body: PAYLOAD }),
    /v1 payload goes inside "input"/,
  );
  assert.throws(() => buildRequest({ routineId: 'abc-123', apiKey: KEY, body: { ...BODY, extra: 1 } }), /exactly/);
  assert.throws(() => buildRequest({ routineId: 'abc-123', apiKey: KEY, body: [BODY] }), /JSON object/);
  assert.throws(() => buildRequest({ routineId: 'abc-123', apiKey: KEY, body: { input: '' } }), /exactly/);
  assert.throws(() => buildRequest({ routineId: 'abc-123', apiKey: KEY, body: { input: 42 } }), /exactly/);
});

test('routine: an empty payload is refused instead of dispatching {}', () => {
  assert.throws(() => buildRequest({ routineId: 'abc-123', apiKey: KEY }), /request body is required/);
  assert.throws(() => buildRequest({ routineId: 'abc-123', apiKey: KEY, body: null }), /request body is required/);
  assert.throws(() => buildRequest({ routineId: 'abc-123', apiKey: KEY, body: {} }), /exactly \{"input"/);
  assert.throws(() => buildRequest({ routineId: 'abc-123', apiKey: KEY, body: '{}' }), /exactly \{"input"/);
  assert.throws(() => buildRequest({ routineId: 'abc-123', apiKey: KEY, body: 'not json' }), /must be JSON/);
  assert.throws(() => buildRequest({ routineId: '  ', apiKey: KEY, body: BODY }), /routine id format/);
});

test('routine: a body above 256 KB is refused before the network', async () => {
  const overhead = Buffer.byteLength(JSON.stringify({ input: '' }), 'utf8');
  const exact = { input: 'x'.repeat(MAX_REQUEST_BYTES - overhead) };
  assert.equal(Buffer.byteLength(JSON.stringify(exact), 'utf8'), MAX_REQUEST_BYTES);
  assert.equal(
    buildRequest({ routineId: 'r1', apiKey: KEY, body: exact }).body,
    JSON.stringify(exact),
    'a body exactly at the documented limit is accepted',
  );

  const oversized = { input: 'x'.repeat(MAX_REQUEST_BYTES - overhead + 1) };
  assert.throws(() => buildRequest({ routineId: 'r1', apiKey: KEY, body: oversized }), /256 KB/);

  let called = false;
  const result = await invokeRoutine({
    routineId: 'r1',
    apiKey: KEY,
    body: oversized,
    fetchImpl: async () => {
      called = true;
      return jsonResponse(202, {});
    },
  });
  assert.equal(called, false, 'an oversized body must never reach the API');
  assert.equal(result.outcome, OUTCOMES.PAYLOAD_INVALID);
  assert.equal(statusForOutcome(result.outcome), 'FAILED');
});

test('routine: an unusable payload fails closed without a network call', async () => {
  let called = false;
  const result = await invokeRoutine({
    routineId: 'r1',
    apiKey: KEY,
    body: {},
    fetchImpl: async () => {
      called = true;
      return jsonResponse(202, {});
    },
  });
  assert.equal(called, false, 'no dispatch may happen for an empty payload');
  assert.equal(result.outcome, OUTCOMES.PAYLOAD_INVALID);
  assert.equal(statusForOutcome(result.outcome), 'FAILED');
});

test('routine: the Idempotency-Key is sent and fits the documented grammar', () => {
  // The controller's execution key is a sha256 hex digest, like this one.
  const executionKey = sha256('pr-1:reviewed-sha:NOT_READY');
  const request = buildRequest({ routineId: 'r1', apiKey: KEY, eventKey: executionKey, body: BODY });
  assert.equal(request.headers['Idempotency-Key'], executionKey, 'the key is sent, unchanged');
  assert.match(executionKey, /^[A-Za-z0-9._:-]{1,100}$/, 'documented: letters, digits and . : _ - up to 100 characters');

  const withoutKey = buildRequest({ routineId: 'r1', apiKey: KEY, body: BODY });
  assert.equal(Object.prototype.hasOwnProperty.call(withoutKey.headers, 'Idempotency-Key'), false);
});

test('routine: configuration validation is controlled and side-effect free', () => {
  assert.deepEqual(validateRoutineConfig({ routine_id: 'routine-abc_1.x' }), { ok: true });
  assert.equal(validateRoutineConfig({}).code, 'ROUTINE_ID_MISSING');
  assert.equal(validateRoutineConfig({ routine_id: '   ' }).code, 'ROUTINE_ID_MISSING');
  assert.equal(validateRoutineConfig({ routine_id: 'bad id' }).code, 'ROUTINE_ID_INVALID');
  assert.equal(validateRoutineConfig({ routine_id: '-dash' }).code, 'ROUTINE_ID_INVALID');
  assert.equal(validateRoutineConfig({ routine_id: 'a'.repeat(129) }).code, 'ROUTINE_ID_INVALID');
  assert.equal(isValidRoutineId('a/b'), true, 'slashes stay allowed and are percent-encoded');
});

test('routine: routine id is URL-encoded and base URL trailing slash is tolerated', () => {
  const request = buildRequest({ routineId: 'a/b', apiKey: KEY, baseUrl: 'https://code.ml.ai/', body: BODY });
  assert.equal(request.url, 'https://code.ml.ai/api/routines/a%2Fb/run');
  assert.throws(() => buildRequest({ routineId: '', apiKey: KEY, body: BODY }));
});

test('routine: a dry run never calls the network', async () => {
  let called = false;
  const result = await invoke({
    routineId: 'r1',
    apiKey: KEY,
    dryRun: true,
    fetchImpl: async () => {
      called = true;
      return jsonResponse(202, {});
    },
  });
  assert.equal(called, false);
  assert.equal(result.outcome, OUTCOMES.ACCEPTED_UNKNOWN);
  assert.equal(result.http_status, null);
  assert.equal(result.dry_run, true);
});

test('routine: a missing credential is reported, not guessed around', async () => {
  let called = false;
  const result = await invoke({
    routineId: 'r1',
    apiKey: '',
    fetchImpl: async () => {
      called = true;
      return jsonResponse(202, {});
    },
  });
  assert.equal(called, false);
  assert.equal(result.outcome, OUTCOMES.CREDENTIAL_MISSING);
  assert.equal(statusForOutcome(result.outcome), 'FAILED');
});

test('routine: HTTP 200 is a duplicate of an earlier run, never a new dispatch', async () => {
  const result = await invoke({
    routineId: 'r1',
    apiKey: KEY,
    fetchImpl: async () => jsonResponse(200, { run_id: 'run-77' }),
  });
  assert.equal(result.http_status, 200);
  assert.equal(result.outcome, OUTCOMES.DUPLICATE_PRIOR_RUN, 'HTTP 200 is not a fresh acceptance');
  assert.equal(statusForOutcome(result.outcome), 'UNKNOWN', 'the earlier run is not this run, so no success claim');
  assert.equal(result.response.request_id, 'run-77', 'the earlier run id is surfaced as evidence');
  assert.match(result.detail, /duplicate/i);
  assert.match(result.detail, /earlier run/);

  const anonymous = await invoke({
    routineId: 'r1',
    apiKey: KEY,
    fetchImpl: async () => jsonResponse(200, { accepted: true }),
  });
  assert.equal(anonymous.outcome, OUTCOMES.DUPLICATE_PRIOR_RUN);
  assert.equal(anonymous.response.request_id, null);
  assert.match(anonymous.detail, /UNKNOWN/, 'an unidentified original run stays explicitly unknown');
});

test('routine: credential and token-shaped body content are redacted from evidence', async () => {
  const tokenShaped = ['mlai', 'sk', 'leak1234567890'].join('_');
  const result = await invoke({
    routineId: 'r1',
    apiKey: KEY,
    fetchImpl: async () => jsonResponse(202, { echo: `Authorization: Bearer ${KEY} token=${tokenShaped}` }),
  });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(KEY), false, 'api key must never appear in evidence');
  assert.equal(serialized.includes(tokenShaped), false, 'token-shaped values must be redacted');
  assert.match(result.response.body, /REDACTED/);
  assert.equal(redact(`Bearer ${KEY}`).includes(KEY), false);
});

test('routine: credential fingerprint proves which key was used without revealing it', () => {
  const fingerprint = credentialFingerprint(KEY);
  assert.match(fingerprint, /^sha256:[0-9a-f]{12}$/);
  assert.equal(fingerprint.includes(KEY), false);
  assert.equal(credentialFingerprint(KEY), credentialFingerprint(KEY));
  assert.notEqual(credentialFingerprint(KEY), credentialFingerprint(`${KEY}x`));
  assert.equal(credentialFingerprint(''), null);
});

test('routine: HTTP statuses map to explicit outcomes', async () => {
  const cases = [
    [401, OUTCOMES.AUTH_FAILED],
    [403, OUTCOMES.AUTH_FAILED],
    [409, OUTCOMES.REJECTED],
    [422, OUTCOMES.REJECTED],
    [404, OUTCOMES.REJECTED],
    [429, OUTCOMES.REJECTED],
    [500, OUTCOMES.UNAVAILABLE],
    [503, OUTCOMES.UNAVAILABLE],
    [201, OUTCOMES.ACCEPTED_UNKNOWN],
    [202, OUTCOMES.ACCEPTED_UNKNOWN],
  ];
  for (const [status, expected] of cases) {
    const result = await invoke({
      routineId: 'r1',
      apiKey: KEY,
      fetchImpl: async () => jsonResponse(status, { message: 'x' }),
    });
    assert.equal(result.outcome, expected, `HTTP ${status}`);
  }
  // 200 is the documented duplicate answer, not an acceptance.
  assert.equal(classifyHttp(200, { run: { status: 'completed' } }).outcome, OUTCOMES.DUPLICATE_PRIOR_RUN);
  // A started run whose body reports completion is the one completion signal left.
  assert.equal(classifyHttp(202, { run: { status: 'completed' } }).outcome, OUTCOMES.COMPLETED_WITH_STATUS);
});

test('routine: transport errors and timeouts are UNKNOWN, not failures of the request contract', async () => {
  const unavailable = await invoke({
    routineId: 'r1',
    apiKey: KEY,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(unavailable.outcome, OUTCOMES.UNAVAILABLE);
  assert.equal(statusForOutcome(unavailable.outcome), 'UNKNOWN');
  assert.match(unavailable.detail, /ECONNREFUSED/);

  const abort = new Error('aborted');
  abort.name = 'AbortError';
  const timeout = await invoke({
    routineId: 'r1',
    apiKey: KEY,
    fetchImpl: async () => {
      throw abort;
    },
  });
  assert.equal(timeout.outcome, OUTCOMES.TIMEOUT);
  assert.equal(statusForOutcome(timeout.outcome), 'UNKNOWN');
});

test('routine: non-JSON responses do not break evidence capture', async () => {
  const result = await invoke({
    routineId: 'r1',
    apiKey: KEY,
    fetchImpl: async () => ({ status: 202, headers: { get: () => null }, text: async () => '<html>ok</html>' }),
  });
  assert.equal(result.outcome, OUTCOMES.ACCEPTED_UNKNOWN);
  assert.match(result.response.body, /html/);
});

test('routine: every outcome maps to a ledger-allowed execution status', () => {
  const { TERMINAL_EXECUTION_STATUSES } = require('../../ads/controller/ledger');
  for (const outcome of Object.values(OUTCOMES)) {
    const status = statusForOutcome(outcome);
    assert.equal(TERMINAL_EXECUTION_STATUSES.includes(status), true, `${outcome} -> ${status}`);
    assert.notEqual(status, 'SUCCESS', 'no outcome may claim SUCCESS');
  }
});
