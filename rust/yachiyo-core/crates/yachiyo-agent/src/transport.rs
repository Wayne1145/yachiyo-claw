//! Shared transport, cooperative cancellation, SSE parsing, and UTC clock utilities.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use tokio::sync::Notify;
use yachiyo_net::NetEngine;
use yachiyo_types::net::{HttpRequestSpec, HttpResponseData, SseEvent, SsrfCheckResult, SsrfPolicy};
use yachiyo_types::YachiyoResult;

/// Pluggable async HTTP transport used by both `runtime` and `mcp` so production
/// calls flow through `yachiyo-net` while unit tests run 100% offline.
#[async_trait]
pub trait HttpTransport: Send + Sync {
    async fn send(&self, spec: HttpRequestSpec) -> YachiyoResult<HttpResponseData>;

    fn validate_url(&self, url: &str, policy: Option<&SsrfPolicy>) -> SsrfCheckResult;
}

/// Default production HTTP transport backed by `yachiyo_net::NetEngine`.
pub struct NetEngineTransport {
    net: Arc<NetEngine>,
}

impl NetEngineTransport {
    pub fn new(net: Arc<NetEngine>) -> Self {
        Self { net }
    }
}

#[async_trait]
impl HttpTransport for NetEngineTransport {
    async fn send(&self, spec: HttpRequestSpec) -> YachiyoResult<HttpResponseData> {
        self.net.http_request(spec).await
    }

    fn validate_url(&self, url: &str, policy: Option<&SsrfPolicy>) -> SsrfCheckResult {
        yachiyo_net::validate_url_ssrf(url, policy)
    }
}

#[derive(Default)]
struct CancelState {
    cancelled: AtomicBool,
    notify: Notify,
}

/// Lightweight cooperative cancellation token with zero extra dependencies.
#[derive(Clone, Default)]
pub struct CancellationToken {
    state: Arc<CancelState>,
}

impl CancellationToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        if !self.state.cancelled.swap(true, Ordering::SeqCst) {
            self.state.notify.notify_waiters();
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.state.cancelled.load(Ordering::SeqCst)
    }

    pub async fn cancelled(&self) {
        if self.is_cancelled() {
            return;
        }
        let notified = self.state.notify.notified();
        if self.is_cancelled() {
            return;
        }
        notified.await;
    }
}

/// Current Unix epoch time in milliseconds.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Format Unix epoch milliseconds as an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SS.sssZ`)
/// without pulling in external date crates.
pub fn format_utc_iso8601(epoch_ms: i64) -> String {
    let total_secs = epoch_ms.div_euclid(1_000);
    let millis = epoch_ms.rem_euclid(1_000);
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil-from-days algorithm.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Case-insensitive HTTP header lookup on a `BTreeMap<String, String>`.
pub fn get_header_ignore_ascii_case<'a>(
    headers: &'a std::collections::BTreeMap<String, String>,
    name: &str,
) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

/// Parse an SSE (`text/event-stream`) payload into structured `SseEvent` items.
/// Handles `\r\n` normalization, comments (`:`), multi-line `data:` concatenation,
/// `event:`, `id:`, and `retry:`.
pub fn parse_sse_events(raw: &str) -> Vec<SseEvent> {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut events = Vec::new();

    for block in normalized.split("\n\n") {
        let mut event_name: Option<String> = None;
        let mut id: Option<String> = None;
        let mut retry: Option<u64> = None;
        let mut data_lines: Vec<&str> = Vec::new();

        for line in block.split('\n') {
            if line.is_empty() || line.starts_with(':') {
                continue;
            }
            let (field, value) = match line.split_once(':') {
                Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
                None => (line, ""),
            };
            match field {
                "event" => {
                    let trimmed = value.trim();
                    if !trimmed.is_empty() {
                        event_name = Some(trimmed.to_string());
                    }
                }
                "data" => data_lines.push(value),
                "id" => {
                    if !value.contains('\0') {
                        id = Some(value.to_string());
                    }
                }
                "retry" => {
                    if let Ok(ms) = value.trim().parse::<u64>() {
                        retry = Some(ms);
                    }
                }
                _ => {}
            }
        }

        if data_lines.is_empty() {
            continue;
        }
        let data = data_lines.join("\n");
        events.push(SseEvent {
            event: event_name,
            data,
            id,
            retry,
        });
    }

    events
}

/// Clamp a string cleanly on a UTF-8 character boundary.
pub fn clamp_utf8(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[truncated]", &value[..end])
}

/// Sanitize error messages for structured audit / tool outputs.
pub fn sanitize_error_text(raw: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c == '\0' || c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return "tool_execution_failed".to_string();
    }
    trimmed.chars().take(max_chars).collect()
}
