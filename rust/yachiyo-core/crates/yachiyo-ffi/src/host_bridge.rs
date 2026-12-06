use std::sync::Arc;

use jni::objects::{GlobalRef, JObject, JString, JValue};
use jni::{JNIEnv, JavaVM};
use yachiyo_types::agent::{
    HostToolCallRequest, HostToolCallResponse, ToolApprovalDecision, ToolApprovalRequest,
};
use yachiyo_types::host::{
    DeviceToolHost, KeystoreHost, LocalInferenceHost, NetworkHost, PlatformHostBundle,
    StreamEventSink, StreamSinkEvent,
};
use yachiyo_types::local_ipc::{LocalInferenceRequest, LocalInferenceResponse};
use yachiyo_types::{YachiyoError, YachiyoResult};

/// Bridges Android Kotlin `io.github.yachiyoclaw.rustcore.RustHostBridge`
/// into Rust Core platform callback traits without leaking JNI local references.
///
/// Expected Kotlin interface methods:
/// - `fun keystoreEncrypt(keyAlias: String, plaintext: String): String`
/// - `fun keystoreDecrypt(keyAlias: String, ciphertext: String): String`
/// - `fun systemProxyUrl(): String?`
/// - `fun isNetworkMetered(): Boolean`
/// - `fun executeDeviceTool(requestJson: String): String`
/// - `fun requestToolApproval(requestJson: String): String`
/// - `fun runLocalInference(requestJson: String): String`
/// - `fun onStreamEvent(eventJson: String)`
pub struct JniHostBridge {
    jvm: JavaVM,
    bridge_obj: GlobalRef,
}

impl JniHostBridge {
    pub fn from_jobject(env: &JNIEnv<'_>, obj: &JObject<'_>) -> YachiyoResult<Arc<Self>> {
        if obj.is_null() {
            return Err(YachiyoError::InvalidArgument(
                "host_bridge_object_is_null".into(),
            ));
        }
        let jvm = env
            .get_java_vm()
            .map_err(|e| YachiyoError::Internal(format!("jni_get_java_vm_failed: {e}")))?;
        let bridge_obj = env
            .new_global_ref(obj)
            .map_err(|e| YachiyoError::Internal(format!("jni_new_global_ref_failed: {e}")))?;
        Ok(Arc::new(Self { jvm, bridge_obj }))
    }

    pub fn into_host_bundle(self: Arc<Self>) -> PlatformHostBundle {
        PlatformHostBundle {
            keystore: Some(self.clone()),
            network: Some(self.clone()),
            device_tools: Some(self.clone()),
            local_inference: Some(self.clone()),
            stream_sink: Some(self),
        }
    }

    fn call_string_1(&self, method: &str, arg1: &str) -> YachiyoResult<Option<String>> {
        let mut env = self
            .jvm
            .attach_current_thread()
            .map_err(|e| YachiyoError::Internal(format!("jni_attach_failed: {e}")))?;
        let outer: jni::errors::Result<YachiyoResult<Option<String>>> =
            env.with_local_frame(16, |env| {
                let j_arg1 = match env.new_string(arg1) {
                    Ok(s) => s,
                    Err(e) => {
                        return Ok(Err(YachiyoError::Internal(format!(
                            "jni_new_string_failed: {e}"
                        ))));
                    }
                };
                let res = env.call_method(
                    self.bridge_obj.as_obj(),
                    method,
                    "(Ljava/lang/String;)Ljava/lang/String;",
                    &[JValue::Object(j_arg1.as_ref())],
                );
                Ok(Self::finish_string_result(env, method, res))
            });
        outer.map_err(|e| YachiyoError::Internal(format!("jni_local_frame_{method}_failed: {e}")))?
    }

    fn call_string_2(
        &self,
        method: &str,
        arg1: &str,
        arg2: &str,
    ) -> YachiyoResult<Option<String>> {
        let mut env = self
            .jvm
            .attach_current_thread()
            .map_err(|e| YachiyoError::Internal(format!("jni_attach_failed: {e}")))?;
        let outer: jni::errors::Result<YachiyoResult<Option<String>>> =
            env.with_local_frame(16, |env| {
                let j_arg1 = match env.new_string(arg1) {
                    Ok(s) => s,
                    Err(e) => {
                        return Ok(Err(YachiyoError::Internal(format!(
                            "jni_new_string_failed: {e}"
                        ))));
                    }
                };
                let j_arg2 = match env.new_string(arg2) {
                    Ok(s) => s,
                    Err(e) => {
                        return Ok(Err(YachiyoError::Internal(format!(
                            "jni_new_string_failed: {e}"
                        ))));
                    }
                };
                let res = env.call_method(
                    self.bridge_obj.as_obj(),
                    method,
                    "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                    &[
                        JValue::Object(j_arg1.as_ref()),
                        JValue::Object(j_arg2.as_ref()),
                    ],
                );
                Ok(Self::finish_string_result(env, method, res))
            });
        outer.map_err(|e| YachiyoError::Internal(format!("jni_local_frame_{method}_failed: {e}")))?
    }

    fn call_string_0(&self, method: &str) -> YachiyoResult<Option<String>> {
        let mut env = self
            .jvm
            .attach_current_thread()
            .map_err(|e| YachiyoError::Internal(format!("jni_attach_failed: {e}")))?;
        let outer: jni::errors::Result<YachiyoResult<Option<String>>> =
            env.with_local_frame(16, |env| {
                let res = env.call_method(
                    self.bridge_obj.as_obj(),
                    method,
                    "()Ljava/lang/String;",
                    &[],
                );
                Ok(Self::finish_string_result(env, method, res))
            });
        outer.map_err(|e| YachiyoError::Internal(format!("jni_local_frame_{method}_failed: {e}")))?
    }

    fn finish_string_result<'a>(
        env: &mut JNIEnv<'a>,
        method: &str,
        res: jni::errors::Result<jni::objects::JValueOwned<'a>>,
    ) -> YachiyoResult<Option<String>> {
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
            return Err(YachiyoError::Internal(format!(
                "host_bridge_exception_in_{method}"
            )));
        }
        let val = res.map_err(|e| {
            let _ = env.exception_clear();
            YachiyoError::Internal(format!("host_bridge_call_{method}_failed: {e}"))
        })?;
        let obj = val
            .l()
            .map_err(|e| YachiyoError::Internal(format!("host_bridge_{method}_not_object: {e}")))?;
        if obj.is_null() {
            return Ok(None);
        }
        let jstr = JString::from(obj);
        let rust_str = env
            .get_string(&jstr)
            .map_err(|e| YachiyoError::Internal(format!("host_bridge_{method}_utf8_failed: {e}")))?;
        Ok(Some(rust_str.to_string_lossy().into_owned()))
    }
}

impl KeystoreHost for JniHostBridge {
    fn encrypt(&self, key_alias: &str, plaintext: &str) -> YachiyoResult<String> {
        self.call_string_2("keystoreEncrypt", key_alias, plaintext)?
            .ok_or_else(|| YachiyoError::Internal("host_keystore_encrypt_returned_null".into()))
    }

    fn decrypt(&self, key_alias: &str, ciphertext: &str) -> YachiyoResult<String> {
        self.call_string_2("keystoreDecrypt", key_alias, ciphertext)?
            .ok_or_else(|| YachiyoError::Internal("host_keystore_decrypt_returned_null".into()))
    }
}

impl NetworkHost for JniHostBridge {
    fn system_proxy_url(&self) -> Option<String> {
        self.call_string_0("systemProxyUrl")
            .ok()
            .flatten()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    fn is_network_metered(&self) -> bool {
        let Ok(mut env) = self.jvm.attach_current_thread() else {
            return false;
        };
        let result: jni::errors::Result<bool> = env.with_local_frame(8, |env| {
            let res = env.call_method(self.bridge_obj.as_obj(), "isNetworkMetered", "()Z", &[]);
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
                return Ok(false);
            }
            Ok(res.ok().and_then(|v| v.z().ok()).unwrap_or(false))
        });
        result.unwrap_or(false)
    }
}

impl DeviceToolHost for JniHostBridge {
    fn execute_tool(&self, request: &HostToolCallRequest) -> YachiyoResult<HostToolCallResponse> {
        let payload = serde_json::to_string(request)
            .map_err(|e| YachiyoError::Internal(format!("serialize_host_tool_request: {e}")))?;
        let raw = self
            .call_string_1("executeDeviceTool", &payload)?
            .ok_or_else(|| YachiyoError::ForegroundRequired("device_tool_returned_null".into()))?;
        serde_json::from_str(&raw)
            .map_err(|e| YachiyoError::Protocol(format!("parse_host_tool_response: {e}")))
    }

    fn request_approval(
        &self,
        request: &ToolApprovalRequest,
    ) -> YachiyoResult<ToolApprovalDecision> {
        let payload = serde_json::to_string(request)
            .map_err(|e| YachiyoError::Internal(format!("serialize_approval_request: {e}")))?;
        let raw = self
            .call_string_1("requestToolApproval", &payload)?
            .ok_or_else(|| YachiyoError::PolicyDenied("approval_returned_null".into()))?;
        serde_json::from_str(&raw)
            .map_err(|e| YachiyoError::Protocol(format!("parse_approval_decision: {e}")))
    }
}

impl LocalInferenceHost for JniHostBridge {
    fn run_inference(
        &self,
        request: &LocalInferenceRequest,
    ) -> YachiyoResult<LocalInferenceResponse> {
        let payload = serde_json::to_string(request)
            .map_err(|e| YachiyoError::Internal(format!("serialize_local_inference: {e}")))?;
        let raw = self
            .call_string_1("runLocalInference", &payload)?
            .ok_or_else(|| {
                YachiyoError::ForegroundRequired("local_inference_returned_null".into())
            })?;
        serde_json::from_str(&raw)
            .map_err(|e| YachiyoError::Protocol(format!("parse_local_inference_response: {e}")))
    }
}

impl StreamEventSink for JniHostBridge {
    fn on_event(&self, event: &StreamSinkEvent) {
        let Ok(payload) = serde_json::to_string(event) else {
            return;
        };
        let Ok(mut env) = self.jvm.attach_current_thread() else {
            return;
        };
        let _: jni::errors::Result<()> = env.with_local_frame(16, |env| {
            let Ok(j_payload) = env.new_string(&payload) else {
                return Ok(());
            };
            let _ = env.call_method(
                self.bridge_obj.as_obj(),
                "onStreamEvent",
                "(Ljava/lang/String;)V",
                &[JValue::Object(j_payload.as_ref())],
            );
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            Ok(())
        });
    }
}
