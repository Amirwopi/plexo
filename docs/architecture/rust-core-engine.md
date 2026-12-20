# Rust core engine

## Current implementation

The Rust workspace has six crates: `plexo-core` owns operation lifecycle and capacity, `plexo-http` owns an async reqwest HTTP transfer path, `plexo-scheduler` owns latest-only status snapshots, `plexo-network` owns stable error types, `plexo-storage` currently only validates operation-scoped staging names, and `plexo-napi` exports the Node-API surface.

The HTTP transfer probes with `Range: bytes=0-0`, accepts only validated 206 responses for segments, uses bounded range workers, validates each response's `Content-Range` and byte count, streams to an exclusively created staging file, and cancels through watch signals. It falls back to one full GET if the server responds inconsistently to segment requests. Retries are bounded. Redirects are capped and HTTPS-to-HTTP redirects are rejected. TLS verification uses reqwest's rustls defaults. The initial local smoke downloads a deterministic 2 MiB file through multiple ranges and checks the output byte-for-byte.

## Application boundary

Electron still initializes and shuts down the native module asynchronously. The current N-API methods can start and query the Rust HTTP operation, but `DownloadManager` does not call them. TypeScript remains the only production download backend. In particular, the Rust operation does not yet participate in queue state, saved progress, pause/resume, destination reservation/finalization, or crash recovery. Do not select it for production downloads until those contracts and selected-interface routing are integrated.

## Known gaps

- Rust's Linux interface option uses reqwest `ClientBuilder::interface`; selected interface on Windows returns a structured unsupported-binding error.
- Proxy configuration, cookies/authorized browser context, ETag/Last-Modified resource identity, safe resume/recovery, pause, and destination filename handling are not implemented in the Rust HTTP API.
- Rust writes are serialized through a Tokio file mutex. Segment scheduling is fixed-width per operation, not adaptive or shared fairly across interfaces/hosts/downloads.
- No Windows packaged HTTP test, Linux build/runtime test, real multi-WAN validation, TypeScript/Rust benchmark, or full application E2E run has been completed against this API.

## Supported build targets

Packaging and release configuration now targets Windows x64 and Linux x64. Windows x64 Rust release build and local HTTP smoke passed. Linux x64 and packaging have not been verified on Linux. See `docs/development/platform-test-matrix.md` and `docs/development/migration-status.md` for current evidence.
