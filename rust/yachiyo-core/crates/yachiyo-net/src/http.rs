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

use std::collections::{BTreeMap, HashMap};
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(test)]
use std::sync::atomic::AtomicUsize;
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use bytes::Bytes;
use parking_lot::RwLock;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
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
const MAX_PROXY_CLIENT_CACHE_ENTRIES: usize = 4;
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

/// Typed error raised inside `SsrfPinnedResolver` when DNS resolves to any SSRF-disallowed IP,
/// preserved across `reqwest::Error` so callers reliably receive `YachiyoError::SsrfBlocked`.
#[derive(Debug)]
struct SsrfDnsError {
    host: String,
    reason: String,
}

impl std::fmt::Display for SsrfDnsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "ssrf_blocked ({}): {}", self.host, self.reason)
    }
}

impl std::error::Error for SsrfDnsError {}

/// Validates every resolved socket address against `policy`, rejecting any resolution set that
/// contains even one disallowed IP (defeating dual-record & DNS-rebinding attacks).
fn validate_resolved_socket_addrs(
    host: &str,
    addrs: &[SocketAddr],
    policy: &SsrfPolicy,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if addrs.is_empty() {
        return Err(Box::new(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("dns_empty_resolution: {host}"),
        )));
    }
    let ips: Vec<IpAddr> = addrs.iter().map(SocketAddr::ip).collect();
    match ssrf::validate_resolved_ips(host, &ips, policy) {
        Ok(()) => Ok(()),
        Err(YachiyoError::SsrfBlocked { reason, .. }) => Err(Box::new(SsrfDnsError {
            host: host.to_string(),
            reason,
        })),
        Err(other) => Err(Box::new(std::io::Error::other(other.to_string()))),
    }
}

/// Custom `reqwest::dns::Resolve` that enforces the exact `ssrf::validate_resolved_ips` IP policy
/// atomically at TCP dial time and returns only the approved `SocketAddr`s directly to `hyper`.
///
/// This eliminates DNS-rebinding TOCTOU WITHOUT rebuilding `reqwest::Client` per request,
/// preserving HTTP/2 multiplexing, Keep-Alive connection pooling, and TLS 1.3 session resumption.
struct SsrfPinnedResolver {
    policy: SsrfPolicy,
    #[cfg(test)]
    resolve_calls: Arc<AtomicUsize>,
}

impl SsrfPinnedResolver {
    fn new(allow_localhost: bool, allow_private_lan: bool) -> Self {
        Self {
            policy: SsrfPolicy {
                allow_localhost,
                allow_private_lan,
                allow_http: true,
                allowed_hosts: Vec::new(),
            },
            #[cfg(test)]
            resolve_calls: Arc::new(AtomicUsize::new(0)),
        }
    }
}

impl Resolve for SsrfPinnedResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().trim_end_matches('.').to_string();
        let policy = self.policy.clone();
        #[cfg(test)]
        let resolve_calls = self.resolve_calls.clone();

        Box::pin(async move {
            #[cfg(test)]
            resolve_calls.fetch_add(1, Ordering::AcqRel);

            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> {
                    Box::new(std::io::Error::new(
                        e.kind(),
                        format!("dns_lookup_failed ({host}): {e}"),
                    ))
                })?
                .collect();

            validate_resolved_socket_addrs(&host, &addrs, &policy)?;
            let iter: Addrs = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }
}

/// Bounded LRU cache of proxied `reqwest::Client` instances keyed by normalized proxy URL.
///
/// Entries are ordered from least-recently-used (front, index `0`) to most-recently-used
/// (back, index `len - 1`), capped at `MAX_PROXY_CLIENT_CACHE_ENTRIES` (4) slots so concurrent
/// requests using distinct proxies (e.g. main chat vs MCP) preserve independent connection pools
/// without thrashing or evicting each other.
#[derive(Default)]
struct ProxyClientLru {
    entries: Vec<(String, Client)>,
}

impl ProxyClientLru {
    /// Fast read-only hit check when `proxy_url` is already the most-recently-used entry.
    fn get_if_mru(&self, proxy_url: &str) -> Option<Client> {
        self.entries
            .last()
            .filter(|(url, _)| url == proxy_url)
            .map(|(_, client)| client.clone())
    }

    /// Look up `proxy_url` and promote it to the most-recently-used slot on hit.
    fn get_and_touch(&mut self, proxy_url: &str) -> Option<Client> {
        let idx = self.entries.iter().position(|(url, _)| url == proxy_url)?;
        let last_idx = self.entries.len() - 1;
        if idx != last_idx {
            let entry = self.entries.remove(idx);
            self.entries.push(entry);
        }
        self.entries.last().map(|(_, client)| client.clone())
    }

    /// Insert or refresh `proxy_url` as most-recently-used, evicting the LRU entry when full.
    fn insert(&mut self, proxy_url: String, client: Client) {
        if let Some(idx) = self.entries.iter().position(|(url, _)| url == &proxy_url) {
            self.entries.remove(idx);
        } else if self.entries.len() >= MAX_PROXY_CLIENT_CACHE_ENTRIES {
            self.entries.remove(0);
        }
        self.entries.push((proxy_url, client));
    }

    fn clear(&mut self) {
        self.entries.clear();
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    fn keys_lru_to_mru(&self) -> Vec<String> {
        self.entries.iter().map(|(url, _)| url.clone()).collect()
    }
}

/// Core async HTTP client pool supporting proxy switching, atomic SSRF-pinned DNS resolution,
/// and persistent HTTP/2 + Keep-Alive + TLS session reuse across direct requests.
pub struct HttpClientEngine {
    default_proxy: RwLock<Option<String>>,
    /// Persistent strict public-only direct client (`allow_localhost=false, allow_private_lan=false`).
    direct_client: Client,
    /// Lazily populated pool (max 3 entries) for non-default `(allow_localhost, allow_private_lan)`
    /// policies so relaxed local/LAN pools remain strictly isolated from the public pool.
    relaxed_direct_clients: RwLock<HashMap<(bool, bool), Client>>,
    /// Bounded 4-slot LRU cache of proxied clients keyed by normalized proxy URL.
    proxy_cache: RwLock<ProxyClientLru>,
    #[cfg(test)]
    client_builds: AtomicUsize,
}

impl HttpClientEngine {
    pub fn new(default_proxy_url: Option<String>) -> YachiyoResult<Self> {
        init_tls_provider();
        let direct_client = build_direct_client(false, false)?;

        let normalized_proxy = normalize_optional_proxy(default_proxy_url);
        Ok(Self {
            default_proxy: RwLock::new(normalized_proxy),
            direct_client,
            relaxed_direct_clients: RwLock::new(HashMap::new()),
            proxy_cache: RwLock::new(ProxyClientLru::default()),
            #[cfg(test)]
            client_builds: AtomicUsize::new(1),
        })
    }

    pub fn set_default_proxy(&self, proxy_url: Option<String>) {
        let normalized = normalize_optional_proxy(proxy_url);
        *self.default_proxy.write() = normalized;
        self.proxy_cache.write().clear();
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

            // Lexical SSRF validation (scheme, credentials, allowed_hosts, IP literals, blocked
            // hostnames) runs on every hop; for unproxied domain requests, `SsrfPinnedResolver`
            // enforces DNS IP SSRF policy atomically at TCP dial time on the pooled client.
            let endpoint_url = ssrf::enforce_url_ssrf(&current_url, Some(&policy))?;
            let client = self.select_client(effective_proxy.as_deref(), &policy)?;

            let mut req_builder = client
                .request(method.clone(), endpoint_url.clone())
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
                        ssrf::validate_redirect_target(&endpoint_url, location, Some(&policy))?;

                    // Strip sensitive credentials on cross-origin redirect.
                    if next_url.origin() != endpoint_url.origin() {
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
                url: endpoint_url.to_string(),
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
        policy: &SsrfPolicy,
    ) -> YachiyoResult<Client> {
        if let Some(proxy) = proxy_url {
            if let Some(cached) = self.proxy_cache.read().get_if_mru(proxy) {
                return Ok(cached);
            }
            let mut cache = self.proxy_cache.write();
            if let Some(cached) = cache.get_and_touch(proxy) {
                return Ok(cached);
            }
            let req_proxy = Proxy::all(proxy)
                .map_err(|e| YachiyoError::InvalidArgument(format!("invalid_proxy_url: {e}")))?;
            let client = build_base_client_builder()
                .proxy(req_proxy)
                .build()
                .map_err(|e| YachiyoError::Internal(format!("proxy_client_build_failed: {e}")))?;
            #[cfg(test)]
            self.client_builds.fetch_add(1, Ordering::AcqRel);
            cache.insert(proxy.to_string(), client.clone());
            return Ok(client);
        }

        // Default strict public policy reuses the single persistent `self.direct_client`
        // backed by `SsrfPinnedResolver(false, false)` (HTTP/2 + Keep-Alive + TLS session reuse).
        if !policy.allow_localhost && !policy.allow_private_lan {
            return Ok(self.direct_client.clone());
        }

        let key = (policy.allow_localhost, policy.allow_private_lan);
        if let Some(existing) = self.relaxed_direct_clients.read().get(&key) {
            return Ok(existing.clone());
        }

        let mut cache = self.relaxed_direct_clients.write();
        if let Some(existing) = cache.get(&key) {
            return Ok(existing.clone());
        }
        let client = build_direct_client(policy.allow_localhost, policy.allow_private_lan)?;
        #[cfg(test)]
        self.client_builds.fetch_add(1, Ordering::AcqRel);
        cache.insert(key, client.clone());
        Ok(client)
    }

    #[cfg(test)]
    fn client_build_count(&self) -> usize {
        self.client_builds.load(Ordering::Acquire)
    }
}

fn build_direct_client(allow_localhost: bool, allow_private_lan: bool) -> YachiyoResult<Client> {
    let resolver = Arc::new(SsrfPinnedResolver::new(allow_localhost, allow_private_lan));
    build_base_client_builder()
        .no_proxy()
        .dns_resolver(resolver)
        .build()
        .map_err(|e| YachiyoError::Internal(format!("reqwest_client_build_failed: {e}")))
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
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(&err);
    while let Some(current) = source {
        if let Some(ssrf_err) = current.downcast_ref::<SsrfDnsError>() {
            return YachiyoError::SsrfBlocked {
                url: ssrf_err.host.clone(),
                reason: ssrf_err.reason.clone(),
            };
        }
        source = current.source();
    }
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

    #[tokio::test]
    async fn ssrf_pinned_resolver_enforces_ip_policy_and_direct_client_reuses_keep_alive_pool() {
        use std::net::{Ipv4Addr, SocketAddrV4};

        // 1. Strict SsrfPinnedResolver rejects loopback, metadata, and mixed dual-record sets.
        let strict_policy = SsrfPolicy::default();
        let public_addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(93, 184, 216, 34), 443));
        let metadata_addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(169, 254, 169, 254), 80));
        let loopback_addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(127, 0, 0, 1), 8080));

        assert!(validate_resolved_socket_addrs("example.com", &[public_addr], &strict_policy).is_ok());

        let meta_err = validate_resolved_socket_addrs(
            "rebind.example",
            &[public_addr, metadata_addr],
            &strict_policy,
        )
        .expect_err("mixed public + metadata DNS answer must be blocked");
        assert!(meta_err.downcast_ref::<SsrfDnsError>().is_some());

        let loop_err =
            validate_resolved_socket_addrs("rebind.example", &[loopback_addr], &strict_policy)
                .expect_err("loopback DNS answer must be blocked under strict policy");
        assert!(loop_err.downcast_ref::<SsrfDnsError>().is_some());

        // Strict resolver calling real DNS on `localhost` must reject with SsrfDnsError!
        let strict_resolver = SsrfPinnedResolver::new(false, false);
        let strict_res = strict_resolver
            .resolve("localhost".parse::<Name>().unwrap())
            .await;
        assert!(strict_res.is_err());
        assert!(strict_res
            .err()
            .unwrap()
            .downcast_ref::<SsrfDnsError>()
            .is_some());

        // Relaxed resolver with allow_localhost=true resolves `localhost` to loopback cleanly!
        let local_resolver = SsrfPinnedResolver::new(true, false);
        let resolved: Vec<SocketAddr> = local_resolver
            .resolve("localhost".parse::<Name>().unwrap())
            .await
            .expect("allow_localhost resolver permits localhost")
            .collect();
        assert!(!resolved.is_empty());
        assert!(resolved.iter().all(|a| a.ip().is_loopback()));
        assert_eq!(local_resolver.resolve_calls.load(Ordering::Acquire), 1);

        // 2. Persistent Keep-Alive TCP server proves direct client & TCP socket reuse across requests!
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accept_count = Arc::new(AtomicUsize::new(0));
        let accepts_server = accept_count.clone();

        let server_task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            accepts_server.fetch_add(1, Ordering::SeqCst);
            let mut buf = vec![0u8; 4096];
            for idx in 1..=3 {
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    break;
                }
                let body = format!(r#"{{"seq":{idx}}}"#);
                let conn_hdr = if idx < 3 { "keep-alive" } else { "close" };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: {conn_hdr}\r\n\r\n{body}",
                    body.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
                sock.flush().await.unwrap();
            }
            let _ = sock.shutdown().await;
        });

        let engine = HttpClientEngine::new(None).unwrap();
        assert_eq!(engine.client_build_count(), 1);

        // Strict public policy selects `self.direct_client` with ZERO rebuilds.
        let _c1 = engine.select_client(None, &SsrfPolicy::default()).unwrap();
        let _c2 = engine.select_client(None, &SsrfPolicy::default()).unwrap();
        assert_eq!(engine.client_build_count(), 1);

        // 3 sequential requests via `localhost` (exercises SsrfPinnedResolver) reuse BOTH the
        // pooled reqwest::Client AND the underlying TCP Keep-Alive socket (accept_count == 1)!
        for seq in 1..=3 {
            let res = engine
                .execute(
                    HttpRequestSpec {
                        method: "GET".into(),
                        url: format!("http://127.0.0.1:{port}/req-{seq}"),
                        headers: BTreeMap::new(),
                        body: None,
                        body_base64: None,
                        timeout_ms: Some(5_000),
                        proxy_url: None,
                        ssrf_policy: Some(local_http_policy()),
                        max_response_bytes: Some(4096),
                        follow_redirects: Some(false),
                        request_id: None,
                    },
                    None,
                )
                .await
                .expect("keep-alive request succeeds");
            assert_eq!(res.status, 200);
            assert_eq!(res.body, format!(r#"{{"seq":{seq}}}"#));
        }

        server_task.await.unwrap();
        // Only 1 TCP connection accepted for all 3 HTTP requests!
        assert_eq!(accept_count.load(Ordering::SeqCst), 1);
        // Only 1 strict direct_client + 1 cached relaxed (true, false) client built across all calls!
        assert_eq!(engine.client_build_count(), 2);
    }

    async fn spawn_keep_alive_mock_proxy(
        tag: &'static str,
        expected_requests: usize,
    ) -> (String, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accept_count = Arc::new(AtomicUsize::new(0));
        let accepts = accept_count.clone();

        let handle = tokio::spawn(async move {
            let served = Arc::new(AtomicUsize::new(0));
            while served.load(Ordering::SeqCst) < expected_requests {
                let (mut sock, _) = match listener.accept().await {
                    Ok(pair) => pair,
                    Err(_) => break,
                };
                accepts.fetch_add(1, Ordering::SeqCst);
                let served_conn = served.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    loop {
                        let n = match sock.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => n,
                        };
                        let _ = &buf[..n];
                        let idx = served_conn.fetch_add(1, Ordering::SeqCst) + 1;
                        let body = format!(r#"{{"proxy":"{tag}","seq":{idx}}}"#);
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{body}",
                            body.len()
                        );
                        if sock.write_all(resp.as_bytes()).await.is_err() {
                            break;
                        }
                        if sock.flush().await.is_err() {
                            break;
                        }
                    }
                    let _ = sock.shutdown().await;
                });
            }
        });

        (format!("http://127.0.0.1:{port}"), accept_count, handle)
    }

    #[tokio::test]
    async fn proxy_cache_lru_handles_concurrent_dual_proxies_without_eviction_and_caps_at_four() {
        let engine = Arc::new(HttpClientEngine::new(None).unwrap());
        let policy = SsrfPolicy::default();
        assert_eq!(engine.client_build_count(), 1);

        // 1. Concurrent dual-proxy HTTP traffic (e.g. main chat proxy A + MCP proxy B)
        // must never evict each other or rebuild clients across interleaved & parallel bursts!
        let (proxy_a, accepts_a, server_a) = spawn_keep_alive_mock_proxy("proxy-a", 12).await;
        let (proxy_b, accepts_b, server_b) = spawn_keep_alive_mock_proxy("proxy-b", 12).await;

        let http_policy = SsrfPolicy {
            allow_localhost: false,
            allow_private_lan: false,
            allow_http: true,
            allowed_hosts: vec![],
        };

        // First warm up and alternate sequentially (A, B, A, B, A, B, A, B): proves BOTH
        // proxy clients stay cached AND each reuses its single Keep-Alive TCP socket!
        for round in 0..4 {
            let res_a = engine
                .execute(
                    HttpRequestSpec {
                        method: "GET".into(),
                        url: format!("http://chat.example/seq-{round}"),
                        headers: BTreeMap::new(),
                        body: None,
                        body_base64: None,
                        timeout_ms: Some(5_000),
                        proxy_url: Some(proxy_a.clone()),
                        ssrf_policy: Some(http_policy.clone()),
                        max_response_bytes: Some(4096),
                        follow_redirects: Some(false),
                        request_id: None,
                    },
                    None,
                )
                .await
                .expect("proxy A request succeeds");
            assert_eq!(res_a.status, 200);
            assert!(res_a.body.contains("\"proxy\":\"proxy-a\""));

            let res_b = engine
                .execute(
                    HttpRequestSpec {
                        method: "GET".into(),
                        url: format!("http://mcp.example/seq-{round}"),
                        headers: BTreeMap::new(),
                        body: None,
                        body_base64: None,
                        timeout_ms: Some(5_000),
                        proxy_url: Some(proxy_b.clone()),
                        ssrf_policy: Some(http_policy.clone()),
                        max_response_bytes: Some(4096),
                        follow_redirects: Some(false),
                        request_id: None,
                    },
                    None,
                )
                .await
                .expect("proxy B request succeeds");
            assert_eq!(res_b.status, 200);
            assert!(res_b.body.contains("\"proxy\":\"proxy-b\""));
        }

        // Single-slot proxy_cache would have rebuilt 8 times and opened 8 sockets;
        // 4-slot LRU builds each proxy client exactly once and reuses 1 Keep-Alive socket each!
        assert_eq!(engine.client_build_count(), 3);
        assert_eq!(accepts_a.load(Ordering::SeqCst), 1);
        assert_eq!(accepts_b.load(Ordering::SeqCst), 1);

        // Concurrent wave across both proxies simultaneously (8 requests each).
        let mut join_handles = Vec::new();
        for idx in 0..8 {
            for (proxy_url, expected_tag, host) in [
                (proxy_a.clone(), "proxy-a", "chat.example"),
                (proxy_b.clone(), "proxy-b", "mcp.example"),
            ] {
                let eng = engine.clone();
                let pol = http_policy.clone();
                join_handles.push(tokio::spawn(async move {
                    let res = eng
                        .execute(
                            HttpRequestSpec {
                                method: "GET".into(),
                                url: format!("http://{host}/parallel-{idx}"),
                                headers: BTreeMap::new(),
                                body: None,
                                body_base64: None,
                                timeout_ms: Some(5_000),
                                proxy_url: Some(proxy_url),
                                ssrf_policy: Some(pol),
                                max_response_bytes: Some(4096),
                                follow_redirects: Some(false),
                                request_id: None,
                            },
                            None,
                        )
                        .await
                        .expect("concurrent proxied request succeeds");
                    assert_eq!(res.status, 200);
                    assert!(res.body.contains(&format!("\"proxy\":\"{expected_tag}\"")));
                }));
            }
        }
        for handle in join_handles {
            handle.await.unwrap();
        }
        // Still zero rebuilds after 24 total requests across two concurrent proxies!
        assert_eq!(engine.client_build_count(), 3);
        assert_eq!(engine.proxy_cache.read().len(), 2);

        server_a.abort();
        server_b.abort();

        // 2. Bounded 4-slot LRU semantics: retain 4 distinct proxies, promote on hit, evict LRU on 5th.
        let p1 = "http://127.0.0.1:18081";
        let p2 = "http://127.0.0.1:18082";
        let p3 = "http://127.0.0.1:18083";
        let p4 = "http://127.0.0.1:18084";
        let p5 = "http://127.0.0.1:18085";

        let lru_engine = HttpClientEngine::new(None).unwrap();
        assert_eq!(lru_engine.client_build_count(), 1);

        for p in [p1, p2, p3, p4] {
            lru_engine.select_client(Some(p), &policy).unwrap();
        }
        assert_eq!(lru_engine.client_build_count(), 5);
        assert_eq!(lru_engine.proxy_cache.read().len(), MAX_PROXY_CLIENT_CACHE_ENTRIES);
        assert_eq!(
            lru_engine.proxy_cache.read().keys_lru_to_mru(),
            vec![p1, p2, p3, p4]
        );

        // Touch `p1` (the oldest entry) -> promotes `p1` to MRU without rebuilding; `p2` becomes LRU.
        lru_engine.select_client(Some(p1), &policy).unwrap();
        assert_eq!(lru_engine.client_build_count(), 5);
        assert_eq!(
            lru_engine.proxy_cache.read().keys_lru_to_mru(),
            vec![p2, p3, p4, p1]
        );

        // Touching MRU (`p1`) again takes the fast read-only path with zero rebuilds.
        lru_engine.select_client(Some(p1), &policy).unwrap();
        assert_eq!(lru_engine.client_build_count(), 5);

        // Inserting `p5` evicts ONLY the true LRU (`p2`) and caps the cache at 4 entries.
        lru_engine.select_client(Some(p5), &policy).unwrap();
        assert_eq!(lru_engine.client_build_count(), 6);
        assert_eq!(lru_engine.proxy_cache.read().len(), MAX_PROXY_CLIENT_CACHE_ENTRIES);
        assert_eq!(
            lru_engine.proxy_cache.read().keys_lru_to_mru(),
            vec![p3, p4, p1, p5]
        );

        // `p3`, `p4`, `p1`, `p5` are all cache hits (0 rebuilds).
        for p in [p3, p4, p1, p5] {
            lru_engine.select_client(Some(p), &policy).unwrap();
        }
        assert_eq!(lru_engine.client_build_count(), 6);

        // Re-requesting evicted `p2` triggers exactly 1 rebuild and evicts current LRU (`p3`).
        lru_engine.select_client(Some(p2), &policy).unwrap();
        assert_eq!(lru_engine.client_build_count(), 7);
        assert_eq!(lru_engine.proxy_cache.read().len(), MAX_PROXY_CLIENT_CACHE_ENTRIES);
        assert_eq!(
            lru_engine.proxy_cache.read().keys_lru_to_mru(),
            vec![p4, p1, p5, p2]
        );

        // Updating default proxy clears the proxy cache cleanly.
        lru_engine.set_default_proxy(None);
        assert_eq!(lru_engine.proxy_cache.read().len(), 0);
    }
}
