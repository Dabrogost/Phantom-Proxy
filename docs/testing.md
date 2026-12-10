# Testing

Phantom Proxy has two practical test layers:

- Fast Node & `jsdom` tests for proxy routing, Smart-Link expansion, WebRTC policy, Twitch MAIN-world handler, message routing, health diagnostics, security hardening, and popup/settings UI invariants.
- Chrome-loaded extension E2E smoke test for real MV3 extension behavior.

## Unit And Integration Tests

Run from the repo root:

```powershell
npm.cmd test
```

`npm.cmd` is recommended on Windows because PowerShell may resolve `npm` to `npm.ps1`, which can be affected by execution policy or per-user npm shim issues.

To run a single test file or substring:

```powershell
node tests/run-all.js proxy
node tests/run-all.js ui
```

## Packaging Check

Build and verify the release ZIP archive:

```powershell
npm.cmd run package:extension
```

## Loaded Extension E2E

Modern official Google Chrome builds reject loading unpacked extensions through the `--load-extension` automation flag. Use Chrome for Testing or Chromium for E2E.

Set a browser binary path before running E2E:

```powershell
$env:CHROME_FOR_TESTING_PATH='C:\Users\kerns\chrome\win64-148.0.7778.97\chrome-win64\chrome.exe'
npm.cmd run test:e2e
```

Browser paths are checked in this order:

1. `CHROME_FOR_TESTING_PATH`
2. `CHROME_BIN`
3. `CHROME_PATH`
4. Known platform-specific installation paths

The E2E smoke suite checks that:

- The unpacked extension loads cleanly.
- The MV3 service worker starts without manifest errors.
- `ui/popup.html` and `ui/settings.html` open with zero console or page errors.
- `PROXY_CONFIG_GET` and `HEALTH_GET` respond cleanly over `chrome.runtime.sendMessage`.

## Headed Mode

The E2E runner uses headless mode by default. To use a native headed browser:

```powershell
$env:PHANTOM_E2E_HEADLESS='0'
$env:CHROME_FOR_TESTING_PATH='C:\Users\kerns\chrome\win64-148.0.7778.97\chrome-win64\chrome.exe'
npm.cmd run test:e2e
```
