const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const healthJsCode = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background', 'health.js'), 'utf8')
  .replace(/import\s*\{[\s\S]*?getWebRtcLeakProtectionStatus,[\s\S]*?syncWebRtcLeakProtection[\s\S]*?\}\s*from\s*'\.\/webrtc\.js';/, `
    var getWebRtcLeakProtectionStatus = globalThis._mockGetWebRtcLeakProtectionStatus;
    var syncWebRtcLeakProtection = globalThis._mockSyncWebRtcLeakProtection;
  `)
  .replace("import { getProxyRoutingStatus } from './proxy.js';", 'var getProxyRoutingStatus = globalThis._mockGetProxyRoutingStatus;')
  .replace(/^export\s+/gm, '')
  + '\nglobalThis.__healthExports = { getHealthStatus };\n';

const diagnosticsJsCode = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background', 'diagnostics.js'), 'utf8')
  .replace(/^export\s+/gm, '')
  + '\nglobalThis.__diagnosticsExports = { recordHealthDiagnostic, clearHealthDiagnostic };\n';

function loadHealthSandbox(options = {}) {
  const storage = {
    config: {
      enabled: true,
      globalProxyEnabled: false,
      globalProxyId: null,
      chromeServiceProxyBypass: true,
      webRtcLeakProtection: 'auto'
    },
    proxyConfigs: [],
    healthDiagnostics: {},
    ...options.storage
  };

  const activeProxyConfigs = (storage.proxyConfigs || []).filter(proxy =>
    proxy?.accepted === true && proxy?.enabled !== false
  );
  const hasValidGlobalProxy = storage.config?.globalProxyEnabled === true &&
    activeProxyConfigs.some(proxy => proxy.id === storage.config?.globalProxyId);
  const requestedWebRtcMode = ['off', 'auto', 'balanced', 'strict'].includes(storage.config?.webRtcLeakProtection)
    ? storage.config.webRtcLeakProtection
    : 'auto';
  const defaultWebRtcRequested = requestedWebRtcMode === 'strict' ||
    requestedWebRtcMode === 'balanced' ||
    (requestedWebRtcMode === 'auto' && hasValidGlobalProxy);
  const defaultWebRtcEnabled = storage.config?.enabled !== false && defaultWebRtcRequested;
  const suppliedWebRtcStatus = options.webrtcStatus || {};
  const desiredWebRtcValue = requestedWebRtcMode === 'balanced'
    ? 'default_public_interface_only'
    : (defaultWebRtcRequested ? 'disable_non_proxied_udp' : null);

  const webrtcStatus = {
    available: true,
    mode: requestedWebRtcMode,
    requestedMode: requestedWebRtcMode,
    requested: defaultWebRtcRequested,
    enabled: defaultWebRtcEnabled,
    masterEnabled: storage.config?.enabled !== false,
    desiredAction: defaultWebRtcEnabled ? 'set' : 'clear',
    value: defaultWebRtcEnabled ? desiredWebRtcValue : 'default',
    levelOfControl: defaultWebRtcEnabled ? 'controlled_by_this_extension' : 'controllable_by_this_extension',
    controllable: true,
    controlledByThisExtension: defaultWebRtcEnabled,
    effective: defaultWebRtcEnabled,
    released: !defaultWebRtcEnabled,
    protected: defaultWebRtcEnabled && desiredWebRtcValue === 'disable_non_proxied_udp',
    partial: defaultWebRtcEnabled && desiredWebRtcValue === 'default_public_interface_only',
    recommended: defaultWebRtcRequested,
    error: null,
    ...suppliedWebRtcStatus
  };

  const webrtcSyncResult = options.webrtcSyncResult || {
    ok: true,
    stale: false,
    available: webrtcStatus.available
  };

  const defaultRequestedProxyRoutes = activeProxyConfigs.some(proxy =>
    (Array.isArray(proxy.domains) && proxy.domains.some(domain => domain?.enabled !== false)) ||
    (hasValidGlobalProxy && proxy.id === storage.config?.globalProxyId)
  );
  const proxyRuntimeStatus = {
    available: true,
    levelOfControl: defaultRequestedProxyRoutes ? 'controlled_by_this_extension' : 'controllable_by_this_extension',
    controlledByThisExtension: defaultRequestedProxyRoutes && storage.config?.enabled !== false,
    conflict: false,
    requested: {
      active: storage.config?.enabled !== false && defaultRequestedProxyRoutes,
      routeCount: defaultRequestedProxyRoutes ? 1 : 0,
      global: storage.config?.enabled !== false && hasValidGlobalProxy,
      test: false
    },
    effective: {
      active: storage.config?.enabled !== false && defaultRequestedProxyRoutes,
      routeCount: defaultRequestedProxyRoutes && storage.config?.enabled !== false ? 1 : 0,
      global: storage.config?.enabled !== false && hasValidGlobalProxy
    },
    mode: defaultRequestedProxyRoutes && storage.config?.enabled !== false ? 'pac_script' : 'system',
    error: null,
    ...options.proxyStatus
  };

  const chrome = {
    runtime: {
      getManifest: () => ({
        version: '1.0.0',
        minimum_chrome_version: '122'
      })
    },
    storage: {
      local: {
        get: async keys => {
          if (options.onStorageGet) options.onStorageGet(keys, storage);
          if (typeof keys === 'string') return { [keys]: storage[keys] };
          if (Array.isArray(keys)) {
            return Object.fromEntries(keys.map(k => [k, storage[k]]));
          }
          return { ...storage };
        }
      }
    }
  };

  const sandbox = {
    chrome,
    console,
    _mockGetWebRtcLeakProtectionStatus: async () => ({ ...webrtcStatus }),
    _mockSyncWebRtcLeakProtection: async () => ({ ...webrtcSyncResult }),
    _mockGetProxyRoutingStatus: async () => ({ ...proxyRuntimeStatus })
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(healthJsCode, sandbox);
  return { ...sandbox.__healthExports, storage };
}

test('Health status reports healthy, disabled, conflict, incomplete release, and omits secrets', async (t) => {
  await t.test('returns healthy when default config and no issues exist', async () => {
    const sandbox = loadHealthSandbox();
    const health = await sandbox.getHealthStatus();
    assert.strictEqual(health.overall.status, 'healthy');
    assert.strictEqual(health.manifest.version, '1.0.0');
    assert.strictEqual(health.manifest.minimumChromeVersion, '122');
    assert.strictEqual(health.master.enabled, true);
    assert.strictEqual(health.overall.issues.length, 0);
  });

  await t.test('master disabled returns overall disabled and paused proxy without mismatch warnings', async () => {
    const sandbox = loadHealthSandbox({
      storage: {
        config: {
          enabled: false,
          globalProxyEnabled: true,
          globalProxyId: 7,
          webRtcLeakProtection: 'auto'
        },
        proxyConfigs: [{
          id: 7,
          name: 'SecretProxy',
          host: 'secret-proxy.example.com',
          port: 8443,
          type: 'HTTPS',
          accepted: true,
          enabled: true,
          authIv: [1, 2, 3],
          authCipher: [4, 5, 6],
          domains: [{ host: 'youtube.com', enabled: true }]
        }]
      }
    });

    const health = await sandbox.getHealthStatus();
    assert.strictEqual(health.overall.status, 'disabled');
    assert.strictEqual(health.master.enabled, false);
    assert.strictEqual(health.proxy.requestedRouting, true);
    assert.strictEqual(health.proxy.effectiveRouting, false);
    assert.strictEqual(health.proxy.conflict, false);
    assert.strictEqual(health.webrtc.requested, true);
    assert.strictEqual(health.webrtc.enabled, false);

    // Must never leak hosts, credentials, or auth fields
    const serialized = JSON.stringify(health);
    assert.doesNotMatch(serialized, /secret-proxy\.example\.com|SecretProxy|authIv|authCipher/);
  });

  await t.test('external proxy controller conflict degrades overall health', async () => {
    const sandbox = loadHealthSandbox({
      storage: {
        config: { enabled: true, globalProxyEnabled: false, globalProxyId: null },
        proxyConfigs: [{
          id: 1,
          host: 'proxy.example.com',
          port: 8080,
          type: 'PROXY',
          accepted: true,
          enabled: true,
          domains: [{ host: 'twitch.tv', enabled: true }]
        }]
      },
      proxyStatus: {
        levelOfControl: 'controlled_by_other_extensions',
        controlledByThisExtension: false,
        conflict: true,
        requested: { active: true, routeCount: 1, global: false, test: false },
        effective: { active: false, routeCount: 0, global: false },
        mode: 'fixed_servers',
        error: null
      }
    });

    const health = await sandbox.getHealthStatus();
    assert.strictEqual(health.overall.status, 'degraded');
    assert.strictEqual(health.proxy.requestedRouting, true);
    assert.strictEqual(health.proxy.effectiveRouting, false);
    assert.strictEqual(health.proxy.conflict, true);
    assert.ok(health.overall.issues.some(i => i.area === 'proxy' && /controlled elsewhere/i.test(i.message)));
  });

  await t.test('suppresses cached proxyControl diagnostic so one conflict does not appear twice', async () => {
    const sandbox = loadHealthSandbox({
      storage: {
        config: { enabled: true },
        proxyConfigs: [{
          id: 1,
          host: 'proxy.example.com',
          port: 8080,
          type: 'PROXY',
          accepted: true,
          enabled: true,
          domains: [{ host: 'youtube.com', enabled: true }]
        }],
        healthDiagnostics: {
          proxyControl: {
            area: 'proxy',
            severity: 'warning',
            message: 'Duplicate cached diagnostic'
          }
        }
      },
      proxyStatus: {
        levelOfControl: 'controlled_by_other_extensions',
        controlledByThisExtension: false,
        conflict: true,
        requested: { active: true, routeCount: 1, global: false, test: false },
        effective: { active: false, routeCount: 0, global: false }
      }
    });

    const health = await sandbox.getHealthStatus();
    const proxyIssues = health.overall.issues.filter(i => i.area === 'proxy');
    assert.strictEqual(proxyIssues.length, 1);
  });

  await t.test('master-off lingering WebRTC or proxy ownership is reported as incomplete release', async () => {
    const sandbox = loadHealthSandbox({
      storage: {
        config: { enabled: false, webRtcLeakProtection: 'off' }
      },
      proxyStatus: {
        levelOfControl: 'controlled_by_this_extension',
        controlledByThisExtension: true,
        requested: { active: false, routeCount: 0, global: false, test: false },
        effective: { active: false, routeCount: 0, global: false },
        error: 'Chrome still reports a Phantom Proxy-controlled PAC route after release'
      },
      webrtcStatus: {
        requested: false,
        enabled: false,
        controlledByThisExtension: true,
        levelOfControl: 'controlled_by_this_extension',
        effective: false,
        released: false
      }
    });

    const health = await sandbox.getHealthStatus();
    assert.strictEqual(health.overall.status, 'disabled');
    assert.ok(health.overall.issues.some(i => i.area === 'proxy' && /released/i.test(i.message)));
    assert.ok(health.overall.issues.some(i => i.area === 'webrtc' && /remains controlled/i.test(i.message)));
  });

  await t.test('external WebRTC control degrades overall health', async () => {
    const sandbox = loadHealthSandbox({
      storage: {
        config: { enabled: true, webRtcLeakProtection: 'strict' }
      },
      webrtcStatus: {
        available: true,
        mode: 'strict',
        requestedMode: 'strict',
        requested: true,
        enabled: true,
        controllable: false,
        controlledByThisExtension: false,
        levelOfControl: 'controlled_by_other_extensions',
        effective: true,
        error: 'WebRTC privacy setting is controlled elsewhere'
      }
    });

    const health = await sandbox.getHealthStatus();
    assert.strictEqual(health.overall.status, 'degraded');
    assert.ok(health.overall.issues.some(i => i.area === 'webrtc' && /controlled/i.test(i.message)));
  });
  await t.test('routedDomainCount excludes hidden domains on the active Global Fallback proxy', async () => {
    const sandbox = loadHealthSandbox({
      storage: {
        config: { enabled: true, globalProxyEnabled: true, globalProxyId: 1, webRtcLeakProtection: 'auto' },
        proxyConfigs: [
          {
            id: 1,
            host: 'global.example.com',
            port: 8443,
            type: 'HTTPS',
            accepted: true,
            enabled: true,
            domains: [{ host: 'youtube.com', enabled: true }, { host: 'twitch.tv', enabled: true }]
          },
          {
            id: 2,
            host: 'yt.example.com',
            port: 8443,
            type: 'HTTPS',
            accepted: true,
            enabled: true,
            domains: [{ host: 'youtube.com', enabled: true }]
          }
        ]
      }
    });
    const health = await sandbox.getHealthStatus();
    assert.strictEqual(health.proxy.routedDomainCount, 1);
  });
});

test('health diagnostics serialize concurrent storage updates and sanitize host/URL text', async () => {
  const storage = { healthDiagnostics: {} };
  const chrome = {
    storage: {
      local: {
        get: async key => ({ [key]: structuredClone(storage[key]) }),
        set: async values => Object.assign(storage, structuredClone(values))
      }
    }
  };
  const sandbox = { chrome, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(diagnosticsJsCode, sandbox);

  await Promise.all([
    sandbox.__diagnosticsExports.recordHealthDiagnostic('first', {
      area: 'proxy',
      severity: 'warning',
      message: 'Failed reaching https://secret.example.com/path via proxy.internal.net and 203.0.113.55:8080 or socks5://10.0.0.1:1080'
    }),
    sandbox.__diagnosticsExports.recordHealthDiagnostic('second', {
      area: 'webrtc',
      severity: 'error',
      message: 'WebRTC error'
    })
  ]);

  assert.ok(storage.healthDiagnostics.first);
  assert.ok(storage.healthDiagnostics.second);
  assert.doesNotMatch(storage.healthDiagnostics.first.message, /secret\.example\.com|proxy\.internal\.net|203\.0\.113\.55|10\.0\.0\.1|socks5:/);
  assert.match(storage.healthDiagnostics.first.message, /\[url\]/);
  assert.match(storage.healthDiagnostics.first.message, /\[host\]/);

  await sandbox.__diagnosticsExports.clearHealthDiagnostic('first');
  assert.strictEqual(storage.healthDiagnostics.first, undefined);
  assert.ok(storage.healthDiagnostics.second);
});
