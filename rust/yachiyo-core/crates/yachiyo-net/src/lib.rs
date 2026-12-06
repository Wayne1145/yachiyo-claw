//! Unified Pure-Rust TLS HTTP/SSE Client, SSRF Guard & OpenAI/Codex OAuth Engine.
//!
//! Owned by `@rust-net`. Preserves the exact public facade signatures wired by `yachiyo-ffi`
//! and `yachiyo-agent`, backed by:
//! - [`ssrf`]: Single authoritative SSRF guard (IPv4/IPv6/mapped/CGNAT/metadata/redirect/DNS pinning)
//! - [`sse`]: Incremental chunk-safe UTF-8 SSE parser & Codex SSE->JSON response buffer
//! - [`http`]: Pure-Rust `reqwest` (`rustls` + `webpki-roots`, ZERO OpenSSL) async HTTP & streaming client
//! - [`oauth`]: Dual-mode OpenAI Codex + ChatGPT OAuth PKCE S256, JWT claims, async single-flight
//!   refresh coordinator, and Codex Responses API normalizer.

pub mod http;
pub mod oauth;
pub mod sse;
pub mod ssrf;

use yachiyo_types::net::{
    CodexNormalizeRequest, CodexNormalizedRequest, HttpRequestSpec, HttpResponseData, OAuthMode,
    OAuthParseCallbackRequest, OAuthParsedCallback, OAuthPrepareRequest, OAuthPreparedAttempt,
    OAuthRefreshRequest, OAuthTokenSet, SsrfCheckResult, SsrfPolicy,
};
use yachiyo_types::YachiyoResult;

pub use http::{CancelToken, HttpByteStream, HttpClientEngine, SseStreamSummary};
pub use oauth::{
    codex_fallback_models, extract_jwt_claims, map_oauth_upstream_error, pkce_s256_challenge,
    OAuthRefreshCoordinator,
};
pub use sse::{
    buffer_codex_sse_to_json, is_done_event, parse_sse_events, parse_sse_json_messages,
    CodexSseBuffer, SseParser,
};
pub use ssrf::{
    classify_ip, enforce_url_ssrf, resolve_and_validate_url, validate_redirect_target,
    validate_resolved_ips, IpClassification, ValidatedEndpoint,
};

/// Install `rustls` ring crypto provider idempotently across the process (ZERO OpenSSL).
pub fn init_tls_provider() {
    http::init_tls_provider();
}

/// Authoritative SSRF validation for URLs across HTTP, MCP, OAuth, and Headless Agent.
pub fn validate_url_ssrf(url: &str, policy: Option<&SsrfPolicy>) -> SsrfCheckResult {
    ssrf::validate_url_ssrf(url, policy)
}

/// Prepare a dual-mode (`codex` or `chatgpt`) PKCE S256 OAuth authorization attempt.
pub fn oauth_prepare(req: &OAuthPrepareRequest) -> YachiyoResult<OAuthPreparedAttempt> {
    oauth::oauth_prepare(req)
}

/// Parse and validate a loopback or pasted OAuth callback URL/query/fragment.
pub fn oauth_parse_callback(
    req: &OAuthParseCallbackRequest,
) -> YachiyoResult<OAuthParsedCallback> {
    oauth::oauth_parse_callback(req)
}

/// Normalize an OpenAI Responses API request for the Codex backend with headers & fallback catalog.
pub fn codex_normalize_request(
    req: &CodexNormalizeRequest,
) -> YachiyoResult<CodexNormalizedRequest> {
    oauth::codex_normalize_request(req)
}

/// Unified networking & OAuth engine owned by `CoreRuntime` and shared with `AgentEngine`.
pub struct NetEngine {
    http: HttpClientEngine,
    refresh_coordinator: OAuthRefreshCoordinator,
}

impl NetEngine {
    pub fn new(default_proxy_url: Option<String>) -> YachiyoResult<Self> {
        init_tls_provider();
        let http = HttpClientEngine::new(default_proxy_url)?;
        Ok(Self {
            http,
            refresh_coordinator: OAuthRefreshCoordinator::new(),
        })
    }

    pub fn set_default_proxy(&self, proxy_url: Option<String>) {
        self.http.set_default_proxy(proxy_url);
    }

    pub fn default_proxy(&self) -> Option<String> {
        self.http.default_proxy()
    }

    pub fn has_proxy(&self) -> bool {
        self.http.has_proxy()
    }

    pub fn http_client(&self) -> &HttpClientEngine {
        &self.http
    }

    pub fn refresh_coordinator(&self) -> &OAuthRefreshCoordinator {
        &self.refresh_coordinator
    }

    /// Execute an SSRF-checked async HTTP request using pure-Rust `reqwest` (`rustls`).
    pub async fn http_request(&self, spec: HttpRequestSpec) -> YachiyoResult<HttpResponseData> {
        self.http.execute(spec, None).await
    }

    /// Execute an SSRF-checked async HTTP request with cooperative cancellation.
    pub async fn http_request_cancellable(
        &self,
        spec: HttpRequestSpec,
        cancel: Option<CancelToken>,
    ) -> YachiyoResult<HttpResponseData> {
        self.http.execute(spec, cancel).await
    }

    /// Execute a Codex Responses request, buffering `text/event-stream` responses into JSON
    /// when a non-streaming caller needs a single JSON payload.
    pub async fn http_request_codex_buffered(
        &self,
        spec: HttpRequestSpec,
        cancel: Option<CancelToken>,
    ) -> YachiyoResult<HttpResponseData> {
        self.http.execute_codex_buffered(spec, cancel).await
    }

    /// Open a cancellable HTTP response stream (for SSE or bounded streaming reads).
    pub async fn open_stream(
        &self,
        spec: HttpRequestSpec,
        cancel: Option<CancelToken>,
    ) -> YachiyoResult<HttpByteStream> {
        self.http.open_stream(spec, cancel).await
    }

    /// Perform an OAuth token refresh with async single-flight deduplication and
    /// `failed_access_token` rotation awareness so rotating refresh tokens are never invalidated.
    pub async fn oauth_refresh_single_flight(
        &self,
        req: OAuthRefreshRequest,
    ) -> YachiyoResult<OAuthTokenSet> {
        self.refresh_coordinator.refresh_http(&self.http, req).await
    }

    /// Exchange an authorization code + PKCE verifier for an `OAuthTokenSet`.
    pub async fn oauth_exchange_code(
        &self,
        mode: OAuthMode,
        code: &str,
        verifier: &str,
        redirect_uri: &str,
        client_id: Option<&str>,
        proxy_url: Option<String>,
    ) -> YachiyoResult<OAuthTokenSet> {
        self.refresh_coordinator
            .exchange_code(
                &self.http,
                mode,
                code,
                verifier,
                redirect_uri,
                client_id,
                proxy_url,
            )
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn facade_smoke_ssrf_oauth_and_codex_work_end_to_end() {
        let engine = NetEngine::new(Some("http://127.0.0.1:7890".into())).expect("NetEngine::new");
        assert!(engine.has_proxy());
        assert_eq!(
            engine.default_proxy().as_deref(),
            Some("http://127.0.0.1:7890")
        );
        engine.set_default_proxy(None);
        assert!(!engine.has_proxy());

        // SSRF facade check
        assert!(!validate_url_ssrf("https://[::ffff:127.0.0.1]/v1", None).allowed);
        assert!(validate_url_ssrf("https://feedback.example.com/v1", None).allowed);
        assert!(validate_url_ssrf("https://feature.example.com/v1", None).allowed);
        assert!(validate_url_ssrf("https://fcm.googleapis.com/fcm/send", None).allowed);

        // OAuth prepare -> callback roundtrip
        let attempt = oauth_prepare(&OAuthPrepareRequest::default()).expect("codex prepare");
        let cb = oauth_parse_callback(&OAuthParseCallbackRequest {
            mode: OAuthMode::Codex,
            input: format!("?code=xyz123&state={}", attempt.state),
            expected_redirect_uri: attempt.redirect_uri,
            expected_state: attempt.state,
            pasted: true,
        })
        .expect("codex callback");
        assert_eq!(cb.code.as_deref(), Some("xyz123"));

        // Upstream error mapping
        assert_eq!(
            map_oauth_upstream_error(401, r#"{"error":{"code":"refresh_token_reused"}}"#),
            "oauth_refresh_token_reused"
        );
        assert_eq!(
            map_oauth_upstream_error(400, r#"{"error":"unauthorized_client"}"#),
            "oauth_invalid_client"
        );
        assert_eq!(map_oauth_upstream_error(429, "html"), "oauth_rate_limited");

        // Codex normalize roundtrip
        let norm = codex_normalize_request(&CodexNormalizeRequest {
            body: serde_json::json!({
                "model": "gpt-5.4",
                "input": "Hello",
                "max_output_tokens": 256,
                "temperature": 0.2
            }),
            access_token: Some("tok_abc".into()),
            account_id: Some("acct_001".into()),
            session_id: Some("sess_001".into()),
            conversation_id: None,
            default_instructions: None,
        })
        .expect("codex normalize");
        assert_eq!(norm.body["store"], false);
        assert_eq!(norm.body["stream"], true);
        assert!(norm.body.get("max_output_tokens").is_none());
        assert!(norm.body.get("temperature").is_none());
        assert_eq!(
            norm.headers.get("ChatGPT-Account-Id").map(String::as_str),
            Some("acct_001")
        );
    }
}
