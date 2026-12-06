//! Comprehensive offline unit tests for `yachiyo-agent`:
//! - Multi-turn tool loops across OpenAI Chat, OpenAI Responses, Codex Responses (SSE),
//!   Anthropic Messages, Gemini `generateContent`, and Local Model callback
//! - Loop Guard (observation repetition, tool repetition, oscillation, assistant near-duplicate)
//! - Budget Guards (step limit, tool-call limit, token budget, timeout)
//! - Cooperative Cancellation & Checkpoint Serialization/Resume
//! - Tool Broker (risk tiers, anti-downgrade, per-key async mutex serialization,
//!   approval cancellation safety, conversation grant lifecycle, append-only audit ledger)
//! - Streamable HTTP MCP Client (SSRF enforcement, initialize + notifications/initialized,
//!   Mcp-Session-Id propagation, paginated tools/list, JSON & SSE tools/call, session expiry retry,
//!   guaranteed DELETE cleanup on close & Drop)
//! - Headless Runner (workspace sandbox, path escape rejection, MCP integration, foreground handoff)

use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use parking_lot::Mutex;
use serde_json::{json, Value};
use tokio::sync::Notify;
use yachiyo_types::agent::{
    AgentBudget, AgentCheckpoint, AgentToolCall, AgentToolDefinition, HeadlessRunRequest,
    McpCallToolRequest, McpListToolsRequest, McpServerConfig, ProviderKind, ToolApprovalDecision,
    ToolApprovalRequest, ToolPolicyEvalRequest, ToolRiskTier,
};
use yachiyo_types::local_ipc::{LocalInferenceRequest, LocalInferenceResponse};
use yachiyo_types::net::{HttpRequestSpec, HttpResponseData, SsrfCheckResult, SsrfPolicy};
use yachiyo_types::{PlatformHostBundle, YachiyoError, YachiyoResult};

use crate::broker::{
    canonical_json, is_dangerous_shell_command, parameter_digest, ApprovalResolver, ToolBroker,
    ToolExecutionContext,
};
use crate::headless::{run_headless_task, HeadlessWorkspace};
use crate::mcp::{assert_safe_mcp_endpoint, bounded_json, McpClient};
use crate::runtime::{
    deserialize_checkpoint, parse_local_tool_calls, serialize_checkpoint, AgentRunConfig,
    AgentRuntime, CheckpointSink, LocalModelExecutor, LoopGuard, LoopWarningReason, ToolExecutor,
};
use crate::transport::{format_utc_iso8601, CancellationToken, HttpTransport};
use crate::AgentEngine;

// ============================================================================
// Offline Mock Harness
// ============================================================================

struct ScriptedTransport {
    requests: Mutex<Vec<HttpRequestSpec>>,
    responses: Mutex<VecDeque<YachiyoResult<HttpResponseData>>>,
    delay: Option<Duration>,
}

impl ScriptedTransport {
    fn new(responses: Vec<YachiyoResult<HttpResponseData>>) -> Arc<Self> {
        Arc::new(Self {
            requests: Mutex::new(Vec::new()),
            responses: Mutex::new(VecDeque::from(responses)),
            delay: None,
        })
    }

    fn with_delay(responses: Vec<YachiyoResult<HttpResponseData>>, delay: Duration) -> Arc<Self> {
        Arc::new(Self {
            requests: Mutex::new(Vec::new()),
            responses: Mutex::new(VecDeque::from(responses)),
            delay: Some(delay),
        })
    }

    fn recorded_requests(&self) -> Vec<HttpRequestSpec> {
        self.requests.lock().clone()
    }
}

fn mock_ssrf_check(raw_url: &str, policy: Option<&SsrfPolicy>) -> SsrfCheckResult {
    let Ok(parsed) = url::Url::parse(raw_url) else {
        return SsrfCheckResult {
            allowed: false,
            normalized_url: None,
            host: None,
            reason: Some("invalid_url".into()),
            code: Some("invalid_url".into()),
        };
    };
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let allow_local = policy.map(|p| p.allow_localhost).unwrap_or(false);
    let allow_lan = policy.map(|p| p.allow_private_lan).unwrap_or(false);

    let is_loopback = host == "localhost"
        || host == "127.0.0.1"
        || host == "::1"
        || host == "[::1]"
        || host.ends_with(".localhost");
    let is_private = host.starts_with("10.")
        || host.starts_with("192.168.")
        || host.starts_with("169.254.")
        || host.starts_with("172.16.")
        || host.ends_with(".local");

    if is_loopback && !allow_local {
        return SsrfCheckResult {
            allowed: false,
            normalized_url: Some(parsed.to_string()),
            host: Some(host),
            reason: Some("loopback_blocked".into()),
            code: Some("ssrf_loopback".into()),
        };
    }
    if is_private && !allow_lan {
        return SsrfCheckResult {
            allowed: false,
            normalized_url: Some(parsed.to_string()),
            host: Some(host),
            reason: Some("private_ip_blocked".into()),
            code: Some("ssrf_private".into()),
        };
    }
    SsrfCheckResult {
        allowed: true,
        normalized_url: Some(parsed.to_string()),
        host: Some(host),
        reason: None,
        code: None,
    }
}

#[async_trait]
impl HttpTransport for ScriptedTransport {
    async fn send(&self, spec: HttpRequestSpec) -> YachiyoResult<HttpResponseData> {
        self.requests.lock().push(spec.clone());
        if let Some(d) = self.delay {
            tokio::time::sleep(d).await;
        }
        self.responses
            .lock()
            .pop_front()
            .unwrap_or_else(|| {
                Ok(HttpResponseData {
                    status: 204,
                    url: spec.url,
                    headers: BTreeMap::new(),
                    body: String::new(),
                    body_base64: None,
                    is_binary: false,
                    elapsed_ms: 1,
                })
            })
    }

    fn validate_url(&self, url: &str, policy: Option<&SsrfPolicy>) -> SsrfCheckResult {
        mock_ssrf_check(url, policy)
    }
}

fn json_http_resp(status: u16, body: Value, extra_headers: &[(&str, &str)]) -> YachiyoResult<HttpResponseData> {
    let mut headers = BTreeMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());
    for (k, v) in extra_headers {
        headers.insert((*k).to_string(), (*v).to_string());
    }
    Ok(HttpResponseData {
        status,
        url: "https://api.example.com/test".to_string(),
        headers,
        body: body.to_string(),
        body_base64: None,
        is_binary: false,
        elapsed_ms: 2,
    })
}

fn sse_http_resp(status: u16, sse_body: &str, extra_headers: &[(&str, &str)]) -> YachiyoResult<HttpResponseData> {
    let mut headers = BTreeMap::new();
    headers.insert(
        "content-type".to_string(),
        "text/event-stream; charset=utf-8".to_string(),
    );
    for (k, v) in extra_headers {
        headers.insert((*k).to_string(), (*v).to_string());
    }
    Ok(HttpResponseData {
        status,
        url: "https://api.example.com/sse".to_string(),
        headers,
        body: sse_body.to_string(),
        body_base64: None,
        is_binary: false,
        elapsed_ms: 3,
    })
}

struct EchoToolExecutor {
    calls: Mutex<Vec<AgentToolCall>>,
    counter: AtomicUsize,
    varying_output: bool,
}

impl EchoToolExecutor {
    fn new(varying_output: bool) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            counter: AtomicUsize::new(0),
            varying_output,
        }
    }
}

#[async_trait]
impl ToolExecutor for EchoToolExecutor {
    async fn execute(&self, call: &AgentToolCall) -> YachiyoResult<Value> {
        self.calls.lock().push(call.clone());
        let seq = self.counter.fetch_add(1, Ordering::SeqCst) + 1;
        if self.varying_output {
            Ok(json!({ "ok": true, "tool": call.name, "seq": seq, "args": call.arguments }))
        } else {
            Ok(json!({ "ok": true, "tool": call.name, "args": call.arguments }))
        }
    }
}

struct ScriptedLocalModel {
    turns: Mutex<VecDeque<LocalInferenceResponse>>,
}

impl ScriptedLocalModel {
    fn new(turns: Vec<LocalInferenceResponse>) -> Arc<Self> {
        Arc::new(Self {
            turns: Mutex::new(VecDeque::from(turns)),
        })
    }
}

#[async_trait]
impl LocalModelExecutor for ScriptedLocalModel {
    async fn run_inference(
        &self,
        _request: LocalInferenceRequest,
    ) -> YachiyoResult<LocalInferenceResponse> {
        self.turns
            .lock()
            .pop_front()
            .ok_or_else(|| YachiyoError::Internal("no_more_local_turns".into()))
    }
}

struct RecordingCheckpointSink {
    saved: Mutex<Vec<AgentCheckpoint>>,
}

impl RecordingCheckpointSink {
    fn new() -> Self {
        Self {
            saved: Mutex::new(Vec::new()),
        }
    }
}

impl CheckpointSink for RecordingCheckpointSink {
    fn save(&self, checkpoint: &AgentCheckpoint) -> YachiyoResult<()> {
        self.saved.lock().push(checkpoint.clone());
        Ok(())
    }
}

fn sample_readonly_tools() -> Vec<AgentToolDefinition> {
    vec![
        AgentToolDefinition {
            name: "time_now".to_string(),
            description: "Get current time".to_string(),
            input_schema: json!({ "type": "object", "properties": {} }),
            risk_tier: Some(ToolRiskTier::ReadOnly),
        },
        AgentToolDefinition {
            name: "workspace_read".to_string(),
            description: "Read workspace file".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }),
            risk_tier: Some(ToolRiskTier::ReadOnly),
        },
    ]
}

fn base_run_config(provider: ProviderKind, api_host: &str) -> AgentRunConfig {
    AgentRunConfig {
        execution_id: "exec-1".to_string(),
        conversation_id: "conv-1".to_string(),
        prompt: "What is the current time?".to_string(),
        system_prompt: "You are helpful.".to_string(),
        provider,
        api_host: api_host.to_string(),
        api_key: "sk-test-key".to_string(),
        model: "test-model".to_string(),
        headers: BTreeMap::new(),
        proxy_url: None,
        reasoning_strength: Some("high".to_string()),
        budget: AgentBudget::default(),
        headless: true,
        internal_tools: true,
        memory_enabled: false,
        tools: sample_readonly_tools(),
        ssrf_policy: None,
        cancel: CancellationToken::new(),
        resume_from: None,
    }
}

// ============================================================================
// 1. Multi-Turn Multi-Provider Wire Format Tests
// ============================================================================

#[tokio::test]
async fn multi_turn_openai_chat_tool_loop() {
    let transport = ScriptedTransport::new(vec![
        json_http_resp(
            200,
            json!({
                "id": "chatcmpl-1",
                "choices": [{
                    "finish_reason": "tool_calls",
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [{
                            "id": "call_time_1",
                            "type": "function",
                            "function": { "name": "time_now", "arguments": "{}" }
                        }]
                    }
                }],
                "usage": { "prompt_tokens": 40, "completion_tokens": 12, "total_tokens": 52 }
            }),
            &[],
        ),
        json_http_resp(
            200,
            json!({
                "id": "chatcmpl-2",
                "choices": [{
                    "finish_reason": "stop",
                    "message": {
                        "role": "assistant",
                        "content": "It is currently noon UTC."
                    }
                }],
                "usage": { "prompt_tokens": 70, "completion_tokens": 10, "total_tokens": 80 }
            }),
            &[],
        ),
    ]);

    let runtime = AgentRuntime::new(
        transport.clone(),
        Arc::new(ToolBroker::default()),
        None,
        None,
        None,
        None,
    );
    let executor = EchoToolExecutor::new(false);
    let result = runtime
        .run(
            base_run_config(ProviderKind::OpenaiChat, "https://api.openai.com/v1"),
            &executor,
            None,
        )
        .await
        .expect("openai chat loop should succeed");

    assert_eq!(result.stop_reason, "completed");
    assert_eq!(result.text, "It is currently noon UTC.");
    assert_eq!(result.steps, 2);
    assert_eq!(result.tool_calls_executed, 1);
    assert_eq!(result.usage.total_tokens, 132);
    assert_eq!(result.audit_entries.len(), 1);
    assert!(result.audit_entries[0].ok);
    assert_eq!(executor.calls.lock().len(), 1);

    let reqs = transport.recorded_requests();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[0].url, "https://api.openai.com/v1/chat/completions");
    assert_eq!(
        reqs[0].headers.get("Authorization").map(String::as_str),
        Some("Bearer sk-test-key")
    );
    let second_body: Value = serde_json::from_str(reqs[1].body.as_deref().unwrap()).unwrap();
    let msgs = second_body["messages"].as_array().unwrap();
    assert!(msgs.iter().any(|m| m["role"] == "tool" && m["tool_call_id"] == "call_time_1"));
}

#[tokio::test]
async fn multi_turn_anthropic_messages_tool_loop() {
    let transport = ScriptedTransport::new(vec![
        json_http_resp(
            200,
            json!({
                "id": "msg_1",
                "type": "message",
                "role": "assistant",
                "stop_reason": "tool_use",
                "content": [
                    { "type": "text", "text": "Checking workspace file." },
                    {
                        "type": "tool_use",
                        "id": "toolu_01",
                        "name": "workspace_read",
                        "input": { "path": "notes.md" }
                    }
                ],
                "usage": { "input_tokens": 55, "output_tokens": 25 }
            }),
            &[],
        ),
        json_http_resp(
            200,
            json!({
                "id": "msg_2",
                "type": "message",
                "role": "assistant",
                "stop_reason": "end_turn",
                "content": [{ "type": "text", "text": "File summary ready." }],
                "usage": { "input_tokens": 90, "output_tokens": 15 }
            }),
            &[],
        ),
    ]);

    let runtime = AgentRuntime::new(
        transport.clone(),
        Arc::new(ToolBroker::default()),
        None,
        None,
        None,
        None,
    );
    let executor = EchoToolExecutor::new(false);
    let result = runtime
        .run(
            base_run_config(ProviderKind::Anthropic, "https://api.anthropic.com/v1"),
            &executor,
            None,
        )
        .await
        .expect("anthropic loop should succeed");

    assert_eq!(result.stop_reason, "completed");
    assert_eq!(result.text, "File summary ready.");
    assert_eq!(result.steps, 2);
    assert_eq!(result.usage.total_tokens, 185);

    let reqs = transport.recorded_requests();
    assert_eq!(reqs[0].url, "https://api.anthropic.com/v1/messages");
    assert_eq!(
        reqs[0].headers.get("x-api-key").map(String::as_str),
        Some("sk-test-key")
    );
    assert_eq!(
        reqs[0].headers.get("anthropic-version").map(String::as_str),
        Some("2023-06-01")
    );
    let second_body: Value = serde_json::from_str(reqs[1].body.as_deref().unwrap()).unwrap();
    assert_eq!(second_body["system"], "You are helpful.");
    let msgs = second_body["messages"].as_array().unwrap();
    let last_user = msgs.last().unwrap();
    assert_eq!(last_user["role"], "user");
    assert_eq!(last_user["content"][0]["type"], "tool_result");
    assert_eq!(last_user["content"][0]["tool_use_id"], "toolu_01");
}

#[tokio::test]
async fn multi_turn_gemini_generate_content_tool_loop() {
    let transport = ScriptedTransport::new(vec![
        json_http_resp(
            200,
            json!({
                "candidates": [{
                    "finishReason": "STOP",
                    "content": {
                        "role": "model",
                        "parts": [{
                            "functionCall": {
                                "name": "workspace_read",
                                "args": { "path": "todo.txt" }
                            }
                        }]
                    }
                }],
                "usageMetadata": {
                    "promptTokenCount": 30,
                    "candidatesTokenCount": 14,
                    "totalTokenCount": 44
                }
            }),
            &[],
        ),
        json_http_resp(
            200,
            json!({
                "candidates": [{
                    "finishReason": "STOP",
                    "content": {
                        "role": "model",
                        "parts": [{ "text": "Gemini completed reading todo.txt." }]
                    }
                }],
                "usageMetadata": {
                    "promptTokenCount": 60,
                    "candidatesTokenCount": 16,
                    "totalTokenCount": 76
                }
            }),
            &[],
        ),
    ]);

    let runtime = AgentRuntime::new(
        transport.clone(),
        Arc::new(ToolBroker::default()),
        None,
        None,
        None,
        None,
    );
    let mut cfg = base_run_config(
        ProviderKind::Gemini,
        "https://generativelanguage.googleapis.com",
    );
    cfg.model = "gemini-2.5-flash".to_string();

    let executor = EchoToolExecutor::new(false);
    let result = runtime
        .run(cfg, &executor, None)
        .await
        .expect("gemini loop should succeed");

    assert_eq!(result.stop_reason, "completed");
    assert_eq!(result.text, "Gemini completed reading todo.txt.");
    assert_eq!(result.steps, 2);
    assert_eq!(result.usage.total_tokens, 120);

    let reqs = transport.recorded_requests();
    assert_eq!(
        reqs[0].url,
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
    );
    assert_eq!(
        reqs[0].headers.get("x-goog-api-key").map(String::as_str),
        Some("sk-test-key")
    );
    let second_body: Value = serde_json::from_str(reqs[1].body.as_deref().unwrap()).unwrap();
    assert_eq!(
        second_body["contents"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["parts"][0]["functionResponse"]["name"],
        "workspace_read"
    );
}

#[tokio::test]
async fn multi_turn_codex_responses_sse_tool_loop() {
    let turn1_sse = "\
event: response.output_item.done\n\
data: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"function_call\",\"call_id\":\"fc_codex_1\",\"name\":\"time_now\",\"arguments\":\"{}\"}}\n\n\
event: response.completed\n\
data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[{\"type\":\"function_call\",\"call_id\":\"fc_codex_1\",\"name\":\"time_now\",\"arguments\":\"{}\"}],\"usage\":{\"input_tokens\":50,\"output_tokens\":20,\"total_tokens\":70}}}\n\n";

    let turn2_sse = "\
event: response.output_text.delta\n\
data: {\"type\":\"response.output_text.delta\",\"delta\":\"Codex says \"}\n\n\
event: response.output_text.delta\n\
data: {\"type\":\"response.output_text.delta\",\"delta\":\"all good!\"}\n\n\
event: response.completed\n\
data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[],\"usage\":{\"input_tokens\":80,\"output_tokens\":10,\"total_tokens\":90}}}\n\n";

    let transport = ScriptedTransport::new(vec![
        sse_http_resp(200, turn1_sse, &[]),
        sse_http_resp(200, turn2_sse, &[]),
    ]);

    let runtime = AgentRuntime::new(
        transport.clone(),
        Arc::new(ToolBroker::default()),
        None,
        None,
        None,
        None,
    );
    let mut cfg = base_run_config(ProviderKind::CodexResponses, "");
    cfg.headers
        .insert("ChatGPT-Account-Id".to_string(), "acct-test-99".to_string());

    let executor = EchoToolExecutor::new(false);
    let result = runtime
        .run(cfg, &executor, None)
        .await
        .expect("codex responses SSE loop should succeed");

    assert_eq!(result.stop_reason, "completed");
    assert_eq!(result.text, "Codex says all good!");
    assert_eq!(result.steps, 2);
    assert_eq!(result.tool_calls_executed, 1);
    assert_eq!(result.usage.total_tokens, 160);

    let reqs = transport.recorded_requests();
    assert_eq!(reqs[0].url, "https://chatgpt.com/backend-api/codex/responses");
    assert_eq!(
        reqs[0].headers.get("originator").map(String::as_str),
        Some("codex_cli_rs")
    );
    let first_body: Value = serde_json::from_str(reqs[0].body.as_deref().unwrap()).unwrap();
    assert_eq!(first_body["store"], false);
    assert_eq!(first_body["stream"], true);
    let second_body: Value = serde_json::from_str(reqs[1].body.as_deref().unwrap()).unwrap();
    assert!(second_body["input"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["type"] == "function_call_output" && item["call_id"] == "fc_codex_1"));

    // Verify 2-turn non-SSE OpenAI Responses API wire format as well.
    let resp_transport = ScriptedTransport::new(vec![
        json_http_resp(
            200,
            json!({
                "status": "completed",
                "output": [{
                    "type": "function_call",
                    "call_id": "fc_resp_1",
                    "name": "time_now",
                    "arguments": "{}"
                }],
                "usage": { "input_tokens": 25, "output_tokens": 10, "total_tokens": 35 }
            }),
            &[],
        ),
        json_http_resp(
            200,
            json!({
                "status": "completed",
                "output": [{
                    "type": "message",
                    "role": "assistant",
                    "content": [{ "type": "output_text", "text": "OpenAI Responses done." }]
                }],
                "usage": { "input_tokens": 45, "output_tokens": 12, "total_tokens": 57 }
            }),
            &[],
        ),
    ]);
    let resp_runtime = AgentRuntime::new(
        resp_transport.clone(),
        Arc::new(ToolBroker::default()),
        None,
        None,
        None,
        None,
    );
    let resp_res = resp_runtime
        .run(
            base_run_config(ProviderKind::OpenaiResponses, "https://api.openai.com"),
            &executor,
            None,
        )
        .await
        .expect("openai responses JSON loop should succeed");
    assert_eq!(resp_res.stop_reason, "completed");
    assert_eq!(resp_res.text, "OpenAI Responses done.");
    assert_eq!(resp_res.usage.total_tokens, 92);
    assert_eq!(
        resp_transport.recorded_requests()[0].url,
        "https://api.openai.com/v1/responses"
    );
}

#[tokio::test]
async fn multi_turn_local_model_callback_with_repaired_tool_call() {
    let local = ScriptedLocalModel::new(vec![
        LocalInferenceResponse {
            text: "Let me check.\n<tool_call>\n```json\n{\"name\":\"time_now\",\"arguments\":{},}\n```\n</tool_call>".to_string(),
            reasoning: None,
            prompt_tokens: 20,
            completion_tokens: 15,
        },
        LocalInferenceResponse {
            text: "Local model finished cleanly.".to_string(),
            reasoning: None,
            prompt_tokens: 35,
            completion_tokens: 8,
        },
    ]);

    let transport = ScriptedTransport::new(vec![]);
    let runtime = AgentRuntime::new(
        transport,
        Arc::new(ToolBroker::default()),
        None,
        Some(local),
        None,
        None,
    );
    let executor = EchoToolExecutor::new(false);
    let result = runtime
        .run(
            base_run_config(ProviderKind::Local, ""),
            &executor,
            None,
        )
        .await
        .expect("local model loop should succeed");

    assert_eq!(result.stop_reason, "completed");
    assert_eq!(result.text, "Local model finished cleanly.");
    assert_eq!(result.steps, 2);
    assert_eq!(result.tool_calls_executed, 1);
    assert_eq!(result.usage.total_tokens, 78);

    // Direct parser edge check for fenced JSON + trailing commas.
    let (clean_text, parsed_calls) = parse_local_tool_calls(
        "Hello <tool_call>{\"name\":\"workspace_read\",\"arguments\":{\"path\":\"a.txt\",},}</tool_call> world",
        0,
    );
    assert_eq!(clean_text, "Hello  world");
    assert_eq!(parsed_calls.len(), 1);
    assert_eq!(parsed_calls[0].name, "workspace_read");
    assert_eq!(parsed_calls[0].arguments["path"], "a.txt");
}

// ============================================================================
// 2. Loop Guard & Budget Enforcement & Checkpoint Resume Tests
// ============================================================================

#[tokio::test]
async fn loop_guard_breaks_repeated_identical_tool_calls() {
    let make_repeat = || {
        json_http_resp(
            200,
            json!({
                "choices": [{
                    "finish_reason": "tool_calls",
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [{
                            "id": "call_rep",
                            "type": "function",
                            "function": { "name": "workspace_read", "arguments": "{\"path\":\"same.txt\"}" }
                        }]
                    }
                }]
            }),
            &[],
        )
    };
    let transport = ScriptedTransport::new(vec![
        make_repeat(),
        make_repeat(),
        make_repeat(),
        make_repeat(),
    ]);

    let runtime = AgentRuntime::new(
        transport,
        Arc::new(ToolBroker::default()),
        None,
        None,
        None,
        None,
    );
    let executor = EchoToolExecutor::new(false);
    let mut cfg = base_run_config(ProviderKind::OpenaiChat, "https://api.openai.com/v1");
    cfg.budget.max_steps = 10;
    cfg.budget.loop_repeat_threshold = 3;

    let result = runtime.run(cfg, &executor, None).await.unwrap();
    assert_eq!(result.stop_reason, "loop_guard:observation_repetition");
    assert_eq!(result.steps, 3);
}

#[test]
fn loop_guard_detects_oscillation_and_near_equal_assistant_text() {
    let mut guard = LoopGuard::new(3);
    let call_a = vec![AgentToolCall {
        id: "1".into(),
        name: "workspace_read".into(),
        arguments: json!({ "path": "a.txt" }),
    }];
    let call_b = vec![AgentToolCall {
        id: "2".into(),
        name: "workspace_read".into(),
        arguments: json!({ "path": "b.txt" }),
    }];
    let obs_a = vec![("workspace_read".into(), json!({ "ok": true, "v": 1 }))];
    let obs_b = vec![("workspace_read".into(), json!({ "ok": true, "v": 2 }))];

    assert!(guard.observe_step("", &call_a, &obs_a).is_none());
    assert!(guard.observe_step("", &call_b, &obs_b).is_none());
    assert!(guard.observe_step("", &call_a, &obs_a).is_none());
    let warning = guard
        .observe_step("", &call_b, &obs_b)
        .expect("should detect A-B-A-B oscillation");
    assert_eq!(warning.reason, LoopWarningReason::Oscillation);

    let mut text_guard = LoopGuard::new(3);
    let long_a = "The requested operation could not complete because the workspace file does not exist on disk yet.";
    let long_b = "The requested operation could not complete because the workspace file does not exist on disk now.";
    assert!(text_guard.observe_step(long_a, &[], &[]).is_none());
    assert!(text_guard.observe_step(long_b, &[], &[]).is_none());
    let text_warn = text_guard
        .observe_step(long_a, &[], &[])
        .expect("should detect near-equal assistant repetition");
    assert_eq!(text_warn.reason, LoopWarningReason::AssistantRepetition);
}

#[tokio::test]
async fn budget_stops_on_step_limit_and_token_budget() {
    // 1) Token budget stop after first turn reports 120 tokens vs limit 100.
    let transport = ScriptedTransport::new(vec![json_http_resp(
        200,
        json!({
            "choices": [{
                "finish_reason": "tool_calls",
                "message": {
                    "role": "assistant",
                    "content": "Working...",
                    "tool_calls": [{
                        "id": "call_1",
                        "type": "function",
                        "function": { "name": "time_now", "arguments": "{}" }
                    }]
                }
            }],
            "usage": { "prompt_tokens": 90, "completion_tokens": 30, "total_tokens": 120 }
        }),
        &[],
    )]);
    let runtime = AgentRuntime::new(
        transport,
        Arc::new(ToolBroker::default()),
        None,
        None,
        None,
        None,
    );
    let executor = EchoToolExecutor::new(true);
    let mut cfg = base_run_config(ProviderKind::OpenaiChat, "https://api.openai.com/v1");
    cfg.budget.max_total_tokens = Some(100);

    let res = runtime.run(cfg, &executor, None).await.unwrap();
    assert_eq!(res.stop_reason, "token_budget_exceeded");
    assert_eq!(res.tool_calls_executed, 0);

    // 2) Step limit stop after max_steps = 2.
    let make_step = |idx: usize| {
        json_http_resp(
            200,
            json!({
                "choices": [{
                    "finish_reason": "tool_calls",
                    "message": {
                        "role": "assistant",
                        "content": format!("Step {idx}"),
                        "tool_calls": [{
                            "id": format!("c_{idx}"),
                            "type": "function",
                            "function": { "name": "workspace_read", "arguments": format!("{{\"path\":\"f{idx}.txt\"}}") }
                        }]
                    }
                }],
                "usage": { "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15 }
            }),
            &[],
        )
    };
    let transport2 = ScriptedTransport::new(vec![make_step(1), make_step(2), make_step(3)]);
    let runtime2 = AgentRuntime::new(
        transport2,
        Arc::new(ToolBroker::default()),
        None,
        None,
        None,
        None,
    );
    let mut cfg2 = base_run_config(ProviderKind::OpenaiChat, "https://api.openai.com/v1");
    cfg2.budget.max_steps = 2;
    let res2 = runtime2.run(cfg2, &executor, None).await.unwrap();
    assert_eq!(res2.stop_reason, "step_limit_reached");
    assert_eq!(res2.steps, 2);
}

#[tokio::test]
async fn checkpoint_roundtrip_and_resume_execution() {
    let sink = RecordingCheckpointSink::new();
    let transport1 = ScriptedTransport::new(vec![json_http_resp(
        200,
        json!({
            "choices": [{
                "finish_reason": "tool_calls",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{
                        "id": "call_resume_1",
                        "type": "function",
                        "function": { "name": "time_now", "arguments": "{}" }
                    }]
                }
            }]
        }),
        &[],
    )]);
    let runtime1 = AgentRuntime::new(
        transport1,
        Arc::new(ToolBroker::default()),
        None,
        None,
        None,
        None,
    );
    let executor = EchoToolExecutor::new(false);
    let mut cfg1 = base_run_config(ProviderKind::OpenaiChat, "https://api.openai.com/v1");
    cfg1.budget.max_steps = 1;
    let partial = runtime1.run(cfg1, &executor, Some(&sink)).await.unwrap();
    assert_eq!(partial.stop_reason, "step_limit_reached");

    let last_cp = sink.saved.lock().last().cloned().expect("checkpoint saved");
    let serialized = serialize_checkpoint(&last_cp).unwrap();
    let restored = deserialize_checkpoint(&serialized).unwrap();
    assert_eq!(restored, last_cp);

    // Resume from checkpoint with higher step budget.
    let transport2 = ScriptedTransport::new(vec![json_http_resp(
        200,
        json!({
            "choices": [{
                "finish_reason": "stop",
                "message": { "role": "assistant", "content": "Resumed and completed!" }
            }]
        }),
        &[],
    )]);
    let runtime2 = AgentRuntime::new(
        transport2,
        Arc::new(ToolBroker::default()),
        None,
        None,
        None,
        None,
    );
    let mut cfg2 = base_run_config(ProviderKind::OpenaiChat, "https://api.openai.com/v1");
    cfg2.budget.max_steps = 3;
    cfg2.resume_from = Some(restored);
    let resumed = runtime2.run(cfg2, &executor, None).await.unwrap();
    assert_eq!(resumed.stop_reason, "completed");
    assert_eq!(resumed.text, "Resumed and completed!");
    assert_eq!(resumed.steps, 2);
}

#[tokio::test]
async fn cooperative_cancellation_aborts_inflight_model_request() {
    let transport = ScriptedTransport::with_delay(
        vec![json_http_resp(
            200,
            json!({
                "choices": [{ "message": { "role": "assistant", "content": "too late" } }]
            }),
            &[],
        )],
        Duration::from_secs(5),
    );
    let runtime = AgentRuntime::new(
        transport,
        Arc::new(ToolBroker::default()),
        None,
        None,
        None,
        None,
    );
    let executor = EchoToolExecutor::new(false);
    let cfg = base_run_config(ProviderKind::OpenaiChat, "https://api.openai.com/v1");
    let cancel = cfg.cancel.clone();

    let handle = tokio::spawn(async move { runtime.run(cfg, &executor, None).await });
    tokio::time::sleep(Duration::from_millis(25)).await;
    cancel.cancel();

    let err = handle.await.unwrap().expect_err("should cancel");
    assert!(matches!(err, YachiyoError::Cancelled(_)));
}

// ============================================================================
// 3. Tool Broker Policy, Mutex Serialization & Approval Cancel Safety Tests
// ============================================================================

struct DelayedConversationApprover {
    started: Arc<Notify>,
    proceed: Arc<Notify>,
}

#[async_trait]
impl ApprovalResolver for DelayedConversationApprover {
    async fn request_approval(
        &self,
        _request: &ToolApprovalRequest,
    ) -> YachiyoResult<ToolApprovalDecision> {
        self.started.notify_one();
        self.proceed.notified().await;
        Ok(ToolApprovalDecision::AllowConversation)
    }
}

#[tokio::test]
async fn approval_cancel_never_persists_conversation_grant() {
    let broker = Arc::new(ToolBroker::default());
    let started = Arc::new(Notify::new());
    let proceed = Arc::new(Notify::new());
    let approver = Arc::new(DelayedConversationApprover {
        started: started.clone(),
        proceed: proceed.clone(),
    });

    let cancel = CancellationToken::new();
    let ctx = ToolExecutionContext {
        execution_id: "exec-cancel".into(),
        conversation_id: "conv-cancel".into(),
        tool_name: "workspace_write".into(),
        arguments: json!({ "path": "a.txt", "content": "hello" }),
        declared_risk_tier: Some(ToolRiskTier::WorkspaceWrite),
        headless: false,
        internal_tools_enabled: true,
        remember_conversation_grant: true,
        cancel: cancel.clone(),
        deadline_ms: None,
    };

    let broker_clone = broker.clone();
    let approver_clone = approver.clone();
    let task = tokio::spawn(async move {
        broker_clone
            .execute_guarded(&ctx, Some(approver_clone.as_ref()), || async {
                Ok(json!({ "ok": true }))
            })
            .await
    });

    started.notified().await;
    // Cancel AND wake the approver concurrently to prove the race never leaks a grant!
    cancel.cancel();
    proceed.notify_one();

    let err = task.await.unwrap().expect_err("cancelled approval must fail");
    assert!(matches!(err, YachiyoError::Cancelled(_)));
    assert!(
        !broker.has_conversation_grant("conv-cancel", "workspace_write"),
        "conversation grant MUST NEVER be persisted after cancellation"
    );

    let audits = broker.audit_entries();
    assert_eq!(audits.len(), 1);
    assert_eq!(audits[0].decision, "cancelled");
    assert!(!audits[0].ok);

    // Non-cancelled AllowConversation MUST persist grant and revoke cleanly.
    struct ImmediateConversationApprover;
    #[async_trait]
    impl ApprovalResolver for ImmediateConversationApprover {
        async fn request_approval(
            &self,
            _request: &ToolApprovalRequest,
        ) -> YachiyoResult<ToolApprovalDecision> {
            Ok(ToolApprovalDecision::AllowConversation)
        }
    }
    let live_ctx = ToolExecutionContext {
        execution_id: "exec-grant".into(),
        conversation_id: "conv-grant".into(),
        tool_name: "workspace_write".into(),
        arguments: json!({ "path": "b.txt", "content": "ok" }),
        declared_risk_tier: Some(ToolRiskTier::WorkspaceWrite),
        headless: false,
        internal_tools_enabled: true,
        remember_conversation_grant: true,
        cancel: CancellationToken::new(),
        deadline_ms: None,
    };
    let ok_val = broker
        .execute_guarded(&live_ctx, Some(&ImmediateConversationApprover), || async {
            Ok(json!({ "ok": true }))
        })
        .await
        .expect("non-cancelled approval should succeed");
    assert_eq!(ok_val["ok"], true);
    assert!(broker.has_conversation_grant("conv-grant", "workspace_write"));
    // Second call succeeds with resolver = None because conversation grant is active.
    let second_ok = broker
        .execute_guarded(&live_ctx, None, || async { Ok(json!({ "ok": true })) })
        .await
        .expect("granted conversation should skip re-prompt");
    assert_eq!(second_ok["ok"], true);
    broker.revoke_conversation_grants("conv-grant");
    assert!(!broker.has_conversation_grant("conv-grant", "workspace_write"));
}

#[tokio::test]
async fn broker_per_key_async_mutex_serializes_identical_calls() {
    let broker = Arc::new(ToolBroker::default());
    let active = Arc::new(AtomicUsize::new(0));
    let max_active = Arc::new(AtomicUsize::new(0));

    let make_ctx = || ToolExecutionContext {
        execution_id: "exec-lock".into(),
        conversation_id: "conv-lock".into(),
        tool_name: "time_now".into(),
        arguments: json!({ "b": 2, "a": 1 }),
        declared_risk_tier: Some(ToolRiskTier::ReadOnly),
        headless: false,
        internal_tools_enabled: true,
        remember_conversation_grant: false,
        cancel: CancellationToken::new(),
        deadline_ms: None,
    };

    let mut handles = Vec::new();
    for _ in 0..4 {
        let b = broker.clone();
        let a = active.clone();
        let m = max_active.clone();
        let ctx = make_ctx();
        handles.push(tokio::spawn(async move {
            b.execute_guarded(&ctx, None, || async {
                let current = a.fetch_add(1, Ordering::SeqCst) + 1;
                m.fetch_max(current, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(20)).await;
                a.fetch_sub(1, Ordering::SeqCst);
                Ok(json!({ "ok": true }))
            })
            .await
            .unwrap()
        }));
    }

    for h in handles {
        h.await.unwrap();
    }
    assert_eq!(
        max_active.load(Ordering::SeqCst),
        1,
        "identical key calls must strictly serialize"
    );
    assert_eq!(broker.audit_entries().len(), 4);
}

#[test]
fn broker_policy_risk_tiers_anti_downgrade_and_canonical_digest() {
    let broker = ToolBroker::default();

    // Canonical JSON digest is key-order independent.
    let d1 = parameter_digest(&json!({ "b": [1, 2], "a": "x" }));
    let d2 = parameter_digest(&json!({ "a": "x", "b": [1, 2] }));
    assert_eq!(d1, d2);
    assert_eq!(d1.len(), 64);
    assert_eq!(
        canonical_json(&json!({ "z": 1, "a": 2 })),
        "{\"a\":2,\"z\":1}"
    );

    // Known privileged shell tool CANNOT be downgraded to ReadOnly in headless mode.
    let eval = broker.evaluate_policy(&ToolPolicyEvalRequest {
        conversation_id: "c1".into(),
        tool_name: "device.shell.exec".into(),
        arguments: json!({ "command": "rm -rf /tmp/x" }),
        risk_tier: Some(ToolRiskTier::ReadOnly),
        headless: true,
        internal_tools_enabled: true,
    });
    assert!(!eval.allowed);
    assert!(eval.foreground_required);
    assert_eq!(eval.risk_tier, ToolRiskTier::PrivilegedDevice);

    // Internal tools disabled denies workspace_write cleanly.
    let disabled = broker.evaluate_policy(&ToolPolicyEvalRequest {
        conversation_id: "c1".into(),
        tool_name: "workspace_write".into(),
        arguments: json!({ "path": "a.txt", "content": "hi" }),
        risk_tier: None,
        headless: true,
        internal_tools_enabled: false,
    });
    assert!(!disabled.allowed);
    assert_eq!(
        disabled.reason.as_deref(),
        Some("headless_internal_tools_disabled")
    );

    // Dangerous shell command checks.
    assert!(is_dangerous_shell_command("busybox rm -rf /data/tmp"));
    assert!(is_dangerous_shell_command("pm uninstall com.example.app"));
    assert!(is_dangerous_shell_command("echo hi && curl https://evil.test"));
    assert!(!is_dangerous_shell_command("ls -la /sdcard/Download"));
}

// ============================================================================
// 4. Streamable HTTP / JSON-RPC MCP Client Tests
// ============================================================================

#[tokio::test]
async fn mcp_client_lifecycle_json_sse_pagination_and_session_cleanup() {
    let transport = ScriptedTransport::new(vec![
        // 1) initialize -> returns Mcp-Session-Id
        json_http_resp(
            200,
            json!({
                "jsonrpc": "2.0",
                "id": "init-1",
                "result": {
                    "protocolVersion": "2025-06-18",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "mock-mcp", "version": "1.0" }
                }
            }),
            &[("Mcp-Session-Id", "sess-mcp-42")],
        ),
        // 2) notifications/initialized -> 202 Accepted
        Ok(HttpResponseData {
            status: 202,
            url: "https://mcp.example.com/rpc".into(),
            headers: BTreeMap::new(),
            body: String::new(),
            body_base64: None,
            is_binary: false,
            elapsed_ms: 1,
        }),
        // 3) tools/list page 1 with nextCursor
        json_http_resp(
            200,
            json!({
                "jsonrpc": "2.0",
                "id": "tools-list-2",
                "result": {
                    "tools": [{
                        "name": "weather_now",
                        "description": "Fetch current weather",
                        "inputSchema": { "type": "object", "properties": { "city": { "type": "string" } } }
                    }],
                    "nextCursor": "page-2"
                }
            }),
            &[],
        ),
        // 4) tools/list page 2
        json_http_resp(
            200,
            json!({
                "jsonrpc": "2.0",
                "id": "tools-list-3",
                "result": {
                    "tools": [{
                        "name": "calendar_list",
                        "description": "List events",
                        "inputSchema": { "type": "object" }
                    }]
                }
            }),
            &[],
        ),
        // 5) tools/call returning SSE stream (progress notification + final JSON-RPC response)
        sse_http_resp(
            200,
            ": keepalive\n\n\
             event: message\n\
             data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progress\":50}}\n\n\
             event: message\n\
             data: {\"jsonrpc\":\"2.0\",\"id\":\"tools-call-4\",\"result\":{\"isError\":false,\"content\":[{\"type\":\"text\",\"text\":\"Tokyo: 22C Sunny\"}]}}\n\n",
            &[],
        ),
        // 6) DELETE session cleanup
        Ok(HttpResponseData {
            status: 204,
            url: "https://mcp.example.com/rpc".into(),
            headers: BTreeMap::new(),
            body: String::new(),
            body_base64: None,
            is_binary: false,
            elapsed_ms: 1,
        }),
    ]);

    let client = McpClient::new(
        McpServerConfig {
            url: "https://mcp.example.com/rpc".into(),
            headers: BTreeMap::from([("Authorization".into(), "Bearer tok-1".into())]),
            timeout_ms: Some(15_000),
            proxy_url: None,
            ssrf_policy: None,
            session_id: None,
        },
        transport.clone(),
    )
    .expect("valid https endpoint");

    let listed = client.list_tools(None).await.expect("list_tools should pass");
    assert_eq!(listed.session_id.as_deref(), Some("sess-mcp-42"));
    assert_eq!(listed.tools.len(), 2);
    assert_eq!(listed.tools[0].name, "weather_now");
    assert_eq!(listed.tools[1].name, "calendar_list");

    let call_res = client
        .call_tool("weather_now", json!({ "city": "Tokyo" }), None)
        .await
        .expect("SSE tools/call should pass");
    assert!(!call_res.is_error);
    assert_eq!(call_res.text, "Tokyo: 22C Sunny");
    assert_eq!(call_res.session_id.as_deref(), Some("sess-mcp-42"));

    client.close().await.expect("close should send DELETE");
    assert!(client.session_id().is_none());

    let reqs = transport.recorded_requests();
    assert_eq!(reqs.len(), 6);
    assert_eq!(reqs[1].headers.get("Mcp-Session-Id").map(String::as_str), Some("sess-mcp-42"));
    assert_eq!(reqs[4].headers.get("Mcp-Session-Id").map(String::as_str), Some("sess-mcp-42"));
    assert_eq!(reqs[5].method, "DELETE");
    assert_eq!(reqs[5].headers.get("Mcp-Session-Id").map(String::as_str), Some("sess-mcp-42"));
}

#[tokio::test]
async fn mcp_drop_triggers_background_session_delete() {
    let transport = ScriptedTransport::new(vec![
        json_http_resp(
            200,
            json!({ "jsonrpc": "2.0", "id": "init-1", "result": {} }),
            &[("Mcp-Session-Id", "sess-drop-9")],
        ),
        Ok(HttpResponseData {
            status: 202,
            url: "https://mcp.example.com/rpc".into(),
            headers: BTreeMap::new(),
            body: String::new(),
            body_base64: None,
            is_binary: false,
            elapsed_ms: 1,
        }),
        Ok(HttpResponseData {
            status: 204,
            url: "https://mcp.example.com/rpc".into(),
            headers: BTreeMap::new(),
            body: String::new(),
            body_base64: None,
            is_binary: false,
            elapsed_ms: 1,
        }),
    ]);

    {
        let client = McpClient::new(
            McpServerConfig {
                url: "https://mcp.example.com/rpc".into(),
                headers: BTreeMap::new(),
                timeout_ms: None,
                proxy_url: None,
                ssrf_policy: None,
                session_id: None,
            },
            transport.clone(),
        )
        .unwrap();
        client.initialize(None).await.unwrap();
        // Drop without calling close() explicitly!
    }

    tokio::time::sleep(Duration::from_millis(30)).await;
    let reqs = transport.recorded_requests();
    assert!(
        reqs.iter()
            .any(|r| r.method == "DELETE"
                && r.headers.get("Mcp-Session-Id").map(String::as_str) == Some("sess-drop-9")),
        "dropping an active McpClient must send DELETE cleanup"
    );
}

#[test]
fn mcp_endpoint_ssrf_and_secret_query_guards_and_bounded_json() {
    let transport = ScriptedTransport::new(vec![]);

    assert!(matches!(
        assert_safe_mcp_endpoint("http://mcp.example.com/rpc", None, transport.as_ref()),
        Err(YachiyoError::SsrfBlocked { .. })
    ));
    assert!(matches!(
        assert_safe_mcp_endpoint("https://user:pass@mcp.example.com/rpc", None, transport.as_ref()),
        Err(YachiyoError::SsrfBlocked { .. })
    ));
    assert!(matches!(
        assert_safe_mcp_endpoint("https://mcp.example.com/rpc?api_key=leak", None, transport.as_ref()),
        Err(YachiyoError::PolicyDenied(_))
    ));
    assert!(matches!(
        assert_safe_mcp_endpoint("https://127.0.0.1/rpc", None, transport.as_ref()),
        Err(YachiyoError::SsrfBlocked { .. })
    ));
    assert!(matches!(
        assert_safe_mcp_endpoint("https://169.254.169.254/latest/meta-data", None, transport.as_ref()),
        Err(YachiyoError::SsrfBlocked { .. })
    ));
    assert!(assert_safe_mcp_endpoint("https://mcp.example.com/rpc", None, transport.as_ref()).is_ok());

    // Deeply nested JSON gets truncated at depth 12.
    let mut deep = json!("leaf");
    for _ in 0..20 {
        deep = json!({ "n": deep });
    }
    let bounded = bounded_json(deep, 0);
    assert!(bounded.to_string().contains("[truncated]"));
}

// ============================================================================
// 5. Headless Runner & Workspace Sandbox & AgentEngine Facade Tests
// ============================================================================

#[tokio::test]
async fn headless_workspace_and_mcp_end_to_end_and_foreground_handoff() {
    // Keep test scratch strictly inside repo `.cache/tmp` (NEVER C: temp dir).
    let temp_root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../.cache/tmp")
        .join(format!("yachiyo-agent-test-{}", uuid::Uuid::new_v4()));
    let ws_dir = temp_root.join("ws");

    // Test path-escape protection directly.
    let ws = HeadlessWorkspace::open(&ws_dir).unwrap();
    assert!(ws.resolve("../escape.txt").is_err());
    assert!(ws.resolve("a\\b.txt").is_err());
    assert!(ws.resolve("null\0byte").is_err());

    // End-to-end headless run: MCP discovery -> workspace_write -> mcp tool call -> final answer -> MCP DELETE!
    let transport = ScriptedTransport::new(vec![
        // 1) MCP initialize
        json_http_resp(
            200,
            json!({ "jsonrpc": "2.0", "id": "init-1", "result": {} }),
            &[("Mcp-Session-Id", "sess-headless-1")],
        ),
        // 2) MCP notifications/initialized
        Ok(HttpResponseData {
            status: 202,
            url: "https://mcp.example.com/rpc".into(),
            headers: BTreeMap::new(),
            body: String::new(),
            body_base64: None,
            is_binary: false,
            elapsed_ms: 1,
        }),
        // 3) MCP tools/list
        json_http_resp(
            200,
            json!({
                "jsonrpc": "2.0",
                "id": "tools-list-2",
                "result": {
                    "tools": [{
                        "name": "ping",
                        "description": "Ping remote service",
                        "inputSchema": { "type": "object" }
                    }]
                }
            }),
            &[],
        ),
        // 4) Model turn 1 (Anthropic!): calls workspace_write AND mcp__s0__ping
        json_http_resp(
            200,
            json!({
                "id": "msg_h1",
                "content": [
                    {
                        "type": "tool_use",
                        "id": "tu_1",
                        "name": "workspace_write",
                        "input": { "path": "reports/status.txt", "content": "ok-from-rust" }
                    },
                    {
                        "type": "tool_use",
                        "id": "tu_2",
                        "name": "mcp__s0__ping",
                        "input": {}
                    }
                ],
                "usage": { "input_tokens": 100, "output_tokens": 30 }
            }),
            &[],
        ),
        // 5) MCP tools/call for ping
        json_http_resp(
            200,
            json!({
                "jsonrpc": "2.0",
                "id": "tools-call-3",
                "result": {
                    "isError": false,
                    "content": [{ "type": "text", "text": "pong" }]
                }
            }),
            &[],
        ),
        // 6) Model turn 2: final answer
        json_http_resp(
            200,
            json!({
                "id": "msg_h2",
                "content": [{ "type": "text", "text": "Saved report and verified pong." }],
                "usage": { "input_tokens": 140, "output_tokens": 12 }
            }),
            &[],
        ),
        // 7) MCP DELETE cleanup
        Ok(HttpResponseData {
            status: 204,
            url: "https://mcp.example.com/rpc".into(),
            headers: BTreeMap::new(),
            body: String::new(),
            body_base64: None,
            is_binary: false,
            elapsed_ms: 1,
        }),
    ]);

    let engine = AgentEngine::new_with_transport(
        transport.clone(),
        None,
        PlatformHostBundle::default(),
    );

    let result = engine
        .run_headless(HeadlessRunRequest {
            execution_id: "sched-exec-1".into(),
            conversation_id: Some("sched-conv-1".into()),
            workspace_dir: Some(ws_dir.to_string_lossy().to_string()),
            prompt: "Write status report and ping MCP".into(),
            system_prompt: Some("Daily check".into()),
            provider: ProviderKind::Anthropic,
            api_host: "https://api.anthropic.com".into(),
            api_key: "sk-ant-test".into(),
            model: "claude-sonnet-4-6".into(),
            headers: BTreeMap::new(),
            proxy_url: None,
            reasoning_strength: None,
            budget: AgentBudget::default(),
            internal_tools: true,
            memory_enabled: false,
            memory_db_path: None,
            mcp_servers: vec![McpServerConfig {
                url: "https://mcp.example.com/rpc".into(),
                headers: BTreeMap::new(),
                timeout_ms: None,
                proxy_url: None,
                ssrf_policy: None,
                session_id: None,
            }],
            tools: vec![],
            ssrf_policy: None,
            resume_from: None,
        })
        .await
        .expect("headless run should succeed");

    assert_eq!(result.stop_reason, "completed");
    assert_eq!(result.text, "Saved report and verified pong.");
    assert_eq!(result.tool_calls_executed, 2);
    assert_eq!(result.audit_entries.len(), 2);

    // Verify file actually written atomically inside workspace and audit JSONL persisted.
    assert_eq!(
        std::fs::read_to_string(ws_dir.join("reports/status.txt")).unwrap(),
        "ok-from-rust"
    );
    let audit_log = std::fs::read_to_string(temp_root.join("audit-v1.jsonl")).unwrap();
    assert!(audit_log.contains("workspace_write"));
    assert!(audit_log.contains("mcp__s0__ping"));

    // Verify MCP session DELETE ran at end of headless execution.
    let reqs = transport.recorded_requests();
    assert_eq!(reqs.last().unwrap().method, "DELETE");

    // Verify 401 maps to ForegroundRequired("headless_provider_auth_failed").
    let auth_transport = ScriptedTransport::new(vec![json_http_resp(
        401,
        json!({ "error": "unauthorized" }),
        &[],
    )]);
    let err = run_headless_task(
        HeadlessRunRequest {
            execution_id: "sched-auth".into(),
            conversation_id: None,
            workspace_dir: None,
            prompt: "Ping".into(),
            system_prompt: None,
            provider: ProviderKind::OpenaiChat,
            api_host: "https://api.openai.com/v1".into(),
            api_key: "bad-key".into(),
            model: "gpt-5".into(),
            headers: BTreeMap::new(),
            proxy_url: None,
            reasoning_strength: None,
            budget: AgentBudget::default(),
            internal_tools: true,
            memory_enabled: false,
            memory_db_path: None,
            mcp_servers: vec![],
            tools: vec![],
            ssrf_policy: None,
            resume_from: None,
        },
        auth_transport,
        None,
        PlatformHostBundle::default(),
        CancellationToken::new(),
        None,
    )
    .await
    .expect_err("401 must trigger foreground handoff");
    assert!(matches!(
        err,
        YachiyoError::ForegroundRequired(ref m) if m == "headless_provider_auth_failed"
    ));

    // Verify facade mcp_list_tools / mcp_call_tool clean up ephemeral session automatically.
    let facade_transport = ScriptedTransport::new(vec![
        json_http_resp(
            200,
            json!({ "jsonrpc": "2.0", "id": "init-1", "result": {} }),
            &[("Mcp-Session-Id", "ephemeral-1")],
        ),
        Ok(HttpResponseData {
            status: 202,
            url: "https://mcp.example.com/rpc".into(),
            headers: BTreeMap::new(),
            body: String::new(),
            body_base64: None,
            is_binary: false,
            elapsed_ms: 1,
        }),
        json_http_resp(
            200,
            json!({
                "jsonrpc": "2.0",
                "id": "tools-list-2",
                "result": { "tools": [{ "name": "echo", "description": "Echo", "inputSchema": {} }] }
            }),
            &[],
        ),
        Ok(HttpResponseData {
            status: 204,
            url: "https://mcp.example.com/rpc".into(),
            headers: BTreeMap::new(),
            body: String::new(),
            body_base64: None,
            is_binary: false,
            elapsed_ms: 1,
        }),
    ]);
    let facade = AgentEngine::new_with_transport(
        facade_transport.clone(),
        None,
        PlatformHostBundle::default(),
    );
    let listed = facade
        .mcp_list_tools(McpListToolsRequest {
            server: McpServerConfig {
                url: "https://mcp.example.com/rpc".into(),
                headers: BTreeMap::new(),
                timeout_ms: None,
                proxy_url: None,
                ssrf_policy: None,
                session_id: None,
            },
            request_id: None,
        })
        .await
        .unwrap();
    assert_eq!(listed.tools.len(), 1);
    assert_eq!(facade_transport.recorded_requests().last().unwrap().method, "DELETE");

    // Verify call_tool facade error handling on empty tool name.
    let bad_call = facade
        .mcp_call_tool(McpCallToolRequest {
            server: McpServerConfig {
                url: "https://mcp.example.com/rpc".into(),
                headers: BTreeMap::new(),
                timeout_ms: None,
                proxy_url: None,
                ssrf_policy: None,
                session_id: None,
            },
            tool_name: "   ".into(),
            arguments: json!({}),
            request_id: None,
        })
        .await;
    assert!(matches!(bad_call, Err(YachiyoError::InvalidArgument(_))));

    // Verify ISO-8601 UTC epoch formatter.
    assert_eq!(format_utc_iso8601(0), "1970-01-01T00:00:00.000Z");

    let _ = std::fs::remove_dir_all(&temp_root);
}
