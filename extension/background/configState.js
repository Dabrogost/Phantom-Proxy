/**
 * Shared background configuration validation.
 */

'use strict';

export const CONFIG_KEYS = Object.freeze([
  'enabled',
  'globalProxyEnabled',
  'globalProxyId',
  'chromeServiceProxyBypass',
  'webRtcLeakProtection'
]);
export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  globalProxyEnabled: false,
  globalProxyId: null,
  chromeServiceProxyBypass: true,
  webRtcLeakProtection: 'auto'
});
const WEBRTC_MODES = new Set(['off', 'auto', 'balanced', 'strict']);

export function validateConfig(inputConfig) {
  const validatedConfig = {};

  if (inputConfig && typeof inputConfig === 'object') {
    for (const key of CONFIG_KEYS) {
      if (Object.prototype.hasOwnProperty.call(inputConfig, key)) {
        const val = inputConfig[key];
        if (key === 'globalProxyId') {
          if (val === null || Number.isSafeInteger(val)) {
            validatedConfig[key] = val;
          }
        } else if (key === 'webRtcLeakProtection') {
          if (WEBRTC_MODES.has(val)) {
            validatedConfig[key] = val;
          }
        } else if (typeof val === 'boolean') {
          validatedConfig[key] = val;
        }
      }
    }
  }

  return validatedConfig;
}
