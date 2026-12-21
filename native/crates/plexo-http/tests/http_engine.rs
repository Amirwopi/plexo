use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use plexo_http::{
    BrowserContext, BrowserCookie, ControlSignal, DownloadRequest, DownloadResult,
    DownloadSnapshot, HeaderPair, HttpError, NetworkConfig, ProxyConfig, ProxyKind, download,
    download_with_rate,
};
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::watch,
};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "plexo-http-test-{name}-{}-{}",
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

#[derive(Clone, Debug)]
struct TestRequest {
    path: String,
    headers: HashMap<String, String>,
    #[allow(dead_code)]
    connection_index: usize,
}

#[derive(Clone, Debug)]
struct TestResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    chunk_size: usize,
    chunk_delay_ms: u64,
    disconnect_after: Option<usize>,
    omit_content_length: bool,
    content_length_override: Option<u64>,
    delay_before_headers_ms: u64,
    stall_after_bytes: Option<usize>,
}

impl TestResponse {
    fn new(status: u16, body: Vec<u8>) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body,
            chunk_size: 64 * 1024,
            chunk_delay_ms: 0,
            disconnect_after: None,
            omit_content_length: false,
            content_length_override: None,
            delay_before_headers_ms: 0,
            stall_after_bytes: None,
        }
    }

    fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_string(), value.into()));
        self
    }
}

type Handler = Arc<dyn Fn(&TestRequest) -> TestResponse + Send + Sync>;

async fn start_server(
    handler: impl Fn(&TestRequest) -> TestResponse + Send + Sync + 'static,
) -> (String, u16, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let counter = Arc::new(AtomicUsize::new(0));
    let handler: Handler = Arc::new(handler);
    let counter_clone = counter.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let index = counter_clone.fetch_add(1, Ordering::SeqCst);
            let handler = handler.clone();
            tokio::spawn(async move {
                let _ = handle_connection(&mut stream, index, handler).await;
            });
        }
    });
    (format!("http://{addr}"), addr.port(), counter)
}

async fn read_request(stream: &mut TcpStream, connection_index: usize) -> Option<TestRequest> {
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
    let _method = parts.next()?;
    let path = parts.next()?.to_string();
    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    Some(TestRequest {
        path,
        headers,
        connection_index,
    })
}

async fn handle_connection(
    stream: &mut TcpStream,
    connection_index: usize,
    handler: Handler,
) -> std::io::Result<()> {
    let Some(request) = read_request(stream, connection_index).await else {
        return Ok(());
    };
    let response = handler(&request);
    if response.delay_before_headers_ms > 0 {
        tokio::time::sleep(Duration::from_millis(response.delay_before_headers_ms)).await;
    }
    let reason = match response.status {
        200 => "OK",
        204 => "No Content",
        206 => "Partial Content",
        301 => "Moved Permanently",
        302 => "Found",
        403 => "Forbidden",
        404 => "Not Found",
        416 => "Range Not Satisfiable",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Status",
    };
    let mut head = format!("HTTP/1.1 {} {reason}\r\n", response.status);
    let has_length = response
        .headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("content-length"));
    for (name, value) in &response.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    if !has_length && !response.omit_content_length {
        let length = response
            .content_length_override
            .unwrap_or(response.body.len() as u64);
        head.push_str(&format!("Content-Length: {length}\r\n"));
    }
    head.push_str("Connection: close\r\n\r\n");
    stream.write_all(head.as_bytes()).await?;
    stream.flush().await?;
    let limit = response
        .disconnect_after
        .unwrap_or(response.body.len())
        .min(response.body.len());
    let chunk_size = response.chunk_size.max(1);
    let mut written = 0usize;
    while written < limit {
        if response
            .stall_after_bytes
            .is_some_and(|threshold| written >= threshold)
        {
            tokio::time::sleep(Duration::from_secs(5)).await;
            return Ok(());
        }
        let end = (written + chunk_size).min(limit);
        stream.write_all(&response.body[written..end]).await?;
        stream.flush().await?;
        written = end;
        if response.chunk_delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(response.chunk_delay_ms)).await;
        }
    }
    Ok(())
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

fn file_response(
    data: &[u8],
    request: &TestRequest,
    support_ranges: bool,
    etag: Option<&str>,
    last_modified: Option<&str>,
) -> TestResponse {
    let mut headers = Vec::new();
    if let Some(etag) = etag {
        headers.push(("ETag".to_string(), etag.to_string()));
    }
    if let Some(last_modified) = last_modified {
        headers.push(("Last-Modified".to_string(), last_modified.to_string()));
    }
    headers.push((
        "Content-Type".to_string(),
        "application/octet-stream".to_string(),
    ));
    if support_ranges {
        headers.push(("Accept-Ranges".to_string(), "bytes".to_string()));
    }
    let range = request.headers.get("range");
    if !support_ranges || range.is_none() {
        let mut response = TestResponse::new(200, data.to_vec());
        response.headers = headers;
        return response;
    }
    let range_value = range.unwrap();
    match parse_range(range_value, data.len() as u64) {
        Some((start, end)) => {
            headers.push((
                "Content-Range".to_string(),
                format!("bytes {start}-{end}/{}", data.len()),
            ));
            let mut response = TestResponse::new(206, data[start as usize..=end as usize].to_vec());
            response.headers = headers;
            response
        }
        None => {
            headers.push((
                "Content-Range".to_string(),
                format!("bytes */{}", data.len()),
            ));
            let mut response = TestResponse::new(416, Vec::new());
            response.headers = headers;
            response
        }
    }
}

fn is_probe_request(request: &TestRequest) -> bool {
    request
        .headers
        .get("range")
        .is_some_and(|value| value == "bytes=0-1023" || value == "bytes=1024-2047")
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
async fn downloads_normal_file_and_validates_hash() {
    let dir = temp_dir("normal");
    let data = sample_data(200_000, 1);
    let expected = sha256_hex(&data);
    let (base, _, _) =
        start_server(move |request| file_response(&data, request, false, Some("\"v1\""), None))
            .await;
    let staging = dir.join("normal.part");
    let request = base_request(&format!("{base}/file.bin"), &staging);
    let (result, snapshot) = run_to_end(request).await;
    let result = result.unwrap();
    assert_eq!(result.bytes, 200_000);
    assert!(!result.supports_ranges);
    assert_eq!(snapshot.status, "completed");
    let written = std::fs::read(&staging).unwrap();
    assert_eq!(sha256_hex(&written), expected);
    assert_eq!(result.sha256, None);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn finalize_publishes_to_destination_without_overwriting() {
    let dir = temp_dir("finalize");
    let data = sample_data(90_000, 2);
    let expected = sha256_hex(&data);
    let (base, _, _) =
        start_server(move |request| file_response(&data, request, true, Some("\"f\""), None)).await;
    let staging = dir.join("file.part");
    let destination = dir.join("file.bin");
    let mut request = base_request(&format!("{base}/file.bin"), &staging);
    request.finalize = true;
    request.destination_path = Some(destination.clone());
    let (result, _) = run_to_end(request).await;
    let result = result.unwrap();
    assert_eq!(
        result.final_path.as_deref(),
        Some(destination.to_string_lossy().as_ref())
    );
    assert!(!staging.exists());
    assert_eq!(sha256_hex(&std::fs::read(&destination).unwrap()), expected);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn downloads_large_segmented_file_with_multiple_connections() {
    let dir = temp_dir("segmented");
    let data = sample_data(5 * 1024 * 1024 + 12345, 3);
    let total_len = data.len() as u64;
    let expected = sha256_hex(&data);
    let (base, _, _) =
        start_server(move |request| file_response(&data, request, true, Some("\"large\""), None))
            .await;
    let staging = dir.join("large.part");
    let mut request = base_request(&format!("{base}/large.bin"), &staging);
    request.max_connections = 3;
    let (result, snapshot) = run_to_end(request).await;
    let result = result.unwrap();
    assert!(result.supports_ranges);
    assert_eq!(result.bytes, total_len);
    assert_eq!(snapshot.status, "completed");
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn empty_file_via_416_and_via_200() {
    for support_ranges in [true, false] {
        let dir = temp_dir("empty");
        let data: Vec<u8> = Vec::new();
        let (base, _, _) =
            start_server(move |request| file_response(&data, request, support_ranges, None, None))
                .await;
        let staging = dir.join("empty.part");
        let request = base_request(&format!("{base}/empty.bin"), &staging);
        let (result, snapshot) = run_to_end(request).await;
        let result = result.unwrap();
        assert_eq!(result.bytes, 0);
        assert_eq!(result.total, Some(0));
        assert_eq!(snapshot.status, "completed");
        assert_eq!(std::fs::read(&staging).unwrap().len(), 0);
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[tokio::test]
async fn follows_redirects_and_rejects_loops() {
    let dir = temp_dir("redirect");
    let data = sample_data(40_000, 4);
    let expected = sha256_hex(&data);
    let (base, _, _) = start_server(move |request| match request.path.as_str() {
        "/start" => TestResponse::new(302, Vec::new()).header("Location", "/final"),
        "/final" => file_response(&data, request, false, None, None),
        "/loop-a" => TestResponse::new(302, Vec::new()).header("Location", "/loop-b"),
        "/loop-b" => TestResponse::new(302, Vec::new()).header("Location", "/loop-a"),
        _ => TestResponse::new(404, Vec::new()),
    })
    .await;
    let staging = dir.join("redirect.part");
    let request = base_request(&format!("{base}/start"), &staging);
    let (result, _) = run_to_end(request).await;
    assert_eq!(result.unwrap().bytes, 40_000);
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);

    let loop_staging = dir.join("loop.part");
    let mut loop_request = base_request(&format!("{base}/loop-a"), &loop_staging);
    loop_request.max_redirects = 3;
    loop_request.max_retries = 0;
    let (result, _) = run_to_end(loop_request).await;
    assert_eq!(result.unwrap_err().code, "ERR_TOO_MANY_REDIRECTS");
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn http_errors_and_html_pages_are_rejected() {
    let dir = temp_dir("errors");
    let (base, _, _) = start_server(move |request| match request.path.as_str() {
        "/missing" => TestResponse::new(404, b"not here".to_vec()),
        "/html" => TestResponse::new(200, b"<!doctype html><html>login</html>".to_vec())
            .header("Content-Type", "text/html; charset=utf-8"),
        "/html-sniff" => TestResponse::new(200, b"<html><body>login</body></html>".to_vec())
            .header("Content-Type", "text/plain"),
        _ => TestResponse::new(500, Vec::new()),
    })
    .await;
    for (path, code) in [
        ("/missing", "ERR_HTTP_STATUS"),
        ("/html", "ERR_HTML_RESPONSE"),
        ("/html-sniff", "ERR_HTML_RESPONSE"),
    ] {
        let staging = dir.join(format!("{}.part", path.trim_start_matches('/')));
        let mut request = base_request(&format!("{base}{path}"), &staging);
        request.max_retries = 0;
        let (result, _) = run_to_end(request).await;
        assert_eq!(result.unwrap_err().code, code, "path {path}");
        assert!(!staging.exists() || std::fs::read(&staging).unwrap().is_empty());
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn server_ignoring_range_falls_back_to_single_connection() {
    let dir = temp_dir("ignore-range");
    let data = sample_data(5 * 1024 * 1024, 5);
    let expected = sha256_hex(&data);
    let data_for_handler = data.clone();
    let (base, _, _) = start_server(move |request| {
        let is_probe = is_probe_request(request);
        if is_probe {
            file_response(&data_for_handler, request, true, Some("\"v1\""), None)
        } else if request.headers.contains_key("range") {
            // Ignore the Range header and return the whole file.
            file_response(&data_for_handler, request, false, Some("\"v1\""), None)
        } else {
            file_response(&data_for_handler, request, false, Some("\"v1\""), None)
        }
    })
    .await;
    let staging = dir.join("fallback.part");
    let mut request = base_request(&format!("{base}/file"), &staging);
    request.max_connections = 2;
    let (result, _) = run_to_end(request).await;
    let result = result.unwrap();
    assert!(!result.supports_ranges);
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    let meta_path = plexo_storage::default_metadata_path(&staging);
    let meta = plexo_storage::load_metadata(&meta_path).unwrap().unwrap();
    assert_eq!(meta.blocks.len(), 1);
    assert_eq!(meta.blocks[0].range_end, None);
    assert!(meta.complete);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn range_416_and_invalid_content_range_fall_back_to_single() {
    let data = sample_data(5 * 1024 * 1024, 6);
    let expected = sha256_hex(&data);
    for mode in ["416", "malformed"] {
        let dir = temp_dir("fallback");
        let data_for_handler = data.clone();
        let (base, _, _) = start_server(move |request| {
            let is_probe = is_probe_request(request);
            if is_probe {
                file_response(&data_for_handler, request, true, Some("\"v1\""), None)
            } else if request.headers.contains_key("range") {
                if mode == "416" {
                    TestResponse::new(416, Vec::new()).header(
                        "Content-Range",
                        format!("bytes */{}", data_for_handler.len()),
                    )
                } else {
                    let mut response = TestResponse::new(206, data_for_handler[..100].to_vec());
                    response.headers.push((
                        "Content-Range".to_string(),
                        format!("bytes 5-104/{}", data_for_handler.len()),
                    ));
                    response
                }
            } else {
                file_response(&data_for_handler, request, false, Some("\"v1\""), None)
            }
        })
        .await;
        let staging = dir.join("fallback.part");
        let mut request = base_request(&format!("{base}/file"), &staging);
        request.max_connections = 2;
        let (result, _) = run_to_end(request).await;
        let result = result.unwrap();
        assert!(!result.supports_ranges, "mode {mode}");
        assert_eq!(
            sha256_hex(&std::fs::read(&staging).unwrap()),
            expected,
            "mode {mode}"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[tokio::test]
async fn incorrect_content_length_is_rejected() {
    let dir = temp_dir("length");
    let (base, _, _) = start_server(move |_request| {
        let mut response = TestResponse::new(200, sample_data(50, 7));
        response.content_length_override = Some(100);
        response
    })
    .await;
    let staging = dir.join("length.part");
    let mut request = base_request(&format!("{base}/file"), &staging);
    request.max_retries = 0;
    let (result, snapshot) = run_to_end(request).await;
    let error = result.unwrap_err();
    assert!(
        matches!(error.code.as_str(), "ERR_LENGTH_MISMATCH" | "ERR_NETWORK"),
        "unexpected error {error}"
    );
    assert_eq!(snapshot.status, "error");
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn retries_transient_status_and_resumes_after_disconnect() {
    let dir = temp_dir("retry");
    let data = sample_data(5 * 1024 * 1024 + 99, 8);
    let expected = sha256_hex(&data);
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_handler = attempts.clone();
    let data_handler = data.clone();
    let (base, _, _) = start_server(move |request| {
        let is_probe = is_probe_request(request);
        if is_probe {
            return file_response(&data_handler, request, true, Some("\"v1\""), None);
        }
        let attempt = attempts_handler.fetch_add(1, Ordering::SeqCst);
        if attempt == 0 {
            return TestResponse::new(503, Vec::new()).header("Retry-After", "0");
        }
        if attempt == 1 {
            let mut response = file_response(&data_handler, request, true, Some("\"v1\""), None);
            let cut = response.body.len() / 2;
            response.disconnect_after = Some(cut);
            return response;
        }
        file_response(&data_handler, request, true, Some("\"v1\""), None)
    })
    .await;
    let staging = dir.join("retry.part");
    let mut request = base_request(&format!("{base}/file"), &staging);
    request.max_connections = 2;
    request.max_retries = 4;
    request.retry_base_ms = 10;
    let (result, snapshot) = run_to_end(request).await;
    let result = result.unwrap();
    assert_eq!(result.bytes, data.len() as u64);
    assert!(result.retries >= 1);
    assert!(snapshot.retries >= 1);
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn busy_server_with_retry_after_is_bounded_by_the_grace_window() {
    let dir = temp_dir("busy-bounded");
    let data = sample_data(512 * 1024, 21);
    let data_handler = data.clone();
    let chunk_requests = Arc::new(AtomicUsize::new(0));
    let chunk_handler = chunk_requests.clone();
    let (base, _, _) = start_server(move |request| {
        if is_probe_request(request) || !request.headers.contains_key("range") {
            return file_response(&data_handler, request, true, Some("\"v1\""), None);
        }
        chunk_handler.fetch_add(1, Ordering::SeqCst);
        TestResponse::new(503, Vec::new()).header("Retry-After", "1")
    })
    .await;
    let staging = dir.join("busy.part");
    let mut request = base_request(&format!("{base}/file"), &staging);
    request.max_connections = 1;
    request.max_retries = 1;
    request.retry_base_ms = 10;
    // Wait out the first busy answer, then treat the next one after the tiny grace window as a
    // persistent refusal instead of looping forever.
    request.server_busy_for_ms = 50;
    let started = std::time::Instant::now();
    let (result, snapshot) = tokio::time::timeout(Duration::from_secs(5), run_to_end(request))
        .await
        .expect("a server that stays busy looped forever");
    let error = result.unwrap_err();
    assert_eq!(error.code, "ERR_HTTP_STATUS", "unexpected error {error}");
    assert!(error.message.contains("503"));
    assert_eq!(snapshot.status, "error");
    assert!(started.elapsed() < Duration::from_secs(4));
    assert!(
        chunk_requests.load(Ordering::SeqCst) >= 2,
        "the busy answer was not retried once"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn stall_timeout_returns_structured_error() {
    let dir = temp_dir("timeout");
    let data = sample_data(5 * 1024 * 1024, 9);
    let (base, _, _) = start_server(move |request| {
        let is_probe = is_probe_request(request);
        if is_probe {
            return file_response(&data, request, true, Some("\"v1\""), None);
        }
        let mut response = file_response(&data, request, true, Some("\"v1\""), None);
        response.stall_after_bytes = Some(1024);
        response
    })
    .await;
    let staging = dir.join("timeout.part");
    let mut request = base_request(&format!("{base}/file"), &staging);
    request.stall_timeout_ms = 150;
    request.max_retries = 0;
    request.max_connections = 1;
    let (result, _) = run_to_end(request).await;
    let error = result.unwrap_err();
    assert_eq!(error.code, "ERR_STALL_TIMEOUT", "unexpected error {error}");
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn cancellation_stops_and_never_publishes() {
    let dir = temp_dir("cancel");
    let data = sample_data(5 * 1024 * 1024, 10);
    let (base, _, _) = start_server(move |request| {
        let mut response = file_response(&data, request, true, Some("\"v1\""), None);
        if !is_probe_request(request) && request.headers.contains_key("range") {
            response.chunk_size = 32 * 1024;
            response.chunk_delay_ms = 10;
        }
        response
    })
    .await;
    let staging = dir.join("cancel.part");
    let destination = dir.join("cancel.bin");
    let mut request = base_request(&format!("{base}/file"), &staging);
    request.finalize = true;
    request.destination_path = Some(destination.clone());
    request.max_connections = 1;
    let (control_tx, control_rx) = watch::channel(ControlSignal::Run);
    let (progress_tx, progress_rx) = watch::channel(DownloadSnapshot::default());
    let task = tokio::spawn(download(request, control_rx, progress_tx));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if progress_rx.borrow().received > 0 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "download never started"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    control_tx.send_replace(ControlSignal::Cancel);
    let result = tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("cancel timed out")
        .unwrap();
    assert_eq!(result.unwrap_err().code, "ERR_CANCELLED");
    assert_eq!(progress_rx.borrow().status, "cancelled");
    assert!(!destination.exists());
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn pause_persists_progress_and_resume_completes() {
    let dir = temp_dir("pause");
    let data = sample_data(5 * 1024 * 1024, 11);
    let expected = sha256_hex(&data);
    let data_handler = data.clone();
    let (base, _, _) = start_server(move |request| {
        let is_probe = is_probe_request(request);
        let mut response = file_response(&data_handler, request, true, Some("\"v1\""), None);
        if !is_probe && request.headers.contains_key("range") {
            response.chunk_size = 64 * 1024;
            response.chunk_delay_ms = 12;
        }
        response
    })
    .await;
    let staging = dir.join("pause.part");
    let mut request = base_request(&format!("{base}/file"), &staging);
    request.max_connections = 1;
    let (control_tx, control_rx) = watch::channel(ControlSignal::Run);
    let (progress_tx, progress_rx) = watch::channel(DownloadSnapshot::default());
    let task = tokio::spawn(download(request.clone(), control_rx, progress_tx));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if progress_rx.borrow().received >= 128 * 1024 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "download never progressed"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    control_tx.send_replace(ControlSignal::Pause);
    let paused = tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("pause timed out")
        .unwrap();
    assert_eq!(paused.unwrap_err().code, "ERR_PAUSED");
    assert_eq!(progress_rx.borrow().status, "paused");
    let meta_path = plexo_storage::default_metadata_path(&staging);
    let meta = plexo_storage::load_metadata(&meta_path).unwrap().unwrap();
    assert!(!meta.complete);
    assert!(meta.completed_bytes() > 0, "pause did not persist progress");

    let (result, snapshot) = run_to_end(request).await;
    let result = result.unwrap();
    assert!(result.resumed);
    assert!(snapshot.resumed);
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    // Blocks that finished before the pause keep their network attribution after restore.
    assert!(
        result
            .segments
            .iter()
            .all(|segment| segment.interface_id.as_deref() == Some("default")),
        "restored segments lost network attribution: {:?}",
        result.segments
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn verified_relink_keeps_progress_when_url_and_validators_change() {
    let dir = temp_dir("verified-relink");
    let data = sample_data(5 * 1024 * 1024 + 777, 26);
    let expected = sha256_hex(&data);
    let data_handler = data.clone();
    let (base, _, _) = start_server(move |request| {
        if request.path == "/new" {
            return file_response(&data_handler, request, true, Some("\"v2\""), None);
        }
        let is_probe = is_probe_request(request);
        let mut response = file_response(&data_handler, request, true, Some("\"v1\""), None);
        if !is_probe && request.headers.contains_key("range") {
            response.chunk_size = 64 * 1024;
            response.chunk_delay_ms = 12;
        }
        response
    })
    .await;
    let staging = dir.join("relink.part");
    let mut request = base_request(&format!("{base}/old"), &staging);
    request.max_connections = 1;
    let (control_tx, control_rx) = watch::channel(ControlSignal::Run);
    let (progress_tx, progress_rx) = watch::channel(DownloadSnapshot::default());
    let task = tokio::spawn(download(request.clone(), control_rx, progress_tx));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if progress_rx.borrow().received >= 128 * 1024 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "download never progressed"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    control_tx.send_replace(ControlSignal::Pause);
    let paused = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("pause timed out")
        .unwrap();
    assert_eq!(paused.unwrap_err().code, "ERR_PAUSED");

    let mut relinked = request;
    relinked.url = format!("{base}/new");
    relinked.resume = true;
    relinked.verified_relink = true;
    let (result, snapshot) = run_to_end(relinked).await;
    let result = result.unwrap();
    assert!(
        result.resumed,
        "verified relink discarded existing progress"
    );
    assert!(snapshot.resumed);
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    let meta = plexo_storage::load_metadata(&plexo_storage::default_metadata_path(&staging))
        .unwrap()
        .unwrap();
    assert_eq!(meta.etag.as_deref(), Some("\"v2\""));
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn metadata_read_errors_preserve_staging_and_metadata_for_retry() {
    let dir = temp_dir("metadata-io");
    let data = sample_data(128 * 1024, 27);
    let data_handler = data.clone();
    let (base, _, _) = start_server(move |request| {
        file_response(&data_handler, request, true, Some("\"v1\""), None)
    })
    .await;
    let staging = dir.join("preserved.part");
    let original = b"durable partial bytes".to_vec();
    std::fs::write(&staging, &original).unwrap();
    let metadata_path = plexo_storage::default_metadata_path(&staging);
    // A directory where the metadata file belongs makes reading it fail with an OS error rather
    // than a missing/corrupt metadata error.
    std::fs::create_dir(&metadata_path).unwrap();
    let request = base_request(&format!("{base}/file"), &staging);
    let (result, _) = run_to_end(request).await;
    let error = result.expect_err("unreadable metadata must fail the resume attempt");
    assert!(
        matches!(
            error.code.as_str(),
            "ERR_STORAGE_IO" | "ERR_PERMISSION_DENIED"
        ),
        "unexpected error {error}"
    );
    assert_eq!(
        std::fs::read(&staging).unwrap(),
        original,
        "staging bytes were deleted"
    );
    assert!(metadata_path.is_dir(), "metadata entry was deleted");
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn changed_validators_detect_remote_change_without_mixing() {
    // Case 1: the resource changes between the probe and every chunk request. There is nothing
    // on disk to compare, and a differing label alone cannot prove the new bytes are the same
    // file (a rolling deploy serves new bytes under it), so the download fails cleanly instead
    // of silently accepting an unverified version.
    {
        let dir = temp_dir("etag-early");
        let old = sample_data(5 * 1024 * 1024, 12);
        let new = sample_data(5 * 1024 * 1024, 13);
        let new_handler = new.clone();
        let (base, _, _) = start_server(move |request| {
            let is_probe = is_probe_request(request);
            if is_probe {
                file_response(&old, request, true, Some("\"v1\""), None)
            } else {
                file_response(&new_handler, request, true, Some("\"v2\""), None)
            }
        })
        .await;
        let staging = dir.join("early.part");
        let mut request = base_request(&format!("{base}/file"), &staging);
        request.max_connections = 2;
        request.max_retries = 2;
        let (result, _) = run_to_end(request).await;
        let error = result.unwrap_err();
        assert_eq!(error.code, "ERR_REMOTE_CHANGED");
        assert!(error.message.contains("changed during the download"));
        assert!(
            !staging.exists(),
            "a changed remote must not keep a partial"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    // Case 2: the resource changes after one segment was written. Existing bytes are compared
    // against the server and the download fails instead of mixing two versions.
    {
        let dir = temp_dir("etag-mid");
        let old = sample_data(5 * 1024 * 1024, 14);
        let new = sample_data(5 * 1024 * 1024, 15);
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_handler = calls.clone();
        let old_handler = old.clone();
        let new_handler = new.clone();
        let (base, _, _) = start_server(move |request| {
            let is_probe = is_probe_request(request);
            if is_probe {
                return file_response(&old_handler, request, true, Some("\"v1\""), None);
            }
            let call = calls_handler.fetch_add(1, Ordering::SeqCst);
            if call == 0 {
                file_response(&old_handler, request, true, Some("\"v1\""), None)
            } else {
                file_response(&new_handler, request, true, Some("\"v2\""), None)
            }
        })
        .await;
        let staging = dir.join("mid.part");
        let mut request = base_request(&format!("{base}/file"), &staging);
        request.max_connections = 1;
        request.max_retries = 0;
        let (result, _) = run_to_end(request).await;
        assert_eq!(result.unwrap_err().code, "ERR_REMOTE_CHANGED");
        assert!(!staging.exists() || std::fs::read(&staging).unwrap() != old);
        let _ = std::fs::remove_dir_all(dir);
    }

    // Case 3: Last-Modified changes between the probe and every chunk request, with no reply
    // ever presenting the accepted date. As with an ETag, the label cannot be confirmed against
    // any kept bytes, so retries end in a clean changed-file error.
    {
        let dir = temp_dir("lm-early");
        let data = sample_data(5 * 1024 * 1024, 16);
        let (base, _, _) = start_server(move |request| {
            let is_probe = is_probe_request(request);
            if is_probe {
                file_response(
                    &data,
                    request,
                    true,
                    None,
                    Some("Mon, 01 Jan 2024 00:00:00 GMT"),
                )
            } else {
                file_response(
                    &data,
                    request,
                    true,
                    None,
                    Some("Tue, 02 Jan 2024 00:00:00 GMT"),
                )
            }
        })
        .await;
        let staging = dir.join("lm.part");
        let mut request = base_request(&format!("{base}/file"), &staging);
        request.max_connections = 2;
        request.max_retries = 2;
        let (result, _) = run_to_end(request).await;
        let error = result.unwrap_err();
        assert_eq!(error.code, "ERR_REMOTE_CHANGED");
        assert!(!staging.exists());
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[tokio::test]
async fn paused_resume_confirms_a_relabelled_server_and_rejects_new_bytes() {
    for (same_bytes, expect_error) in [(true, false), (false, true)] {
        let dir = temp_dir(if same_bytes {
            "resume-relabel"
        } else {
            "resume-new-bytes"
        });
        let old = sample_data(5 * 1024 * 1024 + 333, 34);
        let new = sample_data(5 * 1024 * 1024 + 333, 35);
        let current_data = Arc::new(Mutex::new(old.clone()));
        let current_etag = Arc::new(Mutex::new("\"v1\"".to_string()));
        let handler_data = current_data.clone();
        let handler_etag = current_etag.clone();
        let (base, _, _) = start_server(move |request| {
            let data = handler_data.lock().unwrap().clone();
            let etag = handler_etag.lock().unwrap().clone();
            let is_probe = is_probe_request(request);
            let mut response = file_response(&data, request, true, Some(&etag), None);
            if !is_probe && request.headers.contains_key("range") {
                response.chunk_size = 64 * 1024;
                response.chunk_delay_ms = 10;
            }
            response
        })
        .await;
        let staging = dir.join("resume.part");
        let mut request = base_request(&format!("{base}/file"), &staging);
        request.max_connections = 1;
        let (control_tx, control_rx) = watch::channel(ControlSignal::Run);
        let (progress_tx, progress_rx) = watch::channel(DownloadSnapshot::default());
        let task = tokio::spawn(download(request.clone(), control_rx, progress_tx));
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            if progress_rx.borrow().received >= 128 * 1024 {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "download never progressed"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        control_tx.send_replace(ControlSignal::Pause);
        let paused = tokio::time::timeout(Duration::from_secs(10), task)
            .await
            .expect("pause timed out")
            .unwrap();
        assert_eq!(paused.unwrap_err().code, "ERR_PAUSED");

        *current_etag.lock().unwrap() = "\"v2\"".into();
        if !same_bytes {
            *current_data.lock().unwrap() = new.clone();
        }
        let (result, _) = run_to_end(request).await;
        if expect_error {
            let error = result.unwrap_err();
            assert_eq!(error.code, "ERR_REMOTE_CHANGED");
            assert!(
                !staging.exists(),
                "changed remote bytes must not keep a mixed partial"
            );
        } else {
            let result = result.unwrap();
            assert!(
                result.resumed,
                "relabelled identical bytes should keep progress"
            );
            assert_eq!(
                sha256_hex(&std::fs::read(&staging).unwrap()),
                sha256_hex(&old)
            );
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[tokio::test]
async fn credentials_and_referer_do_not_leak_cross_origin() {
    let dir = temp_dir("origin");
    let data = sample_data(50_000, 17);
    let target_headers = Arc::new(Mutex::new(HashMap::new()));
    let target_headers_handler = target_headers.clone();
    let (target_base, _, _) = start_server(move |request| {
        if let Ok(mut map) = target_headers_handler.lock() {
            *map = request.headers.clone();
        }
        file_response(&data, request, false, None, None)
    })
    .await;
    let (redirect_base, _, _) = start_server(move |_request| {
        TestResponse::new(302, Vec::new()).header("Location", format!("{target_base}/final"))
    })
    .await;
    let redirect_url = redirect_base.replace("http://", "http://user:pass@");
    let staging = dir.join("origin.part");
    let mut request = base_request(&format!("{redirect_url}/start"), &staging);
    request.browser = Some(BrowserContext {
        cookies: vec![BrowserCookie {
            name: "session".into(),
            value: "secret".into(),
            domain: "127.0.0.1".into(),
            host_only: true,
            path: "/".into(),
            secure: false,
        }],
        referer: Some("http://example.test/page".into()),
        user_agent: Some("TestBrowser/1.0".into()),
        name: None,
    });
    request.headers = vec![HeaderPair {
        name: "X-Custom".into(),
        value: "ok".into(),
    }];
    let (result, _) = run_to_end(request).await;
    assert_eq!(result.unwrap().bytes, 50_000);
    let seen = target_headers.lock().unwrap().clone();
    assert!(
        !seen.contains_key("authorization"),
        "Authorization leaked: {seen:?}"
    );
    assert!(!seen.contains_key("referer"), "Referer leaked: {seen:?}");
    assert_eq!(seen.get("x-custom").map(String::as_str), Some("ok"));
    // Cookies are domain-scoped per RFC 6265; the cookie for 127.0.0.1 is still sent.
    assert_eq!(
        seen.get("cookie").map(String::as_str),
        Some("session=secret")
    );
    assert_eq!(
        seen.get("user-agent").map(String::as_str),
        Some("TestBrowser/1.0")
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn same_origin_redirect_keeps_basic_auth() {
    let dir = temp_dir("same-origin");
    let data = sample_data(10_000, 18);
    let seen_auth = Arc::new(Mutex::new(None::<String>));
    let seen_auth_handler = seen_auth.clone();
    let (base, _, _) = start_server(move |request| {
        if request.path == "/final" {
            if let Ok(mut slot) = seen_auth_handler.lock() {
                *slot = request.headers.get("authorization").cloned();
            }
            return file_response(&data, request, false, None, None);
        }
        TestResponse::new(302, Vec::new()).header("Location", "/final")
    })
    .await;
    let url = format!("{}/start", base.replace("http://", "http://user:pass@"));
    let staging = dir.join("same.part");
    let request = base_request(&url, &staging);
    let (result, _) = run_to_end(request).await;
    assert_eq!(result.unwrap().bytes, 10_000);
    assert_eq!(
        seen_auth.lock().unwrap().as_deref(),
        Some("Basic dXNlcjpwYXNz")
    );
    let _ = std::fs::remove_dir_all(dir);
}

async fn start_connect_proxy(required_auth: Option<&'static str>) -> (u16, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let count = Arc::new(AtomicUsize::new(0));
    let count_clone = count.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut client, _)) = listener.accept().await else {
                break;
            };
            count_clone.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(async move {
                let Some(request) = read_request(&mut client, 0).await else {
                    return;
                };
                if let Some(required) = required_auth {
                    let supplied = request
                        .headers
                        .get("proxy-authorization")
                        .map(String::as_str);
                    if supplied != Some(required) {
                        let _ = client
                            .write_all(
                                b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"test\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        return;
                    }
                }
                // The test server records the raw request target as the path.
                let target = request.path.trim_start_matches("http://");
                let Ok(mut upstream) = TcpStream::connect(target).await else {
                    let _ = client
                        .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
                        .await;
                    return;
                };
                if client
                    .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    .await
                    .is_err()
                {
                    return;
                }
                let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
            });
        }
    });
    (port, count)
}

#[tokio::test]
async fn http_connect_proxy_supports_auth_and_rejects_bad_credentials() {
    let dir = temp_dir("proxy");
    let data = sample_data(300_000, 19);
    let expected = sha256_hex(&data);
    let data_handler = data.clone();
    let (base, _, _) = start_server(move |request| {
        file_response(&data_handler, request, true, Some("\"p\""), None)
    })
    .await;
    let expected_auth = "Basic cHJveHl1c2VyOnByb3h5cGFzcw==";
    let (proxy_port, proxy_count) = start_connect_proxy(Some(expected_auth)).await;

    let mut request = base_request(&format!("{base}/file"), &dir.join("proxy.part"));
    request.networks = vec![NetworkConfig {
        id: "proxy".into(),
        interface: None,
        local_address: None,
        family: None,
        proxy: Some(ProxyConfig {
            kind: ProxyKind::Http,
            host: "127.0.0.1".into(),
            port: proxy_port,
            username: Some("proxyuser".into()),
            password: Some("proxypass".into()),
        }),
    }];
    let (result, _) = run_to_end(request).await;
    assert_eq!(result.unwrap().bytes, 300_000);
    assert_eq!(
        sha256_hex(&std::fs::read(dir.join("proxy.part")).unwrap()),
        expected
    );
    assert!(proxy_count.load(Ordering::SeqCst) > 0);

    let mut bad = base_request(&format!("{base}/file"), &dir.join("bad.part"));
    bad.max_retries = 0;
    bad.networks = vec![NetworkConfig {
        id: "proxy".into(),
        interface: None,
        local_address: None,
        family: None,
        proxy: Some(ProxyConfig {
            kind: ProxyKind::Http,
            host: "127.0.0.1".into(),
            port: proxy_port,
            username: Some("proxyuser".into()),
            password: Some("wrong".into()),
        }),
    }];
    let (result, _) = run_to_end(bad).await;
    assert_eq!(result.unwrap_err().code, "ERR_PROXY_AUTH_REQUIRED");
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn probes_through_another_selected_network_when_the_first_cannot_route() {
    let dir = temp_dir("backup-probe");
    let data = sample_data(400_000, 20);
    let expected = sha256_hex(&data);
    let data_handler = data.clone();
    let (base, _, _) = start_server(move |request| {
        file_response(&data_handler, request, true, Some("\"backup\""), None)
    })
    .await;
    let staging = dir.join("backup.part");
    let mut request = base_request(&format!("{base}/file"), &staging);
    request.max_connections = 2;
    request.networks = vec![
        NetworkConfig {
            id: "v6-only".into(),
            interface: None,
            local_address: None,
            family: Some(plexo_http::IpFamily::V6),
            proxy: None,
        },
        NetworkConfig::direct("working", None),
    ];
    let (result, snapshot) = run_to_end(request).await;
    let result = result.unwrap();
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    assert_eq!(result.networks.len(), 2);
    assert_eq!(
        result
            .networks
            .iter()
            .find(|network| network.id == "v6-only")
            .map(|network| network.status.as_str()),
        Some("failed")
    );
    assert!(snapshot.networks.iter().any(|network| {
        network.id == "working" && network.status != "failed" && network.bytes_downloaded > 0
    }));
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn resume_keeps_partial_progress_when_selected_network_count_changes() {
    let dir = temp_dir("resume-networks");
    // Large enough that one and two networks produce different block layouts.
    let data = sample_data(17 * 1024 * 1024 + 12_345, 21);
    let expected = sha256_hex(&data);
    let data_handler = data.clone();
    let (base, _, _) = start_server(move |request| {
        let is_probe = is_probe_request(request);
        let mut response = file_response(&data_handler, request, true, Some("\"v1\""), None);
        if !is_probe && request.headers.contains_key("range") {
            response.chunk_size = 64 * 1024;
            response.chunk_delay_ms = 8;
        }
        response
    })
    .await;
    let staging = dir.join("networks.part");
    let mut request = base_request(&format!("{base}/file"), &staging);
    request.max_connections = 1;
    let (control_tx, control_rx) = watch::channel(ControlSignal::Run);
    let (progress_tx, progress_rx) = watch::channel(DownloadSnapshot::default());
    let task = tokio::spawn(download(request.clone(), control_rx, progress_tx));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if progress_rx.borrow().received >= 256 * 1024 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "download never progressed"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    control_tx.send_replace(ControlSignal::Pause);
    let paused = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("pause timed out")
        .unwrap();
    assert_eq!(paused.unwrap_err().code, "ERR_PAUSED");
    let meta_path = plexo_storage::default_metadata_path(&staging);
    let meta = plexo_storage::load_metadata(&meta_path).unwrap().unwrap();
    assert!(meta.completed_bytes() > 0);
    let saved_blocks = meta.blocks.len();

    let mut resumed_request = request.clone();
    resumed_request.max_connections = 2;
    resumed_request.networks = vec![
        NetworkConfig::direct("first", None),
        NetworkConfig::direct("second", None),
    ];
    let (result, snapshot) = run_to_end(resumed_request).await;
    let result = result.unwrap();
    assert!(
        result.resumed,
        "progress was discarded when the network count changed"
    );
    assert!(snapshot.resumed);
    assert_eq!(result.segments.len(), saved_blocks);
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn resume_recovers_when_the_final_signed_url_has_expired() {
    let dir = temp_dir("signed-url-resume");
    let data = sample_data(5 * 1024 * 1024 + 4321, 22);
    let expected = sha256_hex(&data);
    let token = Arc::new(AtomicUsize::new(1));
    let token_handler = token.clone();
    let data_handler = data.clone();
    let (base, _, _) = start_server(move |request| {
        if request.path == "/original" {
            return TestResponse::new(302, Vec::new()).header(
                "Location",
                format!("/cdn?token={}", token_handler.load(Ordering::SeqCst)),
            );
        }
        if request.path.starts_with("/cdn?token=") {
            let presented = request
                .path
                .rsplit('=')
                .next()
                .and_then(|value| value.parse::<usize>().ok())
                .unwrap_or(0);
            if presented != token_handler.load(Ordering::SeqCst) {
                return TestResponse::new(403, b"expired".to_vec());
            }
            let is_probe = is_probe_request(request);
            let mut response = file_response(&data_handler, request, true, Some("\"v1\""), None);
            if !is_probe && request.headers.contains_key("range") {
                response.chunk_size = 64 * 1024;
                response.chunk_delay_ms = 12;
            }
            return response;
        }
        TestResponse::new(404, Vec::new())
    })
    .await;
    let staging = dir.join("signed.part");
    let requested_url = format!("{base}/original");
    let mut request = base_request(&format!("{base}/cdn?token=1"), &staging);
    request.requested_url = Some(requested_url.clone());
    request.max_connections = 1;
    let (control_tx, control_rx) = watch::channel(ControlSignal::Run);
    let (progress_tx, progress_rx) = watch::channel(DownloadSnapshot::default());
    let task = tokio::spawn(download(request.clone(), control_rx, progress_tx));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if progress_rx.borrow().received >= 128 * 1024 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "download never progressed"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    control_tx.send_replace(ControlSignal::Pause);
    let paused = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("pause timed out")
        .unwrap();
    assert_eq!(paused.unwrap_err().code, "ERR_PAUSED");
    let meta_path = plexo_storage::default_metadata_path(&staging);
    assert_eq!(
        plexo_storage::load_metadata(&meta_path)
            .unwrap()
            .unwrap()
            .requested_url
            .as_deref(),
        Some(requested_url.as_str())
    );

    // The CDN URL the first run finished probing with is now expired; the original link still
    // redirects to a fresh signed URL for the same file.
    token.store(2, Ordering::SeqCst);
    let (result, snapshot) = run_to_end(request).await;
    let result = result.unwrap();
    assert!(result.resumed);
    assert!(snapshot.resumed);
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn link_refresh_never_mixes_bytes_when_the_replacement_cannot_be_confirmed() {
    let dir = temp_dir("link-refresh-unknown");
    let old = sample_data(5 * 1024 * 1024, 23);
    let replacement = sample_data(5 * 1024 * 1024, 24);
    let original_calls = Arc::new(AtomicUsize::new(0));
    let old_worker_calls = Arc::new(AtomicUsize::new(0));
    let original_handler = original_calls.clone();
    let old_handler = old_worker_calls.clone();
    let old_data = old.clone();
    let replacement_data = replacement.clone();
    let (base, _, _) = start_server(move |request| match request.path.as_str() {
        "/original" => {
            let call = original_handler.fetch_add(1, Ordering::SeqCst);
            let target = if call == 0 { "/cdn-a" } else { "/cdn-b" };
            TestResponse::new(302, Vec::new()).header("Location", target)
        }
        "/cdn-a" => {
            if is_probe_request(request) {
                return file_response(&old_data, request, true, Some("\"A\""), None);
            }
            let call = old_handler.fetch_add(1, Ordering::SeqCst);
            if call == 0 {
                let mut response = file_response(&old_data, request, true, Some("\"A\""), None);
                // Deliver a durable prefix, then break so the worker retries and sees 403.
                response.chunk_size = 4096;
                response.disconnect_after = Some(8192);
                return response;
            }
            TestResponse::new(403, b"expired".to_vec())
        }
        "/cdn-b" => {
            // Probe succeeds and later worker ranges succeed, but the sample confirmation range
            // (exactly the 8192-byte durable prefix) fails. That makes byte comparison Unknown.
            if is_probe_request(request) {
                // Same validator shape as the original resource, as when a refreshed CDN link
                // serves a different object of the same size behind a generic/missing ETag.
                return file_response(&replacement_data, request, true, Some("\"A\""), None);
            }
            let range = request
                .headers
                .get("range")
                .map(String::as_str)
                .unwrap_or("");
            if range == "bytes=0-8191" {
                return TestResponse::new(503, Vec::new());
            }
            file_response(&replacement_data, request, true, Some("\"A\""), None)
        }
        _ => TestResponse::new(404, Vec::new()),
    })
    .await;
    let staging = dir.join("mix.part");
    let mut request = base_request(&format!("{base}/cdn-a"), &staging);
    request.requested_url = Some(format!("{base}/original"));
    request.max_connections = 1;
    request.max_retries = 1;
    let (result, snapshot) = run_to_end(request).await;
    let error = result.expect_err("unconfirmed replacement link must not be adopted");
    assert_eq!(snapshot.status, "error");
    assert!(
        error.code == "ERR_HTTP_STATUS" || error.code == "ERR_REMOTE_CHANGED",
        "unexpected error {error}"
    );
    assert!(
        !staging.exists()
            || std::fs::read(&staging).unwrap() != {
                let mut mixed = old[..8192].to_vec();
                mixed.extend_from_slice(&replacement[8192..]);
                mixed
            },
        "downloaded staging file contains bytes mixed from two different files"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn cloudflare_style_206_keeps_parallel_ranges() {
    let dir = temp_dir("cloudflare-206");
    let data = sample_data(3 * 1024 * 1024 + 4321, 28);
    let expected = sha256_hex(&data);
    let total = data.len() as u64;
    let data_handler = data.clone();
    let (base, _, _) = start_server(move |request| {
        let Some(range_header) = request.headers.get("range") else {
            return TestResponse::new(200, data_handler.clone());
        };
        let Some((start, end)) = parse_range(range_header, total) else {
            return TestResponse::new(416, Vec::new())
                .header("Content-Range", format!("bytes */{total}"));
        };
        // Cloudflare-style: Content-Range advertises the file's real end, while the body and
        // Content-Length cover only the requested slice.
        TestResponse::new(206, data_handler[start as usize..=end as usize].to_vec())
            .header(
                "Content-Range",
                format!("bytes {start}-{}/{}", total - 1, total),
            )
            .header("ETag", "\"cf-style\"")
            .header("Content-Type", "application/octet-stream")
    })
    .await;
    let staging = dir.join("cf.part");
    let mut request = base_request(&format!("{base}/file"), &staging);
    request.max_connections = 2;
    let (result, _) = run_to_end(request).await;
    let result = result.unwrap();
    assert!(
        result.supports_ranges,
        "Cloudflare-style 206 should keep range support"
    );
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    let meta = plexo_storage::load_metadata(&plexo_storage::default_metadata_path(&staging))
        .unwrap()
        .unwrap();
    assert!(meta.supports_ranges);
    assert!(meta.blocks.len() > 1);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn alternating_etags_keep_change_detection_but_per_range_etags_are_ignored() {
    // A load balancer alternating ETags per request: re-fetching the first range yields a
    // different label, so the ETag must be kept for change detection.
    {
        let dir = temp_dir("alternating-etag");
        let data = sample_data(3 * 1024 * 1024 + 99, 29);
        let expected = sha256_hex(&data);
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_handler = calls.clone();
        let data_handler = data.clone();
        let (base, _, _) = start_server(move |request| {
            let call = calls_handler.fetch_add(1, Ordering::SeqCst);
            // Two labels alternating per request, as a two-node load balancer does.
            let etag = if call.is_multiple_of(2) {
                "\"node-A\""
            } else {
                "\"node-B\""
            };
            file_response(&data_handler, request, true, Some(etag), None)
        })
        .await;
        let staging = dir.join("alternating.part");
        let mut request = base_request(&format!("{base}/file"), &staging);
        request.max_connections = 1;
        let (result, _) = run_to_end(request).await;
        let result = result.unwrap();
        assert_eq!(result.bytes, data.len() as u64);
        assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
        let meta = plexo_storage::load_metadata(&plexo_storage::default_metadata_path(&staging))
            .unwrap()
            .unwrap();
        assert!(
            meta.etag.is_some(),
            "alternating load-balancer ETag was mistaken for a per-range ETag"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    // A server inventing a new ETag on every request must fail after a bounded number of labels
    // instead of looping forever while zero bytes are ever kept.
    {
        let dir = temp_dir("endless-etags");
        let data = sample_data(3 * 1024 * 1024 + 99, 31);
        let data_handler = data.clone();
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_handler = calls.clone();
        let (base, _, _) = start_server(move |request| {
            let call = calls_handler.fetch_add(1, Ordering::SeqCst);
            let etag = format!("\"E{}\"", call + 1);
            file_response(&data_handler, request, true, Some(&etag), None)
        })
        .await;
        let staging = dir.join("endless.part");
        let mut request = base_request(&format!("{base}/file"), &staging);
        request.max_connections = 1;
        let (result, _) = tokio::time::timeout(Duration::from_secs(15), run_to_end(request))
            .await
            .expect("ever-changing validators caused an unbounded loop");
        assert_eq!(result.unwrap_err().code, "ERR_REMOTE_CHANGED");
        assert!(
            calls.load(Ordering::SeqCst) <= 16,
            "too many validator retries"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    // pCloud-style: the first range keeps its ETag on a repeat while the second range differs, so
    // the ETag is per-range and cannot be used to detect a changed file.
    {
        let dir = temp_dir("per-range-etag");
        let data = sample_data(3 * 1024 * 1024 + 99, 30);
        let expected = sha256_hex(&data);
        let data_handler = data.clone();
        let (base, _, _) = start_server(move |request| {
            let etag =
                if request.headers.get("range").map(String::as_str) == Some("bytes=1024-2047") {
                    "\"range-2\""
                } else {
                    "\"range-1\""
                };
            file_response(&data_handler, request, true, Some(etag), None)
        })
        .await;
        let staging = dir.join("per-range.part");
        let mut request = base_request(&format!("{base}/file"), &staging);
        request.max_connections = 1;
        let (result, _) = run_to_end(request).await;
        let result = result.unwrap();
        assert_eq!(result.bytes, data.len() as u64);
        assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
        let meta = plexo_storage::load_metadata(&plexo_storage::default_metadata_path(&staging))
            .unwrap()
            .unwrap();
        assert_eq!(
            meta.etag, None,
            "per-range ETag should not be used for change detection"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[tokio::test]
async fn preverified_probe_skips_the_network_probe_for_single_use_links() {
    let dir = temp_dir("preverified-probe");
    let data = sample_data(3 * 1024 * 1024 + 555, 33);
    let expected = sha256_hex(&data);
    let total = data.len() as u64;
    let probe_requests = Arc::new(AtomicUsize::new(0));
    let probe_handler = probe_requests.clone();
    let data_handler = data.clone();
    let (base, _, _) = start_server(move |request| {
        if is_probe_request(request) {
            // A single-use link already spent by the manager's probe refuses any second probe.
            probe_handler.fetch_add(1, Ordering::SeqCst);
            return TestResponse::new(410, b"already used".to_vec());
        }
        file_response(&data_handler, request, true, Some("\"single-use\""), None)
    })
    .await;
    let staging = dir.join("single-use.part");
    let mut request = base_request(&format!("{base}/single-use"), &staging);
    request.max_connections = 2;
    request.block_size_bytes = Some(64 * 1024);
    request.probe = Some(plexo_http::ProbeResult {
        requested_url: format!("{base}/single-use"),
        final_url: format!("{base}/single-use"),
        supports_ranges: true,
        accepts_ranges: true,
        total_bytes: Some(total),
        suggested_file_name: "single-use.bin".into(),
        content_type: Some("application/octet-stream".into()),
        etag: Some("\"single-use\"".into()),
        last_modified: None,
        status: 206,
        empty_file: false,
        redirects: 0,
        dns_interface_pinned: false,
    });
    let (result, _) = run_to_end(request).await;
    let result = result.unwrap();
    assert_eq!(
        probe_requests.load(Ordering::SeqCst),
        0,
        "engine sent a second probe"
    );
    assert_eq!(result.bytes, total);
    // The manager's 64 KiB chunk grid is mirrored exactly.
    assert_eq!(result.segments.len() as u64, total.div_ceil(64 * 1024));
    assert_eq!(result.segments[0].range_start, 0);
    assert_eq!(result.segments[0].range_end, Some(64 * 1024 - 1));
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn speed_limit_changes_apply_live_without_restarting() {
    let dir = temp_dir("speed-limit-live");
    let data = sample_data(512 * 1024, 32);
    let expected = sha256_hex(&data);
    let data_handler = data.clone();
    let (base, _, _) = start_server(move |request| {
        let mut response = file_response(&data_handler, request, true, Some("\"live\""), None);
        response.chunk_size = 16 * 1024;
        response
    })
    .await;
    let staging = dir.join("live-speed.part");
    let mut request = base_request(&format!("{base}/file"), &staging);
    request.max_connections = 1;
    request.speed_limit_bytes_per_sec = Some(64 * 1024);
    let rate = Arc::new(AtomicU64::new(64 * 1024));
    let (_control_tx, control_rx) = watch::channel(ControlSignal::Run);
    let (progress_tx, _progress_rx) = watch::channel(DownloadSnapshot::default());
    let task = tokio::spawn(download_with_rate(
        request,
        control_rx,
        progress_tx,
        rate.clone(),
    ));
    tokio::time::sleep(Duration::from_millis(200)).await;
    // Raising/removing the cap takes effect on the next chunk. Under the old fixed 64 KiB/s
    // limiter the remaining ~448 KiB would still take roughly seven seconds.
    rate.store(0, Ordering::Relaxed);
    let result = tokio::time::timeout(Duration::from_secs(3), task)
        .await
        .expect("live speed limit change was not observed")
        .unwrap()
        .unwrap();
    assert_eq!(result.bytes, 512 * 1024);
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn speed_limit_paces_a_full_download() {
    let dir = temp_dir("speed-limit");
    let data = sample_data(384 * 1024, 25);
    let expected = sha256_hex(&data);
    let data_handler = data.clone();
    let (base, _, _) = start_server(move |request| {
        let mut response = file_response(&data_handler, request, true, Some("\"speed\""), None);
        response.chunk_size = 32 * 1024;
        response
    })
    .await;
    let staging = dir.join("speed.part");
    let mut request = base_request(&format!("{base}/file"), &staging);
    // 256 KiB/s over 384 KiB should take roughly 1.25-1.5 seconds (a small first-chunk burst is
    // allowed). Without pacing this local transfer finishes in well under 0.5 seconds.
    request.speed_limit_bytes_per_sec = Some(256 * 1024);
    let started = std::time::Instant::now();
    let (result, _) = run_to_end(request).await;
    let elapsed = started.elapsed();
    assert_eq!(result.unwrap().bytes, 384 * 1024);
    assert_eq!(sha256_hex(&std::fs::read(&staging).unwrap()), expected);
    assert!(
        elapsed >= Duration::from_millis(900),
        "speed limit was bypassed: transfer took {elapsed:?}"
    );
    let _ = std::fs::remove_dir_all(dir);
}
