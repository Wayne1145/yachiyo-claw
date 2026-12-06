//! Deterministic KV-Cache & Prompt Stabilizer unifying `local-native.ts` and
//! `LiteRtSessionPolicy.java`.
//!
//! Key guarantees:
//! - Byte-identical `system_prompt` and `turn1_hash` across multi-turn conversations even when
//!   retrieved `<long_term_memory>` / `<relevant_long_term_memory>` blocks drift every turn.
//! - Extracts volatile memory blocks out of `system` and attaches them to the latest `user` turn.
//! - Caps & deterministically pins tool definitions (`MAX_LOCAL_CHAT_TOOLS = 6` by default) with
//!   canonical key-sorted JSON schemas and a stable SHA-256 `tools_signature`.
//! - Enforces `user`-first sliding-window context trimming for strict chat templates (Gemma 4 / Qwen 3.5).
//! - Suppresses `<think>` reasoning preambles cleanly without double `<think>` or `</think>` bugs.

use std::collections::{BTreeMap, HashMap, HashSet};

use sha2::{Digest, Sha256};
use yachiyo_types::local_ipc::{
    LocalChatMessage, LocalPromptStabilizeRequest, LocalPromptStabilizeResult, LocalToolSpec,
};
use yachiyo_types::YachiyoResult;

/// Default maximum characters for compacted on-device system prompts.
pub const MAX_LOCAL_SYSTEM_PROMPT_CHARS: usize = 1_600;
/// Upper bound matching LiteRT 2K-exported context models.
pub const MAX_LITERT_SYSTEM_CHARS: usize = 2_400;
/// Default maximum local chat tools (memory 4 + web search 2 = 6 avoids per-turn tool churn).
pub const MAX_LOCAL_CHAT_TOOLS: usize = 6;
/// Maximum local tools in explicit agent mode.
pub const MAX_LOCAL_AGENT_TOOLS: usize = 8;
/// Default context character budget (`floor(4096 * 0.75 * 2.6)`).
pub const DEFAULT_LOCAL_CONTEXT_CHARS: usize = 7_987;
/// Sub-1B model context character budget (`floor(2048 * 0.75 * 2.6)`).
pub const SUB_1B_LOCAL_CONTEXT_CHARS: usize = 3_993;

const VOLATILE_MEMORY_TAGS: &[&str] = &["relevant_long_term_memory", "long_term_memory"];
const EXPLICIT_TOOL_SWAP_THRESHOLD: u32 = 10_000;
const SMALL_MODEL_SWAP_THRESHOLD: u32 = 250;

/// Backend initialization attempt step matching `LiteRtSessionPolicy.EngineInitAttempt`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EngineInitAttempt {
    pub speculative_decoding: bool,
    pub vision_on_gpu: bool,
}

/// Stabilizes a local-model conversation for maximal KV-cache prefix reuse.
pub fn stabilize_prompt(
    req: &LocalPromptStabilizeRequest,
) -> YachiyoResult<LocalPromptStabilizeResult> {
    let model_family = req.model_family.as_deref();
    let sub_1b = model_family.map(is_sub_1b_model).unwrap_or(false);
    let max_system_chars = req.max_system_chars.unwrap_or(MAX_LOCAL_SYSTEM_PROMPT_CHARS);
    let max_context_chars = req.max_context_chars.unwrap_or(if sub_1b {
        SUB_1B_LOCAL_CONTEXT_CHARS
    } else {
        DEFAULT_LOCAL_CONTEXT_CHARS
    });
    let max_tools = req.max_tools.unwrap_or(if sub_1b {
        1
    } else {
        MAX_LOCAL_CHAT_TOOLS
    });
    let suppress_thinking = req.suppress_thinking.unwrap_or(false);

    // 1. Partition system messages vs non-system conversation turns.
    let mut raw_system_parts = Vec::new();
    let mut history = Vec::new();
    for msg in &req.messages {
        if msg.role.trim().eq_ignore_ascii_case("system") {
            let trimmed = msg.content.trim();
            if !trimmed.is_empty() {
                raw_system_parts.push(trimmed.to_owned());
            }
        } else {
            let mut cloned = msg.clone();
            cloned.role = normalize_role(&cloned.role);
            cloned.content = cloned.content.replace("\r\n", "\n");
            history.push(cloned);
        }
    }

    // 2. Extract volatile <long_term_memory> / <relevant_long_term_memory> blocks out of system.
    let combined_raw_system = raw_system_parts.join("\n\n");
    let (static_system_raw, extracted_blocks) =
        extract_volatile_memory_blocks(&combined_raw_system);
    let extracted_memory_context = if extracted_blocks.is_empty() {
        None
    } else {
        Some(extracted_blocks.join("\n\n"))
    };

    // 3. Compact static system prompt deterministically.
    let system_prompt = if static_system_raw.trim().is_empty() {
        String::new()
    } else {
        compact_local_system_prompt(&static_system_raw, max_system_chars)
    };

    // 4. Deterministically select, cap, and pin tools before trimming history so Turn-1 stays visible.
    let pinned_tools = select_pinned_tools(&req.tools, &history, max_tools);
    let pinned_tool_names: Vec<String> = pinned_tools.iter().map(|t| t.name.clone()).collect();
    let tools_signature = compute_tools_signature(&pinned_tools);

    // 5. Compute byte-identical Turn-1 KV-cache prefix hash (independent of volatile memory & later turns).
    let turn1_hash = compute_turn1_hash(
        &system_prompt,
        &tools_signature,
        model_family,
        suppress_thinking,
    );

    // 6. Apply <think> suppression hygiene when requested (zero double-tag bugs).
    if suppress_thinking {
        apply_thinking_suppression_to_history(&mut history, model_family);
    }

    // 7. Strip any stale ephemeral memory injections from earlier historical user turns and
    //    attach extracted volatile memory context ONLY to the latest user turn so earlier turns
    //    and the system prompt keep their KV-cache prefix byte-identical.
    let latest_user_idx = history.iter().rposition(|m| is_user_role(&m.role));
    for (idx, msg) in history.iter_mut().enumerate() {
        if is_user_role(&msg.role) && Some(idx) != latest_user_idx {
            let (cleaned, _) = extract_volatile_memory_blocks(&msg.content);
            if cleaned != msg.content {
                msg.content = cleaned;
            }
        }
    }
    if let Some(ref mem) = extracted_memory_context {
        if let Some(idx) = latest_user_idx {
            let latest_user = &mut history[idx];
            let memory_block = format!(
                "<relevant_long_term_memory>\n{mem}\n</relevant_long_term_memory>"
            );
            if !latest_user.content.contains(&memory_block) {
                if latest_user.content.trim().is_empty() {
                    latest_user.content = memory_block;
                } else {
                    latest_user.content = format!("{memory_block}\n\n{}", latest_user.content);
                }
            }
        }
    }

    // 8. Enforce user-first sliding-window context budget trimming.
    let original_history_len = history.len();
    let kept_history = trim_history_user_first(&system_prompt, history, max_context_chars);
    let trimmed_message_count = original_history_len.saturating_sub(kept_history.len());

    // 9. Assemble final messages list (system first when non-empty, then user-first history).
    let mut final_messages =
        Vec::with_capacity(kept_history.len() + usize::from(!system_prompt.is_empty()));
    if !system_prompt.is_empty() {
        final_messages.push(LocalChatMessage {
            role: "system".to_string(),
            content: system_prompt.clone(),
            name: None,
            tool_call_id: None,
        });
    }
    final_messages.extend(kept_history);

    // 10. Estimate total prompt tokens (messages + pinned tool schemas).
    let estimated_tokens = estimate_prompt_tokens(&final_messages, &pinned_tools);

    Ok(LocalPromptStabilizeResult {
        messages: final_messages,
        system_prompt,
        turn1_hash,
        tools_signature,
        pinned_tool_names,
        extracted_memory_context,
        trimmed_message_count,
        estimated_tokens,
    })
}

/// Extracts all `<relevant_long_term_memory>` and `<long_term_memory>` blocks out of `input`,
/// returning `(stripped_static_text, extracted_block_bodies)`.
pub fn extract_volatile_memory_blocks(input: &str) -> (String, Vec<String>) {
    let normalized = input.replace("\r\n", "\n");
    let mut current = normalized;
    let mut extracted = Vec::new();

    for &tag in VOLATILE_MEMORY_TAGS {
        let mut rebuilt = String::with_capacity(current.len());
        let lower = current.to_ascii_lowercase();
        let open_prefix = format!("<{tag}");
        let close_tag = format!("</{tag}>");
        let mut cursor = 0usize;

        while cursor < current.len() {
            let Some(rel_start) = lower[cursor..].find(&open_prefix) else {
                rebuilt.push_str(&current[cursor..]);
                break;
            };
            let start = cursor + rel_start;
            let after_name = start + open_prefix.len();
            if after_name >= current.len() {
                rebuilt.push_str(&current[cursor..]);
                break;
            }
            let boundary = current.as_bytes()[after_name];
            if boundary != b'>' && !boundary.is_ascii_whitespace() {
                rebuilt.push_str(&current[cursor..after_name]);
                cursor = after_name;
                continue;
            }
            let Some(rel_open_end) = current[after_name..].find('>') else {
                rebuilt.push_str(&current[cursor..]);
                break;
            };
            let body_start = after_name + rel_open_end + 1;
            let Some(rel_close) = lower[body_start..].find(&close_tag) else {
                rebuilt.push_str(&current[cursor..]);
                break;
            };
            let body_end = body_start + rel_close;
            let close_end = body_end + close_tag.len();

            rebuilt.push_str(&current[cursor..start]);
            let body = current[body_start..body_end].trim();
            if !body.is_empty() {
                extracted.push(body.to_owned());
            }
            cursor = close_end;
        }
        current = rebuilt;
    }

    (collapse_blank_lines(&current), extracted)
}

/// Compacts verbose cloud/desktop system prompts deterministically so cold prefill stays small
/// and the resulting instruction stays byte-identical across turns for native KV-cache reuse.
pub fn compact_local_system_prompt(original: &str, max_chars: usize) -> String {
    let normalized = collapse_blank_lines(&original.replace("\r\n", "\n"));
    if max_chars == 0 {
        return String::new();
    }
    if normalized.chars().count() <= max_chars {
        return normalized;
    }

    if let Some(first_tag) = normalized.find('<') {
        let mut sections = Vec::new();
        let prefix = normalized[..first_tag].trim();
        if !prefix.is_empty() {
            sections.push(take_chars(prefix, 240).trim().to_owned());
        }

        if let Some(soul) = find_xml_tag_body(&normalized, "agent_soul") {
            let line = first_meaningful_line(&soul);
            if !line.is_empty() {
                sections.push(compact_tagged_section("agent_soul", line, 220));
            }
        }

        if let Some(profile) = find_xml_tag_body(&normalized, "user_profile")
            .or_else(|| find_xml_tag_body(&normalized, "shared_user_context"))
        {
            if !profile.is_empty() {
                sections.push(compact_tagged_section("user_profile", &profile, 240));
            }
        }

        if let Some(static_memory) = find_xml_tag_body(&normalized, "memory") {
            if !static_memory.is_empty() {
                sections.push(compact_tagged_section("memory", &static_memory, 220));
            }
        }

        if find_xml_tag_body(&normalized, "agent_operating_instructions").is_some()
            || find_xml_tag_body(&normalized, "agent_kernel").is_some()
        {
            sections.push(
                "<agent_operating_instructions>\nUse provided tools for actionable work. Never invent tool results. Be concise and accurate.\n</agent_operating_instructions>"
                    .to_string(),
            );
        }

        if let Some(agent_status) = find_xml_tag_body(&normalized, "agent_status") {
            let line = first_meaningful_line(&agent_status);
            if !line.is_empty() {
                sections.push(compact_tagged_section("agent_status", line, 160));
            }
        }

        if let Some(sandbox_status) = find_xml_tag_body(&normalized, "sandbox_status") {
            let line = first_meaningful_line(&sandbox_status);
            if !line.is_empty() {
                sections.push(compact_tagged_section("sandbox_status", line, 160));
            }
        } else if find_xml_tag_body(&normalized, "coding_sandbox").is_some() {
            sections.push(
                "<coding_sandbox>\nUse coding tools for project files and commands.\n</coding_sandbox>"
                    .to_string(),
            );
        } else if find_xml_tag_body(&normalized, "local_linux_sandbox").is_some() {
            sections.push(
                "<local_linux_sandbox>\nLocal Linux sandbox tools are available for files and commands.\n</local_linux_sandbox>"
                    .to_string(),
            );
        }

        if find_xml_tag_body(&normalized, "skills_policy").is_some() {
            sections.push(
                "<skills_policy>\nLoad an exact matching enabled Skill before using it; never invent Skills.\n</skills_policy>"
                    .to_string(),
            );
        }

        if let Some(phone) = find_xml_tag_body(&normalized, "phone_control") {
            let line = first_meaningful_line(&phone);
            if !line.is_empty() {
                sections.push(compact_tagged_section("phone_control", line, 160));
            }
        }

        if find_xml_tag_body(&normalized, "camera_capture").is_some() {
            sections.push(
                "<camera_capture>\nUse camera_capture when a fresh visual observation is needed.\n</camera_capture>"
                    .to_string(),
            );
        }

        if sections.len() >= 2 {
            let joined = sections.join("\n\n");
            if joined.chars().count() <= max_chars {
                return joined;
            }
            return take_chars(&joined, max_chars).trim_end().to_owned();
        }
    }

    // Unstructured prompt fallback: preserve both leading identity and trailing policy edges.
    let marker = "\n...\n";
    let marker_chars = marker.chars().count();
    if max_chars <= marker_chars + 2 {
        return take_chars(&normalized, max_chars).to_owned();
    }
    let head_len = ((max_chars - marker_chars) * 3) / 5;
    let tail_len = max_chars.saturating_sub(head_len + marker_chars);
    let head = take_chars(&normalized, head_len).trim_end();
    let tail = take_tail_chars(&normalized, tail_len).trim_start();
    format!("{head}{marker}{tail}")
}

/// Computes a deterministic 24-hex-char SHA-256 signature over sorted canonical tool definitions,
/// matching `LiteRtSessionPolicy.toolsSignature`.
pub fn compute_tools_signature(tools: &[LocalToolSpec]) -> String {
    if tools.is_empty() {
        return String::new();
    }
    let mut by_name: BTreeMap<&str, &LocalToolSpec> = BTreeMap::new();
    for tool in tools {
        let name = tool.name.trim();
        if !name.is_empty() {
            by_name.entry(name).or_insert(tool);
        }
    }
    if by_name.is_empty() {
        return String::new();
    }
    let mut canonical = String::new();
    for (name, spec) in by_name {
        let desc = spec.description.as_deref().unwrap_or("").trim();
        let schema = canonical_json_string(&spec.input_schema);
        canonical.push_str(name);
        canonical.push('=');
        canonical.push_str(desc);
        canonical.push('|');
        canonical.push_str(&schema);
        canonical.push('\n');
    }
    sha256_prefix(&canonical, 24)
}

/// Computes the deterministic Turn-1 KV-cache prefix hash (64-char SHA-256 hex).
/// Byte-identical across multi-turn chats as long as static system prompt, pinned tools,
/// model family, and thinking mode remain unchanged.
pub fn compute_turn1_hash(
    system_prompt: &str,
    tools_signature: &str,
    model_family: Option<&str>,
    suppress_thinking: bool,
) -> String {
    let family = model_family.unwrap_or("").trim().to_ascii_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(b"yachiyo-turn1-v1\n");
    hasher.update(family.as_bytes());
    hasher.update(b"\n");
    hasher.update(if suppress_thinking {
        b"no_think\n".as_slice()
    } else {
        b"think\n".as_slice()
    });
    hasher.update(tools_signature.as_bytes());
    hasher.update(b"\n");
    hasher.update(system_prompt.as_bytes());
    hex::encode(hasher.finalize())
}

/// Suppresses trailing `<think>` blocks in formatted prompts without doubling `<think>` or `</think>`.
/// Mirrors `LiteRtSessionPolicy.suppressTrailingThinkPrompt` for Gemma 4 / Qwen 3.5 Jinja templates.
pub fn suppress_trailing_think_prompt(
    formatted_prompt: &str,
    raw_template: Option<&str>,
    enable_thinking: bool,
) -> String {
    if enable_thinking {
        return formatted_prompt.to_owned();
    }
    let Some(template) = raw_template else {
        return formatted_prompt.to_owned();
    };
    let uses_think = template.contains("enable_thinking")
        || template.contains("<think>")
        || template.contains("<|thought|>");
    if !uses_think {
        return formatted_prompt.to_owned();
    }
    append_empty_think_guard(formatted_prompt)
}

/// Model-family-aware `<think>` suppression for Gemma 4 / Qwen 3.5 / DeepSeek R1 formatted prompts.
pub fn suppress_thinking_for_model(
    formatted_prompt: &str,
    model_family: Option<&str>,
    enable_thinking: bool,
) -> String {
    if enable_thinking {
        return formatted_prompt.to_owned();
    }
    let family = model_family.unwrap_or("").to_ascii_lowercase();
    let trimmed_end = formatted_prompt.trim_end();
    let supports_think_tags = family.contains("qwen3")
        || family.contains("qwen-3")
        || family.contains("qwen 3")
        || family.contains("gemma4")
        || family.contains("gemma-4")
        || family.contains("gemma 4")
        || family.contains("deepseek")
        || trimmed_end.ends_with("<think>")
        || trimmed_end.ends_with("</think>");
    if !supports_think_tags {
        return formatted_prompt.to_owned();
    }
    append_empty_think_guard(formatted_prompt)
}

fn append_empty_think_guard(formatted_prompt: &str) -> String {
    let trimmed = formatted_prompt.trim_end();
    if trimmed.ends_with("</think>") {
        return formatted_prompt.to_owned();
    }
    if trimmed.ends_with("<think>") {
        if formatted_prompt.ends_with('\n') {
            return format!("{formatted_prompt}</think>\n\n");
        }
        return format!("{formatted_prompt}\n</think>\n\n");
    }
    format!("{formatted_prompt}<think>\n\n</think>\n\n")
}

/// Strips completed `<think>...</think>` blocks from historical assistant turns so prior
/// chain-of-thought never consumes KV cache or triggers double-tag continuation.
pub fn strip_think_blocks(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let open = "<think>";
    let close = "</think>";
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;

    while cursor < text.len() {
        let Some(rel_start) = lower[cursor..].find(open) else {
            out.push_str(&text[cursor..]);
            break;
        };
        let start = cursor + rel_start;
        let body_start = start + open.len();
        let Some(rel_end) = lower[body_start..].find(close) else {
            // Unclosed trailing <think> without </think>: stop keeping trailing thought noise.
            out.push_str(&text[cursor..start]);
            break;
        };
        out.push_str(&text[cursor..start]);
        cursor = body_start + rel_end + close.len();
    }
    out.trim().to_owned()
}

/// Strips ephemeral `<relevant_long_term_memory>` / `<long_term_memory>` blocks from a
/// normalized turn key (`role|text|tools`) or raw turn text so multi-turn KV-cache prefix
/// comparison ignores per-turn memory injections.
pub fn normalize_turn_key_for_kv_cache(turn_key: &str) -> String {
    if let Some((role, rest)) = turn_key.split_once('|') {
        if let Some((text, tools)) = rest.rsplit_once('|') {
            let (stripped, _) = extract_volatile_memory_blocks(text);
            return format!(
                "{}|{}|{}",
                role.trim().to_ascii_lowercase(),
                stripped.trim(),
                tools.trim()
            );
        }
    }
    let (stripped, _) = extract_volatile_memory_blocks(turn_key);
    stripped.trim().to_owned()
}

/// Checks whether a cached LiteRT-LM conversation KV state can be reused verbatim across turns,
/// normalizing away ephemeral `<relevant_long_term_memory>` / `<long_term_memory>` injections
/// attached to previous user prompts.
#[allow(clippy::too_many_arguments)]
pub fn can_reuse_conversation(
    cached_session_id: &str,
    cached_system_instruction: &str,
    cached_tools_signature: &str,
    cached_enable_thinking: bool,
    cached_turns: &[String],
    session_id: &str,
    system_instruction: &str,
    tools_signature: &str,
    enable_thinking: bool,
    incoming_history: &[String],
) -> bool {
    if cached_session_id.trim() != session_id.trim()
        || cached_system_instruction != system_instruction
        || cached_tools_signature != tools_signature
        || cached_enable_thinking != enable_thinking
        || cached_turns.len() != incoming_history.len()
    {
        return false;
    }
    cached_turns
        .iter()
        .zip(incoming_history.iter())
        .all(|(cached, incoming)| {
            cached == incoming
                || normalize_turn_key_for_kv_cache(cached)
                    == normalize_turn_key_for_kv_cache(incoming)
        })
}

/// Builds the ordered LiteRT backend initialization ladder matching `LiteRtSessionPolicy.engineInitAttempts`.
pub fn engine_init_attempts(
    backend_candidate: &str,
    supports_speculative_decoding: bool,
    needs_vision: bool,
) -> Vec<EngineInitAttempt> {
    let normalized = backend_candidate.trim().to_ascii_lowercase();
    let is_gpu = normalized == "gpu";
    let is_npu = normalized == "npu";
    let mut attempts = Vec::with_capacity(3);
    if (is_gpu || is_npu) && supports_speculative_decoding {
        attempts.push(EngineInitAttempt {
            speculative_decoding: true,
            vision_on_gpu: is_gpu && needs_vision,
        });
    }
    attempts.push(EngineInitAttempt {
        speculative_decoding: false,
        vision_on_gpu: is_gpu && needs_vision,
    });
    if is_gpu && needs_vision {
        attempts.push(EngineInitAttempt {
            speculative_decoding: false,
            vision_on_gpu: false,
        });
    }
    attempts
}

/// Computes a versioned OpenCL/weight cache directory key that invalidates cleanly on
/// OS driver OTA updates or replaced model files.
pub fn cache_dir_key(
    model_path: &str,
    backend_name: &str,
    model_size_bytes: u64,
    model_last_modified_ms: u64,
    build_fingerprint: &str,
) -> String {
    let normalized_path = model_path.trim();
    let normalized_backend = backend_name.trim().to_ascii_lowercase();
    let prefix = format!(
        "{normalized_backend}-{}-",
        sha256_prefix(&format!("{normalized_path}|{normalized_backend}"), 12)
    );
    let revision = sha256_prefix(
        &format!(
            "{model_size_bytes}|{model_last_modified_ms}|{}",
            build_fingerprint.trim()
        ),
        8,
    );
    format!("{prefix}{revision}")
}

/// Deterministic canonical JSON serializer that strips `$schema` noise and sorts all object keys.
pub fn canonical_json_string(value: &serde_json::Value) -> String {
    let canonical = canonicalize_json_value(value);
    serde_json::to_string(&canonical).unwrap_or_else(|_| "{}".to_string())
}

fn canonicalize_json_value(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut sorted: BTreeMap<String, serde_json::Value> = BTreeMap::new();
            for (k, v) in map {
                if k == "$schema" {
                    continue;
                }
                sorted.insert(k.clone(), canonicalize_json_value(v));
            }
            let mut out = serde_json::Map::new();
            for (k, v) in sorted {
                out.insert(k, v);
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(canonicalize_json_value).collect())
        }
        other => other.clone(),
    }
}

fn select_pinned_tools(
    tools: &[LocalToolSpec],
    history: &[LocalChatMessage],
    max_tools: usize,
) -> Vec<LocalToolSpec> {
    if tools.is_empty() || max_tools == 0 {
        return Vec::new();
    }

    // Deduplicate by tool name preserving first definition.
    let mut unique_map: HashMap<&str, LocalToolSpec> = HashMap::with_capacity(tools.len());
    let mut ordered_unique: Vec<LocalToolSpec> = Vec::with_capacity(tools.len());
    for tool in tools {
        let name = tool.name.trim();
        if name.is_empty() || unique_map.contains_key(name) {
            continue;
        }
        let mut clean = tool.clone();
        clean.name = name.to_owned();
        unique_map.insert(name, clean.clone());
        ordered_unique.push(clean);
    }

    if ordered_unique.len() <= max_tools {
        ordered_unique.sort_by(|a, b| a.name.cmp(&b.name));
        return ordered_unique;
    }

    // Collect tools already used in the conversation.
    let used_in_conversation = collect_used_tool_names(history);

    // Anchor baseline relevance to Turn-1 user message so subsequent turns mentioning incidental
    // description keywords do NOT churn the pinned tool subset and bust native KV-cache!
    let turn1_query = history
        .iter()
        .find(|m| is_user_role(&m.role))
        .map(|m| m.content.to_ascii_lowercase())
        .unwrap_or_default();

    let latest_query = history
        .iter()
        .rev()
        .find(|m| is_user_role(&m.role))
        .map(|m| m.content.to_ascii_lowercase())
        .unwrap_or_default();

    let swap_threshold = if max_tools == 1 {
        SMALL_MODEL_SWAP_THRESHOLD
    } else {
        EXPLICIT_TOOL_SWAP_THRESHOLD
    };

    let mut turn1_ranked: Vec<(usize, u32, &LocalToolSpec)> = ordered_unique
        .iter()
        .enumerate()
        .map(|(idx, spec)| {
            (
                idx,
                local_tool_relevance(spec, &turn1_query),
                spec,
            )
        })
        .collect();
    turn1_ranked.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| a.2.name.cmp(&b.2.name))
            .then_with(|| a.0.cmp(&b.0))
    });

    let mut chosen: Vec<LocalToolSpec> = Vec::with_capacity(max_tools);
    let mut chosen_names: HashSet<String> = HashSet::with_capacity(max_tools);

    let mut push_if_room = |spec: &LocalToolSpec| {
        if chosen.len() < max_tools && chosen_names.insert(spec.name.clone()) {
            chosen.push(spec.clone());
        }
    };

    // 1. Honor explicit user mention of a tool in the latest turn first.
    let mut latest_explicit: Vec<(u32, &LocalToolSpec)> = ordered_unique
        .iter()
        .filter_map(|spec| {
            let score = local_tool_relevance(spec, &latest_query);
            (score >= swap_threshold).then_some((score, spec))
        })
        .collect();
    latest_explicit.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name.cmp(&b.1.name)));
    for (_, spec) in latest_explicit {
        push_if_room(spec);
    }

    // 2. Retain tools already called in this conversation.
    let mut used_sorted: Vec<&str> = used_in_conversation.iter().map(String::as_str).collect();
    used_sorted.sort_unstable();
    for used_name in used_sorted {
        if let Some(spec) = unique_map.get(used_name) {
            push_if_room(spec);
        }
    }

    // 3. Fill remaining slots from the deterministic Turn-1 pinned ranking.
    for (_, _, spec) in turn1_ranked {
        push_if_room(spec);
    }

    // Always sort final pinned set lexicographically so tools_signature is order-independent.
    chosen.sort_by(|a, b| a.name.cmp(&b.name));
    chosen
}

fn collect_used_tool_names(history: &[LocalChatMessage]) -> HashSet<String> {
    let mut used = HashSet::new();
    for msg in history {
        if let Some(ref name) = msg.name {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                used.insert(trimmed.to_owned());
            }
        }
    }
    used
}

fn local_tool_relevance(spec: &LocalToolSpec, query_lower: &str) -> u32 {
    if query_lower.is_empty() {
        return 0;
    }
    let normalized_name = spec.name.to_ascii_lowercase();
    let mut score = if query_lower.contains(&normalized_name) {
        10_000u32
    } else {
        0u32
    };

    for token in split_relevance_tokens(&normalized_name) {
        if token.chars().count() >= 2 && query_lower.contains(token) {
            score = score.saturating_add(250);
        }
    }

    if let Some(ref desc) = spec.description {
        let desc_lower = desc.to_ascii_lowercase();
        for token in split_relevance_tokens(&desc_lower) {
            if token.chars().count() >= 3 && query_lower.contains(token) {
                score = score.saturating_add(10);
            }
        }
    }
    score
}

fn split_relevance_tokens(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !(c.is_ascii_alphanumeric() || is_cjk_char(c)))
        .filter(|s| !s.is_empty())
}

fn apply_thinking_suppression_to_history(
    history: &mut [LocalChatMessage],
    model_family: Option<&str>,
) {
    let len = history.len();
    for (idx, msg) in history.iter_mut().enumerate() {
        let is_assistant = msg.role == "assistant" || msg.role == "model";
        if !is_assistant {
            continue;
        }
        let is_last = idx + 1 == len;
        if is_last {
            // Trailing assistant prefill: close or inject empty think guard without doubling tags.
            msg.content = suppress_thinking_for_model(&msg.content, model_family, false);
        } else if msg.content.to_ascii_lowercase().contains("<think>") {
            let stripped = strip_think_blocks(&msg.content);
            if !stripped.is_empty() {
                msg.content = stripped;
            }
        }
    }
}

fn trim_history_user_first(
    system_prompt: &str,
    history: Vec<LocalChatMessage>,
    max_context_chars: usize,
) -> Vec<LocalChatMessage> {
    if history.is_empty() {
        return history;
    }

    let system_cost = if system_prompt.is_empty() {
        0
    } else {
        system_prompt.chars().count() + 16
    };
    let total_history_cost: usize = history.iter().map(estimate_message_chars).sum();

    let mut kept = if history.len() <= 1 || system_cost + total_history_cost <= max_context_chars {
        history
    } else {
        let mut used = system_cost;
        let mut selected = Vec::new();
        for msg in history.into_iter().rev() {
            let cost = estimate_message_chars(&msg);
            if !selected.is_empty() && used.saturating_add(cost) > max_context_chars {
                break;
            }
            used = used.saturating_add(cost);
            selected.push(msg);
        }
        selected.reverse();
        selected
    };

    // Strict chat templates (Gemma 4 / Qwen 3.5) require history after system to start on a user turn.
    if kept.iter().any(|m| is_user_role(&m.role)) {
        while kept.len() > 1 && !is_user_role(&kept[0].role) {
            kept.remove(0);
        }
    }

    kept
}

fn estimate_message_chars(msg: &LocalChatMessage) -> usize {
    let mut chars = msg.content.chars().count() + 16;
    if let Some(ref name) = msg.name {
        chars += name.chars().count() + 8;
    }
    if let Some(ref id) = msg.tool_call_id {
        chars += id.chars().count() + 8;
    }
    chars
}

/// Fast zero-dependency prompt token estimator covering ASCII, CJK, emoji, and tool JSON.
pub fn estimate_prompt_tokens(messages: &[LocalChatMessage], tools: &[LocalToolSpec]) -> usize {
    let mut tokens = 0usize;
    for msg in messages {
        tokens += 4 + estimate_text_tokens(&msg.content);
        if let Some(ref name) = msg.name {
            tokens += estimate_text_tokens(name) + 1;
        }
    }
    for tool in tools {
        tokens += 8 + estimate_text_tokens(&tool.name);
        if let Some(ref desc) = tool.description {
            tokens += estimate_text_tokens(desc);
        }
        let schema = canonical_json_string(&tool.input_schema);
        tokens += estimate_text_tokens(&schema);
    }
    tokens
}

fn estimate_text_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let mut cjk_and_wide = 0usize;
    let mut ascii_chars = 0usize;
    for ch in text.chars() {
        if is_cjk_char(ch) || ch as u32 > 0x2000 {
            cjk_and_wide += 1;
        } else {
            ascii_chars += 1;
        }
    }
    let ascii_tokens = ascii_chars.div_ceil(4);
    (cjk_and_wide + ascii_tokens).max(1)
}

fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
    )
}

fn is_sub_1b_model(model_id: &str) -> bool {
    let lower = model_id.to_ascii_lowercase();
    for segment in lower.split(['-', '_', '/', ' ']) {
        if let Some(num_str) = segment.strip_suffix('m') {
            if let Ok(val) = num_str.parse::<f32>() {
                if val.is_finite() && val > 0.0 && val < 1000.0 {
                    return true;
                }
            }
        } else if let Some(num_str) = segment.strip_suffix('b') {
            if let Ok(val) = num_str.parse::<f32>() {
                if val.is_finite() && val > 0.0 && val < 1.0 {
                    return true;
                }
            }
        }
    }
    false
}

fn normalize_role(role: &str) -> String {
    let lower = role.trim().to_ascii_lowercase();
    match lower.as_str() {
        "user" | "assistant" | "model" | "tool" | "system" => lower,
        _ => "user".to_string(),
    }
}

fn is_user_role(role: &str) -> bool {
    role.eq_ignore_ascii_case("user")
}

fn collapse_blank_lines(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut consecutive_newlines = 0usize;
    for ch in input.chars() {
        if ch == '\n' {
            consecutive_newlines += 1;
            if consecutive_newlines <= 2 {
                out.push('\n');
            }
        } else {
            consecutive_newlines = 0;
            out.push(ch);
        }
    }
    out.trim().to_owned()
}

fn find_xml_tag_body(text: &str, tag: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    let open_prefix = format!("<{}", tag.to_ascii_lowercase());
    let close_tag = format!("</{}>", tag.to_ascii_lowercase());
    let mut search_from = 0usize;

    while search_from < text.len() {
        let rel_start = lower[search_from..].find(&open_prefix)?;
        let start = search_from + rel_start;
        let after_name = start + open_prefix.len();
        if after_name >= text.len() {
            return None;
        }
        let boundary = text.as_bytes()[after_name];
        if boundary != b'>' && !boundary.is_ascii_whitespace() {
            search_from = after_name;
            continue;
        }
        let rel_open_end = text[after_name..].find('>')?;
        let body_start = after_name + rel_open_end + 1;
        let rel_close = lower[body_start..].find(&close_tag)?;
        return Some(text[body_start..body_start + rel_close].trim().to_owned());
    }
    None
}

fn first_meaningful_line(text: &str) -> &str {
    for line in text.lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            return trimmed;
        }
    }
    ""
}

fn compact_tagged_section(tag: &str, body: &str, max_chars: usize) -> String {
    let open = format!("<{tag}>\n");
    let close = format!("\n</{tag}>");
    let overhead = open.chars().count() + close.chars().count() + 3;
    let budget = max_chars.saturating_sub(overhead);
    let compact_body = if body.chars().count() <= budget {
        body.to_owned()
    } else {
        format!("{}...", take_chars(body, budget).trim_end())
    };
    format!("{open}{compact_body}{close}")
}

fn take_chars(s: &str, max_chars: usize) -> &str {
    if max_chars == 0 {
        return "";
    }
    match s.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => &s[..byte_idx],
        None => s,
    }
}

fn take_tail_chars(s: &str, tail_chars: usize) -> &str {
    if tail_chars == 0 {
        return "";
    }
    let total = s.chars().count();
    if total <= tail_chars {
        return s;
    }
    let skip = total - tail_chars;
    match s.char_indices().nth(skip) {
        Some((byte_idx, _)) => &s[byte_idx..],
        None => "",
    }
}

fn sha256_prefix(input: &str, hex_chars: usize) -> String {
    let digest = hex::encode(Sha256::digest(input.as_bytes()));
    let capped = hex_chars.clamp(1, digest.len());
    digest[..capped].to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn msg(role: &str, content: &str) -> LocalChatMessage {
        LocalChatMessage {
            role: role.to_string(),
            content: content.to_string(),
            name: None,
            tool_call_id: None,
        }
    }

    fn tool_spec(name: &str, desc: &str, schema: serde_json::Value) -> LocalToolSpec {
        LocalToolSpec {
            name: name.to_string(),
            description: Some(desc.to_string()),
            input_schema: schema,
        }
    }

    #[test]
    fn turn1_hash_stays_byte_identical_across_turns_when_volatile_memory_drifts() {
        let make_system = |memory: &str, persona: &str| {
            format!(
                "<agent_soul version=\"2\">\n{persona}\n</agent_soul>\n\
                 <user_profile>\nPrefers concise Chinese answers.\n</user_profile>\n\
                 <relevant_long_term_memory>\n{memory}\n</relevant_long_term_memory>"
            )
        };
        let tools = vec![
            tool_spec("weather", "Get weather", json!({"type": "object", "b": 2, "a": 1})),
            tool_spec("clock", "Get clock", json!({"type": "object"})),
        ];
        // Reversed order + reordered schema keys + $schema noise must produce identical signature!
        let tools_reordered = vec![
            tool_spec("clock", "Get clock", json!({"$schema": "http://json-schema.org/draft-07/schema#", "type": "object"})),
            tool_spec("weather", "Get weather", json!({"a": 1, "b": 2, "type": "object"})),
        ];

        let turn1 = stabilize_prompt(&LocalPromptStabilizeRequest {
            messages: vec![
                msg("system", &make_system("User lives in Tokyo.", "You are Yachiyo.")),
                msg("user", "Hello!"),
            ],
            tools: tools.clone(),
            model_family: Some("gemma-4-e4b".into()),
            max_system_chars: None,
            max_context_chars: None,
            max_tools: None,
            suppress_thinking: Some(true),
        })
        .unwrap();

        let turn2 = stabilize_prompt(&LocalPromptStabilizeRequest {
            messages: vec![
                msg(
                    "system",
                    &make_system("Completely different query memory from turn 2.", "You are Yachiyo."),
                ),
                msg("user", "Hello!"),
                msg("assistant", "Hi!"),
                msg("user", "What is the weather?"),
            ],
            tools: tools_reordered,
            model_family: Some("gemma-4-e4b".into()),
            max_system_chars: None,
            max_context_chars: None,
            max_tools: None,
            suppress_thinking: Some(true),
        })
        .unwrap();

        assert_eq!(turn1.system_prompt, turn2.system_prompt);
        assert_eq!(turn1.turn1_hash, turn2.turn1_hash);
        assert_eq!(turn1.tools_signature, turn2.tools_signature);
        assert!(!turn1.system_prompt.contains("Tokyo"));
        assert!(!turn2.system_prompt.contains("Completely different"));
        assert_eq!(
            turn1.extracted_memory_context.as_deref(),
            Some("User lives in Tokyo.")
        );
        assert_eq!(
            turn2.extracted_memory_context.as_deref(),
            Some("Completely different query memory from turn 2.")
        );
        // Extracted memory moved to latest user turn only!
        assert!(turn2.messages.last().unwrap().content.contains("Completely different"));
        // Earlier Turn 1 user message in Turn 2 stayed untouched for KV-cache prefix reuse!
        assert_eq!(turn2.messages[1].content, "Hello!");

        // Editing static persona invalidates turn1_hash!
        let turn3_edited = stabilize_prompt(&LocalPromptStabilizeRequest {
            messages: vec![
                msg("system", &make_system("Mem 3", "You are Yachiyo, concise mode.")),
                msg("user", "Turn 3"),
            ],
            tools,
            model_family: Some("gemma-4-e4b".into()),
            max_system_chars: None,
            max_context_chars: None,
            max_tools: None,
            suppress_thinking: Some(true),
        })
        .unwrap();
        assert_ne!(turn3_edited.turn1_hash, turn1.turn1_hash);
    }

    #[test]
    fn pins_max_local_chat_tools_across_turns_and_swaps_on_explicit_name() {
        let tools = vec![
            tool_spec("alpha_tool", "Alpha helper", json!({})),
            tool_spec("beta_tool", "Beta helper", json!({})),
            tool_spec("gamma_tool", "Gamma helper", json!({})),
            tool_spec("delta_tool", "Delta helper", json!({})),
            tool_spec("epsilon_tool", "Epsilon helper", json!({})),
            tool_spec("zeta_tool", "Zeta helper", json!({})),
            tool_spec("calendar_sync", "Schedule appointments and reminders for meetings", json!({})),
            tool_spec("weather_report", "Forecast rain and sunshine", json!({})),
        ];

        let t1 = stabilize_prompt(&LocalPromptStabilizeRequest {
            messages: vec![msg("user", "Hello there")],
            tools: tools.clone(),
            model_family: Some("gemma-4-e4b".into()),
            max_system_chars: None,
            max_context_chars: None,
            max_tools: None,
            suppress_thinking: None,
        })
        .unwrap();
        assert_eq!(t1.pinned_tool_names.len(), MAX_LOCAL_CHAT_TOOLS);

        // Turn 2 mentions description keywords -> must NOT churn tool subset or tools_signature.
        let t2 = stabilize_prompt(&LocalPromptStabilizeRequest {
            messages: vec![
                msg("user", "Hello there"),
                msg("assistant", "Hi!"),
                msg("user", "Tell me about appointments and reminders for meetings"),
            ],
            tools: tools.clone(),
            model_family: Some("gemma-4-e4b".into()),
            max_system_chars: None,
            max_context_chars: None,
            max_tools: None,
            suppress_thinking: None,
        })
        .unwrap();
        assert_eq!(t2.pinned_tool_names, t1.pinned_tool_names);
        assert_eq!(t2.tools_signature, t1.tools_signature);

        // Turn 3 explicitly names `weather_report` -> allowed to swap it into pinned window.
        let t3 = stabilize_prompt(&LocalPromptStabilizeRequest {
            messages: vec![
                msg("user", "Hello there"),
                msg("assistant", "Hi!"),
                msg("user", "Please invoke weather_report right now"),
            ],
            tools,
            model_family: Some("gemma-4-e4b".into()),
            max_system_chars: None,
            max_context_chars: None,
            max_tools: None,
            suppress_thinking: None,
        })
        .unwrap();
        assert_eq!(t3.pinned_tool_names.len(), MAX_LOCAL_CHAT_TOOLS);
        assert!(t3.pinned_tool_names.contains(&"weather_report".to_string()));
        // Always lexicographically sorted.
        let mut sorted = t3.pinned_tool_names.clone();
        sorted.sort();
        assert_eq!(t3.pinned_tool_names, sorted);
    }

    #[test]
    fn trims_long_history_to_user_first_window_and_counts_trimmed_messages() {
        let mut messages = vec![msg("system", "You are Yachiyo.")];
        for i in 0..10 {
            messages.push(msg("user", &format!("User turn {i}: {}", "hello ".repeat(30))));
            messages.push(msg("assistant", &format!("Reply {i}: {}", "world ".repeat(30))));
        }
        messages.push(msg("user", "Final question?"));

        let res = stabilize_prompt(&LocalPromptStabilizeRequest {
            messages,
            tools: Vec::new(),
            model_family: Some("gemma-4-e4b".into()),
            max_system_chars: Some(400),
            max_context_chars: Some(900),
            max_tools: None,
            suppress_thinking: None,
        })
        .unwrap();

        assert_eq!(res.messages[0].role, "system");
        assert_eq!(res.messages[1].role, "user");
        assert_eq!(res.messages.last().unwrap().content, "Final question?");
        assert!(res.trimmed_message_count > 0);
        assert!(res.estimated_tokens > 0);
    }

    #[test]
    fn suppresses_think_tags_for_gemma4_and_qwen35_without_double_tag_bugs() {
        let template = "{% if enable_thinking %}<think>{% endif %}";

        // Plain assistant header -> appends empty think block.
        assert_eq!(
            suppress_trailing_think_prompt("<|im_start|>assistant\n", Some(template), false),
            "<|im_start|>assistant\n<think>\n\n</think>\n\n"
        );
        // Template already emitted trailing <think>\n -> closes without doubling <think>.
        assert_eq!(
            suppress_trailing_think_prompt("<|im_start|>assistant\n<think>\n", Some(template), false),
            "<|im_start|>assistant\n<think>\n</think>\n\n"
        );
        // Template emitted trailing <think> without newline -> closes cleanly.
        assert_eq!(
            suppress_trailing_think_prompt("<|im_start|>assistant\n<think>", Some(template), false),
            "<|im_start|>assistant\n<think>\n</think>\n\n"
        );
        // Template already closed think block -> untouched!
        assert_eq!(
            suppress_trailing_think_prompt("<|im_start|>assistant\n<think>\n\n</think>\n\n", Some(template), false),
            "<|im_start|>assistant\n<think>\n\n</think>\n\n"
        );
        // Prior turn had <think>...</think>, new turn is plain header -> still suppresses!
        let prior = "<|im_start|>assistant\n<think>old</think>answer<|im_end|>\n<|im_start|>assistant\n";
        assert_eq!(
            suppress_trailing_think_prompt(prior, Some(template), false),
            format!("{prior}<think>\n\n</think>\n\n")
        );
        // Thinking enabled -> untouched.
        assert_eq!(
            suppress_trailing_think_prompt("<|im_start|>assistant\n", Some(template), true),
            "<|im_start|>assistant\n"
        );

        // Model-family aware suppression for Qwen 3.5 & Gemma 4 + history stripping.
        let res = stabilize_prompt(&LocalPromptStabilizeRequest {
            messages: vec![
                msg("user", "Hi"),
                msg("assistant", "<think>secret chain of thought</think>\nHello!"),
                msg("user", "Next"),
                msg("assistant", "<think>\n"),
            ],
            tools: Vec::new(),
            model_family: Some("qwen3.5-4b".into()),
            max_system_chars: None,
            max_context_chars: None,
            max_tools: None,
            suppress_thinking: Some(true),
        })
        .unwrap();
        assert_eq!(res.messages[1].content, "Hello!");
        assert_eq!(res.messages[3].content, "<think>\n</think>\n\n");
    }

    #[test]
    fn compacts_structured_system_prompt_without_contradictory_sandbox_policy() {
        let bloated = format!(
            "model meta\n\
             <agent_soul version=\"2\">You are Yachiyo.\n{}</agent_soul>\n\
             <agent_operating_instructions>{}</agent_operating_instructions>\n\
             <sandbox_status enabled=\"false\">Sandbox is unavailable.</sandbox_status>\n\
             <local_linux_sandbox>AVAILABLE {}</local_linux_sandbox>",
            "lore ".repeat(400),
            "rule ".repeat(400),
            "cmd ".repeat(400),
        );
        let compact = compact_local_system_prompt(&bloated, MAX_LOCAL_SYSTEM_PROMPT_CHARS);
        assert!(compact.chars().count() <= MAX_LOCAL_SYSTEM_PROMPT_CHARS);
        assert!(compact.contains("<agent_soul>\nYou are Yachiyo.\n</agent_soul>"));
        assert!(compact.contains("<sandbox_status>\nSandbox is unavailable.\n</sandbox_status>"));
        assert!(!compact.contains("<local_linux_sandbox>"));
    }

    #[test]
    fn multi_turn_memory_injection_preserves_kv_cache_reuse_in_turn_2_and_beyond() {
        let make_sys = |mem: &str| {
            format!(
                "<agent_soul>You are Yachiyo.</agent_soul>\n\
                 <relevant_long_term_memory>\n{mem}\n</relevant_long_term_memory>"
            )
        };

        // Turn 1: volatile memory M1 is moved from system onto user_1.
        let t1 = stabilize_prompt(&LocalPromptStabilizeRequest {
            messages: vec![msg("system", &make_sys("User likes matcha.")), msg("user", "Hi")],
            tools: Vec::new(),
            model_family: Some("gemma-4-e4b".into()),
            max_system_chars: None,
            max_context_chars: None,
            max_tools: None,
            suppress_thinking: Some(true),
        })
        .unwrap();
        assert!(t1.messages[1].content.contains("<relevant_long_term_memory>"));

        // Simulated cached conversation turns stored by LiteRtLmRunner after Turn 1 completes.
        let cached_turns = vec![
            format!("user|{}|", t1.messages[1].content),
            "model|Hello! How can I help?|".to_string(),
        ];

        // Turn 2: original history has plain user_1 ("Hi") while volatile memory M2 attaches to user_2.
        let t2 = stabilize_prompt(&LocalPromptStabilizeRequest {
            messages: vec![
                msg("system", &make_sys("User uses Xiaomi 14 Ultra.")),
                msg("user", "Hi"),
                msg("assistant", "Hello! How can I help?"),
                msg("user", "Recommend a theme."),
            ],
            tools: Vec::new(),
            model_family: Some("gemma-4-e4b".into()),
            max_system_chars: None,
            max_context_chars: None,
            max_tools: None,
            suppress_thinking: Some(true),
        })
        .unwrap();

        let incoming_history = vec![
            format!("user|{}|", t2.messages[1].content),
            format!("model|{}|", t2.messages[2].content),
        ];

        assert!(can_reuse_conversation(
            "sess-1",
            &t1.system_prompt,
            &t1.tools_signature,
            false,
            &cached_turns,
            "sess-1",
            &t2.system_prompt,
            &t2.tools_signature,
            false,
            &incoming_history,
        ));

        // Actual user content change MUST still invalidate KV-cache!
        let edited_history = vec![
            "user|Different turn 1|".to_string(),
            "model|Hello! How can I help?|".to_string(),
        ];
        assert!(!can_reuse_conversation(
            "sess-1",
            &t1.system_prompt,
            &t1.tools_signature,
            false,
            &cached_turns,
            "sess-1",
            &t2.system_prompt,
            &t2.tools_signature,
            false,
            &edited_history,
        ));
    }
}
