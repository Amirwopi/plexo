# Network routing

## Production TypeScript path

`interfaces.ts` discovers current Windows and Linux adapters. `routes.ts` resolves hostnames with the system resolver, filters results to address families present on the selected adapter, and creates a connection through the selected adapter and optional proxy. DNS lookup itself uses the system resolver and is not pinned to the selected adapter; this limitation remains. Proxy credentials are handled by the existing proxy layer.

`deviceBinding.ts` binds before connect: Winsock `IP_UNICAST_IF`/`IPV6_UNICAST_IF` on Windows and Linux `SO_BINDTODEVICE`. An explicit selection never falls back to the default route. A missing binder returns `ERR_INTERFACE_BINDING_UNAVAILABLE`; an adapter disappearing or rejecting setsockopt/connect returns an error. Windows adapter tests passed on this Windows host. Linux device behavior has not been run on a Linux host in this session; namespace and permission restrictions can reject the actual socket bind. A loopback probe is not proof of binding a physical adapter.

## Rust HTTP path

The new Rust HTTP module accepts an optional Linux interface name and uses reqwest's interface binding before connecting. On Windows, explicit interface requests return `ERR_BINDING_UNSUPPORTED`; they do not fall back. The Rust API is not yet wired into `DownloadManager`, so production HTTP routing still uses the TypeScript route layer. Rust DNS also uses the system resolver, not an adapter-specific resolver.

## Proxy profile management foundation

Proxy profiles are stored separately from `app-settings.json` in one versioned `proxy-profiles.json` database. Profile metadata and safeStorage ciphertext are committed together using a same-directory temporary file, file sync, and atomic rename. On POSIX, the file is created/restricted to mode `0600`; Windows uses the application's user-data directory ACLs and does not receive equivalent protection from other processes running as the same user. A corrupt or unsupported database is rejected without replacing it with defaults. An interrupted write leaves the old database authoritative; abandoned unique temp files are ignored. Legacy metadata plus a separate encrypted-secret file is migrated only after validation; plaintext legacy credentials are not imported.

Passwords use Electron `safeStorage` only. Windows uses DPAPI (protects against other Windows users, not other apps in the same user session); macOS uses the Keychain. Linux is accepted only when Electron reports GNOME Libsecret or KWallet; `basic_text`, `unknown`, and unavailable backends fail closed. Linux protection therefore depends on the configured desktop secret store. Decryption failures require re-entry; credentials are never returned by profile IPC summaries. Settings validation checks syntax only and is not a connectivity test.

These profiles are currently configuration only. HTTP (TypeScript and Rust), Telegram, and Torrent transports do not consume them. Explicit unsupported per-download proxy selections remain rejected, with no silent direct fallback. The TypeScript HTTP engine remains the default.

## Validation boundary

No independent-WAN test has been run. Existing Windows adapter tests verify local adapter pinning against reachable destinations, not multiple internet providers or aggregate throughput. Linux runtime behavior and per-interface DNS/proxy routing remain unverified. Plexo controls only its own connections; it does not provide system-wide routing or VPN behavior.
