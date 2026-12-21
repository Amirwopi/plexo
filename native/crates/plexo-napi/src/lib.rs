use std::{path::PathBuf, sync::OnceLock};

use napi::{Error, Result, Status};
use napi_derive::napi;
use plexo_core::{CoreError, EngineInfo, OperationState, PlexoEngine};
use plexo_http::{
    BrowserContext, BrowserCookie, ConnectionSnapshot, DownloadRequest, DownloadSnapshot, IpFamily,
    NetworkConfig, NetworkSnapshot, ProbeResult, ProxyConfig, ProxyKind, SegmentSnapshot,
};

static ENGINE: OnceLock<PlexoEngine> = OnceLock::new();

fn engine() -> &'static PlexoEngine {
    ENGINE.get_or_init(PlexoEngine::default)
}

fn napi_error(error: CoreError) -> Error {
    Error::new(Status::GenericFailure, error.to_string())
}

fn invalid(message: impl Into<String>) -> Error {
    Error::new(Status::InvalidArg, message.into())
}

#[napi(object)]
pub struct NativeOperationState {
    pub operation_id: String,
    pub status: String,
    pub completed: f64,
    pub total: f64,
    pub error: Option<String>,
}

impl From<OperationState> for NativeOperationState {
    fn from(state: OperationState) -> Self {
        Self {
            operation_id: state.operation_id,
            status: state.status,
            completed: state.completed as f64,
            total: state.total as f64,
            error: state.error,
        }
    }
}

#[napi(object)]
pub struct NativeEngineInfo {
    pub backend: String,
    pub version: String,
    pub dns_interface_pinning_supported: bool,
    pub platforms: Vec<String>,
}

impl From<EngineInfo> for NativeEngineInfo {
    fn from(info: EngineInfo) -> Self {
        Self {
            backend: info.backend,
            version: info.version,
            dns_interface_pinning_supported: info.dns_interface_pinning_supported,
            platforms: info.platforms,
        }
    }
}

#[napi(object)]
pub struct NativeHeaderPair {
    pub name: String,
    pub value: String,
}

#[napi(object)]
pub struct NativeBrowserCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub host_only: Option<bool>,
    pub path: Option<String>,
    pub secure: Option<bool>,
}

#[napi(object)]
pub struct NativeBrowserContext {
    pub cookies: Option<Vec<NativeBrowserCookie>>,
    pub referer: Option<String>,
    pub user_agent: Option<String>,
    pub name: Option<String>,
}

#[napi(object)]
pub struct NativeProxyConfig {
    pub kind: Option<String>,
    pub host: String,
    pub port: u32,
    pub username: Option<String>,
    pub password: Option<String>,
}

#[napi(object)]
pub struct NativeNetworkConfig {
    pub id: String,
    pub interface: Option<String>,
    pub local_address: Option<String>,
    pub family: Option<u32>,
    pub proxy: Option<NativeProxyConfig>,
}

/// Manager-verified probe result. Supplying it lets the native engine start without a second
/// network probe (important for single-use/presigned links and consistent validators/totals).
#[napi(object)]
pub struct NativeProbeResult {
    pub final_url: String,
    pub supports_ranges: bool,
    pub total_bytes: Option<f64>,
    pub suggested_file_name: Option<String>,
    pub content_type: Option<String>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub status: Option<u32>,
}

#[napi(object)]
pub struct NativeDownloadRequest {
    pub url: String,
    pub requested_url: Option<String>,
    pub staging_path: String,
    pub destination_path: Option<String>,
    pub interface: Option<String>,
    pub max_connections: Option<u32>,
    pub networks: Option<Vec<NativeNetworkConfig>>,
    pub streams_per_network: Option<u32>,
    pub block_size_bytes: Option<f64>,
    pub slow_warmup_ms: Option<u32>,
    pub slow_for_ms: Option<u32>,
    pub server_busy_for_ms: Option<u32>,
    pub silent_after_ms: Option<u32>,
    pub speed_limit_bytes_per_sec: Option<f64>,
    pub browser: Option<NativeBrowserContext>,
    pub headers: Option<Vec<NativeHeaderPair>>,
    pub connect_timeout_ms: Option<u32>,
    pub stall_timeout_ms: Option<u32>,
    pub max_retries: Option<u32>,
    pub retry_base_ms: Option<u32>,
    pub max_redirects: Option<u32>,
    pub resume: Option<bool>,
    pub verified_relink: Option<bool>,
    pub expected_sha256: Option<String>,
    pub finalize: Option<bool>,
    pub metadata_path: Option<String>,
    pub checkpoint_interval_ms: Option<u32>,
    pub probe: Option<NativeProbeResult>,
}

#[napi(object)]
pub struct NativeSegmentState {
    pub index: u32,
    pub range_start: f64,
    pub range_end: Option<f64>,
    pub bytes_downloaded: f64,
    pub status: String,
    pub attempts: u32,
    pub interface_id: Option<String>,
}

impl From<SegmentSnapshot> for NativeSegmentState {
    fn from(segment: SegmentSnapshot) -> Self {
        Self {
            index: segment.index as u32,
            range_start: segment.range_start as f64,
            range_end: segment.range_end.map(|value| value as f64),
            bytes_downloaded: segment.bytes_downloaded as f64,
            status: segment.status,
            attempts: segment.attempts,
            interface_id: segment.interface_id,
        }
    }
}

#[napi(object)]
pub struct NativeConnectionState {
    pub worker_id: u32,
    pub network_id: String,
    pub block_index: Option<u32>,
    pub range_start: Option<f64>,
    pub range_end: Option<f64>,
    pub bytes_received: f64,
    pub status: String,
}

impl From<ConnectionSnapshot> for NativeConnectionState {
    fn from(connection: ConnectionSnapshot) -> Self {
        Self {
            worker_id: connection.worker_id as u32,
            network_id: connection.network_id,
            block_index: connection.block_index.map(|value| value as u32),
            range_start: connection.range_start.map(|value| value as f64),
            range_end: connection.range_end.map(|value| value as f64),
            bytes_received: connection.bytes_received as f64,
            status: connection.status,
        }
    }
}

#[napi(object)]
pub struct NativeNetworkState {
    pub id: String,
    pub interface: Option<String>,
    pub bytes_downloaded: f64,
    pub retries: f64,
    pub connections: u32,
    pub status: String,
    pub error: Option<String>,
}

impl From<NetworkSnapshot> for NativeNetworkState {
    fn from(network: NetworkSnapshot) -> Self {
        Self {
            id: network.id,
            interface: network.interface,
            bytes_downloaded: network.bytes_downloaded as f64,
            retries: network.retries as f64,
            connections: network.connections as u32,
            status: network.status,
            error: network.error,
        }
    }
}

#[napi(object)]
pub struct NativeDownloadSnapshot {
    pub operation_id: String,
    pub backend: String,
    pub status: String,
    pub received: f64,
    pub total: Option<f64>,
    pub supports_ranges: bool,
    pub resumed: bool,
    pub block_size_bytes: f64,
    pub total_blocks: u32,
    pub active_connections: u32,
    pub peak_connections: u32,
    pub retries: f64,
    pub speed_bytes_per_sec: f64,
    pub segments: Vec<NativeSegmentState>,
    pub connections: Vec<NativeConnectionState>,
    pub networks: Vec<NativeNetworkState>,
    pub error: Option<String>,
    pub error_code: Option<String>,
    pub staging_path: Option<String>,
    pub final_path: Option<String>,
    pub sha256: Option<String>,
    pub dns_interface_pinned: bool,
}

impl From<DownloadSnapshot> for NativeDownloadSnapshot {
    fn from(snapshot: DownloadSnapshot) -> Self {
        Self {
            operation_id: snapshot.operation_id,
            backend: snapshot.backend,
            status: snapshot.status,
            received: snapshot.received as f64,
            total: snapshot.total.map(|value| value as f64),
            supports_ranges: snapshot.supports_ranges,
            resumed: snapshot.resumed,
            block_size_bytes: snapshot.block_size_bytes as f64,
            total_blocks: snapshot.total_blocks as u32,
            active_connections: snapshot.active_connections as u32,
            peak_connections: snapshot.peak_connections as u32,
            retries: snapshot.retries as f64,
            speed_bytes_per_sec: snapshot.speed_bytes_per_sec as f64,
            segments: snapshot.segments.into_iter().map(Into::into).collect(),
            connections: snapshot.connections.into_iter().map(Into::into).collect(),
            networks: snapshot.networks.into_iter().map(Into::into).collect(),
            error: snapshot.error,
            error_code: snapshot.error_code,
            staging_path: snapshot.staging_path,
            final_path: snapshot.final_path,
            sha256: snapshot.sha256,
            dns_interface_pinned: snapshot.dns_interface_pinned,
        }
    }
}

#[napi]
pub async fn initialize() -> Result<()> {
    engine().initialize().await;
    Ok(())
}

#[napi]
pub fn engine_info() -> NativeEngineInfo {
    engine().info().into()
}

/// Lifecycle smoke operation only; performs no network or file I/O.
#[napi]
pub async fn start_native_probe(duration_ms: u32, update_interval_ms: u32) -> Result<String> {
    engine()
        .start_probe(u64::from(duration_ms), u64::from(update_interval_ms))
        .await
        .map_err(napi_error)
}

#[napi]
pub async fn get_native_probe_state(operation_id: String) -> Result<NativeOperationState> {
    engine()
        .get_state(&operation_id)
        .await
        .map(Into::into)
        .map_err(napi_error)
}

#[napi]
pub async fn cancel_native_probe(operation_id: String) -> Result<()> {
    engine().cancel(&operation_id).await.map_err(napi_error)
}

fn parse_proxy_kind(kind: Option<&str>) -> Result<ProxyKind> {
    match kind.unwrap_or("http").to_ascii_lowercase().as_str() {
        "http" => Ok(ProxyKind::Http),
        "https" => Ok(ProxyKind::Https),
        "socks4" => Ok(ProxyKind::Socks4),
        "socks5" => Ok(ProxyKind::Socks5),
        other => Err(invalid(format!("unsupported proxy type {other}"))),
    }
}

fn map_network(network: NativeNetworkConfig) -> Result<NetworkConfig> {
    if network.id.trim().is_empty() || network.id.len() > 128 {
        return Err(invalid("network id is missing or too long"));
    }
    let family = match network.family {
        None => None,
        Some(4) => Some(IpFamily::V4),
        Some(6) => Some(IpFamily::V6),
        Some(other) => return Err(invalid(format!("invalid IP family {other}"))),
    };
    let proxy = match network.proxy {
        None => None,
        Some(proxy) => {
            if proxy.host.trim().is_empty() || proxy.host.len() > 255 {
                return Err(invalid("proxy host is missing or too long"));
            }
            if proxy.port == 0 || proxy.port > 65_535 {
                return Err(invalid("proxy port must be between 1 and 65535"));
            }
            Some(ProxyConfig {
                kind: parse_proxy_kind(proxy.kind.as_deref())?,
                host: proxy.host,
                port: proxy.port as u16,
                username: proxy.username,
                password: proxy.password,
            })
        }
    };
    Ok(NetworkConfig {
        id: network.id,
        interface: network.interface,
        local_address: network.local_address,
        family,
        proxy,
    })
}

fn map_browser(browser: NativeBrowserContext) -> BrowserContext {
    BrowserContext {
        cookies: browser
            .cookies
            .unwrap_or_default()
            .into_iter()
            .map(|cookie| BrowserCookie {
                name: cookie.name,
                value: cookie.value,
                domain: cookie.domain,
                host_only: cookie.host_only.unwrap_or(true),
                path: cookie.path.unwrap_or_else(|| "/".into()),
                secure: cookie.secure.unwrap_or(false),
            })
            .collect(),
        referer: browser.referer,
        user_agent: browser.user_agent,
        name: browser.name,
    }
}

fn map_download_request(request: NativeDownloadRequest) -> Result<DownloadRequest> {
    if request.url.is_empty() {
        return Err(invalid("URL is required"));
    }
    if request.staging_path.is_empty() {
        return Err(invalid("staging path is required"));
    }
    let max_connections = request.max_connections.unwrap_or(1) as usize;
    let mut download = DownloadRequest::new(
        request.url,
        PathBuf::from(request.staging_path),
        max_connections,
    );
    download.requested_url = request.requested_url;
    download.destination_path = request.destination_path.map(PathBuf::from);
    download.interface = request.interface;
    if let Some(networks) = request.networks {
        download.networks = networks
            .into_iter()
            .map(map_network)
            .collect::<Result<Vec<_>>>()?;
    }
    download.streams_per_network = request.streams_per_network.map(|value| value as usize);
    if let Some(block_size) = request.block_size_bytes {
        if !block_size.is_finite() || block_size < 1.0 || block_size > 1_073_741_824.0 {
            return Err(invalid("block size must be between 1 byte and 1 GiB"));
        }
        download.block_size_bytes = Some(block_size.round() as u64);
    }
    if let Some(value) = request.slow_warmup_ms {
        download.slow_warmup_ms = u64::from(value);
    }
    if let Some(value) = request.slow_for_ms {
        download.slow_for_ms = u64::from(value);
    }
    if let Some(value) = request.server_busy_for_ms {
        download.server_busy_for_ms = u64::from(value);
    }
    if let Some(value) = request.silent_after_ms {
        download.silent_after_ms = u64::from(value);
    }
    if let Some(limit) = request.speed_limit_bytes_per_sec {
        if !limit.is_finite() || limit < 1.0 || limit > 1.0e15 {
            return Err(invalid("speed limit must be a positive finite number"));
        }
        download.speed_limit_bytes_per_sec = Some(limit as u64);
    }
    download.browser = request.browser.map(map_browser);
    if let Some(headers) = request.headers {
        download.headers = headers
            .into_iter()
            .map(|header| plexo_http::HeaderPair {
                name: header.name,
                value: header.value,
            })
            .collect();
    }
    if let Some(value) = request.connect_timeout_ms {
        download.connect_timeout_ms = u64::from(value);
    }
    if let Some(value) = request.stall_timeout_ms {
        download.stall_timeout_ms = u64::from(value);
    }
    if let Some(value) = request.max_retries {
        download.max_retries = value;
    }
    if let Some(value) = request.retry_base_ms {
        download.retry_base_ms = u64::from(value);
    }
    if let Some(value) = request.max_redirects {
        download.max_redirects = value as usize;
    }
    if let Some(value) = request.resume {
        download.resume = value;
    }
    if let Some(value) = request.verified_relink {
        download.verified_relink = value;
    }
    download.expected_sha256 = request.expected_sha256;
    if let Some(value) = request.finalize {
        download.finalize = value;
    }
    download.metadata_path = request.metadata_path.map(PathBuf::from);
    if let Some(value) = request.checkpoint_interval_ms {
        download.checkpoint_interval_ms = u64::from(value);
    }
    if let Some(probe) = request.probe {
        if probe.final_url.is_empty() || probe.final_url.len() > 16_384 {
            return Err(invalid("probe final URL is missing or too long"));
        }
        let total_bytes = match probe.total_bytes {
            None => None,
            Some(value) => {
                if !value.is_finite() || value < 0.0 || value > 9_007_199_254_740_991.0 {
                    return Err(invalid("probe total bytes must be a non-negative integer"));
                }
                Some(value.round() as u64)
            }
        };
        let requested_url = download
            .requested_url
            .clone()
            .unwrap_or_else(|| probe.final_url.clone());
        download.probe = Some(ProbeResult {
            requested_url,
            final_url: probe.final_url,
            supports_ranges: probe.supports_ranges,
            accepts_ranges: probe.supports_ranges,
            total_bytes,
            suggested_file_name: probe
                .suggested_file_name
                .filter(|name| !name.is_empty() && name.len() <= 1024)
                .unwrap_or_else(|| "download".into()),
            content_type: probe.content_type,
            etag: probe.etag,
            last_modified: probe.last_modified,
            status: probe
                .status
                .map(|status| status.min(u32::from(u16::MAX)) as u16)
                .unwrap_or(if probe.supports_ranges { 206 } else { 200 }),
            empty_file: total_bytes == Some(0),
            redirects: 0,
            dns_interface_pinned: false,
        });
    }
    Ok(download)
}

#[napi]
pub async fn start_http_download(request: NativeDownloadRequest) -> Result<String> {
    let request = map_download_request(request)?;
    engine()
        .start_http_download(request)
        .await
        .map_err(napi_error)
}

#[napi]
pub async fn get_http_download_state(operation_id: String) -> Result<NativeOperationState> {
    engine()
        .get_state(&operation_id)
        .await
        .map(Into::into)
        .map_err(napi_error)
}

#[napi]
pub async fn get_http_download_snapshot(operation_id: String) -> Result<NativeDownloadSnapshot> {
    engine()
        .snapshot(&operation_id)
        .await
        .map(Into::into)
        .map_err(napi_error)
}

#[napi]
pub async fn pause_http_download(operation_id: String) -> Result<()> {
    engine().pause(&operation_id).await.map_err(napi_error)
}

#[napi]
pub async fn resume_http_download(operation_id: String) -> Result<String> {
    engine().resume(&operation_id).await.map_err(napi_error)
}

#[napi]
pub async fn cancel_http_download(operation_id: String) -> Result<()> {
    engine().cancel(&operation_id).await.map_err(napi_error)
}

#[napi]
pub async fn update_http_download_speed_limit(
    operation_id: String,
    speed_limit_bytes_per_sec: Option<f64>,
) -> Result<()> {
    let limit = match speed_limit_bytes_per_sec {
        None => None,
        Some(value) => {
            if !value.is_finite() || value < 1.0 || value > 1.0e15 {
                return Err(invalid("speed limit must be a positive finite number"));
            }
            Some(value.round() as u64)
        }
    };
    engine()
        .update_http_download_speed_limit(&operation_id, limit)
        .await
        .map_err(napi_error)
}

#[napi]
pub async fn shutdown() -> Result<()> {
    engine().shutdown().await;
    Ok(())
}
