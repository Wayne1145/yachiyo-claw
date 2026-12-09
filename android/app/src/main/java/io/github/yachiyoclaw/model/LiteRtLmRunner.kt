package io.github.yachiyoclaw.model

import android.content.Context
import android.os.Build
import android.os.PerformanceHintManager
import android.os.Process
import android.os.SystemClock
import android.util.Base64
import com.google.ai.edge.litertlm.Backend
import com.google.ai.edge.litertlm.Capabilities
import com.google.ai.edge.litertlm.Content
import com.google.ai.edge.litertlm.Contents
import com.google.ai.edge.litertlm.Conversation
import com.google.ai.edge.litertlm.ConversationConfig
import com.google.ai.edge.litertlm.Engine
import com.google.ai.edge.litertlm.EngineConfig
import com.google.ai.edge.litertlm.ExperimentalApi
import com.google.ai.edge.litertlm.ExperimentalFlags
import com.google.ai.edge.litertlm.LogSeverity
import com.google.ai.edge.litertlm.Message
import com.google.ai.edge.litertlm.MessageCallback
import com.google.ai.edge.litertlm.OpenApiTool
import com.google.ai.edge.litertlm.Role
import com.google.ai.edge.litertlm.SamplerConfig
import com.google.ai.edge.litertlm.ToolCall
import com.google.ai.edge.litertlm.ToolProvider
import com.google.ai.edge.litertlm.benchmark as runBenchmark
import com.google.ai.edge.litertlm.tool
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONObject

/** Single-process LiteRT-LM owner. Native models never execute device tools directly. */
object LiteRtLmRunner {
  private const val MAX_TOOLS = 64
  private const val MAX_TOOL_DESCRIPTION_CHARS = 4_096
  private const val CACHE_ROOT_NAME = "litert-cache"
  private const val INFERENCE_AWAIT_TIMEOUT_MS = 20L * 60L * 1000L
  private const val POST_TRUNCATE_DRAIN_MS = 10_000L
  private const val MAX_RECENT_CANCELLED_IDS = 32
  private const val DISABLED_THINKING_BUDGET_TOKENS = 384
  private const val MAX_TOTAL_MEDIA_BYTES = 12 * 1024 * 1024
  private const val MAX_SINGLE_MEDIA_BASE64_CHARS = 16 * 1024 * 1024
  private const val MAX_RECENT_MULTIMODAL_USER_TURNS = 2
  private val cancelExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "litert-cancel").apply { isDaemon = true }
  }

  fun interface DeltaListener {
    fun onDelta(kind: String, chunk: String)
  }

  private data class LoadedEngine(
    val path: String,
    val maxNumTokens: Int,
    val engine: Engine,
    val backend: String,
    val requestedBackend: String,
    val cpuThreads: Int,
    val visionEnabled: Boolean,
    val audioEnabled: Boolean,
    val speculativeDecoding: Boolean,
    val fallbackReason: String?,
  )

  /**
   * Serializes asynchronous native `cancelProcess()` calls against `close()` on a single
   * Conversation handle so background cancel tasks can never trigger native UAF after close.
   */
  class ConversationLifecycleGuard(
    private val onCancel: Runnable,
    private val onClose: Runnable,
  ) {
    private val lock = Any()
    private var closed = false

    fun cancelProcessSafely() {
      synchronized(lock) {
        if (closed) return
        runCatching { onCancel.run() }
      }
    }

    fun closeSafely() {
      synchronized(lock) {
        if (closed) return
        closed = true
        runCatching { onClose.run() }
      }
    }
  }

  private data class GuardedConversation(
    val conversation: Conversation,
    val guard: ConversationLifecycleGuard,
  )

  private data class CachedConversation(
    val guarded: GuardedConversation,
    val sessionId: String,
    val systemInstruction: String,
    val toolsSignature: String,
    val enableThinking: Boolean,
    val turns: List<String>,
  )

  private class InertOpenApiTool(private val descriptor: String) : OpenApiTool {
    override fun getToolDescriptionJsonString(): String = descriptor

    override fun execute(paramsJsonString: String): String {
      throw IllegalStateException("native_tool_execution_disabled")
    }
  }

  /**
   * Windowed ADPF hint session attached lazily on the actual decode callback thread (API 31+),
   * reporting rolling 4-token decode durations throughout generation instead of a single post-turn hint.
   */
  private class DecodeAdpfHintSession(private val context: Context) {
    private val lock = Any()
    private val tracker = LiteRtSessionPolicy.AdpfDecodeWindowTracker()
    private val closed = AtomicBoolean(false)
    private val sessionRef = AtomicReference<Any?>(null)
    private var initAttempted = false

    fun onDecodeToken() {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || closed.get()) return
      val nowNs = System.nanoTime()
      synchronized(lock) {
        if (closed.get()) return
        if (!initAttempted) {
          initAttempted = true
          val created = runCatching {
            val manager = context.getSystemService(PerformanceHintManager::class.java)
            manager?.createHintSession(
              intArrayOf(Process.myTid()),
              LiteRtSessionPolicy.AdpfDecodeWindowTracker.WINDOW_TARGET_NS,
            )
          }.getOrNull()
          sessionRef.set(created)
        }
        val reportNs = tracker.onToken(nowNs)
        if (reportNs > 0L) {
          reportDurationLocked(reportNs)
        }
      }
    }

    fun finishAndClose() {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
      synchronized(lock) {
        if (!closed.compareAndSet(false, true)) return
        val current = sessionRef.getAndSet(null) ?: return
        val tailNs = tracker.finish(System.nanoTime())
        if (tailNs > 0L) {
          runCatching { (current as PerformanceHintManager.Session).reportActualWorkDuration(tailNs) }
        }
        runCatching { (current as PerformanceHintManager.Session).close() }
      }
    }

    private fun reportDurationLocked(actualDurationNs: Long) {
      val current = sessionRef.get() ?: return
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
      runCatching { (current as PerformanceHintManager.Session).reportActualWorkDuration(actualDurationNs) }
    }
  }

  private var loaded: LoadedEngine? = null
  private var cachedConversation: CachedConversation? = null
  private val runtimeFlagsConfigured = AtomicBoolean(false)
  private val activeConversation = AtomicReference<GuardedConversation?>(null)
  private val activeRequestId = AtomicReference<String>("")
  private val cancelled = AtomicBoolean(false)
  private val requestCancelLock = Any()
  private val recentCancelledRequestIds = ArrayDeque<String>()
  private val speculativeSupportCache = ConcurrentHashMap<String, Boolean>()

  private data class BenchmarkSample(
    val firstTokenMs: Double,
    val prefillTps: Double,
    val decodeTps: Double,
  )

  @OptIn(ExperimentalApi::class)
  private fun ensureRuntimeFlags() {
    if (!runtimeFlagsConfigured.compareAndSet(false, true)) return
    runCatching { Engine.setNativeMinLogSeverity(LogSeverity.ERROR) }
    runCatching { ExperimentalFlags.enableBenchmark = true }
    runCatching { ExperimentalFlags.filterChannelContentFromKvCache = true }
  }

  @OptIn(ExperimentalApi::class)
  private fun supportsSpeculativeDecoding(modelPath: String): Boolean {
    return speculativeSupportCache.computeIfAbsent(modelPath) { path ->
      runCatching { Capabilities(path).use { it.hasSpeculativeDecodingSupport() } }.getOrDefault(false)
    }
  }

  @JvmStatic
  @JvmOverloads
  @Synchronized
  fun load(
    context: Context,
    modelPath: String,
    requestedBackend: String,
    declaredNpuCompatible: Boolean,
    cpuThreads: Int,
    maxContextTokens: Int = 4096,
  ) {
    require(File(modelPath).isFile) { "local_model_file_missing" }
    ensureEngine(
      context = context,
      path = modelPath,
      engineMaxTokens = maxContextTokens.coerceIn(2048, 8192),
      requestedBackend = requestedBackend,
      declaredNpuCompatible = declaredNpuCompatible,
      cpuThreads = cpuThreads,
      needsVision = false,
      needsAudio = false,
    )
  }

  @JvmStatic
  @JvmOverloads
  @Synchronized
  @OptIn(ExperimentalApi::class)
  fun infer(
    context: Context,
    modelPath: String,
    messages: JSONArray,
    toolDefinitions: JSONObject,
    requestId: String,
    maxTokens: Int,
    requestedBackend: String,
    declaredNpuCompatible: Boolean,
    cpuThreads: Int,
    streamPath: String,
    maxContextTokens: Int = 4096,
    enableThinking: Boolean = false,
    sessionId: String = "",
    ephemeral: Boolean = false,
    deltaListener: DeltaListener? = null,
  ): JSONObject {
    if (beginRequest(requestId)) {
      finishRequest(requestId)
      throw IllegalStateException("local_inference_cancelled")
    }
    try {
      require(File(modelPath).isFile) { "local_model_file_missing" }

      var systemInstruction = ""
      val turns = mutableListOf<Message>()
      var needsVision = false
      var needsAudio = false

      // Bound total decoded media to <= 12 MiB and keep binary media only on the most recent
      // 2 user turns (allocating budget newest-first). Older/over-budget media degrades to text
      // placeholders so pure-text follow-ups restore KV reuse and never OOM from heap amplification.
      val rawMessages = ArrayList<JSONObject?>(messages.length())
      val rawRoles = ArrayList<String>(messages.length())
      for (index in 0 until messages.length()) {
        val message = messages.optJSONObject(index)
        rawMessages += message
        rawRoles += message?.optString("role").orEmpty()
      }
      val eligibleMediaIndices = computeRecentMediaEligibleMessageIndices(rawRoles, MAX_RECENT_MULTIMODAL_USER_TURNS)
      val resolvedContents = arrayOfNulls<Contents>(messages.length())
      val remainingMediaBudget = AtomicInteger(MAX_TOTAL_MEDIA_BYTES)
      for (index in messages.length() - 1 downTo 0) {
        val message = rawMessages[index] ?: continue
        val allowBinaryMedia = eligibleMediaIndices.contains(index)
        resolvedContents[index] = messageContents(message, allowBinaryMedia, remainingMediaBudget)
      }

      for (index in 0 until messages.length()) {
        val message = rawMessages[index] ?: continue
        val role = rawRoles[index]
        val contents = resolvedContents[index] ?: continue
        val msgToolCalls = if (role == "assistant" || role == "model") messageToolCalls(message) else emptyList()
        if (!LiteRtSessionPolicy.shouldRetainTurn(contents.contents.isNotEmpty(), msgToolCalls.isNotEmpty())) continue
        for (part in contents.contents) {
          if (part is Content.ImageBytes) needsVision = true
          if (part is Content.AudioBytes) needsAudio = true
        }
        when (role) {
          "system" -> {
            val text = contents.contents.filterIsInstance<Content.Text>().joinToString("\n") { it.text }
            systemInstruction = listOf(systemInstruction, text).filter { it.isNotBlank() }.joinToString("\n\n")
          }
          "assistant", "model" -> turns += Message.model(contents, msgToolCalls, emptyMap())
          "user" -> turns += Message.user(contents)
          "tool" -> turns += Message.tool(contents)
          else -> turns += Message.user(contents)
        }
      }

      if (cancelled.get()) throw IllegalStateException("local_inference_cancelled")
      // Respect the RAM-capped context ceiling computed by LocalModelMemoryPolicy so prewarmed
      // engines are reused across turns and lower-RAM devices never OOM from large maxTokens.
      val targetContextTokens = maxContextTokens.coerceIn(2048, 8192)
      val engine = ensureEngine(
        context = context,
        path = modelPath,
        engineMaxTokens = targetContextTokens,
        requestedBackend = requestedBackend,
        declaredNpuCompatible = declaredNpuCompatible,
        cpuThreads = cpuThreads,
        needsVision = needsVision,
        needsAudio = needsAudio,
      )
      if (cancelled.get()) throw IllegalStateException("local_inference_cancelled")

      // The last real turn can be a tool result. Sending a fabricated user "Continue" after it makes
      // small function-calling models repeat the same call instead of consuming the broker result.
      val prompt = if (turns.isEmpty()) Message.user("Continue.") else turns.removeAt(turns.lastIndex)
      systemInstruction = LocalToolProtocol.compactLiteRtSystemInstruction(systemInstruction)
      val toolsSignature = LiteRtSessionPolicy.toolsSignature(toolDefinitions)

      val historyKeys = if (!ephemeral && !needsVision && !needsAudio) {
        turns.mapNotNull(::turnCacheKey).takeIf { it.size == turns.size }
      } else null
      val promptKey = if (!ephemeral && !needsVision && !needsAudio) turnCacheKey(prompt) else null
      val reusable = !ephemeral && historyKeys != null && promptKey != null &&
        (prompt.role == Role.USER || prompt.role == Role.TOOL)

      val previous = cachedConversation
      val reused = reusable && previous != null && previous.guarded.conversation.isAlive &&
        LiteRtSessionPolicy.canReuseConversation(
          previous.sessionId,
          previous.systemInstruction,
          previous.toolsSignature,
          previous.enableThinking,
          previous.turns,
          sessionId,
          systemInstruction,
          toolsSignature,
          enableThinking,
          historyKeys,
        )
      // LiteRT-LM enforces at most one active session per Engine, so any non-reused cached
      // conversation must be closed before createConversation() (including for ephemeral calls).
      if (!reused) closeCachedConversation()

      val extraContext: Map<String, Any> = mapOf("enable_thinking" to enableThinking)
      val guardedConversation = if (reused) {
        checkNotNull(previous).guarded
      } else {
        val created = engine.createConversation(
          ConversationConfig(
            samplerConfig = SamplerConfig(topK = 40, topP = 0.95, temperature = 0.7),
            systemInstruction = if (systemInstruction.isBlank()) null else Contents.of(systemInstruction),
            initialMessages = turns,
            tools = nativeToolProviders(toolDefinitions),
            // Native tools only describe the call grammar. Execution must remain in the WebView Tool Broker.
            automaticToolCalling = false,
            extraContext = extraContext,
          )
        )
        GuardedConversation(
          conversation = created,
          guard = ConversationLifecycleGuard(
            onCancel = Runnable { created.cancelProcess() },
            onClose = Runnable { created.close() },
          ),
        )
      }
      val conversation = guardedConversation.conversation
      val conversationGuard = guardedConversation.guard

      val complete = CountDownLatch(1)
      val stateLock = Any()
      val text = StringBuilder()
      val reasoning = StringBuilder()
      val toolCalls = mutableListOf<ToolCall>()
      val effectiveTextMaxTokens = if (maxTokens > 0) maxTokens.coerceAtMost(targetContextTokens) else 0
      val effectiveThinkingMaxTokens = if (enableThinking) {
        if (effectiveTextMaxTokens > 0) {
          maxOf(effectiveTextMaxTokens, 2048).coerceAtMost(targetContextTokens)
        } else 0
      } else {
        DISABLED_THINKING_BUDGET_TOKENS.coerceAtMost(targetContextTokens)
      }
      val truncatedByMaxTokens = AtomicBoolean(false)
      val truncatedAtMs = AtomicLong(0L)
      val thinkingSplitter = ThinkingStreamSplitter(enableThinking)
      var splitterFinished = false
      var firstTokenMs: Long? = null
      var firstTextMs: Long? = null
      var lastTokenMs: Long? = null
      var streamedChunks = 0
      var textChunks = 0
      var thinkingChunks = 0
      var error: Throwable? = null
      cachedConversation = null
      activeConversation.set(guardedConversation)
      val fileWriter = if (deltaListener == null && streamPath.isNotBlank()) {
        runCatching { StreamChunkWriter(File(streamPath)) }.getOrNull()
      } else null
      val adpfSession = DecodeAdpfHintSession(context)
      try {
        if (cancelled.get()) throw IllegalStateException("local_inference_cancelled")
        // Measure TTFT from sendMessageAsync so cold OpenCL/engine init time never inflates firstTokenMs.
        val sendStartedAt = SystemClock.elapsedRealtime()
        val emitSplitterPiece = { now: Long, elapsed: Long, kind: String, piece: String ->
          if (ThinkingStreamSplitter.KIND_RESET == kind) {
            text.setLength(0)
            textChunks = 0
            firstTextMs = null
            if (deltaListener != null) {
              runCatching { deltaListener.onDelta(ThinkingStreamSplitter.KIND_RESET, "") }
            } else {
              runCatching { fileWriter?.reset() }
            }
          } else if (piece.isNotEmpty()) {
            if (StreamDeltaBatcher.KIND_REASONING == kind) {
              if (enableThinking) {
                thinkingChunks++
                reasoning.append(piece)
                if (deltaListener != null) {
                  runCatching { deltaListener.onDelta(StreamDeltaBatcher.KIND_REASONING, piece) }
                }
              }
            } else {
              if (firstTextMs == null) firstTextMs = elapsed
              textChunks++
              text.append(piece)
              if (deltaListener != null) {
                runCatching { deltaListener.onDelta(StreamDeltaBatcher.KIND_TEXT, piece) }
              } else {
                runCatching { fileWriter?.append(piece, now) }
              }
            }
          }
        }
        conversation.sendMessageAsync(
          prompt,
          object : MessageCallback {
            override fun onMessage(message: Message) {
              if (cancelled.get() || truncatedByMaxTokens.get()) return
              val now = SystemClock.elapsedRealtime()
              val elapsed = (now - sendStartedAt).coerceAtLeast(0L)
              adpfSession.onDecodeToken()

              var shouldCancelForBudget = false
              synchronized(stateLock) {
                if (cancelled.get() || truncatedByMaxTokens.get()) return
                if (firstTokenMs == null) firstTokenMs = elapsed
                lastTokenMs = elapsed
                streamedChunks++

                val thought = message.channels["thought"]
                if (!thought.isNullOrEmpty()) {
                  thinkingChunks++
                  if (enableThinking) {
                    reasoning.append(thought)
                    if (deltaListener != null) {
                      runCatching { deltaListener.onDelta(StreamDeltaBatcher.KIND_REASONING, thought) }
                    }
                  }
                }

                val chunk = message.contents.contents.filterIsInstance<Content.Text>().joinToString("") { it.text }
                if (chunk.isNotEmpty()) {
                  thinkingSplitter.push(chunk) { kind, piece ->
                    emitSplitterPiece(now, elapsed, kind, piece)
                  }
                }
                if (message.toolCalls.isNotEmpty() && toolCalls.size < 4) {
                  toolCalls += message.toolCalls.take(4 - toolCalls.size)
                }
                val suppressedThinkingBudgetUsed = maxOf(
                  thinkingSplitter.suppressedThinkingChunks(),
                  (thinkingSplitter.suppressedThinkingChars() + 3) / 4,
                )
                val totalThinkingUsed = thinkingChunks + suppressedThinkingBudgetUsed
                val hitTextBudget = effectiveTextMaxTokens > 0 && textChunks >= effectiveTextMaxTokens
                val hitThinkingBudget = effectiveThinkingMaxTokens > 0 && textChunks == 0 && totalThinkingUsed >= effectiveThinkingMaxTokens
                if ((hitTextBudget || hitThinkingBudget) && truncatedByMaxTokens.compareAndSet(false, true)) {
                  truncatedAtMs.set(now)
                  shouldCancelForBudget = true
                }
              }
              if (shouldCancelForBudget) {
                // Dispatch cancelProcess() off the JNI callback thread to avoid re-entrant native lock deadlocks.
                cancelExecutor.execute { conversationGuard.cancelProcessSafely() }
              }
            }

            override fun onDone() {
              val now = SystemClock.elapsedRealtime()
              val elapsed = (now - sendStartedAt).coerceAtLeast(0L)
              synchronized(stateLock) {
                if (!splitterFinished) {
                  splitterFinished = true
                  thinkingSplitter.finish { kind, piece -> emitSplitterPiece(now, elapsed, kind, piece) }
                }
              }
              adpfSession.finishAndClose()
              runCatching { fileWriter?.flushNow() }
              complete.countDown()
            }

            override fun onError(throwable: Throwable) {
              val now = SystemClock.elapsedRealtime()
              val elapsed = (now - sendStartedAt).coerceAtLeast(0L)
              synchronized(stateLock) {
                if (!splitterFinished) {
                  splitterFinished = true
                  thinkingSplitter.finish { kind, piece -> emitSplitterPiece(now, elapsed, kind, piece) }
                }
                error = throwable
              }
              adpfSession.finishAndClose()
              runCatching { fileWriter?.flushNow() }
              complete.countDown()
            }
          },
          extraContext,
        )
        val deadlineAt = SystemClock.elapsedRealtime() + INFERENCE_AWAIT_TIMEOUT_MS
        var finished = false
        while (!finished) {
          val now = SystemClock.elapsedRealtime()
          val sliceMs = computeAwaitSliceMs(now, deadlineAt, truncatedAtMs.get(), POST_TRUNCATE_DRAIN_MS)
          if (sliceMs <= 0L) break
          finished = complete.await(sliceMs, TimeUnit.MILLISECONDS)
          if (!finished && truncatedByMaxTokens.get() &&
            hasPostTruncateDrainElapsed(SystemClock.elapsedRealtime(), truncatedAtMs.get(), POST_TRUNCATE_DRAIN_MS)
          ) {
            // Native cancelProcess() finished truncating; break out only after the full drain window elapses.
            break
          }
        }
        if (!finished && !truncatedByMaxTokens.get()) {
          cancelExecutor.execute { conversationGuard.cancelProcessSafely() }
          complete.await(3_000L, TimeUnit.MILLISECONDS)
          throw IllegalStateException("local_inference_timeout")
        }

        val answer: String
        val reasoningText: String
        val toolCallsSnapshot: List<ToolCall>
        val errorSnapshot: Throwable?
        val firstTokenMsSnapshot: Long?
        val firstTextMsSnapshot: Long?
        val lastTokenMsSnapshot: Long?
        val streamedChunksSnapshot: Int
        synchronized(stateLock) {
          if (!finished && !splitterFinished) {
            val now = SystemClock.elapsedRealtime()
            val elapsed = (now - sendStartedAt).coerceAtLeast(0L)
            splitterFinished = true
            thinkingSplitter.finish { kind, piece -> emitSplitterPiece(now, elapsed, kind, piece) }
          }
          answer = text.toString()
          reasoningText = reasoning.toString()
          toolCallsSnapshot = toolCalls.toList()
          errorSnapshot = error
          firstTokenMsSnapshot = firstTokenMs
          firstTextMsSnapshot = firstTextMs
          lastTokenMsSnapshot = lastTokenMs
          streamedChunksSnapshot = streamedChunks
        }

        if (cancelled.get()) throw IllegalStateException("local_inference_cancelled")
        errorSnapshot?.let { err ->
          val ignoreTruncationCancel = truncatedByMaxTokens.get() &&
            (isCancellationThrowable(err) || answer.isNotEmpty() || toolCallsSnapshot.isNotEmpty())
          if (!ignoreTruncationCancel) throw err
        }

        val bench = runCatching { conversation.getBenchmarkInfo() }.getOrNull()
        val resolvedFirstTokenMs = bench?.timeToFirstTokenInSecond
          ?.takeIf { it.isFinite() && it > 0.0 }
          ?.times(1000.0)
          ?.toLong()
          ?: firstTokenMsSnapshot
          ?: 0L
        val resolvedFirstTextMs = firstTextMsSnapshot ?: resolvedFirstTokenMs
        val prefillTps = bench?.lastPrefillTokensPerSecond?.takeIf { it.isFinite() && it > 0.0 } ?: 0.0
        val inputTokens = bench?.lastPrefillTokenCount?.coerceAtLeast(0) ?: 0
        val outputTokens = bench?.lastDecodeTokenCount?.takeIf { it > 0 } ?: streamedChunksSnapshot
        val decodeTps = bench?.lastDecodeTokensPerSecond?.takeIf { it.isFinite() && it > 0.0 }
          ?: run {
            val decodeMs = ((lastTokenMsSnapshot ?: 0L) - resolvedFirstTokenMs).coerceAtLeast(0L)
            if (outputTokens > 1 && decodeMs > 0L) ((outputTokens - 1) * 1000.0) / decodeMs else 0.0
          }

        if (reusable && !truncatedByMaxTokens.get() && conversation.isAlive && (answer.isNotEmpty() || toolCallsSnapshot.isNotEmpty())) {
          val modelTurnKey = LiteRtSessionPolicy.normalizeTurnKey(
            Role.MODEL.value,
            answer,
            toolCallsSignature(toolCallsSnapshot),
          )
          cachedConversation = CachedConversation(
            guarded = guardedConversation,
            sessionId = sessionId,
            systemInstruction = systemInstruction,
            toolsSignature = toolsSignature,
            enableThinking = enableThinking,
            turns = checkNotNull(historyKeys) + checkNotNull(promptKey) + modelTurnKey,
          )
        }

        return JSONObject()
          .put("events", responseEvents(answer, reasoningText, toolCallsSnapshot, toolDefinitions, requestId))
          .put("firstTokenMs", resolvedFirstTokenMs)
          .put("firstTextMs", resolvedFirstTextMs)
          .put("prefillTokensPerSecond", prefillTps)
          .put("decodeTokensPerSecond", decodeTps)
          .put("inputTokens", inputTokens)
          .put("outputTokens", outputTokens)
          .put("reusedConversation", reused)
          .put("speculativeDecoding", loaded?.speculativeDecoding == true)
      } finally {
        adpfSession.finishAndClose()
        runCatching { fileWriter?.close() }
        activeConversation.compareAndSet(guardedConversation, null)
        if (cachedConversation?.guarded !== guardedConversation) {
          conversationGuard.closeSafely()
        }
      }
    } finally {
      finishRequest(requestId)
    }
  }

  /** Computes the next await slice, waiting the full post-truncate drain window before breaking out. */
  @JvmStatic
  fun computeAwaitSliceMs(
    nowMs: Long,
    deadlineAtMs: Long,
    truncatedAtMs: Long,
    postTruncateDrainMs: Long = POST_TRUNCATE_DRAIN_MS,
  ): Long {
    val remainingMs = deadlineAtMs - nowMs
    if (remainingMs <= 0L) return 0L
    if (truncatedAtMs > 0L) {
      val drainRemainingMs = (truncatedAtMs + postTruncateDrainMs) - nowMs
      if (drainRemainingMs <= 0L) return 0L
      return minOf(remainingMs, drainRemainingMs)
    }
    return minOf(remainingMs, 1_000L)
  }

  @JvmStatic
  fun hasPostTruncateDrainElapsed(
    nowMs: Long,
    truncatedAtMs: Long,
    postTruncateDrainMs: Long = POST_TRUNCATE_DRAIN_MS,
  ): Boolean = truncatedAtMs > 0L && (nowMs - truncatedAtMs) >= postTruncateDrainMs

  /** Records request start and returns true if this requestId was already pre-cancelled. */
  @JvmStatic
  fun beginRequest(requestId: String): Boolean {
    val normalized = requestId.trim()
    synchronized(requestCancelLock) {
      activeRequestId.set(normalized)
      val wasPreCancelled = normalized.isNotEmpty() && recentCancelledRequestIds.remove(normalized)
      cancelled.set(wasPreCancelled)
      return wasPreCancelled
    }
  }

  @JvmStatic
  fun finishRequest(requestId: String) {
    val normalized = requestId.trim()
    synchronized(requestCancelLock) {
      activeRequestId.compareAndSet(normalized, "")
    }
  }

  /** Cooperatively cancels an in-flight LiteRT-LM generation without tearing down the warm Engine. */
  @JvmStatic
  @JvmOverloads
  fun cancel(requestId: String = "") {
    val normalized = requestId.trim()
    val conversationToCancel: GuardedConversation?
    synchronized(requestCancelLock) {
      val currentRequest = activeRequestId.get()
      if (normalized.isNotEmpty() && normalized != currentRequest && !recentCancelledRequestIds.contains(normalized)) {
        if (recentCancelledRequestIds.size >= MAX_RECENT_CANCELLED_IDS) {
          recentCancelledRequestIds.removeFirst()
        }
        recentCancelledRequestIds.addLast(normalized)
      }
      val matchesActive = normalized.isEmpty() || currentRequest.isEmpty() || normalized == currentRequest
      if (!matchesActive) {
        return
      }
      cancelled.set(true)
      conversationToCancel = activeConversation.get()
    }
    if (conversationToCancel != null) {
      cancelExecutor.execute { conversationToCancel.guard.cancelProcessSafely() }
    }
  }

  private fun isCancellationThrowable(error: Throwable): Boolean {
    val message = error.message?.lowercase().orEmpty()
    return error is java.util.concurrent.CancellationException ||
      message.contains("cancel") ||
      message.contains("abort")
  }

  /** Releases only the idle cached conversation KV state under moderate memory pressure. */
  @JvmStatic
  @Synchronized
  fun trimIdleCache() {
    if (activeConversation.get() != null) return
    closeCachedConversation()
  }

  private fun turnCacheKey(message: Message): String? {
    if (message.role !in listOf(Role.USER, Role.MODEL, Role.TOOL)) return null
    val textParts = mutableListOf<String>()
    val toolParts = mutableListOf<String>()
    for (part in message.contents.contents) {
      when (part) {
        is Content.Text -> textParts += part.text
        is Content.ToolResponse -> toolParts += "${part.name}:${part.response}"
        else -> return null
      }
    }
    if (message.toolCalls.isNotEmpty()) {
      toolParts += toolCallsSignature(message.toolCalls)
    }
    val text = textParts.joinToString("\n")
    val toolsSig = toolParts.joinToString("|")
    if (text.isBlank() && toolsSig.isBlank()) return null
    return LiteRtSessionPolicy.normalizeTurnKey(message.role.value, text, toolsSig)
  }

  private fun toolCallsSignature(calls: List<ToolCall>): String {
    if (calls.isEmpty()) return ""
    return calls.joinToString(";") { call ->
      LiteRtSessionPolicy.canonicalToolCallSignature(call.name, call.arguments)
    }
  }

  private fun closeCachedConversation() {
    val previous = cachedConversation
    cachedConversation = null
    if (previous != null) previous.guarded.guard.closeSafely()
  }

  @JvmStatic
  @Synchronized
  fun unload() {
    closeCachedConversation()
    loaded?.let { runCatching { it.engine.close() } }
    loaded = null
  }

  @JvmStatic
  @Synchronized
  fun activeBackend(): String = loaded?.backend ?: ""

  @JvmStatic
  @Synchronized
  fun fallbackReason(): String? = loaded?.fallbackReason

  @JvmStatic
  @Synchronized
  fun speculativeDecodingActive(): Boolean = loaded?.speculativeDecoding == true

  @JvmStatic
  fun clearCacheForModel(context: Context, modelPath: String) {
    if (modelPath.isBlank()) return
    speculativeSupportCache.remove(modelPath)
    val cacheRoot = File(context.cacheDir, CACHE_ROOT_NAME)
    if (!cacheRoot.isDirectory) return
    val backends = listOf(
      AccelerationPolicy.BACKEND_CPU,
      AccelerationPolicy.BACKEND_GPU,
      AccelerationPolicy.BACKEND_NPU,
    )
    val children = cacheRoot.listFiles() ?: return
    for (backend in backends) {
      val legacyKey = LiteRtSessionPolicy.cacheDirKey(modelPath, backend)
      val prefix = LiteRtSessionPolicy.cacheDirPrefix(modelPath, backend)
      for (child in children) {
        if (child.name == legacyKey || child.name.startsWith(prefix)) {
          deleteRecursively(child)
        }
      }
    }
  }

  private fun deleteRecursively(target: File) {
    if (target.isDirectory) {
      target.listFiles()?.forEach(::deleteRecursively)
    }
    runCatching { target.delete() }
  }

  private fun clearDirectoryContents(directory: File) {
    if (!directory.isDirectory) return
    directory.listFiles()?.forEach(::deleteRecursively)
  }

  private fun hasDirectoryEntries(path: String?): Boolean {
    if (path.isNullOrBlank()) return false
    val dir = File(path)
    return dir.isDirectory && !(dir.listFiles().isNullOrEmpty())
  }

  @JvmStatic
  @Synchronized
  @OptIn(ExperimentalApi::class)
  fun benchmarkBackend(
    context: Context,
    modelPath: String,
    backendName: String,
    declaredNpuCompatible: Boolean,
    cpuThreads: Int,
    mode: String,
    phase: String,
  ): JSONObject {
    require(File(modelPath).isFile) { "local_model_file_missing" }
    ensureRuntimeFlags()
    // Free any resident engine before benchmarking so large models (e.g. 3.66 GB Gemma 4 E4B)
    // are never loaded twice in the same process.
    unload()
    val normalizedBackend = AccelerationPolicy.normalizeBackend(backendName)
    val backend = createBackend(context, modelPath, normalizedBackend, declaredNpuCompatible, cpuThreads)
    val cacheDir = cacheDirFor(context, modelPath, normalizedBackend)
    val supportsSpeculative = (normalizedBackend == AccelerationPolicy.BACKEND_GPU || normalizedBackend == AccelerationPolicy.BACKEND_NPU) &&
      supportsSpeculativeDecoding(modelPath)
    val deep = phase == "verify" || AccelerationPolicy.MODE_EXTREME == AccelerationPolicy.normalizeMode(mode)
    val measuredRuns = if (deep) 2 else 1

    // Benchmark on a single initialized Engine so MTP speculative decoding and exact CPU thread
    // counts match production inference and large models are not cold-reloaded 4x in a row.
    val initStarted = SystemClock.elapsedRealtime()
    val attempts = LiteRtSessionPolicy.engineInitAttempts(normalizedBackend, supportsSpeculative, false)
    val initialized = initializeEngineCandidate(
      path = modelPath,
      mainBackend = backend,
      attempts = attempts,
      cpuThreads = cpuThreads,
      bucketedTokens = 1024,
      cacheDir = cacheDir,
      needsVision = false,
      needsAudio = false,
    ) ?: throw IllegalStateException("${normalizedBackend}_initialization_failed")
    val engine = initialized.first
    val activeSpeculative = initialized.second.speculativeDecoding
    val initializationMs = (SystemClock.elapsedRealtime() - initStarted).coerceAtLeast(1L).toDouble()

    val samples = mutableListOf<BenchmarkSample>()
    val prompt = if (deep) {
      "Explain in two brief sentences how on-device GPU inference improves responsiveness, then list the integers 1 through 20 separated by spaces."
    } else {
      "List the integers 1 through 24 separated by spaces and stop."
    }
    val maxChunks = if (deep) 80 else 48
    try {
      for (iteration in 0..measuredRuns) {
        if (!AccelerationRuntimeSupport.canContinueBenchmark(context, mode)) {
          if (samples.isEmpty()) throw IllegalStateException("local_acceleration_thermal_pause")
          break
        }
        val sample = runWarmConversationBenchmark(engine, prompt, maxChunks)
        if (iteration > 0 && sample != null) samples += sample
      }
    } finally {
      runCatching { engine.close() }
    }

    fun median(values: List<Double>): Double = values.sorted()[values.size / 2]
    if (samples.isNotEmpty()) {
      return JSONObject()
        .put("backend", normalizedBackend)
        .put("speculativeDecoding", activeSpeculative)
        .put("initializationMs", initializationMs)
        .put("firstTokenMs", median(samples.map { it.firstTokenMs }))
        .put("prefillTokensPerSecond", median(samples.map { it.prefillTps }))
        .put("decodeTokensPerSecond", median(samples.map { it.decodeTps }))
    }

    // Fallback to synthetic LiteRT benchmark only if the model emitted immediate EOS on the prompt.
    if (!AccelerationRuntimeSupport.canContinueBenchmark(context, mode)) {
      throw IllegalStateException("local_acceleration_thermal_pause")
    }
    val prefillTokens = if (deep) 128 else 64
    val decodeTokens = if (deep) 32 else 12
    runCatching { ExperimentalFlags.enableSpeculativeDecoding = activeSpeculative }
    val synthetic = runBenchmark(modelPath, backend, prefillTokens, decodeTokens, cacheDir)
    return JSONObject()
      .put("backend", normalizedBackend)
      .put("speculativeDecoding", activeSpeculative)
      .put("initializationMs", synthetic.initTimeInSecond * 1000.0)
      .put("firstTokenMs", synthetic.timeToFirstTokenInSecond * 1000.0)
      .put("prefillTokensPerSecond", synthetic.lastPrefillTokensPerSecond)
      .put("decodeTokensPerSecond", synthetic.lastDecodeTokensPerSecond)
  }

  @OptIn(ExperimentalApi::class)
  private fun runWarmConversationBenchmark(
    engine: Engine,
    prompt: String,
    maxChunks: Int,
  ): BenchmarkSample? {
    val conversation = engine.createConversation(
      ConversationConfig(
        samplerConfig = SamplerConfig(topK = 1, topP = 1.0, temperature = 0.0),
        automaticToolCalling = false,
        extraContext = mapOf("enable_thinking" to false),
      )
    )
    val conversationGuard = ConversationLifecycleGuard(
      onCancel = Runnable { conversation.cancelProcess() },
      onClose = Runnable { conversation.close() },
    )
    val complete = CountDownLatch(1)
    val startedAt = SystemClock.elapsedRealtime()
    val firstTokenMs = AtomicLong(-1L)
    val lastTokenMs = AtomicLong(-1L)
    val chunks = AtomicInteger(0)
    val failed = AtomicBoolean(false)
    val cancelRequested = AtomicBoolean(false)
    try {
      conversation.sendMessageAsync(
        Message.user(prompt),
        object : MessageCallback {
          override fun onMessage(message: Message) {
            val now = SystemClock.elapsedRealtime()
            val elapsed = (now - startedAt).coerceAtLeast(0L)
            firstTokenMs.compareAndSet(-1L, elapsed)
            lastTokenMs.set(elapsed)
            val currentChunks = chunks.incrementAndGet()
            if (currentChunks >= maxChunks && cancelRequested.compareAndSet(false, true)) {
              cancelExecutor.execute { conversationGuard.cancelProcessSafely() }
            }
          }

          override fun onDone() {
            complete.countDown()
          }

          override fun onError(throwable: Throwable) {
            failed.set(chunks.get() < 4)
            complete.countDown()
          }
        },
        mapOf("enable_thinking" to false),
      )
      if (!complete.await(30L, TimeUnit.SECONDS)) {
        if (cancelRequested.compareAndSet(false, true)) {
          cancelExecutor.execute { conversationGuard.cancelProcessSafely() }
        }
        if (!complete.await(3L, TimeUnit.SECONDS)) return null
      }
      if (failed.get()) return null
      val bench = runCatching { conversation.getBenchmarkInfo() }.getOrNull()
      val decodeTokens = bench?.lastDecodeTokenCount ?: chunks.get()
      if (decodeTokens < 4) return null
      val observedFirstTokenMs = firstTokenMs.get().takeIf { it > 0L }
      val observedLastTokenMs = lastTokenMs.get().takeIf { it >= 0L }
      val ttftMs = bench?.timeToFirstTokenInSecond?.takeIf { it.isFinite() && it > 0.0 }?.times(1000.0)
        ?: observedFirstTokenMs?.toDouble()
        ?: return null
      val prefillTps = bench?.lastPrefillTokensPerSecond?.takeIf { it.isFinite() && it > 0.0 }
        ?: (16_000.0 / ttftMs.coerceAtLeast(1.0))
      val decodeTps = bench?.lastDecodeTokensPerSecond?.takeIf { it.isFinite() && it > 0.0 }
        ?: run {
          val decodeMs = ((observedLastTokenMs ?: 0L) - (observedFirstTokenMs ?: 0L)).coerceAtLeast(1L)
          if (decodeTokens > 1) ((decodeTokens - 1) * 1000.0) / decodeMs else 0.0
        }
      if (!decodeTps.isFinite() || decodeTps <= 0.0) return null
      return BenchmarkSample(ttftMs, prefillTps, decodeTps)
    } finally {
      conversationGuard.closeSafely()
    }
  }

  @OptIn(ExperimentalApi::class)
  private fun initializeEngineCandidate(
    path: String,
    mainBackend: Backend,
    attempts: List<LiteRtSessionPolicy.EngineInitAttempt>,
    cpuThreads: Int,
    bucketedTokens: Int,
    cacheDir: String?,
    needsVision: Boolean,
    needsAudio: Boolean,
  ): Pair<Engine, LiteRtSessionPolicy.EngineInitAttempt>? {
    var cachePurged = false
    for (attempt in attempts) {
      val visionBackend = if (needsVision) {
        if (attempt.visionOnGpu) Backend.GPU() else Backend.CPU(cpuThreads.coerceAtLeast(1))
      } else null
      val audioBackend = if (needsAudio) Backend.CPU(cpuThreads.coerceAtLeast(1)) else null
      runCatching { ExperimentalFlags.enableSpeculativeDecoding = attempt.speculativeDecoding }

      for (retry in 0..1) {
        val engine = try {
          Engine(
            EngineConfig(
              modelPath = path,
              backend = mainBackend,
              visionBackend = visionBackend,
              audioBackend = audioBackend,
              maxNumTokens = bucketedTokens,
              cacheDir = cacheDir,
            )
          )
        } catch (error: Throwable) {
          if (error is VirtualMachineError || error is ThreadDeath) throw error
          break
        }
        try {
          engine.initialize()
          return engine to attempt
        } catch (error: Throwable) {
          if (error is VirtualMachineError || error is ThreadDeath) throw error
          runCatching { engine.close() }
          // If a prior SIGKILL/OOM left a truncated OpenCL/weight cache, purge cacheDir once and retry.
          if (retry == 0 && !cachePurged && cacheDir != null && hasDirectoryEntries(cacheDir)) {
            clearDirectoryContents(File(cacheDir))
            cachePurged = true
            continue
          }
          break
        }
      }
    }
    return null
  }

  @OptIn(ExperimentalApi::class)
  private fun ensureEngine(
    context: Context,
    path: String,
    engineMaxTokens: Int,
    requestedBackend: String,
    declaredNpuCompatible: Boolean,
    cpuThreads: Int,
    needsVision: Boolean,
    needsAudio: Boolean,
  ): Engine {
    ensureRuntimeFlags()
    val normalizedRequested = AccelerationPolicy.normalizeBackend(requestedBackend)
    val bucketedTokens = when {
      engineMaxTokens <= 2048 -> 2048
      engineMaxTokens <= 4096 -> 4096
      else -> 8192
    }
    loaded?.takeIf {
      LiteRtSessionPolicy.canReuseEngine(
        it.path,
        it.maxNumTokens,
        it.requestedBackend,
        it.backend,
        it.cpuThreads,
        it.visionEnabled,
        it.audioEnabled,
        path,
        bucketedTokens,
        normalizedRequested,
        cpuThreads,
        needsVision,
        needsAudio,
      )
    }?.let { return it.engine }

    unload()
    val npuAvailable = AccelerationRuntimeSupport.npuLibraryDir(context, path, declaredNpuCompatible) != null
    val gpuAvailable = AccelerationRuntimeSupport.hasLiteRtGpuSupport(context)
    val supportsSpeculative = supportsSpeculativeDecoding(path)
    val candidates = AccelerationPolicy.liteRtFallbackChain(normalizedRequested, npuAvailable, gpuAvailable)
    val failures = mutableListOf<String>()
    if (!npuAvailable &&
      (normalizedRequested == AccelerationPolicy.BACKEND_NPU ||
        (normalizedRequested == AccelerationPolicy.BACKEND_AUTO && declaredNpuCompatible))
    ) {
      failures += AccelerationRuntimeSupport.npuUnavailableReason(context, path, declaredNpuCompatible)
        ?: "npu_dispatch_library_missing"
    }

    for (candidate in candidates) {
      val cacheDir = cacheDirFor(context, path, candidate)
      val mainBackend = try {
        createBackend(context, path, candidate, declaredNpuCompatible, cpuThreads)
      } catch (error: Throwable) {
        if (error is VirtualMachineError || error is ThreadDeath) throw error
        val reason = error.message
        failures += if (!reason.isNullOrBlank() && reason.matches(Regex("[A-Za-z0-9._-]{1,120}"))) {
          reason
        } else {
          "${candidate}_backend_unavailable"
        }
        continue
      }

      val attempts = LiteRtSessionPolicy.engineInitAttempts(candidate, supportsSpeculative, needsVision)
      val initialized = initializeEngineCandidate(
        path = path,
        mainBackend = mainBackend,
        attempts = attempts,
        cpuThreads = cpuThreads,
        bucketedTokens = bucketedTokens,
        cacheDir = cacheDir,
        needsVision = needsVision,
        needsAudio = needsAudio,
      )
      if (initialized != null) {
        val (engine, attempt) = initialized
        loaded = LoadedEngine(
          path = path,
          maxNumTokens = bucketedTokens,
          engine = engine,
          backend = candidate.uppercase(),
          requestedBackend = normalizedRequested,
          cpuThreads = cpuThreads,
          visionEnabled = needsVision,
          audioEnabled = needsAudio,
          speculativeDecoding = attempt.speculativeDecoding,
          fallbackReason = failures.takeIf { it.isNotEmpty() }?.joinToString(","),
        )
        return engine
      }
      failures += "${candidate}_initialization_failed"
    }
    throw IllegalStateException("local_acceleration_backends_unavailable")
  }

  private fun cacheDirFor(context: Context, modelPath: String, backendName: String): String? {
    return runCatching {
      val cacheRoot = File(context.cacheDir, CACHE_ROOT_NAME)
      val modelFile = File(modelPath)
      val key = LiteRtSessionPolicy.cacheDirKey(
        modelPath,
        backendName,
        modelFile.length(),
        modelFile.lastModified(),
        Build.FINGERPRINT ?: "",
      )
      val dir = File(cacheRoot, key)
      if (!dir.isDirectory) {
        val prefix = LiteRtSessionPolicy.cacheDirPrefix(modelPath, backendName)
        val legacyKey = LiteRtSessionPolicy.cacheDirKey(modelPath, backendName)
        cacheRoot.listFiles()?.forEach { sibling ->
          if (sibling.name != key && (sibling.name.startsWith(prefix) || sibling.name == legacyKey)) {
            deleteRecursively(sibling)
          }
        }
      }
      if (dir.isDirectory || dir.mkdirs()) dir.absolutePath else null
    }.getOrNull()
  }

  private fun createBackend(
    context: Context,
    modelPath: String,
    backendName: String,
    declaredNpuCompatible: Boolean,
    cpuThreads: Int,
  ): Backend = when (AccelerationPolicy.normalizeBackend(backendName)) {
    AccelerationPolicy.BACKEND_NPU -> Backend.NPU(
      AccelerationRuntimeSupport.npuLibraryDir(context, modelPath, declaredNpuCompatible)
        ?: throw IllegalStateException(
          AccelerationRuntimeSupport.npuUnavailableReason(context, modelPath, declaredNpuCompatible)
            ?: "local_npu_runtime_unavailable"
        )
    )
    AccelerationPolicy.BACKEND_GPU -> Backend.GPU()
    else -> Backend.CPU(cpuThreads.coerceAtLeast(1))
  }

  /**
   * Returns message indices eligible to retain raw binary media (within the most recent
   * [maxRecentUserTurns] user turns). Earlier turns degrade binary media to `[image]` / `[audio]`
   * placeholders so pure-text follow-ups restore KV reuse and avoid repeated vision encoding / OOM.
   */
  @JvmStatic
  @JvmOverloads
  fun computeRecentMediaEligibleMessageIndices(
    roles: List<String>,
    maxRecentUserTurns: Int = MAX_RECENT_MULTIMODAL_USER_TURNS,
  ): Set<Int> {
    if (roles.isEmpty() || maxRecentUserTurns <= 0) return emptySet()
    val eligible = LinkedHashSet<Int>()
    var userTurnsSeen = 0
    for (index in roles.lastIndex downTo 0) {
      val role = roles[index]
      if (role == "system") continue
      val isUserLike = role == "user" || (role != "assistant" && role != "model" && role != "tool")
      if (isUserLike) {
        userTurnsSeen++
        eligible += index
        if (userTurnsSeen >= maxRecentUserTurns) break
      } else {
        eligible += index
      }
    }
    return eligible
  }

  /** Estimates decoded Base64 byte size without allocating, enforcing the request-wide 12 MiB cap. */
  @JvmStatic
  fun fitsMediaBudget(base64Length: Int, remainingBudgetBytes: Int): Boolean {
    if (base64Length <= 0 || base64Length > MAX_SINGLE_MEDIA_BASE64_CHARS || remainingBudgetBytes <= 0) return false
    val estimatedBytes = (base64Length.toLong() * 3L) / 4L
    return estimatedBytes <= remainingBudgetBytes.toLong()
  }

  private fun messageContents(
    message: JSONObject,
    allowBinaryMedia: Boolean,
    remainingMediaBudget: AtomicInteger,
  ): Contents {
    val content = message.opt("content")
    if (content is String) return Contents.of(content)
    if (content !is JSONArray) return Contents.of(content?.toString().orEmpty())
    val parts = mutableListOf<Content>()
    for (index in 0 until content.length()) {
      val part = content.optJSONObject(index) ?: continue
      when (part.optString("type")) {
        "text" -> if (part.optString("text").isNotBlank()) parts += Content.Text(part.optString("text"))
        "image" -> {
          val data = part.optString("data")
          if (data.isBlank()) continue
          val decoded = if (allowBinaryMedia) decodeMediaWithinBudget(data, remainingMediaBudget) else null
          parts += if (decoded != null) Content.ImageBytes(decoded) else Content.Text("[image]")
        }
        "audio" -> {
          val data = part.optString("data")
          if (data.isBlank()) continue
          val decoded = if (allowBinaryMedia) decodeMediaWithinBudget(data, remainingMediaBudget) else null
          parts += if (decoded != null) Content.AudioBytes(decoded) else Content.Text("[audio]")
        }
        "tool-response" -> {
          val name = part.optString("name")
          if (name.matches(Regex("[A-Za-z0-9._:-]{1,120}"))) {
            parts += Content.ToolResponse(name, normalizeToolResponseValue(part.opt("response")) ?: "")
          }
        }
      }
    }
    return Contents.of(parts)
  }

  private fun messageToolCalls(message: JSONObject): List<ToolCall> {
    val content = message.optJSONArray("content") ?: return emptyList()
    val calls = mutableListOf<ToolCall>()
    for (index in 0 until content.length()) {
      val part = content.optJSONObject(index) ?: continue
      if (part.optString("type") != "tool-call") continue
      val name = part.optString("name")
      if (!name.matches(Regex("[A-Za-z0-9._:-]{1,120}"))) continue
      calls += ToolCall(name, jsonObjectToMap(part.optJSONObject("arguments") ?: JSONObject()))
    }
    return calls.take(4)
  }

  private fun nativeToolProviders(definitions: JSONObject): List<ToolProvider> {
    val providers = mutableListOf<ToolProvider>()
    val names = definitions.keys()
    while (names.hasNext() && providers.size < MAX_TOOLS) {
      val name = names.next()
      if (!name.matches(Regex("[A-Za-z0-9._:-]{1,120}"))) continue
      val definition = definitions.optJSONObject(name) ?: continue
      val description = definition.optString("description").take(MAX_TOOL_DESCRIPTION_CHARS)
      val parameters = definition.optJSONObject("inputSchema") ?: JSONObject().put("type", "object")
      val descriptor = JSONObject()
        .put("name", name)
        .put("description", description)
        .put("parameters", parameters)
        .toString()
      providers += tool(InertOpenApiTool(descriptor))
    }
    return providers
  }

  private fun responseEvents(
    text: String,
    reasoning: String,
    toolCalls: List<ToolCall>,
    allowedTools: JSONObject,
    requestId: String,
  ): JSONArray {
    val events = JSONArray()
    if (reasoning.isNotEmpty()) events.put(JSONObject().put("type", "reasoning").put("text", reasoning))
    if (text.isNotEmpty()) events.put(JSONObject().put("type", "text").put("text", text))
    val safeRequestId = requestId.takeIf { it.matches(Regex("[A-Za-z0-9._:-]{1,100}")) } ?: "local"
    toolCalls.forEachIndexed { index, call ->
      if (!allowedTools.has(call.name)) return@forEachIndexed
      events.put(
        JSONObject()
          .put("type", "tool-call")
          .put("name", call.name)
          .put("arguments", JSONObject(call.arguments))
          .put("callId", "$safeRequestId-tool-${index + 1}")
      )
    }
    return events
  }

  private fun normalizeToolResponseValue(value: Any?): Any? {
    if (value is JSONObject && value.length() == 2 && value.has("type") && value.has("value")) {
      when (value.optString("type")) {
        "json", "text" -> return jsonValue(value.opt("value"))
        "error-text" -> return linkedMapOf("error" to jsonValue(value.opt("value")))
      }
    }
    return jsonValue(value)
  }

  private fun jsonObjectToMap(value: JSONObject): Map<String, Any?> {
    val result = linkedMapOf<String, Any?>()
    val names = value.keys()
    while (names.hasNext()) {
      val name = names.next()
      result[name] = jsonValue(value.opt(name))
    }
    return result
  }

  private fun jsonValue(value: Any?): Any? = when (value) {
    null, JSONObject.NULL -> null
    is JSONObject -> jsonObjectToMap(value)
    is JSONArray -> (0 until value.length()).map { jsonValue(value.opt(it)) }
    else -> value
  }

  private fun decodeMediaWithinBudget(value: String, remainingMediaBudget: AtomicInteger): ByteArray? {
    val trimmed = value.trim()
    if (trimmed.isEmpty() || !fitsMediaBudget(trimmed.length, remainingMediaBudget.get())) return null
    val bytes = try {
      Base64.decode(trimmed, Base64.DEFAULT)
    } catch (_: IllegalArgumentException) {
      return null
    }
    if (bytes.isEmpty() || bytes.size > remainingMediaBudget.get()) return null
    remainingMediaBudget.addAndGet(-bytes.size)
    return bytes
  }
}
