/**
 * Core configuration message handlers.
 */

'use strict';

import { DEFAULT_CONFIG, validateConfig } from '../configState.js';
import { serializeConfigMutation } from '../configCoordinator.js';
import { syncProxyState } from '../proxy.js';
import { syncWebRtcLeakProtection } from '../webrtc.js';
import { clearHealthDiagnostic } from '../diagnostics.js';

export async function handleConfigGet() {
  const { config } = await chrome.storage.local.get('config');
  return { ...DEFAULT_CONFIG, ...validateConfig(config) };
}

export function handleConfigSet(msg) {
  return serializeConfigMutation(async () => {
    const { config: currentConfig = {} } = await chrome.storage.local.get('config');
    const validated = validateConfig(msg?.config);
    const newConfig = { ...currentConfig, ...validated };
    await chrome.storage.local.set({ config: newConfig });
    const { proxyConfigs = [] } = await chrome.storage.local.get('proxyConfigs');

    const masterStateChanged = currentConfig.enabled !== newConfig.enabled;
    const proxyStateChanged = masterStateChanged ||
      currentConfig.globalProxyEnabled !== newConfig.globalProxyEnabled ||
      currentConfig.globalProxyId !== newConfig.globalProxyId ||
      currentConfig.chromeServiceProxyBypass !== newConfig.chromeServiceProxyBypass;

    let effectiveConfig = newConfig;
    if (proxyStateChanged) {
      const runWithNestedMutations = serializeConfigMutation.allowNestedMutations || (fn => fn());
      await runWithNestedMutations(() => syncProxyState(proxyConfigs));
      const { config: syncedConfig } = await chrome.storage.local.get('config');
      if (syncedConfig && typeof syncedConfig === 'object') {
        effectiveConfig = syncedConfig;
      }
    }

    await syncWebRtcLeakProtection(effectiveConfig, proxyConfigs);
    if (typeof clearHealthDiagnostic === 'function') {
      await clearHealthDiagnostic('webrtcWakeRecovery');
    }

    return { ok: true };
  });
}
