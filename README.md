<div align="center">
  <img src="docs/logo.png" alt="Phantom Proxy" width="130" height="140">

  <h1>Phantom Proxy</h1>

  <p>
    <strong>Minimal, zero-build Manifest V3 split-tunnel proxy router for Chromium browsers</strong><br>
    Dedicated strictly to YouTube, Twitch, and Global fallback routing with Smart-Link expansion and WebRTC leak protection.
  </p>

  <p>
    <img src="https://img.shields.io/badge/Manifest-V3-9146FF?style=flat-square&labelColor=141418" alt="Manifest V3">
    <img src="https://img.shields.io/badge/Chrome-122%2B-FF0033?style=flat-square&labelColor=141418" alt="Chrome 122+">
    <img src="https://img.shields.io/badge/Build-Zero%20Build%20%C2%B7%20Vanilla%20JS-32323C?style=flat-square&labelColor=141418" alt="Zero Build Vanilla JS">
    <img src="https://img.shields.io/badge/License-GPL--3.0--or--later-22C55E?style=flat-square&labelColor=141418" alt="License GPL-3.0-or-later">
  </p>

  <p>
    <a href="#routing-model">Routing Model</a> &middot;
    <a href="#features">Features</a> &middot;
    <a href="#installation">Installation</a> &middot;
    <a href="#security">Security</a> &middot;
    <a href="#architecture">Architecture</a> &middot;
    <a href="#development">Development</a>
  </p>
</div>

---

## Overview

Phantom Proxy routes selected streaming traffic through your own `HTTPS`, `HTTP`, `SOCKS4`, or `SOCKS5` proxy servers directly inside Chrome using dynamic Proxy Auto-Configuration (PAC) scripts -- no system VPN, no build toolchain, no telemetry, and no ad-blocking bloat.

Everything outside your configured routes stays on your direct local connection unless you explicitly enable **Global fallback** on a proxy.

## Routing Model

Each configured proxy has strictly three routing options: **YouTube**, **Twitch**, and **Global fallback**.

| Option | Scope | Behavior |
| :--- | :--- | :--- |
| **YouTube** | `youtube.com` + Smart-Link hosts | Automatically expands to `googlevideo.com`, `ytimg.com`, `ggpht.com`, `youtube-nocookie.com`, `youtu.be`, `youtubei.googleapis.com`, and `youtube.googleapis.com` to prevent UI/CDN region mismatches. |
| **Twitch** | Playback tokens & HLS manifests | Split-tunnels `gql.twitch.tv`, `usher.ttvnw.net`, `video-weaver.*.hls.ttvnw.net`, `*.playlist.ttvnw.net`, and `*.playlist.live-video.net` while keeping `www.twitch.tv`, chat, UI, and `video-edge-*` segments direct. Dynamically registers `content/twitch_handler.js` in the page MAIN world to strip `Authorization` strictly on `PlaybackAccessToken` GraphQL operations. |
| **Global fallback** | All unmatched traffic | Routes any remaining browser traffic through the selected proxy while allowing other proxies' explicit YouTube or Twitch routes to take precedence. |

### Route Precedence

```text
Incoming Request
  |-- 1. Chrome & Google Service Bypass (enabled by default) --> DIRECT
  |-- 2. Temporary Connection Test (during Test check)       --> Selected Test Proxy
  |-- 3. Enabled YouTube / Twitch Routes (in proxy order)    --> First Matching Proxy
  |-- 4. Active Global Fallback Proxy                        --> Global Fallback Proxy
  `-- 5. Otherwise                                           --> DIRECT
```

## Features

- **Per-Proxy Split-Tunneling:** Configure multiple proxies (`HTTPS` default, `HTTP`, `SOCKS4`, `SOCKS5`) and toggle **YouTube**, **Twitch**, or **Global fallback** from either the compact Popup or full Settings page.
- **On-Demand Connection Verification:** Test individual proxies against public IP verification endpoints (`cloudflare-trace`, `aws-checkip`, `ipify`, `icanhazip`) with short-lived caching and authoritative control verification.
- **Browser-Level WebRTC Leak Protection:** Controls `chrome.privacy.network.webRTCIPHandlingPolicy` with `Off`, `Auto (Recommended)`, `Balanced`, and `Strict` modes tied to the master switch and active Global fallback.
- **Authoritative Health Diagnostics:** Distinguishes requested vs. effective browser state, detects external proxy/WebRTC controller conflicts, reports master-paused state, and flags incomplete releases without exposing proxy hosts or secrets.
- **Credential-Free Backups:** Export and import versioned JSON configuration backups (`phantom-proxy-settings`) with atomic storage snapshot and rollback on reconciliation failure. Stored credentials are never exported.
- **OLED-Dark Zero-Build UI:** Pure black interface with YouTube Red and Twitch Purple accents, strict CSP, and zero external fonts, bundlers, or runtime dependencies.

## Installation

Load directly as an unpacked Chromium extension (Chrome 122+):

1. Clone or download this repository.
2. Open `chrome://extensions/` in Chrome or Chromium.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the `extension/` directory.
5. Open the Phantom Proxy popup or **Settings** to add your first proxy.

## Security

- **Extension-Page-Only Messaging:** All 8 background `MSG` handlers are strictly restricted to extension pages (`chrome-extension://<id>`); none accept messages from content scripts.
- **Route-Bound Proxy Authentication:** HTTP/HTTPS proxy credentials are encrypted locally in `chrome.storage.local` (AES-GCM + PBKDF2) and only answered when Chrome's proxy auth challenge matches the exact effective route host, port, and protocol, with per-request loop bounds.
- **No Credential Leakage:** Saved passwords are never hydrated into UI inputs, never included in `PROXY_CONFIG_GET`, `HEALTH_GET`, or `CONFIG_EXPORT`, and automatically cleared/rejected for SOCKS proxies (which Chrome does not authenticate via extension PAC).
- **Strict UI Hardening:** Enforces `default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; object-src 'none';` on all extension pages and renders all dynamic strings exclusively via `textContent` and `.value` (zero `innerHTML`).

## Architecture

```text
extension/
├── manifest.json              # MV3 manifest (Chrome 122+, ES module service worker)
├── background/
│   ├── background.js          # Service worker lifecycle & wake reconciliation
│   ├── configCoordinator.js   # Serialized storage mutations with nested-cleanup support
│   ├── configState.js         # Strict 5-key configuration schema & defaults
│   ├── diagnostics.js         # Sanitized coarse health diagnostic storage
│   ├── health.js              # Authoritative proxy & WebRTC health inspector
│   ├── proxy.js               # PAC generator, Smart-Link expansion, auth & test runner
│   ├── webrtc.js              # Chrome WebRTC IP handling policy controller
│   └── handlers/              # Extension-page-only message handlers (8 MSG types)
├── content/
│   └── twitch_handler.js      # Dynamically registered MAIN-world Twitch token handler
├── core/
│   ├── crypto.js              # Local AES-GCM + PBKDF2 credential obfuscation
│   ├── messageRouter.js       # Strict sender-origin message dispatcher
│   ├── messageTypes.js        # Background ES module MSG constants
│   └── messaging.js           # Extension-page messaging client
├── icons/                     # Transparent pixel-art extension icons (16/32/48/128)
└── ui/                        # Popup and Settings pages (vanilla HTML/CSS/JS)
```

## Development

### Unit & UI Tests

Run the full Node and `jsdom` suite from the repository root (on Windows PowerShell, use `npm.cmd`):

```powershell
npm.cmd test
```

### Release Packaging

Build and verify the release ZIP archive (`dist/phantom-proxy-v<version>.zip`), including manifest asset and documentation link verification:

```powershell
npm.cmd run package:extension
```

### Chrome E2E Smoke Tests

Run loaded-extension E2E tests against Chrome for Testing or Chromium:

```powershell
$env:CHROME_FOR_TESTING_PATH='C:\path\to\chrome.exe'; npm.cmd run test:e2e
```

## Documentation

- [Media Proxy Router Guide](docs/MEDIA_PROXY_ROUTER.md) -- Detailed behavior for Smart-Link expansion, route precedence, Chrome service bypass, WebRTC protection, and connection testing.
- [Testing Guide](docs/testing.md) -- Running unit, UI, packaging, and Chrome E2E test suites.

## License

Licensed under the [GNU General Public License v3.0 or later](LICENSE.md).
