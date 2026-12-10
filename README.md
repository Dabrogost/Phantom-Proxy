# Phantom Proxy

A minimal, zero-build Manifest V3 split-tunnel proxy router for Chromium browsers, strictly scoped to **Global**, **YouTube**, and **Twitch** routing per proxy with Smart-Link expansion and WebRTC leak protection.

## Features

- **Per-Proxy Routing Options (Global, YouTube, Twitch):** Each configured HTTP, HTTPS, SOCKS4, or SOCKS5 proxy can route **YouTube**, **Twitch**, both, or act as the **Global** fallback. Custom domains and other services are intentionally excluded.
- **YouTube Smart-Link:** Enabling **YouTube** automatically routes `youtube.com` along with `googlevideo.com`, `ytimg.com`, `ggpht.com`, `youtube-nocookie.com`, `youtu.be`, `youtubei.googleapis.com`, and `youtube.googleapis.com`.
- **Twitch Split-Tunnel:** Enabling **Twitch** proxies playback token and HLS manifest endpoints (`gql.twitch.tv`, `usher.ttvnw.net`, `video-weaver.*.hls.ttvnw.net`, `*.playlist.ttvnw.net`, `*.playlist.live-video.net`), keeps chat/UI/video segments direct, and strips `Authorization` strictly on `PlaybackAccessToken` GraphQL requests via a dynamically registered MAIN-world handler (`content/twitch_handler.js`).
- **Global Fallback & Chrome Service Bypass:** Route unmatched browser traffic through a selected proxy while optionally letting Chrome updates and Google account services connect directly.
- **WebRTC Leak Protection:** Controls `chrome.privacy.network.webRTCIPHandlingPolicy` (`off`, `auto`, `balanced`, `strict`).
- **Local Credential Obfuscation:** HTTP/HTTPS proxy credentials are encrypted locally in `chrome.storage.local` (AES-GCM + PBKDF2) and excluded from settings exports.
- **Authoritative Health Diagnostics:** Distinguishes requested vs. effective routing, master-paused state, external controller conflicts, and incomplete releases.

## Installation (Unpacked)

1. Open `chrome://extensions/` in Chrome or Chromium.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` directory.

## Documentation

- [Media Proxy Router Guide](docs/MEDIA_PROXY_ROUTER.md)
- [Testing Guide](docs/testing.md)
- [License (GPL-3.0-or-later)](LICENSE.md)

## Development & Packaging

```powershell
npm.cmd install
npm.cmd test
npm.cmd run package:extension
```
