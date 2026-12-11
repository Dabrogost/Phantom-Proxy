const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const EXPECTED_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; object-src 'none';";

function readUi(relPath) {
  return fs.readFileSync(path.join(ROOT, 'extension', relPath), 'utf8');
}

function flushUi() {
  return new Promise(resolve => setTimeout(resolve, 25));
}

function createUiPage(pageType, {
  config = {
    enabled: true,
    globalProxyEnabled: false,
    globalProxyId: null,
    chromeServiceProxyBypass: true,
    webRtcLeakProtection: 'auto'
  },
  proxies = [],
  health = {
    manifest: { version: '1.0.0', minimumChromeVersion: '122' },
    master: { enabled: true },
    proxy: {
      configuredCount: 0,
      acceptedCount: 0,
      routedDomainCount: 0,
      requestedRouting: false,
      effectiveRouting: false,
      effectiveGlobalProxy: false,
      effectiveRouteCount: 0,
      levelOfControl: 'controllable_by_this_extension',
      conflict: false,
      error: null
    },
    webrtc: {
      available: true,
      mode: 'auto',
      requestedMode: 'auto',
      requested: false,
      enabled: false,
      value: 'default',
      levelOfControl: 'controllable_by_this_extension',
      controlledByThisExtension: false,
      effective: false,
      protected: false,
      partial: false
    },
    overall: { status: 'healthy', issues: [] }
  },
  onMessage,
  confirmResult = true
} = {}) {
  const html = readUi(`ui/${pageType}.html`);
  const dom = new JSDOM(html, {
    url: `chrome-extension://test-extension-id/ui/${pageType}.html`,
    runScripts: 'outside-only'
  });
  const { window } = dom;
  const messages = [];
  let confirmCalls = 0;
  let openOptionsCalls = 0;
  const createdObjectUrls = [];
  const storageListeners = [];

  window.confirm = () => {
    confirmCalls++;
    return typeof confirmResult === 'function' ? confirmResult(confirmCalls) : confirmResult;
  };
  window.URL.createObjectURL = blob => {
    createdObjectUrls.push(blob);
    return 'blob:phantom-proxy-export';
  };
  window.URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = () => {};

  window.chrome = {
    storage: {
      onChanged: {
        addListener: fn => { storageListeners.push(fn); }
      }
    },
    runtime: {
      getURL: p => `chrome-extension://test-extension-id/${p}`,
      openOptionsPage: () => { openOptionsCalls++; },
      sendMessage: async msg => {
        messages.push(JSON.parse(JSON.stringify(msg)));
        if (onMessage) {
          const custom = await onMessage(msg, messages);
          if (custom !== undefined) return custom;
        }
        switch (msg.type) {
          case 'CONFIG_GET':
            return structuredClone(config);
          case 'CONFIG_SET':
            if (msg.config && typeof msg.config === 'object') {
              Object.assign(config, msg.config);
            }
            if (msg.globalAuth && typeof msg.globalAuth === 'object') {
              const action = msg.globalAuth.action || 'preserve';
              if (action === 'replace') {
                config.hasGlobalAuth = true;
                config.globalAuthEnabled = msg.globalAuth.enabled !== false;
              } else if (action === 'clear') {
                config.hasGlobalAuth = false;
                config.globalAuthEnabled = false;
              } else if (action === 'preserve') {
                config.globalAuthEnabled = Boolean(config.hasGlobalAuth && (msg.globalAuth.enabled ?? config.globalAuthEnabled));
              }
              return {
                ok: true,
                hasGlobalAuth: Boolean(config.hasGlobalAuth),
                globalAuthEnabled: Boolean(config.globalAuthEnabled)
              };
            }
            return { ok: true };
          case 'PROXY_CONFIG_GET':
            return structuredClone(proxies);
          case 'PROXY_CONFIG_SET':
            proxies.splice(0, proxies.length, ...structuredClone(msg.proxyConfigs));
            return { ok: true, storedCount: proxies.length, droppedCount: 0, errors: [] };
          case 'PROXY_TEST':
            return { ok: true, proxyId: msg.proxyId, ip: '203.0.113.99', providerId: 'ipify' };
          case 'HEALTH_GET':
            return structuredClone(health);
          case 'CONFIG_EXPORT':
            return {
              schema: 'phantom-proxy-settings',
              version: 1,
              exportedAt: 123456,
              config: structuredClone(config),
              proxyConfigs: structuredClone(proxies).map(({ authIv, authCipher, ...rest }) => rest)
            };
          case 'CONFIG_IMPORT':
            return { ok: true, imported: { configKeys: 5, proxyConfigs: msg.settings?.proxyConfigs?.length || 0 } };
          default:
            return { ok: false, error: 'Unknown message' };
        }
      }
    }
  };

  window.eval(readUi('core/messaging.js'));
  window.eval(readUi('ui/ui-helpers.js'));
  window.eval(readUi(`ui/${pageType}.js`));

  return {
    dom,
    window,
    document: window.document,
    messages,
    createdObjectUrls,
    getConfirmCalls: () => confirmCalls,
    getOpenOptionsCalls: () => openOptionsCalls,
    emitStorageChange: (changes, area = 'local') => {
      for (const fn of storageListeners) fn(changes, area);
    },
    boot: async () => {
      window.document.dispatchEvent(new window.Event('DOMContentLoaded', { bubbles: true }));
      await flushUi();
    }
  };
}

test('HTML pages enforce strict CSP and avoid inline scripts/styles', () => {
  for (const page of ['popup', 'settings']) {
    const html = readUi(`ui/${page}.html`);
    const dom = new JSDOM(html);
    const csp = dom.window.document.querySelector('meta[http-equiv="Content-Security-Policy"]');
    assert.ok(csp, `${page}.html must include CSP meta tag`);
    assert.strictEqual(csp.getAttribute('content'), EXPECTED_CSP);
    assert.strictEqual(dom.window.document.querySelectorAll('script:not([src])').length, 0);
  }
});

test('Settings UI - credential safety (no password hydration, replace/preserve/clear, SOCKS hiding)', async () => {
  const page = createUiPage('settings', {
    proxies: [{
      id: 1,
      name: 'Auth Node',
      host: 'proxy.example.com',
      port: 8080,
      type: 'PROXY',
      accepted: true,
      enabled: true,
      hasCredentials: true,
      domains: [{ host: 'youtube.com', enabled: true }]
    }]
  });
  await page.boot();

  const card = page.document.querySelector('.proxy-card');
  const userInput = card.querySelector('.proxy-user');
  const passInput = card.querySelector('.proxy-pass');
  assert.strictEqual(userInput.value, '');
  assert.strictEqual(passInput.value, '');
  assert.strictEqual(passInput.placeholder, 'Password saved');

  // Edit and save without touching password -> credentialAction: 'preserve'
  card.querySelector('.proxy-edit-btn').click();
  card.querySelector('.proxy-name').value = 'Renamed Node';
  card.querySelector('.proxy-accept-btn').click();
  await flushUi();

  const preserveCall = page.messages.findLast(m => m.type === 'PROXY_CONFIG_SET');
  assert.strictEqual(preserveCall.proxyConfigs[0].credentialAction, 'preserve');
  assert.strictEqual('password' in preserveCall.proxyConfigs[0], false);

  // Partial credentials rejected on client before sending
  const card2 = page.document.querySelector('.proxy-card');
  card2.querySelector('.proxy-edit-btn').click();
  card2.querySelector('.proxy-user').value = 'only-user';
  card2.querySelector('.proxy-pass').value = '';
  const beforeCount = page.messages.length;
  card2.querySelector('.proxy-accept-btn').click();
  await flushUi();
  assert.strictEqual(page.messages.length, beforeCount);
  assert.match(card2.querySelector('.proxy-error').textContent, /both username and password/i);

  // Full credentials -> credentialAction: 'replace' and inputs cleared after save
  card2.querySelector('.proxy-pass').value = 'secret-pass';
  card2.querySelector('.proxy-accept-btn').click();
  await flushUi();
  const replaceCall = page.messages.findLast(m => m.type === 'PROXY_CONFIG_SET');
  assert.strictEqual(replaceCall.proxyConfigs[0].credentialAction, 'replace');
  assert.strictEqual(replaceCall.proxyConfigs[0].username, 'only-user');
  assert.strictEqual(replaceCall.proxyConfigs[0].password, 'secret-pass');
  const card3 = page.document.querySelector('.proxy-card');
  assert.strictEqual(card3.querySelector('.proxy-user').value, '');
  assert.strictEqual(card3.querySelector('.proxy-pass').value, '');

  // Switch to SOCKS5 hides/disables credential inputs and confirms clearing saved credentials
  card3.querySelector('.proxy-edit-btn').click();
  const typeSelect = card3.querySelector('.proxy-type');
  typeSelect.value = 'SOCKS5';
  typeSelect.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  assert.strictEqual(page.getConfirmCalls(), 1);
  assert.strictEqual(card3.querySelector('.proxy-user').disabled, true);
  assert.strictEqual(card3.querySelector('.proxy-pass').disabled, true);
  assert.strictEqual(card3.querySelector('.proxy-auth-note').classList.contains('is-hidden'), false);
  card3.querySelector('.proxy-accept-btn').click();
  await flushUi();
  const socksCall = page.messages.findLast(m => m.type === 'PROXY_CONFIG_SET');
  assert.strictEqual(socksCall.proxyConfigs[0].credentialAction, 'clear');
});

test('Popup & Settings UI - XSS safety renders malicious values as plain text', async () => {
  const xssName = '<img src=x onerror=window.__xss=1>';
  const xssIp = '<script>window.__xss=2</script>';

  const settingsPage = createUiPage('settings', {
    proxies: [{
      id: 1,
      name: xssName,
      host: 'proxy.example.com',
      port: 8080,
      type: 'PROXY',
      accepted: true,
      enabled: true,
      hasCredentials: false,
      domains: [{ host: 'youtube.com', enabled: true }]
    }],
    onMessage: async msg => {
      if (msg.type === 'PROXY_TEST') {
        return { ok: false, error: '<svg onload=window.__xss=3>' };
      }
    }
  });
  await settingsPage.boot();
  assert.strictEqual(settingsPage.document.querySelectorAll('img:not(.brand-icon), svg, script:not([src])').length, 0);
  assert.strictEqual(settingsPage.document.querySelector('.proxy-title').textContent, xssName);
  assert.match(settingsPage.document.querySelector('.proxy-status-text').textContent, /<svg onload=window\.__xss=3>/);

  const popupPage = createUiPage('popup', {
    proxies: [{
      id: 1,
      name: xssName,
      host: 'proxy.example.com',
      port: 8080,
      type: 'PROXY',
      accepted: true,
      enabled: true,
      hasCredentials: false,
      domains: []
    }],
    onMessage: async msg => {
      if (msg.type === 'PROXY_TEST') return { ok: true, proxyId: 1, ip: xssIp };
    }
  });
  await popupPage.boot();
  assert.strictEqual(popupPage.document.querySelectorAll('img:not(.brand-icon), script:not([src])').length, 0);
  assert.strictEqual(popupPage.document.querySelector('.proxy-title').textContent, xssName);
  assert.ok(popupPage.document.querySelector('.proxy-status-text').textContent.includes(xssIp));
});

test('Settings UI - YouTube & Twitch Smart-Link toggles plus custom direct addresses without auto-expansion', async () => {
  let failSave = false;
  const page = createUiPage('settings', {
    proxies: [{
      id: 1,
      name: 'Stream Proxy',
      host: 'https://proxy.example.com:8443',
      port: 8443,
      type: 'HTTPS',
      accepted: true,
      enabled: true,
      hasCredentials: false,
      domains: []
    }],
    onMessage: async msg => {
      if (msg.type === 'PROXY_CONFIG_SET' && failSave) {
        return { ok: false, error: 'Simulated save error' };
      }
    }
  });
  await page.boot();

  const card = page.document.querySelector('.proxy-card');
  const ytToggle = card.querySelector('.route-toggle--youtube');
  const twToggle = card.querySelector('.route-toggle--twitch');
  const domainInput = card.querySelector('.proxy-domain-input');
  const addDomainBtn = card.querySelector('.proxy-add-domain-btn');
  assert.ok(ytToggle);
  assert.ok(twToggle);
  assert.ok(domainInput);
  assert.ok(addDomainBtn);

  const badges = [...card.querySelectorAll('.smart-link-badge')].map(b => b.textContent);
  assert.deepStrictEqual(badges, ['YouTube Smart-Link', 'Twitch Split-Tunnel']);

  // Enable YouTube
  ytToggle.checked = true;
  ytToggle.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await flushUi();
  let lastSave = page.messages.findLast(m => m.type === 'PROXY_CONFIG_SET');
  assert.deepStrictEqual(lastSave.proxyConfigs[0].domains, [{ host: 'youtube.com', enabled: true }]);
  assert.match(card.querySelector('.proxy-status-text').textContent, /^ROUTING YOUTUBE/);

  // Typing twitch.tv into Custom addresses activates the Twitch toggle instead of creating a duplicate chip
  domainInput.value = 'https://twitch.tv/directory';
  addDomainBtn.click();
  await flushUi();
  assert.strictEqual(card.querySelector('.route-toggle--twitch').checked, true);
  assert.strictEqual(card.querySelectorAll('.custom-domain-chip').length, 0);
  lastSave = page.messages.findLast(m => m.type === 'PROXY_CONFIG_SET');
  assert.deepStrictEqual(lastSave.proxyConfigs[0].domains, [
    { host: 'youtube.com', enabled: true },
    { host: 'twitch.tv', enabled: true }
  ]);
  assert.match(card.querySelector('.proxy-status-text').textContent, /^ROUTING YOUTUBE & TWITCH/);

  // Add a custom address (URL normalized to hostname) and verify NO Smart-Link badge is added to it
  domainInput.value = 'https://custom.example.org:8443/watch?v=1';
  addDomainBtn.click();
  await flushUi();
  lastSave = page.messages.findLast(m => m.type === 'PROXY_CONFIG_SET');
  assert.deepStrictEqual(lastSave.proxyConfigs[0].domains, [
    { host: 'youtube.com', enabled: true },
    { host: 'twitch.tv', enabled: true },
    { host: 'custom.example.org', enabled: true }
  ]);
  assert.deepStrictEqual([...card.querySelectorAll('.custom-domain-host')].map(n => n.textContent), ['custom.example.org']);
  assert.strictEqual(card.querySelectorAll('.smart-link-badge').length, 2);
  assert.match(card.querySelector('.proxy-status-text').textContent, /^ROUTING YOUTUBE, TWITCH \+ 1 CUSTOM/);

  // Toggling YouTube OFF preserves custom addresses!
  const ytToggleAfter = card.querySelector('.route-toggle--youtube');
  ytToggleAfter.checked = false;
  ytToggleAfter.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await flushUi();
  lastSave = page.messages.findLast(m => m.type === 'PROXY_CONFIG_SET');
  assert.deepStrictEqual(lastSave.proxyConfigs[0].domains, [
    { host: 'twitch.tv', enabled: true },
    { host: 'custom.example.org', enabled: true }
  ]);

  // Duplicate custom domain is rejected on client
  domainInput.value = 'custom.example.org';
  const beforeDupCount = page.messages.length;
  addDomainBtn.click();
  await flushUi();
  assert.strictEqual(page.messages.length, beforeDupCount);
  assert.match(card.querySelector('.proxy-error').textContent, /already added/i);

  // Removing custom address rolls back on save failure, then succeeds when healthy
  failSave = true;
  card.querySelector('.custom-domain-remove-btn').click();
  await flushUi();
  assert.strictEqual(card.querySelectorAll('.custom-domain-chip').length, 1);
  assert.match(card.querySelector('.proxy-error').textContent, /Simulated save error/);
  failSave = false;

  card.querySelector('.custom-domain-remove-btn').click();
  await flushUi();
  assert.strictEqual(card.querySelectorAll('.custom-domain-chip').length, 0);

  // New proxy defaults to HTTPS and normalizes inline host:port on save
  page.document.getElementById('addProxyBtn').click();
  const newCard = page.document.querySelectorAll('.proxy-card')[1];
  assert.strictEqual(newCard.querySelector('.proxy-type').value, 'HTTPS');
  newCard.querySelector('.proxy-host').value = 'https://new.proxy.example:9090/path';
  newCard.querySelector('.proxy-accept-btn').click();
  await flushUi();
  const addSave = page.messages.findLast(m => m.type === 'PROXY_CONFIG_SET');
  assert.strictEqual(addSave.proxyConfigs[1].type, 'HTTPS');
  assert.strictEqual(addSave.proxyConfigs[1].host, 'new.proxy.example');
  assert.strictEqual(addSave.proxyConfigs[1].port, '9090');
});

test('Settings UI - enable toggle independent of Global Fallback, service hiding, confirm, and rollback', async () => {
  let failConfigSet = false;
  const page = createUiPage('settings', {
    proxies: [{
      id: 1,
      name: 'Node 1',
      host: 'proxy.example.com',
      port: 8080,
      type: 'PROXY',
      accepted: true,
      enabled: true,
      hasCredentials: false,
      domains: [{ host: 'youtube.com', enabled: true }]
    }],
    onMessage: async msg => {
      if (msg.type === 'CONFIG_SET' && failConfigSet) {
        return { ok: false, error: 'Simulated config error' };
      }
    }
  });
  await page.boot();

  const card = page.document.querySelector('.proxy-card');
  const globalBtn = card.querySelector('.proxy-global-btn');
  const enabledToggle = card.querySelector('.proxy-enabled-toggle');
  const routingSection = card.querySelector('.routing-section');

  // Enabling global requires confirm and hides YouTube/Twitch and custom address controls
  globalBtn.click();
  await flushUi();
  assert.strictEqual(page.getConfirmCalls(), 1);
  assert.strictEqual(globalBtn.classList.contains('is-active'), true);
  assert.strictEqual(routingSection.classList.contains('is-hidden'), true);

  // Disabling per-proxy switch does NOT clear Global Fallback selection
  enabledToggle.checked = false;
  enabledToggle.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await flushUi();
  assert.strictEqual(globalBtn.classList.contains('is-active'), true);
  assert.strictEqual(card.querySelector('.proxy-status-text').textContent, 'DISABLED');

  // Failed CONFIG_SET rolls back Global Fallback toggle
  failConfigSet = true;
  globalBtn.click();
  await flushUi();
  assert.strictEqual(globalBtn.classList.contains('is-active'), true);
  assert.match(card.querySelector('.proxy-error').textContent, /Simulated config error/);
});

test('Settings UI - Health panel renders paused, external conflict, and incomplete release states', async () => {
  const conflictPage = createUiPage('settings', {
    health: {
      manifest: { version: '1.0.0', minimumChromeVersion: '122' },
      master: { enabled: true },
      proxy: {
        configuredCount: 1,
        acceptedCount: 1,
        routedDomainCount: 1,
        requestedRouting: true,
        effectiveRouting: false,
        effectiveGlobalProxy: false,
        levelOfControl: 'controlled_by_other_extensions',
        conflict: true,
        error: null
      },
      webrtc: {
        available: true,
        mode: 'strict',
        requestedMode: 'strict',
        requested: true,
        enabled: true,
        value: 'disable_non_proxied_udp',
        levelOfControl: 'controlled_by_other_extensions',
        controllable: false,
        controlledByThisExtension: false,
        effective: true
      },
      overall: {
        status: 'degraded',
        issues: [{ severity: 'warning', area: 'proxy', message: 'Controlled elsewhere' }]
      }
    }
  });
  await conflictPage.boot();
  assert.strictEqual(conflictPage.document.getElementById('healthOverallBadge').textContent, 'Degraded');
  assert.match(conflictPage.document.getElementById('healthBody').textContent, /Controlled elsewhere/);

  const pausedReleasePage = createUiPage('settings', {
    config: { enabled: false },
    health: {
      manifest: { version: '1.0.0', minimumChromeVersion: '122' },
      master: { enabled: false },
      proxy: {
        configuredCount: 1,
        acceptedCount: 1,
        routedDomainCount: 1,
        requestedRouting: true,
        effectiveRouting: false,
        levelOfControl: 'controllable_by_this_extension',
        conflict: false,
        error: 'Release mismatch'
      },
      webrtc: {
        available: true,
        mode: 'auto',
        requestedMode: 'auto',
        requested: false,
        enabled: false,
        controlledByThisExtension: true,
        levelOfControl: 'controlled_by_this_extension',
        effective: false
      },
      overall: {
        status: 'disabled',
        issues: [{ severity: 'info', area: 'master', message: 'Phantom Proxy routing is disabled.' }]
      }
    }
  });
  await pausedReleasePage.boot();
  assert.strictEqual(pausedReleasePage.document.getElementById('healthOverallBadge').textContent, 'Disabled');
  assert.match(pausedReleasePage.document.getElementById('healthBody').textContent, /Release incomplete/);
});

test('Settings UI - Backup export and import flows', async () => {
  const page = createUiPage('settings');
  await page.boot();

  page.document.getElementById('exportSettingsBtn').click();
  await flushUi();
  assert.strictEqual(page.createdObjectUrls.length, 1);
  assert.match(page.document.getElementById('backupFeedback').textContent, /credentials omitted/i);

  const input = page.document.getElementById('importSettingsInput');
  Object.defineProperty(input, 'files', {
    value: [{
      text: async () => JSON.stringify({
        schema: 'phantom-proxy-settings',
        version: 1,
        config: { enabled: true, globalProxyEnabled: false, globalProxyId: null, chromeServiceProxyBypass: true, webRtcLeakProtection: 'auto' },
        proxyConfigs: []
      })
    }]
  });
  input.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await flushUi();
  assert.ok(page.messages.some(m => m.type === 'CONFIG_IMPORT'));
  assert.match(page.document.getElementById('backupFeedback').textContent, /Imported 0 proxy configuration/);
});

test('Popup UI - renders empty state, proxy cards, and handles Settings button', async () => {
  const emptyPopup = createUiPage('popup', { proxies: [] });
  await emptyPopup.boot();
  const addBtn = emptyPopup.document.querySelector('.empty-state button');
  assert.ok(addBtn);
  addBtn.click();
  assert.strictEqual(emptyPopup.getOpenOptionsCalls(), 1);

  const activePopup = createUiPage('popup', {
    proxies: [{
      id: 5,
      name: 'Twitch Node',
      host: 'twitch-proxy.example',
      port: 3128,
      type: 'PROXY',
      accepted: true,
      enabled: true,
      hasCredentials: true,
      domains: [{ host: 'twitch.tv', enabled: true }]
    }]
  });
  await activePopup.boot();
  assert.strictEqual(activePopup.document.querySelector('.proxy-title').textContent, 'Twitch Node');
  assert.strictEqual(activePopup.document.querySelector('.proxy-endpoint').textContent, 'twitch-proxy.example:3128');
  assert.strictEqual(
    activePopup.document.querySelector('.proxy-status-text').textContent,
    'ROUTING TWITCH (203.0.113.99)'
  );
  assert.match(activePopup.document.querySelector('.proxy-meta').textContent, /^HTTP · auth saved/);
});

test('Popup & Settings UI - Master-off pauses testing cleanly and resumes on re-enable', async () => {
  const baseProxy = {
    id: 10,
    name: 'Paused Node',
    host: 'proxy.example.com',
    port: 8443,
    type: 'HTTPS',
    accepted: true,
    enabled: true,
    hasCredentials: false,
    domains: [{ host: 'youtube.com', enabled: true }]
  };

  for (const pageType of ['popup', 'settings']) {
    const page = createUiPage(pageType, {
      config: {
        enabled: false,
        globalProxyEnabled: false,
        globalProxyId: null,
        chromeServiceProxyBypass: true,
        webRtcLeakProtection: 'auto'
      },
      proxies: [structuredClone(baseProxy)]
    });
    await page.boot();

    assert.strictEqual(page.document.getElementById('masterPausedBanner').classList.contains('is-hidden'), false);
    assert.strictEqual(page.messages.filter(m => m.type === 'PROXY_TEST').length, 0);
    assert.strictEqual(page.document.querySelector('.proxy-status-text').textContent, 'PAUSED (Master off)');
    const testBtnSelector = pageType === 'popup' ? '.proxy-test-btn' : '.proxy-refresh-btn';
    assert.strictEqual(page.document.querySelector(testBtnSelector).disabled, true);

    // Re-enable master routing -> banner hides and test runs
    const masterToggle = page.document.getElementById('masterToggle');
    masterToggle.checked = true;
    masterToggle.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    await flushUi();

    assert.strictEqual(page.document.getElementById('masterPausedBanner').classList.contains('is-hidden'), true);
    assert.strictEqual(page.messages.filter(m => m.type === 'PROXY_TEST').length, 1);
    assert.strictEqual(page.document.querySelector('.proxy-status-text').textContent, 'ROUTING YOUTUBE (203.0.113.99)');
    assert.strictEqual(page.document.querySelector(testBtnSelector).disabled, false);
  }
});

test('Settings UI - edit cancel, Escape key, client validation, scheme inference, in-place credential clear, and delete confirm', async () => {
  let confirmAnswer = false;
  const page = createUiPage('settings', {
    proxies: [{
      id: 21,
      name: 'Original Node',
      host: 'orig.example.com',
      port: 8443,
      type: 'HTTPS',
      accepted: true,
      enabled: true,
      hasCredentials: true,
      domains: [{ host: 'youtube.com', enabled: true }]
    }],
    confirmResult: () => confirmAnswer
  });
  await page.boot();

  const card = page.document.querySelector('.proxy-card');
  assert.strictEqual(card.querySelector('.badge--protocol').textContent, 'HTTPS');
  assert.strictEqual(card.querySelector('.badge--auth').classList.contains('is-hidden'), false);

  // Edit -> type unsaved changes -> Cancel restores values without sending PROXY_CONFIG_SET
  card.querySelector('.proxy-edit-btn').click();
  card.querySelector('.proxy-name').value = 'Unsaved Edit';
  card.querySelector('.proxy-host').value = 'changed.example.com';
  const beforeCancelMsgs = page.messages.length;
  card.querySelector('.proxy-cancel-edit-btn').click();
  await flushUi();
  assert.strictEqual(page.messages.length, beforeCancelMsgs);
  assert.strictEqual(card.querySelector('.proxy-input-group').classList.contains('is-hidden'), true);
  assert.strictEqual(card.querySelector('.proxy-active-group').classList.contains('is-hidden'), false);
  assert.strictEqual(card.querySelector('.proxy-name').value, 'Original Node');
  assert.strictEqual(card.querySelector('.proxy-host').value, 'orig.example.com');

  // Escape key closes editor and restores saved values
  card.querySelector('.proxy-edit-btn').click();
  card.querySelector('.proxy-host').value = 'escape-me.example';
  card.querySelector('.proxy-input-group').dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await flushUi();
  assert.strictEqual(card.querySelector('.proxy-input-group').classList.contains('is-hidden'), true);
  assert.strictEqual(card.querySelector('.proxy-host').value, 'orig.example.com');

  // Client-side validation rejects empty/invalid port without sending PROXY_CONFIG_SET
  card.querySelector('.proxy-edit-btn').click();
  card.querySelector('.proxy-port').value = '99999';
  const beforeInvalidMsgs = page.messages.length;
  card.querySelector('.proxy-accept-btn').click();
  await flushUi();
  assert.strictEqual(page.messages.length, beforeInvalidMsgs);
  assert.match(card.querySelector('.proxy-error').textContent, /1 and 65535/);

  // Clear credentials updates in place without closing editor or losing unsaved name edit
  card.querySelector('.proxy-name').value = 'Kept Draft Name';
  card.querySelector('.proxy-port').value = '8443';
  card.querySelector('.proxy-clear-credentials-btn').click();
  await flushUi();
  assert.strictEqual(card.querySelector('.proxy-input-group').classList.contains('is-hidden'), false);
  assert.strictEqual(card.querySelector('.proxy-name').value, 'Kept Draft Name');
  assert.strictEqual(card.querySelector('.proxy-clear-credentials-btn').classList.contains('is-hidden'), true);
  assert.strictEqual(card.querySelector('.badge--auth').classList.contains('is-hidden'), true);

  // Declining Delete confirmation keeps proxy intact
  confirmAnswer = false;
  card.querySelector('.proxy-del-server-btn').click();
  await flushUi();
  assert.strictEqual(page.document.querySelectorAll('.proxy-card').length, 1);

  // Scheme inference converts http:// -> PROXY and renders HTTP badge
  card.querySelector('.proxy-host').value = 'http://edge.example.com:8080';
  card.querySelector('.proxy-port').value = '';
  card.querySelector('.proxy-accept-btn').click();
  await flushUi();
  const savedCard = page.document.querySelector('.proxy-card');
  const lastSave = page.messages.findLast(m => m.type === 'PROXY_CONFIG_SET');
  assert.strictEqual(lastSave.proxyConfigs[0].type, 'PROXY');
  assert.strictEqual(lastSave.proxyConfigs[0].host, 'edge.example.com');
  assert.strictEqual(lastSave.proxyConfigs[0].port, '8080');
  assert.strictEqual(savedCard.querySelector('.badge--protocol').textContent, 'HTTP');
});

test('Popup UI - quick YouTube/Twitch pills, rollback on failure, Global hiding, and Health alert banner', async () => {
  let failSave = false;
  const page = createUiPage('popup', {
    proxies: [{
      id: 7,
      name: 'Quick Node',
      host: 'quick.example.com',
      port: 8443,
      type: 'HTTPS',
      accepted: true,
      enabled: true,
      hasCredentials: false,
      domains: [{ host: 'twitch.tv', enabled: true }]
    }],
    health: {
      manifest: { version: '1.0.0', minimumChromeVersion: '122' },
      master: { enabled: true },
      proxy: { conflict: true },
      webrtc: {},
      overall: {
        status: 'degraded',
        issues: [{ severity: 'warning', area: 'proxy', message: 'Another extension controls Chrome proxy settings.' }]
      }
    },
    onMessage: async msg => {
      if (msg.type === 'PROXY_CONFIG_SET' && failSave) {
        return { ok: false, error: 'Popup save denied' };
      }
    }
  });
  await page.boot();

  // Health alert banner surfaces degraded issues and Review button opens Settings
  const alertBanner = page.document.getElementById('healthAlertBanner');
  assert.strictEqual(alertBanner.classList.contains('is-hidden'), false);
  assert.match(page.document.getElementById('healthAlertText').textContent, /Another extension controls/);
  page.document.getElementById('healthAlertBtn').click();
  assert.strictEqual(page.getOpenOptionsCalls(), 1);

  const card = page.document.querySelector('.proxy-card');
  const ytPill = card.querySelector('.pill-btn--youtube');
  const twPill = card.querySelector('.pill-btn--twitch');
  assert.strictEqual(ytPill.getAttribute('aria-pressed'), 'false');
  assert.strictEqual(twPill.getAttribute('aria-pressed'), 'true');

  // Toggle YouTube on via popup pill
  ytPill.click();
  await flushUi();
  assert.strictEqual(ytPill.getAttribute('aria-pressed'), 'true');
  assert.strictEqual(ytPill.classList.contains('is-active'), true);
  assert.strictEqual(card.querySelector('.proxy-status-text').textContent, 'ROUTING YOUTUBE & TWITCH (203.0.113.99)');

  // Rollback pill state on save failure
  failSave = true;
  twPill.click();
  await flushUi();
  assert.strictEqual(twPill.getAttribute('aria-pressed'), 'true');
  assert.match(page.document.getElementById('popupFeedback').textContent, /Popup save denied/);
  failSave = false;

  // Enabling Global hides quick pills and shows global-active note
  card.querySelector('.proxy-global-btn').click();
  await flushUi();
  assert.strictEqual(card.querySelector('.popup-route-bar').classList.contains('is-hidden'), true);
  assert.strictEqual(card.querySelector('.global-active-note').classList.contains('is-hidden'), false);

  // Popup preserves custom domains when toggling YouTube/Twitch pills and displays +N custom badge
  const customPopup = createUiPage('popup', {
    proxies: [{
      id: 9,
      name: 'Hybrid Node',
      host: 'hybrid.example.com',
      port: 8443,
      type: 'HTTPS',
      accepted: true,
      enabled: true,
      hasCredentials: false,
      domains: [{ host: 'custom.example.org', enabled: true }]
    }]
  });
  await customPopup.boot();
  const hybridCard = customPopup.document.querySelector('.proxy-card');
  assert.strictEqual(hybridCard.querySelector('.popup-custom-badge').textContent, '+1 custom');
  assert.strictEqual(hybridCard.querySelector('.proxy-status-text').textContent, 'ROUTING 1 DOMAIN (203.0.113.99)');

  hybridCard.querySelector('.pill-btn--youtube').click();
  await flushUi();
  const hybridSave = customPopup.messages.findLast(m => m.type === 'PROXY_CONFIG_SET');
  assert.deepStrictEqual(hybridSave.proxyConfigs[0].domains, [
    { host: 'youtube.com', enabled: true },
    { host: 'custom.example.org', enabled: true }
  ]);
  assert.strictEqual(hybridCard.querySelector('.proxy-status-text').textContent, 'ROUTING YOUTUBE + 1 CUSTOM (203.0.113.99)');
});

test('UI async stability - stale test results are discarded, route precedence is highlighted, and external storage changes sync', async () => {
  // 1. Stale test race guard in Popup
  let testCall = 0;
  let resolveFirst;
  let resolveSecond;
  const racePopup = createUiPage('popup', {
    proxies: [{
      id: 1,
      name: 'Race Node',
      host: 'race.example.com',
      port: 8443,
      type: 'HTTPS',
      accepted: true,
      enabled: true,
      hasCredentials: false,
      domains: [{ host: 'youtube.com', enabled: true }]
    }],
    onMessage: msg => {
      if (msg.type === 'PROXY_TEST') {
        testCall++;
        if (testCall === 1) return new Promise(r => { resolveFirst = r; });
        return new Promise(r => { resolveSecond = r; });
      }
    }
  });
  await racePopup.boot();
  const statusEl = racePopup.document.querySelector('.proxy-status-text');
  assert.strictEqual(statusEl.textContent, 'Verifying...');

  // Trigger a second manual test before the first settles (simulate programmatic click after re-enabling or direct trigger)
  const testBtn = racePopup.document.querySelector('.proxy-test-btn');
  testBtn.disabled = false;
  testBtn.click();
  await flushUi();

  // Second test finishes first with newer IP; first test finishes later with stale error
  resolveSecond({ ok: true, proxyId: 1, ip: '198.51.100.22' });
  await flushUi();
  assert.strictEqual(statusEl.textContent, 'ROUTING YOUTUBE (198.51.100.22)');

  resolveFirst({ ok: false, error: 'Stale timeout' });
  await flushUi();
  assert.strictEqual(statusEl.textContent, 'ROUTING YOUTUBE (198.51.100.22)');

  // 2. Route precedence hint & live storage sync guard in Settings
  const multiSettings = createUiPage('settings', {
    proxies: [
      {
        id: 1,
        name: 'Primary EU',
        host: 'eu.example.com',
        port: 8443,
        type: 'HTTPS',
        accepted: true,
        enabled: true,
        hasCredentials: false,
        domains: [{ host: 'youtube.com', enabled: true }]
      },
      {
        id: 2,
        name: 'Secondary US',
        host: 'us.example.com',
        port: 8443,
        type: 'HTTPS',
        accepted: true,
        enabled: true,
        hasCredentials: false,
        domains: [{ host: 'youtube.com', enabled: true }, { host: 'twitch.tv', enabled: true }]
      }
    ]
  });
  await multiSettings.boot();
  const cards = multiSettings.document.querySelectorAll('.proxy-card');
  assert.strictEqual(cards[0].querySelector('.precedence-note').classList.contains('is-hidden'), true);
  assert.strictEqual(cards[1].querySelector('.precedence-note').classList.contains('is-hidden'), false);
  assert.match(cards[1].querySelector('.precedence-note').textContent, /YouTube is currently handled by an earlier proxy \(Primary EU\)/);

  // External storage change while an editor is open preserves the open editor AND updates sibling cards
  cards[0].querySelector('.proxy-edit-btn').click();
  cards[0].querySelector('.proxy-name').value = 'In Progress Edit';
  multiSettings.emitStorageChange({ config: { newValue: { enabled: false } } }, 'local');
  await flushUi();
  assert.strictEqual(cards[0].querySelector('.proxy-input-group').classList.contains('is-hidden'), false);
  assert.strictEqual(cards[0].querySelector('.proxy-name').value, 'In Progress Edit');
  assert.strictEqual(multiSettings.document.getElementById('masterPausedBanner').classList.contains('is-hidden'), false);
  assert.strictEqual(cards[1].querySelector('.proxy-status-text').textContent, 'PAUSED (Master off)');
});

test('UI bug regressions - visible active errors, unstuck Testing button, Clear reset, draft preservation, endpoint validation, SOCKS inference, and Health pluralization', async () => {
  // 1. Active-card .proxy-error lives outside hidden .proxy-input-group, and Global on enabled proxy skips redundant PROXY_CONFIG_SET
  let failConfig = true;
  const errPage = createUiPage('settings', {
    proxies: [{
      id: 1,
      name: 'Node A',
      host: 'a.example.com',
      port: 8443,
      type: 'HTTPS',
      accepted: true,
      enabled: true,
      hasCredentials: true,
      domains: [{ host: 'youtube.com', enabled: true }]
    }],
    health: {
      manifest: { version: '1.0.0', minimumChromeVersion: '122' },
      master: { enabled: true },
      proxy: {
        configuredCount: 2,
        acceptedCount: 2,
        routedDomainCount: 2,
        requestedRouting: true,
        effectiveRouting: true,
        effectiveGlobalProxy: false,
        effectiveRouteCount: 2,
        levelOfControl: 'controlled_by_this_extension',
        conflict: false,
        error: null
      },
      webrtc: { available: true, mode: 'auto', requestedMode: 'auto', enabled: false, value: 'default', levelOfControl: 'controllable_by_this_extension' },
      overall: { status: 'healthy', issues: [] }
    },
    onMessage: msg => {
      if (msg.type === 'CONFIG_SET' && failConfig) return { ok: false, error: 'Global set failed' };
    }
  });
  await errPage.boot();

  // Health pluralization: 2 routes (not "2 route")
  assert.match(errPage.document.getElementById('healthBody').textContent, /Active \(2 routes\)/);

  const cardA = errPage.document.querySelector('.proxy-card');
  const errorBox = cardA.querySelector('.proxy-error');
  assert.strictEqual(cardA.querySelector('.proxy-input-group').contains(errorBox), false);

  const saveCountBeforeGlobal = errPage.messages.filter(m => m.type === 'PROXY_CONFIG_SET').length;
  cardA.querySelector('.proxy-global-btn').click();
  await flushUi();
  // Already-enabled proxy should NOT send a redundant PROXY_CONFIG_SET
  assert.strictEqual(errPage.messages.filter(m => m.type === 'PROXY_CONFIG_SET').length, saveCountBeforeGlobal);
  assert.strictEqual(errorBox.classList.contains('is-hidden'), false);
  assert.match(errorBox.textContent, /Global set failed/);
  failConfig = false;

  // 2. Endpoint validation edge cases (invalid IPv4, inline out-of-range port, embedded credentials)
  const { validateEditorEndpoint } = errPage.window.PhantomUI;
  assert.strictEqual(validateEditorEndpoint('999.999.999.999', '8080').ok, false);
  const badInlinePort = validateEditorEndpoint('proxy.example.com:99999', '');
  assert.strictEqual(badInlinePort.ok, false);
  assert.match(badInlinePort.error, /1 and 65535/);
  const userInfoErr = validateEditorEndpoint('http://user:pass@proxy.example.com:8080', '');
  assert.strictEqual(userInfoErr.ok, false);
  assert.match(userInfoErr.error, /Username and Password/);

  // 3. Scheme inference to socks5:// on proxy with saved credentials prompts and clears credentials
  cardA.querySelector('.proxy-edit-btn').click();
  cardA.querySelector('.proxy-host').value = 'socks5://socks.example.com:1080';
  cardA.querySelector('.proxy-port').value = '';
  const confirmsBefore = errPage.getConfirmCalls();
  cardA.querySelector('.proxy-accept-btn').click();
  await flushUi();
  assert.strictEqual(errPage.getConfirmCalls(), confirmsBefore + 1);
  const inferredSocksSave = errPage.messages.findLast(m => m.type === 'PROXY_CONFIG_SET');
  assert.strictEqual(inferredSocksSave.proxyConfigs[0].type, 'SOCKS5');
  assert.strictEqual(inferredSocksSave.proxyConfigs[0].credentialAction, 'clear');

  // 4. Clear actually empties host, port, name, and domains in the reopened editor
  const cardAfterSocks = errPage.document.querySelector('.proxy-card');
  cardAfterSocks.querySelector('.proxy-clear-settings-btn').click();
  await flushUi();
  const clearedCard = errPage.document.querySelector('.proxy-card');
  assert.strictEqual(clearedCard.querySelector('.proxy-host').value, '');
  assert.strictEqual(clearedCard.querySelector('.proxy-port').value, '');
  assert.strictEqual(clearedCard.querySelector('.proxy-name').value, '');
  assert.strictEqual(clearedCard.querySelector('.route-toggle--youtube').checked, false);

  // 5. Deleting one proxy preserves unsaved edits in a second draft card AND cancelling test resets "Testing..."
  let pendingTestResolve;
  const multiPage = createUiPage('settings', {
    proxies: [{
      id: 1,
      name: 'Slow Test Node',
      host: 'slow.example.com',
      port: 8443,
      type: 'HTTPS',
      accepted: true,
      enabled: true,
      hasCredentials: false,
      domains: []
    }],
    onMessage: msg => {
      if (msg.type === 'PROXY_TEST') {
        return new Promise(r => { pendingTestResolve = r; });
      }
    }
  });
  await multiPage.boot();
  const slowCard = multiPage.document.querySelector('.proxy-card');
  const testBtn = slowCard.querySelector('.proxy-refresh-btn');
  assert.strictEqual(testBtn.textContent, 'Testing...');

  // Disable proxy while test is in-flight -> button text immediately resets to "Test"
  const toggle = slowCard.querySelector('.proxy-enabled-toggle');
  toggle.checked = false;
  toggle.dispatchEvent(new multiPage.window.Event('change', { bubbles: true }));
  await flushUi();
  assert.strictEqual(testBtn.textContent, 'Test');
  pendingTestResolve({ ok: true, proxyId: 1, ip: '198.51.100.1' });
  await flushUi();
  assert.strictEqual(testBtn.textContent, 'Test');

  // Open an unsaved draft card with typed host, toggle YouTube on draft -> must NOT trigger HEALTH_GET churn
  multiPage.document.getElementById('addProxyBtn').click();
  const draftCard = multiPage.document.querySelectorAll('.proxy-card')[1];
  draftCard.querySelector('.proxy-host').value = 'unsaved-draft.example.com';
  const healthCallsBeforeDraftToggle = multiPage.messages.filter(m => m.type === 'HEALTH_GET').length;
  const draftYt = draftCard.querySelector('.route-toggle--youtube');
  draftYt.checked = true;
  draftYt.dispatchEvent(new multiPage.window.Event('change', { bubbles: true }));
  await flushUi();
  assert.strictEqual(multiPage.messages.filter(m => m.type === 'HEALTH_GET').length, healthCallsBeforeDraftToggle);

  slowCard.querySelector('.proxy-edit-btn').click();
  slowCard.querySelector('.proxy-del-server-btn').click();
  await flushUi();
  assert.strictEqual(multiPage.document.querySelectorAll('.proxy-card').length, 1);
  assert.strictEqual(multiPage.document.querySelector('.proxy-host').value, 'unsaved-draft.example.com');

  // 6. Active Global Fallback proxy with hidden YouTube domain does NOT warn sibling YouTube proxy,
  // and backup import rejects files > 1 MB before reading
  const globalPrecedencePage = createUiPage('settings', {
    config: {
      enabled: true,
      globalProxyEnabled: true,
      globalProxyId: 1,
      chromeServiceProxyBypass: true,
      webRtcLeakProtection: 'auto'
    },
    proxies: [
      {
        id: 1,
        name: 'Global Node',
        host: 'global.example.com',
        port: 8443,
        type: 'HTTPS',
        accepted: true,
        enabled: true,
        hasCredentials: false,
        domains: [{ host: 'youtube.com', enabled: true }]
      },
      {
        id: 2,
        name: 'YouTube Node',
        host: 'yt.example.com',
        port: 8443,
        type: 'HTTPS',
        accepted: true,
        enabled: true,
        hasCredentials: false,
        domains: [{ host: 'youtube.com', enabled: true }]
      }
    ]
  });
  await globalPrecedencePage.boot();
  const secondCard = globalPrecedencePage.document.querySelectorAll('.proxy-card')[1];
  assert.strictEqual(secondCard.querySelector('.precedence-note').classList.contains('is-hidden'), true);

  let textCalled = false;
  const importInput = globalPrecedencePage.document.getElementById('importSettingsInput');
  Object.defineProperty(importInput, 'files', {
    value: [{ size: 2 * 1024 * 1024, text: async () => { textCalled = true; return '{}'; } }]
  });
  importInput.dispatchEvent(new globalPrecedencePage.window.Event('change', { bubbles: true }));
  await flushUi();
  assert.strictEqual(textCalled, false);
  assert.match(globalPrecedencePage.document.getElementById('backupFeedback').textContent, /too large/i);
});

test('Settings & Popup UI - Global Auth setup, toggle, clear, password safety, and proxy badge propagation', async () => {
  let failGlobalAuth = false;
  const page = createUiPage('settings', {
    config: {
      enabled: true,
      globalProxyEnabled: false,
      globalProxyId: null,
      chromeServiceProxyBypass: true,
      webRtcLeakProtection: 'auto',
      globalAuthEnabled: false,
      hasGlobalAuth: false
    },
    proxies: [
      {
        id: 1,
        name: 'Shared HTTPS Node',
        host: 'shared.example.com',
        port: 8443,
        type: 'HTTPS',
        accepted: true,
        enabled: true,
        hasCredentials: false,
        domains: [{ host: 'youtube.com', enabled: true }]
      },
      {
        id: 2,
        name: 'Override HTTP Node',
        host: 'override.example.com',
        port: 8080,
        type: 'PROXY',
        accepted: true,
        enabled: true,
        hasCredentials: true,
        domains: [{ host: 'twitch.tv', enabled: true }]
      },
      {
        id: 3,
        name: 'SOCKS Node',
        host: 'socks.example.com',
        port: 1080,
        type: 'SOCKS5',
        accepted: true,
        enabled: true,
        hasCredentials: false,
        domains: []
      }
    ],
    onMessage: msg => {
      if (msg.type === 'CONFIG_SET' && msg.globalAuth && failGlobalAuth) {
        return { ok: false, error: 'Global auth save rejected' };
      }
    }
  });
  await page.boot();

  const toggle = page.document.getElementById('globalAuthToggle');
  const form = page.document.getElementById('globalAuthForm');
  const userInput = page.document.getElementById('globalAuthUser');
  const passInput = page.document.getElementById('globalAuthPass');
  const badge = page.document.getElementById('globalAuthBadge');
  const errorBox = page.document.getElementById('globalAuthError');
  const editBtn = page.document.getElementById('editGlobalAuthBtn');
  const clearBtn = page.document.getElementById('clearGlobalAuthBtn');

  assert.strictEqual(toggle.checked, false);
  assert.strictEqual(form.classList.contains('is-hidden'), true);
  assert.strictEqual(badge.classList.contains('is-hidden'), true);

  // Turning toggle ON without saved credentials opens the form without sending CONFIG_SET
  const configCallsBeforeOpen = page.messages.filter(m => m.type === 'CONFIG_SET').length;
  toggle.checked = true;
  toggle.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await flushUi();
  assert.strictEqual(form.classList.contains('is-hidden'), false);
  assert.strictEqual(page.messages.filter(m => m.type === 'CONFIG_SET').length, configCallsBeforeOpen);

  // Submitting missing password fails client-side validation
  userInput.value = 'globaluser';
  passInput.value = '';
  form.dispatchEvent(new page.window.Event('submit', { bubbles: true, cancelable: true }));
  await flushUi();
  assert.strictEqual(errorBox.classList.contains('is-hidden'), false);
  assert.match(errorBox.textContent, /username and password/i);
  assert.strictEqual(page.messages.filter(m => m.type === 'CONFIG_SET').length, configCallsBeforeOpen);

  // Saving valid credentials updates state, clears inputs, and marks eligible HTTP/HTTPS proxies as Global auth
  passInput.value = 'globalpass';
  form.dispatchEvent(new page.window.Event('submit', { bubbles: true, cancelable: true }));
  await flushUi();

  const saveMsg = page.messages.findLast(m => m.type === 'CONFIG_SET');
  assert.deepStrictEqual(saveMsg.globalAuth, {
    action: 'replace',
    enabled: true,
    username: 'globaluser',
    password: 'globalpass'
  });
  assert.strictEqual(userInput.value, '');
  assert.strictEqual(passInput.value, '');
  assert.strictEqual(passInput.placeholder, 'Password saved');
  assert.strictEqual(form.classList.contains('is-hidden'), true);
  assert.strictEqual(badge.textContent, 'Active');
  assert.strictEqual(editBtn.classList.contains('is-hidden'), false);
  assert.strictEqual(clearBtn.classList.contains('is-hidden'), false);

  const cards = page.document.querySelectorAll('.proxy-card');
  // Proxy 1 (HTTPS, no own creds) -> Global auth
  assert.strictEqual(cards[0].querySelector('.proxy-auth-badge').textContent, 'Global auth');
  assert.strictEqual(cards[0].querySelector('.proxy-auth-badge').classList.contains('is-hidden'), false);
  assert.match(cards[0].querySelector('.proxy-credential-help').textContent, /Using Global Auth/i);
  // Proxy 2 (HTTP, own creds) -> Auth saved (per-proxy takes priority)
  assert.strictEqual(cards[1].querySelector('.proxy-auth-badge').textContent, 'Auth saved');
  // Proxy 3 (SOCKS5) -> no auth badge
  assert.strictEqual(cards[2].querySelector('.proxy-auth-badge').classList.contains('is-hidden'), true);

  // Toggling OFF sends preserve + enabled: false and updates badges without losing saved credentials
  toggle.checked = false;
  toggle.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await flushUi();
  const pauseMsg = page.messages.findLast(m => m.type === 'CONFIG_SET');
  assert.deepStrictEqual(pauseMsg.globalAuth, { action: 'preserve', enabled: false });
  assert.strictEqual(badge.textContent, 'Saved · off');
  assert.strictEqual(cards[0].querySelector('.proxy-auth-badge').classList.contains('is-hidden'), true);

  // Failed toggle rolls back cleanly
  failGlobalAuth = true;
  toggle.checked = true;
  toggle.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await flushUi();
  assert.strictEqual(toggle.checked, false);
  assert.match(errorBox.textContent, /Global auth save rejected/);
  failGlobalAuth = false;

  // Clearing global auth sends action: 'clear' and resets controls
  clearBtn.click();
  await flushUi();
  const clearMsg = page.messages.findLast(m => m.type === 'CONFIG_SET');
  assert.deepStrictEqual(clearMsg.globalAuth, { action: 'clear' });
  assert.strictEqual(toggle.checked, false);
  assert.strictEqual(badge.classList.contains('is-hidden'), true);
  assert.strictEqual(passInput.placeholder, '');

  // Popup displays "global auth" for HTTP/HTTPS proxies without own credentials, "auth saved" for overrides, "no auth" for SOCKS
  const popup = createUiPage('popup', {
    config: {
      enabled: true,
      globalProxyEnabled: false,
      globalProxyId: null,
      chromeServiceProxyBypass: true,
      webRtcLeakProtection: 'auto',
      globalAuthEnabled: true,
      hasGlobalAuth: true
    },
    proxies: [
      { id: 1, name: 'Shared', host: 'shared.example.com', port: 8443, type: 'HTTPS', accepted: true, enabled: true, hasCredentials: false, domains: [{ host: 'youtube.com', enabled: true }] },
      { id: 2, name: 'Override', host: 'override.example.com', port: 8080, type: 'PROXY', accepted: true, enabled: true, hasCredentials: true, domains: [{ host: 'twitch.tv', enabled: true }] },
      { id: 3, name: 'Socks', host: 'socks.example.com', port: 1080, type: 'SOCKS5', accepted: true, enabled: true, hasCredentials: false, domains: [] }
    ]
  });
  await popup.boot();
  const popupMetas = [...popup.document.querySelectorAll('.proxy-meta')].map(n => n.textContent);
  assert.match(popupMetas[0], /^HTTPS · global auth · YouTube$/);
  assert.match(popupMetas[1], /^HTTP · auth saved · Twitch$/);
  assert.match(popupMetas[2], /^SOCKS5 · no auth · No routes$/);
});
