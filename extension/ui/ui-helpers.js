/**
 * Shared UI helpers for Phantom Proxy popup and settings pages.
 * All DOM updates strictly use textContent / .value (never innerHTML).
 */

'use strict';

const PhantomUI = (() => {
  const ROUTE_SERVICES = Object.freeze([
    {
      id: 'youtube',
      host: 'youtube.com',
      label: 'YouTube',
      badge: 'YouTube Smart-Link',
      variant: 'youtube',
      title: 'Routes YouTube and automatically expands to googlevideo.com, ytimg.com, ggpht.com, and YouTube API hosts.'
    },
    {
      id: 'twitch',
      host: 'twitch.tv',
      label: 'Twitch',
      badge: 'Twitch Split-Tunnel',
      variant: 'twitch',
      title: 'Proxies Twitch playback tokens and HLS manifests while keeping chat, UI, and video segments direct.'
    }
  ]);

  const HOSTNAME_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

  const PROTOCOL_LABELS = Object.freeze({
    PROXY: 'HTTP',
    HTTP: 'HTTP',
    HTTPS: 'HTTPS',
    SOCKS4: 'SOCKS4',
    SOCKS5: 'SOCKS5'
  });

  const CONTROL_LEVEL_LABELS = Object.freeze({
    controlled_by_this_extension: 'Phantom Proxy',
    controllable_by_this_extension: 'Available',
    controlled_by_other_extensions: 'Another extension',
    not_controllable: 'Browser policy'
  });

  function el(parent, tag, className = '', text = null) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== null && text !== undefined) node.textContent = String(text);
    if (parent) parent.appendChild(node);
    return node;
  }

  function clearEl(node) {
    if (node) node.textContent = '';
  }

  function setHidden(node, hidden) {
    if (!node) return;
    node.classList.toggle('is-hidden', !!hidden);
  }

  function formatProtocolLabel(type) {
    const upper = typeof type === 'string' ? type.trim().toUpperCase() : '';
    return PROTOCOL_LABELS[upper] || 'HTTPS';
  }

  function isHttpProxyType(type) {
    const upper = typeof type === 'string' ? type.trim().toUpperCase() : '';
    return upper === 'PROXY' || upper === 'HTTP' || upper === 'HTTPS';
  }

  function isGlobalAuthActive(configState) {
    return !!(configState && configState.globalAuthEnabled === true && configState.hasGlobalAuth === true);
  }

  function usesGlobalAuth(pc, configState) {
    return !!(pc && !pc.hasCredentials && isHttpProxyType(pc.type) && isGlobalAuthActive(configState));
  }

  function formatControlLevel(level) {
    if (!level) return 'Unavailable';
    return CONTROL_LEVEL_LABELS[level] || String(level);
  }

  function normalizeEditorEndpoint(rawHost, rawPort) {
    let host = String(rawHost || '').trim();
    const port = String(rawPort || '').trim();
    let inferredType = null;
    let inlinePortError = null;

    const schemeMatch = host.match(/^(https?|socks4|socks5|socks):\/\//i);
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      inferredType =
        scheme === 'https' ? 'HTTPS' :
        scheme === 'socks4' ? 'SOCKS4' :
        scheme === 'socks5' ? 'SOCKS5' :
        scheme === 'socks' ? 'SOCKS4' :
        'PROXY';
      host = host.slice(schemeMatch[0].length);
    } else {
      host = host.replace(/^[a-z][a-z0-9+\-.]*:\/\//i, '');
    }

    host = host.replace(/\/.*$/, '');
    if (host.includes('@')) {
      return { host, port, inferredType, inlinePortError: null, hasUserInfo: true };
    }
    const lastColon = host.lastIndexOf(':');
    if (lastColon > -1 && host.indexOf(':') === lastColon) {
      const portStr = host.slice(lastColon + 1).trim();
      const hostPart = host.slice(0, lastColon).trim();
      if (/^\d+$/.test(portStr)) {
        const parsed = Number.parseInt(portStr, 10);
        if (parsed >= 1 && parsed <= 65535) {
          return {
            host: hostPart,
            port: String(parsed),
            inferredType,
            inlinePortError: null,
            hasUserInfo: false
          };
        }
        return {
          host: hostPart,
          port: portStr,
          inferredType,
          inlinePortError: 'Proxy port must be between 1 and 65535.',
          hasUserInfo: false
        };
      }
      return {
        host: hostPart,
        port: portStr,
        inferredType,
        inlinePortError: 'Proxy port must be a whole number between 1 and 65535.',
        hasUserInfo: false
      };
    }
    return { host, port, inferredType, inlinePortError, hasUserInfo: false };
  }

  function isValidIpv4(host) {
    const parts = host.split('.');
    if (parts.length !== 4) return false;
    return parts.every(part => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
  }

  function validateEditorEndpoint(rawHost, rawPort) {
    const { host, port, inferredType, inlinePortError, hasUserInfo } = normalizeEditorEndpoint(rawHost, rawPort);
    if (hasUserInfo) {
      return { ok: false, field: 'host', error: 'Enter credentials in the Username and Password fields, not inside the proxy host.' };
    }
    const cleanHost = host.toLowerCase();
    if (!cleanHost) {
      return { ok: false, field: 'host', error: 'Enter a proxy host (for example, proxy.example.com or 1.2.3.4).' };
    }
    if (
      cleanHost.length > 253 ||
      cleanHost.includes('..') ||
      cleanHost.includes(':') ||
      cleanHost.includes(' ') ||
      cleanHost.includes('?') ||
      cleanHost.includes('#') ||
      !HOSTNAME_RE.test(cleanHost) ||
      !cleanHost.split('.').every(label =>
        label.length >= 1 &&
        label.length <= 63 &&
        /^[a-z0-9-]+$/i.test(label) &&
        !label.startsWith('-') &&
        !label.endsWith('-')
      ) ||
      (/^(?:\d+\.)*\d+$/.test(cleanHost) && !isValidIpv4(cleanHost))
    ) {
      return { ok: false, field: 'host', error: 'Proxy host must be a valid hostname or IPv4 address.' };
    }

    if (inlinePortError) {
      return { ok: false, field: 'host', error: inlinePortError };
    }

    if (!port) {
      return { ok: false, field: 'port', error: 'Enter a proxy port between 1 and 65535.' };
    }
    if (!/^\d+$/.test(port)) {
      return { ok: false, field: 'port', error: 'Proxy port must be a whole number between 1 and 65535.' };
    }
    const parsedPort = Number.parseInt(port, 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      return { ok: false, field: 'port', error: 'Proxy port must be between 1 and 65535.' };
    }

    return { ok: true, host: cleanHost, port: String(parsedPort), inferredType };
  }

  const SERVICE_HOSTS = new Set(['youtube.com', 'twitch.tv']);

  function isValidHostnameOrIpv4(host) {
    if (
      !host ||
      host.length > 253 ||
      host.includes('..') ||
      host.includes(':') ||
      host.includes(' ') ||
      host.includes('?') ||
      host.includes('#') ||
      !HOSTNAME_RE.test(host) ||
      !host.split('.').every(label =>
        label.length >= 1 &&
        label.length <= 63 &&
        /^[a-z0-9-]+$/i.test(label) &&
        !label.startsWith('-') &&
        !label.endsWith('-')
      )
    ) {
      return false;
    }
    if (/^(?:\d+\.)*\d+$/.test(host)) return isValidIpv4(host);
    return true;
  }

  function normalizeCustomDomainInput(rawInput) {
    let host = String(rawInput || '').trim().toLowerCase();
    if (!host) {
      return { ok: false, error: 'Enter a domain or IPv4 address (for example, example.com or 1.2.3.4).' };
    }
    host = host.replace(/^[a-z][a-z0-9+\-.]*:\/\//i, '');
    host = host.replace(/[/?#].*$/, '');
    if (host.includes('@')) {
      return { ok: false, error: 'Enter a domain or IPv4 address without credentials.' };
    }
    const lastColon = host.lastIndexOf(':');
    if (lastColon > -1 && host.indexOf(':') === lastColon) {
      const maybePort = host.slice(lastColon + 1).trim();
      if (/^\d+$/.test(maybePort)) {
        const parsedPort = Number.parseInt(maybePort, 10);
        if (parsedPort >= 1 && parsedPort <= 65535) {
          host = host.slice(0, lastColon).trim();
        }
      }
    }
    if (host.startsWith('*.')) host = host.slice(2);
    host = host.replace(/\.$/, '');
    if (!isValidHostnameOrIpv4(host)) {
      return { ok: false, error: 'Enter a valid domain or IPv4 address (for example, example.com or 1.2.3.4).' };
    }
    return { ok: true, host };
  }

  function getEnabledServiceIds(pc) {
    const domains = Array.isArray(pc?.domains) ? pc.domains : [];
    const hasEnabled = host => domains.some(d =>
      d &&
      d.enabled !== false &&
      String(d.host || '').trim().toLowerCase() === host
    );
    return {
      youtube: hasEnabled('youtube.com'),
      twitch: hasEnabled('twitch.tv')
    };
  }

  function getCustomDomains(pc) {
    const domains = Array.isArray(pc?.domains) ? pc.domains : [];
    const seen = new Set();
    const out = [];
    for (const d of domains) {
      if (!d || d.enabled === false) continue;
      const host = String(d.host || '').trim().toLowerCase();
      if (!host || SERVICE_HOSTS.has(host) || seen.has(host)) continue;
      seen.add(host);
      out.push({ host, enabled: true });
    }
    return out;
  }

  function rebuildProxyDomains(services, customDomains = []) {
    const out = ROUTE_SERVICES
      .filter(s => services[s.id])
      .map(s => ({ host: s.host, enabled: true }));
    const seen = new Set(out.map(d => d.host));
    for (const d of Array.isArray(customDomains) ? customDomains : []) {
      const host = String(d?.host || '').trim().toLowerCase();
      if (!host || seen.has(host) || d?.enabled === false) continue;
      seen.add(host);
      out.push({ host, enabled: true });
    }
    return out;
  }

  function routeSummary(pc, isGlobal, isEnabled = true, masterEnabled = true) {
    if (!masterEnabled) return 'master paused';
    if (!isEnabled) return 'routing paused';
    if (isGlobal) return 'Global';
    const services = getEnabledServiceIds(pc);
    const custom = getCustomDomains(pc);
    const parts = [];
    if (services.youtube) parts.push('YouTube');
    if (services.twitch) parts.push('Twitch');
    if (custom.length > 0) {
      parts.push(parts.length === 0 && custom.length === 1 ? custom[0].host : `${custom.length} custom`);
    }
    return parts.length > 0 ? parts.join(' + ') : 'No routes';
  }

  function formatProxyStatusLine(pc, isGlobal, ip = '', masterEnabled = true) {
    if (!masterEnabled) {
      return { text: 'PAUSED (Master off)', state: 'muted' };
    }
    if (!pc || pc.enabled === false) {
      return { text: 'DISABLED', state: 'muted' };
    }
    const ipSuffix = ip ? ` (${ip})` : '';
    if (isGlobal) {
      return { text: `GLOBAL PROXY ACTIVE${ipSuffix}`, state: 'online' };
    }
    const services = getEnabledServiceIds(pc);
    const custom = getCustomDomains(pc);
    if (custom.length === 0) {
      if (services.youtube && services.twitch) {
        return { text: `ROUTING YOUTUBE & TWITCH${ipSuffix}`, state: 'online' };
      }
      if (services.youtube) {
        return { text: `ROUTING YOUTUBE${ipSuffix}`, state: 'online' };
      }
      if (services.twitch) {
        return { text: `ROUTING TWITCH${ipSuffix}`, state: 'online' };
      }
      return { text: `CONNECTED${ipSuffix}`, state: 'online' };
    }

    const serviceLabels = [];
    if (services.youtube) serviceLabels.push('YOUTUBE');
    if (services.twitch) serviceLabels.push('TWITCH');
    if (serviceLabels.length > 0) {
      return { text: `ROUTING ${serviceLabels.join(', ')} + ${custom.length} CUSTOM${ipSuffix}`, state: 'online' };
    }
    return {
      text: `ROUTING ${custom.length} ${custom.length === 1 ? 'DOMAIN' : 'DOMAINS'}${ipSuffix}`,
      state: 'online'
    };
  }

  function findRoutePrecedenceConflicts(proxyConfigs, targetPc, isGlobal, activeGlobalProxyId = null) {
    if (!Array.isArray(proxyConfigs) || !targetPc || !targetPc.accepted || targetPc.enabled === false || isGlobal) {
      return [];
    }
    const targetServices = getEnabledServiceIds(targetPc);
    const targetCustom = getCustomDomains(targetPc);
    if (!targetServices.youtube && !targetServices.twitch && targetCustom.length === 0) return [];

    const conflicts = [];
    for (const service of ROUTE_SERVICES) {
      if (!targetServices[service.id]) continue;
      for (let i = 0; i < proxyConfigs.length; i++) {
        const candidate = proxyConfigs[i];
        if (!candidate) continue;
        if (candidate.id === targetPc.id) break;
        if (!candidate.accepted || candidate.enabled === false) continue;
        if (activeGlobalProxyId != null && candidate.id === activeGlobalProxyId) continue;
        const candidateServices = getEnabledServiceIds(candidate);
        if (candidateServices[service.id]) {
          conflicts.push({
            serviceId: service.id,
            serviceLabel: service.label,
            winnerName: candidate.name || `Proxy ${i + 1}`
          });
          break;
        }
      }
    }

    for (const customEntry of targetCustom) {
      for (let i = 0; i < proxyConfigs.length; i++) {
        const candidate = proxyConfigs[i];
        if (!candidate) continue;
        if (candidate.id === targetPc.id) break;
        if (!candidate.accepted || candidate.enabled === false) continue;
        if (activeGlobalProxyId != null && candidate.id === activeGlobalProxyId) continue;
        const candidateCustom = getCustomDomains(candidate);
        if (candidateCustom.some(c => c.host === customEntry.host)) {
          conflicts.push({
            serviceId: customEntry.host,
            serviceLabel: customEntry.host,
            winnerName: candidate.name || `Proxy ${i + 1}`
          });
          break;
        }
      }
    }
    return conflicts;
  }

  function setStatusDotState(dot, state) {
    if (!dot) return;
    dot.classList.remove(
      'status-dot--online',
      'status-dot--offline',
      'status-dot--muted',
      'status-dot--warning',
      'status-dot--busy'
    );
    dot.classList.add(`status-dot--${state}`);
  }

  function buildProxySavePayload(proxyConfigs, credentialById = new Map()) {
    return proxyConfigs
      .filter(pc => pc.accepted === true)
      .map(pc => {
        const credential = credentialById.get(pc.id) || {};
        const action = credential.action || pc.credentialAction || 'preserve';
        const seenHosts = new Set();
        const filteredDomains = [];
        for (const d of Array.isArray(pc.domains) ? pc.domains : []) {
          if (!d) continue;
          const host = String(d.host || '').trim().toLowerCase();
          if (!host || seenHosts.has(host)) continue;
          seenHosts.add(host);
          filteredDomains.push({ host, enabled: d.enabled !== false });
        }
        const out = {
          id: pc.id,
          name: pc.name,
          host: pc.host,
          port: pc.port,
          type: pc.type,
          accepted: pc.accepted,
          enabled: pc.enabled !== false,
          domains: filteredDomains,
          credentialAction: action
        };
        if (out.credentialAction === 'replace') {
          out.username = credential.username || '';
          out.password = credential.password || '';
        }
        return out;
      });
  }

  function globalProxyConfirmMessage() {
    return [
      'Global fallback routes all unmatched browser traffic through this proxy.',
      '',
      'Recommended: WebRTC Leak Protection (Auto) will also enable strict protection while Global Fallback is active.',
      '',
      'Enable Global Fallback for this proxy?'
    ].join('\n');
  }

  return {
    ROUTE_SERVICES,
    el,
    clearEl,
    setHidden,
    formatProtocolLabel,
    isHttpProxyType,
    isGlobalAuthActive,
    usesGlobalAuth,
    formatControlLevel,
    normalizeEditorEndpoint,
    validateEditorEndpoint,
    normalizeCustomDomainInput,
    getEnabledServiceIds,
    getCustomDomains,
    rebuildProxyDomains,
    routeSummary,
    formatProxyStatusLine,
    findRoutePrecedenceConflicts,
    setStatusDotState,
    buildProxySavePayload,
    globalProxyConfirmMessage
  };
})();

globalThis.PhantomUI = PhantomUI;
