/**
 * Versioned settings backup export and transactional settings import.
 */

'use strict';

import { CONFIG_KEYS, DEFAULT_CONFIG, validateConfig } from '../configState.js';
import { serializeConfigMutation } from '../configCoordinator.js';
import { syncProxyState } from '../proxy.js';
import { syncWebRtcLeakProtection } from '../webrtc.js';
import { validateProxyConfigsForStorage } from './proxyHandlers.js';

const SETTINGS_IMPORT_SCHEMA = 'phantom-proxy-settings';
const SETTINGS_IMPORT_VERSION = 1;
const SETTINGS_IMPORT_SNAPSHOT_KEYS = Object.freeze([
  'config',
  'proxyConfigs',
  'globalProxyAuth'
]);

function exportProxyConfig(pc) {
  return {
    id: pc.id,
    name: pc.name,
    host: pc.host,
    port: pc.port,
    type: pc.type,
    accepted: pc.accepted,
    enabled: pc.enabled !== false,
    domains: Array.isArray(pc.domains) ? pc.domains : []
  };
}

function isImportObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function importErrorMessage(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string' && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error) return error;
  return 'Unknown import failure';
}

function importValidationFailure(error, step = 'backup') {
  return {
    ok: false,
    phase: 'validation',
    step,
    error,
    rollback: {
      attempted: false,
      succeeded: true,
      storageRestored: true,
      runtimeRestored: true,
      errors: []
    }
  };
}

async function validateSettingsImportPayload(payload) {
  if (!isImportObject(payload)) {
    return importValidationFailure('Invalid settings backup');
  }
  if (payload.schema !== SETTINGS_IMPORT_SCHEMA) {
    return importValidationFailure('Unsupported settings backup schema', 'schema');
  }
  if (!Number.isSafeInteger(payload.version) || payload.version !== SETTINGS_IMPORT_VERSION) {
    return importValidationFailure('Unsupported settings backup version', 'version');
  }
  if (!isImportObject(payload.config)) {
    return importValidationFailure('Settings backup config must be an object', 'config');
  }

  const validatedConfig = validateConfig(payload.config);
  const allowedConfigKeys = new Set(CONFIG_KEYS);
  for (const key of Object.keys(payload.config)) {
    if (!allowedConfigKeys.has(key)) {
      return importValidationFailure(`Unknown config key in settings backup: ${key}`, 'config');
    }
    if (!Object.prototype.hasOwnProperty.call(validatedConfig, key) || !Object.is(validatedConfig[key], payload.config[key])) {
      return importValidationFailure(`Invalid config value in settings backup: ${key}`, 'config');
    }
  }
  const config = { ...DEFAULT_CONFIG, ...validatedConfig };

  if (!Array.isArray(payload.proxyConfigs)) {
    return importValidationFailure('proxyConfigs must be an array', 'proxyConfigs');
  }
  if (payload.proxyConfigs.length > 100) {
    return importValidationFailure('Proxy config limit is 100', 'proxyConfigs');
  }
  const proxyValidation = await validateProxyConfigsForStorage(
    payload.proxyConfigs.map(pc => (
      isImportObject(pc)
        ? { ...pc, credentialAction: 'clear' }
        : pc
    )),
    []
  );
  if (!proxyValidation.ok || proxyValidation.droppedCount > 0 || proxyValidation.errors.length > 0) {
    return importValidationFailure(
      proxyValidation.errors[0] || 'Invalid proxy configuration in settings backup',
      'proxyConfigs'
    );
  }

  return {
    ok: true,
    config,
    proxyValidation
  };
}

async function reconcileSettingsImportRuntime(config, proxyConfigs, options = {}) {
  const runWithNestedMutations = serializeConfigMutation.allowNestedMutations || (fn => fn());
  let effectiveConfig = config;
  const steps = [
    ['proxy', () => runWithNestedMutations(() => syncProxyState(proxyConfigs))],
    ['webrtc', () => syncWebRtcLeakProtection(effectiveConfig, proxyConfigs)]
  ];
  const errors = [];
  for (const [step, task] of steps) {
    try {
      let result;
      for (let attempt = 0; attempt < 3; attempt++) {
        result = await task();
        if (result?.stale !== true) break;
      }
      if (result && typeof result === 'object' && (result.ok === false || result.stale === true)) {
        throw new Error(result.error || `${step} did not reach the requested state`);
      }
      if (step === 'proxy' && result && typeof result === 'object') {
        const proxyFailed = Boolean(
          result.error ||
          result.conflict === true ||
          (result.requested?.active === true && result.effective?.active !== true) ||
          (result.requested?.active === false && result.controlledByThisExtension === true && result.mode === 'pac_script')
        );
        if (proxyFailed) {
          throw new Error(
            result.error ||
            (result.conflict
              ? 'Proxy settings are controlled by another extension'
              : 'Proxy routing did not reach the requested state')
          );
        }
        try {
          const latest = await chrome.storage.local.get('config');
          if (isImportObject(latest?.config)) {
            effectiveConfig = validateConfig(latest.config);
          }
        } catch {
          // Keep existing config snapshot if reading post-proxy config fails.
        }
      }
    } catch (error) {
      errors.push({ step, error: importErrorMessage(error) });
      if (options.continueOnError !== true) break;
    }
  }
  return { ok: errors.length === 0, config: effectiveConfig, errors };
}

async function restoreSettingsImportSnapshot(snapshot) {
  const restoreValues = {};
  const removeKeys = [];
  for (const key of SETTINGS_IMPORT_SNAPSHOT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(snapshot, key) && snapshot[key] !== undefined) restoreValues[key] = snapshot[key];
    else removeKeys.push(key);
  }

  const storageErrors = [];
  if (Object.keys(restoreValues).length > 0) {
    try {
      await chrome.storage.local.set(restoreValues);
    } catch (error) {
      storageErrors.push({ step: 'storage-set', error: importErrorMessage(error) });
    }
  }
  if (removeKeys.length > 0) {
    try {
      await chrome.storage.local.remove(removeKeys);
    } catch (error) {
      storageErrors.push({ step: 'storage-remove', error: importErrorMessage(error) });
    }
  }

  const oldConfig = isImportObject(snapshot.config) ? snapshot.config : {};
  const oldProxyConfigs = Array.isArray(snapshot.proxyConfigs) ? snapshot.proxyConfigs : [];
  const runtime = await reconcileSettingsImportRuntime(oldConfig, oldProxyConfigs, { continueOnError: true });

  const errors = [...storageErrors, ...runtime.errors];
  return {
    attempted: true,
    succeeded: errors.length === 0,
    storageRestored: storageErrors.length === 0,
    runtimeRestored: storageErrors.length === 0 && runtime.ok,
    errors
  };
}

async function settingsImportFailure(phase, step, error, snapshot) {
  const rollback = await restoreSettingsImportSnapshot(snapshot);
  if (!rollback.succeeded) {
    return {
      ok: false,
      phase: 'rollback',
      failedPhase: phase,
      step,
      error: 'Settings import failed and rollback was incomplete',
      cause: importErrorMessage(error),
      rollback
    };
  }
  return {
    ok: false,
    phase,
    step,
    error: `Settings import ${phase} failed: ${importErrorMessage(error)}`,
    rollback
  };
}

export async function handleConfigExport() {
  const {
    config = {},
    proxyConfigs = []
  } = await chrome.storage.local.get(['config', 'proxyConfigs']);
  return {
    schema: SETTINGS_IMPORT_SCHEMA,
    version: SETTINGS_IMPORT_VERSION,
    exportedAt: Date.now(),
    config: { ...DEFAULT_CONFIG, ...validateConfig(config) },
    proxyConfigs: Array.isArray(proxyConfigs)
      ? proxyConfigs.filter(pc => pc && typeof pc === 'object').map(exportProxyConfig)
      : []
  };
}

export function handleConfigImport(msg) {
  return serializeConfigMutation(() => performConfigImport(msg));
}

async function performConfigImport(msg) {
  const payload = msg?.settings;
  let validation;
  try {
    validation = await validateSettingsImportPayload(payload);
  } catch (error) {
    return importValidationFailure(`Settings backup validation failed: ${importErrorMessage(error)}`);
  }
  if (!validation.ok) return validation;

  let snapshot;
  try {
    snapshot = await chrome.storage.local.get(SETTINGS_IMPORT_SNAPSHOT_KEYS);
  } catch (error) {
    return {
      ok: false,
      phase: 'commit',
      step: 'storage-snapshot',
      error: `Settings import snapshot failed: ${importErrorMessage(error)}`,
      rollback: { attempted: false, succeeded: true, storageRestored: true, runtimeRestored: true, errors: [] }
    };
  }

  const config = validation.config;
  const proxyConfigs = validation.proxyValidation.configs;
  const stagedStorage = {
    config,
    proxyConfigs
  };

  try {
    await chrome.storage.local.set(stagedStorage);
    await chrome.storage.local.remove('globalProxyAuth');
  } catch (error) {
    return settingsImportFailure('commit', 'storage-commit', error, snapshot);
  }

  const reconciliation = await reconcileSettingsImportRuntime(config, proxyConfigs);
  if (!reconciliation.ok) {
    const failure = reconciliation.errors[0];
    return settingsImportFailure('reconciliation', failure.step, failure.error, snapshot);
  }

  const effectiveConfig = isImportObject(reconciliation.config) ? reconciliation.config : config;

  return {
    ok: true,
    imported: {
      configKeys: Object.keys(effectiveConfig).length,
      proxyConfigs: proxyConfigs.length
    },
    droppedProxyCount: validation.proxyValidation.droppedCount,
    proxyErrors: validation.proxyValidation.errors
  };
}
