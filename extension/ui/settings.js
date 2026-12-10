/**
 * Phantom Proxy — Settings UI
 */

'use strict';

(() => {
  const {
    ROUTE_SERVICES,
    el,
    clearEl,
    setHidden,
    formatProtocolLabel,
    formatControlLevel,
    validateEditorEndpoint,
    getEnabledServiceIds,
    formatProxyStatusLine,
    findRoutePrecedenceConflicts,
    setStatusDotState,
    buildProxySavePayload,
    globalProxyConfirmMessage
  } = globalThis.PhantomUI;

  const HEALTH_STATUS_CLASSES = new Set(['healthy', 'degraded', 'disabled', 'error']);
  const HEALTH_ISSUE_CLASSES = new Set(['info', 'warning', 'error']);

  let settingsLoadSerial = 0;
  let healthLoadSerial = 0;
  let storageSyncAttached = false;
  let currentProxyConfigsRef = [];
  let activeConfigState = null;
  let activeProxyController = null;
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

  function showFeedback(elementId, message = '', kind = '') {
    const node = document.getElementById(elementId);
    if (!node) return;
    node.textContent = message;
    node.classList.remove('feedback-line--error', 'feedback-line--ok');
    if (kind === 'error') node.classList.add('feedback-line--error');
    if (kind === 'ok') node.classList.add('feedback-line--ok');
    setHidden(node, !message);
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

  function updateBypassWarning(globalProxyEnabled) {
    const warning = document.getElementById('chromeServiceBypassWarning');
    const toggle = document.getElementById('chromeServiceBypassToggle');
    if (!warning || !toggle) return;
    setHidden(warning, toggle.checked || globalProxyEnabled !== true);
  }

  function appendFormField(parent, labelText, inputType, className, value, placeholder = '', { wide = false, autocomplete = 'off', maxLength = null } = {}) {
    const field = el(parent, 'label', `form-field${wide ? ' form-field--wide' : ''}`);
    el(field, 'span', 'field-label', labelText);
    const input = el(field, 'input', className);
    input.type = inputType;
    input.value = String(value ?? '');
    input.autocomplete = autocomplete;
    input.spellcheck = false;
    if (maxLength) input.maxLength = maxLength;
    if (placeholder) input.placeholder = placeholder;
    return { field, input };
  }

  function appendProtocolSelect(parent, currentType) {
    const field = el(parent, 'label', 'form-field form-field--wide');
    el(field, 'span', 'field-label', 'Proxy protocol');
    const select = el(field, 'select', 'select proxy-type');
    for (const [value, label] of [
      ['HTTPS', 'HTTPS (Default)'],
      ['PROXY', 'HTTP'],
      ['SOCKS4', 'SOCKS4'],
      ['SOCKS5', 'SOCKS5']
    ]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    }
    select.value = ['PROXY', 'HTTPS', 'SOCKS4', 'SOCKS5'].includes(currentType) ? currentType : 'HTTPS';
    return select;
  }

  function renderServiceOption(service, checked, onToggle) {
    const row = el(null, 'div', `routing-option routing-option--${service.variant}${checked ? ' is-active' : ''}`);
    const info = el(row, 'div', 'routing-option-info');
    el(info, 'span', 'routing-option-label', service.label);
    const badge = el(info, 'span', `badge badge--${service.variant} smart-link-badge`, service.badge);
    badge.title = service.title;

    const switchLabel = el(row, 'label', 'switch');
    switchLabel.title = `Route ${service.label} through this proxy`;
    const toggle = el(switchLabel, 'input', `route-toggle route-toggle--${service.id}`);
    toggle.type = 'checkbox';
    toggle.dataset.service = service.id;
    toggle.checked = checked;
    toggle.setAttribute('aria-label', `Route ${service.label}`);
    el(switchLabel, 'span', 'switch-track');

    toggle.addEventListener('change', onToggle);
    return { row, toggle };
  }

  function renderGlobalControls(container, configState, onConfigUpdated) {
    clearEl(container);

    // Chrome service bypass row
    const bypassRow = el(container, 'div', 'control-row');
    const bypassInfo = el(bypassRow, 'label', 'control-info');
    bypassInfo.htmlFor = 'chromeServiceBypassToggle';
    el(bypassInfo, 'span', 'control-title', 'Bypass Chrome browser services');
    el(
      bypassInfo,
      'span',
      'control-desc',
      'Lets Chrome updates, sign-in, and Google service endpoints connect directly while proxy routing is active.'
    );
    const bypassWarning = el(
      bypassInfo,
      'span',
      'control-warning',
      'Some Chrome-owned browser services may stop working while this is disabled and Global Fallback is active.'
    );
    bypassWarning.id = 'chromeServiceBypassWarning';

    const bypassSwitch = el(bypassRow, 'label', 'switch');
    const bypassToggle = el(bypassSwitch, 'input', 'proxy-chrome-service-bypass-toggle');
    bypassToggle.type = 'checkbox';
    bypassToggle.id = 'chromeServiceBypassToggle';
    bypassToggle.checked = configState.chromeServiceProxyBypass !== false;
    bypassToggle.setAttribute('aria-label', 'Bypass Chrome browser services');
    el(bypassSwitch, 'span', 'switch-track');

    let bypassBusy = false;
    bypassToggle.addEventListener('change', async () => {
      if (bypassBusy) {
        bypassToggle.checked = configState.chromeServiceProxyBypass !== false;
        return;
      }
      showFeedback('proxyFeedback', '');
      const previous = !bypassToggle.checked;
      bypassBusy = true;
      bypassToggle.setAttribute('aria-busy', 'true');
      const result = await sendMutation({
        type: MSG.CONFIG_SET,
        config: { chromeServiceProxyBypass: bypassToggle.checked }
      });
      bypassBusy = false;
      bypassToggle.removeAttribute('aria-busy');
      if (!result || result.ok === false) {
        bypassToggle.checked = previous;
        showFeedback('proxyFeedback', result?.error || 'Unable to update Chrome service bypass.', 'error');
        return;
      }
      configState.chromeServiceProxyBypass = bypassToggle.checked;
      updateBypassWarning(configState.globalProxyEnabled === true);
      onConfigUpdated();
    });

    // WebRTC leak protection row
    const webrtcRow = el(container, 'div', 'control-row control-row--select');
    const webrtcInfo = el(webrtcRow, 'label', 'control-info');
    webrtcInfo.htmlFor = 'webRtcLeakSelect';
    el(webrtcInfo, 'span', 'control-title', 'WebRTC Leak Protection');
    el(
      webrtcInfo,
      'span',
      'control-desc',
      'Controls Chrome WebRTC IP handling policy to reduce WebRTC leaks while using Global Fallback.'
    );

    const webrtcSelect = el(webrtcRow, 'select', 'select proxy-webrtc-select');
    webrtcSelect.id = 'webRtcLeakSelect';
    webrtcSelect.setAttribute('aria-label', 'WebRTC Leak Protection');
    for (const [value, label] of [
      ['off', 'Off'],
      ['auto', 'Auto (Recommended)'],
      ['balanced', 'Balanced'],
      ['strict', 'Strict']
    ]) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label;
      webrtcSelect.appendChild(opt);
    }
    webrtcSelect.value = ['off', 'auto', 'balanced', 'strict'].includes(configState.webRtcLeakProtection)
      ? configState.webRtcLeakProtection
      : 'auto';

    webrtcSelect.addEventListener('change', async () => {
      showFeedback('proxyFeedback', '');
      const previous = configState.webRtcLeakProtection || 'auto';
      const next = webrtcSelect.value;
      webrtcSelect.disabled = true;
      const result = await sendMutation({
        type: MSG.CONFIG_SET,
        config: { webRtcLeakProtection: next }
      });
      webrtcSelect.disabled = false;
      if (!result || result.ok === false) {
        webrtcSelect.value = previous;
        showFeedback('proxyFeedback', result?.error || 'Unable to update WebRTC setting.', 'error');
        return;
      }
      configState.webRtcLeakProtection = next;
      onConfigUpdated();
    });

    updateBypassWarning(configState.globalProxyEnabled === true);
  }

  function renderProxiesSection(proxyContainer, addBtn, globalControlsContainer, configState, proxyConfigs, onStateChange) {
    currentProxyConfigsRef = proxyConfigs;
    const isMasterEnabled = () => configState.enabled !== false;

    const saveAllConfigs = async (credentialById = new Map()) => {
      const res = await sendMutation({
        type: MSG.PROXY_CONFIG_SET,
        proxyConfigs: buildProxySavePayload(proxyConfigs, credentialById)
      });
      if (!res || res.ok === false || res.errors?.length) {
        showFeedback('proxyFeedback', res?.error || res?.errors?.[0] || 'Unable to save proxy configuration.', 'error');
      } else {
        showFeedback('proxyFeedback', '');
      }
      return res;
    };

    let globalMutationBusy = false;
    const setGlobalButtonsBusy = (busy) => {
      globalMutationBusy = !!busy;
      proxyContainer.querySelectorAll('.proxy-global-btn').forEach(btn => {
        btn.disabled = globalMutationBusy;
      });
    };

    const ensureEmptyState = () => {
      if (proxyConfigs.length === 0 && !proxyContainer.querySelector('.proxy-empty')) {
        const empty = el(proxyContainer, 'div', 'empty-state proxy-empty');
        el(empty, 'div', '', 'No proxy servers configured. Add a proxy to route Global, YouTube, or Twitch traffic.');
      }
    };

    const syncAllCardsState = (retestIfResumed = false) => {
      proxyContainer.querySelectorAll('.proxy-card').forEach((card, domIdx) => {
        card.dataset.index = String(domIdx);
        card._syncExternalState?.(retestIfResumed, domIdx);
      });
      updateBypassWarning(configState.globalProxyEnabled === true);
    };

    const clearGlobalSelectionIfRemoved = (proxyId) => {
      if (configState.globalProxyEnabled && configState.globalProxyId === proxyId) {
        configState.globalProxyEnabled = false;
        configState.globalProxyId = null;
        syncAllCardsState(false);
      }
    };

    const nextProxyId = () => {
      const maxId = proxyConfigs.reduce((max, item) => (
        Number.isSafeInteger(item?.id) ? Math.max(max, item.id) : max
      ), 0);
      return Math.max(Date.now(), maxId + 1);
    };

    const renderCard = (pc, index) => {
      const isAccepted = !!(pc.accepted && pc.host && pc.port);
      const isGlobalNow = () => !!(pc.accepted && configState.globalProxyEnabled && configState.globalProxyId === pc.id);

      const card = document.createElement('div');
      card.className = 'proxy-card';
      card.dataset.index = String(index);
      card.dataset.proxyId = String(pc.id);

      // Editor form (supports Enter to save & Escape to cancel)
      const inputGroup = el(card, 'form', `proxy-form-grid proxy-input-group${isAccepted ? ' is-hidden' : ''}`);
      inputGroup.noValidate = true;

      const typeSelect = appendProtocolSelect(inputGroup, pc.type);
      const { input: nameInput } = appendFormField(inputGroup, 'Display name (optional)', 'text', 'input proxy-name', pc.name || '', 'e.g. EU Stream Node', { wide: true, maxLength: 80 });
      const { input: hostInput } = appendFormField(inputGroup, 'Proxy host', 'text', 'input input-mono proxy-host', pc.host || '', 'proxy.example.com or 1.2.3.4', { maxLength: 300 });
      const { input: portInput } = appendFormField(inputGroup, 'Port', 'text', 'input input-mono proxy-port', pc.port || '', '8080', { maxLength: 5 });
      portInput.inputMode = 'numeric';
      const { field: userField, input: userInput } = appendFormField(inputGroup, 'Username (optional)', 'text', 'input proxy-user', '', '', { maxLength: 256 });
      const { field: passField, input: passInput } = appendFormField(inputGroup, 'Password (optional)', 'password', 'input proxy-pass', '', pc.hasCredentials ? 'Password saved' : '', { autocomplete: 'new-password', maxLength: 256 });

      const credRow = el(inputGroup, 'div', 'proxy-credential-row');
      const credHelp = el(
        credRow,
        'span',
        'help-text proxy-credential-help',
        pc.hasCredentials
          ? 'Credentials saved locally. Leave fields blank to keep them.'
          : 'Credentials are locally obfuscated in extension storage and used only for proxy authentication.'
      );
      const clearCredBtn = el(credRow, 'button', `btn btn-sm btn-danger proxy-clear-credentials-btn${pc.hasCredentials ? '' : ' is-hidden'}`, 'Clear credentials');
      clearCredBtn.type = 'button';

      const authNote = el(
        inputGroup,
        'div',
        'note-box proxy-auth-note is-hidden',
        'SOCKS username/password auth is not supported by Chrome here. Use provider-side IP allowlisting or an HTTP/HTTPS proxy.'
      );

      const formActions = el(inputGroup, 'div', 'proxy-form-actions');
      const acceptBtn = el(formActions, 'button', 'btn btn-primary proxy-accept-btn', 'Save proxy');
      acceptBtn.type = 'submit';

      let cancelEditBtn = null;
      if (isAccepted) {
        cancelEditBtn = el(formActions, 'button', 'btn proxy-cancel-edit-btn', 'Cancel');
        cancelEditBtn.type = 'button';
      }

      const delBtn = el(
        formActions,
        'button',
        `btn proxy-del-server-btn${isAccepted ? ' btn-danger proxy-del-server-btn--end' : ''}`,
        isAccepted ? 'Delete proxy' : 'Cancel'
      );
      delBtn.type = 'button';

      // Active summary group
      const activeGroup = el(card, 'div', `proxy-active-group${isAccepted ? '' : ' is-hidden'}`);
      const activeTop = el(activeGroup, 'div', 'proxy-card-top');
      const main = el(activeTop, 'div', 'proxy-main');
      const titleRow = el(main, 'div', 'proxy-title-row');
      const initialTitle = pc.name || `Proxy ${index + 1}`;
      const titleEl = el(titleRow, 'div', 'proxy-title', initialTitle);
      titleEl.title = initialTitle;
      const protoBadge = el(titleRow, 'span', 'badge badge--protocol', formatProtocolLabel(pc.type));
      const authBadge = el(titleRow, 'span', `badge badge--auth${pc.hasCredentials ? '' : ' is-hidden'}`, 'Auth saved');
      el(main, 'div', 'proxy-endpoint', isAccepted ? `${pc.host}:${pc.port}` : '');

      const statusLine = el(main, 'div', 'proxy-status-line');
      const statusDot = el(statusLine, 'span', 'status-dot proxy-status-dot status-dot--muted');
      const statusTxt = el(statusLine, 'span', 'proxy-status-text', 'Checking...');

      const activeActions = el(activeTop, 'div', 'proxy-actions');
      const editBtn = el(activeActions, 'button', 'btn btn-sm proxy-edit-btn', 'Edit');
      editBtn.type = 'button';
      const testBtn = el(activeActions, 'button', 'btn btn-sm proxy-refresh-btn', 'Test');
      testBtn.type = 'button';
      const globalBtn = el(activeActions, 'button', 'btn btn-sm btn-global proxy-global-btn', 'Global fallback');
      globalBtn.type = 'button';
      const clearBtn = el(activeActions, 'button', 'btn btn-sm btn-danger proxy-clear-settings-btn', 'Clear');
      clearBtn.type = 'button';
      clearBtn.title = 'Clear saved configuration and credentials for this proxy';

      const switchLabel = el(activeActions, 'label', 'switch');
      switchLabel.title = 'Enable Proxy Routing';
      const enabledToggle = el(switchLabel, 'input', 'proxy-enabled-toggle');
      enabledToggle.type = 'checkbox';
      enabledToggle.checked = pc.enabled !== false;
      enabledToggle.setAttribute('aria-label', 'Enable Proxy Routing');
      el(switchLabel, 'span', 'switch-track');

      // Card-level error box (visible in both editor and active states)
      const errorEl = el(card, 'div', 'error-box proxy-error is-hidden');
      errorEl.setAttribute('role', 'alert');

      // Service routing section (YouTube / Twitch only; Global is in header actions)
      const routingSection = el(card, 'div', 'routing-section');
      el(routingSection, 'div', 'routing-section-title', 'Service routing');
      const routingOptions = el(routingSection, 'div', 'routing-options');
      const precedenceNote = el(routingSection, 'div', 'precedence-note is-hidden');

      const globalActiveNote = el(
        card,
        'div',
        'global-active-note is-hidden',
        'Global fallback active — routing all unmatched browser traffic through this proxy.'
      );

      let pendingCredentialAction = pc.credentialAction || 'preserve';
      let displayedHasCredentials = !!pc.hasCredentials;
      let previousType = typeSelect.value;
      let testSerial = 0;
      let testing = false;
      let lastKnownIp = '';
      let lastTestOfflineError = null;

      const showCardError = (message) => {
        errorEl.textContent = message;
        setHidden(errorEl, !message);
      };

      const clearCredentialInputs = () => {
        userInput.value = '';
        passInput.value = '';
      };

      const updateCredentialHelp = () => {
        credHelp.textContent = displayedHasCredentials
          ? 'Credentials saved locally. Leave fields blank to keep them.'
          : 'Credentials are locally obfuscated in extension storage and used only for proxy authentication.';
        passInput.placeholder = displayedHasCredentials ? 'Password saved' : '';
        setHidden(clearCredBtn, !displayedHasCredentials);
        setHidden(authBadge, !pc.hasCredentials);
      };

      const resetCredentialStateAfterSave = () => {
        pc.credentialAction = 'preserve';
        pendingCredentialAction = 'preserve';
      };

      const readCredentialAction = () => {
        const username = userInput.value.trim();
        const password = passInput.value;
        const isSocks = typeSelect.value === 'SOCKS4' || typeSelect.value === 'SOCKS5';
        if (isSocks) {
          if (username || password) {
            return { ok: false, error: 'SOCKS username/password auth is not supported by Chrome here. Clear username/password or use HTTP/HTTPS.' };
          }
          return { ok: true, credential: { action: pendingCredentialAction === 'clear' ? 'clear' : 'preserve' } };
        }
        if (username && password) {
          return { ok: true, credential: { action: 'replace', username, password } };
        }
        if (!username && !password) {
          return { ok: true, credential: { action: pendingCredentialAction === 'clear' ? 'clear' : 'preserve' } };
        }
        return { ok: false, error: 'Enter both username and password, or leave both blank to keep saved credentials.' };
      };

      const applyAuthVisibility = (fromUserChange = false) => {
        const isSocks = typeSelect.value === 'SOCKS4' || typeSelect.value === 'SOCKS5';
        userInput.disabled = isSocks;
        passInput.disabled = isSocks;
        setHidden(userField, isSocks);
        setHidden(passField, isSocks);
        setHidden(authNote, !isSocks);
        if (isSocks && fromUserChange && (displayedHasCredentials || userInput.value || passInput.value)) {
          if (typeof confirm === 'function' && !confirm('SOCKS username/password auth is not supported by Chrome here. Clear saved credentials for this proxy?')) {
            typeSelect.value = previousType;
            return applyAuthVisibility(false);
          }
          clearCredentialInputs();
          pendingCredentialAction = 'clear';
          displayedHasCredentials = false;
          updateCredentialHelp();
        }
        previousType = typeSelect.value;
      };

      applyAuthVisibility(false);
      typeSelect.addEventListener('change', () => applyAuthVisibility(true));

      const syncPrecedenceNote = () => {
        const activeGlobalId = configState.globalProxyEnabled ? configState.globalProxyId : null;
        const conflicts = findRoutePrecedenceConflicts(proxyConfigs, pc, isGlobalNow(), activeGlobalId);
        if (conflicts.length === 0) {
          precedenceNote.textContent = '';
          setHidden(precedenceNote, true);
          return;
        }
        precedenceNote.textContent = conflicts
          .map(c => `${c.serviceLabel} is currently handled by an earlier proxy (${c.winnerName}).`)
          .join(' ');
        setHidden(precedenceNote, false);
      };

      const syncStatusLine = () => {
        const currentGlobal = isGlobalNow();
        const masterOn = isMasterEnabled();
        const proxyOn = pc.enabled !== false;

        if (testBtn) {
          testBtn.disabled = testing || !masterOn || !proxyOn;
          testBtn.textContent = testing ? 'Testing...' : 'Test';
        }

        if (!masterOn) {
          const st = formatProxyStatusLine(pc, currentGlobal, '', false);
          statusTxt.textContent = st.text;
          setStatusDotState(statusDot, st.state);
          return;
        }

        if (!proxyOn) {
          const st = formatProxyStatusLine(pc, currentGlobal, '', true);
          statusTxt.textContent = st.text;
          setStatusDotState(statusDot, st.state);
          return;
        }

        if (testing) {
          statusTxt.textContent = 'Verifying...';
          setStatusDotState(statusDot, 'busy');
          return;
        }

        if (lastTestOfflineError !== null) {
          statusTxt.textContent = lastTestOfflineError ? `Offline (${lastTestOfflineError})` : 'Offline';
          setStatusDotState(statusDot, 'offline');
          return;
        }

        const st = formatProxyStatusLine(pc, currentGlobal, lastKnownIp, true);
        statusTxt.textContent = st.text;
        setStatusDotState(statusDot, st.state);
      };

      const runTest = async () => {
        if (!pc.accepted || !pc.host || !pc.port) return;
        const serial = ++testSerial;
        if (!isMasterEnabled() || pc.enabled === false) {
          testing = false;
          syncStatusLine();
          return;
        }

        testing = true;
        lastTestOfflineError = null;
        syncStatusLine();

        const res = await notifyBackground({ type: MSG.PROXY_TEST, proxyId: pc.id });
        if (serial !== testSerial || !card.isConnected) return;

        testing = false;

        if (!isMasterEnabled() || pc.enabled === false) {
          syncStatusLine();
          return;
        }

        if (res && res.ok) {
          lastKnownIp = res.ip || '';
          lastTestOfflineError = null;
        } else {
          lastKnownIp = '';
          lastTestOfflineError = res?.error || '';
        }
        syncStatusLine();
      };

      const replaceThisCard = () => {
        const idx = proxyConfigs.indexOf(pc);
        card.replaceWith(renderCard(pc, idx === -1 ? index : idx));
        syncAllCardsState(false);
      };

      const restoreEditorToSavedState = () => {
        showCardError('');
        typeSelect.value = ['PROXY', 'HTTPS', 'SOCKS4', 'SOCKS5'].includes(pc.type) ? pc.type : 'HTTPS';
        nameInput.value = pc.name || '';
        hostInput.value = pc.host || '';
        portInput.value = String(pc.port ?? '');
        clearCredentialInputs();
        pendingCredentialAction = 'preserve';
        displayedHasCredentials = !!pc.hasCredentials;
        previousType = typeSelect.value;
        applyAuthVisibility(false);
        updateCredentialHelp();
        protoBadge.textContent = formatProtocolLabel(pc.type);
        setHidden(inputGroup, true);
        setHidden(activeGroup, false);
        editBtn.focus?.();
      };

      const renderServiceRouting = () => {
        clearEl(routingOptions);
        const enabledServices = getEnabledServiceIds(pc);
        for (const service of ROUTE_SERVICES) {
          const isChecked = enabledServices[service.id];
          let routeBusy = false;
          const { row, toggle } = renderServiceOption(service, isChecked, async (e) => {
            if (routeBusy) {
              e.target.checked = getEnabledServiceIds(pc)[service.id];
              return;
            }
            showCardError('');
            const prevDomains = Array.isArray(pc.domains) ? pc.domains.map(d => ({ ...d })) : [];
            const nextChecked = e.target.checked;
            const currentServices = getEnabledServiceIds(pc);
            currentServices[service.id] = nextChecked;
            pc.domains = ROUTE_SERVICES
              .filter(s => currentServices[s.id])
              .map(s => ({ host: s.host, enabled: true }));
            row.classList.toggle('is-active', nextChecked);
            if (pc.accepted) {
              routeBusy = true;
              toggle.setAttribute('aria-busy', 'true');
              const res = await saveAllConfigs();
              routeBusy = false;
              toggle.removeAttribute('aria-busy');
              if (!res || res.ok === false || res.errors?.length) {
                pc.domains = prevDomains;
                e.target.checked = !nextChecked;
                row.classList.toggle('is-active', !nextChecked);
                showCardError(res?.error || res?.errors?.[0] || `Unable to update ${service.label} routing.`);
                return;
              }
              syncAllCardsState(false);
              onStateChange();
            }
          });
          routingOptions.appendChild(row);
        }
        syncPrecedenceNote();
      };

      clearCredBtn.addEventListener('click', async () => {
        if (clearCredBtn.disabled || acceptBtn.disabled) return;
        showCardError('');
        const previousState = {
          credentialAction: pc.credentialAction,
          hasCredentials: pc.hasCredentials
        };
        const previousPending = pendingCredentialAction;
        const previousDisplayed = displayedHasCredentials;
        clearCredBtn.disabled = true;
        clearCredentialInputs();
        pc.credentialAction = 'clear';
        pc.hasCredentials = false;
        pendingCredentialAction = 'clear';
        displayedHasCredentials = false;
        updateCredentialHelp();

        if (pc.accepted) {
          const res = await saveAllConfigs(new Map([[pc.id, { action: 'clear' }]]));
          clearCredBtn.disabled = false;
          if (!res || res.ok === false || res.errors?.length) {
            Object.assign(pc, previousState);
            pendingCredentialAction = previousPending;
            displayedHasCredentials = previousDisplayed;
            updateCredentialHelp();
            showCardError(res?.error || res?.errors?.[0] || 'Unable to clear saved credentials.');
            return;
          }
          resetCredentialStateAfterSave();
          showFeedback('proxyFeedback', 'Saved proxy credentials cleared.', 'ok');
          return;
        }

        clearCredBtn.disabled = false;
      });

      const handleSaveSubmit = async (event) => {
        event?.preventDefault?.();
        if (acceptBtn.disabled) return;
        showCardError('');

        const endpointResult = validateEditorEndpoint(hostInput.value, portInput.value);
        if (!endpointResult.ok) {
          showCardError(endpointResult.error);
          if (endpointResult.field === 'port') portInput.focus?.();
          else hostInput.focus?.();
          return;
        }

        if (endpointResult.inferredType && ['PROXY', 'HTTPS', 'SOCKS4', 'SOCKS5'].includes(endpointResult.inferredType)) {
          const prevSelect = typeSelect.value;
          const inferredSocks = endpointResult.inferredType === 'SOCKS4' || endpointResult.inferredType === 'SOCKS5';
          if (inferredSocks && prevSelect !== endpointResult.inferredType && displayedHasCredentials) {
            if (typeof confirm === 'function' && !confirm('SOCKS username/password auth is not supported by Chrome here. Clear saved credentials for this proxy?')) {
              return;
            }
            clearCredentialInputs();
            pendingCredentialAction = 'clear';
            displayedHasCredentials = false;
            updateCredentialHelp();
          }
          typeSelect.value = endpointResult.inferredType;
          if (prevSelect !== typeSelect.value) {
            applyAuthVisibility(false);
          }
        }

        const credResult = readCredentialAction();
        if (!credResult.ok) {
          showCardError(credResult.error);
          if (!userInput.disabled && !userInput.value.trim()) userInput.focus?.();
          else if (!passInput.disabled) passInput.focus?.();
          return;
        }

        const previousState = {
          name: pc.name,
          type: pc.type,
          host: pc.host,
          port: pc.port,
          enabled: pc.enabled,
          accepted: pc.accepted,
          hasCredentials: pc.hasCredentials,
          credentialAction: pc.credentialAction
        };
        pc.name = nameInput.value.trim().slice(0, 80);
        pc.type = typeSelect.value;
        pc.host = endpointResult.host;
        pc.port = endpointResult.port;
        pc.enabled = pc.enabled !== false;
        pc.accepted = true;

        acceptBtn.disabled = true;
        acceptBtn.textContent = 'Saving...';
        const res = await saveAllConfigs(new Map([[pc.id, credResult.credential]]));
        acceptBtn.disabled = false;
        acceptBtn.textContent = 'Save proxy';

        if (!res || res.ok === false || res.errors?.length) {
          Object.assign(pc, previousState);
          showCardError(res?.error || res?.errors?.[0] || 'Unable to save proxy settings.');
          return;
        }
        if (credResult.credential.action === 'replace') pc.hasCredentials = true;
        if (credResult.credential.action === 'clear') pc.hasCredentials = false;
        clearCredentialInputs();
        resetCredentialStateAfterSave();
        replaceThisCard();
        onStateChange();
      };

      inputGroup.addEventListener('submit', handleSaveSubmit);
      inputGroup.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          if (isAccepted) restoreEditorToSavedState();
          else delBtn.click();
        }
      });

      cancelEditBtn?.addEventListener('click', restoreEditorToSavedState);

      clearBtn.addEventListener('click', async () => {
        showCardError('');
        if (typeof confirm === 'function' && !confirm('Clear saved host, port, and credentials for this proxy?')) {
          return;
        }
        const previousState = {
          name: pc.name,
          type: pc.type,
          host: pc.host,
          port: pc.port,
          domains: Array.isArray(pc.domains) ? pc.domains.map(d => ({ ...d })) : [],
          accepted: pc.accepted,
          hasCredentials: pc.hasCredentials,
          credentialAction: pc.credentialAction
        };
        clearBtn.disabled = true;
        pc.accepted = false;
        const res = await saveAllConfigs();
        clearBtn.disabled = false;
        if (!res || res.ok === false || res.errors?.length) {
          Object.assign(pc, previousState);
          showCardError(res?.error || res?.errors?.[0] || 'Unable to clear proxy configuration.');
          return;
        }
        pc.name = '';
        pc.type = 'HTTPS';
        pc.host = '';
        pc.port = '';
        pc.domains = [];
        pc.hasCredentials = false;
        clearCredentialInputs();
        resetCredentialStateAfterSave();
        clearGlobalSelectionIfRemoved(pc.id);
        replaceThisCard();
        onStateChange();
      });

      editBtn.addEventListener('click', () => {
        showCardError('');
        setHidden(inputGroup, false);
        setHidden(activeGroup, true);
        hostInput.focus?.();
      });

      delBtn.addEventListener('click', async () => {
        showCardError('');
        const idx = proxyConfigs.findIndex(item => item.id === pc.id);
        if (idx === -1) return;
        if (pc.accepted === true && typeof confirm === 'function') {
          const label = pc.name || `${pc.host}:${pc.port}`;
          if (!confirm(`Delete proxy "${label}"?`)) return;
        }
        const [removed] = proxyConfigs.splice(idx, 1);
        if (removed.accepted === true) {
          delBtn.disabled = true;
          const res = await saveAllConfigs();
          delBtn.disabled = false;
          if (!res || res.ok === false || res.errors?.length) {
            proxyConfigs.splice(Math.min(idx, proxyConfigs.length), 0, removed);
            showCardError(res?.error || res?.errors?.[0] || 'Unable to delete proxy.');
            return;
          }
        }
        clearGlobalSelectionIfRemoved(removed.id);
        card.remove();
        ensureEmptyState();
        syncAllCardsState(false);
        onStateChange();
      });

      testBtn.addEventListener('click', runTest);

      globalBtn.addEventListener('click', async () => {
        if (globalMutationBusy) return;
        showCardError('');
        if (globalBtn.classList.contains('is-active')) {
          const prev = {
            globalProxyEnabled: configState.globalProxyEnabled,
            globalProxyId: configState.globalProxyId
          };
          setGlobalButtonsBusy(true);
          configState.globalProxyEnabled = false;
          configState.globalProxyId = null;
          syncAllCardsState(false);
          const res = await sendMutation({
            type: MSG.CONFIG_SET,
            config: { globalProxyEnabled: false, globalProxyId: null }
          });
          setGlobalButtonsBusy(false);
          if (!res || res.ok === false) {
            Object.assign(configState, prev);
            syncAllCardsState(false);
            showCardError(res?.error || 'Unable to disable global fallback.');
            return;
          }
          onStateChange();
          return;
        }

        if (typeof confirm === 'function' && !confirm(globalProxyConfirmMessage())) {
          return;
        }
        const prev = {
          globalProxyEnabled: configState.globalProxyEnabled,
          globalProxyId: configState.globalProxyId
        };
        const wasEnabled = pc.enabled !== false;
        setGlobalButtonsBusy(true);
        if (!wasEnabled) {
          pc.enabled = true;
          enabledToggle.checked = true;
        }
        configState.globalProxyEnabled = true;
        configState.globalProxyId = pc.id;
        syncAllCardsState(false);

        if (!wasEnabled) {
          const saveRes = await saveAllConfigs();
          if (!saveRes || saveRes.ok === false || saveRes.errors?.length) {
            pc.enabled = wasEnabled;
            enabledToggle.checked = wasEnabled;
            Object.assign(configState, prev);
            setGlobalButtonsBusy(false);
            syncAllCardsState(false);
            showCardError(saveRes?.error || saveRes?.errors?.[0] || 'Unable to save proxy state.');
            return;
          }
        }

        const cfgRes = await sendMutation({
          type: MSG.CONFIG_SET,
          config: { globalProxyEnabled: true, globalProxyId: pc.id }
        });
        setGlobalButtonsBusy(false);
        if (!cfgRes || cfgRes.ok === false) {
          Object.assign(configState, prev);
          syncAllCardsState(false);
          showCardError(cfgRes?.error || 'Unable to enable global fallback.');
          if (!wasEnabled && pc.accepted && pc.host && pc.port && isMasterEnabled()) runTest();
          return;
        }
        if (!wasEnabled && pc.accepted && pc.host && pc.port && isMasterEnabled()) runTest();
        onStateChange();
      });

      let enabledToggleBusy = false;
      enabledToggle.addEventListener('change', async (e) => {
        if (enabledToggleBusy) {
          e.target.checked = pc.enabled !== false;
          return;
        }
        showCardError('');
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
        syncAllCardsState(false);

        const res = await saveAllConfigs();
        enabledToggleBusy = false;
        enabledToggle.removeAttribute('aria-busy');
        if (!res || res.ok === false || res.errors?.length) {
          pc.enabled = wasEnabled;
          e.target.checked = wasEnabled;
          syncAllCardsState(false);
          showCardError(res?.error || res?.errors?.[0] || 'Unable to update proxy switch.');
          return;
        }
        if (nextEnabled && !wasEnabled && pc.accepted && pc.host && pc.port && isMasterEnabled()) {
          runTest();
        }
        onStateChange();
      });

      card._syncExternalState = (retestIfResumed = false, domIdx = index) => {
        const displayTitle = pc.name || `Proxy ${domIdx + 1}`;
        titleEl.textContent = displayTitle;
        titleEl.title = displayTitle;
        const globalActive = isGlobalNow();
        globalBtn.classList.toggle('is-active', globalActive);
        globalBtn.setAttribute('aria-pressed', String(globalActive));
        setHidden(routingSection, globalActive);
        setHidden(globalActiveNote, !globalActive);
        if (!isMasterEnabled()) {
          testSerial++;
          testing = false;
          lastKnownIp = '';
          lastTestOfflineError = null;
        }
        syncPrecedenceNote();
        syncStatusLine();
        if (retestIfResumed && pc.accepted && isMasterEnabled() && pc.enabled !== false) {
          runTest();
        }
      };

      renderServiceRouting();
      const initiallyGlobal = isGlobalNow();
      setHidden(routingSection, initiallyGlobal);
      setHidden(globalActiveNote, !initiallyGlobal);
      globalBtn.classList.toggle('is-active', initiallyGlobal);
      globalBtn.setAttribute('aria-pressed', String(initiallyGlobal));

      if (isAccepted) {
        if (pc.enabled !== false && isMasterEnabled()) runTest();
        else syncStatusLine();
      }

      return card;
    };

    const renderAll = () => {
      clearEl(proxyContainer);
      if (proxyConfigs.length === 0) {
        const empty = el(proxyContainer, 'div', 'empty-state proxy-empty');
        el(empty, 'div', '', 'No proxy servers configured. Add a proxy to route Global, YouTube, or Twitch traffic.');
      } else {
        proxyConfigs.forEach((pc, idx) => {
          proxyContainer.appendChild(renderCard(pc, idx));
        });
        syncAllCardsState(false);
      }
      renderGlobalControls(globalControlsContainer, configState, onStateChange);
    };

    addBtn.onclick = () => {
      const newPc = {
        id: nextProxyId(),
        name: '',
        type: 'HTTPS',
        host: '',
        port: '',
        accepted: false,
        enabled: true,
        domains: [],
        hasCredentials: false,
        credentialAction: 'preserve'
      };
      proxyConfigs.push(newPc);
      proxyContainer.querySelector('.proxy-empty')?.remove();
      const card = renderCard(newPc, proxyConfigs.length - 1);
      proxyContainer.appendChild(card);
      card.querySelector('.proxy-host')?.focus?.();
    };

    renderAll();
    return { syncAllCardsState };
  }

  function formatWebRtcLabel(health) {
    const webrtc = health.webrtc || {};
    const mode = String(webrtc.requestedMode || webrtc.mode || 'auto');
    const modeLabel = mode.charAt(0).toUpperCase() + mode.slice(1);
    if (!webrtc.enabled && (webrtc.controlledByThisExtension || webrtc.reconciliationError)) {
      return [`${modeLabel} (Release incomplete)`, 'warning'];
    }
    if (webrtc.requested && !webrtc.enabled) {
      return [`${modeLabel} (Paused)`, 'disabled'];
    }
    if (!webrtc.enabled) {
      return [mode === 'off' ? 'Off' : `${modeLabel} (Off)`, 'disabled'];
    }
    if (!webrtc.available) {
      return [`${modeLabel} (Unavailable)`, 'warning'];
    }
    if (!webrtc.controlledByThisExtension || webrtc.error) {
      const label = webrtc.levelOfControl && webrtc.controllable === false
        ? 'Controlled elsewhere'
        : 'Not applied';
      return [`${modeLabel} (${label})`, 'warning'];
    }
    if (webrtc.effective && webrtc.protected) {
      return [mode === 'strict' ? 'Strict' : `${modeLabel} (Strict)`, 'ok'];
    }
    if (webrtc.effective && webrtc.partial) {
      return [mode === 'balanced' ? 'Balanced' : `${modeLabel} (Partial)`, 'ok'];
    }
    return [`${modeLabel} (Not active)`, 'warning'];
  }

  function formatProxyEffective(health) {
    const proxy = health.proxy || {};
    if (health.master?.enabled === false) {
      if (proxy.error || proxy.effectiveRouting) return ['Release incomplete', 'warning'];
      return [proxy.requestedRouting ? 'Paused' : 'Off', 'disabled'];
    }
    if (proxy.error) return ['Release incomplete', 'warning'];
    if (proxy.effectiveRouting) {
      const count = proxy.effectiveRouteCount || 1;
      return [proxy.effectiveGlobalProxy ? 'Active (Global)' : `Active (${count} ${count === 1 ? 'route' : 'routes'})`, 'ok'];
    }
    if (proxy.requestedRouting) {
      return [proxy.conflict ? 'Controlled elsewhere' : 'Inactive', 'warning'];
    }
    return ['Off', 'disabled'];
  }

  async function loadHealthPanel({ manual = false } = {}) {
    const body = document.getElementById('healthBody');
    const badge = document.getElementById('healthOverallBadge');
    const versionEl = document.getElementById('healthVersion');
    const refreshBtn = document.getElementById('refreshHealthBtn');
    if (!body) return;

    const serial = ++healthLoadSerial;
    if (!body.hasChildNodes()) {
      el(body, 'div', 'help-text', 'Checking proxy and WebRTC diagnostics...');
    }
    if (refreshBtn && manual) {
      refreshBtn.setAttribute('aria-busy', 'true');
      refreshBtn.classList.add('is-busy');
    }

    let health = null;
    try {
      health = await notifyBackground({ type: MSG.HEALTH_GET });
    } catch {
      health = null;
    }
    if (serial !== healthLoadSerial) return;

    if (refreshBtn) {
      refreshBtn.removeAttribute('aria-busy');
      refreshBtn.classList.remove('is-busy');
    }

    clearEl(body);
    if (!health || typeof health !== 'object' || Array.isArray(health) || health.ok === false) {
      if (badge) {
        badge.className = 'badge badge--error';
        badge.textContent = 'Unavailable';
      }
      if (versionEl) versionEl.textContent = '';
      el(body, 'div', 'help-text', 'Could not load health diagnostics.');
      return;
    }

    const overallRaw = String(health.overall?.status || '').toLowerCase();
    const overall = HEALTH_STATUS_CLASSES.has(overallRaw) ? overallRaw : 'error';
    if (badge) {
      badge.className = `badge badge--${overall}`;
      badge.textContent = overall.charAt(0).toUpperCase() + overall.slice(1);
    }
    if (versionEl) {
      const v = health.manifest?.version ? `v${health.manifest.version}` : '';
      const minChrome = health.manifest?.minimumChromeVersion ? `Chrome ${health.manifest.minimumChromeVersion}+` : '';
      versionEl.textContent = [v, minChrome].filter(Boolean).join(' · ');
    }

    const grid = el(body, 'div', 'health-grid');

    const addMetric = (group, label, value, state = '', title = '') => {
      const row = el(group, 'div', 'health-metric');
      el(row, 'span', 'health-metric-label', label);
      const valEl = el(
        row,
        'span',
        state ? `health-metric-value health-metric-value--${state}` : 'health-metric-value',
        String(value)
      );
      if (title) valEl.title = title;
    };

    // Proxy group
    const proxyGroup = el(grid, 'div', 'health-group');
    el(proxyGroup, 'div', 'health-group-title', 'Proxy Routing');
    const proxy = health.proxy || {};
    const masterEnabled = health.master?.enabled !== false;
    const requestedLabel = proxy.requestedRouting ? (masterEnabled ? 'Enabled' : 'Paused') : 'Disabled';
    const [effectiveLabel, effectiveState] = formatProxyEffective(health);

    addMetric(proxyGroup, 'Master switch', masterEnabled ? 'On' : 'Paused', masterEnabled ? 'ok' : 'disabled');
    addMetric(proxyGroup, 'Configured proxies', `${proxy.acceptedCount || 0} / ${proxy.configuredCount || 0}`);
    addMetric(proxyGroup, 'Active service routes', proxy.routedDomainCount || 0);
    addMetric(proxyGroup, 'Requested routing', requestedLabel, proxy.requestedRouting && masterEnabled ? 'ok' : 'disabled');
    addMetric(proxyGroup, 'Effective routing', effectiveLabel, effectiveState);
    addMetric(
      proxyGroup,
      'Control level',
      formatControlLevel(proxy.levelOfControl),
      (proxy.conflict || proxy.error) ? 'warning' : '',
      proxy.levelOfControl || ''
    );

    // WebRTC group
    const webrtcGroup = el(grid, 'div', 'health-group');
    el(webrtcGroup, 'div', 'health-group-title', 'WebRTC Leak Protection');
    const [webrtcLabel, webrtcState] = formatWebRtcLabel(health);
    const webrtc = health.webrtc || {};
    addMetric(webrtcGroup, 'Status', webrtcLabel, webrtcState);
    addMetric(webrtcGroup, 'Effective policy', webrtc.value || 'default');
    addMetric(
      webrtcGroup,
      'Control level',
      formatControlLevel(webrtc.levelOfControl),
      '',
      webrtc.levelOfControl || ''
    );

    // Issues list
    const issuesWrap = el(body, 'div', 'health-issues');
    const issues = Array.isArray(health.overall?.issues) ? health.overall.issues : [];
    if (issues.length === 0) {
      el(issuesWrap, 'div', 'health-issue health-issue--empty', 'No issues detected.');
    } else {
      for (const issue of issues) {
        const sev = HEALTH_ISSUE_CLASSES.has(String(issue.severity || '').toLowerCase())
          ? String(issue.severity).toLowerCase()
          : 'info';
        const item = el(issuesWrap, 'div', `health-issue health-issue--${sev}`);
        el(item, 'div', '', issue.message || 'Diagnostic issue');
        if (issue.action) el(item, 'div', 'health-issue-action', issue.action);
      }
    }
  }

  function wireBackupControls(onImported) {
    const exportBtn = document.getElementById('exportSettingsBtn');
    const importBtn = document.getElementById('importSettingsBtn');
    const importInput = document.getElementById('importSettingsInput');

    if (exportBtn) {
      exportBtn.onclick = async () => {
        showFeedback('backupFeedback', '');
        exportBtn.disabled = true;
        const res = await notifyBackground({ type: MSG.CONFIG_EXPORT });
        exportBtn.disabled = false;
        if (!res || typeof res !== 'object' || res.ok === false || !res.schema) {
          showFeedback('backupFeedback', res?.error || 'Unable to export settings.', 'error');
          return;
        }
        const blob = new Blob([JSON.stringify(res, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `phantom-proxy-settings-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL?.(url), 1000);
        showFeedback('backupFeedback', 'Settings exported (credentials omitted).', 'ok');
      };
    }

    if (importBtn && importInput) {
      importBtn.onclick = () => {
        importInput.value = '';
        importInput.click();
      };
      importInput.onchange = async () => {
        showFeedback('backupFeedback', '');
        const file = importInput.files?.[0];
        if (!file) return;
        if (typeof file.size === 'number' && file.size > 1024 * 1024) {
          showFeedback('backupFeedback', 'Settings backup file is too large (max 1 MB).', 'error');
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(await file.text());
        } catch {
          showFeedback('backupFeedback', 'Selected file is not valid JSON.', 'error');
          return;
        }
        const hasExistingProxies = currentProxyConfigsRef.some(pc => pc?.accepted === true);
        if (
          hasExistingProxies &&
          typeof confirm === 'function' &&
          !confirm('Importing settings will replace your current proxy configurations and clear saved credentials. Continue?')
        ) {
          return;
        }
        importBtn.disabled = true;
        const res = await sendMutation({ type: MSG.CONFIG_IMPORT, settings: parsed });
        importBtn.disabled = false;
        if (!res || res.ok === false) {
          showFeedback('backupFeedback', res?.error || 'Settings import failed.', 'error');
          return;
        }
        showFeedback(
          'backupFeedback',
          `Imported ${res.imported?.proxyConfigs ?? 0} proxy configuration(s). Re-enter any proxy passwords if needed.`,
          'ok'
        );
        await onImported();
      };
    }
  }

  function hasOpenEditorCard() {
    return !!document.querySelector('#proxyContainer .proxy-input-group:not(.is-hidden)');
  }

  async function loadSettings() {
    const loadId = ++settingsLoadSerial;
    const proxyContainer = document.getElementById('proxyContainer');
    const addProxyBtn = document.getElementById('addProxyBtn');
    const globalControlsContainer = document.getElementById('globalControlsContainer');
    const masterToggle = document.getElementById('masterToggle');
    const refreshHealthBtn = document.getElementById('refreshHealthBtn');

    if (refreshHealthBtn) {
      refreshHealthBtn.onclick = () => loadHealthPanel({ manual: true });
    }

    if (!storageSyncAttached && typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener) {
      storageSyncAttached = true;
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || (!changes.config && !changes.proxyConfigs)) return;
        if (inFlightLocalMutations > 0 || Date.now() < suppressStorageSyncUntil) return;
        if (hasOpenEditorCard()) {
          if (changes.config?.newValue && typeof changes.config.newValue === 'object') {
            if (activeConfigState) {
              const prevMaster = activeConfigState.enabled !== false;
              Object.assign(activeConfigState, changes.config.newValue);
              syncMasterIndicator(activeConfigState);
              const bypassToggle = document.getElementById('chromeServiceBypassToggle');
              if (bypassToggle) bypassToggle.checked = activeConfigState.chromeServiceProxyBypass !== false;
              const webrtcSelect = document.getElementById('webRtcLeakSelect');
              if (webrtcSelect && ['off', 'auto', 'balanced', 'strict'].includes(activeConfigState.webRtcLeakProtection)) {
                webrtcSelect.value = activeConfigState.webRtcLeakProtection;
              }
              const nextMaster = activeConfigState.enabled !== false;
              activeProxyController?.syncAllCardsState(!prevMaster && nextMaster);
            } else {
              syncMasterIndicator(changes.config.newValue);
            }
          }
          loadHealthPanel();
          return;
        }
        loadSettings();
      });
    }

    const [configResp, proxiesResp] = await Promise.all([
      notifyBackground({ type: MSG.CONFIG_GET }),
      notifyBackground({ type: MSG.PROXY_CONFIG_GET })
    ]);
    if (loadId !== settingsLoadSerial) return;

    const configState = (configResp && typeof configResp === 'object') ? configResp : { enabled: true };
    activeConfigState = configState;
    syncMasterIndicator(configState);

    let proxyController = null;
    activeProxyController = null;

    if (proxyContainer && addProxyBtn && globalControlsContainer) {
      if (!Array.isArray(proxiesResp)) {
        clearEl(proxyContainer);
        el(proxyContainer, 'div', 'empty-state', 'Proxy configuration unavailable.');
      } else {
        const proxyConfigs = proxiesResp.map(pc => ({
          ...pc,
          credentialAction: 'preserve'
        }));
        proxyController = renderProxiesSection(
          proxyContainer,
          addProxyBtn,
          globalControlsContainer,
          configState,
          proxyConfigs,
          () => loadHealthPanel()
        );
        activeProxyController = proxyController;
      }
    }

    if (masterToggle) {
      let masterBusy = false;
      masterToggle.onchange = async () => {
        if (masterBusy) {
          masterToggle.checked = configState.enabled !== false;
          return;
        }
        showFeedback('proxyFeedback', '');
        const previous = configState.enabled !== false;
        const next = masterToggle.checked;
        masterBusy = true;
        masterToggle.setAttribute('aria-busy', 'true');
        configState.enabled = next;
        syncMasterIndicator(configState);
        proxyController?.syncAllCardsState(false);

        const res = await sendMutation({
          type: MSG.CONFIG_SET,
          config: { enabled: next }
        });
        masterBusy = false;
        masterToggle.removeAttribute('aria-busy');
        if (!res || res.ok === false) {
          configState.enabled = previous;
          syncMasterIndicator(configState);
          proxyController?.syncAllCardsState(false);
          showFeedback('proxyFeedback', res?.error || 'Unable to update master routing.', 'error');
          return;
        }
        if (next) proxyController?.syncAllCardsState(true);
        loadHealthPanel();
      };
    }

    wireBackupControls(loadSettings);
    await loadHealthPanel();
  }

  document.addEventListener('DOMContentLoaded', loadSettings);
  globalThis.__PhantomSettings = { loadSettings, loadHealthPanel };
})();
