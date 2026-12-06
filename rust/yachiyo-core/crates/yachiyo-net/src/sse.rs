//! Incremental UTF-8 Server-Sent Events (SSE) parser and Codex Responses SSE->JSON buffer.
//!
//! Features:
//! - Safe across arbitrary byte chunk boundaries, including multi-byte UTF-8 characters (CJK,
//!   emoji) split mid-codepoint and `\r\n` split across consecutive network frames.
//! - Implements WHATWG EventSource field parsing (`event:`, `data:`, `id:`, `retry:`, comments,
//!   optional leading UTF-8 BOM, single-space stripping after `:`).
//! - Recognizes OpenAI/LLM `[DONE]` sentinels cleanly.
//! - Buffers Codex Responses API `text/event-stream` responses into final JSON payloads for
//!   non-streaming callers, matching `src/renderer/mobile/chatgpt-account.ts`.

use serde_json::Value;
use yachiyo_types::net::SseEvent;
use yachiyo_types::{YachiyoError, YachiyoResult};

/// Allowlisted upstream error codes safe to surface without leaking raw upstream messages.
/// Mirrors `publicErrorCodes` in `src/renderer/mobile/chatgpt-account.ts`.
pub const PUBLIC_ERROR_CODES: &[&str] = &[
    "subscription_sharing_user_not_eligible",
    "subscription_sharing_usage_limit_exceeded",
    "subscription_sharing_usage_unavailable",
    "subscription_sharing_unsupported_capability",
    "subscription_sharing_route_not_supported",
    "subscription_sharing_invalid_user",
    "subscription_sharing_user_unavailable",
    "chatpass_v2_scope_not_authorized",
    "chatpass_v2_invalid_authorization_context",
    "usage_limit_reached",
    "rate_limit_exceeded",
    "insufficient_quota",
    "billing_hard_limit_reached",
    "model_not_found",
    "unsupported_model",
    "context_length_exceeded",
    "context_window_exceeded",
    "token_expired",
    "account_deactivated",
    "invalid_api_key",
    "authentication_error",
    "permission_error",
    "invalid_request_error",
    "server_error",
    "overloaded",
];

/// Return the error code if it is in the documented public allowlist.
pub fn sanitize_public_error_code(code: Option<&str>) -> Option<&'static str> {
    let candidate = code?.trim();
    PUBLIC_ERROR_CODES
        .iter()
        .copied()
        .find(|allowed| *allowed == candidate)
}

/// Returns `true` if `event` represents the OpenAI/LLM `[DONE]` end-of-stream sentinel.
pub fn is_done_event(event: &SseEvent) -> bool {
    event.data.trim() == "[DONE]"
}

/// Incremental, chunk-boundary-safe UTF-8 SSE parser.
#[derive(Debug, Default)]
pub struct SseParser {
    /// Holds 0..=3 trailing incomplete UTF-8 bytes waiting for the next chunk.
    utf8_pending: Vec<u8>,
    /// Current logical line being accumulated.
    line_buf: String,
    /// True immediately after a `\r` so a following `\n` in the same or next chunk is coalesced.
    pending_cr: bool,
    /// True once at least one character has been consumed (used to strip leading UTF-8 BOM).
    started: bool,
    /// Active event builder fields.
    current_event: Option<String>,
    current_id: Option<String>,
    current_retry: Option<u64>,
    data_lines: Vec<String>,
    has_data: bool,
    /// Sticky `Last-Event-ID` across events per WHATWG spec.
    last_event_id: Option<String>,
    /// True once a `data: [DONE]` sentinel has been observed.
    done_received: bool,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// The last non-NUL `id:` value observed in the stream.
    pub fn last_event_id(&self) -> Option<&str> {
        self.last_event_id.as_deref()
    }

    /// Whether a `[DONE]` sentinel event has been observed.
    pub fn done_received(&self) -> bool {
        self.done_received
    }

    /// Feed a raw byte chunk from the network and return any complete SSE events decoded so far.
    pub fn push_bytes(&mut self, chunk: &[u8]) -> Vec<SseEvent> {
        let mut events = Vec::new();
        if chunk.is_empty() {
            return events;
        }

        // Fast path: no incomplete multi-byte prefix and chunk is valid UTF-8.
        if self.utf8_pending.is_empty() {
            if let Ok(valid) = std::str::from_utf8(chunk) {
                self.push_str_into(valid, &mut events);
                return events;
            }
        }

        self.utf8_pending.extend_from_slice(chunk);

        loop {
            if self.utf8_pending.is_empty() {
                break;
            }
            match std::str::from_utf8(&self.utf8_pending) {
                Ok(_) => {
                    let owned = std::mem::take(&mut self.utf8_pending);
                    if let Ok(text) = String::from_utf8(owned) {
                        self.push_str_into(&text, &mut events);
                    }
                    break;
                }
                Err(err) => {
                    let valid_up_to = err.valid_up_to();
                    let error_len = err.error_len();
                    if valid_up_to > 0 {
                        let valid_prefix: Vec<u8> =
                            self.utf8_pending.drain(..valid_up_to).collect();
                        if let Ok(text) = String::from_utf8(valid_prefix) {
                            self.push_str_into(&text, &mut events);
                        }
                    }
                    match error_len {
                        Some(invalid_len) => {
                            // Genuinely malformed UTF-8 bytes in stream: emit replacement char and continue.
                            self.utf8_pending.drain(..invalid_len);
                            self.push_str_into("\u{FFFD}", &mut events);
                        }
                        None => {
                            // Incomplete trailing multi-byte sequence: wait for next chunk.
                            break;
                        }
                    }
                }
            }
        }

        events
    }

    /// Feed a UTF-8 string slice and return any complete SSE events decoded so far.
    pub fn push_str(&mut self, text: &str) -> Vec<SseEvent> {
        let mut events = Vec::new();
        self.push_str_into(text, &mut events);
        events
    }

    /// Signal EOF, flushing any incomplete trailing UTF-8 bytes, final unterminated line,
    /// and pending event.
    pub fn finish(&mut self) -> Vec<SseEvent> {
        let mut events = Vec::new();
        if !self.utf8_pending.is_empty() {
            self.utf8_pending.clear();
            self.push_str_into("\u{FFFD}", &mut events);
        }
        self.pending_cr = false;
        if !self.line_buf.is_empty() {
            let line = std::mem::take(&mut self.line_buf);
            self.process_line(&line, &mut events);
        }
        if let Some(ev) = self.dispatch_event() {
            events.push(ev);
        }
        events
    }

    fn push_str_into(&mut self, text: &str, out: &mut Vec<SseEvent>) {
        let mut chars = text.chars();
        if !self.started {
            if let Some(first) = chars.next() {
                self.started = true;
                if first != '\u{FEFF}' {
                    self.push_char(first, out);
                }
            } else {
                return;
            }
        }
        for ch in chars {
            self.push_char(ch, out);
        }
    }

    fn push_char(&mut self, ch: char, out: &mut Vec<SseEvent>) {
        if self.pending_cr {
            self.pending_cr = false;
            if ch == '\n' {
                return;
            }
        }
        if ch == '\r' {
            let line = std::mem::take(&mut self.line_buf);
            self.process_line(&line, out);
            self.pending_cr = true;
        } else if ch == '\n' {
            let line = std::mem::take(&mut self.line_buf);
            self.process_line(&line, out);
        } else {
            self.line_buf.push(ch);
        }
    }

    fn process_line(&mut self, line: &str, out: &mut Vec<SseEvent>) {
        if line.is_empty() {
            if let Some(ev) = self.dispatch_event() {
                out.push(ev);
            }
            return;
        }
        // Comment line starts with ':'
        if line.starts_with(':') {
            return;
        }
        let (field, value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };

        match field {
            "event" => {
                self.current_event = if value.is_empty() {
                    None
                } else {
                    Some(value.to_string())
                };
            }
            "data" => {
                self.has_data = true;
                self.data_lines.push(value.to_string());
            }
            "id" => {
                if !value.contains('\0') {
                    self.current_id = Some(value.to_string());
                    self.last_event_id = Some(value.to_string());
                }
            }
            "retry" if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) => {
                self.current_retry = value.parse::<u64>().ok().or(self.current_retry);
            }
            _ => {}
        }
    }

    fn dispatch_event(&mut self) -> Option<SseEvent> {
        if !self.has_data {
            // Reset per-event ephemeral fields without emitting an empty event.
            self.current_event = None;
            self.current_id = None;
            self.current_retry = None;
            return None;
        }

        let data = self.data_lines.join("\n");
        self.data_lines.clear();
        self.has_data = false;

        if data.trim() == "[DONE]" {
            self.done_received = true;
        }

        Some(SseEvent {
            event: self.current_event.take(),
            data,
            id: self.current_id.take(),
            retry: self.current_retry.take(),
        })
    }
}

/// Parse an entire SSE byte payload into events in one shot.
pub fn parse_sse_events(raw: &[u8]) -> Vec<SseEvent> {
    let mut parser = SseParser::new();
    let mut events = parser.push_bytes(raw);
    events.extend(parser.finish());
    events
}

/// Parse an SSE byte payload into JSON messages (ignoring `[DONE]` and empty payloads).
/// Useful for MCP Streamable HTTP (`text/event-stream`) and OpenAI/Codex SSE payloads.
pub fn parse_sse_json_messages(raw: &[u8]) -> YachiyoResult<Vec<Value>> {
    let events = parse_sse_events(raw);
    let mut messages = Vec::new();
    for ev in events {
        let trimmed = ev.data.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            continue;
        }
        let parsed: Value = serde_json::from_str(trimmed)
            .map_err(|e| YachiyoError::Protocol(format!("sse_json_payload_invalid: {e}")))?;
        messages.push(parsed);
    }
    Ok(messages)
}

/// Incremental aggregator that buffers Codex / OpenAI Responses API `text/event-stream` chunks
/// into a single final JSON response object (for non-streaming callers against Codex's
/// `stream: true`-only backend).
#[derive(Debug, Default)]
pub struct CodexSseBuffer {
    parser: SseParser,
    completed_response: Option<Value>,
    accumulated_text: String,
    accumulated_reasoning: String,
    event_count: usize,
}

impl CodexSseBuffer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn accumulated_text(&self) -> &str {
        &self.accumulated_text
    }

    pub fn accumulated_reasoning(&self) -> &str {
        &self.accumulated_reasoning
    }

    pub fn event_count(&self) -> usize {
        self.event_count
    }

    /// Feed a raw network byte chunk from a Codex Responses SSE stream.
    pub fn push_bytes(&mut self, chunk: &[u8]) -> YachiyoResult<()> {
        let events = self.parser.push_bytes(chunk);
        for ev in events {
            self.ingest_event(ev)?;
        }
        Ok(())
    }

    /// Finalize the SSE stream and return the completed `response` JSON object.
    pub fn finish(mut self) -> YachiyoResult<Value> {
        let tail = self.parser.finish();
        for ev in tail {
            self.ingest_event(ev)?;
        }
        self.completed_response.ok_or_else(|| {
            YachiyoError::Protocol("chatgpt_account_response_incomplete".to_string())
        })
    }

    fn ingest_event(&mut self, ev: SseEvent) -> YachiyoResult<()> {
        let trimmed = ev.data.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            return Ok(());
        }
        let payload: Value = serde_json::from_str(trimmed)
            .map_err(|_| YachiyoError::Protocol("chatgpt_account_response_invalid".to_string()))?;
        let Some(obj) = payload.as_object() else {
            return Err(YachiyoError::Protocol(
                "chatgpt_account_response_invalid".to_string(),
            ));
        };
        let Some(event_type) = obj.get("type").and_then(Value::as_str) else {
            return Err(YachiyoError::Protocol(
                "chatgpt_account_response_invalid".to_string(),
            ));
        };
        self.event_count += 1;

        match event_type {
            "response.output_text.delta" => {
                if let Some(delta) = obj.get("delta").and_then(Value::as_str) {
                    self.accumulated_text.push_str(delta);
                }
            }
            "response.reasoning_summary_text.delta" => {
                if let Some(delta) = obj.get("delta").and_then(Value::as_str) {
                    self.accumulated_reasoning.push_str(delta);
                }
            }
            "response.completed" | "response.done" | "response.incomplete" => {
                if let Some(response_obj) = obj.get("response").filter(|v| v.is_object()) {
                    self.completed_response = Some(response_obj.clone());
                }
            }
            "response.failed" | "error" => {
                let raw_code = obj
                    .get("response")
                    .and_then(|r| r.get("error"))
                    .and_then(|e| e.get("code").or_else(|| e.get("type")))
                    .and_then(Value::as_str)
                    .or_else(|| {
                        obj.get("error")
                            .and_then(|e| e.get("code").or_else(|| e.get("type")))
                            .and_then(Value::as_str)
                    })
                    .or_else(|| obj.get("code").and_then(Value::as_str));
                let safe_code =
                    sanitize_public_error_code(raw_code).unwrap_or("chatgpt_account_response_failed");
                return Err(YachiyoError::Protocol(safe_code.to_string()));
            }
            _ => {}
        }

        Ok(())
    }
}

/// Convenience one-shot helper converting a complete Codex Responses SSE body into its final JSON.
pub fn buffer_codex_sse_to_json(raw_sse: &[u8]) -> YachiyoResult<Value> {
    let mut buf = CodexSseBuffer::new();
    buf.push_bytes(raw_sse)?;
    buf.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_multibyte_utf8_and_crlf_splits_across_arbitrary_chunks() {
        // Contains 3-byte CJK ("你好世界") and 4-byte emoji ("🦀✨"), plus CRLF and multiline data.
        let stream = "\u{FEFF}: keep-alive comment\r\nevent: delta\r\nid: evt-42\r\nretry: 1500\r\ndata: 你好\r\ndata: 世界🦀✨\r\n\r\ndata: [DONE]\r\n\r\n";
        let bytes = stream.as_bytes();

        // Feed 1 byte at a time — worst-case split across every UTF-8 byte & CRLF pair!
        let mut parser = SseParser::new();
        let mut all = Vec::new();
        for b in bytes {
            all.extend(parser.push_bytes(&[*b]));
        }
        all.extend(parser.finish());

        assert!(parser.done_received());
        assert_eq!(parser.last_event_id(), Some("evt-42"));
        assert_eq!(all.len(), 2);

        assert_eq!(all[0].event.as_deref(), Some("delta"));
        assert_eq!(all[0].id.as_deref(), Some("evt-42"));
        assert_eq!(all[0].retry, Some(1500));
        assert_eq!(all[0].data, "你好\n世界🦀✨");

        assert!(is_done_event(&all[1]));
        assert_eq!(all[1].data, "[DONE]");
    }

    #[test]
    fn strips_at_most_one_leading_space_after_colon_preserving_token_indentation() {
        let raw = b"data:  leading-space\n\ndata:   two-spaces\n\n";
        let events = parse_sse_events(raw);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].data, " leading-space");
        assert_eq!(events[1].data, "  two-spaces");
    }

    #[test]
    fn handles_unterminated_final_event_and_invalid_utf8_gracefully() {
        let mut parser = SseParser::new();
        let mut events = parser.push_bytes(b"data: ok-");
        events.extend(parser.push_bytes(&[0xff, 0xfe]));
        events.extend(parser.push_bytes(b"-tail"));
        events.extend(parser.finish());

        assert_eq!(events.len(), 1);
        assert!(events[0].data.starts_with("ok-"));
        assert!(events[0].data.contains('\u{FFFD}'));
        assert!(events[0].data.ends_with("-tail"));
    }

    #[test]
    fn buffers_codex_sse_into_final_json_across_chunk_splits() {
        let sse = concat!(
            "event: response.created\r\n",
            "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_codex_1\"}}\r\n\r\n",
            "data: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"Thinking...\"}\r\n\r\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"你好\"}\r\n\r\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"世界\"}\r\n\r\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_codex_1\",\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"content\":\"你好世界\"}]}}\r\n\r\n",
            "data: [DONE]\r\n\r\n"
        );

        let mut buf = CodexSseBuffer::new();
        for chunk in sse.as_bytes().chunks(7) {
            buf.push_bytes(chunk).expect("valid chunk");
        }
        assert_eq!(buf.accumulated_text(), "你好世界");
        assert_eq!(buf.accumulated_reasoning(), "Thinking...");
        assert_eq!(buf.event_count(), 5);

        let completed = buf.finish().expect("completed response");
        assert_eq!(completed["id"], "resp_codex_1");
        assert_eq!(completed["status"], "completed");
        assert_eq!(completed["output"][0]["content"], "你好世界");
    }

    #[test]
    fn codex_sse_buffer_maps_allowlisted_errors_and_rejects_incomplete_streams() {
        let allowed_err = b"data: {\"type\":\"error\",\"code\":\"usage_limit_reached\"}\n\n";
        let err = buffer_codex_sse_to_json(allowed_err).unwrap_err();
        assert!(err.to_string().contains("usage_limit_reached"));

        let private_err = b"data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"internal_secret_xyz\"}}}\n\n";
        let err = buffer_codex_sse_to_json(private_err).unwrap_err();
        assert!(err.to_string().contains("chatgpt_account_response_failed"));

        let incomplete = b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n";
        let err = buffer_codex_sse_to_json(incomplete).unwrap_err();
        assert!(err.to_string().contains("chatgpt_account_response_incomplete"));
    }

    #[test]
    fn parses_mcp_sse_json_messages() {
        let raw = b"data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\n\ndata: [DONE]\n\n";
        let msgs = parse_sse_json_messages(raw).expect("valid MCP SSE");
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0]["result"]["ok"], true);
    }
}
