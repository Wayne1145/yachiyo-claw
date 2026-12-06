use serde::{Deserialize, Serialize};

use crate::storage::StorageStats;

pub const CORE_ABI_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EngineReadiness {
    pub storage: bool,
    pub net: bool,
    pub agent: bool,
    pub local_ipc: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoreStatus {
    pub version: String,
    pub abi_version: u32,
    pub initialized: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub db_path: Option<String>,
    pub engines: EngineReadiness,
    pub proxy_configured: bool,
    pub keystore_host_attached: bool,
    pub device_host_attached: bool,
    pub local_inference_host_attached: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_stats: Option<StorageStats>,
}
