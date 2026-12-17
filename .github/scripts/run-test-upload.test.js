// Run with: node --test .github/scripts/run-test-upload.test.js
// Uses only Node's built-in test runner/assert - no new dependency for a CI-only script.
// Integration-style: real synthetic PO generation (export-pos.sh/i18n-to-po.js are not
// mocked), only global.fetch (the Memsource API boundary) is stubbed.
//
// All os.tmpdir()-based paths this file's SUT creates are confined to an isolated root
// (via a TMPDIR override) so this suite can run concurrently with other test files -
// including run-combined-e2e.test.js - without their shared-tmpdir cleanup assertions
// colliding with each other's in-flight temporary workspaces.

const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT_PATH = path.join(__dirname, 'run-test-upload.js');
const WEB_ROOT = path.join(__dirname, '..', '..', 'web');
const DEPENDENCY_MODULE_PATHS = [
  path.join(__dirname, 'verify-memsource-connectivity.js'),
  path.join(WEB_ROOT, 'i18n-scripts', 'memsource-upload-project.js'),
  path.join(WEB_ROOT, 'i18n-scripts', 'memsource-api.js'),
  path.join(WEB_ROOT, 'i18n-scripts', 'check-pending-translations.js'),
  path.join(WEB_ROOT, 'i18n-scripts', 'validate-po-output.js'),
];

const FAKE_USERNAME = 'fake-ci-username';
const FAKE_PASSWORD = 'fake-ci-password';
const RUN_ID = '424242';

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

function emptyProjectListPage() {
  return jsonResponse(200, { content: [], pageNumber: 0, pageSize: 50, totalElements: 0, totalPages: 0 });
}

function loginResponse() {
  return jsonResponse(200, { token: 'fake-session-token', expires: '2099-01-01T00:00:00Z' });
}

// Builds createJob+poll response pairs that echo back whatever filename/targetLang the
// request actually sent, so the mock stays correct regardless of language order.
function uploadResponsesFor(count) {
  const responses = [];
  for (let i = 0; i < count; i++) {
    responses.push({
      __echoUpload: true,
      jobUid: `job-${i}`,
    });
    responses.push({ __echoPoll: true, jobUid: `job-${i}` });
  }
  return responses;
}

// A richer fetch stub for the success/partial-failure tests: resolves __echoUpload by
// reading the real request headers so filename/targetLang always match what was sent.
function queueFetchWithEcho(scripted, { failAtUploadIndex } = {}) {
  const calls = [];
  let uploadCount = 0;
  global.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    const next = scripted.shift();
    if (!next) throw new Error(`No more stubbed fetch responses (called for ${url})`);

    if (next.__echoUpload) {
      uploadCount += 1;
      if (failAtUploadIndex === uploadCount) {
        return jsonResponse(500, { message: 'synthetic induced failure for test' }, 'Internal Server Error');
      }
      const filenameMatch = /filename="([^"]+)"/.exec(options.headers['Content-Disposition']);
      const memsourceHeader = JSON.parse(options.headers.Memsource);
      return jsonResponse(201, {
        jobs: [
          {
            uid: next.jobUid,
            filename: filenameMatch[1],
            targetLang: memsourceHeader.targetLangs[0],
          },
        ],
        unsupportedFiles: [],
        warnings: [],
      });
    }

    if (next.__echoPoll) {
      return jsonResponse(200, { uid: next.jobUid, importStatus: { status: 'OK' } });
    }

    return next;
  };
  return calls;
}

let tmpRoot;
let originalGlobalTmpdir;

before(() => {
  originalGlobalTmpdir = process.env.TMPDIR;
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'run-test-upload-tmproot-'));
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

let originalEnv;

afterEach(() => {
  process.env = originalEnv ? { ...originalEnv } : process.env;
  delete global.fetch;
});

function setCreds() {
  originalEnv = { ...process.env };
  process.env.MEMSOURCE_USERNAME = FAKE_USERNAME;
  process.env.MEMSOURCE_PASSWORD = FAKE_PASSWORD;
  process.env.GITHUB_RUN_ID = RUN_ID;
  delete process.env.MEMSOURCE_TOKEN;
}

test('rejects missing credentials before touching the filesystem or network', async () => {
  originalEnv = { ...process.env };
  delete process.env.MEMSOURCE_USERNAME;
  delete process.env.MEMSOURCE_PASSWORD;
  delete process.env.MEMSOURCE_TOKEN;
  const calls = queueFetch([]);
  const { main } = freshModule();
  await assert.rejects(main(), {
    message: 'Missing required credential(s): MEMSOURCE_USERNAME, MEMSOURCE_PASSWORD.',
  });
  assert.equal(calls.length, 0);
});

test('rejects a preconfigured MEMSOURCE_TOKEN before starting', async () => {
  setCreds();
  process.env.MEMSOURCE_TOKEN = 'should-not-be-used';
  const calls = queueFetch([]);
  const { main } = freshModule();
  await assert.rejects(main(), {
    message:
      'MEMSOURCE_TOKEN must not be set: this check verifies MEMSOURCE_USERNAME/MEMSOURCE_PASSWORD authentication.',
  });
  assert.equal(calls.length, 0);
});

test('rejects a missing or malformed GITHUB_RUN_ID', async () => {
  setCreds();
  delete process.env.GITHUB_RUN_ID;
  const { main } = freshModule();
  await assert.rejects(main(), /GITHUB_RUN_ID must be a numeric run id/);

  process.env.GITHUB_RUN_ID = 'not-numeric; echo pwned';
  const { main: main2 } = freshModule();
  await assert.rejects(main2(), /GITHUB_RUN_ID must be a numeric run id/);
});

test('generates exactly 5 synthetic PO files with 3/3 entries, then cleans up', () => {
  setCreds();
  const { buildIsolatedWorkspace, exportSyntheticPoFiles, verifySyntheticPoFiles } = freshModule();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-test-upload-spec-'));
  try {
    const workWeb = buildIsolatedWorkspace(workDir);
    exportSyntheticPoFiles(workWeb);

    const poFiles = fs.readdirSync(path.join(workWeb, 'po-files')).flatMap((lang) =>
      fs.readdirSync(path.join(workWeb, 'po-files', lang)).map((f) => path.join(lang, f)),
    );
    assert.equal(poFiles.length, 5);

    verifySyntheticPoFiles(workWeb); // must not throw
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('PO exporter subprocess does not inherit Memsource credentials', () => {
  setCreds();
  const { buildIsolatedWorkspace, exportSyntheticPoFiles } = freshModule();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-test-upload-spec-'));
  try {
    const workWeb = buildIsolatedWorkspace(workDir);
    let capturedEnv;
    exportSyntheticPoFiles(workWeb, (_cmd, _args, opts) => {
      capturedEnv = opts.env;
    });
    assert.ok(capturedEnv, 'exportSyntheticPoFiles must invoke the injected exec function');
    assert.equal(capturedEnv.MEMSOURCE_USERNAME, undefined);
    assert.equal(capturedEnv.MEMSOURCE_PASSWORD, undefined);
    assert.equal(capturedEnv.MEMSOURCE_TOKEN, undefined);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('creates exactly one project, uploads all 5 languages with the synthetic filename, verifies 5 imports, and cleans up', async () => {
  setCreds();
  const before = fs.readdirSync(tmpRoot).filter((f) => f.startsWith('memsource-test-upload-'));

  const calls = queueFetchWithEcho([
    loginResponse(),
    emptyProjectListPage(),
    jsonResponse(201, { uid: 'proj-test', name: `[CI TEST UPLOAD] gh-actions-localization-poc run ${RUN_ID}` }),
    ...uploadResponsesFor(5),
  ]);

  const { main } = freshModule();
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    await main();
  } finally {
    console.log = origLog;
  }

  const applyTemplateCalls = calls.filter((c) => c.url.includes('/v2/projects/applyTemplate/'));
  assert.equal(applyTemplateCalls.length, 1, 'expected exactly one project creation');
  assert.ok(applyTemplateCalls[0].url.endsWith('/applyTemplate/OautKu5Jcyq0hOLcWUQDU7'));

  const uploadCalls = calls.filter((c) => /\/jobs$/.test(c.url) && c.options.method === 'POST');
  assert.equal(uploadCalls.length, 5, 'expected exactly 5 uploads');

  const pollCalls = calls.filter((c) => /\/jobs\/job-\d+$/.test(c.url) && c.options.method === 'GET');
  assert.equal(pollCalls.length, 5, 'expected exactly 5 import-verification requests');

  const targetLangs = uploadCalls
    .map((c) => JSON.parse(c.options.headers.Memsource).targetLangs[0])
    .sort();
  // zh-cn's Memsource API target-lang representation is 'zh_cn' (apiLangFor mapping),
  // not the on-disk/languages.sh code 'zh-cn'.
  assert.deepEqual(targetLangs, ['es', 'fr', 'ja', 'ko', 'zh_cn']);

  const filenames = uploadCalls.map(
    (c) => /filename="([^"]+)"/.exec(c.options.headers['Content-Disposition'])[1],
  );
  assert.ok(
    filenames.every((f) => f === 'ci-test-upload.po'),
    `expected every upload to use the synthetic filename, got: ${filenames}`,
  );

  assert.deepEqual(logs, [
    'Created test Memsource project: https://cloud.memsource.com/web/project2/show/proj-test',
  ]);

  const after = fs.readdirSync(tmpRoot).filter((f) => f.startsWith('memsource-test-upload-'));
  assert.deepEqual(after, before, 'temporary workspace must be removed after a successful run');
});

test('duplicate-protection: stops before creating a project, gives non-destructive recovery guidance, and still cleans up', async () => {
  setCreds();
  const before = fs.readdirSync(tmpRoot).filter((f) => f.startsWith('memsource-test-upload-'));

  const existingName = `[CI TEST UPLOAD] gh-actions-localization-poc run ${RUN_ID}`;
  const calls = queueFetch([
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
  let caught;
  try {
    await main();
  } catch (e) {
    caught = e;
  }

  assert.ok(caught);
  assert.match(caught.message, /^Synthetic test upload failed\./);
  assert.match(caught.message, /https:\/\/cloud\.memsource\.com\/web\/project2\/show\/already-there/);
  // Must not blindly suggest cleanup/deletion - it may be a successfully completed prior run.
  assert.match(caught.message, /inspect it in Memsource before deleting anything/i);
  // run()'s own raw wrapper phrasing must not leak through verbatim.
  assert.doesNotMatch(caught.message, /neither wrapper/);
  assert.doesNotMatch(caught.message, /Not reusing or uploading/);
  assert.equal(calls.length, 2); // login + lookup only - no project creation, no uploads

  const after = fs.readdirSync(tmpRoot).filter((f) => f.startsWith('memsource-test-upload-'));
  assert.deepEqual(after, before, 'temporary workspace must be removed even on failure');
});

test('partial failure mid-upload: surfaces only a validated project URL and status, never raw API text, and cleans up', async () => {
  setCreds();
  const before = fs.readdirSync(tmpRoot).filter((f) => f.startsWith('memsource-test-upload-'));

  const calls = queueFetchWithEcho(
    [
      loginResponse(),
      emptyProjectListPage(),
      jsonResponse(201, { uid: 'proj-partial', name: `[CI TEST UPLOAD] gh-actions-localization-poc run ${RUN_ID}` }),
      ...uploadResponsesFor(5),
    ],
    { failAtUploadIndex: 2 },
  );

  const { main } = freshModule();
  let caught;
  try {
    await main();
  } catch (e) {
    caught = e;
  }

  assert.ok(caught);
  assert.match(caught.message, /^Synthetic test upload failed \(HTTP 500\)\./);
  assert.match(caught.message, /https:\/\/cloud\.memsource\.com\/web\/project2\/show\/proj-partial/);
  assert.match(caught.message, /only delete it after confirming it did not finish successfully/i);
  assert.doesNotMatch(caught.message, /synthetic induced failure for test/); // raw API body must never leak
  assert.doesNotMatch(caught.message, /Upload failed for/); // run()'s raw wrapper text must not leak

  // Only 2 upload attempts happened (the 2nd failed) - the remaining 3 languages were
  // never attempted once the sequential upload loop aborted.
  const uploadCalls = calls.filter((c) => /\/jobs$/.test(c.url) && c.options.method === 'POST');
  assert.equal(uploadCalls.length, 2);

  const after = fs.readdirSync(tmpRoot).filter((f) => f.startsWith('memsource-test-upload-'));
  assert.deepEqual(after, before, 'temporary workspace must be removed after a partial failure');
});

test('a malformed project uid fails closed before logging success, never leaks it, and still cleans up', async () => {
  setCreds();
  const before = fs.readdirSync(tmpRoot).filter((f) => f.startsWith('memsource-test-upload-'));

  // A malformed uid that also looks like it could carry sensitive content, to prove it
  // never reaches the thrown message or any log line.
  const sensitiveLookingUid = 'bad uid/with slash and token=SECRET-LOOKING-VALUE';
  const projectName = `[CI TEST UPLOAD] gh-actions-localization-poc run ${RUN_ID}`;
  queueFetchWithEcho([
    loginResponse(),
    emptyProjectListPage(),
    jsonResponse(201, { uid: sensitiveLookingUid, name: projectName }),
    ...uploadResponsesFor(5),
  ]);

  const { main } = freshModule();
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  let caught;
  try {
    await main();
  } catch (e) {
    caught = e;
  } finally {
    console.log = origLog;
  }

  assert.ok(caught);
  assert.match(caught.message, /invalid project uid/);
  // Recovery guidance uses only the validated, self-authored project name.
  assert.match(caught.message, new RegExp(`search for its name in Memsource: "${projectName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  assert.doesNotMatch(caught.message, /SECRET-LOOKING-VALUE/);
  assert.doesNotMatch(caught.message, /bad uid/);
  assert.deepEqual(logs, [], 'success must never be logged for an invalid project uid');

  const after = fs.readdirSync(tmpRoot).filter((f) => f.startsWith('memsource-test-upload-'));
  assert.deepEqual(after, before, 'temporary workspace must be removed even on this failure');
});

test('assertValidProjectResult: rejects a malformed uid and a uid/url mismatch directly, without leaking either value', () => {
  const { assertValidProjectResult } = freshModule();
  const projectName = 'my-validated-project-name';

  const sensitiveUid = 'bad uid/with token=SECRET-UID-VALUE';
  let caught;
  try {
    assertValidProjectResult({ uid: sensitiveUid, url: 'irrelevant' }, projectName);
  } catch (e) {
    caught = e;
  }
  assert.ok(caught);
  assert.match(caught.message, /invalid project uid/);
  assert.match(caught.message, new RegExp(`search for its name in Memsource: "${projectName}"`));
  assert.doesNotMatch(caught.message, /SECRET-UID-VALUE/);
  assert.doesNotMatch(caught.message, /bad uid/);

  assert.throws(() => assertValidProjectResult({ uid: undefined, url: undefined }, projectName), /invalid project uid/);

  const sensitiveUrl = 'https://cloud.memsource.com/web/project2/show/proj-real?leak=SECRET-URL-VALUE';
  let caughtMismatch;
  try {
    assertValidProjectResult({ uid: 'proj-real', url: sensitiveUrl }, projectName);
  } catch (e) {
    caughtMismatch = e;
  }
  assert.ok(caughtMismatch);
  assert.match(caughtMismatch.message, /does not.*match/);
  assert.match(caughtMismatch.message, new RegExp(`search for its name in Memsource: "${projectName}"`));
  assert.doesNotMatch(caughtMismatch.message, /SECRET-URL-VALUE/);
  assert.doesNotMatch(caughtMismatch.message, /proj-real\?leak/);

  // A valid, matching pair must not throw.
  assertValidProjectResult(
    { uid: 'proj-real', url: 'https://cloud.memsource.com/web/project2/show/proj-real' },
    projectName,
  );
});

test('extractKnownRecoveryContext: ignores a misleading URL embedded in raw API-error text', () => {
  const { extractKnownRecoveryContext } = freshModule();

  // Legitimate wrapper prefix (real project) followed by raw, attacker/API-influenced
  // text that itself contains a different, fake-looking memsource URL.
  const message =
    'Upload failed for ja/ci-test-upload.po in Memsource project proj-real ' +
    '(https://cloud.memsource.com/web/project2/show/proj-real): Memsource API POST ' +
    '/v1/projects/proj-real/jobs failed: HTTP 500 Internal Server Error - ' +
    '{"hint":"see https://cloud.memsource.com/web/project2/show/FAKE-INJECTED"}';

  const recovery = extractKnownRecoveryContext(message);
  assert.deepEqual(recovery, {
    type: 'partial',
    url: 'https://cloud.memsource.com/web/project2/show/proj-real',
  });

  // A bare API error with no known wrapper-format prefix at all must yield no recovery
  // context, even though it contains what looks like a project URL.
  const unwrapped =
    'Memsource API GET /v1/projects failed: HTTP 500 - redirect to ' +
    'https://cloud.memsource.com/web/project2/show/SOMETHING';
  assert.equal(extractKnownRecoveryContext(unwrapped), null);
});

test('controlledUploadFailureMessage: falls back to the project name when no known recovery context is found', () => {
  const { controlledUploadFailureMessage } = freshModule();

  const message = controlledUploadFailureMessage(
    new Error('Memsource login failed: HTTP 401 Unauthorized'),
    '[CI TEST UPLOAD] gh-actions-localization-poc run 999',
  );

  assert.match(message, /^Synthetic test upload failed \(HTTP 401\)\./);
  assert.match(message, /search for its name in Memsource: "\[CI TEST UPLOAD\] gh-actions-localization-poc run 999"/);
  assert.doesNotMatch(message, /cloud\.memsource\.com/); // no fabricated/guessed URL
});
