// Run with: node --test .github/scripts/run-combined-e2e.test.js
// Integration-style like run-test-upload.test.js: only global.fetch (the Memsource API
// boundary) is stubbed; PO generation is real, and the "mock sendmail" is a real,
// throwaway executable file per test (never a real MTA, never real network I/O).
//
// All os.tmpdir()-based paths this file's SUT creates are confined to an isolated root
// (via a TMPDIR override) so this suite can run concurrently with other test files -
// including run-test-upload.test.js - without their shared-tmpdir cleanup assertions
// colliding with each other's in-flight temporary workspaces.

const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT_PATH = path.join(__dirname, 'run-combined-e2e.js');
const WEB_ROOT = path.join(__dirname, '..', '..', 'web');
const DEPENDENCY_MODULE_PATHS = [
  path.join(__dirname, 'run-test-upload.js'),
  path.join(__dirname, 'verify-memsource-connectivity.js'),
  path.join(WEB_ROOT, 'i18n-scripts', 'memsource-upload-project.js'),
  path.join(WEB_ROOT, 'i18n-scripts', 'memsource-api.js'),
  path.join(WEB_ROOT, 'i18n-scripts', 'check-pending-translations.js'),
  path.join(WEB_ROOT, 'i18n-scripts', 'validate-po-output.js'),
];

const FAKE_USERNAME = 'fake-ci-username';
const FAKE_PASSWORD = 'fake-ci-password';
const RUN_ID = '424242';
const FIXED_TEST_EMAIL = 'mock-test@example.invalid';
const EXPECTED_LANGUAGES = ['ja', 'zh-cn', 'ko', 'fr', 'es'];

let tmpRoot;
let originalGlobalTmpdir;

before(() => {
  originalGlobalTmpdir = process.env.TMPDIR;
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'run-combined-e2e-tmproot-'));
  process.env.TMPDIR = tmpRoot;
});

after(() => {
  if (originalGlobalTmpdir === undefined) {
    delete process.env.TMPDIR;
  } else {
    process.env.TMPDIR = originalGlobalTmpdir;
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function freshModule() {
  for (const p of [SCRIPT_PATH, ...DEPENDENCY_MODULE_PATHS]) {
    delete require.cache[require.resolve(p)];
  }
  return require(SCRIPT_PATH);
}

function jsonResponse(status, body, statusText = `status ${status}`) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function emptyProjectListPage() {
  return jsonResponse(200, { content: [], pageNumber: 0, pageSize: 50, totalElements: 0, totalPages: 0 });
}

function loginResponse() {
  return jsonResponse(200, { token: 'fake-session-token', expires: '2099-01-01T00:00:00Z' });
}

function uploadResponsesFor(count) {
  const responses = [];
  for (let i = 0; i < count; i++) {
    responses.push({ __echoUpload: true, jobUid: `job-${i}` });
    responses.push({ __echoPoll: true, jobUid: `job-${i}` });
  }
  return responses;
}

function queueFetch(responses) {
  const calls = [];
  const queue = [...responses];
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    const next = queue.shift();
    if (!next) throw new Error(`No more stubbed fetch responses (called for ${url})`);
    return next;
  };
  return calls;
}

// Mirrors run-test-upload.test.js's own echo-based upload/poll stub, extended with an
// optional import-verification (poll) failure at a given 1-based poll index.
function queueFetchWithEcho(scripted, { failAtUploadIndex, failImportAtIndex } = {}) {
  const calls = [];
  let uploadCount = 0;
  let pollCount = 0;
  global.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    const next = scripted.shift();
    if (!next) throw new Error(`No more stubbed fetch responses (called for ${url})`);
    if (next.__beforeRespond) next.__beforeRespond();

    if (next.__echoUpload) {
      uploadCount += 1;
      if (failAtUploadIndex === uploadCount) {
        return jsonResponse(500, { message: 'synthetic induced failure for test' }, 'Internal Server Error');
      }
      const filenameMatch = /filename="([^"]+)"/.exec(options.headers['Content-Disposition']);
      const memsourceHeader = JSON.parse(options.headers.Memsource);
      return jsonResponse(201, {
        jobs: [{ uid: next.jobUid, filename: filenameMatch[1], targetLang: memsourceHeader.targetLangs[0] }],
        unsupportedFiles: [],
        warnings: [],
      });
    }

    if (next.__echoPoll) {
      pollCount += 1;
      if (failImportAtIndex === pollCount) {
        return jsonResponse(200, {
          uid: next.jobUid,
          importStatus: { status: 'ERROR', errorMessage: 'synthetic induced import failure for test' },
        });
      }
      return jsonResponse(200, { uid: next.jobUid, importStatus: { status: 'OK' } });
    }

    return next;
  };
  return calls;
}

let originalEnv;
let workDir;

function setupMockBin({ exitCode = 0 } = {}) {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-combined-e2e-spec-'));
  const mockBinDir = path.join(workDir, 'mock-bin');
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockSendmailPath = path.join(mockBinDir, 'sendmail');
  const argsFile = path.join(workDir, 'args.txt');
  const stdinFile = path.join(workDir, 'stdin.txt');
  const countFile = path.join(workDir, 'count.txt');
  const markerFile = path.join(workDir, 'result.json');

  fs.writeFileSync(
    mockSendmailPath,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `printf '%s\\n' "$@" >> "${argsFile}"`,
      `cat >> "${stdinFile}"`,
      `echo call >> "${countFile}"`,
      `exit ${exitCode}`,
      '',
    ].join('\n'),
  );
  fs.chmodSync(mockSendmailPath, 0o755);

  return { workDir, mockBinDir, mockSendmailPath, argsFile, stdinFile, countFile, markerFile };
}

function setCreds() {
  originalEnv = { ...process.env };
  process.env.MEMSOURCE_USERNAME = FAKE_USERNAME;
  process.env.MEMSOURCE_PASSWORD = FAKE_PASSWORD;
  process.env.GITHUB_RUN_ID = RUN_ID;
  delete process.env.MEMSOURCE_TOKEN;
}

afterEach(() => {
  process.env = originalEnv ? { ...originalEnv } : process.env;
  delete global.fetch;
  if (workDir) {
    fs.rmSync(workDir, { recursive: true, force: true });
    workDir = undefined;
  }
});

test('resolveMockSendmailPath: rejects missing env vars, path mismatches, symlinks, non-regular files, and locations outside the temp workspace', () => {
  const { resolveMockSendmailPath } = freshModule();
  originalEnv = { ...process.env };
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-combined-e2e-spec-'));

  const mockBinDir = path.join(workDir, 'mock-bin');
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockSendmailPath = path.join(mockBinDir, 'sendmail');
  fs.writeFileSync(mockSendmailPath, '#!/usr/bin/env bash\nexit 0\n');
  fs.chmodSync(mockSendmailPath, 0o755);

  delete process.env.MOCK_BIN_DIR;
  delete process.env.MOCK_SENDMAIL_PATH;
  assert.throws(() => resolveMockSendmailPath(), /MOCK_BIN_DIR must be set/);

  process.env.MOCK_BIN_DIR = mockBinDir;
  assert.throws(() => resolveMockSendmailPath(), /MOCK_SENDMAIL_PATH must be set/);

  process.env.MOCK_SENDMAIL_PATH = path.join(workDir, 'not-the-mock');
  assert.throws(() => resolveMockSendmailPath(), /must be exactly/);

  // A symlink at exactly the expected path must be rejected outright, even though it
  // resolves to a regular file that is itself inside the expected directory.
  const symlinkBinDir = path.join(workDir, 'symlink-bin');
  fs.mkdirSync(symlinkBinDir, { recursive: true });
  const realInsideFile = path.join(symlinkBinDir, 'real-sendmail');
  fs.writeFileSync(realInsideFile, '#!/usr/bin/env bash\nexit 0\n');
  fs.chmodSync(realInsideFile, 0o755);
  const symlinkSendmailPath = path.join(symlinkBinDir, 'sendmail');
  fs.symlinkSync(realInsideFile, symlinkSendmailPath);
  process.env.MOCK_BIN_DIR = symlinkBinDir;
  process.env.MOCK_SENDMAIL_PATH = symlinkSendmailPath;
  assert.throws(() => resolveMockSendmailPath(), /must not be a symlink/);

  // A directory at the expected path must be rejected (not a regular file).
  const dirBinDir = path.join(workDir, 'dir-bin');
  fs.mkdirSync(path.join(dirBinDir, 'sendmail'), { recursive: true });
  process.env.MOCK_BIN_DIR = dirBinDir;
  process.env.MOCK_SENDMAIL_PATH = path.join(dirBinDir, 'sendmail');
  assert.throws(() => resolveMockSendmailPath(), /must be a regular file/);

  // A location outside the temp workspace must be rejected, independent of the checks above.
  const outsideRoot = path.join(os.homedir(), `.run-combined-e2e-spec-outside-${process.pid}`);
  fs.mkdirSync(outsideRoot, { recursive: true });
  try {
    const outsideSendmail = path.join(outsideRoot, 'sendmail');
    fs.writeFileSync(outsideSendmail, '#!/usr/bin/env bash\nexit 0\n');
    fs.chmodSync(outsideSendmail, 0o755);
    process.env.MOCK_BIN_DIR = outsideRoot;
    process.env.MOCK_SENDMAIL_PATH = outsideSendmail;
    assert.throws(() => resolveMockSendmailPath(), /must be inside the temporary workspace/);
  } finally {
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }

  process.env.MOCK_BIN_DIR = mockBinDir;
  process.env.MOCK_SENDMAIL_PATH = mockSendmailPath;
  assert.equal(resolveMockSendmailPath(), mockSendmailPath);
});

test('assertExpectedLanguages: requires the exact 5 expected language codes, not merely a count of 5', () => {
  const { assertExpectedLanguages } = freshModule();

  assert.throws(
    () => assertExpectedLanguages({ languages: { ja: [], ko: [], fr: [], es: [] } }),
    /Expected uploaded languages/,
  );
  assert.throws(
    // Same count (5) as expected, but one wrong code ('de' instead of 'zh-cn').
    () => assertExpectedLanguages({ languages: { ja: [], ko: [], fr: [], es: [], de: [] } }),
    /Expected uploaded languages/,
  );
  assert.doesNotThrow(() =>
    assertExpectedLanguages({ languages: { ja: [], 'zh-cn': [], ko: [], fr: [], es: [] } }),
  );
});

test('invalid mock sendmail configuration causes zero Memsource API calls', async () => {
  setCreds();
  process.env.COMBINED_RESULT_FILE = path.join(os.tmpdir(), 'unused-result.json');
  delete process.env.MOCK_BIN_DIR;
  delete process.env.MOCK_SENDMAIL_PATH;

  const calls = queueFetch([]);
  const { main } = freshModule();
  await assert.rejects(main(), /MOCK_BIN_DIR must be set/);
  assert.equal(calls.length, 0, 'must fail before any Memsource API call');
});

test('resultMarkerPath: rejects a non-writable location before any remote mutation', async () => {
  setCreds();
  const { mockBinDir, mockSendmailPath } = setupMockBin({ exitCode: 0 });
  process.env.MOCK_BIN_DIR = mockBinDir;
  process.env.MOCK_SENDMAIL_PATH = mockSendmailPath;
  process.env.COMBINED_RESULT_FILE = path.join(workDir, 'does-not-exist', 'result.json');

  const calls = queueFetch([]);
  const { main } = freshModule();
  await assert.rejects(main(), /not writable/);
  assert.equal(calls.length, 0, 'must fail before any Memsource API call');
});

test('successful run: uploads and verifies the exact 5 languages via the test template, sends exactly one mock email with the real URL, writes the result marker, and cleans up', async () => {
  setCreds();
  const { mockBinDir, mockSendmailPath, argsFile, stdinFile, countFile, markerFile } = setupMockBin({ exitCode: 0 });
  process.env.MOCK_BIN_DIR = mockBinDir;
  process.env.MOCK_SENDMAIL_PATH = mockSendmailPath;
  process.env.COMBINED_RESULT_FILE = markerFile;

  const beforeTmp = fs.readdirSync(tmpRoot).filter((f) => f.startsWith('memsource-test-upload-'));

  const calls = queueFetchWithEcho([
    loginResponse(),
    emptyProjectListPage(),
    jsonResponse(201, { uid: 'proj-combined', name: `[CI TEST UPLOAD] gh-actions-localization-poc run ${RUN_ID}` }),
    ...uploadResponsesFor(5),
  ]);

  const { main } = freshModule();
  await main();

  const applyTemplateCalls = calls.filter((c) => c.url.includes('/v2/projects/applyTemplate/'));
  assert.equal(applyTemplateCalls.length, 1, 'expected exactly one project creation');
  assert.ok(
    applyTemplateCalls[0].url.endsWith('/applyTemplate/OautKu5Jcyq0hOLcWUQDU7'),
    'expected the dedicated test template, never production',
  );

  const uploadCalls = calls.filter((c) => /\/jobs$/.test(c.url) && c.options.method === 'POST');
  assert.equal(uploadCalls.length, 5, 'expected exactly 5 uploads');

  const pollCalls = calls.filter((c) => /\/jobs\/job-\d+$/.test(c.url) && c.options.method === 'GET');
  assert.equal(pollCalls.length, 5, 'expected exactly 5 import-verification requests');

  const targetLangs = uploadCalls.map((c) => JSON.parse(c.options.headers.Memsource).targetLangs[0]).sort();
  // zh-cn's Memsource API target-lang representation is 'zh_cn' (apiLangFor mapping).
  assert.deepEqual(targetLangs, ['es', 'fr', 'ja', 'ko', 'zh_cn']);

  const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  assert.equal(marker.uid, 'proj-combined');
  assert.equal(marker.url, 'https://cloud.memsource.com/web/project2/show/proj-combined');

  const callCount = fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length;
  assert.equal(callCount, 1, 'expected exactly 1 mock sendmail invocation');

  const args = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.deepEqual(args, ['-f', FIXED_TEST_EMAIL, FIXED_TEST_EMAIL]);

  const stdin = fs.readFileSync(stdinFile, 'utf8');
  const header = stdin.split('\n\n')[0];
  assert.match(header, /^From: mock-test@example\.invalid$/m);
  assert.match(header, /^To: mock-test@example\.invalid$/m);
  assert.match(
    header,
    /^Subject: \[TEST - CI COMBINED E2E\] Synthetic test-upload validation \(not a --live run\)$/m,
  );
  assert.doesNotMatch(header, /^(cc|bcc):/im);

  assert.ok(stdin.includes(marker.url), 'expected the real project URL to appear in the email body');
  const langLine = /Languages uploaded: (.+)/.exec(stdin);
  assert.ok(langLine);
  // Exact token comparison (sorted), not a substring/count check.
  assert.deepEqual(langLine[1].trim().split(' ').sort(), [...EXPECTED_LANGUAGES].sort());

  const afterTmp = fs.readdirSync(tmpRoot).filter((f) => f.startsWith('memsource-test-upload-'));
  assert.deepEqual(afterTmp, beforeTmp, 'temporary upload workspace must be removed after a successful run');
});

test('duplicate protection: no mock email is ever attempted and no result marker is written', async () => {
  setCreds();
  const { mockBinDir, mockSendmailPath, countFile, markerFile } = setupMockBin({ exitCode: 0 });
  process.env.MOCK_BIN_DIR = mockBinDir;
  process.env.MOCK_SENDMAIL_PATH = mockSendmailPath;
  process.env.COMBINED_RESULT_FILE = markerFile;

  const existingName = `[CI TEST UPLOAD] gh-actions-localization-poc run ${RUN_ID}`;
  queueFetch([
    loginResponse(),
    jsonResponse(200, {
      content: [{ uid: 'already-there', name: existingName }],
      pageNumber: 0,
      pageSize: 50,
      totalElements: 1,
      totalPages: 1,
    }),
  ]);

  const { main } = freshModule();
  await assert.rejects(main(), /already exists/);

  assert.equal(fs.existsSync(markerFile), false);
  assert.equal(fs.existsSync(countFile), false, 'mock sendmail must never be invoked');
});

test('partial upload failure: no mock email is ever attempted and no result marker is written', async () => {
  setCreds();
  const { mockBinDir, mockSendmailPath, countFile, markerFile } = setupMockBin({ exitCode: 0 });
  process.env.MOCK_BIN_DIR = mockBinDir;
  process.env.MOCK_SENDMAIL_PATH = mockSendmailPath;
  process.env.COMBINED_RESULT_FILE = markerFile;

  queueFetchWithEcho(
    [
      loginResponse(),
      emptyProjectListPage(),
      jsonResponse(201, { uid: 'proj-partial', name: `[CI TEST UPLOAD] gh-actions-localization-poc run ${RUN_ID}` }),
      ...uploadResponsesFor(5),
    ],
    { failAtUploadIndex: 3 },
  );

  const { main } = freshModule();
  await assert.rejects(main(), /Synthetic test upload failed/);

  assert.equal(fs.existsSync(markerFile), false);
  assert.equal(fs.existsSync(countFile), false, 'mock sendmail must never be invoked');
});

test('import-verification failure: no mock email is ever attempted and no result marker is written', async () => {
  setCreds();
  const { mockBinDir, mockSendmailPath, countFile, markerFile } = setupMockBin({ exitCode: 0 });
  process.env.MOCK_BIN_DIR = mockBinDir;
  process.env.MOCK_SENDMAIL_PATH = mockSendmailPath;
  process.env.COMBINED_RESULT_FILE = markerFile;

  queueFetchWithEcho(
    [
      loginResponse(),
      emptyProjectListPage(),
      jsonResponse(201, {
        uid: 'proj-importfail',
        name: `[CI TEST UPLOAD] gh-actions-localization-poc run ${RUN_ID}`,
      }),
      ...uploadResponsesFor(5),
    ],
    { failImportAtIndex: 3 },
  );

  const { main } = freshModule();
  await assert.rejects(main(), /Synthetic test upload failed/);

  assert.equal(fs.existsSync(markerFile), false);
  assert.equal(fs.existsSync(countFile), false, 'mock sendmail must never be invoked');
});

test('resultMarkerPath: rejects an existing directory destination before any Memsource API call', async () => {
  setCreds();
  const { mockBinDir, mockSendmailPath } = setupMockBin({ exitCode: 0 });
  process.env.MOCK_BIN_DIR = mockBinDir;
  process.env.MOCK_SENDMAIL_PATH = mockSendmailPath;
  // A pre-existing directory at the exact destination must be rejected outright, before any
  // Memsource call - not merely allowed through on the strength of its parent being writable.
  const markerAsDir = path.join(workDir, 'result-as-dir');
  fs.mkdirSync(markerAsDir);
  process.env.COMBINED_RESULT_FILE = markerAsDir;

  const calls = queueFetch([]);
  const { main } = freshModule();
  await assert.rejects(main(), /already exists and will not be overwritten/);
  assert.equal(calls.length, 0, 'must fail before any Memsource API call');
});

test('resultMarkerPath: an existing regular file at the destination is never overwritten, and causes zero Memsource API calls', async () => {
  setCreds();
  const { mockBinDir, mockSendmailPath } = setupMockBin({ exitCode: 0 });
  process.env.MOCK_BIN_DIR = mockBinDir;
  process.env.MOCK_SENDMAIL_PATH = mockSendmailPath;

  const markerPath = path.join(workDir, 'pre-existing-result.json');
  const originalContent = JSON.stringify({ uid: 'do-not-touch', url: 'https://example.invalid/do-not-touch' });
  fs.writeFileSync(markerPath, originalContent);
  process.env.COMBINED_RESULT_FILE = markerPath;

  const calls = queueFetch([]);
  const { main } = freshModule();
  await assert.rejects(main(), /already exists and will not be overwritten/);
  assert.equal(calls.length, 0, 'must fail before any Memsource API call');
  assert.equal(
    fs.readFileSync(markerPath, 'utf8'),
    originalContent,
    'an existing file at the destination must retain its original contents',
  );
});

test('result marker write failure after a successful upload: recovery guidance includes the real project URL, and no email is attempted', async () => {
  setCreds();
  const { mockBinDir, mockSendmailPath, countFile, markerFile } = setupMockBin({ exitCode: 0 });
  process.env.MOCK_BIN_DIR = mockBinDir;
  process.env.MOCK_SENDMAIL_PATH = mockSendmailPath;
  process.env.COMBINED_RESULT_FILE = markerFile;

  // The marker destination passes preflight validation (its directory is writable when
  // resultMarkerPath() runs, before any Memsource call), but the directory is made
  // read-only here - deterministically, as a side effect of the project-creation response -
  // so the real post-upload write genuinely fails only after the upload already succeeded,
  // not something preflight validation could have caught.
  const markerDir = path.dirname(markerFile);
  const calls = queueFetchWithEcho([
    loginResponse(),
    emptyProjectListPage(),
    {
      __beforeRespond: () => fs.chmodSync(markerDir, 0o500),
      ...jsonResponse(201, { uid: 'proj-markerfail', name: `[CI TEST UPLOAD] gh-actions-localization-poc run ${RUN_ID}` }),
    },
    ...uploadResponsesFor(5),
  ]);

  try {
    const { main } = freshModule();
    const err = await main().catch((e) => e);
    assert.ok(err instanceof Error);
    assert.match(err.message, /Post-upload verification\/recording failed after a successful synthetic upload/);
    assert.match(err.message, /https:\/\/cloud\.memsource\.com\/web\/project2\/show\/proj-markerfail/);
    assert.match(err.message, /not deleted/);
    assert.match(err.message, /not retried/);

    const applyTemplateCalls = calls.filter((c) => c.url.includes('/v2/projects/applyTemplate/'));
    assert.equal(applyTemplateCalls.length, 1, 'the successful upload must not be retried');
    assert.equal(fs.existsSync(countFile), false, 'mock sendmail must never be invoked');
  } finally {
    fs.chmodSync(markerDir, 0o755);
  }
});

test('mock submission failure after a successful upload: the result marker is still written, the real project URL is reported, and nothing is retried', async () => {
  setCreds();
  const { mockBinDir, mockSendmailPath, countFile, markerFile } = setupMockBin({ exitCode: 1 });
  process.env.MOCK_BIN_DIR = mockBinDir;
  process.env.MOCK_SENDMAIL_PATH = mockSendmailPath;
  process.env.COMBINED_RESULT_FILE = markerFile;

  const calls = queueFetchWithEcho([
    loginResponse(),
    emptyProjectListPage(),
    jsonResponse(201, { uid: 'proj-emailfail', name: `[CI TEST UPLOAD] gh-actions-localization-poc run ${RUN_ID}` }),
    ...uploadResponsesFor(5),
  ]);

  const { main } = freshModule();
  const err = await main().catch((e) => e);
  assert.ok(err instanceof Error);
  assert.match(err.message, /Mock email submission failed after a successful synthetic upload/);
  assert.match(err.message, /https:\/\/cloud\.memsource\.com\/web\/project2\/show\/proj-emailfail/);
  assert.match(err.message, /not deleted/);
  assert.match(err.message, /not retried/);

  const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  assert.equal(marker.uid, 'proj-emailfail');

  const applyTemplateCalls = calls.filter((c) => c.url.includes('/v2/projects/applyTemplate/'));
  assert.equal(applyTemplateCalls.length, 1, 'the successful upload must not be retried');
  const uploadCalls = calls.filter((c) => /\/jobs$/.test(c.url) && c.options.method === 'POST');
  assert.equal(uploadCalls.length, 5, 'the successful uploads must not be retried');

  const callCount = fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length;
  assert.equal(callCount, 1, 'expected exactly 1 mock sendmail attempt (no retry of the failed send)');
});

test('mock sendmail subprocess does not inherit Memsource credentials', async () => {
  setCreds();
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-combined-e2e-spec-'));
  const mockBinDir = path.join(workDir, 'mock-bin');
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockSendmailPath = path.join(mockBinDir, 'sendmail');
  const envFile = path.join(workDir, 'env.json');
  const markerFile = path.join(workDir, 'result.json');

  fs.writeFileSync(
    mockSendmailPath,
    ['#!/usr/bin/env node', `require('fs').writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env));`, ''].join(
      '\n',
    ),
  );
  fs.chmodSync(mockSendmailPath, 0o755);

  process.env.MOCK_BIN_DIR = mockBinDir;
  process.env.MOCK_SENDMAIL_PATH = mockSendmailPath;
  process.env.COMBINED_RESULT_FILE = markerFile;

  queueFetchWithEcho([
    loginResponse(),
    emptyProjectListPage(),
    jsonResponse(201, { uid: 'proj-envcheck', name: `[CI TEST UPLOAD] gh-actions-localization-poc run ${RUN_ID}` }),
    ...uploadResponsesFor(5),
  ]);

  const { main } = freshModule();
  await main();

  const capturedEnv = JSON.parse(fs.readFileSync(envFile, 'utf8'));
  assert.equal(capturedEnv.MEMSOURCE_USERNAME, undefined);
  assert.equal(capturedEnv.MEMSOURCE_PASSWORD, undefined);
  assert.equal(capturedEnv.MEMSOURCE_TOKEN, undefined);
});
