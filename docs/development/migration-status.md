# Rust core migration status

Updated: 2026-12-15.

| Area | Status | Evidence / remaining work |
| --- | --- | --- |
| Toolchain | COMPLETED | Stable Rust 1.100.1/Cargo 1.100.1 installed from official rustup distribution. |
| Rust workspace/N-API | PARTIALLY COMPLETED | Six crates build for Windows x64. N-API exposes initialization, probe, cancellation, and a real HTTP operation API. |
| HTTP transfer | PARTIALLY COMPLETED | Reqwest streams single and segmented HTTP(S) bodies, checks status/ranges/length, applies bounded per-download connections/retries and cancellation. Local 2 MiB segmented N-API smoke passed. Missing: robust resume, validators/recovery, cookies/proxies, full response classification, and test coverage. |
| Production backend | NOT COMPLETED | `DownloadManager` still runs TypeScript `HttpTransfer`. Rust API has not been integrated into the app's persisted download lifecycle/UI and must not be reported as production backend. |
| Routing | PARTIALLY COMPLETED | TypeScript Windows binding tests pass; TypeScript Linux binding remains host-unverified. Rust interface binding is Linux-only; Windows explicit interface fails closed. DNS remains system-resolved. |
| Scheduling/storage | NOT COMPLETED | Rust uses a bounded segment task set and positional writes under a file mutex, but adaptive multi-interface allocation, persisted metadata, resume/recovery, locks, integrity, and cross-download budgets are incomplete. |
| Windows x64 | PARTIALLY COMPLETED | Rust module builds and local range smoke passes without interface binding. No packaged HTTP transfer test after the API addition. |
| Linux x64 | NOT COMPLETED | Rust target exists, but build, runtime, package, and interface binding are not verified on Linux. |
| Supported platforms | PARTIALLY COMPLETED | Release/build configuration targets Windows x64 and Linux x64. Runtime validation is currently Windows-only; repository audit/tests remain in progress. |
| Benchmarks | NOT COMPLETED | Existing TypeScript baseline is recorded. Rust smoke is functional evidence only; no equivalent benchmark or improvement claim. |

Torrent/WebTorrent, Telegram, NZB/NNTP, browser extension, queue, and persistence remain on their existing TypeScript implementations. No production path currently calls the Rust downloader. Do not remove the TypeScript implementation until equivalent behavior is integrated and regression-tested.
