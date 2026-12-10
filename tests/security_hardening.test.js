const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { webcrypto } = require('node:crypto');

const ROOT = path.join(__dirname, '..');

function loadModule(relPath, mocks = {}) {
  const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8')
    .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];\r?\n/gm, '')
    .replace(/^export\s+const\s+/gm, 'var ')
    .replace(/^export\s+/gm, '');
  const sandbox = {
    console,
    Promise,
    Set,
    Map,
    Math,
    Number,
    Object,
    Array,
    URL,
    String,
    Boolean,
    Error,
    Date,
    JSON,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    crypto: webcrypto,
    ...mocks
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox;
}

function loadHandlers(options = {}) {
  const storage = {
    config: {
      enabled: true,
      globalProxyEnabled: false,
      globalProxyId: null,
      chromeServiceProxyBypass: true,
      webRtcLeakProtection: 'auto'
    },
    proxyConfigs: [],
    ...(options.storage || {})
  };

  let setCalls = 0;
  const chrome = {
    storage: {
      local: {
        get: async keys => {
          if (typeof keys === 'string') return { [keys]: structuredClone(storage[keys]) };
          if (Array.isArray(keys)) {
            return Object.fromEntries(keys.map(k => [k, structuredClone(storage[k])]));
          }
          return structuredClone(storage);
        },
        set: async values => {
          setCalls += 1;
          Object.assign(storage, structuredClone(values));
        },
        remove: async keys => {
          for (const k of (Array.isArray(keys) ? keys : [keys])) delete storage[k];
        }
      }
    }
  };

  const cryptoSandbox = loadModule('extension/core/crypto.js');
  const coordSandbox = loadModule('extension/background/configCoordinator.js', { chrome });
  const configStateSandbox = loadModule('extension/background/configState.js');
  const domainSandbox = loadModule('extension/background/handlers/domainValidation.js');

  const combined = {
    chrome,
    console,
    Promise,
    Set,
    Map,
    Math,
    Number,
    Object,
    Array,
    URL,
    String,
    Boolean,
    Error,
    Date,
    JSON,
    encryptAuth: options.encryptAuth || cryptoSandbox.encryptAuth,
    decryptAuth: options.decryptAuth || cryptoSandbox.decryptAuth,
    serializeConfigMutation: coordSandbox.serializeConfigMutation,
    allowNestedConfigMutations: coordSandbox.allowNestedConfigMutations,
    CONFIG_KEYS: configStateSandbox.CONFIG_KEYS,
    DEFAULT_CONFIG: configStateSandbox.DEFAULT_CONFIG,
    validateConfig: configStateSandbox.validateConfig,
    isValidHostname: domainSandbox.isValidHostname,
    normalizeDomain: domainSandbox.normalizeDomain,
    runProxyTest: options.runProxyTest || (async () => ({ ok: true })),
    syncProxyState: options.syncProxyState || (async () => ({
      requested: { active: false },
      effective: { active: false },
      controlledByThisExtension: false,
      mode: 'system',
      error: null,
      conflict: false
    })),
    syncWebRtcLeakProtection: options.syncWebRtcLeakProtection || (async () => ({ ok: true })),
    clearHealthDiagnostic: async () => {}
  };
  combined.globalThis = combined;
  vm.createContext(combined);

  for (const rel of [
    'extension/background/handlers/proxyHandlers.js',
    'extension/background/handlers/configHandlers.js',
    'extension/background/handlers/settingsTransferHandlers.js'
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
      .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];\r?\n/gm, '')
      .replace(/^export\s+/gm, '');
    vm.runInContext(src, combined);
  }

  return {
    ...combined,
    storage,
    getSetCalls: () => setCalls
  };
}

test('Security Hardening - configState restricts keys to the 5 standalone proxy keys', () => {
  const { CONFIG_KEYS, validateConfig } = loadModule('extension/background/configState.js');
  assert.deepStrictEqual([...CONFIG_KEYS].sort(), [
    'chromeServiceProxyBypass',
    'enabled',
    'globalProxyEnabled',
    'globalProxyId',
    'webRtcLeakProtection'
  ]);

  const validated = validateConfig({
    enabled: false,
    globalProxyEnabled: true,
    globalProxyId: 42,
    chromeServiceProxyBypass: false,
    webRtcLeakProtection: 'strict',
    networkBlocking: true,
    accelerationSpeed: 8,
    unknownKey: 'evil'
  });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(validated)), {
    enabled: false,
    globalProxyEnabled: true,
    globalProxyId: 42,
    chromeServiceProxyBypass: false,
    webRtcLeakProtection: 'strict'
  });
});

test('Security Hardening - crypto.js encrypts and decrypts proxy credentials cleanly', async () => {
  const { encryptAuth, decryptAuth } = loadModule('extension/core/crypto.js');
  const encrypted = await encryptAuth('alice', 's3cr3t!pass');
  assert.ok(Array.isArray(encrypted.iv));
  assert.ok(Array.isArray(encrypted.ciphertext));
  assert.strictEqual(encrypted.iv.length, 12);

  const decrypted = await decryptAuth(encrypted.iv, encrypted.ciphertext);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(decrypted)), {
    username: 'alice',
    password: 's3cr3t!pass'
  });
  assert.strictEqual(await decryptAuth(null, null), null);
});

test('Security Hardening - proxy credentials lifecycle (preserve / replace / clear) and validation', async () => {
  const h = loadHandlers();

  // Replace creates encrypted credentials, never exposed by handleProxyConfigGet
  const saveRes = await h.handleProxyConfigSet({
    proxyConfigs: [{
      id: 1,
      name: 'Node 1',
      host: 'proxy.example.com',
      port: 8080,
      type: 'PROXY',
      accepted: true,
      enabled: true,
      domains: [{ host: 'youtube.com', enabled: true }],
      credentialAction: 'replace',
      username: 'alice',
      password: 'pw1'
    }]
  });
  assert.strictEqual(saveRes.ok, true);
  assert.ok(Array.isArray(h.storage.proxyConfigs[0].authIv));
  assert.ok(Array.isArray(h.storage.proxyConfigs[0].authCipher));

  const visible = await h.handleProxyConfigGet();
  assert.strictEqual(visible[0].hasCredentials, true);
  assert.strictEqual('authIv' in visible[0], false);
  assert.strictEqual('authCipher' in visible[0], false);
  assert.strictEqual('username' in visible[0], false);
  assert.strictEqual('password' in visible[0], false);

  // Preserve keeps existing encrypted credentials when saving domain edits
  const preserveRes = await h.handleProxyConfigSet({
    proxyConfigs: [{
      id: 1,
      name: 'Node 1',
      host: 'proxy.example.com',
      port: 8080,
      type: 'PROXY',
      accepted: true,
      enabled: true,
      domains: [{ host: 'youtube.com', enabled: true }, { host: 'twitch.tv', enabled: true }],
      credentialAction: 'preserve'
    }]
  });
  assert.strictEqual(preserveRes.ok, true);
  assert.ok(Array.isArray(h.storage.proxyConfigs[0].authIv));

  // Incomplete replacement is rejected without touching storage
  const incompleteRes = await h.handleProxyConfigSet({
    proxyConfigs: [{
      id: 1,
      name: 'Node 1',
      host: 'proxy.example.com',
      port: 8080,
      type: 'PROXY',
      accepted: true,
      enabled: true,
      domains: [],
      credentialAction: 'replace',
      username: 'alice',
      password: ''
    }]
  });
  assert.strictEqual(incompleteRes.ok, false);
  assert.ok(Array.isArray(h.storage.proxyConfigs[0].authIv));

  // Oversized auth blobs are not treated as valid credentials
  h.storage.proxyConfigs[0].authCipher = 'c'.repeat(2049);
  const oversizedVisible = await h.handleProxyConfigGet();
  assert.strictEqual(oversizedVisible[0].hasCredentials, false);

  // Clear removes stored auth fields
  const clearRes = await h.handleProxyConfigSet({
    proxyConfigs: [{
      id: 1,
      name: 'Node 1',
      host: 'proxy.example.com',
      port: 8080,
      type: 'PROXY',
      accepted: true,
      enabled: true,
      domains: [],
      credentialAction: 'clear'
    }]
  });
  assert.strictEqual(clearRes.ok, true);
  assert.strictEqual('authIv' in h.storage.proxyConfigs[0], false);
  assert.strictEqual('authCipher' in h.storage.proxyConfigs[0], false);
});

test('Security Hardening - settings export omits credentials and import validates strictly', async () => {
  const h = loadHandlers({
    storage: {
      config: {
        enabled: true,
        globalProxyEnabled: false,
        globalProxyId: null,
        chromeServiceProxyBypass: true,
        webRtcLeakProtection: 'auto'
      },
      proxyConfigs: [{
        id: 10,
        name: 'Auth Proxy',
        host: 'proxy.example.com',
        port: 8080,
        type: 'HTTPS',
        accepted: true,
        enabled: true,
        authIv: [1, 2, 3],
        authCipher: [4, 5, 6],
        domains: [{ host: 'youtube.com', enabled: true }]
      }]
    }
  });

  const exported = await h.handleConfigExport();
  assert.strictEqual(exported.schema, 'phantom-proxy-settings');
  assert.strictEqual(exported.version, 1);
  assert.strictEqual(exported.proxyConfigs.length, 1);
  assert.strictEqual('authIv' in exported.proxyConfigs[0], false);
  assert.strictEqual('authCipher' in exported.proxyConfigs[0], false);

  // Reject wrong schema before touching storage
  const beforeSets = h.getSetCalls();
  const wrongSchema = await h.handleConfigImport({
    settings: { ...exported, schema: 'chroma-settings' }
  });
  assert.strictEqual(wrongSchema.ok, false);
  assert.strictEqual(wrongSchema.phase, 'validation');
  assert.strictEqual(h.getSetCalls(), beforeSets);

  // Reject unknown config key before touching storage
  const unknownKey = await h.handleConfigImport({
    settings: {
      ...exported,
      config: { ...exported.config, networkBlocking: true }
    }
  });
  assert.strictEqual(unknownKey.ok, false);
  assert.strictEqual(unknownKey.phase, 'validation');
  assert.strictEqual(h.getSetCalls(), beforeSets);

  // Reject malformed proxy config before touching storage
  const badProxy = await h.handleConfigImport({
    settings: {
      ...exported,
      proxyConfigs: [{ id: 1, host: 'bad host!!', port: 8080, type: 'PROXY', accepted: true }]
    }
  });
  assert.strictEqual(badProxy.ok, false);
  assert.strictEqual(badProxy.phase, 'validation');
  assert.strictEqual(h.getSetCalls(), beforeSets);

  // Import forces credentialAction: 'clear' even if caller tries to inject authIv/username/password
  const injectedCreds = await h.handleConfigImport({
    settings: {
      schema: 'phantom-proxy-settings',
      version: 1,
      config: exported.config,
      proxyConfigs: [{
        id: 10,
        name: 'Auth Proxy',
        host: 'proxy.example.com',
        port: 8080,
        type: 'HTTPS',
        accepted: true,
        enabled: true,
        domains: [{ host: 'twitch.tv', enabled: true }],
        credentialAction: 'replace',
        username: 'attacker',
        password: 'pw',
        authIv: [9, 9, 9],
        authCipher: [8, 8, 8]
      }]
    }
  });
  assert.strictEqual(injectedCreds.ok, true);
  assert.strictEqual('authIv' in h.storage.proxyConfigs[0], false);
  assert.strictEqual('authCipher' in h.storage.proxyConfigs[0], false);
});

test('Security Hardening - rejects unsupported non-YouTube/non-Twitch domains before touching storage', async () => {
  const h = loadHandlers({
    storage: {
      config: {
        enabled: true,
        globalProxyEnabled: false,
        globalProxyId: null,
        chromeServiceProxyBypass: true,
        webRtcLeakProtection: 'auto'
      },
      proxyConfigs: [{
        id: 1,
        name: 'Keep Me',
        host: 'proxy.example.com',
        port: 8080,
        type: 'PROXY',
        accepted: true,
        enabled: true,
        domains: [{ host: 'youtube.com', enabled: true }]
      }]
    }
  });

  const beforeSets = h.getSetCalls();
  for (const badHost of ['example.com', 'netflix.com', 'amazon.com', 'spotify.com', 'youtu.be']) {
    const res = await h.handleProxyConfigSet({
      proxyConfigs: [{
        id: 1,
        name: 'Keep Me',
        host: 'proxy.example.com',
        port: 8080,
        type: 'PROXY',
        accepted: true,
        enabled: true,
        domains: [{ host: badHost, enabled: true }]
      }]
    });
    assert.strictEqual(res.ok, false, `${badHost} must be rejected`);
    assert.match(res.error, /only youtube\.com and twitch\.tv/i);

    const importRes = await h.handleConfigImport({
      settings: {
        schema: 'phantom-proxy-settings',
        version: 1,
        config: h.storage.config,
        proxyConfigs: [{
          id: 1,
          name: 'Keep Me',
          host: 'proxy.example.com',
          port: 8080,
          type: 'PROXY',
          accepted: true,
          enabled: true,
          domains: [{ host: badHost, enabled: true }]
        }]
      }
    });
    assert.strictEqual(importRes.ok, false, `${badHost} import must be rejected`);
  }
  assert.strictEqual(h.getSetCalls(), beforeSets);

  // Accepts youtube.com and twitch.tv (deduplicated)
  const validRes = await h.handleProxyConfigSet({
    proxyConfigs: [{
      id: 1,
      name: 'Keep Me',
      host: 'proxy.example.com',
      port: 8080,
      type: 'PROXY',
      accepted: true,
      enabled: true,
      domains: [
        { host: 'youtube.com', enabled: true },
        { host: 'twitch.tv', enabled: true },
        { host: 'youtube.com', enabled: true }
      ]
    }]
  });
  assert.strictEqual(validRes.ok, true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(h.storage.proxyConfigs[0].domains)), [
    { host: 'youtube.com', enabled: true },
    { host: 'twitch.tv', enabled: true }
  ]);

  // Omitting type defaults stored protocol to HTTPS
  const defaultTypeRes = await h.handleProxyConfigSet({
    proxyConfigs: [{
      id: 2,
      name: 'Default Protocol',
      host: 'https-default.example.com',
      port: 8443,
      accepted: true,
      enabled: true,
      domains: [{ host: 'youtube.com', enabled: true }]
    }]
  });
  assert.strictEqual(defaultTypeRes.ok, true);
  assert.strictEqual(h.storage.proxyConfigs[0].type, 'HTTPS');
});

test('Security Hardening - manifest omits content_scripts, DNR, and web_accessible_resources', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  assert.strictEqual(manifest.manifest_version, 3);
  assert.strictEqual(manifest.content_scripts, undefined);
  assert.strictEqual(manifest.declarative_net_request, undefined);
  assert.strictEqual(manifest.web_accessible_resources, undefined);
});

test('Security Hardening - deep pass regressions (duplicate IDs, 100-cap, SOCKS creds, type/IPv4/domains validation, partial import defaults, crypto)', async () => {
  const h = loadHandlers({
    storage: {
      config: undefined,
      proxyConfigs: [null, 'corrupt', {
        id: 1,
        name: 'Saved HTTP',
        host: 'proxy.example.com',
        port: 8080,
        type: 'PROXY',
        accepted: true,
        enabled: true,
        authIv: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        authCipher: [9, 8, 7],
        domains: [{ host: 'youtube.com', enabled: true }]
      }]
    }
  });

  // handleConfigGet merges defaults when storage config is missing
  const defaultCfg = await h.handleConfigGet();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(defaultCfg)), {
    enabled: true,
    globalProxyEnabled: false,
    globalProxyId: null,
    chromeServiceProxyBypass: true,
    webRtcLeakProtection: 'auto'
  });

  // handleProxyConfigGet & handleConfigExport tolerate corrupt storage entries without crashing
  const safeList = await h.handleProxyConfigGet();
  assert.strictEqual(safeList.length, 1);
  const safeExport = await h.handleConfigExport();
  assert.strictEqual(safeExport.proxyConfigs.length, 1);

  // Duplicate IDs rejected in PROXY_CONFIG_SET
  const dupRes = await h.handleProxyConfigSet({
    proxyConfigs: [
      { id: 1, host: 'a.example.com', port: 8080, type: 'HTTPS', accepted: true, enabled: true, domains: [] },
      { id: 1, host: 'b.example.com', port: 8080, type: 'HTTPS', accepted: true, enabled: true, domains: [] }
    ]
  });
  assert.strictEqual(dupRes.ok, false);
  assert.match(dupRes.error, /duplicate id/i);

  // Over 100 proxy configs rejected in PROXY_CONFIG_SET
  const overCap = Array.from({ length: 101 }, (_, i) => ({
    id: i + 1, host: `p${i}.example.com`, port: 8080, type: 'HTTPS', accepted: true, enabled: true, domains: []
  }));
  const capRes = await h.handleProxyConfigSet({ proxyConfigs: overCap });
  assert.strictEqual(capRes.ok, false);
  assert.match(capRes.error, /limit is 100/i);

  // Non-string type, non-array domains, and invalid numeric IPv4 rejected
  const badType = await h.handleProxyConfigSet({
    proxyConfigs: [{ id: 2, host: 'a.example.com', port: 8080, type: 123, accepted: true, domains: [] }]
  });
  assert.strictEqual(badType.ok, false);
  assert.match(badType.error, /invalid type/i);

  const badDomains = await h.handleProxyConfigSet({
    proxyConfigs: [{ id: 2, host: 'a.example.com', port: 8080, type: 'HTTPS', accepted: true, domains: 'youtube.com' }]
  });
  assert.strictEqual(badDomains.ok, false);
  assert.match(badDomains.error, /domains must be an array/i);

  const badIpv4 = await h.handleProxyConfigSet({
    proxyConfigs: [{ id: 2, host: '999.999.999.999', port: 8080, type: 'HTTPS', accepted: true, domains: [] }]
  });
  assert.strictEqual(badIpv4.ok, false);
  assert.match(badIpv4.error, /invalid host/i);

  // SOCKS5 rejects credentialAction: 'replace' and drops stale credentials on 'preserve'
  const socksReplace = await h.handleProxyConfigSet({
    proxyConfigs: [{
      id: 1, host: 'socks.example.com', port: 1080, type: 'SOCKS5', accepted: true, enabled: true, domains: [],
      credentialAction: 'replace', username: 'u', password: 'p'
    }]
  });
  assert.strictEqual(socksReplace.ok, false);
  assert.match(socksReplace.error, /SOCKS proxies do not support/i);

  const socksPreserve = await h.handleProxyConfigSet({
    proxyConfigs: [{
      id: 1, host: 'socks.example.com', port: 1080, type: 'SOCKS5', accepted: true, enabled: true, domains: [],
      credentialAction: 'preserve'
    }]
  });
  assert.strictEqual(socksPreserve.ok, true);
  assert.strictEqual('authIv' in h.storage.proxyConfigs[0], false);
  assert.strictEqual('authCipher' in h.storage.proxyConfigs[0], false);

  // Partial config backup fills in DEFAULT_CONFIG instead of wiping missing keys
  const partialImport = await h.handleConfigImport({
    settings: {
      schema: 'phantom-proxy-settings',
      version: 1,
      config: { enabled: false },
      proxyConfigs: []
    }
  });
  assert.strictEqual(partialImport.ok, true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(h.storage.config)), {
    enabled: false,
    globalProxyEnabled: false,
    globalProxyId: null,
    chromeServiceProxyBypass: true,
    webRtcLeakProtection: 'auto'
  });

  // crypto.js concurrent derivation + malformed decrypt inputs return null cleanly
  const { encryptAuth, decryptAuth } = loadModule('extension/core/crypto.js');
  const [e1, e2] = await Promise.all([encryptAuth('u1', 'p1'), encryptAuth('u2', 'p2')]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(await decryptAuth(e1.iv, e1.ciphertext))), { username: 'u1', password: 'p1' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(await decryptAuth(e2.iv, e2.ciphertext))), { username: 'u2', password: 'p2' });
  assert.strictEqual(await decryptAuth('bad-iv', [1, 2, 3]), null);
  assert.strictEqual(await decryptAuth([1, 2, 3], [4, 5, 6]), null);
});
