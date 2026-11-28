'use strict';

const assert = require('assert/strict');
const { test } = require('./harness');
const {
  OUTCOMES,
  buildRequest,
  classifyHttp,
  credentialFingerprint,
  invokeRoutine,
  redact,
  statusForOutcome,
} = require('../../ads/controller/routine_client');
const { PLACEHOLDER_KEY } = require('./helpers');

const KEY = PLACEHOLDER_KEY;

function jsonResponse(status, payload, headers = {}) {
  return {
    status,
    headers: { get: (name) => headers[name.toLowerCase()] || null },
    text: async () => (payload === undefined ? '' : JSON.stringify(payload)),
  };
}

test('routine: request targets the documented run endpoint only', () => {
  const request = buildRequest({ routineId: 'abc-123', apiKey: KEY, eventKey: 'k1' });
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://code.ml.ai/api/routines/abc-123/run');
  assert.equal(request.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(request.headers['Idempotency-Key'], 'k1');
  assert.equal(request.body, '{}', 'no undocumented request fields are invented');
});

test('routine: routine id is URL-encoded and base URL trailing slash is tolerated', () => {
  const request = buildRequest({ routineId: 'a/b', apiKey: KEY, baseUrl: 'https://code.ml.ai/' });
  assert.equal(request.url, 'https://code.ml.ai/api/routines/a%2Fb/run');
  assert.throws(() => buildRequest({ routineId: '', apiKey: KEY }));
});

test('routine: a dry run never calls the network', async () => {
  let called = false;
  const result = await invokeRoutine({
    routineId: 'r1',
    apiKey: KEY,
    dryRun: true,
    fetchImpl: async () => {
      called = true;
      return jsonResponse(200, {});
    },
  });
  assert.equal(called, false);
  assert.equal(result.outcome, OUTCOMES.ACCEPTED_UNKNOWN);
  assert.equal(result.http_status, null);
  assert.equal(result.dry_run, true);
});

test('routine: a missing credential is reported, not guessed around', async () => {
  let called = false;
  const result = await invokeRoutine({
    routineId: 'r1',
    apiKey: '',
    fetchImpl: async () => {
      called = true;
      return jsonResponse(200, {});
    },
  });
  assert.equal(called, false);
  assert.equal(result.outcome, OUTCOMES.CREDENTIAL_MISSING);
  assert.equal(statusForOutcome(result.outcome), 'FAILED');
});

test('routine: HTTP 200 is UNKNOWN, never SUCCESS', async () => {
  const result = await invokeRoutine({
    routineId: 'r1',
    apiKey: KEY,
    fetchImpl: async () => jsonResponse(200, { accepted: true, run_id: 'run-77' }),
  });
  assert.equal(result.http_status, 200);
  assert.equal(result.outcome, OUTCOMES.ACCEPTED_UNKNOWN);
  assert.equal(statusForOutcome(result.outcome), 'UNKNOWN');
  assert.equal(result.response.request_id, 'run-77');
  assert.match(result.detail, /undetermined/);
});

test('routine: credential and token-shaped body content are redacted from evidence', async () => {
  const tokenShaped = ['mlai', 'sk', 'leak1234567890'].join('_');
  const result = await invokeRoutine({
    routineId: 'r1',
    apiKey: KEY,
    fetchImpl: async () => jsonResponse(200, { echo: `Authorization: Bearer ${KEY} token=${tokenShaped}` }),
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
  ];
  for (const [status, expected] of cases) {
    const result = await invokeRoutine({
      routineId: 'r1',
      apiKey: KEY,
      fetchImpl: async () => jsonResponse(status, { message: 'x' }),
    });
    assert.equal(result.outcome, expected, `HTTP ${status}`);
  }
  assert.equal(classifyHttp(200, { run: { status: 'completed' } }).outcome, OUTCOMES.COMPLETED_WITH_STATUS);
});

test('routine: transport errors and timeouts are UNKNOWN, not failures of the request contract', async () => {
  const unavailable = await invokeRoutine({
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
  const timeout = await invokeRoutine({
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
  const result = await invokeRoutine({
    routineId: 'r1',
    apiKey: KEY,
    fetchImpl: async () => ({ status: 200, headers: { get: () => null }, text: async () => '<html>ok</html>' }),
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
