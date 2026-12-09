//! Single `cdylib` (`libyachiyo_core.so`) JNI bridge & process-wide runtime for Yachiyo Claw.

pub mod host_bridge;
pub mod jni_bridge;
pub mod runtime;

pub use runtime::CoreRuntime;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn lifecycle_init_status_proxy_and_shutdown() {
        let rt = CoreRuntime::create();

        let before = rt.status();
        assert!(!before.initialized);
        assert!(!before.engines.storage);
        assert!(before.engines.net);
        assert!(before.engines.agent);
        assert!(before.engines.local_ipc);

        let after_init = rt
            .init(":memory:", Some("http://127.0.0.1:7890".into()))
            .expect("init in-memory succeeds");
        assert!(after_init.initialized);
        assert!(after_init.engines.storage);
        assert!(after_init.proxy_configured);

        let cleared = rt.set_proxy(None);
        assert!(!cleared.proxy_configured);

        let sd = rt.shutdown();
        assert!(sd.shutdown);
        assert!(!rt.status().initialized);
    }

    #[test]
    fn dispatch_command_envelopes_status_tokens_and_unknown_command() {
        let rt = CoreRuntime::create();

        let status_json: Value =
            serde_json::from_str(&rt.dispatch_command("status", "{}")).expect("valid json");
        assert_eq!(status_json["ok"], true);
        assert_eq!(status_json["data"]["abiVersion"], 1);

        let tok_json: Value = serde_json::from_str(
            &rt.dispatch_command("estimateTokens", r#"{"text":"Hello Yachiyo Claw"}"#),
        )
        .expect("valid json");
        assert_eq!(tok_json["ok"], true);
        assert!(tok_json["data"]["tokens"].as_u64().unwrap_or(0) > 0);

        let unknown_json: Value =
            serde_json::from_str(&rt.dispatch_command("doesNotExist", "{}")).expect("valid json");
        assert_eq!(unknown_json["ok"], false);
        assert_eq!(unknown_json["error"]["code"], "invalid_argument");
    }

    #[test]
    fn storage_calls_fail_cleanly_before_init() {
        let rt = CoreRuntime::create();
        let resp: Value =
            serde_json::from_str(&rt.dispatch_command("memoryList", "{}")).expect("valid json");
        assert_eq!(resp["ok"], false);
        assert_eq!(resp["error"]["code"], "storage_error");
    }

    #[test]
    fn keystore_host_status_is_honest_and_supports_memory_get_clear_rag_embeddings_and_cancel() {
        use parking_lot::Mutex;
        use std::collections::HashMap;
        use std::sync::Arc;
        use yachiyo_types::host::{KeystoreHost, PlatformHostBundle};
        use yachiyo_types::{YachiyoError, YachiyoResult};

        struct GoodKeystore(Mutex<HashMap<String, String>>);
        impl KeystoreHost for GoodKeystore {
            fn encrypt(&self, alias: &str, plaintext: &str) -> YachiyoResult<String> {
                let k = format!("env:{alias}:{}", self.0.lock().len() + 1);
                self.0.lock().insert(k.clone(), plaintext.to_string());
                Ok(k)
            }
            fn decrypt(&self, _alias: &str, ciphertext: &str) -> YachiyoResult<String> {
                self.0
                    .lock()
                    .get(ciphertext)
                    .cloned()
                    .ok_or_else(|| YachiyoError::Storage("missing".into()))
            }
        }

        struct FailingKeystore;
        impl KeystoreHost for FailingKeystore {
            fn encrypt(&self, _alias: &str, _plaintext: &str) -> YachiyoResult<String> {
                Err(YachiyoError::Storage("keystore_locked".into()))
            }
            fn decrypt(&self, _alias: &str, _ciphertext: &str) -> YachiyoResult<String> {
                Err(YachiyoError::Storage("keystore_locked".into()))
            }
        }

        // 1. Without keystore host, keystoreHostAttached MUST be false!
        let rt = CoreRuntime::create();
        let st_no_ks = rt.init(":memory:", None).expect("init without ks");
        assert!(!st_no_ks.keystore_host_attached);

        // 2. Failing keystore MUST report keystoreHostAttached = false AND fail closed on writes!
        rt.set_host_bundle(PlatformHostBundle {
            keystore: Some(Arc::new(FailingKeystore)),
            ..Default::default()
        });
        assert!(!rt.status().keystore_host_attached);
        let denied_upsert: Value = serde_json::from_str(
            &rt.dispatch_command("memoryUpsert", r#"{"content":"Must not write plaintext"}"#),
        )
        .unwrap();
        assert_eq!(denied_upsert["ok"], false);
        assert!(denied_upsert["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("memory_encrypted_keystore_required"));

        // 3. Working keystore activates encryption and reports keystoreHostAttached = true!
        rt.set_host_bundle(PlatformHostBundle {
            keystore: Some(Arc::new(GoodKeystore(Mutex::new(HashMap::new())))),
            ..Default::default()
        });
        assert!(rt.status().keystore_host_attached);

        // 4. memoryUpsert (without id -> dedup) -> memoryGet -> memoryClear
        let up1: Value = serde_json::from_str(
            &rt.dispatch_command("memoryUpsert", r#"{"content":"Likes dark glass UI"}"#),
        )
        .unwrap();
        assert_eq!(up1["ok"], true);
        let id = up1["data"]["id"].as_str().unwrap().to_string();

        let up2: Value = serde_json::from_str(
            &rt.dispatch_command("memoryUpsert", r#"{"content":"  likes dark glass ui  "}"#),
        )
        .unwrap();
        assert_eq!(up2["data"]["id"].as_str().unwrap(), id);

        let got: Value = serde_json::from_str(
            &rt.dispatch_command("memoryGet", &format!(r#"{{"id":"{id}"}}"#)),
        )
        .unwrap();
        assert_eq!(got["ok"], true);
        assert_eq!(got["data"]["found"], true);
        assert_eq!(got["data"]["item"]["content"], "Likes dark glass UI");

        let cleared: Value =
            serde_json::from_str(&rt.dispatch_command("memoryClear", "{}")).unwrap();
        assert_eq!(cleared["ok"], true);
        assert_eq!(cleared["data"]["cleared"], 1);

        // 5. RAG index -> returns chunks -> update embeddings by exact chunkId -> getChunks
        let indexed: Value = serde_json::from_str(&rt.dispatch_command(
            "ragIndexDocument",
            r#"{"id":"doc-1","knowledgeBaseId":"kb:1","title":"t.md","content":"Hello vector alignment test"}"#,
        ))
        .unwrap();
        assert_eq!(indexed["ok"], true);
        let chunk_id = indexed["data"]["chunks"][0]["chunkId"]
            .as_str()
            .expect("chunkId returned");
        let upd: Value = serde_json::from_str(&rt.dispatch_command(
            "ragUpdateChunkEmbeddings",
            &format!(
                r#"{{"documentId":"doc-1","embeddings":[{{"chunkId":"{chunk_id}","embedding":[1.0,0.0]}}]}}"#
            ),
        ))
        .unwrap();
        assert_eq!(upd["ok"], true);
        assert_eq!(upd["data"]["updated"], 1);

        let chunks: Value = serde_json::from_str(&rt.dispatch_command(
            "ragGetChunks",
            r#"{"knowledgeBaseId":"kb:1","selectors":[{"documentId":"doc-1","chunkIndex":0}]}"#,
        ))
        .unwrap();
        assert_eq!(chunks["ok"], true);
        assert_eq!(chunks["data"][0]["chunkId"], chunk_id);

        // 6. cancelRequest cleanly returns false for unknown requestId
        let cancel: Value = serde_json::from_str(
            &rt.dispatch_command("cancelRequest", r#"{"requestId":"missing-req"}"#),
        )
        .unwrap();
        assert_eq!(cancel["ok"], true);
        assert_eq!(cancel["data"]["cancelled"], false);
    }

    #[test]
    fn runtime_direct_boot_locked_keystore_self_heals_after_unlock() {
        use parking_lot::Mutex;
        use std::collections::HashMap;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        use std::time::Duration;
        use yachiyo_types::host::{KeystoreHost, PlatformHostBundle};
        use yachiyo_types::{YachiyoError, YachiyoResult};

        struct UnlockableKeystore {
            locked: AtomicBool,
            vault: Mutex<HashMap<String, String>>,
        }
        impl KeystoreHost for UnlockableKeystore {
            fn encrypt(&self, alias: &str, plaintext: &str) -> YachiyoResult<String> {
                if self.locked.load(Ordering::Acquire) {
                    return Err(YachiyoError::Storage("direct_boot_locked".into()));
                }
                let k = format!("env:{alias}:{}", self.vault.lock().len() + 1);
                self.vault.lock().insert(k.clone(), plaintext.to_string());
                Ok(k)
            }
            fn decrypt(&self, _alias: &str, ciphertext: &str) -> YachiyoResult<String> {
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

        let ks = Arc::new(UnlockableKeystore {
            locked: AtomicBool::new(true),
            vault: Mutex::new(HashMap::new()),
        });

        let rt = CoreRuntime::create();
        rt.set_host_bundle(PlatformHostBundle {
            keystore: Some(ks.clone()),
            ..Default::default()
        });
        let init_status = rt.init(":memory:", None).expect("init succeeds while locked");
        assert!(!init_status.keystore_host_attached);

        // While locked, memoryUpsert and memorySearch fail closed.
        let denied: Value = serde_json::from_str(
            &rt.dispatch_command("memoryUpsert", r#"{"content":"Blocked during Direct Boot"}"#),
        )
        .unwrap();
        assert_eq!(denied["ok"], false);
        assert!(denied["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("memory_encrypted_keystore_required"));

        // Unlock device and wait past throttled retry interval -> self-heals transparently!
        rt.set_keystore_retry_interval_ms(15);
        ks.locked.store(false, Ordering::Release);
        std::thread::sleep(Duration::from_millis(25));

        let healed: Value = serde_json::from_str(
            &rt.dispatch_command("memoryUpsert", r#"{"content":"Unlocked after Direct Boot"}"#),
        )
        .unwrap();
        assert_eq!(healed["ok"], true);
        assert!(rt.status().keystore_host_attached);

        let searched: Value = serde_json::from_str(
            &rt.dispatch_command("memorySearch", r#"{"query":"Unlocked Direct Boot","limit":5}"#),
        )
        .unwrap();
        assert_eq!(searched["ok"], true);
        assert_eq!(searched["data"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn ffi_panic_boundary_converts_unwind_to_error_envelope_and_try_create_is_fallible() {
        let rt = CoreRuntime::try_create().expect("fallible runtime init succeeds");
        assert!(rt.status().engines.net);

        let panicked: Value = serde_json::from_str(&jni_bridge::catch_panic_to_json(|| {
            panic!("synthetic_ffi_boundary_panic")
        }))
        .expect("panic envelope must be valid JSON");
        assert_eq!(panicked["ok"], false);
        assert_eq!(panicked["error"]["code"], "internal_error");
        assert!(panicked["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("rust_ffi_panic: synthetic_ffi_boundary_panic"));
    }
}
