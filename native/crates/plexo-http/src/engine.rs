use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
    time::{Duration, Instant},
};

use plexo_scheduler::{
    plan_download, retry_delay_ms, starting_streams, AdaptiveLimiter, BlockScheduler, BlockStatus,
    Claim, SegmentState, START_STREAMS_PER_NETWORK,
};
use plexo_storage::{
    default_metadata_path, discard_partial, load_metadata, lock_path_for, publish_unique,
    remove_metadata, save_metadata_atomic, BlockMeta, DownloadMeta, StagingFile, StagingLock,
    StorageError, ValidationMeta,
};
use tokio::{
    sync::{mpsc, watch},
    task::JoinSet,
};
use url::Url;

use crate::{
    client::{is_network_fatal_code, HttpClient},
    model::{
        BrowserContext, ConnectionSnapshot, ControlSignal, DownloadRequest, DownloadResult,
        DownloadSnapshot, HeaderPair, HttpError, NetworkConfig, NetworkSnapshot, ProbeRequest,
        ProbeResult, SegmentSnapshot,
    },
    probe::probe,
    range::{
        compare_version, header_value, is_empty_content_range, is_html_content_type,
        normalize_etag, parse_content_length, parse_content_range, parse_unsatisfied_range_total,
        retry_after_ms, validate_browser_context, validate_headers, validate_url, FileVersion,
        VersionCheck,
    },
};

const MAX_NETWORKS: usize = 16;
const MAX_CONNECTIONS: usize = 32;
const MAX_STREAMS_PER_NETWORK: usize = 32;
const MAX_RETRIES_LIMIT: u32 = 100;
const MAX_REDIRECT_LIMIT: usize = 20;
const SAMPLE_BYTES: usize = 64 * 1024;
const MAX_SAMPLES: usize = 3;
const MAX_LINK_REFRESHES: u32 = 5;
const WORKER_CHANNEL_CAPACITY: usize = 256;
const TICK_MS: u64 = 100;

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
    rate: Option<u64>,
    next_slot: tokio::sync::Mutex<Instant>,
}

impl SpeedLimiter {
    fn new(rate: Option<u64>) -> Self {
        Self {
            rate,
            next_slot: tokio::sync::Mutex::new(Instant::now()),
        }
    }

    async fn consume(&self, bytes: u64) {
        let Some(rate) = self.rate.filter(|rate| *rate > 0) else {
            return;
        };
        let now = Instant::now();
        let wait = {
            let mut next = self.next_slot.lock().await;
            let slot = (*next).max(now);
            let duration = Duration::from_secs_f64(bytes as f64 / rate as f64);
            *next = slot + duration;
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
            let mime = value.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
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
    let content_range = content_range_raw
        .as_deref()
        .and_then(parse_content_range);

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
        {
            if args.expected_total.is_some() && args.expected_total != Some(total) {
                return Err(WorkerError::VersionMismatch {
                    detail: format!("resource size changed to {total} bytes"),
                    etag,
                    last_modified,
                    total: Some(total),
                });
            }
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
            if let Some(length) = content_length {
                if length != total {
                    return Err(WorkerError::VersionMismatch {
                        detail: format!("server reports {length} bytes instead of {total}"),
                        etag,
                        last_modified,
                        total: Some(length),
                    });
                }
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
            if let Some(expected_total) = args.expected_total {
                if server_total != expected_total {
                    return Err(WorkerError::VersionMismatch {
                        detail: format!(
                            "resource size changed from {expected_total} to {server_total} bytes"
                        ),
                        etag,
                        last_modified,
                        total: Some(server_total),
                    });
                }
            }
            match args.claim.range_end {
                Some(end) => {
                    if range.end != end {
                        return Err(WorkerError::FallbackSingle {
                            detail: format!(
                                "server returned range 0-{} instead of the requested end {end}",
                                range.end
                            ),
                        });
                    }
                }
                None => {
                    if range.end + 1 != server_total {
                        return Err(WorkerError::FallbackSingle {
                            detail: "server returned a partial open-ended range".into(),
                        });
                    }
                }
            }
            let expected = range.end.saturating_sub(range.start).saturating_add(1);
            if let Some(length) = content_length {
                if length != expected {
                    return Err(WorkerError::FallbackSingle {
                        detail: format!(
                            "Content-Length {length} does not match the {expected}-byte range"
                        ),
                    });
                }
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
            if let (Some(expected), Some(length)) = (args.expected_total, content_length) {
                if expected != length {
                    return Err(WorkerError::VersionMismatch {
                        detail: format!("server reports {length} bytes instead of {expected}"),
                        etag,
                        last_modified,
                        total: Some(length),
                    });
                }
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
        if let Some(expected) = expected_bytes {
            if written.saturating_add(chunk_len) > expected {
                if args.supports_ranges {
                    return Err(WorkerError::FallbackSingle {
                        detail: "server sent more bytes than the requested range".into(),
                    });
                }
                return Err(WorkerError::Retryable {
                    error: HttpError::new(
                        "ERR_LENGTH_MISMATCH",
                        format!(
                            "server sent more than the expected {expected} bytes"
                        ),
                    ),
                    retry_after_ms: None,
                    refused: false,
                });
            }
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
    }
    writer
        .flush()
        .await
        .map_err(|error| WorkerError::Fatal(map_storage(error)))?;
    if let Some(expected) = expected_bytes {
        if written != expected {
            return Err(WorkerError::Retryable {
                error: HttpError::new(
                    "ERR_LENGTH_MISMATCH",
                    format!("expected {expected} bytes, received {written}"),
                ),
                retry_after_ms: None,
                refused: false,
            });
        }
    }
    Ok(())
}

enum SampleResult {
    Same,
    Different,
    Unknown,
}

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
    known_total: Option<u64>,
) -> Result<SampleResult, StorageError> {
    let parsed = Url::parse(url).map_err(|_| {
        StorageError::new(plexo_storage::StorageErrorCode::InvalidState, "current URL is invalid")
    })?;
    let mut samples: Vec<(u64, Vec<u8>)> = Vec::new();
    for segment in scheduler.segments() {
        if segment.bytes_downloaded == 0 {
            continue;
        }
        if samples.len() >= MAX_SAMPLES {
            break;
        }
        let length = (segment.bytes_downloaded as usize).min(SAMPLE_BYTES);
        let local = staging.read_at(segment.range_start, length).await?;
        if local.len() != length {
            return Ok(SampleResult::Unknown);
        }
        samples.push((segment.range_start, local));
    }
    if samples.is_empty() {
        return Ok(SampleResult::Unknown);
    }
    for (offset, local) in samples {
        let end = offset + local.len() as u64 - 1;
        let range = format!("bytes={offset}-{end}");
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
        if let (Some(expected), Some(actual)) = (known_total, response_range.total) {
            if expected != actual {
                return Ok(SampleResult::Different);
            }
        }
        let mut remote = Vec::with_capacity(local.len());
        loop {
            match stream.next_chunk(stall_timeout).await {
                Ok(Some(chunk)) => {
                    remote.extend_from_slice(&chunk);
                    if remote.len() > local.len() {
                        return Ok(SampleResult::Unknown);
                    }
                }
                Ok(None) => break,
                Err(_) => return Ok(SampleResult::Unknown),
            }
        }
        if remote.len() != local.len() {
            return Ok(SampleResult::Unknown);
        }
        if remote != local {
            return Ok(SampleResult::Different);
        }
    }
    Ok(SampleResult::Same)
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
        return Err(HttpError::invalid_request("staging path is missing or too long"));
    }
    if let Some(destination) = &request.destination_path {
        if destination.as_os_str().is_empty()
            || destination.to_string_lossy().len() > 32_768
        {
            return Err(HttpError::invalid_request("destination path is missing or too long"));
        }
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
    if let Some(streams) = request.streams_per_network {
        if streams == 0 || streams > MAX_STREAMS_PER_NETWORK {
            return Err(HttpError::invalid_request(format!(
                "streams per network must be from 1 through {MAX_STREAMS_PER_NETWORK}"
            )));
        }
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
        return Err(HttpError::invalid_request("checkpoint interval is too large"));
    }
    if let Some(expected) = &request.expected_sha256 {
        if expected.len() != 64 || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(HttpError::invalid_request(
                "expected SHA-256 must be 64 hexadecimal characters",
            ));
        }
    }
    if let Some(metadata_path) = &request.metadata_path {
        if metadata_path.as_os_str().is_empty()
            || metadata_path.to_string_lossy().len() > 32_768
        {
            return Err(HttpError::invalid_request("metadata path is invalid"));
        }
    }
    if let Some(operation_id) = &request.operation_id {
        if operation_id.is_empty()
            || operation_id.len() > 128
            || operation_id.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
        {
            return Err(HttpError::invalid_request("operation id is invalid"));
        }
    }
    validate_headers(&request.headers)?;
    if let Some(browser) = &request.browser {
        validate_browser_context(browser)?;
    }
    let networks = if request.networks.is_empty() {
        vec![NetworkConfig::direct(
            "default",
            request.interface.clone(),
        )]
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
            if let Some(local) = &network.local_address {
                if !local.trim().is_empty() {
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
            }
            if let Some(proxy) = &network.proxy {
                if proxy.host.trim().is_empty()
                    || proxy.host.len() > 255
                    || proxy.port == 0
                {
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

fn meta_matches_probe(meta: &DownloadMeta, probe: &ProbeResult, request: &DownloadRequest, effective_url: &Url) -> bool {
    let url_matches = meta.url == effective_url.as_str()
        || meta.url == request.url
        || (meta.requested_url.is_some()
            && meta.requested_url == request.requested_url
            && request.requested_url.is_some());
    if !url_matches {
        return false;
    }
    let probe_total = probe.total_bytes.or(if probe.empty_file { Some(0) } else { None });
    if meta.total_bytes != probe_total {
        return false;
    }
    if meta.supports_ranges != probe.supports_ranges {
        return false;
    }
    if meta.etag.is_some() || probe.etag.is_some() {
        match (&meta.etag, &probe.etag) {
            (Some(left), Some(right)) if normalize_etag(left) == normalize_etag(right) => {}
            (None, None) => {}
            _ => return false,
        }
    }
    if meta.last_modified.is_some() || probe.last_modified.is_some() {
        if meta.last_modified != probe.last_modified {
            return false;
        }
    }
    if let (Some(saved), Some(requested)) = (
        meta.validation.expected_sha256.as_deref(),
        request.expected_sha256.as_deref(),
    ) {
        if !saved.eq_ignore_ascii_case(requested) {
            return false;
        }
    }
    true
}

pub async fn download(
    request: DownloadRequest,
    mut control_rx: watch::Receiver<ControlSignal>,
    progress_tx: watch::Sender<DownloadSnapshot>,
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

    let probe_result: ProbeResult = if let Some(given) = &request.probe {
        validate_url(&given.final_url)?;
        given.clone()
    } else {
        let primary_network = networks_config
            .first()
            .cloned()
            .unwrap_or_else(|| NetworkConfig::direct("default", request.interface.clone()));
        probe(&ProbeRequest {
            url: request.url.clone(),
            browser: browser.clone(),
            headers: headers.clone(),
            network: Some(primary_network),
            connect_timeout_ms: request.connect_timeout_ms,
            stall_timeout_ms: request.stall_timeout_ms,
            max_redirects,
        })
        .await?
    };
    let mut effective_url = validate_url(&probe_result.final_url)?;
    let mut effective_total = probe_result
        .total_bytes
        .or(if probe_result.empty_file { Some(0) } else { None });
    let mut supports_ranges = probe_result.supports_ranges
        && effective_total.is_some_and(|total| total > 0);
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
    for config in networks_config {
        let client = Arc::new(HttpClient::build(
            config.clone(),
            connect_timeout,
            Some(&effective_host),
        )?);
        networks.push(NetworkRuntime {
            config,
            client,
            limiter: AdaptiveLimiter::new(1, 1),
            active: 0,
            bytes: 0,
            retries: 0,
            status: "on".into(),
            error: None,
            failed: false,
            refused_window: 0,
            served_window: 0,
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
                if structurally_valid
                    && meta_matches_probe(&meta, &probe_result, &request, &effective_url)
                {
                    let file_ok = std::fs::metadata(&staging_path)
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
                    if file_ok && length_ok {
                        loaded_meta = Some(meta);
                    } else {
                        let _ = remove_metadata(&metadata_path);
                        let _ = std::fs::remove_file(&staging_path);
                    }
                } else {
                    let _ = remove_metadata(&metadata_path);
                    let _ = std::fs::remove_file(&staging_path);
                }
            }
            Ok(None) => {}
            Err(_) => {
                let _ = remove_metadata(&metadata_path);
                let _ = std::fs::remove_file(&staging_path);
            }
        }
    }

    let expected_sha = request.expected_sha256.clone().or_else(|| {
        loaded_meta
            .as_ref()
            .and_then(|meta| meta.validation.expected_sha256.clone())
    });

    // A completed staging file can be revalidated and returned (or finalized) without network I/O.
    if let Some(meta) = loaded_meta.clone() {
        if meta.complete {
            let mut valid = true;
            let staging = StagingFile::open(&staging_path, meta.total_bytes, false)
                .await
                .map_err(map_storage)?;
            let actual_len = staging.file_len().await.map_err(map_storage)?;
            if let Some(total) = meta.total_bytes {
                if actual_len != total {
                    valid = false;
                }
            }
            let mut sha256 = meta.validation.sha256.clone();
            if valid {
                if let Some(expected) = expected_sha.as_deref() {
                    let computed = staging.sha256().await.map_err(map_storage)?;
                    if computed.eq_ignore_ascii_case(expected) {
                        sha256 = Some(computed);
                    } else {
                        valid = false;
                    }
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
    }

    let plan = plan_download(
        effective_total,
        supports_ranges,
        networks.len().max(1),
        None,
    );
    let mut restored: Vec<SegmentState> = Vec::new();
    if let Some(meta) = &loaded_meta {
        let plan_matches = meta.blocks.len() == plan.blocks.len()
            && meta.blocks.iter().zip(plan.blocks.iter()).all(|(saved, planned)| {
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
                        interface_id: None,
                        not_before_ms: 0,
                    }
                })
                .collect();
        }
    }
    let mut scheduler = BlockScheduler::new(&plan, effective_total, supports_ranges, restored);
    let resumed = scheduler.received() > 0
        || scheduler.segments().iter().any(|segment| segment.is_complete());

    let fresh = loaded_meta.is_none();
    let staging = if fresh {
        let _ = remove_metadata(&metadata_path);
        let staging = StagingFile::open(
            &staging_path,
            if supports_ranges { effective_total } else { None },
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
            if supports_ranges { effective_total } else { None },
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
    let speed_limiter = Arc::new(SpeedLimiter::new(request.speed_limit_bytes_per_sec));
    let current_url = Arc::new(RwLock::new(effective_url.to_string()));
    let refresh_url = request
        .requested_url
        .clone()
        .unwrap_or_else(|| request.url.clone());
    let max_attempts = request.max_retries.saturating_add(1);
    let checkpoint_interval = Duration::from_millis(request.checkpoint_interval_ms.max(100));

    persist_metadata(&staging, &metadata_path, &mut meta, &scheduler, false, false)
        .await
        .map_err(map_storage)?;

    let (progress_tx_worker, mut progress_rx) = mpsc::channel::<WorkerProgress>(WORKER_CHANNEL_CAPACITY);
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
                network.bytes = network.bytes.saturating_add(event.network_bytes);
                network.served_window = network.served_window.saturating_add(1);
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
                    if networks[index].failed
                        || networks[index].active >= networks[index].limiter.limit()
                    {
                        continue;
                    }
                    let Some(claim) =
                        scheduler.claim_next_at(&networks[index].config.id, now)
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
                        network.bytes = network.bytes.saturating_add(event.network_bytes);
                        network.served_window = network.served_window.saturating_add(1);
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
                        if refused {
                            if let Some(network) = networks.get_mut(done.network_index) {
                                network.refused_window = network.refused_window.saturating_add(1);
                            }
                        }
                        let reset = !scheduler.supports_ranges();
                        if reset {
                            if let Err(storage_error) = staging.truncate(0).await {
                                break Err(map_storage(storage_error));
                            }
                        }
                        let attempts = scheduler
                            .segments()
                            .get(done.block_index)
                            .map(|segment| segment.attempts)
                            .unwrap_or(0);
                        if attempts >= max_attempts {
                            break Err(error);
                        }
                        let delay = retry_after_ms
                            .map(|ms| ms.min(120_000))
                            .unwrap_or_else(|| retry_delay_ms(attempts, request.retry_base_ms, 5_000));
                        scheduler.defer_retry(
                            done.block_index,
                            reset,
                            crate::model::now_ms().saturating_add(delay),
                        );
                        if let Some(network) = networks.get_mut(done.network_index) {
                            network.retries = network.retries.saturating_add(1);
                        }
                    }
                    Err(WorkerError::LinkRefused { status }) => {
                        let mut refreshed = false;
                        if refresh_count < MAX_LINK_REFRESHES {
                            if let Some((network_config, network)) = networks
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
                                            match confirm_same_bytes(
                                                &staging,
                                                &scheduler,
                                                &network,
                                                &fresh.final_url,
                                                &initial_url,
                                                browser.as_ref(),
                                                &headers,
                                                max_redirects,
                                                stall_timeout,
                                                effective_total,
                                            )
                                            .await
                                            {
                                                Ok(SampleResult::Same) => true,
                                                Ok(SampleResult::Unknown) => true,
                                                Ok(SampleResult::Different) => false,
                                                Err(_) => false,
                                            }
                                        } else {
                                            true
                                        };
                                        if samples_ok {
                                            if let Ok(new_url) = validate_url(&fresh.final_url) {
                                                effective_url = new_url;
                                                if let Ok(mut guard) = current_url.write() {
                                                    *guard = effective_url.to_string();
                                                }
                                                meta.url = effective_url.to_string();
                                                if let Some(version) = accepted_versions.first_mut() {
                                                    if version.etag.is_none() {
                                                        version.etag = fresh.etag.clone();
                                                    }
                                                    if version.last_modified.is_none() {
                                                        version.last_modified = fresh.last_modified.clone();
                                                    }
                                                }
                                                meta.etag = accepted_versions.first().and_then(|v| v.etag.clone());
                                                meta.last_modified = accepted_versions.first().and_then(|v| v.last_modified.clone());
                                                refresh_count += 1;
                                                refreshed = true;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        let reset = !scheduler.supports_ranges();
                        if reset {
                            if let Err(storage_error) = staging.truncate(0).await {
                                break Err(map_storage(storage_error));
                            }
                        }
                        if refreshed {
                            scheduler.defer_retry(
                                done.block_index,
                                reset,
                                crate::model::now_ms().saturating_add(50),
                            );
                        } else {
                            if let Some(network) = networks.get_mut(done.network_index) {
                                network.refused_window = network.refused_window.saturating_add(1);
                            }
                            let attempts = scheduler
                                .segments()
                                .get(done.block_index)
                                .map(|segment| segment.attempts)
                                .unwrap_or(0);
                            if attempts >= max_attempts {
                                break Err(HttpError::new(
                                    "ERR_HTTP_STATUS",
                                    format!("server returned HTTP {status}"),
                                ));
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
                        // Stop every worker before changing versions or confirming samples.
                        join_set.abort_all();
                        let _ = tokio::time::timeout(Duration::from_secs(5), async {
                            while join_set.join_next().await.is_some() {}
                        })
                        .await;
                        active.clear();
                        for network in &mut networks {
                            network.active = 0;
                        }
                        scheduler.requeue_active(!scheduler.supports_ranges());
                        let size_changed = match (effective_total, total) {
                            (Some(old), Some(new)) => old != new,
                            _ => false,
                        };
                        if size_changed {
                            discard_partial(&staging_path, &metadata_path).map_err(map_storage)?;
                            break Err(HttpError::new(
                                "ERR_REMOTE_CHANGED",
                                format!("remote file changed while downloading: {detail}"),
                            ));
                        }
                        let reset = !scheduler.supports_ranges();
                        if scheduler.received() == 0 {
                            accepted_versions = vec![FileVersion {
                                etag: etag.clone(),
                                last_modified: last_modified.clone(),
                                total_bytes: total.or(effective_total).unwrap_or(0),
                            }];
                            if effective_total.is_none() {
                                effective_total = total;
                            }
                            meta.etag = etag;
                            meta.last_modified = last_modified;
                            scheduler.defer_retry(
                                done.block_index,
                                reset,
                                crate::model::now_ms(),
                            );
                        } else {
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
                                effective_total,
                            )
                            .await;
                            match confirmation {
                                Ok(SampleResult::Same) => {
                                    accepted_versions = vec![FileVersion {
                                        etag: etag.clone(),
                                        last_modified: last_modified.clone(),
                                        total_bytes: total.or(effective_total).unwrap_or(0),
                                    }];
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
                                    break Err(HttpError::new(
                                        "ERR_REMOTE_CHANGED",
                                        format!("remote file changed while downloading: {detail}"),
                                    ));
                                }
                                Ok(SampleResult::Unknown) | Err(_) => {
                                    if reset {
                                        if let Err(storage_error) = staging.truncate(0).await {
                                            break Err(map_storage(storage_error));
                                        }
                                    }
                                    let attempts = scheduler
                                        .segments()
                                        .get(done.block_index)
                                        .map(|segment| segment.attempts)
                                        .unwrap_or(0);
                                    if attempts >= max_attempts {
                                        break Err(HttpError::new(
                                            "ERR_REMOTE_CHANGED",
                                            format!("remote file changed while downloading: {detail}"),
                                        ));
                                    }
                                    let delay = retry_delay_ms(attempts, request.retry_base_ms, 5_000);
                                    scheduler.defer_retry(
                                        done.block_index,
                                        reset,
                                        crate::model::now_ms().saturating_add(delay),
                                    );
                                }
                            }
                        }
                    }
                    Err(WorkerError::FallbackSingle { detail }) => {
                        if !scheduler.supports_ranges() || fallback_count >= 2 {
                            break Err(HttpError::invalid_range(detail));
                        }
                        fallback_count += 1;
                        join_set.abort_all();
                        let _ = tokio::time::timeout(Duration::from_secs(5), async {
                            while join_set.join_next().await.is_some() {}
                        })
                        .await;
                        active.clear();
                        for network in &mut networks {
                            network.active = 0;
                        }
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
                    }
                }
            }
            Some(event) = progress_rx.recv() => {
                scheduler.record_progress(event.block_index, event.written);
                if let Some(network) = networks.get_mut(event.network_index) {
                    network.bytes = network.bytes.saturating_add(event.network_bytes);
                    network.served_window = network.served_window.saturating_add(1);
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
                            ((received.saturating_sub(last_speed_received)) as f64 / elapsed) as u64;
                        last_speed_received = received;
                        last_speed_at = now;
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
        if let Some(network) = networks.get_mut(event.network_index) {
            network.bytes = network.bytes.saturating_add(event.network_bytes);
        }
    }

    if let Err(error) = loop_result {
        let cancelled = error.code == "ERR_CANCELLED";
        let paused = error.code == "ERR_PAUSED";
        let _ = persist_metadata(&staging, &metadata_path, &mut meta, &scheduler, false, true).await;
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
                let _ = persist_metadata(&staging, &metadata_path, &mut meta, &scheduler, false, true).await;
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
    } else if let Some(total) = effective_total {
        if received != total {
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
    }
    let actual_len = staging.file_len().await.map_err(map_storage)?;
    if scheduler.supports_ranges() {
        if let Some(total) = effective_total {
            if actual_len != total {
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
    meta.total_bytes = if scheduler.supports_ranges() {
        effective_total
    } else if effective_total.is_some() {
        effective_total
    } else {
        None
    };
    meta.etag = accepted_versions.first().and_then(|version| version.etag.clone());
    meta.last_modified = accepted_versions.first().and_then(|version| version.last_modified.clone());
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
