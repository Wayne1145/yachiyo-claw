//! Unified OpenAI Codex + ChatGPT OAuth Protocol Engine & Codex Responses Normalizer.
//!
//! Consolidates the previously split logic across:
//! - `android/.../auth/ChatGptOAuthProtocol.java`
//! - `android/.../auth/ChatGptOAuthClient.java`
//! - `android/.../auth/YachiyoChatGptOAuthPlugin.java`
//! - `src/renderer/mobile/chatgpt-account.ts`
//! - `src/shared/providers/definitions/chatgpt-account.ts`
//!
//! Capabilities:
//! - Dual-mode OAuth (`codex` desktop/CLI PKCE S256 `app_EMoamEEZ73f0CkXaXp7hrann` + `chatgpt`
//!   public dynamic agent client).
//! - CSPRNG PKCE verifier & S256 challenge generation, authorize URL builder, resilient callback
//!   parser (full loopback URL, wrapped newlines, bare query, fragment fallback, relative path,
//!   constant-time state comparison).
//! - JWT payload claims extractor (`chatgpt_account_id`, `chatgpt_plan_type`, `email`, `sub`, `exp`,
//!   `organizations`) with header-injection sanitization.
//! - Async single-flight refresh coordinator that coalesces concurrent HTTP 401 refreshes and
//!   tracks `failed_access_token` rotations so rotating refresh tokens are NEVER double-spent.
//! - Codex Responses API request normalizer (`store: false`, `stream: true`, non-empty
//!   `instructions`, strips 17 Codex-rejected fields + `item_reference`, rewrites `system` ->
//!   `developer`, injects `ChatGPT-Account-Id`, `originator: codex_cli_rs`,
//!   `OpenAI-Beta: responses=experimental`, `session_id`/`conversation_id`, and fallback catalog).

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use parking_lot::Mutex;
use rand::RngCore;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::watch;
use url::{Host, Url};
use uuid::Uuid;
use yachiyo_types::net::{
    CodexNormalizeRequest, CodexNormalizedRequest, HttpRequestSpec, OAuthJwtClaims, OAuthMode,
    OAuthParseCallbackRequest, OAuthParsedCallback, OAuthPrepareRequest, OAuthPreparedAttempt,
    OAuthRefreshRequest, OAuthTokenSet, SsrfPolicy,
};
use yachiyo_types::{YachiyoError, YachiyoResult};

use crate::http::HttpClientEngine;

pub const OPENAI_ISSUER: &str = "https://auth.openai.com";
pub const CHATGPT_AUTHORIZATION_ENDPOINT: &str = "https://auth.openai.com/api/accounts/authorize";
pub const CHATGPT_TOKEN_ENDPOINT: &str = "https://auth.openai.com/api/accounts/oauth/token";
pub const CODEX_AUTHORIZATION_ENDPOINT: &str = "https://auth.openai.com/oauth/authorize";
pub const CODEX_TOKEN_ENDPOINT: &str = "https://auth.openai.com/oauth/token";
pub const DISCOVERY_ENDPOINT: &str = "https://auth.openai.com/.well-known/openid-configuration";
pub const JWKS_ENDPOINT: &str = "https://auth.openai.com/.well-known/jwks.json";
pub const CHATGPT_RESOURCE: &str = "https://api.openai.com/v1";
pub const CALLBACK_PATH: &str = "/auth/callback";

pub const INITIAL_CHATGPT_CLIENT_ID: &str = "dynamic_agent_client";
pub const CHATGPT_PLAN_SCOPE: &str = "chatgpt.tokens.use.direct";
pub const CHATGPT_SCOPES: &str =
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

pub const CODEX_CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
pub const CODEX_CALLBACK_PORT: u16 = 1455;
pub const CODEX_REDIRECT_URI: &str = "http://localhost:1455/auth/callback";
pub const CODEX_SCOPES: &str = "openid profile email offline_access";
pub const CODEX_ORIGINATOR: &str = "codex_cli_rs";

pub const CODEX_API_HOST: &str = "https://chatgpt.com/backend-api/codex";
pub const CODEX_RESPONSES_URL: &str = "https://chatgpt.com/backend-api/codex/responses";
pub const CODEX_CLIENT_VERSION: &str = "0.169.0";
pub const CODEX_USER_AGENT: &str = "codex_cli_rs/0.169.0";
pub const CODEX_DEFAULT_INSTRUCTIONS: &str = "You are a helpful assistant.";

pub const OPENAI_AUTH_CLAIM: &str = "https://api.openai.com/auth";
pub const OPENAI_PROFILE_CLAIM: &str = "https://api.openai.com/profile";

const MAX_CALLBACK_INPUT_LEN: usize = 16_384;
const MAX_CODE_LEN: usize = 8_192;
const MAX_JWT_LEN: usize = 65_536;
const MAX_OAUTH_RESPONSE_BYTES: usize = 256 * 1024;
const OAUTH_HTTP_TIMEOUT_MS: u64 = 15_000;
const MAX_CHATGPT_TTL_SECONDS: i64 = 86_400;
const MAX_CODEX_TTL_SECONDS: i64 = 30 * 86_400;
const RECENT_ROTATION_TTL: Duration = Duration::from_secs(60);
const NO_STALE_TOKEN_COALESCE_WINDOW: Duration = Duration::from_secs(5);
const MAX_RECENT_ROTATIONS: usize = 64;

/// Curated Codex fallback models mirroring `src/shared/providers/definitions/chatgpt-account.ts`.
pub const CODEX_FALLBACK_MODELS: &[&str] = &[
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.3-codex",
    "gpt-5.2-codex",
    "gpt-5.2",
    "gpt-5.1-codex",
];

/// Top-level Responses API fields rejected by the Codex backend (`chatgpt-account.ts:23-41`).
pub const CODEX_UNSUPPORTED_FIELDS: &[&str] = &[
    "background",
    "conversation",
    "max_output_tokens",
    "max_tool_calls",
    "metadata",
    "moderation",
    "multi_agent",
    "prompt",
    "prompt_cache_retention",
    "previous_response_id",
    "safety_identifier",
    "service_tier",
    "temperature",
    "top_logprobs",
    "top_p",
    "truncation",
    "user",
];

/// Constant-time UTF-8 string comparison using `subtle::ConstantTimeEq`.
pub fn constant_time_eq(left: &str, right: &str) -> bool {
    bool::from(left.as_bytes().ct_eq(right.as_bytes()))
}

/// Generate a cryptographically secure URL-safe random token (base64url without padding).
pub fn generate_pkce_token(byte_len: usize) -> String {
    let mut buf = vec![0u8; byte_len.max(32)];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

/// Compute the RFC 7636 PKCE `S256` challenge for `verifier`.
pub fn pkce_s256_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

/// Return the OAuth token endpoint for `mode`.
pub fn token_endpoint(mode: OAuthMode) -> &'static str {
    match mode {
        OAuthMode::Codex => CODEX_TOKEN_ENDPOINT,
        OAuthMode::Chatgpt => CHATGPT_TOKEN_ENDPOINT,
    }
}

/// Return the curated Codex fallback model catalog.
pub fn codex_fallback_models() -> Vec<String> {
    CODEX_FALLBACK_MODELS
        .iter()
        .map(|s| (*s).to_string())
        .collect()
}

/// Check whether `chatgpt.tokens.use.direct` is present as an exact whitespace-delimited token.
pub fn is_plan_granted(scope: &str) -> bool {
    scope.split_whitespace().any(|tok| tok == CHATGPT_PLAN_SCOPE)
}

/// Check whether `issuer` matches OpenAI's fixed OIDC issuer (with optional trailing slash).
pub fn is_valid_issuer(issuer: &str) -> bool {
    issuer == OPENAI_ISSUER || issuer == format!("{OPENAI_ISSUER}/")
}

/// Sanitize a `chatgpt_account_id` header value (`^[A-Za-z0-9._:-]{1,256}$`).
pub fn sanitize_chatgpt_account_id(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.len() > 256 {
        return None;
    }
    if raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
    {
        Some(raw.to_string())
    } else {
        None
    }
}

/// Sanitize a plan type string (trimmed, 1..=64 chars, no control characters).
pub fn sanitize_plan_type(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > 64
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Sanitize a Codex `session_id` / `conversation_id` (`^[A-Za-z0-9._:-]{1,128}$`).
pub fn sanitize_session_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return None;
    }
    if trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
    {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn is_valid_issued_chatgpt_client_id(client_id: &str) -> bool {
    let Some(suffix) = client_id.strip_prefix("oaiapp_") else {
        return false;
    };
    !suffix.is_empty()
        && suffix.len() <= 256
        && suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// Encode key/value pairs as `application/x-www-form-urlencoded`.
pub fn encode_form_pairs(pairs: &[(&str, &str)]) -> String {
    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        ser.append_pair(k, v);
    }
    ser.finish()
}

/// Build an OAuth authorization URL deterministically from explicit PKCE parameters.
#[allow(clippy::too_many_arguments)]
pub fn build_authorize_url(
    mode: OAuthMode,
    redirect_uri: &str,
    state: &str,
    nonce: Option<&str>,
    verifier: &str,
    issued_client_id: Option<&str>,
    host_id: Option<&str>,
    request_consent: bool,
) -> YachiyoResult<String> {
    if state.trim().is_empty() || verifier.trim().is_empty() {
        return Err(YachiyoError::InvalidArgument(
            "oauth_state_or_verifier_empty".into(),
        ));
    }
    let challenge = pkce_s256_challenge(verifier);

    match mode {
        OAuthMode::Codex => {
            let query = encode_form_pairs(&[
                ("response_type", "code"),
                ("client_id", CODEX_CLIENT_ID),
                ("redirect_uri", redirect_uri),
                ("scope", CODEX_SCOPES),
                ("code_challenge", &challenge),
                ("code_challenge_method", "S256"),
                ("id_token_add_organizations", "true"),
                ("codex_cli_simplified_flow", "true"),
                ("state", state),
                ("originator", CODEX_ORIGINATOR),
            ]);
            Ok(format!("{CODEX_AUTHORIZATION_ENDPOINT}?{query}"))
        }
        OAuthMode::Chatgpt => {
            let trimmed_issued = issued_client_id
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let first = trimmed_issued.is_none();
            let client_id = trimmed_issued.unwrap_or(INITIAL_CHATGPT_CLIENT_ID);
            let fallback_host = format!("urn:uuid:{}", Uuid::new_v4());
            let resolved_host = host_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&fallback_host);
            let resolved_nonce = nonce
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| YachiyoError::InvalidArgument("chatgpt_oauth_nonce_required".into()))?;

            let mut pairs: Vec<(&str, &str)> = vec![
                ("client_id", client_id),
                ("ext_agent_host_id", resolved_host),
            ];
            if first {
                pairs.push(("agent_name_hint", "Yachiyo Claw"));
            }
            if request_consent {
                pairs.push(("prompt", "consent"));
            }
            pairs.extend_from_slice(&[
                ("response_type", "code"),
                ("redirect_uri", redirect_uri),
                ("scope", CHATGPT_SCOPES),
                ("resource", CHATGPT_RESOURCE),
                ("state", state),
                ("nonce", resolved_nonce),
                ("code_challenge_method", "S256"),
                ("code_challenge", &challenge),
            ]);
            let query = encode_form_pairs(&pairs);
            Ok(format!("{CHATGPT_AUTHORIZATION_ENDPOINT}?{query}"))
        }
    }
}

/// Prepare a fresh dual-mode OAuth PKCE S256 attempt (`codex` or `chatgpt`).
pub fn oauth_prepare(req: &OAuthPrepareRequest) -> YachiyoResult<OAuthPreparedAttempt> {
    if req.port == Some(0) {
        return Err(YachiyoError::InvalidArgument("oauth_port_must_be_nonzero".into()));
    }
    let state = generate_pkce_token(32);
    let verifier = generate_pkce_token(32);
    let challenge = pkce_s256_challenge(&verifier);

    match req.mode {
        OAuthMode::Codex => {
            let port = req.port.unwrap_or(CODEX_CALLBACK_PORT);
            let redirect_uri = format!("http://localhost:{port}{CALLBACK_PATH}");
            let authorize_url = build_authorize_url(
                OAuthMode::Codex,
                &redirect_uri,
                &state,
                None,
                &verifier,
                Some(CODEX_CLIENT_ID),
                None,
                false,
            )?;
            Ok(OAuthPreparedAttempt {
                mode: OAuthMode::Codex,
                authorize_url,
                redirect_uri,
                state,
                nonce: None,
                verifier,
                challenge,
                issued_client_id: Some(CODEX_CLIENT_ID.to_string()),
                token_endpoint: CODEX_TOKEN_ENDPOINT.to_string(),
            })
        }
        OAuthMode::Chatgpt => {
            let port = req.port.unwrap_or(CODEX_CALLBACK_PORT);
            let redirect_uri = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");
            let nonce = generate_pkce_token(32);
            let issued_client_id = req
                .issued_client_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let host_id = req
                .host_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("urn:uuid:{}", Uuid::new_v4()));
            let authorize_url = build_authorize_url(
                OAuthMode::Chatgpt,
                &redirect_uri,
                &state,
                Some(&nonce),
                &verifier,
                issued_client_id.as_deref(),
                Some(&host_id),
                req.request_consent.unwrap_or(false),
            )?;
            Ok(OAuthPreparedAttempt {
                mode: OAuthMode::Chatgpt,
                authorize_url,
                redirect_uri,
                state,
                nonce: Some(nonce),
                verifier,
                challenge,
                issued_client_id,
                token_endpoint: CHATGPT_TOKEN_ENDPOINT.to_string(),
            })
        }
    }
}

fn contains_space_or_control(value: &str) -> bool {
    value.bytes().any(|b| b <= 32 || b == 127)
}

fn strip_fragment(raw: &str) -> &str {
    match raw.find('#') {
        Some(idx) => &raw[..idx],
        None => raw,
    }
}

fn parse_query_no_duplicates(raw_query: &str) -> YachiyoResult<BTreeMap<String, String>> {
    let mut map = BTreeMap::new();
    if raw_query.is_empty() {
        return Ok(map);
    }
    for part in raw_query.split('&') {
        if part.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = match part.split_once('=') {
            Some((k, v)) => (k, v),
            None => (part, ""),
        };
        let key: String = url::form_urlencoded::parse(raw_k.as_bytes())
            .next()
            .map(|(k, _)| k.into_owned())
            .unwrap_or_default();
        // Decode value identically to application/x-www-form-urlencoded (`+` -> space, `%XX` -> UTF-8).
        let value = decode_form_component(raw_v);
        if map.insert(key, value).is_some() {
            return Err(YachiyoError::Auth("oauth_invalid_callback".into()));
        }
    }
    Ok(map)
}

fn decode_form_component(raw: &str) -> String {
    let probe = format!("k={raw}");
    url::form_urlencoded::parse(probe.as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default()
}

fn is_allowed_codex_loopback(url: &Url, expected_port: u16) -> bool {
    if url.scheme() != "http" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.port() != Some(expected_port) {
        return false;
    }
    match url.host() {
        Some(Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(v4)) => v4.octets() == [127, 0, 0, 1],
        Some(Host::Ipv6(v6)) => v6.is_loopback(),
        None => false,
    }
}

/// Parse and validate an OAuth callback (both live loopback requests and resilient pasted URLs/queries/fragments).
pub fn oauth_parse_callback(req: &OAuthParseCallbackRequest) -> YachiyoResult<OAuthParsedCallback> {
    if req.input.len() > MAX_CALLBACK_INPUT_LEN {
        return Err(YachiyoError::Auth("oauth_invalid_callback".into()));
    }
    if req.expected_state.trim().is_empty() {
        return Err(YachiyoError::InvalidArgument(
            "oauth_expected_state_empty".into(),
        ));
    }
    let trimmed = req.input.trim();
    if trimmed.is_empty() {
        return Err(YachiyoError::Auth("oauth_invalid_callback".into()));
    }

    let raw_query: String = if !req.pasted {
        // Loopback HTTP target line: must be exact relative `/auth/callback?...` with no fragment.
        if contains_space_or_control(trimmed) || trimmed.contains('#') || trimmed.contains("://") {
            return Err(YachiyoError::Auth("oauth_callback_address_mismatch".into()));
        }
        let Some(rest) = trimmed.strip_prefix(CALLBACK_PATH) else {
            return Err(YachiyoError::Auth("oauth_callback_address_mismatch".into()));
        };
        if rest.is_empty() {
            String::new()
        } else if let Some(q) = rest.strip_prefix('?') {
            q.to_string()
        } else {
            return Err(YachiyoError::Auth("oauth_callback_address_mismatch".into()));
        }
    } else if req.mode == OAuthMode::Codex {
        // Resilient Codex paste parser: strips wrapped newlines from mobile apps/browsers and
        // accepts full loopback URLs (localhost / 127.0.0.1 / [::1]), relative `/auth/callback?...`,
        // bare `?code=...`, bare `code=...`, and `#code=...` fragment payloads.
        let compact: String = trimmed
            .chars()
            .filter(|c| *c != '\r' && *c != '\n')
            .collect();
        if compact.is_empty() || contains_space_or_control(&compact) {
            return Err(YachiyoError::Auth("oauth_invalid_callback".into()));
        }
        if let Some(after_q) = compact.strip_prefix('?') {
            strip_fragment(after_q).to_string()
        } else if let Some(after_hash) = compact.strip_prefix('#') {
            after_hash.to_string()
        } else if let Some(after_path) = compact.strip_prefix(&format!("{CALLBACK_PATH}?")) {
            strip_fragment(after_path).to_string()
        } else if !compact.contains("://")
            && (compact.starts_with("code=")
                || compact.starts_with("state=")
                || compact.starts_with("error=")
                || compact.starts_with("scope="))
        {
            strip_fragment(&compact).to_string()
        } else {
            let expected_port = Url::parse(&req.expected_redirect_uri)
                .ok()
                .and_then(|u| u.port())
                .unwrap_or(CODEX_CALLBACK_PORT);
            let parsed = Url::parse(&compact)
                .map_err(|_| YachiyoError::Auth("oauth_callback_address_mismatch".into()))?;
            if !is_allowed_codex_loopback(&parsed, expected_port) || parsed.path() != CALLBACK_PATH
            {
                return Err(YachiyoError::Auth("oauth_callback_address_mismatch".into()));
            }
            if let Some(q) = parsed.query() {
                q.to_string()
            } else if let Some(frag) = parsed.fragment() {
                if frag.contains("code=") || frag.contains("state=") || frag.contains("error=") {
                    frag.to_string()
                } else {
                    String::new()
                }
            } else {
                String::new()
            }
        }
    } else {
        // Strict ChatGPT pasted callback: must match expected scheme, host, port, path, no fragment/userinfo.
        if contains_space_or_control(trimmed) {
            return Err(YachiyoError::Auth("oauth_invalid_callback".into()));
        }
        let expected = Url::parse(&req.expected_redirect_uri)
            .map_err(|_| YachiyoError::InvalidArgument("invalid_expected_redirect_uri".into()))?;
        let parsed = Url::parse(trimmed)
            .map_err(|_| YachiyoError::Auth("oauth_callback_address_mismatch".into()))?;
        if parsed.scheme() != expected.scheme()
            || parsed.host() != expected.host()
            || parsed.port() != expected.port()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.path() != expected.path()
            || parsed.fragment().is_some()
        {
            return Err(YachiyoError::Auth("oauth_callback_address_mismatch".into()));
        }
        parsed.query().unwrap_or("").to_string()
    };

    let params = parse_query_no_duplicates(&raw_query)?;
    let state = params.get("state").cloned();
    match state.as_deref() {
        Some(actual) if constant_time_eq(actual, &req.expected_state) => {}
        _ => return Err(YachiyoError::Auth("oauth_callback_state_mismatch".into())),
    }

    if let Some(error) = params.get("error").cloned() {
        return Ok(OAuthParsedCallback {
            code: None,
            state,
            client_id: None,
            denied: true,
            error: Some(error),
            error_description: params.get("error_description").cloned(),
        });
    }

    let client_id = match req.mode {
        OAuthMode::Codex => {
            if let Some(cid) = params.get("client_id") {
                if !constant_time_eq(cid, CODEX_CLIENT_ID) {
                    return Err(YachiyoError::Auth("oauth_callback_client_mismatch".into()));
                }
            }
            Some(CODEX_CLIENT_ID.to_string())
        }
        OAuthMode::Chatgpt => match params.get("client_id") {
            Some(cid) => {
                if !is_valid_issued_chatgpt_client_id(cid) {
                    return Err(YachiyoError::Auth("oauth_callback_client_mismatch".into()));
                }
                Some(cid.clone())
            }
            None => None,
        },
    };

    let code = params
        .get("code")
        .map(String::as_str)
        .filter(|c| !c.trim().is_empty() && c.len() <= MAX_CODE_LEN)
        .ok_or_else(|| YachiyoError::Auth("oauth_invalid_callback".into()))?
        .to_string();

    Ok(OAuthParsedCallback {
        code: Some(code),
        state,
        client_id,
        denied: false,
        error: None,
        error_description: None,
    })
}

/// Extract OIDC & OpenAI auth claims (`chatgpt_account_id`, `chatgpt_plan_type`, `email`, `sub`, `exp`)
/// from a JWT payload without mutating or trusting unverified header values.
pub fn extract_jwt_claims(token: &str) -> YachiyoResult<OAuthJwtClaims> {
    let trimmed = token.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_JWT_LEN {
        return Err(YachiyoError::Auth("oauth_invalid_jwt".into()));
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.len() != 3 || parts[1].is_empty() {
        return Err(YachiyoError::Auth("oauth_invalid_jwt".into()));
    }

    let payload_b64 = parts[1].trim_end_matches('=');
    let decoded = URL_SAFE_NO_PAD
        .decode(payload_b64)
        .map_err(|_| YachiyoError::Auth("oauth_invalid_jwt".into()))?;
    let payload: Value = serde_json::from_slice(&decoded)
        .map_err(|_| YachiyoError::Auth("oauth_invalid_jwt".into()))?;
    let Some(obj) = payload.as_object() else {
        return Err(YachiyoError::Auth("oauth_invalid_jwt".into()));
    };

    let sub = obj
        .get("sub")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 512)
        .map(str::to_string);

    let email = obj
        .get("email")
        .and_then(Value::as_str)
        .or_else(|| {
            obj.get(OPENAI_PROFILE_CLAIM)
                .and_then(Value::as_object)
                .and_then(|p| p.get("email"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 320)
        .map(str::to_string);

    let exp = obj.get("exp").and_then(Value::as_i64).filter(|&v| v > 0);

    let auth_obj = obj.get(OPENAI_AUTH_CLAIM).and_then(Value::as_object);
    let chatgpt_account_id = auth_obj
        .and_then(|a| a.get("chatgpt_account_id"))
        .and_then(Value::as_str)
        .and_then(sanitize_chatgpt_account_id);

    let chatgpt_plan_type = auth_obj
        .and_then(|a| a.get("chatgpt_plan_type"))
        .and_then(Value::as_str)
        .and_then(sanitize_plan_type);

    let organizations = auth_obj
        .and_then(|a| a.get("organizations"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    if let Some(s) = item.as_str() {
                        let t = s.trim();
                        if !t.is_empty() {
                            return Some(t.to_string());
                        }
                    } else if let Some(o) = item.as_object() {
                        if let Some(id) = o
                            .get("id")
                            .or_else(|| o.get("title"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            return Some(id.to_string());
                        }
                    }
                    None
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(OAuthJwtClaims {
        sub,
        email,
        exp,
        chatgpt_account_id,
        chatgpt_plan_type,
        organizations,
    })
}

/// Map upstream OAuth HTTP status + JSON body to stable Yachiyo `oauth_*` error codes
/// (mirrors `ChatGptOAuthClient.java:333-362`).
pub fn map_oauth_upstream_error(status: u16, body: &str) -> String {
    let mut upstream = String::new();
    if let Ok(Value::Object(payload)) = serde_json::from_str::<Value>(body) {
        if let Some(detail) = payload.get("error").and_then(Value::as_object) {
            if let Some(code) = detail.get("code").and_then(Value::as_str) {
                upstream = code.to_string();
            } else if let Some(ty) = detail.get("type").and_then(Value::as_str) {
                upstream = ty.to_string();
            }
        } else if let Some(err_str) = payload.get("error").and_then(Value::as_str) {
            upstream = err_str.to_string();
        }
    }

    match upstream.as_str() {
        "invalid_grant"
        | "invalid_client"
        | "access_denied"
        | "invalid_refresh_token"
        | "token_expired"
        | "refresh_token_expired"
        | "refresh_token_invalidated"
        | "refresh_token_reused" => format!("oauth_{upstream}"),
        "unauthorized_client" => "oauth_invalid_client".to_string(),
        "unsupported_country_region_territory" => "oauth_unsupported_region".to_string(),
        _ => match status {
            403 => "oauth_upstream_forbidden".to_string(),
            429 => "oauth_rate_limited".to_string(),
            _ => "oauth_upstream_unavailable".to_string(),
        },
    }
}

/// Resolve Codex token expiration timestamp (ms) with 30-day cap and JWT `exp` fallback.
pub fn resolve_codex_expires_at_ms(
    now_ms: i64,
    expires_in_seconds: i64,
    jwt_exp_seconds: Option<i64>,
) -> YachiyoResult<i64> {
    if expires_in_seconds > 0 && expires_in_seconds <= MAX_CODEX_TTL_SECONDS {
        return Ok(now_ms.saturating_add(expires_in_seconds.saturating_mul(1000)));
    }
    if let Some(exp_sec) = jwt_exp_seconds {
        if exp_sec > now_ms / 1000 {
            let max_exp = now_ms.saturating_add(MAX_CODEX_TTL_SECONDS * 1000);
            return Ok(exp_sec.saturating_mul(1000).min(max_exp));
        }
    }
    if expires_in_seconds > MAX_CODEX_TTL_SECONDS {
        return Ok(now_ms.saturating_add(MAX_CODEX_TTL_SECONDS * 1000));
    }
    Err(YachiyoError::Auth("oauth_invalid_token_response".into()))
}

/// Parse an OAuth token exchange/refresh JSON response into an `OAuthTokenSet`.
pub fn parse_token_response(
    data: &Value,
    now_ms: i64,
    existing_scope: Option<&str>,
    existing_refresh_token: Option<&str>,
    mode: OAuthMode,
) -> YachiyoResult<OAuthTokenSet> {
    let Some(obj) = data.as_object() else {
        return Err(YachiyoError::Auth("oauth_invalid_token_response".into()));
    };
    let get_str = |k: &str| -> String {
        obj.get(k)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };

    let access_token = get_str("access_token");
    let returned_refresh = get_str("refresh_token");
    let refresh_token = if !returned_refresh.trim().is_empty() {
        Some(returned_refresh)
    } else {
        existing_refresh_token
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let id_token = {
        let raw = get_str("id_token");
        if raw.trim().is_empty() {
            None
        } else {
            Some(raw)
        }
    };
    let token_type = get_str("token_type");
    let raw_scope = get_str("scope");
    let scope = if !raw_scope.trim().is_empty() {
        raw_scope
    } else if let Some(prev) = existing_scope.filter(|s| !s.trim().is_empty()) {
        prev.to_string()
    } else if mode == OAuthMode::Codex {
        CODEX_SCOPES.to_string()
    } else {
        String::new()
    };
    let expires_in = obj.get("expires_in").and_then(Value::as_i64).unwrap_or(0);

    let access_claims = extract_jwt_claims(&access_token).ok();
    let id_claims = id_token.as_deref().and_then(|t| extract_jwt_claims(t).ok());

    let expires_at_ms = match mode {
        OAuthMode::Codex => {
            if (!token_type.trim().is_empty() && !token_type.eq_ignore_ascii_case("Bearer"))
                || access_token.trim().is_empty()
                || refresh_token.is_none()
            {
                return Err(YachiyoError::Auth("oauth_invalid_token_response".into()));
            }
            let jwt_exp = access_claims.as_ref().and_then(|c| c.exp);
            Some(resolve_codex_expires_at_ms(now_ms, expires_in, jwt_exp)?)
        }
        OAuthMode::Chatgpt => {
            let invalid = !token_type.eq_ignore_ascii_case("Bearer")
                || access_token.trim().is_empty()
                || refresh_token.is_none()
                || expires_in <= 0
                || expires_in > MAX_CHATGPT_TTL_SECONDS;
            if invalid && (existing_scope.is_some() || is_plan_granted(&scope) || id_token.is_none())
            {
                return Err(YachiyoError::Auth("oauth_invalid_token_response".into()));
            }
            let clamped = expires_in.clamp(0, MAX_CHATGPT_TTL_SECONDS);
            Some(now_ms.saturating_add(clamped.saturating_mul(1000)))
        }
    };

    let account_id = id_claims
        .as_ref()
        .and_then(|c| c.chatgpt_account_id.clone())
        .or_else(|| access_claims.as_ref().and_then(|c| c.chatgpt_account_id.clone()));
    let plan_type = id_claims
        .as_ref()
        .and_then(|c| c.chatgpt_plan_type.clone())
        .or_else(|| access_claims.as_ref().and_then(|c| c.chatgpt_plan_type.clone()));
    let email = id_claims
        .as_ref()
        .and_then(|c| c.email.clone())
        .or_else(|| access_claims.as_ref().and_then(|c| c.email.clone()));

    Ok(OAuthTokenSet {
        access_token,
        refresh_token,
        id_token,
        token_type: if token_type.trim().is_empty() {
            "Bearer".to_string()
        } else {
            token_type
        },
        expires_at_ms,
        scope: if scope.is_empty() { None } else { Some(scope) },
        account_id,
        plan_type,
        email,
    })
}

/// Recursively strips `"$schema"` keys and rewrites `"oneOf"` into `"anyOf"` (merging cleanly
/// if `"anyOf"` already exists) for OpenAI / Codex Responses tool JSON Schemas.
fn sanitize_json_schema_for_codex(node: Value) -> Value {
    match node {
        Value::Array(items) => Value::Array(
            items
                .into_iter()
                .map(sanitize_json_schema_for_codex)
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (key, value) in map {
                if key == "$schema" {
                    continue;
                }
                if key == "oneOf" {
                    let sanitized_branches = match value {
                        Value::Array(arr) => arr
                            .into_iter()
                            .map(sanitize_json_schema_for_codex)
                            .collect::<Vec<_>>(),
                        other => vec![sanitize_json_schema_for_codex(other)],
                    };
                    match out.get_mut("anyOf") {
                        Some(Value::Array(existing)) => existing.extend(sanitized_branches),
                        _ => {
                            out.insert("anyOf".to_string(), Value::Array(sanitized_branches));
                        }
                    }
                    continue;
                }
                if key == "anyOf" {
                    if let Value::Array(arr) = value {
                        let sanitized_branches = arr
                            .into_iter()
                            .map(sanitize_json_schema_for_codex)
                            .collect::<Vec<_>>();
                        match out.get_mut("anyOf") {
                            Some(Value::Array(existing)) => existing.extend(sanitized_branches),
                            _ => {
                                out.insert("anyOf".to_string(), Value::Array(sanitized_branches));
                            }
                        }
                        continue;
                    }
                }
                out.insert(key, sanitize_json_schema_for_codex(value));
            }
            Value::Object(out)
        }
        other => other,
    }
}

/// Normalize an OpenAI Responses API request for the Codex backend (`chatgpt.com/backend-api/codex/responses`).
///
/// - Enforces `store: false`, `stream: true`, and non-empty `instructions`.
/// - Strips all 17 Codex-rejected top-level fields + `item_reference` entries in `input`.
/// - Rewrites `role: "system"` items in `input` to `role: "developer"`.
/// - Builds authoritative Codex headers (`Authorization`, `ChatGPT-Account-Id`, `originator`,
///   `User-Agent`, `OpenAI-Beta: responses=experimental`, `session_id`, `conversation_id`).
pub fn codex_normalize_request(req: &CodexNormalizeRequest) -> YachiyoResult<CodexNormalizedRequest> {
    let Some(src_obj) = req.body.as_object() else {
        return Err(YachiyoError::InvalidArgument(
            "chatgpt_account_invalid_request".into(),
        ));
    };

    let mut body: Map<String, Value> = src_obj.clone();
    let mut stripped_fields: Vec<String> = Vec::new();

    // 1. Validate & normalize `input` (string -> single user message, array -> filter & rewrite)
    let raw_input = body.get("input").cloned().ok_or_else(|| {
        YachiyoError::InvalidArgument("chatgpt_account_invalid_request".into())
    })?;
    let items: Vec<Value> = match raw_input {
        Value::String(text) => vec![serde_json::json!({
            "role": "user",
            "content": text,
        })],
        Value::Array(arr) => arr,
        _ => {
            return Err(YachiyoError::InvalidArgument(
                "chatgpt_account_invalid_request".into(),
            ));
        }
    };

    let mut stripped_item_reference = false;
    let normalized_items: Vec<Value> = items
        .into_iter()
        .filter(|item| {
            let is_ref = item
                .as_object()
                .and_then(|o| o.get("type"))
                .and_then(Value::as_str)
                == Some("item_reference");
            if is_ref {
                stripped_item_reference = true;
            }
            !is_ref
        })
        .map(|item| {
            if let Value::Object(mut obj) = item {
                if obj.get("role").and_then(Value::as_str) == Some("system") {
                    obj.insert("role".to_string(), Value::String("developer".to_string()));
                }
                Value::Object(obj)
            } else {
                item
            }
        })
        .collect();
    if stripped_item_reference {
        stripped_fields.push("input.item_reference".to_string());
    }
    body.insert("input".to_string(), Value::Array(normalized_items));

    // 2. Strip all Codex-unsupported top-level parameters
    for &field in CODEX_UNSUPPORTED_FIELDS {
        if body.remove(field).is_some() {
            stripped_fields.push(field.to_string());
        }
    }

    // 2b. Normalize `tools` schemas (`$schema` removal, `oneOf` -> `anyOf`) and `tool_choice`
    let has_tools = matches!(body.get("tools"), Some(Value::Array(arr)) if !arr.is_empty());
    if !has_tools {
        if body.remove("tool_choice").is_some() {
            stripped_fields.push("tool_choice".to_string());
        }
    } else {
        if body.get("tool_choice").and_then(Value::as_str) == Some("required") {
            body.insert("tool_choice".to_string(), Value::String("auto".to_string()));
        }
        if let Some(Value::Array(tools)) = body.get_mut("tools") {
            for tool in tools.iter_mut() {
                if let Some(obj) = tool.as_object_mut() {
                    if let Some(params) = obj.remove("parameters") {
                        obj.insert(
                            "parameters".to_string(),
                            sanitize_json_schema_for_codex(params),
                        );
                    }
                    if let Some(func_obj) = obj.get_mut("function").and_then(Value::as_object_mut) {
                        if let Some(params) = func_obj.remove("parameters") {
                            func_obj.insert(
                                "parameters".to_string(),
                                sanitize_json_schema_for_codex(params),
                            );
                        }
                    }
                }
            }
        }
    }

    // 3. Ensure non-empty `instructions`
    let has_instructions = body
        .get("instructions")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if !has_instructions {
        let fallback = req
            .default_instructions
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(CODEX_DEFAULT_INSTRUCTIONS);
        body.insert(
            "instructions".to_string(),
            Value::String(fallback.to_string()),
        );
    }

    // 4. Enforce stateless streaming required by Codex backend
    body.insert("stream".to_string(), Value::Bool(true));
    body.insert("store".to_string(), Value::Bool(false));

    // 5. Build authoritative headers
    let mut headers = BTreeMap::new();
    headers.insert("Content-Type".to_string(), "application/json".to_string());
    headers.insert("Accept".to_string(), "text/event-stream".to_string());
    headers.insert("originator".to_string(), CODEX_ORIGINATOR.to_string());
    headers.insert("User-Agent".to_string(), CODEX_USER_AGENT.to_string());
    headers.insert(
        "OpenAI-Beta".to_string(),
        "responses=experimental".to_string(),
    );

    if let Some(tok) = req
        .access_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        headers.insert("Authorization".to_string(), format!("Bearer {tok}"));
    }

    let resolved_account_id = req
        .account_id
        .as_deref()
        .and_then(sanitize_chatgpt_account_id)
        .or_else(|| {
            req.access_token
                .as_deref()
                .and_then(|t| extract_jwt_claims(t).ok())
                .and_then(|c| c.chatgpt_account_id)
        });
    if let Some(acct) = resolved_account_id {
        headers.insert("ChatGPT-Account-Id".to_string(), acct);
    }

    let prompt_cache_key = body
        .get("prompt_cache_key")
        .and_then(Value::as_str)
        .and_then(sanitize_session_id);
    let session_id = req
        .session_id
        .as_deref()
        .and_then(sanitize_session_id)
        .or(prompt_cache_key)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let conversation_id = req
        .conversation_id
        .as_deref()
        .and_then(sanitize_session_id)
        .unwrap_or_else(|| session_id.clone());
    headers.insert("session_id".to_string(), session_id);
    headers.insert("conversation_id".to_string(), conversation_id);

    Ok(CodexNormalizedRequest {
        url: CODEX_RESPONSES_URL.to_string(),
        headers,
        body: Value::Object(body),
        stripped_fields,
        fallback_models: codex_fallback_models(),
    })
}

// ============================================================================
// Async Single-Flight OAuth Refresh Coordinator
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct RefreshKey {
    mode: OAuthMode,
    client_id: String,
    refresh_token_hash: [u8; 32],
}

impl RefreshKey {
    fn from_request(req: &OAuthRefreshRequest) -> Self {
        let client_id = req
            .client_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(match req.mode {
                OAuthMode::Codex => CODEX_CLIENT_ID,
                OAuthMode::Chatgpt => INITIAL_CHATGPT_CLIENT_ID,
            })
            .to_string();
        let digest = Sha256::digest(req.refresh_token.as_bytes());
        let mut hash = [0u8; 32];
        hash.copy_from_slice(&digest);
        Self {
            mode: req.mode,
            client_id,
            refresh_token_hash: hash,
        }
    }
}

#[derive(Clone)]
enum RefreshOutcome {
    Ok(OAuthTokenSet),
    AuthError(String),
    NetworkError(String),
    Timeout(String),
    Cancelled(String),
}

impl RefreshOutcome {
    fn from_result(res: YachiyoResult<OAuthTokenSet>) -> Self {
        match res {
            Ok(tokens) => Self::Ok(tokens),
            Err(YachiyoError::Auth(msg)) => Self::AuthError(msg),
            Err(YachiyoError::Network(msg)) => Self::NetworkError(msg),
            Err(YachiyoError::Timeout(msg)) => Self::Timeout(msg),
            Err(YachiyoError::Cancelled(msg)) => Self::Cancelled(msg),
            Err(other) => Self::AuthError(other.to_string()),
        }
    }

    fn into_result(self) -> YachiyoResult<OAuthTokenSet> {
        match self {
            Self::Ok(tokens) => Ok(tokens),
            Self::AuthError(msg) => Err(YachiyoError::Auth(msg)),
            Self::NetworkError(msg) => Err(YachiyoError::Network(msg)),
            Self::Timeout(msg) => Err(YachiyoError::Timeout(msg)),
            Self::Cancelled(msg) => Err(YachiyoError::Cancelled(msg)),
        }
    }
}

#[derive(Clone)]
struct RecentRotation {
    tokens: OAuthTokenSet,
    completed_at: Instant,
}

#[derive(Default)]
struct CoordinatorState {
    in_flight: HashMap<RefreshKey, watch::Receiver<Option<RefreshOutcome>>>,
    recent: HashMap<RefreshKey, RecentRotation>,
}

impl CoordinatorState {
    fn prune_expired(&mut self, now: Instant) {
        self.recent
            .retain(|_, entry| now.saturating_duration_since(entry.completed_at) <= RECENT_ROTATION_TTL);
        if self.recent.len() > MAX_RECENT_ROTATIONS {
            if let Some(oldest_key) = self
                .recent
                .iter()
                .min_by_key(|(_, v)| v.completed_at)
                .map(|(k, _)| k.clone())
            {
                self.recent.remove(&oldest_key);
            }
        }
    }
}

struct InFlightDropGuard<'a> {
    state: &'a Mutex<CoordinatorState>,
    key: RefreshKey,
    tx: Option<watch::Sender<Option<RefreshOutcome>>>,
}

impl Drop for InFlightDropGuard<'_> {
    fn drop(&mut self) {
        if let Some(tx) = self.tx.take() {
            self.state.lock().in_flight.remove(&self.key);
            let _ = tx.send(Some(RefreshOutcome::Cancelled(
                "oauth_refresh_leader_cancelled".to_string(),
            )));
        }
    }
}

/// Async single-flight refresh coordinator preventing concurrent 401 storms from invalidating
/// rotating OpenAI/Codex refresh tokens.
#[derive(Default)]
pub struct OAuthRefreshCoordinator {
    state: Mutex<CoordinatorState>,
}

impl OAuthRefreshCoordinator {
    pub fn new() -> Self {
        Self::default()
    }

    /// Execute a refresh with single-flight deduplication and `failed_access_token` rotation awareness.
    ///
    /// - If another caller already rotated `req.refresh_token` away from `req.failed_access_token`,
    ///   immediately returns the fresh cached `OAuthTokenSet` without re-posting the old refresh token.
    /// - If another caller is currently refreshing the same `(mode, client_id, refresh_token)`,
    ///   suspends until that leader finishes and shares its result.
    pub async fn execute_single_flight<F, Fut>(
        &self,
        req: &OAuthRefreshRequest,
        fetcher: F,
    ) -> YachiyoResult<OAuthTokenSet>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = YachiyoResult<OAuthTokenSet>>,
    {
        if req.refresh_token.trim().is_empty() {
            return Err(YachiyoError::Auth("oauth_missing_refresh_token".into()));
        }

        let key = RefreshKey::from_request(req);
        let failed_tok = req
            .failed_access_token
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let existing_rx: Option<watch::Receiver<Option<RefreshOutcome>>>;
        let leader_tx: Option<watch::Sender<Option<RefreshOutcome>>>;

        {
            let now = Instant::now();
            let mut guard = self.state.lock();
            guard.prune_expired(now);

            // 1. Check recent completed rotation first!
            if let Some(recent) = guard.recent.get(&key) {
                let age = now.saturating_duration_since(recent.completed_at);
                let can_reuse = match failed_tok {
                    // Another request already rotated past the failing access token -> reuse!
                    Some(stale) => !constant_time_eq(&recent.tokens.access_token, stale),
                    // No stale marker: coalesce rapid duplicate force-refreshes within 5s window.
                    None => age < NO_STALE_TOKEN_COALESCE_WINDOW,
                };
                if can_reuse {
                    return Ok(recent.tokens.clone());
                }
            }

            // 2. Join existing in-flight leader if present.
            if let Some(rx) = guard.in_flight.get(&key) {
                existing_rx = Some(rx.clone());
                leader_tx = None;
            } else {
                let (tx, rx) = watch::channel(None);
                guard.in_flight.insert(key.clone(), rx);
                existing_rx = None;
                leader_tx = Some(tx);
            }
        }

        // Follower path: wait for leader outcome via watch channel (zero lost-wakeup races).
        if let Some(mut rx) = existing_rx {
            loop {
                if let Some(outcome) = rx.borrow().clone() {
                    return outcome.into_result();
                }
                if rx.changed().await.is_err() {
                    return Err(YachiyoError::Cancelled(
                        "oauth_refresh_leader_dropped".into(),
                    ));
                }
            }
        }

        // Leader path: RAII drop guard guarantees cleanup + follower wakeup even on cancel/panic.
        let mut drop_guard = InFlightDropGuard {
            state: &self.state,
            key: key.clone(),
            tx: leader_tx,
        };

        let result = fetcher().await;
        let outcome = RefreshOutcome::from_result(result);

        let completed_tx = drop_guard.tx.take();
        {
            let now = Instant::now();
            let mut guard = self.state.lock();
            guard.in_flight.remove(&key);
            if let RefreshOutcome::Ok(ref tokens) = outcome {
                guard.recent.insert(
                    key,
                    RecentRotation {
                        tokens: tokens.clone(),
                        completed_at: now,
                    },
                );
                guard.prune_expired(now);
            }
        }

        if let Some(tx) = completed_tx {
            let _ = tx.send(Some(outcome.clone()));
        }

        outcome.into_result()
    }

    /// Perform an OAuth `refresh_token` grant over `HttpClientEngine` with single-flight deduplication.
    pub async fn refresh_http(
        &self,
        http: &HttpClientEngine,
        req: OAuthRefreshRequest,
    ) -> YachiyoResult<OAuthTokenSet> {
        let endpoint = token_endpoint(req.mode);
        let policy = SsrfPolicy {
            allow_localhost: false,
            allow_private_lan: false,
            allow_http: false,
            allowed_hosts: vec!["auth.openai.com".to_string()],
        };
        self.refresh_http_at_endpoint(http, req, endpoint, Some(policy))
            .await
    }

    /// Internal/testable HTTP refresh targeting a specific endpoint & SSRF policy.
    pub async fn refresh_http_at_endpoint(
        &self,
        http: &HttpClientEngine,
        req: OAuthRefreshRequest,
        endpoint: &str,
        policy: Option<SsrfPolicy>,
    ) -> YachiyoResult<OAuthTokenSet> {
        let mode = req.mode;
        let refresh_token = req.refresh_token.clone();
        let proxy_url = req.proxy_url.clone();
        let client_id = req
            .client_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(match mode {
                OAuthMode::Codex => CODEX_CLIENT_ID,
                OAuthMode::Chatgpt => INITIAL_CHATGPT_CLIENT_ID,
            })
            .to_string();
        let endpoint_owned = endpoint.to_string();

        self.execute_single_flight(&req, || async move {
            let form_body = match mode {
                OAuthMode::Codex => encode_form_pairs(&[
                    ("grant_type", "refresh_token"),
                    ("client_id", CODEX_CLIENT_ID),
                    ("refresh_token", &refresh_token),
                ]),
                OAuthMode::Chatgpt => encode_form_pairs(&[
                    ("grant_type", "refresh_token"),
                    ("client_id", &client_id),
                    ("refresh_token", &refresh_token),
                    ("resource", CHATGPT_RESOURCE),
                ]),
            };

            let mut headers = BTreeMap::new();
            headers.insert(
                "Content-Type".to_string(),
                "application/x-www-form-urlencoded".to_string(),
            );
            headers.insert("Accept".to_string(), "application/json".to_string());

            let response = http
                .execute(
                    HttpRequestSpec {
                        method: "POST".to_string(),
                        url: endpoint_owned,
                        headers,
                        body: Some(form_body),
                        body_base64: None,
                        timeout_ms: Some(OAUTH_HTTP_TIMEOUT_MS),
                        proxy_url,
                        ssrf_policy: policy,
                        max_response_bytes: Some(MAX_OAUTH_RESPONSE_BYTES),
                        follow_redirects: Some(false),
                        request_id: None,
                    },
                    None,
                )
                .await
                .map_err(|err| match err {
                    YachiyoError::Timeout(_) => YachiyoError::Auth("oauth_network_error".into()),
                    YachiyoError::Network(_) => YachiyoError::Auth("oauth_network_error".into()),
                    other => other,
                })?;

            if response.status != 200 {
                let code = map_oauth_upstream_error(response.status, &response.body);
                return Err(YachiyoError::Auth(code));
            }

            let parsed: Value = serde_json::from_str(&response.body)
                .map_err(|_| YachiyoError::Auth("oauth_invalid_token_response".into()))?;
            let now_ms = current_unix_ms();
            parse_token_response(&parsed, now_ms, None, Some(&refresh_token), mode)
        })
        .await
    }

    /// Perform an OAuth `authorization_code` PKCE exchange over `HttpClientEngine`.
    #[allow(clippy::too_many_arguments)]
    pub async fn exchange_code(
        &self,
        http: &HttpClientEngine,
        mode: OAuthMode,
        code: &str,
        verifier: &str,
        redirect_uri: &str,
        client_id: Option<&str>,
        proxy_url: Option<String>,
    ) -> YachiyoResult<OAuthTokenSet> {
        let endpoint = token_endpoint(mode);
        let policy = SsrfPolicy {
            allow_localhost: false,
            allow_private_lan: false,
            allow_http: false,
            allowed_hosts: vec!["auth.openai.com".to_string()],
        };
        self.exchange_code_at_endpoint(
            http,
            mode,
            code,
            verifier,
            redirect_uri,
            client_id,
            proxy_url,
            endpoint,
            Some(policy),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn exchange_code_at_endpoint(
        &self,
        http: &HttpClientEngine,
        mode: OAuthMode,
        code: &str,
        verifier: &str,
        redirect_uri: &str,
        client_id: Option<&str>,
        proxy_url: Option<String>,
        endpoint: &str,
        policy: Option<SsrfPolicy>,
    ) -> YachiyoResult<OAuthTokenSet> {
        let resolved_client = client_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(match mode {
                OAuthMode::Codex => CODEX_CLIENT_ID,
                OAuthMode::Chatgpt => INITIAL_CHATGPT_CLIENT_ID,
            });
        let form_body = match mode {
            OAuthMode::Codex => encode_form_pairs(&[
                ("grant_type", "authorization_code"),
                ("client_id", CODEX_CLIENT_ID),
                ("code", code),
                ("code_verifier", verifier),
                ("redirect_uri", redirect_uri),
            ]),
            OAuthMode::Chatgpt => encode_form_pairs(&[
                ("grant_type", "authorization_code"),
                ("client_id", resolved_client),
                ("code", code),
                ("code_verifier", verifier),
                ("redirect_uri", redirect_uri),
                ("resource", CHATGPT_RESOURCE),
            ]),
        };

        let mut headers = BTreeMap::new();
        headers.insert(
            "Content-Type".to_string(),
            "application/x-www-form-urlencoded".to_string(),
        );
        headers.insert("Accept".to_string(), "application/json".to_string());

        let response = http
            .execute(
                HttpRequestSpec {
                    method: "POST".to_string(),
                    url: endpoint.to_string(),
                    headers,
                    body: Some(form_body),
                    body_base64: None,
                    timeout_ms: Some(OAUTH_HTTP_TIMEOUT_MS),
                    proxy_url,
                    ssrf_policy: policy,
                    max_response_bytes: Some(MAX_OAUTH_RESPONSE_BYTES),
                    follow_redirects: Some(false),
                    request_id: None,
                },
                None,
            )
            .await
            .map_err(|err| match err {
                YachiyoError::Timeout(_) | YachiyoError::Network(_) => {
                    YachiyoError::Auth("oauth_network_error".into())
                }
                other => other,
            })?;

        if response.status != 200 {
            return Err(YachiyoError::Auth(map_oauth_upstream_error(
                response.status,
                &response.body,
            )));
        }

        let parsed: Value = serde_json::from_str(&response.body)
            .map_err(|_| YachiyoError::Auth("oauth_invalid_token_response".into()))?;
        parse_token_response(&parsed, current_unix_ms(), None, None, mode)
    }
}

fn current_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn make_jwt(payload: Value) -> String {
        let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256","kid":"k1"}"#);
        let body = URL_SAFE_NO_PAD.encode(payload.to_string());
        format!("{header}.{body}.signature")
    }

    #[test]
    fn pkce_s256_matches_rfc7636_vector_and_dual_mode_authorize_urls() {
        // RFC 7636 Appendix B test vector (same vector verified in ChatGptOAuthProtocolTest.java)
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            pkce_s256_challenge(verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );

        let codex_url = build_authorize_url(
            OAuthMode::Codex,
            CODEX_REDIRECT_URI,
            "codex-state",
            None,
            verifier,
            Some(CODEX_CLIENT_ID),
            None,
            false,
        )
        .unwrap();
        let parsed = Url::parse(&codex_url).unwrap();
        let params: BTreeMap<String, String> = parsed
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        assert_eq!(parsed.host_str(), Some("auth.openai.com"));
        assert_eq!(parsed.path(), "/oauth/authorize");
        assert_eq!(params.get("client_id").map(String::as_str), Some(CODEX_CLIENT_ID));
        assert_eq!(
            params.get("code_challenge").map(String::as_str),
            Some("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        );
        assert_eq!(params.get("code_challenge_method").map(String::as_str), Some("S256"));
        assert_eq!(params.get("originator").map(String::as_str), Some("codex_cli_rs"));
        assert_eq!(
            params.get("codex_cli_simplified_flow").map(String::as_str),
            Some("true")
        );
        assert!(!params.contains_key("code_verifier"));

        let chatgpt_attempt = oauth_prepare(&OAuthPrepareRequest {
            mode: OAuthMode::Chatgpt,
            port: Some(2345),
            host_id: Some("urn:uuid:host-1".into()),
            issued_client_id: None,
            request_consent: Some(true),
        })
        .unwrap();
        assert_eq!(chatgpt_attempt.redirect_uri, "http://127.0.0.1:2345/auth/callback");
        assert_eq!(chatgpt_attempt.token_endpoint, CHATGPT_TOKEN_ENDPOINT);
        assert!(chatgpt_attempt.nonce.is_some());
        assert!(chatgpt_attempt.authorize_url.contains("client_id=dynamic_agent_client"));
        assert!(chatgpt_attempt.authorize_url.contains("prompt=consent"));
    }

    #[test]
    fn parses_resilient_codex_and_strict_chatgpt_callbacks() {
        let attempt = oauth_prepare(&OAuthPrepareRequest {
            mode: OAuthMode::Codex,
            ..Default::default()
        })
        .unwrap();
        let query = format!(
            "?code=codex%2Bcode&scope=openid+profile+email+offline_access&state={}",
            attempt.state
        );

        let valid_variants = [
            format!("  http://localhost:1455/auth/callback{query}\n"),
            format!("http://127.0.0.1:1455/auth/callback{query}"),
            format!("http://[::1]:1455/auth/callback{query}"),
            format!("http://localhost:1455/auth/callback\n{query}#_=_"),
            query.clone(),
            query[1..].to_string(),
            format!("/auth/callback{query}"),
            format!("#{}", &query[1..]),
        ];

        for variant in valid_variants {
            let parsed = oauth_parse_callback(&OAuthParseCallbackRequest {
                mode: OAuthMode::Codex,
                input: variant.clone(),
                expected_redirect_uri: attempt.redirect_uri.clone(),
                expected_state: attempt.state.clone(),
                pasted: true,
            })
            .unwrap_or_else(|e| panic!("failed to parse valid Codex callback '{variant}': {e}"));
            assert_eq!(parsed.code.as_deref(), Some("codex+code"));
            assert_eq!(parsed.client_id.as_deref(), Some(CODEX_CLIENT_ID));
            assert!(!parsed.denied);
        }

        // Denied error callback
        let denied = oauth_parse_callback(&OAuthParseCallbackRequest {
            mode: OAuthMode::Codex,
            input: format!(
                "http://localhost:1455/auth/callback?error=access_denied&state={}",
                attempt.state
            ),
            expected_redirect_uri: attempt.redirect_uri.clone(),
            expected_state: attempt.state.clone(),
            pasted: true,
        })
        .unwrap();
        assert!(denied.denied);
        assert_eq!(denied.error.as_deref(), Some("access_denied"));

        // Invalid variants rejected
        for invalid in [
            format!("http://localhost:1456/auth/callback{query}"),
            format!("https://localhost:1455/auth/callback{query}"),
            format!("http://localhost:1455/other{query}"),
            "http://localhost:1455/auth/callback?code=x&state=forged".to_string(),
            format!("http://localhost:1455/auth/callback{query}&code=dup"),
            format!("http://localhost:1455/auth/callback{query}&client_id=oaiapp_other"),
            format!("http://localhost:1455@evil.example/auth/callback{query}"),
        ] {
            assert!(
                oauth_parse_callback(&OAuthParseCallbackRequest {
                    mode: OAuthMode::Codex,
                    input: invalid.clone(),
                    expected_redirect_uri: attempt.redirect_uri.clone(),
                    expected_state: attempt.state.clone(),
                    pasted: true,
                })
                .is_err(),
                "expected invalid callback rejection for '{invalid}'"
            );
        }

        // ChatGPT strict paste rejects localhost when 127.0.0.1 is expected and rejects fragments
        let cg = oauth_prepare(&OAuthPrepareRequest {
            mode: OAuthMode::Chatgpt,
            port: Some(1234),
            ..Default::default()
        })
        .unwrap();
        let cg_ok = oauth_parse_callback(&OAuthParseCallbackRequest {
            mode: OAuthMode::Chatgpt,
            input: format!(
                "http://127.0.0.1:1234/auth/callback?code=abc&client_id=oaiapp_valid&state={}",
                cg.state
            ),
            expected_redirect_uri: cg.redirect_uri.clone(),
            expected_state: cg.state.clone(),
            pasted: true,
        })
        .unwrap();
        assert_eq!(cg_ok.code.as_deref(), Some("abc"));
        assert_eq!(cg_ok.client_id.as_deref(), Some("oaiapp_valid"));

        assert!(oauth_parse_callback(&OAuthParseCallbackRequest {
            mode: OAuthMode::Chatgpt,
            input: format!(
                "http://localhost:1234/auth/callback?code=abc&client_id=oaiapp_valid&state={}",
                cg.state
            ),
            expected_redirect_uri: cg.redirect_uri.clone(),
            expected_state: cg.state.clone(),
            pasted: true,
        })
        .is_err());
    }

    #[test]
    fn extracts_jwt_claims_and_sanitizes_header_injection() {
        let jwt = make_jwt(serde_json::json!({
            "sub": "user_123",
            "exp": 1_800_000_000,
            "https://api.openai.com/profile": { "email": "yachiyo@example.com" },
            "https://api.openai.com/auth": {
                "chatgpt_account_id": "acct_abc-123:4",
                "chatgpt_plan_type": " pro ",
                "organizations": [{ "id": "org_1" }, "org_2"]
            }
        }));
        let claims = extract_jwt_claims(&jwt).unwrap();
        assert_eq!(claims.sub.as_deref(), Some("user_123"));
        assert_eq!(claims.email.as_deref(), Some("yachiyo@example.com"));
        assert_eq!(claims.exp, Some(1_800_000_000));
        assert_eq!(claims.chatgpt_account_id.as_deref(), Some("acct_abc-123:4"));
        assert_eq!(claims.chatgpt_plan_type.as_deref(), Some("pro"));
        assert_eq!(claims.organizations, vec!["org_1", "org_2"]);

        let malicious = make_jwt(serde_json::json!({
            "sub": "user_bad",
            "https://api.openai.com/auth": {
                "chatgpt_account_id": "bad\r\nX-Evil: 1"
            }
        }));
        let bad_claims = extract_jwt_claims(&malicious).unwrap();
        assert!(bad_claims.chatgpt_account_id.is_none());
    }

    #[test]
    fn normalizes_codex_responses_request_and_strips_rejected_fields() {
        let jwt = make_jwt(serde_json::json!({
            "https://api.openai.com/auth": { "chatgpt_account_id": "acct_from_jwt" }
        }));

        let normalized = codex_normalize_request(&CodexNormalizeRequest {
            body: serde_json::json!({
                "model": "gpt-5.3-codex",
                "stream": false,
                "store": true,
                "max_output_tokens": 1024,
                "temperature": 0.7,
                "top_p": 0.9,
                "service_tier": "flex",
                "previous_response_id": "resp_old",
                "prompt_cache_key": "sess-xyz-99",
                "reasoning": { "effort": "high", "summary": "auto" },
                "tools": [{ "type": "function", "name": "read_file" }],
                "input": [
                    { "type": "item_reference", "id": "rs_stale" },
                    { "role": "system", "content": "Repo rules" },
                    { "role": "user", "content": "Run checks" }
                ]
            }),
            access_token: Some(jwt.clone()),
            account_id: None,
            session_id: None,
            conversation_id: None,
            default_instructions: None,
        })
        .unwrap();

        assert_eq!(normalized.url, CODEX_RESPONSES_URL);
        assert_eq!(
            normalized.headers.get("Authorization").map(String::as_str),
            Some(format!("Bearer {jwt}").as_str())
        );
        assert_eq!(
            normalized.headers.get("ChatGPT-Account-Id").map(String::as_str),
            Some("acct_from_jwt")
        );
        assert_eq!(
            normalized.headers.get("originator").map(String::as_str),
            Some("codex_cli_rs")
        );
        assert_eq!(
            normalized.headers.get("OpenAI-Beta").map(String::as_str),
            Some("responses=experimental")
        );
        assert_eq!(
            normalized.headers.get("session_id").map(String::as_str),
            Some("sess-xyz-99")
        );
        assert_eq!(
            normalized.headers.get("conversation_id").map(String::as_str),
            Some("sess-xyz-99")
        );

        assert_eq!(normalized.body["store"], Value::Bool(false));
        assert_eq!(normalized.body["stream"], Value::Bool(true));
        assert_eq!(
            normalized.body["instructions"],
            Value::String(CODEX_DEFAULT_INSTRUCTIONS.into())
        );
        assert!(normalized.body.get("max_output_tokens").is_none());
        assert!(normalized.body.get("temperature").is_none());
        assert!(normalized.body.get("top_p").is_none());
        assert!(normalized.body.get("service_tier").is_none());
        assert!(normalized.body.get("previous_response_id").is_none());
        assert_eq!(normalized.body["reasoning"]["effort"], "high");

        let input = normalized.body["input"].as_array().unwrap();
        assert_eq!(input.len(), 2);
        assert_eq!(input[0]["role"], "developer");
        assert_eq!(input[1]["role"], "user");
        assert!(normalized.stripped_fields.contains(&"input.item_reference".to_string()));
        assert!(normalized.stripped_fields.contains(&"max_output_tokens".to_string()));
        assert!(normalized.fallback_models.contains(&"gpt-5.4".to_string()));
        assert!(normalized.fallback_models.contains(&"gpt-5.3-codex".to_string()));
    }

    #[test]
    fn normalizes_codex_tools_tool_choice_and_json_schema_recursively() {
        // 1. Missing or empty tools -> removes `tool_choice`
        for tools_field in [None, Some(serde_json::json!([]))] {
            let mut body = serde_json::json!({
                "model": "gpt-5.4",
                "tool_choice": "required",
                "input": "hello"
            });
            if let Some(t) = tools_field {
                body["tools"] = t;
            }
            let res = codex_normalize_request(&CodexNormalizeRequest {
                body,
                access_token: None,
                account_id: None,
                session_id: Some("sess-no-tools".into()),
                conversation_id: None,
                default_instructions: None,
            })
            .unwrap();
            assert!(res.body.get("tool_choice").is_none());
            assert!(res.stripped_fields.contains(&"tool_choice".to_string()));
        }

        // 2. Non-empty tools -> rewrites `tool_choice: "required"` -> `"auto"`, strips `$schema`,
        //    and recursively converts `oneOf` -> `anyOf` (merging cleanly with existing `anyOf`).
        let res = codex_normalize_request(&CodexNormalizeRequest {
            body: serde_json::json!({
                "model": "gpt-5.4",
                "tool_choice": "required",
                "tools": [{
                    "type": "function",
                    "name": "device_action",
                    "parameters": {
                        "$schema": "https://json-schema.org/draft/2020-12/schema",
                        "type": "object",
                        "properties": {
                            "target": {
                                "$schema": "http://json-schema.org/draft-07/schema#",
                                "oneOf": [
                                    { "type": "string", "$schema": "nested" },
                                    { "type": "integer" }
                                ]
                            },
                            "filter": {
                                "anyOf": [{ "type": "null" }],
                                "oneOf": [{ "type": "boolean" }]
                            }
                        }
                    }
                }],
                "input": "run tool"
            }),
            access_token: None,
            account_id: None,
            session_id: Some("sess-with-tools".into()),
            conversation_id: None,
            default_instructions: None,
        })
        .unwrap();

        assert_eq!(res.body["tool_choice"], Value::String("auto".into()));
        let params = &res.body["tools"][0]["parameters"];
        assert!(params.get("$schema").is_none());
        let target = &params["properties"]["target"];
        assert!(target.get("$schema").is_none());
        assert!(target.get("oneOf").is_none());
        let target_any_of = target["anyOf"].as_array().expect("oneOf converted to anyOf");
        assert_eq!(target_any_of.len(), 2);
        assert!(target_any_of[0].get("$schema").is_none());
        assert_eq!(target_any_of[0]["type"], "string");
        assert_eq!(target_any_of[1]["type"], "integer");

        let filter = &params["properties"]["filter"];
        assert!(filter.get("oneOf").is_none());
        let filter_any_of = filter["anyOf"].as_array().expect("merged anyOf");
        assert_eq!(filter_any_of.len(), 2);
    }

    #[tokio::test]
    async fn single_flight_refresh_coalesces_concurrent_401_and_stale_token_retries() {
        let coordinator = Arc::new(OAuthRefreshCoordinator::new());
        let calls = Arc::new(AtomicUsize::new(0));

        // Spawn 8 concurrent callers all hitting 401 with the same failing token & refresh token!
        let mut handles = Vec::new();
        for _ in 0..8 {
            let coord = coordinator.clone();
            let counter = calls.clone();
            handles.push(tokio::spawn(async move {
                let req = OAuthRefreshRequest {
                    mode: OAuthMode::Codex,
                    refresh_token: "rt_rotating_1".into(),
                    client_id: None,
                    failed_access_token: Some("tok_expired_1".into()),
                    proxy_url: None,
                };
                coord
                    .execute_single_flight(&req, || async move {
                        counter.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(30)).await;
                        Ok(OAuthTokenSet {
                            access_token: "tok_fresh_2".into(),
                            refresh_token: Some("rt_rotating_2".into()),
                            id_token: None,
                            token_type: "Bearer".into(),
                            expires_at_ms: Some(2_000_000_000_000),
                            scope: Some(CODEX_SCOPES.into()),
                            account_id: Some("acct_1".into()),
                            plan_type: Some("plus".into()),
                            email: Some("dev@example.com".into()),
                        })
                    })
                    .await
                    .unwrap()
            }));
        }

        for h in handles {
            let tok = h.await.unwrap();
            assert_eq!(tok.access_token, "tok_fresh_2");
            assert_eq!(tok.refresh_token.as_deref(), Some("rt_rotating_2"));
        }
        // Only ONE actual token endpoint hit occurred across all 8 concurrent callers!
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Late straggler arriving AFTER leader completed with the OLD failed_access_token
        // MUST reuse the rotated token without double-spending `rt_rotating_1`!
        let late_req = OAuthRefreshRequest {
            mode: OAuthMode::Codex,
            refresh_token: "rt_rotating_1".into(),
            client_id: None,
            failed_access_token: Some("tok_expired_1".into()),
            proxy_url: None,
        };
        let late_counter = calls.clone();
        let reused = coordinator
            .execute_single_flight(&late_req, || async move {
                late_counter.fetch_add(1, Ordering::SeqCst);
                unreachable!("late straggler must reuse rotated token")
            })
            .await
            .unwrap();
        assert_eq!(reused.access_token, "tok_fresh_2");
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // If `tok_fresh_2` itself later fails (failed_access_token == tok_fresh_2),
        // coordinator MUST NOT return the failed token and MUST execute a real refresh!
        let next_req = OAuthRefreshRequest {
            mode: OAuthMode::Codex,
            refresh_token: "rt_rotating_1".into(),
            client_id: None,
            failed_access_token: Some("tok_fresh_2".into()),
            proxy_url: None,
        };
        let next_counter = calls.clone();
        let rotated_again = coordinator
            .execute_single_flight(&next_req, || async move {
                next_counter.fetch_add(1, Ordering::SeqCst);
                Ok(OAuthTokenSet {
                    access_token: "tok_fresh_3".into(),
                    refresh_token: Some("rt_rotating_3".into()),
                    id_token: None,
                    token_type: "Bearer".into(),
                    expires_at_ms: Some(2_000_000_000_000),
                    scope: Some(CODEX_SCOPES.into()),
                    account_id: Some("acct_1".into()),
                    plan_type: Some("plus".into()),
                    email: None,
                })
            })
            .await
            .unwrap();
        assert_eq!(rotated_again.access_token, "tok_fresh_3");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn refresh_http_end_to_end_extracts_jwt_claims_and_dedups_over_loopback() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let jwt = make_jwt(serde_json::json!({
            "sub": "user_codex",
            "exp": 1_900_000_000,
            "email": "codex@example.com",
            "https://api.openai.com/auth": {
                "chatgpt_account_id": "acct_live_9",
                "chatgpt_plan_type": "team"
            }
        }));
        let hits = Arc::new(AtomicUsize::new(0));
        let server_hits = hits.clone();
        let jwt_clone = jwt.clone();

        tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                server_hits.fetch_add(1, Ordering::SeqCst);
                let mut buf = vec![0u8; 4096];
                let _ = sock.read(&mut buf).await;
                tokio::time::sleep(Duration::from_millis(25)).await;
                let body = serde_json::json!({
                    "access_token": jwt_clone,
                    "refresh_token": "rt_new_live",
                    "token_type": "Bearer",
                    "expires_in": 864000
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });

        let http = Arc::new(HttpClientEngine::new(None).unwrap());
        let coord = Arc::new(OAuthRefreshCoordinator::new());
        let endpoint = format!("http://127.0.0.1:{}/oauth/token", addr.port());
        let policy = SsrfPolicy {
            allow_localhost: true,
            allow_private_lan: false,
            allow_http: true,
            allowed_hosts: vec![],
        };

        let mut tasks = Vec::new();
        for _ in 0..4 {
            let h = http.clone();
            let c = coord.clone();
            let ep = endpoint.clone();
            let pol = policy.clone();
            tasks.push(tokio::spawn(async move {
                c.refresh_http_at_endpoint(
                    &h,
                    OAuthRefreshRequest {
                        mode: OAuthMode::Codex,
                        refresh_token: "rt_old_live".into(),
                        client_id: None,
                        failed_access_token: Some("tok_old".into()),
                        proxy_url: None,
                    },
                    &ep,
                    Some(pol),
                )
                .await
                .unwrap()
            }));
        }

        for t in tasks {
            let res = t.await.unwrap();
            assert_eq!(res.access_token, jwt);
            assert_eq!(res.refresh_token.as_deref(), Some("rt_new_live"));
            assert_eq!(res.account_id.as_deref(), Some("acct_live_9"));
            assert_eq!(res.plan_type.as_deref(), Some("team"));
            assert_eq!(res.email.as_deref(), Some("codex@example.com"));
        }
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }
}
