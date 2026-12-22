use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{
        Arc, RwLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use plexo_scheduler::{
    AdaptiveLimiter, BlockScheduler, BlockStatus, Claim, DownloadPlan, PlannedBlock,
    START_STREAMS_PER_NETWORK, SegmentState, plan_download, retry_delay_ms, starting_streams,
};
use plexo_storage::{
    BlockMeta, DownloadMeta, StagingFile, StagingLock, StorageError, StorageErrorCode,
    ValidationMeta, default_metadata_path, discard_partial, load_metadata, lock_path_for,
    publish_unique, remove_metadata, save_metadata_atomic,
};
use tokio::{
    sync::{mpsc, watch},
    task::JoinSet,
};
use url::Url;

use crate::{
    client::{HttpClient, is_network_fatal_code},
    model::{
        BrowserContext, ConnectionSnapshot, ControlSignal, DownloadRequest, DownloadResult,
        DownloadSnapshot, HeaderPair, HttpError, NetworkConfig, NetworkSnapshot, ProbeRequest,
        ProbeResult, SegmentSnapshot,
    },
    probe::probe,
    range::{
        FileVersion, VersionCheck, compare_version, header_value, is_empty_content_range,
        is_html_content_type, normalize_etag, parse_content_length, parse_content_range,
        parse_unsatisfied_range_total, retry_after_ms, validate_browser_context, validate_headers,
        validate_url,
    },
};

const MAX_NETWORKS: usize = 16;
const MAX_CONNECTIONS: usize = 64;
const MAX_STREAMS_PER_NETWORK: usize = 32;
const MAX_RETRIES_LIMIT: u32 = 100;
const MAX_REDIRECT_LIMIT: usize = 20;
const SAMPLE_BYTES: usize = 16 * 1024;
const MAX_SAMPLES: usize = 8;
/// Sample requests needed to reach a server presenting a newly seen label behind a load balancer.
const SAMPLE_TRIES: usize = 4;

/// User-facing error for a download whose remote resource changed underneath it.
fn remote_changed(detail: &str) -> HttpError {
    HttpError::new(
        "ERR_REMOTE_CHANGED",
        format!(
            "The file on the server changed during the download ({detail}). Start the download over."
        ),
    )
}
const MAX_LINK_REFRESHES: u32 = 5;
/// Bound how many distinct ETag/Last-Modified labels a download accepts. Load balancers can
/// alternate a few labels for identical bytes; a server that invents a new label on every request
/// must fail instead of looping forever accepting "new versions".
const MAX_ACCEPTED_VERSIONS: usize = 8;
const WORKER_CHANNEL_CAPACITY: usize = 256;
const TICK_MS: u64 = 100;
/// Connections slower than this are refreshed (up to two times per block) when another attempt
/// may be faster. Well below a healthy WAN connection, above a crawling/throttled one.
const SLOW_CONNECTION_BPS: u64 = 16 * 1024;

struct LockCleanup {
    lock: Option<StagingLock>,
    path: PathBuf,
}

impl Drop for LockCleanup {
    fn drop(&mut self) {
        drop(self.lock.take());
        let _ = std::fs::remove_file(&self.path);
    }
}

struct SpeedLimiter {
    /// Bytes per second; 0 means unlimited. Shared with the engine control surface so a limit
    /// changed in Settings applies to an in-flight download without a restart.
    rate: Arc<AtomicU64>,
    state: tokio::sync::Mutex<SpeedState>,
}

struct SpeedState {
    next_slot: Instant,
    rate_seen: u64,
}

impl SpeedLimiter {
    fn new_shared(rate: Arc<AtomicU64>) -> Self {
        Self {
            rate,
            state: tokio::sync::Mutex::new(SpeedState {
                next_slot: Instant::now(),
                rate_seen: u64::MAX,
            }),
        }
    }

    fn current_rate(&self) -> u64 {
        self.rate.load(Ordering::Relaxed)
    }

    async fn consume(&self, bytes: u64) {
        let rate = self.rate.load(Ordering::Relaxed);
        if rate == 0 {
            return;
        }
        let now = Instant::now();
        let wait = {
            let mut state = self.state.lock().await;
            if state.rate_seen != rate {
                // A changed limit starts a fresh schedule so debt reserved under a slower rate
                // does not delay traffic after raising the limit.
                state.rate_seen = rate;
                state.next_slot = now;
            }
            let slot = state.next_slot.max(now);
            let duration = Duration::from_secs_f64(bytes as f64 / rate as f64);
            state.next_slot = slot + duration;
            slot.saturating_duration_since(now)
        };
        if !wait.is_zero() {
            tokio::time::sleep(wait).await;
        }
    }
}

struct NetworkRuntime {
    config: NetworkConfig,
    client: Arc<HttpClient>,
    limiter: AdaptiveLimiter,
    active: usize,
    bytes: u64,
    retries: u64,
    status: String,
    error: Option<String>,
    failed: bool,
    refused_window: u64,
    served_window: u64,
    /// No bytes have arrived over this network for the silence window while its connections
    /// fail: it keeps a single probing stream instead of failing the whole download.
    unreachable: bool,
    /// Unix ms of the last byte received over this network (or when it joined).
    last_data_ms: u64,
    /// While a busy server (429/503 with Retry-After) asks this network to wait, no new block is
    /// claimed on it before this Unix-ms timestamp.
    hold_until_ms: u64,
    /// Wrong answers (HTTP errors, refusals) in a row since this network last made progress.
    /// Connection failures do not count here: they are handled by the unreachable window.
    strikes: u32,
}

/// A network whose streams keep getting wrong answers without any byte arriving retires after
/// this many strikes, handing its blocks to the other networks (mirrors
/// `MAX_CHUNK_RETRIES` in the TypeScript reference transfer).
const MAX_CHUNK_RETRIES: u32 = 5;

impl NetworkRuntime {
    /// Records bytes received over the network; data flowing again clears an unreachable mark
    /// and resets the wrong-answer strike count.
    fn note_progress(&mut self, bytes: u64) {
        self.bytes = self.bytes.saturating_add(bytes);
        self.served_window = self.served_window.saturating_add(1);
        self.last_data_ms = crate::model::now_ms();
        self.strikes = 0;
        if self.unreachable {
            self.unreachable = false;
            self.status = "on".into();
        }
    }

    fn count_strike(&mut self) {
        self.strikes = self.strikes.saturating_add(1);
    }

    fn strikes_exhausted(&self) -> bool {
        self.strikes > MAX_CHUNK_RETRIES
    }

    fn fail(&mut self, error: &HttpError) {
        self.failed = true;
        self.unreachable = false;
        self.status = "failed".into();
        self.error = Some(error.to_string());
    }
}

struct ActiveWorker {
    network_index: usize,
    block_index: usize,
    range_start: u64,
    range_end: Option<u64>,
    bytes_received: u64,
    status: String,
}

struct WorkerProgress {
    worker_id: usize,
    block_index: usize,
    network_index: usize,
    written: u64,
    network_bytes: u64,
}

struct WorkerDone {
    worker_id: usize,
    block_index: usize,
    network_index: usize,
    result: Result<(), WorkerError>,
}

enum WorkerError {
    Fatal(HttpError),
    NetworkFatal(HttpError),
    Retryable {
        error: HttpError,
        retry_after_ms: Option<u64>,
        refused: bool,
    },
    LinkRefused {
        status: u16,
    },
    VersionMismatch {
        detail: String,
        etag: Option<String>,
        last_modified: Option<String>,
        total: Option<u64>,
    },
    FallbackSingle {
        detail: String,
    },
    /// The connection is receiving far slower than a healthy one; yield the block for a fresh
    /// connection without counting a retry.
    SlowRefresh,
}

struct WorkerArgs {
    worker_id: usize,
    network_index: usize,
    claim: Claim,
    client: Arc<HttpClient>,
    current_url: Arc<RwLock<String>>,
    credential_origin: Url,
    browser: Option<BrowserContext>,
    headers: Vec<HeaderPair>,
    supports_ranges: bool,
    expected_total: Option<u64>,
    accepted_versions: Vec<FileVersion>,
    staging: StagingFile,
    progress: mpsc::Sender<WorkerProgress>,
    speed: Arc<SpeedLimiter>,
    stall_timeout: Duration,
    max_redirects: usize,
    slow_warmup: Duration,
    slow_for: Duration,
    slow_can_refresh: bool,
    /// Number of concurrent connections sharing the global speed limit, used to scale the slow
    /// threshold so a low configured cap does not make every honest connection look stalled.
    slow_share: u64,
}

/// A connection is "slow" below 16 KiB/s, or below half its fair share when a lower global speed
/// limit is configured.
fn slow_threshold_bps(rate: u64, share: u64) -> u64 {
    if rate == 0 {
        SLOW_CONNECTION_BPS
    } else {
        SLOW_CONNECTION_BPS.min((rate / share.max(1) / 2).max(1024))
    }
}

fn map_storage(error: StorageError) -> HttpError {
    HttpError::new(error.code.as_str(), error.detail)
}

fn map_send_error(error: HttpError) -> WorkerError {
    if is_network_fatal_code(&error.code) {
        match error.code.as_str() {
            "ERR_INTERFACE_BINDING_UNAVAILABLE"
            | "ERR_INTERFACE_GONE"
            | "ERR_INVALID_INTERFACE"
            | "ERR_NO_COMPATIBLE_ROUTE"
            | "ERR_PROXY_ROUTE_FAILED"
            | "ERR_PROXY_AUTH_REQUIRED" => WorkerError::NetworkFatal(error),
            _ => WorkerError::Fatal(error),
        }
    } else {
        WorkerError::Retryable {
            error,
            retry_after_ms: None,
            refused: false,
        }
    }
}

/// Whether a probe failure is specific to the selected route and another selected network should
/// be tried. Destination answers (HTTP 404, HTML pages, redirect loops) are not route-specific.
fn is_probe_route_error(code: &str) -> bool {
    matches!(
        code,
        "ERR_INTERFACE_BINDING_UNAVAILABLE"
            | "ERR_INTERFACE_GONE"
            | "ERR_INVALID_INTERFACE"
            | "ERR_NO_COMPATIBLE_ROUTE"
            | "ERR_PROXY_ROUTE_FAILED"
            | "ERR_PROXY_AUTH_REQUIRED"
            | "ERR_DNS_RESOLUTION_FAILED"
            | "ERR_NETWORK_CONNECT_FAILED"
            | "ERR_CONNECT_TIMEOUT"
            | "ERR_STALL_TIMEOUT"
            | "ERR_NETWORK"
            | "ERR_TLS_VERIFICATION"
    )
}

fn looks_like_html(data: &[u8]) -> bool {
    let prefix = &data[..data.len().min(512)];
    let text = String::from_utf8_lossy(prefix);
    let trimmed = text.trim_start_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}');
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("<!doctype html") || lower.starts_with("<html") || lower.starts_with("<head")
}

fn maybe_sniff_content_type(content_type: Option<&str>) -> bool {
    match content_type {
        None => true,
        Some(value) => {
            let mime = value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            mime == "text/plain" || mime == "application/octet-stream" || mime.is_empty()
        }
    }
}

async fn run_worker(args: WorkerArgs) -> Result<(), WorkerError> {
    let url_string = args
        .current_url
        .read()
        .map(|value| value.clone())
        .map_err(|_| WorkerError::Fatal(HttpError::new("ERR_INTERNAL", "URL lock was poisoned")))?;
    let url = Url::parse(&url_string)
        .map_err(|error| WorkerError::Fatal(HttpError::invalid_url(error.to_string())))?;
    let range_header = if args.supports_ranges {
        match args.claim.range_end {
            Some(end) => Some(format!("bytes={}-{}", args.claim.range_start, end)),
            None => Some(format!("bytes={}-", args.claim.range_start)),
        }
    } else {
        None
    };
    let mut stream = args
        .client
        .send_with_origin(
            &url,
            Some(&args.credential_origin),
            range_header.as_deref(),
            args.browser.as_ref(),
            &args.headers,
            args.max_redirects,
            args.stall_timeout,
        )
        .await
        .map_err(map_send_error)?;
    let status = stream.response.status().as_u16();
    let headers = stream.response.headers().clone();
    let content_type = header_value(&headers, "content-type").map(str::to_string);
    let etag = header_value(&headers, "etag").map(str::to_string);
    let last_modified = header_value(&headers, "last-modified").map(str::to_string);
    let content_length = parse_content_length(&headers);
    let content_range_raw = header_value(&headers, "content-range").map(str::to_string);
    let content_range = content_range_raw.as_deref().and_then(parse_content_range);

    if (200..=299).contains(&status) && is_html_content_type(content_type.as_deref()) {
        return Err(WorkerError::Fatal(HttpError::new(
            "ERR_HTML_RESPONSE",
            "server returned an HTML page where file bytes were expected",
        )));
    }

    if matches!(status, 401 | 403 | 410) {
        return Err(WorkerError::LinkRefused { status });
    }
    if status == 416 {
        if content_range_raw
            .as_deref()
            .is_some_and(is_empty_content_range)
        {
            if args.expected_total == Some(0) {
                return Ok(());
            }
            return Err(WorkerError::VersionMismatch {
                detail: "resource is now empty".into(),
                etag,
                last_modified,
                total: Some(0),
            });
        }
        if let Some(total) = content_range_raw
            .as_deref()
            .and_then(parse_unsatisfied_range_total)
            && args.expected_total.is_some()
            && args.expected_total != Some(total)
        {
            return Err(WorkerError::VersionMismatch {
                detail: format!("resource size changed to {total} bytes"),
                etag,
                last_modified,
                total: Some(total),
            });
        }
        if args.supports_ranges {
            return Err(WorkerError::FallbackSingle {
                detail: "server rejected a valid range request with HTTP 416".into(),
            });
        }
        return Err(WorkerError::Fatal(HttpError::new(
            "ERR_HTTP_STATUS",
            "server returned HTTP 416",
        )));
    }
    if matches!(status, 408 | 429 | 500 | 502 | 503 | 504) {
        let retry_after = header_value(&headers, "retry-after")
            .and_then(|value| retry_after_ms(value, std::time::SystemTime::now()));
        return Err(WorkerError::Retryable {
            error: HttpError::new("ERR_HTTP_STATUS", format!("server returned HTTP {status}")),
            retry_after_ms: retry_after,
            refused: matches!(status, 403 | 429 | 503),
        });
    }
    if !(200..=299).contains(&status) {
        return Err(WorkerError::Fatal(HttpError::new(
            "ERR_HTTP_STATUS",
            format!("server returned HTTP {status}"),
        )));
    }

    let (write_offset, expected_bytes, response_total) = if args.supports_ranges {
        if status == 200 {
            let whole_file_range = match (args.expected_total, args.claim.range_end) {
                (Some(total), Some(end)) => args.claim.range_start == 0 && end + 1 == total,
                _ => false,
            };
            if !whole_file_range {
                return Err(WorkerError::FallbackSingle {
                    detail: "server ignored a Range request and returned HTTP 200".into(),
                });
            }
            let total = args.expected_total.unwrap_or(0);
            if let Some(length) = content_length
                && length != total
            {
                return Err(WorkerError::VersionMismatch {
                    detail: format!("server reports {length} bytes instead of {total}"),
                    etag,
                    last_modified,
                    total: Some(length),
                });
            }
            let seen = FileVersion {
                etag: etag.clone(),
                last_modified: last_modified.clone(),
                total_bytes: content_length.unwrap_or(total),
            };
            match compare_version(&args.accepted_versions, &seen) {
                VersionCheck::Same => {}
                VersionCheck::Size { detail } => {
                    return Err(WorkerError::VersionMismatch {
                        detail,
                        etag,
                        last_modified,
                        total: content_length.or(Some(total)),
                    });
                }
                VersionCheck::Validators { detail } => {
                    return Err(WorkerError::VersionMismatch {
                        detail,
                        etag,
                        last_modified,
                        total: Some(total),
                    });
                }
            }
            (args.claim.range_start, Some(total), Some(total))
        } else if status == 206 {
            let Some(range) = content_range else {
                return Err(WorkerError::FallbackSingle {
                    detail: "server returned HTTP 206 without a valid Content-Range".into(),
                });
            };
            if range.start != args.claim.range_start {
                return Err(WorkerError::FallbackSingle {
                    detail: format!(
                        "server returned range starting at {} instead of {}",
                        range.start, args.claim.range_start
                    ),
                });
            }
            let Some(server_total) = range.total else {
                return Err(WorkerError::FallbackSingle {
                    detail: "server returned a Content-Range without a total size".into(),
                });
            };
            if let Some(expected_total) = args.expected_total
                && server_total != expected_total
            {
                return Err(WorkerError::VersionMismatch {
                    detail: format!(
                        "resource size changed from {expected_total} to {server_total} bytes"
                    ),
                    etag,
                    last_modified,
                    total: Some(server_total),
                });
            }
            let expected_for_claim = match args.claim.range_end {
                Some(end) if end >= range.start => end - range.start + 1,
                Some(_) => {
                    return Err(WorkerError::FallbackSingle {
                        detail: "server returned a range ending before its requested start".into(),
                    });
                }
                None => server_total.saturating_sub(range.start),
            };
            let end_ok = match args.claim.range_end {
                Some(end) => {
                    range.end == end
                        // Cloudflare-style 206: Content-Range names the file's end while
                        // Content-Length proves the body is exactly the requested range.
                        || (range.end > end && content_length == Some(expected_for_claim))
                }
                None => range.end + 1 == server_total,
            };
            if !end_ok {
                return Err(WorkerError::FallbackSingle {
                    detail: format!(
                        "server returned a Content-Range ending at {} instead of the requested end",
                        range.end
                    ),
                });
            }
            let expected = expected_for_claim;
            if let Some(length) = content_length
                && length != expected
            {
                return Err(WorkerError::FallbackSingle {
                    detail: format!(
                        "Content-Length {length} does not match the {expected}-byte range"
                    ),
                });
            }
            let seen = FileVersion {
                etag: etag.clone(),
                last_modified: last_modified.clone(),
                total_bytes: server_total,
            };
            match compare_version(&args.accepted_versions, &seen) {
                VersionCheck::Same => {}
                VersionCheck::Size { detail } => {
                    return Err(WorkerError::VersionMismatch {
                        detail,
                        etag,
                        last_modified,
                        total: Some(server_total),
                    });
                }
                VersionCheck::Validators { detail } => {
                    return Err(WorkerError::VersionMismatch {
                        detail,
                        etag,
                        last_modified,
                        total: Some(server_total),
                    });
                }
            }
            (range.start, Some(expected), Some(server_total))
        } else {
            return Err(WorkerError::FallbackSingle {
                detail: format!("server returned unexpected HTTP {status} for a range request"),
            });
        }
    } else {
        if status != 200 && status != 204 {
            return Err(WorkerError::Retryable {
                error: HttpError::new(
                    "ERR_INVALID_RANGE",
                    format!("server returned unexpected HTTP {status} for a full request"),
                ),
                retry_after_ms: None,
                refused: false,
            });
        }
        if status == 204 && args.expected_total.is_some_and(|total| total > 0) {
            return Err(WorkerError::VersionMismatch {
                detail: "server returned an empty response for a non-empty file".into(),
                etag,
                last_modified,
                total: Some(0),
            });
        }
        if status == 204 {
            (args.claim.range_start, Some(0), Some(0))
        } else {
            if let (Some(expected), Some(length)) = (args.expected_total, content_length)
                && expected != length
            {
                return Err(WorkerError::VersionMismatch {
                    detail: format!("server reports {length} bytes instead of {expected}"),
                    etag,
                    last_modified,
                    total: Some(length),
                });
            }
            let known_total = args.expected_total.or(content_length);
            let seen = FileVersion {
                etag: etag.clone(),
                last_modified: last_modified.clone(),
                total_bytes: content_length.or(args.expected_total).unwrap_or(0),
            };
            match compare_version(&args.accepted_versions, &seen) {
                VersionCheck::Same => {}
                VersionCheck::Size { detail } => {
                    return Err(WorkerError::VersionMismatch {
                        detail,
                        etag,
                        last_modified,
                        total: content_length.or(args.expected_total),
                    });
                }
                VersionCheck::Validators { detail } => {
                    return Err(WorkerError::VersionMismatch {
                        detail,
                        etag,
                        last_modified,
                        total: known_total,
                    });
                }
            }
            let expected = args.expected_total.or(content_length);
            (args.claim.range_start, expected, known_total)
        }
    };
    let _ = response_total;

    let mut writer = args
        .staging
        .writer_at(write_offset)
        .await
        .map_err(|error| WorkerError::Fatal(map_storage(error)))?;
    let mut written = 0u64;
    let mut first_chunk = true;
    let mut slow_warmup_end: Option<Instant> = None;
    let mut slow_measure_start: Option<Instant> = None;
    let mut slow_window_bytes = 0u64;
    loop {
        let chunk = match stream.next_chunk(args.stall_timeout).await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(error) => {
                return Err(WorkerError::Retryable {
                    error,
                    retry_after_ms: None,
                    refused: false,
                });
            }
        };
        if first_chunk {
            first_chunk = false;
            if maybe_sniff_content_type(content_type.as_deref()) && looks_like_html(&chunk) {
                return Err(WorkerError::Fatal(HttpError::new(
                    "ERR_HTML_RESPONSE",
                    "server returned an HTML page where file bytes were expected",
                )));
            }
        }
        let chunk_len = chunk.len() as u64;
        if let Some(expected) = expected_bytes
            && written.saturating_add(chunk_len) > expected
        {
            if args.supports_ranges {
                return Err(WorkerError::FallbackSingle {
                    detail: "server sent more bytes than the requested range".into(),
                });
            }
            return Err(WorkerError::Retryable {
                error: HttpError::new(
                    "ERR_LENGTH_MISMATCH",
                    format!("server sent more than the expected {expected} bytes"),
                ),
                retry_after_ms: None,
                refused: false,
            });
        }
        args.speed.consume(chunk_len).await;
        writer
            .write_chunk(&chunk)
            .await
            .map_err(|error| WorkerError::Fatal(map_storage(error)))?;
        written = written.saturating_add(chunk_len);
        args.progress
            .send(WorkerProgress {
                worker_id: args.worker_id,
                block_index: args.claim.index,
                network_index: args.network_index,
                written: chunk_len,
                network_bytes: chunk_len,
            })
            .await
            .map_err(|_| WorkerError::Fatal(HttpError::cancelled()))?;
        if args.slow_can_refresh {
            let now = Instant::now();
            let warmup_end = *slow_warmup_end.get_or_insert(now + args.slow_warmup);
            if now >= warmup_end {
                let measure_start = *slow_measure_start.get_or_insert(now);
                slow_window_bytes = slow_window_bytes.saturating_add(chunk_len);
                let elapsed = now.duration_since(measure_start);
                if elapsed >= args.slow_for {
                    let seconds = elapsed.as_secs_f64();
                    let threshold = slow_threshold_bps(args.speed.current_rate(), args.slow_share);
                    if seconds > 0.0 && (slow_window_bytes as f64 / seconds) < threshold as f64 {
                        return Err(WorkerError::SlowRefresh);
                    }
                    slow_measure_start = Some(now);
                    slow_window_bytes = 0;
                }
            }
        }
    }
    writer
        .flush()
        .await
        .map_err(|error| WorkerError::Fatal(map_storage(error)))?;
    if let Some(expected) = expected_bytes
        && written != expected
    {
        return Err(WorkerError::Retryable {
            error: HttpError::new(
                "ERR_LENGTH_MISMATCH",
                format!("expected {expected} bytes, received {written}"),
            ),
            retry_after_ms: None,
            refused: false,
        });
    }
    Ok(())
}

enum SampleResult {
    Same,
    Different,
    Unknown,
}

/// Re-fetches a spread of the bytes already on disk and compares them with the server's reply.
/// Only a reply presenting `label` counts: behind a load balancer the next request may land on
/// another server, so a few tries are made to reach one serving the version being confirmed.
#[allow(clippy::too_many_arguments)]
async fn confirm_same_bytes(
    staging: &StagingFile,
    scheduler: &BlockScheduler,
    client: &HttpClient,
    url: &str,
    credential_origin: &Url,
    browser: Option<&BrowserContext>,
    headers: &[HeaderPair],
    max_redirects: usize,
    stall_timeout: Duration,
    label: &FileVersion,
    known_total: Option<u64>,
) -> Result<SampleResult, StorageError> {
    let parsed = Url::parse(url).map_err(|_| {
        StorageError::new(
            plexo_storage::StorageErrorCode::InvalidState,
            "current URL is invalid",
        )
    })?;
    let with_data: Vec<&SegmentState> = scheduler
        .segments()
        .iter()
        .filter(|segment| segment.bytes_downloaded > 0)
        .collect();
    if with_data.is_empty() {
        return Ok(SampleResult::Unknown);
    }
    let step = (with_data.len() as f64 / MAX_SAMPLES as f64).max(1.0);
    let picks = with_data.len().min(MAX_SAMPLES);
    let mut samples: Vec<(u64, Vec<u8>)> = Vec::with_capacity(picks);
    for position in 0..picks {
        let segment = with_data[((position as f64) * step).floor() as usize];
        let length = (segment.bytes_downloaded as usize).min(SAMPLE_BYTES);
        let local = staging.read_at(segment.range_start, length).await?;
        if local.len() != length {
            return Ok(SampleResult::Unknown);
        }
        samples.push((segment.range_start, local));
    }

    let mut compared = 0usize;
    for (offset, local) in samples {
        let end = offset + local.len() as u64 - 1;
        let range = format!("bytes={offset}-{end}");
        for _ in 0..SAMPLE_TRIES {
            let mut stream = match client
                .send_with_origin(
                    &parsed,
                    Some(credential_origin),
                    Some(&range),
                    browser,
                    headers,
                    max_redirects,
                    stall_timeout,
                )
                .await
            {
                Ok(stream) => stream,
                Err(_) => return Ok(SampleResult::Unknown),
            };
            if stream.response.status().as_u16() != 206 {
                return Ok(SampleResult::Unknown);
            }
            let response_range = header_value(stream.response.headers(), "content-range")
                .and_then(parse_content_range);
            let Some(response_range) = response_range else {
                return Ok(SampleResult::Unknown);
            };
            if response_range.start != offset || response_range.end != end {
                return Ok(SampleResult::Unknown);
            }
            let remote_version = FileVersion {
                etag: header_value(stream.response.headers(), "etag").map(str::to_string),
                last_modified: header_value(stream.response.headers(), "last-modified")
                    .map(str::to_string),
                total_bytes: response_range.total.unwrap_or(0),
            };
            if compare_version(std::slice::from_ref(label), &remote_version) != VersionCheck::Same {
                // Another server in the set answered; try again for one with the new label.
                continue;
            }
            if let (Some(expected), Some(actual)) = (known_total, response_range.total)
                && expected != actual
            {
                return Ok(SampleResult::Different);
            }
            let mut remote = Vec::with_capacity(local.len());
            let mut read_failed = false;
            loop {
                match stream.next_chunk(stall_timeout).await {
                    Ok(Some(chunk)) => {
                        remote.extend_from_slice(&chunk);
                        if remote.len() > local.len() {
                            return Ok(SampleResult::Unknown);
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        read_failed = true;
                        break;
                    }
                }
            }
            if read_failed {
                return Ok(SampleResult::Unknown);
            }
            if remote.len() != local.len() {
                return Ok(SampleResult::Unknown);
            }
            if remote != local {
                return Ok(SampleResult::Different);
            }
            compared += 1;
            break;
        }
    }
    Ok(if compared > 0 {
        SampleResult::Same
    } else {
        SampleResult::Unknown
    })
}

fn build_meta_blocks(scheduler: &BlockScheduler) -> Vec<BlockMeta> {
    scheduler
        .segments()
        .iter()
        .map(|segment| BlockMeta {
            index: segment.index,
            range_start: segment.range_start,
            range_end: segment.range_end,
            bytes_downloaded: segment.bytes_downloaded,
            status: match segment.status {
                BlockStatus::Completed => "completed".into(),
                BlockStatus::Downloading | BlockStatus::Pending | BlockStatus::Failed => {
                    "pending".into()
                }
            },
            attempts: segment.attempts,
            interface_id: segment.interface_id.clone(),
        })
        .collect()
}

async fn persist_metadata(
    staging: &StagingFile,
    meta_path: &Path,
    meta: &mut DownloadMeta,
    scheduler: &BlockScheduler,
    complete: bool,
    sync_staging: bool,
) -> Result<(), StorageError> {
    if sync_staging {
        staging.sync_all().await?;
    }
    meta.blocks = build_meta_blocks(scheduler);
    meta.total_blocks = meta.blocks.len();
    meta.complete = complete;
    meta.updated_at_ms = plexo_http_now_ms();
    save_metadata_atomic(meta_path, meta)
}

fn plexo_http_now_ms() -> u64 {
    crate::model::now_ms()
}

fn build_snapshot(
    operation_id: &str,
    status: &str,
    scheduler: &BlockScheduler,
    total: Option<u64>,
    resumed: bool,
    active: &BTreeMap<usize, ActiveWorker>,
    networks: &[NetworkRuntime],
    peak_connections: usize,
    speed_bytes_per_sec: u64,
    error: Option<String>,
    error_code: Option<String>,
    staging_path: Option<String>,
    final_path: Option<String>,
    sha256: Option<String>,
) -> DownloadSnapshot {
    let segments = scheduler
        .segments()
        .iter()
        .map(|segment| SegmentSnapshot {
            index: segment.index,
            range_start: segment.range_start,
            range_end: segment.range_end,
            bytes_downloaded: segment.bytes_downloaded,
            status: segment.status.as_str().to_string(),
            attempts: segment.attempts,
            interface_id: segment.interface_id.clone(),
        })
        .collect();
    let connections = active
        .iter()
        .map(|(worker_id, worker)| ConnectionSnapshot {
            worker_id: *worker_id,
            network_id: networks
                .get(worker.network_index)
                .map(|network| network.config.id.clone())
                .unwrap_or_default(),
            block_index: Some(worker.block_index),
            range_start: Some(worker.range_start),
            range_end: worker.range_end,
            bytes_received: worker.bytes_received,
            status: worker.status.clone(),
        })
        .collect();
    let network_snapshots = networks
        .iter()
        .map(|network| NetworkSnapshot {
            id: network.config.id.clone(),
            interface: network.config.interface.clone(),
            bytes_downloaded: network.bytes,
            retries: network.retries,
            connections: network.active,
            status: network.status.clone(),
            error: network.error.clone(),
        })
        .collect();
    let dns_interface_pinned = networks.iter().all(|network| network.client.dns_pinned);
    DownloadSnapshot {
        operation_id: operation_id.to_string(),
        backend: "rust".into(),
        status: status.to_string(),
        received: scheduler.received(),
        total,
        supports_ranges: scheduler.supports_ranges(),
        resumed,
        block_size_bytes: scheduler
            .segments()
            .first()
            .and_then(|segment| segment.length())
            .unwrap_or(0),
        total_blocks: scheduler.segments().len(),
        active_connections: active.len(),
        peak_connections,
        retries: scheduler.metrics().retries,
        speed_bytes_per_sec,
        segments,
        connections,
        networks: network_snapshots,
        error,
        error_code,
        staging_path,
        final_path,
        sha256,
        dns_interface_pinned,
    }
}

fn validate_request(request: &DownloadRequest) -> Result<(Url, Vec<NetworkConfig>), HttpError> {
    let url = validate_url(&request.url)?;
    if let Some(requested) = &request.requested_url {
        validate_url(requested)?;
    }
    if request.staging_path.as_os_str().is_empty()
        || request.staging_path.to_string_lossy().len() > 32_768
    {
        return Err(HttpError::invalid_request(
            "staging path is missing or too long",
        ));
    }
    if let Some(destination) = &request.destination_path
        && (destination.as_os_str().is_empty() || destination.to_string_lossy().len() > 32_768)
    {
        return Err(HttpError::invalid_request(
            "destination path is missing or too long",
        ));
    }
    if request.finalize && request.destination_path.is_none() {
        return Err(HttpError::invalid_request(
            "finalize requires a destination path",
        ));
    }
    if request.max_connections == 0 || request.max_connections > MAX_CONNECTIONS {
        return Err(HttpError::invalid_request(format!(
            "connection limit must be from 1 through {MAX_CONNECTIONS}"
        )));
    }
    if request.networks.len() > MAX_NETWORKS {
        return Err(HttpError::invalid_request("too many network bindings"));
    }
    if let Some(streams) = request.streams_per_network
        && (streams == 0 || streams > MAX_STREAMS_PER_NETWORK)
    {
        return Err(HttpError::invalid_request(format!(
            "streams per network must be from 1 through {MAX_STREAMS_PER_NETWORK}"
        )));
    }
    if let Some(block_size) = request.block_size_bytes
        && (block_size == 0 || block_size > 1_073_741_824)
    {
        return Err(HttpError::invalid_request(
            "block size must be between 1 byte and 1 GiB",
        ));
    }
    if request.slow_warmup_ms > 600_000 || request.slow_for_ms > 600_000 {
        return Err(HttpError::invalid_request(
            "slow-connection thresholds are too large",
        ));
    }
    if request.server_busy_for_ms > 3_600_000 {
        return Err(HttpError::invalid_request(
            "server busy grace window is too large",
        ));
    }
    if request.silent_after_ms > 600_000 {
        return Err(HttpError::invalid_request(
            "network silence threshold is too large",
        ));
    }
    if request.speed_limit_bytes_per_sec == Some(0) {
        return Err(HttpError::invalid_request("speed limit must be positive"));
    }
    if request.connect_timeout_ms == 0 || request.stall_timeout_ms == 0 {
        return Err(HttpError::invalid_request("timeouts must be positive"));
    }
    if request.max_retries > MAX_RETRIES_LIMIT {
        return Err(HttpError::invalid_request("retry limit is too large"));
    }
    if request.retry_base_ms > 60_000 {
        return Err(HttpError::invalid_request("retry base delay is too large"));
    }
    if request.max_redirects == 0 || request.max_redirects > MAX_REDIRECT_LIMIT {
        return Err(HttpError::invalid_request(format!(
            "redirect limit must be from 1 through {MAX_REDIRECT_LIMIT}"
        )));
    }
    if request.checkpoint_interval_ms > 600_000 {
        return Err(HttpError::invalid_request(
            "checkpoint interval is too large",
        ));
    }
    if let Some(expected) = &request.expected_sha256
        && (expected.len() != 64 || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()))
    {
        return Err(HttpError::invalid_request(
            "expected SHA-256 must be 64 hexadecimal characters",
        ));
    }
    if let Some(metadata_path) = &request.metadata_path
        && (metadata_path.as_os_str().is_empty() || metadata_path.to_string_lossy().len() > 32_768)
    {
        return Err(HttpError::invalid_request("metadata path is invalid"));
    }
    if let Some(operation_id) = &request.operation_id
        && (operation_id.is_empty()
            || operation_id.len() > 128
            || operation_id.bytes().any(|byte| byte < 0x20 || byte == 0x7f))
    {
        return Err(HttpError::invalid_request("operation id is invalid"));
    }
    validate_headers(&request.headers)?;
    if let Some(browser) = &request.browser {
        validate_browser_context(browser)?;
    }
    let networks = if request.networks.is_empty() {
        vec![NetworkConfig::direct("default", request.interface.clone())]
    } else {
        let mut seen = std::collections::HashSet::new();
        for network in &request.networks {
            if network.id.trim().is_empty()
                || network.id.len() > 128
                || network.id.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
            {
                return Err(HttpError::invalid_request("network id is invalid"));
            }
            if !seen.insert(network.id.clone()) {
                return Err(HttpError::invalid_request("network ids must be unique"));
            }
            if let Some(interface) = &network.interface {
                plexo_network::validate_interface_name(interface)
                    .map_err(|error| HttpError::new(error.code.as_str(), error.detail))?;
            }
            if let Some(local) = &network.local_address
                && !local.trim().is_empty()
            {
                local
                    .trim()
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .parse::<std::net::IpAddr>()
                    .map_err(|_| {
                        HttpError::invalid_request(format!(
                            "network {} has an invalid local address",
                            network.id
                        ))
                    })?;
            }
            if let Some(proxy) = &network.proxy {
                if proxy.host.trim().is_empty() || proxy.host.len() > 255 || proxy.port == 0 {
                    return Err(HttpError::invalid_request("proxy configuration is invalid"));
                }
                for value in [&proxy.username, &proxy.password].into_iter().flatten() {
                    if value.len() > 1024 || value.bytes().any(|byte| byte < 0x20 || byte == 0x7f) {
                        return Err(HttpError::invalid_request("proxy credentials are invalid"));
                    }
                }
            }
        }
        request.networks.clone()
    };
    Ok((url, networks))
}

fn meta_url_matches(meta: &DownloadMeta, request: &DownloadRequest, effective_url: &Url) -> bool {
    meta.url == effective_url.as_str()
        || meta.url == request.url
        || (meta.requested_url.is_some()
            && meta.requested_url == request.requested_url
            && request.requested_url.is_some())
}

/// Whether a saved checkpoint and the fresh probe describe the same resource identity: URL, size,
/// range shape and expected checksum. Validators (ETag/Last-Modified) are checked separately
/// because changed labels can still describe identical bytes.
fn meta_identity_matches(
    meta: &DownloadMeta,
    probe: &ProbeResult,
    request: &DownloadRequest,
    effective_url: &Url,
) -> bool {
    if !meta_url_matches(meta, request, effective_url) {
        return false;
    }
    let probe_total = probe
        .total_bytes
        .or(if probe.empty_file { Some(0) } else { None });
    if meta.total_bytes != probe_total || meta.supports_ranges != probe.supports_ranges {
        return false;
    }
    if let (Some(saved), Some(requested)) = (
        meta.validation.expected_sha256.as_deref(),
        request.expected_sha256.as_deref(),
    ) && !saved.eq_ignore_ascii_case(requested)
    {
        return false;
    }
    true
}

fn meta_validators_match(meta: &DownloadMeta, probe: &ProbeResult) -> bool {
    if meta.etag.is_some() || probe.etag.is_some() {
        match (&meta.etag, &probe.etag) {
            (Some(left), Some(right)) if normalize_etag(left) == normalize_etag(right) => {}
            (None, None) => {}
            _ => return false,
        }
    }
    if (meta.last_modified.is_some() || probe.last_modified.is_some())
        && meta.last_modified != probe.last_modified
    {
        return false;
    }
    true
}

fn scheduler_from_meta(
    meta: &DownloadMeta,
    total: Option<u64>,
    supports_ranges: bool,
) -> BlockScheduler {
    let plan = DownloadPlan {
        block_size_bytes: meta.block_size_bytes,
        blocks: meta
            .blocks
            .iter()
            .map(|block| PlannedBlock {
                index: block.index,
                range_start: block.range_start,
                range_end: block.range_end,
            })
            .collect(),
    };
    let restored = meta
        .blocks
        .iter()
        .map(|block| SegmentState {
            index: block.index,
            range_start: block.range_start,
            range_end: block.range_end,
            bytes_downloaded: if supports_ranges {
                block.bytes_downloaded
            } else {
                0
            },
            status: if block.status == "completed" {
                BlockStatus::Completed
            } else {
                BlockStatus::Pending
            },
            attempts: block.attempts,
            interface_id: block.interface_id.clone(),
            not_before_ms: 0,
        })
        .collect();
    BlockScheduler::new(&plan, total, supports_ranges, restored)
}

pub async fn download(
    request: DownloadRequest,
    control_rx: watch::Receiver<ControlSignal>,
    progress_tx: watch::Sender<DownloadSnapshot>,
) -> Result<DownloadResult, HttpError> {
    let initial_rate = request.speed_limit_bytes_per_sec.unwrap_or(0);
    download_with_rate(
        request,
        control_rx,
        progress_tx,
        Arc::new(AtomicU64::new(initial_rate)),
    )
    .await
}

/// Like [`download`], but shares a live bytes-per-second limit (0 = unlimited) with the caller.
pub async fn download_with_rate(
    request: DownloadRequest,
    mut control_rx: watch::Receiver<ControlSignal>,
    progress_tx: watch::Sender<DownloadSnapshot>,
    rate: Arc<AtomicU64>,
) -> Result<DownloadResult, HttpError> {
    let operation_id = request
        .operation_id
        .clone()
        .unwrap_or_else(|| format!("op-{}-{}", std::process::id(), crate::model::now_ms()));
    let (initial_url, networks_config) = validate_request(&request)?;
    let connect_timeout = Duration::from_millis(request.connect_timeout_ms.max(1));
    let stall_timeout = Duration::from_millis(request.stall_timeout_ms.max(1));
    let max_redirects = request.max_redirects.clamp(1, MAX_REDIRECT_LIMIT);
    let browser = request.browser.clone();
    let headers = request.headers.clone();

    // Networks that fail their probe with a route/proxy error are marked failed once another
    // network (or the original link, for an expired final signed URL) can be probed.
    let mut probe_network_errors: Vec<Option<HttpError>> = vec![None; networks_config.len()];
    let probe_result: ProbeResult = if let Some(given) = &request.probe {
        validate_url(&given.final_url)?;
        given.clone()
    } else {
        let mut probe_urls = vec![request.url.clone()];
        if let Some(requested) = &request.requested_url
            && requested != &request.url
        {
            probe_urls.push(requested.clone());
        }
        let mut chosen: Option<ProbeResult> = None;
        let mut last_error: Option<HttpError> = None;
        'probe: for probe_url in &probe_urls {
            for (index, config) in networks_config.iter().enumerate() {
                let attempt = probe(&ProbeRequest {
                    url: probe_url.clone(),
                    browser: browser.clone(),
                    headers: headers.clone(),
                    network: Some(config.clone()),
                    connect_timeout_ms: request.connect_timeout_ms,
                    stall_timeout_ms: request.stall_timeout_ms,
                    max_redirects,
                })
                .await;
                match attempt {
                    Ok(result) => {
                        probe_network_errors[index] = None;
                        chosen = Some(result);
                        break 'probe;
                    }
                    Err(error) => {
                        // Only route/proxy failures are specific to one selected network. A real
                        // HTTP error such as 404 is the destination's answer and stops the network
                        // loop; an original link is still tried in case the final URL expired.
                        if is_probe_route_error(&error.code) {
                            probe_network_errors[index] = Some(error.clone());
                        } else {
                            probe_network_errors[index] = None;
                        }
                        let retry_other_network = is_probe_route_error(&error.code);
                        last_error = Some(error);
                        if !retry_other_network {
                            break;
                        }
                    }
                }
            }
        }
        match chosen {
            Some(result) => result,
            None => {
                return Err(last_error.unwrap_or_else(|| {
                    HttpError::new(
                        "ERR_NO_COMPATIBLE_ROUTE",
                        "no selected network could probe the URL",
                    )
                }));
            }
        }
    };
    let mut effective_url = validate_url(&probe_result.final_url)?;
    let mut effective_total = probe_result.total_bytes.or(if probe_result.empty_file {
        Some(0)
    } else {
        None
    });
    let mut supports_ranges =
        probe_result.supports_ranges && effective_total.is_some_and(|total| total > 0);
    if effective_total == Some(0) {
        supports_ranges = false;
    }
    let mut accepted_versions = vec![FileVersion {
        etag: probe_result.etag.clone(),
        last_modified: probe_result.last_modified.clone(),
        total_bytes: effective_total.unwrap_or(0),
    }];

    let effective_host = effective_url.host_str().unwrap_or("").to_string();
    let mut networks: Vec<NetworkRuntime> = Vec::with_capacity(networks_config.len());
    for (index, config) in networks_config.into_iter().enumerate() {
        let client = Arc::new(HttpClient::build(
            config.clone(),
            connect_timeout,
            Some(&effective_host),
        )?);
        let probe_error = probe_network_errors.get_mut(index).and_then(Option::take);
        networks.push(NetworkRuntime {
            config,
            client,
            limiter: AdaptiveLimiter::new(1, 1),
            active: 0,
            bytes: 0,
            retries: 0,
            status: if probe_error.is_some() {
                "failed".into()
            } else {
                "on".into()
            },
            error: probe_error.as_ref().map(ToString::to_string),
            failed: probe_error.is_some(),
            refused_window: 0,
            served_window: 0,
            unreachable: false,
            last_data_ms: crate::model::now_ms(),
            hold_until_ms: 0,
            strikes: 0,
        });
    }
    let dns_pinned = networks.iter().all(|network| network.client.dns_pinned);

    let staging_path = request.staging_path.clone();
    let metadata_path = request
        .metadata_path
        .clone()
        .unwrap_or_else(|| default_metadata_path(&staging_path));
    let lock = StagingLock::acquire(&metadata_path).map_err(map_storage)?;
    let lock_path = lock_path_for(&metadata_path);
    let _lock_cleanup = LockCleanup {
        lock: Some(lock),
        path: lock_path,
    };

    let publish = |networks: &[NetworkRuntime],
                   status: &str,
                   scheduler: Option<&BlockScheduler>,
                   total: Option<u64>,
                   resumed: bool,
                   active: &BTreeMap<usize, ActiveWorker>,
                   peak: usize,
                   speed: u64,
                   error: Option<String>,
                   code: Option<String>,
                   final_path: Option<String>,
                   sha: Option<String>| {
        let snapshot = if let Some(scheduler) = scheduler {
            build_snapshot(
                &operation_id,
                status,
                scheduler,
                total,
                resumed,
                active,
                networks,
                peak,
                speed,
                error,
                code,
                Some(staging_path.to_string_lossy().into_owned()),
                final_path,
                sha,
            )
        } else {
            DownloadSnapshot {
                operation_id: operation_id.clone(),
                backend: "rust".into(),
                status: status.to_string(),
                total,
                resumed,
                error,
                error_code: code,
                staging_path: Some(staging_path.to_string_lossy().into_owned()),
                final_path,
                sha256: sha,
                dns_interface_pinned: dns_pinned,
                ..Default::default()
            }
        };
        progress_tx.send_replace(snapshot);
    };

    // Validate and restore persisted metadata before touching the staging file.
    let mut loaded_meta: Option<DownloadMeta> = None;
    if request.resume {
        match load_metadata(&metadata_path) {
            Ok(Some(meta)) => {
                let structurally_valid = meta.validate(Some(&staging_path)).is_ok();
                let file_ok = structurally_valid
                    && std::fs::metadata(&staging_path)
                        .map(|file_meta| file_meta.is_file())
                        .unwrap_or(false);
                let length_ok = if file_ok {
                    let len = std::fs::metadata(&staging_path)
                        .map(|file_meta| file_meta.len())
                        .unwrap_or(0);
                    match meta.total_bytes {
                        Some(total) => len == total,
                        None => meta.blocks.len() == 1 && meta.blocks[0].range_end.is_none(),
                    }
                } else {
                    false
                };
                let identity = structurally_valid
                    && meta_identity_matches(&meta, &probe_result, &request, &effective_url);
                let validators = structurally_valid && meta_validators_match(&meta, &probe_result);
                // A relink was already byte-verified by the caller. Allow the URL/validators to
                // change while still requiring the same size and range shape so existing bytes
                // remain meaningful.
                let verified_relink = request.verified_relink
                    && structurally_valid
                    && meta.total_bytes == effective_total
                    && meta.supports_ranges == supports_ranges;
                let mut accepted = false;
                if file_ok && length_ok {
                    if (identity && validators) || verified_relink {
                        accepted = true;
                    } else if identity && supports_ranges && !validators {
                        // Same resource, new validators (a migrated server or another member of a
                        // load-balanced set). Compare bytes already on disk against the new
                        // version before trusting it; only identical bytes keep the progress.
                        let verify_scheduler =
                            scheduler_from_meta(&meta, effective_total, supports_ranges);
                        if verify_scheduler.received() == 0 {
                            accepted = true;
                        } else if let Some(network) =
                            networks.iter().find(|network| !network.failed)
                        {
                            let staging_check = StagingFile::open(&staging_path, None, false)
                                .await
                                .map_err(map_storage)?;
                            let probe_version = FileVersion {
                                etag: probe_result.etag.clone(),
                                last_modified: probe_result.last_modified.clone(),
                                total_bytes: effective_total
                                    .or(probe_result.total_bytes)
                                    .unwrap_or(0),
                            };
                            let verdict = confirm_same_bytes(
                                &staging_check,
                                &verify_scheduler,
                                &network.client,
                                effective_url.as_str(),
                                &initial_url,
                                browser.as_ref(),
                                &headers,
                                max_redirects,
                                stall_timeout,
                                &probe_version,
                                effective_total,
                            )
                            .await;
                            match verdict {
                                Ok(SampleResult::Same) => accepted = true,
                                Ok(SampleResult::Different) => {
                                    discard_partial(&staging_path, &metadata_path)
                                        .map_err(map_storage)?;
                                    return Err(HttpError::new(
                                        "ERR_REMOTE_CHANGED",
                                        "the file on the server changed while the download was paused",
                                    ));
                                }
                                Ok(SampleResult::Unknown) | Err(_) => {
                                    return Err(HttpError::new(
                                        "ERR_REMOTE_CHANGED",
                                        "could not confirm that the paused download still matches the server's bytes",
                                    ));
                                }
                            }
                        }
                    }
                }
                if accepted {
                    loaded_meta = Some(meta);
                } else {
                    let _ = remove_metadata(&metadata_path);
                    let _ = std::fs::remove_file(&staging_path);
                }
            }
            Ok(None) => {}
            Err(error) => {
                // Only metadata that is structurally corrupt justifies discarding staging. IO,
                // permission and lock errors are transient: fail this attempt and keep both the
                // metadata and the already-downloaded bytes intact for a retry.
                if error.code == StorageErrorCode::InvalidMetadata {
                    let _ = remove_metadata(&metadata_path);
                    let _ = std::fs::remove_file(&staging_path);
                } else {
                    return Err(map_storage(error));
                }
            }
        }
    }

    let expected_sha = request.expected_sha256.clone().or_else(|| {
        loaded_meta
            .as_ref()
            .and_then(|meta| meta.validation.expected_sha256.clone())
    });

    // A completed staging file can be revalidated and returned (or finalized) without network I/O.
    if let Some(meta) = loaded_meta.clone()
        && meta.complete
    {
        let mut valid = true;
        let staging = StagingFile::open(&staging_path, meta.total_bytes, false)
            .await
            .map_err(map_storage)?;
        let actual_len = staging.file_len().await.map_err(map_storage)?;
        if let Some(total) = meta.total_bytes
            && actual_len != total
        {
            valid = false;
        }
        let mut sha256 = meta.validation.sha256.clone();
        if valid && let Some(expected) = expected_sha.as_deref() {
            let computed = staging.sha256().await.map_err(map_storage)?;
            if computed.eq_ignore_ascii_case(expected) {
                sha256 = Some(computed);
            } else {
                valid = false;
            }
        }
        if !valid {
            let _ = remove_metadata(&metadata_path);
            let _ = std::fs::remove_file(&staging_path);
            loaded_meta = None;
        } else {
            let total = meta.total_bytes.unwrap_or(meta.completed_bytes());
            let mut final_path = None;
            let mut meta = meta;
            meta.updated_at_ms = crate::model::now_ms();
            meta.validation.sha256 = sha256.clone();
            meta.validation.verified = expected_sha.is_some();
            save_metadata_atomic(&metadata_path, &meta).map_err(map_storage)?;
            if request.finalize {
                let destination = request.destination_path.as_deref().ok_or_else(|| {
                    HttpError::invalid_request("finalize requires a destination path")
                })?;
                let published = publish_unique(&staging_path, destination)
                    .await
                    .map_err(map_storage)?;
                final_path = Some(published.to_string_lossy().into_owned());
                let _ = remove_metadata(&metadata_path);
            }
            let segments = meta
                .blocks
                .iter()
                .map(|block| SegmentSnapshot {
                    index: block.index,
                    range_start: block.range_start,
                    range_end: block.range_end,
                    bytes_downloaded: block.bytes_downloaded,
                    status: block.status.clone(),
                    attempts: block.attempts,
                    interface_id: block.interface_id.clone(),
                })
                .collect();
            let network_snapshots = networks
                .iter()
                .map(|network| NetworkSnapshot {
                    id: network.config.id.clone(),
                    interface: network.config.interface.clone(),
                    bytes_downloaded: 0,
                    retries: 0,
                    connections: 0,
                    status: "on".into(),
                    error: None,
                })
                .collect();
            let result = DownloadResult {
                operation_id: operation_id.clone(),
                bytes: total,
                total: Some(total),
                staging_path: staging_path.to_string_lossy().into_owned(),
                final_path: final_path.clone(),
                sha256: sha256.clone(),
                resumed: true,
                retries: 0,
                peak_connections: 0,
                supports_ranges: meta.supports_ranges,
                segments,
                networks: network_snapshots,
                dns_interface_pinned: dns_pinned,
            };
            let snapshot = DownloadSnapshot {
                operation_id: operation_id.clone(),
                backend: "rust".into(),
                status: "completed".into(),
                received: total,
                total: Some(total),
                supports_ranges: meta.supports_ranges,
                resumed: true,
                block_size_bytes: meta.block_size_bytes,
                total_blocks: meta.total_blocks,
                active_connections: 0,
                peak_connections: 0,
                retries: 0,
                speed_bytes_per_sec: 0,
                segments: result.segments.clone(),
                connections: Vec::new(),
                networks: result.networks.clone(),
                error: None,
                error_code: None,
                staging_path: Some(staging_path.to_string_lossy().into_owned()),
                final_path,
                sha256,
                dns_interface_pinned: dns_pinned,
            };
            progress_tx.send_replace(snapshot);
            return Ok(result);
        }
    }

    // Prefer the saved block layout when resuming. The number of selected networks can change
    // between pause and resume (the user enabling/disabling a connection); replanning from the
    // new count would otherwise discard every durable byte already downloaded.
    // Mirror the manager's chunk grid when it supplies one (test overrides or planned blocks) so
    // native segment snapshots line up one-to-one with the manager's blocks.
    let mut plan = match (request.block_size_bytes, effective_total) {
        (Some(block_size), Some(total)) if supports_ranges && block_size > 0 && total > 0 => {
            let count = total.div_ceil(block_size);
            DownloadPlan {
                block_size_bytes: block_size,
                blocks: (0..count)
                    .map(|index| {
                        let start = index * block_size;
                        PlannedBlock {
                            index: index as usize,
                            range_start: start,
                            range_end: Some((start + block_size).min(total) - 1),
                        }
                    })
                    .collect(),
            }
        }
        _ => plan_download(
            effective_total,
            supports_ranges,
            networks.len().max(1),
            request.block_size_bytes,
        ),
    };
    if let Some(meta) = &loaded_meta {
        let saved_plan = DownloadPlan {
            block_size_bytes: if meta.block_size_bytes > 0 {
                meta.block_size_bytes
            } else {
                meta.blocks
                    .first()
                    .and_then(|block| block.range_end)
                    .map(|end| end.saturating_add(1))
                    .unwrap_or(0)
            },
            blocks: meta
                .blocks
                .iter()
                .map(|block| PlannedBlock {
                    index: block.index,
                    range_start: block.range_start,
                    range_end: block.range_end,
                })
                .collect(),
        };
        let layout_valid = !saved_plan.blocks.is_empty()
            && saved_plan
                .blocks
                .iter()
                .enumerate()
                .all(|(position, block)| {
                    block.index == position
                        && block.range_end.is_some_and(|end| end >= block.range_start)
                });
        if layout_valid && (supports_ranges || saved_plan.blocks.len() == 1) {
            plan = saved_plan;
        }
    }
    let mut restored: Vec<SegmentState> = Vec::new();
    if let Some(meta) = &loaded_meta {
        let plan_matches = meta.blocks.len() == plan.blocks.len()
            && meta
                .blocks
                .iter()
                .zip(plan.blocks.iter())
                .all(|(saved, planned)| {
                    saved.range_start == planned.range_start && saved.range_end == planned.range_end
                });
        if !plan_matches {
            let _ = remove_metadata(&metadata_path);
            loaded_meta = None;
        } else {
            restored = meta
                .blocks
                .iter()
                .map(|block| {
                    let mut status = BlockStatus::parse(&block.status);
                    let mut bytes = block.bytes_downloaded;
                    if !supports_ranges {
                        bytes = 0;
                        status = BlockStatus::Pending;
                    } else if status == BlockStatus::Failed || status == BlockStatus::Downloading {
                        status = BlockStatus::Pending;
                    }
                    SegmentState {
                        index: block.index,
                        range_start: block.range_start,
                        range_end: block.range_end,
                        bytes_downloaded: bytes,
                        status,
                        attempts: block.attempts,
                        interface_id: block.interface_id.clone(),
                        not_before_ms: 0,
                    }
                })
                .collect();
        }
    }
    let mut scheduler = BlockScheduler::new(&plan, effective_total, supports_ranges, restored);
    let resumed = scheduler.received() > 0
        || scheduler
            .segments()
            .iter()
            .any(|segment| segment.is_complete());

    let fresh = loaded_meta.is_none();
    let staging = if fresh {
        let _ = remove_metadata(&metadata_path);
        let staging = StagingFile::open(
            &staging_path,
            if supports_ranges {
                effective_total
            } else {
                None
            },
            true,
        )
        .await
        .map_err(map_storage)?;
        if !supports_ranges && effective_total.is_some() && effective_total != Some(0) {
            // Non-range downloads grow as bytes arrive, so truncate stale content.
            staging.truncate(0).await.map_err(map_storage)?;
        }
        staging
    } else {
        let staging = StagingFile::open(
            &staging_path,
            if supports_ranges {
                effective_total
            } else {
                None
            },
            false,
        )
        .await
        .map_err(map_storage)?;
        if !supports_ranges {
            staging.truncate(0).await.map_err(map_storage)?;
        }
        staging
    };

    let mut meta = if let Some(previous) = loaded_meta {
        let mut meta = previous;
        if meta.operation_id.is_empty() {
            meta.operation_id = operation_id.clone();
        }
        meta
    } else {
        let mut meta = DownloadMeta::new(
            operation_id.clone(),
            effective_url.to_string(),
            staging_path.clone(),
            effective_total,
            supports_ranges,
            plan.block_size_bytes,
            build_meta_blocks(&scheduler),
            serde_json::json!({
                "maxConnections": request.max_connections,
                "streamsPerNetwork": request.streams_per_network,
                "speedLimitBytesPerSec": request.speed_limit_bytes_per_sec,
                "networks": networks.iter().map(|network| &network.config).collect::<Vec<_>>(),
                "browser": request.browser,
                "headers": request.headers,
            }),
        );
        meta.created_at_ms = crate::model::now_ms();
        meta
    };
    meta.url = effective_url.to_string();
    meta.requested_url = Some(
        request
            .requested_url
            .clone()
            .unwrap_or_else(|| request.url.clone()),
    );
    meta.destination = request
        .destination_path
        .as_ref()
        .map(|path| path.to_string_lossy().into_owned());
    meta.staging_path = staging_path.to_string_lossy().into_owned();
    meta.total_bytes = effective_total;
    meta.etag = accepted_versions
        .first()
        .and_then(|version| version.etag.clone());
    meta.last_modified = accepted_versions
        .first()
        .and_then(|version| version.last_modified.clone());
    meta.supports_ranges = scheduler.supports_ranges();
    meta.block_size_bytes = plan.block_size_bytes;
    meta.validation.expected_sha256 = expected_sha.clone();

    let expected_bytes_for_empty = effective_total == Some(0) || probe_result.empty_file;
    if expected_bytes_for_empty {
        let total = 0u64;
        let staging = StagingFile::open(&staging_path, Some(0), true)
            .await
            .map_err(map_storage)?;
        staging.truncate(0).await.map_err(map_storage)?;
        let mut sha256 = None;
        if let Some(expected) = expected_sha.as_deref() {
            let computed = staging.sha256().await.map_err(map_storage)?;
            if !computed.eq_ignore_ascii_case(expected) {
                let _ = remove_metadata(&metadata_path);
                discard_partial(&staging_path, &metadata_path).map_err(map_storage)?;
                let error = HttpError::new(
                    "ERR_HASH_MISMATCH",
                    format!("expected SHA-256 {expected}, got {computed}"),
                );
                publish(
                    &networks,
                    "error",
                    Some(&scheduler),
                    Some(total),
                    resumed,
                    &BTreeMap::new(),
                    0,
                    0,
                    Some(error.to_string()),
                    Some(error.code.clone()),
                    None,
                    None,
                );
                return Err(error);
            }
            sha256 = Some(computed);
        }
        staging.sync_all().await.map_err(map_storage)?;
        scheduler.reset_for_single(Some(0));
        let mut empty_blocks = build_meta_blocks(&scheduler);
        if let Some(block) = empty_blocks.first_mut() {
            block.status = "completed".into();
            block.bytes_downloaded = 0;
        }
        meta.blocks = empty_blocks;
        meta.total_blocks = meta.blocks.len();
        meta.total_bytes = Some(0);
        meta.supports_ranges = false;
        meta.complete = true;
        meta.validation.sha256 = sha256.clone();
        meta.validation.verified = expected_sha.is_some();
        meta.updated_at_ms = crate::model::now_ms();
        save_metadata_atomic(&metadata_path, &meta).map_err(map_storage)?;
        let mut final_path = None;
        if request.finalize {
            let destination = request.destination_path.as_deref().ok_or_else(|| {
                HttpError::invalid_request("finalize requires a destination path")
            })?;
            let published = publish_unique(&staging_path, destination)
                .await
                .map_err(map_storage)?;
            final_path = Some(published.to_string_lossy().into_owned());
            let _ = remove_metadata(&metadata_path);
        }
        let segments = scheduler
            .segments()
            .iter()
            .map(|segment| SegmentSnapshot {
                index: segment.index,
                range_start: segment.range_start,
                range_end: segment.range_end,
                bytes_downloaded: 0,
                status: "completed".into(),
                attempts: 0,
                interface_id: None,
            })
            .collect();
        let network_snapshots = networks
            .iter()
            .map(|network| NetworkSnapshot {
                id: network.config.id.clone(),
                interface: network.config.interface.clone(),
                bytes_downloaded: 0,
                retries: 0,
                connections: 0,
                status: "on".into(),
                error: None,
            })
            .collect();
        let result = DownloadResult {
            operation_id: operation_id.clone(),
            bytes: 0,
            total: Some(0),
            staging_path: staging_path.to_string_lossy().into_owned(),
            final_path: final_path.clone(),
            sha256: sha256.clone(),
            resumed,
            retries: 0,
            peak_connections: 0,
            supports_ranges: false,
            segments,
            networks: network_snapshots,
            dns_interface_pinned: dns_pinned,
        };
        publish(
            &networks,
            "completed",
            Some(&scheduler),
            Some(0),
            resumed,
            &BTreeMap::new(),
            0,
            0,
            None,
            None,
            final_path,
            sha256,
        );
        return Ok(result);
    }

    // Configure per-network adaptive concurrency from the planned work.
    let effective_max_connections = if scheduler.supports_ranges() {
        request.max_connections
    } else {
        1
    };
    let per_network_max = if scheduler.supports_ranges() {
        request
            .streams_per_network
            .unwrap_or(MAX_STREAMS_PER_NETWORK)
            .clamp(1, MAX_STREAMS_PER_NETWORK)
            .min(effective_max_connections)
    } else {
        1
    };
    let pending_count = scheduler
        .segments()
        .iter()
        .filter(|segment| segment.status == BlockStatus::Pending)
        .count();
    let requested_initial = request
        .streams_per_network
        .unwrap_or(START_STREAMS_PER_NETWORK);
    let initial = starting_streams(
        pending_count.max(1),
        networks.len().max(1),
        Some(requested_initial),
    )
    .min(per_network_max);
    for network in &mut networks {
        network.limiter = AdaptiveLimiter::new(per_network_max, initial);
    }
    let speed_limiter = Arc::new(SpeedLimiter::new_shared(rate));
    let current_url = Arc::new(RwLock::new(effective_url.to_string()));
    let refresh_url = request
        .requested_url
        .clone()
        .unwrap_or_else(|| request.url.clone());
    let max_attempts = request.max_retries.saturating_add(1);
    let checkpoint_interval = Duration::from_millis(request.checkpoint_interval_ms.max(100));

    persist_metadata(
        &staging,
        &metadata_path,
        &mut meta,
        &scheduler,
        false,
        false,
    )
    .await
    .map_err(map_storage)?;

    let (progress_tx_worker, mut progress_rx) =
        mpsc::channel::<WorkerProgress>(WORKER_CHANNEL_CAPACITY);
    let mut join_set: JoinSet<WorkerDone> = JoinSet::new();
    let mut active: BTreeMap<usize, ActiveWorker> = BTreeMap::new();
    let mut next_worker_id = 1usize;
    let mut network_cursor = 0usize;
    let mut peak_connections = 0usize;
    let mut fallback_count = 0u32;
    let mut refresh_count = 0u32;
    let mut last_checkpoint = Instant::now();
    let mut last_speed_at = Instant::now();
    let mut last_speed_received = scheduler.received();
    let mut speed_bytes_per_sec = 0u64;
    let mut last_publish = Instant::now() - Duration::from_secs(1);
    let mut published_active_once = false;
    let mut refresh_counts: HashMap<usize, u32> = HashMap::new();
    let mut busy_since: HashMap<usize, u64> = HashMap::new();

    publish(
        &networks,
        "running",
        Some(&scheduler),
        effective_total,
        resumed,
        &active,
        peak_connections,
        speed_bytes_per_sec,
        None,
        None,
        None,
        None,
    );

    let mut ticker = tokio::time::interval(Duration::from_millis(TICK_MS));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let loop_result: Result<(), HttpError> = loop {
        match *control_rx.borrow() {
            ControlSignal::Cancel => {
                break Err(HttpError::cancelled());
            }
            ControlSignal::Pause => {
                break Err(HttpError::paused());
            }
            ControlSignal::Run => {}
        }
        // Drain progress events before scheduling or handling completions.
        while let Ok(event) = progress_rx.try_recv() {
            scheduler.record_progress(event.block_index, event.written);
            if let Some(network) = networks.get_mut(event.network_index) {
                network.note_progress(event.network_bytes);
            }
            if let Some(worker) = active.get_mut(&event.worker_id) {
                worker.bytes_received = worker.bytes_received.saturating_add(event.network_bytes);
            }
        }

        if scheduler.is_complete() && active.is_empty() {
            break Ok(());
        }

        // Spawn workers while capacity and ready blocks exist.
        let now = crate::model::now_ms();
        if !networks.iter().all(|network| network.failed) {
            while active.len() < effective_max_connections {
                let mut spawned = false;
                for offset in 0..networks.len() {
                    let index = (network_cursor + offset) % networks.len();
                    let stream_limit = if networks[index].unreachable {
                        1
                    } else {
                        networks[index].limiter.limit()
                    };
                    if networks[index].failed
                        || now < networks[index].hold_until_ms
                        || networks[index].active >= stream_limit
                    {
                        continue;
                    }
                    let Some(claim) = scheduler.claim_next_at(&networks[index].config.id, now)
                    else {
                        continue;
                    };
                    let worker_id = next_worker_id;
                    next_worker_id += 1;
                    networks[index].active += 1;
                    active.insert(
                        worker_id,
                        ActiveWorker {
                            network_index: index,
                            block_index: claim.index,
                            range_start: claim.range_start,
                            range_end: claim.range_end,
                            bytes_received: 0,
                            status: "downloading".into(),
                        },
                    );
                    peak_connections = peak_connections.max(active.len());
                    let client = networks[index].client.clone();
                    let worker = WorkerArgs {
                        worker_id,
                        network_index: index,
                        claim: claim.clone(),
                        client,
                        current_url: current_url.clone(),
                        credential_origin: initial_url.clone(),
                        browser: browser.clone(),
                        headers: headers.clone(),
                        supports_ranges: scheduler.supports_ranges(),
                        expected_total: effective_total,
                        accepted_versions: accepted_versions.clone(),
                        staging: staging.clone(),
                        progress: progress_tx_worker.clone(),
                        speed: speed_limiter.clone(),
                        stall_timeout,
                        max_redirects,
                        slow_warmup: Duration::from_millis(request.slow_warmup_ms),
                        slow_for: Duration::from_millis(request.slow_for_ms.max(1)),
                        slow_can_refresh: refresh_counts.get(&claim.index).copied().unwrap_or(0)
                            < 2,
                        slow_share: effective_max_connections.max(1) as u64,
                    };
                    join_set.spawn(async move {
                        let result = run_worker(worker).await;
                        WorkerDone {
                            worker_id,
                            block_index: claim.index,
                            network_index: index,
                            result,
                        }
                    });
                    network_cursor = (index + 1) % networks.len();
                    spawned = true;
                    break;
                }
                if !spawned {
                    break;
                }
            }
        }

        // Make sure even a download that finishes before the first 150 ms tick publishes at least
        // one snapshot with its live connections, so callers/UI can see the streams that ran.
        if !published_active_once && !active.is_empty() {
            published_active_once = true;
            publish(
                &networks,
                "running",
                Some(&scheduler),
                effective_total,
                resumed,
                &active,
                peak_connections,
                speed_bytes_per_sec,
                None,
                None,
                None,
                None,
            );
        }

        if let Some(error) = networks
            .iter()
            .find(|network| network.failed)
            .and_then(|network| network.error.clone())
            .filter(|_| networks.iter().all(|network| network.failed) && active.is_empty())
        {
            break Err(HttpError::new("ERR_NETWORK_UNAVAILABLE", error));
        }

        tokio::select! {
            biased;
            changed = control_rx.changed() => {
                if changed.is_err() {
                    break Err(HttpError::cancelled());
                }
                match *control_rx.borrow() {
                    ControlSignal::Cancel => break Err(HttpError::cancelled()),
                    ControlSignal::Pause => break Err(HttpError::paused()),
                    ControlSignal::Run => {}
                }
            }
            joined = join_set.join_next(), if !active.is_empty() => {
                let Some(joined) = joined else { continue; };
                // Every progress event was sent before the worker future resolved.
                while let Ok(event) = progress_rx.try_recv() {
                    scheduler.record_progress(event.block_index, event.written);
                    if let Some(network) = networks.get_mut(event.network_index) {
                        network.note_progress(event.network_bytes);
                    }
                    if let Some(worker) = active.get_mut(&event.worker_id) {
                        worker.bytes_received = worker.bytes_received.saturating_add(event.network_bytes);
                    }
                }
                let done = match joined {
                    Ok(done) => done,
                    Err(error) => {
                        break Err(HttpError::new(
                            "ERR_WORKER_PANIC",
                            format!("a transfer worker terminated unexpectedly: {error}"),
                        ));
                    }
                };
                active.remove(&done.worker_id);
                if let Some(network) = networks.get_mut(done.network_index) {
                    network.active = network.active.saturating_sub(1);
                }
                match done.result {
                    Ok(()) => {
                        if !scheduler.complete_block(done.block_index) {
                            break Err(HttpError::new(
                                "ERR_LENGTH_MISMATCH",
                                "a completed segment did not cover its full range",
                            ));
                        }
                        if let Some(network) = networks.get_mut(done.network_index) {
                            network.strikes = 0;
                        }
                        refresh_counts.remove(&done.block_index);
                        busy_since.remove(&done.block_index);
                    }
                    Err(WorkerError::Fatal(error)) => break Err(error),
                    Err(WorkerError::NetworkFatal(error)) => {
                        if let Some(network) = networks.get_mut(done.network_index) {
                            network.failed = true;
                            network.status = "failed".into();
                            network.error = Some(error.to_string());
                        }
                        let _ = scheduler.release_retry(done.block_index, !scheduler.supports_ranges());
                        if networks.iter().all(|network| network.failed) {
                            break Err(error);
                        }
                    }
                    Err(WorkerError::Retryable { error, retry_after_ms, refused }) => {
                        let reset = !scheduler.supports_ranges();
                        let network_id = networks
                            .get(done.network_index)
                            .map(|network| network.config.id.clone())
                            .unwrap_or_default();
                        // A worker already running on a network that failed meanwhile just hands its
                        // block back for the remaining networks.
                        if networks
                            .get(done.network_index)
                            .is_some_and(|network| network.failed)
                        {
                            if reset
                                && let Err(storage_error) = staging.truncate(0).await
                            {
                                break Err(map_storage(storage_error));
                            }
                            scheduler.release_retry(done.block_index, reset);
                            if networks.iter().all(|network| network.failed) && active.is_empty() {
                                break Err(error);
                            }
                            continue;
                        }
                        // Connection failures are a property of the network, not a wrong answer:
                        // after the silence window the network is marked unreachable and keeps a
                        // single probing stream (instead of exhausting the block's retry budget
                        // and failing the whole download while another network still works).
                        // Other failures count as strikes; once a network keeps giving wrong
                        // answers without delivering bytes it retires and its blocks go to the
                        // remaining networks (or the error surfaces when it was the last one).
                        let connection_error = matches!(
                            error.code.as_str(),
                            "ERR_NETWORK"
                                | "ERR_NETWORK_CONNECT_FAILED"
                                | "ERR_CONNECT_TIMEOUT"
                                | "ERR_TIMEOUT"
                                | "ERR_STALL_TIMEOUT"
                                | "ERR_DNS_RESOLUTION_FAILED"
                        );
                        let now = crate::model::now_ms();
                        // A busy server (429/503 with Retry-After) is waited out network-wide rather
                        // than burning the block's retry budget on every refusal, but only for the
                        // configured grace window; a server that stays busy past it is treated as
                        // persistently refusing so the download fails instead of looping forever.
                        // The refusal still counts as a strike, but the network does not retire
                        // while the server asked us to wait.
                        if let Some(delay_ms) = retry_after_ms.filter(|delay| refused && *delay > 0) {
                            let since = *busy_since.entry(done.block_index).or_insert(now);
                            if now.saturating_sub(since) < request.server_busy_for_ms {
                                if reset
                                    && let Err(storage_error) = staging.truncate(0).await
                                {
                                    break Err(map_storage(storage_error));
                                }
                                let until = now.saturating_add(delay_ms.min(120_000));
                                if let Some(network) = networks.get_mut(done.network_index) {
                                    network.count_strike();
                                    network.hold_until_ms = network.hold_until_ms.max(until);
                                }
                                scheduler.requeue_busy(done.block_index, reset, until);
                                continue;
                            }
                        }
                        if refused
                            && let Some(network) = networks.get_mut(done.network_index)
                        {
                            network.refused_window = network.refused_window.saturating_add(1);
                        }
                        if reset
                            && let Err(storage_error) = staging.truncate(0).await
                        {
                            break Err(map_storage(storage_error));
                        }
                        let mut network_unreachable = false;
                        let mut failed_now = false;
                        if let Some(network) = networks.get_mut(done.network_index) {
                            if connection_error {
                                if !network.unreachable
                                    && now.saturating_sub(network.last_data_ms)
                                        >= request.silent_after_ms
                                {
                                    network.unreachable = true;
                                    network.status = "unreachable".into();
                                }
                                network_unreachable = network.unreachable;
                            } else {
                                network.count_strike();
                                if network.strikes_exhausted() {
                                    network.fail(&error);
                                    failed_now = true;
                                }
                            }
                        }
                        if failed_now {
                            scheduler.release_retry(done.block_index, reset);
                            scheduler.failover_blocks(done.block_index, &network_id);
                            if networks.iter().all(|network| network.failed) {
                                break Err(error);
                            }
                            continue;
                        }
                        let attempts = scheduler
                            .segments()
                            .get(done.block_index)
                            .map(|segment| segment.attempts)
                            .unwrap_or(0);
                        let last_network =
                            networks.iter().filter(|network| !network.failed).count() <= 1;
                        if last_network
                            && attempts >= max_attempts
                            && !(connection_error && network_unreachable)
                        {
                            break Err(error);
                        }
                        let delay = if network_unreachable {
                            retry_delay_ms(attempts, request.retry_base_ms, 5_000)
                        } else {
                            retry_after_ms
                                .filter(|ms| *ms > 0)
                                .map(|ms| ms.min(120_000))
                                .unwrap_or_else(|| {
                                    retry_delay_ms(attempts, request.retry_base_ms, 5_000)
                                })
                        };
                        scheduler.defer_retry(
                            done.block_index,
                            reset,
                            crate::model::now_ms().saturating_add(delay),
                        );
                        if let Some(network) = networks.get_mut(done.network_index)
                            && !network.unreachable
                        {
                            network.retries = network.retries.saturating_add(1);
                        }
                    }
                    Err(WorkerError::LinkRefused { status }) => {
                        let reset = !scheduler.supports_ranges();
                        let refusal = HttpError::new(
                            "ERR_HTTP_STATUS",
                            format!("server returned HTTP {status}"),
                        );
                        let network_id = networks
                            .get(done.network_index)
                            .map(|network| network.config.id.clone())
                            .unwrap_or_default();
                        let network_already_failed = networks
                            .get(done.network_index)
                            .is_some_and(|network| network.failed);
                        let mut refreshed = false;
                        if !network_already_failed
                            && refresh_count < MAX_LINK_REFRESHES
                            && let Some((network_config, network)) = networks
                                .iter()
                                .find(|network| !network.failed)
                                .map(|network| (network.config.clone(), network.client.clone()))
                            {
                                let probe_result = probe(&ProbeRequest {
                                    url: refresh_url.clone(),
                                    browser: browser.clone(),
                                    headers: headers.clone(),
                                    network: Some(network_config),
                                    connect_timeout_ms: request.connect_timeout_ms,
                                    stall_timeout_ms: request.stall_timeout_ms,
                                    max_redirects,
                                })
                                .await;
                                if let Ok(fresh) = probe_result {
                                    let fresh_total = fresh.total_bytes.or(if fresh.empty_file { Some(0) } else { None });
                                    let compatible = fresh_total == effective_total
                                        && fresh.supports_ranges == scheduler.supports_ranges();
                                    if compatible {
                                        let samples_ok = if scheduler.received() > 0 {
                                            // Fail closed: only a positive byte-for-byte match lets a
                                            // refreshed link reuse already-downloaded prefixes. Unknown
                                            // (a failed/non-range sample request) must not be trusted, or
                                            // bytes from two different objects could be mixed.
                                            matches!(
                                                confirm_same_bytes(
                                                    &staging,
                                                    &scheduler,
                                                    &network,
                                                    &fresh.final_url,
                                                    &initial_url,
                                                    browser.as_ref(),
                                                    &headers,
                                                    max_redirects,
                                                    stall_timeout,
                                                    &FileVersion {
                                                        etag: fresh.etag.clone(),
                                                        last_modified: fresh.last_modified.clone(),
                                                        total_bytes: fresh_total.unwrap_or(0),
                                                    },
                                                    effective_total,
                                                )
                                                .await,
                                                Ok(SampleResult::Same)
                                            )
                                        } else {
                                            true
                                        };
                                        if samples_ok
                                            && let Ok(new_url) = validate_url(&fresh.final_url) {
                                                effective_url = new_url;
                                                if let Ok(mut guard) = current_url.write() {
                                                    *guard = effective_url.to_string();
                                                }
                                                meta.url = effective_url.to_string();
                                                if let Some(version) = accepted_versions.last_mut() {
                                                    if version.etag.is_none() {
                                                        version.etag = fresh.etag.clone();
                                                    }
                                                    if version.last_modified.is_none() {
                                                        version.last_modified = fresh.last_modified.clone();
                                                    }
                                                }
                                                meta.etag = accepted_versions.last().and_then(|v| v.etag.clone());
                                                meta.last_modified = accepted_versions.last().and_then(|v| v.last_modified.clone());
                                                refresh_count += 1;
                                                refreshed = true;
                                            }
                                    }
                                }
                            }
                        if reset
                            && let Err(storage_error) = staging.truncate(0).await {
                                break Err(map_storage(storage_error));
                            }
                        if refreshed {
                            scheduler.defer_retry(
                                done.block_index,
                                reset,
                                crate::model::now_ms().saturating_add(50),
                            );
                        } else if network_already_failed {
                            scheduler.release_retry(done.block_index, reset);
                            if networks.iter().all(|network| network.failed) && active.is_empty() {
                                break Err(refusal);
                            }
                        } else {
                            let mut failed_now = false;
                            if let Some(network) = networks.get_mut(done.network_index) {
                                network.refused_window = network.refused_window.saturating_add(1);
                                network.count_strike();
                                if network.strikes_exhausted() {
                                    network.fail(&refusal);
                                    failed_now = true;
                                }
                            }
                            if failed_now {
                                scheduler.release_retry(done.block_index, reset);
                                scheduler.failover_blocks(done.block_index, &network_id);
                                if networks.iter().all(|network| network.failed) {
                                    break Err(refusal);
                                }
                                continue;
                            }
                            let attempts = scheduler
                                .segments()
                                .get(done.block_index)
                                .map(|segment| segment.attempts)
                                .unwrap_or(0);
                            let last_network =
                                networks.iter().filter(|network| !network.failed).count() <= 1;
                            if last_network && attempts >= max_attempts {
                                break Err(refusal);
                            }
                            let delay = retry_delay_ms(attempts, request.retry_base_ms, 5_000);
                            scheduler.defer_retry(
                                done.block_index,
                                reset,
                                crate::model::now_ms().saturating_add(delay),
                            );
                            if let Some(network) = networks.get_mut(done.network_index) {
                                network.retries = network.retries.saturating_add(1);
                            }
                        }
                    }
                    Err(WorkerError::VersionMismatch { detail, etag, last_modified, total }) => {
                        let reset = !scheduler.supports_ranges();
                        let size_changed = match (effective_total, total) {
                            (Some(old), Some(new)) => old != new,
                            _ => false,
                        };
                        if !size_changed && scheduler.received() == 0 {
                            // Nothing is on disk to compare yet. A different label alone can
                            // neither be trusted as identical bytes (a rolling deploy serves new
                            // bytes under it) nor condemned (a load balancer labels identical
                            // bytes differently). Leave other workers running so bytes from an
                            // accepted version can arrive; retry this block like a failed attempt.
                            // Once bytes are on disk, the next mismatch is settled by comparing
                            // samples. A server changing its label on every request still retires
                            // the network through strikes, so it cannot loop forever.
                            let mismatch = remote_changed(&detail);
                            let network_id = networks
                                .get(done.network_index)
                                .map(|network| network.config.id.clone())
                                .unwrap_or_default();
                            let mut failed_now = false;
                            if let Some(network) = networks.get_mut(done.network_index)
                                && !network.failed
                            {
                                network.count_strike();
                                if network.strikes_exhausted() {
                                    network.fail(&mismatch);
                                    failed_now = true;
                                }
                            }
                            if failed_now && networks.iter().all(|network| network.failed) {
                                join_set.abort_all();
                                let _ = tokio::time::timeout(Duration::from_secs(5), async {
                                    while join_set.join_next().await.is_some() {}
                                })
                                .await;
                                while progress_rx.try_recv().is_ok() {}
                                active.clear();
                                for network in &mut networks {
                                    network.active = 0;
                                }
                                scheduler.requeue_active(reset);
                                discard_partial(&staging_path, &metadata_path)
                                    .map_err(map_storage)?;
                                break Err(mismatch);
                            }
                            if failed_now {
                                scheduler.release_retry(done.block_index, reset);
                                scheduler.failover_blocks(done.block_index, &network_id);
                                continue;
                            }
                            let attempts = scheduler
                                .segments()
                                .get(done.block_index)
                                .map(|segment| segment.attempts)
                                .unwrap_or(0);
                            let last_network =
                                networks.iter().filter(|network| !network.failed).count() <= 1;
                            if last_network && attempts >= max_attempts {
                                join_set.abort_all();
                                let _ = tokio::time::timeout(Duration::from_secs(5), async {
                                    while join_set.join_next().await.is_some() {}
                                })
                                .await;
                                while progress_rx.try_recv().is_ok() {}
                                active.clear();
                                for network in &mut networks {
                                    network.active = 0;
                                }
                                scheduler.requeue_active(reset);
                                discard_partial(&staging_path, &metadata_path)
                                    .map_err(map_storage)?;
                                break Err(mismatch);
                            }
                            let delay = retry_delay_ms(attempts, request.retry_base_ms, 5_000);
                            scheduler.defer_retry(
                                done.block_index,
                                reset,
                                crate::model::now_ms().saturating_add(delay),
                            );
                            if let Some(network) = networks.get_mut(done.network_index) {
                                network.retries = network.retries.saturating_add(1);
                            }
                            continue;
                        }
                        // Stop every worker before changing versions or confirming samples.
                        join_set.abort_all();
                        let _ = tokio::time::timeout(Duration::from_secs(5), async {
                            while join_set.join_next().await.is_some() {}
                        })
                        .await;
                        // Workers aborted above may already have queued progress events. Those
                        // blocks are being requeued; applying late progress afterward would flip
                        // them back to Downloading with no worker holding them, deadlocking the
                        // scheduler.
                        while progress_rx.try_recv().is_ok() {}
                        active.clear();
                        for network in &mut networks {
                            network.active = 0;
                        }
                        scheduler.requeue_active(reset);
                        let seen_version = FileVersion {
                            etag: etag.clone(),
                            last_modified: last_modified.clone(),
                            total_bytes: total.or(effective_total).unwrap_or(0),
                        };
                        if size_changed {
                            discard_partial(&staging_path, &metadata_path).map_err(map_storage)?;
                            break Err(remote_changed(&detail));
                        }
                        let Some(network) = networks
                            .iter()
                            .find(|network| !network.failed)
                            .map(|network| network.client.clone())
                        else {
                            break Err(HttpError::new("ERR_NETWORK_UNAVAILABLE", detail));
                        };
                        let current = current_url
                            .read()
                            .map(|guard| guard.clone())
                            .unwrap_or_else(|_| effective_url.to_string());
                        let confirmation = confirm_same_bytes(
                            &staging,
                            &scheduler,
                            &network,
                            &current,
                            &initial_url,
                            browser.as_ref(),
                            &headers,
                            max_redirects,
                            stall_timeout,
                            &seen_version,
                            effective_total,
                        )
                        .await;
                        match confirmation {
                            Ok(SampleResult::Same) => {
                                if accepted_versions.len() >= MAX_ACCEPTED_VERSIONS {
                                    discard_partial(&staging_path, &metadata_path)
                                        .map_err(map_storage)?;
                                    break Err(remote_changed(&detail));
                                }
                                // Remember every label accepted so far (a load balancer may
                                // alternate a handful of labels for the same bytes).
                                accepted_versions.push(seen_version);
                                meta.etag = etag;
                                meta.last_modified = last_modified;
                                scheduler.defer_retry(
                                    done.block_index,
                                    reset,
                                    crate::model::now_ms(),
                                );
                            }
                            Ok(SampleResult::Different) => {
                                discard_partial(&staging_path, &metadata_path)
                                    .map_err(map_storage)?;
                                break Err(remote_changed(&detail));
                            }
                            Ok(SampleResult::Unknown) | Err(_) => {
                                if reset
                                    && let Err(storage_error) = staging.truncate(0).await {
                                        break Err(map_storage(storage_error));
                                    }
                                let attempts = scheduler
                                    .segments()
                                    .get(done.block_index)
                                    .map(|segment| segment.attempts)
                                    .unwrap_or(0);
                                if attempts >= max_attempts {
                                    break Err(remote_changed(&detail));
                                }
                                let delay = retry_delay_ms(attempts, request.retry_base_ms, 5_000);
                                scheduler.defer_retry(
                                    done.block_index,
                                    reset,
                                    crate::model::now_ms().saturating_add(delay),
                                );
                                if let Some(network) = networks.get_mut(done.network_index) {
                                    network.retries = network.retries.saturating_add(1);
                                }
                            }
                        }
                    }
                    Err(WorkerError::SlowRefresh) => {
                        // No retry is counted and the durable prefix is kept; a fresh connection
                        // asks for the remainder of the block. After two refreshes the block is
                        // left to finish on its current slow connection.
                        let refreshes = refresh_counts.entry(done.block_index).or_insert(0);
                        *refreshes = refreshes.saturating_add(1);
                        scheduler.refresh_block(
                            done.block_index,
                            crate::model::now_ms().saturating_add(50),
                        );
                    }
                    Err(WorkerError::FallbackSingle { detail }) => {
                        if !scheduler.supports_ranges() {
                            break Err(HttpError::invalid_range(detail));
                        }
                        // Transient range glitches are retried like any other fault first; only a
                        // block that keeps failing its range protocol falls back to one full GET.
                        let attempts = scheduler
                            .segments()
                            .get(done.block_index)
                            .map(|segment| segment.attempts)
                            .unwrap_or(0);
                        if attempts < max_attempts {
                            let delay = retry_delay_ms(attempts, request.retry_base_ms, 5_000);
                            scheduler.defer_retry(
                                done.block_index,
                                false,
                                crate::model::now_ms().saturating_add(delay),
                            );
                            if let Some(network) = networks.get_mut(done.network_index) {
                                network.retries = network.retries.saturating_add(1);
                            }
                        } else if fallback_count < 2 {
                            fallback_count += 1;
                            join_set.abort_all();
                            let _ = tokio::time::timeout(Duration::from_secs(5), async {
                                while join_set.join_next().await.is_some() {}
                            })
                            .await;
                            while progress_rx.try_recv().is_ok() {}
                            active.clear();
                            for network in &mut networks {
                                network.active = 0;
                            }
                            refresh_counts.clear();
                            busy_since.clear();
                            staging.truncate(0).await.map_err(map_storage)?;
                            scheduler.reset_for_single(effective_total);
                            meta.supports_ranges = false;
                            persist_metadata(
                                &staging,
                                &metadata_path,
                                &mut meta,
                                &scheduler,
                                false,
                                true,
                            )
                            .await
                            .map_err(map_storage)?;
                        } else {
                            break Err(HttpError::invalid_range(detail));
                        }
                    }
                }
            }
            Some(event) = progress_rx.recv() => {
                scheduler.record_progress(event.block_index, event.written);
                if let Some(network) = networks.get_mut(event.network_index) {
                    network.note_progress(event.network_bytes);
                }
                if let Some(worker) = active.get_mut(&event.worker_id) {
                    worker.bytes_received = worker.bytes_received.saturating_add(event.network_bytes);
                }
            }
            _ = ticker.tick() => {
                // Adapt concurrency from the last window of outcomes.
                for network in &mut networks {
                    if network.failed {
                        continue;
                    }
                    let active_now = network.active;
                    if network.refused_window > 0 {
                        network.limiter.observe(active_now, active_now, network.refused_window as usize);
                        network.refused_window = 0;
                        network.served_window = 0;
                    } else if network.served_window > 0 && active_now > 0 {
                        network.limiter.observe(active_now, active_now, 0);
                        network.served_window = 0;
                    } else {
                        network.limiter.reset_clean();
                    }
                }
                let now = Instant::now();
                if last_publish.elapsed() >= Duration::from_millis(150) {
                    let elapsed = now.duration_since(last_speed_at).as_secs_f64();
                    let received = scheduler.received();
                    if elapsed >= 0.05 {
                        speed_bytes_per_sec =
                            (received.saturating_sub(last_speed_received) as f64 / elapsed) as u64;
                        last_speed_received = received;
                        last_speed_at = now;
                    }
                    if !active.is_empty() {
                        published_active_once = true;
                    }
                    publish(
                        &networks,
                        "running",
                        Some(&scheduler),
                        effective_total.or(if scheduler.is_complete() { Some(received) } else { None }),
                        resumed,
                        &active,
                        peak_connections,
                        speed_bytes_per_sec,
                        None,
                        None,
                        None,
                        None,
                    );
                    last_publish = now;
                }
                if last_checkpoint.elapsed() >= checkpoint_interval {
                    persist_metadata(
                        &staging,
                        &metadata_path,
                        &mut meta,
                        &scheduler,
                        false,
                        true,
                    )
                    .await
                    .map_err(map_storage)?;
                    last_checkpoint = Instant::now();
                }
            }
        }
    };

    // Stop every worker and wait for handles to be released before syncing/finalizing.
    join_set.abort_all();
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        while join_set.join_next().await.is_some() {}
    })
    .await;
    active.clear();
    for network in &mut networks {
        network.active = 0;
    }
    while let Ok(event) = progress_rx.try_recv() {
        scheduler.record_progress(event.block_index, event.written);
        if scheduler.supports_ranges() {
            scheduler.complete_block(event.block_index);
        }
        if let Some(network) = networks.get_mut(event.network_index) {
            network.bytes = network.bytes.saturating_add(event.network_bytes);
        }
    }

    if let Err(error) = loop_result {
        let cancelled = error.code == "ERR_CANCELLED";
        let paused = error.code == "ERR_PAUSED";
        let _ =
            persist_metadata(&staging, &metadata_path, &mut meta, &scheduler, false, true).await;
        if error.code == "ERR_REMOTE_CHANGED" {
            let _ = remove_metadata(&metadata_path);
        }
        let status = if cancelled {
            "cancelled"
        } else if paused {
            "paused"
        } else {
            "error"
        };
        publish(
            &networks,
            status,
            Some(&scheduler),
            effective_total.or(if scheduler.is_complete() {
                Some(scheduler.received())
            } else {
                None
            }),
            resumed,
            &active,
            peak_connections,
            0,
            Some(error.to_string()),
            Some(error.code.clone()),
            None,
            None,
        );
        return Err(error);
    }

    // Validate the complete file before publishing it.
    if !scheduler.is_complete() {
        let error = HttpError::new(
            "ERR_INVALID_STATE",
            "download loop ended before every segment completed",
        );
        publish(
            &networks,
            "error",
            Some(&scheduler),
            effective_total,
            resumed,
            &active,
            peak_connections,
            0,
            Some(error.to_string()),
            Some(error.code.clone()),
            None,
            None,
        );
        return Err(error);
    }
    let mut received = scheduler.received();
    if !scheduler.supports_ranges() {
        // Single-request downloads are validated by the actual file length.
        let actual = staging.file_len().await.map_err(map_storage)?;
        if let Some(total) = effective_total {
            if actual != total {
                let error = HttpError::new(
                    "ERR_LENGTH_MISMATCH",
                    format!("expected {total} bytes on disk, found {actual}"),
                );
                let _ =
                    persist_metadata(&staging, &metadata_path, &mut meta, &scheduler, false, true)
                        .await;
                publish(
                    &networks,
                    "error",
                    Some(&scheduler),
                    effective_total,
                    resumed,
                    &active,
                    peak_connections,
                    0,
                    Some(error.to_string()),
                    Some(error.code.clone()),
                    None,
                    None,
                );
                return Err(error);
            }
        } else if actual != received {
            let error = HttpError::new(
                "ERR_LENGTH_MISMATCH",
                format!("wrote {received} bytes but staging file has {actual}"),
            );
            publish(
                &networks,
                "error",
                Some(&scheduler),
                Some(received),
                resumed,
                &active,
                peak_connections,
                0,
                Some(error.to_string()),
                Some(error.code.clone()),
                None,
                None,
            );
            return Err(error);
        }
        received = actual;
    } else if let Some(total) = effective_total
        && received != total
    {
        let error = HttpError::new(
            "ERR_LENGTH_MISMATCH",
            format!("expected {total} bytes, received {received}"),
        );
        publish(
            &networks,
            "error",
            Some(&scheduler),
            effective_total,
            resumed,
            &active,
            peak_connections,
            0,
            Some(error.to_string()),
            Some(error.code.clone()),
            None,
            None,
        );
        return Err(error);
    }
    let actual_len = staging.file_len().await.map_err(map_storage)?;
    if scheduler.supports_ranges() {
        if let Some(total) = effective_total
            && actual_len != total
        {
            let error = HttpError::new(
                "ERR_LENGTH_MISMATCH",
                format!("expected {total} bytes on disk, found {actual_len}"),
            );
            publish(
                &networks,
                "error",
                Some(&scheduler),
                effective_total,
                resumed,
                &active,
                peak_connections,
                0,
                Some(error.to_string()),
                Some(error.code.clone()),
                None,
                None,
            );
            return Err(error);
        }
    } else if effective_total.is_none() {
        effective_total = Some(received);
    }
    staging.sync_all().await.map_err(map_storage)?;

    let mut sha256 = None;
    if let Some(expected) = expected_sha.as_deref() {
        let computed = staging.sha256().await.map_err(map_storage)?;
        if !computed.eq_ignore_ascii_case(expected) {
            let error = HttpError::new(
                "ERR_HASH_MISMATCH",
                format!("expected SHA-256 {expected}, got {computed}"),
            );
            let _ = remove_metadata(&metadata_path);
            discard_partial(&staging_path, &metadata_path).map_err(map_storage)?;
            publish(
                &networks,
                "error",
                Some(&scheduler),
                effective_total.or(Some(received)),
                resumed,
                &active,
                peak_connections,
                0,
                Some(error.to_string()),
                Some(error.code.clone()),
                None,
                None,
            );
            return Err(error);
        }
        sha256 = Some(computed);
    }

    // A single open-ended block keeps total_bytes unknown in metadata only when the size was
    // never known. Once the transfer completes, the actual size is recorded when it is known.
    meta.total_bytes = effective_total;
    meta.etag = accepted_versions
        .last()
        .and_then(|version| version.etag.clone());
    meta.last_modified = accepted_versions
        .last()
        .and_then(|version| version.last_modified.clone());
    meta.supports_ranges = scheduler.supports_ranges();
    meta.validation = ValidationMeta {
        expected_sha256: expected_sha.clone(),
        sha256: sha256.clone(),
        verified: expected_sha.is_some(),
    };
    if !scheduler.supports_ranges() && effective_total.is_some() {
        // Mark the open-ended block complete for metadata validation.
        if let Some(segment) = scheduler.segments().first() {
            let _ = segment;
        }
    }
    persist_metadata(&staging, &metadata_path, &mut meta, &scheduler, true, true)
        .await
        .map_err(map_storage)?;

    let mut final_path = None;
    if request.finalize {
        let destination = request
            .destination_path
            .as_deref()
            .ok_or_else(|| HttpError::invalid_request("finalize requires a destination path"))?;
        let published = publish_unique(&staging_path, destination)
            .await
            .map_err(map_storage)?;
        final_path = Some(published.to_string_lossy().into_owned());
        let _ = remove_metadata(&metadata_path);
    }

    let total = effective_total.or(Some(received));
    let segments = scheduler
        .segments()
        .iter()
        .map(|segment| SegmentSnapshot {
            index: segment.index,
            range_start: segment.range_start,
            range_end: segment.range_end,
            bytes_downloaded: segment.bytes_downloaded,
            status: segment.status.as_str().to_string(),
            attempts: segment.attempts,
            interface_id: segment.interface_id.clone(),
        })
        .collect();
    let network_snapshots = networks
        .iter()
        .map(|network| NetworkSnapshot {
            id: network.config.id.clone(),
            interface: network.config.interface.clone(),
            bytes_downloaded: network.bytes,
            retries: network.retries,
            connections: 0,
            status: network.status.clone(),
            error: network.error.clone(),
        })
        .collect();
    let result = DownloadResult {
        operation_id: operation_id.clone(),
        bytes: received,
        total,
        staging_path: staging_path.to_string_lossy().into_owned(),
        final_path: final_path.clone(),
        sha256: sha256.clone(),
        resumed,
        retries: scheduler.metrics().retries,
        peak_connections,
        supports_ranges: scheduler.supports_ranges(),
        segments,
        networks: network_snapshots,
        dns_interface_pinned: dns_pinned,
    };
    publish(
        &networks,
        "completed",
        Some(&scheduler),
        total,
        resumed,
        &active,
        peak_connections,
        0,
        None,
        None,
        final_path,
        sha256,
    );
    Ok(result)
}
