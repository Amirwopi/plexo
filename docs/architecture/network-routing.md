# Network routing

## Production TypeScript path

`interfaces.ts` discovers current Windows and Linux adapters. `routes.ts` resolves hostnames with the system resolver, filters results to address families present on the selected adapter, and creates a connection through the selected adapter and optional proxy. DNS lookup itself uses the system resolver and is not pinned to the selected adapter; this limitation remains. Proxy credentials are handled by the existing proxy layer.

`deviceBinding.ts` binds before connect: Winsock `IP_UNICAST_IF`/`IPV6_UNICAST_IF` on Windows and Linux `SO_BINDTODEVICE`. An explicit selection never falls back to the default route. A missing binder returns `ERR_INTERFACE_BINDING_UNAVAILABLE`; an adapter disappearing or rejecting setsockopt/connect returns an error. Windows adapter tests passed on this Windows host. Linux device behavior has not been run on a Linux host in this session; namespace and permission restrictions can reject the actual socket bind. A loopback probe is not proof of binding a physical adapter.

## Rust HTTP path

The new Rust HTTP module accepts an optional Linux interface name and uses reqwest's interface binding before connecting. On Windows, explicit interface requests return `ERR_BINDING_UNSUPPORTED`; they do not fall back. The Rust API is not yet wired into `DownloadManager`, so production HTTP routing still uses the TypeScript route layer. Rust DNS also uses the system resolver, not an adapter-specific resolver.

## Validation boundary

No independent-WAN test has been run. Existing Windows adapter tests verify local adapter pinning against reachable destinations, not multiple internet providers or aggregate throughput. Linux runtime behavior and per-interface DNS/proxy routing remain unverified. Plexo controls only its own connections; it does not provide system-wide routing or VPN behavior.
