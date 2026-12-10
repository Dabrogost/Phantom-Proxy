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

  function routeSummary(pc, isGlobal, isEnabled = true, masterEnabled = true) {
    if (!masterEnabled) return 'master paused';
    if (!isEnabled) return 'routing paused';
    if (isGlobal) return 'Global';
    const services = getEnabledServiceIds(pc);
    if (services.youtube && services.twitch) return 'YouTube + Twitch';
    if (services.youtube) return 'YouTube';
    if (services.twitch) return 'Twitch';
    return 'No routes';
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

  function findRoutePrecedenceConflicts(proxyConfigs, targetPc, isGlobal, activeGlobalProxyId = null) {
    if (!Array.isArray(proxyConfigs) || !targetPc || !targetPc.accepted || targetPc.enabled === false || isGlobal) {
      return [];
    }
    const targetServices = getEnabledServiceIds(targetPc);
    if (!targetServices.youtube && !targetServices.twitch) return [];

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
        const allowedHosts = new Set(['youtube.com', 'twitch.tv']);
        const filteredDomains = (Array.isArray(pc.domains) ? pc.domains : [])
          .filter(d => d && allowedHosts.has(String(d.host || '').trim().toLowerCase()))
          .map(d => ({ host: String(d.host).trim().toLowerCase(), enabled: d.enabled !== false }));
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
    formatControlLevel,
    normalizeEditorEndpoint,
    validateEditorEndpoint,
    getEnabledServiceIds,
    routeSummary,
    formatProxyStatusLine,
    findRoutePrecedenceConflicts,
    setStatusDotState,
    buildProxySavePayload,
    globalProxyConfirmMessage
  };
})();

globalThis.PhantomUI = PhantomUI;
