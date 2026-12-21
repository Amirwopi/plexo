#![allow(clippy::too_many_arguments)]

pub mod client;
pub mod engine;
pub mod model;
pub mod probe;
pub mod range;

pub use client::{HttpClient, USER_AGENT};
pub use engine::{download, download_with_rate};
pub use model::*;
pub use probe::{probe, sanitize_file_name};
pub use range::{
    FileVersion, VersionCheck, basic_authorization, compare_version, cookie_header,
    default_file_name, header_value, is_empty_content_range, is_html_content_type, normalize_etag,
    parse_content_disposition_filename, parse_content_length, parse_content_range,
    parse_unsatisfied_range_total, retry_after_ms, validate_browser_context, validate_headers,
    validate_url,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HttpResponseKind {
    FullBody,
    PartialBody,
    Redirect,
    Unauthorized,
    Forbidden,
    NotFound,
    RangeNotSatisfiable,
    ServerFailure,
    Unexpected,
}

pub const fn classify_status(status: u16) -> HttpResponseKind {
    match status {
        200 => HttpResponseKind::FullBody,
        206 => HttpResponseKind::PartialBody,
        301 | 302 | 307 | 308 => HttpResponseKind::Redirect,
        401 => HttpResponseKind::Unauthorized,
        403 => HttpResponseKind::Forbidden,
        404 => HttpResponseKind::NotFound,
        416 => HttpResponseKind::RangeNotSatisfiable,
        500..=599 => HttpResponseKind::ServerFailure,
        _ => HttpResponseKind::Unexpected,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_success_body_codes_are_transfer_responses() {
        assert_eq!(classify_status(200), HttpResponseKind::FullBody);
        assert_eq!(classify_status(206), HttpResponseKind::PartialBody);
        assert_eq!(classify_status(403), HttpResponseKind::Forbidden);
        assert_eq!(classify_status(503), HttpResponseKind::ServerFailure);
        assert_eq!(classify_status(204), HttpResponseKind::Unexpected);
    }

    #[test]
    fn content_range_parses_one_byte_probe_and_rejects_malformed() {
        assert!(parse_content_range("bytes 2-4/abc").is_none());
        assert!(parse_content_range("bytes 5-2/10").is_none());
        let probe = parse_content_range("bytes 0-0/10").unwrap();
        assert_eq!(probe.start, 0);
        assert_eq!(probe.end, 0);
        assert_eq!(probe.total, Some(10));
    }
}
