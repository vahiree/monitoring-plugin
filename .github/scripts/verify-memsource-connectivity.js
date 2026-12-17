#!/usr/bin/env node
// Read-only Memsource connectivity check for CI: authenticates and performs a single
// project-name lookup, never creating, uploading, or sending anything.

const path = require('path');
const { login, findProjectByName } = require(
  path.join(__dirname, '..', '..', 'web', 'i18n-scripts', 'memsource-api'),
);

// The exact name doesn't matter - this only proves the GET lookup round-trips.
const CONNECTIVITY_CHECK_PROJECT_NAME = '__ci-connectivity-check__';

function checkCredentialsPresent() {
  // This PoC must verify username/password authentication specifically, not a
  // preconfigured token, which login() would otherwise return without any network call.
  if (process.env.MEMSOURCE_TOKEN) {
    throw new Error(
      'MEMSOURCE_TOKEN must not be set: this check verifies MEMSOURCE_USERNAME/MEMSOURCE_PASSWORD authentication.',
    );
  }
  const missing = ['MEMSOURCE_USERNAME', 'MEMSOURCE_PASSWORD'].filter(
    (name) => !process.env[name],
  );
  if (missing.length > 0) {
    throw new Error(`Missing required credential(s): ${missing.join(', ')}.`);
  }
}

// Extracts only a 3-digit HTTP status code from an error message, never the message
// itself: memsource-api.js formats failures as "... HTTP <status> ...".
function extractHttpStatus(message) {
  const match = typeof message === 'string' ? /\bHTTP (\d{3})\b/.exec(message) : null;
  return match ? match[1] : null;
}

async function main() {
  checkCredentialsPresent();

  let token;
  try {
    token = await login();
  } catch (err) {
    const status = extractHttpStatus(err.message);
    throw new Error(`Memsource authentication failed${status ? ` (HTTP ${status})` : ''}.`);
  }
  console.log('Memsource authentication succeeded.');

  let project;
  try {
    project = await findProjectByName(token, CONNECTIVITY_CHECK_PROJECT_NAME);
  } catch (err) {
    const status = extractHttpStatus(err.message);
    throw new Error(`Memsource project lookup failed${status ? ` (HTTP ${status})` : ''}.`);
  }
  console.log(
    project
      ? 'Read-only project lookup succeeded (a matching project exists).'
      : 'Read-only project lookup succeeded (no matching project, as expected).',
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { main, checkCredentialsPresent, extractHttpStatus };
