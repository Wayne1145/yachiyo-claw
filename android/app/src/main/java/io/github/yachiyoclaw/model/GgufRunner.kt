package io.github.yachiyoclaw.model

import java.io.File
import org.json.JSONArray
import org.json.JSONObject

/** Owns the process-wide llama.cpp model. Tool execution remains outside the model runtime. */
object GgufRunner {
  fun interface TokenCallback {
    fun onToken(chunk: String)
  }

  init {
    System.loadLibrary("yachiyo_llama")
  }

  @JvmStatic
  @Synchronized
  fun load(modelPath: String, requestId: String, eager: Boolean, gpuLayers: Int, cpuThreads: Int) {
    require(File(modelPath).isFile) { "local_model_file_missing" }
    require(LocalModelFormat.isRunnableGgufPath(modelPath)) { "local_model_not_gguf" }
    nativeLoad(modelPath, requestId, eager, gpuLayers.coerceAtLeast(0), cpuThreads.coerceAtLeast(1))
  }

  @JvmStatic
  fun loadProgress(): Float = nativeLoadProgress().coerceIn(0f, 1f)

  @JvmStatic fun layerCount(modelPath: String): Int = nativeLayerCount(modelPath).coerceAtLeast(0)

  @JvmStatic fun gpuAvailable(): Boolean = nativeGpuAvailable()

  @JvmStatic fun runtimeMetrics(): JSONObject = JSONObject(nativeRuntimeMetrics())

  @JvmStatic
  @JvmOverloads
  @Synchronized
  fun infer(
    modelPath: String,
    messages: JSONArray,
    maxTokens: Int,
    requestId: String,
    gpuLayers: Int,
    cpuThreads: Int,
    streamPath: String? = null,
    enableThinking: Boolean = false,
    ephemeral: Boolean = false,
    tokenCallback: TokenCallback? = null,
    maxContextTokens: Int = 4096,
  ): String {
    require(File(modelPath).isFile) { "local_model_file_missing" }
    require(LocalModelFormat.isRunnableGgufPath(modelPath)) { "local_model_not_gguf" }

    val formatted = GgufPromptFormatter.formatMessages(messages)
    require(formatted.contents.isNotEmpty()) { "local_model_messages_required" }
    return nativeInfer(
      modelPath,
      formatted.roles,
      formatted.contents,
      maxTokens.coerceIn(1, 8192),
      maxContextTokens.coerceIn(512, 16384),
      requestId,
      gpuLayers.coerceAtLeast(0),
      cpuThreads.coerceAtLeast(1),
      if (tokenCallback != null) null else streamPath,
      enableThinking,
      ephemeral,
      tokenCallback,
    )
  }

  @JvmStatic
  fun cancel(requestId: String) {
    nativeCancel(requestId)
  }

  @JvmStatic
  fun unload() {
    nativeCancel("")
    nativeUnload()
  }

  @JvmStatic
  private external fun nativeLoad(modelPath: String, requestId: String, eager: Boolean, gpuLayers: Int, cpuThreads: Int)

  @JvmStatic private external fun nativeLoadProgress(): Float

  @JvmStatic private external fun nativeLayerCount(modelPath: String): Int

  @JvmStatic private external fun nativeGpuAvailable(): Boolean

  @JvmStatic private external fun nativeRuntimeMetrics(): String

  @JvmStatic
  private external fun nativeInfer(
    modelPath: String,
    roles: Array<String>,
    contents: Array<String>,
    maxTokens: Int,
    maxContextTokens: Int,
    requestId: String,
    gpuLayers: Int,
    cpuThreads: Int,
    streamPath: String?,
    enableThinking: Boolean,
    ephemeral: Boolean,
    tokenCallback: TokenCallback?,
  ): String

  @JvmStatic private external fun nativeCancel(requestId: String)

  @JvmStatic private external fun nativeUnload()
}
