use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::agent::{
    HostToolCallRequest, HostToolCallResponse, ToolApprovalDecision, ToolApprovalRequest,
};
use crate::error::{YachiyoError, YachiyoResult};
use crate::local_ipc::{LocalInferenceRequest, LocalInferenceResponse};

/// Streaming event forwarded from Rust Core back to Android/Kotlin listeners.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamSinkEvent {
    pub stream_id: String,
    pub event_type: String,
    pub payload: serde_json::Value,
    #[serde(default)]
    pub seq: u64,
}

/// Android Keystore / SecureStorage callback trait implemented by the Kotlin host.
pub trait KeystoreHost: Send + Sync {
    fn encrypt(&self, key_alias: &str, plaintext: &str) -> YachiyoResult<String>;
    fn decrypt(&self, key_alias: &str, ciphertext: &str) -> YachiyoResult<String>;
}

/// Android network environment callback trait (ConnectivityManager proxy & trust hints).
pub trait NetworkHost: Send + Sync {
    fn system_proxy_url(&self) -> Option<String>;
    fn is_network_metered(&self) -> bool {
        false
    }
}

/// Android device tool & foreground approval callback trait.
pub trait DeviceToolHost: Send + Sync {
    fn execute_tool(&self, request: &HostToolCallRequest) -> YachiyoResult<HostToolCallResponse>;
    fn request_approval(
        &self,
        request: &ToolApprovalRequest,
    ) -> YachiyoResult<ToolApprovalDecision>;
}

/// `:local_model` isolated process inference callback trait (LiteRT AAR / llama.cpp).
pub trait LocalInferenceHost: Send + Sync {
    fn run_inference(
        &self,
        request: &LocalInferenceRequest,
    ) -> YachiyoResult<LocalInferenceResponse>;
}

/// Streaming event sink implemented by Android JNI host to emit incremental deltas.
pub trait StreamEventSink: Send + Sync {
    fn on_event(&self, event: &StreamSinkEvent);
}

/// Bundle of optional platform callbacks injected from the Android Kotlin host.
#[derive(Clone, Default)]
pub struct PlatformHostBundle {
    pub keystore: Option<Arc<dyn KeystoreHost>>,
    pub network: Option<Arc<dyn NetworkHost>>,
    pub device_tools: Option<Arc<dyn DeviceToolHost>>,
    pub local_inference: Option<Arc<dyn LocalInferenceHost>>,
    pub stream_sink: Option<Arc<dyn StreamEventSink>>,
}

impl PlatformHostBundle {
    pub fn resolved_proxy_url(&self, explicit_proxy: Option<&str>) -> Option<String> {
        if let Some(url) = explicit_proxy {
            let trimmed = url.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
        self.network
            .as_ref()
            .and_then(|host| host.system_proxy_url())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    pub fn require_device_tools(&self) -> YachiyoResult<&Arc<dyn DeviceToolHost>> {
        self.device_tools
            .as_ref()
            .ok_or_else(|| YachiyoError::ForegroundRequired("device_tool_host_unavailable".into()))
    }

    pub fn require_local_inference(&self) -> YachiyoResult<&Arc<dyn LocalInferenceHost>> {
        self.local_inference
            .as_ref()
            .ok_or_else(|| YachiyoError::ForegroundRequired("local_inference_host_unavailable".into()))
    }
}
