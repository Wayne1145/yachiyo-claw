//! Unified Multi-Provider Bounded ReAct Agent Runtime.
//!
//! Single provider-agnostic loop supporting:
//! - OpenAI Chat Completions (`ProviderKind::OpenaiChat`)
//! - OpenAI Responses API (`ProviderKind::OpenaiResponses`)
//! - OpenAI/ChatGPT Codex Responses API (`ProviderKind::CodexResponses`)
//! - Anthropic Messages API (`ProviderKind::Anthropic`)
//! - Google Gemini `generateContent` API (`ProviderKind::Gemini`)
//! - Android `:local_model` Callback (`ProviderKind::Local`)
//!
//! Includes Loop Guard, Step/Tool/Token/Timeout Budget Enforcement, Cooperative Cancellation,
//! Checkpoint Serialization/Resume, Tool Broker Integration, and Optional Long-Term Memory Injection.

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use yachiyo_storage::StorageEngine;
use yachiyo_types::agent::{
    AgentBudget, AgentCheckpoint, AgentMessage, AgentToolCall, AgentToolDefinition, AgentUsage,
    HeadlessRunResult, ProviderKind, ToolRiskTier,
};
use yachiyo_types::host::{LocalInferenceHost, StreamEventSink, StreamSinkEvent};
use yachiyo_types::local_ipc::{
    LocalChatMessage, LocalInferenceRequest, LocalInferenceResponse, LocalToolSpec,
};
use yachiyo_types::net::{CodexNormalizeRequest, HttpRequestSpec, HttpResponseData, SsrfPolicy};
use yachiyo_types::storage::{MemorySearchQuery, TokenEstimateRequest};
use yachiyo_types::{YachiyoError, YachiyoResult};

use crate::broker::{
    canonical_json, ApprovalResolver, ToolBroker, ToolExecutionContext,
};
use crate::transport::{
    clamp_utf8, get_header_ignore_ascii_case, now_ms, parse_sse_events, sanitize_error_text,
    CancellationToken, HttpTransport,
};

pub const MAX_MODEL_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_TOOL_RESULT_BYTES: usize = 256 * 1024;
const DEFAULT_CODEX_RESPONSES_URL: &str = "https://chatgpt.com/backend-api/codex/responses";
const LOOP_HISTORY_LIMIT: usize = 8;

/// Reason reported by `LoopGuard` when the agent stalls or oscillates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoopWarningReason {
    AssistantRepetition,
    ToolRepetition,
    ObservationRepetition,
    Oscillation,
}

impl LoopWarningReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::AssistantRepetition => "assistant_repetition",
            Self::ToolRepetition => "tool_repetition",
            Self::ObservationRepetition => "observation_repetition",
            Self::Oscillation => "oscillation",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoopWarning {
    pub reason: LoopWarningReason,
    pub detail: String,
}

#[derive(Debug, Clone)]
struct CompletedStep {
    text: String,
    tool_calls: Vec<String>,
    observations: Vec<String>,
    fingerprint: String,
}

/// Faithful Rust port of `AgentLoopGuard` (`src/renderer/mobile/agent-loop-guard.ts`).
/// Detects identical tool calls, identical observations, repeated/near-equal assistant text,
/// and 2-step A-B-A-B oscillation.
pub struct LoopGuard {
    repeat_threshold: usize,
    history: Vec<CompletedStep>,
    ignored_warnings: usize,
    strategy_instruction: Option<String>,
}

impl LoopGuard {
    pub fn new(repeat_threshold: u32) -> Self {
        Self {
            repeat_threshold: (repeat_threshold as usize).max(2),
            history: Vec::with_capacity(LOOP_HISTORY_LIMIT + 1),
            ignored_warnings: 0,
            strategy_instruction: None,
        }
    }

    pub fn observe_step(
        &mut self,
        assistant_text: &str,
        tool_calls: &[AgentToolCall],
        observations: &[(String, Value)],
    ) -> Option<LoopWarning> {
        let text = normalize_whitespace(assistant_text);
        let mut call_sigs: Vec<String> = tool_calls
            .iter()
            .filter(|c| !c.name.trim().is_empty())
            .map(|c| {
                format!(
                    "{}:{}",
                    normalize_whitespace(&c.name),
                    canonical_json(&c.arguments)
                )
            })
            .collect();
        call_sigs.sort();

        let mut obs_sigs: Vec<String> = observations
            .iter()
            .map(|(name, output)| {
                format!(
                    "{}:{}",
                    normalize_whitespace(name),
                    canonical_json(output)
                )
            })
            .collect();
        obs_sigs.sort();

        let fp = canonical_json(&json!({
            "text": text,
            "toolCalls": call_sigs,
            "observations": obs_sigs,
        }));

        self.history.push(CompletedStep {
            text,
            tool_calls: call_sigs,
            observations: obs_sigs,
            fingerprint: fp,
        });
        if self.history.len() > LOOP_HISTORY_LIMIT {
            self.history.remove(0);
        }

        let warning = self.detect();
        if warning.is_some() && self.ignored_warnings > 0 {
            self.ignored_warnings -= 1;
            return None;
        }
        warning
    }

    pub fn continue_once(&mut self) {
        self.ignored_warnings = 1;
    }

    pub fn change_strategy(&mut self) {
        if let Some(last) = self.history.pop() {
            self.history.clear();
            self.history.push(last);
        }
        self.ignored_warnings = 0;
        self.strategy_instruction = Some(
            "Loop guard: the previous approach repeated without measurable progress. Choose a materially different strategy, tool, or parameters."
                .to_string(),
        );
    }

    pub fn take_strategy_instruction(&mut self) -> Option<String> {
        self.strategy_instruction.take()
    }

    fn detect(&self) -> Option<LoopWarning> {
        let k = self.repeat_threshold;
        if self.history.len() >= k {
            let recent = &self.history[self.history.len() - k..];
            let call_keys: Vec<String> = recent.iter().map(|s| s.tool_calls.join("|")).collect();
            let obs_keys: Vec<String> = recent.iter().map(|s| s.observations.join("|")).collect();

            if repeated_all_eq(&call_keys) && repeated_all_eq(&obs_keys) {
                return Some(LoopWarning {
                    reason: LoopWarningReason::ObservationRepetition,
                    detail: format!(
                        "The same tool call returned the same observation {k} times without progress."
                    ),
                });
            }
            if repeated_all_eq(&call_keys) {
                return Some(LoopWarning {
                    reason: LoopWarningReason::ToolRepetition,
                    detail: format!(
                        "The Agent requested the same tool with identical arguments {k} times."
                    ),
                });
            }
            let texts: Vec<&str> = recent.iter().map(|s| s.text.as_str()).collect();
            if !texts[0].is_empty() && texts[1..].iter().all(|t| near_equal(texts[0], t)) {
                return Some(LoopWarning {
                    reason: LoopWarningReason::AssistantRepetition,
                    detail: format!(
                        "The Agent produced the same or nearly identical text {k} times."
                    ),
                });
            }
        }

        if self.history.len() >= 4 {
            let n = self.history.len();
            let a1 = &self.history[n - 4].fingerprint;
            let b1 = &self.history[n - 3].fingerprint;
            let a2 = &self.history[n - 2].fingerprint;
            let b2 = &self.history[n - 1].fingerprint;
            if a1 == a2 && b1 == b2 && a1 != b1 {
                return Some(LoopWarning {
                    reason: LoopWarningReason::Oscillation,
                    detail:
                        "The Agent is alternating between two completed steps without making progress."
                            .to_string(),
                });
            }
        }

        None
    }
}

fn normalize_whitespace(value: &str) -> String {
    value
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn repeated_all_eq(values: &[String]) -> bool {
    let Some(first) = values.first() else {
        return false;
    };
    !first.is_empty() && values[1..].iter().all(|v| v == first)
}

fn char_bigrams(value: &str) -> HashSet<(char, char)> {
    let chars: Vec<char> = value.chars().collect();
    let mut set = HashSet::new();
    for pair in chars.windows(2) {
        set.insert((pair[0], pair[1]));
    }
    set
}

fn near_equal(left: &str, right: &str) -> bool {
    if left.is_empty() || right.is_empty() {
        return false;
    }
    if left == right {
        return true;
    }
    if left.chars().count().min(right.chars().count()) < 40 {
        return false;
    }
    let left_pairs = char_bigrams(left);
    let right_pairs = char_bigrams(right);
    let intersection = left_pairs.intersection(&right_pairs).count();
    let union = left_pairs.len() + right_pairs.len() - intersection;
    union > 0 && (intersection as f64 / union as f64) >= 0.92
}

/// Enforces step, tool-call, token, and wall-clock timeout budgets.
pub struct BudgetGuard {
    budget: AgentBudget,
    started_at: Instant,
    deadline_epoch_ms: i64,
    steps_completed: u32,
    tool_calls_executed: u32,
    usage: AgentUsage,
}

impl BudgetGuard {
    pub fn new(budget: AgentBudget) -> Self {
        let timeout_ms = budget.timeout_ms.max(1);
        Self {
            budget,
            started_at: Instant::now(),
            deadline_epoch_ms: now_ms().saturating_add(timeout_ms as i64),
            steps_completed: 0,
            tool_calls_executed: 0,
            usage: AgentUsage::default(),
        }
    }

    pub fn restore_counters(&mut self, steps_completed: u32, tool_calls_executed: u32) {
        self.steps_completed = steps_completed;
        self.tool_calls_executed = tool_calls_executed;
    }

    pub fn deadline_epoch_ms(&self) -> i64 {
        self.deadline_epoch_ms
    }

    pub fn remaining_ms(&self) -> u64 {
        let elapsed = self.started_at.elapsed().as_millis() as u64;
        self.budget.timeout_ms.saturating_sub(elapsed)
    }

    pub fn check_deadline(&self) -> YachiyoResult<()> {
        if self.started_at.elapsed() >= Duration::from_millis(self.budget.timeout_ms.max(1)) {
            return Err(YachiyoError::Timeout("agent_timeout_exceeded".into()));
        }
        Ok(())
    }

    pub fn can_start_step(&self) -> bool {
        self.steps_completed < self.budget.max_steps
    }

    pub fn mark_step_completed(&mut self) {
        self.steps_completed = self.steps_completed.saturating_add(1);
    }

    pub fn can_execute_tool_call(&self) -> bool {
        self.tool_calls_executed < self.budget.max_tool_calls
    }

    pub fn mark_tool_call_executed(&mut self) {
        self.tool_calls_executed = self.tool_calls_executed.saturating_add(1);
    }

    pub fn record_usage(&mut self, delta: &AgentUsage) {
        self.usage.input_tokens = self.usage.input_tokens.saturating_add(delta.input_tokens);
        self.usage.output_tokens = self.usage.output_tokens.saturating_add(delta.output_tokens);
        let added_total = if delta.total_tokens > 0 {
            delta.total_tokens
        } else {
            delta.input_tokens.saturating_add(delta.output_tokens)
        };
        self.usage.total_tokens = self.usage.total_tokens.saturating_add(added_total);
    }

    pub fn is_token_budget_exceeded(&self) -> bool {
        self.budget
            .max_total_tokens
            .map(|limit| self.usage.total_tokens >= limit)
            .unwrap_or(false)
    }

    pub fn steps_completed(&self) -> u32 {
        self.steps_completed
    }

    pub fn tool_calls_executed(&self) -> u32 {
        self.tool_calls_executed
    }

    pub fn usage(&self) -> AgentUsage {
        self.usage.clone()
    }
}

/// Normalized provider-agnostic response from a single LLM turn.
#[derive(Debug, Clone, PartialEq)]
pub struct ModelTurnResponse {
    pub text: String,
    pub tool_calls: Vec<AgentToolCall>,
    pub usage: AgentUsage,
    pub finish_reason: Option<String>,
}

/// Async executor trait for local-model callback turns (`ProviderKind::Local`).
#[async_trait]
pub trait LocalModelExecutor: Send + Sync {
    async fn run_inference(
        &self,
        request: LocalInferenceRequest,
    ) -> YachiyoResult<LocalInferenceResponse>;
}

/// Production adapter wrapping `yachiyo_types::host::LocalInferenceHost` on Tokio's blocking pool.
pub struct HostLocalModelExecutor {
    host: Arc<dyn LocalInferenceHost>,
}

impl HostLocalModelExecutor {
    pub fn new(host: Arc<dyn LocalInferenceHost>) -> Self {
        Self { host }
    }
}

#[async_trait]
impl LocalModelExecutor for HostLocalModelExecutor {
    async fn run_inference(
        &self,
        request: LocalInferenceRequest,
    ) -> YachiyoResult<LocalInferenceResponse> {
        let host = self.host.clone();
        tokio::task::spawn_blocking(move || host.run_inference(&request))
            .await
            .map_err(|e| YachiyoError::Internal(format!("local_inference_join_failed: {e}")))?
    }
}

/// Async tool dispatcher invoked by `AgentRuntime` AFTER `ToolBroker` policy + approval pass.
#[async_trait]
pub trait ToolExecutor: Send + Sync {
    async fn execute(&self, call: &AgentToolCall) -> YachiyoResult<Value>;
}

/// Observer sink receiving every `AgentCheckpoint` persisted during the loop.
pub trait CheckpointSink: Send + Sync {
    fn save(&self, checkpoint: &AgentCheckpoint) -> YachiyoResult<()>;
}

/// Serialize an `AgentCheckpoint` to compact JSON for durable persistence (Room / SQLite / JSON).
pub fn serialize_checkpoint(checkpoint: &AgentCheckpoint) -> YachiyoResult<String> {
    serde_json::to_string(checkpoint)
        .map_err(|e| YachiyoError::Internal(format!("checkpoint_serialize_failed: {e}")))
}

/// Deserialize an `AgentCheckpoint` from JSON for resume / recovery.
pub fn deserialize_checkpoint(raw: &str) -> YachiyoResult<AgentCheckpoint> {
    serde_json::from_str(raw)
        .map_err(|e| YachiyoError::InvalidArgument(format!("checkpoint_deserialize_failed: {e}")))
}

/// Full configuration for a single bounded multi-provider ReAct agent run.
pub struct AgentRunConfig {
    pub execution_id: String,
    pub conversation_id: String,
    pub prompt: String,
    pub system_prompt: String,
    pub provider: ProviderKind,
    pub api_host: String,
    pub api_key: String,
    pub model: String,
    pub headers: BTreeMap<String, String>,
    pub proxy_url: Option<String>,
    pub reasoning_strength: Option<String>,
    pub budget: AgentBudget,
    pub headless: bool,
    pub internal_tools: bool,
    pub memory_enabled: bool,
    pub tools: Vec<AgentToolDefinition>,
    pub ssrf_policy: Option<SsrfPolicy>,
    pub cancel: CancellationToken,
    pub resume_from: Option<AgentCheckpoint>,
}

/// Unified Multi-Provider Bounded ReAct Agent Runtime.
pub struct AgentRuntime {
    transport: Arc<dyn HttpTransport>,
    broker: Arc<ToolBroker>,
    storage: Option<Arc<StorageEngine>>,
    local_model: Option<Arc<dyn LocalModelExecutor>>,
    approval_resolver: Option<Arc<dyn ApprovalResolver>>,
    stream_sink: Option<Arc<dyn StreamEventSink>>,
}

impl AgentRuntime {
    pub fn new(
        transport: Arc<dyn HttpTransport>,
        broker: Arc<ToolBroker>,
        storage: Option<Arc<StorageEngine>>,
        local_model: Option<Arc<dyn LocalModelExecutor>>,
        approval_resolver: Option<Arc<dyn ApprovalResolver>>,
        stream_sink: Option<Arc<dyn StreamEventSink>>,
    ) -> Self {
        Self {
            transport,
            broker,
            storage,
            local_model,
            approval_resolver,
            stream_sink,
        }
    }

    pub fn broker(&self) -> &Arc<ToolBroker> {
        &self.broker
    }

    /// Execute the bounded multi-provider ReAct loop to completion, budget stop, loop guard break,
    /// cancellation, or foreground handoff.
    pub async fn run(
        &self,
        config: AgentRunConfig,
        tool_executor: &dyn ToolExecutor,
        checkpoint_sink: Option<&dyn CheckpointSink>,
    ) -> YachiyoResult<HeadlessRunResult> {
        let mut budget = BudgetGuard::new(config.budget.clone());
        let mut loop_guard = LoopGuard::new(config.budget.loop_repeat_threshold);
        let mut checkpoints: Vec<AgentCheckpoint> = Vec::new();
        let mut stream_seq: u64 = 0;

        let tool_risk_map: BTreeMap<String, Option<ToolRiskTier>> = config
            .tools
            .iter()
            .map(|t| (t.name.clone(), t.risk_tier))
            .collect();

        // Build or resume conversation transcript.
        let mut messages: Vec<AgentMessage> = if let Some(ref prev) = config.resume_from {
            budget.restore_counters(prev.steps_completed, prev.tool_calls_executed);
            prev.messages.clone()
        } else {
            let mut initial = Vec::new();
            if !config.system_prompt.trim().is_empty() {
                initial.push(AgentMessage {
                    role: "system".to_string(),
                    content: config.system_prompt.clone(),
                    name: None,
                    tool_call_id: None,
                    tool_calls: Vec::new(),
                });
            }

            let user_content = self.build_user_prompt_with_memory(&config);
            initial.push(AgentMessage {
                role: "user".to_string(),
                content: user_content,
                name: None,
                tool_call_id: None,
                tool_calls: Vec::new(),
            });
            initial
        };

        self.save_checkpoint(
            &config.execution_id,
            budget.steps_completed(),
            "preparing",
            &messages,
            &budget,
            None,
            &mut checkpoints,
            checkpoint_sink,
            &mut stream_seq,
        )?;

        let mut last_assistant_text = String::new();

        loop {
            if config.cancel.is_cancelled() {
                return Err(YachiyoError::Cancelled("agent_cancelled".into()));
            }
            budget.check_deadline()?;

            if !budget.can_start_step() {
                let stop_reason = "step_limit_reached".to_string();
                self.save_checkpoint(
                    &config.execution_id,
                    budget.steps_completed(),
                    "stopped:step_limit_reached",
                    &messages,
                    &budget,
                    non_empty(&last_assistant_text),
                    &mut checkpoints,
                    checkpoint_sink,
                    &mut stream_seq,
                )?;
                return Ok(HeadlessRunResult {
                    text: last_assistant_text,
                    steps: budget.steps_completed(),
                    tool_calls_executed: budget.tool_calls_executed(),
                    messages,
                    checkpoints,
                    audit_entries: self.broker.audit_entries(),
                    stop_reason,
                    usage: budget.usage(),
                });
            }

            if budget.is_token_budget_exceeded() {
                let stop_reason = "token_budget_exceeded".to_string();
                self.save_checkpoint(
                    &config.execution_id,
                    budget.steps_completed(),
                    "stopped:token_budget_exceeded",
                    &messages,
                    &budget,
                    non_empty(&last_assistant_text),
                    &mut checkpoints,
                    checkpoint_sink,
                    &mut stream_seq,
                )?;
                return Ok(HeadlessRunResult {
                    text: last_assistant_text,
                    steps: budget.steps_completed(),
                    tool_calls_executed: budget.tool_calls_executed(),
                    messages,
                    checkpoints,
                    audit_entries: self.broker.audit_entries(),
                    stop_reason,
                    usage: budget.usage(),
                });
            }

            if let Some(nudge) = loop_guard.take_strategy_instruction() {
                messages.push(AgentMessage {
                    role: "user".to_string(),
                    content: nudge,
                    name: None,
                    tool_call_id: None,
                    tool_calls: Vec::new(),
                });
            }

            let step_index = budget.steps_completed();
            self.save_checkpoint(
                &config.execution_id,
                step_index,
                "model_request",
                &messages,
                &budget,
                None,
                &mut checkpoints,
                checkpoint_sink,
                &mut stream_seq,
            )?;

            let turn = self
                .invoke_provider(&config, &messages, step_index, &budget)
                .await?;

            // Account for token usage (falling back to deterministic estimator if provider omitted it).
            let effective_usage = normalize_turn_usage(&messages, &turn, &config.model);
            budget.record_usage(&effective_usage);
            budget.mark_step_completed();

            let assistant_text = turn.text.trim().to_string();
            if !assistant_text.is_empty() {
                last_assistant_text = assistant_text.clone();
            }

            messages.push(AgentMessage {
                role: "assistant".to_string(),
                content: assistant_text.clone(),
                name: None,
                tool_call_id: None,
                tool_calls: turn.tool_calls.clone(),
            });

            self.emit_stream_event(
                &config.execution_id,
                "assistant_turn",
                json!({
                    "step": step_index,
                    "text": assistant_text,
                    "toolCallCount": turn.tool_calls.len(),
                }),
                &mut stream_seq,
            );

            // Terminal assistant response (no tool calls).
            if turn.tool_calls.is_empty() {
                if assistant_text.is_empty() {
                    return Err(YachiyoError::Protocol(
                        "agent_empty_model_response".to_string(),
                    ));
                }
                self.save_checkpoint(
                    &config.execution_id,
                    step_index,
                    "completed",
                    &messages,
                    &budget,
                    Some(assistant_text.clone()),
                    &mut checkpoints,
                    checkpoint_sink,
                    &mut stream_seq,
                )?;
                return Ok(HeadlessRunResult {
                    text: assistant_text,
                    steps: budget.steps_completed(),
                    tool_calls_executed: budget.tool_calls_executed(),
                    messages,
                    checkpoints,
                    audit_entries: self.broker.audit_entries(),
                    stop_reason: "completed".to_string(),
                    usage: budget.usage(),
                });
            }

            // Check token budget after receiving model turn before invoking side-effecting tools.
            if budget.is_token_budget_exceeded() {
                let stop_reason = "token_budget_exceeded".to_string();
                self.save_checkpoint(
                    &config.execution_id,
                    step_index,
                    "stopped:token_budget_exceeded",
                    &messages,
                    &budget,
                    non_empty(&last_assistant_text),
                    &mut checkpoints,
                    checkpoint_sink,
                    &mut stream_seq,
                )?;
                return Ok(HeadlessRunResult {
                    text: last_assistant_text,
                    steps: budget.steps_completed(),
                    tool_calls_executed: budget.tool_calls_executed(),
                    messages,
                    checkpoints,
                    audit_entries: self.broker.audit_entries(),
                    stop_reason,
                    usage: budget.usage(),
                });
            }

            let mut step_observations: Vec<(String, Value)> =
                Vec::with_capacity(turn.tool_calls.len());

            for call in &turn.tool_calls {
                if config.cancel.is_cancelled() {
                    return Err(YachiyoError::Cancelled("agent_cancelled".into()));
                }
                budget.check_deadline()?;

                if !budget.can_execute_tool_call() {
                    let stop_reason = "tool_call_limit_reached".to_string();
                    self.save_checkpoint(
                        &config.execution_id,
                        step_index,
                        "stopped:tool_call_limit_reached",
                        &messages,
                        &budget,
                        non_empty(&last_assistant_text),
                        &mut checkpoints,
                        checkpoint_sink,
                        &mut stream_seq,
                    )?;
                    return Ok(HeadlessRunResult {
                        text: last_assistant_text,
                        steps: budget.steps_completed(),
                        tool_calls_executed: budget.tool_calls_executed(),
                        messages,
                        checkpoints,
                        audit_entries: self.broker.audit_entries(),
                        stop_reason,
                        usage: budget.usage(),
                    });
                }

                self.save_checkpoint(
                    &config.execution_id,
                    step_index,
                    &format!("tool_prepared:{}", call.name),
                    &messages,
                    &budget,
                    None,
                    &mut checkpoints,
                    checkpoint_sink,
                    &mut stream_seq,
                )?;

                let declared_risk = tool_risk_map.get(&call.name).copied().flatten();
                let exec_ctx = ToolExecutionContext {
                    execution_id: config.execution_id.clone(),
                    conversation_id: config.conversation_id.clone(),
                    tool_name: call.name.clone(),
                    arguments: call.arguments.clone(),
                    declared_risk_tier: declared_risk,
                    headless: config.headless,
                    internal_tools_enabled: config.internal_tools,
                    remember_conversation_grant: !config.headless,
                    cancel: config.cancel.clone(),
                    deadline_ms: Some(budget.deadline_epoch_ms()),
                };

                let tool_outcome = self
                    .broker
                    .execute_guarded(
                        &exec_ctx,
                        self.approval_resolver.as_deref(),
                        || tool_executor.execute(call),
                    )
                    .await;

                budget.mark_tool_call_executed();

                let output_value = match tool_outcome {
                    Ok(val) => val,
                    Err(YachiyoError::ForegroundRequired(reason)) => {
                        return Err(YachiyoError::ForegroundRequired(reason));
                    }
                    Err(YachiyoError::Cancelled(reason)) => {
                        return Err(YachiyoError::Cancelled(reason));
                    }
                    Err(YachiyoError::Timeout(reason)) => {
                        return Err(YachiyoError::Timeout(reason));
                    }
                    Err(other) => json!({
                        "ok": false,
                        "code": other.code(),
                        "error": sanitize_error_text(&other.to_string(), 200),
                    }),
                };

                step_observations.push((call.name.clone(), output_value.clone()));
                let serialized = clamp_utf8(&output_value.to_string(), MAX_TOOL_RESULT_BYTES);
                messages.push(AgentMessage {
                    role: "tool".to_string(),
                    content: serialized,
                    name: Some(call.name.clone()),
                    tool_call_id: Some(call.id.clone()),
                    tool_calls: Vec::new(),
                });

                self.save_checkpoint(
                    &config.execution_id,
                    step_index,
                    &format!("tool_applied:{}", call.name),
                    &messages,
                    &budget,
                    None,
                    &mut checkpoints,
                    checkpoint_sink,
                    &mut stream_seq,
                )?;
            }

            if let Some(warning) =
                loop_guard.observe_step(&assistant_text, &turn.tool_calls, &step_observations)
            {
                let stop_reason = format!("loop_guard:{}", warning.reason.as_str());
                self.save_checkpoint(
                    &config.execution_id,
                    step_index,
                    &format!("stopped:{stop_reason}"),
                    &messages,
                    &budget,
                    non_empty(&last_assistant_text),
                    &mut checkpoints,
                    checkpoint_sink,
                    &mut stream_seq,
                )?;
                return Ok(HeadlessRunResult {
                    text: if last_assistant_text.is_empty() {
                        warning.detail
                    } else {
                        last_assistant_text
                    },
                    steps: budget.steps_completed(),
                    tool_calls_executed: budget.tool_calls_executed(),
                    messages,
                    checkpoints,
                    audit_entries: self.broker.audit_entries(),
                    stop_reason,
                    usage: budget.usage(),
                });
            }
        }
    }

    fn build_user_prompt_with_memory(&self, config: &AgentRunConfig) -> String {
        if !config.memory_enabled {
            return config.prompt.clone();
        }
        let Some(ref storage) = self.storage else {
            return config.prompt.clone();
        };

        let query = MemorySearchQuery {
            query: config.prompt.clone(),
            limit: 6,
            include_sensitive: false,
            kinds: None,
            tags: None,
            category: None,
            min_confidence: Some(0.35),
            min_importance: None,
            now: Some(now_ms()),
            embedding: None,
        };

        let hits = match storage.memory_search(query) {
            Ok(hits) if !hits.is_empty() => hits,
            _ => return config.prompt.clone(),
        };

        let mut block = String::from("<long_term_memory>\n");
        for hit in hits {
            let line = hit.item.content.replace('\n', " ");
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            block.push_str(&format!("- [{}] {}\n", hit.item.kind.as_str(), trimmed));
        }
        block.push_str("</long_term_memory>\n\n");
        block.push_str(&config.prompt);
        block
    }

    async fn invoke_provider(
        &self,
        config: &AgentRunConfig,
        messages: &[AgentMessage],
        step_index: u32,
        budget: &BudgetGuard,
    ) -> YachiyoResult<ModelTurnResponse> {
        if config.provider == ProviderKind::Local {
            return self
                .invoke_local_model(config, messages, step_index, budget)
                .await;
        }

        let timeout_ms = budget.remaining_ms().clamp(5_000, 300_000);
        let spec = match config.provider {
            ProviderKind::OpenaiChat => build_openai_chat_request(config, messages, timeout_ms)?,
            ProviderKind::OpenaiResponses => {
                build_openai_responses_request(config, messages, timeout_ms)?
            }
            ProviderKind::CodexResponses => {
                build_codex_responses_request(config, messages, timeout_ms)?
            }
            ProviderKind::Anthropic => build_anthropic_request(config, messages, timeout_ms)?,
            ProviderKind::Gemini => build_gemini_request(config, messages, timeout_ms)?,
            ProviderKind::Local => unreachable!(),
        };

        let ssrf = self
            .transport
            .validate_url(&spec.url, config.ssrf_policy.as_ref());
        if !ssrf.allowed {
            return Err(YachiyoError::SsrfBlocked {
                url: spec.url,
                reason: ssrf
                    .reason
                    .or(ssrf.code)
                    .unwrap_or_else(|| "provider_endpoint_ssrf_blocked".to_string()),
            });
        }

        let response = tokio::select! {
            biased;
            _ = config.cancel.cancelled() => {
                return Err(YachiyoError::Cancelled("agent_cancelled".into()));
            }
            res = self.transport.send(spec) => res?,
        };

        if response.status == 401 || response.status == 403 {
            return Err(YachiyoError::Auth(format!(
                "provider_auth_failed_http_{}",
                response.status
            )));
        }
        if response.status < 200 || response.status >= 300 {
            let retryable =
                response.status == 408 || response.status == 429 || response.status >= 500;
            let detail = sanitize_error_text(&response.body, 200);
            if retryable {
                return Err(YachiyoError::Network(format!(
                    "provider_http_{}: {detail}",
                    response.status
                )));
            }
            return Err(YachiyoError::Protocol(format!(
                "provider_http_{}: {detail}",
                response.status
            )));
        }

        match config.provider {
            ProviderKind::OpenaiChat => parse_openai_chat_response(&response),
            ProviderKind::OpenaiResponses | ProviderKind::CodexResponses => {
                parse_openai_responses_response(&response, step_index)
            }
            ProviderKind::Anthropic => parse_anthropic_response(&response),
            ProviderKind::Gemini => parse_gemini_response(&response, step_index),
            ProviderKind::Local => unreachable!(),
        }
    }

    async fn invoke_local_model(
        &self,
        config: &AgentRunConfig,
        messages: &[AgentMessage],
        step_index: u32,
        budget: &BudgetGuard,
    ) -> YachiyoResult<ModelTurnResponse> {
        let Some(ref executor) = self.local_model else {
            return Err(YachiyoError::ForegroundRequired(
                "local_inference_host_unavailable".into(),
            ));
        };

        let local_messages: Vec<LocalChatMessage> = messages
            .iter()
            .map(|m| LocalChatMessage {
                role: m.role.clone(),
                content: if !m.tool_calls.is_empty() && m.content.is_empty() {
                    serde_json::to_string(&m.tool_calls).unwrap_or_default()
                } else {
                    m.content.clone()
                },
                name: m.name.clone(),
                tool_call_id: m.tool_call_id.clone(),
            })
            .collect();

        let local_tools: Vec<LocalToolSpec> = config
            .tools
            .iter()
            .map(|t| LocalToolSpec {
                name: t.name.clone(),
                description: if t.description.is_empty() {
                    None
                } else {
                    Some(t.description.clone())
                },
                input_schema: t.input_schema.clone(),
            })
            .collect();

        let req = LocalInferenceRequest {
            request_id: format!("{}:step:{}", config.execution_id, step_index),
            model_id: config.model.clone(),
            messages: local_messages,
            tools: local_tools,
            max_tokens: None,
            temperature: None,
        };

        let remaining = budget.remaining_ms().max(1);
        let resp = tokio::select! {
            biased;
            _ = config.cancel.cancelled() => {
                return Err(YachiyoError::Cancelled("agent_cancelled".into()));
            }
            _ = tokio::time::sleep(Duration::from_millis(remaining)) => {
                return Err(YachiyoError::Timeout("agent_timeout_exceeded".into()));
            }
            res = executor.run_inference(req) => res?,
        };

        let (text, tool_calls) = parse_local_tool_calls(&resp.text, step_index);
        let total = resp.prompt_tokens.saturating_add(resp.completion_tokens);
        Ok(ModelTurnResponse {
            text,
            tool_calls,
            usage: AgentUsage {
                input_tokens: resp.prompt_tokens,
                output_tokens: resp.completion_tokens,
                total_tokens: total,
            },
            finish_reason: Some("stop".to_string()),
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn save_checkpoint(
        &self,
        execution_id: &str,
        step: u32,
        phase: &str,
        messages: &[AgentMessage],
        budget: &BudgetGuard,
        final_text: Option<String>,
        checkpoints: &mut Vec<AgentCheckpoint>,
        sink: Option<&dyn CheckpointSink>,
        stream_seq: &mut u64,
    ) -> YachiyoResult<()> {
        let cp = AgentCheckpoint {
            execution_id: execution_id.to_string(),
            step,
            phase: phase.to_string(),
            messages: messages.to_vec(),
            steps_completed: budget.steps_completed(),
            tool_calls_executed: budget.tool_calls_executed(),
            timestamp_ms: now_ms(),
            final_text: final_text.map(|t| clamp_utf8(&t, 8 * 1024)),
        };
        if let Some(s) = sink {
            s.save(&cp)?;
        }
        self.emit_stream_event(
            execution_id,
            "checkpoint",
            json!({
                "step": cp.step,
                "phase": cp.phase,
                "messageCount": cp.messages.len(),
                "stepsCompleted": cp.steps_completed,
                "toolCallsExecuted": cp.tool_calls_executed,
                "timestampMs": cp.timestamp_ms,
                "result": cp.final_text,
            }),
            stream_seq,
        );
        checkpoints.push(cp);
        Ok(())
    }

    fn emit_stream_event(
        &self,
        stream_id: &str,
        event_type: &str,
        payload: Value,
        seq: &mut u64,
    ) {
        if let Some(ref sink) = self.stream_sink {
            *seq += 1;
            sink.on_event(&StreamSinkEvent {
                stream_id: stream_id.to_string(),
                event_type: event_type.to_string(),
                payload,
                seq: *seq,
            });
        }
    }
}

fn non_empty(value: &str) -> Option<String> {
    if value.trim().is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

fn normalize_turn_usage(
    messages: &[AgentMessage],
    turn: &ModelTurnResponse,
    model: &str,
) -> AgentUsage {
    if turn.usage.total_tokens > 0
        || turn.usage.input_tokens > 0
        || turn.usage.output_tokens > 0
    {
        let total = if turn.usage.total_tokens > 0 {
            turn.usage.total_tokens
        } else {
            turn.usage
                .input_tokens
                .saturating_add(turn.usage.output_tokens)
        };
        return AgentUsage {
            input_tokens: turn.usage.input_tokens,
            output_tokens: turn.usage.output_tokens,
            total_tokens: total,
        };
    }

    let prompt_text: String = messages
        .iter()
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let input_tokens = yachiyo_storage::estimate_tokens(&TokenEstimateRequest {
        text: prompt_text,
        model: Some(model.to_string()),
    })
    .tokens;

    let mut out_text = turn.text.clone();
    for tc in &turn.tool_calls {
        out_text.push(' ');
        out_text.push_str(&tc.name);
        out_text.push(' ');
        out_text.push_str(&tc.arguments.to_string());
    }
    let output_tokens = yachiyo_storage::estimate_tokens(&TokenEstimateRequest {
        text: out_text,
        model: Some(model.to_string()),
    })
    .tokens;

    AgentUsage {
        input_tokens,
        output_tokens,
        total_tokens: input_tokens.saturating_add(output_tokens),
    }
}

// ============================================================================
// Provider Wire Format Builders & Parsers
// ============================================================================

fn normalized_schema(schema: &Value) -> Value {
    if schema.is_object() {
        schema.clone()
    } else {
        json!({ "type": "object", "properties": {} })
    }
}

fn parse_arguments_value(raw: &Value) -> Value {
    match raw {
        Value::Object(_) => raw.clone(),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                json!({})
            } else {
                serde_json::from_str(trimmed).unwrap_or_else(|_| json!({}))
            }
        }
        _ => json!({}),
    }
}

fn has_header_ignore_case(headers: &BTreeMap<String, String>, name: &str) -> bool {
    headers.keys().any(|k| k.eq_ignore_ascii_case(name))
}

/// Build an OpenAI Chat Completions HTTP request (`/chat/completions`).
pub fn build_openai_chat_request(
    config: &AgentRunConfig,
    messages: &[AgentMessage],
    timeout_ms: u64,
) -> YachiyoResult<HttpRequestSpec> {
    let base = config.api_host.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err(YachiyoError::InvalidArgument("api_host_empty".into()));
    }
    let url = if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    };

    let wire_messages: Vec<Value> = messages
        .iter()
        .map(|msg| {
            let mut obj = serde_json::Map::new();
            obj.insert("role".to_string(), json!(msg.role));
            obj.insert("content".to_string(), json!(msg.content));
            if let Some(ref name) = msg.name {
                obj.insert("name".to_string(), json!(name));
            }
            if let Some(ref tc_id) = msg.tool_call_id {
                obj.insert("tool_call_id".to_string(), json!(tc_id));
            }
            if !msg.tool_calls.is_empty() {
                let calls: Vec<Value> = msg
                    .tool_calls
                    .iter()
                    .map(|tc| {
                        json!({
                            "id": tc.id,
                            "type": "function",
                            "function": {
                                "name": tc.name,
                                "arguments": tc.arguments.to_string(),
                            }
                        })
                    })
                    .collect();
                obj.insert("tool_calls".to_string(), Value::Array(calls));
            }
            Value::Object(obj)
        })
        .collect();

    let mut body = json!({
        "model": config.model,
        "messages": wire_messages,
        "stream": false,
    });

    if !config.tools.is_empty() {
        let tools: Vec<Value> = config
            .tools
            .iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t.name,
                        "description": t.description,
                        "parameters": normalized_schema(&t.input_schema),
                    }
                })
            })
            .collect();
        body["tools"] = Value::Array(tools);
        body["tool_choice"] = json!("auto");
    }

    if let Some(ref strength) = config.reasoning_strength {
        let s = strength.trim();
        if !s.is_empty() && !s.eq_ignore_ascii_case("off") {
            let effort = if s.eq_ignore_ascii_case("max") {
                "high"
            } else {
                s
            };
            body["reasoning_effort"] = json!(effort);
        }
    }

    let mut headers = config.headers.clone();
    headers.insert(
        "Content-Type".to_string(),
        "application/json; charset=utf-8".to_string(),
    );
    if !config.api_key.trim().is_empty() && !has_header_ignore_case(&headers, "authorization") {
        headers.insert(
            "Authorization".to_string(),
            format!("Bearer {}", config.api_key.trim()),
        );
    }

    Ok(HttpRequestSpec {
        method: "POST".to_string(),
        url,
        headers,
        body: Some(body.to_string()),
        body_base64: None,
        timeout_ms: Some(timeout_ms),
        proxy_url: config.proxy_url.clone(),
        ssrf_policy: config.ssrf_policy.clone(),
        max_response_bytes: Some(MAX_MODEL_RESPONSE_BYTES),
        follow_redirects: Some(false),
        request_id: None,
    })
}

/// Parse an OpenAI Chat Completions JSON response.
pub fn parse_openai_chat_response(response: &HttpResponseData) -> YachiyoResult<ModelTurnResponse> {
    let payload: Value = serde_json::from_str(&response.body)
        .map_err(|e| YachiyoError::Protocol(format!("openai_chat_invalid_json: {e}")))?;

    let choice = payload
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .ok_or_else(|| YachiyoError::Protocol("openai_chat_missing_choices".into()))?;

    let message = choice
        .get("message")
        .ok_or_else(|| YachiyoError::Protocol("openai_chat_missing_message".into()))?;

    let text = match message.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    };

    let mut tool_calls = Vec::new();
    if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
        for (idx, call) in calls.iter().enumerate() {
            let func = call.get("function").unwrap_or(call);
            let Some(name) = func.get("name").and_then(Value::as_str) else {
                continue;
            };
            let id = call
                .get("id")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("call_{idx}"));
            let arguments = func
                .get("arguments")
                .map(parse_arguments_value)
                .unwrap_or_else(|| json!({}));
            tool_calls.push(AgentToolCall {
                id,
                name: name.to_string(),
                arguments,
            });
        }
    }

    let usage = payload
        .get("usage")
        .map(|u| {
            let input = u
                .get("prompt_tokens")
                .or_else(|| u.get("input_tokens"))
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            let output = u
                .get("completion_tokens")
                .or_else(|| u.get("output_tokens"))
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            let total = u
                .get("total_tokens")
                .and_then(Value::as_u64)
                .map(|t| t as usize)
                .unwrap_or_else(|| input.saturating_add(output));
            AgentUsage {
                input_tokens: input,
                output_tokens: output,
                total_tokens: total,
            }
        })
        .unwrap_or_default();

    let finish_reason = choice
        .get("finish_reason")
        .and_then(Value::as_str)
        .map(ToString::to_string);

    Ok(ModelTurnResponse {
        text,
        tool_calls,
        usage,
        finish_reason,
    })
}

fn build_responses_input_and_instructions(messages: &[AgentMessage]) -> (String, Vec<Value>) {
    let mut instructions = Vec::new();
    let mut input = Vec::new();

    for msg in messages {
        match msg.role.as_str() {
            "system" => {
                if !msg.content.trim().is_empty() {
                    instructions.push(msg.content.clone());
                }
            }
            "user" => {
                input.push(json!({
                    "role": "user",
                    "content": msg.content,
                }));
            }
            "assistant" => {
                if !msg.content.trim().is_empty() {
                    input.push(json!({
                        "type": "message",
                        "role": "assistant",
                        "content": [{ "type": "output_text", "text": msg.content }],
                    }));
                }
                for tc in &msg.tool_calls {
                    input.push(json!({
                        "type": "function_call",
                        "call_id": tc.id,
                        "name": tc.name,
                        "arguments": tc.arguments.to_string(),
                    }));
                }
            }
            "tool" => {
                input.push(json!({
                    "type": "function_call_output",
                    "call_id": msg.tool_call_id.clone().unwrap_or_default(),
                    "output": msg.content,
                }));
            }
            other => {
                input.push(json!({
                    "role": other,
                    "content": msg.content,
                }));
            }
        }
    }

    (instructions.join("\n\n"), input)
}

fn build_responses_tools(tools: &[AgentToolDefinition]) -> Vec<Value> {
    tools
        .iter()
        .map(|t| {
            json!({
                "type": "function",
                "name": t.name,
                "description": t.description,
                "parameters": normalized_schema(&t.input_schema),
            })
        })
        .collect()
}

/// Build an OpenAI Responses API HTTP request (`/responses`).
pub fn build_openai_responses_request(
    config: &AgentRunConfig,
    messages: &[AgentMessage],
    timeout_ms: u64,
) -> YachiyoResult<HttpRequestSpec> {
    let base = config.api_host.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err(YachiyoError::InvalidArgument("api_host_empty".into()));
    }
    let url = if base.ends_with("/responses") {
        base.to_string()
    } else if base.ends_with("/v1") {
        format!("{base}/responses")
    } else {
        format!("{base}/v1/responses")
    };

    let (instructions, input) = build_responses_input_and_instructions(messages);
    let mut body = json!({
        "model": config.model,
        "input": input,
        "store": false,
        "stream": false,
    });
    if !instructions.trim().is_empty() {
        body["instructions"] = json!(instructions);
    }
    if !config.tools.is_empty() {
        body["tools"] = Value::Array(build_responses_tools(&config.tools));
    }

    let mut headers = config.headers.clone();
    headers.insert("Content-Type".to_string(), "application/json".to_string());
    if !config.api_key.trim().is_empty() && !has_header_ignore_case(&headers, "authorization") {
        headers.insert(
            "Authorization".to_string(),
            format!("Bearer {}", config.api_key.trim()),
        );
    }

    Ok(HttpRequestSpec {
        method: "POST".to_string(),
        url,
        headers,
        body: Some(body.to_string()),
        body_base64: None,
        timeout_ms: Some(timeout_ms),
        proxy_url: config.proxy_url.clone(),
        ssrf_policy: config.ssrf_policy.clone(),
        max_response_bytes: Some(MAX_MODEL_RESPONSE_BYTES),
        follow_redirects: Some(false),
        request_id: None,
    })
}

/// Build a ChatGPT/Codex Responses API request (`store: false`, `stream: true`, Codex headers,
/// stripping unsupported fields via `yachiyo_net::codex_normalize_request` with safe fallback).
pub fn build_codex_responses_request(
    config: &AgentRunConfig,
    messages: &[AgentMessage],
    timeout_ms: u64,
) -> YachiyoResult<HttpRequestSpec> {
    let (instructions, input) = build_responses_input_and_instructions(messages);
    let effective_instructions = if instructions.trim().is_empty() {
        "You are Yachiyo Claw, a helpful AI assistant.".to_string()
    } else {
        instructions
    };

    let mut raw_body = json!({
        "model": config.model,
        "instructions": effective_instructions,
        "input": input,
        "store": false,
        "stream": true,
    });
    if !config.tools.is_empty() {
        raw_body["tools"] = Value::Array(build_responses_tools(&config.tools));
    }

    let account_id = get_header_ignore_ascii_case(&config.headers, "chatgpt-account-id")
        .map(ToString::to_string);
    let normalize_req = CodexNormalizeRequest {
        body: raw_body.clone(),
        access_token: non_empty(config.api_key.trim()),
        account_id: account_id.clone(),
        session_id: Some(config.conversation_id.clone()),
        conversation_id: Some(config.conversation_id.clone()),
        default_instructions: Some("You are Yachiyo Claw, a helpful AI assistant.".to_string()),
    };

    let (default_url, mut headers, body) = match yachiyo_net::codex_normalize_request(&normalize_req)
    {
        Ok(normalized) => (normalized.url, normalized.headers, normalized.body),
        Err(_) => {
            // Safe self-contained fallback normalization so Codex loop works deterministically.
            if let Some(obj) = raw_body.as_object_mut() {
                for forbidden in [
                    "max_output_tokens",
                    "max_tokens",
                    "temperature",
                    "top_p",
                    "service_tier",
                ] {
                    obj.remove(forbidden);
                }
                obj.insert("store".to_string(), json!(false));
                obj.insert("stream".to_string(), json!(true));
            }
            let mut h = BTreeMap::new();
            h.insert("Content-Type".to_string(), "application/json".to_string());
            h.insert("Accept".to_string(), "text/event-stream".to_string());
            h.insert("originator".to_string(), "codex_cli_rs".to_string());
            h.insert(
                "OpenAI-Beta".to_string(),
                "responses=experimental".to_string(),
            );
            if !config.api_key.trim().is_empty() {
                h.insert(
                    "Authorization".to_string(),
                    format!("Bearer {}", config.api_key.trim()),
                );
            }
            if let Some(acct) = account_id {
                h.insert("ChatGPT-Account-Id".to_string(), acct);
            }
            (DEFAULT_CODEX_RESPONSES_URL.to_string(), h, raw_body)
        }
    };

    for (k, v) in &config.headers {
        headers.entry(k.clone()).or_insert_with(|| v.clone());
    }

    let url = if !config.api_host.trim().is_empty() {
        let base = config.api_host.trim().trim_end_matches('/');
        if base.ends_with("/responses") {
            base.to_string()
        } else {
            format!("{base}/responses")
        }
    } else {
        default_url
    };

    Ok(HttpRequestSpec {
        method: "POST".to_string(),
        url,
        headers,
        body: Some(body.to_string()),
        body_base64: None,
        timeout_ms: Some(timeout_ms),
        proxy_url: config.proxy_url.clone(),
        ssrf_policy: config.ssrf_policy.clone(),
        max_response_bytes: Some(MAX_MODEL_RESPONSE_BYTES),
        follow_redirects: Some(false),
        request_id: None,
    })
}

/// Parse an OpenAI/Codex Responses API payload (supports BOTH JSON and `text/event-stream` SSE).
pub fn parse_openai_responses_response(
    response: &HttpResponseData,
    step_index: u32,
) -> YachiyoResult<ModelTurnResponse> {
    let content_type = get_header_ignore_ascii_case(&response.headers, "content-type")
        .unwrap_or("")
        .to_ascii_lowercase();

    if content_type.contains("text/event-stream") || response.body.trim_start().starts_with("event:") || response.body.trim_start().starts_with("data:") {
        return parse_openai_responses_sse(&response.body, step_index);
    }

    let payload: Value = serde_json::from_str(&response.body)
        .map_err(|e| YachiyoError::Protocol(format!("openai_responses_invalid_json: {e}")))?;
    parse_responses_json_object(&payload, step_index)
}

fn parse_openai_responses_sse(raw: &str, step_index: u32) -> YachiyoResult<ModelTurnResponse> {
    let events = parse_sse_events(raw);
    let mut delta_text = String::new();
    let mut item_tool_calls: Vec<AgentToolCall> = Vec::new();
    let mut pending_call_meta: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut completed_response: Option<Value> = None;

    for ev in events {
        let data = ev.data.trim();
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(data) else {
            continue;
        };
        let ev_type = parsed
            .get("type")
            .and_then(Value::as_str)
            .or(ev.event.as_deref())
            .unwrap_or("");

        match ev_type {
            "response.output_text.delta" => {
                if let Some(d) = parsed.get("delta").and_then(Value::as_str) {
                    delta_text.push_str(d);
                }
            }
            "response.output_item.added" => {
                if let Some(item) = parsed.get("item") {
                    if item.get("type").and_then(Value::as_str) == Some("function_call") {
                        if let (Some(item_id), Some(name)) = (
                            item.get("id").and_then(Value::as_str),
                            item.get("name").and_then(Value::as_str),
                        ) {
                            let call_id = item
                                .get("call_id")
                                .and_then(Value::as_str)
                                .unwrap_or(item_id);
                            pending_call_meta.insert(
                                item_id.to_string(),
                                (call_id.to_string(), name.to_string()),
                            );
                        }
                    }
                }
            }
            "response.function_call_arguments.done" => {
                let item_id = parsed
                    .get("item_id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let (call_id, name) = if let Some((cid, nm)) = pending_call_meta.get(item_id) {
                    (cid.clone(), nm.clone())
                } else {
                    let Some(nm) = parsed.get("name").and_then(Value::as_str) else {
                        continue;
                    };
                    let cid = parsed
                        .get("call_id")
                        .and_then(Value::as_str)
                        .unwrap_or(item_id);
                    (cid.to_string(), nm.to_string())
                };
                if !item_tool_calls.iter().any(|existing| existing.id == call_id) {
                    let arguments = parsed
                        .get("arguments")
                        .map(parse_arguments_value)
                        .unwrap_or_else(|| json!({}));
                    item_tool_calls.push(AgentToolCall {
                        id: if call_id.is_empty() {
                            format!("resp_call_{step_index}_{}", item_tool_calls.len())
                        } else {
                            call_id
                        },
                        name,
                        arguments,
                    });
                }
            }
            "response.output_item.done" => {
                if let Some(item) = parsed.get("item") {
                    if item.get("type").and_then(Value::as_str) == Some("function_call") {
                        if let Some(tc) = parse_responses_function_call_item(
                            item,
                            step_index,
                            item_tool_calls.len(),
                        ) {
                            if !item_tool_calls.iter().any(|existing| existing.id == tc.id) {
                                item_tool_calls.push(tc);
                            }
                        }
                    }
                }
            }
            "response.completed" | "response.done" => {
                if let Some(resp) = parsed.get("response") {
                    completed_response = Some(resp.clone());
                } else {
                    completed_response = Some(parsed);
                }
            }
            _ => {}
        }
    }

    if let Some(resp) = completed_response {
        let mut parsed = parse_responses_json_object(&resp, step_index)?;
        if parsed.text.is_empty() && !delta_text.is_empty() {
            parsed.text = delta_text;
        }
        if parsed.tool_calls.is_empty() && !item_tool_calls.is_empty() {
            parsed.tool_calls = item_tool_calls;
        }
        return Ok(parsed);
    }

    if !delta_text.is_empty() || !item_tool_calls.is_empty() {
        return Ok(ModelTurnResponse {
            text: delta_text,
            tool_calls: item_tool_calls,
            usage: AgentUsage::default(),
            finish_reason: Some("completed".to_string()),
        });
    }

    Err(YachiyoError::Protocol(
        "openai_responses_empty_sse_stream".into(),
    ))
}

fn parse_responses_function_call_item(
    item: &Value,
    step_index: u32,
    idx: usize,
) -> Option<AgentToolCall> {
    let name = item.get("name").and_then(Value::as_str)?;
    let id = item
        .get("call_id")
        .or_else(|| item.get("id"))
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("resp_call_{step_index}_{idx}"));
    let arguments = item
        .get("arguments")
        .map(parse_arguments_value)
        .unwrap_or_else(|| json!({}));
    Some(AgentToolCall {
        id,
        name: name.to_string(),
        arguments,
    })
}

fn parse_responses_json_object(
    payload: &Value,
    step_index: u32,
) -> YachiyoResult<ModelTurnResponse> {
    let mut text_parts = Vec::new();
    let mut tool_calls = Vec::new();

    if let Some(output) = payload.get("output").and_then(Value::as_array) {
        for (idx, item) in output.iter().enumerate() {
            match item.get("type").and_then(Value::as_str) {
                Some("message") => {
                    if let Some(content) = item.get("content").and_then(Value::as_array) {
                        for block in content {
                            if let Some(t) = block.get("text").and_then(Value::as_str) {
                                text_parts.push(t.to_string());
                            }
                        }
                    }
                }
                Some("function_call") => {
                    if let Some(tc) = parse_responses_function_call_item(item, step_index, idx) {
                        tool_calls.push(tc);
                    }
                }
                _ => {}
            }
        }
    }

    let text = if text_parts.is_empty() {
        payload
            .get("output_text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    } else {
        text_parts.join("\n")
    };

    let usage = payload
        .get("usage")
        .map(|u| {
            let input = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0) as usize;
            let output = u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0) as usize;
            let total = u
                .get("total_tokens")
                .and_then(Value::as_u64)
                .map(|t| t as usize)
                .unwrap_or_else(|| input.saturating_add(output));
            AgentUsage {
                input_tokens: input,
                output_tokens: output,
                total_tokens: total,
            }
        })
        .unwrap_or_default();

    let finish_reason = payload
        .get("status")
        .and_then(Value::as_str)
        .map(ToString::to_string);

    Ok(ModelTurnResponse {
        text,
        tool_calls,
        usage,
        finish_reason,
    })
}

/// Build an Anthropic Messages API request (`/v1/messages`).
pub fn build_anthropic_request(
    config: &AgentRunConfig,
    messages: &[AgentMessage],
    timeout_ms: u64,
) -> YachiyoResult<HttpRequestSpec> {
    let base = config.api_host.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err(YachiyoError::InvalidArgument("api_host_empty".into()));
    }
    let url = if base.ends_with("/messages") {
        base.to_string()
    } else if base.ends_with("/v1") {
        format!("{base}/messages")
    } else {
        format!("{base}/v1/messages")
    };

    let mut system_parts = Vec::new();
    let mut wire_messages: Vec<Value> = Vec::new();

    for msg in messages {
        match msg.role.as_str() {
            "system" => {
                if !msg.content.trim().is_empty() {
                    system_parts.push(msg.content.clone());
                }
            }
            "user" => {
                wire_messages.push(json!({
                    "role": "user",
                    "content": msg.content,
                }));
            }
            "assistant" => {
                let mut blocks = Vec::new();
                if !msg.content.is_empty() {
                    blocks.push(json!({ "type": "text", "text": msg.content }));
                }
                for tc in &msg.tool_calls {
                    blocks.push(json!({
                        "type": "tool_use",
                        "id": tc.id,
                        "name": tc.name,
                        "input": tc.arguments,
                    }));
                }
                wire_messages.push(json!({
                    "role": "assistant",
                    "content": blocks,
                }));
            }
            "tool" => {
                let block = json!({
                    "type": "tool_result",
                    "tool_use_id": msg.tool_call_id.clone().unwrap_or_default(),
                    "content": msg.content,
                });
                // Coalesce consecutive tool results into one Anthropic `user` message.
                let append_to_prev = wire_messages.last().is_some_and(|last| {
                    let is_user = last.get("role").and_then(Value::as_str) == Some("user");
                    let is_arr = last.get("content").and_then(Value::as_array).is_some();
                    is_user && is_arr
                });
                if append_to_prev {
                    if let Some(arr) = wire_messages
                        .last_mut()
                        .and_then(|m| m.get_mut("content"))
                        .and_then(Value::as_array_mut)
                    {
                        arr.push(block);
                    }
                } else {
                    wire_messages.push(json!({
                        "role": "user",
                        "content": [block],
                    }));
                }
            }
            _ => {}
        }
    }

    let mut body = json!({
        "model": config.model,
        "max_tokens": 4096,
        "messages": wire_messages,
    });
    if !system_parts.is_empty() {
        body["system"] = json!(system_parts.join("\n\n"));
    }
    if !config.tools.is_empty() {
        let tools: Vec<Value> = config
            .tools
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "description": t.description,
                    "input_schema": normalized_schema(&t.input_schema),
                })
            })
            .collect();
        body["tools"] = Value::Array(tools);
    }

    let mut headers = config.headers.clone();
    headers.insert("Content-Type".to_string(), "application/json".to_string());
    if !has_header_ignore_case(&headers, "anthropic-version") {
        headers.insert("anthropic-version".to_string(), "2023-06-01".to_string());
    }
    let key = config.api_key.trim();
    if !key.is_empty()
        && !has_header_ignore_case(&headers, "x-api-key")
        && !has_header_ignore_case(&headers, "authorization")
    {
        if key.starts_with("sk-ant-oat-") {
            headers.insert("Authorization".to_string(), format!("Bearer {key}"));
            if !has_header_ignore_case(&headers, "anthropic-beta") {
                headers.insert(
                    "anthropic-beta".to_string(),
                    "claude-code-20250219,oauth-2025-04-20".to_string(),
                );
            }
        } else {
            headers.insert("x-api-key".to_string(), key.to_string());
        }
    }

    Ok(HttpRequestSpec {
        method: "POST".to_string(),
        url,
        headers,
        body: Some(body.to_string()),
        body_base64: None,
        timeout_ms: Some(timeout_ms),
        proxy_url: config.proxy_url.clone(),
        ssrf_policy: config.ssrf_policy.clone(),
        max_response_bytes: Some(MAX_MODEL_RESPONSE_BYTES),
        follow_redirects: Some(false),
        request_id: None,
    })
}

/// Parse an Anthropic Messages JSON response.
pub fn parse_anthropic_response(response: &HttpResponseData) -> YachiyoResult<ModelTurnResponse> {
    let payload: Value = serde_json::from_str(&response.body)
        .map_err(|e| YachiyoError::Protocol(format!("anthropic_invalid_json: {e}")))?;

    let blocks = payload
        .get("content")
        .and_then(Value::as_array)
        .ok_or_else(|| YachiyoError::Protocol("anthropic_missing_content".into()))?;

    let mut text_parts = Vec::new();
    let mut tool_calls = Vec::new();

    for (idx, block) in blocks.iter().enumerate() {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    text_parts.push(t.to_string());
                }
            }
            Some("tool_use") => {
                let Some(name) = block.get("name").and_then(Value::as_str) else {
                    continue;
                };
                let id = block
                    .get("id")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .unwrap_or_else(|| format!("toolu_{idx}"));
                let input = block
                    .get("input")
                    .map(parse_arguments_value)
                    .unwrap_or_else(|| json!({}));
                tool_calls.push(AgentToolCall {
                    id,
                    name: name.to_string(),
                    arguments: input,
                });
            }
            _ => {}
        }
    }

    let usage = payload
        .get("usage")
        .map(|u| {
            let input = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0) as usize;
            let output = u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0) as usize;
            AgentUsage {
                input_tokens: input,
                output_tokens: output,
                total_tokens: input.saturating_add(output),
            }
        })
        .unwrap_or_default();

    let finish_reason = payload
        .get("stop_reason")
        .and_then(Value::as_str)
        .map(ToString::to_string);

    Ok(ModelTurnResponse {
        text: text_parts.join("\n"),
        tool_calls,
        usage,
        finish_reason,
    })
}

/// Build a Google Gemini `generateContent` HTTP request.
pub fn build_gemini_request(
    config: &AgentRunConfig,
    messages: &[AgentMessage],
    timeout_ms: u64,
) -> YachiyoResult<HttpRequestSpec> {
    let base = config.api_host.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err(YachiyoError::InvalidArgument("api_host_empty".into()));
    }
    let url = if base.contains(":generateContent") {
        base.to_string()
    } else if base.ends_with("/v1beta") || base.ends_with("/v1") {
        format!("{base}/models/{}:generateContent", config.model)
    } else {
        format!("{base}/v1beta/models/{}:generateContent", config.model)
    };

    let mut system_parts = Vec::new();
    let mut contents = Vec::new();

    for msg in messages {
        match msg.role.as_str() {
            "system" => {
                if !msg.content.trim().is_empty() {
                    system_parts.push(msg.content.clone());
                }
            }
            "user" => {
                contents.push(json!({
                    "role": "user",
                    "parts": [{ "text": msg.content }],
                }));
            }
            "assistant" => {
                let mut parts = Vec::new();
                if !msg.content.is_empty() {
                    parts.push(json!({ "text": msg.content }));
                }
                for tc in &msg.tool_calls {
                    parts.push(json!({
                        "functionCall": {
                            "name": tc.name,
                            "args": tc.arguments,
                        }
                    }));
                }
                if !parts.is_empty() {
                    contents.push(json!({
                        "role": "model",
                        "parts": parts,
                    }));
                }
            }
            "tool" => {
                let parsed_resp: Value = serde_json::from_str(&msg.content)
                    .unwrap_or_else(|_| json!({ "result": msg.content }));
                let response_obj = if parsed_resp.is_object() {
                    parsed_resp
                } else {
                    json!({ "result": parsed_resp })
                };
                contents.push(json!({
                    "role": "user",
                    "parts": [{
                        "functionResponse": {
                            "name": msg.name.clone().unwrap_or_else(|| "tool".to_string()),
                            "response": response_obj,
                        }
                    }],
                }));
            }
            _ => {}
        }
    }

    let mut body = json!({
        "contents": contents,
    });
    if !system_parts.is_empty() {
        body["systemInstruction"] = json!({
            "parts": [{ "text": system_parts.join("\n\n") }]
        });
    }
    if !config.tools.is_empty() {
        let decls: Vec<Value> = config
            .tools
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "description": t.description,
                    "parameters": normalized_schema(&t.input_schema),
                })
            })
            .collect();
        body["tools"] = json!([{ "functionDeclarations": decls }]);
    }

    let mut headers = config.headers.clone();
    headers.insert("Content-Type".to_string(), "application/json".to_string());
    if !config.api_key.trim().is_empty()
        && !has_header_ignore_case(&headers, "x-goog-api-key")
        && !has_header_ignore_case(&headers, "authorization")
    {
        headers.insert(
            "x-goog-api-key".to_string(),
            config.api_key.trim().to_string(),
        );
    }

    Ok(HttpRequestSpec {
        method: "POST".to_string(),
        url,
        headers,
        body: Some(body.to_string()),
        body_base64: None,
        timeout_ms: Some(timeout_ms),
        proxy_url: config.proxy_url.clone(),
        ssrf_policy: config.ssrf_policy.clone(),
        max_response_bytes: Some(MAX_MODEL_RESPONSE_BYTES),
        follow_redirects: Some(false),
        request_id: None,
    })
}

/// Parse a Google Gemini `generateContent` JSON response.
pub fn parse_gemini_response(
    response: &HttpResponseData,
    step_index: u32,
) -> YachiyoResult<ModelTurnResponse> {
    let payload: Value = serde_json::from_str(&response.body)
        .map_err(|e| YachiyoError::Protocol(format!("gemini_invalid_json: {e}")))?;

    let candidate = payload
        .get("candidates")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .ok_or_else(|| YachiyoError::Protocol("gemini_missing_candidates".into()))?;

    let parts = candidate
        .get("content")
        .and_then(|c| c.get("parts"))
        .and_then(Value::as_array)
        .ok_or_else(|| YachiyoError::Protocol("gemini_missing_parts".into()))?;

    let mut text_parts = Vec::new();
    let mut tool_calls = Vec::new();

    for (idx, part) in parts.iter().enumerate() {
        if let Some(t) = part.get("text").and_then(Value::as_str) {
            text_parts.push(t.to_string());
        }
        if let Some(fc) = part.get("functionCall") {
            if let Some(name) = fc.get("name").and_then(Value::as_str) {
                let args = fc
                    .get("args")
                    .map(parse_arguments_value)
                    .unwrap_or_else(|| json!({}));
                tool_calls.push(AgentToolCall {
                    id: format!("gemini-call-{step_index}-{idx}"),
                    name: name.to_string(),
                    arguments: args,
                });
            }
        }
    }

    let usage = payload
        .get("usageMetadata")
        .map(|u| {
            let input = u
                .get("promptTokenCount")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            let output = u
                .get("candidatesTokenCount")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            let total = u
                .get("totalTokenCount")
                .and_then(Value::as_u64)
                .map(|t| t as usize)
                .unwrap_or_else(|| input.saturating_add(output));
            AgentUsage {
                input_tokens: input,
                output_tokens: output,
                total_tokens: total,
            }
        })
        .unwrap_or_default();

    let finish_reason = candidate
        .get("finishReason")
        .and_then(Value::as_str)
        .map(ToString::to_string);

    Ok(ModelTurnResponse {
        text: text_parts.join("\n"),
        tool_calls,
        usage,
        finish_reason,
    })
}

/// Extract structured tool calls from local model output across:
/// - `<tool_call>{...}</tool_call>` (Qwen 3.5 / generic XML JSON)
/// - `<|call>call:NAME{...}<call|>` (Gemma 4 native tool protocol, including `<|"|>`, `<escape>`/`</escape>`, nested objects/arrays, `default_api:` prefix, and unclosed trailing calls)
/// - `<start_function_call>call:NAME{...}<end_function_call>` (FunctionGemma)
pub fn parse_local_tool_calls(raw: &str, step_index: u32) -> (String, Vec<AgentToolCall>) {
    let (xml_text, xml_calls) = parse_xml_local_tool_calls(raw, step_index);
    if !xml_calls.is_empty() {
        return (xml_text, xml_calls);
    }

    let (g4_text, g4_calls) = parse_delimited_gemma_calls(
        raw,
        step_index,
        "<|call>",
        "<call|>",
    );
    if !g4_calls.is_empty() {
        return (g4_text, g4_calls);
    }

    let (fg_text, fg_calls) = parse_delimited_gemma_calls(
        raw,
        step_index,
        "<start_function_call>",
        "<end_function_call>",
    );
    if !fg_calls.is_empty() {
        return (fg_text, fg_calls);
    }

    (raw.trim().to_string(), Vec::new())
}

fn parse_xml_local_tool_calls(raw: &str, step_index: u32) -> (String, Vec<AgentToolCall>) {
    let mut text_out = String::new();
    let mut calls = Vec::new();
    let mut cursor = raw;

    while let Some(start) = cursor.find("<tool_call>") {
        text_out.push_str(&cursor[..start]);
        let after_open = &cursor[start + "<tool_call>".len()..];
        let Some(end) = after_open.find("</tool_call>") else {
            text_out.push_str(&cursor[start..]);
            return (text_out.trim().to_string(), calls);
        };
        let inner = strip_code_fences(after_open[..end].trim());
        let cleaned = strip_trailing_commas(inner);
        if let Ok(parsed) = serde_json::from_str::<Value>(&cleaned) {
            if let Some(name) = parsed.get("name").and_then(Value::as_str) {
                let args = parsed
                    .get("arguments")
                    .or_else(|| parsed.get("parameters"))
                    .map(parse_arguments_value)
                    .unwrap_or_else(|| json!({}));
                calls.push(AgentToolCall {
                    id: format!("local-call-{step_index}-{}", calls.len()),
                    name: name.to_string(),
                    arguments: args,
                });
            }
        }
        cursor = &after_open[end + "</tool_call>".len()..];
    }

    text_out.push_str(cursor);
    (text_out.trim().to_string(), calls)
}

const GEMMA4_STR_DELIM: &str = "<|\"|>";
const GEMMA4_ESC_OPEN: &str = "<escape>";
const GEMMA4_ESC_CLOSE: &str = "</escape>";
const GEMMA4_MAX_DEPTH: usize = 16;

fn parse_delimited_gemma_calls(
    raw: &str,
    step_index: u32,
    open_tag: &str,
    close_tag: &str,
) -> (String, Vec<AgentToolCall>) {
    let bytes = raw.as_bytes();
    let open = open_tag.as_bytes();
    let close = close_tag.as_bytes();
    let mut text_out = String::new();
    let mut calls = Vec::new();
    let mut cursor = 0usize;
    let mut scan = 0usize;

    while scan < bytes.len() {
        let Some(rel_open) = find_ascii_ci(&bytes[scan..], open) else {
            break;
        };
        let open_idx = scan + rel_open;
        let mut p = skip_ascii_ws(raw, open_idx + open.len());
        if bytes.len().saturating_sub(p) < 5 || !bytes[p..p + 5].eq_ignore_ascii_case(b"call:") {
            scan = open_idx + open.len();
            continue;
        }
        p += 5;
        let name_start = p;
        while p < bytes.len() && bytes[p] != b'{' && !bytes[p].is_ascii_whitespace() {
            p += 1;
        }
        let raw_name = &raw[name_start..p];
        p = skip_ascii_ws(raw, p);
        if p >= bytes.len()
            || bytes[p] != b'{'
            || raw_name.is_empty()
            || raw_name.len() > 120
            || !raw_name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
        {
            scan = open_idx + open.len();
            continue;
        }

        let brace_start = p;
        let (parsed_opt, span_end) = if let Some(brace_end) =
            find_gemma_matching_brace(raw, brace_start)
        {
            let after_brace = skip_ascii_ws(raw, brace_end + 1);
            if bytes.len().saturating_sub(after_brace) >= close.len()
                && bytes[after_brace..after_brace + close.len()].eq_ignore_ascii_case(close)
            {
                (
                    parse_gemma_object_literal(&raw[brace_start..=brace_end]),
                    after_brace + close.len(),
                )
            } else if after_brace >= bytes.len()
                || (bytes.len().saturating_sub(after_brace) >= open.len()
                    && bytes[after_brace..after_brace + open.len()].eq_ignore_ascii_case(open))
            {
                (
                    parse_gemma_object_literal(&raw[brace_start..=brace_end]),
                    after_brace,
                )
            } else {
                scan = open_idx + open.len();
                continue;
            }
        } else if let Some(balanced) = balance_unclosed_gemma_object(&raw[brace_start..], 4) {
            (parse_gemma_object_literal(&balanced), raw.len())
        } else {
            scan = open_idx + open.len();
            continue;
        };

        scan = span_end;
        let Some(args) = parsed_opt else {
            continue;
        };
        let resolved_name = raw_name.strip_prefix("default_api:").unwrap_or(raw_name);
        if resolved_name.is_empty() {
            continue;
        }

        text_out.push_str(&raw[cursor..open_idx]);
        calls.push(AgentToolCall {
            id: format!("local-call-{step_index}-{}", calls.len()),
            name: resolved_name.to_string(),
            arguments: args,
        });
        cursor = span_end;
    }

    text_out.push_str(&raw[cursor..]);
    (text_out.trim().to_string(), calls)
}

fn find_ascii_ci(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    let first = needle[0].to_ascii_lowercase();
    for i in 0..=haystack.len() - needle.len() {
        if haystack[i].to_ascii_lowercase() == first
            && haystack[i..i + needle.len()].eq_ignore_ascii_case(needle)
        {
            return Some(i);
        }
    }
    None
}

fn skip_ascii_ws(s: &str, mut idx: usize) -> usize {
    let bytes = s.as_bytes();
    while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
        idx += 1;
    }
    idx
}

fn find_gemma_escape_close(s: &str, start: usize) -> Option<(usize, usize)> {
    let tail = &s[start..];
    match (tail.find(GEMMA4_ESC_OPEN), tail.find(GEMMA4_ESC_CLOSE)) {
        (Some(a), Some(b)) if a <= b => Some((start + a, GEMMA4_ESC_OPEN.len())),
        (Some(_), Some(b)) => Some((start + b, GEMMA4_ESC_CLOSE.len())),
        (Some(a), None) => Some((start + a, GEMMA4_ESC_OPEN.len())),
        (None, Some(b)) => Some((start + b, GEMMA4_ESC_CLOSE.len())),
        (None, None) => None,
    }
}

fn scan_gemma_quoted_end(s: &str, start: usize, quote: u8) -> Option<usize> {
    let bytes = s.as_bytes();
    if start >= bytes.len() || bytes[start] != quote {
        return None;
    }
    let mut i = start + 1;
    let mut esc = false;
    while i < bytes.len() {
        let b = bytes[i];
        if esc {
            esc = false;
        } else if b == b'\\' {
            esc = true;
        } else if b == quote {
            return Some(i + 1);
        }
        i += 1;
    }
    None
}

fn find_gemma_matching_brace(text: &str, open_brace: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    if open_brace >= bytes.len() || bytes[open_brace] != b'{' {
        return None;
    }
    let mut depth = 0usize;
    let mut i = open_brace;
    while i < bytes.len() {
        if text[i..].starts_with(GEMMA4_STR_DELIM) {
            let start = i + GEMMA4_STR_DELIM.len();
            let end = text[start..].find(GEMMA4_STR_DELIM)?;
            i = start + end + GEMMA4_STR_DELIM.len();
            continue;
        }
        if text[i..].starts_with(GEMMA4_ESC_OPEN) {
            let start = i + GEMMA4_ESC_OPEN.len();
            let (end, clen) = find_gemma_escape_close(text, start)?;
            i = end + clen;
            continue;
        }
        let b = bytes[i];
        if b == b'"' || b == b'\'' {
            i = scan_gemma_quoted_end(text, i, b)?;
            continue;
        }
        if b == b'{' {
            depth += 1;
        } else if b == b'}' {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

fn balance_unclosed_gemma_object(input: &str, max_missing: usize) -> Option<String> {
    let bytes = input.as_bytes();
    if bytes.first() != Some(&b'{') {
        return None;
    }
    let mut stack = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if input[i..].starts_with(GEMMA4_STR_DELIM) {
            let start = i + GEMMA4_STR_DELIM.len();
            let end = input[start..].find(GEMMA4_STR_DELIM)?;
            i = start + end + GEMMA4_STR_DELIM.len();
            continue;
        }
        if input[i..].starts_with(GEMMA4_ESC_OPEN) {
            let start = i + GEMMA4_ESC_OPEN.len();
            let (end, clen) = find_gemma_escape_close(input, start)?;
            i = end + clen;
            continue;
        }
        let b = bytes[i];
        if b == b'"' || b == b'\'' {
            i = scan_gemma_quoted_end(input, i, b)?;
            continue;
        }
        match b {
            b'{' => stack.push('}'),
            b'[' => stack.push(']'),
            b'}' | b']' => {
                if stack.last() == Some(&(b as char)) {
                    stack.pop();
                } else {
                    return None;
                }
            }
            _ => {}
        }
        i += 1;
    }
    if stack.is_empty() || stack.len() > max_missing {
        return None;
    }
    let base = input.trim_end().trim_end_matches(',').trim_end();
    let mut out = String::with_capacity(base.len() + stack.len());
    out.push_str(base);
    while let Some(c) = stack.pop() {
        out.push(c);
    }
    Some(out)
}

fn parse_gemma_object_literal(input: &str) -> Option<Value> {
    let mut parser = GemmaLiteralParser { input, cursor: 0 };
    parser.skip_ws();
    let val = parser.parse_object(0)?;
    parser.skip_ws();
    if parser.cursor == input.len() {
        Some(val)
    } else {
        None
    }
}

struct GemmaLiteralParser<'a> {
    input: &'a str,
    cursor: usize,
}

impl<'a> GemmaLiteralParser<'a> {
    fn skip_ws(&mut self) {
        self.cursor = skip_ascii_ws(self.input, self.cursor);
    }

    fn peek(&self) -> Option<u8> {
        self.input.as_bytes().get(self.cursor).copied()
    }

    fn parse_object(&mut self, depth: usize) -> Option<Value> {
        if depth > GEMMA4_MAX_DEPTH || self.peek() != Some(b'{') {
            return None;
        }
        self.cursor += 1;
        let mut map = serde_json::Map::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.cursor += 1;
            return Some(Value::Object(map));
        }
        while self.cursor < self.input.len() {
            self.skip_ws();
            if self.peek() == Some(b'}') {
                self.cursor += 1;
                return Some(Value::Object(map));
            }
            let key = self.read_key()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return None;
            }
            self.cursor += 1;
            self.skip_ws();
            let val = self.parse_value(depth + 1)?;
            map.insert(key, val);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.cursor += 1,
                Some(b'}') => {
                    self.cursor += 1;
                    return Some(Value::Object(map));
                }
                _ => return None,
            }
        }
        None
    }

    fn parse_array(&mut self, depth: usize) -> Option<Value> {
        if depth > GEMMA4_MAX_DEPTH || self.peek() != Some(b'[') {
            return None;
        }
        self.cursor += 1;
        let mut arr = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.cursor += 1;
            return Some(Value::Array(arr));
        }
        while self.cursor < self.input.len() {
            self.skip_ws();
            if self.peek() == Some(b']') {
                self.cursor += 1;
                return Some(Value::Array(arr));
            }
            arr.push(self.parse_value(depth + 1)?);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.cursor += 1,
                Some(b']') => {
                    self.cursor += 1;
                    return Some(Value::Array(arr));
                }
                _ => return None,
            }
        }
        None
    }

    fn parse_value(&mut self, depth: usize) -> Option<Value> {
        if depth > GEMMA4_MAX_DEPTH {
            return None;
        }
        self.skip_ws();
        let rest = &self.input[self.cursor..];
        if rest.is_empty() {
            return None;
        }
        if rest.starts_with(GEMMA4_STR_DELIM) {
            return Some(Value::String(self.read_gemma4_str()?));
        }
        if rest.starts_with(GEMMA4_ESC_OPEN) {
            return Some(Value::String(self.read_escape_str()?));
        }
        match self.peek()? {
            b'"' => Some(Value::String(self.read_json_str()?)),
            b'{' => self.parse_object(depth + 1),
            b'[' => self.parse_array(depth + 1),
            _ => {
                let start = self.cursor;
                let bytes = self.input.as_bytes();
                while self.cursor < bytes.len()
                    && !matches!(bytes[self.cursor], b',' | b'}' | b']')
                    && !bytes[self.cursor].is_ascii_whitespace()
                {
                    self.cursor += 1;
                }
                match &self.input[start..self.cursor] {
                    "true" | "True" => Some(Value::Bool(true)),
                    "false" | "False" => Some(Value::Bool(false)),
                    "null" | "None" => Some(Value::Null),
                    num => serde_json::from_str::<serde_json::Number>(num)
                        .ok()
                        .map(Value::Number),
                }
            }
        }
    }

    fn read_key(&mut self) -> Option<String> {
        let rest = &self.input[self.cursor..];
        if rest.starts_with(GEMMA4_STR_DELIM) {
            return self.read_gemma4_str();
        }
        if rest.starts_with(GEMMA4_ESC_OPEN) {
            return self.read_escape_str();
        }
        if self.peek() == Some(b'"') {
            return self.read_json_str();
        }
        let start = self.cursor;
        let bytes = self.input.as_bytes();
        while self.cursor < bytes.len()
            && bytes[self.cursor] != b':'
            && !bytes[self.cursor].is_ascii_whitespace()
        {
            self.cursor += 1;
        }
        let key = &self.input[start..self.cursor];
        if !key.is_empty()
            && key.len() <= 120
            && key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        {
            Some(key.to_owned())
        } else {
            None
        }
    }

    fn read_gemma4_str(&mut self) -> Option<String> {
        let start = self.cursor + GEMMA4_STR_DELIM.len();
        let rel = self.input[start..].find(GEMMA4_STR_DELIM)?;
        let out = self.input[start..start + rel].to_owned();
        self.cursor = start + rel + GEMMA4_STR_DELIM.len();
        Some(out)
    }

    fn read_escape_str(&mut self) -> Option<String> {
        let start = self.cursor + GEMMA4_ESC_OPEN.len();
        let (close_idx, close_len) = find_gemma_escape_close(self.input, start)?;
        let out = self.input[start..close_idx].to_owned();
        self.cursor = close_idx + close_len;
        Some(out)
    }

    fn read_json_str(&mut self) -> Option<String> {
        let end = scan_gemma_quoted_end(self.input, self.cursor, b'"')?;
        let parsed = serde_json::from_str::<String>(&self.input[self.cursor..end]).ok()?;
        self.cursor = end;
        Some(parsed)
    }
}

fn strip_code_fences(input: &str) -> &str {
    let trimmed = input.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let body = rest
            .find('\n')
            .map(|idx| &rest[idx + 1..])
            .unwrap_or(rest);
        body.trim().strip_suffix("```").unwrap_or(body).trim()
    } else {
        trimmed
    }
}

fn strip_trailing_commas(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut in_string = false;
    let mut escaped = false;
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        if in_string {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if ch == '"' {
            in_string = true;
            out.push(ch);
            i += 1;
            continue;
        }
        if ch == ',' {
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if j < chars.len() && (chars[j] == '}' || chars[j] == ']') {
                i += 1;
                continue;
            }
        }
        out.push(ch);
        i += 1;
    }
    out
}

#[cfg(test)]
mod local_gemma4_tool_tests {
    use super::*;

    #[test]
    fn parses_gemma4_and_function_gemma_calls_in_headless_local_runtime() {
        let raw = concat!(
            "Inspecting file. ",
            "<|call>call:default_api:workspace_read{",
            "path:<|\"|>notes/{draft}.md<|\"|>,",
            "options:{encoding:<escape>utf-8</escape>,lines:[1,20]}",
            "}<call|>",
            " Done."
        );
        let (text, calls) = parse_local_tool_calls(raw, 2);
        assert_eq!(text, "Inspecting file.  Done.");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].id, "local-call-2-0");
        assert_eq!(calls[0].name, "workspace_read");
        assert_eq!(
            calls[0].arguments,
            json!({
                "path": "notes/{draft}.md",
                "options": { "encoding": "utf-8", "lines": [1, 20] }
            })
        );

        // Unclosed trailing Gemma 4 call recovers cleanly on headless truncation.
        let trunc = "Reading <|call>call:workspace_read{path:<|\"|>a.txt<|\"|>,meta:{ok:true";
        let (t2, c2) = parse_local_tool_calls(trunc, 3);
        assert_eq!(t2, "Reading");
        assert_eq!(c2.len(), 1);
        assert_eq!(c2[0].name, "workspace_read");
        assert_eq!(c2[0].arguments, json!({"path": "a.txt", "meta": {"ok": true}}));
    }
}
