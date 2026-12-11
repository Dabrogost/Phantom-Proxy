# Media Proxy Router

Phantom Proxy is a standalone split-tunnel proxy router featuring dedicated **YouTube** and **Twitch** Smart-Link toggles, **Custom addresses** (without auto-link expansion), and **Global fallback** routing. Traffic for enabled services and custom addresses flows through your configured proxy server while the rest of your browser traffic stays on your direct, local connection (unless you enable **Global fallback**).

Routing operates entirely within the browser via dynamic Proxy Auto-Configuration (PAC) scripts, so it does not require a system-level VPN installation.

## Add A Proxy

Have the protocol, host, port, and any supported credentials supplied by your proxy provider ready. A VPN subscription alone does not supply these connection details.

1. Open **Settings -> Proxies** and click **Add proxy**.
2. Select the proxy protocol and enter the host and port supplied by your provider. Enter the host without a protocol prefix.
3. For an HTTP/HTTPS proxy, enter a username and password if required, or leave them blank to use optional **Global proxy authentication** if configured below the proxy list.
4. Click **Save proxy**.
5. Choose the routing options for that proxy: toggle **YouTube**, toggle **Twitch**, add any **Custom addresses** (exact host and subdomains only, with no auto-link expansion), or click **Global fallback**.
6. Review the automatic connection check, or click **Test** to check again. Review **Health** if routing is unavailable.

Master routing and the proxy's own switch must be on for routing to take effect. See [Smart-Link Auto-Expansion](#smart-link-auto-expansion) for how YouTube and Twitch routes are expanded.

## Supported Protocols

Phantom Proxy supports `HTTPS`, `HTTP`, `SOCKS4`, and `SOCKS5` proxies. Choose the protocol from the proxy setup dropdown, then enter the proxy host without a protocol prefix.

SOCKS4/SOCKS5 proxies are supported only when they do not require username/password authentication. Chrome extensions can provide credentials for HTTP/HTTPS proxy authentication challenges, but Chrome does not expose SOCKS username/password authentication to extensions through the proxy/PAC flow.

For authenticated SOCKS providers, use provider-side IP allowlisting if available, or choose an HTTP/HTTPS proxy endpoint instead.

## Security

Your proxy credentials (both per-proxy and optional **Global proxy authentication** username and password) are stored locally in an obfuscated form using a bundled extension key. When **Global proxy authentication** is enabled, HTTP/HTTPS proxies without their own saved credentials automatically fall back to the shared global credentials; per-proxy credentials always take priority, and SOCKS4/SOCKS5 proxies never receive stored credentials.

Credentials are decoded in memory only for a genuine proxy-authentication challenge. Phantom Proxy requires the exact normalized host, port, and HTTP/HTTPS proxy type to match the route currently effective in Chrome. Disabled, deleted, stale, unrouted, master-paused, test-inactive, or externally controlled proxy records receive no credentials. Authentication attempts are bounded per request to prevent challenge loops.

This can reduce casual readability in extension storage, but it is not strong encryption and is not a substitute for operating-system or browser-profile security. Settings backups omit both per-proxy and global credentials, and importing a backup clears existing stored credentials.

## Connection Verification

Proxy cards automatically request a connection check when saved, enabled proxies are displayed in the popup or settings. You can also click **Test**. These are checks triggered by the UI, not continuous background monitoring.

For a fresh test, Phantom Proxy temporarily routes its IP-check service domains through the selected proxy and verifies that Chrome has accepted the matching PAC state. If another extension or browser policy owns proxy settings, the test fails rather than reporting a healthy connection. The temporary test route is removed afterward, restoring the saved routing configuration.

Phantom Proxy tries a public IP-check service selected from Cloudflare Trace, AWS CheckIP, ipify, and icanhazip, and may try one more if the first fails. Those services receive normal request metadata through the test route.

A successful test displays the detected IP address. Results may be reused for up to 60 seconds when the connection definition is unchanged and the proxy remains effectively routed by Phantom Proxy. A successful check confirms that test connection; it does not guarantee a streaming service will accept the proxy or use the same external IP for every request.

## Global Proxy Fallback

In addition to YouTube, Twitch, and custom address routing, Phantom Proxy supports a **Global fallback** mode. Click **Global fallback** on a settings proxy card, or **Global** in the popup, to select that proxy for browser traffic that does not match an enabled YouTube, Twitch, or custom address route.

This is browser-level proxy routing, not a system VPN, while still allowing you to send YouTube, Twitch, or custom addresses through a different proxy server simultaneously.

The main switch on each proxy card is a per-proxy enabled/disabled control:

- **Switch ON**: The proxy can route its enabled YouTube/Twitch toggles and custom addresses, and serve as the selected global fallback.
- **Switch OFF**: Routing pauses. Saved YouTube/Twitch toggles, custom addresses, and the global fallback selection are preserved until the switch is turned back on.
- **Global fallback**: Selects or clears the global fallback independently from the switch. The selected button is highlighted, and the card's YouTube/Twitch switches and custom addresses are hidden while it is the global fallback.

## Route Precedence

Phantom Proxy evaluates routes in this order:

1. The enabled [Google and Chrome Domain Bypass](#google-and-chrome-domain-bypass) connects directly.
2. A connection test temporarily routes its IP-check service domains through the proxy being tested.
3. Enabled **YouTube**, **Twitch**, and **Custom address** routes are checked in saved proxy order. The first matching proxy wins.
4. Unmatched traffic uses the enabled **Global fallback**, or connects directly if none is active.

To change which proxy handles YouTube, Twitch, or a custom address when multiple proxies have the same route enabled, disable or remove the route on the earlier proxy or disable that proxy. A global fallback is for unmatched traffic; it is not a backup server used when a matching YouTube, Twitch, or custom route proxy fails.

## Master Routing Lifecycle

Master routing governs YouTube, Twitch, custom address, global-fallback, and test routing. Turning off Master Routing clears Chrome's proxy PAC preference and releases WebRTC privacy control while preserving saved proxies and routing selections.

Chrome allows only one extension or policy controller to own proxy settings at a time. If another controller wins, Phantom Proxy separates **requested** from **effective** routing, withholds credentials, reports the conflict in Health, and removes dormant Phantom Proxy PAC state so an obsolete route cannot reactivate later. When Chrome reports that control is available again, Phantom Proxy automatically reconciles the latest stored intent.

## Google And Chrome Domain Bypass

The setting labeled **Bypass Chrome browser services** inserts a fixed direct-connect list whenever Phantom Proxy installs a PAC route. It is enabled by default. Despite the label, it is not limited to internal browser requests or to Global Fallback: it also applies during YouTube, Twitch, and custom address routing, affects normal page navigations and resources on matching hosts, and is evaluated before connection-test, service-specific, and global routes.

The list covers each hostname below and its subdomains:

- AI, optimization, and account services: `optimizationguide-pa.googleapis.com`, `optimizationguide.googleapis.com`, `gemini.google.com`, `bard.google.com`, `generativelanguage.googleapis.com`, `accounts.google.com`, and `oauthaccountmanager.googleapis.com`.
- Update and client infrastructure: `update.googleapis.com`, `tools.google.com`, `clients1.google.com` through `clients6.google.com`, `dl.google.com`, `dl-ssl.google.com`, `edgedl.me.gvt1.com`, `redirector.gvt1.com`, `redirector.gvt2.com`, `gvt1.com`, `gvt2.com`, and `gvt3.com`.
- Other Google API and content hosts: `storage.googleapis.com`, `commondatastorage.googleapis.com`, `www.googleapis.com`, `aratea-pa.googleapis.com`, `scone-pa.clients6.google.com`, `gstatic.com`, and `googleusercontent.com`.

This default can help browser-managed updates, sign-in, and optional Google/Chrome services continue working, but it also means visits and page resources on the broader listed domains can avoid the proxy. Turn the bypass off when every matching request should follow normal Phantom Proxy routing, while recognizing that some Chrome-owned features may then fail.

## WebRTC Leak Protection

WebRTC Leak Protection helps prevent WebRTC/STUN traffic from bypassing proxy routing. WebRTC can discover network candidates through paths that are separate from normal browser page requests, so a page may be able to see a WebRTC public IP even while regular traffic is routed through Phantom Proxy's global fallback.

Phantom Proxy controls Chrome's native WebRTC IP handling policy to reduce that bypass risk.

Modes:

- **Auto**: Applies strict WebRTC protection when Global Fallback is enabled and configured, and releases the browser setting when it no longer applies.
- **Balanced**: Limits WebRTC to the default public interface only.
- **Strict**: Disables non-proxied UDP. This offers the strongest protection but may affect browser calls or video chat quality.
- **Off**: Releases Phantom Proxy's WebRTC routing control.

These modes follow the [Master Routing Lifecycle](#master-routing-lifecycle). If another extension or policy controls the setting, Health reports the request as degraded and Phantom Proxy retries automatically when control is released.

## Dynamic Routing Status

Proxy cards summarize saved route intent and the latest connection-test result:

- **GLOBAL PROXY ACTIVE**: The server is selected for unmatched browser traffic. Direct-connect bypasses, browser-restricted traffic, and any enabled YouTube, Twitch, or custom address route are exceptions.
- **ROUTING YOUTUBE**: The server handles YouTube traffic.
- **ROUTING TWITCH**: The server handles Twitch playback token and HLS manifest traffic.
- **ROUTING YOUTUBE & TWITCH**: The server handles both YouTube and Twitch traffic.
- **ROUTING N DOMAIN(S)**: The server handles custom addresses only.
- **ROUTING YOUTUBE/TWITCH + N CUSTOM**: The server handles enabled service route(s) alongside custom addresses.
- **CONNECTED**: The server is ready but has no current routing assignments.
- **DISABLED**: The proxy is saved but paused. Its service switches, custom addresses, and global selection, if any, are preserved.

These card labels are not proof that Chrome accepted Phantom Proxy's PAC settings. The **Health** section is authoritative for requested, master-paused, effective, externally controlled, and incomplete-release state.

## Smart-Link Auto-Expansion

To reduce infinite spin and geo-blocking issues caused by route mismatches between a site's UI and its video delivery network, Phantom Proxy applies Smart-Link rules exclusively to the **YouTube** and **Twitch** toggles. Custom addresses added under **Custom addresses** are routed strictly as exact host/subdomain (or exact IPv4) matches with no automatic expansion:

- **YouTube**: Enabling YouTube routes `youtube.com` along with `googlevideo.com`, `ytimg.com`, `ggpht.com`, `youtube-nocookie.com`, `youtu.be`, `youtubei.googleapis.com`, and `youtube.googleapis.com`. Because `music.youtube.com` is covered as a subdomain of `youtube.com`, **YouTube Music will be unavailable** when routing YouTube through an ad-free region.
- **Twitch**: Enabling Twitch routes only the playback token and HLS manifest endpoints (`gql.twitch.tv`, `usher.ttvnw.net`, `video-weaver.*.hls.ttvnw.net`, `*.playlist.ttvnw.net`, and `*.playlist.live-video.net`), keeps `www.twitch.tv`, static CDNs (`*.twitchcdn.net`, `*.jtvnw.net`), and `video-edge-*` video segments direct, and conditionally strips the `Authorization` header on `PlaybackAccessToken` GraphQL requests while the Twitch proxy route is active so logged-in sessions receive anonymous regional tokens without disrupting chat, channel points, or subscriptions. Stream quality is capped at **1080p60fps** maximum while Twitch Smart-Link routing is active.
