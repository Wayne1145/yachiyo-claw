package io.github.yachiyoclaw.rustcore

import android.content.Context
import android.net.ConnectivityManager
import io.github.yachiyoclaw.security.SecureStorageService
import java.util.concurrent.ConcurrentHashMap

/**
 * Callback interface invoked directly from `crates/yachiyo-ffi/src/host_bridge.rs`.
 *
 * Every method name and JVM descriptor MUST stay aligned 1:1 with `JniHostBridge`:
 * - `keystoreEncrypt(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;`
 * - `keystoreDecrypt(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;`
 * - `systemProxyUrl()Ljava/lang/String;`
 * - `isNetworkMetered()Z`
 * - `executeDeviceTool(Ljava/lang/String;)Ljava/lang/String;`
 * - `requestToolApproval(Ljava/lang/String;)Ljava/lang/String;`
 * - `runLocalInference(Ljava/lang/String;)Ljava/lang/String;`
 * - `onStreamEvent(Ljava/lang/String;)V`
 */
interface RustHostBridge {
    fun keystoreEncrypt(keyAlias: String, plaintext: String): String
    fun keystoreDecrypt(keyAlias: String, ciphertext: String): String
    fun systemProxyUrl(): String?
    fun isNetworkMetered(): Boolean
    fun executeDeviceTool(requestJson: String): String?
    fun requestToolApproval(requestJson: String): String
    fun runLocalInference(requestJson: String): String?
    fun onStreamEvent(eventJson: String)
}

fun interface KeystoreCryptoDelegate {
    fun transform(encrypt: Boolean, keyAlias: String, payload: String): String
}

interface NetworkProxyDelegate {
    fun systemProxyUrl(): String?
    fun isNetworkMetered(): Boolean
}

fun interface DeviceToolDelegate {
    fun executeDeviceTool(requestJson: String): String?
}

fun interface ApprovalDelegate {
    fun requestToolApproval(requestJson: String): String
}

fun interface LocalInferenceDelegate {
    fun runLocalInference(requestJson: String): String?
}

fun interface StreamEventListener {
    fun onStreamEvent(eventJson: String)
}

/**
 * Resolves the active Android system HTTP proxy from [ConnectivityManager.getDefaultProxy]
 * and formats it into an explicit `http://host:port` URL safe for Rust `reqwest`.
 */
object AndroidSystemProxyResolver {
    private const val MIN_PORT = 1
    private const val MAX_PORT = 65535
    private const val MAX_HOST_LENGTH = 255

    @JvmStatic
    fun formatProxyUrl(host: String?, port: Int): String? {
        if (host == null || port !in MIN_PORT..MAX_PORT) return null
        val trimmed = host.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_HOST_LENGTH) return null
        if (trimmed.contains("://") || trimmed.contains('/') || trimmed.contains('@')) return null
        for (ch in trimmed) {
            if (ch.isWhitespace() || ch.code < 0x20 || ch.code == 0x7F) return null
        }
        val formattedHost = if (trimmed.contains(':') && !trimmed.startsWith('[')) {
            "[$trimmed]"
        } else {
            trimmed
        }
        return "http://$formattedHost:$port"
    }

    @JvmStatic
    fun resolveFromContext(context: Context): String? {
        return try {
            val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                ?: return null
            val proxyInfo = cm.defaultProxy ?: return null
            formatProxyUrl(proxyInfo.host, proxyInfo.port)
        } catch (_: SecurityException) {
            null
        } catch (_: RuntimeException) {
            null
        }
    }

    @JvmStatic
    fun isMetered(context: Context): Boolean {
        return try {
            val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                ?: return false
            cm.isActiveNetworkMetered
        } catch (_: SecurityException) {
            false
        } catch (_: RuntimeException) {
            false
        }
    }
}

/**
 * Default Android implementation of [RustHostBridge].
 *
 * Bridges AndroidKeyStore encryption ([SecureStorageService]), [ConnectivityManager] proxy lookup,
 * and optional foreground delegates (device tools, approvals, `:local_model` inference, stream events)
 * into the Rust Core without leaking Activity or WebView references.
 */
class AndroidRustCoreHostBridge(
    private val cryptoDelegate: KeystoreCryptoDelegate,
    private val networkDelegate: NetworkProxyDelegate,
) : RustHostBridge {

    private val scopedDeviceToolDelegates = ConcurrentHashMap<String, DeviceToolDelegate>()
    private val scopedStreamListeners = ConcurrentHashMap<String, StreamEventListener>()

    @Volatile
    var deviceToolDelegate: DeviceToolDelegate? = null

    @Volatile
    var approvalDelegate: ApprovalDelegate? = null

    @Volatile
    var localInferenceDelegate: LocalInferenceDelegate? = null

    @Volatile
    var streamEventListener: StreamEventListener? = null

    fun registerDeviceToolDelegate(executionId: String, delegate: DeviceToolDelegate) {
        val key = executionId.trim()
        if (key.isEmpty()) return
        scopedDeviceToolDelegates[key] = delegate
    }

    @JvmOverloads
    fun unregisterDeviceToolDelegate(executionId: String, expected: DeviceToolDelegate? = null) {
        val key = executionId.trim()
        if (key.isEmpty()) return
        if (expected != null) {
            scopedDeviceToolDelegates.remove(key, expected)
        } else {
            scopedDeviceToolDelegates.remove(key)
        }
    }

    fun registerStreamEventListener(streamId: String, listener: StreamEventListener) {
        val key = streamId.trim()
        if (key.isEmpty()) return
        scopedStreamListeners[key] = listener
    }

    @JvmOverloads
    fun unregisterStreamEventListener(streamId: String, expected: StreamEventListener? = null) {
        val key = streamId.trim()
        if (key.isEmpty()) return
        if (expected != null) {
            scopedStreamListeners.remove(key, expected)
        } else {
            scopedStreamListeners.remove(key)
        }
    }

    override fun keystoreEncrypt(keyAlias: String, plaintext: String): String {
        return cryptoDelegate.transform(true, normalizeKeyAlias(keyAlias), plaintext)
    }

    override fun keystoreDecrypt(keyAlias: String, ciphertext: String): String {
        return cryptoDelegate.transform(false, normalizeKeyAlias(keyAlias), ciphertext)
    }

    override fun systemProxyUrl(): String? {
        return try {
            networkDelegate.systemProxyUrl()?.trim()?.takeIf { it.isNotEmpty() }
        } catch (_: RuntimeException) {
            null
        }
    }

    override fun isNetworkMetered(): Boolean {
        return try {
            networkDelegate.isNetworkMetered()
        } catch (_: RuntimeException) {
            false
        }
    }

    override fun executeDeviceTool(requestJson: String): String? {
        val executionId = RustCoreJson.extractStringField(requestJson, "executionId")?.trim()
        if (!executionId.isNullOrEmpty()) {
            val scoped = scopedDeviceToolDelegates[executionId]
            if (scoped != null) {
                return scoped.executeDeviceTool(requestJson)
            }
        }
        return deviceToolDelegate?.executeDeviceTool(requestJson)
    }

    override fun requestToolApproval(requestJson: String): String {
        val decision = approvalDelegate?.requestToolApproval(requestJson)
        return if (decision.isNullOrBlank()) DEFAULT_DENY_DECISION_JSON else decision
    }

    override fun runLocalInference(requestJson: String): String? {
        return localInferenceDelegate?.runLocalInference(requestJson)
    }

    override fun onStreamEvent(eventJson: String) {
        val streamId = RustCoreJson.extractStringField(eventJson, "streamId")?.trim()
        if (!streamId.isNullOrEmpty()) {
            try {
                scopedStreamListeners[streamId]?.onStreamEvent(eventJson)
            } catch (_: RuntimeException) {
                // Scoped stream observers must never unwind into Rust Tokio worker threads.
            }
        }
        try {
            streamEventListener?.onStreamEvent(eventJson)
        } catch (_: RuntimeException) {
            // Stream observers must never unwind into Rust Tokio worker threads.
        }
    }

    companion object {
        private const val DEFAULT_KEY_ALIAS = "default"
        private const val KEY_AAD_PREFIX = "io.github.yachiyoclaw/rustcore/"
        private const val DEFAULT_DENY_DECISION_JSON = "\"deny\""

        internal fun normalizeKeyAlias(rawAlias: String?): String {
            if (rawAlias == null) return DEFAULT_KEY_ALIAS
            val cleaned = buildString(rawAlias.length) {
                for (ch in rawAlias.trim()) {
                    if (ch.isLetterOrDigit() || ch == '.' || ch == '_' || ch == '-' || ch == ':' || ch == '/') {
                        append(ch)
                    } else {
                        append('_')
                    }
                }
            }.take(128)
            return cleaned.ifEmpty { DEFAULT_KEY_ALIAS }
        }

        internal fun aadContextForAlias(keyAlias: String): String {
            return KEY_AAD_PREFIX + normalizeKeyAlias(keyAlias)
        }

        @JvmStatic
        fun create(context: Context): AndroidRustCoreHostBridge {
            val appContext = context.applicationContext
            val secureStorage = SecureStorageService()
            val crypto = KeystoreCryptoDelegate { encrypt, keyAlias, payload ->
                val aad = aadContextForAlias(keyAlias)
                if (encrypt) {
                    secureStorage.encrypt(payload, aad)
                } else {
                    secureStorage.decrypt(payload, aad)
                }
            }
            val network = object : NetworkProxyDelegate {
                override fun systemProxyUrl(): String? = AndroidSystemProxyResolver.resolveFromContext(appContext)
                override fun isNetworkMetered(): Boolean = AndroidSystemProxyResolver.isMetered(appContext)
            }
            return AndroidRustCoreHostBridge(crypto, network)
        }
    }
}
