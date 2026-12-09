package io.github.yachiyoclaw.rustcore

import java.io.ByteArrayInputStream
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RustCoreRuntimeTest {

    @Test
    fun proxyFormatterHandlesIpv4HostnameIpv6AndRejectsUnsafeInputs() {
        assertEquals("http://127.0.0.1:7890", AndroidSystemProxyResolver.formatProxyUrl("127.0.0.1", 7890))
        assertEquals("http://proxy.corp.local:8080", AndroidSystemProxyResolver.formatProxyUrl(" proxy.corp.local ", 8080))
        assertEquals("http://[::1]:7890", AndroidSystemProxyResolver.formatProxyUrl("::1", 7890))
        assertEquals("http://[::1]:7890", AndroidSystemProxyResolver.formatProxyUrl("[::1]", 7890))

        assertNull(AndroidSystemProxyResolver.formatProxyUrl(null, 7890))
        assertNull(AndroidSystemProxyResolver.formatProxyUrl("", 7890))
        assertNull(AndroidSystemProxyResolver.formatProxyUrl("127.0.0.1", 0))
        assertNull(AndroidSystemProxyResolver.formatProxyUrl("127.0.0.1", -1))
        assertNull(AndroidSystemProxyResolver.formatProxyUrl("127.0.0.1", 70000))
        assertNull(AndroidSystemProxyResolver.formatProxyUrl("http://127.0.0.1", 7890))
        assertNull(AndroidSystemProxyResolver.formatProxyUrl("user@127.0.0.1", 7890))
        assertNull(AndroidSystemProxyResolver.formatProxyUrl("127.0.0.1/path", 7890))
        assertNull(AndroidSystemProxyResolver.formatProxyUrl("127.0.0.1\nX-Injected: 1", 7890))
    }

    @Test
    fun hostBridgeNormalizesKeyAliasesAndEnforcesSafeDefaults() {
        val seenAliases = mutableListOf<String>()
        val bridge = AndroidRustCoreHostBridge(
            cryptoDelegate = { encrypt, alias, payload ->
                seenAliases += alias
                if (encrypt) "enc:$alias:$payload" else payload.removePrefix("enc:$alias:")
            },
            networkDelegate = object : NetworkProxyDelegate {
                override fun systemProxyUrl(): String = " http://127.0.0.1:7890 "
                override fun isNetworkMetered(): Boolean = true
            },
        )

        val encrypted = bridge.keystoreEncrypt("oauth token!@#", "secret-val")
        assertEquals("enc:oauth_token___:secret-val", encrypted)
        assertEquals("secret-val", bridge.keystoreDecrypt("oauth token!@#", encrypted))
        assertEquals("io.github.yachiyoclaw/rustcore/default", AndroidRustCoreHostBridge.aadContextForAlias("   "))
        assertEquals("http://127.0.0.1:7890", bridge.systemProxyUrl())
        assertTrue(bridge.isNetworkMetered())

        // Safe defaults when foreground delegates are detached (headless background execution).
        assertNull(bridge.executeDeviceTool("""{"toolName":"screen_tap"}"""))
        assertNull(bridge.runLocalInference("""{"modelId":"gemma4"}"""))
        assertEquals("\"deny\"", bridge.requestToolApproval("""{"toolName":"shell"}"""))

        // Stream listener exceptions must never escape back across JNI.
        bridge.streamEventListener = StreamEventListener { throw IllegalStateException("boom") }
        bridge.onStreamEvent("""{"streamId":"s1"}""")

        // Custom delegates work once attached.
        bridge.deviceToolDelegate = DeviceToolDelegate { """{"ok":true,"output":{"tapped":true}}""" }
        bridge.approvalDelegate = ApprovalDelegate { "\"allowOnce\"" }
        bridge.localInferenceDelegate = LocalInferenceDelegate { """{"text":"hi"}""" }
        assertEquals("""{"ok":true,"output":{"tapped":true}}""", bridge.executeDeviceTool("{}"))
        assertEquals("\"allowOnce\"", bridge.requestToolApproval("{}"))
        assertEquals("""{"text":"hi"}""", bridge.runLocalInference("{}"))
    }

    @Test
    fun runtimeInitializesHostBridgeBeforeDbAndRoutesAllEngines() {
        val fake = FakeRustCoreBackend(available = true)
        val diagnostics = mutableListOf<Pair<String, String>>()
        val bridge = createTestBridge("http://127.0.0.1:7890")
        val runtime = RustCoreRuntime(fake, ":memory:", bridge, RustCoreDiagnosticSink { e, l -> diagnostics += e to l })

        assertTrue(runtime.isAvailable())
        assertFalse(runtime.isInitialized())

        val status = runtime.statusJson()
        assertTrue(runtime.isInitialized())
        assertTrue(status.contains("\"loaded\":true"))
        assertTrue(status.contains("\"available\":true"))
        assertTrue(status.contains("\"storage\":true"))

        // Host bridge MUST be attached before DB init so Keystore/NetworkHost are ready during init.
        assertEquals(listOf("attachHost", "init", "status"), fake.callLog)
        assertEquals(":memory:", fake.lastInitDbPath)
        assertEquals("http://127.0.0.1:7890", fake.lastInitProxyUrl)
        assertNotNull(fake.attachedHostBridge)

        // Memory & RAG & Doc & Tokenizer
        assertTrue(runtime.memoryUpsert("""{"content":"likes coffee"}""").ok)
        assertTrue(runtime.memoryGet("""{"id":"m1"}""").ok)
        assertEquals("""{"hits":[{"id":"m1"}]}""", runtime.memorySearch("""{"query":"coffee"}""").toCapacitorObjectJson("hits"))
        assertTrue(runtime.memoryDelete("""{"id":"m1"}""").ok)
        assertEquals("""{"items":[{"id":"m1"}]}""", runtime.memoryList().toCapacitorObjectJson("items"))
        assertTrue(runtime.memoryClear().ok)
        assertTrue(runtime.memoryMigrateJson("""{"recordsJson":"[]"}""").ok)
        assertTrue(runtime.ragIndexDocument("""{"knowledgeBaseId":"kb1","title":"Doc","content":"abc"}""").ok)
        assertTrue(runtime.ragUpdateChunkEmbeddings("""{"documentId":"d1","embeddings":[]}""").ok)
        assertEquals(
            """{"items":[{"chunkId":"c1","documentId":"d1","chunkIndex":0,"content":"abc"}]}""",
            runtime.ragGetChunks("""{"selectors":[{"documentId":"d1","chunkIndex":0}]}""").toCapacitorObjectJson("items"),
        )
        assertEquals("""{"hits":[{"chunkId":"c1"}]}""", runtime.ragSearch("""{"query":"abc"}""").toCapacitorObjectJson("hits"))
        assertTrue(runtime.ragDeleteDocument("""{"documentId":"d1"}""").ok)
        assertTrue(runtime.cancelRequest("req-1").ok)
        assertTrue(runtime.extractDocumentText("""{"fileName":"a.txt"}""").ok)
        assertTrue(runtime.extractDocumentBytes("a.txt", "text/plain", "hi".toByteArray(), 100).ok)
        assertTrue(runtime.estimateTokens("""{"text":"hello"}""").ok)

        // Net / SSRF / OAuth / Codex / HTTP
        assertTrue(runtime.validateUrlSsrf("""{"url":"https://example.com"}""").ok)
        assertTrue(runtime.oauthPrepareCodex("{}").ok)
        assertEquals("""{"mode":"codex"}""", fake.lastOauthPreparePayload)
        assertTrue(runtime.oauthParseCallback("""{"input":"http://localhost:1455/callback?code=1"}""").ok)
        assertTrue(runtime.oauthRefresh("""{"refreshToken":"rt"}""").ok)
        assertTrue(runtime.codexNormalizeRequest("""{"body":{}}""").ok)
        assertTrue(runtime.httpRequest("""{"url":"https://example.com"}""").ok)

        // Agent / MCP / Local IPC
        assertTrue(runtime.agentEvaluateToolPolicy("""{"conversationId":"c1","toolName":"read"}""").ok)
        assertTrue(runtime.agentRunHeadless("""{"executionId":"e1","prompt":"hi","model":"gpt-5"}""").ok)
        assertTrue(runtime.mcpListTools("""{"server":{"url":"https://mcp.example.com"}}""").ok)
        assertTrue(runtime.mcpCallTool("""{"server":{"url":"https://mcp.example.com"},"toolName":"ping"}""").ok)
        assertTrue(runtime.localStabilizePrompt("""{"messages":[]}""").ok)
        assertTrue(runtime.localRepairToolCalls("""{"rawOutput":"hi"}""").ok)
        assertArrayEquals(byteArrayOf(1, 2, 3), runtime.localEncodeFrame(1, 1, 1, 1, byteArrayOf(1, 2, 3)))
        assertTrue(runtime.localDecodeFrame(byteArrayOf(1, 2, 3)).ok)

        // Dynamic proxy update + shutdown lifecycle
        assertTrue(runtime.refreshSystemProxy().ok)
        assertEquals("http://127.0.0.1:7890", fake.lastSetProxyUrl)
        assertTrue(runtime.setProxy("   ").ok)
        assertNull(fake.lastSetProxyUrl)

        assertTrue(runtime.shutdown().ok)
        assertFalse(runtime.isInitialized())
        assertTrue(diagnostics.isEmpty())
    }

    @Test
    fun runtimeDegradesCleanlyWhenNativeLibraryUnavailableAndLogsOnce() {
        val fake = FakeRustCoreBackend(available = false, loadError = "UnsatisfiedLinkError: missing libyachiyo_core.so")
        val diagnostics = mutableListOf<Pair<String, String>>()
        val runtime = RustCoreRuntime(fake, "/tmp/yachiyo_core.db", createTestBridge(null), RustCoreDiagnosticSink { e, l -> diagnostics += e to l })

        assertFalse(runtime.isAvailable())
        val statusJson = runtime.statusJson()
        assertTrue(statusJson.contains("\"loaded\":false"))
        assertTrue(statusJson.contains("\"available\":false"))
        assertTrue(statusJson.contains("\"storage\":false"))
        assertTrue(statusJson.contains("missing libyachiyo_core.so"))

        val r1 = runtime.memoryList()
        val r2 = runtime.estimateTokens("""{"text":"abc"}""")
        assertFalse(r1.ok)
        assertEquals("RUST_CORE_UNAVAILABLE", r1.capacitorErrorCode())
        assertFalse(r2.ok)
        assertNull(runtime.localEncodeFrame(1, 1, 1, 1, byteArrayOf()))
        // Unavailable warning should be recorded once instead of spamming Diagnostics.
        assertEquals(listOf("log" to "warn"), diagnostics)
    }

    @Test
    fun runtimeMapsRustErrorsToSanitizedDiagnostics() {
        val fake = FakeRustCoreBackend(available = true).apply {
            nextErrorEnvelope = """{"ok":false,"error":{"code":"network_error","message":"timeout calling https://api.example.com?key=secret999","retryable":true}}"""
        }
        val diagnostics = mutableListOf<Pair<String, String>>()
        val runtime = RustCoreRuntime(fake, ":memory:", createTestBridge(null), RustCoreDiagnosticSink { e, l -> diagnostics += e to l })

        val failed = runtime.httpRequest("""{"url":"https://api.example.com"}""")
        assertFalse(failed.ok)
        assertTrue(failed.retryable)
        assertEquals("RUST_CORE_NETWORK_ERROR", failed.capacitorErrorCode())
        assertFalse(failed.sanitizedErrorMessage().contains("secret999"))
        assertEquals(listOf("request" to "error"), diagnostics)
    }

    @Test
    fun warmUpTaskInitializesAvailableRuntimeAndSwallowsUnavailableRuntime() {
        val availableFake = FakeRustCoreBackend(available = true)
        val availableRuntime = RustCoreRuntime(
            availableFake,
            ":memory:",
            createTestBridge("http://127.0.0.1:7890"),
            RustCoreDiagnosticSink { _, _ -> },
        )
        assertTrue(RustCoreRuntime.runWarmUpTask(availableRuntime))
        assertTrue(availableRuntime.isInitialized())
        assertEquals(listOf("attachHost", "init"), availableFake.callLog)

        val unavailableFake = FakeRustCoreBackend(available = false, loadError = "missing .so")
        val diagnostics = mutableListOf<Pair<String, String>>()
        val unavailableRuntime = RustCoreRuntime(
            unavailableFake,
            ":memory:",
            createTestBridge(null),
            RustCoreDiagnosticSink { e, l -> diagnostics += e to l },
        )
        assertFalse(RustCoreRuntime.runWarmUpTask(unavailableRuntime))
        assertFalse(unavailableRuntime.isInitialized())
        assertEquals(listOf("log" to "warn"), diagnostics)
    }

    @Test
    fun ensureInitializedCoalescesConcurrentWarmUpAndForegroundCallersSingleFlight() {
        val initCalls = AtomicInteger(0)
        val attachCalls = AtomicInteger(0)
        val initEntered = CountDownLatch(1)
        val allowInitFinish = CountDownLatch(1)
        val slowBackend = object : FakeRustCoreBackend(available = true) {
            override fun attachHost(hostBridge: RustHostBridge?): String {
                attachCalls.incrementAndGet()
                return super.attachHost(hostBridge)
            }

            override fun init(dbPath: String, proxyUrl: String?): String {
                initCalls.incrementAndGet()
                initEntered.countDown()
                allowInitFinish.await(5, TimeUnit.SECONDS)
                return super.init(dbPath, proxyUrl)
            }
        }
        val runtime = RustCoreRuntime(
            slowBackend,
            ":memory:",
            createTestBridge("http://127.0.0.1:7890"),
            RustCoreDiagnosticSink { _, _ -> },
        )

        val pool = Executors.newFixedThreadPool(6)
        try {
            val startGate = CountDownLatch(1)
            val futures = (0 until 6).map {
                pool.submit<Boolean> {
                    startGate.await(5, TimeUnit.SECONDS)
                    runtime.ensureInitialized()
                }
            }
            startGate.countDown()
            assertTrue(initEntered.await(5, TimeUnit.SECONDS))
            Thread.sleep(25)
            allowInitFinish.countDown()

            val results = futures.map { it.get(5, TimeUnit.SECONDS) }
            assertTrue(results.all { it })
            assertEquals(1, attachCalls.get())
            assertEquals(1, initCalls.get())
            assertTrue(runtime.isInitialized())
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun scopedDeviceToolDelegatesAndStreamListenersIsolateConcurrentExecutions() {
        val bridge = createTestBridge(null)
        val runtime = RustCoreRuntime(
            FakeRustCoreBackend(available = true),
            ":memory:",
            bridge,
            RustCoreDiagnosticSink { _, _ -> },
        )

        val delegateA = DeviceToolDelegate { """{"ok":true,"worker":"A"}""" }
        val delegateB = DeviceToolDelegate { """{"ok":true,"worker":"B"}""" }
        val globalDelegate = DeviceToolDelegate { """{"ok":true,"worker":"GLOBAL"}""" }
        runtime.setDeviceToolDelegate(globalDelegate)
        runtime.registerDeviceToolDelegate("exec-a", delegateA)
        runtime.registerDeviceToolDelegate("exec-b", delegateB)

        assertEquals(
            """{"ok":true,"worker":"A"}""",
            bridge.executeDeviceTool("""{"executionId":"exec-a","toolName":"workspace_read"}"""),
        )
        assertEquals(
            """{"ok":true,"worker":"B"}""",
            bridge.executeDeviceTool("""{"executionId":"exec-b","toolName":"workspace_read"}"""),
        )
        assertEquals(
            """{"ok":true,"worker":"GLOBAL"}""",
            bridge.executeDeviceTool("""{"executionId":"exec-other","toolName":"workspace_read"}"""),
        )

        // Unregistering with wrong expected instance must not remove active delegate.
        runtime.unregisterDeviceToolDelegate("exec-a", delegateB)
        assertEquals(
            """{"ok":true,"worker":"A"}""",
            bridge.executeDeviceTool("""{"executionId":"exec-a","toolName":"workspace_read"}"""),
        )
        runtime.unregisterDeviceToolDelegate("exec-a", delegateA)
        // exec-b remains untouched after exec-a cleans up.
        assertEquals(
            """{"ok":true,"worker":"B"}""",
            bridge.executeDeviceTool("""{"executionId":"exec-b","toolName":"workspace_read"}"""),
        )

        // Scoped stream listeners route checkpoint events per executionId without cross-talk.
        val eventsA = mutableListOf<String>()
        val eventsB = mutableListOf<String>()
        val listenerA = StreamEventListener { eventsA += it }
        val listenerB = StreamEventListener { eventsB += it }
        runtime.registerStreamEventListener("exec-a", listenerA)
        runtime.registerStreamEventListener("exec-b", listenerB)

        bridge.onStreamEvent("""{"streamId":"exec-a","eventType":"checkpoint","step":1}""")
        bridge.onStreamEvent("""{"streamId":"exec-b","eventType":"checkpoint","step":2}""")
        assertEquals(1, eventsA.size)
        assertEquals(1, eventsB.size)
        assertTrue(eventsA[0].contains("\"step\":1"))
        assertTrue(eventsB[0].contains("\"step\":2"))

        runtime.unregisterStreamEventListener("exec-a", listenerA)
        bridge.onStreamEvent("""{"streamId":"exec-a","eventType":"checkpoint","step":3}""")
        assertEquals(1, eventsA.size)
    }

    @Test
    fun extractDocumentPathSandboxAllowsOnlyDedicatedCacheSubdirsAndBlocksPrivateStorage() {
        val appRoot = Files.createTempDirectory("yachiyo-doc-sandbox-test").toFile()
        try {
            val cacheDir = File(appRoot, "cache").apply { mkdirs() }
            val filesDir = File(appRoot, "files").apply { mkdirs() }
            val databasesDir = File(appRoot, "databases").apply { mkdirs() }
            val sharedPrefsDir = File(appRoot, "shared_prefs").apply { mkdirs() }

            val importsDir = File(cacheDir, "document-imports").apply { mkdirs() }
            val allowedDoc = File(importsDir, "report.pdf").apply { writeText("PDF-data") }
            val litertCacheFile = File(File(cacheDir, "litert-cache").apply { mkdirs() }, "shader.bin")
                .apply { writeText("shader") }
            val bareCacheFile = File(cacheDir, "cookie.db").apply { writeText("cookie") }
            val privateDb = File(filesDir, "yachiyo_core.db").apply { writeText("sqlite") }
            val otherDb = File(databasesDir, "schedule.db").apply { writeText("room") }
            val prefsXml = File(sharedPrefsDir, "yachiyo_memory_v1.xml").apply { writeText("<map/>") }

            // Allowed file inside dedicated import subdirectory succeeds and returns canonical path.
            val resolved = YachiyoRustCorePlugin.resolveAllowedDocumentPath(allowedDoc.absolutePath, cacheDir)
            assertNotNull(resolved)
            assertEquals(allowedDoc.canonicalFile, resolved)

            // Private app directories, non-import cache subdirectories, bare cache root, and traversal MUST be denied.
            assertNull(YachiyoRustCorePlugin.resolveAllowedDocumentPath(privateDb.absolutePath, cacheDir))
            assertNull(YachiyoRustCorePlugin.resolveAllowedDocumentPath(otherDb.absolutePath, cacheDir))
            assertNull(YachiyoRustCorePlugin.resolveAllowedDocumentPath(prefsXml.absolutePath, cacheDir))
            assertNull(YachiyoRustCorePlugin.resolveAllowedDocumentPath(litertCacheFile.absolutePath, cacheDir))
            assertNull(YachiyoRustCorePlugin.resolveAllowedDocumentPath(bareCacheFile.absolutePath, cacheDir))
            assertNull(
                YachiyoRustCorePlugin.resolveAllowedDocumentPath(
                    "${importsDir.absolutePath}/../../files/yachiyo_core.db",
                    cacheDir,
                )
            )
            assertNull(YachiyoRustCorePlugin.resolveAllowedDocumentPath("relative/report.pdf", cacheDir))
            assertNull(YachiyoRustCorePlugin.resolveAllowedDocumentPath("${allowedDoc.absolutePath}\u0000.txt", cacheDir))
            assertNull(YachiyoRustCorePlugin.resolveAllowedDocumentPath(importsDir.absolutePath, cacheDir))

            // Own-app content:// authorities (including userInfo@authority spoofing) must be denied.
            assertTrue(
                YachiyoRustCorePlugin.isOwnAppContentUri(
                    "io.github.yachiyoclaw.fileprovider",
                    "io.github.yachiyoclaw.fileprovider",
                    "io.github.yachiyoclaw",
                )
            )
            assertTrue(
                YachiyoRustCorePlugin.isOwnAppContentUri(
                    "attacker@io.github.yachiyoclaw.fileprovider",
                    "io.github.yachiyoclaw.fileprovider",
                    "io.github.yachiyoclaw",
                )
            )
            assertFalse(
                YachiyoRustCorePlugin.isOwnAppContentUri(
                    "com.android.providers.downloads.documents",
                    "com.android.providers.downloads.documents",
                    "io.github.yachiyoclaw",
                )
            )
        } finally {
            appRoot.deleteRecursively()
        }
    }

    @Test
    fun contentUriStreamingWritesBoundedImportTempFileEnforcesCapAndCleansStaleFiles() {
        val cacheDir = Files.createTempDirectory("yachiyo-stream-import-test").toFile()
        try {
            // 1. Valid stream lands in cacheDir/document-imports/ and passes canonical sandbox check.
            val payload = "Hello streaming Rust document extractor!".repeat(64).toByteArray()
            val staged = YachiyoRustCorePlugin.streamInputToBoundedImportFile(
                ByteArrayInputStream(payload),
                cacheDir,
                maxBytes = 10_000L,
            )
            assertNotNull(staged)
            assertArrayEquals(payload, staged!!.readBytes())
            val allowed = YachiyoRustCorePlugin.resolveAllowedDocumentPath(staged.absolutePath, cacheDir)
            assertEquals(staged.canonicalFile, allowed)
            assertTrue(staged.delete())

            // 2. Empty stream returns null and leaves zero files behind.
            assertNull(
                YachiyoRustCorePlugin.streamInputToBoundedImportFile(
                    ByteArrayInputStream(ByteArray(0)),
                    cacheDir,
                    maxBytes = 10_000L,
                )
            )
            val importDir = File(cacheDir, "document-imports")
            assertEquals(0, importDir.listFiles()?.size ?: 0)

            // 3. Oversized stream aborts and deletes partial temp file immediately.
            val oversized = ByteArray(2048) { 0x41 }
            assertNull(
                YachiyoRustCorePlugin.streamInputToBoundedImportFile(
                    ByteArrayInputStream(oversized),
                    cacheDir,
                    maxBytes = 1024L,
                )
            )
            assertEquals(0, importDir.listFiles()?.size ?: 0)

            // 4. Stale cleanup deletes only expired content-import-*.tmp files, preserving fresh + user files.
            val now = 1_700_000_000_000L
            val staleTemp = File(importDir, "content-import-stale.tmp").apply {
                writeText("stale")
                setLastModified(now - YachiyoRustCorePlugin.STALE_IMPORT_MAX_AGE_MS - 5_000L)
            }
            val freshTemp = File(importDir, "content-import-fresh.tmp").apply {
                writeText("fresh")
                setLastModified(now - 10_000L)
            }
            val userFile = File(importDir, "user-report.pdf").apply {
                writeText("keep")
                setLastModified(now - YachiyoRustCorePlugin.STALE_IMPORT_MAX_AGE_MS - 60_000L)
            }
            val removed = YachiyoRustCorePlugin.cleanupStaleDocumentImports(
                cacheDir,
                maxAgeMs = YachiyoRustCorePlugin.STALE_IMPORT_MAX_AGE_MS,
                nowMs = now,
            )
            assertEquals(1, removed)
            assertFalse(staleTemp.exists())
            assertTrue(freshTemp.exists())
            assertTrue(userFile.exists())
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    private fun createTestBridge(proxyUrl: String?): AndroidRustCoreHostBridge {
        return AndroidRustCoreHostBridge(
            cryptoDelegate = { _, _, payload -> payload },
            networkDelegate = object : NetworkProxyDelegate {
                override fun systemProxyUrl(): String? = proxyUrl
                override fun isNetworkMetered(): Boolean = false
            },
        )
    }

    private open class FakeRustCoreBackend(
        private val available: Boolean,
        private val loadError: String? = null,
    ) : RustCoreBackend {
        val callLog = mutableListOf<String>()
        var lastInitDbPath: String? = null
        var lastInitProxyUrl: String? = null
        var lastSetProxyUrl: String? = null
        var lastOauthPreparePayload: String? = null
        var attachedHostBridge: RustHostBridge? = null
        var nextErrorEnvelope: String? = null

        private fun okOrError(dataJson: String): String {
            nextErrorEnvelope?.let {
                nextErrorEnvelope = null
                return it
            }
            return """{"ok":true,"data":$dataJson}"""
        }

        override fun isAvailable(): Boolean = available
        override fun loadError(): String? = loadError

        override fun init(dbPath: String, proxyUrl: String?): String {
            callLog += "init"
            lastInitDbPath = dbPath
            lastInitProxyUrl = proxyUrl
            return """{"ok":true,"data":{"version":"0.1.0","abiVersion":1,"initialized":true}}"""
        }

        override fun setProxy(proxyUrl: String?): String {
            callLog += "setProxy"
            lastSetProxyUrl = proxyUrl
            return okOrError("""{"proxyConfigured":${proxyUrl != null}}""")
        }

        override fun attachHost(hostBridge: RustHostBridge?): String {
            callLog += "attachHost"
            attachedHostBridge = hostBridge
            return """{"ok":true,"data":{"attached":${hostBridge != null}}}"""
        }

        override fun shutdown(): String {
            callLog += "shutdown"
            return okOrError("""{"shutdown":true}""")
        }

        override fun status(): String {
            callLog += "status"
            return okOrError("""{"version":"0.1.0","abiVersion":1,"initialized":true,"dbPath":":memory:","engines":{"storage":true,"net":true,"agent":true,"localIpc":true},"proxyConfigured":true,"keystoreHostAttached":true,"deviceHostAttached":true,"localInferenceHostAttached":true}""")
        }

        override fun invoke(command: String, payloadJson: String?): String = okOrError("""{"command":"$command"}""")
        override fun cancelRequest(requestId: String): String = okOrError("""{"cancelled":true,"requestId":"$requestId"}""")
        override fun memoryGet(payloadJson: String): String = okOrError("""{"found":true,"item":{"id":"m1","content":"likes coffee"}}""")
        override fun memoryClear(): String = okOrError("""{"cleared":1}""")
        override fun memoryUpsert(payloadJson: String): String = okOrError("""{"id":"m1"}""")
        override fun memorySearch(payloadJson: String): String = okOrError("""[{"id":"m1"}]""")
        override fun memoryDelete(payloadJson: String): String = okOrError("""{"deleted":true,"id":"m1"}""")
        override fun memoryList(payloadJson: String): String = okOrError("""[{"id":"m1"}]""")
        override fun memoryMigrateJson(payloadJson: String): String = okOrError("""{"imported":0,"skipped":0,"total":0}""")
        override fun ragIndexDocument(payloadJson: String): String = okOrError("""{"id":"d1","chunkCount":1,"chunks":[{"chunkId":"c1","chunkIndex":0,"content":"abc"}]}""")
        override fun ragUpdateChunkEmbeddings(payloadJson: String): String = okOrError("""{"updated":1}""")
        override fun ragGetChunks(payloadJson: String): String = okOrError("""[{"chunkId":"c1","documentId":"d1","chunkIndex":0,"content":"abc"}]""")
        override fun ragSearch(payloadJson: String): String = okOrError("""[{"chunkId":"c1"}]""")
        override fun ragDeleteDocument(payloadJson: String): String = okOrError("""{"deleted":true,"documentId":"d1","deletedChunks":1}""")
        override fun extractDocumentText(payloadJson: String): String = okOrError("""{"text":"ok","format":"txt","charCount":2,"truncated":false}""")
        override fun extractDocumentBytes(fileName: String, mimeType: String?, data: ByteArray, maxChars: Int): String =
            okOrError("""{"text":"hi","format":"txt","charCount":2,"truncated":false}""")
        override fun estimateTokens(payloadJson: String): String = okOrError("""{"tokens":2,"chars":5,"cjkChars":0,"asciiWords":1}""")
        override fun validateUrlSsrf(payloadJson: String): String = okOrError("""{"allowed":true}""")
        override fun oauthPrepareCodex(payloadJson: String): String {
            lastOauthPreparePayload = payloadJson
            return okOrError("""{"mode":"codex","authorizeUrl":"https://auth.openai.com/authorize"}""")
        }
        override fun oauthParseCallback(payloadJson: String): String = okOrError("""{"code":"1","denied":false}""")
        override fun oauthRefresh(payloadJson: String): String = okOrError("""{"accessToken":"at","tokenType":"Bearer"}""")
        override fun codexNormalizeRequest(payloadJson: String): String = okOrError("""{"url":"https://chatgpt.com/backend-api/codex/responses","headers":{},"body":{}}""")
        override fun httpRequest(payloadJson: String): String = okOrError("""{"status":200,"url":"https://example.com","headers":{},"body":"ok","isBinary":false,"elapsedMs":5}""")
        override fun agentEvaluateToolPolicy(payloadJson: String): String = okOrError("""{"allowed":true,"requiresApproval":false,"foregroundRequired":false,"riskTier":"readOnly","approvalKey":"k"}""")
        override fun agentRunHeadless(payloadJson: String): String = okOrError("""{"text":"done","steps":1,"toolCallsExecuted":0,"messages":[],"stopReason":"completed"}""")
        override fun mcpListTools(payloadJson: String): String = okOrError("""{"tools":[]}""")
        override fun mcpCallTool(payloadJson: String): String = okOrError("""{"isError":false,"text":"pong"}""")
        override fun localStabilizePrompt(payloadJson: String): String = okOrError("""{"messages":[],"systemPrompt":"","turn1Hash":"abc","toolsSignature":"def","pinnedToolNames":[],"trimmedMessageCount":0,"estimatedTokens":1}""")
        override fun localRepairToolCalls(payloadJson: String): String = okOrError("""{"events":[],"repairedCount":0,"droppedCount":0,"safePrefixLen":2}""")
        override fun localEncodeFrame(version: Int, requestId: Int, seq: Int, kind: Int, payload: ByteArray): ByteArray = payload
        override fun localDecodeFrame(frameBytes: ByteArray): String = okOrError("""{"version":1,"requestId":1,"seq":1,"kind":"DeltaText","payload":[]}""")
    }
}
