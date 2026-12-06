pub mod agent;
pub mod error;
pub mod host;
pub mod local_ipc;
pub mod net;
pub mod status;
pub mod storage;

pub use error::{FfiEnvelope, FfiErrorInfo, YachiyoError, YachiyoResult};
pub use host::{
    DeviceToolHost, KeystoreHost, LocalInferenceHost, NetworkHost, PlatformHostBundle,
    StreamEventSink, StreamSinkEvent,
};
pub use status::{CoreStatus, EngineReadiness, CORE_ABI_VERSION};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::{MemoryKind, MemoryRecord, MemorySensitivity};

    #[test]
    fn ffi_envelope_serializes_ok_and_error() {
        let ok = FfiEnvelope::ok(serde_json::json!({ "ping": true })).to_json_string();
        assert!(ok.contains("\"ok\":true"));
        assert!(ok.contains("\"ping\":true"));

        let err = FfiEnvelope::<()>::err(&YachiyoError::SsrfBlocked {
            url: "http://127.0.0.1".into(),
            reason: "loopback".into(),
        })
        .to_json_string();
        assert!(err.contains("\"ok\":false"));
        assert!(err.contains("\"code\":\"ssrf_blocked\""));
        assert!(err.contains("\"retryable\":false"));
    }

    #[test]
    fn memory_record_roundtrips_camel_case_schema() {
        let json = r#"{
            "schemaVersion": 1,
            "id": "mem-1",
            "kind": "preference",
            "content": "Prefers concise Rust APIs",
            "confidence": 0.95,
            "sensitivity": "private",
            "tags": ["rust", "style"],
            "createdAt": 1700000000000,
            "updatedAt": 1700000000000,
            "expiresAt": null,
            "userEdited": true
        }"#;
        let parsed: MemoryRecord = serde_json::from_str(json).expect("valid MemoryRecord JSON");
        assert_eq!(parsed.kind, MemoryKind::Preference);
        assert_eq!(parsed.sensitivity, MemorySensitivity::Private);
        assert_eq!(parsed.tags, vec!["rust", "style"]);
        assert!(parsed.user_edited);
    }
}
