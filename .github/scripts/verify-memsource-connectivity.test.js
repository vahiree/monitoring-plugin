// Run with: node --test .github/scripts/verify-memsource-connectivity.test.js
// Uses only Node's built-in test runner/assert - no new dependency for a CI-only script.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const SCRIPT_PATH = path.join(__dirname, 'verify-memsource-connectivity.js');
const MEMSOURCE_API_PATH = path.join(
  __dirname, '..', '..', 'web', 'i18n-scripts', 'memsource-api',
);

const FAKE_USERNAME = 'fake-ci-username';
const FAKE_PASSWORD = 'fake-ci-password';
const FAKE_TOKEN_VALUE = 'fake-ci-token-should-never-be-logged';

function freshModule() {
  delete require.cache[require.resolve(SCRIPT_PATH)];
  delete require.cache[require.resolve(MEMSOURCE_API_PATH)];
  return require(SCRIPT_PATH);
}

function captureConsole() {
  const logs = [];
  const errors = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  return {
    logs,
    errors,
    restore: () => {
      console.log = origLog;
      console.error = origErr;
    },
  };
}

function assertNoSecretLeak(cap) {
  const combined = JSON.stringify(cap.logs) + JSON.stringify(cap.errors);
  assert.ok(!combined.includes(FAKE_USERNAME), 'username leaked into output');
  assert.ok(!combined.includes(FAKE_PASSWORD), 'password leaked into output');
  assert.ok(!combined.includes(FAKE_TOKEN_VALUE), 'token leaked into output');
}

function mockLoginOk() {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({ token: FAKE_TOKEN_VALUE, expires: '2099-01-01T00:00:00Z' }),
    text: async () => '{}',
  };
}

afterEach(() => {
  delete process.env.MEMSOURCE_USERNAME;
  delete process.env.MEMSOURCE_PASSWORD;
  delete process.env.MEMSOURCE_TOKEN;
  delete global.fetch;
});

test('successful authentication and lookup', async () => {
  process.env.MEMSOURCE_USERNAME = FAKE_USERNAME;
  process.env.MEMSOURCE_PASSWORD = FAKE_PASSWORD;
  let call = 0;
  global.fetch = async () => {
    call += 1;
    if (call === 1) return mockLoginOk();
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ content: [], pageNumber: 0, pageSize: 50, totalElements: 0, totalPages: 0 }),
      text: async () => '{}',
    };
  };
  const { main } = freshModule();
  const cap = captureConsole();
  await main();
  cap.restore();
  assert.deepEqual(cap.logs, [
    'Memsource authentication succeeded.',
    'Read-only project lookup succeeded (no matching project, as expected).',
  ]);
  assertNoSecretLeak(cap);
});

test('missing credentials fails before any network call', async () => {
  const { main } = freshModule();
  const cap = captureConsole();
  await assert.rejects(main(), {
    message: 'Missing required credential(s): MEMSOURCE_USERNAME, MEMSOURCE_PASSWORD.',
  });
  cap.restore();
  assertNoSecretLeak(cap);
});

test('preconfigured MEMSOURCE_TOKEN is rejected', async () => {
  process.env.MEMSOURCE_USERNAME = FAKE_USERNAME;
  process.env.MEMSOURCE_PASSWORD = FAKE_PASSWORD;
  process.env.MEMSOURCE_TOKEN = FAKE_TOKEN_VALUE;
  let fetchCalled = false;
  global.fetch = async () => {
    fetchCalled = true;
    return mockLoginOk();
  };
  const { main } = freshModule();
  const cap = captureConsole();
  await assert.rejects(main(), {
    message:
      'MEMSOURCE_TOKEN must not be set: this check verifies MEMSOURCE_USERNAME/MEMSOURCE_PASSWORD authentication.',
  });
  cap.restore();
  assert.equal(fetchCalled, false, 'login() must not be called when MEMSOURCE_TOKEN is set');
  assertNoSecretLeak(cap);
});

test('authentication failure surfaces only a controlled status message', async () => {
  process.env.MEMSOURCE_USERNAME = FAKE_USERNAME;
  process.env.MEMSOURCE_PASSWORD = FAKE_PASSWORD;
  global.fetch = async () => ({
    ok: false,
    status: 401,
    statusText: 'Unauthorized',
    json: async () => ({ errorCode: 'UNAUTHORIZED' }),
    text: async () => JSON.stringify({ errorCode: 'UNAUTHORIZED' }),
  });
  const { main } = freshModule();
  const cap = captureConsole();
  await assert.rejects(main(), { message: 'Memsource authentication failed (HTTP 401).' });
  cap.restore();
  assertNoSecretLeak(cap);
});

test('lookup failure surfaces only a controlled status message', async () => {
  process.env.MEMSOURCE_USERNAME = FAKE_USERNAME;
  process.env.MEMSOURCE_PASSWORD = FAKE_PASSWORD;
  let call = 0;
  global.fetch = async () => {
    call += 1;
    if (call === 1) return mockLoginOk();
    return {
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: async () => ({ message: 'boom' }),
      text: async () => JSON.stringify({ message: 'boom' }),
    };
  };
  const { main } = freshModule();
  const cap = captureConsole();
  await assert.rejects(main(), { message: 'Memsource project lookup failed (HTTP 500).' });
  cap.restore();
  assert.deepEqual(cap.logs, ['Memsource authentication succeeded.']);
  assertNoSecretLeak(cap);
});
