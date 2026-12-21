use std::{
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use thiserror::Error;

pub use plexo_network::IpFamily;

pub const ENGINE_BACKEND: &str = "rust";
pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Clone, Debug, Error)]
#[error("{code}: {message}")]
pub struct HttpError {
    pub code: String,
    pub message: String,
}

impl HttpError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn invalid_url(detail: impl Into<String>) -> Self {
        Self::new("ERR_INVALID_URL", detail)
    }

    pub fn invalid_request(detail: impl Into<String>) -> Self {
        Self::new("ERR_INVALID_REQUEST", detail)
    }

    pub fn invalid_range(detail: impl Into<String>) -> Self {
        Self::new("ERR_INVALID_RANGE", detail)
    }

    pub fn cancelled() -> Self {
        Self::new("ERR_CANCELLED", "download was cancelled")
    }

    pub fn paused() -> Self {
        Self::new("ERR_PAUSED", "download was paused")
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum ControlSignal {
    #[default]
    Run,
    Pause,
    Cancel,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeaderPair {
    pub name: String,
    pub value: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub host_only: bool,
    pub path: String,
    pub secure: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserContext {
    pub cookies: Vec<BrowserCookie>,
    pub referer: Option<String>,
    pub user_agent: Option<String>,
    pub name: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProxyKind {
    #[default]
    Http,
    Https,
    Socks4,
    Socks5,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfig {
    #[serde(default)]
    pub kind: ProxyKind,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkConfig {
    pub id: String,
    pub interface: Option<String>,
    pub local_address: Option<String>,
    pub family: Option<IpFamily>,
    pub proxy: Option<ProxyConfig>,
}

impl NetworkConfig {
    pub fn direct(id: impl Into<String>, interface: Option<String>) -> Self {
        Self {
            id: id.into(),
            interface,
            local_address: None,
            family: None,
            proxy: None,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub requested_url: String,
    pub final_url: String,
    pub supports_ranges: bool,
    pub accepts_ranges: bool,
    pub total_bytes: Option<u64>,
    pub suggested_file_name: String,
    pub content_type: Option<String>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub status: u16,
    pub empty_file: bool,
    pub redirects: usize,
    pub dns_interface_pinned: bool,
}

#[derive(Clone, Debug, Default)]
pub struct ProbeRequest {
    pub url: String,
    pub browser: Option<BrowserContext>,
    pub headers: Vec<HeaderPair>,
    pub network: Option<NetworkConfig>,
    pub connect_timeout_ms: u64,
    pub stall_timeout_ms: u64,
    pub max_redirects: usize,
}

impl ProbeRequest {
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            browser: None,
            headers: Vec::new(),
            network: None,
            connect_timeout_ms: 15_000,
            stall_timeout_ms: 30_000,
            max_redirects: 5,
        }
    }
}

#[derive(Clone, Debug)]
pub struct DownloadRequest {
    pub operation_id: Option<String>,
    pub url: String,
    pub requested_url: Option<String>,
    pub staging_path: PathBuf,
    pub destination_path: Option<PathBuf>,
    pub interface: Option<String>,
    pub max_connections: usize,
    pub networks: Vec<NetworkConfig>,
    pub streams_per_network: Option<usize>,
    /// Optional upper bound for planned block size; lets the manager's chunk grid be mirrored.
    pub block_size_bytes: Option<u64>,
    /// Slow-connection refresh thresholds. A worker receiving below the slow threshold after the
    /// warmup + observation window yields its block for another connection.
    pub slow_warmup_ms: u64,
    pub slow_for_ms: u64,
    /// How long a server answering busy (429/503 with Retry-After) is waited out before those
    /// refusals count as ordinary failed attempts against the retry budget.
    pub server_busy_for_ms: u64,
    /// How long a network may stay silent while its connections fail before it is marked
    /// unreachable (keeping a single probing stream instead of failing the whole download).
    pub silent_after_ms: u64,
    pub speed_limit_bytes_per_sec: Option<u64>,
    pub browser: Option<BrowserContext>,
    pub headers: Vec<HeaderPair>,
    pub connect_timeout_ms: u64,
    pub stall_timeout_ms: u64,
    pub max_retries: u32,
    pub retry_base_ms: u64,
    pub max_redirects: usize,
    pub resume: bool,
    /// The caller already compared the existing staging bytes with the new link/source before
    /// asking to resume it (relink). URL/validator changes are then expected and progress is kept.
    pub verified_relink: bool,
    pub expected_sha256: Option<String>,
    pub finalize: bool,
    pub metadata_path: Option<PathBuf>,
    pub checkpoint_interval_ms: u64,
    pub probe: Option<ProbeResult>,
}

impl DownloadRequest {
    pub fn new(url: impl Into<String>, staging_path: PathBuf, max_connections: usize) -> Self {
        Self {
            operation_id: None,
            url: url.into(),
            requested_url: None,
            staging_path,
            destination_path: None,
            interface: None,
            max_connections,
            networks: Vec::new(),
            streams_per_network: None,
            block_size_bytes: None,
            slow_warmup_ms: 5_000,
            slow_for_ms: 10_000,
            server_busy_for_ms: 5 * 60_000,
            silent_after_ms: 5_000,
            speed_limit_bytes_per_sec: None,
            browser: None,
            headers: Vec::new(),
            connect_timeout_ms: 15_000,
            stall_timeout_ms: 30_000,
            max_retries: 5,
            retry_base_ms: 250,
            max_redirects: 10,
            resume: true,
            verified_relink: false,
            expected_sha256: None,
            finalize: false,
            metadata_path: None,
            checkpoint_interval_ms: 1_000,
            probe: None,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentSnapshot {
    pub index: usize,
    pub range_start: u64,
    pub range_end: Option<u64>,
    pub bytes_downloaded: u64,
    pub status: String,
    pub attempts: u32,
    pub interface_id: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSnapshot {
    pub worker_id: usize,
    pub network_id: String,
    pub block_index: Option<usize>,
    pub range_start: Option<u64>,
    pub range_end: Option<u64>,
    pub bytes_received: u64,
    pub status: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSnapshot {
    pub id: String,
    pub interface: Option<String>,
    pub bytes_downloaded: u64,
    pub retries: u64,
    pub connections: usize,
    pub status: String,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadSnapshot {
    pub operation_id: String,
    pub backend: String,
    pub status: String,
    pub received: u64,
    pub total: Option<u64>,
    pub supports_ranges: bool,
    pub resumed: bool,
    pub block_size_bytes: u64,
    pub total_blocks: usize,
    pub active_connections: usize,
    pub peak_connections: usize,
    pub retries: u64,
    pub speed_bytes_per_sec: u64,
    pub segments: Vec<SegmentSnapshot>,
    pub connections: Vec<ConnectionSnapshot>,
    pub networks: Vec<NetworkSnapshot>,
    pub error: Option<String>,
    pub error_code: Option<String>,
    pub staging_path: Option<String>,
    pub final_path: Option<String>,
    pub sha256: Option<String>,
    pub dns_interface_pinned: bool,
}

/// Backwards-compatible lightweight progress view.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct DownloadProgress {
    pub received: u64,
    pub total: Option<u64>,
    pub active_connections: usize,
    pub retries: u64,
}

impl From<&DownloadSnapshot> for DownloadProgress {
    fn from(snapshot: &DownloadSnapshot) -> Self {
        Self {
            received: snapshot.received,
            total: snapshot.total,
            active_connections: snapshot.active_connections,
            retries: snapshot.retries,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadResult {
    pub operation_id: String,
    pub bytes: u64,
    pub total: Option<u64>,
    pub staging_path: String,
    pub final_path: Option<String>,
    pub sha256: Option<String>,
    pub resumed: bool,
    pub retries: u64,
    pub peak_connections: usize,
    pub supports_ranges: bool,
    pub segments: Vec<SegmentSnapshot>,
    pub networks: Vec<NetworkSnapshot>,
    pub dns_interface_pinned: bool,
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}
