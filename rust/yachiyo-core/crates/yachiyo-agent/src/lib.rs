//! Unified Multi-Provider Agent Runtime, Tool Broker, MCP Client & Headless Runner.
//!
//! Owned by `@rust-agent`. Preserves the `AgentEngine` public facade wired by `yachiyo-ffi`
//! while exposing modular `broker`, `mcp`, `runtime`, `headless`, and `transport` engines.

pub mod broker;
pub mod headless;
pub mod mcp;
pub mod runtime;
pub mod transport;

#[cfg(test)]
mod tests;

use std::sync::Arc;

use yachiyo_net::NetEngine;
use yachiyo_storage::StorageEngine;
use yachiyo_types::agent::{
    HeadlessRunRequest, HeadlessRunResult, McpCallToolRequest, McpCallToolResult,
    McpListToolsRequest, McpListToolsResult, ToolPolicyEvalRequest, ToolPolicyEvalResult,
};
use yachiyo_types::{PlatformHostBundle, YachiyoResult};

use crate::broker::ToolBroker;
use crate::headless::run_headless_task;
use crate::mcp::McpClient;
use crate::transport::{CancellationToken, HttpTransport, NetEngineTransport};

/// Unified facade backing `yachiyo-ffi` (`nativeAgentEvaluateToolPolicy`,
/// `nativeAgentRunHeadless`, `nativeMcpListTools`, `nativeMcpCallTool`).
pub struct AgentEngine {
    transport: Arc<dyn HttpTransport>,
    storage: Option<Arc<StorageEngine>>,
    hosts: PlatformHostBundle,
    broker: Arc<ToolBroker>,
}

impl AgentEngine {
    pub fn new(
        net: Arc<NetEngine>,
        storage: Option<Arc<StorageEngine>>,
        hosts: PlatformHostBundle,
    ) -> Self {
        Self::new_with_transport(Arc::new(NetEngineTransport::new(net)), storage, hosts)
    }

    pub fn new_with_transport(
        transport: Arc<dyn HttpTransport>,
        storage: Option<Arc<StorageEngine>>,
        hosts: PlatformHostBundle,
    ) -> Self {
        Self {
            transport,
            storage,
            hosts,
            broker: Arc::new(ToolBroker::default()),
        }
    }

    pub fn broker(&self) -> &Arc<ToolBroker> {
        &self.broker
    }

    pub fn evaluate_tool_policy(&self, req: &ToolPolicyEvalRequest) -> ToolPolicyEvalResult {
        self.broker.evaluate_policy(req)
    }

    pub async fn run_headless(&self, req: HeadlessRunRequest) -> YachiyoResult<HeadlessRunResult> {
        self.run_headless_cancellable(req, CancellationToken::new())
            .await
    }

    pub async fn run_headless_cancellable(
        &self,
        req: HeadlessRunRequest,
        cancel: CancellationToken,
    ) -> YachiyoResult<HeadlessRunResult> {
        run_headless_task(
            req,
            self.transport.clone(),
            self.storage.clone(),
            self.hosts.clone(),
            cancel,
            None,
        )
        .await
    }

    pub async fn mcp_list_tools(
        &self,
        req: McpListToolsRequest,
    ) -> YachiyoResult<McpListToolsResult> {
        self.mcp_list_tools_cancellable(req, None).await
    }

    pub async fn mcp_list_tools_cancellable(
        &self,
        req: McpListToolsRequest,
        cancel: Option<CancellationToken>,
    ) -> YachiyoResult<McpListToolsResult> {
        let ephemeral_session = req.server.session_id.is_none();
        let client = McpClient::new(req.server, self.transport.clone())?;
        let outcome = client.list_tools(cancel.as_ref()).await;
        if ephemeral_session {
            let _ = client.close().await;
        }
        outcome
    }

    pub async fn mcp_call_tool(
        &self,
        req: McpCallToolRequest,
    ) -> YachiyoResult<McpCallToolResult> {
        self.mcp_call_tool_cancellable(req, None).await
    }

    pub async fn mcp_call_tool_cancellable(
        &self,
        req: McpCallToolRequest,
        cancel: Option<CancellationToken>,
    ) -> YachiyoResult<McpCallToolResult> {
        let ephemeral_session = req.server.session_id.is_none();
        let client = McpClient::new(req.server, self.transport.clone())?;
        let outcome = client
            .call_tool(&req.tool_name, req.arguments, cancel.as_ref())
            .await;
        if ephemeral_session {
            let _ = client.close().await;
        }
        outcome
    }
}
