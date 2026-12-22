# Network routing

## Production TypeScript path

`interfaces.ts` discovers current Windows and Linux adapters. `routes.ts` resolves hostnames with the system resolver, filters results to address families present on the selected adapter, and creates a connection through the selected adapter and optional proxy. DNS lookup itself uses the system resolver and is not pinned to the selected adapter; this limitation remains.

`deviceBinding.ts` binds before connect: Winsock `IP_UNICAST_IF`/`IPV6_UNICAST_IF` on Windows and Linux `SO_BINDTODEVICE`. An explicit selection never falls back to the default route. A missing binder returns `ERR_INTERFACE_BINDING_UNAVAILABLE`; an adapter disappearing or rejecting setsockopt/connect returns an error. Windows adapter tests passed on this Windows host. Linux device behavior has not been run on a Linux host in this session; namespace and permission restrictions can reject the actual socket bind. A loopback probe is not proof of binding a physical adapter.

## Rust HTTP path

Rust is the default HTTP backend. Its connector accepts an optional Linux interface name (`SO_BINDTODEVICE`) or Windows interface alias (`IP_UNICAST_IF` / `IPV6_UNICAST_IF`) before connecting. Explicit interface errors fail closed and never fall back to the default route; loopback destinations are exempt from pinning. The TypeScript implementation remains the fallback/reference backend for capability gaps (for example per-network limits), but routing failures never silently switch backends. Rust DNS also uses the system resolver, not an adapter-specific resolver.

## Proxy protocols

Both HTTP engines support four proxy protocols per selected network: HTTP CONNECT, HTTPS proxy (TLS to the proxy, then CONNECT), SOCKS4/4a and SOCKS5 with optional RFC 1929 username/password authentication. Validation covers malformed/truncated replies, authentication negotiation, reply version/reserved fields, IPv6/domain destinations, handshake timeouts, credential length limits and one-segment/coalesced reply data. The TypeScript tunnel additionally rejects SOCKS4 to IPv6 destinations and supports SOCKS5 `ATYP=4`; Rust implements the same protocol rules natively.

## Proxy profile management and routing

Proxy profiles are stored separately from `app-settings.json` in one versioned `proxy-profiles.json` database. Profile metadata and safeStorage ciphertext are committed together using a same-directory temporary file, file sync, and atomic rename. On POSIX, the file is created/restricted to mode `0600`; Windows uses the application's user-data directory ACLs and does not receive equivalent protection from other processes running as the same user. A corrupt or unsupported database is rejected without replacing it with defaults. An interrupted write leaves the old database authoritative; abandoned unique temp files are ignored. Legacy metadata plus a separate encrypted-secret file is migrated only after validation; plaintext credentials or unknown fields are never imported.

Passwords use Electron `safeStorage` only. Windows uses DPAPI (protects against other Windows users, not other apps in the same user session); macOS uses the Keychain. Linux is accepted only when Electron reports GNOME Libsecret or KWallet; `basic_text`, `unknown`, and unavailable backends fail closed. Linux protection therefore depends on the configured desktop secret store. Decryption failures require re-entry; credentials are never returned by profile IPC summaries.

Profiles support HTTP, HTTPS, SOCKS4 and SOCKS5 and can be connectivity-tested from the main process without exposing credentials. For HTTP downloads, New download lets the user choose **Per-network settings**, **Direct (no proxy)**, or an enabled saved profile before or after probing; both `probeUrl` and the transfer honor that selection. The selection is immutable for that download and persisted as `proxySelection` (profile id only); credentials are resolved in the main process and passed only in memory to the Rust or TypeScript transfer. A missing, disabled or undecryptable selected profile fails closed at start, and a restored download shows that error until the profile is re-enabled and Resume is pressed. Legacy requests with no selection keep each network's existing proxy preference.

For Telegram (Saved Messages), Plexo checks direct connectivity first and, when direct access fails, automatically tests enabled proxy profiles (prioritizing the previously working `telegramProxyProfileId` and Telegram-named profiles, across HTTP, HTTPS, SOCKS4 and SOCKS5). Once a proxy profile connects, Telegram locks onto that profile for the session (including reconnects and parallel file download senders) and remembers its id in `telegramProxyProfileId`. Torrent profile assignment (`torrentProxyProfileId`) is stored but not yet consumed by WebTorrent peers, trackers, or DHT.

## Validation boundary

No independent-WAN aggregate-throughput test has been run. Windows adapter tests verify local adapter pinning against reachable destinations. Protocol tests use in-process local origin/proxy servers (including authentication, failures, timeouts and SOCKS destination types). Linux runtime behavior, per-interface DNS/proxy routing and packaged multi-platform validation remain host-limited. Plexo controls only its own connections; it does not provide system-wide routing or VPN behavior.
