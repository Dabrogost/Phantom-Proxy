/**
 * Proxy router: PAC script generation, domain expansion, auth handling,
 * Twitch handler lifecycle, and the per-proxy test runner.
 *
 * Importing this module installs the storage, proxy.settings.onChange, and
 * webRequest listeners and reconciles stored proxy state on startup.
 */

'use strict';

import { decryptAuth } from '../core/crypto.js';
import { clearHealthDiagnostic, recordHealthDiagnostic } from './diagnostics.js';
import { mutateStoredConfig } from './configCoordinator.js';

const DEBUG = false;

let _currentTestSession = null;
let _proxyTestLock = Promise.resolve();
// Serializes PAC writes so back-to-back storage events can't race and let an
// older PAC win at chrome.proxy.settings.set().
let _syncQueue = Promise.resolve();
let _startupReady = Promise.resolve();
let _activeSyncCount = 0;
const _pendingStorageSyncs = new Set();
const PROXY_TEST_ENDPOINTS = Object.freeze([
  {
    id: 'cloudflare-trace',
    url: 'https://www.cloudflare.com/cdn-cgi/trace',
    domains: ['www.cloudflare.com', 'cloudflare.com'],
    parse: text => text.match(/^ip=(.+)$/m)?.[1]?.trim()
  },
  {
    id: 'aws-checkip',
    url: 'https://checkip.amazonaws.com/',
    domains: ['checkip.amazonaws.com'],
    parse: text => text.trim()
  },
  {
    id: 'ipify',
    url: 'https://api64.ipify.org?format=json',
    domains: ['api64.ipify.org'],
    parse: text => JSON.parse(text).ip
  },
  {
    id: 'icanhazip',
    url: 'https://icanhazip.com/',
    domains: ['icanhazip.com'],
    parse: text => text.trim()
  }
]);
const PROXY_TEST_DOMAINS = Object.freeze(
  [...new Set(PROXY_TEST_ENDPOINTS.flatMap(endpoint => endpoint.domains))]
);
const PROXY_TEST_CACHE_TTL_MS = 60_000;
const _proxyTestCache = new Map();
let _proxyConfigRevision = 0;
const VALID_PAC_TYPES = new Set(['PROXY', 'HTTPS', 'SOCKS4', 'SOCKS5']);
const PROXY_AUTH_ATTEMPT_TTL_MS = 60_000;
const PROXY_AUTH_ATTEMPT_CAP = 1024;
const CONTROLLABLE_PROXY_LEVELS = new Set([
  'controllable_by_this_extension',
  'controlled_by_this_extension'
]);
const PROXY_CONTROL_DIAGNOSTIC_ID = 'proxyControl';
const EMPTY_ROUTE_MODEL = Object.freeze({
  specificRoutes: Object.freeze([]),
  globalRoute: null,
  globalAuth: null,
  routeCount: 0,
  hasRoutes: false,
  globalRequested: false,
  testRequested: false,
  chromeServiceBypassEnabled: true
});
let _routeGeneration = 0;
let _effectiveRouteGeneration = 0;
let _requestedRouteModel = EMPTY_ROUTE_MODEL;
let _effectiveRouteModel = EMPTY_ROUTE_MODEL;
let _desiredPacData = null;
let _desiredTwitchHandlerActive = false;
let _twitchHandlerSyncQueue = Promise.resolve();
let _lastSyncedTwitchHandlerActive = null;
let _controlRecoveryQueued = false;
let _controlRecoveryDirty = false;
let _deferredControlCheckQueued = false;
let _lastControlDiagnosticKey = null;
const _pendingSelfGlobalCleanups = [];
const _authAttempts = new Map();

function recordSelfGlobalCleanup(fromGlobalId) {
  if (_pendingSelfGlobalCleanups.length >= 16) _pendingSelfGlobalCleanups.shift();
  _pendingSelfGlobalCleanups.push(fromGlobalId);
}

function removeSelfGlobalCleanup(fromGlobalId) {
  const index = _pendingSelfGlobalCleanups.lastIndexOf(fromGlobalId);
  if (index !== -1) _pendingSelfGlobalCleanups.splice(index, 1);
}

function consumeSelfGlobalCleanup(oldC, newC) {
  if (
    oldC?.enabled !== newC?.enabled ||
    oldC?.chromeServiceProxyBypass !== newC?.chromeServiceProxyBypass ||
    oldC?.globalProxyEnabled !== true ||
    newC?.globalProxyEnabled !== false ||
    newC?.globalProxyId !== null
  ) {
    return false;
  }
  const index = _pendingSelfGlobalCleanups.indexOf(oldC?.globalProxyId);
  if (index === -1) return false;
  _pendingSelfGlobalCleanups.splice(index, 1);
  return true;
}
let _proxyRuntimeStatus = {
  available: !!chrome.proxy?.settings,
  levelOfControl: null,
  controlledByThisExtension: false,
  conflict: false,
  requested: { active: false, routeCount: 0, global: false, test: false },
  effective: { active: false, routeCount: 0, global: false },
  mode: null,
  error: null
};
const CHROME_SERVICE_BYPASS_DOMAINS = [
  'optimizationguide-pa.googleapis.com',
  'optimizationguide.googleapis.com',
  'gemini.google.com',
  'bard.google.com',
  'generativelanguage.googleapis.com',
  'accounts.google.com',
  'oauthaccountmanager.googleapis.com',
  'update.googleapis.com',
  'tools.google.com',
  'clients1.google.com',
  'clients2.google.com',
  'clients3.google.com',
  'clients4.google.com',
  'clients5.google.com',
  'clients6.google.com',
  'dl.google.com',
  'dl-ssl.google.com',
  'edgedl.me.gvt1.com',
  'redirector.gvt1.com',
  'redirector.gvt2.com',
  'gvt1.com',
  'gvt2.com',
  'gvt3.com',
  'storage.googleapis.com',
  'commondatastorage.googleapis.com',
  'www.googleapis.com',
  'aratea-pa.googleapis.com',
  'scone-pa.clients6.google.com',
  'gstatic.com',
  'googleusercontent.com'
];
const YOUTUBE_SMART_LINK_DOMAINS = [
  'googlevideo.com',
  'ytimg.com',
  'ggpht.com',
  'youtube-nocookie.com',
  'youtu.be',
  'youtubei.googleapis.com',
  'youtube.googleapis.com'
];
const SMART_TWITCH_SOURCE_DOMAINS = Object.freeze(['twitch.tv']);
const SMART_TWITCH_EXACT_HOSTS = Object.freeze(['gql.twitch.tv', 'usher.ttvnw.net']);
const SMART_TWITCH_SUFFIX_DOMAINS = Object.freeze(['playlist.ttvnw.net', 'playlist.live-video.net']);
const SMART_TWITCH_WEAVER_HOST_RE = /^video-weaver\.[a-z0-9-]+(?:\.[a-z0-9-]+)*\.hls\.ttvnw\.net$/;
const TWITCH_PROXY_SCRIPT_ID = 'phantom_proxy_twitch';
const TWITCH_PROXY_STATE_EVENT = '__PHANTOM_PROXY_TWITCH_STATE__';
const PROXY_DOMAIN_EXPANSION = Object.freeze({
  'youtube.com': YOUTUBE_SMART_LINK_DOMAINS
});

function isSmartTwitchDomain(domain) {
  return SMART_TWITCH_SOURCE_DOMAINS.includes(domain);
}

function expandDomains(domains) {
  const expanded = new Set(domains);

  for (const d of domains) {
    if (PROXY_DOMAIN_EXPANSION[d]) {
      PROXY_DOMAIN_EXPANSION[d].forEach(ext => expanded.add(ext));
    }
  }
  return Array.from(expanded);
}

function buildPacDomainConditions(domains) {
  return domains
    .map(d => (
      isValidIpv4Host(d)
        ? `host === ${JSON.stringify(d)}`
        : `host === ${JSON.stringify(d)} || dnsDomainIs(host, ${JSON.stringify('.' + d)})`
    ))
    .join(' || ');
}

function buildRouteMatchers(rawDomains) {
  const smartTwitch = rawDomains.some(isSmartTwitchDomain);
  const otherDomains = rawDomains.filter(d => !isSmartTwitchDomain(d));
  const domains = [...new Set([
    ...expandDomains(otherDomains),
    ...(smartTwitch ? SMART_TWITCH_SUFFIX_DOMAINS : [])
  ])];
  const exactHosts = smartTwitch
    ? SMART_TWITCH_EXACT_HOSTS.filter(host => !domains.some(domain => domainMatches(host, domain)))
    : [];
  const hostPatterns = smartTwitch && !domains.some(domain => domainMatches('video-weaver.x.hls.ttvnw.net', domain))
    ? [SMART_TWITCH_WEAVER_HOST_RE]
    : [];
  return {
    domains,
    exactHosts,
    hostPatterns,
    smartTwitch,
    hasMatchers: domains.length > 0 || exactHosts.length > 0 || hostPatterns.length > 0
  };
}

function buildPacRouteConditions({ domains = [], exactHosts = [], hostPatterns = [] }) {
  const parts = [];
  if (domains.length > 0) parts.push(buildPacDomainConditions(domains));
  for (const exactHost of exactHosts) {
    parts.push(`host === ${JSON.stringify(exactHost)}`);
  }
  for (const pattern of hostPatterns) {
    parts.push(`${pattern.toString()}.test(host)`);
  }
  return parts.join(' || ');
}

function shuffleEndpoints(endpoints) {
  const copy = [...endpoints];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function isLikelyIpv6(ip) {
  if (!ip.includes(':') || !/^[a-f0-9:]+$/i.test(ip)) return false;
  if ((ip.startsWith(':') && !ip.startsWith('::')) || (ip.endsWith(':') && !ip.endsWith('::'))) return false;
  const doubleColons = ip.split('::');
  if (doubleColons.length > 2) return false;
  const hasCompression = doubleColons.length === 2;
  const groups = ip.split(':').filter(part => part.length > 0);
  if (!groups.every(part => /^[a-f0-9]{1,4}$/i.test(part))) return false;
  if (hasCompression) return groups.length < 8;
  return groups.length === 8;
}

function isLikelyIp(value) {
  if (typeof value !== 'string') return false;
  const ip = value.trim();
  if (!ip || ip.length > 64) return false;
  const ipv4Parts = ip.split('.');
  if (ipv4Parts.length === 4 && ipv4Parts.every(part => /^\d{1,3}$/.test(part))) {
    return ipv4Parts.every(part => Number(part) >= 0 && Number(part) <= 255);
  }
  return isLikelyIpv6(ip);
}

async function fetchProxyIp(signal) {
  const endpoints = shuffleEndpoints(PROXY_TEST_ENDPOINTS).slice(0, 2);
  let lastError = 'No verification endpoint available';

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint.url, {
        signal,
        cache: 'no-cache'
      });

      if (!res.ok) {
        lastError = `${endpoint.id}: HTTP ${res.status}`;
        continue;
      }

      const text = await res.text();
      const ip = endpoint.parse(text);

      if (!isLikelyIp(ip)) {
        lastError = `${endpoint.id}: invalid IP response`;
        continue;
      }

      return {
        ok: true,
        ip: ip.trim(),
        providerId: endpoint.id
      };
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      lastError = `${endpoint.id}: ${err?.message || 'request failed'}`;
    }
  }

  return {
    ok: false,
    error: lastError
  };
}

function normalizeProxyHost(value) {
  if (typeof value !== 'string') return null;
  const host = value.trim().toLowerCase().replace(/\.$/, '');
  return isSafeHost(host) ? host : null;
}

function normalizeProxyPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function normalizeProxyType(value) {
  const type = typeof value === 'string' ? value.toUpperCase() : '';
  return VALID_PAC_TYPES.has(type) ? type : null;
}

function canonicalizeProxyConfig(pc) {
  if (!pc || pc.accepted !== true) return null;
  const id = Number.isSafeInteger(pc.id) ? pc.id : null;
  const type = normalizeProxyType(pc.type);
  const host = normalizeProxyHost(pc.host);
  const port = normalizeProxyPort(pc.port);
  if (id === null || !type || !host || port == null) return null;
  return {
    id,
    accepted: true,
    type,
    host,
    port,
    enabled: pc.enabled !== false,
    domains: Array.isArray(pc.domains) ? pc.domains : [],
    authIv: pc.authIv,
    authCipher: pc.authCipher
  };
}

function getProxyString(pc) {
  const normalized = canonicalizeProxyConfig(pc);
  const type = normalized?.type;
  const host = normalized?.host;
  const port = normalized?.port;

  if (!type || !host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return "'DIRECT'";
  }

  return JSON.stringify(`${type} ${host}:${port}`);
}

function isValidIpv4Host(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every(part => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

function isSafeHost(host) {
  if (
    typeof host !== 'string' ||
    host.length === 0 ||
    host.length > 253 ||
    !/^[a-z0-9.-]+$/i.test(host) ||
    host.includes('..') ||
    host.startsWith('.') ||
    host.endsWith('.')
  ) {
    return false;
  }
  const labels = host.split('.');
  const validLabels = labels.every(label =>
    label.length >= 1 &&
    label.length <= 63 &&
    !label.startsWith('-') &&
    !label.endsWith('-')
  );
  if (!validLabels) return false;
  if (/^(?:\d+\.)*\d+$/.test(host)) return isValidIpv4Host(host);
  return true;
}

function isSafeProxyConfig(pc) {
  return canonicalizeProxyConfig(pc) !== null;
}

function isProxyEnabled(pc) {
  return pc?.enabled !== false;
}

function isValidStoredAuthBlob(value, maxLen) {
  return (
    (typeof value === 'string' && value.length > 0 && value.length <= maxLen) ||
    (Array.isArray(value) && value.length > 0 && value.length <= maxLen && value.every(n => Number.isInteger(n) && n >= 0 && n <= 255))
  );
}

function hasStoredAuth(pc) {
  return !!(
    pc &&
    typeof pc === 'object' &&
    !Array.isArray(pc) &&
    isValidStoredAuthBlob(pc.authIv, 128) &&
    isValidStoredAuthBlob(pc.authCipher, 2048)
  );
}

function normalizeGlobalProxyAuth(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.enabled !== true || !hasStoredAuth(raw)) return null;
  return {
    authIv: raw.authIv,
    authCipher: raw.authCipher
  };
}

function getProxyTestCacheFingerprint(pc, globalAuth = null) {
  const normalized = canonicalizeProxyConfig(pc);
  const usesGlobalFallbackAuth = !!(
    normalized &&
    (normalized.type === 'PROXY' || normalized.type === 'HTTPS') &&
    !hasStoredAuth(pc) &&
    hasStoredAuth(globalAuth)
  );
  return JSON.stringify({
    id: normalized?.id,
    type: normalized?.type,
    host: normalized?.host,
    port: normalized?.port,
    enabled: normalized?.enabled === true,
    hasAuth: hasStoredAuth(pc),
    usesGlobalFallbackAuth,
    globalAuthIv: usesGlobalFallbackAuth ? globalAuth.authIv : null,
    revision: _proxyConfigRevision
  });
}

function getEnabledRouteDomains(pc) {
  if (!Array.isArray(pc.domains)) return [];
  return pc.domains
    .filter(d => d && d.enabled !== false && typeof d.host === 'string')
    .map(d => normalizeProxyHost(d.host))
    .filter(Boolean);
}

function routeFingerprint(pc) {
  return JSON.stringify({
    id: pc?.id,
    type: pc?.type,
    host: pc?.host,
    port: pc?.port,
    enabled: pc?.enabled === true
  });
}

function domainMatches(host, domain) {
  if (isValidIpv4Host(domain)) return host === domain;
  return host === domain || host.endsWith('.' + domain);
}

function getRequestHostname(requestUrl) {
  try {
    const host = String(new URL(requestUrl).hostname || '').toLowerCase().replace(/\.$/, '');
    return host && host.length <= 253 ? host : null;
  } catch {
    return null;
  }
}

function routeMatchesHost(route, host) {
  if (Array.isArray(route.domains) && route.domains.some(domain => domainMatches(host, domain))) {
    return true;
  }
  if (Array.isArray(route.exactHosts) && route.exactHosts.includes(host)) {
    return true;
  }
  if (Array.isArray(route.hostPatterns) && route.hostPatterns.some(pattern => pattern.test(host))) {
    return true;
  }
  return false;
}

function hasSmartTwitchRoute(routeModel) {
  return !!(
    routeModel?.hasRoutes &&
    Array.isArray(routeModel.specificRoutes) &&
    routeModel.specificRoutes.some(route => route.smartTwitch === true)
  );
}

function resolveRouteForRequest(routeModel, requestUrl) {
  if (!routeModel?.hasRoutes) return null;
  const requestHost = getRequestHostname(requestUrl);
  if (!requestHost) return null;
  if (
    routeModel.chromeServiceBypassEnabled &&
    CHROME_SERVICE_BYPASS_DOMAINS.some(domain => domainMatches(requestHost, domain))
  ) {
    return null;
  }
  for (const route of routeModel.specificRoutes) {
    if (routeMatchesHost(route, requestHost)) return route.proxy;
  }
  return routeModel.globalRoute?.proxy || null;
}

function findAuthProxyConfig(routeModel, requestUrl, challengerHost, challengerPort) {
  const route = resolveRouteForRequest(routeModel, requestUrl);
  if (!route || (route.type !== 'PROXY' && route.type !== 'HTTPS')) return null;
  const host = normalizeProxyHost(challengerHost);
  const port = normalizeProxyPort(challengerPort);
  if (!host || port == null || host !== route.host || port !== route.port) return null;
  if (hasStoredAuth(route)) return route;
  if (hasStoredAuth(routeModel?.globalAuth)) {
    return {
      ...route,
      authIv: routeModel.globalAuth.authIv,
      authCipher: routeModel.globalAuth.authCipher
    };
  }
  return null;
}

function isProxyEffectivelyRouted(pc) {
  const normalized = canonicalizeProxyConfig(pc);
  if (!normalized || !_effectiveRouteModel.hasRoutes) return false;
  const fingerprint = routeFingerprint(normalized);
  return _effectiveRouteModel.specificRoutes.some(route => routeFingerprint(route.proxy) === fingerprint) ||
    routeFingerprint(_effectiveRouteModel.globalRoute?.proxy) === fingerprint;
}

function isProxyEffectiveForTestEndpoints(pc) {
  const normalized = canonicalizeProxyConfig(pc);
  if (!normalized || !_effectiveRouteModel.hasRoutes) return false;
  const fingerprint = routeFingerprint(normalized);
  return PROXY_TEST_DOMAINS.every(domain =>
    routeFingerprint(resolveRouteForRequest(_effectiveRouteModel, `https://${domain}/`)) === fingerprint
  );
}

function getProxyRuntimeStatusSnapshot() {
  return {
    available: _proxyRuntimeStatus.available,
    levelOfControl: _proxyRuntimeStatus.levelOfControl,
    controlledByThisExtension: _proxyRuntimeStatus.controlledByThisExtension,
    conflict: _proxyRuntimeStatus.conflict,
    requested: { ..._proxyRuntimeStatus.requested },
    effective: { ..._proxyRuntimeStatus.effective },
    mode: _proxyRuntimeStatus.mode,
    error: _proxyRuntimeStatus.error
  };
}

function getStaleProxyRuntimeStatusSnapshot() {
  return {
    ...getProxyRuntimeStatusSnapshot(),
    stale: true
  };
}

function isControllableProxyLevel(levelOfControl) {
  return CONTROLLABLE_PROXY_LEVELS.has(levelOfControl);
}

function proxyValueMatchesDesired(value) {
  return !!(
    _requestedRouteModel.hasRoutes &&
    _desiredPacData &&
    value?.mode === 'pac_script' &&
    value?.pacScript?.data === _desiredPacData
  );
}

async function syncProxyControlDiagnostic() {
  const status = _proxyRuntimeStatus;
  const needsDiagnostic = (status.requested.active && !status.effective.active) || !!status.error;
  const diagnosticKey = needsDiagnostic
    ? `${status.available}:${status.levelOfControl || 'unknown'}:${status.error || ''}`
    : 'clear';
  if (_lastControlDiagnosticKey === diagnosticKey) return;
  _lastControlDiagnosticKey = diagnosticKey;
  if (diagnosticKey === 'clear') {
    await clearHealthDiagnostic(PROXY_CONTROL_DIAGNOSTIC_ID);
    return;
  }
  await recordHealthDiagnostic(PROXY_CONTROL_DIAGNOSTIC_ID, {
    area: 'proxy',
    severity: 'warning',
    message: status.error && !status.requested.active
      ? 'Phantom Proxy settings were not fully released.'
      : (status.conflict
          ? 'Proxy routing is requested but Chrome proxy settings are controlled elsewhere.'
          : 'Proxy routing is requested but is not effective.'),
    action: status.conflict
      ? 'Release proxy control from the other extension or browser policy.'
      : 'Disable and re-enable the requested proxy route.',
    error: status.error
  });
}

async function notifyOpenTwitchTabs(target) {
  if (typeof chrome.tabs?.query !== 'function' || typeof chrome.scripting?.executeScript !== 'function') {
    return;
  }
  const tabs = await chrome.tabs.query({ url: '*://*.twitch.tv/*' }).catch(() => []);
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    if (!Number.isInteger(tab?.id)) continue;
    const injection = target
      ? {
          target: { tabId: tab.id, allFrames: true },
          world: 'MAIN',
          files: ['content/twitch_handler.js']
        }
      : {
          target: { tabId: tab.id, allFrames: true },
          world: 'MAIN',
          args: [TWITCH_PROXY_STATE_EVENT],
          func: (eventName) => {
            window.dispatchEvent(new CustomEvent(eventName, { detail: { active: false } }));
          }
        };
    await chrome.scripting.executeScript(injection).catch(() => {});
  }
}

function syncTwitchProxyHandler() {
  const shouldBeActive = _proxyRuntimeStatus.effective.active === true &&
    hasSmartTwitchRoute(_effectiveRouteModel);
  _desiredTwitchHandlerActive = shouldBeActive;
  if (
    typeof chrome.scripting?.getRegisteredContentScripts !== 'function' ||
    typeof chrome.scripting?.registerContentScripts !== 'function' ||
    typeof chrome.scripting?.unregisterContentScripts !== 'function'
  ) {
    return _twitchHandlerSyncQueue;
  }
  const nextTask = _twitchHandlerSyncQueue.then(async () => {
    try {
      while (true) {
        const target = _desiredTwitchHandlerActive;
        let existing = [];
        try {
          existing = await chrome.scripting.getRegisteredContentScripts({ ids: [TWITCH_PROXY_SCRIPT_ID] });
        } catch (_) {
          existing = [];
        }
        if (target) {
          if (existing.length === 0) {
            await chrome.scripting.registerContentScripts([{
              id: TWITCH_PROXY_SCRIPT_ID,
              js: ['content/twitch_handler.js'],
              matches: ['*://*.twitch.tv/*'],
              runAt: 'document_start',
              world: 'MAIN',
              allFrames: true,
              persistAcrossSessions: true
            }]);
          }
          if (_lastSyncedTwitchHandlerActive !== true) {
            await notifyOpenTwitchTabs(true);
          }
        } else {
          if (existing.length > 0) {
            await chrome.scripting.unregisterContentScripts({ ids: [TWITCH_PROXY_SCRIPT_ID] });
          }
          if (_lastSyncedTwitchHandlerActive === true || existing.length > 0) {
            await notifyOpenTwitchTabs(false);
          }
        }
        _lastSyncedTwitchHandlerActive = target;
        if (_desiredTwitchHandlerActive === target) break;
      }
    } catch (_) {}
  });
  _twitchHandlerSyncQueue = nextTask.catch(() => {});
  return nextTask;
}

async function applyObservedProxyControl(details, generation = _routeGeneration, error = null) {
  if (generation !== _routeGeneration) return getStaleProxyRuntimeStatusSnapshot();
  const levelOfControl = details?.levelOfControl || null;
  const controlledByThisExtension = levelOfControl === 'controlled_by_this_extension';
  const effective = controlledByThisExtension && proxyValueMatchesDesired(details?.value);
  let statusError = error ? String(error?.message || error) : null;
  if (!statusError && controlledByThisExtension && _requestedRouteModel.hasRoutes && !effective) {
    statusError = 'Chrome proxy settings do not match the requested PAC route';
  }
  if (!statusError && controlledByThisExtension && !_requestedRouteModel.hasRoutes &&
      details?.value?.mode === 'pac_script') {
    statusError = 'Chrome still reports a Phantom Proxy-controlled PAC route after release';
  }
  _effectiveRouteModel = effective ? _requestedRouteModel : EMPTY_ROUTE_MODEL;
  _effectiveRouteGeneration = effective ? generation : 0;
  _proxyRuntimeStatus = {
    available: !!chrome.proxy?.settings && !error,
    levelOfControl,
    controlledByThisExtension,
    conflict: _requestedRouteModel.hasRoutes && !!levelOfControl && !isControllableProxyLevel(levelOfControl),
    requested: {
      active: _requestedRouteModel.hasRoutes,
      routeCount: _requestedRouteModel.routeCount,
      global: _requestedRouteModel.globalRequested,
      test: _requestedRouteModel.testRequested
    },
    effective: {
      active: effective,
      routeCount: effective ? _requestedRouteModel.routeCount : 0,
      global: effective && !!_requestedRouteModel.globalRoute
    },
    mode: details?.value?.mode || null,
    error: statusError
  };
  await syncProxyControlDiagnostic();
  await syncTwitchProxyHandler();
  return generation !== _routeGeneration
    ? getStaleProxyRuntimeStatusSnapshot()
    : getProxyRuntimeStatusSnapshot();
}

async function inspectProxyControl(generation = _routeGeneration) {
  if (!chrome.proxy?.settings || typeof chrome.proxy.settings.get !== 'function') {
    return applyObservedProxyControl(null, generation, 'Chrome proxy settings inspection is unavailable');
  }
  try {
    const details = await chrome.proxy.settings.get({ incognito: false });
    return applyObservedProxyControl(details, generation);
  } catch (error) {
    return applyObservedProxyControl(null, generation, error);
  }
}

async function waitForSettledProxyRouting() {
  while (true) {
    const startup = _startupReady;
    const sync = _syncQueue;
    const storageSyncs = [..._pendingStorageSyncs];
    const generation = _routeGeneration;
    await Promise.allSettled([startup, sync, ...storageSyncs]);
    if (_activeSyncCount === 0 && _pendingStorageSyncs.size === 0 &&
        _syncQueue === sync && _routeGeneration === generation) {
      break;
    }
  }
}

async function inspectSettledProxyControl() {
  for (let attempt = 0; attempt < 3; attempt++) {
    await waitForSettledProxyRouting();
    const generation = _routeGeneration;
    const status = await inspectProxyControl(generation);
    if (status.stale !== true && _activeSyncCount === 0 && _pendingStorageSyncs.size === 0 &&
        generation === _routeGeneration) {
      return status;
    }
  }
  return getProxyRuntimeStatusSnapshot();
}

export async function getProxyRoutingStatus({ refresh = false } = {}) {
  if (refresh) {
    await inspectSettledProxyControl();
  }
  return getProxyRuntimeStatusSnapshot();
}

function invalidateProxyRouteAuthority() {
  const generation = ++_routeGeneration;
  _requestedRouteModel = EMPTY_ROUTE_MODEL;
  _effectiveRouteModel = EMPTY_ROUTE_MODEL;
  _effectiveRouteGeneration = 0;
  _desiredPacData = null;
  _proxyRuntimeStatus = {
    ..._proxyRuntimeStatus,
    requested: { active: false, routeCount: 0, global: false, test: false },
    effective: { active: false, routeCount: 0, global: false }
  };
  return generation;
}

export function syncProxyState(proxyConfigs) {
  _activeSyncCount++;
  const generation = invalidateProxyRouteAuthority();
  const operation = _syncQueue.then(() => _syncProxyStateImpl(proxyConfigs, generation));
  const next = operation.catch(async error => {
    if (generation === _routeGeneration) await applyObservedProxyControl(null, generation, error);
    await recordHealthDiagnostic('proxyPacSync', {
      area: 'proxy',
      severity: 'warning',
      message: 'Proxy routing state could not be reconciled.',
      action: 'Open proxy settings and save the desired route again.',
      error: error?.message || error
    });
    return generation !== _routeGeneration
      ? getStaleProxyRuntimeStatusSnapshot()
      : getProxyRuntimeStatusSnapshot();
  }).finally(() => {
    _activeSyncCount = Math.max(0, _activeSyncCount - 1);
  });
  _syncQueue = next.then(() => {}, () => {}); // never let a failure stall the queue
  return next;
}

async function _syncProxyStateImpl(proxyConfigs, generation) {
  const sourceConfigs = Array.isArray(proxyConfigs) ? proxyConfigs : [];
  const [{ config = {} }, { globalProxyAuth = null }] = await Promise.all([
    chrome.storage.local.get('config'),
    chrome.storage.local.get('globalProxyAuth')
  ]);
  if (generation !== _routeGeneration) return getStaleProxyRuntimeStatusSnapshot();
  const normalizedGlobalAuth = normalizeGlobalProxyAuth(globalProxyAuth);
  const masterEnabled = config?.enabled !== false;
  if (!masterEnabled) _currentTestSession = null;
  let globalEnabled = config?.globalProxyEnabled === true;
  let globalId = config?.globalProxyId;
  const chromeServiceBypassEnabled = config?.chromeServiceProxyBypass !== false;
  const canonicalConfigs = sourceConfigs.map(canonicalizeProxyConfig).filter(Boolean);
  const selectedGlobalProxy = globalEnabled && globalId != null
    ? canonicalConfigs.find(pc => pc.id === globalId) || null
    : null;

  if (globalEnabled && globalId != null && !selectedGlobalProxy) {
    let cleanedGlobalId = null;
    let hadCleanupId = false;
    try {
      const mutation = await mutateStoredConfig(latestConfig => {
        if (generation !== _routeGeneration) return null;
        const latestId = latestConfig?.globalProxyId;
        const latestSelectionIsInvalid = latestConfig?.globalProxyEnabled === true &&
          latestId != null &&
          !canonicalConfigs.some(pc => pc.id === latestId);
        if (!latestSelectionIsInvalid) return null;
        cleanedGlobalId = latestId;
        hadCleanupId = true;
        recordSelfGlobalCleanup(latestId);
        return { ...latestConfig, globalProxyEnabled: false, globalProxyId: null };
      });
      if (hadCleanupId && mutation?.changed !== true) {
        removeSelfGlobalCleanup(cleanedGlobalId);
      }
    } catch (error) {
      if (hadCleanupId) removeSelfGlobalCleanup(cleanedGlobalId);
      throw error;
    }
    if (generation !== _routeGeneration) return getStaleProxyRuntimeStatusSnapshot();
    globalEnabled = false;
    globalId = null;
  }

  let scriptData = "function FindProxyForURL(url, host) { \n";
  scriptData += "  host = String(host || '').toLowerCase().replace(/\\.$/, '');\n";
  let fallbackStr = "'DIRECT'";
  const specificRoutes = [];
  let globalRoute = null;

  if (chromeServiceBypassEnabled) {
    scriptData += `  if (${buildPacDomainConditions(CHROME_SERVICE_BYPASS_DOMAINS)}) return 'DIRECT';\n`;
  }

  const testProxy = masterEnabled && _currentTestSession
    ? canonicalConfigs.find(pc =>
        pc.enabled && pc.id === _currentTestSession.id &&
        routeFingerprint(pc) === _currentTestSession.fingerprint
      ) || null
    : null;
  if (testProxy) {
    scriptData += `  if (${buildPacDomainConditions(PROXY_TEST_DOMAINS)}) return ${getProxyString(testProxy)};\n`;
    specificRoutes.push({ proxy: testProxy, domains: [...PROXY_TEST_DOMAINS], test: true });
  }

  for (const pc of canonicalConfigs) {
    const { id } = pc;
    const proxyStr = getProxyString(pc);
    const isSelectedGlobal = !!(selectedGlobalProxy && id === globalId);

    // Selected Global Fallback acts purely as the unmatched-traffic fallback so
    // its hidden YouTube/Twitch toggles and custom addresses cannot shadow
    // another proxy's explicit routes or trigger the Twitch handler unexpectedly.
    if (isSelectedGlobal) {
      if (masterEnabled && pc.enabled) {
        fallbackStr = proxyStr;
        globalRoute = { proxy: pc };
      }
      continue;
    }

    const routeMatchers = masterEnabled && pc.enabled
      ? buildRouteMatchers(getEnabledRouteDomains(pc))
      : { domains: [], exactHosts: [], hostPatterns: [], smartTwitch: false, hasMatchers: false };

    // Add domain-specific rules
    if (routeMatchers.hasMatchers) {
      scriptData += `  if (${buildPacRouteConditions(routeMatchers)}) return ${proxyStr};\n`;
      specificRoutes.push({
        proxy: pc,
        domains: routeMatchers.domains,
        exactHosts: routeMatchers.exactHosts,
        hostPatterns: routeMatchers.hostPatterns,
        smartTwitch: routeMatchers.smartTwitch
      });
    }
  }

  scriptData += `  return ${fallbackStr};\n}`;
  const routeKeys = new Set(specificRoutes.map(route => routeFingerprint(route.proxy)));
  if (globalRoute) routeKeys.add(routeFingerprint(globalRoute.proxy));
  const requestedRouteModel = {
    specificRoutes,
    globalRoute,
    globalAuth: normalizedGlobalAuth,
    routeCount: routeKeys.size,
    hasRoutes: routeKeys.size > 0,
    globalRequested: masterEnabled && globalEnabled,
    testRequested: !!testProxy,
    chromeServiceBypassEnabled
  };

  if (generation !== _routeGeneration) return getStaleProxyRuntimeStatusSnapshot();
  _requestedRouteModel = requestedRouteModel;
  _desiredPacData = requestedRouteModel.hasRoutes ? scriptData : null;
  _proxyRuntimeStatus = {
    ..._proxyRuntimeStatus,
    requested: {
      active: requestedRouteModel.hasRoutes,
      routeCount: requestedRouteModel.routeCount,
      global: requestedRouteModel.globalRequested,
      test: requestedRouteModel.testRequested
    },
    effective: { active: false, routeCount: 0, global: false },
    error: null
  };

  try {
    if (!chrome.proxy?.settings || typeof chrome.proxy.settings.get !== 'function') {
      return applyObservedProxyControl(null, generation, 'Chrome proxy settings inspection is unavailable');
    }
    let beforeDetails;
    try {
      beforeDetails = await chrome.proxy.settings.get({ incognito: false });
    } catch (error) {
      return applyObservedProxyControl(null, generation, error);
    }
    if (generation !== _routeGeneration) return getStaleProxyRuntimeStatusSnapshot();

    const beforeLevel = beforeDetails?.levelOfControl || null;
    const beforeMode = beforeDetails?.value?.mode || null;
    const beforeEffective = beforeLevel === 'controlled_by_this_extension' &&
      proxyValueMatchesDesired(beforeDetails?.value);

    if (requestedRouteModel.hasRoutes && beforeEffective) {
      const before = await applyObservedProxyControl(beforeDetails, generation);
      if (generation !== _routeGeneration) return getStaleProxyRuntimeStatusSnapshot();
      await clearHealthDiagnostic('proxyPacSync');
      return generation !== _routeGeneration ? getStaleProxyRuntimeStatusSnapshot() : before;
    }

    // When we have no routing to do, release chrome.proxy.settings so other
    // proxy/VPN extensions can take control. Chrome only lets one extension
    // own this setting at a time, and calling .set() — even with a no-op
    // DIRECT PAC — would bump them to "controlled_by_other_extensions".
    if (!requestedRouteModel.hasRoutes) {
      const alreadyReleased = beforeLevel !== 'controlled_by_this_extension' ||
        beforeMode !== 'pac_script';
      if (alreadyReleased && beforeLevel === 'controllable_by_this_extension') {
        const before = await applyObservedProxyControl(beforeDetails, generation);
        if (generation !== _routeGeneration) return getStaleProxyRuntimeStatusSnapshot();
        await clearHealthDiagnostic('proxyPacSync');
        return generation !== _routeGeneration ? getStaleProxyRuntimeStatusSnapshot() : before;
      }
      await chrome.proxy.settings.clear({ scope: 'regular' });
      if (generation !== _routeGeneration) return getStaleProxyRuntimeStatusSnapshot();
      await inspectProxyControl(generation);
      await clearHealthDiagnostic('proxyPacSync');
      if (generation !== _routeGeneration) return getStaleProxyRuntimeStatusSnapshot();
      if (DEBUG) console.log('[Phantom Proxy] No active proxies; released proxy settings.');
      return getProxyRuntimeStatusSnapshot();
    }

    if (!isControllableProxyLevel(beforeLevel)) {
      // Remove any dormant Phantom Proxy preference while another controller wins;
      // otherwise Chrome could reactivate an obsolete PAC when that control
      // is later released.
      await chrome.proxy.settings.clear({ scope: 'regular' });
      if (generation !== _routeGeneration) return getStaleProxyRuntimeStatusSnapshot();
      await inspectProxyControl(generation);
      if (generation !== _routeGeneration) return getStaleProxyRuntimeStatusSnapshot();
      return getProxyRuntimeStatusSnapshot();
    }

    await chrome.proxy.settings.set({
      value: { mode: 'pac_script', pacScript: { data: scriptData } },
      scope: 'regular'
    });
    if (generation !== _routeGeneration) return getStaleProxyRuntimeStatusSnapshot();
    await inspectProxyControl(generation);
    await clearHealthDiagnostic('proxyPacSync');
    if (generation !== _routeGeneration) return getStaleProxyRuntimeStatusSnapshot();
    if (DEBUG) console.log('[Phantom Proxy] Proxy PAC script synced. Total configs:', sourceConfigs.length);
    return getProxyRuntimeStatusSnapshot();
  } catch (err) {
    if (generation === _routeGeneration) await applyObservedProxyControl(null, generation, err);
    await recordHealthDiagnostic('proxyPacSync', {
      area: 'proxy',
      severity: 'warning',
      message: 'Proxy PAC settings could not be applied.',
      action: 'Check proxy settings, or disable and re-enable the selected proxy route.',
      error: err?.message || err
    });
    if (DEBUG) console.error('[Phantom Proxy] Failed to update proxy settings:', err);
    return generation !== _routeGeneration
      ? getStaleProxyRuntimeStatusSnapshot()
      : getProxyRuntimeStatusSnapshot();
  }
}

function finishProxyTestSession() {
  if (!_currentTestSession) return Promise.resolve();
  _currentTestSession = null;
  const task = (async () => {
    invalidateProxyRouteAuthority();
    let latestProxyConfigs = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision = _proxyConfigRevision;
      const stored = await chrome.storage.local.get('proxyConfigs');
      latestProxyConfigs = Array.isArray(stored.proxyConfigs) ? stored.proxyConfigs : [];
      if (revision === _proxyConfigRevision) break;
    }
    await syncProxyState(latestProxyConfigs);
  })();
  _pendingStorageSyncs.add(task);
  return task.finally(() => {
    _pendingStorageSyncs.delete(task);
  });
}

async function canUseProxyTestCache(pc) {
  const status = await inspectSettledProxyControl();
  return status.effective.active && isProxyEffectivelyRouted(pc);
}

async function tryReuseProxyTestCache(pc, cacheFingerprint, globalAuth = null) {
  const cached = _proxyTestCache.get(pc.id);
  if (
    cached?.ok !== true ||
    cached.fingerprint !== cacheFingerprint ||
    Date.now() - cached.checkedAt >= PROXY_TEST_CACHE_TTL_MS
  ) {
    return null;
  }
  if (
    await canUseProxyTestCache(pc) &&
    _proxyTestCache.get(pc.id) === cached &&
    getProxyTestCacheFingerprint(pc, globalAuth) === cacheFingerprint &&
    Date.now() - cached.checkedAt < PROXY_TEST_CACHE_TTL_MS
  ) {
    const { checkedAt, fingerprint, ...cachedResult } = cached;
    return cachedResult;
  }
  if (_proxyTestCache.get(pc.id) === cached) {
    _proxyTestCache.delete(pc.id);
  }
  return null;
}

/**
 * Encapsulates the sequential lock + PAC-swap + fetch flow for a proxy test.
 */
export async function runProxyTest(proxyId) {
  const [
    { proxyConfigs: cachedProxyConfigs = [] },
    { globalProxyAuth: cachedGlobalProxyAuth = null }
  ] = await Promise.all([
    chrome.storage.local.get('proxyConfigs'),
    chrome.storage.local.get('globalProxyAuth')
  ]);
  const cachedPc = proxyId === undefined
    ? null
    : cachedProxyConfigs.find(p => p.id === proxyId && isSafeProxyConfig(p) && isProxyEnabled(p));

  if (!cachedPc) {
    return { ok: false, error: 'Proxy not configured' };
  }

  const cachedGlobalAuth = normalizeGlobalProxyAuth(cachedGlobalProxyAuth);
  const cacheFingerprint = getProxyTestCacheFingerprint(cachedPc, cachedGlobalAuth);
  const reusedResult = await tryReuseProxyTestCache(cachedPc, cacheFingerprint, cachedGlobalAuth);
  if (reusedResult) return reusedResult;

  const currentLock = _proxyTestLock;
  const nextLock = (async () => {
    await currentLock;
    try {
      const [
        { proxyConfigs = [] },
        { globalProxyAuth = null }
      ] = await Promise.all([
        chrome.storage.local.get('proxyConfigs'),
        chrome.storage.local.get('globalProxyAuth')
      ]);
      const pc = proxyId === undefined
        ? null
        : proxyConfigs.find(p => p.id === proxyId && isSafeProxyConfig(p) && isProxyEnabled(p));

      if (!pc) {
        return { ok: false, error: 'Proxy not configured' };
      }

      const lockedGlobalAuth = normalizeGlobalProxyAuth(globalProxyAuth);
      const lockedCacheFingerprint = getProxyTestCacheFingerprint(pc, lockedGlobalAuth);
      const lockedReusedResult = await tryReuseProxyTestCache(pc, lockedCacheFingerprint, lockedGlobalAuth);
      if (lockedReusedResult) return lockedReusedResult;

      const canonicalPc = canonicalizeProxyConfig(pc);
      _currentTestSession = {
        id: canonicalPc.id,
        fingerprint: routeFingerprint(canonicalPc)
      };
      const routeStatus = await syncProxyState(proxyConfigs);
      if (!routeStatus.effective.active || !isProxyEffectiveForTestEndpoints(canonicalPc)) {
        await finishProxyTestSession();
        return { ok: false, error: 'Proxy route is not effective' };
      }
      await new Promise(r => setTimeout(r, 150)); // Tiny grace period for Chrome to apply PAC settings

      const beforeFetchStatus = await inspectSettledProxyControl();
      if (!beforeFetchStatus.effective.active || !isProxyEffectiveForTestEndpoints(canonicalPc) ||
          _currentTestSession?.fingerprint !== routeFingerprint(canonicalPc)) {
        await finishProxyTestSession();
        return { ok: false, error: 'Proxy route lost control before test' };
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);

      try {
        const result = await fetchProxyIp(controller.signal);
        clearTimeout(timeoutId);
        if (result.ok) {
          const effectiveStatus = await inspectSettledProxyControl();
          if (!effectiveStatus.effective.active || !isProxyEffectiveForTestEndpoints(pc)) {
            return { ok: false, error: 'Proxy route lost control during test' };
          }
          const [
            { proxyConfigs: latestProxyConfigs = [] },
            { globalProxyAuth: latestGlobalProxyAuth = null }
          ] = await Promise.all([
            chrome.storage.local.get('proxyConfigs'),
            chrome.storage.local.get('globalProxyAuth')
          ]);
          const latestPc = latestProxyConfigs.find(candidate =>
            candidate.id === pc.id && isSafeProxyConfig(candidate) && isProxyEnabled(candidate)
          );
          if (!latestPc || routeFingerprint(canonicalizeProxyConfig(latestPc)) !== _currentTestSession?.fingerprint ||
              !isProxyEffectiveForTestEndpoints(latestPc)) {
            return { ok: false, error: 'Proxy route changed during test' };
          }
          const latestFingerprint = getProxyTestCacheFingerprint(latestPc, normalizeGlobalProxyAuth(latestGlobalProxyAuth));
          const { ip, providerId } = result;
          if (latestFingerprint === lockedCacheFingerprint) {
            const success = {
              ok: true,
              proxyId: pc.id,
              ip,
              providerId,
              fingerprint: lockedCacheFingerprint,
              checkedAt: Date.now()
            };
            _proxyTestCache.set(pc.id, success);
          }
          return { ok: true, proxyId: pc.id, ip, providerId };
        }
        return { ok: false, error: result.error };
      } catch (fetchErr) {
        const error = fetchErr.name === 'AbortError' ? 'Timeout' : fetchErr.message;
        return { ok: false, error };
      } finally {
        clearTimeout(timeoutId);
        await finishProxyTestSession();
      }
    } catch (err) {
      await finishProxyTestSession().catch(() => {});
      return { ok: false, error: err.message };
    }
  })();

  _proxyTestLock = nextLock.then(() => {}, () => {}); // always release even on error
  return nextLock;
}

// Listen for proxyConfigs, routing config, and globalProxyAuth changes to update routing dynamically
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  const proxyConfigsChanged = !!changes.proxyConfigs;
  const globalAuthChanged = !!changes.globalProxyAuth;
  const oldC = changes.config?.oldValue;
  const newC = changes.config?.newValue;
  const routingConfigChanged = !!changes.config && (
    oldC?.enabled !== newC?.enabled ||
    oldC?.globalProxyEnabled !== newC?.globalProxyEnabled ||
    oldC?.globalProxyId !== newC?.globalProxyId ||
    oldC?.chromeServiceProxyBypass !== newC?.chromeServiceProxyBypass
  );
  if (!proxyConfigsChanged && !routingConfigChanged && !globalAuthChanged) return;
  if (!proxyConfigsChanged && !globalAuthChanged && routingConfigChanged && consumeSelfGlobalCleanup(oldC, newC)) return;

  if (proxyConfigsChanged || globalAuthChanged) {
    _proxyConfigRevision++;
    _proxyTestCache.clear();
  }
  const task = (async () => {
    const listenerGeneration = invalidateProxyRouteAuthority();
    let desiredProxyConfigs = proxyConfigsChanged
      ? (Array.isArray(changes.proxyConfigs.newValue) ? changes.proxyConfigs.newValue : [])
      : null;

    if (proxyConfigsChanged) {
      const oldConfigs = Array.isArray(changes.proxyConfigs.oldValue) ? changes.proxyConfigs.oldValue : [];
      if (oldConfigs.length > desiredProxyConfigs.length) {
        await mutateStoredConfig(config => {
          if (listenerGeneration !== _routeGeneration || config?.globalProxyId == null) return null;
          const stillExists = desiredProxyConfigs.some(pc => pc.id === config.globalProxyId);
          return stillExists
            ? null
            : { ...config, globalProxyEnabled: false, globalProxyId: null };
        });
      }
    }

    if (!desiredProxyConfigs) {
      const stored = await chrome.storage.local.get('proxyConfigs');
      if (listenerGeneration !== _routeGeneration) return;
      desiredProxyConfigs = Array.isArray(stored.proxyConfigs) ? stored.proxyConfigs : [];
    }
    if (listenerGeneration === _routeGeneration) syncProxyState(desiredProxyConfigs);
  })();
  _pendingStorageSyncs.add(task);
  try {
    await task;
  } finally {
    _pendingStorageSyncs.delete(task);
  }
});

function scheduleProxyControlRecovery() {
  _controlRecoveryDirty = true;
  if (_controlRecoveryQueued) return;
  _controlRecoveryQueued = true;
  Promise.resolve().then(async () => {
    while (_controlRecoveryDirty) {
      _controlRecoveryDirty = false;
      const { proxyConfigs = [] } = await chrome.storage.local.get('proxyConfigs');
      await syncProxyState(Array.isArray(proxyConfigs) ? proxyConfigs : []);
    }
  }).catch(async error => {
    await recordHealthDiagnostic('proxyPacSync', {
      area: 'proxy',
      severity: 'warning',
      message: 'Proxy routing could not recover after Chrome proxy control changed.',
      action: 'Disable and re-enable the requested proxy route.',
      error: error?.message || error
    });
  }).finally(() => {
    _controlRecoveryQueued = false;
    if (_controlRecoveryDirty) scheduleProxyControlRecovery();
  });
}

function handleProxyControlObservation(details, generation = _routeGeneration) {
  return applyObservedProxyControl(details, generation).then(status => {
    const controllable = isControllableProxyLevel(details?.levelOfControl);
    const needsRecovery =
      (_requestedRouteModel.hasRoutes && !status.effective.active) ||
      (!_requestedRouteModel.hasRoutes && !!status.error);
    if (controllable && needsRecovery) {
      scheduleProxyControlRecovery();
    }
  }).catch(() => {});
}

function scheduleDeferredProxyControlCheck() {
  if (_deferredControlCheckQueued) return;
  _deferredControlCheckQueued = true;
  waitForSettledProxyRouting().then(async () => {
    _deferredControlCheckQueued = false;
    if (_activeSyncCount > 0 || _pendingStorageSyncs.size > 0) {
      scheduleDeferredProxyControlCheck();
      return;
    }
    const generation = _routeGeneration;
    if (!chrome.proxy?.settings || typeof chrome.proxy.settings.get !== 'function') return;
    const details = await chrome.proxy.settings.get({ incognito: false });
    if (generation !== _routeGeneration || _activeSyncCount > 0 || _pendingStorageSyncs.size > 0) {
      scheduleDeferredProxyControlCheck();
      return;
    }
    await handleProxyControlObservation(details, generation);
  }).catch(() => {
    _deferredControlCheckQueued = false;
  });
}

if (chrome.proxy?.settings?.onChange?.addListener) {
  chrome.proxy.settings.onChange.addListener(details => {
    if (_activeSyncCount > 0 || _pendingStorageSyncs.size > 0) {
      scheduleDeferredProxyControlCheck();
      return;
    }
    const generation = _routeGeneration;
    handleProxyControlObservation(details, generation);
  });
}

// Initialize proxy state on startup.
_startupReady = chrome.storage.local.get(['proxyConfigs']).then(async ({ proxyConfigs }) => {
  await syncProxyState(Array.isArray(proxyConfigs) ? proxyConfigs : []);
}).catch(async error => {
  await recordHealthDiagnostic('proxyPacSync', {
    area: 'proxy',
    severity: 'warning',
    message: 'Stored proxy routing state could not be recovered.',
    action: 'Open proxy settings and save the desired route again.',
    error: error?.message || error
  });
});

// Proxy Authentication Handler
function reserveProxyAuthAttempt(requestId) {
  if (typeof requestId !== 'string' || !requestId) return false;
  const now = Date.now();
  for (const [id, timestamp] of _authAttempts) {
    if (now - timestamp < PROXY_AUTH_ATTEMPT_TTL_MS) break;
    _authAttempts.delete(id);
  }
  if (_authAttempts.has(requestId)) return false;
  if (_authAttempts.size >= PROXY_AUTH_ATTEMPT_CAP) return false;
  _authAttempts.set(requestId, now);
  return true;
}

function releaseProxyAuthAttempt(requestId) {
  if (typeof requestId === 'string' && requestId) {
    _authAttempts.delete(requestId);
  }
}

chrome.webRequest.onCompleted?.addListener(
  details => releaseProxyAuthAttempt(details?.requestId),
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onErrorOccurred?.addListener(
  details => releaseProxyAuthAttempt(details?.requestId),
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onAuthRequired.addListener(
  function(details, callback) {
    if (!details.isProxy) {
      callback({});
      return;
    }

    const requestId = details.requestId;
    if (!reserveProxyAuthAttempt(requestId)) {
      if (DEBUG) console.warn('[Phantom Proxy] Proxy auth looped. Cancelling request.', details.url);
      callback({ cancel: true });
      return;
    }

    Promise.resolve().then(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        await waitForSettledProxyRouting();
        const status = await inspectProxyControl();
        if (_activeSyncCount > 0 || _pendingStorageSyncs.size > 0) {
          continue;
        }
        if (!status.effective.active || _effectiveRouteGeneration === 0) return { cancel: true };
        const effectiveGeneration = _effectiveRouteGeneration;
        const pc = findAuthProxyConfig(
          _effectiveRouteModel,
          details.url,
          details.challenger?.host,
          details.challenger?.port
        );
        if (!pc) return { cancel: true };
        const auth = await decryptAuth(pc.authIv, pc.authCipher);
        if (_effectiveRouteGeneration !== effectiveGeneration) return { cancel: true };
        const username = auth?.username;
        const password = auth?.password;
        if (!username || !password) return { cancel: true };
        return { authCredentials: { username, password } };
      }
      return { cancel: true };
    }).then(callback).catch(err => {
      if (DEBUG) console.error('[Phantom Proxy] Error in proxy auth:', err);
      callback({ cancel: true });
    });
  },
  { urls: ["<all_urls>"] },
  ["asyncBlocking"]
);
