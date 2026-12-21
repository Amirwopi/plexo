use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use percent_encoding::percent_decode_str;
use url::Url;

use crate::model::{BrowserContext, BrowserCookie, HeaderPair, HttpError};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ServedRange {
    pub start: u64,
    pub end: u64,
    pub total: Option<u64>,
}

/// Strict parser for `Content-Range: bytes <start>-<end>/<total|*>`. Any other form is rejected
/// so a malformed header can never be used to place bytes at the wrong offset.
pub fn parse_content_range(value: &str) -> Option<ServedRange> {
    let trimmed = value.trim();
    let rest = trimmed
        .strip_prefix("bytes")
        .or_else(|| trimmed.strip_prefix("BYTES"))
        .or_else(|| {
            trimmed
                .get(..5)
                .filter(|prefix| prefix.eq_ignore_ascii_case("bytes"))
                .map(|_| &trimmed[5..])
        })?;
    let rest = rest.trim_start();
    let (range, total) = rest.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start = parse_digits(start.trim())?;
    let end = parse_digits(end.trim())?;
    if end < start {
        return None;
    }
    let total = match total.trim() {
        "*" => None,
        value => Some(parse_digits(value)?),
    };
    if let Some(total) = total
        && end >= total
    {
        return None;
    }
    Some(ServedRange { start, end, total })
}

pub fn is_empty_content_range(value: &str) -> bool {
    let trimmed = value.trim();
    let Some(rest) = trimmed.get(..5) else {
        return false;
    };
    if !rest.eq_ignore_ascii_case("bytes") {
        return false;
    }
    let rest = trimmed[5..].trim_start();
    let Some(rest) = rest.strip_prefix("*/") else {
        return false;
    };
    rest.trim() == "0"
}

/// Parses the `bytes */<total>` form of a 416 response. Returns None for malformed values.
pub fn parse_unsatisfied_range_total(value: &str) -> Option<u64> {
    let trimmed = value.trim();
    let rest = trimmed.get(..5)?;
    if !rest.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let rest = trimmed[5..].trim_start();
    let total = rest.strip_prefix("*/")?.trim();
    parse_digits(total)
}

fn parse_digits(value: &str) -> Option<u64> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FileVersion {
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    /// 0 = unknown.
    pub total_bytes: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum VersionCheck {
    Same,
    Size { detail: String },
    Validators { detail: String },
}

pub fn normalize_etag(etag: &str) -> String {
    let mut value = etag.trim();
    if value.len() >= 2 && value[..2].eq_ignore_ascii_case("W/") {
        value = &value[2..];
    }
    if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
        value = &value[1..value.len() - 1];
    }
    for suffix in [
        "-gzip", "-br", "-deflate", "-zstd", ";gzip", ";br", ";deflate", ";zstd",
    ] {
        if value.len() >= suffix.len()
            && value[value.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
        {
            value = &value[..value.len() - suffix.len()];
            break;
        }
    }
    value.to_string()
}

pub fn compare_version(accepted: &[FileVersion], seen: &FileVersion) -> VersionCheck {
    let expected_size = accepted
        .first()
        .map(|version| version.total_bytes)
        .unwrap_or(0);
    if expected_size > 0 && seen.total_bytes > 0 && seen.total_bytes != expected_size {
        return VersionCheck::Size {
            detail: format!(
                "it is now {} bytes instead of {expected_size}",
                seen.total_bytes
            ),
        };
    }
    let etags: Vec<String> = accepted
        .iter()
        .filter_map(|version| version.etag.as_deref())
        .map(normalize_etag)
        .collect();
    if let Some(seen_etag) = seen.etag.as_deref()
        && !etags.is_empty()
        && !etags.contains(&normalize_etag(seen_etag))
    {
        return VersionCheck::Validators {
            detail: format!("its ETag is now {seen_etag}"),
        };
    }
    let dates: Vec<&str> = accepted
        .iter()
        .filter_map(|version| version.last_modified.as_deref())
        .collect();
    if let Some(seen_date) = seen.last_modified.as_deref()
        && !dates.is_empty()
        && !dates.contains(&seen_date)
    {
        return VersionCheck::Validators {
            detail: format!("it was modified at {seen_date}"),
        };
    }
    VersionCheck::Same
}

/// Parses Retry-After as seconds or an HTTP date. Returns milliseconds from now.
pub fn retry_after_ms(value: &str, now: SystemTime) -> Option<u64> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.bytes().all(|byte| byte.is_ascii_digit()) {
        return trimmed
            .parse::<u64>()
            .ok()
            .map(|seconds| seconds.saturating_mul(1000));
    }
    let timestamp = parse_http_date(trimmed)?;
    let now = now.duration_since(UNIX_EPOCH).ok()?.as_secs();
    Some(timestamp.saturating_sub(now).saturating_mul(1000))
}

fn parse_http_date(value: &str) -> Option<u64> {
    // IMF-fixdate: "Sun, 06 Nov 1994 08:49:37 GMT"
    let value = value.trim();
    let after_comma = value
        .split_once(',')
        .map(|(_, rest)| rest.trim())
        .unwrap_or(value);
    let parts: Vec<&str> = after_comma.split_whitespace().collect();
    if parts.len() < 4 {
        return None;
    }
    let day: u64 = parts[0].parse().ok()?;
    let month = match parts[1].to_ascii_lowercase().as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };
    let year: i64 = parts[2].parse().ok()?;
    let time: Vec<&str> = parts[3].split(':').collect();
    if time.len() != 3 {
        return None;
    }
    let hour: u64 = time[0].parse().ok()?;
    let minute: u64 = time[1].parse().ok()?;
    let second: u64 = time[2].parse().ok()?;
    if hour > 23 || minute > 59 || second > 60 || day == 0 || day > 31 {
        return None;
    }
    // Days since Unix epoch from a civil date (Howard Hinnant's algorithm).
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era as u64 * 146097 + doe - 719468;
    Some(days * 86_400 + hour * 3600 + minute * 60 + second)
}

pub fn is_html_content_type(content_type: Option<&str>) -> bool {
    let Some(value) = content_type else {
        return false;
    };
    let mime = value
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    mime == "text/html" || mime == "application/xhtml+xml"
}

pub fn header_value<'a>(headers: &'a hyper::HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

pub fn parse_content_length(headers: &hyper::HeaderMap) -> Option<u64> {
    header_value(headers, "content-length").and_then(|value| value.trim().parse::<u64>().ok())
}

pub fn validate_url(raw: &str) -> Result<Url, HttpError> {
    if raw.len() > 16_384 {
        return Err(HttpError::invalid_url("URL exceeds 16384 characters"));
    }
    if raw.bytes().any(|byte| byte <= 0x20 || byte == 0x7f) {
        return Err(HttpError::invalid_url(
            "URL contains whitespace or control characters",
        ));
    }
    let url = Url::parse(raw).map_err(|error| HttpError::invalid_url(error.to_string()))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(HttpError::new(
            "ERR_UNSUPPORTED_SCHEME",
            format!("unsupported URL scheme {}", url.scheme()),
        ));
    }
    if url.host_str().is_none() {
        return Err(HttpError::invalid_url("URL has no host"));
    }
    Ok(url)
}

pub fn decode_userinfo(value: &str) -> String {
    percent_decode_str(value).decode_utf8_lossy().into_owned()
}

pub fn basic_authorization(url: &Url) -> Option<String> {
    if url.username().is_empty() && url.password().is_none() {
        return None;
    }
    let username = decode_userinfo(url.username());
    let password = decode_userinfo(url.password().unwrap_or(""));
    let token = base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
    Some(format!("Basic {token}"))
}

pub fn cookie_header(url: &Url, cookies: &[BrowserCookie]) -> Option<String> {
    let host = url
        .host_str()
        .unwrap_or("")
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    let path = if url.path().is_empty() {
        "/"
    } else {
        url.path()
    };
    let mut matching: Vec<&BrowserCookie> = cookies
        .iter()
        .filter(|cookie| {
            let domain = cookie.domain.trim_start_matches('.').to_ascii_lowercase();
            let domain_matches = if cookie.host_only {
                host == domain
            } else {
                host == domain || host.ends_with(&format!(".{domain}"))
            };
            let path_matches = path == cookie.path
                || (path.starts_with(&cookie.path)
                    && (cookie.path.ends_with('/')
                        || path.as_bytes().get(cookie.path.len()) == Some(&b'/')));
            domain_matches && path_matches && (!cookie.secure || url.scheme() == "https")
        })
        .collect();
    matching.sort_by_key(|cookie| std::cmp::Reverse(cookie.path.len()));
    if matching.is_empty() {
        return None;
    }
    let joined = matching
        .iter()
        .map(|cookie| {
            if cookie.name.is_empty() {
                cookie.value.clone()
            } else {
                format!("{}={}", cookie.name, cookie.value)
            }
        })
        .collect::<Vec<_>>()
        .join("; ");
    Some(joined)
}

fn has_control(value: &str) -> bool {
    value.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
}

fn is_bounded_text(value: &str) -> bool {
    value.chars().count() <= 8192 && !has_control(value)
}

pub fn validate_browser_context(browser: &BrowserContext) -> Result<(), HttpError> {
    if browser.cookies.len() > 500 {
        return Err(HttpError::invalid_request(
            "browser context has too many cookies",
        ));
    }
    if let Some(referer) = &browser.referer {
        let lower = referer.to_ascii_lowercase();
        if !is_bounded_text(referer)
            || !(lower.starts_with("http://") || lower.starts_with("https://"))
        {
            return Err(HttpError::invalid_request("browser referer is invalid"));
        }
    }
    if let Some(user_agent) = &browser.user_agent
        && !is_bounded_text(user_agent)
    {
        return Err(HttpError::invalid_request("browser user agent is invalid"));
    }
    if let Some(name) = &browser.name
        && (!is_bounded_text(name) || name.chars().count() > 40)
    {
        return Err(HttpError::invalid_request("browser name is invalid"));
    }
    for cookie in &browser.cookies {
        if !is_bounded_text(&cookie.name)
            || !is_bounded_text(&cookie.value)
            || cookie.name.contains(';')
            || cookie.value.contains(';')
        {
            return Err(HttpError::invalid_request(
                "browser cookie name or value is invalid",
            ));
        }
        if !is_bounded_text(&cookie.domain)
            || !is_bounded_text(&cookie.path)
            || !cookie.path.starts_with('/')
        {
            return Err(HttpError::invalid_request(
                "browser cookie domain or path is invalid",
            ));
        }
    }
    Ok(())
}

pub fn validate_headers(headers: &[HeaderPair]) -> Result<(), HttpError> {
    if headers.len() > 128 {
        return Err(HttpError::invalid_request("too many custom headers"));
    }
    for header in headers {
        let name = header.name.trim();
        if name.is_empty()
            || name.len() > 256
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
        {
            return Err(HttpError::invalid_request(format!(
                "invalid header name {:?}",
                header.name
            )));
        }
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host" | "content-length" | "transfer-encoding" | "connection" | "range"
        ) {
            return Err(HttpError::invalid_request(format!(
                "header {name} is managed by the engine"
            )));
        }
        if header.value.len() > 16_384
            || header
                .value
                .bytes()
                .any(|byte| byte == b'\r' || byte == b'\n' || byte == 0)
        {
            return Err(HttpError::invalid_request(format!(
                "invalid value for header {name}"
            )));
        }
    }
    Ok(())
}

pub fn origin_of(url: &Url) -> (String, String, u16) {
    (
        url.scheme().to_string(),
        url.host_str().unwrap_or("").to_ascii_lowercase(),
        url.port_or_known_default().unwrap_or(0),
    )
}

pub fn default_file_name(url: &Url) -> String {
    let segment = url
        .path_segments()
        .and_then(|mut segments| segments.rfind(|segment| !segment.is_empty()))
        .unwrap_or("");
    let decoded = percent_decode_str(segment)
        .decode_utf8()
        .ok()
        .map(|value| value.into_owned());
    let name = decoded.unwrap_or_else(|| segment.to_string());
    if name.is_empty() {
        "download".into()
    } else {
        name
    }
}

/// RFC 6266 filename parser with RFC 5987 extended values and basic RFC 2047 decoding.
pub fn parse_content_disposition_filename(disposition: &str) -> Option<String> {
    let mut filename: Option<(String, bool)> = None;
    let mut extended: Option<String> = None;
    let mut first_quoted: Option<String> = None;
    let bytes = disposition.as_bytes();
    let mut position = 0;
    // Skip disposition type.
    while position < bytes.len() && bytes[position] != b';' {
        position += 1;
    }
    while position < bytes.len() {
        while position < bytes.len()
            && (bytes[position] == b';' || bytes[position] == b' ' || bytes[position] == b'\t')
        {
            position += 1;
        }
        let key_start = position;
        while position < bytes.len() && bytes[position] != b'=' && bytes[position] != b';' {
            position += 1;
        }
        if position >= bytes.len() || bytes[position] != b'=' {
            continue;
        }
        let key = disposition[key_start..position].trim().to_ascii_lowercase();
        position += 1;
        while position < bytes.len() && (bytes[position] == b' ' || bytes[position] == b'\t') {
            position += 1;
        }
        let (raw, quoted) = if position < bytes.len() && bytes[position] == b'"' {
            position += 1;
            let mut value = String::new();
            while position < bytes.len() {
                let ch = disposition[position..].chars().next().unwrap();
                position += ch.len_utf8();
                if ch == '\\' && position < bytes.len() {
                    let next = disposition[position..].chars().next().unwrap();
                    position += next.len_utf8();
                    value.push(next);
                } else if ch == '"' {
                    break;
                } else {
                    value.push(ch);
                }
            }
            while position < bytes.len() && bytes[position] != b';' {
                position += 1;
            }
            (value, true)
        } else {
            let start = position;
            while position < bytes.len() && bytes[position] != b';' {
                position += 1;
            }
            (disposition[start..position].trim().to_string(), false)
        };
        match key.as_str() {
            "filename" => {
                if quoted && first_quoted.is_none() {
                    first_quoted = Some(raw.clone());
                }
                if filename.is_none() {
                    filename = Some((raw, quoted));
                }
            }
            "filename*" if extended.is_none() && !quoted => {
                extended = Some(raw);
            }
            _ => {}
        }
    }
    if let Some(value) = extended
        && let Some(decoded) = decode_extended_filename(&value)
    {
        return Some(decoded);
    }
    if let Some(value) = first_quoted
        && !value.is_empty()
    {
        return Some(decode_encoded_words(&decode_percent_lossy(&value)));
    }
    if let Some((value, quoted)) = filename
        && !quoted
        && !value.is_empty()
    {
        return Some(decode_encoded_words(&decode_percent_lossy(&value)));
    }
    None
}

fn decode_extended_filename(value: &str) -> Option<String> {
    let mut parts = value.splitn(3, '\'');
    let charset = parts.next()?;
    let _language = parts.next()?;
    let encoded = parts.next()?;
    if encoded.is_empty() || encoded.chars().any(|ch| ch.is_whitespace() || ch == ';') {
        return None;
    }
    if charset.eq_ignore_ascii_case("iso-8859-1") || charset.eq_ignore_ascii_case("latin1") {
        let bytes = percent_decode_str(encoded).collect::<Vec<u8>>();
        return Some(bytes.into_iter().map(char::from).collect());
    }
    if charset.eq_ignore_ascii_case("utf-8") || charset.is_empty() {
        return percent_decode_str(encoded)
            .decode_utf8()
            .ok()
            .map(|decoded| decoded.into_owned());
    }
    None
}

fn decode_percent_lossy(value: &str) -> String {
    percent_decode_str(value).decode_utf8_lossy().into_owned()
}

fn decode_encoded_words(value: &str) -> String {
    let trimmed = value.trim();
    let Some(inner) = trimmed
        .strip_prefix("=?")
        .and_then(|rest| rest.strip_suffix("?="))
    else {
        return value.to_string();
    };
    let mut parts = inner.splitn(3, '?');
    let charset = parts.next().unwrap_or("");
    let encoding = parts.next().unwrap_or("");
    let text = parts.next().unwrap_or("");
    if !(charset.eq_ignore_ascii_case("utf-8")
        || charset.eq_ignore_ascii_case("iso-8859-1")
        || charset.eq_ignore_ascii_case("latin1"))
    {
        return value.to_string();
    }
    let bytes = if encoding.eq_ignore_ascii_case("b") {
        match base64::engine::general_purpose::STANDARD.decode(text) {
            Ok(bytes) => bytes,
            Err(_) => return value.to_string(),
        }
    } else if encoding.eq_ignore_ascii_case("q") {
        let mut bytes = Vec::new();
        let raw = text.as_bytes();
        let mut index = 0;
        while index < raw.len() {
            match raw[index] {
                b'_' => {
                    bytes.push(b' ');
                    index += 1;
                }
                b'=' if index + 2 < raw.len() => {
                    let hex = &text[index + 1..index + 3];
                    match u8::from_str_radix(hex, 16) {
                        Ok(byte) => {
                            bytes.push(byte);
                            index += 3;
                        }
                        Err(_) => return value.to_string(),
                    }
                }
                byte => {
                    bytes.push(byte);
                    index += 1;
                }
            }
        }
        bytes
    } else {
        return value.to_string();
    };
    if charset.eq_ignore_ascii_case("utf-8") {
        String::from_utf8(bytes).unwrap_or_else(|_| value.to_string())
    } else {
        bytes.into_iter().map(char::from).collect()
    }
}

pub fn duration_from_ms(ms: u64) -> Duration {
    Duration::from_millis(ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_range_parsing_is_strict() {
        assert_eq!(
            parse_content_range("bytes 0-1023/4096"),
            Some(ServedRange {
                start: 0,
                end: 1023,
                total: Some(4096)
            })
        );
        assert_eq!(
            parse_content_range("bytes 10-19/*"),
            Some(ServedRange {
                start: 10,
                end: 19,
                total: None
            })
        );
        assert_eq!(parse_content_range("bytes 5-4/10"), None);
        assert_eq!(parse_content_range("bytes 0-10/10"), None);
        assert_eq!(parse_content_range("items 0-1/2"), None);
        assert_eq!(parse_content_range("bytes */0"), None);
        assert!(is_empty_content_range("bytes */0"));
        assert!(!is_empty_content_range("bytes */10"));
    }

    #[test]
    fn versions_compare_size_then_validators_and_normalize_etags() {
        let accepted = vec![FileVersion {
            etag: Some("W/\"abc-gzip\"".into()),
            last_modified: Some("Sun, 06 Nov 1994 08:49:37 GMT".into()),
            total_bytes: 100,
        }];
        assert_eq!(normalize_etag("W/\"abc-gzip\""), "abc");
        assert_eq!(
            compare_version(
                &accepted,
                &FileVersion {
                    etag: Some("\"abc\"".into()),
                    last_modified: None,
                    total_bytes: 100
                }
            ),
            VersionCheck::Same
        );
        assert!(matches!(
            compare_version(
                &accepted,
                &FileVersion {
                    etag: Some("xyz".into()),
                    last_modified: None,
                    total_bytes: 101
                }
            ),
            VersionCheck::Size { .. }
        ));
        assert!(matches!(
            compare_version(
                &accepted,
                &FileVersion {
                    etag: Some("xyz".into()),
                    last_modified: None,
                    total_bytes: 100
                }
            ),
            VersionCheck::Validators { .. }
        ));
    }

    #[test]
    fn cookies_match_domain_path_and_secure_rules() {
        let url = Url::parse("https://sub.example.test/a/b").unwrap();
        let cookies = vec![
            BrowserCookie {
                name: "root".into(),
                value: "1".into(),
                domain: ".example.test".into(),
                host_only: false,
                path: "/".into(),
                secure: false,
            },
            BrowserCookie {
                name: "deep".into(),
                value: "2".into(),
                domain: "sub.example.test".into(),
                host_only: true,
                path: "/a".into(),
                secure: true,
            },
            BrowserCookie {
                name: "other".into(),
                value: "3".into(),
                domain: "example.test".into(),
                host_only: false,
                path: "/".into(),
                secure: false,
            },
            BrowserCookie {
                name: "hidden".into(),
                value: "4".into(),
                domain: "example.test".into(),
                host_only: false,
                path: "/".into(),
                secure: true,
            },
        ];
        let header = cookie_header(&url, &cookies).unwrap();
        assert!(header.starts_with("deep=2; "));
        assert!(header.contains("root=1"));
        assert!(header.contains("other=3"));
        assert!(header.contains("hidden=4"));
        let http = Url::parse("http://sub.example.test/a/b").unwrap();
        let http_header = cookie_header(&http, &cookies).unwrap();
        assert!(!http_header.contains("hidden=4"));
        assert!(!http_header.contains("deep=2"));
    }

    #[test]
    fn basic_auth_decodes_userinfo_and_content_disposition_prefers_extended() {
        let url = Url::parse("https://us%40er:p%3Ass@example.test/file").unwrap();
        assert_eq!(
            basic_authorization(&url).unwrap(),
            format!(
                "Basic {}",
                base64::engine::general_purpose::STANDARD.encode("us@er:p:ss")
            )
        );
        assert_eq!(
            parse_content_disposition_filename(
                "attachment; filename=\"fallback.bin\"; filename*=UTF-8''caf%C3%A9.bin"
            )
            .as_deref(),
            Some("café.bin")
        );
        assert_eq!(
            parse_content_disposition_filename("attachment; filename=\"report; final.pdf\"")
                .as_deref(),
            Some("report; final.pdf")
        );
        assert_eq!(
            parse_content_disposition_filename("inline; filename=plain.txt").as_deref(),
            Some("plain.txt")
        );
    }

    #[test]
    fn retry_after_parses_seconds_and_dates() {
        let now = UNIX_EPOCH + Duration::from_secs(784_111_777);
        assert_eq!(retry_after_ms("3", now), Some(3000));
        assert_eq!(
            retry_after_ms("Sun, 06 Nov 1994 08:49:37 GMT", now),
            Some(0)
        );
        assert_eq!(
            retry_after_ms("Sun, 06 Nov 1994 08:49:47 GMT", now),
            Some(10_000)
        );
        assert_eq!(retry_after_ms("nonsense", now), None);
    }

    #[test]
    fn browser_validation_rejects_unsafe_values() {
        let mut browser = BrowserContext::default();
        browser.cookies.push(BrowserCookie {
            name: "a;b".into(),
            value: "1".into(),
            domain: "example.test".into(),
            host_only: true,
            path: "/".into(),
            secure: false,
        });
        assert!(validate_browser_context(&browser).is_err());
        browser.cookies[0].name = "a".into();
        browser.referer = Some("javascript:alert(1)".into());
        assert!(validate_browser_context(&browser).is_err());
    }
}
