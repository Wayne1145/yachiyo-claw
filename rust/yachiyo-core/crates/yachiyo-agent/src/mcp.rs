//! Streamable HTTP / JSON-RPC 2.0 MCP Client with SSRF Enforcement & Guaranteed Session Cleanup.
//!
//! Replaces `src/renderer/mobile/mcp-http-service.ts` with a single native Rust implementation
//! usable identically from foreground calls and background `WorkManager` headless runs.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use serde_json::{json, Value};
use url::Url;
use yachiyo_types::agent::{
    McpCallToolResult, McpListToolsResult, McpServerConfig, McpToolInfo,
};
use yachiyo_types::net::{HttpRequestSpec, HttpResponseData, SsrfPolicy};
use yachiyo_types::{YachiyoError, YachiyoResult};

use crate::transport::{
    get_header_ignore_ascii_case, parse_sse_events, CancellationToken, HttpTransport,
};

pub const DEFAULT_MCP_PROTOCOL_VERSION: &str = "2025-06-18";
pub const DEFAULT_MCP_MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_SESSION_ID_LEN: usize = 512;
const MAX_TOOLS_LIST_PAGES: usize = 20;
const MAX_JSON_DEPTH: usize = 12;
const MAX_JSON_STRING_BYTES: usize = 32_768;
const MAX_JSON_CONTAINER_ITEMS: usize = 1_000;

/// Check whether a URL query parameter key looks like an embedded credential.
fn is_sensitive_query_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.contains("token")
        || lower.contains("secret")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("authorization")
        || lower.contains("api_key")
        || lower.contains("api-key")
        || lower.contains("apikey")
        || lower.contains("access_key")
        || lower.contains("access-key")
        || lower.contains("accesskey")
}

/// Enforce MCP endpoint security invariants (matching `assertSafeMcpEndpoint` in
/// `mcp-http-service.ts`) plus authoritative SSRF validation via `yachiyo-net`.
pub fn assert_safe_mcp_endpoint(
    raw_url: &str,
    policy: Option<&SsrfPolicy>,
    transport: &dyn HttpTransport,
) -> YachiyoResult<Url> {
    let parsed = Url::parse(raw_url.trim())
        .map_err(|_| YachiyoError::InvalidArgument("mcp_endpoint_invalid".into()))?;

    let allow_http = policy.map(|p| p.allow_http).unwrap_or(false);
    match parsed.scheme() {
        "https" => {}
        "http" if allow_http => {}
        _ => {
            return Err(YachiyoError::SsrfBlocked {
                url: raw_url.to_string(),
                reason: "mcp_https_required".to_string(),
            });
        }
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(YachiyoError::SsrfBlocked {
            url: raw_url.to_string(),
            reason: "mcp_url_credentials_forbidden".to_string(),
        });
    }

    for (key, _) in parsed.query_pairs() {
        if is_sensitive_query_key(&key) {
            return Err(YachiyoError::PolicyDenied(
                "mcp_secret_query_forbidden".to_string(),
            ));
        }
    }

    let ssrf = transport.validate_url(parsed.as_str(), policy);
    if !ssrf.allowed {
        return Err(YachiyoError::SsrfBlocked {
            url: parsed.to_string(),
            reason: ssrf
                .reason
                .or(ssrf.code)
                .unwrap_or_else(|| "mcp_private_endpoint_blocked".to_string()),
        });
    }

    Ok(parsed)
}

/// Bound JSON nesting depth, string length, and container cardinality matching
/// `boundedJson` in `mcp-http-service.ts`.
pub fn bounded_json(value: Value, depth: usize) -> Value {
    if depth >= MAX_JSON_DEPTH {
        return Value::String("[truncated]".to_string());
    }
    match value {
        Value::String(s) => {
            if s.len() <= MAX_JSON_STRING_BYTES {
                Value::String(s)
            } else {
                let mut end = MAX_JSON_STRING_BYTES;
                while end > 0 && !s.is_char_boundary(end) {
                    end -= 1;
                }
                Value::String(format!("{}[truncated]", &s[..end]))
            }
        }
        Value::Array(items) => Value::Array(
            items
                .into_iter()
                .take(MAX_JSON_CONTAINER_ITEMS)
                .map(|item| bounded_json(item, depth + 1))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map.into_iter().take(MAX_JSON_CONTAINER_ITEMS) {
                out.insert(k, bounded_json(v, depth + 1));
            }
            Value::Object(out)
        }
        other => other,
    }
}

/// Parse an HTTP response body from an MCP server (`application/json` or `text/event-stream`).
pub fn parse_mcp_response_messages(response: &HttpResponseData) -> YachiyoResult<Vec<Value>> {
    if response.status == 202 || response.status == 204 || response.body.trim().is_empty() {
        return Ok(Vec::new());
    }

    let content_type = get_header_ignore_ascii_case(&response.headers, "content-type")
        .unwrap_or("")
        .to_ascii_lowercase();

    if content_type.contains("text/event-stream") {
        let events = parse_sse_events(&response.body);
        let mut messages = Vec::new();
        for ev in events {
            let data = ev.data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            let parsed: Value = serde_json::from_str(data)
                .map_err(|_| YachiyoError::Protocol("mcp_sse_payload_invalid".into()))?;
            push_rpc_values(&mut messages, parsed);
        }
        Ok(messages)
    } else {
        let parsed: Value = serde_json::from_str(&response.body)
            .map_err(|e| YachiyoError::Protocol(format!("mcp_json_payload_invalid: {e}")))?;
        let mut messages = Vec::new();
        push_rpc_values(&mut messages, parsed);
        Ok(messages)
    }
}

fn push_rpc_values(out: &mut Vec<Value>, parsed: Value) {
    match parsed {
        Value::Array(items) => {
            for item in items {
                out.push(bounded_json(item, 0));
            }
        }
        single => out.push(bounded_json(single, 0)),
    }
}

/// Extract text representation from MCP `tools/call` `content` array (or scalar value).
fn extract_mcp_result_text(content: &Value) -> String {
    match content {
        Value::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                if let Some(text) = item.get("text").and_then(Value::as_str) {
                    parts.push(text.to_string());
                } else if let Some(uri) = item.get("uri").and_then(Value::as_str) {
                    parts.push(uri.to_string());
                } else if let Some(s) = item.as_str() {
                    parts.push(s.to_string());
                } else {
                    parts.push(item.to_string());
                }
            }
            parts.join("\n")
        }
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Find the JSON-RPC response matching `request_id` (falling back to the last message with
/// `result` or `error`), and return its `result` payload.
fn extract_jsonrpc_result(messages: &[Value], request_id: &str) -> YachiyoResult<Value> {
    let matched = messages
        .iter()
        .rev()
        .find(|msg| {
            msg.get("id")
                .and_then(|v| match v {
                    Value::String(s) => Some(s.as_str() == request_id),
                    Value::Number(n) => Some(n.to_string() == request_id),
                    _ => None,
                })
                .unwrap_or(false)
        })
        .or_else(|| {
            messages
                .iter()
                .rev()
                .find(|msg| msg.get("result").is_some() || msg.get("error").is_some())
        })
        .ok_or_else(|| YachiyoError::Protocol("mcp_empty_jsonrpc_response".into()))?;

    if let Some(error) = matched.get("error") {
        let code = error
            .get("code")
            .and_then(Value::as_i64)
            .map(|c| c.to_string())
            .unwrap_or_else(|| "unknown".to_string());
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("mcp_jsonrpc_error");
        return Err(YachiyoError::Protocol(format!(
            "mcp_rpc_error({code}): {message}"
        )));
    }

    Ok(matched.get("result").cloned().unwrap_or(Value::Null))
}

/// Streamable HTTP MCP Client with session tracking and guaranteed cleanup on `close()` / `Drop`.
pub struct McpClient {
    endpoint: Url,
    config: McpServerConfig,
    transport: Arc<dyn HttpTransport>,
    protocol_version: String,
    max_response_bytes: usize,
    session_id: Arc<Mutex<Option<String>>>,
    initialized: AtomicBool,
    next_id: AtomicU64,
}

impl McpClient {
    pub fn new(config: McpServerConfig, transport: Arc<dyn HttpTransport>) -> YachiyoResult<Self> {
        let endpoint =
            assert_safe_mcp_endpoint(&config.url, config.ssrf_policy.as_ref(), transport.as_ref())?;
        let initial_session = config
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(MAX_SESSION_ID_LEN).collect::<String>());
        let has_initial_session = initial_session.is_some();

        Ok(Self {
            endpoint,
            config,
            transport,
            protocol_version: DEFAULT_MCP_PROTOCOL_VERSION.to_string(),
            max_response_bytes: DEFAULT_MCP_MAX_RESPONSE_BYTES,
            session_id: Arc::new(Mutex::new(initial_session)),
            initialized: AtomicBool::new(has_initial_session),
            next_id: AtomicU64::new(1),
        })
    }

    pub fn with_protocol_version(mut self, version: impl Into<String>) -> Self {
        self.protocol_version = version.into();
        self
    }

    pub fn with_max_response_bytes(mut self, max_bytes: usize) -> Self {
        self.max_response_bytes = max_bytes;
        self
    }

    pub fn endpoint(&self) -> &str {
        self.endpoint.as_str()
    }

    pub fn session_id(&self) -> Option<String> {
        self.session_id.lock().clone()
    }

    fn next_rpc_id(&self, prefix: &str) -> String {
        let seq = self.next_id.fetch_add(1, Ordering::SeqCst);
        format!("{prefix}-{seq}")
    }

    fn build_post_headers(&self) -> BTreeMap<String, String> {
        let mut headers = BTreeMap::new();
        headers.insert(
            "Accept".to_string(),
            "application/json, text/event-stream".to_string(),
        );
        headers.insert("Content-Type".to_string(), "application/json".to_string());
        headers.insert(
            "MCP-Protocol-Version".to_string(),
            self.protocol_version.clone(),
        );
        for (k, v) in &self.config.headers {
            headers.insert(k.clone(), v.clone());
        }
        if let Some(sid) = self.session_id.lock().clone() {
            headers.insert("Mcp-Session-Id".to_string(), sid);
        }
        headers
    }

    async fn send_post(
        &self,
        payload: &Value,
        cancel: Option<&CancellationToken>,
    ) -> YachiyoResult<Vec<Value>> {
        if cancel.map(|c| c.is_cancelled()).unwrap_or(false) {
            return Err(YachiyoError::Cancelled("mcp_request_cancelled".into()));
        }

        let body = serde_json::to_string(payload)
            .map_err(|e| YachiyoError::Protocol(format!("mcp_serialize_error: {e}")))?;

        let spec = HttpRequestSpec {
            method: "POST".to_string(),
            url: self.endpoint.to_string(),
            headers: self.build_post_headers(),
            body: Some(body),
            body_base64: None,
            timeout_ms: Some(self.config.timeout_ms.unwrap_or(30_000)),
            proxy_url: self.config.proxy_url.clone(),
            ssrf_policy: self.config.ssrf_policy.clone(),
            max_response_bytes: Some(self.max_response_bytes),
            follow_redirects: Some(false),
            request_id: None,
        };

        let response = if let Some(token) = cancel {
            tokio::select! {
                biased;
                _ = token.cancelled() => {
                    return Err(YachiyoError::Cancelled("mcp_request_cancelled".into()));
                }
                res = self.transport.send(spec) => res?,
            }
        } else {
            self.transport.send(spec).await?
        };

        if response.status < 200 || response.status >= 300 {
            if response.status == 404 || response.status == 410 {
                *self.session_id.lock() = None;
                self.initialized.store(false, Ordering::SeqCst);
            }
            if response.status == 401 || response.status == 403 {
                return Err(YachiyoError::Auth(format!(
                    "mcp_http_{}",
                    response.status
                )));
            }
            let retryable =
                response.status == 408 || response.status == 429 || response.status >= 500;
            if retryable {
                return Err(YachiyoError::Network(format!(
                    "mcp_retryable_http_{}",
                    response.status
                )));
            }
            return Err(YachiyoError::Protocol(format!(
                "mcp_http_{}",
                response.status
            )));
        }

        if let Some(next_sid) = get_header_ignore_ascii_case(&response.headers, "mcp-session-id") {
            let trimmed = next_sid.trim();
            if !trimmed.is_empty() {
                let bounded: String = trimmed.chars().take(MAX_SESSION_ID_LEN).collect();
                *self.session_id.lock() = Some(bounded);
            }
        }

        parse_mcp_response_messages(&response)
    }

    /// Perform the MCP handshake: `initialize` followed by `notifications/initialized`.
    pub async fn initialize(
        &self,
        cancel: Option<&CancellationToken>,
    ) -> YachiyoResult<Option<String>> {
        let init_id = self.next_rpc_id("init");
        let init_payload = json!({
            "jsonrpc": "2.0",
            "id": init_id,
            "method": "initialize",
            "params": {
                "protocolVersion": self.protocol_version,
                "capabilities": {},
                "clientInfo": {
                    "name": "yachiyo-claw",
                    "version": env!("CARGO_PKG_VERSION"),
                }
            }
        });

        let messages = self.send_post(&init_payload, cancel).await?;
        if !messages.is_empty() {
            let _ = extract_jsonrpc_result(&messages, &init_id)?;
        }

        let notif_payload = json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {}
        });
        let _ = self.send_post(&notif_payload, cancel).await?;

        self.initialized.store(true, Ordering::SeqCst);
        Ok(self.session_id())
    }

    async fn ensure_initialized(&self, cancel: Option<&CancellationToken>) -> YachiyoResult<()> {
        if !self.initialized.load(Ordering::SeqCst) {
            self.initialize(cancel).await?;
        }
        Ok(())
    }

    /// List available MCP tools (`tools/list`), handling session initialization and cursor pagination.
    pub async fn list_tools(
        &self,
        cancel: Option<&CancellationToken>,
    ) -> YachiyoResult<McpListToolsResult> {
        self.ensure_initialized(cancel).await?;

        let mut all_tools = Vec::new();
        let mut cursor: Option<String> = None;
        let mut retried_session = false;

        for _ in 0..MAX_TOOLS_LIST_PAGES {
            let rpc_id = self.next_rpc_id("tools-list");
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let payload = json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "method": "tools/list",
                "params": params,
            });

            let messages = match self.send_post(&payload, cancel).await {
                Ok(msgs) => msgs,
                Err(YachiyoError::Protocol(ref msg))
                    if !retried_session && (msg == "mcp_http_404" || msg == "mcp_http_410") =>
                {
                    retried_session = true;
                    self.initialize(cancel).await?;
                    self.send_post(&payload, cancel).await?
                }
                Err(err) => return Err(err),
            };

            let result = extract_jsonrpc_result(&messages, &rpc_id)?;
            if let Some(tools_arr) = result.get("tools").and_then(Value::as_array) {
                for raw in tools_arr {
                    let Some(name) = raw.get("name").and_then(Value::as_str) else {
                        continue;
                    };
                    let description = raw
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let input_schema = raw
                        .get("inputSchema")
                        .or_else(|| raw.get("input_schema"))
                        .cloned()
                        .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                    all_tools.push(McpToolInfo {
                        name: name.to_string(),
                        description,
                        input_schema,
                    });
                }
            }

            let next_cursor = result
                .get("nextCursor")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            match next_cursor {
                Some(next) if cursor.as_deref() != Some(next.as_str()) => cursor = Some(next),
                _ => break,
            }
        }

        Ok(McpListToolsResult {
            session_id: self.session_id(),
            tools: all_tools,
        })
    }

    /// Invoke a remote MCP tool (`tools/call`) over Streamable HTTP (JSON or SSE response).
    pub async fn call_tool(
        &self,
        tool_name: &str,
        arguments: Value,
        cancel: Option<&CancellationToken>,
    ) -> YachiyoResult<McpCallToolResult> {
        let trimmed = tool_name.trim();
        if trimmed.is_empty() {
            return Err(YachiyoError::InvalidArgument(
                "mcp_tool_name_empty".to_string(),
            ));
        }

        self.ensure_initialized(cancel).await?;

        let rpc_id = self.next_rpc_id("tools-call");
        let normalized_args = if arguments.is_object() {
            arguments
        } else {
            json!({})
        };
        let payload = json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": "tools/call",
            "params": {
                "name": trimmed,
                "arguments": normalized_args,
            }
        });

        let messages = match self.send_post(&payload, cancel).await {
            Ok(msgs) => msgs,
            Err(YachiyoError::Protocol(ref msg))
                if msg == "mcp_http_404" || msg == "mcp_http_410" =>
            {
                self.initialize(cancel).await?;
                self.send_post(&payload, cancel).await?
            }
            Err(err) => return Err(err),
        };

        let result = extract_jsonrpc_result(&messages, &rpc_id)?;
        let is_error = result
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let content = result.get("content").cloned().unwrap_or_else(|| result.clone());
        let text = extract_mcp_result_text(&content);

        Ok(McpCallToolResult {
            session_id: self.session_id(),
            is_error,
            content,
            text,
        })
    }

    /// Deterministically terminate the active MCP session (`DELETE` with `Mcp-Session-Id`).
    pub async fn close(&self) -> YachiyoResult<()> {
        let maybe_sid = self.session_id.lock().take();
        self.initialized.store(false, Ordering::SeqCst);
        let Some(sid) = maybe_sid else {
            return Ok(());
        };

        let spec = build_delete_spec(
            &self.endpoint,
            &self.config,
            &self.protocol_version,
            &sid,
        );
        let _ = self.transport.send(spec).await?;
        Ok(())
    }
}

fn build_delete_spec(
    endpoint: &Url,
    config: &McpServerConfig,
    protocol_version: &str,
    session_id: &str,
) -> HttpRequestSpec {
    let mut headers = BTreeMap::new();
    headers.insert(
        "MCP-Protocol-Version".to_string(),
        protocol_version.to_string(),
    );
    headers.insert("Mcp-Session-Id".to_string(), session_id.to_string());
    for (k, v) in &config.headers {
        headers.insert(k.clone(), v.clone());
    }

    HttpRequestSpec {
        method: "DELETE".to_string(),
        url: endpoint.to_string(),
        headers,
        body: None,
        body_base64: None,
        timeout_ms: Some(config.timeout_ms.unwrap_or(10_000).min(10_000)),
        proxy_url: config.proxy_url.clone(),
        ssrf_policy: config.ssrf_policy.clone(),
        max_response_bytes: Some(64 * 1024),
        follow_redirects: Some(false),
        request_id: None,
    }
}

impl Drop for McpClient {
    fn drop(&mut self) {
        let maybe_sid = self.session_id.lock().take();
        if let Some(sid) = maybe_sid {
            let spec = build_delete_spec(
                &self.endpoint,
                &self.config,
                &self.protocol_version,
                &sid,
            );
            let transport = self.transport.clone();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let _ = transport.send(spec).await;
                });
            }
        }
    }
}
