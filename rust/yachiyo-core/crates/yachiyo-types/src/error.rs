use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Unified error type shared across all Yachiyo Core crates and the JNI boundary.
#[derive(Debug, Error)]
pub enum YachiyoError {
    #[error("invalid argument: {0}")]
    InvalidArgument(String),

    #[error("not found: {0}")]
    NotFound(String),

    #[error("storage error: {0}")]
    Storage(String),

    #[error("network error: {0}")]
    Network(String),

    #[error("ssrf blocked ({url}): {reason}")]
    SsrfBlocked { url: String, reason: String },

    #[error("auth error: {0}")]
    Auth(String),

    #[error("timeout: {0}")]
    Timeout(String),

    #[error("cancelled: {0}")]
    Cancelled(String),

    #[error("foreground interaction required: {0}")]
    ForegroundRequired(String),

    #[error("policy denied: {0}")]
    PolicyDenied(String),

    #[error("protocol error: {0}")]
    Protocol(String),

    #[error("document parse error: {0}")]
    DocumentParse(String),

    #[error("internal error: {0}")]
    Internal(String),
}

impl YachiyoError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidArgument(_) => "invalid_argument",
            Self::NotFound(_) => "not_found",
            Self::Storage(_) => "storage_error",
            Self::Network(_) => "network_error",
            Self::SsrfBlocked { .. } => "ssrf_blocked",
            Self::Auth(_) => "auth_error",
            Self::Timeout(_) => "timeout",
            Self::Cancelled(_) => "cancelled",
            Self::ForegroundRequired(_) => "foreground_required",
            Self::PolicyDenied(_) => "policy_denied",
            Self::Protocol(_) => "protocol_error",
            Self::DocumentParse(_) => "document_parse_error",
            Self::Internal(_) => "internal_error",
        }
    }

    pub fn is_retryable(&self) -> bool {
        matches!(self, Self::Network(_) | Self::Timeout(_))
    }

    pub fn to_error_info(&self) -> FfiErrorInfo {
        FfiErrorInfo {
            code: self.code().to_string(),
            message: self.to_string(),
            retryable: self.is_retryable(),
        }
    }
}

pub type YachiyoResult<T> = Result<T, YachiyoError>;

/// Structured error payload serialized across JNI to Kotlin/TypeScript.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FfiErrorInfo {
    pub code: String,
    pub message: String,
    #[serde(default)]
    pub retryable: bool,
}

/// Uniform JSON envelope returned by every JNI call on `RustCoreNative`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FfiEnvelope<T> {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<FfiErrorInfo>,
}

impl<T: Serialize> FfiEnvelope<T> {
    pub fn ok(data: T) -> Self {
        Self {
            ok: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn err(error: &YachiyoError) -> Self {
        Self {
            ok: false,
            data: None,
            error: Some(error.to_error_info()),
        }
    }

    pub fn from_result(result: YachiyoResult<T>) -> Self {
        match result {
            Ok(data) => Self::ok(data),
            Err(err) => Self::err(&err),
        }
    }

    pub fn to_json_string(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|e| {
            format!(
                "{{\"ok\":false,\"error\":{{\"code\":\"serialization_error\",\"message\":{},\"retryable\":false}}}}",
                serde_json::to_string(&e.to_string()).unwrap_or_else(|_| "\"failed\"".to_string())
            )
        })
    }
}
