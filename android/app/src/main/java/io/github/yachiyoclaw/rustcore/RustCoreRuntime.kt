package io.github.yachiyoclaw.rustcore

import android.content.Context
import io.github.yachiyoclaw.diagnostics.Diagnostics
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

fun interface RustCoreDiagnosticSink {
    fun record(event: String, level: String)
}

/**
 * Process-wide singleton managing the Yachiyo Rust Core runtime (`libyachiyo_core.so`).
 *
 * Shared cleanly between the foreground Capacitor plugin (`YachiyoRustCorePlugin`) and headless
 * background Android services (`WorkManager` / `HeadlessAgentRuntime` / `YachiyoChatGptOAuthPlugin`).
 *
 * Responsibilities:
 * - Resolves and creates the SQLite database path (`filesDir/yachiyo_core.db`)
 * - Registers the Android Keystore + ConnectivityManager host callback bridge
 * - Pushes Android system proxy configuration to Rust `reqwest`
 * - Maps structured Rust `FfiEnvelope` failures to sanitized `Diagnostics` records
 * - Degrades gracefully when `libyachiyo_core.so` is absent (e.g. JVM unit tests)
 */
class RustCoreRuntime internal constructor(
    private val backend: RustCoreBackend,
    val dbPath: String,
    val hostBridge: AndroidRustCoreHostBridge,
    private val diagnosticSink: RustCoreDiagnosticSink,
) {
    private val initLock = Any()
    private val inFlightInit = AtomicReference<CompletableFuture<Boolean>?>(null)

    @Volatile
    private var initialized: Boolean = false

    @Volatile
    private var unavailableRecorded: Boolean = false

    fun isAvailable(): Boolean = backend.isAvailable()

    fun isInitialized(): Boolean = initialized && backend.isAvailable()

    fun loadError(): String? = backend.loadError()

    fun setDeviceToolDelegate(delegate: DeviceToolDelegate?) {
        hostBridge.deviceToolDelegate = delegate
    }

    fun registerDeviceToolDelegate(executionId: String, delegate: DeviceToolDelegate) {
        hostBridge.registerDeviceToolDelegate(executionId, delegate)
    }

    @JvmOverloads
    fun unregisterDeviceToolDelegate(executionId: String, expected: DeviceToolDelegate? = null) {
        hostBridge.unregisterDeviceToolDelegate(executionId, expected)
    }

    fun setApprovalDelegate(delegate: ApprovalDelegate?) {
        hostBridge.approvalDelegate = delegate
    }

    fun setLocalInferenceDelegate(delegate: LocalInferenceDelegate?) {
        hostBridge.localInferenceDelegate = delegate
    }

    fun setStreamEventListener(listener: StreamEventListener?) {
        hostBridge.streamEventListener = listener
    }

    fun registerStreamEventListener(streamId: String, listener: StreamEventListener) {
        hostBridge.registerStreamEventListener(streamId, listener)
    }

    @JvmOverloads
    fun unregisterStreamEventListener(streamId: String, expected: StreamEventListener? = null) {
        hostBridge.unregisterStreamEventListener(streamId, expected)
    }

    /**
     * Single-flight idempotent initialization: attaches [AndroidRustCoreHostBridge] and opens
     * the embedded SQLite store with the active Android system proxy. Concurrent callers (such as
     * `warmUpAsync`, `YachiyoRustCorePlugin`, and early JS calls) join the single in-flight
     * initialization future instead of contending on duplicate init work.
     */
    fun ensureInitialized(): Boolean {
        while (true) {
            if (!backend.isAvailable()) {
                recordUnavailableOnce()
                return false
            }
            if (initialized) return true

            val existing = inFlightInit.get()
            if (existing != null) {
                return awaitInitFuture(existing)
            }

            val fresh = CompletableFuture<Boolean>()
            if (inFlightInit.compareAndSet(null, fresh)) {
                var outcome = false
                try {
                    synchronized(initLock) {
                        if (!backend.isAvailable()) {
                            recordUnavailableOnce()
                            outcome = false
                        } else if (initialized) {
                            outcome = true
                        } else {
                            ensureDatabaseDirectoryExists(dbPath)
                            val bridgeResult = parseAndRecord(backend.attachHost(hostBridge))
                            if (!bridgeResult.ok) {
                                outcome = false
                            } else {
                                val proxyUrl = hostBridge.systemProxyUrl()
                                val initResult = parseAndRecord(backend.init(dbPath, proxyUrl))
                                if (!initResult.ok) {
                                    outcome = false
                                } else {
                                    initialized = true
                                    outcome = true
                                }
                            }
                        }
                    }
                    fresh.complete(outcome)
                    return outcome
                } catch (t: Throwable) {
                    fresh.complete(false)
                    throw t
                } finally {
                    inFlightInit.compareAndSet(fresh, null)
                }
            }
        }
    }

    private fun awaitInitFuture(future: CompletableFuture<Boolean>): Boolean {
        return try {
            future.get()
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            initialized
        } catch (_: Throwable) {
            initialized
        }
    }

    /**
     * Always returns a valid JSON object string (never throws, never rejects) describing whether
     * `libyachiyo_core.so` is loaded, initialized, and which Rust engines are active.
     */
    fun statusJson(): String {
        if (!backend.isAvailable()) {
            return RustCoreJson.buildUnavailableStatusJson(dbPath, backend.loadError())
        }
        ensureInitialized()
        val parsed = RustCoreJson.parseEnvelope(backend.status())
        if (!parsed.ok || parsed.dataJson.isNullOrBlank()) {
            recordError(parsed)
            return RustCoreJson.buildUnavailableStatusJson(dbPath, parsed.sanitizedErrorMessage())
        }
        return RustCoreJson.enrichStatusObjectJson(parsed.dataJson)
    }

    fun setProxy(proxyUrl: String?): RustCallResult {
        if (!backend.isAvailable()) {
            return unavailableResult()
        }
        val normalized = proxyUrl?.trim()?.takeIf { it.isNotEmpty() }
        return parseAndRecord(backend.setProxy(normalized))
    }

    fun refreshSystemProxy(): RustCallResult = setProxy(hostBridge.systemProxyUrl())

    fun shutdown(): RustCallResult {
        synchronized(initLock) {
            if (!backend.isAvailable()) {
                initialized = false
                return unavailableResult()
            }
            val result = parseAndRecord(backend.shutdown())
            initialized = false
            return result
        }
    }

    fun invoke(command: String, payloadJson: String? = "{}"): RustCallResult {
        if (!backend.isAvailable()) return unavailableResult()
        if (commandRequiresStorage(command) && !ensureInitialized()) {
            return storageInitFailedResult()
        }
        return parseAndRecord(backend.invoke(command, payloadJson ?: "{}"))
    }

    fun cancelRequest(requestId: String): RustCallResult =
        runStatelessCall { backend.cancelRequest(requestId) }

    // ---- Phase 1A: Storage / Memory / RAG / Document / Tokenizer ----

    fun memoryGet(payloadJson: String): RustCallResult =
        runStorageCall { backend.memoryGet(payloadJson) }

    fun memoryClear(): RustCallResult =
        runStorageCall { backend.memoryClear() }

    fun memoryUpsert(payloadJson: String): RustCallResult =
        runStorageCall { backend.memoryUpsert(payloadJson) }

    fun memorySearch(payloadJson: String): RustCallResult =
        runStorageCall { backend.memorySearch(payloadJson) }

    fun memoryDelete(payloadJson: String): RustCallResult =
        runStorageCall { backend.memoryDelete(payloadJson) }

    @JvmOverloads
    fun memoryList(payloadJson: String = "{}"): RustCallResult =
        runStorageCall { backend.memoryList(payloadJson) }

    fun memoryMigrateJson(payloadJson: String): RustCallResult =
        runStorageCall { backend.memoryMigrateJson(payloadJson) }

    fun ragIndexDocument(payloadJson: String): RustCallResult =
        runStorageCall { backend.ragIndexDocument(payloadJson) }

    fun ragUpdateChunkEmbeddings(payloadJson: String): RustCallResult =
        runStorageCall { backend.ragUpdateChunkEmbeddings(payloadJson) }

    fun ragGetChunks(payloadJson: String): RustCallResult =
        runStorageCall { backend.ragGetChunks(payloadJson) }

    fun ragSearch(payloadJson: String): RustCallResult =
        runStorageCall { backend.ragSearch(payloadJson) }

    fun ragDeleteDocument(payloadJson: String): RustCallResult =
        runStorageCall { backend.ragDeleteDocument(payloadJson) }

    fun extractDocumentText(payloadJson: String): RustCallResult =
        runStatelessCall { backend.extractDocumentText(payloadJson) }

    @JvmOverloads
    fun extractDocumentBytes(
        fileName: String,
        mimeType: String?,
        data: ByteArray,
        maxChars: Int = 0,
    ): RustCallResult = runStatelessCall {
        backend.extractDocumentBytes(fileName, mimeType, data, maxChars)
    }

    fun estimateTokens(payloadJson: String): RustCallResult =
        runStatelessCall { backend.estimateTokens(payloadJson) }

    // ---- Phase 1B: Net / SSRF / OAuth / Codex / HTTP ----

    fun validateUrlSsrf(payloadJson: String): RustCallResult =
        runStatelessCall { backend.validateUrlSsrf(payloadJson) }

    @JvmOverloads
    fun oauthPrepareCodex(payloadJson: String = "{}"): RustCallResult =
        runStatelessCall {
            val withMode = RustCoreJson.withDefaultStringField(payloadJson, "mode", "codex")
            backend.oauthPrepareCodex(withMode)
        }

    fun oauthParseCallback(payloadJson: String): RustCallResult =
        runStatelessCall { backend.oauthParseCallback(payloadJson) }

    fun oauthRefresh(payloadJson: String): RustCallResult =
        runNetworkCall { backend.oauthRefresh(payloadJson) }

    fun codexNormalizeRequest(payloadJson: String): RustCallResult =
        runStatelessCall { backend.codexNormalizeRequest(payloadJson) }

    fun httpRequest(payloadJson: String): RustCallResult =
        runNetworkCall { backend.httpRequest(payloadJson) }

    // ---- Phase 2: Agent / Tool Broker / MCP / Headless ----

    fun agentEvaluateToolPolicy(payloadJson: String): RustCallResult =
        runStatelessCall { backend.agentEvaluateToolPolicy(payloadJson) }

    fun agentRunHeadless(payloadJson: String): RustCallResult =
        runStorageOrNetworkCall { backend.agentRunHeadless(payloadJson) }

    fun mcpListTools(payloadJson: String): RustCallResult =
        runNetworkCall { backend.mcpListTools(payloadJson) }

    fun mcpCallTool(payloadJson: String): RustCallResult =
        runNetworkCall { backend.mcpCallTool(payloadJson) }

    // ---- Phase 3: Local IPC / Prompt Stabilizer / Tool Repair ----

    fun localStabilizePrompt(payloadJson: String): RustCallResult =
        runStatelessCall { backend.localStabilizePrompt(payloadJson) }

    fun localRepairToolCalls(payloadJson: String): RustCallResult =
        runStatelessCall { backend.localRepairToolCalls(payloadJson) }

    fun localEncodeFrame(
        version: Int,
        requestId: Int,
        seq: Int,
        kind: Int,
        payload: ByteArray,
    ): ByteArray? {
        if (!backend.isAvailable()) {
            recordUnavailableOnce()
            return null
        }
        return backend.localEncodeFrame(version, requestId, seq, kind, payload)
    }

    fun localDecodeFrame(frameBytes: ByteArray): RustCallResult =
        runStatelessCall { backend.localDecodeFrame(frameBytes) }

    // ---- Single-Parse Raw Envelope Helpers (used by YachiyoRustCorePlugin) ----

    internal fun rawSetProxy(proxyUrl: String?): String =
        runRawStateless { backend.setProxy(proxyUrl?.trim()?.takeIf { it.isNotEmpty() }) }

    internal fun rawRefreshSystemProxy(): String = rawSetProxy(hostBridge.systemProxyUrl())

    internal fun rawCancelRequest(requestId: String): String =
        runRawStateless { backend.cancelRequest(requestId) }

    internal fun rawMemoryGet(payloadJson: String): String =
        runRawStorage { backend.memoryGet(payloadJson) }

    internal fun rawMemoryClear(): String =
        runRawStorage { backend.memoryClear() }

    internal fun rawMemoryUpsert(payloadJson: String): String =
        runRawStorage { backend.memoryUpsert(payloadJson) }

    internal fun rawMemorySearch(payloadJson: String): String =
        runRawStorage { backend.memorySearch(payloadJson) }

    internal fun rawMemoryDelete(payloadJson: String): String =
        runRawStorage { backend.memoryDelete(payloadJson) }

    internal fun rawMemoryList(payloadJson: String): String =
        runRawStorage { backend.memoryList(payloadJson) }

    internal fun rawMemoryMigrateJson(payloadJson: String): String =
        runRawStorage { backend.memoryMigrateJson(payloadJson) }

    internal fun rawRagIndexDocument(payloadJson: String): String =
        runRawStorage { backend.ragIndexDocument(payloadJson) }

    internal fun rawRagUpdateChunkEmbeddings(payloadJson: String): String =
        runRawStorage { backend.ragUpdateChunkEmbeddings(payloadJson) }

    internal fun rawRagGetChunks(payloadJson: String): String =
        runRawStorage { backend.ragGetChunks(payloadJson) }

    internal fun rawRagSearch(payloadJson: String): String =
        runRawStorage { backend.ragSearch(payloadJson) }

    internal fun rawRagDeleteDocument(payloadJson: String): String =
        runRawStorage { backend.ragDeleteDocument(payloadJson) }

    internal fun rawExtractDocumentText(payloadJson: String): String =
        runRawStateless { backend.extractDocumentText(payloadJson) }

    internal fun rawExtractDocumentBytes(
        fileName: String,
        mimeType: String?,
        data: ByteArray,
        maxChars: Int = 0,
    ): String = runRawStateless {
        backend.extractDocumentBytes(fileName, mimeType, data, maxChars)
    }

    internal fun rawEstimateTokens(payloadJson: String): String =
        runRawStateless { backend.estimateTokens(payloadJson) }

    internal fun rawValidateUrlSsrf(payloadJson: String): String =
        runRawStateless { backend.validateUrlSsrf(payloadJson) }

    internal fun rawOauthPrepareCodex(payloadJson: String): String =
        runRawStateless {
            val withMode = RustCoreJson.withDefaultStringField(payloadJson, "mode", "codex")
            backend.oauthPrepareCodex(withMode)
        }

    internal fun rawOauthParseCallback(payloadJson: String): String =
        runRawStateless { backend.oauthParseCallback(payloadJson) }

    internal fun rawOauthRefresh(payloadJson: String): String =
        runRawNetwork { backend.oauthRefresh(payloadJson) }

    internal fun rawCodexNormalizeRequest(payloadJson: String): String =
        runRawStateless { backend.codexNormalizeRequest(payloadJson) }

    internal fun rawHttpRequest(payloadJson: String): String =
        runRawNetwork { backend.httpRequest(payloadJson) }

    internal fun rawAgentEvaluateToolPolicy(payloadJson: String): String =
        runRawStateless { backend.agentEvaluateToolPolicy(payloadJson) }

    internal fun rawAgentRunHeadless(payloadJson: String): String =
        runRawStorageOrNetwork { backend.agentRunHeadless(payloadJson) }

    internal fun rawMcpListTools(payloadJson: String): String =
        runRawNetwork { backend.mcpListTools(payloadJson) }

    internal fun rawMcpCallTool(payloadJson: String): String =
        runRawNetwork { backend.mcpCallTool(payloadJson) }

    internal fun rawLocalStabilizePrompt(payloadJson: String): String =
        runRawStateless { backend.localStabilizePrompt(payloadJson) }

    internal fun rawLocalRepairToolCalls(payloadJson: String): String =
        runRawStateless { backend.localRepairToolCalls(payloadJson) }

    internal fun recordDiagnosticForError(result: RustCallResult) {
        if (!result.ok) {
            recordError(result)
        }
    }

    // ---- Internal Helpers ----

    private inline fun runRawStateless(call: () -> String): String {
        if (!backend.isAvailable()) {
            recordUnavailableOnce()
            return RustCoreJson.unavailableEnvelope(backend.loadError())
        }
        return call()
    }

    private inline fun runRawNetwork(call: () -> String): String {
        if (!backend.isAvailable()) {
            recordUnavailableOnce()
            return RustCoreJson.unavailableEnvelope(backend.loadError())
        }
        if (!initialized) {
            ensureInitialized()
        }
        return call()
    }

    private inline fun runRawStorage(call: () -> String): String {
        if (!backend.isAvailable()) {
            recordUnavailableOnce()
            return RustCoreJson.unavailableEnvelope(backend.loadError())
        }
        if (!ensureInitialized()) {
            return RustCoreJson.errorEnvelope("storage_error", "rust_core_storage_initialization_failed", false)
        }
        return call()
    }

    private inline fun runRawStorageOrNetwork(call: () -> String): String {
        if (!backend.isAvailable()) {
            recordUnavailableOnce()
            return RustCoreJson.unavailableEnvelope(backend.loadError())
        }
        ensureInitialized()
        return call()
    }

    private inline fun runStatelessCall(call: () -> String): RustCallResult {
        if (!backend.isAvailable()) return unavailableResult()
        return parseAndRecord(call())
    }

    private inline fun runNetworkCall(call: () -> String): RustCallResult {
        if (!backend.isAvailable()) return unavailableResult()
        if (!initialized) {
            ensureInitialized()
        }
        return parseAndRecord(call())
    }

    private inline fun runStorageCall(call: () -> String): RustCallResult {
        if (!backend.isAvailable()) return unavailableResult()
        if (!ensureInitialized()) return storageInitFailedResult()
        return parseAndRecord(call())
    }

    private inline fun runStorageOrNetworkCall(call: () -> String): RustCallResult {
        if (!backend.isAvailable()) return unavailableResult()
        ensureInitialized()
        return parseAndRecord(call())
    }

    private fun parseAndRecord(rawEnvelope: String): RustCallResult {
        val result = RustCoreJson.parseEnvelope(rawEnvelope)
        if (!result.ok) {
            recordError(result)
        }
        return result
    }

    private fun unavailableResult(): RustCallResult {
        recordUnavailableOnce()
        return RustCoreJson.parseEnvelope(RustCoreJson.unavailableEnvelope(backend.loadError()))
    }

    private fun storageInitFailedResult(): RustCallResult {
        val result = RustCallResult(
            ok = false,
            dataJson = null,
            errorCode = "storage_error",
            errorMessage = "rust_core_storage_initialization_failed",
            retryable = false,
        )
        recordError(result)
        return result
    }

    private fun recordUnavailableOnce() {
        if (!unavailableRecorded) {
            unavailableRecorded = true
            safeDiagnostic("log", "warn")
        }
    }

    private fun recordError(result: RustCallResult) {
        safeDiagnostic(result.diagnosticEvent(), result.diagnosticLevel())
    }

    private fun safeDiagnostic(event: String, level: String) {
        try {
            diagnosticSink.record(event, level)
        } catch (_: RuntimeException) {
            // Diagnostics must never break Rust bridge execution.
        }
    }

    companion object {
        const val DEFAULT_DB_FILENAME = "yachiyo_core.db"

        private val singletonLock = Any()
        private val warmUpScheduled = AtomicBoolean(false)

        @Volatile
        private var instance: RustCoreRuntime? = null

        @JvmStatic
        fun isNativeLibraryAvailable(): Boolean = RustCoreNative.isAvailable()

        @JvmStatic
        fun resolveDatabasePath(filesDir: File): String = File(filesDir, DEFAULT_DB_FILENAME).absolutePath

        /**
         * Asynchronously warms up the process-wide [RustCoreRuntime] on a single-flight daemon
         * thread at application startup. Never blocks the main thread, avoids priority inversion
         * against foreground callers, and cleanly swallows/records any native library absence or
         * initialization failure.
         */
        @JvmStatic
        fun warmUpAsync(context: Context) {
            if (instance?.isInitialized() == true) return
            if (!warmUpScheduled.compareAndSet(false, true)) return
            val appContext = context.applicationContext ?: context
            val worker = Thread({
                try {
                    val runtime = getInstance(appContext)
                    runtime.ensureInitialized()
                } catch (_: Throwable) {
                    try {
                        Diagnostics.record(appContext, "log", "warn")
                    } catch (_: RuntimeException) {
                        // Startup warm-up must never crash the application.
                    }
                }
            }, "yachiyo-rust-core-warmup")
            worker.isDaemon = true
            worker.priority = (Thread.NORM_PRIORITY - 1).coerceAtLeast(Thread.MIN_PRIORITY)
            try {
                worker.start()
            } catch (_: Throwable) {
                warmUpScheduled.set(false)
            }
        }

        internal fun runWarmUpTask(runtime: RustCoreRuntime): Boolean {
            return try {
                runtime.ensureInitialized()
            } catch (_: Throwable) {
                false
            }
        }

        @JvmStatic
        fun getInstance(context: Context): RustCoreRuntime {
            instance?.let { return it }
            val appContext = context.applicationContext ?: context
            val dbPath = resolveDatabasePath(appContext.filesDir)
            synchronized(singletonLock) {
                instance?.let { return it }
                val hostBridge = AndroidRustCoreHostBridge.create(appContext)
                val sink = RustCoreDiagnosticSink { event, level ->
                    Diagnostics.record(appContext, event, level)
                }
                return RustCoreRuntime(JniRustCoreBackend, dbPath, hostBridge, sink).also {
                    instance = it
                }
            }
        }

        internal fun ensureDatabaseDirectoryExists(dbPath: String) {
            if (dbPath == ":memory:") return
            val parent = File(dbPath).parentFile ?: return
            if (!parent.exists()) {
                parent.mkdirs()
            }
        }

        internal fun commandRequiresStorage(command: String): Boolean {
            return when (command.trim()) {
                "memoryGet",
                "memoryClear",
                "memoryUpsert",
                "memorySearch",
                "memoryDelete",
                "memoryList",
                "memoryMigrateJson",
                "ragIndexDocument",
                "ragUpdateChunkEmbeddings",
                "ragGetChunks",
                "ragSearch",
                "ragDeleteDocument" -> true
                else -> false
            }
        }
    }
}
