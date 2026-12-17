#!/usr/bin/env node
// Combines run-test-upload.js's real synthetic Memsource upload (test template, 5
// languages) with a mock sendmail transport: creates one real (test-template-only)
// project, then emails its real URL through a mock sendmail executable only. This
// exercises the combined CI orchestration pattern - it does not run or validate
// localization.sh --live's actual production code path, which this script never calls.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { main: runTestUpload, sanitizedEnv } = require('./run-test-upload');
const { parseLanguagesFile } = require(
  path.join(__dirname, '..', '..', 'web', 'i18n-scripts', 'check-pending-translations'),
);

const FIXED_TEST_EMAIL = 'mock-test@example.invalid';
const LANGUAGES_SH_PATH = path.join(__dirname, '..', '..', 'web', 'i18n-scripts', 'languages.sh');

// GitHub Actions sets RUNNER_TEMP to the runner's actual ephemeral temp directory, which
// is not necessarily os.tmpdir() (e.g. it isn't on Ubuntu runners); outside CI (tests),
// RUNNER_TEMP is unset and os.tmpdir() is the right fallback.
function expectedTempRoot() {
  return process.env.RUNNER_TEMP || os.tmpdir();
}

// Required before any Memsource call: positive validation against the expected mock
// location (not a denylist) - a generic 'sendmail' resolved via PATH, or a symlink
// claiming the right path but resolving elsewhere, could silently be a real MTA.
function resolveMockSendmailPath() {
  const mockBinDir = process.env.MOCK_BIN_DIR;
  const mockPath = process.env.MOCK_SENDMAIL_PATH;
  if (!mockBinDir) {
    throw new Error('MOCK_BIN_DIR must be set to the expected mock sendmail directory before running this script.');
  }
  if (!mockPath) {
    throw new Error('MOCK_SENDMAIL_PATH must be set to the mock sendmail executable before running this script.');
  }

  const expectedPath = path.join(mockBinDir, 'sendmail');
  if (path.resolve(mockPath) !== path.resolve(expectedPath)) {
    throw new Error(`MOCK_SENDMAIL_PATH ('${mockPath}') must be exactly '${expectedPath}'.`);
  }

  // Independent anchor: MOCK_BIN_DIR must itself sit inside the runner's ephemeral temp
  // workspace, not merely wherever the env var happens to claim.
  const tempRoot = expectedTempRoot();
  let realTempRoot;
  let realMockBinDir;
  try {
    realTempRoot = fs.realpathSync(tempRoot);
    realMockBinDir = fs.realpathSync(mockBinDir);
  } catch (err) {
    throw new Error(`MOCK_BIN_DIR ('${mockBinDir}') could not be resolved: ${err.message}`);
  }
  const relativeToTempRoot = path.relative(realTempRoot, realMockBinDir);
  if (relativeToTempRoot === '' || relativeToTempRoot.startsWith('..') || path.isAbsolute(relativeToTempRoot)) {
    throw new Error(`MOCK_BIN_DIR ('${mockBinDir}') must be inside the temporary workspace ('${tempRoot}').`);
  }

  // Never a symlink: the mock-install step always writes a plain regular file, so
  // anything else at this exact path is unexpected and rejected outright.
  let lstat;
  try {
    lstat = fs.lstatSync(mockPath);
  } catch (err) {
    throw new Error(`MOCK_SENDMAIL_PATH ('${mockPath}') could not be resolved: ${err.message}`);
  }
  if (lstat.isSymbolicLink()) {
    throw new Error(`MOCK_SENDMAIL_PATH ('${mockPath}') must not be a symlink.`);
  }
  if (!lstat.isFile()) {
    throw new Error(`MOCK_SENDMAIL_PATH ('${mockPath}') must be a regular file.`);
  }

  try {
    fs.accessSync(mockPath, fs.constants.X_OK);
  } catch {
    throw new Error(`MOCK_SENDMAIL_PATH ('${mockPath}') is not an executable file.`);
  }

  return mockPath;
}

// Validated before any remote mutation, same as resolveMockSendmailPath above. Checks the
// destination itself, not merely its parent directory: an existing file, directory or
// symlink at this exact path must never be overwritten or deleted, so the probe below uses
// exclusive ('wx') creation - which fails on any existing path - rather than a plain write.
function resultMarkerPath() {
  const markerPath = process.env.COMBINED_RESULT_FILE;
  if (!markerPath) {
    throw new Error('COMBINED_RESULT_FILE must be set to a writable path for the validated project result.');
  }

  try {
    fs.writeFileSync(markerPath, '', { flag: 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') {
      throw new Error(`COMBINED_RESULT_FILE ('${markerPath}') already exists and will not be overwritten.`);
    }
    throw new Error(`COMBINED_RESULT_FILE ('${markerPath}') is not writable: ${err.message}`);
  }
  fs.unlinkSync(markerPath);

  return markerPath;
}

// Shared wording for anything that fails after the upload has already succeeded: the
// project must never be reported as lost, deleted, or worth retrying.
function postUploadFailureMessage(stage, result, err) {
  return (
    `${stage} failed after a successful synthetic upload. The Memsource project was ` +
    `created and fully uploaded: ${result.url}. The project was not deleted and uploads ` +
    `were not retried. ${err.message}`
  );
}

// Written as soon as the upload/import is validated, independent of whether the email
// step below later succeeds, so the real project is always discoverable without
// grepping logs. Exclusive creation, matching resultMarkerPath's own probe above, so this
// never silently overwrites anything that appeared at the destination in the meantime.
function writeResultMarker(markerPath, result) {
  fs.writeFileSync(markerPath, JSON.stringify({ uid: result.uid, url: result.url }), { flag: 'wx' });
}

// Exact set equality against languages.sh, not merely a count of 5.
function assertExpectedLanguages(result) {
  const expected = parseLanguagesFile(LANGUAGES_SH_PATH).slice().sort();
  const actual = Object.keys(result.languages).sort();
  const matches = actual.length === expected.length && actual.every((lang, i) => lang === expected[i]);
  if (!matches) {
    throw new Error(`Expected uploaded languages [${expected.join(', ')}], got [${actual.join(', ')}].`);
  }
}

function emailMessageFor(result) {
  const languages = Object.keys(result.languages);
  const subject = '[TEST - CI COMBINED E2E] Synthetic test-upload validation (not a --live run)';
  const body = [
    'This is a synthetic CI validation of the combined orchestration pattern (a real',
    "test-template Memsource upload plus a mock email transport). It does not exercise",
    "localization.sh --live's actual production code path.",
    '',
    `Created test Memsource project: ${result.url}`,
    '',
    `Languages uploaded: ${languages.join(' ')}`,
  ].join('\n');

  return [`From: ${FIXED_TEST_EMAIL}`, `To: ${FIXED_TEST_EMAIL}`, `Subject: ${subject}`, '', body].join('\n');
}

// result.url here is already-validated (assertValidProjectResult ran inside
// run-test-upload.js's main() before this is called) - safe to embed, unlike an
// unvalidated API response.
function sendCombinedEmail(mockSendmailPath, result) {
  const message = emailMessageFor(result);
  execFileSync(mockSendmailPath, ['-f', FIXED_TEST_EMAIL, FIXED_TEST_EMAIL], {
    input: message,
    env: sanitizedEnv(),
  });
}

async function main() {
  const mockSendmailPath = resolveMockSendmailPath();
  const markerPath = resultMarkerPath();

  const result = await runTestUpload();

  // Mirrors localization.sh --live's own handling of a post-upload failure: the
  // project already exists and is fully uploaded, so it must not be deleted, and the
  // upload must not be retried (that would risk a duplicate) - whether what failed
  // afterward was recording the result or sending the email.
  try {
    assertExpectedLanguages(result);
    writeResultMarker(markerPath, result);
  } catch (err) {
    throw new Error(postUploadFailureMessage('Post-upload verification/recording', result, err));
  }

  try {
    sendCombinedEmail(mockSendmailPath, result);
  } catch (err) {
    throw new Error(postUploadFailureMessage('Mock email submission', result, err));
  }

  console.log(`Combined synthetic upload + mock email validation complete: ${result.url}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  resolveMockSendmailPath,
  resultMarkerPath,
  writeResultMarker,
  assertExpectedLanguages,
  emailMessageFor,
  sendCombinedEmail,
  FIXED_TEST_EMAIL,
};
