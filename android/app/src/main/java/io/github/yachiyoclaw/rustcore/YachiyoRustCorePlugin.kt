package io.github.yachiyoclaw.rustcore

import android.net.Uri
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONArray
import org.json.JSONObject

/**
 * Capacitor plugin exposing Yachiyo Rust Core (`libyachiyo_core.so`) to the renderer while
 * sharing the underlying [RustCoreRuntime] singleton with headless Android services.
 *
 * Uses separate fast local and isolated network/IO executors so slow upstream HTTP/MCP/headless
 * calls can never starve local SQLite, memory, RAG, document, or cancel calls, and performs a
 * single JSON parse per FFI response.
 */
@CapacitorPlugin(name = "YachiyoRustCore")
class YachiyoRustCorePlugin : Plugin() {
    private val localThreadCounter = AtomicInteger(1)
    private val ioThreadCounter = AtomicInteger(1)

    /** Fast local pool for SQLite memory/RAG, document extraction, SSRF/OAuth sync, local IPC, and cancellation. */
    internal val fastLocalExecutor: ExecutorService = Executors.newFixedThreadPool(LOCAL_WORKER_THREADS) { runnable ->
        Thread(runnable, "yachiyo-rust-local-${localThreadCounter.getAndIncrement()}").apply {
            isDaemon = true
        }
    }

    /**
     * Isolated network/IO pool for slow HTTP, OAuth refresh, MCP, and headless agent runs.
     * Uses core == max == 8 with core thread timeout so up to 8 concurrent slow IO calls
     * immediately scale without queuing behind 2 threads while still reclaiming idle threads.
     */
    internal val networkIoExecutor: ThreadPoolExecutor = ThreadPoolExecutor(
        IO_MAX_THREADS,
        IO_MAX_THREADS,
        IO_KEEP_ALIVE_SECONDS,
        TimeUnit.SECONDS,
        LinkedBlockingQueue(IO_QUEUE_CAPACITY),
    ) { runnable ->
        Thread(runnable, "yachiyo-rust-io-${ioThreadCounter.getAndIncrement()}").apply {
            isDaemon = true
        }
    }.apply {
        allowCoreThreadTimeOut(true)
    }

    private val streamListener = StreamEventListener { eventJson ->
        try {
            notifyListeners(STREAM_EVENT_NAME, JSObject(eventJson))
        } catch (_: Exception) {
            // Malformed or detached WebView stream events are safely dropped.
        }
    }

    @Volatile
    private var runtime: RustCoreRuntime? = null

    @Volatile
    private var destroyed: Boolean = false

    override fun load() {
        super.load()
        destroyed = false
        val ctx = context?.applicationContext ?: return
        // Trigger single-flight warm-up asynchronously (idempotent no-op if YachiyoApplication
        // already scheduled it). Never block MainActivity.onCreate on singletonLock or spawn a
        // competing ensureInitialized() race against warmUpAsync.
        RustCoreRuntime.warmUpAsync(ctx)
        submitBackground {
            cleanupStaleDocumentImports(ctx.cacheDir)
            if (destroyed) return@submitBackground
            val rt = RustCoreRuntime.getInstance(ctx)
            if (!destroyed) {
                rt.setStreamEventListener(streamListener)
                runtime = rt
            }
        }
    }

    override fun handleOnDestroy() {
        destroyed = true
        runtime?.setStreamEventListener(null)
        fastLocalExecutor.shutdownNow()
        networkIoExecutor.shutdownNow()
        super.handleOnDestroy()
    }

    private fun resolveRuntime(): RustCoreRuntime? {
        runtime?.let { return it }
        val ctx = context ?: return null
        return RustCoreRuntime.getInstance(ctx).also {
            it.setStreamEventListener(streamListener)
            runtime = it
        }
    }

    private fun submitBackground(task: () -> Unit) {
        if (fastLocalExecutor.isShutdown) return
        try {
            fastLocalExecutor.execute(task)
        } catch (_: RejectedExecutionException) {
            // Plugin is tearing down.
        }
    }

    private fun submitOn(executor: ExecutorService, call: PluginCall, task: (RustCoreRuntime) -> Unit) {
        val rt = resolveRuntime()
        if (rt == null || executor.isShutdown) {
            call.reject("Rust core runtime is unavailable.", "RUST_CORE_UNAVAILABLE")
            return
        }
        try {
            executor.execute {
                try {
                    task(rt)
                } catch (_: Throwable) {
                    call.reject("Rust core call failed unexpectedly.", "RUST_CORE_INTERNAL_ERROR")
                }
            }
        } catch (_: RejectedExecutionException) {
            call.reject("Rust core runtime is busy or shutting down.", "RUST_CORE_UNAVAILABLE")
        }
    }

    private fun submitLocalCall(call: PluginCall, task: (RustCoreRuntime) -> Unit) =
        submitOn(fastLocalExecutor, call, task)

    private fun submitNetworkCall(call: PluginCall, task: (RustCoreRuntime) -> Unit) =
        submitOn(networkIoExecutor, call, task)

    private fun payloadJson(call: PluginCall): String {
        return call.data?.toString() ?: "{}"
    }

    /**
     * Single-parse resolution directly from the raw Rust `FfiEnvelope<T>` JSON string into
     * Capacitor's `JSObject`, eliminating intermediate Kotlin map scanning and second JSON parsing.
     */
    private fun resolveRawEnvelope(
        call: PluginCall,
        rt: RustCoreRuntime,
        rawEnvelope: String,
        arrayWrapperKey: String? = null,
    ) {
        try {
            val root = JSONObject(rawEnvelope)
            if (!root.has("ok")) {
                val err = RustCallResult(false, null, "protocol_error", "missing_envelope_ok_flag", false)
                rt.recordDiagnosticForError(err)
                call.reject(err.sanitizedErrorMessage(), err.capacitorErrorCode())
                return
            }
            if (!root.optBoolean("ok", false)) {
                val errObj = root.optJSONObject("error")
                val code = errObj?.optString("code")?.takeIf { it.isNotBlank() } ?: "internal_error"
                val message = errObj?.optString("message")?.takeIf { it.isNotBlank() } ?: "rust_core_error"
                val err = RustCallResult(
                    ok = false,
                    dataJson = null,
                    errorCode = code,
                    errorMessage = message,
                    retryable = errObj?.optBoolean("retryable", false) == true,
                )
                rt.recordDiagnosticForError(err)
                call.reject(err.sanitizedErrorMessage(), err.capacitorErrorCode())
                return
            }
            val data = if (root.isNull("data")) null else root.opt("data")
            val resolved = when {
                data == null -> if (arrayWrapperKey != null) JSObject().put(arrayWrapperKey, JSONArray()) else JSObject()
                data is JSONObject -> JSObject.fromJSONObject(data)
                data is JSONArray -> JSObject().put(arrayWrapperKey ?: "items", data)
                else -> JSObject().put("value", data)
            }
            call.resolve(resolved)
        } catch (_: Exception) {
            val err = RustCallResult(false, null, "protocol_error", "malformed_ffi_envelope", false)
            rt.recordDiagnosticForError(err)
            call.reject("Rust core returned malformed JSON.", "RUST_CORE_PROTOCOL_ERROR")
        }
    }

    // ---- Lifecycle & Diagnostics ----

    @PluginMethod
    fun status(call: PluginCall) {
        val rt = resolveRuntime()
        if (rt == null || fastLocalExecutor.isShutdown) {
            resolveUnavailableStatus(call, "plugin_context_unavailable")
            return
        }
        try {
            fastLocalExecutor.execute {
                try {
                    call.resolve(JSObject(rt.statusJson()))
                } catch (_: Throwable) {
                    resolveUnavailableStatus(call, "status_serialization_failed")
                }
            }
        } catch (_: RejectedExecutionException) {
            resolveUnavailableStatus(call, "plugin_executor_shutdown")
        }
    }

    private fun resolveUnavailableStatus(call: PluginCall, reason: String) {
        val fallback = RustCoreJson.buildUnavailableStatusJson(null, reason)
        try {
            call.resolve(JSObject(fallback))
        } catch (_: Exception) {
            call.resolve(JSObject().put("loaded", false).put("available", false))
        }
    }

    @PluginMethod
    fun setProxy(call: PluginCall) {
        submitLocalCall(call) { rt ->
            val hasExplicit = call.data != null && call.data.has("proxyUrl")
            val raw = if (hasExplicit) {
                rt.rawSetProxy(call.getString("proxyUrl"))
            } else {
                rt.rawRefreshSystemProxy()
            }
            resolveRawEnvelope(call, rt, raw)
        }
    }

    @PluginMethod
    fun cancelRequest(call: PluginCall) {
        val requestId = call.getString("requestId")?.trim().orEmpty()
        if (requestId.isEmpty()) {
            call.reject("requestId is required.", "RUST_CORE_INVALID_ARGUMENT")
            return
        }
        submitLocalCall(call) { rt ->
            resolveRawEnvelope(call, rt, rt.rawCancelRequest(requestId))
        }
    }

    // ---- Phase 1A: Memory, RAG, Document Parsing & Token Estimation ----

    @PluginMethod
    fun memoryGet(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawMemoryGet(payloadJson(call))) }
    }

    @PluginMethod
    fun memoryClear(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawMemoryClear()) }
    }

    @PluginMethod
    fun memoryUpsert(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawMemoryUpsert(payloadJson(call))) }
    }

    @PluginMethod
    fun memorySearch(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawMemorySearch(payloadJson(call)), ARRAY_KEY_HITS) }
    }

    @PluginMethod
    fun memoryDelete(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawMemoryDelete(payloadJson(call))) }
    }

    @PluginMethod
    fun memoryList(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawMemoryList(payloadJson(call)), ARRAY_KEY_ITEMS) }
    }

    @PluginMethod
    fun memoryMigrateJson(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawMemoryMigrateJson(payloadJson(call))) }
    }

    @PluginMethod
    fun ragIndexDocument(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawRagIndexDocument(payloadJson(call))) }
    }

    @PluginMethod
    fun ragUpdateChunkEmbeddings(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawRagUpdateChunkEmbeddings(payloadJson(call))) }
    }

    @PluginMethod
    fun ragGetChunks(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawRagGetChunks(payloadJson(call)), ARRAY_KEY_ITEMS) }
    }

    @PluginMethod
    fun ragSearch(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawRagSearch(payloadJson(call)), ARRAY_KEY_HITS) }
    }

    @PluginMethod
    fun ragDeleteDocument(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawRagDeleteDocument(payloadJson(call))) }
    }

    @PluginMethod
    fun extractDocumentText(call: PluginCall) {
        val filePath = call.getString("filePath")?.trim().orEmpty()
        val fileName = call.getString("fileName")?.trim().orEmpty().ifEmpty { "document" }
        val mimeType = call.getString("mimeType")?.trim()?.takeIf { it.isNotEmpty() }
        val maxChars = call.getInt("maxChars") ?: 0
        if (filePath.isNotEmpty()) {
            submitLocalCall(call) { rt ->
                if (filePath.startsWith("content://", ignoreCase = true)) {
                    val uri = Uri.parse(filePath)
                    if (isOwnAppContentUri(uri.authority, uri.host, context?.packageName)) {
                        call.reject("Content URI targets private app storage.", "RUST_CORE_PATH_DENIED")
                        return@submitLocalCall
                    }
                    val stagedFile = streamContentUriToTempFile(uri)
                    if (stagedFile == null) {
                        call.reject("Unable to read content URI or file exceeds 25 MB limit.", "RUST_CORE_INVALID_ARGUMENT")
                        return@submitLocalCall
                    }
                    try {
                        val allowedFile = resolveAllowedDocumentPath(
                            stagedFile.absolutePath,
                            context?.cacheDir,
                            context?.externalCacheDir,
                        )
                        if (allowedFile == null) {
                            call.reject(
                                "Document filePath is outside allowed document import cache directories.",
                                "RUST_CORE_PATH_DENIED",
                            )
                            return@submitLocalCall
                        }
                        val req = JSONObject()
                            .put("fileName", fileName)
                            .put("filePath", allowedFile.path)
                        if (mimeType != null) req.put("mimeType", mimeType)
                        if (maxChars > 0) req.put("maxChars", maxChars)
                        resolveRawEnvelope(call, rt, rt.rawExtractDocumentText(req.toString()))
                    } finally {
                        stagedFile.delete()
                    }
                } else {
                    val localPath = if (filePath.startsWith("file://", ignoreCase = true)) {
                        Uri.parse(filePath).path.orEmpty()
                    } else {
                        filePath
                    }
                    val allowedFile = resolveAllowedDocumentPath(
                        localPath,
                        context?.cacheDir,
                        context?.externalCacheDir,
                    )
                    if (allowedFile == null) {
                        call.reject(
                            "Document filePath is outside allowed document import cache directories.",
                            "RUST_CORE_PATH_DENIED",
                        )
                        return@submitLocalCall
                    }
                    val req = JSONObject()
                        .put("fileName", fileName)
                        .put("filePath", allowedFile.path)
                    if (mimeType != null) req.put("mimeType", mimeType)
                    if (maxChars > 0) req.put("maxChars", maxChars)
                    resolveRawEnvelope(call, rt, rt.rawExtractDocumentText(req.toString()))
                }
            }
            return
        }
        val bytesBase64 = call.getString("bytesBase64")?.trim().orEmpty()
        if (bytesBase64.isEmpty()) {
            call.reject("Document bytesBase64 or allowed filePath is required.", "RUST_CORE_INVALID_ARGUMENT")
            return
        }
        if (bytesBase64.length > MAX_DOCUMENT_BASE64_PAYLOAD_CHARS) {
            call.reject("Document base64 payload exceeds native bridge size limit; pass filePath instead.", "RUST_CORE_INVALID_ARGUMENT")
            return
        }
        // Build a clean JSON payload without forwarding any untrusted filePath field to Rust.
        val sanitized = JSONObject()
            .put("fileName", fileName)
            .put("bytesBase64", bytesBase64)
        if (mimeType != null) sanitized.put("mimeType", mimeType)
        if (maxChars > 0) sanitized.put("maxChars", maxChars)
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawExtractDocumentText(sanitized.toString())) }
    }

    private fun streamContentUriToTempFile(uri: Uri): File? {
        val ctx = context ?: return null
        val cacheDir = ctx.cacheDir ?: return null
        return try {
            ctx.contentResolver.openInputStream(uri)?.use { input ->
                streamInputToBoundedImportFile(input, cacheDir)
            }
        } catch (_: Exception) {
            null
        }
    }

    @PluginMethod
    fun estimateTokens(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawEstimateTokens(payloadJson(call))) }
    }

    // ---- Phase 1B: Network, SSRF, OAuth & Codex ----

    @PluginMethod
    fun validateUrlSsrf(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawValidateUrlSsrf(payloadJson(call))) }
    }

    @PluginMethod
    fun oauthPrepareCodex(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawOauthPrepareCodex(payloadJson(call))) }
    }

    @PluginMethod
    fun oauthParseCallback(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawOauthParseCallback(payloadJson(call))) }
    }

    @PluginMethod
    fun oauthRefresh(call: PluginCall) {
        submitNetworkCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawOauthRefresh(payloadJson(call))) }
    }

    @PluginMethod
    fun codexNormalizeRequest(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawCodexNormalizeRequest(payloadJson(call))) }
    }

    @PluginMethod
    fun httpRequest(call: PluginCall) {
        submitNetworkCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawHttpRequest(payloadJson(call))) }
    }

    // ---- Phase 2: Agent Runtime, Tool Broker & MCP ----

    @PluginMethod
    fun agentEvaluateToolPolicy(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawAgentEvaluateToolPolicy(payloadJson(call))) }
    }

    @PluginMethod
    fun agentRunHeadless(call: PluginCall) {
        submitNetworkCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawAgentRunHeadless(payloadJson(call))) }
    }

    @PluginMethod
    fun mcpListTools(call: PluginCall) {
        submitNetworkCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawMcpListTools(payloadJson(call))) }
    }

    @PluginMethod
    fun mcpCallTool(call: PluginCall) {
        submitNetworkCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawMcpCallTool(payloadJson(call))) }
    }

    // ---- Phase 3: Local Model IPC, Prompt Stabilizer & Tool Repair ----

    @PluginMethod
    fun localStabilizePrompt(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawLocalStabilizePrompt(payloadJson(call))) }
    }

    @PluginMethod
    fun localRepairToolCalls(call: PluginCall) {
        submitLocalCall(call) { rt -> resolveRawEnvelope(call, rt, rt.rawLocalRepairToolCalls(payloadJson(call))) }
    }

    companion object {
        const val STREAM_EVENT_NAME = "streamEvent"
        private const val LOCAL_WORKER_THREADS = 4
        internal const val IO_MAX_THREADS = 8
        private const val IO_KEEP_ALIVE_SECONDS = 30L
        private const val IO_QUEUE_CAPACITY = 64
        private const val MAX_DOCUMENT_RAW_BYTES = 25 * 1024 * 1024
        private const val MAX_DOCUMENT_BASE64_PAYLOAD_CHARS = 8 * 1024 * 1024
        private const val CONTENT_IMPORT_DIR_NAME = "document-imports"
        private const val CONTENT_IMPORT_TEMP_PREFIX = "content-import-"
        private const val CONTENT_IMPORT_TEMP_SUFFIX = ".tmp"
        private const val CONTENT_STREAM_BUFFER_BYTES = 16 * 1024
        internal const val STALE_IMPORT_MAX_AGE_MS = 30L * 60L * 1000L
        private const val ARRAY_KEY_HITS = "hits"
        private const val ARRAY_KEY_ITEMS = "items"

        internal val ALLOWED_DOCUMENT_CACHE_SUBDIRS = setOf(
            "document-imports",
            "documents",
            "imports",
            "attachments",
            "workspace-artifacts",
        )

        /**
         * Strictly sandboxes local document extraction paths using `canonicalFile` containment
         * under dedicated document import subdirectories of the app's cache directories.
         * Never permits reading `files/` (`yachiyo_core.db`), `databases/`, `shared_prefs/`,
         * `WebView/`, `litert-cache/`, bare `cacheDir/`, symlinks, or traversal paths.
         */
        internal fun resolveAllowedDocumentPath(
            rawPath: String?,
            cacheDir: File?,
            externalCacheDir: File? = null,
        ): File? {
            if (rawPath.isNullOrBlank() || rawPath.indexOf('\u0000') >= 0) return null
            val candidate = File(rawPath.trim())
            if (!candidate.isAbsolute) return null
            return try {
                if (Files.isSymbolicLink(candidate.toPath())) return null
                val canonical = candidate.canonicalFile
                if (!canonical.isFile) return null
                val size = canonical.length()
                if (size <= 0L || size > MAX_DOCUMENT_RAW_BYTES.toLong()) return null
                val canonicalPath = canonical.toPath()
                val roots = listOfNotNull(cacheDir, externalCacheDir)
                for (cacheRoot in roots) {
                    val canonicalCacheRoot = cacheRoot.canonicalFile
                    for (subdir in ALLOWED_DOCUMENT_CACHE_SUBDIRS) {
                        val rawAllowedDir = File(canonicalCacheRoot, subdir)
                        if (Files.isSymbolicLink(rawAllowedDir.toPath())) continue
                        val allowedDir = rawAllowedDir.canonicalFile.toPath()
                        if (canonicalPath.startsWith(allowedDir) && canonicalPath != allowedDir) {
                            return canonical
                        }
                    }
                }
                null
            } catch (_: IOException) {
                null
            } catch (_: SecurityException) {
                null
            }
        }

        /**
         * Rejects any `content://` URI whose authority or host targets this application's own
         * FileProvider / ContentProvider (including `userInfo@authority` spoofing).
         */
        internal fun isOwnAppContentUri(
            authority: String?,
            host: String?,
            packageName: String?,
        ): Boolean {
            val ownPkg = packageName?.trim().orEmpty()
            if (ownPkg.isEmpty()) return false
            val candidates = buildList {
                authority?.trim()?.takeIf { it.isNotEmpty() }?.let { raw ->
                    add(raw)
                    val atIndex = raw.lastIndexOf('@')
                    if (atIndex >= 0 && atIndex + 1 < raw.length) {
                        add(raw.substring(atIndex + 1))
                    }
                }
                host?.trim()?.takeIf { it.isNotEmpty() }?.let { add(it) }
            }
            return candidates.any { candidate ->
                candidate.equals(ownPkg, ignoreCase = true) ||
                    candidate.startsWith("$ownPkg.", ignoreCase = true)
            }
        }

        /**
         * Streams an external `content://` input stream directly into a unique bounded temporary
         * file under `<cacheDir>/document-imports/` using a fixed 16 KB buffer instead of
         * allocating up to ~50 MB on the JVM heap. Deletes partial files on overflow/empty/IO error.
         */
        internal fun streamInputToBoundedImportFile(
            input: InputStream,
            cacheDir: File,
            maxBytes: Long = MAX_DOCUMENT_RAW_BYTES.toLong(),
        ): File? {
            if (maxBytes <= 0L) return null
            val importDir = File(cacheDir, CONTENT_IMPORT_DIR_NAME)
            if (Files.isSymbolicLink(importDir.toPath())) return null
            if (!importDir.exists() && !importDir.mkdirs()) return null
            if (!importDir.isDirectory || Files.isSymbolicLink(importDir.toPath())) return null

            val tempFile = File(
                importDir,
                "$CONTENT_IMPORT_TEMP_PREFIX${UUID.randomUUID()}$CONTENT_IMPORT_TEMP_SUFFIX",
            )
            var succeeded = false
            return try {
                val buffer = ByteArray(CONTENT_STREAM_BUFFER_BYTES)
                var total = 0L
                FileOutputStream(tempFile).use { out ->
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        if (read == 0) continue
                        total += read.toLong()
                        if (total > maxBytes) {
                            return null
                        }
                        out.write(buffer, 0, read)
                    }
                    out.flush()
                }
                if (total <= 0L) {
                    return null
                }
                succeeded = true
                tempFile
            } catch (_: Exception) {
                null
            } finally {
                if (!succeeded) {
                    tempFile.delete()
                }
            }
        }

        /**
         * Cleans up crash-stranded temporary `content-import-*.tmp` files under
         * `<cacheDir>/document-imports/` older than [maxAgeMs] without touching fresh or user files.
         */
        internal fun cleanupStaleDocumentImports(
            cacheDir: File?,
            maxAgeMs: Long = STALE_IMPORT_MAX_AGE_MS,
            nowMs: Long = System.currentTimeMillis(),
        ): Int {
            val root = cacheDir ?: return 0
            val importDir = File(root, CONTENT_IMPORT_DIR_NAME)
            if (!importDir.isDirectory || Files.isSymbolicLink(importDir.toPath())) return 0
            val entries = importDir.listFiles() ?: return 0
            var removed = 0
            for (entry in entries) {
                if (!entry.isFile || Files.isSymbolicLink(entry.toPath())) continue
                val name = entry.name
                if (!name.startsWith(CONTENT_IMPORT_TEMP_PREFIX) || !name.endsWith(CONTENT_IMPORT_TEMP_SUFFIX)) {
                    continue
                }
                val ageMs = nowMs - entry.lastModified()
                if (ageMs >= maxAgeMs && entry.delete()) {
                    removed += 1
                }
            }
            return removed
        }
    }
}
