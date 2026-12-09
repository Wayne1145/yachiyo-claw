use std::collections::HashMap;
use std::sync::Arc;

use once_cell::sync::OnceCell;
use parking_lot::{Mutex, RwLock};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio::runtime::{Builder, Runtime};
use yachiyo_agent::transport::CancellationToken as AgentCancelToken;
use yachiyo_agent::AgentEngine;
use yachiyo_net::{CancelToken as NetCancelToken, NetEngine};
use yachiyo_storage::StorageEngine;
use yachiyo_types::agent::{
    HeadlessRunRequest, HeadlessRunResult, McpCallToolRequest, McpCallToolResult,
    McpListToolsRequest, McpListToolsResult, ToolPolicyEvalRequest, ToolPolicyEvalResult,
};
use yachiyo_types::local_ipc::{
    LocalFrame, LocalFrameKind, LocalPromptStabilizeRequest, LocalPromptStabilizeResult,
    LocalToolRepairRequest, LocalToolRepairResult,
};
use yachiyo_types::net::{
    CodexNormalizeRequest, CodexNormalizedRequest, HttpRequestSpec, HttpResponseData,
    OAuthParseCallbackRequest, OAuthParsedCallback, OAuthPrepareRequest, OAuthPreparedAttempt,
    OAuthRefreshRequest, OAuthTokenSet, SsrfCheckRequest, SsrfCheckResult,
};
use yachiyo_types::storage::{
    DocumentExtractRequest, DocumentExtractResult, MemoryClearResult, MemoryDeleteRequest,
    MemoryDeleteResult, MemoryGetRequest, MemoryGetResult, MemoryListRequest, MemoryMigrateRequest,
    MemoryMigrateResult, MemoryRecord, MemorySearchHit, MemorySearchQuery, MemoryUpsertRequest,
    RagDeleteDocumentRequest, RagDeleteDocumentResult, RagDocumentInput, RagDocumentSummary,
    RagGetChunksRequest, RagSearchHit, RagSearchQuery, RagStoredChunk,
    RagUpdateChunkEmbeddingsRequest, RagUpdateChunkEmbeddingsResult, TokenEstimateRequest,
    TokenEstimateResult,
};
use yachiyo_types::{
    CoreStatus, EngineReadiness, FfiEnvelope, PlatformHostBundle, YachiyoError, YachiyoResult,
    CORE_ABI_VERSION,
};

static GLOBAL_RUNTIME: OnceCell<CoreRuntime> = OnceCell::new();
/// Keep background Tokio runtime lean on mobile (2 async epoll workers handle concurrent
/// HTTP/SSE/MCP/headless I/O while halving cold-start native stacks & ART-attached threads).
const TOKIO_WORKER_THREADS: usize = 2;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitRequest {
    pub db_path: String,
    #[serde(default)]
    pub proxy_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetProxyRequest {
    #[serde(default)]
    pub proxy_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShutdownResult {
    pub shutdown: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyUpdateResult {
    pub proxy_configured: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostBridgeUpdateResult {
    pub attached: bool,
}

struct CoreState {
    initialized: bool,
    db_path: Option<String>,
    storage: Option<Arc<StorageEngine>>,
    net: Arc<NetEngine>,
    agent: Arc<AgentEngine>,
    hosts: PlatformHostBundle,
}

impl CoreState {
    fn try_new() -> YachiyoResult<Self> {
        yachiyo_net::init_tls_provider();
        let net = Arc::new(NetEngine::new(None)?);
        let hosts = PlatformHostBundle::default();
        let agent = Arc::new(AgentEngine::new(net.clone(), None, hosts.clone()));
        Ok(Self {
            initialized: false,
            db_path: None,
            storage: None,
            net,
            agent,
            hosts,
        })
    }

    fn rebuild_agent(&mut self) {
        self.agent = Arc::new(AgentEngine::new(
            self.net.clone(),
            self.storage.clone(),
            self.hosts.clone(),
        ));
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelRequestInput {
    pub request_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CancelRequestResult {
    pub cancelled: bool,
    pub request_id: String,
}

#[derive(Clone)]
enum ActiveCancelToken {
    Net(NetCancelToken),
    Agent(AgentCancelToken),
}

impl ActiveCancelToken {
    fn cancel(&self) {
        match self {
            Self::Net(tok) => tok.cancel(),
            Self::Agent(tok) => tok.cancel(),
        }
    }
}

#[derive(Default)]
struct RequestCancelRegistry {
    active: Mutex<HashMap<String, ActiveCancelToken>>,
}

impl RequestCancelRegistry {
    fn register_net(&self, request_id: Option<&str>) -> (Option<NetCancelToken>, Option<String>) {
        let Some(id) = request_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return (None, None);
        };
        let token = NetCancelToken::new();
        self.active
            .lock()
            .insert(id.to_string(), ActiveCancelToken::Net(token.clone()));
        (Some(token), Some(id.to_string()))
    }

    fn register_agent(
        &self,
        request_id: Option<&str>,
    ) -> (Option<AgentCancelToken>, Option<String>) {
        let Some(id) = request_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return (None, None);
        };
        let token = AgentCancelToken::new();
        self.active
            .lock()
            .insert(id.to_string(), ActiveCancelToken::Agent(token.clone()));
        (Some(token), Some(id.to_string()))
    }

    fn cancel(&self, request_id: &str) -> bool {
        let trimmed = request_id.trim();
        if trimmed.is_empty() {
            return false;
        }
        if let Some(tok) = self.active.lock().get(trimmed).cloned() {
            tok.cancel();
            true
        } else {
            false
        }
    }

    fn cancel_all(&self) {
        let tokens: Vec<ActiveCancelToken> = self.active.lock().drain().map(|(_, v)| v).collect();
        for tok in tokens {
            tok.cancel();
        }
    }

    fn remove(&self, request_id: &str) {
        self.active.lock().remove(request_id);
    }
}

struct CancelGuard<'a> {
    registry: &'a RequestCancelRegistry,
    key: Option<String>,
}

impl<'a> Drop for CancelGuard<'a> {
    fn drop(&mut self) {
        if let Some(ref key) = self.key {
            self.registry.remove(key);
        }
    }
}

/// Process-wide singleton orchestrating all Yachiyo Rust Core engines and async runtime.
pub struct CoreRuntime {
    tokio_rt: Runtime,
    state: RwLock<CoreState>,
    cancels: RequestCancelRegistry,
}

impl CoreRuntime {
    pub fn try_global() -> YachiyoResult<&'static Self> {
        GLOBAL_RUNTIME.get_or_try_init(Self::try_create)
    }

    pub fn try_create() -> YachiyoResult<Self> {
        let tokio_rt = Builder::new_multi_thread()
            .worker_threads(TOKIO_WORKER_THREADS)
            .thread_name("yachiyo-core-rt")
            .enable_all()
            .build()
            .or_else(|_| Builder::new_current_thread().enable_all().build())
            .map_err(|e| YachiyoError::Internal(format!("tokio_runtime_init_failed: {e}")))?;
        Ok(Self {
            tokio_rt,
            state: RwLock::new(CoreState::try_new()?),
            cancels: RequestCancelRegistry::default(),
        })
    }

    #[cfg(test)]
    pub fn create() -> Self {
        Self::try_create().expect("CoreRuntime::try_create must succeed in tests")
    }

    pub fn init(&self, db_path: &str, proxy_url: Option<String>) -> YachiyoResult<CoreStatus> {
        let trimmed = db_path.trim();
        if trimmed.is_empty() {
            return Err(YachiyoError::InvalidArgument("db_path_is_empty".into()));
        }

        let keystore = self.state.read().hosts.keystore.clone();
        let storage = if let Some(ks) = keystore {
            // Wire KeystoreHost genuinely into StorageEngine. If keystore fails (e.g. Direct Boot
            // locked state), open storage for non-memory engines while registering the pending
            // keystore with encryption_required = true so `keystoreHostAttached` honestly reports
            // `false`, memory operations fail closed while locked, and throttled lazy retry heals
            // automatically once the device unlocks.
            match StorageEngine::open_with_keystore(trimmed, ks.clone()) {
                Ok(engine) => Arc::new(engine),
                Err(_) => {
                    let engine = StorageEngine::open(trimmed)?;
                    engine.register_pending_keystore(ks);
                    Arc::new(engine)
                }
            }
        } else if trimmed == ":memory:" {
            Arc::new(StorageEngine::open_in_memory()?)
        } else {
            Arc::new(StorageEngine::open(trimmed)?)
        };

        let mut guard = self.state.write();
        let effective_proxy = guard.hosts.resolved_proxy_url(proxy_url.as_deref());
        guard.net.set_default_proxy(effective_proxy);
        guard.db_path = Some(trimmed.to_string());
        guard.storage = Some(storage);
        guard.initialized = true;
        guard.rebuild_agent();
        drop(guard);

        Ok(self.status())
    }

    pub fn set_proxy(&self, proxy_url: Option<String>) -> ProxyUpdateResult {
        let guard = self.state.read();
        let effective = guard.hosts.resolved_proxy_url(proxy_url.as_deref());
        guard.net.set_default_proxy(effective);
        ProxyUpdateResult {
            proxy_configured: guard.net.has_proxy(),
        }
    }

    pub fn set_host_bundle(&self, hosts: PlatformHostBundle) -> HostBridgeUpdateResult {
        let attached = hosts.keystore.is_some()
            || hosts.network.is_some()
            || hosts.device_tools.is_some()
            || hosts.local_inference.is_some()
            || hosts.stream_sink.is_some();

        let existing_storage = self.state.read().storage.clone();
        if let Some(ref storage) = existing_storage {
            if let Some(ref ks) = hosts.keystore {
                // `attach_keystore` records `encryption_required = true` and retains the pending
                // keystore host on failure so Direct Boot unlocks self-heal via throttled retry.
                let _ = storage.attach_keystore(ks.clone());
            } else {
                storage.detach_keystore();
            }
        }

        let mut guard = self.state.write();
        if let Some(ref network_host) = hosts.network {
            if !guard.net.has_proxy() {
                if let Some(sys_proxy) = network_host.system_proxy_url() {
                    guard.net.set_default_proxy(Some(sys_proxy));
                }
            }
        }
        guard.hosts = hosts;
        guard.rebuild_agent();
        HostBridgeUpdateResult { attached }
    }

    pub fn shutdown(&self) -> ShutdownResult {
        self.cancels.cancel_all();
        let mut guard = self.state.write();
        guard.initialized = false;
        guard.db_path = None;
        guard.storage = None;
        guard.hosts = PlatformHostBundle::default();
        guard.net.set_default_proxy(None);
        guard.rebuild_agent();
        ShutdownResult { shutdown: true }
    }

    pub fn cancel_request(&self, request_id: &str) -> CancelRequestResult {
        let trimmed = request_id.trim().to_string();
        let cancelled = self.cancels.cancel(&trimmed);
        CancelRequestResult {
            cancelled,
            request_id: trimmed,
        }
    }

    pub fn status(&self) -> CoreStatus {
        let (
            storage,
            initialized,
            db_path,
            proxy_configured,
            device_host_attached,
            local_inference_host_attached,
        ) = {
            let guard = self.state.read();
            (
                guard.storage.clone(),
                guard.initialized,
                guard.db_path.clone(),
                guard.net.has_proxy(),
                guard.hosts.device_tools.is_some(),
                guard.hosts.local_inference.is_some(),
            )
        };
        // Trigger throttled Direct Boot lazy-retry BEFORE reporting `keystore_host_attached`
        // (outside `self.state.read()` so Keystore IPC never holds the runtime RwLock).
        // Still reports `true` ONLY when Keystore-backed memory encryption is genuinely active!
        let keystore_active = storage
            .as_ref()
            .map(|s| s.try_recover_keystore_if_needed())
            .unwrap_or(false);
        let storage_stats = storage.as_ref().and_then(|s| s.stats().ok());
        CoreStatus {
            version: env!("CARGO_PKG_VERSION").to_string(),
            abi_version: CORE_ABI_VERSION,
            initialized,
            db_path,
            engines: EngineReadiness {
                storage: storage.is_some(),
                net: true,
                agent: true,
                local_ipc: true,
            },
            proxy_configured,
            keystore_host_attached: keystore_active,
            device_host_attached,
            local_inference_host_attached,
            storage_stats,
        }
    }

    #[cfg(test)]
    pub fn set_keystore_retry_interval_ms(&self, interval_ms: u64) {
        if let Some(ref storage) = self.state.read().storage {
            storage.set_keystore_retry_interval_ms(interval_ms);
        }
    }

    fn require_storage(&self) -> YachiyoResult<Arc<StorageEngine>> {
        self.state.read().storage.clone().ok_or_else(|| {
            YachiyoError::Storage("storage_not_initialized: call nativeInit first".into())
        })
    }

    fn net(&self) -> Arc<NetEngine> {
        self.state.read().net.clone()
    }

    fn agent(&self) -> Arc<AgentEngine> {
        self.state.read().agent.clone()
    }

    // ---- Phase 1A: Storage / Memory / RAG / Document / Tokenizer ----

    pub fn memory_get(&self, req: MemoryGetRequest) -> YachiyoResult<MemoryGetResult> {
        self.require_storage()?.memory_get(&req.id)
    }

    pub fn memory_clear(&self) -> YachiyoResult<MemoryClearResult> {
        self.require_storage()?.memory_clear()
    }

    pub fn memory_upsert(&self, req: MemoryUpsertRequest) -> YachiyoResult<MemoryRecord> {
        self.require_storage()?.memory_upsert(req)
    }

    pub fn memory_search(&self, query: MemorySearchQuery) -> YachiyoResult<Vec<MemorySearchHit>> {
        self.require_storage()?.memory_search(query)
    }

    pub fn memory_delete(&self, req: MemoryDeleteRequest) -> YachiyoResult<MemoryDeleteResult> {
        self.require_storage()?.memory_delete(&req.id)
    }

    pub fn memory_list(&self, req: MemoryListRequest) -> YachiyoResult<Vec<MemoryRecord>> {
        self.require_storage()?.memory_list(req)
    }

    pub fn memory_migrate_json(
        &self,
        req: MemoryMigrateRequest,
    ) -> YachiyoResult<MemoryMigrateResult> {
        self.require_storage()?.memory_migrate_json(req)
    }

    pub fn rag_index_document(&self, input: RagDocumentInput) -> YachiyoResult<RagDocumentSummary> {
        self.require_storage()?.rag_index_document(input)
    }

    pub fn rag_update_chunk_embeddings(
        &self,
        req: RagUpdateChunkEmbeddingsRequest,
    ) -> YachiyoResult<RagUpdateChunkEmbeddingsResult> {
        self.require_storage()?.rag_update_chunk_embeddings(req)
    }

    pub fn rag_get_chunks(&self, req: RagGetChunksRequest) -> YachiyoResult<Vec<RagStoredChunk>> {
        self.require_storage()?.rag_get_chunks(req)
    }

    pub fn rag_search(&self, query: RagSearchQuery) -> YachiyoResult<Vec<RagSearchHit>> {
        self.require_storage()?.rag_search(query)
    }

    pub fn rag_delete_document(
        &self,
        req: RagDeleteDocumentRequest,
    ) -> YachiyoResult<RagDeleteDocumentResult> {
        self.require_storage()?.rag_delete_document(&req.document_id)
    }

    pub fn extract_document_text(
        &self,
        req: &DocumentExtractRequest,
    ) -> YachiyoResult<DocumentExtractResult> {
        yachiyo_storage::extract_document_text(req)
    }

    pub fn extract_document_bytes(
        &self,
        file_name: &str,
        mime_type: Option<&str>,
        bytes: &[u8],
        max_chars: Option<usize>,
    ) -> YachiyoResult<DocumentExtractResult> {
        yachiyo_storage::extract_document_bytes(file_name, mime_type, bytes, max_chars)
    }

    pub fn estimate_tokens(&self, req: &TokenEstimateRequest) -> TokenEstimateResult {
        yachiyo_storage::estimate_tokens(req)
    }

    // ---- Phase 1B: Net / SSRF / OAuth / Codex / HTTP ----

    pub fn validate_url_ssrf(&self, req: &SsrfCheckRequest) -> SsrfCheckResult {
        yachiyo_net::validate_url_ssrf(&req.url, req.policy.as_ref())
    }

    pub fn oauth_prepare(&self, req: &OAuthPrepareRequest) -> YachiyoResult<OAuthPreparedAttempt> {
        yachiyo_net::oauth_prepare(req)
    }

    pub fn oauth_parse_callback(
        &self,
        req: &OAuthParseCallbackRequest,
    ) -> YachiyoResult<OAuthParsedCallback> {
        yachiyo_net::oauth_parse_callback(req)
    }

    pub fn oauth_refresh(&self, req: OAuthRefreshRequest) -> YachiyoResult<OAuthTokenSet> {
        let net = self.net();
        self.tokio_rt
            .block_on(async move { net.oauth_refresh_single_flight(req).await })
    }

    pub fn codex_normalize_request(
        &self,
        req: &CodexNormalizeRequest,
    ) -> YachiyoResult<CodexNormalizedRequest> {
        yachiyo_net::codex_normalize_request(req)
    }

    pub fn http_request(&self, mut spec: HttpRequestSpec) -> YachiyoResult<HttpResponseData> {
        if spec.proxy_url.is_none() {
            let guard = self.state.read();
            spec.proxy_url = guard.hosts.resolved_proxy_url(None);
        }
        let (cancel, key) = self.cancels.register_net(spec.request_id.as_deref());
        let _guard = CancelGuard {
            registry: &self.cancels,
            key,
        };
        let net = self.net();
        self.tokio_rt
            .block_on(async move { net.http_request_cancellable(spec, cancel).await })
    }

    // ---- Phase 2: Agent / Tool Broker / MCP / Headless ----

    pub fn agent_evaluate_tool_policy(&self, req: &ToolPolicyEvalRequest) -> ToolPolicyEvalResult {
        self.agent().evaluate_tool_policy(req)
    }

    pub fn agent_run_headless(&self, mut req: HeadlessRunRequest) -> YachiyoResult<HeadlessRunResult> {
        if req.proxy_url.is_none() {
            let guard = self.state.read();
            req.proxy_url = guard.hosts.resolved_proxy_url(None);
        }
        let (cancel_opt, key) = self.cancels.register_agent(Some(&req.execution_id));
        let _guard = CancelGuard {
            registry: &self.cancels,
            key,
        };
        let cancel = cancel_opt.unwrap_or_default();
        let agent = self.agent();
        self.tokio_rt
            .block_on(async move { agent.run_headless_cancellable(req, cancel).await })
    }

    pub fn mcp_list_tools(&self, mut req: McpListToolsRequest) -> YachiyoResult<McpListToolsResult> {
        if req.server.proxy_url.is_none() {
            let guard = self.state.read();
            req.server.proxy_url = guard.hosts.resolved_proxy_url(None);
        }
        let (cancel, key) = self.cancels.register_agent(req.request_id.as_deref());
        let _guard = CancelGuard {
            registry: &self.cancels,
            key,
        };
        let agent = self.agent();
        self.tokio_rt
            .block_on(async move { agent.mcp_list_tools_cancellable(req, cancel).await })
    }

    pub fn mcp_call_tool(&self, mut req: McpCallToolRequest) -> YachiyoResult<McpCallToolResult> {
        if req.server.proxy_url.is_none() {
            let guard = self.state.read();
            req.server.proxy_url = guard.hosts.resolved_proxy_url(None);
        }
        let (cancel, key) = self.cancels.register_agent(req.request_id.as_deref());
        let _guard = CancelGuard {
            registry: &self.cancels,
            key,
        };
        let agent = self.agent();
        self.tokio_rt
            .block_on(async move { agent.mcp_call_tool_cancellable(req, cancel).await })
    }

    // ---- Phase 3: Local IPC / Prompt Stabilizer / Tool Repair ----

    pub fn local_stabilize_prompt(
        &self,
        req: &LocalPromptStabilizeRequest,
    ) -> YachiyoResult<LocalPromptStabilizeResult> {
        yachiyo_local_ipc::stabilize_prompt(req)
    }

    pub fn local_repair_tool_calls(
        &self,
        req: &LocalToolRepairRequest,
    ) -> YachiyoResult<LocalToolRepairResult> {
        yachiyo_local_ipc::repair_tool_calls(req)
    }

    pub fn local_encode_frame(
        &self,
        version: u8,
        request_id: u32,
        seq: u32,
        kind: u8,
        payload: Vec<u8>,
    ) -> YachiyoResult<Vec<u8>> {
        let frame_kind = LocalFrameKind::from_u8(kind).ok_or_else(|| {
            YachiyoError::InvalidArgument(format!("unknown_local_frame_kind:{kind}"))
        })?;
        let frame = LocalFrame {
            version,
            request_id,
            seq,
            kind: frame_kind,
            payload,
        };
        yachiyo_local_ipc::encode_frame(&frame)
    }

    pub fn local_decode_frame(&self, bytes: &[u8]) -> YachiyoResult<LocalFrame> {
        yachiyo_local_ipc::decode_frame(bytes)
    }

    // ---- Generic JSON Command Dispatcher (used by nativeInvoke & tests) ----

    pub fn dispatch_command(&self, command: &str, payload_json: &str) -> String {
        match command.trim() {
            "init" => envelope_json(
                parse_json::<InitRequest>(payload_json)
                    .and_then(|req| self.init(&req.db_path, req.proxy_url)),
            ),
            "setProxy" => envelope_json(
                parse_json_or_empty::<SetProxyRequest>(payload_json)
                    .map(|req| self.set_proxy(req.proxy_url)),
            ),
            "shutdown" => FfiEnvelope::ok(self.shutdown()).to_json_string(),
            "status" => FfiEnvelope::ok(self.status()).to_json_string(),
            "cancelRequest" => envelope_json(
                parse_json::<CancelRequestInput>(payload_json)
                    .map(|req| self.cancel_request(&req.request_id)),
            ),
            "memoryGet" => envelope_json(
                parse_json::<MemoryGetRequest>(payload_json).and_then(|req| self.memory_get(req)),
            ),
            "memoryClear" => envelope_json(self.memory_clear()),
            "memoryUpsert" => envelope_json(
                parse_json::<MemoryUpsertRequest>(payload_json)
                    .and_then(|req| self.memory_upsert(req)),
            ),
            "memorySearch" => envelope_json(
                parse_json::<MemorySearchQuery>(payload_json)
                    .and_then(|req| self.memory_search(req)),
            ),
            "memoryDelete" => envelope_json(
                parse_json::<MemoryDeleteRequest>(payload_json)
                    .and_then(|req| self.memory_delete(req)),
            ),
            "memoryList" => envelope_json(
                parse_json_or_default::<MemoryListRequest>(payload_json)
                    .and_then(|req| self.memory_list(req)),
            ),
            "memoryMigrateJson" => envelope_json(
                parse_json::<MemoryMigrateRequest>(payload_json)
                    .and_then(|req| self.memory_migrate_json(req)),
            ),
            "ragIndexDocument" => envelope_json(
                parse_json::<RagDocumentInput>(payload_json)
                    .and_then(|req| self.rag_index_document(req)),
            ),
            "ragUpdateChunkEmbeddings" => envelope_json(
                parse_json::<RagUpdateChunkEmbeddingsRequest>(payload_json)
                    .and_then(|req| self.rag_update_chunk_embeddings(req)),
            ),
            "ragGetChunks" => envelope_json(
                parse_json::<RagGetChunksRequest>(payload_json)
                    .and_then(|req| self.rag_get_chunks(req)),
            ),
            "ragSearch" => envelope_json(
                parse_json::<RagSearchQuery>(payload_json).and_then(|req| self.rag_search(req)),
            ),
            "ragDeleteDocument" => envelope_json(
                parse_json::<RagDeleteDocumentRequest>(payload_json)
                    .and_then(|req| self.rag_delete_document(req)),
            ),
            "extractDocumentText" => envelope_json(
                parse_json::<DocumentExtractRequest>(payload_json)
                    .and_then(|req| self.extract_document_text(&req)),
            ),
            "estimateTokens" => envelope_json(
                parse_json::<TokenEstimateRequest>(payload_json)
                    .map(|req| self.estimate_tokens(&req)),
            ),
            "validateUrlSsrf" => envelope_json(
                parse_json::<SsrfCheckRequest>(payload_json)
                    .map(|req| self.validate_url_ssrf(&req)),
            ),
            "oauthPrepare" | "oauthPrepareCodex" => envelope_json(
                parse_json_or_default::<OAuthPrepareRequest>(payload_json)
                    .and_then(|req| self.oauth_prepare(&req)),
            ),
            "oauthParseCallback" => envelope_json(
                parse_json::<OAuthParseCallbackRequest>(payload_json)
                    .and_then(|req| self.oauth_parse_callback(&req)),
            ),
            "oauthRefresh" => envelope_json(
                parse_json::<OAuthRefreshRequest>(payload_json)
                    .and_then(|req| self.oauth_refresh(req)),
            ),
            "codexNormalizeRequest" => envelope_json(
                parse_json::<CodexNormalizeRequest>(payload_json)
                    .and_then(|req| self.codex_normalize_request(&req)),
            ),
            "httpRequest" => envelope_json(
                parse_json::<HttpRequestSpec>(payload_json)
                    .and_then(|req| self.http_request(req)),
            ),
            "agentEvaluateToolPolicy" => envelope_json(
                parse_json::<ToolPolicyEvalRequest>(payload_json)
                    .map(|req| self.agent_evaluate_tool_policy(&req)),
            ),
            "agentRunHeadless" => envelope_json(
                parse_json::<HeadlessRunRequest>(payload_json)
                    .and_then(|req| self.agent_run_headless(req)),
            ),
            "mcpListTools" => envelope_json(
                parse_json::<McpListToolsRequest>(payload_json)
                    .and_then(|req| self.mcp_list_tools(req)),
            ),
            "mcpCallTool" => envelope_json(
                parse_json::<McpCallToolRequest>(payload_json)
                    .and_then(|req| self.mcp_call_tool(req)),
            ),
            "localStabilizePrompt" => envelope_json(
                parse_json::<LocalPromptStabilizeRequest>(payload_json)
                    .and_then(|req| self.local_stabilize_prompt(&req)),
            ),
            "localRepairToolCalls" => envelope_json(
                parse_json::<LocalToolRepairRequest>(payload_json)
                    .and_then(|req| self.local_repair_tool_calls(&req)),
            ),
            unknown => FfiEnvelope::<()>::err(&YachiyoError::InvalidArgument(format!(
                "unknown_command:{unknown}"
            )))
            .to_json_string(),
        }
    }
}

pub fn parse_json<T: DeserializeOwned>(raw: &str) -> YachiyoResult<T> {
    serde_json::from_str(raw)
        .map_err(|e| YachiyoError::InvalidArgument(format!("invalid_json_payload: {e}")))
}

fn parse_json_or_empty<T: DeserializeOwned>(raw: &str) -> YachiyoResult<T> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        parse_json("{}")
    } else {
        parse_json(trimmed)
    }
}

fn parse_json_or_default<T: DeserializeOwned + Default>(raw: &str) -> YachiyoResult<T> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "{}" {
        Ok(T::default())
    } else {
        parse_json(trimmed)
    }
}

pub fn envelope_json<T: Serialize>(result: YachiyoResult<T>) -> String {
    FfiEnvelope::from_result(result).to_json_string()
}

#[cfg(test)]
mod status_recovery_tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::Duration;
    use yachiyo_types::host::KeystoreHost;

    struct StatusDirectBootKeystore {
        locked: AtomicBool,
        attempts: AtomicUsize,
        vault: Mutex<HashMap<String, String>>,
    }

    impl KeystoreHost for StatusDirectBootKeystore {
        fn encrypt(&self, alias: &str, plaintext: &str) -> YachiyoResult<String> {
            self.attempts.fetch_add(1, Ordering::SeqCst);
            if self.locked.load(Ordering::Acquire) {
                return Err(YachiyoError::Storage("direct_boot_locked".into()));
            }
            let key = format!("env:{alias}:{}", self.vault.lock().len() + 1);
            self.vault.lock().insert(key.clone(), plaintext.to_string());
            Ok(key)
        }

        fn decrypt(&self, _alias: &str, ciphertext: &str) -> YachiyoResult<String> {
            self.attempts.fetch_add(1, Ordering::SeqCst);
            if self.locked.load(Ordering::Acquire) {
                return Err(YachiyoError::Storage("direct_boot_locked".into()));
            }
            self.vault
                .lock()
                .get(ciphertext)
                .cloned()
                .ok_or_else(|| YachiyoError::Storage("missing".into()))
        }
    }

    #[test]
    fn status_triggers_throttled_direct_boot_recovery_without_prior_memory_call() {
        let ks = Arc::new(StatusDirectBootKeystore {
            locked: AtomicBool::new(true),
            attempts: AtomicUsize::new(0),
            vault: Mutex::new(HashMap::new()),
        });

        let rt = CoreRuntime::create();
        rt.set_host_bundle(PlatformHostBundle {
            keystore: Some(ks.clone()),
            ..Default::default()
        });
        let init_status = rt.init(":memory:", None).expect("init while locked");
        assert!(!init_status.keystore_host_attached);
        let attempts_after_init = ks.attempts.load(Ordering::SeqCst);

        // Immediate status() poll within default 3s throttle window stays false and does not hammer Keystore.
        assert!(!rt.status().keystore_host_attached);
        assert_eq!(ks.attempts.load(Ordering::SeqCst), attempts_after_init);

        // After unlock + throttle interval, status() ITSELF recovers encryption without any prior memory call!
        rt.set_keystore_retry_interval_ms(15);
        ks.locked.store(false, Ordering::Release);
        std::thread::sleep(Duration::from_millis(25));

        let healed = rt.status();
        assert!(healed.keystore_host_attached);
        assert!(ks.attempts.load(Ordering::SeqCst) > attempts_after_init);
    }
}
