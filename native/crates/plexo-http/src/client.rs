use std::{
    collections::HashMap,
    error::Error as StdError,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, OnceLock},
    task::{Context, Poll},
    time::Duration,
};

use base64::Engine;
use bytes::Bytes;
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request, Response, Uri};
use http_body_util::{BodyExt, Full};
use hyper::{
    body::Incoming,
    client::conn::http1::{self, SendRequest},
};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::{client::legacy::connect::Connection, rt::TokioIo};
use plexo_network::{
    ConnectOptions, IpFamily, NetworkError, NetworkErrorCode, connect_bound, resolve_host,
};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use thiserror::Error;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf},
    net::TcpStream,
};
use tokio_rustls::TlsConnector;
use tower_service::Service;
use url::Url;

use crate::{
    model::{BrowserContext, HeaderPair, HttpError, NetworkConfig, ProxyConfig, ProxyKind},
    range::{
        basic_authorization, cookie_header, header_value, is_html_content_type, origin_of,
        validate_url,
    },
};

pub const USER_AGENT: &str = "Plexo/1.0";

#[derive(Debug, Error)]
#[error("{code}: {detail}")]
pub struct ConnectFailure {
    pub code: &'static str,
    pub detail: String,
}

impl ConnectFailure {
    fn network(error: NetworkError) -> Self {
        Self {
            code: error.code.as_str(),
            detail: error.detail,
        }
    }

    fn proxy(detail: impl Into<String>) -> Self {
        Self {
            code: NetworkErrorCode::ProxyRouteFailed.as_str(),
            detail: detail.into(),
        }
    }

    fn proxy_auth(detail: impl Into<String>) -> Self {
        Self {
            code: "ERR_PROXY_AUTH_REQUIRED",
            detail: detail.into(),
        }
    }
}

pub trait IoStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> IoStream for T {}

pub struct BoundStream {
    inner: Box<dyn IoStream>,
}

impl BoundStream {
    fn new(stream: impl IoStream + 'static) -> Self {
        Self {
            inner: Box::new(stream),
        }
    }
}

impl AsyncRead for BoundStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut *self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for BoundStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut *self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut *self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut *self.inner).poll_shutdown(cx)
    }
}

impl Connection for BoundStream {
    fn connected(&self) -> ConnectionInfo {
        ConnectionInfo::new()
    }
}

// hyper-util's `Connected` type; aliasing keeps the impl readable.
type ConnectionInfo = hyper_util::client::legacy::connect::Connected;

#[derive(Clone)]
pub struct BoundConnector {
    options: ConnectOptions,
    proxy: Option<ProxyConfig>,
}

impl BoundConnector {
    fn new(network: &NetworkConfig, timeout: Duration) -> Result<Self, HttpError> {
        let local_address = match network.local_address.as_deref() {
            Some(raw) if !raw.trim().is_empty() => Some(
                raw.trim()
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .parse::<std::net::IpAddr>()
                    .map_err(|_| {
                        HttpError::invalid_request(format!(
                            "network {} has an invalid local address",
                            network.id
                        ))
                    })?,
            ),
            _ => None,
        };
        if let Some(interface) = network.interface.as_deref() {
            plexo_network::validate_interface_name(interface)
                .map_err(|error| HttpError::new(error.code.as_str(), error.detail))?;
        }
        if let Some(local) = local_address
            && let Some(family) = network.family
            && IpFamily::of(&local) != family
        {
            return Err(HttpError::new(
                NetworkErrorCode::NoCompatibleRoute.as_str(),
                "selected source address does not match the selected address family",
            ));
        }
        if let Some(proxy) = &network.proxy {
            validate_proxy(proxy)?;
        }
        Ok(Self {
            options: ConnectOptions {
                interface: network.interface.clone(),
                local_address,
                family: network.family,
                timeout,
            },
            proxy: network.proxy.clone(),
        })
    }

    async fn connect(&self, uri: Uri) -> Result<BoundStream, ConnectFailure> {
        let scheme = uri.scheme_str().unwrap_or("http");
        if scheme != "http" && scheme != "https" {
            return Err(ConnectFailure {
                code: "ERR_UNSUPPORTED_SCHEME",
                detail: format!("unsupported URL scheme {scheme}"),
            });
        }
        let host = uri
            .host()
            .ok_or_else(|| ConnectFailure {
                code: "ERR_INVALID_URL",
                detail: "request URI has no host".into(),
            })?
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_string();
        let port = uri
            .port_u16()
            .unwrap_or(if scheme == "https" { 443 } else { 80 });
        if port == 0 {
            return Err(ConnectFailure {
                code: "ERR_INVALID_URL",
                detail: "request URL port must be between 1 and 65535".into(),
            });
        }
        if let Some(proxy) = &self.proxy {
            let tcp = self.connect_tcp_proxy(&proxy.host, proxy.port).await?;
            match proxy.kind {
                ProxyKind::Http => {
                    let mut stream = tcp;
                    http_connect(&mut stream, &host, port, proxy, self.options.timeout).await?;
                    Ok(BoundStream::new(stream))
                }
                ProxyKind::Https => {
                    let tls = tls_connect_to_proxy(tcp, &proxy.host, self.options.timeout).await?;
                    let mut stream = tls;
                    http_connect(&mut stream, &host, port, proxy, self.options.timeout).await?;
                    Ok(BoundStream::new(stream))
                }
                ProxyKind::Socks4 => {
                    let mut stream = tcp;
                    socks4_connect(&mut stream, &host, port, proxy, self.options.timeout).await?;
                    Ok(BoundStream::new(stream))
                }
                ProxyKind::Socks5 => {
                    let mut stream = tcp;
                    socks5_connect(&mut stream, &host, port, proxy, self.options.timeout).await?;
                    Ok(BoundStream::new(stream))
                }
            }
        } else {
            let tcp = self.connect_tcp(&host, port).await?;
            Ok(BoundStream::new(tcp))
        }
    }

    async fn connect_tcp_proxy(&self, host: &str, port: u16) -> Result<TcpStream, ConnectFailure> {
        let bare = host.trim_start_matches('[').trim_end_matches(']');
        let proxy_is_loopback = bare.eq_ignore_ascii_case("localhost")
            || bare
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback());
        let family = if proxy_is_loopback {
            // Keep family filter only when a loopback source address (e.g. e2e virtual adapter)
            // is also loopback; a LAN source address's family must not block a 127.0.0.1/::1 proxy.
            self.options
                .local_address
                .filter(|local| local.is_loopback())
                .map(|local| IpFamily::of(&local))
        } else {
            self.options.family
        };
        self.connect_tcp_with_family(host, port, family).await
    }

    async fn connect_tcp(&self, host: &str, port: u16) -> Result<TcpStream, ConnectFailure> {
        self.connect_tcp_with_family(host, port, self.options.family)
            .await
    }

    async fn connect_tcp_with_family(
        &self,
        host: &str,
        port: u16,
        family: Option<IpFamily>,
    ) -> Result<TcpStream, ConnectFailure> {
        let addresses = resolve_host(host, port, family, self.options.timeout)
            .await
            .map_err(ConnectFailure::network)?;
        let mut last_error: Option<NetworkError> = None;
        for address in addresses {
            match connect_bound(address, &self.options).await {
                Ok(stream) => return Ok(stream),
                Err(error) => {
                    let fatal = matches!(
                        error.code,
                        NetworkErrorCode::BindingUnavailable
                            | NetworkErrorCode::InterfaceGone
                            | NetworkErrorCode::InvalidInterface
                            | NetworkErrorCode::NoCompatibleRoute
                    );
                    if fatal {
                        return Err(ConnectFailure::network(error));
                    }
                    last_error = Some(error);
                }
            }
        }
        Err(ConnectFailure::network(last_error.unwrap_or_else(|| {
            NetworkError::new(
                NetworkErrorCode::ConnectFailed,
                format!("could not connect to {host}:{port}"),
            )
        })))
    }
}

impl Service<Uri> for BoundConnector {
    type Response = TokioIo<BoundStream>;
    type Error = Box<dyn StdError + Send + Sync>;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, uri: Uri) -> Self::Future {
        let connector = self.clone();
        Box::pin(async move {
            connector
                .connect(uri)
                .await
                .map(TokioIo::new)
                .map_err(|error| Box::new(error) as Box<dyn StdError + Send + Sync>)
        })
    }
}

fn validate_proxy(proxy: &ProxyConfig) -> Result<(), HttpError> {
    if proxy.host.trim().is_empty()
        || proxy.host.len() > 255
        || proxy.host.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return Err(HttpError::invalid_request("proxy host is invalid"));
    }
    if proxy.port == 0 {
        return Err(HttpError::invalid_request(
            "proxy port must be between 1 and 65535",
        ));
    }
    for value in [&proxy.username, &proxy.password].into_iter().flatten() {
        if value.len() > 1024 || value.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(HttpError::invalid_request("proxy credentials are invalid"));
        }
    }
    match proxy.kind {
        ProxyKind::Socks4 => {
            if proxy
                .username
                .as_deref()
                .is_some_and(|value| value.len() > 255)
            {
                return Err(HttpError::invalid_request(
                    "SOCKS4 user name must not exceed 255 bytes",
                ));
            }
        }
        ProxyKind::Socks5 => {
            if [&proxy.username, &proxy.password]
                .into_iter()
                .flatten()
                .any(|value| value.len() > 255)
            {
                return Err(HttpError::invalid_request(
                    "SOCKS5 credentials must not exceed 255 bytes",
                ));
            }
        }
        ProxyKind::Http | ProxyKind::Https => {}
    }
    Ok(())
}

fn proxy_authorization(proxy: &ProxyConfig) -> Option<String> {
    if proxy.username.is_none() && proxy.password.is_none() {
        return None;
    }
    let username = proxy.username.as_deref().unwrap_or("");
    let password = proxy.password.as_deref().unwrap_or("");
    let token = base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
    Some(format!("Basic {token}"))
}

async fn http_connect<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    host: &str,
    port: u16,
    proxy: &ProxyConfig,
    timeout: Duration,
) -> Result<(), ConnectFailure> {
    let authority = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    let mut request = format!(
        "CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\nProxy-Connection: keep-alive\r\nUser-Agent: {USER_AGENT}\r\n"
    );
    if let Some(auth) = proxy_authorization(proxy) {
        request.push_str(&format!("Proxy-Authorization: {auth}\r\n"));
    }
    request.push_str("\r\n");
    tokio::time::timeout(timeout, async {
        stream
            .write_all(request.as_bytes())
            .await
            .map_err(|error| {
                ConnectFailure::proxy(format!("proxy CONNECT write failed: {error}"))
            })?;
        stream.flush().await.map_err(|error| {
            ConnectFailure::proxy(format!("proxy CONNECT flush failed: {error}"))
        })?;
        let mut response = Vec::with_capacity(256);
        while response.len() < 16_384 {
            let mut byte = [0u8; 1];
            let read = stream.read(&mut byte).await.map_err(|error| {
                ConnectFailure::proxy(format!("proxy CONNECT read failed: {error}"))
            })?;
            if read == 0 {
                return Err(ConnectFailure::proxy(
                    "proxy closed the connection during CONNECT",
                ));
            }
            response.push(byte[0]);
            if response.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        if !response.ends_with(b"\r\n\r\n") {
            return Err(ConnectFailure::proxy(
                "proxy CONNECT response headers were too large",
            ));
        }
        let text = String::from_utf8_lossy(&response);
        let status_line = text.lines().next().unwrap_or("");
        let mut parts = status_line.split_whitespace();
        let version = parts.next().unwrap_or("");
        if !version.eq_ignore_ascii_case("HTTP/1.0") && !version.eq_ignore_ascii_case("HTTP/1.1") {
            return Err(ConnectFailure::proxy(
                "proxy returned a malformed CONNECT status",
            ));
        }
        let status_raw = parts.next().unwrap_or("");
        if status_raw.len() != 3 || !status_raw.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(ConnectFailure::proxy(
                "proxy returned a malformed CONNECT status",
            ));
        }
        let status: u16 = status_raw
            .parse()
            .map_err(|_| ConnectFailure::proxy("proxy returned a malformed CONNECT status"))?;
        match status {
            200..=299 => Ok(()),
            407 => Err(ConnectFailure::proxy_auth(
                "proxy authentication is required (HTTP 407)",
            )),
            other => Err(ConnectFailure::proxy(format!(
                "proxy refused CONNECT with HTTP {other}"
            ))),
        }
    })
    .await
    .map_err(|_| ConnectFailure {
        code: NetworkErrorCode::ConnectTimeout.as_str(),
        detail: "proxy CONNECT handshake timed out".into(),
    })?
}

async fn socks4_connect<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    host: &str,
    port: u16,
    proxy: &ProxyConfig,
    timeout: Duration,
) -> Result<(), ConnectFailure> {
    let user = proxy.username.as_deref().unwrap_or("");
    if user.len() > 255 || user.bytes().any(|b| b == 0) {
        return Err(ConnectFailure::proxy("SOCKS4 user name is invalid"));
    }
    let ipv4 = host.parse::<std::net::Ipv4Addr>();
    let mut packet = Vec::with_capacity(64);
    packet.push(4);
    packet.push(1);
    packet.extend_from_slice(&port.to_be_bytes());
    match ipv4 {
        Ok(address) => packet.extend_from_slice(&address.octets()),
        Err(_) => {
            if host.contains(':') {
                return Err(ConnectFailure::proxy(
                    "SOCKS4 does not support IPv6 destinations",
                ));
            }
            if host.len() > 255 {
                return Err(ConnectFailure::proxy(
                    "SOCKS4 destination host name is too long",
                ));
            }
            // SOCKS4a: 0.0.0.1 signals that the host name follows.
            packet.extend_from_slice(&[0, 0, 0, 1]);
        }
    }
    packet.extend_from_slice(user.as_bytes());
    packet.push(0);
    if ipv4.is_err() {
        packet.extend_from_slice(host.as_bytes());
        packet.push(0);
    }
    tokio::time::timeout(timeout, async {
        stream
            .write_all(&packet)
            .await
            .map_err(|error| ConnectFailure::proxy(format!("SOCKS4 write failed: {error}")))?;
        stream
            .flush()
            .await
            .map_err(|error| ConnectFailure::proxy(format!("SOCKS4 flush failed: {error}")))?;
        let mut reply = [0u8; 8];
        stream
            .read_exact(&mut reply)
            .await
            .map_err(|error| ConnectFailure::proxy(format!("SOCKS4 read failed: {error}")))?;
        if reply[0] != 0 {
            return Err(ConnectFailure::proxy(
                "SOCKS4 proxy returned an invalid reply version",
            ));
        }
        if reply[1] == 0x5a {
            return Ok(());
        }
        let reason = match reply[1] {
            0x5b => "request rejected or failed",
            0x5c => "client is not running identd",
            0x5d => "identd could not confirm the user id",
            _ => "proxy returned an unknown error",
        };
        Err(ConnectFailure::proxy(format!(
            "SOCKS4 connect failed: {reason}"
        )))
    })
    .await
    .map_err(|_| ConnectFailure {
        code: NetworkErrorCode::ConnectTimeout.as_str(),
        detail: "SOCKS4 handshake timed out".into(),
    })?
}

async fn socks5_connect<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    host: &str,
    port: u16,
    proxy: &ProxyConfig,
    timeout: Duration,
) -> Result<(), ConnectFailure> {
    let username = proxy.username.as_deref().unwrap_or("");
    let password = proxy.password.as_deref().unwrap_or("");
    let has_auth = proxy.username.is_some() || proxy.password.is_some();
    if has_auth && (username.len() > 255 || password.len() > 255) {
        return Err(ConnectFailure::proxy("SOCKS5 credentials are too long"));
    }
    tokio::time::timeout(timeout, async {
        let greeting: &[u8] = if has_auth { &[5, 2, 0, 2] } else { &[5, 1, 0] };
        stream.write_all(greeting).await.map_err(|error| {
            ConnectFailure::proxy(format!("SOCKS5 greeting write failed: {error}"))
        })?;
        stream.flush().await.map_err(|error| {
            ConnectFailure::proxy(format!("SOCKS5 greeting flush failed: {error}"))
        })?;
        let mut choice = [0u8; 2];
        stream.read_exact(&mut choice).await.map_err(|error| {
            ConnectFailure::proxy(format!("SOCKS5 greeting read failed: {error}"))
        })?;
        if choice[0] != 5 {
            return Err(ConnectFailure::proxy(
                "SOCKS5 proxy returned an invalid version",
            ));
        }
        match choice[1] {
            0 => {}
            2 => {
                if !has_auth {
                    return Err(ConnectFailure::proxy_auth(
                        "SOCKS5 proxy requires authentication",
                    ));
                }
                let mut auth = Vec::with_capacity(3 + username.len() + password.len());
                auth.push(1);
                auth.push(username.len() as u8);
                auth.extend_from_slice(username.as_bytes());
                auth.push(password.len() as u8);
                auth.extend_from_slice(password.as_bytes());
                stream.write_all(&auth).await.map_err(|error| {
                    ConnectFailure::proxy(format!("SOCKS5 auth write failed: {error}"))
                })?;
                stream.flush().await.map_err(|error| {
                    ConnectFailure::proxy(format!("SOCKS5 auth flush failed: {error}"))
                })?;
                let mut status = [0u8; 2];
                stream.read_exact(&mut status).await.map_err(|error| {
                    ConnectFailure::proxy(format!("SOCKS5 auth read failed: {error}"))
                })?;
                if status[0] != 1 {
                    return Err(ConnectFailure::proxy(
                        "SOCKS5 proxy returned an invalid authentication reply version",
                    ));
                }
                if status[1] != 0 {
                    return Err(ConnectFailure::proxy_auth(
                        "SOCKS5 proxy rejected the supplied credentials",
                    ));
                }
            }
            0xff => {
                return Err(ConnectFailure::proxy_auth(
                    "SOCKS5 proxy offered no acceptable authentication method",
                ));
            }
            _ => {
                return Err(ConnectFailure::proxy(
                    "SOCKS5 proxy selected an unsupported authentication method",
                ));
            }
        }
        let mut request = vec![5u8, 1, 0];
        if let Ok(address) = host.parse::<std::net::Ipv4Addr>() {
            request.push(1);
            request.extend_from_slice(&address.octets());
        } else if let Ok(address) = host.parse::<std::net::Ipv6Addr>() {
            request.push(4);
            request.extend_from_slice(&address.octets());
        } else {
            if host.is_empty() || host.len() > 255 {
                return Err(ConnectFailure::proxy(
                    "SOCKS5 destination host name is invalid",
                ));
            }
            request.push(3);
            request.push(host.len() as u8);
            request.extend_from_slice(host.as_bytes());
        }
        request.extend_from_slice(&port.to_be_bytes());
        stream.write_all(&request).await.map_err(|error| {
            ConnectFailure::proxy(format!("SOCKS5 connect write failed: {error}"))
        })?;
        stream.flush().await.map_err(|error| {
            ConnectFailure::proxy(format!("SOCKS5 connect flush failed: {error}"))
        })?;
        let mut reply = [0u8; 4];
        stream.read_exact(&mut reply).await.map_err(|error| {
            ConnectFailure::proxy(format!("SOCKS5 connect read failed: {error}"))
        })?;
        if reply[0] != 5 {
            return Err(ConnectFailure::proxy(
                "SOCKS5 proxy returned an invalid reply version",
            ));
        }
        if reply[2] != 0 {
            return Err(ConnectFailure::proxy(
                "SOCKS5 proxy returned an invalid reserved byte",
            ));
        }
        if reply[1] != 0 {
            let reason = match reply[1] {
                1 => "general SOCKS server failure",
                2 => "connection not allowed by ruleset",
                3 => "network unreachable",
                4 => "host unreachable",
                5 => "connection refused",
                6 => "TTL expired",
                7 => "command not supported",
                8 => "address type not supported",
                _ => "unknown SOCKS5 error",
            };
            return Err(ConnectFailure::proxy(format!(
                "SOCKS5 connect failed: {reason}"
            )));
        }
        let address_len = match reply[3] {
            1 => 4,
            3 => {
                let mut len = [0u8; 1];
                stream.read_exact(&mut len).await.map_err(|error| {
                    ConnectFailure::proxy(format!("SOCKS5 reply read failed: {error}"))
                })?;
                len[0] as usize
            }
            4 => 16,
            _ => {
                return Err(ConnectFailure::proxy(
                    "SOCKS5 proxy returned an unknown address type",
                ));
            }
        };
        let mut discard = vec![0u8; address_len + 2];
        stream
            .read_exact(&mut discard)
            .await
            .map_err(|error| ConnectFailure::proxy(format!("SOCKS5 reply read failed: {error}")))?;
        Ok(())
    })
    .await
    .map_err(|_| ConnectFailure {
        code: NetworkErrorCode::ConnectTimeout.as_str(),
        detail: "SOCKS5 handshake timed out".into(),
    })?
}

// rustls 0.23 deprecates the ring provider in favor of aws-lc-rs for post-quantum support, but
// this workspace deliberately builds with ring only (no C/CMake toolchain requirement for aws-lc).
#[allow(deprecated)]
fn tls_config() -> Arc<ClientConfig> {
    static CONFIG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            let config = ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .expect("ring provider supports TLS 1.2 and 1.3")
                .with_root_certificates(roots)
                .with_no_client_auth();
            Arc::new(config)
        })
        .clone()
}

fn is_tls_verification_error(error: &std::io::Error) -> bool {
    // `tokio-rustls` wraps `rustls::Error` inside `io::Error`; `io::Error::source()` skips
    // the wrapped error itself, so start from `get_ref()`.
    let mut current: Option<&(dyn StdError + 'static)> = error
        .get_ref()
        .map(|inner| inner as &(dyn StdError + 'static));
    while let Some(source) = current {
        if let Some(rustls_error) = source.downcast_ref::<rustls::Error>() {
            return matches!(rustls_error, rustls::Error::InvalidCertificate(_));
        }
        current = source.source();
    }
    false
}

async fn tls_connect_to_proxy(
    stream: TcpStream,
    host: &str,
    timeout: Duration,
) -> Result<tokio_rustls::client::TlsStream<TcpStream>, ConnectFailure> {
    // Proxy hosts may be configured as bracketed IPv6 literals such as `[::1]`.
    let bare_host = host
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(host);
    let server_name = ServerName::try_from(bare_host.to_string()).map_err(|_| ConnectFailure {
        code: NetworkErrorCode::ProxyRouteFailed.as_str(),
        detail: format!("proxy host name {host} is not valid for TLS"),
    })?;
    let connector = TlsConnector::from(tls_config());
    let handshake = tokio::time::timeout(timeout, connector.connect(server_name, stream))
        .await
        .map_err(|_| ConnectFailure {
            code: NetworkErrorCode::ConnectTimeout.as_str(),
            detail: "TLS handshake with HTTPS proxy timed out".into(),
        })?;
    handshake.map_err(|error| {
        let detail = format!("TLS handshake with HTTPS proxy failed: {error}");
        if is_tls_verification_error(&error) {
            ConnectFailure {
                code: "ERR_TLS_VERIFICATION",
                detail,
            }
        } else {
            ConnectFailure::proxy(detail)
        }
    })
}

pub type BoundHttpsConnector = HttpsConnector<BoundConnector>;
type IdlePool = Arc<Mutex<HashMap<String, Vec<SendRequest<Full<Bytes>>>>>>;

fn pool_key(uri: &Uri) -> String {
    format!(
        "{}://{}",
        uri.scheme_str().unwrap_or("http"),
        uri.authority().map(|value| value.as_str()).unwrap_or("")
    )
}

/// Per-network HTTP/1.1 client with its own keep-alive pool. Connections are only checked out
/// for one request at a time and returned once the response body has been read to the end, so a
/// fixed number of streams opens at most that many connections to a server. (hyper-util's legacy
/// client races an idle checkout against a new connect, which can leave an abandoned dial parked
/// in its pool as an extra socket under load.)
#[derive(Clone)]
pub struct HttpClient {
    connector: BoundHttpsConnector,
    pool: IdlePool,
    pub network: NetworkConfig,
    pub dns_pinned: bool,
}

impl HttpClient {
    pub fn build(
        network: NetworkConfig,
        connect_timeout: Duration,
        sample_host: Option<&str>,
    ) -> Result<Self, HttpError> {
        let connector = BoundConnector::new(&network, connect_timeout)?;
        let tls = (*tls_config()).clone();
        let https = HttpsConnectorBuilder::new()
            .with_tls_config(tls)
            .https_or_http()
            .enable_http1()
            .wrap_connector(connector);
        let dns_pinned = !(network.interface.is_some()
            && sample_host.is_some_and(|host| {
                let bare = host.trim_start_matches('[').trim_end_matches(']');
                bare.parse::<std::net::IpAddr>().is_err() && !bare.eq_ignore_ascii_case("localhost")
            }));
        Ok(Self {
            connector: https,
            pool: Arc::new(Mutex::new(HashMap::new())),
            network,
            dns_pinned,
        })
    }

    async fn dial(&self, uri: &Uri) -> Result<SendRequest<Full<Bytes>>, HttpError> {
        let mut connector = self.connector.clone();
        let io = connector
            .call(uri.clone())
            .await
            .map_err(|error| map_hyper_source(error.as_ref()))?;
        let (sender, connection) = http1::handshake(io).await.map_err(map_hyper_error)?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        Ok(sender)
    }

    /// Returns an idle connection for this authority when one is available and still usable, or
    /// dials a new one. The bool says whether the connection came from the pool. Dialing and
    /// waiting for a pooled connection to become ready are bounded by the request stall timeout
    /// so a half-open or hung peer cannot wedge a worker.
    async fn checkout(
        &self,
        uri: &Uri,
        stall_timeout: Duration,
    ) -> Result<(SendRequest<Full<Bytes>>, bool), HttpError> {
        let key = pool_key(uri);
        loop {
            let candidate = self
                .pool
                .lock()
                .ok()
                .and_then(|mut pools| pools.get_mut(&key).and_then(Vec::pop));
            let Some(mut sender) = candidate else {
                let dialed = tokio::time::timeout(stall_timeout, self.dial(uri))
                    .await
                    .map_err(|_| {
                        HttpError::new("ERR_TIMEOUT", "connecting to the server timed out")
                    })??;
                return Ok((dialed, false));
            };
            if matches!(
                tokio::time::timeout(stall_timeout, sender.ready()).await,
                Ok(Ok(()))
            ) {
                return Ok((sender, true));
            }
            // Closed or wedged idle connection: discard it and try the next one or dial afresh.
        }
    }

    async fn dial_with_timeout(
        &self,
        uri: &Uri,
        stall_timeout: Duration,
    ) -> Result<SendRequest<Full<Bytes>>, HttpError> {
        tokio::time::timeout(stall_timeout, self.dial(uri))
            .await
            .map_err(|_| HttpError::new("ERR_TIMEOUT", "connecting to the server timed out"))?
    }

    pub async fn send(
        &self,
        url: &Url,
        range: Option<&str>,
        browser: Option<&BrowserContext>,
        custom_headers: &[HeaderPair],
        max_redirects: usize,
        stall_timeout: Duration,
    ) -> Result<ResponseStream, HttpError> {
        self.send_with_origin(
            url,
            None,
            range,
            browser,
            custom_headers,
            max_redirects,
            stall_timeout,
        )
        .await
    }

    /// Sends a request while evaluating credential/referer forwarding against
    /// `credential_origin` (the URL originally requested by the user). This keeps
    /// credentials from leaking when the probe already followed a cross-origin redirect.
    pub async fn send_with_origin(
        &self,
        url: &Url,
        credential_origin: Option<&Url>,
        range: Option<&str>,
        browser: Option<&BrowserContext>,
        custom_headers: &[HeaderPair],
        max_redirects: usize,
        stall_timeout: Duration,
    ) -> Result<ResponseStream, HttpError> {
        let original = credential_origin.cloned().unwrap_or_else(|| url.clone());
        let original_origin = origin_of(&original);
        let original_auth = basic_authorization(&original);
        let mut current = url.clone();
        let mut redirects = 0usize;
        loop {
            let uri = request_uri(&current)?;
            let headers = build_headers(
                &current,
                &original_origin,
                original_auth.as_deref(),
                range,
                browser,
                custom_headers,
            )?;
            // The connection is always to the origin (direct or through a CONNECT/SOCKS tunnel),
            // so the request-target on the wire is origin-form; the absolute URI is only used to
            // dial and key the pool.
            let origin_uri = {
                let mut parts = http::uri::Parts::default();
                parts.path_and_query = uri.path_and_query().cloned();
                Uri::from_parts(parts).unwrap_or_else(|_| Uri::from_static("/"))
            };
            let make_request = || -> Result<Request<Full<Bytes>>, HttpError> {
                let mut builder = Request::builder()
                    .method(Method::GET)
                    .version(http::Version::HTTP_11)
                    .uri(origin_uri.clone());
                {
                    let map = builder.headers_mut().ok_or_else(|| {
                        HttpError::invalid_request("could not construct request headers")
                    })?;
                    *map = headers.clone();
                    if !map.contains_key(http::header::HOST)
                        && let Some(authority) = uri.authority()
                    {
                        map.insert(
                            http::header::HOST,
                            HeaderValue::from_str(authority.as_str()).map_err(|_| {
                                HttpError::invalid_request("invalid request authority")
                            })?,
                        );
                    }
                }
                builder
                    .body(Full::new(Bytes::new()))
                    .map_err(|error| HttpError::invalid_request(error.to_string()))
            };
            let (mut sender, reused) = self.checkout(&uri, stall_timeout).await?;
            let mut retried_stale = false;
            let response = loop {
                let request = make_request()?;
                match tokio::time::timeout(stall_timeout, sender.send_request(request)).await {
                    Err(_) if reused && !retried_stale => {
                        // A half-open kept-alive connection can hang instead of failing; retry
                        // once on a fresh connection just like a closed pooled socket.
                        retried_stale = true;
                        drop(sender);
                        sender = self.dial_with_timeout(&uri, stall_timeout).await?;
                        continue;
                    }
                    Err(_) => {
                        return Err(HttpError::new(
                            "ERR_TIMEOUT",
                            format!("request to {} timed out", redact_url(&current)),
                        ));
                    }
                    Ok(Ok(response)) => break response,
                    Ok(Err(error)) => {
                        // A kept-alive connection the server closed while idle fails the send;
                        // like every HTTP client, retry that request once on a fresh connection.
                        if reused && !retried_stale {
                            retried_stale = true;
                            drop(sender);
                            sender = self.dial_with_timeout(&uri, stall_timeout).await?;
                            continue;
                        }
                        return Err(map_hyper_error(error));
                    }
                }
            };
            let status = response.status();
            if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308)
                && let Some(location) = header_value(response.headers(), "location")
            {
                let next = current.join(location.trim()).map_err(|error| {
                    HttpError::new(
                        "ERR_INVALID_REDIRECT",
                        format!("server returned an invalid redirect location: {error}"),
                    )
                })?;
                let next = validate_url(next.as_str())?;
                if current.scheme() == "https" && next.scheme() == "http" {
                    return Err(HttpError::new(
                        "ERR_INSECURE_REDIRECT",
                        "refusing to follow an HTTPS to HTTP redirect",
                    ));
                }
                redirects += 1;
                if redirects > max_redirects {
                    return Err(HttpError::new(
                        "ERR_TOO_MANY_REDIRECTS",
                        format!("more than {max_redirects} redirects were followed"),
                    ));
                }
                // The redirect body was not consumed, so this connection cannot be reused.
                drop(response);
                drop(sender);
                current = next;
                continue;
            }
            let key = pool_key(&uri);
            return Ok(ResponseStream {
                response,
                final_url: current,
                redirects,
                sender: Some(sender),
                pool: self.pool.clone(),
                pool_key: key,
            });
        }
    }
}

pub struct ResponseStream {
    pub response: Response<Incoming>,
    pub final_url: Url,
    pub redirects: usize,
    sender: Option<SendRequest<Full<Bytes>>>,
    pool: IdlePool,
    pool_key: String,
}

impl ResponseStream {
    pub fn is_html(&self) -> bool {
        is_html_content_type(header_value(self.response.headers(), "content-type"))
    }

    pub async fn next_chunk(
        &mut self,
        stall_timeout: Duration,
    ) -> Result<Option<Bytes>, HttpError> {
        loop {
            let frame = tokio::time::timeout(stall_timeout, self.response.body_mut().frame())
                .await
                .map_err(|_| HttpError::new("ERR_STALL_TIMEOUT", "server stopped sending data"))?;
            match frame {
                Some(Ok(frame)) => {
                    if let Ok(data) = frame.into_data()
                        && !data.is_empty()
                    {
                        return Ok(Some(data));
                    }
                }
                Some(Err(error)) => {
                    return Err(HttpError::new(
                        "ERR_NETWORK",
                        format!("connection failed while reading the response body: {error}"),
                    ));
                }
                None => {
                    // Body reached its clean end: hand the keep-alive connection back to this
                    // network's pool for the next block request unless the server said it will
                    // close it (HTTP/1.0 or `Connection: close`).
                    let keep_alive = self.response.version() == http::Version::HTTP_11
                        && !self
                            .response
                            .headers()
                            .get(http::header::CONNECTION)
                            .and_then(|value| value.to_str().ok())
                            .is_some_and(|value| {
                                value
                                    .split(',')
                                    .any(|token| token.trim().eq_ignore_ascii_case("close"))
                            });
                    if let Some(sender) = self.sender.take()
                        && keep_alive
                        && let Ok(mut pools) = self.pool.lock()
                    {
                        pools.entry(self.pool_key.clone()).or_default().push(sender);
                    }
                    return Ok(None);
                }
            }
        }
    }
}

fn without_credentials(url: &Url) -> Url {
    let mut copy = url.clone();
    if !copy.username().is_empty() || copy.password().is_some() {
        let _ = copy.set_username("");
        let _ = copy.set_password(None);
    }
    copy
}

fn request_uri(url: &Url) -> Result<Uri, HttpError> {
    let mut cleaned = without_credentials(url);
    cleaned.set_fragment(None);
    Uri::try_from(cleaned.as_str())
        .map_err(|error| HttpError::invalid_url(format!("could not build request URI: {error}")))
}

fn build_headers(
    current: &Url,
    original_origin: &(String, String, u16),
    original_auth: Option<&str>,
    range: Option<&str>,
    browser: Option<&BrowserContext>,
    custom_headers: &[HeaderPair],
) -> Result<HeaderMap, HttpError> {
    let mut headers = HeaderMap::new();
    let user_agent = browser
        .and_then(|context| context.user_agent.as_deref())
        .unwrap_or(USER_AGENT);
    headers.insert(
        http::header::USER_AGENT,
        HeaderValue::from_str(user_agent)
            .map_err(|_| HttpError::invalid_request("invalid User-Agent header"))?,
    );
    headers.insert(http::header::ACCEPT, HeaderValue::from_static("*/*"));
    headers.insert(
        http::header::ACCEPT_ENCODING,
        HeaderValue::from_static("identity"),
    );
    if let Some(range) = range {
        headers.insert(
            http::header::RANGE,
            HeaderValue::from_str(range)
                .map_err(|_| HttpError::invalid_request("invalid Range header"))?,
        );
    }
    let same_origin = &origin_of(current) == original_origin;
    if same_origin && let Some(auth) = original_auth {
        headers.insert(
            http::header::AUTHORIZATION,
            HeaderValue::from_str(auth)
                .map_err(|_| HttpError::invalid_request("invalid Authorization header"))?,
        );
    }
    if let Some(context) = browser {
        if same_origin && let Some(referer) = context.referer.as_deref() {
            headers.insert(
                http::header::REFERER,
                HeaderValue::from_str(referer)
                    .map_err(|_| HttpError::invalid_request("invalid Referer header"))?,
            );
        }
        if let Some(cookie) = cookie_header(current, &context.cookies) {
            headers.insert(
                http::header::COOKIE,
                HeaderValue::from_str(&cookie)
                    .map_err(|_| HttpError::invalid_request("invalid Cookie header"))?,
            );
        }
    }
    for header in custom_headers {
        let lower = header.name.trim().to_ascii_lowercase();
        if !same_origin
            && matches!(
                lower.as_str(),
                "authorization" | "cookie" | "proxy-authorization"
            )
        {
            continue;
        }
        let name = HeaderName::from_bytes(header.name.trim().as_bytes()).map_err(|_| {
            HttpError::invalid_request(format!("invalid header name {}", header.name))
        })?;
        let value = HeaderValue::from_str(&header.value).map_err(|_| {
            HttpError::invalid_request(format!("invalid value for header {}", header.name))
        })?;
        headers.insert(name, value);
    }
    Ok(headers)
}

pub fn map_hyper_error(error: impl StdError + 'static) -> HttpError {
    map_hyper_source(&error)
}

fn map_hyper_source(error: &(dyn StdError + 'static)) -> HttpError {
    let mut current: Option<&(dyn StdError + 'static)> = Some(error);
    let mut tls = false;
    let mut chain = String::new();
    while let Some(source) = current {
        if let Some(failure) = source.downcast_ref::<ConnectFailure>() {
            return HttpError::new(failure.code, failure.detail.clone());
        }
        if source.downcast_ref::<rustls::Error>().is_some() {
            tls = true;
        }
        if !chain.is_empty() {
            chain.push_str(": ");
        }
        chain.push_str(&source.to_string());
        if source
            .to_string()
            .to_ascii_lowercase()
            .contains("certificate")
        {
            tls = true;
        }
        current = source.source();
    }
    if tls {
        return HttpError::new(
            "ERR_TLS_VERIFICATION",
            format!("TLS verification failed: {chain}"),
        );
    }
    HttpError::new("ERR_NETWORK", format!("network request failed: {chain}"))
}

pub fn is_network_fatal_code(code: &str) -> bool {
    matches!(
        code,
        "ERR_INTERFACE_BINDING_UNAVAILABLE"
            | "ERR_INTERFACE_GONE"
            | "ERR_INVALID_INTERFACE"
            | "ERR_NO_COMPATIBLE_ROUTE"
            | "ERR_PROXY_ROUTE_FAILED"
            | "ERR_PROXY_AUTH_REQUIRED"
            | "ERR_TLS_VERIFICATION"
            | "ERR_INVALID_URL"
            | "ERR_UNSUPPORTED_SCHEME"
            | "ERR_INVALID_REQUEST"
    )
}

pub fn redact_url(url: &Url) -> String {
    without_credentials(url).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    fn mock_proxy(kind: ProxyKind, username: Option<&str>, password: Option<&str>) -> ProxyConfig {
        ProxyConfig {
            kind,
            host: "127.0.0.1".into(),
            port: 1080,
            username: username.map(str::to_string),
            password: password.map(str::to_string),
        }
    }

    #[tokio::test]
    async fn http_connect_leaves_bytes_after_headers_in_the_stream() {
        let (mut client, mut server) = tokio::io::duplex(4096);
        let server_task = tokio::spawn(async move {
            let mut request = Vec::new();
            let mut buffer = [0u8; 256];
            loop {
                let read = server.read(&mut buffer).await.unwrap();
                assert!(read > 0);
                request.extend_from_slice(&buffer[..read]);
                if request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            let text = String::from_utf8_lossy(&request);
            assert!(
                text.starts_with("CONNECT example.test:443 HTTP/1.1\r\n"),
                "{text}"
            );
            assert!(
                text.contains("Proxy-Authorization: Basic dXNlcjpwYXNz\r\n"),
                "{text}"
            );
            server
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\nleftover-bytes")
                .await
                .unwrap();
            server.flush().await.unwrap();
        });
        let proxy = mock_proxy(ProxyKind::Http, Some("user"), Some("pass"));
        http_connect(
            &mut client,
            "example.test",
            443,
            &proxy,
            Duration::from_secs(2),
        )
        .await
        .unwrap();
        let mut leftover = [0u8; 64];
        let read = client.read(&mut leftover).await.unwrap();
        assert_eq!(&leftover[..read], b"leftover-bytes");
        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn socks4_leaves_bytes_after_reply_in_the_stream() {
        let (mut client, mut server) = tokio::io::duplex(4096);
        let server_task = tokio::spawn(async move {
            let mut head = [0u8; 8];
            server.read_exact(&mut head).await.unwrap();
            assert_eq!(head, [4, 1, 0x1f, 0x90, 127, 0, 0, 1]);
            let mut userid = Vec::new();
            loop {
                let mut byte = [0u8; 1];
                server.read_exact(&mut byte).await.unwrap();
                if byte[0] == 0 {
                    break;
                }
                userid.push(byte[0]);
            }
            assert_eq!(userid, b"alice");
            server
                .write_all(&[0, 0x5a, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
            server.write_all(b"leftover-bytes").await.unwrap();
            server.flush().await.unwrap();
        });
        let proxy = mock_proxy(ProxyKind::Socks4, Some("alice"), None);
        socks4_connect(
            &mut client,
            "127.0.0.1",
            8080,
            &proxy,
            Duration::from_secs(2),
        )
        .await
        .unwrap();
        let mut leftover = [0u8; 64];
        let read = client.read(&mut leftover).await.unwrap();
        assert_eq!(&leftover[..read], b"leftover-bytes");
        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn socks5_leaves_bytes_after_reply_in_the_stream() {
        let (mut client, mut server) = tokio::io::duplex(4096);
        let server_task = tokio::spawn(async move {
            let mut greeting = [0u8; 4];
            server.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [5, 2, 0, 2]);
            server.write_all(&[5, 2]).await.unwrap();
            let mut auth_head = [0u8; 2];
            server.read_exact(&mut auth_head).await.unwrap();
            assert_eq!(auth_head, [1, 4]);
            let mut username = [0u8; 4];
            server.read_exact(&mut username).await.unwrap();
            assert_eq!(&username, b"user");
            let mut password_len = [0u8; 1];
            server.read_exact(&mut password_len).await.unwrap();
            assert_eq!(password_len[0], 4);
            let mut password = [0u8; 4];
            server.read_exact(&mut password).await.unwrap();
            assert_eq!(&password, b"pass");
            server.write_all(&[1, 0]).await.unwrap();
            let mut request = [0u8; 10];
            server.read_exact(&mut request).await.unwrap();
            assert_eq!(request, [5, 1, 0, 1, 127, 0, 0, 1, 0x1f, 0x90]);
            server
                .write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
            server.write_all(b"leftover-bytes").await.unwrap();
            server.flush().await.unwrap();
        });
        let proxy = mock_proxy(ProxyKind::Socks5, Some("user"), Some("pass"));
        socks5_connect(
            &mut client,
            "127.0.0.1",
            8080,
            &proxy,
            Duration::from_secs(2),
        )
        .await
        .unwrap();
        let mut leftover = [0u8; 64];
        let read = client.read(&mut leftover).await.unwrap();
        assert_eq!(&leftover[..read], b"leftover-bytes");
        server_task.await.unwrap();
    }
}
