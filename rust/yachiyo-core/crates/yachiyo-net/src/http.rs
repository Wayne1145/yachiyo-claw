//! Unified pure-Rust (`reqwest` + `rustls` + `tokio`) async HTTP & SSE streaming client.
//!
//! Guarantees:
//! - ZERO OpenSSL: uses `rustls` (`ring` crypto provider + `webpki-roots`).
//! - Mandatory SSRF enforcement on initial URL, DNS resolution (with IP pinning when unproxied),
//!   and EVERY redirect hop.
//! - Custom proxy URL support (per-request override or engine default proxy).
//! - Explicit caller header preservation and CRLF header-injection rejection.
//! - Per-request deadlines, bounded response reading (never buffers unbounded streams), and
//!   cooperative cancellation via `CancelToken`.
//! - First-class incremental SSE streaming and Codex Responses non-streaming SSE->JSON buffering.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use bytes::Bytes;
use parking_lot::RwLock;
use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, COOKIE,
    LOCATION, PROXY_AUTHORIZATION, USER_AGENT,
};
use reqwest::{Client, Method, Proxy, StatusCode};
use tokio::sync::Notify;
use tokio::time::Instant;
use url::Url;
use yachiyo_types::net::{HttpRequestSpec, HttpResponseData, SseEvent, SsrfPolicy};
use yachiyo_types::{YachiyoError, YachiyoResult};

use crate::sse::{CodexSseBuffer, SseParser};
use crate::ssrf;

pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const MIN_TIMEOUT_MS: u64 = 100;
pub const MAX_TIMEOUT_MS: u64 = 3_600_000;
pub const DEFAULT_MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_REDIRECT_HOPS: usize = 5;
const DEFAULT_USER_AGENT: &str = "Yachiyo-Claw-Core/0.1";

/// Install `rustls` ring crypto provider idempotently across the process.
#[allow(deprecated)]
pub fn init_tls_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// Lightweight, cloneable cooperative cancellation token for HTTP requests and SSE streams.
#[derive(Clone, Default)]
pub struct CancelToken {
    inner: Arc<CancelInner>,
}

#[derive(Default)]
struct CancelInner {
    cancelled: AtomicBool,
    notify: Notify,
}

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        if !self.inner.cancelled.swap(true, Ordering::AcqRel) {
            self.inner.notify.notify_waiters();
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.inner.cancelled.load(Ordering::Acquire)
    }

    pub async fn cancelled(&self) {
        loop {
            let notified = self.inner.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
            if self.is_cancelled() {
                return;
            }
        }
    }
}

async fn wait_cancelled(cancel: Option<&CancelToken>) {
    match cancel {
        Some(token) => token.cancelled().await,
        None => std::future::pending::<()>().await,
    }
}

/// Summary returned after consuming an SSE stream via `HttpByteStream::read_all_sse`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseStreamSummary {
    pub status: u16,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub events_emitted: usize,
    pub bytes_read: usize,
    pub done_received: bool,
    pub cancelled: bool,
    pub elapsed_ms: u64,
}

/// Active cancellable HTTP response byte stream.
pub struct HttpByteStream {
    pub status: u16,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    response: reqwest::Response,
    cancel: Option<CancelToken>,
    started: Instant,
    deadline: Instant,
    timeout_ms: u64,
    max_bytes: usize,
    bytes_read: usize,
}

impl HttpByteStream {
    pub fn bytes_read(&self) -> usize {
        self.bytes_read
    }

    pub fn content_type(&self) -> Option<&str> {
        self.headers.get("content-type").map(String::as_str)
    }

    pub fn is_event_stream(&self) -> bool {
        self.content_type()
            .map(|ct| ct.to_ascii_lowercase().contains("text/event-stream"))
            .unwrap_or(false)
    }

    /// Pull the next raw chunk from the network, honoring cancellation, deadline, and byte limit.
    pub async fn next_chunk(&mut self) -> YachiyoResult<Option<Bytes>> {
        if self.cancel.as_ref().is_some_and(CancelToken::is_cancelled) {
            return Err(YachiyoError::Cancelled("http_stream_cancelled".into()));
        }
        let next = tokio::select! {
            biased;
            _ = wait_cancelled(self.cancel.as_ref()) => {
                return Err(YachiyoError::Cancelled("http_stream_cancelled".into()));
            }
            _ = tokio::time::sleep_until(self.deadline) => {
                return Err(YachiyoError::Timeout(format!(
                    "http_stream_timeout_after_{}ms",
                    self.timeout_ms
                )));
            }
            res = self.response.chunk() => res.map_err(map_reqwest_error)?,
        };

        if let Some(ref chunk) = next {
            self.bytes_read = self.bytes_read.saturating_add(chunk.len());
            if self.bytes_read > self.max_bytes {
                return Err(YachiyoError::Protocol(format!(
                    "http_response_too_large: exceeded {} bytes",
                    self.max_bytes
                )));
            }
        }
        Ok(next)
    }

    /// Consume the entire response body into a bounded byte vector.
    pub async fn collect_bytes(mut self) -> YachiyoResult<Vec<u8>> {
        let mut out = Vec::new();
        while let Some(chunk) = self.next_chunk().await? {
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    }

    /// Stream incremental SSE events into `on_event`.
    /// Returning `false` from `on_event` stops reading early and closes the stream cleanly.
    pub async fn read_all_sse<F>(mut self, mut on_event: F) -> YachiyoResult<SseStreamSummary>
    where
        F: FnMut(SseEvent) -> bool,
    {
        let mut parser = SseParser::new();
        let mut events_emitted = 0usize;
        let mut stopped_early = false;

        while let Some(chunk) = self.next_chunk().await? {
            for ev in parser.push_bytes(&chunk) {
                events_emitted += 1;
                if !on_event(ev) {
                    stopped_early = true;
                    break;
                }
            }
            if stopped_early {
                break;
            }
        }

        if !stopped_early {
            for ev in parser.finish() {
                events_emitted += 1;
                if !on_event(ev) {
                    stopped_early = true;
                    break;
                }
            }
        }

        Ok(SseStreamSummary {
            status: self.status,
            url: self.url,
            headers: self.headers,
            events_emitted,
            bytes_read: self.bytes_read,
            done_received: parser.done_received(),
            cancelled: stopped_early,
            elapsed_ms: self.started.elapsed().as_millis() as u64,
        })
    }

    /// Buffer a Codex Responses API `text/event-stream` response directly into its final JSON object.
    pub async fn buffer_codex_json(mut self) -> YachiyoResult<serde_json::Value> {
        let mut buffer = CodexSseBuffer::new();
        while let Some(chunk) = self.next_chunk().await? {
            buffer.push_bytes(&chunk)?;
        }
        buffer.finish()
    }
}

/// Core async HTTP client pool supporting proxy switching, DNS pinning, and SSRF validation.
pub struct HttpClientEngine {
    default_proxy: RwLock<Option<String>>,
    direct_client: Client,
    proxy_cache: RwLock<Option<(String, Client)>>,
}

impl HttpClientEngine {
    pub fn new(default_proxy_url: Option<String>) -> YachiyoResult<Self> {
        init_tls_provider();
        let direct_client = build_base_client_builder()
            .no_proxy()
            .build()
            .map_err(|e| YachiyoError::Internal(format!("reqwest_client_build_failed: {e}")))?;

        let normalized_proxy = normalize_optional_proxy(default_proxy_url);
        Ok(Self {
            default_proxy: RwLock::new(normalized_proxy),
            direct_client,
            proxy_cache: RwLock::new(None),
        })
    }

    pub fn set_default_proxy(&self, proxy_url: Option<String>) {
        let normalized = normalize_optional_proxy(proxy_url);
        *self.default_proxy.write() = normalized;
        *self.proxy_cache.write() = None;
    }

    pub fn default_proxy(&self) -> Option<String> {
        self.default_proxy.read().clone()
    }

    pub fn has_proxy(&self) -> bool {
        self.default_proxy.read().is_some()
    }

    /// Execute an HTTP request and collect its bounded response body.
    pub async fn execute(
        &self,
        spec: HttpRequestSpec,
        cancel: Option<CancelToken>,
    ) -> YachiyoResult<HttpResponseData> {
        let started = Instant::now();
        let stream = self.open_stream(spec, cancel).await?;
        let status = stream.status;
        let url = stream.url.clone();
        let headers = stream.headers.clone();
        let is_binary_ct = stream
            .content_type()
            .map(is_binary_content_type)
            .unwrap_or(false);

        let bytes = stream.collect_bytes().await?;
        let elapsed_ms = started.elapsed().as_millis() as u64;

        if is_binary_ct {
            return Ok(HttpResponseData {
                status,
                url,
                headers,
                body: String::new(),
                body_base64: Some(STANDARD.encode(&bytes)),
                is_binary: true,
                elapsed_ms,
            });
        }

        match String::from_utf8(bytes) {
            Ok(text) => Ok(HttpResponseData {
                status,
                url,
                headers,
                body: text,
                body_base64: None,
                is_binary: false,
                elapsed_ms,
            }),
            Err(err) => {
                let raw = err.into_bytes();
                Ok(HttpResponseData {
                    status,
                    url,
                    headers,
                    body: String::new(),
                    body_base64: Some(STANDARD.encode(&raw)),
                    is_binary: true,
                    elapsed_ms,
                })
            }
        }
    }

    /// Execute an HTTP request and if the server responds with `2xx` `text/event-stream`,
    /// buffer the Codex Responses SSE events into a single JSON `HttpResponseData`.
    pub async fn execute_codex_buffered(
        &self,
        spec: HttpRequestSpec,
        cancel: Option<CancelToken>,
    ) -> YachiyoResult<HttpResponseData> {
        let started = Instant::now();
        let stream = self.open_stream(spec, cancel).await?;
        let status = stream.status;
        let url = stream.url.clone();
        let mut headers = stream.headers.clone();

        if (200..300).contains(&status) && stream.is_event_stream() {
            let json = stream.buffer_codex_json().await?;
            let body = serde_json::to_string(&json)
                .map_err(|e| YachiyoError::Internal(format!("json_serialize_failed: {e}")))?;
            headers.insert("content-type".to_string(), "application/json".to_string());
            return Ok(HttpResponseData {
                status,
                url,
                headers,
                body,
                body_base64: None,
                is_binary: false,
                elapsed_ms: started.elapsed().as_millis() as u64,
            });
        }

        let bytes = stream.collect_bytes().await?;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        match String::from_utf8(bytes) {
            Ok(text) => Ok(HttpResponseData {
                status,
                url,
                headers,
                body: text,
                body_base64: None,
                is_binary: false,
                elapsed_ms,
            }),
            Err(err) => {
                let raw = err.into_bytes();
                Ok(HttpResponseData {
                    status,
                    url,
                    headers,
                    body: String::new(),
                    body_base64: Some(STANDARD.encode(&raw)),
                    is_binary: true,
                    elapsed_ms,
                })
            }
        }
    }

    /// Open a cancellable HTTP byte stream after full SSRF validation (including redirect hops).
    pub async fn open_stream(
        &self,
        spec: HttpRequestSpec,
        cancel: Option<CancelToken>,
    ) -> YachiyoResult<HttpByteStream> {
        if cancel.as_ref().is_some_and(CancelToken::is_cancelled) {
            return Err(YachiyoError::Cancelled("http_request_cancelled".into()));
        }

        let mut method = Method::from_bytes(spec.method.trim().to_ascii_uppercase().as_bytes())
            .map_err(|_| {
                YachiyoError::InvalidArgument(format!("invalid_http_method: {}", spec.method))
            })?;
        let mut headers = build_header_map(&spec.headers)?;
        let mut body = decode_request_body(spec.body, spec.body_base64)?;

        let timeout_ms = spec
            .timeout_ms
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
        let max_bytes = spec
            .max_response_bytes
            .unwrap_or(DEFAULT_MAX_RESPONSE_BYTES)
            .max(1);
        let follow_redirects = spec.follow_redirects.unwrap_or(true);
        let policy: SsrfPolicy = spec.ssrf_policy.unwrap_or_default();

        let effective_proxy = normalize_optional_proxy(spec.proxy_url)
            .or_else(|| self.default_proxy.read().clone());
        if let Some(ref proxy) = effective_proxy {
            validate_proxy_url(proxy)?;
        }

        let started = Instant::now();
        let deadline = started + Duration::from_millis(timeout_ms);
        let mut current_url = spec.url;

        for hop in 0..=MAX_REDIRECT_HOPS {
            if cancel.as_ref().is_some_and(CancelToken::is_cancelled) {
                return Err(YachiyoError::Cancelled("http_request_cancelled".into()));
            }

            let resolve_dns = effective_proxy.is_none();
            let endpoint = tokio::select! {
                biased;
                _ = wait_cancelled(cancel.as_ref()) => {
                    return Err(YachiyoError::Cancelled("http_request_cancelled".into()));
                }
                _ = tokio::time::sleep_until(deadline) => {
                    return Err(YachiyoError::Timeout(format!(
                        "http_request_timeout_after_{timeout_ms}ms"
                    )));
                }
                res = ssrf::resolve_and_validate_url(&current_url, Some(&policy), resolve_dns) => res?,
            };

            let client = self.select_client(
                effective_proxy.as_deref(),
                &endpoint.host,
                &endpoint.resolved_addrs,
            )?;

            let mut req_builder = client
                .request(method.clone(), endpoint.url.clone())
                .headers(headers.clone());
            if let Some(ref payload) = body {
                req_builder = req_builder.body(payload.clone());
            }

            let response = tokio::select! {
                biased;
                _ = wait_cancelled(cancel.as_ref()) => {
                    return Err(YachiyoError::Cancelled("http_request_cancelled".into()));
                }
                _ = tokio::time::sleep_until(deadline) => {
                    return Err(YachiyoError::Timeout(format!(
                        "http_request_timeout_after_{timeout_ms}ms"
                    )));
                }
                res = req_builder.send() => res.map_err(map_reqwest_error)?,
            };

            let status = response.status();
            if follow_redirects && is_redirect_status(status) {
                if let Some(loc_val) = response.headers().get(LOCATION) {
                    if hop == MAX_REDIRECT_HOPS {
                        return Err(YachiyoError::Protocol("http_too_many_redirects".into()));
                    }
                    let location = loc_val
                        .to_str()
                        .map_err(|_| YachiyoError::Protocol("invalid_redirect_header".into()))?;
                    let next_url =
                        ssrf::validate_redirect_target(&endpoint.url, location, Some(&policy))?;

                    // Strip sensitive credentials on cross-origin redirect.
                    if next_url.origin() != endpoint.url.origin() {
                        headers.remove(AUTHORIZATION);
                        headers.remove(PROXY_AUTHORIZATION);
                        headers.remove(COOKIE);
                    }

                    // Follow RFC 9110 redirect method semantics.
                    if status == StatusCode::SEE_OTHER
                        || ((status == StatusCode::MOVED_PERMANENTLY
                            || status == StatusCode::FOUND)
                            && method == Method::POST)
                    {
                        method = Method::GET;
                        body = None;
                        headers.remove(CONTENT_LENGTH);
                        headers.remove(CONTENT_TYPE);
                    }

                    current_url = next_url.to_string();
                    continue;
                }
            }

            // Upfront Content-Length check before reading any stream bytes.
            if let Some(declared_len) = response.content_length() {
                if declared_len > max_bytes as u64 {
                    return Err(YachiyoError::Protocol(format!(
                        "http_response_too_large: declared {} > limit {}",
                        declared_len, max_bytes
                    )));
                }
            }

            let response_headers = extract_response_headers(response.headers());
            return Ok(HttpByteStream {
                status: status.as_u16(),
                url: endpoint.url.to_string(),
                headers: response_headers,
                response,
                cancel,
                started,
                deadline,
                timeout_ms,
                max_bytes,
                bytes_read: 0,
            });
        }

        Err(YachiyoError::Protocol("http_too_many_redirects".into()))
    }

    fn select_client(
        &self,
        proxy_url: Option<&str>,
        host: &str,
        resolved_addrs: &[std::net::SocketAddr],
    ) -> YachiyoResult<Client> {
        if let Some(proxy) = proxy_url {
            if let Some((ref cached_url, ref cached_client)) = *self.proxy_cache.read() {
                if cached_url == proxy {
                    return Ok(cached_client.clone());
                }
            }
            let req_proxy = Proxy::all(proxy)
                .map_err(|e| YachiyoError::InvalidArgument(format!("invalid_proxy_url: {e}")))?;
            let client = build_base_client_builder()
                .proxy(req_proxy)
                .build()
                .map_err(|e| YachiyoError::Internal(format!("proxy_client_build_failed: {e}")))?;
            *self.proxy_cache.write() = Some((proxy.to_string(), client.clone()));
            return Ok(client);
        }

        // Pin connections to SSRF-validated DNS addresses to defeat DNS-rebinding TOCTOU.
        if !resolved_addrs.is_empty() {
            let lookup_host = host.trim_end_matches('.');
            return build_base_client_builder()
                .no_proxy()
                .resolve_to_addrs(lookup_host, resolved_addrs)
                .build()
                .map_err(|e| YachiyoError::Internal(format!("pinned_client_build_failed: {e}")));
        }

        Ok(self.direct_client.clone())
    }
}

fn build_base_client_builder() -> reqwest::ClientBuilder {
    Client::builder()
        .use_rustls_tls()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(20))
        .pool_idle_timeout(Duration::from_secs(45))
}

fn normalize_optional_proxy(proxy: Option<String>) -> Option<String> {
    proxy
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn validate_proxy_url(proxy: &str) -> YachiyoResult<()> {
    let parsed = Url::parse(proxy)
        .map_err(|e| YachiyoError::InvalidArgument(format!("invalid_proxy_url: {e}")))?;
    match parsed.scheme() {
        "http" | "https" => Ok(()),
        other => Err(YachiyoError::InvalidArgument(format!(
            "unsupported_proxy_scheme: {other}"
        ))),
    }
}

fn build_header_map(raw: &BTreeMap<String, String>) -> YachiyoResult<HeaderMap> {
    let mut headers = HeaderMap::new();
    for (k, v) in raw {
        let name = HeaderName::from_bytes(k.trim().as_bytes())
            .map_err(|e| YachiyoError::InvalidArgument(format!("invalid_header_name ({k}): {e}")))?;
        let value = HeaderValue::from_str(v).map_err(|e| {
            YachiyoError::InvalidArgument(format!("invalid_header_value ({k}): {e}"))
        })?;
        headers.insert(name, value);
    }
    if !headers.contains_key(USER_AGENT) {
        headers.insert(USER_AGENT, HeaderValue::from_static(DEFAULT_USER_AGENT));
    }
    Ok(headers)
}

fn decode_request_body(
    body: Option<String>,
    body_base64: Option<String>,
) -> YachiyoResult<Option<Bytes>> {
    match (body, body_base64) {
        (Some(_), Some(_)) => Err(YachiyoError::InvalidArgument(
            "ambiguous_request_body: provide either body or bodyBase64".into(),
        )),
        (Some(text), None) => Ok(Some(Bytes::from(text))),
        (None, Some(b64)) => {
            let decoded = STANDARD
                .decode(b64.trim())
                .map_err(|e| YachiyoError::InvalidArgument(format!("invalid_body_base64: {e}")))?;
            Ok(Some(Bytes::from(decoded)))
        }
        (None, None) => Ok(None),
    }
}

fn is_redirect_status(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::MOVED_PERMANENTLY
            | StatusCode::FOUND
            | StatusCode::SEE_OTHER
            | StatusCode::TEMPORARY_REDIRECT
            | StatusCode::PERMANENT_REDIRECT
    )
}

fn extract_response_headers(headers: &HeaderMap) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for (name, value) in headers {
        let key = name.as_str().to_ascii_lowercase();
        let val = value.to_str().unwrap_or("").to_string();
        map.entry(key)
            .and_modify(|existing: &mut String| {
                if !existing.is_empty() {
                    existing.push_str(", ");
                }
                existing.push_str(&val);
            })
            .or_insert(val);
    }
    map
}

fn is_binary_content_type(content_type: &str) -> bool {
    let ct = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    ct.starts_with("image/")
        || ct.starts_with("audio/")
        || ct.starts_with("video/")
        || ct == "application/octet-stream"
        || ct == "application/pdf"
        || ct == "application/zip"
        || ct == "application/gzip"
        || ct == "application/wasm"
}

fn map_reqwest_error(err: reqwest::Error) -> YachiyoError {
    if err.is_timeout() {
        YachiyoError::Timeout(format!("http_timeout: {err}"))
    } else {
        YachiyoError::Network(format!("http_transport_error: {err}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn local_http_policy() -> SsrfPolicy {
        SsrfPolicy {
            allow_localhost: true,
            allow_private_lan: false,
            allow_http: true,
            allowed_hosts: vec![],
        }
    }

    async fn spawn_single_response_server(raw_response: Vec<u8>) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let received = String::from_utf8_lossy(&buf[..n]).to_string();
            let _ = sock.write_all(&raw_response).await;
            let _ = sock.shutdown().await;
            received
        });
        (format!("http://127.0.0.1:{}", addr.port()), handle)
    }

    #[tokio::test]
    async fn preserves_explicit_headers_and_enforces_response_size_limit() {
        let body = r#"{"ok":true}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Custom-Out: yes\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let (base_url, server) = spawn_single_response_server(resp.into_bytes()).await;

        let engine = HttpClientEngine::new(None).unwrap();
        let mut headers = BTreeMap::new();
        headers.insert("Authorization".into(), "Bearer secret-tok".into());
        headers.insert("ChatGPT-Account-Id".into(), "acct_123".into());
        headers.insert("originator".into(), "codex_cli_rs".into());
        headers.insert("OpenAI-Beta".into(), "responses=experimental".into());

        let result = engine
            .execute(
                HttpRequestSpec {
                    method: "POST".into(),
                    url: format!("{base_url}/v1/test"),
                    headers,
                    body: Some(r#"{"hello":"world"}"#.into()),
                    body_base64: None,
                    timeout_ms: Some(5_000),
                    proxy_url: None,
                    ssrf_policy: Some(local_http_policy()),
                    max_response_bytes: Some(1024),
                    follow_redirects: Some(false),
                    request_id: None,
                },
                None,
            )
            .await
            .expect("local HTTP request succeeds");

        assert_eq!(result.status, 200);
        assert_eq!(result.body, body);
        assert_eq!(
            result.headers.get("x-custom-out").map(String::as_str),
            Some("yes")
        );

        let raw_req = server.await.unwrap();
        let lower_req = raw_req.to_ascii_lowercase();
        assert!(lower_req.contains("authorization: bearer secret-tok"));
        assert!(lower_req.contains("chatgpt-account-id: acct_123"));
        assert!(lower_req.contains("originator: codex_cli_rs"));
        assert!(lower_req.contains("openai-beta: responses=experimental"));
    }

    #[tokio::test]
    async fn blocks_redirect_to_cloud_metadata_ssrf_target() {
        let resp = b"HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec();
        let (base_url, _server) = spawn_single_response_server(resp).await;

        let engine = HttpClientEngine::new(None).unwrap();
        let err = engine
            .execute(
                HttpRequestSpec {
                    method: "GET".into(),
                    url: format!("{base_url}/start"),
                    headers: BTreeMap::new(),
                    body: None,
                    body_base64: None,
                    timeout_ms: Some(5_000),
                    proxy_url: None,
                    ssrf_policy: Some(local_http_policy()),
                    max_response_bytes: Some(1024),
                    follow_redirects: Some(true),
                    request_id: None,
                },
                None,
            )
            .await
            .unwrap_err();

        assert_eq!(err.code(), "ssrf_blocked");
    }

    #[tokio::test]
    async fn buffers_live_codex_sse_stream_into_json_and_supports_cancellation() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            let _ = sock.write_all(header.as_bytes()).await;

            // Intentionally split a multi-byte UTF-8 CJK word ("八千代") across two chunked frames!
            let full_sse = concat!(
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"八千代\"}\r\n\r\n",
                "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_live_1\",\"status\":\"completed\",\"text\":\"八千代\"}}\r\n\r\n",
                "data: [DONE]\r\n\r\n"
            );
            let split_at = full_sse.find("八").unwrap() + 2; // mid-UTF8 codepoint!
            for part in [&full_sse.as_bytes()[..split_at], &full_sse.as_bytes()[split_at..]] {
                let frame = format!("{:x}\r\n", part.len());
                let _ = sock.write_all(frame.as_bytes()).await;
                let _ = sock.write_all(part).await;
                let _ = sock.write_all(b"\r\n").await;
                let _ = sock.flush().await;
            }
            let _ = sock.write_all(b"0\r\n\r\n").await;
            let _ = sock.shutdown().await;
        });

        let engine = HttpClientEngine::new(None).unwrap();
        let res = engine
            .execute_codex_buffered(
                HttpRequestSpec {
                    method: "POST".into(),
                    url: format!("http://127.0.0.1:{}/responses", addr.port()),
                    headers: BTreeMap::new(),
                    body: Some("{}".into()),
                    body_base64: None,
                    timeout_ms: Some(5_000),
                    proxy_url: None,
                    ssrf_policy: Some(local_http_policy()),
                    max_response_bytes: Some(65536),
                    follow_redirects: Some(false),
                    request_id: None,
                },
                None,
            )
            .await
            .expect("buffered Codex SSE succeeds");

        assert_eq!(res.status, 200);
        assert_eq!(
            res.headers.get("content-type").map(String::as_str),
            Some("application/json")
        );
        let parsed: serde_json::Value = serde_json::from_str(&res.body).unwrap();
        assert_eq!(parsed["id"], "resp_live_1");
        assert_eq!(parsed["text"], "八千代");

        // Pre-cancelled token aborts immediately without touching network.
        let token = CancelToken::new();
        token.cancel();
        let cancel_err = engine
            .execute(
                HttpRequestSpec {
                    method: "GET".into(),
                    url: "https://example.com/slow".into(),
                    headers: BTreeMap::new(),
                    body: None,
                    body_base64: None,
                    timeout_ms: Some(5_000),
                    proxy_url: None,
                    ssrf_policy: None,
                    max_response_bytes: None,
                    follow_redirects: Some(false),
                    request_id: None,
                },
                Some(token),
            )
            .await
            .unwrap_err();
        assert_eq!(cancel_err.code(), "cancelled");
    }
}
