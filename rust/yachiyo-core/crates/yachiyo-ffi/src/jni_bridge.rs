use std::panic::{catch_unwind, AssertUnwindSafe};

use jni::objects::{JByteArray, JClass, JObject, JString};
use jni::sys::{jbyteArray, jint, jstring};
use jni::JNIEnv;
use yachiyo_types::{FfiEnvelope, PlatformHostBundle, YachiyoError, YachiyoResult};

use crate::host_bridge::JniHostBridge;
use crate::runtime::{envelope_json, CoreRuntime};

fn read_required_jstring(
    env: &mut JNIEnv<'_>,
    input: &JString<'_>,
    field: &str,
) -> YachiyoResult<String> {
    if input.is_null() {
        return Err(YachiyoError::InvalidArgument(format!("{field}_is_null")));
    }
    let s = env
        .get_string(input)
        .map_err(|e| YachiyoError::InvalidArgument(format!("{field}_utf8_error: {e}")))?;
    Ok(s.to_string_lossy().into_owned())
}

fn read_optional_jstring(
    env: &mut JNIEnv<'_>,
    input: &JString<'_>,
) -> YachiyoResult<Option<String>> {
    if input.is_null() {
        return Ok(None);
    }
    let s = env
        .get_string(input)
        .map_err(|e| YachiyoError::InvalidArgument(format!("optional_string_utf8_error: {e}")))?;
    let owned = s.to_string_lossy().into_owned();
    if owned.trim().is_empty() {
        Ok(None)
    } else {
        Ok(Some(owned))
    }
}

fn return_jstring(env: &mut JNIEnv<'_>, json: String) -> jstring {
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_clear();
    }
    match env.new_string(json) {
        Ok(s) => s.into_raw(),
        Err(_) => {
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            std::ptr::null_mut()
        }
    }
}

fn panic_payload_message(payload: Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic".to_string()
    }
}

pub(crate) fn catch_panic_to_json<F>(f: F) -> String
where
    F: FnOnce() -> String,
{
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(out) => out,
        Err(panic_payload) => {
            let msg = panic_payload_message(panic_payload);
            FfiEnvelope::<()>::err(&YachiyoError::Internal(format!("rust_ffi_panic: {msg}")))
                .to_json_string()
        }
    }
}

fn guarded_json_call<'local, F>(env: &mut JNIEnv<'local>, f: F) -> jstring
where
    F: FnOnce(&mut JNIEnv<'local>) -> String,
{
    let json = catch_panic_to_json(|| f(env));
    return_jstring(env, json)
}

fn dispatch_single_payload<'local>(
    env: &mut JNIEnv<'local>,
    command: &str,
    payload: JString<'local>,
) -> jstring {
    guarded_json_call(env, |env| match read_optional_jstring(env, &payload) {
        Ok(raw) => match CoreRuntime::try_global() {
            Ok(rt) => rt.dispatch_command(command, raw.as_deref().unwrap_or("{}")),
            Err(err) => FfiEnvelope::<()>::err(&err).to_json_string(),
        },
        Err(err) => FfiEnvelope::<()>::err(&err).to_json_string(),
    })
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeInit<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    db_path: JString<'local>,
    proxy_url: JString<'local>,
) -> jstring {
    guarded_json_call(&mut env, |env| {
        let result = read_required_jstring(env, &db_path, "dbPath").and_then(|path| {
            let proxy = read_optional_jstring(env, &proxy_url)?;
            CoreRuntime::try_global()?.init(&path, proxy)
        });
        envelope_json(result)
    })
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeSetProxy<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    proxy_url: JString<'local>,
) -> jstring {
    guarded_json_call(&mut env, |env| {
        let result = read_optional_jstring(env, &proxy_url)
            .and_then(|proxy| Ok(CoreRuntime::try_global()?.set_proxy(proxy)));
        envelope_json(result)
    })
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeAttachHost<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    host_bridge: JObject<'local>,
) -> jstring {
    guarded_json_call(&mut env, |env| {
        let result = CoreRuntime::try_global().and_then(|rt| {
            if host_bridge.is_null() {
                Ok(rt.set_host_bundle(PlatformHostBundle::default()))
            } else {
                JniHostBridge::from_jobject(env, &host_bridge)
                    .map(|bridge| rt.set_host_bundle(bridge.into_host_bundle()))
            }
        });
        envelope_json(result)
    })
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeShutdown<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    guarded_json_call(&mut env, |_| {
        envelope_json(CoreRuntime::try_global().map(CoreRuntime::shutdown))
    })
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeStatus<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    guarded_json_call(&mut env, |_| {
        envelope_json(CoreRuntime::try_global().map(CoreRuntime::status))
    })
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeInvoke<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    command: JString<'local>,
    payload_json: JString<'local>,
) -> jstring {
    guarded_json_call(&mut env, |env| {
        match read_required_jstring(env, &command, "command") {
            Ok(cmd) => match read_optional_jstring(env, &payload_json) {
                Ok(raw) => match CoreRuntime::try_global() {
                    Ok(rt) => rt.dispatch_command(&cmd, raw.as_deref().unwrap_or("{}")),
                    Err(err) => FfiEnvelope::<()>::err(&err).to_json_string(),
                },
                Err(err) => FfiEnvelope::<()>::err(&err).to_json_string(),
            },
            Err(err) => FfiEnvelope::<()>::err(&err).to_json_string(),
        }
    })
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeCancelRequest<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    request_id: JString<'local>,
) -> jstring {
    guarded_json_call(&mut env, |env| {
        let result = read_required_jstring(env, &request_id, "requestId")
            .and_then(|id| Ok(CoreRuntime::try_global()?.cancel_request(&id)));
        envelope_json(result)
    })
}

// ---- Phase 1A: Storage / Memory / RAG / Document / Tokenizer ----

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeMemoryGet<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "memoryGet", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeMemoryClear<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    guarded_json_call(&mut env, |_| match CoreRuntime::try_global() {
        Ok(rt) => rt.dispatch_command("memoryClear", "{}"),
        Err(err) => FfiEnvelope::<()>::err(&err).to_json_string(),
    })
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeMemoryUpsert<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "memoryUpsert", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeMemorySearch<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "memorySearch", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeMemoryDelete<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "memoryDelete", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeMemoryList<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "memoryList", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeMemoryMigrateJson<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "memoryMigrateJson", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeRagIndexDocument<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "ragIndexDocument", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeRagUpdateChunkEmbeddings<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "ragUpdateChunkEmbeddings", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeRagGetChunks<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "ragGetChunks", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeRagSearch<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "ragSearch", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeRagDeleteDocument<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "ragDeleteDocument", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeExtractDocumentText<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "extractDocumentText", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeExtractDocumentBytes<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    file_name: JString<'local>,
    mime_type: JString<'local>,
    data: JByteArray<'local>,
    max_chars: jint,
) -> jstring {
    guarded_json_call(&mut env, |env| {
        let result = read_required_jstring(env, &file_name, "fileName").and_then(|name| {
            let mime = read_optional_jstring(env, &mime_type)?;
            let bytes = if data.is_null() {
                return Err(YachiyoError::InvalidArgument("data_is_null".into()));
            } else {
                env.convert_byte_array(&data).map_err(|e| {
                    YachiyoError::InvalidArgument(format!("read_byte_array_failed: {e}"))
                })?
            };
            let limit = if max_chars > 0 {
                Some(max_chars as usize)
            } else {
                None
            };
            CoreRuntime::try_global()?.extract_document_bytes(
                &name,
                mime.as_deref(),
                &bytes,
                limit,
            )
        });
        envelope_json(result)
    })
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeEstimateTokens<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "estimateTokens", payload_json)
}

// ---- Phase 1B: Net / SSRF / OAuth / Codex / HTTP ----

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeValidateUrlSsrf<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "validateUrlSsrf", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeOauthPrepareCodex<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "oauthPrepareCodex", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeOauthParseCallback<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "oauthParseCallback", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeOauthRefresh<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "oauthRefresh", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeCodexNormalizeRequest<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "codexNormalizeRequest", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeHttpRequest<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "httpRequest", payload_json)
}

// ---- Phase 2: Agent / Tool Broker / MCP / Headless ----

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeAgentEvaluateToolPolicy<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "agentEvaluateToolPolicy", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeAgentRunHeadless<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "agentRunHeadless", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeMcpListTools<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "mcpListTools", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeMcpCallTool<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "mcpCallTool", payload_json)
}

// ---- Phase 3: Local IPC / Prompt Stabilizer / Tool Repair ----

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeLocalStabilizePrompt<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "localStabilizePrompt", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeLocalRepairToolCalls<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    payload_json: JString<'local>,
) -> jstring {
    dispatch_single_payload(&mut env, "localRepairToolCalls", payload_json)
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeLocalEncodeFrame<
    'local,
>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
    version: jint,
    request_id: jint,
    seq: jint,
    kind: jint,
    payload: JByteArray<'local>,
) -> jbyteArray {
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        let bytes = if payload.is_null() {
            Vec::new()
        } else {
            env.convert_byte_array(&payload).ok()?
        };
        let encoded = CoreRuntime::try_global()
            .ok()?
            .local_encode_frame(
                version as u8,
                request_id as u32,
                seq as u32,
                kind as u8,
                bytes,
            )
            .ok()?;
        env.byte_array_from_slice(&encoded)
            .ok()
            .map(|arr| arr.into_raw())
    }));
    outcome.ok().flatten().unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_io_github_yachiyoclaw_rustcore_RustCoreNative_nativeLocalDecodeFrame<
    'local,
>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    frame_bytes: JByteArray<'local>,
) -> jstring {
    guarded_json_call(&mut env, |env| {
        let result = if frame_bytes.is_null() {
            Err(YachiyoError::InvalidArgument("frame_bytes_is_null".into()))
        } else {
            env.convert_byte_array(&frame_bytes)
                .map_err(|e| {
                    YachiyoError::InvalidArgument(format!("read_frame_bytes_failed: {e}"))
                })
                .and_then(|bytes| CoreRuntime::try_global()?.local_decode_frame(&bytes))
        };
        envelope_json(result)
    })
}
