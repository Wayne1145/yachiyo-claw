package io.github.yachiyoclaw.rustcore

/**
 * JNI declarations binding 1:1 to `libyachiyo_core.so` (`crates/yachiyo-ffi/src/jni_bridge.rs`).
 *
 * Library loading is lazy and guarded so JVM unit tests on Windows/Linux hosts without the Android
 * `.so` never crash with `UnsatisfiedLinkError` or `ExceptionInInitializerError`.
 */
object RustCoreNative {
    private const val LIBRARY_NAME = "yachiyo_core"

    private val loadLock = Any()

    @Volatile
    private var attemptedLoad: Boolean = false

    @Volatile
    private var loaded: Boolean = false

    @Volatile
    private var lastLoadError: String? = null

    @JvmStatic
    fun ensureLoaded(): Boolean {
        if (loaded) return true
        if (attemptedLoad) return false
        synchronized(loadLock) {
            if (loaded) return true
            if (attemptedLoad) return false
            attemptedLoad = true
            try {
                System.loadLibrary(LIBRARY_NAME)
                loaded = true
                lastLoadError = null
            } catch (error: UnsatisfiedLinkError) {
                loaded = false
                lastLoadError = sanitizeLoadError(error)
            } catch (error: SecurityException) {
                loaded = false
                lastLoadError = sanitizeLoadError(error)
            } catch (error: LinkageError) {
                loaded = false
                lastLoadError = sanitizeLoadError(error)
            }
            return loaded
        }
    }

    @JvmStatic
    fun isAvailable(): Boolean = ensureLoaded()

    @JvmStatic
    fun loadError(): String? {
        ensureLoaded()
        return lastLoadError
    }

    internal fun sanitizeLoadError(error: Throwable): String {
        val simpleName = error.javaClass.simpleName.ifBlank { "LinkageError" }
        val message = error.message
            ?.replace('\r', ' ')
            ?.replace('\n', ' ')
            ?.trim()
            ?.take(160)
            .orEmpty()
        return if (message.isEmpty()) simpleName else "$simpleName: $message"
    }

    // ---- Lifecycle & Generic Dispatch ----

    @JvmStatic external fun nativeInit(dbPath: String, proxyUrl: String?): String

    @JvmStatic external fun nativeSetProxy(proxyUrl: String?): String

    @JvmStatic external fun nativeAttachHost(hostBridge: RustHostBridge?): String

    @JvmStatic external fun nativeShutdown(): String

    @JvmStatic external fun nativeStatus(): String

    @JvmStatic external fun nativeInvoke(command: String, payloadJson: String?): String

    @JvmStatic external fun nativeCancelRequest(requestId: String): String

    // ---- Phase 1A: Storage / Memory / RAG / Document / Tokenizer ----

    @JvmStatic external fun nativeMemoryGet(payloadJson: String): String

    @JvmStatic external fun nativeMemoryClear(): String

    @JvmStatic external fun nativeMemoryUpsert(payloadJson: String): String

    @JvmStatic external fun nativeMemorySearch(payloadJson: String): String

    @JvmStatic external fun nativeMemoryDelete(payloadJson: String): String

    @JvmStatic external fun nativeMemoryList(payloadJson: String): String

    @JvmStatic external fun nativeMemoryMigrateJson(payloadJson: String): String

    @JvmStatic external fun nativeRagIndexDocument(payloadJson: String): String

    @JvmStatic external fun nativeRagUpdateChunkEmbeddings(payloadJson: String): String

    @JvmStatic external fun nativeRagGetChunks(payloadJson: String): String

    @JvmStatic external fun nativeRagSearch(payloadJson: String): String

    @JvmStatic external fun nativeRagDeleteDocument(payloadJson: String): String

    @JvmStatic external fun nativeExtractDocumentText(payloadJson: String): String

    @JvmStatic
    external fun nativeExtractDocumentBytes(
        fileName: String,
        mimeType: String?,
        data: ByteArray,
        maxChars: Int,
    ): String

    @JvmStatic external fun nativeEstimateTokens(payloadJson: String): String

    // ---- Phase 1B: Net / SSRF / OAuth / Codex / HTTP ----

    @JvmStatic external fun nativeValidateUrlSsrf(payloadJson: String): String

    @JvmStatic external fun nativeOauthPrepareCodex(payloadJson: String): String

    @JvmStatic external fun nativeOauthParseCallback(payloadJson: String): String

    @JvmStatic external fun nativeOauthRefresh(payloadJson: String): String

    @JvmStatic external fun nativeCodexNormalizeRequest(payloadJson: String): String

    @JvmStatic external fun nativeHttpRequest(payloadJson: String): String

    // ---- Phase 2: Agent / Tool Broker / MCP / Headless ----

    @JvmStatic external fun nativeAgentEvaluateToolPolicy(payloadJson: String): String

    @JvmStatic external fun nativeAgentRunHeadless(payloadJson: String): String

    @JvmStatic external fun nativeMcpListTools(payloadJson: String): String

    @JvmStatic external fun nativeMcpCallTool(payloadJson: String): String

    // ---- Phase 3: Local IPC / Prompt Stabilizer / Tool Repair ----

    @JvmStatic external fun nativeLocalStabilizePrompt(payloadJson: String): String

    @JvmStatic external fun nativeLocalRepairToolCalls(payloadJson: String): String

    @JvmStatic
    external fun nativeLocalEncodeFrame(
        version: Int,
        requestId: Int,
        seq: Int,
        kind: Int,
        payload: ByteArray,
    ): ByteArray?

    @JvmStatic external fun nativeLocalDecodeFrame(frameBytes: ByteArray): String
}

/**
 * Testable seam over [RustCoreNative] allowing JVM unit tests to verify [RustCoreRuntime]
 * behavior without requiring the Android native `.so` on host JVMs.
 */
interface RustCoreBackend {
    fun isAvailable(): Boolean
    fun loadError(): String?
    fun init(dbPath: String, proxyUrl: String?): String
    fun setProxy(proxyUrl: String?): String
    fun attachHost(hostBridge: RustHostBridge?): String
    fun shutdown(): String
    fun status(): String
    fun invoke(command: String, payloadJson: String?): String
    fun cancelRequest(requestId: String): String
    fun memoryGet(payloadJson: String): String
    fun memoryClear(): String
    fun memoryUpsert(payloadJson: String): String
    fun memorySearch(payloadJson: String): String
    fun memoryDelete(payloadJson: String): String
    fun memoryList(payloadJson: String): String
    fun memoryMigrateJson(payloadJson: String): String
    fun ragIndexDocument(payloadJson: String): String
    fun ragUpdateChunkEmbeddings(payloadJson: String): String
    fun ragGetChunks(payloadJson: String): String
    fun ragSearch(payloadJson: String): String
    fun ragDeleteDocument(payloadJson: String): String
    fun extractDocumentText(payloadJson: String): String
    fun extractDocumentBytes(fileName: String, mimeType: String?, data: ByteArray, maxChars: Int): String
    fun estimateTokens(payloadJson: String): String
    fun validateUrlSsrf(payloadJson: String): String
    fun oauthPrepareCodex(payloadJson: String): String
    fun oauthParseCallback(payloadJson: String): String
    fun oauthRefresh(payloadJson: String): String
    fun codexNormalizeRequest(payloadJson: String): String
    fun httpRequest(payloadJson: String): String
    fun agentEvaluateToolPolicy(payloadJson: String): String
    fun agentRunHeadless(payloadJson: String): String
    fun mcpListTools(payloadJson: String): String
    fun mcpCallTool(payloadJson: String): String
    fun localStabilizePrompt(payloadJson: String): String
    fun localRepairToolCalls(payloadJson: String): String
    fun localEncodeFrame(version: Int, requestId: Int, seq: Int, kind: Int, payload: ByteArray): ByteArray?
    fun localDecodeFrame(frameBytes: ByteArray): String
}

internal object JniRustCoreBackend : RustCoreBackend {
    private inline fun guarded(block: () -> String): String {
        if (!RustCoreNative.isAvailable()) {
            return RustCoreJson.unavailableEnvelope(RustCoreNative.loadError())
        }
        return try {
            block()
        } catch (error: UnsatisfiedLinkError) {
            RustCoreJson.unavailableEnvelope(RustCoreNative.sanitizeLoadError(error))
        } catch (error: Throwable) {
            RustCoreJson.errorEnvelope("internal_error", RustCoreNative.sanitizeLoadError(error), false)
        }
    }

    override fun isAvailable(): Boolean = RustCoreNative.isAvailable()

    override fun loadError(): String? = RustCoreNative.loadError()

    override fun init(dbPath: String, proxyUrl: String?): String =
        guarded { RustCoreNative.nativeInit(dbPath, proxyUrl) }

    override fun setProxy(proxyUrl: String?): String =
        guarded { RustCoreNative.nativeSetProxy(proxyUrl) }

    override fun attachHost(hostBridge: RustHostBridge?): String =
        guarded { RustCoreNative.nativeAttachHost(hostBridge) }

    override fun shutdown(): String = guarded { RustCoreNative.nativeShutdown() }

    override fun status(): String = guarded { RustCoreNative.nativeStatus() }

    override fun invoke(command: String, payloadJson: String?): String =
        guarded { RustCoreNative.nativeInvoke(command, payloadJson) }

    override fun cancelRequest(requestId: String): String =
        guarded { RustCoreNative.nativeCancelRequest(requestId) }

    override fun memoryGet(payloadJson: String): String =
        guarded { RustCoreNative.nativeMemoryGet(payloadJson) }

    override fun memoryClear(): String =
        guarded { RustCoreNative.nativeMemoryClear() }

    override fun memoryUpsert(payloadJson: String): String =
        guarded { RustCoreNative.nativeMemoryUpsert(payloadJson) }

    override fun memorySearch(payloadJson: String): String =
        guarded { RustCoreNative.nativeMemorySearch(payloadJson) }

    override fun memoryDelete(payloadJson: String): String =
        guarded { RustCoreNative.nativeMemoryDelete(payloadJson) }

    override fun memoryList(payloadJson: String): String =
        guarded { RustCoreNative.nativeMemoryList(payloadJson) }

    override fun memoryMigrateJson(payloadJson: String): String =
        guarded { RustCoreNative.nativeMemoryMigrateJson(payloadJson) }

    override fun ragIndexDocument(payloadJson: String): String =
        guarded { RustCoreNative.nativeRagIndexDocument(payloadJson) }

    override fun ragUpdateChunkEmbeddings(payloadJson: String): String =
        guarded { RustCoreNative.nativeRagUpdateChunkEmbeddings(payloadJson) }

    override fun ragGetChunks(payloadJson: String): String =
        guarded { RustCoreNative.nativeRagGetChunks(payloadJson) }

    override fun ragSearch(payloadJson: String): String =
        guarded { RustCoreNative.nativeRagSearch(payloadJson) }

    override fun ragDeleteDocument(payloadJson: String): String =
        guarded { RustCoreNative.nativeRagDeleteDocument(payloadJson) }

    override fun extractDocumentText(payloadJson: String): String =
        guarded { RustCoreNative.nativeExtractDocumentText(payloadJson) }

    override fun extractDocumentBytes(
        fileName: String,
        mimeType: String?,
        data: ByteArray,
        maxChars: Int,
    ): String = guarded { RustCoreNative.nativeExtractDocumentBytes(fileName, mimeType, data, maxChars) }

    override fun estimateTokens(payloadJson: String): String =
        guarded { RustCoreNative.nativeEstimateTokens(payloadJson) }

    override fun validateUrlSsrf(payloadJson: String): String =
        guarded { RustCoreNative.nativeValidateUrlSsrf(payloadJson) }

    override fun oauthPrepareCodex(payloadJson: String): String =
        guarded { RustCoreNative.nativeOauthPrepareCodex(payloadJson) }

    override fun oauthParseCallback(payloadJson: String): String =
        guarded { RustCoreNative.nativeOauthParseCallback(payloadJson) }

    override fun oauthRefresh(payloadJson: String): String =
        guarded { RustCoreNative.nativeOauthRefresh(payloadJson) }

    override fun codexNormalizeRequest(payloadJson: String): String =
        guarded { RustCoreNative.nativeCodexNormalizeRequest(payloadJson) }

    override fun httpRequest(payloadJson: String): String =
        guarded { RustCoreNative.nativeHttpRequest(payloadJson) }

    override fun agentEvaluateToolPolicy(payloadJson: String): String =
        guarded { RustCoreNative.nativeAgentEvaluateToolPolicy(payloadJson) }

    override fun agentRunHeadless(payloadJson: String): String =
        guarded { RustCoreNative.nativeAgentRunHeadless(payloadJson) }

    override fun mcpListTools(payloadJson: String): String =
        guarded { RustCoreNative.nativeMcpListTools(payloadJson) }

    override fun mcpCallTool(payloadJson: String): String =
        guarded { RustCoreNative.nativeMcpCallTool(payloadJson) }

    override fun localStabilizePrompt(payloadJson: String): String =
        guarded { RustCoreNative.nativeLocalStabilizePrompt(payloadJson) }

    override fun localRepairToolCalls(payloadJson: String): String =
        guarded { RustCoreNative.nativeLocalRepairToolCalls(payloadJson) }

    override fun localEncodeFrame(
        version: Int,
        requestId: Int,
        seq: Int,
        kind: Int,
        payload: ByteArray,
    ): ByteArray? {
        if (!RustCoreNative.isAvailable()) return null
        return try {
            RustCoreNative.nativeLocalEncodeFrame(version, requestId, seq, kind, payload)
        } catch (_: LinkageError) {
            null
        } catch (_: Throwable) {
            null
        }
    }

    override fun localDecodeFrame(frameBytes: ByteArray): String =
        guarded { RustCoreNative.nativeLocalDecodeFrame(frameBytes) }
}
