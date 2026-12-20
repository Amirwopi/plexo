# Storage engine architecture

## Existing behavior

The HTTP transfer writes ranges into a staging destination at their offsets and persists block progress through the existing download metadata path. `downloadFile.ts`, `sparseFile.ts`, `savedProgress.ts`, and `blockProgress.ts` are the relevant implementation boundaries. HTTP responses are version-checked before data is committed; tests cover sparse files, recovery, integrity, and progress accounting. Source inspection does not establish peak memory, write amplification, fsync durability, or large-file behavior under memory pressure.

## Rust status

The Rust HTTP prototype streams response chunks and writes ranges at explicit offsets through one Tokio file handle protected by a mutex. This avoids shared seek races and avoids loading the whole body into memory. It exclusively creates a caller-provided staging path, preallocates known length, syncs on completion, and removes that owned staging path on failure. This is prototype behavior, not parity with the TypeScript destination pipeline.

The Rust path does not yet persist a manifest, resume after restart, compare ETag/Last-Modified across requests, lock destinations across processes, verify checksums, or atomically publish to the final name. Its per-response buffers and number of operations are bounded, but a global disk-write budget and recovery metadata are not implemented. Existing TypeScript storage remains authoritative in production.

## Migration status

No production-ready Rust storage/recovery implementation exists yet. Existing TypeScript storage remains authoritative. Crash recovery and larger-than-RAM validation have not been run; no storage safety or performance parity is claimed.
