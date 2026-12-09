use std::sync::Arc;

use jni::objects::{GlobalRef, JClass, JMethodID, JObject, JString, JValue};
use jni::signature::{Primitive, ReturnType};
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

/// Pre-resolved `JMethodID`s for `io.github.yachiyoclaw.rustcore.RustHostBridge`.
///
/// Resolved once when attaching the host bridge so high-frequency callbacks (such as
/// 60–80 tok/s `onStreamEvent`) never perform per-call `GetObjectClass` or reflective
/// `GetMethodID` lookups. Kept valid by pinning `_bridge_class` via a JNI `GlobalRef`.
struct CachedHostMethods {
    keystore_encrypt: JMethodID,
    keystore_decrypt: JMethodID,
    system_proxy_url: JMethodID,
    is_network_metered: JMethodID,
    execute_device_tool: JMethodID,
    request_tool_approval: JMethodID,
    run_local_inference: JMethodID,
    on_stream_event: JMethodID,
}

/// Bridges Android Kotlin `io.github.yachiyoclaw.rustcore.RustHostBridge`
/// into Rust Core platform callback traits without leaking JNI local references,
/// without per-call reflective method lookup, and without repeated ART thread
/// attach/detach churn on Tokio worker threads.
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
    /// Pins the concrete host bridge `jclass` so cached `JMethodID` handles remain valid
    /// under JNI class-unloading rules for the entire lifetime of `JniHostBridge`.
    _bridge_class: GlobalRef,
    methods: CachedHostMethods,
}

impl JniHostBridge {
    pub fn from_jobject(env: &mut JNIEnv<'_>, obj: &JObject<'_>) -> YachiyoResult<Arc<Self>> {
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

        let outer: jni::errors::Result<YachiyoResult<(GlobalRef, CachedHostMethods)>> =
            env.with_local_frame(16, |env| {
                let cls = match env.get_object_class(obj) {
                    Ok(c) => c,
                    Err(e) => {
                        Self::clear_pending_exception(env);
                        return Ok(Err(YachiyoError::Internal(format!(
                            "jni_get_object_class_failed: {e}"
                        ))));
                    }
                };
                let bridge_class = match env.new_global_ref(&cls) {
                    Ok(r) => r,
                    Err(e) => {
                        Self::clear_pending_exception(env);
                        return Ok(Err(YachiyoError::Internal(format!(
                            "jni_pin_bridge_class_failed: {e}"
                        ))));
                    }
                };
                let methods = match Self::resolve_cached_methods(env, &cls) {
                    Ok(m) => m,
                    Err(err) => return Ok(Err(err)),
                };
                Ok(Ok((bridge_class, methods)))
            });

        let (bridge_class, methods) = outer
            .map_err(|e| YachiyoError::Internal(format!("jni_host_bridge_init_frame_failed: {e}")))?
            ?;

        Ok(Arc::new(Self {
            jvm,
            bridge_obj,
            _bridge_class: bridge_class,
            methods,
        }))
    }

    fn resolve_cached_methods(
        env: &mut JNIEnv<'_>,
        cls: &JClass<'_>,
    ) -> YachiyoResult<CachedHostMethods> {
        Ok(CachedHostMethods {
            keystore_encrypt: Self::resolve_method_id(
                env,
                cls,
                "keystoreEncrypt",
                "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
            )?,
            keystore_decrypt: Self::resolve_method_id(
                env,
                cls,
                "keystoreDecrypt",
                "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
            )?,
            system_proxy_url: Self::resolve_method_id(
                env,
                cls,
                "systemProxyUrl",
                "()Ljava/lang/String;",
            )?,
            is_network_metered: Self::resolve_method_id(env, cls, "isNetworkMetered", "()Z")?,
            execute_device_tool: Self::resolve_method_id(
                env,
                cls,
                "executeDeviceTool",
                "(Ljava/lang/String;)Ljava/lang/String;",
            )?,
            request_tool_approval: Self::resolve_method_id(
                env,
                cls,
                "requestToolApproval",
                "(Ljava/lang/String;)Ljava/lang/String;",
            )?,
            run_local_inference: Self::resolve_method_id(
                env,
                cls,
                "runLocalInference",
                "(Ljava/lang/String;)Ljava/lang/String;",
            )?,
            on_stream_event: Self::resolve_method_id(
                env,
                cls,
                "onStreamEvent",
                "(Ljava/lang/String;)V",
            )?,
        })
    }

    fn resolve_method_id(
        env: &mut JNIEnv<'_>,
        cls: &JClass<'_>,
        name: &str,
        sig: &str,
    ) -> YachiyoResult<JMethodID> {
        env.get_method_id(cls, name, sig).map_err(|e| {
            Self::clear_pending_exception(env);
            YachiyoError::Internal(format!("jni_resolve_method_{name}_failed: {e}"))
        })
    }

    fn clear_pending_exception(env: &mut JNIEnv<'_>) {
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
    }

    /// Permanently attaches the current native worker thread (with automatic TLS detach on
    /// thread exit). Already-attached JVM and Tokio threads take the lock-free `GetEnv` fast
    /// path without contending on ART's global `thread_list_lock_`.
    fn attach_env(&self) -> YachiyoResult<JNIEnv<'_>> {
        self.jvm
            .attach_current_thread_permanently()
            .map_err(|e| YachiyoError::Internal(format!("jni_attach_failed: {e}")))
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

    fn call_string_1(
        &self,
        method_id: JMethodID,
        method_name: &str,
        arg1: &str,
    ) -> YachiyoResult<Option<String>> {
        let mut env = self.attach_env()?;
        let outer: jni::errors::Result<YachiyoResult<Option<String>>> =
            env.with_local_frame(16, |env| {
                let j_arg1 = match env.new_string(arg1) {
                    Ok(s) => s,
                    Err(e) => {
                        Self::clear_pending_exception(env);
                        return Ok(Err(YachiyoError::Internal(format!(
                            "jni_new_string_failed: {e}"
                        ))));
                    }
                };
                let args = [JValue::Object(j_arg1.as_ref()).as_jni()];
                // SAFETY: `method_id` was resolved from `bridge_obj`'s pinned runtime class with
                // signature `(Ljava/lang/String;)Ljava/lang/String;` and `j_arg1` is a valid
                // local `JString` reference within this local frame.
                let res = unsafe {
                    env.call_method_unchecked(
                        self.bridge_obj.as_obj(),
                        method_id,
                        ReturnType::Object,
                        &args,
                    )
                };
                Ok(Self::finish_string_result(env, method_name, res))
            });
        outer.map_err(|e| {
            YachiyoError::Internal(format!("jni_local_frame_{method_name}_failed: {e}"))
        })?
    }

    fn call_string_2(
        &self,
        method_id: JMethodID,
        method_name: &str,
        arg1: &str,
        arg2: &str,
    ) -> YachiyoResult<Option<String>> {
        let mut env = self.attach_env()?;
        let outer: jni::errors::Result<YachiyoResult<Option<String>>> =
            env.with_local_frame(16, |env| {
                let j_arg1 = match env.new_string(arg1) {
                    Ok(s) => s,
                    Err(e) => {
                        Self::clear_pending_exception(env);
                        return Ok(Err(YachiyoError::Internal(format!(
                            "jni_new_string_failed: {e}"
                        ))));
                    }
                };
                let j_arg2 = match env.new_string(arg2) {
                    Ok(s) => s,
                    Err(e) => {
                        Self::clear_pending_exception(env);
                        return Ok(Err(YachiyoError::Internal(format!(
                            "jni_new_string_failed: {e}"
                        ))));
                    }
                };
                let args = [
                    JValue::Object(j_arg1.as_ref()).as_jni(),
                    JValue::Object(j_arg2.as_ref()).as_jni(),
                ];
                // SAFETY: `method_id` was resolved from `bridge_obj`'s pinned runtime class with
                // signature `(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;` and both
                // string arguments are valid local references within this frame.
                let res = unsafe {
                    env.call_method_unchecked(
                        self.bridge_obj.as_obj(),
                        method_id,
                        ReturnType::Object,
                        &args,
                    )
                };
                Ok(Self::finish_string_result(env, method_name, res))
            });
        outer.map_err(|e| {
            YachiyoError::Internal(format!("jni_local_frame_{method_name}_failed: {e}"))
        })?
    }

    fn call_string_0(
        &self,
        method_id: JMethodID,
        method_name: &str,
    ) -> YachiyoResult<Option<String>> {
        let mut env = self.attach_env()?;
        let outer: jni::errors::Result<YachiyoResult<Option<String>>> =
            env.with_local_frame(16, |env| {
                // SAFETY: `method_id` was resolved from `bridge_obj`'s pinned runtime class with
                // signature `()Ljava/lang/String;`.
                let res = unsafe {
                    env.call_method_unchecked(
                        self.bridge_obj.as_obj(),
                        method_id,
                        ReturnType::Object,
                        &[],
                    )
                };
                Ok(Self::finish_string_result(env, method_name, res))
            });
        outer.map_err(|e| {
            YachiyoError::Internal(format!("jni_local_frame_{method_name}_failed: {e}"))
        })?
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
        self.call_string_2(
            self.methods.keystore_encrypt,
            "keystoreEncrypt",
            key_alias,
            plaintext,
        )?
        .ok_or_else(|| YachiyoError::Internal("host_keystore_encrypt_returned_null".into()))
    }

    fn decrypt(&self, key_alias: &str, ciphertext: &str) -> YachiyoResult<String> {
        self.call_string_2(
            self.methods.keystore_decrypt,
            "keystoreDecrypt",
            key_alias,
            ciphertext,
        )?
        .ok_or_else(|| YachiyoError::Internal("host_keystore_decrypt_returned_null".into()))
    }
}

impl NetworkHost for JniHostBridge {
    fn system_proxy_url(&self) -> Option<String> {
        self.call_string_0(self.methods.system_proxy_url, "systemProxyUrl")
            .ok()
            .flatten()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    fn is_network_metered(&self) -> bool {
        let Ok(mut env) = self.attach_env() else {
            return false;
        };
        let result: jni::errors::Result<bool> = env.with_local_frame(8, |env| {
            // SAFETY: `is_network_metered` was resolved from `bridge_obj`'s pinned runtime class
            // with signature `()Z`.
            let res = unsafe {
                env.call_method_unchecked(
                    self.bridge_obj.as_obj(),
                    self.methods.is_network_metered,
                    ReturnType::Primitive(Primitive::Boolean),
                    &[],
                )
            };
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
            .call_string_1(
                self.methods.execute_device_tool,
                "executeDeviceTool",
                &payload,
            )?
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
            .call_string_1(
                self.methods.request_tool_approval,
                "requestToolApproval",
                &payload,
            )?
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
            .call_string_1(
                self.methods.run_local_inference,
                "runLocalInference",
                &payload,
            )?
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
        let Ok(mut env) = self.attach_env() else {
            return;
        };
        let _: jni::errors::Result<()> = env.with_local_frame(16, |env| {
            let Ok(j_payload) = env.new_string(&payload) else {
                Self::clear_pending_exception(env);
                return Ok(());
            };
            let args = [JValue::Object(j_payload.as_ref()).as_jni()];
            // SAFETY: `on_stream_event` was resolved from `bridge_obj`'s pinned runtime class
            // with signature `(Ljava/lang/String;)V` and `j_payload` is a valid local `JString`.
            let _ = unsafe {
                env.call_method_unchecked(
                    self.bridge_obj.as_obj(),
                    self.methods.on_stream_event,
                    ReturnType::Primitive(Primitive::Void),
                    &args,
                )
            };
            Self::clear_pending_exception(env);
            Ok(())
        });
    }
}
