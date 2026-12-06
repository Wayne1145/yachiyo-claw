package io.github.yachiyoclaw.rustcore

import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import io.github.yachiyoclaw.YachiyoApplication
import io.github.yachiyoclaw.memory.YachiyoMemoryPlugin
import java.lang.reflect.Modifier
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RustCoreNativeContractTest {

    @Test
    fun nativeLoaderDegradesGracefullyWithoutLibraryOnHostJvm() {
        assertFalse("libyachiyo_core.so should not be loaded on Windows/host JVM", RustCoreNative.isAvailable())
        val error = RustCoreNative.loadError()
        assertNotNull("loadError should capture linkage diagnostic when .so is missing", error)
        assertTrue(error!!.isNotBlank())
        // Repeated calls must remain idempotent and never throw.
        assertFalse(RustCoreNative.ensureLoaded())
    }

    @Test
    fun jniBackendReturnsUnavailableEnvelopeWhenLibraryIsAbsent() {
        val raw = JniRustCoreBackend.status()
        val parsed = RustCoreJson.parseEnvelope(raw)
        assertFalse(parsed.ok)
        assertEquals("unavailable", parsed.errorCode)
        assertEquals("RUST_CORE_UNAVAILABLE", parsed.capacitorErrorCode())
    }

    @Test
    fun rustCoreNativeDeclaresExact36JniExportsMatchingYachiyoFfi() {
        val expectedSignatures = mapOf(
            "nativeInit" to listOf(String::class.java, String::class.java),
            "nativeSetProxy" to listOf(String::class.java),
            "nativeAttachHost" to listOf(RustHostBridge::class.java),
            "nativeShutdown" to emptyList(),
            "nativeStatus" to emptyList(),
            "nativeInvoke" to listOf(String::class.java, String::class.java),
            "nativeCancelRequest" to listOf(String::class.java),
            "nativeMemoryGet" to listOf(String::class.java),
            "nativeMemoryClear" to emptyList(),
            "nativeMemoryUpsert" to listOf(String::class.java),
            "nativeMemorySearch" to listOf(String::class.java),
            "nativeMemoryDelete" to listOf(String::class.java),
            "nativeMemoryList" to listOf(String::class.java),
            "nativeMemoryMigrateJson" to listOf(String::class.java),
            "nativeRagIndexDocument" to listOf(String::class.java),
            "nativeRagUpdateChunkEmbeddings" to listOf(String::class.java),
            "nativeRagGetChunks" to listOf(String::class.java),
            "nativeRagSearch" to listOf(String::class.java),
            "nativeRagDeleteDocument" to listOf(String::class.java),
            "nativeExtractDocumentText" to listOf(String::class.java),
            "nativeExtractDocumentBytes" to listOf(
                String::class.java,
                String::class.java,
                ByteArray::class.java,
                Int::class.javaPrimitiveType!!,
            ),
            "nativeEstimateTokens" to listOf(String::class.java),
            "nativeValidateUrlSsrf" to listOf(String::class.java),
            "nativeOauthPrepareCodex" to listOf(String::class.java),
            "nativeOauthParseCallback" to listOf(String::class.java),
            "nativeOauthRefresh" to listOf(String::class.java),
            "nativeCodexNormalizeRequest" to listOf(String::class.java),
            "nativeHttpRequest" to listOf(String::class.java),
            "nativeAgentEvaluateToolPolicy" to listOf(String::class.java),
            "nativeAgentRunHeadless" to listOf(String::class.java),
            "nativeMcpListTools" to listOf(String::class.java),
            "nativeMcpCallTool" to listOf(String::class.java),
            "nativeLocalStabilizePrompt" to listOf(String::class.java),
            "nativeLocalRepairToolCalls" to listOf(String::class.java),
            "nativeLocalEncodeFrame" to listOf(
                Int::class.javaPrimitiveType!!,
                Int::class.javaPrimitiveType!!,
                Int::class.javaPrimitiveType!!,
                Int::class.javaPrimitiveType!!,
                ByteArray::class.java,
            ),
            "nativeLocalDecodeFrame" to listOf(ByteArray::class.java),
        )

        val nativeMethods = RustCoreNative::class.java.declaredMethods.filter {
            Modifier.isNative(it.modifiers)
        }
        assertEquals(expectedSignatures.size, nativeMethods.size)

        for ((name, params) in expectedSignatures) {
            val method = RustCoreNative::class.java.getDeclaredMethod(name, *params.toTypedArray())
            assertTrue("$name must be static (@JvmStatic)", Modifier.isStatic(method.modifiers))
            assertTrue("$name must be native", Modifier.isNative(method.modifiers))
            if (name == "nativeLocalEncodeFrame") {
                assertEquals(ByteArray::class.java, method.returnType)
            } else {
                assertEquals(String::class.java, method.returnType)
            }
        }
    }

    @Test
    fun rustHostBridgeDeclaresExact8CallbacksMatchingHostBridgeRs() {
        val clazz = RustHostBridge::class.java
        assertEquals(
            String::class.java,
            clazz.getMethod("keystoreEncrypt", String::class.java, String::class.java).returnType,
        )
        assertEquals(
            String::class.java,
            clazz.getMethod("keystoreDecrypt", String::class.java, String::class.java).returnType,
        )
        assertEquals(String::class.java, clazz.getMethod("systemProxyUrl").returnType)
        assertEquals(Boolean::class.javaPrimitiveType, clazz.getMethod("isNetworkMetered").returnType)
        assertEquals(
            String::class.java,
            clazz.getMethod("executeDeviceTool", String::class.java).returnType,
        )
        assertEquals(
            String::class.java,
            clazz.getMethod("requestToolApproval", String::class.java).returnType,
        )
        assertEquals(
            String::class.java,
            clazz.getMethod("runLocalInference", String::class.java).returnType,
        )
        assertEquals(
            Void.TYPE,
            clazz.getMethod("onStreamEvent", String::class.java).returnType,
        )
    }

    @Test
    fun capacitorPluginRegistersNameAndAllUnifiedPluginMethods() {
        val pluginAnnotation = YachiyoRustCorePlugin::class.java.getAnnotation(CapacitorPlugin::class.java)
        assertNotNull(pluginAnnotation)
        assertEquals("YachiyoRustCore", pluginAnnotation!!.name)

        val expectedPluginMethods = listOf(
            "status",
            "setProxy",
            "cancelRequest",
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
            "ragDeleteDocument",
            "extractDocumentText",
            "estimateTokens",
            "validateUrlSsrf",
            "oauthPrepareCodex",
            "oauthParseCallback",
            "oauthRefresh",
            "codexNormalizeRequest",
            "httpRequest",
            "agentEvaluateToolPolicy",
            "agentRunHeadless",
            "mcpListTools",
            "mcpCallTool",
            "localStabilizePrompt",
            "localRepairToolCalls",
        )

        for (methodName in expectedPluginMethods) {
            val method = YachiyoRustCorePlugin::class.java.getMethod(methodName, PluginCall::class.java)
            assertNotNull(
                "Plugin method $methodName must carry @PluginMethod",
                method.getAnnotation(PluginMethod::class.java),
            )
        }

        // Verify local and network/IO thread pools are split AND networkIoExecutor actually scales to 8 threads
        // with core thread timeout enabled (no fake scaling behind a 64-item queue).
        val declaredFieldNames = YachiyoRustCorePlugin::class.java.declaredFields.map { it.name }.toSet()
        assertTrue(declaredFieldNames.contains("fastLocalExecutor"))
        assertTrue(declaredFieldNames.contains("networkIoExecutor"))
        val pluginInstance = YachiyoRustCorePlugin()
        try {
            assertEquals(8, pluginInstance.networkIoExecutor.corePoolSize)
            assertEquals(8, pluginInstance.networkIoExecutor.maximumPoolSize)
            assertTrue(pluginInstance.networkIoExecutor.allowsCoreThreadTimeOut())
        } finally {
            pluginInstance.fastLocalExecutor.shutdownNow()
            pluginInstance.networkIoExecutor.shutdownNow()
        }
    }

    @Test
    fun yachiyoMemoryPluginPreservesLegacyMethodsAndPrunesDeadRustProxies() {
        val pluginAnnotation = YachiyoMemoryPlugin::class.java.getAnnotation(CapacitorPlugin::class.java)
        assertNotNull(pluginAnnotation)
        assertEquals("YachiyoMemory", pluginAnnotation!!.name)

        val expectedMethods = listOf(
            "read",
            "write",
            "remove",
            "clear",
        )
        for (methodName in expectedMethods) {
            val method = YachiyoMemoryPlugin::class.java.getMethod(methodName, PluginCall::class.java)
            assertNotNull(
                "YachiyoMemoryPlugin.$methodName must carry @PluginMethod",
                method.getAnnotation(PluginMethod::class.java),
            )
        }
        val declaredNames = YachiyoMemoryPlugin::class.java.declaredMethods.map { it.name }.toSet()
        assertFalse(declaredNames.contains("memorySearch"))
        assertFalse(declaredNames.contains("memoryUpsert"))
        assertFalse(declaredNames.contains("memoryMigrateJson"))
    }

    @Test
    fun yachiyoApplicationDetectsOnlyMainProcessForRustWarmUp() {
        assertTrue(YachiyoApplication.isMainProcessName("io.github.yachiyoclaw", "io.github.yachiyoclaw"))
        assertFalse(YachiyoApplication.isMainProcessName("io.github.yachiyoclaw", "io.github.yachiyoclaw:local_model"))
        assertFalse(YachiyoApplication.isMainProcessName("io.github.yachiyoclaw", "io.github.yachiyoclaw:sandbox"))
        assertFalse(YachiyoApplication.isMainProcessName("io.github.yachiyoclaw", null))
        assertFalse(YachiyoApplication.isMainProcessName("", ""))
    }
}
