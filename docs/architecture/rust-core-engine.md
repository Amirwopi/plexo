# Rust core engine

## Current implementation

The Rust workspace has six crates: `plexo-core` owns operation lifecycle, capacity and live speed-limit updates, `plexo-http` owns the async HTTP transfer, `plexo-scheduler` owns block planning and adaptive concurrency, `plexo-network` owns adapter discovery/binding and stable network errors, `plexo-storage` owns staging files, locks and atomic checkpoints, and `plexo-napi` exports the Node-API surface.

Rust is the default HTTP backend for supported builds (Windows x64 and Linux x64). `DownloadManager` selects it unless the user chose TypeScript or the native module is unavailable. The TypeScript `HttpTransfer` remains the reference backend and is used as a fallback when fallback is enabled and a capability is unsupported (for example per-network speed/data limits, or a native module that failed to initialize). Routing, interface and proxy failures never fall back, and no fallback occurs after a native operation has started.

The HTTP engine supports:

- HTTP and HTTPS origins with bounded redirects; HTTPS-to-HTTP redirects are rejected and TLS verification uses rustls/webpki roots.
- Per-network proxies: HTTP CONNECT, HTTPS proxy (TLS to proxy then CONNECT), SOCKS4/4a and SOCKS5 with RFC 1929 username/password authentication, including IPv4/IPv6/domain destinations and bracketed IPv6 proxy hosts.
- Per-interface binding on Windows (`IP_UNICAST_IF` / `IPV6_UNICAST_IF`) and Linux (`SO_BINDTODEVICE`). Explicit selections fail closed instead of falling back to the default route; loopback destinations are exempt from pinning.
- Segmented and single-stream transfers, including unknown-length bodies, Cloudflare-style 206 responses (`Content-Range` naming the file end while `Content-Length` proves the requested slice), HTML error-page rejection, retry/backoff, network-wide `Retry-After` holds for busy servers, slow-connection refreshes (up to two per block, resuming from the durable prefix), bounded link refreshes and strict byte/Content-Range/Content-Length validation.
- Multi-network health: a network whose connections fail while it has received no bytes for the silence window is marked `unreachable` and keeps a single probing stream; other networks continue, and data flowing again restores its streams. A network whose requests keep getting wrong answers (HTTP errors, refused links, unverifiable validators) without delivering bytes retires after repeated strikes, hands its queued blocks to the remaining networks with a fresh retry budget, and is reported once through the manager while another network keeps the download going. A zero-progress ETag/Last-Modified mismatch retries its block without aborting the other workers, so a load balancer alternating labels for identical bytes can finish even before the first byte lands; once bytes exist, mismatches are settled by byte-for-byte samples.
- A per-network HTTP/1.1 keep-alive pool whose connections are checked in only when a response body reaches its clean end (and not `Connection: close`), so the configured stream count bounds the server connections; stale keep-alive connections are retried once on a fresh connection.
- ETag/Last-Modified change detection with a three-request per-range ETag heuristic, label-filtered sample confirmation of relabelled bytes (spread across downloaded blocks, with retries behind load balancers), no acceptance of an unverifiable new label before any bytes are kept, and a bounded number of accepted labels so alternating validators cannot loop forever.
- Durable resume: exclusive staging locks, atomic metadata checkpoints, saved block-layout reuse when the selected network count changes, resume recovery from an expired final signed URL through `requestedUrl`, resume confirmation of relabelled bytes while rejecting changed bytes, verified relinks that keep progress while adopting new validators, and metadata-read failures that preserve staging for retry.
- Global speed limits (including a live update while running), multi-network scheduling, per-network retry/error state, stream/block snapshots aligned with the manager's chunk grid (including retrying-stream rows), checksum validation and safe unique-destination publication.

The N-API surface exposes engine info, probes, HTTP download start/snapshot/pause/resume/cancel/speed-limit updates and shutdown. `RustHttpTransfer` adapts it to the existing `Transfer` contract so the manager keeps queueing, manifests, history, destination publication and UI updates.

## Application boundary and proxy profiles

The main process resolves saved proxy profiles (`proxy-profiles.json` + safeStorage) and passes decrypted settings only into memory for the native/TypeScript transfer. HTTP downloads persist only an immutable `proxySelection` (`direct` or `{ mode: 'proxy', profileId }`); legacy requests with no selection keep each network's configured proxy. If an explicitly selected profile is missing, disabled or cannot be decrypted, start fails closed; a restored download stays visible in an error state and Resume re-resolves the profile after it is re-enabled.

## Known gaps

- Per-network speed limits and data-budget accounting stay on the TypeScript backend; when fallback is enabled those configurations select TypeScript directly. Adding a per-network limit to an already-running Rust download does not switch that live operation (global speed limits do update live).
- Changing the selected networks, a network's adapter/address, or its proxy while a Rust download runs checkpoints and restarts the native operation, rather than adding/removing connections in place.
- DNS resolution still uses the system resolver; only TCP connections are adapter-pinned.
- The adaptive limiter does not yet model disk backpressure as finely as the TypeScript implementation, and download hedging (racing a second stream for a slow block) is not implemented on the Rust backend.
- HTML/XHTML content is rejected as an error page by the native engine (same as the earlier Rust implementation); legitimate HTML downloads still work on the TypeScript backend.
- Rust metadata is separate from manager manifests, so switching a paused TypeScript download to Rust may restart it rather than importing its byte plan.
- Linux runtime/package and multi-WAN aggregate-throughput validation remain host-limited; Windows unit/integration and packaged smoke evidence is tracked in `docs/development/migration-status.md`.

## Supported build targets

Packaging and release configuration target Windows x64 and Linux x64. Rust workspace tests and the native adapter suite run on the Windows development host; Linux build/runtime and full packaged E2E results are recorded in the migration status document when available.
