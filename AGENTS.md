# Agent Guidelines — Phantom Proxy

## Windows Commands & Environment
- Always run npm commands with `npm.cmd` (not plain `npm`) in PowerShell.
- Use `;` instead of `&&` / `||` in Windows PowerShell 5.1.
- Run unit and integration tests with:
  ```powershell
  npm.cmd test
  ```
- Package and verify the release ZIP with:
  ```powershell
  npm.cmd run package:extension
  ```
- Run Chrome E2E smoke tests using Chrome for Testing:
  ```powershell
  $env:CHROME_FOR_TESTING_PATH='C:\Users\kerns\chrome\win64-148.0.7778.97\chrome-win64\chrome.exe'; npm.cmd run test:e2e
  ```

## Architecture Notes
- Zero-build vanilla JS MV3 extension under `extension/`.
- Strict extension-page-only message handlers (8 `MSG` types, zero `allowContentScripts: true`).
- Never hydrate saved proxy passwords into UI inputs or export `authIv`/`authCipher`.
- Render all user/stored strings in the UI via `textContent` / `.value`, never `innerHTML`.
