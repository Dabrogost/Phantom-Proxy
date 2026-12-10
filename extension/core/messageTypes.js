/**
 * Message type constants — ES module form, for the background service worker
 * and other ES-module consumers.
 *
 * NOTE: Keep in sync with `window.MSG` in messaging.js.
 */

export const MSG = {
  CONFIG_GET: 'CONFIG_GET',
  CONFIG_SET: 'CONFIG_SET',
  CONFIG_EXPORT: 'CONFIG_EXPORT',
  CONFIG_IMPORT: 'CONFIG_IMPORT',
  PROXY_CONFIG_GET: 'PROXY_CONFIG_GET',
  PROXY_CONFIG_SET: 'PROXY_CONFIG_SET',
  PROXY_TEST: 'PROXY_TEST',
  HEALTH_GET: 'HEALTH_GET'
};
