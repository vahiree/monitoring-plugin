#!/usr/bin/env node
// Synthetic, isolated Memsource test-upload for CI: builds a throwaway catalog from a
// copy of i18n-scripts (repository locales/po-files are never touched or read).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { run } = require(
  path.join(__dirname, '..', '..', 'web', 'i18n-scripts', 'memsource-upload-project'),
);
const { parseLanguagesFile } = require(
  path.join(__dirname, '..', '..', 'web', 'i18n-scripts', 'check-pending-translations'),
);
const { countPoFile } = require(
  path.join(__dirname, '..', '..', 'web', 'i18n-scripts', 'validate-po-output'),
);
const { checkCredentialsPresent, extractHttpStatus } = require('./verify-memsource-connectivity');
const { projectUrl } = require(path.join(__dirname, '..', '..', 'web', 'i18n-scripts', 'memsource-api'));

const WEB_ROOT = path.join(__dirname, '..', '..', 'web');
const TEST_TEMPLATE_UID = 'OautKu5Jcyq0hOLcWUQDU7'; // Test template only - never production's TEMPLATE_UID.
const SYNTHETIC_NAMESPACE = 'ci-test-upload';
const SYNTHETIC_CATALOG = {
  ci_test_upload_string_one: 'Sample string one (CI synthetic test upload)',
  ci_test_upload_string_two: 'Sample string two (CI synthetic test upload)',
  ci_test_upload_string_three: 'Sample string three (CI synthetic test upload)',
};
const RUN_ID_PATTERN = /^[0-9]+$/;

function validateRunId(runId) {
  if (!runId || !RUN_ID_PATTERN.test(runId)) {
    throw new Error(
      'GITHUB_RUN_ID must be a numeric run id; refusing to build a project name from an unvalidated value.',
    );
  }
  return runId;
}

function projectNameFor(runId) {
  return `[CI TEST UPLOAD] gh-actions-localization-poc run ${validateRunId(runId)}`;
}

// Mirrors localization.sh's own isolated-workspace technique (mktemp + copy i18n-scripts
// + symlink node_modules) so the unmodified PO exporter never reads/writes real locales.
function buildIsolatedWorkspace(workDir) {
  const workWeb = path.join(workDir, 'web');
  fs.mkdirSync(workWeb, { recursive: true });
  fs.cpSync(path.join(WEB_ROOT, 'i18n-scripts'), path.join(workWeb, 'i18n-scripts'), {
    recursive: true,
  });
  fs.copyFileSync(path.join(WEB_ROOT, 'package.json'), path.join(workWeb, 'package.json'));
  fs.symlinkSync(path.join(WEB_ROOT, 'node_modules'), path.join(workWeb, 'node_modules'), 'dir');

  const enDir = path.join(workWeb, 'locales', 'en');
  fs.mkdirSync(enDir, { recursive: true });
  fs.writeFileSync(
    path.join(enDir, `${SYNTHETIC_NAMESPACE}.json`),
    JSON.stringify(SYNTHETIC_CATALOG, null, 2),
  );

  return workWeb;
}

// Strips Memsource credentials from the child's environment: export-pos.sh/i18n-to-po.js
// only ever generate PO files and have no legitimate need to see them.
function sanitizedEnv() {
  const env = { ...process.env };
  delete env.MEMSOURCE_USERNAME;
  delete env.MEMSOURCE_PASSWORD;
  delete env.MEMSOURCE_TOKEN;
  return env;
}

function exportSyntheticPoFiles(workWeb, execFn = execFileSync) {
  execFn('./i18n-scripts/export-pos.sh', [], {
    cwd: workWeb,
    stdio: 'inherit',
    env: sanitizedEnv(),
  });
}

// Independently re-verifies the generated PO files before any remote mutation, rather
// than trusting export-pos.sh's exit code alone.
function verifySyntheticPoFiles(workWeb) {
  const languages = parseLanguagesFile(path.join(workWeb, 'i18n-scripts', 'languages.sh'));
  if (languages.length !== 5) {
    throw new Error(`Expected exactly 5 supported languages, found ${languages.length}.`);
  }
  for (const lang of languages) {
    const poPath = path.join(workWeb, 'po-files', lang, `${SYNTHETIC_NAMESPACE}.po`);
    const { total, untranslated } = countPoFile(poPath);
    if (total !== 3 || untranslated !== 3) {
      throw new Error(
        `Synthetic PO file for ${lang} has ${total} total/${untranslated} untranslated ` +
          'entries; expected exactly 3/3.',
      );
    }
  }
}

const UID_PATTERN = /^[A-Za-z0-9_-]+$/;

// Both fixed, deterministic formats memsource-upload-project.js itself throws (never
// modified here); anchored at "^" so a URL embedded in an appended raw API-error suffix
// (after the trailing ":") can never be mistaken for one of these known-safe contexts.
const DUPLICATE_PROJECT_PATTERN =
  /^A Memsource project named "[^"]*" already exists: (https:\/\/cloud\.memsource\.com\/web\/project2\/show\/[A-Za-z0-9_-]+)\./;
const PARTIAL_UPLOAD_PATTERN =
  /^Upload failed for \S+ in Memsource project ([A-Za-z0-9_-]+) \((https:\/\/cloud\.memsource\.com\/web\/project2\/show\/[A-Za-z0-9_-]+)\):/;

// Only recognizes a recovery URL from these two known, self-authored wrapper formats -
// never from arbitrary (possibly API-originated) text elsewhere in the message.
function extractKnownRecoveryContext(message) {
  if (typeof message !== 'string') return null;

  const duplicate = DUPLICATE_PROJECT_PATTERN.exec(message);
  if (duplicate) return { type: 'duplicate', url: duplicate[1] };

  const partial = PARTIAL_UPLOAD_PATTERN.exec(message);
  if (partial && partial[2].endsWith(`/${partial[1]}`)) {
    return { type: 'partial', url: partial[2] };
  }

  return null;
}

// result.uid/result.url come straight from the Memsource API response and are not
// trustworthy content for a CI log line - never interpolate them; the validated,
// self-authored project name is the only safe recovery hint to offer here.
function assertValidProjectResult(result, projectName) {
  const recoveryHint = `If a project was created, search for its name in Memsource: "${projectName}".`;

  if (!result || typeof result.uid !== 'string' || !UID_PATTERN.test(result.uid)) {
    throw new Error(
      `Memsource upload reported success but returned an invalid project uid. ${recoveryHint}`,
    );
  }
  const expectedUrl = projectUrl(result.uid);
  if (result.url !== expectedUrl) {
    throw new Error(
      `Memsource upload reported success but the returned url does not match the returned ` +
        `uid. ${recoveryHint}`,
    );
  }
}

// run()'s own errors can embed raw Memsource API response text (via memsource-api.js's
// apiFetch); never surface that directly - only a safely-extracted status and/or a
// recovery URL from a known, self-authored wrapper format, so a partial upload stays
// recoverable without leaking content or being misled by attacker-influenced text.
function controlledUploadFailureMessage(err, projectName) {
  const status = extractHttpStatus(err.message);
  const recovery = extractKnownRecoveryContext(err.message);

  let message = status
    ? `Synthetic test upload failed (HTTP ${status}).`
    : 'Synthetic test upload failed.';

  if (recovery && recovery.type === 'duplicate') {
    message +=
      ` A Memsource project with this run's name already exists: ${recovery.url}. This may ` +
      'be a successfully completed upload from a prior attempt (e.g. a re-run reusing the ' +
      'same GitHub run id) - inspect it in Memsource before deleting anything.';
  } else if (recovery && recovery.type === 'partial') {
    message +=
      ` A Memsource project was created and may be incomplete: ${recovery.url}. Inspect its ` +
      'upload status in Memsource; only delete it after confirming it did not finish ' +
      'successfully.';
  } else {
    message += ` If a Memsource project was created, search for its name in Memsource: "${projectName}".`;
  }

  return message;
}

async function main() {
  checkCredentialsPresent();
  const projectName = projectNameFor(process.env.GITHUB_RUN_ID);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memsource-test-upload-'));
  try {
    const workWeb = buildIsolatedWorkspace(workDir);
    exportSyntheticPoFiles(workWeb);
    verifySyntheticPoFiles(workWeb);

    let result;
    try {
      result = await run({
        poDir: path.join(workWeb, 'po-files'),
        name: projectName,
        webRoot: workWeb,
        languagesShPath: path.join(workWeb, 'i18n-scripts', 'languages.sh'),
        localesDir: path.join(workWeb, 'locales'),
        templateUid: TEST_TEMPLATE_UID,
      });
    } catch (err) {
      throw new Error(controlledUploadFailureMessage(err, projectName));
    }

    assertValidProjectResult(result, projectName);
    console.log(`Created test Memsource project: ${result.url}`);
    return result;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  projectNameFor,
  validateRunId,
  buildIsolatedWorkspace,
  exportSyntheticPoFiles,
  verifySyntheticPoFiles,
  assertValidProjectResult,
  controlledUploadFailureMessage,
  extractKnownRecoveryContext,
  sanitizedEnv,
  TEST_TEMPLATE_UID,
  SYNTHETIC_NAMESPACE,
  SYNTHETIC_CATALOG,
};
