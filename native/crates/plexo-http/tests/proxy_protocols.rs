use std::{
    collections::HashMap,
    future::Future,
    net::{Ipv4Addr, Ipv6Addr},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use base64::Engine;
use plexo_http::{
    ControlSignal, DownloadRequest, DownloadResult, DownloadSnapshot, HttpClient, HttpError,
    NetworkConfig, ProxyConfig, ProxyKind, download,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::watch,
};
use url::Url;

const TUNNEL_BODY: &[u8] = b"tunneled-response-body";

// Self-signed test-only certificate for "localhost", 127.0.0.1 and ::1. The production
// client trusts only webpki roots, so this certificate must always be rejected.
const TEST_CERT_DER_B64: &str = "MIIDBDCCAeygAwIBAgIURPxLvJE62bWZyjpbKS341h4HR/IwDQYJKoZIhvcNAQELBQAwGzEZMBcGA1UEAwwQcGxleG8tdGVzdC1wcm94eTAgFw0yNDAxMDEwMDAwMDBaGA8yMTI0MDEwMTAwMDAwMFowGzEZMBcGA1UEAwwQcGxleG8tdGVzdC1wcm94eTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAIiONhyYlipGp3RMTKo02UGlf66xUZTiUjuoAzpuY2yvB8Ft/AzNQ2i+jieN/1DMI1R/qmc9tbVLInq96Q7asJ3oeYGNfYmcUTvxL9yO2QLyCY68NwV148+gZrNv1NITqbe3rA3K9r+f0slbSRVySOCsLjNMnpUbMfEti96SQ8qOGPFBJu+HQdLQsSKEqxBNFG8Ntzzj42j1eQ7cGxTaW3gasEwodILgCRfbxwx+dZjdA3Lqo271Lc3BJaMLbAj2JVnQW8KRQ7nl6LbdhbOlFYCsdvbWFiiG1HMa0F5ezK67jhdtmeec0OprNBoKfXxP2AoGLXdPvx/litEHO9CSqVkCAwEAAaM+MDwwLAYDVR0RBCUwI4IJbG9jYWxob3N0hwR/AAABhxAAAAAAAAAAAAAAAAAAAAABMAwGA1UdEwEB/wQCMAAwDQYJKoZIhvcNAQELBQADggEBAChn4pHyQGypwzGJMIzYfPo9MOcBQjKG2EXJ9iawQ2f702EdKh5+dXpkPO8TH3ldi5oYO26qRTN0CcN0zE44OgUzaIQsWy1kXnS7uoie1TNjnPwekUp5s/k4DX+3UA74A3a0/J2hC+7Khu9qzF+jCxAqzLpqPIm0x4o3eEn0kMK7Z6YwwGV4LGO6eUmR9J+qsYBQpbjuLffnS7drMW1+tNRoofK92TT/6tAiBvOfZIf5VtbOmLsN3cg2D+IcaG72upqPVQ6J37p7NwC6lZgLSGwaS7+RL+E4VyhiaZzIh+yFVf1gvco0wi9DXBliDWy0LpUw8W/ENFlRFqdrsrFNcqc=";
const TEST_KEY_DER_B64: &str = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCIjjYcmJYqRqd0TEyqNNlBpX+usVGU4lI7qAM6bmNsrwfBbfwMzUNovo4njf9QzCNUf6pnPbW1SyJ6vekO2rCd6HmBjX2JnFE78S/cjtkC8gmOvDcFdePPoGazb9TSE6m3t6wNyva/n9LJW0kVckjgrC4zTJ6VGzHxLYvekkPKjhjxQSbvh0HS0LEihKsQTRRvDbc84+No9XkO3BsU2lt4GrBMKHSC4AkX28cMfnWY3QNy6qNu9S3NwSWjC2wI9iVZ0FvCkUO55ei23YWzpRWArHb21hYohtRzGtBeXsyuu44XbZnnnNDqazQaCn18T9gKBi13T78f5YrRBzvQkqlZAgMBAAECggEACEHpPcNwWTAakirG/AfkF1clqG+qikFBTcA0KcVhF8Jhyq2W70M+T0gumm+4v68Id+Scbk/J/COF+zweqrpIsdPL/SyMKdUdCG3mQgUVVFtEfrAc96SQWQ7PBwy9JtLvkV929QKP9zh365ssiTJ2+7cNuCZq9INHetkROy1HEil88wvcSCXEBnV3ltiGL/K7oiUE8K0EXJFVrteG93u+htDjmGxGO4XKlM8xbzH+l3Vtehiy0xYBqqSNmnnCpSDIjBzvskvTRSsTsgMfWuMUXfL5549XBgN56BotcQlS+1/3IA9+N59PC5NqmxaaLcfs4ERVw5bvldqBqyDgyulSfQKBgQDA3CR6d5mScan46lwKE2tU9Xt5oy17ZIVSntLtDGDw/G2aYXOuTmzu0uRrcOFyqAERAc3eAPXrci+8EOgCIKavl/R5z+JFDTNcMFNB2kDPysqw25gE+mtKdTbLiBg8wgjriEZLV8d4QVe0NTEZsCzBShEDbVqu+5cEtLx5RLcfZwKBgQC1Qx4jZFoyoI3g9c9J0LPIEwNH5CGzTN8czRt5KMqt0nflMKx2okONV+hridJA7NpWFPwnkTazKulxYqK6RiSWlFncLwxuTK7gLHA1YPQt30RLZq0zpwB6UmD64AuE1VEgAYQNDXEMP8Cb9hVRr3L0HPboBmx+GbTxG4vQk9w5PwKBgQCJalHzkNQzrBlX6mS6KSwI1QCtor79dJoqTFAt5uwLyVCu91DdmbO0Vz+57iw07dAUthxhWn3ezPWGIuWs3mbmJndjc+PdH5LA1Q39le0oIW5apZyjr2pTG0F3s/jREdAZQngTpu/Rl31OQbhCfWzmLEgDER/UHh90kvLX1UZFcQKBgDDr5H543z86xhApR8EMavlc6E3G7LGP1cfYM8oHkGxJmcJp2KJMOR800q3zjKOpSWRiVYv4TWMd+dN4Y6MSu11IvNgIerpqR+iJFd/SQxT+ZVhUZfrC4AYjpbkQLwuy5ypUPmencRN1QW7Wg/p/9+6awqjs0utV1NgeLyYkQhPRAoGAX3k1wNoyoHMEJ2SRulNDYU4QEah6YGSQ1kgR0n836WKve5BDDlGH/F7lSrs+dEsmjIr2naz3vinRhaaJUkMkBr7fM9ZwLvor77rhUZM9qMbad3r7j5L/SDL1BfrJWpAdNwgNaHZyTzBRb4ezNbGtXKdg2NHVv164zGa0x6UAVQ4=";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "plexo-http-proxy-test-{name}-{}-{}",
        std::process::id(),
        TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

fn sample_data(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|index| ((index as u64 * 31 + u64::from(seed) * 17 + 7) % 251) as u8)
        .collect()
}

fn proxy_network(
    kind: ProxyKind,
    host: &str,
    port: u16,
    username: Option<&str>,
    password: Option<&str>,
) -> NetworkConfig {
    NetworkConfig {
        id: "proxy".into(),
        interface: None,
        local_address: None,
        family: None,
        proxy: Some(ProxyConfig {
            kind,
            host: host.into(),
            port,
            username: username.map(str::to_string),
            password: password.map(str::to_string),
        }),
    }
}

fn build_client(network: NetworkConfig, timeout_ms: u64) -> Result<HttpClient, HttpError> {
    HttpClient::build(
        network,
        Duration::from_millis(timeout_ms),
        Some("127.0.0.1"),
    )
}

async fn send_request(client: &HttpClient, url: &str) -> Result<(u16, Vec<u8>), HttpError> {
    let parsed = Url::parse(url).unwrap();
    let mut stream = client
        .send(&parsed, None, None, &[], 5, Duration::from_secs(5))
        .await?;
    let status = stream.response.status().as_u16();
    let mut body = Vec::new();
    while let Some(chunk) = stream.next_chunk(Duration::from_secs(5)).await? {
        body.extend_from_slice(&chunk);
    }
    Ok((status, body))
}

async fn start_tcp_server<F, Fut>(handler: F) -> u16
where
    F: Fn(TcpStream) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handler = Arc::new(handler);
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let handler = handler.clone();
            tokio::spawn(async move {
                (handler.as_ref())(stream).await;
            });
        }
    });
    port
}

#[derive(Clone, Debug)]
struct HttpRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
}

async fn read_http_request<S: AsyncRead + Unpin>(stream: &mut S) -> Option<HttpRequest> {
    let mut buffer = Vec::with_capacity(1024);
    let mut temp = [0u8; 1024];
    loop {
        if buffer.windows(4).any(|window| window == b"\r\n\r\n") {
            break;
        }
        if buffer.len() > 64 * 1024 {
            return None;
        }
        let read = stream.read(&mut temp).await.ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&temp[..read]);
    }
    let text = String::from_utf8_lossy(&buffer);
    let mut lines = text.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    Some(HttpRequest {
        method,
        target,
        headers,
    })
}

async fn serve_tunneled_http<S: AsyncRead + AsyncWrite + Unpin>(stream: &mut S) {
    let Some(request) = read_http_request(stream).await else {
        return;
    };
    let body = if request.target.contains("range-body") {
        b"0123456789".as_slice()
    } else {
        TUNNEL_BODY
    };
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.flush().await;
}

type HttpRecorder = Arc<Mutex<Vec<HttpRequest>>>;

async fn start_http_connect_proxy(required_auth: Option<String>) -> (u16, HttpRecorder) {
    let recorder: HttpRecorder = Arc::new(Mutex::new(Vec::new()));
    let rec = recorder.clone();
    let port = start_tcp_server(move |mut stream| {
        let rec = rec.clone();
        let required_auth = required_auth.clone();
        async move {
            let Some(request) = read_http_request(&mut stream).await else {
                return;
            };
            rec.lock().unwrap().push(request.clone());
            if let Some(required) = required_auth {
                let supplied = request
                    .headers
                    .get("proxy-authorization")
                    .map(String::as_str);
                if supplied != Some(required.as_str()) {
                    let _ = stream
                        .write_all(
                            b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"test\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await;
                    let _ = stream.shutdown().await;
                    return;
                }
            }
            if request.method != "CONNECT" {
                let _ = stream
                    .write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
                return;
            }
            if stream
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await
                .is_err()
            {
                return;
            }
            serve_tunneled_http(&mut stream).await;
        }
    })
    .await;
    (port, recorder)
}

async fn start_forwarding_http_proxy(required_auth: Option<&'static str>) -> (u16, HttpRecorder) {
    let recorder: HttpRecorder = Arc::new(Mutex::new(Vec::new()));
    let rec = recorder.clone();
    let port = start_tcp_server(move |mut stream| {
        let rec = rec.clone();
        async move {
            let Some(request) = read_http_request(&mut stream).await else {
                return;
            };
            rec.lock().unwrap().push(request.clone());
            if let Some(required) = required_auth {
                let supplied = request
                    .headers
                    .get("proxy-authorization")
                    .map(String::as_str);
                if supplied != Some(required) {
                    let _ = stream
                        .write_all(
                            b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"test\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await;
                    let _ = stream.shutdown().await;
                    return;
                }
            }
            if request.method != "CONNECT" {
                let _ = stream
                    .write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
                return;
            }
            let Ok(mut upstream) = TcpStream::connect(request.target.as_str()).await else {
                let _ = stream
                    .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
                return;
            };
            if stream
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await
                .is_err()
            {
                return;
            }
            let _ = tokio::io::copy_bidirectional(&mut stream, &mut upstream).await;
        }
    })
    .await;
    (port, recorder)
}

async fn start_raw_connect_responder(response: Vec<u8>, stall: bool) -> u16 {
    start_tcp_server(move |mut stream| {
        let response = response.clone();
        async move {
            let _ = read_http_request(&mut stream).await;
            if stall {
                tokio::time::sleep(Duration::from_secs(5)).await;
                return;
            }
            let _ = stream.write_all(&response).await;
            let _ = stream.flush().await;
            let _ = stream.shutdown().await;
        }
    })
    .await
}

#[tokio::test]
async fn http_connect_proxy_sends_authority_and_basic_auth() {
    let expected_auth = "Basic cHJveHl1c2VyOnByb3h5cGFzcw==";
    let (port, recorder) = start_http_connect_proxy(Some(expected_auth.to_string())).await;
    let client = build_client(
        proxy_network(
            ProxyKind::Http,
            "127.0.0.1",
            port,
            Some("proxyuser"),
            Some("proxypass"),
        ),
        1000,
    )
    .unwrap();
    let (status, body) = send_request(&client, "http://example.invalid:8080/file.bin")
        .await
        .unwrap();
    assert_eq!(status, 200);
    assert_eq!(body, TUNNEL_BODY);
    let requests = recorder.lock().unwrap();
    let connect = requests
        .iter()
        .find(|request| request.method == "CONNECT")
        .expect("missing CONNECT request");
    assert_eq!(connect.target, "example.invalid:8080");
    assert_eq!(
        connect.headers.get("host").map(String::as_str),
        Some("example.invalid:8080")
    );
    assert_eq!(
        connect
            .headers
            .get("proxy-authorization")
            .map(String::as_str),
        Some(expected_auth)
    );
    assert_eq!(
        connect.headers.get("user-agent").map(String::as_str),
        Some("Plexo/1.0")
    );
}

#[tokio::test]
async fn http_connect_proxy_without_credentials_omits_proxy_authorization() {
    let (port, recorder) = start_http_connect_proxy(None).await;
    let client = build_client(
        proxy_network(ProxyKind::Http, "127.0.0.1", port, None, None),
        1000,
    )
    .unwrap();
    let (status, body) = send_request(&client, "http://127.0.0.1:8080/file.bin")
        .await
        .unwrap();
    assert_eq!(status, 200);
    assert_eq!(body, TUNNEL_BODY);
    let requests = recorder.lock().unwrap();
    let connect = requests
        .iter()
        .find(|request| request.method == "CONNECT")
        .expect("missing CONNECT request");
    assert_eq!(connect.target, "127.0.0.1:8080");
    assert!(!connect.headers.contains_key("proxy-authorization"));
}

#[tokio::test]
async fn http_connect_proxy_encodes_username_only_credentials() {
    let encoded = base64::engine::general_purpose::STANDARD.encode("alice:");
    let expected = format!("Basic {encoded}");
    let (port, recorder) = start_http_connect_proxy(Some(expected.clone())).await;
    let client = build_client(
        proxy_network(ProxyKind::Http, "127.0.0.1", port, Some("alice"), None),
        1000,
    )
    .unwrap();
    send_request(&client, "http://example.invalid/file")
        .await
        .unwrap();
    let requests = recorder.lock().unwrap();
    let connect = requests
        .iter()
        .find(|request| request.method == "CONNECT")
        .expect("missing CONNECT request");
    assert_eq!(
        connect
            .headers
            .get("proxy-authorization")
            .map(String::as_str),
        Some(expected.as_str())
    );
}

#[tokio::test]
async fn http_connect_proxy_407_returns_auth_required_for_missing_or_wrong_credentials() {
    let expected = "Basic cHJveHl1c2VyOnByb3h5cGFzcw==";
    let (port, _) = start_http_connect_proxy(Some(expected.to_string())).await;
    for (username, password) in [
        (None, None),
        (Some("proxyuser"), Some("wrong")),
        (Some("proxyuser"), None),
    ] {
        let client = build_client(
            proxy_network(ProxyKind::Http, "127.0.0.1", port, username, password),
            1000,
        )
        .unwrap();
        let error = send_request(&client, "http://example.invalid/file")
            .await
            .unwrap_err();
        assert_eq!(error.code, "ERR_PROXY_AUTH_REQUIRED", "{}", error.message);
        assert!(error.message.contains("407"), "{}", error.message);
    }
}

#[tokio::test]
async fn http_connect_proxy_rejects_malformed_and_refused_responses() {
    let cases: Vec<(Vec<u8>, &str, &str)> = vec![
        (
            b"ICY 200 OK\r\n\r\n".to_vec(),
            "ERR_PROXY_ROUTE_FAILED",
            "malformed CONNECT status",
        ),
        (
            b"HTTP/1.1 OK\r\n\r\n".to_vec(),
            "ERR_PROXY_ROUTE_FAILED",
            "malformed CONNECT status",
        ),
        (
            b"HTTP/1.1 20 OK\r\n\r\n".to_vec(),
            "ERR_PROXY_ROUTE_FAILED",
            "malformed CONNECT status",
        ),
        (
            b"HTTP/1.1 2000 OK\r\n\r\n".to_vec(),
            "ERR_PROXY_ROUTE_FAILED",
            "malformed CONNECT status",
        ),
        (
            b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n".to_vec(),
            "ERR_PROXY_ROUTE_FAILED",
            "HTTP 403",
        ),
        (
            b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n".to_vec(),
            "ERR_PROXY_ROUTE_FAILED",
            "HTTP 502",
        ),
        (
            Vec::new(),
            "ERR_PROXY_ROUTE_FAILED",
            "closed the connection",
        ),
        (
            b"HTTP/1.1 200 OK\r\nX-Test: 1\r\n".to_vec(),
            "ERR_PROXY_ROUTE_FAILED",
            "closed the connection",
        ),
        (vec![b'x'; 20_000], "ERR_PROXY_ROUTE_FAILED", "too large"),
    ];
    for (response, expected_code, expected_detail) in cases {
        let port = start_raw_connect_responder(response, false).await;
        let client = build_client(
            proxy_network(ProxyKind::Http, "127.0.0.1", port, None, None),
            1000,
        )
        .unwrap();
        let error = send_request(&client, "http://example.invalid/file")
            .await
            .unwrap_err();
        assert_eq!(error.code, expected_code, "{}", error.message);
        assert!(
            error.message.contains(expected_detail),
            "expected {expected_detail:?} in {:?}",
            error.message
        );
    }
}

#[tokio::test]
async fn http_connect_proxy_times_out_when_proxy_stalls() {
    let port = start_raw_connect_responder(Vec::new(), true).await;
    let client = build_client(
        proxy_network(ProxyKind::Http, "127.0.0.1", port, None, None),
        150,
    )
    .unwrap();
    let started = Instant::now();
    let result = tokio::time::timeout(
        Duration::from_secs(2),
        send_request(&client, "http://example.invalid/file"),
    )
    .await
    .expect("CONNECT handshake did not respect the connect timeout");
    let error = result.unwrap_err();
    assert_eq!(error.code, "ERR_CONNECT_TIMEOUT", "{}", error.message);
    assert!(
        error.message.contains("CONNECT handshake timed out"),
        "{}",
        error.message
    );
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[tokio::test]
async fn http_connect_proxy_formats_ipv6_authority_with_brackets() {
    let (port, recorder) = start_http_connect_proxy(None).await;
    let client = build_client(
        proxy_network(ProxyKind::Http, "127.0.0.1", port, None, None),
        1000,
    )
    .unwrap();
    let (status, body) = send_request(&client, "http://[::1]:8443/file")
        .await
        .unwrap();
    assert_eq!(status, 200);
    assert_eq!(body, TUNNEL_BODY);
    let requests = recorder.lock().unwrap();
    let connect = requests
        .iter()
        .find(|request| request.method == "CONNECT")
        .expect("missing CONNECT request");
    assert_eq!(connect.target, "[::1]:8443");
    assert_eq!(
        connect.headers.get("host").map(String::as_str),
        Some("[::1]:8443")
    );
}

#[derive(Clone, Debug)]
struct Socks5Request {
    version: u8,
    command: u8,
    reserved: u8,
    address: SocksAddress,
    port: u16,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum SocksAddress {
    V4(Ipv4Addr),
    V6(Ipv6Addr),
    Domain(String),
    Unknown(u8),
}

#[derive(Clone, Debug)]
struct Socks5Record {
    greeting_version: u8,
    methods: Vec<u8>,
    auth_version: Option<u8>,
    username: Option<String>,
    password: Option<String>,
    request: Option<Socks5Request>,
}

type Socks5Recorder = Arc<Mutex<Vec<Socks5Record>>>;

#[derive(Clone, Copy)]
enum Socks5Mode {
    ServeSelf,
    Forward,
    Reject(u8),
}

async fn read_socks5_greeting<S: AsyncRead + Unpin>(
    stream: &mut S,
) -> std::io::Result<(u8, Vec<u8>)> {
    let mut head = [0u8; 2];
    stream.read_exact(&mut head).await?;
    let mut methods = vec![0u8; head[1] as usize];
    stream.read_exact(&mut methods).await?;
    Ok((head[0], methods))
}

async fn read_socks5_userpass<S: AsyncRead + Unpin>(
    stream: &mut S,
) -> std::io::Result<(u8, String, String)> {
    let mut head = [0u8; 2];
    stream.read_exact(&mut head).await?;
    let mut username = vec![0u8; head[1] as usize];
    stream.read_exact(&mut username).await?;
    let mut password_len = [0u8; 1];
    stream.read_exact(&mut password_len).await?;
    let mut password = vec![0u8; password_len[0] as usize];
    stream.read_exact(&mut password).await?;
    Ok((
        head[0],
        String::from_utf8_lossy(&username).into_owned(),
        String::from_utf8_lossy(&password).into_owned(),
    ))
}

async fn read_socks5_request<S: AsyncRead + Unpin>(
    stream: &mut S,
) -> std::io::Result<Socks5Request> {
    let mut head = [0u8; 4];
    stream.read_exact(&mut head).await?;
    let address = match head[3] {
        1 => {
            let mut octets = [0u8; 4];
            stream.read_exact(&mut octets).await?;
            SocksAddress::V4(Ipv4Addr::from(octets))
        }
        4 => {
            let mut octets = [0u8; 16];
            stream.read_exact(&mut octets).await?;
            SocksAddress::V6(Ipv6Addr::from(octets))
        }
        3 => {
            let mut length = [0u8; 1];
            stream.read_exact(&mut length).await?;
            let mut name = vec![0u8; length[0] as usize];
            stream.read_exact(&mut name).await?;
            SocksAddress::Domain(String::from_utf8_lossy(&name).into_owned())
        }
        other => SocksAddress::Unknown(other),
    };
    let mut port = [0u8; 2];
    stream.read_exact(&mut port).await?;
    Ok(Socks5Request {
        version: head[0],
        command: head[1],
        reserved: head[2],
        address,
        port: u16::from_be_bytes(port),
    })
}

fn socks5_success_reply(address_type: u8) -> Vec<u8> {
    let mut reply = vec![5, 0, 0];
    match address_type {
        4 => {
            reply.push(4);
            reply.extend_from_slice(&Ipv6Addr::LOCALHOST.octets());
        }
        3 => {
            reply.push(3);
            let name = b"bnd.example";
            reply.push(name.len() as u8);
            reply.extend_from_slice(name);
        }
        _ => {
            reply.push(1);
            reply.extend_from_slice(&[127, 0, 0, 1]);
        }
    }
    reply.extend_from_slice(&12345u16.to_be_bytes());
    reply
}

async fn start_socks5_proxy(
    required_auth: Option<(&'static str, &'static str)>,
    mode: Socks5Mode,
    reply_address_type: u8,
) -> (u16, Socks5Recorder) {
    let recorder: Socks5Recorder = Arc::new(Mutex::new(Vec::new()));
    let rec = recorder.clone();
    let port = start_tcp_server(move |mut stream| {
        let rec = rec.clone();
        async move {
            let Ok((version, methods)) = read_socks5_greeting(&mut stream).await else {
                return;
            };
            let mut record = Socks5Record {
                greeting_version: version,
                methods: methods.clone(),
                auth_version: None,
                username: None,
                password: None,
                request: None,
            };
            if version != 5 {
                rec.lock().unwrap().push(record);
                return;
            }
            let method = if required_auth.is_some() {
                if !methods.contains(&2) {
                    rec.lock().unwrap().push(record);
                    let _ = stream.write_all(&[5, 0xff]).await;
                    let _ = stream.shutdown().await;
                    return;
                }
                2
            } else {
                0
            };
            if stream.write_all(&[5, method]).await.is_err() {
                rec.lock().unwrap().push(record);
                return;
            }
            let _ = stream.flush().await;
            if method == 2 {
                let Ok((auth_version, username, password)) =
                    read_socks5_userpass(&mut stream).await
                else {
                    rec.lock().unwrap().push(record);
                    return;
                };
                record.auth_version = Some(auth_version);
                record.username = Some(username.clone());
                record.password = Some(password.clone());
                let ok =
                    required_auth.is_some_and(|(user, pass)| user == username && pass == password);
                let _ = stream.write_all(&[1, if ok { 0 } else { 1 }]).await;
                let _ = stream.flush().await;
                if !ok {
                    rec.lock().unwrap().push(record);
                    let _ = stream.shutdown().await;
                    return;
                }
            }
            let request = match read_socks5_request(&mut stream).await {
                Ok(request) => request,
                Err(_) => {
                    rec.lock().unwrap().push(record);
                    return;
                }
            };
            record.request = Some(request.clone());
            rec.lock().unwrap().push(record);
            match mode {
                Socks5Mode::Reject(code) => {
                    let _ = stream.write_all(&[5, code, 0, 1, 0, 0, 0, 0, 0, 0]).await;
                    let _ = stream.flush().await;
                    let _ = stream.shutdown().await;
                }
                Socks5Mode::ServeSelf => {
                    if stream
                        .write_all(&socks5_success_reply(reply_address_type))
                        .await
                        .is_err()
                    {
                        return;
                    }
                    let _ = stream.flush().await;
                    serve_tunneled_http(&mut stream).await;
                }
                Socks5Mode::Forward => {
                    let target = match &request.address {
                        SocksAddress::V4(ip) => format!("{ip}:{}", request.port),
                        SocksAddress::V6(ip) => format!("[{ip}]:{}", request.port),
                        SocksAddress::Domain(name) => format!("{name}:{}", request.port),
                        SocksAddress::Unknown(_) => {
                            let _ = stream.write_all(&[5, 8, 0, 1, 0, 0, 0, 0, 0, 0]).await;
                            return;
                        }
                    };
                    let Ok(mut upstream) = TcpStream::connect(&target).await else {
                        let _ = stream.write_all(&[5, 5, 0, 1, 0, 0, 0, 0, 0, 0]).await;
                        return;
                    };
                    if stream
                        .write_all(&socks5_success_reply(reply_address_type))
                        .await
                        .is_err()
                    {
                        return;
                    }
                    let _ = stream.flush().await;
                    let _ = tokio::io::copy_bidirectional(&mut stream, &mut upstream).await;
                }
            }
        }
    })
    .await;
    (port, recorder)
}

async fn start_socks5_greeting_responder(reply: Vec<u8>) -> (u16, Arc<Mutex<Vec<u8>>>) {
    let methods_seen = Arc::new(Mutex::new(Vec::new()));
    let seen = methods_seen.clone();
    let port = start_tcp_server(move |mut stream| {
        let reply = reply.clone();
        let seen = seen.clone();
        async move {
            let Ok((_version, methods)) = read_socks5_greeting(&mut stream).await else {
                return;
            };
            *seen.lock().unwrap() = methods;
            let _ = stream.write_all(&reply).await;
            let _ = stream.flush().await;
            let _ = stream.shutdown().await;
        }
    })
    .await;
    (port, methods_seen)
}

async fn start_socks5_post_greeting_responder(
    require_auth: bool,
    auth_reply: Vec<u8>,
    connect_reply: Vec<u8>,
) -> u16 {
    start_tcp_server(move |mut stream| {
        let auth_reply = auth_reply.clone();
        let connect_reply = connect_reply.clone();
        async move {
            let Ok((_version, _methods)) = read_socks5_greeting(&mut stream).await else {
                return;
            };
            let method = if require_auth { 2 } else { 0 };
            if stream.write_all(&[5, method]).await.is_err() {
                return;
            }
            let _ = stream.flush().await;
            if require_auth {
                if read_socks5_userpass(&mut stream).await.is_err() {
                    return;
                }
                if stream.write_all(&auth_reply).await.is_err() {
                    return;
                }
                let _ = stream.flush().await;
                if auth_reply.get(1) != Some(&0) {
                    let _ = stream.shutdown().await;
                    return;
                }
            }
            if read_socks5_request(&mut stream).await.is_err() {
                return;
            }
            let _ = stream.write_all(&connect_reply).await;
            let _ = stream.flush().await;
            let _ = stream.shutdown().await;
        }
    })
    .await
}

#[tokio::test]
async fn socks5_no_auth_supports_ipv4_destination() {
    let (port, recorder) = start_socks5_proxy(None, Socks5Mode::ServeSelf, 1).await;
    let client = build_client(
        proxy_network(ProxyKind::Socks5, "127.0.0.1", port, None, None),
        1000,
    )
    .unwrap();
    let (status, body) = send_request(&client, "http://127.0.0.1:8080/file.bin")
        .await
        .unwrap();
    assert_eq!(status, 200);
    assert_eq!(body, TUNNEL_BODY);
    let records = recorder.lock().unwrap();
    let record = records.first().expect("missing SOCKS5 connection record");
    assert_eq!(record.greeting_version, 5);
    assert_eq!(record.methods, vec![0]);
    assert!(record.auth_version.is_none());
    let request = record.request.as_ref().expect("missing SOCKS5 request");
    assert_eq!(request.version, 5);
    assert_eq!(request.command, 1);
    assert_eq!(request.reserved, 0);
    assert_eq!(request.address, SocksAddress::V4(Ipv4Addr::LOCALHOST));
    assert_eq!(request.port, 8080);
}

#[tokio::test]
async fn socks5_supports_ipv6_and_domain_destinations_and_reply_address_types() {
    for (url, expected_address, expected_port, reply_address_type) in [
        (
            "http://[::1]:8443/file.bin",
            SocksAddress::V6(Ipv6Addr::LOCALHOST),
            8443u16,
            4u8,
        ),
        (
            "http://origin.invalid:9090/file.bin",
            SocksAddress::Domain("origin.invalid".into()),
            9090,
            3,
        ),
    ] {
        let (port, recorder) =
            start_socks5_proxy(None, Socks5Mode::ServeSelf, reply_address_type).await;
        let client = build_client(
            proxy_network(ProxyKind::Socks5, "127.0.0.1", port, None, None),
            1000,
        )
        .unwrap();
        let (status, body) = send_request(&client, url).await.unwrap();
        assert_eq!(status, 200, "url {url}");
        assert_eq!(body, TUNNEL_BODY, "url {url}");
        let records = recorder.lock().unwrap();
        let request = records[0].request.as_ref().expect("missing SOCKS5 request");
        assert_eq!(request.address, expected_address, "url {url}");
        assert_eq!(request.port, expected_port, "url {url}");
    }
}

#[tokio::test]
async fn socks5_userpass_authentication_success() {
    let (port, recorder) =
        start_socks5_proxy(Some(("alice", "s3cret")), Socks5Mode::ServeSelf, 1).await;
    let client = build_client(
        proxy_network(
            ProxyKind::Socks5,
            "127.0.0.1",
            port,
            Some("alice"),
            Some("s3cret"),
        ),
        1000,
    )
    .unwrap();
    let (status, body) = send_request(&client, "http://example.invalid:8080/file")
        .await
        .unwrap();
    assert_eq!(status, 200);
    assert_eq!(body, TUNNEL_BODY);
    let records = recorder.lock().unwrap();
    let record = records.first().expect("missing SOCKS5 connection record");
    assert_eq!(record.methods, vec![0, 2]);
    assert_eq!(record.auth_version, Some(1));
    assert_eq!(record.username.as_deref(), Some("alice"));
    assert_eq!(record.password.as_deref(), Some("s3cret"));
    assert!(record.request.is_some());
}

#[tokio::test]
async fn socks5_wrong_credentials_and_missing_credentials_are_auth_errors() {
    let (port, recorder) =
        start_socks5_proxy(Some(("alice", "right")), Socks5Mode::ServeSelf, 1).await;
    let wrong = build_client(
        proxy_network(
            ProxyKind::Socks5,
            "127.0.0.1",
            port,
            Some("alice"),
            Some("wrong"),
        ),
        1000,
    )
    .unwrap();
    let error = send_request(&wrong, "http://example.invalid/file")
        .await
        .unwrap_err();
    assert_eq!(error.code, "ERR_PROXY_AUTH_REQUIRED", "{}", error.message);
    assert!(
        error.message.contains("rejected the supplied credentials"),
        "{}",
        error.message
    );
    {
        let records = recorder.lock().unwrap();
        let record = records.first().expect("missing SOCKS5 connection record");
        assert_eq!(record.username.as_deref(), Some("alice"));
        assert_eq!(record.password.as_deref(), Some("wrong"));
        assert!(record.request.is_none());
    }

    let no_credentials = build_client(
        proxy_network(ProxyKind::Socks5, "127.0.0.1", port, None, None),
        1000,
    )
    .unwrap();
    let error = send_request(&no_credentials, "http://example.invalid/file")
        .await
        .unwrap_err();
    assert_eq!(error.code, "ERR_PROXY_AUTH_REQUIRED", "{}", error.message);
    assert!(
        error
            .message
            .contains("no acceptable authentication method"),
        "{}",
        error.message
    );
}

#[tokio::test]
async fn socks5_validates_auth_method_selection_and_greeting_reply() {
    let cases: Vec<(Vec<u8>, bool, &str, &str)> = vec![
        (
            vec![5, 0xff],
            false,
            "ERR_PROXY_AUTH_REQUIRED",
            "no acceptable authentication method",
        ),
        (
            vec![5, 0xff],
            true,
            "ERR_PROXY_AUTH_REQUIRED",
            "no acceptable authentication method",
        ),
        (
            vec![5, 2],
            false,
            "ERR_PROXY_AUTH_REQUIRED",
            "requires authentication",
        ),
        (
            vec![5, 1],
            false,
            "ERR_PROXY_ROUTE_FAILED",
            "unsupported authentication method",
        ),
        (
            vec![4, 0],
            false,
            "ERR_PROXY_ROUTE_FAILED",
            "invalid version",
        ),
        (
            vec![5],
            false,
            "ERR_PROXY_ROUTE_FAILED",
            "greeting read failed",
        ),
    ];
    for (reply, with_credentials, expected_code, expected_detail) in cases {
        let (port, methods_seen) = start_socks5_greeting_responder(reply).await;
        let (username, password) = if with_credentials {
            (Some("user"), Some("pass"))
        } else {
            (None, None)
        };
        let client = build_client(
            proxy_network(ProxyKind::Socks5, "127.0.0.1", port, username, password),
            1000,
        )
        .unwrap();
        let error = send_request(&client, "http://example.invalid/file")
            .await
            .unwrap_err();
        assert_eq!(error.code, expected_code, "{}", error.message);
        assert!(
            error.message.contains(expected_detail),
            "expected {expected_detail:?} in {:?}",
            error.message
        );
        let expected_methods = if with_credentials {
            vec![0, 2]
        } else {
            vec![0]
        };
        assert_eq!(*methods_seen.lock().unwrap(), expected_methods);
    }
}

#[tokio::test]
async fn socks5_rejection_codes_map_to_proxy_errors() {
    let cases = [
        (1u8, "general SOCKS server failure"),
        (2, "connection not allowed by ruleset"),
        (3, "network unreachable"),
        (4, "host unreachable"),
        (5, "connection refused"),
        (6, "TTL expired"),
        (7, "command not supported"),
        (8, "address type not supported"),
        (0x7f, "unknown SOCKS5 error"),
    ];
    for (code, reason) in cases {
        let (port, recorder) = start_socks5_proxy(None, Socks5Mode::Reject(code), 1).await;
        let client = build_client(
            proxy_network(ProxyKind::Socks5, "127.0.0.1", port, None, None),
            1000,
        )
        .unwrap();
        let error = send_request(&client, "http://example.invalid/file")
            .await
            .unwrap_err();
        assert_eq!(error.code, "ERR_PROXY_ROUTE_FAILED", "{}", error.message);
        assert!(
            error.message.contains(reason),
            "expected {reason:?} in {:?}",
            error.message
        );
        assert!(recorder.lock().unwrap()[0].request.is_some());
    }
}

struct Socks5ReplyCase {
    require_auth: bool,
    auth_reply: Vec<u8>,
    connect_reply: Vec<u8>,
    expected_code: &'static str,
    expected_detail: &'static str,
}

#[tokio::test]
async fn socks5_validates_auth_and_connect_reply_fields() {
    let success = socks5_success_reply(1);
    let cases = vec![
        Socks5ReplyCase {
            require_auth: true,
            auth_reply: vec![5, 0],
            connect_reply: success.clone(),
            expected_code: "ERR_PROXY_ROUTE_FAILED",
            expected_detail: "invalid authentication reply version",
        },
        Socks5ReplyCase {
            require_auth: true,
            auth_reply: vec![1, 1],
            connect_reply: success,
            expected_code: "ERR_PROXY_AUTH_REQUIRED",
            expected_detail: "rejected the supplied credentials",
        },
        Socks5ReplyCase {
            require_auth: false,
            auth_reply: Vec::new(),
            connect_reply: vec![4, 0, 0, 1, 0, 0, 0, 0, 0, 0],
            expected_code: "ERR_PROXY_ROUTE_FAILED",
            expected_detail: "invalid reply version",
        },
        Socks5ReplyCase {
            require_auth: false,
            auth_reply: Vec::new(),
            connect_reply: vec![5, 0, 1, 1, 0, 0, 0, 0, 0, 0],
            expected_code: "ERR_PROXY_ROUTE_FAILED",
            expected_detail: "invalid reserved byte",
        },
        Socks5ReplyCase {
            require_auth: false,
            auth_reply: Vec::new(),
            connect_reply: vec![5, 0, 0, 5, 0, 0, 0, 0, 0, 0],
            expected_code: "ERR_PROXY_ROUTE_FAILED",
            expected_detail: "unknown address type",
        },
        Socks5ReplyCase {
            require_auth: false,
            auth_reply: Vec::new(),
            connect_reply: vec![5, 0],
            expected_code: "ERR_PROXY_ROUTE_FAILED",
            expected_detail: "connect read failed",
        },
        Socks5ReplyCase {
            require_auth: false,
            auth_reply: Vec::new(),
            connect_reply: vec![5, 0, 0, 3, 10, b'a', b'b'],
            expected_code: "ERR_PROXY_ROUTE_FAILED",
            expected_detail: "reply read failed",
        },
    ];
    for case in cases {
        let port = start_socks5_post_greeting_responder(
            case.require_auth,
            case.auth_reply,
            case.connect_reply,
        )
        .await;
        let (username, password) = if case.require_auth {
            (Some("user"), Some("pass"))
        } else {
            (None, None)
        };
        let client = build_client(
            proxy_network(ProxyKind::Socks5, "127.0.0.1", port, username, password),
            1000,
        )
        .unwrap();
        let error = send_request(&client, "http://origin.invalid/file")
            .await
            .unwrap_err();
        assert_eq!(error.code, case.expected_code, "{}", error.message);
        assert!(
            error.message.contains(case.expected_detail),
            "expected {:?} in {:?}",
            case.expected_detail,
            error.message
        );
    }
}

#[derive(Clone, Debug)]
struct Socks4Request {
    version: u8,
    command: u8,
    port: u16,
    ip: [u8; 4],
    userid: String,
    hostname: Option<String>,
}

type Socks4Recorder = Arc<Mutex<Vec<Socks4Request>>>;

async fn read_cstring<S: AsyncRead + Unpin>(
    stream: &mut S,
    limit: usize,
) -> std::io::Result<Option<String>> {
    let mut bytes = Vec::new();
    loop {
        let mut byte = [0u8; 1];
        stream.read_exact(&mut byte).await?;
        if byte[0] == 0 {
            return Ok(Some(String::from_utf8_lossy(&bytes).into_owned()));
        }
        bytes.push(byte[0]);
        if bytes.len() > limit {
            return Ok(None);
        }
    }
}

async fn start_socks4_proxy(reply: Vec<u8>, serve_tunnel: bool) -> (u16, Socks4Recorder) {
    let recorder: Socks4Recorder = Arc::new(Mutex::new(Vec::new()));
    let rec = recorder.clone();
    let port = start_tcp_server(move |mut stream| {
        let rec = rec.clone();
        let reply = reply.clone();
        async move {
            let mut head = [0u8; 8];
            if stream.read_exact(&mut head).await.is_err() {
                return;
            }
            let target_port = u16::from_be_bytes([head[2], head[3]]);
            let ip = [head[4], head[5], head[6], head[7]];
            let Ok(Some(userid)) = read_cstring(&mut stream, 4096).await else {
                return;
            };
            let hostname = if ip[0] == 0 && ip[1] == 0 && ip[2] == 0 && ip[3] != 0 {
                match read_cstring(&mut stream, 4096).await {
                    Ok(Some(hostname)) => Some(hostname),
                    _ => return,
                }
            } else {
                None
            };
            rec.lock().unwrap().push(Socks4Request {
                version: head[0],
                command: head[1],
                port: target_port,
                ip,
                userid,
                hostname,
            });
            if stream.write_all(&reply).await.is_err() {
                return;
            }
            let _ = stream.flush().await;
            if serve_tunnel {
                serve_tunneled_http(&mut stream).await;
            } else {
                let _ = stream.shutdown().await;
            }
        }
    })
    .await;
    (port, recorder)
}

#[tokio::test]
async fn socks4_ipv4_destination_and_userid() {
    let (port, recorder) = start_socks4_proxy(vec![0, 0x5a, 0, 0, 0, 0, 0, 0], true).await;
    let client = build_client(
        proxy_network(ProxyKind::Socks4, "127.0.0.1", port, Some("alice"), None),
        1000,
    )
    .unwrap();
    let (status, body) = send_request(&client, "http://127.0.0.1:8080/file.bin")
        .await
        .unwrap();
    assert_eq!(status, 200);
    assert_eq!(body, TUNNEL_BODY);
    let records = recorder.lock().unwrap();
    let request = records.first().expect("missing SOCKS4 request");
    assert_eq!(request.version, 4);
    assert_eq!(request.command, 1);
    assert_eq!(request.port, 8080);
    assert_eq!(request.ip, [127, 0, 0, 1]);
    assert_eq!(request.userid, "alice");
    assert!(request.hostname.is_none());
}

#[tokio::test]
async fn socks4a_sends_hostname_destination() {
    let (port, recorder) = start_socks4_proxy(vec![0, 0x5a, 0, 0, 0, 0, 0, 0], true).await;
    let client = build_client(
        proxy_network(ProxyKind::Socks4, "127.0.0.1", port, None, None),
        1000,
    )
    .unwrap();
    let (status, body) = send_request(&client, "http://origin.invalid:9090/file.bin")
        .await
        .unwrap();
    assert_eq!(status, 200);
    assert_eq!(body, TUNNEL_BODY);
    let records = recorder.lock().unwrap();
    let request = records.first().expect("missing SOCKS4a request");
    assert_eq!(request.version, 4);
    assert_eq!(request.command, 1);
    assert_eq!(request.port, 9090);
    assert_eq!(request.ip, [0, 0, 0, 1]);
    assert_eq!(request.userid, "");
    assert_eq!(request.hostname.as_deref(), Some("origin.invalid"));
}

#[tokio::test]
async fn socks4_rejections_and_malformed_replies_are_reported() {
    for (code, reason) in [
        (0x5bu8, "request rejected or failed"),
        (0x5c, "client is not running identd"),
        (0x5d, "identd could not confirm the user id"),
        (0x59, "unknown error"),
    ] {
        let (port, recorder) = start_socks4_proxy(vec![0, code, 0, 0, 0, 0, 0, 0], false).await;
        let client = build_client(
            proxy_network(ProxyKind::Socks4, "127.0.0.1", port, None, None),
            1000,
        )
        .unwrap();
        let error = send_request(&client, "http://127.0.0.1:8080/file")
            .await
            .unwrap_err();
        assert_eq!(error.code, "ERR_PROXY_ROUTE_FAILED", "{}", error.message);
        assert!(
            error.message.contains(reason),
            "expected {reason:?} in {:?}",
            error.message
        );
        assert_eq!(recorder.lock().unwrap().len(), 1);
    }

    // Invalid reply version with a success code must not be treated as success.
    let (port, _) = start_socks4_proxy(vec![4, 0x5a, 0, 0, 0, 0, 0, 0], false).await;
    let client = build_client(
        proxy_network(ProxyKind::Socks4, "127.0.0.1", port, None, None),
        1000,
    )
    .unwrap();
    let error = send_request(&client, "http://127.0.0.1:8080/file")
        .await
        .unwrap_err();
    assert_eq!(error.code, "ERR_PROXY_ROUTE_FAILED", "{}", error.message);
    assert!(
        error.message.contains("invalid reply version"),
        "{}",
        error.message
    );

    // Truncated reply before the 8-byte fixed header completes.
    let (port, _) = start_socks4_proxy(vec![0, 0x5a, 0, 0], false).await;
    let client = build_client(
        proxy_network(ProxyKind::Socks4, "127.0.0.1", port, None, None),
        1000,
    )
    .unwrap();
    let error = send_request(&client, "http://127.0.0.1:8080/file")
        .await
        .unwrap_err();
    assert_eq!(error.code, "ERR_PROXY_ROUTE_FAILED", "{}", error.message);
    assert!(
        error.message.contains("SOCKS4 read failed"),
        "{}",
        error.message
    );
}

#[tokio::test]
async fn socks4_rejects_ipv6_destinations_before_sending_a_request() {
    let (port, recorder) = start_socks4_proxy(vec![0, 0x5a, 0, 0, 0, 0, 0, 0], false).await;
    let client = build_client(
        proxy_network(ProxyKind::Socks4, "127.0.0.1", port, None, None),
        1000,
    )
    .unwrap();
    let error = send_request(&client, "http://[::1]:8080/file")
        .await
        .unwrap_err();
    assert_eq!(error.code, "ERR_PROXY_ROUTE_FAILED", "{}", error.message);
    assert!(
        error.message.contains("does not support IPv6"),
        "{}",
        error.message
    );
    assert!(recorder.lock().unwrap().is_empty());
}

#[tokio::test]
async fn proxy_configuration_validation_rejects_bad_hosts_ports_and_credentials() {
    let invalid = vec![
        proxy_network(ProxyKind::Http, "", 8080, None, None),
        proxy_network(ProxyKind::Http, "bad host", 8080, None, None),
        proxy_network(ProxyKind::Http, "bad\r\nhost", 8080, None, None),
        proxy_network(ProxyKind::Http, &"a".repeat(256), 8080, None, None),
        proxy_network(ProxyKind::Http, "127.0.0.1", 0, None, None),
        proxy_network(
            ProxyKind::Http,
            "127.0.0.1",
            8080,
            Some("user\r\nX-Injected: 1"),
            None,
        ),
        proxy_network(
            ProxyKind::Http,
            "127.0.0.1",
            8080,
            None,
            Some(&"p".repeat(1025)),
        ),
        proxy_network(
            ProxyKind::Socks4,
            "127.0.0.1",
            1080,
            Some(&"u".repeat(256)),
            None,
        ),
        proxy_network(
            ProxyKind::Socks5,
            "127.0.0.1",
            1080,
            Some(&"u".repeat(256)),
            None,
        ),
        proxy_network(
            ProxyKind::Socks5,
            "127.0.0.1",
            1080,
            Some("user"),
            Some(&"p".repeat(256)),
        ),
    ];
    for network in invalid {
        let error = match build_client(network, 1000) {
            Ok(_) => panic!("expected invalid proxy configuration to be rejected"),
            Err(error) => error,
        };
        assert_eq!(error.code, "ERR_INVALID_REQUEST", "{}", error.message);
    }

    // HTTP Basic credentials may be longer than the 255-byte SOCKS limit.
    let long_basic = build_client(
        proxy_network(
            ProxyKind::Http,
            "127.0.0.1",
            8080,
            Some(&"u".repeat(300)),
            Some(&"p".repeat(300)),
        ),
        1000,
    );
    assert!(long_basic.is_ok());
}

#[tokio::test]
async fn destination_port_zero_is_rejected_before_connecting() {
    let (port, recorder) = start_http_connect_proxy(None).await;
    let client = build_client(
        proxy_network(ProxyKind::Http, "127.0.0.1", port, None, None),
        1000,
    )
    .unwrap();
    let error = send_request(&client, "http://127.0.0.1:0/file")
        .await
        .unwrap_err();
    assert_eq!(error.code, "ERR_INVALID_URL", "{}", error.message);
    assert!(error.message.contains("port"), "{}", error.message);
    assert!(recorder.lock().unwrap().is_empty());

    let direct = build_client(NetworkConfig::direct("direct", None), 1000).unwrap();
    let error = send_request(&direct, "http://127.0.0.1:0/file")
        .await
        .unwrap_err();
    assert_eq!(error.code, "ERR_INVALID_URL", "{}", error.message);
}

#[allow(deprecated)]
fn test_tls_acceptor() -> tokio_rustls::TlsAcceptor {
    let cert_der = base64::engine::general_purpose::STANDARD
        .decode(TEST_CERT_DER_B64)
        .unwrap();
    let key_der = base64::engine::general_purpose::STANDARD
        .decode(TEST_KEY_DER_B64)
        .unwrap();
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(cert_der)],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key_der)),
        )
        .unwrap();
    tokio_rustls::TlsAcceptor::from(Arc::new(config))
}

async fn start_tls_proxy() -> (u16, Arc<AtomicUsize>) {
    let acceptor = test_tls_acceptor();
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_handler = attempts.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            attempts_handler.fetch_add(1, Ordering::SeqCst);
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                // The client must abort the handshake because the test certificate is self-signed.
                let _ = acceptor.accept(stream).await;
            });
        }
    });
    (port, attempts)
}

#[tokio::test]
async fn https_proxy_rejects_untrusted_self_signed_certificate() {
    let (port, attempts) = start_tls_proxy().await;
    let client = build_client(
        proxy_network(ProxyKind::Https, "127.0.0.1", port, None, None),
        1000,
    )
    .unwrap();
    let result = tokio::time::timeout(
        Duration::from_secs(3),
        send_request(&client, "http://example.invalid/file"),
    )
    .await
    .expect("TLS proxy handshake hung");
    let error = result.unwrap_err();
    assert_eq!(error.code, "ERR_TLS_VERIFICATION", "{}", error.message);
    assert!(
        error
            .message
            .contains("TLS handshake with HTTPS proxy failed"),
        "{}",
        error.message
    );
    assert!(attempts.load(Ordering::SeqCst) >= 1);
}

#[tokio::test]
async fn https_proxy_handshake_times_out() {
    let port = start_tcp_server(|mut stream| async move {
        let mut buffer = [0u8; 1024];
        let _ = stream.read(&mut buffer).await;
        tokio::time::sleep(Duration::from_secs(5)).await;
    })
    .await;
    let client = build_client(
        proxy_network(ProxyKind::Https, "127.0.0.1", port, None, None),
        150,
    )
    .unwrap();
    let started = Instant::now();
    let result = tokio::time::timeout(
        Duration::from_secs(2),
        send_request(&client, "http://example.invalid/file"),
    )
    .await
    .expect("TLS proxy handshake did not respect the connect timeout");
    let error = result.unwrap_err();
    assert_eq!(error.code, "ERR_CONNECT_TIMEOUT", "{}", error.message);
    assert!(
        error
            .message
            .contains("TLS handshake with HTTPS proxy timed out"),
        "{}",
        error.message
    );
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[tokio::test]
async fn https_proxy_maps_non_tls_garbage_to_proxy_error() {
    let port = start_tcp_server(|mut stream| async move {
        let mut buffer = [0u8; 512];
        let _ = stream.read(&mut buffer).await;
        let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n").await;
        let _ = stream.flush().await;
        let _ = stream.shutdown().await;
    })
    .await;
    let client = build_client(
        proxy_network(ProxyKind::Https, "127.0.0.1", port, None, None),
        1000,
    )
    .unwrap();
    let error = send_request(&client, "http://example.invalid/file")
        .await
        .unwrap_err();
    assert_eq!(error.code, "ERR_PROXY_ROUTE_FAILED", "{}", error.message);
    assert!(
        error
            .message
            .contains("TLS handshake with HTTPS proxy failed"),
        "{}",
        error.message
    );
}

#[tokio::test]
async fn https_proxy_accepts_bracketed_ipv6_host_for_tls_validation() {
    let Ok(listener) = TcpListener::bind("[::1]:0").await else {
        eprintln!("skipping IPv6 HTTPS proxy test: ::1 loopback is unavailable");
        return;
    };
    let port = listener.local_addr().unwrap().port();
    let acceptor = test_tls_acceptor();
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_handler = attempts.clone();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            attempts_handler.fetch_add(1, Ordering::SeqCst);
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let _ = acceptor.accept(stream).await;
            });
        }
    });
    let client = build_client(
        proxy_network(ProxyKind::Https, "[::1]", port, None, None),
        1000,
    )
    .unwrap();
    let result = tokio::time::timeout(
        Duration::from_secs(3),
        send_request(&client, "http://example.invalid/file"),
    )
    .await
    .expect("TLS proxy handshake hung");
    let error = result.unwrap_err();
    assert_eq!(error.code, "ERR_TLS_VERIFICATION", "{}", error.message);
    assert!(
        !error.message.contains("is not valid for TLS"),
        "bracketed IPv6 host was rejected before the handshake: {}",
        error.message
    );
    assert!(
        attempts.load(Ordering::SeqCst) >= 1,
        "IPv6 proxy never received a TLS connection"
    );
}

fn parse_range(value: &str, total: u64) -> Option<(u64, u64)> {
    let spec = value.trim().strip_prefix("bytes=")?;
    let (start_raw, end_raw) = spec.split_once('-')?;
    let start: u64 = start_raw.trim().parse().ok()?;
    let end = if end_raw.trim().is_empty() {
        total.checked_sub(1)?
    } else {
        end_raw
            .trim()
            .parse::<u64>()
            .ok()?
            .min(total.saturating_sub(1))
    };
    if start > end || start >= total {
        return None;
    }
    Some((start, end))
}

async fn start_file_origin(data: Vec<u8>) -> u16 {
    start_tcp_server(move |mut stream| {
        let data = data.clone();
        async move {
            let Some(request) = read_http_request(&mut stream).await else {
                return;
            };
            let (status, reason, start, end) = match request.headers.get("range") {
                Some(value) => match parse_range(value, data.len() as u64) {
                    Some((start, end)) => (206u16, "Partial Content", start, end),
                    None => (416u16, "Range Not Satisfiable", 0, 0),
                },
                None => (
                    200u16,
                    "OK",
                    0u64,
                    data.len().saturating_sub(1) as u64,
                ),
            };
            let body: &[u8] = if status == 416 || data.is_empty() {
                &[]
            } else {
                &data[start as usize..=end as usize]
            };
            let mut head = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/octet-stream\r\nAccept-Ranges: bytes\r\nETag: \"v1\"\r\nContent-Length: {}\r\nConnection: close\r\n",
                body.len()
            );
            if status == 206 {
                head.push_str(&format!(
                    "Content-Range: bytes {start}-{end}/{}\r\n",
                    data.len()
                ));
            } else if status == 416 {
                head.push_str(&format!("Content-Range: bytes */{}\r\n", data.len()));
            }
            head.push_str("\r\n");
            let _ = stream.write_all(head.as_bytes()).await;
            let _ = stream.write_all(body).await;
            let _ = stream.flush().await;
        }
    })
    .await
}

fn base_request(url: &str, staging: &Path) -> DownloadRequest {
    let mut request = DownloadRequest::new(url, staging.to_path_buf(), 1);
    request.connect_timeout_ms = 2_000;
    request.stall_timeout_ms = 3_000;
    request.max_retries = 1;
    request.retry_base_ms = 5;
    request.max_redirects = 5;
    request.checkpoint_interval_ms = 150;
    request
}

async fn run_to_end(
    request: DownloadRequest,
) -> (Result<DownloadResult, HttpError>, DownloadSnapshot) {
    let (_control_tx, control_rx) = watch::channel(ControlSignal::Run);
    let (progress_tx, progress_rx) = watch::channel(DownloadSnapshot::default());
    let result = download(request, control_rx, progress_tx).await;
    let snapshot = progress_rx.borrow().clone();
    (result, snapshot)
}

#[tokio::test]
async fn engine_downloads_through_http_proxy_network() {
    let dir = temp_dir("engine-http-proxy");
    let data = sample_data(180_000, 21);
    let expected = sha256_hex(&data);
    let origin_port = start_file_origin(data).await;
    let auth = "Basic cHJveHl1c2VyOnByb3h5cGFzcw==";
    let (proxy_port, recorder) = start_forwarding_http_proxy(Some(auth)).await;
    let staging = dir.join("file.part");
    let mut request = base_request(
        &format!("http://127.0.0.1:{origin_port}/file.bin"),
        &staging,
    );
    request.networks = vec![proxy_network(
        ProxyKind::Http,
        "127.0.0.1",
        proxy_port,
        Some("proxyuser"),
        Some("proxypass"),
    )];
    let (result, snapshot) = run_to_end(request).await;
    let result = result.unwrap();
    assert_eq!(result.bytes, 180_000);
    assert_eq!(snapshot.status, "completed");
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    let requests = recorder.lock().unwrap();
    assert!(!requests.is_empty(), "proxy was never contacted");
    assert!(requests.iter().all(|request| {
        request.method == "CONNECT"
            && request.target == format!("127.0.0.1:{origin_port}")
            && request
                .headers
                .get("proxy-authorization")
                .map(String::as_str)
                == Some(auth)
    }));
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn engine_downloads_through_socks5_proxy_network_with_auth() {
    let dir = temp_dir("engine-socks5-proxy");
    let data = sample_data(190_000, 22);
    let expected = sha256_hex(&data);
    let origin_port = start_file_origin(data).await;
    let (proxy_port, recorder) =
        start_socks5_proxy(Some(("proxyuser", "proxypass")), Socks5Mode::Forward, 1).await;
    let staging = dir.join("file.part");
    let mut request = base_request(
        &format!("http://127.0.0.1:{origin_port}/file.bin"),
        &staging,
    );
    request.networks = vec![proxy_network(
        ProxyKind::Socks5,
        "127.0.0.1",
        proxy_port,
        Some("proxyuser"),
        Some("proxypass"),
    )];
    let (result, snapshot) = run_to_end(request).await;
    let result = result.unwrap();
    assert_eq!(result.bytes, 190_000);
    assert_eq!(snapshot.status, "completed");
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    let records = recorder.lock().unwrap();
    assert!(!records.is_empty(), "proxy was never contacted");
    assert!(records.iter().all(|record| {
        record.auth_version == Some(1)
            && record.username.as_deref() == Some("proxyuser")
            && record.password.as_deref() == Some("proxypass")
            && record.request.as_ref().is_some_and(|request| {
                request.version == 5
                    && request.command == 1
                    && request.address == SocksAddress::V4(Ipv4Addr::LOCALHOST)
                    && request.port == origin_port
            })
    }));
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn engine_loopback_proxy_works_when_network_has_lan_source_address() {
    let dir = temp_dir("engine-loopback-proxy-lan-source");
    let data = sample_data(64_000, 29);
    let expected = sha256_hex(&data);
    let origin_port = start_file_origin(data).await;
    let (proxy_port, recorder) = start_socks5_proxy(None, Socks5Mode::Forward, 1).await;
    let staging = dir.join("file.part");
    let mut request = base_request(
        &format!("http://127.0.0.1:{origin_port}/file.bin"),
        &staging,
    );
    let mut net = proxy_network(ProxyKind::Socks5, "127.0.0.1", proxy_port, None, None);
    // Simulate a real Windows/Linux adapter whose local address is a LAN/IPv6 address while
    // routing through a mixed local proxy on 127.0.0.1:10808.
    net.local_address = Some("2001:db8::10".into());
    net.family = Some(plexo_network::IpFamily::V6);
    request.networks = vec![net];
    let (result, snapshot) = run_to_end(request).await;
    let result = result.unwrap();
    assert_eq!(result.bytes, 64_000);
    assert_eq!(snapshot.status, "completed");
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    assert!(!recorder.lock().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(dir);
}
