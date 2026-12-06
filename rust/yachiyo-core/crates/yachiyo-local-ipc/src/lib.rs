//! Zero-Disk Binary IPC Framing, Adaptive UTF-8 Batcher, KV-Cache Prompt Stabilizer
//! & Tolerant Local Model Tool-Call Parser/Repair (`yachiyo-local-ipc`).
//!
//! Architecture note: Google's `litertlm-android:0.11.0` AAR remains inside `:local_model`'s
//! thin Kotlin `LiteRtLmRunner.kt`; this crate provides the zero-GC, zero-temp-file Rust
//! framing, batching, KV-cache stabilization, and tool-protocol core shared across Android
//! and frontend surfaces.

pub mod batcher;
pub mod frame;
pub mod prompt;
pub mod tool_protocol;

// Public facade signatures wired directly into `yachiyo-ffi` (preserved verbatim).
pub use frame::{decode_frame, encode_frame};
pub use prompt::stabilize_prompt;
pub use tool_protocol::repair_tool_calls;

// Additional public ergonomic re-exports for direct Rust consumers & tests.
pub use batcher::{
    complete_utf8_prefix_len, AdaptiveDeltaBatcher, BatchedDelta, DeltaKind, Utf8CarryDecoder,
    DEFAULT_FLUSH_BYTES, DEFAULT_FLUSH_INTERVAL_MS, DEFAULT_MAX_CHUNK_BYTES,
};
pub use frame::{
    crc32_ieee, decode_frame_prefix, decode_heartbeat_timestamp, encode_frame_into, frame_cancel,
    frame_complete, frame_delta_reasoning, frame_delta_text, frame_error, frame_heartbeat,
    frame_metrics, frame_progress, FrameStreamDecoder, MetricsPayload, ProgressPayload,
    FRAME_CHECKSUM_LEN, FRAME_HEADER_LEN, FRAME_MAGIC, FRAME_OVERHEAD_LEN, FRAME_VERSION_V1,
    MAX_FRAME_PAYLOAD_BYTES,
};
pub use prompt::{
    cache_dir_key, can_reuse_conversation, canonical_json_string, compact_local_system_prompt,
    compute_tools_signature, compute_turn1_hash, engine_init_attempts, estimate_prompt_tokens,
    extract_volatile_memory_blocks, strip_think_blocks, suppress_thinking_for_model,
    suppress_trailing_think_prompt, EngineInitAttempt, DEFAULT_LOCAL_CONTEXT_CHARS,
    MAX_LITERT_SYSTEM_CHARS, MAX_LOCAL_AGENT_TOOLS, MAX_LOCAL_CHAT_TOOLS,
    MAX_LOCAL_SYSTEM_PROMPT_CHARS, SUB_1B_LOCAL_CONTEXT_CHARS,
};
pub use tool_protocol::{
    parse_and_repair_json, parse_function_gemma_arguments, stream_safe_prefix_len,
    StreamingToolSplitter, DEFAULT_MAX_TOOL_CALLS, MAX_TOOL_MARKUP_OPENER_LEN, TOOL_MARKUP_OPENERS,
};

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::BytesMut;
    use serde_json::json;
    use yachiyo_types::local_ipc::{
        LocalChatMessage, LocalFrameKind, LocalParsedEvent, LocalPromptStabilizeRequest,
        LocalToolRepairRequest, LocalToolSpec,
    };

    #[test]
    fn end_to_end_local_pipeline_stabilize_batch_frame_split_and_repair() {
        // 1. Stabilize a multi-turn prompt with drifting volatile memory & 8 tools.
        let tools: Vec<LocalToolSpec> = [
            "alpha",
            "beta",
            "gamma",
            "delta",
            "epsilon",
            "zeta",
            "weather_lookup",
            "clock_now",
        ]
        .into_iter()
        .map(|name| LocalToolSpec {
            name: name.to_string(),
            description: Some(format!("Tool {name}")),
            input_schema: json!({"type": "object", "$schema": "https://json-schema.org/draft/2020-12/schema"}),
        })
        .collect();

        let stabilized = stabilize_prompt(&LocalPromptStabilizeRequest {
            messages: vec![
                LocalChatMessage {
                    role: "system".into(),
                    content: "<agent_soul>You are Yachiyo.</agent_soul>\n<long_term_memory>User speaks Chinese and lives in Tokyo.</long_term_memory>".into(),
                    name: None,
                    tool_call_id: None,
                },
                LocalChatMessage {
                    role: "user".into(),
                    content: "Please call weather_lookup and clock_now".into(),
                    name: None,
                    tool_call_id: None,
                },
            ],
            tools,
            model_family: Some("gemma-4-e4b".into()),
            max_system_chars: None,
            max_context_chars: None,
            max_tools: None,
            suppress_thinking: Some(true),
        })
        .unwrap();

        assert_eq!(stabilized.pinned_tool_names.len(), MAX_LOCAL_CHAT_TOOLS);
        assert!(stabilized.pinned_tool_names.contains(&"weather_lookup".to_string()));
        assert!(stabilized.pinned_tool_names.contains(&"clock_now".to_string()));
        assert!(!stabilized.system_prompt.contains("Tokyo"));
        assert!(stabilized.messages.last().unwrap().content.contains("Tokyo"));

        // 2. Simulate `:local_model` streaming UTF-8 reasoning + text + malformed tool calls over binary frames.
        let mut batcher = AdaptiveDeltaBatcher::default();
        let mut wire = BytesMut::new();
        let mut seq = 0u32;

        let reasoning_bytes = "正在思考东京天气🚀".as_bytes();
        // Split multi-byte CJK & emoji bytes across push_bytes calls.
        let mut emitted = Vec::new();
        emitted.extend(batcher.push_bytes(DeltaKind::Reasoning, &reasoning_bytes[..5], 100));
        emitted.extend(batcher.push_bytes(DeltaKind::Reasoning, &reasoning_bytes[5..], 105));

        let text_stream = concat!(
            "好的，马上查询。",
            "<tool_call>```json\n{'name': 'weather_lookup', 'arguments': {'city': '东京',},}\n```</tool_call>",
            "<tool_call>{\"name\":\"clock_now\",\"arguments\":{\"tz\":\"Asia/Tokyo\"}}</tool_call>"
        );
        for (idx, chunk) in text_stream.as_bytes().chunks(7).enumerate() {
            emitted.extend(batcher.push_bytes(DeltaKind::Text, chunk, 110 + (idx as u64) * 3));
        }
        emitted.extend(batcher.finish(300));

        let frames = AdaptiveDeltaBatcher::deltas_to_frames(77, &mut seq, &emitted);
        for f in &frames {
            encode_frame_into(f, &mut wire).unwrap();
        }
        seq += 1;
        encode_frame_into(&frame_complete(77, seq, Vec::new()), &mut wire).unwrap();

        // 3. Main process decodes binary stream in 11-byte socket chunks and feeds streaming tool splitter.
        let mut decoder = FrameStreamDecoder::new();
        let mut splitter = StreamingToolSplitter::new(true);
        let mut live_text = String::new();
        let mut live_reasoning = String::new();
        let mut saw_complete = false;

        for sock_chunk in wire.chunks(11) {
            decoder.push(sock_chunk).unwrap();
            for frame in decoder.drain_frames().unwrap() {
                assert_eq!(frame.request_id, 77);
                match frame.kind {
                    LocalFrameKind::DeltaReasoning => {
                        live_reasoning.push_str(std::str::from_utf8(&frame.payload).unwrap());
                    }
                    LocalFrameKind::DeltaText => {
                        let s = std::str::from_utf8(&frame.payload).unwrap();
                        live_text.push_str(splitter.push(s));
                    }
                    LocalFrameKind::Complete => saw_complete = true,
                    _ => {}
                }
            }
        }
        assert!(saw_complete);
        assert_eq!(live_reasoning, "正在思考东京天气🚀");
        assert_eq!(live_text, "好的，马上查询。");
        assert!(splitter.is_locked());

        // 4. Final reconciliation parses & repairs both tool calls cleanly.
        let repaired = repair_tool_calls(&LocalToolRepairRequest {
            raw_output: splitter.full_output().to_string(),
            allowed_tools: stabilized.pinned_tool_names,
            request_id: Some("e2e-77".into()),
            max_calls: None,
        })
        .unwrap();

        assert_eq!(repaired.repaired_count, 1);
        assert_eq!(repaired.dropped_count, 0);
        assert_eq!(
            repaired.events,
            vec![
                LocalParsedEvent::Text {
                    text: "好的，马上查询。".into()
                },
                LocalParsedEvent::ToolCall {
                    call_id: "e2e-77-tool-1".into(),
                    name: "weather_lookup".into(),
                    arguments: json!({"city": "东京"}),
                    repaired: true,
                },
                LocalParsedEvent::ToolCall {
                    call_id: "e2e-77-tool-2".into(),
                    name: "clock_now".into(),
                    arguments: json!({"tz": "Asia/Tokyo"}),
                    repaired: false,
                },
            ]
        );
    }
}
