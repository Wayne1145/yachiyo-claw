//! Unified Tool Broker Policy, Approval, Per-Key Async Serialization & Append-Only Audit Engine.
//!
//! Unifies the foreground TypeScript broker (`agent-broker.ts` / `agent-approval.ts`) and the
//! headless Android Java broker (`HeadlessToolBroker.java`) into a single deterministic policy
//! boundary with strict cancellation cleanup.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::future::Future;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::Instant;

use async_trait::async_trait;
use parking_lot::Mutex as SyncMutex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;
use yachiyo_types::agent::{
    ToolApprovalDecision, ToolApprovalRequest, ToolAuditEntry, ToolPolicyEvalRequest,
    ToolPolicyEvalResult, ToolRiskTier,
};
use yachiyo_types::host::DeviceToolHost;
use yachiyo_types::{YachiyoError, YachiyoResult};

use crate::transport::{now_ms, sanitize_error_text, CancellationToken};

const MAX_IN_MEMORY_AUDIT_ENTRIES: usize = 2_000;

/// Built-in tools allowed to execute headlessly when `internal_tools_enabled` is true.
const HEADLESS_BUILTIN_TOOLS: &[&str] = &[
    "time_now",
    "device_info",
    "workspace_list",
    "workspace_read",
    "workspace_write",
    "web_fetch",
    "web_search",
    "memory_search",
];

/// Deterministic canonical JSON representation (RFC-8785-like sorted keys) matching
/// `canonicalAgentJson` in `src/renderer/mobile/agent-broker.ts`.
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string()),
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let sorted: BTreeMap<&String, &Value> = map.iter().collect();
            let parts: Vec<String> = sorted
                .into_iter()
                .map(|(k, v)| {
                    let key = serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_string());
                    format!("{key}:{}", canonical_json(v))
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

/// Compute lowercase 64-hex SHA-256 digest of canonicalized tool arguments.
pub fn parameter_digest(arguments: &Value) -> String {
    let canonical = canonical_json(arguments);
    let mut hasher = Sha256::new();
    hasher.update(canonical.as_bytes());
    hex::encode(hasher.finalize())
}

/// Detect dangerous shell commands matching `assessShellRisk` in `agent-approval.ts`.
pub fn is_dangerous_shell_command(command: &str) -> bool {
    let lowered = command.to_ascii_lowercase();
    let segments = lowered.split([';', '&', '|', '`', '$', '(', ')', '\n']);

    for raw_seg in segments {
        let mut tokens = raw_seg.split_whitespace().peekable();
        // Skip optional busybox / toybox prefix.
        if let Some(&first) = tokens.peek() {
            if first == "busybox" || first == "toybox" {
                tokens.next();
            }
        }
        let Some(cmd) = tokens.next() else {
            continue;
        };
        let rest: Vec<&str> = tokens.collect();

        let dangerous = match cmd {
            "rm" | "rmdir" | "unlink" | "truncate" | "reboot" | "shutdown" | "wipe" | "mkfs"
            | "mv" | "setprop" | "chmod" | "chown" | "mount" | "iptables" | "curl" | "wget" => true,
            "dd" => rest.iter().any(|t| t.starts_with("if=")),
            "cp" => rest
                .iter()
                .any(|t| t.contains("/data") || t.contains("/system")),
            "sed" => rest.contains(&"-i"),
            "pm" => matches!(
                rest.first().copied(),
                Some("install" | "uninstall" | "disable" | "clear")
            ),
            "settings" => matches!(rest.first().copied(), Some("put" | "delete")),
            "content" => matches!(rest.first().copied(), Some("insert" | "update" | "delete")),
            "am" => matches!(rest.first().copied(), Some("force-stop")),
            "sh" | "bash" => rest.contains(&"-c"),
            _ => false,
        };
        if dangerous {
            return true;
        }
    }
    false
}

fn risk_rank(tier: ToolRiskTier) -> u8 {
    match tier {
        ToolRiskTier::ReadOnly => 0,
        ToolRiskTier::WorkspaceWrite => 1,
        ToolRiskTier::ExternalNetwork => 2,
        ToolRiskTier::PrivilegedDevice => 3,
    }
}

/// Infer the minimum required `ToolRiskTier` from tool name and arguments.
pub fn infer_tool_risk_tier(tool_name: &str, arguments: &Value) -> ToolRiskTier {
    let lower = tool_name.trim().to_ascii_lowercase();

    // Known read-only tools.
    if matches!(
        lower.as_str(),
        "time_now"
            | "device_info"
            | "workspace_list"
            | "workspace_read"
            | "memory_search"
            | "device.screen.observe"
            | "device.ui.find"
            | "device.app.list"
            | "device.status.read"
            | "device.clipboard.read"
            | "device.notification.list"
            | "device.file.read"
            | "agent.schedule.list"
            | "mcp_list_tools"
    ) {
        return ToolRiskTier::ReadOnly;
    }

    // Workspace write tools.
    if matches!(
        lower.as_str(),
        "workspace_write"
            | "workspace_delete"
            | "workspace_mkdir"
            | "memory_upsert"
            | "device.file.write"
    ) {
        return ToolRiskTier::WorkspaceWrite;
    }

    // External network / MCP tools.
    if matches!(lower.as_str(), "web_fetch" | "web_search")
        || lower.starts_with("mcp__")
        || lower.starts_with("mcp:")
        || lower.starts_with("mcp.")
        || lower.starts_with("http_")
    {
        return ToolRiskTier::ExternalNetwork;
    }

    // Privileged shell / device control tools (and explicit foreground handoff).
    if matches!(
        lower.as_str(),
        "foreground_required"
            | "device.shell.exec"
            | "shell_exec"
            | "device.ui.tap"
            | "device.ui.long_press"
            | "device.ui.swipe"
            | "device.ui.type_text"
            | "device.navigation.back"
            | "device.navigation.home"
            | "device.navigation.recents"
            | "device.app.launch"
            | "device.clipboard.write"
            | "device.quick_setting.set"
            | "agent.schedule.create"
            | "agent.schedule.cancel"
    ) || lower.starts_with("device.")
        || lower.starts_with("root_")
        || lower.starts_with("shizuku_")
        || lower.starts_with("android.companion.")
    {
        return ToolRiskTier::PrivilegedDevice;
    }

    // Inspect command argument if a custom tool looks shell-like.
    if let Some(cmd) = arguments.get("command").and_then(Value::as_str) {
        if is_dangerous_shell_command(cmd) {
            return ToolRiskTier::PrivilegedDevice;
        }
    }

    // Default-conservative: unknown tools default to PrivilegedDevice unless explicitly declared.
    ToolRiskTier::PrivilegedDevice
}

/// Resolve effective risk tier: allows callers to elevate risk (or declare tier for custom tools),
/// while preventing privilege downgrade of known privileged/mutating tools.
pub fn resolve_tool_risk_tier(
    tool_name: &str,
    arguments: &Value,
    declared: Option<ToolRiskTier>,
) -> ToolRiskTier {
    let lower = tool_name.trim().to_ascii_lowercase();
    let is_known_privileged = matches!(
        lower.as_str(),
        "foreground_required"
            | "device.shell.exec"
            | "shell_exec"
            | "device.ui.tap"
            | "device.ui.long_press"
            | "device.ui.swipe"
            | "device.ui.type_text"
            | "device.app.launch"
            | "device.clipboard.write"
            | "device.quick_setting.set"
    ) || lower.starts_with("root_")
        || lower.starts_with("shizuku_");

    if is_known_privileged {
        return ToolRiskTier::PrivilegedDevice;
    }

    let inferred = infer_tool_risk_tier(tool_name, arguments);
    match declared {
        Some(requested) => {
            // If tool is known built-in/device/MCP, never allow lowering below inferred tier.
            let is_known = HEADLESS_BUILTIN_TOOLS.contains(&lower.as_str())
                || lower.starts_with("device.")
                || lower.starts_with("mcp__")
                || lower.starts_with("mcp:")
                || lower.starts_with("mcp.");
            if is_known {
                if risk_rank(requested) >= risk_rank(inferred) {
                    requested
                } else {
                    inferred
                }
            } else {
                // Unknown custom tool: respect caller's explicit risk tier unless command is dangerous.
                if arguments
                    .get("command")
                    .and_then(Value::as_str)
                    .map(is_dangerous_shell_command)
                    .unwrap_or(false)
                {
                    ToolRiskTier::PrivilegedDevice
                } else {
                    requested
                }
            }
        }
        None => inferred,
    }
}

fn is_internal_tool(tool_name: &str) -> bool {
    let lower = tool_name.trim().to_ascii_lowercase();
    lower.starts_with("workspace_") || lower.starts_with("web_")
}

fn is_valid_tool_name(tool_name: &str) -> bool {
    let trimmed = tool_name.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 160
        && !trimmed.chars().any(|c| c == '\0' || c.is_control())
}

/// Async approval resolver used by `ToolBroker` when a tool call requires user consent.
#[async_trait]
pub trait ApprovalResolver: Send + Sync {
    async fn request_approval(
        &self,
        request: &ToolApprovalRequest,
    ) -> YachiyoResult<ToolApprovalDecision>;
}

/// Default deny approval resolver (safe default for headless or detached runtimes).
pub struct DenyApprovalResolver;

#[async_trait]
impl ApprovalResolver for DenyApprovalResolver {
    async fn request_approval(
        &self,
        _request: &ToolApprovalRequest,
    ) -> YachiyoResult<ToolApprovalDecision> {
        Ok(ToolApprovalDecision::Deny)
    }
}

/// Adapter bridging the synchronous JNI `DeviceToolHost::request_approval` onto Tokio's blocking pool.
pub struct HostApprovalResolver {
    host: Arc<dyn DeviceToolHost>,
}

impl HostApprovalResolver {
    pub fn new(host: Arc<dyn DeviceToolHost>) -> Self {
        Self { host }
    }
}

#[async_trait]
impl ApprovalResolver for HostApprovalResolver {
    async fn request_approval(
        &self,
        request: &ToolApprovalRequest,
    ) -> YachiyoResult<ToolApprovalDecision> {
        let host = self.host.clone();
        let req = request.clone();
        tokio::task::spawn_blocking(move || host.request_approval(&req))
            .await
            .map_err(|e| YachiyoError::Internal(format!("approval_task_join_failed: {e}")))?
    }
}

/// Per-key async mutex table using weak references so idle keys are reclaimed automatically.
#[derive(Default)]
struct KeyedAsyncLocks {
    locks: SyncMutex<HashMap<String, Weak<AsyncMutex<()>>>>,
}

impl KeyedAsyncLocks {
    fn lock_for(&self, key: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self.locks.lock();
        if let Some(existing) = map.get(key).and_then(Weak::upgrade) {
            return existing;
        }
        // Opportunistically prune dead weak entries when map grows.
        if map.len() > 128 {
            map.retain(|_, weak| weak.strong_count() > 0);
        }
        let created = Arc::new(AsyncMutex::new(()));
        map.insert(key.to_string(), Arc::downgrade(&created));
        created
    }
}

/// Execution context passed into `ToolBroker::execute_guarded`.
#[derive(Clone)]
pub struct ToolExecutionContext {
    pub execution_id: String,
    pub conversation_id: String,
    pub tool_name: String,
    pub arguments: Value,
    pub declared_risk_tier: Option<ToolRiskTier>,
    pub headless: bool,
    pub internal_tools_enabled: bool,
    pub remember_conversation_grant: bool,
    pub cancel: CancellationToken,
    pub deadline_ms: Option<i64>,
}

/// Unified Tool Broker enforcing risk tiers, per-key async mutex serialization,
/// cancellation-safe approvals, and append-only audit records.
pub struct ToolBroker {
    locks: KeyedAsyncLocks,
    /// Conversation-wide grants keyed by `(conversation_id, tool_name)`.
    conversation_grants: SyncMutex<HashSet<(String, String)>>,
    /// Append-only in-memory audit ledger.
    audit_entries: SyncMutex<Vec<ToolAuditEntry>>,
    /// Optional JSONL audit file path (`audit-v1.jsonl`).
    audit_file_path: Option<PathBuf>,
}

impl Default for ToolBroker {
    fn default() -> Self {
        Self::new(None)
    }
}

impl ToolBroker {
    pub fn new(audit_file_path: Option<PathBuf>) -> Self {
        Self {
            locks: KeyedAsyncLocks::default(),
            conversation_grants: SyncMutex::new(HashSet::new()),
            audit_entries: SyncMutex::new(Vec::new()),
            audit_file_path,
        }
    }

    pub fn audit_file_path(&self) -> Option<&Path> {
        self.audit_file_path.as_deref()
    }

    /// Return a snapshot of all recorded audit entries in chronological order.
    pub fn audit_entries(&self) -> Vec<ToolAuditEntry> {
        self.audit_entries.lock().clone()
    }

    /// Check whether a conversation-wide grant currently exists for `(conversation_id, tool_name)`.
    pub fn has_conversation_grant(&self, conversation_id: &str, tool_name: &str) -> bool {
        self.conversation_grants
            .lock()
            .contains(&(conversation_id.to_string(), tool_name.to_string()))
    }

    /// Explicitly revoke all conversation-wide grants for a conversation (e.g., on reset/cancel).
    pub fn revoke_conversation_grants(&self, conversation_id: &str) {
        self.conversation_grants
            .lock()
            .retain(|(conv, _)| conv != conversation_id);
    }

    fn grant_conversation(&self, conversation_id: &str, tool_name: &str) {
        self.conversation_grants
            .lock()
            .insert((conversation_id.to_string(), tool_name.to_string()));
    }

    /// Build a deterministic parameter-bound approval key.
    pub fn approval_key(conversation_id: &str, tool_name: &str, arguments: &Value) -> String {
        let digest = parameter_digest(arguments);
        format!("{conversation_id}:{tool_name}:{}", &digest[..16])
    }

    /// Evaluate tool policy synchronously (also exposed via `AgentEngine::evaluate_tool_policy`).
    pub fn evaluate_policy(&self, req: &ToolPolicyEvalRequest) -> ToolPolicyEvalResult {
        let approval_key = Self::approval_key(&req.conversation_id, &req.tool_name, &req.arguments);
        if !is_valid_tool_name(&req.tool_name) {
            return ToolPolicyEvalResult {
                allowed: false,
                requires_approval: false,
                foreground_required: false,
                risk_tier: ToolRiskTier::PrivilegedDevice,
                reason: Some("tool_name_invalid".to_string()),
                approval_key,
            };
        }

        let lower = req.tool_name.trim().to_ascii_lowercase();
        let risk_tier = resolve_tool_risk_tier(&req.tool_name, &req.arguments, req.risk_tier);

        // Explicit foreground handoff tool always pauses for foreground interaction.
        if lower == "foreground_required" {
            return ToolPolicyEvalResult {
                allowed: false,
                requires_approval: false,
                foreground_required: true,
                risk_tier: ToolRiskTier::PrivilegedDevice,
                reason: Some("foreground_required".to_string()),
                approval_key,
            };
        }

        // Respect internal tool toggle (workspace_* / web_*).
        if !req.internal_tools_enabled && is_internal_tool(&lower) {
            return ToolPolicyEvalResult {
                allowed: false,
                requires_approval: false,
                foreground_required: false,
                risk_tier,
                reason: Some("headless_internal_tools_disabled".to_string()),
                approval_key,
            };
        }

        if req.headless {
            // Headless runs cannot prompt for UI approval or execute privileged device actions.
            if risk_tier == ToolRiskTier::PrivilegedDevice {
                return ToolPolicyEvalResult {
                    allowed: false,
                    requires_approval: true,
                    foreground_required: true,
                    risk_tier,
                    reason: Some("privileged_device_requires_foreground".to_string()),
                    approval_key,
                };
            }

            let is_headless_safe = HEADLESS_BUILTIN_TOOLS.contains(&lower.as_str())
                || lower.starts_with("mcp__")
                || lower.starts_with("mcp:")
                || lower.starts_with("mcp.")
                || req.risk_tier.is_some();

            if !is_headless_safe {
                return ToolPolicyEvalResult {
                    allowed: false,
                    requires_approval: true,
                    foreground_required: true,
                    risk_tier,
                    reason: Some("headless_tool_unknown".to_string()),
                    approval_key,
                };
            }

            return ToolPolicyEvalResult {
                allowed: true,
                requires_approval: false,
                foreground_required: false,
                risk_tier,
                reason: None,
                approval_key,
            };
        }

        // Foreground policy evaluation.
        match risk_tier {
            ToolRiskTier::ReadOnly => ToolPolicyEvalResult {
                allowed: true,
                requires_approval: false,
                foreground_required: false,
                risk_tier,
                reason: None,
                approval_key,
            },
            ToolRiskTier::WorkspaceWrite
            | ToolRiskTier::ExternalNetwork
            | ToolRiskTier::PrivilegedDevice => {
                let has_grant = self.has_conversation_grant(&req.conversation_id, &req.tool_name);
                // Dangerous shell commands still require per-call confirmation unless explicitly granted.
                ToolPolicyEvalResult {
                    allowed: true,
                    requires_approval: !has_grant,
                    foreground_required: false,
                    risk_tier,
                    reason: if has_grant {
                        Some("approved_for_conversation".to_string())
                    } else {
                        Some("approval_required".to_string())
                    },
                    approval_key,
                }
            }
        }
    }

    /// Record a structured append-only audit entry in memory and (if configured) on disk.
    pub fn record_audit(&self, entry: ToolAuditEntry) {
        {
            let mut ledger = self.audit_entries.lock();
            if ledger.len() >= MAX_IN_MEMORY_AUDIT_ENTRIES {
                let drop_count = ledger.len() + 1 - MAX_IN_MEMORY_AUDIT_ENTRIES;
                ledger.drain(0..drop_count);
            }
            ledger.push(entry.clone());
        }

        if let Some(ref path) = self.audit_file_path {
            if let Err(err) = append_audit_jsonl(path, &entry) {
                log::warn!("failed to append audit jsonl at {}: {}", path.display(), err);
            }
        }
    }

    /// Execute a tool call under the full unified Broker contract:
    /// 1. Evaluate policy (`headless`, risk tier, internal tool gating, conversation grants).
    /// 2. Acquire per-key async mutex (`(conversation_id, tool_name, arguments_digest)`) so
    ///    concurrent duplicate calls strictly serialize.
    /// 3. Run cancellation-safe approval gate when `requires_approval == true`.
    ///    NEVER persists `AllowConversation` if cancelled before or during approval!
    /// 4. Execute tool closure raced with cooperative cancellation & deadline.
    /// 5. Append structured audit entry for EVERY outcome (allowed/denied/cancelled/failed/foreground).
    pub async fn execute_guarded<T, F, Fut>(
        &self,
        ctx: &ToolExecutionContext,
        approval_resolver: Option<&dyn ApprovalResolver>,
        action: F,
    ) -> YachiyoResult<T>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = YachiyoResult<T>>,
    {
        let started = Instant::now();
        let digest = parameter_digest(&ctx.arguments);

        // Lock per (conversation_id, tool_name, digest) so overlapping calls serialize cleanly.
        let lock_key = format!(
            "{}\0{}\0{}",
            ctx.conversation_id, ctx.tool_name, digest
        );
        let key_mutex = self.locks.lock_for(&lock_key);
        let _guard = key_mutex.lock().await;

        let policy_req = ToolPolicyEvalRequest {
            conversation_id: ctx.conversation_id.clone(),
            tool_name: ctx.tool_name.clone(),
            arguments: ctx.arguments.clone(),
            risk_tier: ctx.declared_risk_tier,
            headless: ctx.headless,
            internal_tools_enabled: ctx.internal_tools_enabled,
        };
        let policy = self.evaluate_policy(&policy_req);

        // Check cooperative cancellation before taking any action.
        if ctx.cancel.is_cancelled() {
            self.record_audit(self.make_audit(
                ctx,
                policy.risk_tier,
                "cancelled",
                false,
                started.elapsed().as_millis() as u64,
                Some("agent_action_cancelled".to_string()),
                digest,
            ));
            return Err(YachiyoError::Cancelled("agent_action_cancelled".into()));
        }

        // Check deadline before dispatching.
        if let Some(deadline_ms) = ctx.deadline_ms {
            if now_ms() >= deadline_ms {
                self.record_audit(self.make_audit(
                    ctx,
                    policy.risk_tier,
                    "timeout",
                    false,
                    started.elapsed().as_millis() as u64,
                    Some("agent_action_deadline_exceeded".to_string()),
                    digest,
                ));
                return Err(YachiyoError::Timeout(
                    "agent_action_deadline_exceeded".into(),
                ));
            }
        }

        if policy.foreground_required {
            let reason = policy
                .reason
                .unwrap_or_else(|| "foreground_required".to_string());
            self.record_audit(self.make_audit(
                ctx,
                policy.risk_tier,
                "foreground_required",
                false,
                started.elapsed().as_millis() as u64,
                Some(reason.clone()),
                digest,
            ));
            return Err(YachiyoError::ForegroundRequired(reason));
        }

        if !policy.allowed {
            let reason = policy.reason.unwrap_or_else(|| "policy_denied".to_string());
            self.record_audit(self.make_audit(
                ctx,
                policy.risk_tier,
                "denied",
                false,
                started.elapsed().as_millis() as u64,
                Some(reason.clone()),
                digest,
            ));
            return Err(YachiyoError::PolicyDenied(reason));
        }

        // Approval gate (foreground mutating / external / privileged tools without prior grant).
        let decision_label = if policy.requires_approval {
            let Some(resolver) = approval_resolver else {
                self.record_audit(self.make_audit(
                    ctx,
                    policy.risk_tier,
                    "denied",
                    false,
                    started.elapsed().as_millis() as u64,
                    Some("approval_resolver_unavailable".to_string()),
                    digest,
                ));
                return Err(YachiyoError::PolicyDenied(
                    "approval_resolver_unavailable".into(),
                ));
            };

            let approval_req = ToolApprovalRequest {
                conversation_id: ctx.conversation_id.clone(),
                tool_name: ctx.tool_name.clone(),
                approval_key: policy.approval_key.clone(),
                risk_tier: policy.risk_tier,
                arguments: ctx.arguments.clone(),
                reason: policy.reason.clone(),
            };

            let approval_outcome = tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => {
                    Err(YachiyoError::Cancelled("approval_cancelled".into()))
                }
                res = resolver.request_approval(&approval_req) => res,
            };

            // CRITICAL SAFETY INVARIANT: even if the resolver returned AllowConversation in the
            // same poll tick as cancellation, NEVER persist a conversation grant after abort!
            if ctx.cancel.is_cancelled() {
                self.record_audit(self.make_audit(
                    ctx,
                    policy.risk_tier,
                    "cancelled",
                    false,
                    started.elapsed().as_millis() as u64,
                    Some("approval_cancelled".to_string()),
                    digest,
                ));
                return Err(YachiyoError::Cancelled("approval_cancelled".into()));
            }

            match approval_outcome {
                Ok(ToolApprovalDecision::AllowOnce) => "allow_once",
                Ok(ToolApprovalDecision::AllowConversation) => {
                    if ctx.remember_conversation_grant && !ctx.cancel.is_cancelled() {
                        self.grant_conversation(&ctx.conversation_id, &ctx.tool_name);
                    }
                    "allow_conversation"
                }
                Ok(ToolApprovalDecision::Deny) => {
                    self.record_audit(self.make_audit(
                        ctx,
                        policy.risk_tier,
                        "denied",
                        false,
                        started.elapsed().as_millis() as u64,
                        Some("approval_denied".to_string()),
                        digest,
                    ));
                    return Err(YachiyoError::PolicyDenied("approval_denied".into()));
                }
                Err(err) => {
                    let decision = if matches!(err, YachiyoError::Cancelled(_)) {
                        "cancelled"
                    } else {
                        "denied"
                    };
                    self.record_audit(self.make_audit(
                        ctx,
                        policy.risk_tier,
                        decision,
                        false,
                        started.elapsed().as_millis() as u64,
                        Some(sanitize_error_text(&err.to_string(), 160)),
                        digest,
                    ));
                    return Err(err);
                }
            }
        } else if self.has_conversation_grant(&ctx.conversation_id, &ctx.tool_name) {
            "allow_conversation"
        } else {
            "allowed"
        };

        // Re-check cancellation right before side-effecting dispatch.
        if ctx.cancel.is_cancelled() {
            self.record_audit(self.make_audit(
                ctx,
                policy.risk_tier,
                "cancelled",
                false,
                started.elapsed().as_millis() as u64,
                Some("agent_action_cancelled".to_string()),
                digest,
            ));
            return Err(YachiyoError::Cancelled("agent_action_cancelled".into()));
        }

        // Execute tool raced with cancellation and optional deadline.
        let exec_result = if let Some(deadline_ms) = ctx.deadline_ms {
            let remaining = (deadline_ms - now_ms()).max(0) as u64;
            if remaining == 0 {
                Err(YachiyoError::Timeout(
                    "agent_action_deadline_exceeded".into(),
                ))
            } else {
                tokio::select! {
                    biased;
                    _ = ctx.cancel.cancelled() => {
                        Err(YachiyoError::Cancelled("agent_action_cancelled".into()))
                    }
                    _ = tokio::time::sleep(std::time::Duration::from_millis(remaining)) => {
                        Err(YachiyoError::Timeout("agent_action_deadline_exceeded".into()))
                    }
                    res = action() => res,
                }
            }
        } else {
            tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => {
                    Err(YachiyoError::Cancelled("agent_action_cancelled".into()))
                }
                res = action() => res,
            }
        };

        let duration_ms = started.elapsed().as_millis() as u64;
        match exec_result {
            Ok(value) => {
                self.record_audit(self.make_audit(
                    ctx,
                    policy.risk_tier,
                    decision_label,
                    true,
                    duration_ms,
                    None,
                    digest,
                ));
                Ok(value)
            }
            Err(err) => {
                let err_decision = match &err {
                    YachiyoError::Cancelled(_) => "cancelled",
                    YachiyoError::ForegroundRequired(_) => "foreground_required",
                    YachiyoError::PolicyDenied(_) => "denied",
                    _ => decision_label,
                };
                self.record_audit(self.make_audit(
                    ctx,
                    policy.risk_tier,
                    err_decision,
                    false,
                    duration_ms,
                    Some(sanitize_error_text(&err.to_string(), 160)),
                    digest,
                ));
                Err(err)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn make_audit(
        &self,
        ctx: &ToolExecutionContext,
        risk_tier: ToolRiskTier,
        decision: &str,
        ok: bool,
        duration_ms: u64,
        error: Option<String>,
        arguments_digest: String,
    ) -> ToolAuditEntry {
        ToolAuditEntry {
            id: Uuid::new_v4().to_string(),
            timestamp_ms: now_ms(),
            execution_id: ctx.execution_id.clone(),
            conversation_id: ctx.conversation_id.clone(),
            tool_name: ctx.tool_name.clone(),
            risk_tier,
            decision: decision.to_string(),
            ok,
            duration_ms,
            error,
            arguments_digest,
        }
    }
}

fn append_audit_jsonl(path: &Path, entry: &ToolAuditEntry) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let line = serde_json::to_string(entry)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    file.write_all(line.as_bytes())?;
    file.write_all(b"\n")?;
    file.sync_all()?;
    Ok(())
}
