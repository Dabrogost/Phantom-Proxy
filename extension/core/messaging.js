/**
 * Phantom Proxy Shared Messaging Utilities
 */

if (typeof window.MSG === 'undefined') {
  /**
   * Global message type definitions for consistent communication.
   * NOTE: Keep in sync with messageTypes.js (the ES-module form used by
   * background/handlers/index.js).
   */
  window.MSG = {
    CONFIG_GET: 'CONFIG_GET',
    CONFIG_SET: 'CONFIG_SET',
    CONFIG_EXPORT: 'CONFIG_EXPORT',
    CONFIG_IMPORT: 'CONFIG_IMPORT',
    PROXY_CONFIG_GET: 'PROXY_CONFIG_GET',
    PROXY_CONFIG_SET: 'PROXY_CONFIG_SET',
    PROXY_TEST: 'PROXY_TEST',
    HEALTH_GET: 'HEALTH_GET'
  };
}

if (typeof window.notifyBackground === 'undefined') {
  /**
   * Sends a message to the background service worker with unified error handling.
   * @param {Object} message - The message object to send.
   * @returns {Promise<any>} - A promise that resolves with the background's response.
   */
  window.notifyBackground = function(message) {
    try {
      return chrome.runtime.sendMessage(message).catch(err => {
        if (typeof window !== 'undefined' && window.location.protocol === 'chrome-extension:') {
          console.warn('[Phantom Proxy] Messaging error:', err);
        }
        return null;
      });
    } catch {
      return Promise.resolve(null);
    }
  };
}
