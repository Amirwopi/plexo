use std::time::Duration;

use plexo_network::NetworkErrorCode;
use url::Url;

use crate::{
    client::HttpClient,
    model::{BrowserContext, HeaderPair, HttpError, NetworkConfig, ProbeRequest, ProbeResult},
    range::{
        default_file_name, header_value, is_empty_content_range, is_html_content_type,
        parse_content_disposition_filename, parse_content_length, parse_content_range,
        validate_browser_context, validate_headers, validate_url,
    },
};

const PROBE_RANGE: &str = "bytes=0-1023";
const PROBE_SECOND_RANGE: &str = "bytes=1024-2047";

struct ProbeAttempt {
    status: u16,
    final_url: Url,
    redirects: usize,
    content_type: Option<String>,
    etag: Option<String>,
    last_modified: Option<String>,
    content_disposition: Option<String>,
    content_range: Option<String>,
    accept_ranges: bool,
    content_length: Option<u64>,
}

pub async fn probe(request: &ProbeRequest) -> Result<ProbeResult, HttpError> {
    let url = validate_url(&request.url)?;
    validate_headers(&request.headers)?;
    if let Some(browser) = &request.browser {
        validate_browser_context(browser)?;
    }
    let host = url.host_str().unwrap_or("").to_string();
    let network = request
        .network
        .clone()
        .unwrap_or_else(|| NetworkConfig::direct("default", None));
    let connect_timeout = Duration::from_millis(request.connect_timeout_ms.max(1));
    let stall_timeout = Duration::from_millis(request.stall_timeout_ms.max(1));
    let max_redirects = request.max_redirects.clamp(1, 20);
    let client = HttpClient::build(network, connect_timeout, Some(&host))?;
    let browser = request.browser.as_ref();
    let headers = &request.headers;

    let mut attempt = fetch_attempt(
        &client,
        &url,
        Some(PROBE_RANGE),
        browser,
        headers,
        max_redirects,
        stall_timeout,
    )
    .await?;

    // Servers that refuse any Range request (403) or answer with a broken 206/416 are probed
    // once more without Range so a normal full download can still proceed.
    let needs_fallback = if attempt.status == 403 {
        true
    } else if attempt.status == 416 {
        !attempt
            .content_range
            .as_deref()
            .is_some_and(is_empty_content_range)
    } else if attempt.status == 206 {
        match attempt
            .content_range
            .as_deref()
            .and_then(parse_content_range)
        {
            Some(range) => range.start != 0 || range.total.is_none(),
            None => true,
        }
    } else {
        false
    };
    if needs_fallback {
        attempt = fetch_attempt(
            &client,
            &url,
            None,
            browser,
            headers,
            max_redirects,
            stall_timeout,
        )
        .await?;
    }

    if (200..=299).contains(&attempt.status)
        && is_html_content_type(attempt.content_type.as_deref())
    {
        return Err(HttpError::new(
            "ERR_HTML_RESPONSE",
            "server returned an HTML page where file bytes were expected",
        ));
    }

    let suggested_file_name = suggested_name(&attempt);
    let mut result = ProbeResult {
        requested_url: request.url.clone(),
        final_url: attempt.final_url.to_string(),
        supports_ranges: false,
        accepts_ranges: attempt.accept_ranges,
        total_bytes: None,
        suggested_file_name,
        content_type: attempt.content_type.clone(),
        etag: attempt.etag.clone(),
        last_modified: attempt.last_modified.clone(),
        status: attempt.status,
        empty_file: false,
        redirects: attempt.redirects,
        dns_interface_pinned: client.dns_pinned,
    };

    match attempt.status {
        416 if attempt
            .content_range
            .as_deref()
            .is_some_and(is_empty_content_range) =>
        {
            result.total_bytes = Some(0);
            result.empty_file = true;
            result.supports_ranges = false;
            result.accepts_ranges = false;
            Ok(result)
        }
        206 => {
            let range = attempt
                .content_range
                .as_deref()
                .and_then(parse_content_range)
                .ok_or_else(|| {
                    HttpError::new(
                        "ERR_INVALID_RANGE",
                        "server returned a malformed Content-Range during probe",
                    )
                })?;
            if range.start != 0 {
                return Err(HttpError::new(
                    "ERR_INVALID_RANGE",
                    format!(
                        "server answered a range probe from byte {} instead of 0",
                        range.start
                    ),
                ));
            }
            let total = range.total;
            // Some hosts (Cloudflare-fronted file hosts among them) put the end of the *file* in
            // Content-Range while setting Content-Length to the 1024 bytes actually sent. Trust
            // Content-Length when it proves only the probe range was served.
            let supports =
                total.is_some() && (range.end <= 1023 || attempt.content_length == Some(1024));
            result.total_bytes = total;
            result.supports_ranges = supports;
            result.accepts_ranges = supports || attempt.accept_ranges;
            result.empty_file = total == Some(0);
            if supports && result.etag.is_some() && total.unwrap_or(0) > 2048 {
                // Tell per-range ETags (pCloud: every range has its own label) apart from a load
                // balancer alternating labels per request. Re-fetch the first range: a stable
                // first-range ETag plus a different second-range ETag means per-range labels;
                // otherwise the original ETag stays usable for change detection.
                let original = result
                    .etag
                    .as_deref()
                    .map(crate::range::normalize_etag)
                    .unwrap_or_default();
                let again = fetch_attempt(
                    &client,
                    &url,
                    Some(PROBE_RANGE),
                    browser,
                    headers,
                    max_redirects,
                    stall_timeout,
                )
                .await;
                let second = fetch_attempt(
                    &client,
                    &url,
                    Some(PROBE_SECOND_RANGE),
                    browser,
                    headers,
                    max_redirects,
                    stall_timeout,
                )
                .await;
                let again_matches = matches!(
                    again,
                    Ok(ref attempt)
                        if attempt.status == 206
                            && attempt
                                .etag
                                .as_deref()
                                .map(crate::range::normalize_etag)
                                .as_deref()
                                == Some(original.as_str())
                );
                let second_differs = matches!(
                    second,
                    Ok(ref attempt)
                        if attempt.status == 206
                            && attempt
                                .content_range
                                .as_deref()
                                .and_then(parse_content_range)
                                .is_some_and(|range| range.start == 1024)
                            && attempt.etag.as_deref().is_some_and(|etag| {
                                !crate::range::normalize_etag(etag).is_empty()
                                    && crate::range::normalize_etag(etag) != original
                            })
                );
                if again_matches && second_differs {
                    result.etag = None;
                }
            }
            Ok(result)
        }
        200..=299 => {
            let total = if attempt.status == 204 {
                Some(0)
            } else {
                attempt.content_length
            };
            result.total_bytes = total;
            result.empty_file = total == Some(0);
            result.supports_ranges = false;
            Ok(result)
        }
        status => Err(HttpError::new(
            "ERR_HTTP_STATUS",
            format!("server returned HTTP {status}"),
        )),
    }
}

async fn fetch_attempt(
    client: &HttpClient,
    url: &Url,
    range: Option<&str>,
    browser: Option<&BrowserContext>,
    headers: &[HeaderPair],
    max_redirects: usize,
    stall_timeout: Duration,
) -> Result<ProbeAttempt, HttpError> {
    let stream = client
        .send(url, range, browser, headers, max_redirects, stall_timeout)
        .await?;
    let response = &stream.response;
    let response_headers = response.headers();
    let content_range = header_value(response_headers, "content-range").map(str::to_string);
    let accept_ranges = header_value(response_headers, "accept-ranges")
        .is_some_and(|value| value.to_ascii_lowercase().contains("bytes"));
    let attempt = ProbeAttempt {
        status: response.status().as_u16(),
        final_url: stream.final_url.clone(),
        redirects: stream.redirects,
        content_type: header_value(response_headers, "content-type").map(str::to_string),
        etag: header_value(response_headers, "etag").map(str::to_string),
        last_modified: header_value(response_headers, "last-modified").map(str::to_string),
        content_disposition: header_value(response_headers, "content-disposition")
            .map(str::to_string),
        content_range,
        accept_ranges,
        content_length: parse_content_length(response_headers),
    };
    // The probe only inspects headers; dropping the response closes the connection without
    // buffering the body.
    drop(stream);
    Ok(attempt)
}

fn suggested_name(attempt: &ProbeAttempt) -> String {
    let from_header = attempt
        .content_disposition
        .as_deref()
        .and_then(parse_content_disposition_filename);
    let raw = from_header.unwrap_or_else(|| default_file_name(&attempt.final_url));
    sanitize_file_name(&raw)
}

pub fn sanitize_file_name(raw: &str) -> String {
    let mut name = String::new();
    for ch in raw.chars() {
        if name.chars().count() >= 200 {
            break;
        }
        if ch.is_control() || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            name.push('_');
        } else {
            name.push(ch);
        }
    }
    let trimmed = name.trim().trim_end_matches(['.', ' ']).trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "download".into()
    } else {
        trimmed.to_string()
    }
}

#[allow(dead_code)]
fn _network_error_code_used() -> &'static str {
    NetworkErrorCode::ConnectFailed.as_str()
}
