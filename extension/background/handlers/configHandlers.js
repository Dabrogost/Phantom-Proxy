/**
 * Core configuration and global proxy authentication message handlers.
 */

'use strict';

import { encryptAuth } from '../../core/crypto.js';
import { DEFAULT_CONFIG, validateConfig } from '../configState.js';
import { serializeConfigMutation } from '../configCoordinator.js';
import { syncProxyState } from '../proxy.js';
import { syncWebRtcLeakProtection } from '../webrtc.js';
import { clearHealthDiagnostic } from '../diagnostics.js';

const MAX_GLOBAL_AUTH_CREDENTIAL_LEN = 256;
const MAX_GLOBAL_AUTH_IV_LEN = 128;
const MAX_GLOBAL_AUTH_CIPHER_LEN = 2048;

function isValidGlobalAuthBlob(value, maxLen) {
  return (
    (typeof value === 'string' && value.length > 0 && value.length <= maxLen) ||
    (Array.isArray(value) && value.length > 0 && value.length <= maxLen && value.every(n => Number.isInteger(n) && n >= 0 && n <= 255))
  );
}

function hasEncryptedGlobalAuth(entry) {
  return !!(
    entry &&
    typeof entry === 'object' &&
    !Array.isArray(entry) &&
    isValidGlobalAuthBlob(entry.authIv, MAX_GLOBAL_AUTH_IV_LEN) &&
    isValidGlobalAuthBlob(entry.authCipher, MAX_GLOBAL_AUTH_CIPHER_LEN)
  );
}

async function resolveGlobalAuthUpdate(rawUpdate, currentGlobalAuth) {
  if (!rawUpdate || typeof rawUpdate !== 'object' || Array.isArray(rawUpdate)) {
    return { ok: false, error: 'Invalid global auth update' };
  }

  const action = rawUpdate.action || 'preserve';
  if (rawUpdate.enabled !== undefined && typeof rawUpdate.enabled !== 'boolean') {
    return { ok: false, error: 'Invalid global auth enabled flag' };
  }

  if (action === 'replace') {
    const username = typeof rawUpdate.username === 'string' ? rawUpdate.username.trim() : '';
    const password = typeof rawUpdate.password === 'string' ? rawUpdate.password : '';
    if (!username || !password) {
      return { ok: false, error: 'Global auth requires username and password' };
    }
    if (username.length > MAX_GLOBAL_AUTH_CREDENTIAL_LEN || password.length > MAX_GLOBAL_AUTH_CREDENTIAL_LEN) {
      return { ok: false, error: 'Global auth credentials too long' };
    }
    const enc = await encryptAuth(username, password);
    if (!enc) {
      return { ok: false, error: 'Failed to store global auth credentials' };
    }
    const enabled = rawUpdate.enabled !== false;
    return {
      ok: true,
      mode: 'set',
      value: {
        enabled,
        authIv: enc.iv,
        authCipher: enc.ciphertext
      },
      hasGlobalAuth: true,
      globalAuthEnabled: enabled
    };
  }

  if (action === 'clear') {
    return {
      ok: true,
      mode: 'remove',
      value: null,
      hasGlobalAuth: false,
      globalAuthEnabled: false
    };
  }

  if (action === 'preserve') {
    const currentlyStored = hasEncryptedGlobalAuth(currentGlobalAuth);
    if (rawUpdate.enabled === true && !currentlyStored) {
      return { ok: false, error: 'Save global credentials before enabling global auth' };
    }
    if (!currentlyStored) {
      return {
        ok: true,
        mode: 'remove',
        value: null,
        hasGlobalAuth: false,
        globalAuthEnabled: false
      };
    }
    const enabled = rawUpdate.enabled !== undefined
      ? rawUpdate.enabled
      : currentGlobalAuth.enabled === true;
    return {
      ok: true,
      mode: 'set',
      value: {
        enabled,
        authIv: currentGlobalAuth.authIv,
        authCipher: currentGlobalAuth.authCipher
      },
      hasGlobalAuth: true,
      globalAuthEnabled: enabled
    };
  }

  return { ok: false, error: 'Invalid global auth action' };
}

export async function handleConfigGet() {
  const { config, globalProxyAuth } = await chrome.storage.local.get(['config', 'globalProxyAuth']);
  const hasGlobalAuth = hasEncryptedGlobalAuth(globalProxyAuth);
  const globalAuthEnabled = hasGlobalAuth && globalProxyAuth?.enabled === true;
  return {
    ...DEFAULT_CONFIG,
    ...validateConfig(config),
    globalAuthEnabled,
    hasGlobalAuth
  };
}

export function handleConfigSet(msg) {
  return serializeConfigMutation(async () => {
    const {
      config: currentConfig = {},
      globalProxyAuth: currentGlobalAuth = null
    } = await chrome.storage.local.get(['config', 'globalProxyAuth']);

    const hasGlobalAuthPayload = !!(
      msg &&
      Object.prototype.hasOwnProperty.call(msg, 'globalAuth') &&
      msg.globalAuth !== undefined
    );
    let globalAuthUpdate = null;
    if (hasGlobalAuthPayload) {
      globalAuthUpdate = await resolveGlobalAuthUpdate(msg.globalAuth, currentGlobalAuth);
      if (!globalAuthUpdate.ok) {
        return { ok: false, error: globalAuthUpdate.error };
      }
    }

    const hasConfigPayload = !!(
      msg &&
      Object.prototype.hasOwnProperty.call(msg, 'config') &&
      msg.config !== undefined
    );
    const validated = hasConfigPayload ? validateConfig(msg.config) : {};
    const newConfig = { ...currentConfig, ...validated };
    if (hasConfigPayload || !hasGlobalAuthPayload) {
      await chrome.storage.local.set({ config: newConfig });
    }

    if (globalAuthUpdate) {
      if (globalAuthUpdate.mode === 'set') {
        await chrome.storage.local.set({ globalProxyAuth: globalAuthUpdate.value });
      } else {
        await chrome.storage.local.remove('globalProxyAuth');
      }
    }

    const { proxyConfigs = [] } = await chrome.storage.local.get('proxyConfigs');

    const masterStateChanged = currentConfig.enabled !== newConfig.enabled;
    const proxyStateChanged = masterStateChanged ||
      currentConfig.globalProxyEnabled !== newConfig.globalProxyEnabled ||
      currentConfig.globalProxyId !== newConfig.globalProxyId ||
      currentConfig.chromeServiceProxyBypass !== newConfig.chromeServiceProxyBypass;

    let effectiveConfig = newConfig;
    if (proxyStateChanged || hasGlobalAuthPayload) {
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

    if (globalAuthUpdate) {
      return {
        ok: true,
        globalAuthEnabled: globalAuthUpdate.globalAuthEnabled,
        hasGlobalAuth: globalAuthUpdate.hasGlobalAuth
      };
    }

    return { ok: true };
  });
}
