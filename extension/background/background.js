/**
 * Phantom Proxy - Service Worker (MV3 Background)
 * Coordinates lifecycle startup, proxy routing, WebRTC leak protection, and message routing.
 *
 * MV3 NOTE: This service worker is ephemeral and may restart at any time.
 * All persistent state must be stored in chrome.storage.
 */

'use strict';

import * as router from '../core/messageRouter.js';
import { registerAll } from './handlers/index.js';
import { DEFAULT_CONFIG } from './configState.js';
import { serializeConfigMutation } from './configCoordinator.js';
import './proxy.js';
import { syncWebRtcLeakProtection } from './webrtc.js';
import { clearHealthDiagnostic, recordHealthDiagnostic } from './diagnostics.js';

const DEBUG = false;

// --- INSTALL / STARTUP ---
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  try {
    await serializeConfigMutation(async () => {
      if (reason === 'install') {
        await chrome.storage.local.set({
          config: { ...DEFAULT_CONFIG },
          proxyConfigs: []
        });
        if (DEBUG) console.log('[Phantom Proxy] Installed. Default config applied.');
      } else if (reason === 'update') {
        const { config: existingConfig, proxyConfigs: existingProxies } = await chrome.storage.local.get(['config', 'proxyConfigs']);
        const updates = {};
        if (existingConfig && typeof existingConfig === 'object' && !Array.isArray(existingConfig)) {
          if (Object.keys(DEFAULT_CONFIG).some(key => existingConfig[key] === undefined)) {
            const mergedConfig = { ...DEFAULT_CONFIG };
            for (const [key, value] of Object.entries(existingConfig)) {
              if (value !== undefined) mergedConfig[key] = value;
            }
            updates.config = mergedConfig;
          }
        } else {
          updates.config = { ...DEFAULT_CONFIG };
        }
        if (!Array.isArray(existingProxies)) {
          updates.proxyConfigs = [];
        }
        if (Object.keys(updates).length > 0) {
          await chrome.storage.local.set(updates);
        }
      }
    });

    const { config: storedConfig, proxyConfigs: storedProxyConfigs = [] } = await chrome.storage.local.get(['config', 'proxyConfigs']);
    await syncWebRtcLeakProtection(storedConfig || {}, Array.isArray(storedProxyConfigs) ? storedProxyConfigs : []);
    await clearHealthDiagnostic('webrtcWakeRecovery');
  } catch (err) {
    if (DEBUG) console.error('[Phantom Proxy] onInstalled error:', err);
  }
});

chrome.runtime.onStartup.addListener(async () => {
  try {
    const { config: storedConfig, proxyConfigs: storedProxyConfigs = [] } = await chrome.storage.local.get(['config', 'proxyConfigs']);
    await syncWebRtcLeakProtection(storedConfig || {}, Array.isArray(storedProxyConfigs) ? storedProxyConfigs : []);
    await clearHealthDiagnostic('webrtcWakeRecovery');
  } catch (err) {
    if (DEBUG) console.error('[Phantom Proxy] onStartup error:', err);
  }
});

// --- MESSAGE ROUTER WIRING ---
registerAll(router);
router.attachListener();

// Browser-level ChromeSetting values outlive an MV3 worker. Reconcile
// WebRTC leak protection on every ordinary worker wake because runtime.onStartup
// is not emitted for service-worker eviction/recreation.
chrome.storage.local.get(['config', 'proxyConfigs']).then(({ config, proxyConfigs }) =>
  syncWebRtcLeakProtection(config || {}, proxyConfigs || [])
).then(() => clearHealthDiagnostic('webrtcWakeRecovery')).catch(err => {
  recordHealthDiagnostic('webrtcWakeRecovery', {
    area: 'webrtc',
    severity: 'warning',
    message: 'Stored WebRTC privacy controls could not be recovered on worker wake.',
    action: 'Reload the extension, then turn WebRTC Leak Protection off and on.',
    error: err?.message || err
  });
  if (DEBUG) console.error('[Phantom Proxy] WebRTC wake recovery failed:', err);
});
