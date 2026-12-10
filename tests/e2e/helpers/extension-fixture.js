const assert = require('node:assert');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..', '..', '..');
const extensionRoot = path.join(repoRoot, 'extension');
const manifest = JSON.parse(fs.readFileSync(path.join(extensionRoot, 'manifest.json'), 'utf8'));

function findChrome() {
  const candidates = [
    process.env.CHROME_FOR_TESTING_PATH,
    process.env.CHROME_BIN,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome for Testing\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome for Testing\\Application\\chrome.exe',
    'C:\\chrome-win64\\chrome.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Chromium\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ].filter(Boolean);
  return candidates.find(candidate => fs.existsSync(candidate));
}

function isOfficialBrandedChrome(chromePath) {
  const normalized = chromePath.toLowerCase();
  return normalized.includes('\\google\\chrome\\application\\chrome.exe') &&
    !normalized.includes('chrome for testing');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function waitFor(predicate, label, timeoutMsOrOptions = positiveNumber(process.env.PHANTOM_E2E_WAIT_MS, 15000)) {
  const options = typeof timeoutMsOrOptions === 'object' && timeoutMsOrOptions !== null
    ? timeoutMsOrOptions
    : { timeoutMs: timeoutMsOrOptions };
  const timeoutMs = positiveNumber(options.timeoutMs, positiveNumber(process.env.PHANTOM_E2E_WAIT_MS, 15000));
  const pollMs = positiveNumber(options.pollMs, positiveNumber(process.env.PHANTOM_E2E_POLL_MS, 500));
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(pollMs);
  }
  throw new Error(`${label} timed out${lastError ? `: ${lastError.message}` : ''}`);
}

class CdpConnection {
  constructor(wsUrl) {
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ws = new WebSocket(wsUrl);
  }

  async open() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
      this.ws.addEventListener('message', event => {
        const msg = JSON.parse(event.data);
        if (!msg.id) {
          this.emit(msg.method, msg.params || {}, msg.sessionId, msg);
          return;
        }
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        this.pending.delete(msg.id);
        if (msg.error) pending.reject(new Error(msg.error.message));
        else pending.resolve(msg.result);
      });
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    const timeoutMs = positiveNumber(process.env.PHANTOM_E2E_CDP_TIMEOUT_MS, 10000);
    const promise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => {
          clearTimeout(timeout);
          resolve(value);
        },
        reject: error => {
          clearTimeout(timeout);
          reject(error);
        }
      });
    });
    this.ws.send(JSON.stringify(payload));
    return promise;
  }

  on(method, handler, sessionId = null) {
    const key = sessionId ? `${sessionId}:${method}` : method;
    if (!this.listeners.has(key)) this.listeners.set(key, new Set());
    this.listeners.get(key).add(handler);
    return () => {
      const handlers = this.listeners.get(key);
      if (!handlers) return;
      handlers.delete(handler);
      if (handlers.size === 0) this.listeners.delete(key);
    };
  }

  emit(method, params, sessionId, msg) {
    const keys = sessionId ? [`${sessionId}:${method}`, method] : [method];
    for (const key of keys) {
      const handlers = this.listeners.get(key);
      if (!handlers) continue;
      for (const handler of Array.from(handlers)) {
        try {
          handler(params, sessionId, msg);
        } catch {}
      }
    }
  }

  close() {
    this.ws.close();
  }
}

async function getTargets(cdp) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  return targetInfos;
}

async function attach(cdp, targetId) {
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId);
  return sessionId;
}

async function evaluate(cdp, sessionId, expression, awaitPromise = true) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise,
        returnByValue: true
      }, sessionId);
      if (result.exceptionDetails) {
        const details = result.exceptionDetails;
        throw new Error(details.exception?.description || details.exception?.value || details.text || 'Runtime.evaluate failed');
      }
      return result.result.value;
    } catch (err) {
      lastError = err;
      if (!/Promise was collected/i.test(err?.message || '')) throw err;
      await sleep(100 * (attempt + 1));
    }
  }
  throw lastError;
}

async function loadExtensionViaCdp(cdp, extensionPath) {
  try {
    return await cdp.send('Extensions.loadUnpacked', { path: extensionPath });
  } catch (err) {
    return { error: err.message };
  }
}

async function findExtensionWorker(cdp, stderr) {
  try {
    return await waitFor(async () => {
      const targets = await getTargets(cdp);
      const workers = targets.filter(target =>
        target.type === 'service_worker' &&
        /^chrome-extension:\/\/[^/]+\//.test(target.url)
      );

      for (const worker of workers) {
        const sessionId = await attach(cdp, worker.targetId);
        const name = await evaluate(cdp, sessionId, 'chrome.runtime.getManifest().name');
        if (name === manifest.name) return { worker, sessionId };
        await cdp.send('Target.detachFromTarget', { sessionId });
      }
      return null;
    }, 'extension service worker');
  } catch (err) {
    throw new Error(`${err.message}\nChrome stderr:\n${stderr()}`);
  }
}

async function startChrome() {
  const chromePath = findChrome();
  assert.ok(chromePath, 'Chrome/Chromium executable should be available; set CHROME_FOR_TESTING_PATH, CHROME_BIN, or CHROME_PATH');
  assert.ok(
    !isOfficialBrandedChrome(chromePath) || process.env.PHANTOM_E2E_ALLOW_BRANDED_CHROME === '1',
    `E2E needs Chrome for Testing or Chromium; selected ${chromePath}`
  );

  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'phantom-proxy-e2e-'));
  const extensionUnderTest = path.join(profileRoot, 'extension');
  fs.cpSync(extensionRoot, extensionUnderTest, { recursive: true });
  const args = [
    `--user-data-dir=${profileRoot}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    '--enable-unsafe-extension-debugging',
    `--load-extension=${extensionUnderTest.replace(/\\/g, '/')}`,
    'about:blank'
  ];
  if (process.env.PHANTOM_E2E_HEADLESS !== '0') {
    args.splice(2, 0, '--headless=new');
  } else {
    args.splice(2, 0, '--window-size=1200,900', '--window-position=-32000,-32000');
  }

  if (process.platform === 'linux') {
    args.splice(2, 0, '--no-sandbox', '--disable-dev-shm-usage');
  }

  const chrome = childProcess.spawn(chromePath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true
  });

  let stderr = '';
  chrome.stderr.on('data', chunk => {
    stderr += chunk.toString();
  });

  const activePortPath = path.join(profileRoot, 'DevToolsActivePort');
  const portText = await waitFor(() => {
    if (!fs.existsSync(activePortPath)) return null;
    return fs.readFileSync(activePortPath, 'utf8');
  }, 'DevToolsActivePort');
  const [port] = portText.trim().split(/\r?\n/);
  const version = await fetch(`http://127.0.0.1:${port}/json/version`).then(res => res.json());
  const cdp = new CdpConnection(version.webSocketDebuggerUrl);
  await cdp.open();

  return {
    chrome,
    cdp,
    chromePath,
    extensionUnderTest,
    stderr: () => stderr,
    cleanup: async () => {
      try {
        await Promise.race([
          cdp.send('Browser.close').catch(() => {}),
          new Promise(resolve => setTimeout(resolve, 1000))
        ]);
      } catch {}
      try {
        cdp.close();
      } catch {}
      if (chrome.exitCode === null && !chrome.killed) {
        await new Promise(resolve => {
          const timeout = setTimeout(() => {
            try {
              if (chrome.exitCode === null && !chrome.killed) chrome.kill();
            } catch {}
            resolve();
          }, 1500);
          chrome.once('exit', () => {
            clearTimeout(timeout);
            resolve();
          });
        });
      }
      try {
        fs.rmSync(profileRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
      } catch (err) {
        if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') throw err;
      }
    }
  };
}

async function startExtensionBrowser() {
  const browser = await startChrome();
  try {
    const foundWorker = await findExtensionWorker(browser.cdp, browser.stderr);
    const extensionId = foundWorker.worker.url.match(/^chrome-extension:\/\/([^/]+)\//)[1];
    return { ...browser, extensionId, worker: foundWorker.worker, workerSession: foundWorker.sessionId };
  } catch (initialErr) {
    try {
      const loaded = await loadExtensionViaCdp(browser.cdp, browser.extensionUnderTest);
      if (loaded.error) {
        throw new Error(`${initialErr.message}\nCDP Extensions.loadUnpacked failed: ${loaded.error}`);
      }
      const foundWorker = await findExtensionWorker(browser.cdp, browser.stderr);
      const extensionId = foundWorker.worker.url.match(/^chrome-extension:\/\/([^/]+)\//)[1];
      return { ...browser, extensionId, worker: foundWorker.worker, workerSession: foundWorker.sessionId };
    } catch (fallbackErr) {
      await browser.cleanup().catch(() => {});
      throw fallbackErr;
    }
  }
}

async function openExtensionPage(cdp, extensionId, pagePath) {
  const { targetId } = await cdp.send('Target.createTarget', {
    url: `chrome-extension://${extensionId}/${pagePath}`
  });
  const sessionId = await attach(cdp, targetId);
  const errors = [];
  const offException = cdp.on('Runtime.exceptionThrown', params => {
    errors.push(params.exceptionDetails?.text || 'Uncaught exception');
  }, sessionId);
  const offConsole = cdp.on('Runtime.consoleAPICalled', params => {
    if (params.type === 'error') {
      errors.push((params.args || []).map(a => a.value || a.description || '').join(' '));
    }
  }, sessionId);
  await waitFor(async () => evaluate(cdp, sessionId, 'document.readyState === "complete"'), `${pagePath} load`);
  return {
    targetId,
    sessionId,
    errors,
    disposeListeners: () => {
      offException();
      offConsole();
    }
  };
}

async function sendRuntimeMessage(cdp, sessionId, message) {
  return evaluate(cdp, sessionId, `chrome.runtime.sendMessage(${JSON.stringify(message)})`);
}

module.exports = {
  evaluate,
  manifest,
  openExtensionPage,
  sendRuntimeMessage,
  startExtensionBrowser,
  waitFor
};
