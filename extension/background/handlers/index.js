/**
 * Central background message registration table.
 *
 * All registered handlers are restricted to extension pages; none accept
 * messages from content scripts.
 */

'use strict';

import { MSG } from '../../core/messageTypes.js';
import { handleConfigGet, handleConfigSet } from './configHandlers.js';
import { handleConfigExport, handleConfigImport } from './settingsTransferHandlers.js';
import {
  handleProxyConfigGet,
  handleProxyConfigSet,
  handleProxyTest
} from './proxyHandlers.js';
import { getHealthStatus } from '../health.js';

function handleHealthGet() {
  return getHealthStatus();
}

export function registerAll(router) {
  router.registerHandler(MSG.CONFIG_GET,       handleConfigGet);
  router.registerHandler(MSG.CONFIG_SET,       handleConfigSet);
  router.registerHandler(MSG.CONFIG_EXPORT,    handleConfigExport);
  router.registerHandler(MSG.CONFIG_IMPORT,    handleConfigImport);
  router.registerHandler(MSG.PROXY_CONFIG_GET, handleProxyConfigGet);
  router.registerHandler(MSG.PROXY_CONFIG_SET, handleProxyConfigSet);
  router.registerHandler(MSG.PROXY_TEST,       handleProxyTest);
  router.registerHandler(MSG.HEALTH_GET,       handleHealthGet);
}
