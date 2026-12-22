<p align="center">
  <img src="build/icon.png" width="128" alt="Plexo Ultra icon">
</p>

<h1 align="center">Plexo Ultra</h1>

<p align="center">
  <strong>An optimized, proxy-hardened fork of <a href="https://github.com/anmolkapil/plexo">Plexo</a></strong><br>
  Combine multiple internet connections to download files, torrents, Usenet NZBs, and Telegram Saved Messages faster — powered by a native Rust HTTP engine, encrypted proxy profiles, automatic Telegram proxy fallback, and an Advanced Debug developer console.
</p>

<p align="center">
  <a href="https://github.com/Amirwopi/Plexo-Ultra/releases/latest">Download</a> ·
  <a href="#whats-new-in-plexo-ultra">What's New in This Fork</a> ·
  <a href="#features">Features</a> ·
  <a href="#proxy-support-matrix">Proxy Matrix</a> ·
  <a href="#downloads">Install</a> ·
  <a href="#build-from-source">Build</a>
</p>

<p align="center">
  <a href="https://github.com/Amirwopi/Plexo-Ultra/releases/latest"><img src="https://img.shields.io/github/v/release/Amirwopi/Plexo-Ultra?label=release" alt="Latest release"></a>
  <a href="https://github.com/Amirwopi/Plexo-Ultra/releases"><img src="https://img.shields.io/github/downloads/Amirwopi/Plexo-Ultra/total" alt="Downloads"></a>
  <a href="https://github.com/Amirwopi/Plexo-Ultra/actions/workflows/ci.yml"><img src="https://github.com/Amirwopi/Plexo-Ultra/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="#downloads"><img src="https://img.shields.io/badge/platform-Windows%20x64%20%7C%20Linux%20x64-black" alt="Windows x64 and Linux x64"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Amirwopi/Plexo-Ultra" alt="MIT license"></a>
</p>

> **Upstream attribution:** **Plexo Ultra** (`Amirwopi/Plexo-Ultra`) is a community fork derived from **[anmolkapil/plexo](https://github.com/anmolkapil/plexo)** (originally created by Anmol Kapil under the MIT License). This fork preserves the multi-network foundation while introducing a native Rust HTTP engine, end-to-end hardened proxy architecture, automatic Telegram proxy routing, an Advanced Debug console, and independent GitHub releases & auto-updates.

---

## What's New in Plexo Ultra

Compared to upstream Plexo (`1.0.0`), **Plexo Ultra** adds and optimizes the following capabilities:

| Area                                           | Added / Optimized in Plexo Ultra                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Native Rust HTTP Engine**                    | Six-crate Rust workspace (`plexo-core`, `plexo-http`, `plexo-network`, `plexo-scheduler`, `plexo-storage`, `plexo-napi`) integrated via Node-API as the default HTTP engine on Windows x64 and Linux x64, with automatic capability fallback to TypeScript.                                                                                                                                                                                |
| **Unified Encrypted Proxy Profiles**           | Versioned `proxy-profiles.json` database with atomic writes, OS keychain (`safeStorage`) credential sealing, main-process-only resolution, built-in **Test** connectivity checks, and smart `host:port` / `scheme://host:port` input parsing.                                                                                                                                                                                              |
| **Hardened Proxy Protocols (Rust & TS)**       | Full support for **HTTP CONNECT**, **HTTPS proxy**, **SOCKS4/4a**, and **SOCKS5** (including RFC 1929 auth, IPv6 destinations, strict reply validation, and fixed localhost/mixed-proxy routing such as `127.0.0.1:10808` on LAN/IPv6 adapters).                                                                                                                                                                                           |
| **Proxied URL Probing & Per-Download Routing** | Choose **Per-network settings**, **Direct (no proxy)**, or any saved **Proxy Profile** in New Download **before or after** probing. Both `probeUrl` (including `.torrent`/`.nzb` URL fetches) and relink probes honor the selected proxy.                                                                                                                                                                                                  |
| **Automatic Telegram Proxy Fallback**          | Telegram Saved Messages checks direct connectivity first (fast timeout); when direct access fails or is blocked, it automatically tests enabled proxy profiles (prioritizing previously working and Telegram-named profiles across SOCKS5, HTTP, HTTPS, and SOCKS4), locks onto the working proxy for the entire session (QR/phone login, reconnects, and parallel download senders), and shows the active connection route in the dialog. |
| **Advanced Debug Console (`Ctrl+Shift+D`)**    | Dedicated developer console window with live redacted main & renderer logs, scope/level filtering, search, clipboard copy, JSON snapshot export, Rust/TypeScript engine diagnostics, active download metrics, and sanitized settings/proxy inspection.                                                                                                                                                                                     |
| **Multi-Network Reliability**                  | Retires persistently failing networks without stalling the whole download, recovers networks when they return, tolerates load balancers serving per-node ETags for identical bytes, and treats header/body timeouts as retryable connection errors.                                                                                                                                                                                        |
| **Fork Releases & Auto-Updater**               | Automated Windows x64 and Linux x64 builds, changelogs, and `electron-updater` checks pointed directly to `Amirwopi/Plexo-Ultra`.                                                                                                                                                                                                                                                                                                          |

---

## Features

### Multi-network downloads

- Combine Wi-Fi, Ethernet, USB tethering, and additional adapters for parallel downloads
- Enable or disable individual networks live during a download
- Rename networks, customize colors, and pin sockets directly to each adapter (`IP_UNICAST_IF` on Windows, `SO_BINDTODEVICE` on Linux)
- Adaptive parallel chunking across connections, with idle streams racing slow tail chunks
- Live per-network speeds, ETA, block grid, and throughput history

### Proxy management & Telegram routing

- Manage reusable **HTTP**, **HTTPS**, **SOCKS4**, and **SOCKS5** proxy profiles under **Settings -> Proxy profiles**
- Credentials are encrypted with the OS keychain (`safeStorage`) and never sent to the renderer or written into logs
- Test any saved proxy profile directly from Settings with live latency and error feedback
- Override proxy routing per HTTP download (or configure per-network proxies)
- Automatic direct-then-proxy fallback for **Telegram Saved Messages**, supporting mixed local proxies (e.g. `127.0.0.1:10808` over SOCKS5 or HTTP CONNECT) without requiring system-wide TUN/VPN mode

### Download management & protocols

- Download direct HTTP(S) links, magnet links, `.torrent` files, Usenet NZBs (with backup server, repair & unpack), and Telegram Saved Messages media
- Select individual files inside a torrent before or during a download, and inspect/add trackers
- Pause and resume across restarts with atomic checkpoints, automatic wake-from-sleep reconnection, and link replacement for expired URLs
- Queue ordering, concurrent download limits, global & per-network speed limits, Slow Mode, daily/weekly/monthly data limits, and time/day download schedules
- Browser extension integration (Chrome & Firefox) to capture downloads with authenticated browser cookies/headers

### Diagnostics & observability

- Open **Advanced Debug** from the title bar or via `Ctrl+Shift+D`
- Inspect live main-process and renderer logs with automatic secret redaction
- Monitor active HTTP engine backend (`Rust` / `TypeScript`), native binary status, active transfers, saved proxy profiles, and sanitized settings
- Export a single redacted JSON diagnostic snapshot for bug reports

---

## Proxy Support Matrix

| Transport                              | Proxy Support                              | Notes                                                                                                                                      |
| -------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **HTTP / HTTPS Downloads (Rust & TS)** | Full (`HTTP`, `HTTPS`, `SOCKS4`, `SOCKS5`) | Per-network proxy, per-download saved profile, or forced Direct; includes `probeUrl` and relink.                                           |
| **Telegram (Saved Messages)**          | Full (`SOCKS5`, `HTTP`, `HTTPS`, `SOCKS4`) | Automatic check: tries direct first, then falls back to enabled proxy profiles and locks the working proxy for the session.                |
| **Usenet (NZB / NNTP)**                | Per-network proxy                          | Uses the selected network's configured proxy (`HTTP`, `HTTPS`, `SOCKS4`, `SOCKS5`).                                                        |
| **BitTorrent (`.torrent` / Magnet)**   | Direct peers, trackers & DHT               | Downloading a `.torrent` file over HTTP(S) during `probeUrl` supports proxy; live WebTorrent peer/tracker/DHT routing is currently direct. |

---

<a id="downloads"></a>

## Downloads & Installation

Get the latest prebuilt installers and packages from **[GitHub Releases](https://github.com/Amirwopi/Plexo-Ultra/releases/latest)**:

- **Windows (x64):** Download `plexo-<version>-setup.exe` and run the installer.  
  _If Windows SmartScreen warns "Windows protected your PC" (builds are unsigned), click **More info -> Run anyway**._
- **Linux (x64):**
  - **AppImage:** `chmod +x plexo-*.AppImage && ./plexo-*.AppImage` (Ubuntu 22.04+ requires FUSE 2: `sudo apt install libfuse2t64` or `libfuse2`).
  - **Debian / Ubuntu / Mint (`.deb`):** `sudo apt install ./plexo_*.deb`
  - **Fedora / RHEL / openSUSE (`.rpm`):** `sudo dnf install ./plexo-*.rpm`
  - **Arch / No-FUSE (`.tar.gz`):** `tar xzf plexo-*.tar.gz` and run `./plexo`.

### Browser Extension (Chrome, Edge, Brave & Firefox)

Plexo Ultra ships a dedicated Manifest V3 extension for Chromium-based browsers and Firefox (`extension/`). It automatically captures browser downloads with authenticated cookies/referer, adds right-click capture for links, videos, audio, images, and selected URLs, syncs live download speeds/badge counts, includes a popup **Quick Send** box, and lets you route browser captures through any of your saved Plexo Ultra **Proxy Profiles**.

Build locally (outputs unpacked folders plus ready-to-share `.zip` / `.xpi` packages into `extension/dist/`):

```bash
pnpm run build:extension
```

- **Chrome / Edge / Brave / Opera / Vivaldi:**
  1. Download `plexo-ultra-extension-chrome-v<version>.zip` from GitHub Releases and extract it (or use `extension/dist/chrome/` after building).
  2. Open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and pick the extracted folder.
- **Firefox:**
  - **Quick test (`about:debugging`):** Open `about:debugging#/runtime/this-firefox` -> **Load Temporary Add-on...** -> pick `extension/dist/firefox/manifest.json` or `plexo-ultra-extension-firefox-v<version>.xpi`.
  - **Permanent install (Firefox Developer Edition / Nightly / Waterfox / LibreWolf):** Set `xpinstall.signatures.required` to `false` in `about:config`, then drag `plexo-ultra-extension-firefox-v<version>.xpi` into Firefox (or sign it on Mozilla AMO for standard Firefox Release).

---

## How It Works

Plexo Ultra splits supported HTTP(S) downloads into byte ranges and fetches chunks concurrently across all selected network adapters, dynamically balancing work toward faster links and hedging stalled tail chunks. The default **Rust HTTP engine** manages sockets, retries, proxy tunnels, and atomic checkpoints natively via Node-API, falling back cleanly to the TypeScript engine only for explicit capability gaps (such as per-network bandwidth/data accounting).

For **Telegram Saved Messages**, Plexo Ultra uses a custom MTProto transport backed by its proxy tunnel layer, probing direct connectivity first and falling back seamlessly to enabled proxy profiles so both login and parallel multi-connection media downloads stay routed through a working proxy.

Additional technical documentation lives in `docs/architecture/`:

- [Rust Core Engine](docs/architecture/rust-core-engine.md)
- [Network Routing & Proxy Architecture](docs/architecture/network-routing.md)
- [Storage Engine](docs/architecture/storage-engine.md)

---

<a id="set-up-more-than-one-network"></a>

## Troubleshooting

If your problem isn't covered here, [open an issue](https://github.com/Amirwopi/Plexo-Ultra/issues).

<details>
<summary><strong>Windows says "Windows protected your PC"</strong></summary>
<br>

Releases are not code-signed yet. Click **More info**, then **Run anyway**.

</details>

<details>
<summary><strong>Telegram doesn't connect without VPN TUN mode</strong></summary>
<br>

Add your local or remote proxy (for example `127.0.0.1` port `10808`, SOCKS5 and/or HTTP) under **Settings -> Proxy profiles**, make sure it is **Enabled**, and click **Test** to verify reachability. When you open Telegram, Plexo Ultra checks direct connectivity first and automatically falls back to your enabled proxy profile.

</details>

<details>
<summary><strong>A second network doesn't make downloads faster</strong></summary>
<br>

Combining networks adds bandwidth only when each adapter has its own upstream internet path (for example home Wi-Fi + phone USB tethering). Wi-Fi and Ethernet plugged into the same router share one uplink.

</details>

<details>
<summary><strong>Windows uses only one network</strong></summary>
<br>

If Windows disconnects Wi-Fi when Ethernet is plugged in, open Group Policy Editor (`gpedit.msc`), navigate to _Computer Configuration -> Administrative Templates -> Network -> Windows Connection Manager_, and set **Minimize the number of simultaneous connections to the Internet or a Windows domain** to **Disabled**.

</details>

<details>
<summary><strong>A network stays idle after reconnecting a phone</strong></summary>
<br>

Pause the download, then resume it.

</details>

<details>
<summary><strong>Downloads to a hard drive are slow</strong></summary>
<br>

Keep **Streams** on **Auto** in **New download**. Auto scales streams down when disk writes become the bottleneck.

</details>

---

## Build from Source

Prerequisites:

- **Node.js** 22.13+
- **pnpm** 10+
- **Rust** stable toolchain (`cargo` / `rustc`) for building the native HTTP engine (`native/`)

```bash
git clone https://github.com/Amirwopi/Plexo-Ultra.git
cd Plexo-Ultra
pnpm install --frozen-lockfile
pnpm run native:build
pnpm dev
```

| Command                                            | What it does                                                                                          |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `pnpm run native:build`                            | Compiles the Rust Node-API module into `resources/native/`                                            |
| `pnpm run test:unit`                               | Runs proxy profile, proxy tunnel, Telegram fallback, debug log, filename, and Rust adapter unit tests |
| `cargo test --workspace --locked` _(in `native/`)_ | Runs the Rust workspace unit and proxy protocol integration tests                                     |
| `pnpm run typecheck`                               | Typechecks main, renderer, e2e, and browser extension targets                                         |
| `pnpm run lint`                                    | Runs ESLint across the repository                                                                     |
| `pnpm run test:e2e:smoke`                          | Runs Playwright end-to-end smoke tests                                                                |
| `pnpm run build:win`                               | Builds the Windows x64 NSIS installer in `dist/`                                                      |
| `pnpm run build:linux`                             | Builds Linux x64 AppImage, `.deb`, `.rpm`, and `.tar.gz` packages in `dist/`                          |
| `pnpm run build:unpack`                            | Builds an unpacked app for the current platform in `dist/`                                            |
| `pnpm run build:extension`                         | Builds the Chrome and Firefox browser extensions in `extension/dist/`                                 |

See [CONTRIBUTING.md](CONTRIBUTING.md) for packaging details, extension setup, and testing instructions.

---

## Contributing

Bug reports, pull requests, proxy/network compatibility tests, and documentation improvements are welcome — start by opening an issue on **[Amirwopi/Plexo-Ultra/issues](https://github.com/Amirwopi/Plexo-Ultra/issues)** and reading [CONTRIBUTING.md](CONTRIBUTING.md).

## Acknowledgements

- Original project & core design: **[Plexo](https://github.com/anmolkapil/plexo)** by **Anmol Kapil**
- Built with Electron, React, TypeScript, Rust, Tokio, Hyper, GramJS, and WebTorrent

## License

[MIT](LICENSE) — original copyright © 2026 Anmol Kapil; fork modifications and optimizations © 2026 Amirwopi.
