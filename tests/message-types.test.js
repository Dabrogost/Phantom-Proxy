const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function readProjectFile(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function extractMessageMap(source, objectPattern, label) {
  const objectMatch = source.match(objectPattern);
  assert.ok(objectMatch, `Could not find ${label} message map`);

  const entries = {};
  const entryPattern = /^\s*([A-Z0-9_]+)\s*:\s*'([^']+)'\s*,?/gm;
  let entryMatch;

  while ((entryMatch = entryPattern.exec(objectMatch[1])) !== null) {
    entries[entryMatch[1]] = entryMatch[2];
  }

  assert.ok(Object.keys(entries).length > 0, `${label} message map has no entries`);
  return entries;
}

function assertIdentityValues(entries, label) {
  for (const [key, value] of Object.entries(entries)) {
    assert.strictEqual(value, key, `${label}.${key} should equal its key`);
  }
}

const EXPECTED_TYPES = [
  'CONFIG_EXPORT',
  'CONFIG_GET',
  'CONFIG_IMPORT',
  'CONFIG_SET',
  'HEALTH_GET',
  'PROXY_CONFIG_GET',
  'PROXY_CONFIG_SET',
  'PROXY_TEST'
];

test('messageTypes.js and messaging.js define the exact 8 standalone MSG keys', () => {
  const moduleMessages = extractMessageMap(
    readProjectFile('extension/core/messageTypes.js'),
    /export\s+const\s+MSG\s*=\s*\{([\s\S]*?)\n\};/,
    'messageTypes.js'
  );

  const windowMessages = extractMessageMap(
    readProjectFile('extension/core/messaging.js'),
    /window\.MSG\s*=\s*\{([\s\S]*?)\n\s*\};/,
    'messaging.js'
  );

  assertIdentityValues(moduleMessages, 'messageTypes.js');
  assertIdentityValues(windowMessages, 'messaging.js');

  assert.deepStrictEqual(Object.keys(moduleMessages).sort(), EXPECTED_TYPES);
  assert.deepStrictEqual(Object.keys(windowMessages).sort(), EXPECTED_TYPES);
});

test('all 8 standalone MSG types are registered in handlers/index.js without allowContentScripts', () => {
  const handlers = readProjectFile('extension/background/handlers/index.js');
  for (const type of EXPECTED_TYPES) {
    assert.match(handlers, new RegExp(`registerHandler\\(MSG\\.${type}\\b`), `${type} should have a handler`);
  }
  assert.doesNotMatch(handlers, /allowContentScripts/, 'No handler should allow content-script callers');
});
