//! Streaming-Safe Incremental Tag Splitter & Tolerant Local-Model Tool-Call Parser/Repair.
//!
//! Covers Gemma 4, FunctionGemma, and Qwen 3.5 local structured tool-calling outputs:
//! - O(1) amortized `stream_safe_prefix_len` (completely bypassed when no tools are active).
//! - Multi-tool call extraction preserving interleaved text and allowlist enforcement.
//! - Safe tolerant JSON repair for Markdown fences, trailing commas, single-quoted strings,
//!   unquoted keys, Python `True`/`False`/`None`, stringified `arguments`, and truncated braces.
//! - FunctionGemma `<start_function_call>call:NAME{...}<end_function_call>` parser.

use std::collections::HashSet;

use yachiyo_types::local_ipc::{
    LocalParsedEvent, LocalToolRepairRequest, LocalToolRepairResult,
};
use yachiyo_types::YachiyoResult;

/// Default maximum number of tool calls accepted per assistant turn.
pub const DEFAULT_MAX_TOOL_CALLS: usize = 4;

/// Tool markup openers that must never leak into live streamed text when tools are active.
pub const TOOL_MARKUP_OPENERS: &[&str] = &["<tool_call>", "<start_function_call>"];
/// Byte length of the longest opener (`"<start_function_call>"` = 21 bytes).
pub const MAX_TOOL_MARKUP_OPENER_LEN: usize = 21;

/// Returns the byte length of the prefix of `text` that is safe to stream immediately:
/// everything strictly before the first complete tool markup opener and before any trailing
/// partial prefix that could still grow into one.
///
/// - When `tools_active == false`, immediately returns `text.len()` in O(1) with zero scanning.
/// - Passing `scan_from = prev_safe.saturating_sub(MAX_TOOL_MARKUP_OPENER_LEN - 1)` keeps
///   streaming checks strictly O(1) amortized per byte.
pub fn stream_safe_prefix_len(text: &str, scan_from: usize, tools_active: bool) -> usize {
    if !tools_active || text.is_empty() {
        return text.len();
    }

    let bytes = text.as_bytes();
    let start_offset = floor_char_boundary(text, scan_from.min(bytes.len()));
    let mut safe = bytes.len();

    for &opener in TOOL_MARKUP_OPENERS {
        let opener_bytes = opener.as_bytes();
        // 1. Check for a complete ASCII case-insensitive opener starting at or after start_offset.
        if let Some(pos) = find_ascii_case_insensitive(&bytes[start_offset..], opener_bytes) {
            safe = safe.min(start_offset + pos);
        }
        // 2. Check only the trailing window where a strict prefix of `opener` can start.
        let earliest = start_offset.max(bytes.len().saturating_sub(opener_bytes.len() - 1));
        for pos in earliest..bytes.len() {
            if bytes[pos] == b'<' {
                let tail = &bytes[pos..];
                if tail.len() < opener_bytes.len()
                    && opener_bytes[..tail.len()].eq_ignore_ascii_case(tail)
                {
                    safe = safe.min(pos);
                    break;
                }
            }
        }
    }

    floor_char_boundary(text, safe)
}

/// Incremental streaming guard that holds back partial tool markup in O(1) amortized time
/// and locks out live text once a complete tool opener appears.
#[derive(Debug, Clone)]
pub struct StreamingToolSplitter {
    tools_active: bool,
    buffer: String,
    emitted_len: usize,
    locked_at: Option<usize>,
}

impl StreamingToolSplitter {
    pub fn new(tools_active: bool) -> Self {
        Self {
            tools_active,
            buffer: String::new(),
            emitted_len: 0,
            locked_at: None,
        }
    }

    /// Appends a live text delta and returns the newly safe slice to display immediately.
    pub fn push(&mut self, delta: &str) -> &str {
        if delta.is_empty() {
            return "";
        }
        self.buffer.push_str(delta);

        if !self.tools_active {
            let start = self.emitted_len;
            self.emitted_len = self.buffer.len();
            return &self.buffer[start..self.emitted_len];
        }

        if self.locked_at.is_some() {
            return "";
        }

        let scan_from = floor_char_boundary(
            &self.buffer,
            self.emitted_len
                .saturating_sub(MAX_TOOL_MARKUP_OPENER_LEN - 1),
        );
        let safe = stream_safe_prefix_len(&self.buffer, scan_from, true);

        // Lock out further live streaming as soon as a complete opener has arrived.
        if safe < self.buffer.len() {
            let tail = &self.buffer.as_bytes()[scan_from..];
            for &opener in TOOL_MARKUP_OPENERS {
                if let Some(rel) = find_ascii_case_insensitive(tail, opener.as_bytes()) {
                    self.locked_at = Some(scan_from + rel);
                    break;
                }
            }
        }

        if safe <= self.emitted_len {
            return "";
        }
        let start = self.emitted_len;
        self.emitted_len = safe;
        &self.buffer[start..safe]
    }

    /// Returns any held-back non-markup tail at end-of-stream (when no complete opener occurred).
    pub fn drain_unmatched_tail(&mut self) -> &str {
        if self.locked_at.is_some() || self.emitted_len >= self.buffer.len() {
            return "";
        }
        let start = self.emitted_len;
        self.emitted_len = self.buffer.len();
        &self.buffer[start..self.emitted_len]
    }

    pub fn is_locked(&self) -> bool {
        self.locked_at.is_some()
    }

    pub fn full_output(&self) -> &str {
        &self.buffer
    }
}

/// Parses and safely repairs local-model tool calls into inert events while preserving
/// multi-tool calls, interleaved text, and strict allowlist validation.
pub fn repair_tool_calls(req: &LocalToolRepairRequest) -> YachiyoResult<LocalToolRepairResult> {
    let raw = &req.raw_output;
    let tools_active = !req.allowed_tools.is_empty();
    let safe_prefix_len = stream_safe_prefix_len(raw, 0, tools_active);

    if raw.is_empty() {
        return Ok(LocalToolRepairResult {
            events: Vec::new(),
            repaired_count: 0,
            dropped_count: 0,
            safe_prefix_len: 0,
        });
    }

    if !tools_active {
        return Ok(LocalToolRepairResult {
            events: vec![LocalParsedEvent::Text { text: raw.clone() }],
            repaired_count: 0,
            dropped_count: 0,
            safe_prefix_len,
        });
    }

    let allowed: HashSet<&str> = req
        .allowed_tools
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let max_calls = req.max_calls.unwrap_or(DEFAULT_MAX_TOOL_CALLS);
    let req_id = bounded_request_id(req.request_id.as_deref());

    // Pass 1: Standard Gemma 4 / Qwen 3.5 `<tool_call>...</tool_call>` blocks.
    let mut parsed = parse_xml_tool_calls(raw, &allowed, req_id, max_calls, safe_prefix_len);
    if has_tool_call(&parsed.events) {
        return Ok(parsed);
    }

    // Pass 2: FunctionGemma `<start_function_call>call:NAME{...}<end_function_call>`.
    let fg = parse_function_gemma_calls(raw, &allowed, req_id, max_calls, safe_prefix_len);
    if has_tool_call(&fg.events) {
        return Ok(fg);
    }

    // Pass 3: Standalone Markdown fenced JSON tool call block (only if allowlisted & shaped like a call).
    let fenced = parse_fenced_tool_calls(raw, &allowed, req_id, max_calls, safe_prefix_len);
    if has_tool_call(&fenced.events) {
        return Ok(fenced);
    }

    // Combine any dropped counts from attempted XML/FunctionGemma blocks and return plain text.
    parsed.dropped_count += fg.dropped_count;
    parsed.events = vec![LocalParsedEvent::Text { text: raw.clone() }];
    Ok(parsed)
}

fn has_tool_call(events: &[LocalParsedEvent]) -> bool {
    events
        .iter()
        .any(|e| matches!(e, LocalParsedEvent::ToolCall { .. }))
}

struct TagSpan<'a> {
    start: usize,
    end: usize,
    body: &'a str,
    unclosed: bool,
}

fn find_tool_call_spans(raw: &str) -> Vec<TagSpan<'_>> {
    let bytes = raw.as_bytes();
    let open = b"<tool_call>";
    let close = b"</tool_call>";
    let mut spans = Vec::new();
    let mut cursor = 0usize;

    while cursor < bytes.len() {
        let Some(rel_open) = find_ascii_case_insensitive(&bytes[cursor..], open) else {
            break;
        };
        let start = cursor + rel_open;
        let body_start = start + open.len();

        if let Some(rel_close) = find_ascii_case_insensitive(&bytes[body_start..], close) {
            let body_end = body_start + rel_close;
            let end = body_end + close.len();
            spans.push(TagSpan {
                start,
                end,
                body: &raw[body_start..body_end],
                unclosed: false,
            });
            cursor = end;
        } else {
            // Unclosed trailing `<tool_call>` (e.g. model hit EOS right after `}}`).
            spans.push(TagSpan {
                start,
                end: raw.len(),
                body: &raw[body_start..],
                unclosed: true,
            });
            break;
        }
    }
    spans
}

fn parse_xml_tool_calls(
    raw: &str,
    allowed: &HashSet<&str>,
    req_id: &str,
    max_calls: usize,
    safe_prefix_len: usize,
) -> LocalToolRepairResult {
    let spans = find_tool_call_spans(raw);
    if spans.is_empty() {
        return LocalToolRepairResult {
            events: Vec::new(),
            repaired_count: 0,
            dropped_count: 0,
            safe_prefix_len,
        };
    }

    let mut events = Vec::new();
    let mut cursor = 0usize;
    let mut emitted_calls = 0usize;
    let mut repaired_count = 0usize;
    let mut dropped_count = 0usize;

    for span in spans {
        let Some((value, mut was_repaired)) = parse_and_repair_json(span.body) else {
            dropped_count += 1;
            continue;
        };
        if span.unclosed {
            was_repaired = true;
        }

        let candidates: Vec<&serde_json::Value> = match &value {
            serde_json::Value::Array(items) => items.iter().collect(),
            serde_json::Value::Object(_) => vec![&value],
            _ => {
                dropped_count += 1;
                continue;
            }
        };

        let mut span_events = Vec::new();
        for item in candidates {
            if emitted_calls + span_events.len() >= max_calls {
                dropped_count += 1;
                continue;
            }
            match extract_call_from_json(
                item,
                allowed,
                req_id,
                emitted_calls + span_events.len() + 1,
                was_repaired,
            ) {
                Some(ev) => span_events.push(ev),
                None => dropped_count += 1,
            }
        }

        if span_events.is_empty() {
            continue;
        }

        if span.start > cursor {
            events.push(LocalParsedEvent::Text {
                text: raw[cursor..span.start].to_owned(),
            });
        }
        for ev in span_events {
            if matches!(ev, LocalParsedEvent::ToolCall { repaired: true, .. }) {
                repaired_count += 1;
            }
            emitted_calls += 1;
            events.push(ev);
        }
        cursor = span.end;
    }

    if emitted_calls > 0 && cursor < raw.len() {
        events.push(LocalParsedEvent::Text {
            text: raw[cursor..].to_owned(),
        });
    }

    LocalToolRepairResult {
        events,
        repaired_count,
        dropped_count,
        safe_prefix_len,
    }
}

fn extract_call_from_json(
    item: &serde_json::Value,
    allowed: &HashSet<&str>,
    req_id: &str,
    call_index: usize,
    base_repaired: bool,
) -> Option<LocalParsedEvent> {
    let obj = item.as_object()?;
    let name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|n| is_valid_tool_name(n))?;
    if !allowed.contains(name) {
        return None;
    }

    let mut repaired = base_repaired;
    let raw_args = if let Some(args) = obj.get("arguments") {
        Some(args)
    } else if let Some(params) = obj.get("parameters").or_else(|| obj.get("args")) {
        repaired = true;
        Some(params)
    } else {
        None
    };

    let arguments = match raw_args {
        None | Some(serde_json::Value::Null) => serde_json::Value::Object(serde_json::Map::new()),
        Some(serde_json::Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                repaired = true;
                serde_json::Value::Object(serde_json::Map::new())
            } else if let Some((parsed_args, _)) = parse_and_repair_json(trimmed) {
                repaired = true;
                if parsed_args.is_object() {
                    parsed_args
                } else {
                    return None;
                }
            } else {
                return None;
            }
        }
        Some(other @ serde_json::Value::Object(_)) => other.clone(),
        Some(_) => return None,
    };

    let proposed_id = obj
        .get("call_id")
        .or_else(|| obj.get("callId"))
        .or_else(|| obj.get("id"))
        .and_then(|v| v.as_str())
        .filter(|id| is_valid_call_id(id));

    let call_id = match proposed_id {
        Some(id) => id.to_owned(),
        None => format!("{req_id}-tool-{call_index}"),
    };

    Some(LocalParsedEvent::ToolCall {
        call_id,
        name: name.to_owned(),
        arguments,
        repaired,
    })
}

fn parse_function_gemma_calls(
    raw: &str,
    allowed: &HashSet<&str>,
    req_id: &str,
    max_calls: usize,
    safe_prefix_len: usize,
) -> LocalToolRepairResult {
    let bytes = raw.as_bytes();
    let open = b"<start_function_call>";
    let close = b"<end_function_call>";
    let mut events = Vec::new();
    let mut cursor = 0usize;
    let mut scan = 0usize;
    let mut emitted_calls = 0usize;
    let mut dropped_count = 0usize;

    while scan < bytes.len() {
        let Some(rel_open) = find_ascii_case_insensitive(&bytes[scan..], open) else {
            break;
        };
        let start = scan + rel_open;
        let body_start = start + open.len();
        let Some(rel_close) = find_ascii_case_insensitive(&bytes[body_start..], close) else {
            dropped_count += 1;
            break;
        };
        let body_end = body_start + rel_close;
        let end = body_end + close.len();
        scan = end;

        if emitted_calls >= max_calls {
            dropped_count += 1;
            continue;
        }

        let body = raw[body_start..body_end].trim();
        let Some(rest) = body
            .strip_prefix("call:")
            .or_else(|| body.strip_prefix("CALL:"))
        else {
            dropped_count += 1;
            continue;
        };
        let Some(brace_open) = rest.find('{') else {
            dropped_count += 1;
            continue;
        };
        let Some(brace_close) = rest.rfind('}') else {
            dropped_count += 1;
            continue;
        };
        if brace_close < brace_open {
            dropped_count += 1;
            continue;
        }

        let name = rest[..brace_open].trim();
        if !is_valid_tool_name(name) || !allowed.contains(name) {
            dropped_count += 1;
            continue;
        }

        let args_str = &rest[brace_open + 1..brace_close];
        let Some(arguments) = parse_function_gemma_arguments(args_str) else {
            dropped_count += 1;
            continue;
        };

        if start > cursor {
            events.push(LocalParsedEvent::Text {
                text: raw[cursor..start].to_owned(),
            });
        }
        emitted_calls += 1;
        events.push(LocalParsedEvent::ToolCall {
            call_id: format!("{req_id}-tool-{emitted_calls}"),
            name: name.to_owned(),
            arguments,
            repaired: false,
        });
        cursor = end;
    }

    if emitted_calls > 0 && cursor < raw.len() {
        events.push(LocalParsedEvent::Text {
            text: raw[cursor..].to_owned(),
        });
    }

    LocalToolRepairResult {
        events,
        repaired_count: 0,
        dropped_count,
        safe_prefix_len,
    }
}

/// Parses FunctionGemma's `key:<escape>val<escape>, n:1` payload safely.
pub fn parse_function_gemma_arguments(input: &str) -> Option<serde_json::Value> {
    let value = input.trim();
    let mut map = serde_json::Map::new();
    let mut cursor = 0usize;
    let bytes = value.as_bytes();

    while cursor < bytes.len() {
        while cursor < bytes.len()
            && (bytes[cursor] == b',' || bytes[cursor].is_ascii_whitespace())
        {
            cursor += 1;
        }
        if cursor >= bytes.len() {
            break;
        }

        let colon = cursor + value[cursor..].find(':')?;
        let key = value[cursor..colon].trim();
        if !is_valid_fg_key(key) {
            return None;
        }
        cursor = colon + 1;
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= bytes.len() {
            return None;
        }

        let parsed = if value[cursor..].starts_with("<escape>") {
            cursor += "<escape>".len();
            let close_same = value[cursor..].find("<escape>");
            let close_xml = value[cursor..].find("</escape>");
            let (end_rel, close_len) = match (close_same, close_xml) {
                (Some(a), Some(b)) if a <= b => (a, "<escape>".len()),
                (Some(_), Some(b)) => (b, "</escape>".len()),
                (Some(a), None) => (a, "<escape>".len()),
                (None, Some(b)) => (b, "</escape>".len()),
                (None, None) => return None,
            };
            let text = value[cursor..cursor + end_rel].to_owned();
            cursor += end_rel + close_len;
            serde_json::Value::String(text)
        } else {
            let end = find_fg_value_end(value, cursor);
            let raw_val = value[cursor..end].trim();
            if raw_val.is_empty() {
                return None;
            }
            cursor = end;
            let (val, _) = parse_and_repair_json(raw_val)?;
            val
        };

        map.insert(key.to_owned(), parsed);
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor < bytes.len() && bytes[cursor] != b',' {
            return None;
        }
    }

    Some(serde_json::Value::Object(map))
}

fn find_fg_value_end(input: &str, start: usize) -> usize {
    let mut depth = 0usize;
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;

    for (rel, ch) in input[start..].char_indices() {
        if in_double {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            continue;
        }
        if in_single {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '\'' {
                in_single = false;
            }
            continue;
        }
        match ch {
            '"' => in_double = true,
            '\'' => in_single = true,
            '{' | '[' => depth += 1,
            '}' | ']' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => return start + rel,
            _ => {}
        }
    }
    input.len()
}

fn parse_fenced_tool_calls(
    raw: &str,
    allowed: &HashSet<&str>,
    req_id: &str,
    max_calls: usize,
    safe_prefix_len: usize,
) -> LocalToolRepairResult {
    let mut events = Vec::new();
    let mut cursor = 0usize;
    let mut scan = 0usize;
    let mut emitted_calls = 0usize;
    let mut repaired_count = 0usize;
    let mut dropped_count = 0usize;

    while scan < raw.len() {
        let Some(rel_fence) = raw[scan..].find("```") else {
            break;
        };
        let fence_start = scan + rel_fence;
        let after_ticks = fence_start + 3;
        let Some(rel_nl) = raw[after_ticks..].find('\n') else {
            break;
        };
        let lang = raw[after_ticks..after_ticks + rel_nl].trim();
        let body_start = after_ticks + rel_nl + 1;
        let Some(rel_close) = raw[body_start..].find("```") else {
            break;
        };
        let body_end = body_start + rel_close;
        let fence_end = body_end + 3;
        scan = fence_end;

        let allowed_lang = lang.is_empty()
            || lang.eq_ignore_ascii_case("json")
            || lang.eq_ignore_ascii_case("tool_call")
            || lang.eq_ignore_ascii_case("tool-call");
        if !allowed_lang {
            continue;
        }

        let body = raw[body_start..body_end].trim();
        let Some((value, _)) = parse_and_repair_json(body) else {
            continue;
        };

        let candidates: Vec<&serde_json::Value> = match &value {
            serde_json::Value::Array(items) => items.iter().collect(),
            serde_json::Value::Object(_) => vec![&value],
            _ => continue,
        };

        let mut span_events = Vec::new();
        for item in candidates {
            // Require explicit arguments/parameters key on bare fenced blocks so ordinary JSON
            // docs that merely contain a "name" field are never mis-parsed as tool calls.
            let has_args_field = item
                .as_object()
                .map(|o| {
                    o.contains_key("arguments")
                        || o.contains_key("parameters")
                        || o.contains_key("args")
                })
                .unwrap_or(false);
            if !has_args_field {
                continue;
            }
            if emitted_calls + span_events.len() >= max_calls {
                dropped_count += 1;
                continue;
            }
            if let Some(ev) = extract_call_from_json(
                item,
                allowed,
                req_id,
                emitted_calls + span_events.len() + 1,
                true,
            ) {
                span_events.push(ev);
            }
        }

        if span_events.is_empty() {
            continue;
        }

        if fence_start > cursor {
            events.push(LocalParsedEvent::Text {
                text: raw[cursor..fence_start].to_owned(),
            });
        }
        for ev in span_events {
            repaired_count += 1;
            emitted_calls += 1;
            events.push(ev);
        }
        cursor = fence_end;
    }

    if emitted_calls > 0 && cursor < raw.len() {
        events.push(LocalParsedEvent::Text {
            text: raw[cursor..].to_owned(),
        });
    }

    LocalToolRepairResult {
        events,
        repaired_count,
        dropped_count,
        safe_prefix_len,
    }
}

/// Parses a JSON payload with safe tolerant repairs for common local-model formatting glitches.
/// Returns `Some((parsed_value, was_repaired))` or `None` if unrecoverable.
pub fn parse_and_repair_json(raw: &str) -> Option<(serde_json::Value, bool)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let (unfenced, stripped_fence) = strip_markdown_fence(trimmed);

    // Fast path: already valid strict JSON.
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(unfenced) {
        return Some((val, stripped_fence));
    }

    // Repair pass: single quotes, trailing commas, unquoted keys, Python literals, raw control chars.
    let (repaired_str, changed) = repair_json_syntax(unfenced);
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&repaired_str) {
        return Some((val, stripped_fence || changed));
    }

    // Truncated closing braces/brackets repair (at most 4 missing closers).
    if let Some(balanced) = balance_unclosed_delimiters(&repaired_str, 4) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&balanced) {
            return Some((val, true));
        }
    }

    None
}

fn strip_markdown_fence(trimmed: &str) -> (&str, bool) {
    if trimmed.starts_with("```") && trimmed.ends_with("```") && trimmed.len() >= 6 {
        let inner = &trimmed[3..trimmed.len() - 3];
        if let Some(nl) = inner.find('\n') {
            return (inner[nl + 1..].trim(), true);
        }
        // Single-line fence like ```json {"a":1}```
        let stripped_lang = inner
            .trim_start()
            .strip_prefix("json")
            .or_else(|| inner.trim_start().strip_prefix("JSON"))
            .unwrap_or(inner);
        return (stripped_lang.trim(), true);
    }
    (trimmed, false)
}

/// Lexer-level JSON repair preserving double-quoted strings intact (never breaking apostrophes
/// or commas inside `"..."`).
fn repair_json_syntax(input: &str) -> (String, bool) {
    let chars: Vec<char> = input.chars().collect();
    let len = chars.len();
    let mut out = String::with_capacity(input.len() + 16);
    let mut i = 0usize;
    let mut repaired = false;
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;

    while i < len {
        let ch = chars[i];

        if in_double {
            if escaped {
                out.push(ch);
                escaped = false;
            } else if ch == '\\' {
                out.push(ch);
                escaped = true;
            } else if ch == '"' {
                out.push(ch);
                in_double = false;
            } else if ch == '\n' {
                out.push_str("\\n");
                repaired = true;
            } else if ch == '\r' {
                out.push_str("\\r");
                repaired = true;
            } else if ch == '\t' {
                out.push_str("\\t");
                repaired = true;
            } else {
                out.push(ch);
            }
            i += 1;
            continue;
        }

        if in_single {
            if escaped {
                if ch == '\'' {
                    // `\'` inside single-quoted string becomes literal `'` inside JSON double quotes.
                    out.push('\'');
                } else {
                    out.push('\\');
                    out.push(ch);
                }
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                out.push_str("\\\"");
            } else if ch == '\'' {
                // Handle unescaped English contraction apostrophes like `'it's sunny'` when followed
                // by an ASCII letter and another closing `'` appears before a JSON delimiter.
                if is_mid_word_apostrophe(&chars, i) {
                    out.push('\'');
                } else {
                    out.push('"');
                    in_single = false;
                }
            } else if ch == '\n' {
                out.push_str("\\n");
            } else if ch == '\r' {
                out.push_str("\\r");
            } else if ch == '\t' {
                out.push_str("\\t");
            } else {
                out.push(ch);
            }
            i += 1;
            continue;
        }

        match ch {
            '"' => {
                in_double = true;
                out.push('"');
                i += 1;
            }
            '\'' => {
                in_single = true;
                repaired = true;
                out.push('"');
                i += 1;
            }
            ',' => {
                // Drop trailing comma immediately preceding `}` or `]`.
                let mut look = i + 1;
                while look < len && chars[look].is_whitespace() {
                    look += 1;
                }
                if look < len && (chars[look] == '}' || chars[look] == ']') {
                    repaired = true;
                } else {
                    out.push(',');
                }
                i += 1;
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                let start = i;
                while i < len
                    && (chars[i].is_ascii_alphanumeric()
                        || matches!(chars[i], '_' | '-' | '.'))
                {
                    i += 1;
                }
                let ident: String = chars[start..i].iter().collect();
                let mut look = i;
                while look < len && chars[look].is_whitespace() {
                    look += 1;
                }
                if look < len && chars[look] == ':' {
                    // Unquoted object key -> wrap in double quotes.
                    out.push('"');
                    out.push_str(&ident);
                    out.push('"');
                    repaired = true;
                } else {
                    match ident.as_str() {
                        "True" => {
                            out.push_str("true");
                            repaired = true;
                        }
                        "False" => {
                            out.push_str("false");
                            repaired = true;
                        }
                        "None" => {
                            out.push_str("null");
                            repaired = true;
                        }
                        _ => out.push_str(&ident),
                    }
                }
            }
            other => {
                out.push(other);
                i += 1;
            }
        }
    }

    (out, repaired)
}

fn is_mid_word_apostrophe(chars: &[char], idx: usize) -> bool {
    if idx == 0 || idx + 1 >= chars.len() {
        return false;
    }
    if !(chars[idx - 1].is_ascii_alphabetic() && chars[idx + 1].is_ascii_alphabetic()) {
        return false;
    }
    // Only treat as contraction if a later closing `'` exists followed by whitespace/JSON delimiter.
    let mut j = idx + 1;
    let mut escaped = false;
    while j < chars.len() {
        let c = chars[j];
        if escaped {
            escaped = false;
        } else if c == '\\' {
            escaped = true;
        } else if c == '\'' {
            let mut after = j + 1;
            while after < chars.len() && chars[after].is_whitespace() {
                after += 1;
            }
            if after >= chars.len() || matches!(chars[after], ',' | '}' | ']' | ':') {
                return true;
            }
        }
        j += 1;
    }
    false
}

fn balance_unclosed_delimiters(input: &str, max_missing: usize) -> Option<String> {
    let mut stack = Vec::new();
    let mut in_string = false;
    let mut escaped = false;

    for ch in input.chars() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => stack.push('}'),
            '[' => stack.push(']'),
            '}' | ']' => {
                if stack.last() == Some(&ch) {
                    stack.pop();
                } else {
                    return None;
                }
            }
            _ => {}
        }
    }

    if in_string || stack.is_empty() || stack.len() > max_missing {
        return None;
    }

    let trimmed_base = input.trim_end().trim_end_matches(',').trim_end();
    let mut out = String::with_capacity(trimmed_base.len() + stack.len());
    out.push_str(trimmed_base);
    while let Some(closer) = stack.pop() {
        out.push(closer);
    }
    Some(out)
}

fn find_ascii_case_insensitive(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    let first_lower = needle[0].to_ascii_lowercase();
    let limit = haystack.len() - needle.len();
    for i in 0..=limit {
        if haystack[i].to_ascii_lowercase() == first_lower
            && haystack[i..i + needle.len()].eq_ignore_ascii_case(needle)
        {
            return Some(i);
        }
    }
    None
}

fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn is_valid_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 120
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn is_valid_fg_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 120
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_valid_call_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn bounded_request_id(request_id: Option<&str>) -> &str {
    match request_id {
        Some(id)
            if !id.is_empty()
                && id.len() <= 100
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-')) =>
        {
            id
        }
        _ => "local",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn streaming_splitter_bypasses_when_no_tools_and_holds_partial_markup_when_active() {
        // Without tools: trailing `<` streams immediately with zero holdback.
        assert_eq!(stream_safe_prefix_len("a <", 0, false), 3);
        let mut no_tools = StreamingToolSplitter::new(false);
        assert_eq!(no_tools.push("a <"), "a <");
        assert_eq!(no_tools.push("tool_call>"), "tool_call>");

        // With tools: split `<tool_call>` never leaks into live stream.
        let mut with_tools = StreamingToolSplitter::new(true);
        assert_eq!(with_tools.push("Checking <tool_"), "Checking ");
        assert!(!with_tools.is_locked());
        assert_eq!(
            with_tools.push("call>{\"name\":\"ping\",\"arguments\":{}}</tool_call>"),
            ""
        );
        assert!(with_tools.is_locked());

        // False-alarm `<div` releases cleanly once disambiguated.
        let mut false_alarm = StreamingToolSplitter::new(true);
        assert_eq!(false_alarm.push("math 1 <"), "math 1 ");
        assert_eq!(false_alarm.push(" 2"), "< 2");
        assert!(!false_alarm.is_locked());

        // FunctionGemma opener held back across token boundaries.
        let mut fg = StreamingToolSplitter::new(true);
        assert_eq!(fg.push("Hi <start_func"), "Hi ");
        assert_eq!(fg.push("tion_call>call:ping{}"), "");
        assert!(fg.is_locked());
    }

    #[test]
    fn repairs_fenced_single_quoted_trailing_comma_and_preserves_multi_tool_calls() {
        let raw = concat!(
            "Checking both.\n",
            "<tool_call>\n```json\n",
            "{'name': 'search_notes', 'arguments': {'query': 'it's sunny', 'tags': ['work',], 'limit': 5,},}\n",
            "```\n</tool_call>",
            " Also checking time. ",
            "<tool_call>{name: \"read_clock\", arguments: '{\"tz\": \"Asia/Tokyo\",}',}</tool_call>"
        );

        let res = repair_tool_calls(&LocalToolRepairRequest {
            raw_output: raw.to_string(),
            allowed_tools: vec!["search_notes".into(), "read_clock".into()],
            request_id: Some("req-42".into()),
            max_calls: None,
        })
        .unwrap();

        assert_eq!(res.repaired_count, 2);
        assert_eq!(res.dropped_count, 0);
        assert_eq!(res.safe_prefix_len, "Checking both.\n".len());
        assert_eq!(
            res.events,
            vec![
                LocalParsedEvent::Text {
                    text: "Checking both.\n".into()
                },
                LocalParsedEvent::ToolCall {
                    call_id: "req-42-tool-1".into(),
                    name: "search_notes".into(),
                    arguments: json!({"query": "it's sunny", "tags": ["work"], "limit": 5}),
                    repaired: true,
                },
                LocalParsedEvent::Text {
                    text: " Also checking time. ".into()
                },
                LocalParsedEvent::ToolCall {
                    call_id: "req-42-tool-2".into(),
                    name: "read_clock".into(),
                    arguments: json!({"tz": "Asia/Tokyo"}),
                    repaired: true,
                },
            ]
        );
    }

    #[test]
    fn enforces_allowlist_caps_max_calls_and_handles_clean_vs_repaired_flags() {
        let raw = concat!(
            "<tool_call>{\"name\":\"shell_exec\",\"arguments\":{}}</tool_call>",
            "<tool_call>{\"name\":\"device_info\",\"arguments\":{\"detail\":true}}</tool_call>",
            "<tool_call>{\"name\":\"device_info\",\"arguments\":{\"detail\":false}}</tool_call>"
        );
        let res = repair_tool_calls(&LocalToolRepairRequest {
            raw_output: raw.to_string(),
            allowed_tools: vec!["device_info".into()],
            request_id: Some("r1".into()),
            max_calls: Some(1),
        })
        .unwrap();

        assert_eq!(res.repaired_count, 0);
        assert_eq!(res.dropped_count, 2); // 1 unknown tool + 1 over max_calls
        assert!(res.events.iter().any(|e| matches!(
            e,
            LocalParsedEvent::ToolCall {
                name,
                repaired: false,
                ..
            } if name == "device_info"
        )));
    }

    #[test]
    fn parses_function_gemma_multi_tool_calls_with_escape_delimiters() {
        let raw = "Opening.<start_function_call>call:weather{city:<escape>Tokyo, JP<escape>,days:3}<end_function_call>\
                   <start_function_call>call:clock{tz:<escape>Asia/Tokyo<escape>}<end_function_call>";
        let res = repair_tool_calls(&LocalToolRepairRequest {
            raw_output: raw.to_string(),
            allowed_tools: vec!["weather".into(), "clock".into()],
            request_id: Some("fg-1".into()),
            max_calls: None,
        })
        .unwrap();

        assert_eq!(res.dropped_count, 0);
        assert_eq!(
            res.events,
            vec![
                LocalParsedEvent::Text {
                    text: "Opening.".into()
                },
                LocalParsedEvent::ToolCall {
                    call_id: "fg-1-tool-1".into(),
                    name: "weather".into(),
                    arguments: json!({"city": "Tokyo, JP", "days": 3}),
                    repaired: false,
                },
                LocalParsedEvent::ToolCall {
                    call_id: "fg-1-tool-2".into(),
                    name: "clock".into(),
                    arguments: json!({"tz": "Asia/Tokyo"}),
                    repaired: false,
                },
            ]
        );
    }

    #[test]
    fn repairs_truncated_closing_brace_and_python_literals_and_nested_array_calls() {
        let truncated = "<tool_call>{\"name\":\"ping\",\"arguments\":{\"enabled\":True,\"meta\":None}</tool_call>";
        let res = repair_tool_calls(&LocalToolRepairRequest {
            raw_output: truncated.to_string(),
            allowed_tools: vec!["ping".into()],
            request_id: None,
            max_calls: None,
        })
        .unwrap();
        assert_eq!(res.repaired_count, 1);
        assert_eq!(
            res.events,
            vec![LocalParsedEvent::ToolCall {
                call_id: "local-tool-1".into(),
                name: "ping".into(),
                arguments: json!({"enabled": true, "meta": null}),
                repaired: true,
            }]
        );

        let multi_array = "<tool_call>[{\"name\":\"a\",\"arguments\":{}},{\"name\":\"b\",\"arguments\":{\"x\":1}}]</tool_call>";
        let res2 = repair_tool_calls(&LocalToolRepairRequest {
            raw_output: multi_array.to_string(),
            allowed_tools: vec!["a".into(), "b".into()],
            request_id: Some("arr".into()),
            max_calls: None,
        })
        .unwrap();
        assert_eq!(res2.events.len(), 2);
    }

    #[test]
    fn preserves_apostrophes_and_commas_inside_double_quoted_strings() {
        let raw = "<tool_call>{\"name\":\"note\",\"arguments\":{\"text\":\"don't, stop}\",},}</tool_call>";
        let res = repair_tool_calls(&LocalToolRepairRequest {
            raw_output: raw.to_string(),
            allowed_tools: vec!["note".into()],
            request_id: Some("dq".into()),
            max_calls: None,
        })
        .unwrap();
        assert_eq!(res.repaired_count, 1);
        assert_eq!(
            res.events,
            vec![LocalParsedEvent::ToolCall {
                call_id: "dq-tool-1".into(),
                name: "note".into(),
                arguments: json!({"text": "don't, stop}"}),
                repaired: true,
            }]
        );
    }

    #[test]
    fn returns_plain_text_when_allowed_tools_empty_or_json_unrecoverable() {
        let res_no_tools = repair_tool_calls(&LocalToolRepairRequest {
            raw_output: "<tool_call>{\"name\":\"ping\",\"arguments\":{}}</tool_call>".into(),
            allowed_tools: Vec::new(),
            request_id: None,
            max_calls: None,
        })
        .unwrap();
        assert_eq!(res_no_tools.events.len(), 1);
        assert!(matches!(res_no_tools.events[0], LocalParsedEvent::Text { .. }));

        let res_garbage = repair_tool_calls(&LocalToolRepairRequest {
            raw_output: "<tool_call>not json at all @@@</tool_call>".into(),
            allowed_tools: vec!["ping".into()],
            request_id: None,
            max_calls: None,
        })
        .unwrap();
        assert_eq!(res_garbage.dropped_count, 1);
        assert_eq!(res_garbage.events.len(), 1);
        assert!(matches!(res_garbage.events[0], LocalParsedEvent::Text { .. }));
    }
}
