/**
 * Phantom Proxy — Compact Popup UI
 */

'use strict';

(() => {
  const {
    ROUTE_SERVICES,
    el,
    clearEl,
    setHidden,
    formatProtocolLabel,
    usesGlobalAuth,
    getEnabledServiceIds,
    getCustomDomains,
    rebuildProxyDomains,
    routeSummary,
    formatProxyStatusLine,
    setStatusDotState,
    buildProxySavePayload,
    globalProxyConfirmMessage
  } = globalThis.PhantomUI;

  let popupLoadSerial = 0;
  let storageSyncAttached = false;
  let inFlightLocalMutations = 0;
  let suppressStorageSyncUntil = 0;

  async function sendMutation(payload) {
    inFlightLocalMutations++;
    try {
      return await notifyBackground(payload);
    } finally {
      inFlightLocalMutations = Math.max(0, inFlightLocalMutations - 1);
      suppressStorageSyncUntil = Date.now() + 250;
    }
  }

  function openSettings() {
    if (typeof chrome !== 'undefined' && chrome.runtime?.openOptionsPage) {
      chrome.runtime.openOptionsPage();
      return;
    }
    if (typeof chrome !== 'undefined' && chrome.tabs?.create && chrome.runtime?.getURL) {
      chrome.tabs.create({ url: chrome.runtime.getURL('ui/settings.html') });
    }
  }

  function showPopupFeedback(message = '', isError = false) {
    const feedback = document.getElementById('popupFeedback');
    if (!feedback) return;
    feedback.textContent = message;
    feedback.classList.toggle('feedback-line--error', isError);
    setHidden(feedback, !message);
  }

  function syncMasterIndicator(config) {
    const toggle = document.getElementById('masterToggle');
    const dot = document.getElementById('masterStatusDot');
    const pausedBanner = document.getElementById('masterPausedBanner');
    const enabled = config?.enabled !== false;
    if (toggle) toggle.checked = enabled;
    setStatusDotState(dot, enabled ? 'online' : 'muted');
    setHidden(pausedBanner, enabled);
  }

  function renderHealthBanner(health) {
    const banner = document.getElementById('healthAlertBanner');
    const textEl = document.getElementById('healthAlertText');
    const btn = document.getElementById('healthAlertBtn');
    if (!banner || !textEl) return;

    if (btn) btn.onclick = openSettings;

    const status = String(health?.overall?.status || '').toLowerCase();
    const issues = Array.isArray(health?.overall?.issues) ? health.overall.issues : [];
    const primaryIssue = issues.find(i => i.severity === 'error' || i.severity === 'warning');

    if ((status === 'degraded' || status === 'error') && primaryIssue?.message) {
      textEl.textContent = primaryIssue.message;
      banner.classList.toggle('status-banner--error', status === 'error');
      banner.classList.toggle('status-banner--warning', status !== 'error');
      setHidden(banner, false);
    } else {
      textEl.textContent = '';
      setHidden(banner, true);
    }
  }

  function renderProxyCard(pc, index, configState, proxyConfigs, applyGlobalState, refreshHealth, globalLock) {
    const accepted = !!(pc.accepted && pc.host && pc.port);
    const isEnabled = pc.enabled !== false;
    const isMasterEnabled = () => configState.enabled !== false;
    const isGlobalNow = () => !!(accepted && configState.globalProxyEnabled && configState.globalProxyId === pc.id);

    const card = document.createElement('div');
    card.className = 'proxy-card';
    card.dataset.proxyId = String(pc.id);

    const top = el(card, 'div', 'proxy-card-top');
    const main = el(top, 'div', 'proxy-main');
    const displayTitle = pc.name || `Proxy ${index + 1}`;
    const titleEl = el(main, 'div', 'proxy-title', displayTitle);
    titleEl.title = displayTitle;
    el(main, 'div', 'proxy-endpoint', accepted ? `${pc.host}:${pc.port}` : 'Not configured');
    const meta = el(main, 'div', 'proxy-meta');

    const statusLine = el(main, 'div', 'proxy-status-line');
    const dot = el(statusLine, 'span', 'status-dot proxy-status-dot status-dot--muted');
    const txt = el(statusLine, 'span', 'proxy-status-text', accepted ? 'Checking...' : 'Configure in Settings');

    let testBtn = null;
    let globalBtn = null;
    let enabledToggle = null;
    let routeBar = null;
    let customBadge = null;
    let globalNote = null;
    const serviceButtons = new Map();
    let testSerial = 0;
    let lastKnownIp = '';
    let lastTestOfflineError = null;
    let testing = false;

    const updateMetaText = () => {
      const currentlyEnabled = enabledToggle ? enabledToggle.checked : pc.enabled !== false;
      const authLabel = pc.hasCredentials
        ? 'auth saved'
        : (usesGlobalAuth(pc, configState) ? 'global auth' : 'no auth');
      meta.textContent = `${formatProtocolLabel(pc.type)} · ${authLabel} · ${routeSummary(pc, isGlobalNow(), currentlyEnabled, isMasterEnabled())}`;
    };

    const syncServicePills = () => {
      const enabledServices = getEnabledServiceIds(pc);
      const globalActive = isGlobalNow();
      for (const service of ROUTE_SERVICES) {
        const btn = serviceButtons.get(service.id);
        if (!btn) continue;
        const active = enabledServices[service.id];
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
      if (customBadge) {
        const custom = getCustomDomains(pc);
        if (custom.length > 0) {
          customBadge.textContent = `+${custom.length} custom`;
          customBadge.title = `Custom addresses (no auto-expansion): ${custom.map(d => d.host).join(', ')}`;
          setHidden(customBadge, false);
        } else {
          customBadge.textContent = '';
          customBadge.title = '';
          setHidden(customBadge, true);
        }
      }
      setHidden(routeBar, globalActive);
      setHidden(globalNote, !globalActive);
    };

    const syncStatusDisplay = () => {
      updateMetaText();
      if (!accepted) return;

      const masterOn = isMasterEnabled();
      const proxyOn = pc.enabled !== false;
      if (testBtn) {
        testBtn.disabled = testing || !masterOn || !proxyOn;
        testBtn.textContent = testing ? 'Testing...' : 'Test';
      }

      if (!masterOn) {
        const st = formatProxyStatusLine(pc, isGlobalNow(), '', false);
        txt.textContent = st.text;
        setStatusDotState(dot, st.state);
        return;
      }

      if (!proxyOn) {
        const st = formatProxyStatusLine(pc, isGlobalNow(), '', true);
        txt.textContent = st.text;
        setStatusDotState(dot, st.state);
        return;
      }

      if (testing) {
        txt.textContent = 'Verifying...';
        setStatusDotState(dot, 'busy');
        return;
      }

      if (lastTestOfflineError !== null) {
        txt.textContent = lastTestOfflineError ? `Offline (${lastTestOfflineError})` : 'Offline';
        setStatusDotState(dot, 'offline');
        return;
      }

      const st = formatProxyStatusLine(pc, isGlobalNow(), lastKnownIp, true);
      txt.textContent = st.text;
      setStatusDotState(dot, st.state);
    };

    const runTest = async () => {
      if (!accepted) return;
      const serial = ++testSerial;
      if (!isMasterEnabled() || pc.enabled === false) {
        testing = false;
        syncStatusDisplay();
        return;
      }

      testing = true;
      lastTestOfflineError = null;
      syncStatusDisplay();

      const res = await notifyBackground({ type: MSG.PROXY_TEST, proxyId: pc.id });
      if (serial !== testSerial || !card.isConnected) return;

      testing = false;

      if (!isMasterEnabled() || pc.enabled === false) {
        syncStatusDisplay();
        return;
      }

      if (res && res.ok) {
        lastKnownIp = res.ip || '';
        lastTestOfflineError = null;
      } else {
        lastKnownIp = '';
        lastTestOfflineError = res?.error || '';
      }
      syncStatusDisplay();
    };

    const saveAllConfigs = () => sendMutation({
      type: MSG.PROXY_CONFIG_SET,
      proxyConfigs: buildProxySavePayload(proxyConfigs)
    });

    if (accepted) {
      const actions = el(top, 'div', 'proxy-actions');
      testBtn = el(actions, 'button', 'btn btn-sm proxy-test-btn', 'Test');
      testBtn.type = 'button';

      globalBtn = el(actions, 'button', 'btn btn-sm btn-global proxy-global-btn', 'Global');
      globalBtn.type = 'button';
      globalBtn.classList.toggle('is-active', isGlobalNow());
      globalBtn.setAttribute('aria-pressed', String(isGlobalNow()));

      const switchLabel = el(actions, 'label', 'switch');
      switchLabel.title = 'Enable Proxy Routing';
      enabledToggle = el(switchLabel, 'input', 'proxy-enabled-toggle');
      enabledToggle.type = 'checkbox';
      enabledToggle.checked = isEnabled;
      enabledToggle.setAttribute('aria-label', 'Enable Proxy Routing');
      el(switchLabel, 'span', 'switch-track');

      routeBar = el(card, 'div', 'popup-route-bar');
      for (const service of ROUTE_SERVICES) {
        const pill = el(routeBar, 'button', `pill-btn pill-btn--${service.variant}`, service.label);
        pill.type = 'button';
        pill.dataset.service = service.id;
        pill.title = service.title;
        let pillBusy = false;
        pill.addEventListener('click', async () => {
          if (pillBusy) return;
          showPopupFeedback('');
          const prevDomains = Array.isArray(pc.domains) ? pc.domains.map(d => ({ ...d })) : [];
          const services = getEnabledServiceIds(pc);
          const nextState = !services[service.id];
          services[service.id] = nextState;
          pc.domains = rebuildProxyDomains(services, getCustomDomains(pc));

          pillBusy = true;
          pill.setAttribute('aria-busy', 'true');
          syncServicePills();
          syncStatusDisplay();

          const res = await saveAllConfigs();
          pillBusy = false;
          pill.removeAttribute('aria-busy');
          if (!res || res.ok === false || res.errors?.length) {
            pc.domains = prevDomains;
            syncServicePills();
            syncStatusDisplay();
            showPopupFeedback(res?.error || res?.errors?.[0] || `Unable to update ${service.label} routing.`, true);
            return;
          }
          refreshHealth();
        });
        serviceButtons.set(service.id, pill);
      }
      customBadge = el(routeBar, 'span', 'badge badge--custom popup-custom-badge is-hidden');

      globalNote = el(card, 'div', 'global-active-note is-hidden', 'Global fallback active — routing all unmatched traffic.');
      syncServicePills();
    }

    testBtn?.addEventListener('click', runTest);

    globalBtn?.addEventListener('click', async () => {
      if (globalLock.isBusy()) return;
      showPopupFeedback('');
      if (globalBtn.classList.contains('is-active')) {
        const prev = {
          globalProxyEnabled: configState.globalProxyEnabled,
          globalProxyId: configState.globalProxyId
        };
        globalLock.setBusy(true);
        configState.globalProxyEnabled = false;
        configState.globalProxyId = null;
        applyGlobalState();
        const res = await sendMutation({
          type: MSG.CONFIG_SET,
          config: { globalProxyEnabled: false, globalProxyId: null }
        });
        globalLock.setBusy(false);
        if (!res || res.ok === false) {
          Object.assign(configState, prev);
          applyGlobalState();
          showPopupFeedback(res?.error || 'Unable to disable global fallback.', true);
          return;
        }
        refreshHealth();
        return;
      }

      if (typeof confirm === 'function' && !confirm(globalProxyConfirmMessage())) {
        return;
      }

      const prevConfig = {
        globalProxyEnabled: configState.globalProxyEnabled,
        globalProxyId: configState.globalProxyId
      };
      const wasEnabled = pc.enabled !== false;
      globalLock.setBusy(true);
      if (!wasEnabled) {
        pc.enabled = true;
        if (enabledToggle) enabledToggle.checked = true;
        const saveRes = await saveAllConfigs();
        if (!saveRes || saveRes.ok === false || saveRes.errors?.length) {
          pc.enabled = wasEnabled;
          if (enabledToggle) enabledToggle.checked = wasEnabled;
          globalLock.setBusy(false);
          applyGlobalState();
          showPopupFeedback(saveRes?.error || saveRes?.errors?.[0] || 'Unable to save proxy state.', true);
          return;
        }
      }

      const cfgRes = await sendMutation({
        type: MSG.CONFIG_SET,
        config: { globalProxyEnabled: true, globalProxyId: pc.id }
      });
      globalLock.setBusy(false);
      if (!cfgRes || cfgRes.ok === false) {
        Object.assign(configState, prevConfig);
        applyGlobalState();
        showPopupFeedback(cfgRes?.error || 'Unable to enable global fallback.', true);
        if (!wasEnabled && accepted && isMasterEnabled()) runTest();
        return;
      }
      configState.globalProxyEnabled = true;
      configState.globalProxyId = pc.id;
      applyGlobalState();
      if (!wasEnabled && accepted && isMasterEnabled()) runTest();
      refreshHealth();
    });

    let enabledToggleBusy = false;
    enabledToggle?.addEventListener('change', async (e) => {
      if (enabledToggleBusy) {
        e.target.checked = pc.enabled !== false;
        return;
      }
      showPopupFeedback('');
      const wasEnabled = pc.enabled !== false;
      const nextEnabled = e.target.checked;
      enabledToggleBusy = true;
      enabledToggle.setAttribute('aria-busy', 'true');
      pc.enabled = nextEnabled;
      if (!nextEnabled) {
        testSerial++;
        testing = false;
        lastKnownIp = '';
        lastTestOfflineError = null;
      }
      syncStatusDisplay();

      const res = await saveAllConfigs();
      enabledToggleBusy = false;
      enabledToggle.removeAttribute('aria-busy');
      if (!res || res.ok === false || res.errors?.length) {
        pc.enabled = wasEnabled;
        e.target.checked = wasEnabled;
        syncStatusDisplay();
        showPopupFeedback(res?.error || res?.errors?.[0] || 'Unable to update proxy switch.', true);
        return;
      }
      if (nextEnabled && !wasEnabled && accepted && isMasterEnabled()) {
        runTest();
      }
      refreshHealth();
    });

    card._syncGlobalAndMaster = (retestIfResumed = false) => {
      const globalActive = isGlobalNow();
      if (globalBtn) {
        globalBtn.classList.toggle('is-active', globalActive);
        globalBtn.setAttribute('aria-pressed', String(globalActive));
      }
      if (!isMasterEnabled()) {
        testSerial++;
        testing = false;
        lastKnownIp = '';
        lastTestOfflineError = null;
      }
      syncServicePills();
      syncStatusDisplay();
      if (retestIfResumed && accepted && isMasterEnabled() && pc.enabled !== false) {
        runTest();
      }
    };

    updateMetaText();
    if (accepted && isEnabled && isMasterEnabled()) {
      runTest();
    } else if (accepted) {
      syncStatusDisplay();
    }

    return card;
  }

  async function loadPopup() {
    const loadId = ++popupLoadSerial;
    const listEl = document.getElementById('proxyList');
    const masterToggle = document.getElementById('masterToggle');
    const openSettingsBtn = document.getElementById('openSettingsBtn');
    if (openSettingsBtn) openSettingsBtn.onclick = openSettings;

    if (!storageSyncAttached && typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener) {
      storageSyncAttached = true;
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || (!changes.config && !changes.proxyConfigs && !changes.globalProxyAuth)) return;
        if (inFlightLocalMutations > 0 || Date.now() < suppressStorageSyncUntil) return;
        loadPopup();
      });
    }

    const [configResp, proxiesResp, healthResp] = await Promise.all([
      notifyBackground({ type: MSG.CONFIG_GET }),
      notifyBackground({ type: MSG.PROXY_CONFIG_GET }),
      notifyBackground({ type: MSG.HEALTH_GET })
    ]);
    if (loadId !== popupLoadSerial) return;

    const configState = (configResp && typeof configResp === 'object') ? configResp : { enabled: true };
    syncMasterIndicator(configState);
    renderHealthBanner(healthResp);

    const refreshHealth = async () => {
      const h = await notifyBackground({ type: MSG.HEALTH_GET });
      if (loadId === popupLoadSerial) renderHealthBanner(h);
    };

    let globalBusy = false;
    const globalLock = {
      isBusy: () => globalBusy,
      setBusy: (busy) => {
        globalBusy = !!busy;
        listEl?.querySelectorAll('.proxy-global-btn').forEach(btn => {
          btn.disabled = globalBusy;
        });
      }
    };

    const applyGlobalState = (retestIfResumed = false) => {
      listEl?.querySelectorAll('.proxy-card').forEach(card => {
        card._syncGlobalAndMaster?.(retestIfResumed);
      });
    };

    if (masterToggle) {
      let masterBusy = false;
      masterToggle.onchange = async () => {
        if (masterBusy) {
          masterToggle.checked = configState.enabled !== false;
          return;
        }
        showPopupFeedback('');
        const previous = configState.enabled !== false;
        const next = masterToggle.checked;
        masterBusy = true;
        masterToggle.setAttribute('aria-busy', 'true');
        configState.enabled = next;
        syncMasterIndicator(configState);
        applyGlobalState(false);

        const res = await sendMutation({
          type: MSG.CONFIG_SET,
          config: { enabled: next }
        });
        masterBusy = false;
        masterToggle.removeAttribute('aria-busy');
        if (!res || res.ok === false) {
          configState.enabled = previous;
          syncMasterIndicator(configState);
          applyGlobalState(false);
          showPopupFeedback(res?.error || 'Unable to update routing state.', true);
          return;
        }
        if (next) applyGlobalState(true);
        refreshHealth();
      };
    }

    if (!listEl) return;
    clearEl(listEl);

    if (!Array.isArray(proxiesResp)) {
      const empty = el(listEl, 'div', 'empty-state');
      el(empty, 'div', '', 'Proxy router unavailable.');
      return;
    }

    const proxyConfigs = proxiesResp.map(pc => ({
      ...pc,
      credentialAction: 'preserve'
    }));

    if (proxyConfigs.length === 0) {
      const empty = el(listEl, 'div', 'empty-state');
      el(empty, 'div', '', 'No proxy servers configured yet.');
      const addBtn = el(empty, 'button', 'btn btn-accent', 'Add proxy in Settings');
      addBtn.type = 'button';
      addBtn.addEventListener('click', openSettings);
      return;
    }

    proxyConfigs.forEach((pc, idx) => {
      listEl.appendChild(renderProxyCard(pc, idx, configState, proxyConfigs, applyGlobalState, refreshHealth, globalLock));
    });
    applyGlobalState(false);
  }

  document.addEventListener('DOMContentLoaded', loadPopup);
  globalThis.__PhantomPopup = { loadPopup };
})();
