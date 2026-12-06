use serde::{Deserialize, Serialize};

/// Compact binary frame discriminator for `:local_model` zero-disk IPC.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum LocalFrameKind {
    DeltaText = 1,
    DeltaReasoning = 2,
    Progress = 3,
    Metrics = 4,
    Complete = 5,
    Error = 6,
    Cancel = 7,
    Heartbeat = 8,
}

impl LocalFrameKind {
    pub fn from_u8(value: u8) -> Option<Self> {
        match value {
            1 => Some(Self::DeltaText),
            2 => Some(Self::DeltaReasoning),
            3 => Some(Self::Progress),
            4 => Some(Self::Metrics),
            5 => Some(Self::Complete),
            6 => Some(Self::Error),
            7 => Some(Self::Cancel),
            8 => Some(Self::Heartbeat),
            _ => None,
        }
    }
}

/// Decoded binary IPC frame passed between `:local_model` and the main process.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalFrame {
    pub version: u8,
    pub request_id: u32,
    pub seq: u32,
    pub kind: LocalFrameKind,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalChatMessage {
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalToolSpec {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub input_schema: serde_json::Value,
}

/// Request to stabilize system prompt, KV-cache Turn-1 hash, volatile memory blocks, and pinned tools.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPromptStabilizeRequest {
    pub messages: Vec<LocalChatMessage>,
    #[serde(default)]
    pub tools: Vec<LocalToolSpec>,
    #[serde(default)]
    pub model_family: Option<String>,
    #[serde(default)]
    pub max_system_chars: Option<usize>,
    #[serde(default)]
    pub max_context_chars: Option<usize>,
    #[serde(default)]
    pub max_tools: Option<usize>,
    #[serde(default)]
    pub suppress_thinking: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalPromptStabilizeResult {
    pub messages: Vec<LocalChatMessage>,
    pub system_prompt: String,
    pub turn1_hash: String,
    pub tools_signature: String,
    pub pinned_tool_names: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extracted_memory_context: Option<String>,
    pub trimmed_message_count: usize,
    pub estimated_tokens: usize,
}

/// Request to parse and safely repair local-model structured tool call output.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalToolRepairRequest {
    pub raw_output: String,
    #[serde(default)]
    pub allowed_tools: Vec<String>,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub max_calls: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LocalParsedEvent {
    Text {
        text: String,
    },
    ToolCall {
        #[serde(rename = "callId")]
        call_id: String,
        name: String,
        arguments: serde_json::Value,
        #[serde(default)]
        repaired: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalToolRepairResult {
    pub events: Vec<LocalParsedEvent>,
    pub repaired_count: usize,
    pub dropped_count: usize,
    pub safe_prefix_len: usize,
}

/// Callback request when the unified Agent loop invokes Android's `:local_model` runner.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalInferenceRequest {
    pub request_id: String,
    pub model_id: String,
    pub messages: Vec<LocalChatMessage>,
    #[serde(default)]
    pub tools: Vec<LocalToolSpec>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub temperature: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalInferenceResponse {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(default)]
    pub prompt_tokens: usize,
    #[serde(default)]
    pub completion_tokens: usize,
}
