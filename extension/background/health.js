/**
 * Phantom Proxy health diagnostics.
 *
 * This module intentionally returns counts and coarse statuses only. It must
 * never expose proxy hosts, URLs, credentials, or stored auth data.
 */

'use strict';

import {
  getWebRtcLeakProtectionStatus,
  syncWebRtcLeakProtection
} from './webrtc.js';
import { getProxyRoutingStatus } from './proxy.js';

const ALLOWED_ROUTE_DOMAINS = new Set(['youtube.com', 'twitch.tv']);

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function sanitizeText(value, maxLength = 160) {
  return String(value ?? '')
    .replace(/\b(?:https?|socks4|socks5|socks):\/\/\S+/gi, '[url]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, '[host]')
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, '[host]')
    .replace(/[^\S\r\n]+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function isConfiguredProxy(pc) {
  const port = Number(pc?.port);
  return !!(
    pc &&
    typeof pc.host === 'string' &&
    pc.host.trim() &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535
  );
}

function isActiveProxy(pc) {
  return pc?.accepted === true && pc.enabled !== false;
}

function summarizeWebRtcStatus(status, config) {
  const mode = typeof config?.webRtcLeakProtection === 'string'
    ? config.webRtcLeakProtection
    : 'auto';

  return {
    available: status?.available === true,
    mode: status?.mode || mode,
    requestedMode: status?.requestedMode || mode,
    requested: status?.requested === true,
    enabled: status?.enabled === true,
    masterEnabled: status?.masterEnabled !== false,
    desiredAction: status?.desiredAction || null,
    value: status?.value ?? null,
    levelOfControl: status?.levelOfControl ?? null,
    controllable: status?.controllable === true,
    controlledByThisExtension: status?.controlledByThisExtension === true,
    effective: status?.effective === true,
    released: status?.released === true,
    protected: status?.protected === true,
    partial: status?.partial === true,
    recommended: status?.recommended === true,
    error: status?.error || null
  };
}

function countEnabledProxyDomains(proxyConfigs, config = {}) {
  const globalId = config?.globalProxyEnabled === true && config?.globalProxyId != null
    ? config.globalProxyId
    : null;
  let count = 0;
  for (const pc of asArray(proxyConfigs)) {
    if (!isConfiguredProxy(pc) || !isActiveProxy(pc)) continue;
    if (globalId !== null && pc.id === globalId) continue;
    count += asArray(pc.domains).filter(domain =>
      domain?.enabled !== false &&
      ALLOWED_ROUTE_DOMAINS.has(String(domain?.host || '').trim().toLowerCase())
    ).length;
  }
  return count;
}

function makeIssue(severity, area, message, action = null) {
  return { severity, area, message, action };
}

function normalizeHealthDiagnostics(raw) {
  const entries = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? Object.entries(raw)
    : [];
  return entries
    .map(([id, entry]) => ({
      id: sanitizeText(id, 80),
      area: sanitizeText(entry?.area || 'system', 40) || 'system',
      severity: ['info', 'warning', 'error'].includes(entry?.severity) ? entry.severity : 'warning',
      message: sanitizeText(entry?.message || 'Background health diagnostic recorded.'),
      action: entry?.action ? sanitizeText(entry.action, 220) : null,
      error: entry?.error ? sanitizeText(entry.error) : null,
      ts: Number.isSafeInteger(entry?.ts) ? entry.ts : null
    }))
    .filter(entry => entry.message)
    .sort((a, b) => (b.ts || 0) - (a.ts || 0));
}

function computeOverall({
  masterEnabled,
  webrtc,
  effectiveGlobalProxy,
  proxyRouting,
  diagnostics
}) {
  const issues = [];

  if (!masterEnabled) {
    issues.push(makeIssue(
      'info',
      'master',
      'Phantom Proxy routing is disabled.',
      'Turn on the master routing switch to re-enable proxy and WebRTC controls.'
    ));
  }

  if (proxyRouting?.error) {
    issues.push(makeIssue(
      'warning',
      'proxy',
      masterEnabled
        ? 'Chrome proxy settings do not match Phantom Proxy’s requested routing state.'
        : 'Phantom Proxy could not verify that proxy routing was fully released.',
      masterEnabled
        ? 'Disable and re-enable the requested proxy route, or release conflicting proxy control.'
        : 'Reload the extension, then turn the master routing switch on and off again.'
    ));
  } else if (masterEnabled && proxyRouting?.requested === true && proxyRouting?.effective !== true) {
    issues.push(makeIssue(
      'warning',
      'proxy',
      proxyRouting.conflict
        ? 'Proxy routing is requested, but Chrome proxy settings are controlled elsewhere.'
        : 'Proxy routing is requested, but the requested PAC route is not effective.',
      proxyRouting.conflict
        ? 'Release proxy control from the other extension or browser policy.'
        : 'Disable and re-enable the requested proxy route.'
    ));
  }

  if (!webrtc?.enabled && (webrtc?.controlledByThisExtension || webrtc?.reconciliationError)) {
    issues.push(makeIssue(
      'warning',
      'webrtc',
      webrtc?.controlledByThisExtension
        ? 'WebRTC leak protection remains controlled by Phantom Proxy while its effective request is off.'
        : 'WebRTC leak protection could not release its Chrome privacy setting.',
      'Reload the extension, then turn WebRTC Leak Protection off and on.'
    ));
  } else if ((webrtc?.enabled || effectiveGlobalProxy) && !webrtc?.available) {
    issues.push(makeIssue(
      'warning',
      'webrtc',
      'WebRTC leak protection could not inspect Chrome privacy settings.',
      'Check browser support for Chrome privacy settings.'
    ));
  } else if (webrtc?.enabled && (!webrtc?.controlledByThisExtension || webrtc?.error)) {
    const externallyControlled = webrtc?.levelOfControl && webrtc?.controllable === false;
    issues.push(makeIssue(
      'warning',
      'webrtc',
      externallyControlled
        ? 'WebRTC leak protection is controlled by another extension or browser policy.'
        : 'WebRTC leak protection is requested but is not controlled by Phantom Proxy.',
      externallyControlled
        ? 'Disable the conflicting extension or browser policy if you want Phantom Proxy to control WebRTC leak protection.'
        : 'Turn WebRTC Leak Protection off and on, or reload the extension.'
    ));
  } else if (webrtc?.enabled && !webrtc?.effective) {
    issues.push(makeIssue(
      'warning',
      'webrtc',
      'WebRTC leak protection is requested, but Chrome has not applied the requested policy.',
      'Turn WebRTC Leak Protection off and on, or reload the extension.'
    ));
  } else if (effectiveGlobalProxy && !webrtc?.protected) {
    issues.push(makeIssue(
      'warning',
      'webrtc',
      'Global proxy is effective, but WebRTC leak protection is not fully active.',
      'Set WebRTC Leak Protection to Auto or Strict.'
    ));
  }

  for (const diagnostic of diagnostics) {
    issues.push(makeIssue(
      diagnostic.severity,
      diagnostic.area,
      diagnostic.message,
      diagnostic.action
    ));
  }

  if (!masterEnabled) {
    return { status: 'disabled', issues };
  }
  if (diagnostics.some(diagnostic => diagnostic.severity === 'error')) {
    return { status: 'error', issues };
  }
  if (
    diagnostics.some(diagnostic => diagnostic.severity === 'warning') ||
    issues.some(issue => issue.severity === 'warning')
  ) {
    return { status: 'degraded', issues };
  }
  return { status: 'healthy', issues };
}

export async function getHealthStatus(consistencyAttempt = 0) {
  const manifestData = chrome.runtime.getManifest();
  const storage = await chrome.storage.local.get([
    'config',
    'proxyConfigs',
    'healthDiagnostics'
  ]);

  const config = storage.config || {};
  const masterEnabled = config.enabled !== false;
  const proxyConfigs = asArray(storage.proxyConfigs);
  const configuredProxies = proxyConfigs.filter(isConfiguredProxy);
  const acceptedProxies = configuredProxies.filter(pc => pc.accepted === true);
  const globalProxyId = config.globalProxyId;
  const selectedGlobalProxy = globalProxyId != null
    ? configuredProxies.find(pc => pc.id === globalProxyId) || null
    : null;
  const globalProxyConfigured = selectedGlobalProxy?.accepted === true;
  const globalProxyRouteEnabled = globalProxyConfigured && selectedGlobalProxy.enabled !== false;
  const routedDomainCount = countEnabledProxyDomains(proxyConfigs, config);
  const proxyRuntime = await getProxyRoutingStatus({ refresh: true });
  const requestedRouting = proxyRuntime?.requested?.active === true ||
    routedDomainCount > 0 ||
    (config.globalProxyEnabled === true && globalProxyRouteEnabled);
  const effectiveRouting = proxyRuntime?.effective?.active === true;
  const effectiveGlobalProxy = proxyRuntime?.effective?.global === true;
  const proxyLevel = proxyRuntime?.levelOfControl || null;
  const proxyConflict = masterEnabled && requestedRouting && !!proxyLevel && ![
    'controllable_by_this_extension',
    'controlled_by_this_extension'
  ].includes(proxyLevel);

  // proxyControl is a cached mirror of the runtime state refreshed above.
  // Suppress it here so one ownership mismatch cannot appear twice.
  const diagnostics = normalizeHealthDiagnostics(storage.healthDiagnostics)
    .filter(diagnostic => diagnostic.id !== 'proxyControl');

  const webrtcReconciliation = await syncWebRtcLeakProtection(config, proxyConfigs);
  const latestPrivacyState = await chrome.storage.local.get(['config', 'proxyConfigs']);
  const latestConfig = latestPrivacyState.config || {};
  const latestProxyConfigs = asArray(latestPrivacyState.proxyConfigs);
  if (
    consistencyAttempt < 2 &&
    (JSON.stringify(latestConfig) !== JSON.stringify(config) ||
      JSON.stringify(latestProxyConfigs) !== JSON.stringify(proxyConfigs))
  ) {
    return getHealthStatus(consistencyAttempt + 1);
  }

  const webrtcSummary = summarizeWebRtcStatus(
    await getWebRtcLeakProtectionStatus(config, proxyConfigs, { authoritative: false }),
    config
  );
  const webrtc = {
    ...webrtcSummary,
    ...(webrtcReconciliation?.ok === false &&
      webrtcReconciliation?.stale !== true &&
      webrtcReconciliation?.available !== false &&
      !webrtcSummary.enabled
      ? { reconciliationError: 'WebRTC reconciliation failed' }
      : {})
  };

  const health = {
    generatedAt: Date.now(),
    manifest: {
      version: manifestData.version || null,
      minimumChromeVersion: manifestData.minimum_chrome_version || null
    },
    master: {
      enabled: masterEnabled
    },
    proxy: {
      configuredCount: configuredProxies.length,
      acceptedCount: acceptedProxies.length,
      routedDomainCount,
      globalProxyEnabled: config.globalProxyEnabled === true,
      globalProxyConfigured,
      globalProxyRouteEnabled,
      requestedRouting,
      effectiveRouting,
      effectiveGlobalProxy,
      effectiveRouteCount: Number(proxyRuntime?.effective?.routeCount) || 0,
      levelOfControl: proxyLevel,
      controlledByThisExtension: proxyRuntime?.controlledByThisExtension === true,
      conflict: masterEnabled && (proxyRuntime?.conflict === true || proxyConflict),
      error: proxyRuntime?.error ? 'Proxy routing status mismatch' : null
    },
    webrtc,
    diagnostics,
    overall: null
  };

  health.overall = computeOverall({
    masterEnabled,
    webrtc,
    effectiveGlobalProxy,
    proxyRouting: {
      requested: health.proxy.requestedRouting,
      effective: health.proxy.effectiveRouting,
      conflict: health.proxy.conflict,
      error: health.proxy.error
    },
    diagnostics
  });

  return health;
}
