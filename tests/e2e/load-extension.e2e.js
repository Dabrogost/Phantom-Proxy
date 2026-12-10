const test = require('node:test');
const assert = require('node:assert');
const {
  evaluate,
  openExtensionPage,
  sendRuntimeMessage,
  startExtensionBrowser,
  waitFor
} = require('./helpers/extension-fixture');

test('loaded extension E2E smoke', async (t) => {
  const browser = await startExtensionBrowser();
  t.after(async () => {
    await browser.cleanup();
  });

  await t.test('extension loads and service worker starts with default config', async () => {
    assert.match(browser.extensionId, /^[a-p]{32}$/);
    assert.match(browser.worker.url, new RegExp(`^chrome-extension://${browser.extensionId}/`));
    assert.doesNotMatch(browser.stderr(), /Failed to load extension|Manifest is not valid|Could not load manifest/i);

    const stored = await waitFor(async () => {
      const res = await evaluate(browser.cdp, browser.workerSession, 'chrome.storage.local.get(["config", "proxyConfigs"])');
      return res?.config ? res : null;
    }, 'default storage initialization');

    assert.deepStrictEqual(stored.config, {
      enabled: true,
      globalProxyEnabled: false,
      globalProxyId: null,
      chromeServiceProxyBypass: true,
      webRtcLeakProtection: 'auto'
    });
    assert.deepStrictEqual(stored.proxyConfigs, []);
  });

  await t.test('popup and settings open cleanly with zero console or page errors and respond to PROXY_CONFIG_GET / HEALTH_GET', async () => {
    const popup = await openExtensionPage(browser.cdp, browser.extensionId, 'ui/popup.html');
    const settings = await openExtensionPage(browser.cdp, browser.extensionId, 'ui/settings.html');

    await waitFor(async () => {
      const text = await evaluate(browser.cdp, popup.sessionId, 'document.getElementById("proxyList")?.innerText || ""');
      return text.includes('No proxy servers configured') ? text : null;
    }, 'popup hydration');

    await waitFor(async () => {
      const badge = await evaluate(browser.cdp, settings.sessionId, 'document.getElementById("healthOverallBadge")?.textContent || ""');
      return badge && badge !== 'Checking...' ? badge : null;
    }, 'settings health hydration');

    const proxyConfigs = await sendRuntimeMessage(browser.cdp, settings.sessionId, { type: 'PROXY_CONFIG_GET' });
    const health = await sendRuntimeMessage(browser.cdp, settings.sessionId, { type: 'HEALTH_GET' });

    assert.deepStrictEqual(proxyConfigs, []);
    assert.strictEqual(health.overall.status, 'healthy');
    assert.strictEqual(health.manifest.version, '1.0.0');
    assert.strictEqual(health.master.enabled, true);

    popup.disposeListeners();
    settings.disposeListeners();
    assert.deepStrictEqual(popup.errors, [], `Popup page errors: ${popup.errors.join('; ')}`);
    assert.deepStrictEqual(settings.errors, [], `Settings page errors: ${settings.errors.join('; ')}`);
  });

  await t.test('interactive Settings and Popup workflow (add HTTPS proxy, toggle YouTube/Twitch, pause master) runs with zero errors', async () => {
    const settings = await openExtensionPage(browser.cdp, browser.extensionId, 'ui/settings.html');

    await waitFor(async () => {
      return await evaluate(browser.cdp, settings.sessionId, 'Boolean(document.getElementById("addProxyBtn"))');
    }, 'settings addProxyBtn ready');

    // Add a proxy using the Settings editor form
    const defaultProtocol = await evaluate(browser.cdp, settings.sessionId, `(() => {
      document.getElementById('addProxyBtn').click();
      const card = document.querySelector('.proxy-card');
      const proto = card.querySelector('.proxy-type').value;
      card.querySelector('.proxy-name').value = 'E2E Stream Node';
      card.querySelector('.proxy-host').value = 'https://e2e.proxy.invalid:8443';
      card.querySelector('.proxy-accept-btn').click();
      return proto;
    })()`);
    assert.strictEqual(defaultProtocol, 'HTTPS');

    await waitFor(async () => {
      return await evaluate(browser.cdp, settings.sessionId, `(() => {
        const card = document.querySelector('.proxy-card');
        if (!card) return false;
        const active = card.querySelector('.proxy-active-group');
        return Boolean(active && !active.classList.contains('is-hidden'));
      })()`);
    }, 'saved proxy active card');

    // Enable YouTube, Twitch, and a custom address on the saved proxy
    await evaluate(browser.cdp, settings.sessionId, `(() => {
      const card = document.querySelector('.proxy-card');
      for (const sel of ['.route-toggle--youtube', '.route-toggle--twitch']) {
        const toggle = card.querySelector(sel);
        toggle.checked = true;
        toggle.dispatchEvent(new Event('change', { bubbles: true }));
      }
      card.querySelector('.proxy-domain-input').value = 'custom.example.org';
      card.querySelector('.proxy-add-domain-btn').click();
    })()`);

    await waitFor(async () => {
      const configs = await sendRuntimeMessage(browser.cdp, settings.sessionId, { type: 'PROXY_CONFIG_GET' });
      const domains = configs?.[0]?.domains?.map(d => d.host) || [];
      return domains.includes('youtube.com') && domains.includes('twitch.tv') && domains.includes('custom.example.org')
        ? domains
        : null;
    }, 'persisted YouTube, Twitch, and custom routes');

    // Enable and save Global Auth in Settings and confirm no secret fields are exposed via CONFIG_GET
    await evaluate(browser.cdp, settings.sessionId, `(() => {
      const toggle = document.getElementById('globalAuthToggle');
      toggle.checked = true;
      toggle.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('globalAuthUser').value = 'e2e-shared-user';
      document.getElementById('globalAuthPass').value = 'e2e-shared-pass';
      document.getElementById('saveGlobalAuthBtn').click();
    })()`);

    const cfgAfterGlobalAuth = await waitFor(async () => {
      const cfg = await sendRuntimeMessage(browser.cdp, settings.sessionId, { type: 'CONFIG_GET' });
      return cfg?.hasGlobalAuth && cfg?.globalAuthEnabled ? cfg : null;
    }, 'persisted global auth');
    assert.strictEqual('authIv' in cfgAfterGlobalAuth, false);
    assert.strictEqual('authCipher' in cfgAfterGlobalAuth, false);
    assert.strictEqual('password' in cfgAfterGlobalAuth, false);

    const settingsGlobalBadge = await evaluate(browser.cdp, settings.sessionId, 'document.querySelector(".proxy-card .proxy-auth-badge")?.textContent || ""');
    assert.strictEqual(settingsGlobalBadge, 'Global auth');

    // Open Popup and confirm proxy card, HTTPS global auth summary, active YouTube/Twitch pills, and +1 custom badge render
    const popup = await openExtensionPage(browser.cdp, browser.extensionId, 'ui/popup.html');
    const popupState = await waitFor(async () => {
      return await evaluate(browser.cdp, popup.sessionId, `(() => {
        const card = document.querySelector('.proxy-card');
        if (!card) return null;
        return {
          title: card.querySelector('.proxy-title')?.textContent,
          endpoint: card.querySelector('.proxy-endpoint')?.textContent,
          meta: card.querySelector('.proxy-meta')?.textContent,
          ytPressed: card.querySelector('.pill-btn--youtube')?.getAttribute('aria-pressed'),
          twPressed: card.querySelector('.pill-btn--twitch')?.getAttribute('aria-pressed'),
          customBadge: card.querySelector('.popup-custom-badge')?.textContent
        };
      })()`);
    }, 'popup proxy card hydration');

    assert.strictEqual(popupState.title, 'E2E Stream Node');
    assert.strictEqual(popupState.endpoint, 'e2e.proxy.invalid:8443');
    assert.match(popupState.meta, /^HTTPS · global auth/);
    assert.strictEqual(popupState.ytPressed, 'true');
    assert.strictEqual(popupState.twPressed, 'true');
    assert.strictEqual(popupState.customBadge, '+1 custom');

    // Toggle Master Routing OFF in Popup and confirm paused banner + PAUSED status
    await evaluate(browser.cdp, popup.sessionId, `(() => {
      const toggle = document.getElementById('masterToggle');
      toggle.checked = false;
      toggle.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);

    const pausedState = await waitFor(async () => {
      return await evaluate(browser.cdp, popup.sessionId, `(() => {
        const bannerHidden = document.getElementById('masterPausedBanner')?.classList.contains('is-hidden');
        const statusText = document.querySelector('.proxy-status-text')?.textContent || '';
        return !bannerHidden && statusText === 'PAUSED (Master off)' ? { bannerHidden, statusText } : null;
      })()`);
    }, 'popup master-off paused state');
    assert.strictEqual(pausedState.statusText, 'PAUSED (Master off)');

    // Clean up proxy configs, global auth, and re-enable master routing
    await sendRuntimeMessage(browser.cdp, settings.sessionId, { type: 'PROXY_CONFIG_SET', proxyConfigs: [] });
    await sendRuntimeMessage(browser.cdp, settings.sessionId, {
      type: 'CONFIG_SET',
      config: { enabled: true },
      globalAuth: { action: 'clear' }
    });

    popup.disposeListeners();
    settings.disposeListeners();
    assert.deepStrictEqual(popup.errors, [], `Popup workflow errors: ${popup.errors.join('; ')}`);
    assert.deepStrictEqual(settings.errors, [], `Settings workflow errors: ${settings.errors.join('; ')}`);
  });
});
