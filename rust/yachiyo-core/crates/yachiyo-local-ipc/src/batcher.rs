//! UTF-8 Carry-Buffer & Adaptive Delta Batcher for zero-GC streaming IPC.
//!
//! Guarantees:
//! - Zero split multi-byte UTF-8 sequences (CJK / 4-byte emoji / accents) across byte or chunk limits.
//! - 0ms immediate flush on the very first token of each stream kind (`reasoning` and `text`).
//! - Adaptive coalescing thereafter (`12 ms` interval or `48 bytes` threshold by default).
//! - Strict kind-boundary flushing so `reasoning` and `text` never interleave.
//! - Safe max-chunk splitting well below Android Binder's transaction ceiling.

use crate::frame::{frame_delta_reasoning, frame_delta_text};
use yachiyo_types::local_ipc::{LocalFrame, LocalFrameKind};

/// Default coalescing window after first token (milliseconds).
pub const DEFAULT_FLUSH_INTERVAL_MS: u64 = 12;
/// Default coalescing byte threshold after first token.
pub const DEFAULT_FLUSH_BYTES: usize = 48;
/// Default maximum single emission size (32 KiB) to stay well under Binder limits.
pub const DEFAULT_MAX_CHUNK_BYTES: usize = 32 * 1024;

/// Delta stream channel kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DeltaKind {
    Text,
    Reasoning,
}

impl DeltaKind {
    pub fn from_str_lossy(raw: &str) -> Self {
        if raw.eq_ignore_ascii_case("reasoning") || raw.eq_ignore_ascii_case("thought") {
            Self::Reasoning
        } else {
            Self::Text
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Reasoning => "reasoning",
        }
    }

    pub fn to_frame_kind(self) -> LocalFrameKind {
        match self {
            Self::Text => LocalFrameKind::DeltaText,
            Self::Reasoning => LocalFrameKind::DeltaReasoning,
        }
    }
}

/// A single flushed delta chunk ready for IPC framing or UI dispatch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchedDelta {
    pub kind: DeltaKind,
    pub text: String,
}

impl BatchedDelta {
    pub fn to_frame(&self, request_id: u32, seq: u32) -> LocalFrame {
        match self.kind {
            DeltaKind::Text => frame_delta_text(request_id, seq, &self.text),
            DeltaKind::Reasoning => frame_delta_reasoning(request_id, seq, &self.text),
        }
    }
}

/// Computes the byte length of the prefix of `bytes` excluding any trailing incomplete
/// multi-byte UTF-8 sequence. Stray invalid bytes are not held indefinitely.
pub fn complete_utf8_prefix_len(bytes: &[u8]) -> usize {
    let mut offset = 0usize;
    while offset < bytes.len() {
        match std::str::from_utf8(&bytes[offset..]) {
            Ok(_) => return bytes.len(),
            Err(err) => {
                offset += err.valid_up_to();
                match err.error_len() {
                    Some(invalid_len) => {
                        // Invalid sequence inside stream: do not stall; move past it.
                        offset += invalid_len;
                    }
                    None => {
                        // Incomplete valid multi-byte UTF-8 lead/continuation at the very end.
                        return offset;
                    }
                }
            }
        }
    }
    bytes.len()
}

/// Stateful UTF-8 byte-stream decoder that preserves incomplete trailing multi-byte
/// characters across read boundaries so CJK/emoji never split or turn into `U+FFFD`.
#[derive(Debug, Default, Clone)]
pub struct Utf8CarryDecoder {
    carry: Vec<u8>,
}

impl Utf8CarryDecoder {
    pub fn new() -> Self {
        Self {
            carry: Vec::with_capacity(4),
        }
    }

    /// Feeds raw bytes and returns all newly completed UTF-8 text.
    /// Any incomplete multi-byte character at the tail (1..=3 bytes) is retained in `carry`.
    pub fn push(&mut self, bytes: &[u8]) -> String {
        if bytes.is_empty() {
            return String::new();
        }

        // Fast path: no carry and entire incoming chunk is already valid UTF-8.
        if self.carry.is_empty() {
            if let Ok(valid) = std::str::from_utf8(bytes) {
                return valid.to_owned();
            }
        }

        let mut combined = Vec::with_capacity(self.carry.len() + bytes.len());
        combined.extend_from_slice(&self.carry);
        combined.extend_from_slice(bytes);
        self.carry.clear();

        let mut out = String::with_capacity(combined.len());
        let mut offset = 0usize;
        while offset < combined.len() {
            match std::str::from_utf8(&combined[offset..]) {
                Ok(valid) => {
                    out.push_str(valid);
                    break;
                }
                Err(err) => {
                    let valid_end = offset + err.valid_up_to();
                    if valid_end > offset {
                        if let Ok(valid) = std::str::from_utf8(&combined[offset..valid_end]) {
                            out.push_str(valid);
                        }
                    }
                    match err.error_len() {
                        Some(invalid_len) => {
                            out.push(char::REPLACEMENT_CHARACTER);
                            offset = valid_end + invalid_len;
                        }
                        None => {
                            self.carry.extend_from_slice(&combined[valid_end..]);
                            break;
                        }
                    }
                }
            }
        }
        out
    }

    /// Drains any remaining trailing incomplete bytes at EOF using lossy replacement.
    pub fn drain_final(&mut self) -> String {
        if self.carry.is_empty() {
            return String::new();
        }
        let drained = String::from_utf8_lossy(&self.carry).into_owned();
        self.carry.clear();
        drained
    }

    pub fn carry_len(&self) -> usize {
        self.carry.len()
    }

    pub fn reset(&mut self) {
        self.carry.clear();
    }
}

/// Coalesces high-frequency text and reasoning token deltas with:
/// - 0ms immediate flush on the first complete chunk of each stream kind (`Text`, `Reasoning`)
/// - Adaptive coalescing by time (`flush_interval_ms`, default 12ms) or size (`flush_bytes`, default 48 bytes)
/// - Automatic kind-boundary flushes so `reasoning` and `text` never interleave
/// - Per-kind UTF-8 carry buffers for raw byte inputs
/// - Safe UTF-8 char-boundary splitting at `max_chunk_bytes`
#[derive(Debug)]
pub struct AdaptiveDeltaBatcher {
    flush_interval_ms: u64,
    flush_bytes: usize,
    max_chunk_bytes: usize,
    pending: String,
    pending_kind: Option<DeltaKind>,
    first_text_flushed: bool,
    first_reasoning_flushed: bool,
    last_flush_ms: u64,
    text_utf8: Utf8CarryDecoder,
    reasoning_utf8: Utf8CarryDecoder,
}

impl Default for AdaptiveDeltaBatcher {
    fn default() -> Self {
        Self::new(
            DEFAULT_FLUSH_INTERVAL_MS,
            DEFAULT_FLUSH_BYTES,
            DEFAULT_MAX_CHUNK_BYTES,
        )
    }
}

impl AdaptiveDeltaBatcher {
    pub fn new(flush_interval_ms: u64, flush_bytes: usize, max_chunk_bytes: usize) -> Self {
        Self {
            flush_interval_ms: flush_interval_ms.max(1),
            flush_bytes: flush_bytes.max(1),
            max_chunk_bytes: max_chunk_bytes.max(4),
            pending: String::with_capacity(flush_bytes.clamp(64, 1024)),
            pending_kind: None,
            first_text_flushed: false,
            first_reasoning_flushed: false,
            last_flush_ms: 0,
            text_utf8: Utf8CarryDecoder::new(),
            reasoning_utf8: Utf8CarryDecoder::new(),
        }
    }

    /// Appends a UTF-8 string delta and returns any chunks that should be flushed immediately.
    pub fn push_str(&mut self, kind: DeltaKind, chunk: &str, now_ms: u64) -> Vec<BatchedDelta> {
        if chunk.is_empty() {
            return Vec::new();
        }

        let mut emitted = Vec::new();
        if let Some(prev_kind) = self.pending_kind {
            if prev_kind != kind && !self.pending.is_empty() {
                self.emit_pending(now_ms, &mut emitted);
            }
        }

        self.pending_kind = Some(kind);
        self.pending.push_str(chunk);

        let is_first = match kind {
            DeltaKind::Text => !self.first_text_flushed,
            DeltaKind::Reasoning => !self.first_reasoning_flushed,
        };
        let interval_elapsed = now_ms.saturating_sub(self.last_flush_ms) >= self.flush_interval_ms;

        if is_first || self.pending.len() >= self.flush_bytes || interval_elapsed {
            self.emit_pending(now_ms, &mut emitted);
        }

        emitted
    }

    /// Appends raw UTF-8 stream bytes through the per-kind carry buffer before batching.
    /// Guarantees CJK/emoji sequences split across reads are held until complete.
    pub fn push_bytes(&mut self, kind: DeltaKind, raw: &[u8], now_ms: u64) -> Vec<BatchedDelta> {
        if raw.is_empty() {
            return Vec::new();
        }
        let decoded = match kind {
            DeltaKind::Text => self.text_utf8.push(raw),
            DeltaKind::Reasoning => self.reasoning_utf8.push(raw),
        };
        if decoded.is_empty() {
            return Vec::new();
        }
        self.push_str(kind, &decoded, now_ms)
    }

    /// Flushes any currently buffered complete UTF-8 text without terminating carry buffers.
    pub fn flush(&mut self, now_ms: u64) -> Vec<BatchedDelta> {
        let mut emitted = Vec::new();
        if !self.pending.is_empty() && self.pending_kind.is_some() {
            self.emit_pending(now_ms, &mut emitted);
        }
        emitted
    }

    /// Drains any leftover incomplete carry bytes (lossy at EOF) and flushes all pending text.
    pub fn finish(&mut self, now_ms: u64) -> Vec<BatchedDelta> {
        let mut emitted = Vec::new();

        let reasoning_tail = self.reasoning_utf8.drain_final();
        if !reasoning_tail.is_empty() {
            emitted.extend(self.push_str(DeltaKind::Reasoning, &reasoning_tail, now_ms));
        }

        let text_tail = self.text_utf8.drain_final();
        if !text_tail.is_empty() {
            emitted.extend(self.push_str(DeltaKind::Text, &text_tail, now_ms));
        }

        if !self.pending.is_empty() && self.pending_kind.is_some() {
            self.emit_pending(now_ms, &mut emitted);
        }
        emitted
    }

    /// Convenience helper converting flushed [`BatchedDelta`] items directly into sequential [`LocalFrame`]s.
    pub fn deltas_to_frames(
        request_id: u32,
        seq_counter: &mut u32,
        deltas: &[BatchedDelta],
    ) -> Vec<LocalFrame> {
        let mut frames = Vec::with_capacity(deltas.len());
        for delta in deltas {
            *seq_counter = seq_counter.wrapping_add(1);
            frames.push(delta.to_frame(request_id, *seq_counter));
        }
        frames
    }

    pub fn pending_bytes(&self) -> usize {
        self.pending.len()
    }

    fn emit_pending(&mut self, now_ms: u64, out: &mut Vec<BatchedDelta>) {
        let Some(kind) = self.pending_kind else {
            return;
        };
        let text = std::mem::take(&mut self.pending);
        match kind {
            DeltaKind::Text => self.first_text_flushed = true,
            DeltaKind::Reasoning => self.first_reasoning_flushed = true,
        }
        self.last_flush_ms = now_ms;

        if text.len() <= self.max_chunk_bytes {
            out.push(BatchedDelta { kind, text });
            return;
        }

        let mut offset = 0usize;
        while offset < text.len() {
            let mut end = (offset + self.max_chunk_bytes).min(text.len());
            while end > offset && !text.is_char_boundary(end) {
                end -= 1;
            }
            if end == offset {
                // Single UTF-8 character exceeds max_chunk_bytes: advance by one whole char.
                let ch_len = text[offset..]
                    .chars()
                    .next()
                    .map(|c| c.len_utf8())
                    .unwrap_or(1);
                end = offset + ch_len;
            }
            out.push(BatchedDelta {
                kind,
                text: text[offset..end].to_owned(),
            });
            offset = end;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_carry_decoder_never_splits_cjk_or_emoji_one_byte_at_a_time() {
        let expected = "你好世界🚀Gemma 4 速度起飞 café! 👨‍👩‍👧‍👦";
        let bytes = expected.as_bytes();
        let mut decoder = Utf8CarryDecoder::new();
        let mut assembled = String::new();
        for b in bytes {
            assembled.push_str(&decoder.push(&[*b]));
        }
        assembled.push_str(&decoder.drain_final());
        assert_eq!(assembled, expected);
        assert_eq!(decoder.carry_len(), 0);
    }

    #[test]
    fn utf8_carry_decoder_recovers_from_invalid_midstream_byte_without_stalling() {
        let mut raw = Vec::new();
        raw.extend_from_slice("Hi".as_bytes());
        raw.push(0xFF); // invalid byte
        raw.extend_from_slice("你好".as_bytes());

        let mut decoder = Utf8CarryDecoder::new();
        // Split right inside the second CJK char
        let split = raw.len() - 1;
        let part1 = decoder.push(&raw[..split]);
        assert_eq!(part1, "Hi\u{FFFD}你");
        assert_eq!(decoder.carry_len(), 2);

        let part2 = decoder.push(&raw[split..]);
        assert_eq!(part2, "好");
        assert_eq!(decoder.carry_len(), 0);
    }

    #[test]
    fn batcher_flushes_first_token_at_0ms_then_coalesces_12ms_and_48_bytes() {
        let mut batcher = AdaptiveDeltaBatcher::default();

        // First token flushes immediately (0ms delay).
        let first = batcher.push_str(DeltaKind::Text, "Hi", 100);
        assert_eq!(
            first,
            vec![BatchedDelta {
                kind: DeltaKind::Text,
                text: "Hi".into()
            }]
        );

        // Rapid small tokens within 12ms and < 48 bytes stay coalesced.
        assert!(batcher.push_str(DeltaKind::Text, " there", 104).is_empty());
        assert!(batcher.push_str(DeltaKind::Text, ", world", 108).is_empty());
        assert_eq!(batcher.pending_bytes(), 13);

        // Reaching 12ms interval triggers flush.
        let timed = batcher.push_str(DeltaKind::Text, "!", 112);
        assert_eq!(
            timed,
            vec![BatchedDelta {
                kind: DeltaKind::Text,
                text: " there, world!".into()
            }]
        );

        // Crossing 48-byte threshold within 2ms flushes immediately.
        let big = "0123456789".repeat(5); // 50 bytes
        let sized = batcher.push_str(DeltaKind::Text, &big, 114);
        assert_eq!(
            sized,
            vec![BatchedDelta {
                kind: DeltaKind::Text,
                text: big
            }]
        );

        // Residual tail waits until explicit flush.
        assert!(batcher.push_str(DeltaKind::Text, " tail", 116).is_empty());
        let tail = batcher.flush(117);
        assert_eq!(
            tail,
            vec![BatchedDelta {
                kind: DeltaKind::Text,
                text: " tail".into()
            }]
        );
    }

    #[test]
    fn batcher_flushes_on_kind_boundary_and_gives_each_kind_0ms_first_token() {
        let mut batcher = AdaptiveDeltaBatcher::default();

        // First reasoning chunk -> 0ms immediate flush.
        let r1 = batcher.push_str(DeltaKind::Reasoning, "Think ", 100);
        assert_eq!(
            r1,
            vec![BatchedDelta {
                kind: DeltaKind::Reasoning,
                text: "Think ".into()
            }]
        );

        // Coalesced reasoning chunks.
        assert!(batcher.push_str(DeltaKind::Reasoning, "step 1", 102).is_empty());
        assert!(batcher.push_str(DeltaKind::Reasoning, " step 2", 104).is_empty());

        // Switching to Text flushes pending Reasoning BEFORE emitting first Text immediately.
        let transition = batcher.push_str(DeltaKind::Text, "Answer", 106);
        assert_eq!(
            transition,
            vec![
                BatchedDelta {
                    kind: DeltaKind::Reasoning,
                    text: "step 1 step 2".into()
                },
                BatchedDelta {
                    kind: DeltaKind::Text,
                    text: "Answer".into()
                },
            ]
        );
    }

    #[test]
    fn batcher_splits_oversized_payload_at_utf8_char_boundaries_never_breaking_emoji() {
        let mut batcher = AdaptiveDeltaBatcher::new(12, 48, 10);
        // 9 ASCII bytes + 4-byte emoji (🚀) + "end" -> 10-byte limit straddles emoji!
        let input = "123456789🚀end";
        let chunks = batcher.push_str(DeltaKind::Text, input, 50);
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].text, "123456789");
        assert_eq!(chunks[1].text, "🚀end");
        assert!(chunks.iter().all(|c| c.text.len() <= 10));
    }

    #[test]
    fn batcher_push_bytes_holds_split_first_cjk_token_then_flushes_immediately_on_completion() {
        let mut batcher = AdaptiveDeltaBatcher::default();
        let cjk = "你".as_bytes(); // 3 bytes
        assert!(batcher.push_bytes(DeltaKind::Text, &cjk[..2], 10).is_empty());
        // Completing the first character triggers the 0ms first-token flush.
        let emitted = batcher.push_bytes(DeltaKind::Text, &cjk[2..], 11);
        assert_eq!(
            emitted,
            vec![BatchedDelta {
                kind: DeltaKind::Text,
                text: "你".into()
            }]
        );
    }
}
