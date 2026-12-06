//! Unified Headless Task Runner Entrypoint for Android `WorkManager` (`YachiyoScheduleWorker`).
//!
//! Drop-in Rust replacement for `HeadlessAgentRuntime.java` + `HeadlessToolBroker.java`,
//! giving background scheduled tasks native OpenAI Chat, OpenAI/Codex Responses, Anthropic,
//! Gemini, Local Model, MCP, and Long-Term Memory support with identical safety boundaries.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};
use url::form_urlencoded;
use yachiyo_storage::StorageEngine;
use yachiyo_types::agent::{
    AgentToolCall, AgentToolDefinition, HeadlessRunRequest, HeadlessRunResult,
    HostToolCallRequest, ToolRiskTier,
};
use yachiyo_types::host::PlatformHostBundle;
use yachiyo_types::net::{HttpRequestSpec, SsrfPolicy};
use yachiyo_types::storage::MemorySearchQuery;
use yachiyo_types::{YachiyoError, YachiyoResult};

use crate::broker::{HostApprovalResolver, ToolBroker};
use crate::mcp::McpClient;
use crate::runtime::{
    AgentRunConfig, AgentRuntime, CheckpointSink, HostLocalModelExecutor, LocalModelExecutor,
    ToolExecutor,
};
use crate::transport::{
    clamp_utf8, format_utc_iso8601, get_header_ignore_ascii_case, now_ms, CancellationToken,
    HttpTransport,
};

const MAX_WORKSPACE_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_WORKSPACE_LIST_ENTRIES: usize = 500;
const MAX_WEB_FETCH_BYTES: usize = 512 * 1024;
const MAX_SEARCH_QUERY_CHARS: usize = 500;

pub const BUILTIN_HEADLESS_INSTRUCTIONS: &str = "\
You are Yachiyo Claw's unified headless Android Agent. The Activity and WebView do not exist. \
Use the provided tools proactively when they are needed. Work only inside the private task workspace. \
Inspect before modifying. After a tool error, diagnose it and try a materially different safe approach. \
Do not claim an action succeeded unless the tool result confirms it. Device UI, camera, credentials, \
shell commands, external side effects, and any action requiring user approval are unavailable headlessly; \
call foreground_required or explain that the task needs foreground interaction instead of inventing a result. \
Finish with a concise result.";

/// Sandboxed private task workspace matching `HeadlessAgentRuntime.java` path-escape protections.
pub struct HeadlessWorkspace {
    root: PathBuf,
}

impl HeadlessWorkspace {
    pub fn open(dir: &Path) -> YachiyoResult<Self> {
        if dir.as_os_str().is_empty() {
            return Err(YachiyoError::InvalidArgument(
                "headless_workspace_empty".into(),
            ));
        }
        fs::create_dir_all(dir).map_err(|e| {
            YachiyoError::Storage(format!("headless_workspace_unavailable: {e}"))
        })?;
        let root = fs::canonicalize(dir).map_err(|e| {
            YachiyoError::Storage(format!("headless_workspace_canonicalize_failed: {e}"))
        })?;
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Resolve a relative workspace path strictly inside `self.root`, rejecting NULs,
    /// backslashes, absolute paths, `..` traversal, and symlink escapes.
    pub fn resolve(&self, relative: &str) -> YachiyoResult<PathBuf> {
        if relative.contains('\0') || relative.contains('\\') {
            return Err(YachiyoError::PolicyDenied("workspace_path_invalid".into()));
        }
        let rel_path = Path::new(relative);
        if rel_path.is_absolute() {
            return Err(YachiyoError::PolicyDenied("workspace_path_invalid".into()));
        }

        let mut normalized = PathBuf::new();
        for comp in rel_path.components() {
            match comp {
                Component::CurDir => {}
                Component::Normal(part) => normalized.push(part),
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(YachiyoError::PolicyDenied("workspace_path_escape".into()));
                }
            }
        }

        let candidate = self.root.join(&normalized);
        // Verify existing ancestor chain does not escape via symlinks.
        let mut probe = candidate.as_path();
        while !probe.exists() {
            match probe.parent() {
                Some(parent) => probe = parent,
                None => {
                    return Err(YachiyoError::PolicyDenied("workspace_path_escape".into()));
                }
            }
        }
        let canonical_ancestor = fs::canonicalize(probe)
            .map_err(|_| YachiyoError::PolicyDenied("workspace_path_escape".into()))?;
        if !canonical_ancestor.starts_with(&self.root) {
            return Err(YachiyoError::PolicyDenied("workspace_path_escape".into()));
        }

        if candidate.exists() {
            let meta = fs::symlink_metadata(&candidate)
                .map_err(|e| YachiyoError::Storage(format!("workspace_stat_failed: {e}")))?;
            if meta.file_type().is_symlink() {
                return Err(YachiyoError::PolicyDenied("workspace_symlink_denied".into()));
            }
            let canonical_target = fs::canonicalize(&candidate)
                .map_err(|_| YachiyoError::PolicyDenied("workspace_path_escape".into()))?;
            if !canonical_target.starts_with(&self.root) {
                return Err(YachiyoError::PolicyDenied("workspace_path_escape".into()));
            }
        }

        Ok(candidate)
    }

    pub fn list(&self, relative: &str) -> YachiyoResult<Value> {
        let dir = self.resolve(relative)?;
        if !dir.is_dir() {
            return Ok(json!({ "ok": false, "error": "workspace_directory_not_found" }));
        }
        let mut children: Vec<(String, bool, u64)> = Vec::new();
        let read_dir = fs::read_dir(&dir)
            .map_err(|e| YachiyoError::Storage(format!("workspace_list_failed: {e}")))?;
        for entry in read_dir.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            children.push((name, meta.is_dir(), meta.len()));
        }
        children.sort_by_key(|a| a.0.to_lowercase());
        let entries: Vec<Value> = children
            .into_iter()
            .take(MAX_WORKSPACE_LIST_ENTRIES)
            .map(|(name, directory, size)| {
                json!({
                    "name": name,
                    "directory": directory,
                    "size": size,
                })
            })
            .collect();
        Ok(json!({ "ok": true, "entries": entries }))
    }

    pub fn read(&self, relative: &str) -> YachiyoResult<Value> {
        let file = self.resolve(relative)?;
        if !file.is_file() {
            return Ok(json!({ "ok": false, "error": "workspace_file_not_found" }));
        }
        let meta = fs::symlink_metadata(&file)
            .map_err(|e| YachiyoError::Storage(format!("workspace_stat_failed: {e}")))?;
        if meta.file_type().is_symlink() {
            return Ok(json!({ "ok": false, "error": "workspace_symlink_denied" }));
        }
        if meta.len() > MAX_WORKSPACE_FILE_BYTES {
            return Ok(json!({ "ok": false, "error": "workspace_file_too_large" }));
        }
        let bytes = fs::read(&file)
            .map_err(|e| YachiyoError::Storage(format!("workspace_read_failed: {e}")))?;
        let content = String::from_utf8_lossy(&bytes).to_string();
        Ok(json!({ "ok": true, "content": content }))
    }

    pub fn write(&self, relative: &str, content: &str) -> YachiyoResult<Value> {
        let bytes = content.as_bytes();
        if (bytes.len() as u64) > MAX_WORKSPACE_FILE_BYTES {
            return Ok(json!({ "ok": false, "error": "workspace_file_too_large" }));
        }
        let target = self.resolve(relative)?;
        let parent = target
            .parent()
            .ok_or_else(|| YachiyoError::Storage("workspace_parent_unavailable".into()))?;
        fs::create_dir_all(parent)
            .map_err(|e| YachiyoError::Storage(format!("workspace_parent_unavailable: {e}")))?;

        let file_name = target
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| YachiyoError::InvalidArgument("workspace_path_invalid".into()))?;
        let temp_path = parent.join(format!("{file_name}.headless.tmp"));

        {
            let mut tmp = File::create(&temp_path)
                .map_err(|e| YachiyoError::Storage(format!("workspace_write_failed: {e}")))?;
            tmp.write_all(bytes)
                .map_err(|e| YachiyoError::Storage(format!("workspace_write_failed: {e}")))?;
            tmp.sync_all()
                .map_err(|e| YachiyoError::Storage(format!("workspace_sync_failed: {e}")))?;
        }

        if let Err(rename_err) = fs::rename(&temp_path, &target) {
            // Windows does not atomically replace an existing file via `rename`; fall back safely.
            let _ = fs::remove_file(&target);
            fs::rename(&temp_path, &target).map_err(|e| {
                let _ = fs::remove_file(&temp_path);
                YachiyoError::Storage(format!(
                    "workspace_replace_failed: {rename_err}; fallback: {e}"
                ))
            })?;
        }

        Ok(json!({ "ok": true, "bytes": bytes.len() }))
    }
}

/// Build the default headless tool definitions matching `HeadlessAgentRuntime.java` plus
/// optional `memory_search` when long-term memory is enabled.
pub fn builtin_headless_tools(
    internal_tools: bool,
    has_workspace: bool,
    memory_enabled: bool,
) -> Vec<AgentToolDefinition> {
    let mut tools = vec![
        AgentToolDefinition {
            name: "time_now".to_string(),
            description: "Read the current UTC time in ISO-8601 and epoch milliseconds.".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            risk_tier: Some(ToolRiskTier::ReadOnly),
        },
        AgentToolDefinition {
            name: "device_info".to_string(),
            description: "Read non-sensitive runtime OS and CPU architecture metadata.".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            risk_tier: Some(ToolRiskTier::ReadOnly),
        },
        AgentToolDefinition {
            name: "foreground_required".to_string(),
            description: "Pause and request foreground interaction for device UI, shell, approval, camera, credentials, or external side effects.".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "reason": { "type": "string", "description": "Why foreground interaction is required" }
                },
                "required": ["reason"],
                "additionalProperties": false
            }),
            risk_tier: Some(ToolRiskTier::PrivilegedDevice),
        },
    ];

    if internal_tools {
        if has_workspace {
            tools.push(AgentToolDefinition {
                name: "workspace_list".to_string(),
                description: "List files in the private scheduled-task workspace.".to_string(),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative directory, default ." }
                    },
                    "additionalProperties": false
                }),
                risk_tier: Some(ToolRiskTier::ReadOnly),
            });
            tools.push(AgentToolDefinition {
                name: "workspace_read".to_string(),
                description: "Read a UTF-8 file from the private scheduled-task workspace."
                    .to_string(),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative file path" }
                    },
                    "required": ["path"],
                    "additionalProperties": false
                }),
                risk_tier: Some(ToolRiskTier::ReadOnly),
            });
            tools.push(AgentToolDefinition {
                name: "workspace_write".to_string(),
                description: "Atomically write a UTF-8 file in the private scheduled-task workspace."
                    .to_string(),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative file path" },
                        "content": { "type": "string", "description": "File content" }
                    },
                    "required": ["path", "content"],
                    "additionalProperties": false
                }),
                risk_tier: Some(ToolRiskTier::WorkspaceWrite),
            });
        }

        tools.push(AgentToolDefinition {
            name: "web_fetch".to_string(),
            description: "Fetch a bounded public HTTPS page for research. Private/local network targets are denied.".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "Public HTTPS URL" }
                },
                "required": ["url"],
                "additionalProperties": false
            }),
            risk_tier: Some(ToolRiskTier::ExternalNetwork),
        });
        tools.push(AgentToolDefinition {
            name: "web_search".to_string(),
            description: "Search the public web with Bing RSS and return bounded XML results."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query" }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
            risk_tier: Some(ToolRiskTier::ExternalNetwork),
        });
    }

    if memory_enabled {
        tools.push(AgentToolDefinition {
            name: "memory_search".to_string(),
            description: "Search non-sensitive long-term user memories.".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query" },
                    "limit": { "type": "integer", "description": "Maximum results (default 6)" }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
            risk_tier: Some(ToolRiskTier::ReadOnly),
        });
    }

    tools
}

struct McpToolBinding {
    client: Arc<McpClient>,
    remote_name: String,
}

struct HeadlessToolDispatcher {
    execution_id: String,
    conversation_id: String,
    workspace: Option<HeadlessWorkspace>,
    transport: Arc<dyn HttpTransport>,
    storage: Option<Arc<StorageEngine>>,
    hosts: PlatformHostBundle,
    proxy_url: Option<String>,
    ssrf_policy: Option<SsrfPolicy>,
    mcp_bindings: HashMap<String, McpToolBinding>,
    cancel: CancellationToken,
}

impl HeadlessToolDispatcher {
    async fn web_fetch(&self, raw_url: &str) -> YachiyoResult<Value> {
        let ssrf = self
            .transport
            .validate_url(raw_url, self.ssrf_policy.as_ref());
        if !ssrf.allowed {
            return Err(YachiyoError::SsrfBlocked {
                url: raw_url.to_string(),
                reason: ssrf
                    .reason
                    .or(ssrf.code)
                    .unwrap_or_else(|| "headless_private_network_denied".to_string()),
            });
        }

        let mut headers = BTreeMap::new();
        headers.insert(
            "User-Agent".to_string(),
            "Yachiyo-Claw-Headless-Agent".to_string(),
        );
        headers.insert("Accept-Encoding".to_string(), "identity".to_string());

        let spec = HttpRequestSpec {
            method: "GET".to_string(),
            url: raw_url.to_string(),
            headers,
            body: None,
            body_base64: None,
            timeout_ms: Some(30_000),
            proxy_url: self.proxy_url.clone(),
            ssrf_policy: self.ssrf_policy.clone(),
            max_response_bytes: Some(MAX_WEB_FETCH_BYTES),
            follow_redirects: Some(false),
            request_id: None,
        };

        let resp = self.transport.send(spec).await?;
        let content_type = get_header_ignore_ascii_case(&resp.headers, "content-type")
            .unwrap_or("")
            .to_string();
        Ok(json!({
            "ok": (200..300).contains(&resp.status),
            "status": resp.status,
            "contentType": content_type,
            "body": resp.body,
        }))
    }

    async fn web_search(&self, query: &str) -> YachiyoResult<Value> {
        let normalized = query.trim();
        if normalized.is_empty() || normalized.chars().count() > MAX_SEARCH_QUERY_CHARS {
            return Ok(json!({ "ok": false, "error": "web_search_query_invalid" }));
        }
        let encoded: String = form_urlencoded::byte_serialize(normalized.as_bytes()).collect();
        let url = format!("https://www.bing.com/search?format=rss&q={encoded}");
        self.web_fetch(&url).await
    }

    fn memory_search(&self, args: &Value) -> YachiyoResult<Value> {
        let Some(ref storage) = self.storage else {
            return Ok(json!({ "ok": false, "error": "memory_storage_unavailable" }));
        };
        let query_text = args
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if query_text.is_empty() {
            return Ok(json!({ "ok": false, "error": "memory_query_empty" }));
        }
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .map(|n| (n as usize).clamp(1, 20))
            .unwrap_or(6);

        let hits = storage.memory_search(MemorySearchQuery {
            query: query_text.to_string(),
            limit,
            include_sensitive: false,
            kinds: None,
            tags: None,
            category: None,
            min_confidence: None,
            min_importance: None,
            now: Some(now_ms()),
            embedding: None,
        })?;
        let items: Vec<Value> = hits
            .into_iter()
            .map(|h| {
                json!({
                    "id": h.item.id,
                    "kind": h.item.kind.as_str(),
                    "content": h.item.content,
                    "score": h.score,
                    "tags": h.item.tags,
                })
            })
            .collect();
        Ok(json!({ "ok": true, "hits": items }))
    }
}

#[async_trait]
impl ToolExecutor for HeadlessToolDispatcher {
    async fn execute(&self, call: &AgentToolCall) -> YachiyoResult<Value> {
        // First check MCP-registered tools.
        if let Some(binding) = self.mcp_bindings.get(&call.name) {
            let result = binding
                .client
                .call_tool(
                    &binding.remote_name,
                    call.arguments.clone(),
                    Some(&self.cancel),
                )
                .await?;
            return Ok(json!({
                "ok": !result.is_error,
                "isError": result.is_error,
                "text": result.text,
                "content": result.content,
            }));
        }

        match call.name.as_str() {
            "time_now" => {
                let ts = now_ms();
                Ok(json!({
                    "ok": true,
                    "iso8601": format_utc_iso8601(ts),
                    "epochMs": ts,
                }))
            }
            "device_info" => Ok(json!({
                "ok": true,
                "os": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
                "family": std::env::consts::FAMILY,
                "runtime": "yachiyo-core-rust",
            })),
            "workspace_list" => {
                let Some(ref ws) = self.workspace else {
                    return Ok(json!({ "ok": false, "error": "headless_workspace_unavailable" }));
                };
                let rel = call
                    .arguments
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or(".");
                ws.list(rel)
            }
            "workspace_read" => {
                let Some(ref ws) = self.workspace else {
                    return Ok(json!({ "ok": false, "error": "headless_workspace_unavailable" }));
                };
                let Some(rel) = call.arguments.get("path").and_then(Value::as_str) else {
                    return Ok(json!({ "ok": false, "error": "workspace_path_required" }));
                };
                ws.read(rel)
            }
            "workspace_write" => {
                let Some(ref ws) = self.workspace else {
                    return Ok(json!({ "ok": false, "error": "headless_workspace_unavailable" }));
                };
                let Some(rel) = call.arguments.get("path").and_then(Value::as_str) else {
                    return Ok(json!({ "ok": false, "error": "workspace_path_required" }));
                };
                let content = call
                    .arguments
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                ws.write(rel, content)
            }
            "web_fetch" => {
                let Some(url) = call.arguments.get("url").and_then(Value::as_str) else {
                    return Ok(json!({ "ok": false, "error": "web_fetch_url_required" }));
                };
                self.web_fetch(url).await
            }
            "web_search" => {
                let Some(query) = call.arguments.get("query").and_then(Value::as_str) else {
                    return Ok(json!({ "ok": false, "error": "web_search_query_required" }));
                };
                self.web_search(query).await
            }
            "memory_search" => self.memory_search(&call.arguments),
            "foreground_required" => {
                let reason = call
                    .arguments
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("foreground_required");
                Err(YachiyoError::ForegroundRequired(clamp_utf8(reason, 500)))
            }
            other => {
                if let Some(ref host) = self.hosts.device_tools {
                    let host = host.clone();
                    let req = HostToolCallRequest {
                        execution_id: self.execution_id.clone(),
                        conversation_id: self.conversation_id.clone(),
                        tool_name: other.to_string(),
                        arguments: call.arguments.clone(),
                    };
                    let resp = tokio::task::spawn_blocking(move || host.execute_tool(&req))
                        .await
                        .map_err(|e| {
                            YachiyoError::Internal(format!("host_tool_join_failed: {e}"))
                        })??;
                    if resp.ok {
                        Ok(resp.output)
                    } else {
                        Ok(json!({
                            "ok": false,
                            "error": resp.error.unwrap_or_else(|| "host_tool_failed".to_string()),
                            "output": resp.output,
                        }))
                    }
                } else {
                    Ok(json!({
                        "ok": false,
                        "error": "headless_tool_unknown",
                        "tool": other,
                    }))
                }
            }
        }
    }
}

/// Execute a unified headless scheduled task with pluggable transport, storage, hosts, and
/// cooperative cancellation. Automatically connects and cleans up all configured MCP servers.
pub async fn run_headless_task(
    req: HeadlessRunRequest,
    transport: Arc<dyn HttpTransport>,
    shared_storage: Option<Arc<StorageEngine>>,
    hosts: PlatformHostBundle,
    cancel: CancellationToken,
    checkpoint_sink: Option<&dyn CheckpointSink>,
) -> YachiyoResult<HeadlessRunResult> {
    if req.execution_id.trim().is_empty() {
        return Err(YachiyoError::InvalidArgument(
            "execution_id_required".into(),
        ));
    }
    if req.prompt.trim().is_empty() {
        return Err(YachiyoError::InvalidArgument("prompt_required".into()));
    }
    if req.model.trim().is_empty() {
        return Err(YachiyoError::InvalidArgument("model_required".into()));
    }

    let conversation_id = req
        .conversation_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("headless:{}", req.execution_id));

    let workspace = match req
        .workspace_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(dir) => Some(HeadlessWorkspace::open(Path::new(dir))?),
        None => None,
    };

    let audit_file = workspace
        .as_ref()
        .and_then(|ws| ws.root().parent().map(|p| p.join("audit-v1.jsonl")));
    let broker = Arc::new(ToolBroker::new(audit_file));

    // Resolve optional storage engine for long-term memory injection & `memory_search`.
    let storage: Option<Arc<StorageEngine>> = if req.memory_enabled {
        if let Some(shared) = shared_storage {
            Some(shared)
        } else if let Some(ref db_path) = req.memory_db_path {
            let trimmed = db_path.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed == ":memory:" {
                StorageEngine::open_in_memory().ok().map(Arc::new)
            } else {
                StorageEngine::open(trimmed).ok().map(Arc::new)
            }
        } else {
            None
        }
    } else {
        None
    };

    // Connect MCP servers, list tools, and bind them to safe namespaced tool definitions.
    let mut mcp_clients: Vec<Arc<McpClient>> = Vec::new();
    let mut mcp_bindings: HashMap<String, McpToolBinding> = HashMap::new();
    let mut tools = builtin_headless_tools(
        req.internal_tools,
        workspace.is_some(),
        req.memory_enabled && storage.is_some(),
    );

    // Add caller-provided custom tool definitions (deduplicating against built-ins).
    for custom in &req.tools {
        if !tools.iter().any(|existing| existing.name == custom.name) {
            tools.push(custom.clone());
        }
    }

    for (idx, mut server_cfg) in req.mcp_servers.into_iter().enumerate() {
        if server_cfg.proxy_url.is_none() {
            server_cfg.proxy_url = req.proxy_url.clone();
        }
        if server_cfg.ssrf_policy.is_none() {
            server_cfg.ssrf_policy = req.ssrf_policy.clone();
        }
        let client = Arc::new(McpClient::new(server_cfg, transport.clone())?);
        let listed = match client.list_tools(Some(&cancel)).await {
            Ok(res) => res,
            Err(err) => {
                // Clean up already-open MCP sessions before propagating error.
                let _ = client.close().await;
                for open in &mcp_clients {
                    let _ = open.close().await;
                }
                return Err(err);
            }
        };
        for tool in listed.tools {
            let exposed_name = format!("mcp__s{idx}__{}", tool.name);
            tools.push(AgentToolDefinition {
                name: exposed_name.clone(),
                description: tool.description,
                input_schema: tool.input_schema,
                risk_tier: Some(ToolRiskTier::ExternalNetwork),
            });
            mcp_bindings.insert(
                exposed_name,
                McpToolBinding {
                    client: client.clone(),
                    remote_name: tool.name,
                },
            );
        }
        mcp_clients.push(client);
    }

    let combined_system_prompt = match req.system_prompt.as_deref().map(str::trim) {
        Some(custom) if !custom.is_empty() => {
            format!("{custom}\n\n{BUILTIN_HEADLESS_INSTRUCTIONS}")
        }
        _ => BUILTIN_HEADLESS_INSTRUCTIONS.to_string(),
    };

    let local_executor: Option<Arc<dyn LocalModelExecutor>> = hosts
        .local_inference
        .as_ref()
        .map(|h| Arc::new(HostLocalModelExecutor::new(h.clone())) as Arc<dyn LocalModelExecutor>);
    let approval_resolver = hosts
        .device_tools
        .as_ref()
        .map(|h| Arc::new(HostApprovalResolver::new(h.clone())) as Arc<dyn crate::broker::ApprovalResolver>);

    let runtime = AgentRuntime::new(
        transport.clone(),
        broker,
        storage.clone(),
        local_executor,
        approval_resolver,
        hosts.stream_sink.clone(),
    );

    let dispatcher = HeadlessToolDispatcher {
        execution_id: req.execution_id.clone(),
        conversation_id: conversation_id.clone(),
        workspace,
        transport,
        storage,
        hosts,
        proxy_url: req.proxy_url.clone(),
        ssrf_policy: req.ssrf_policy.clone(),
        mcp_bindings,
        cancel: cancel.clone(),
    };

    let run_config = AgentRunConfig {
        execution_id: req.execution_id,
        conversation_id,
        prompt: req.prompt,
        system_prompt: combined_system_prompt,
        provider: req.provider,
        api_host: req.api_host,
        api_key: req.api_key,
        model: req.model,
        headers: req.headers,
        proxy_url: req.proxy_url,
        reasoning_strength: req.reasoning_strength,
        budget: req.budget,
        headless: true,
        internal_tools: req.internal_tools,
        memory_enabled: req.memory_enabled,
        tools,
        ssrf_policy: req.ssrf_policy,
        cancel,
        resume_from: req.resume_from,
    };

    let outcome = runtime.run(run_config, &dispatcher, checkpoint_sink).await;

    // Guaranteed deterministic session cleanup for every connected MCP server.
    for client in &mcp_clients {
        let _ = client.close().await;
    }

    match outcome {
        Ok(res) => Ok(res),
        // Preserve `HeadlessAgentRuntime.java:146` WorkManager handoff on 401/403 auth failure.
        Err(YachiyoError::Auth(_)) => Err(YachiyoError::ForegroundRequired(
            "headless_provider_auth_failed".into(),
        )),
        Err(other) => Err(other),
    }
}
