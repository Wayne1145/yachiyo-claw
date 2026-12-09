import { type PluginListenerHandle, registerPlugin } from '@capacitor/core'
import type { ToolSet } from 'ai'
import type { DeviceCompatibilityProfile, DownloadJob, ModelRuntime } from '@shared/models/model-catalog'
import type { LocalRuntimeCapabilities } from '@shared/models/local-capabilities'
import type { LocalInferenceAdapter, LocalInferenceMetrics } from '@shared/types/adapters'
import { createFeatureGatedPlugin } from './feature-gated-plugin'
import {
  isRustCoreAvailable,
  type RustLocalParsedEvent,
  yachiyoRustCoreNative,
} from './yachiyo_rust_core'

export interface NativeModelManagerCapabilities {
  schemaVersion: 1
  runtimes: Array<ModelRuntime | string>
  maxConcurrentFiles: number
  maxConcurrentSegments: number
  appPrivateStorage: boolean
  workManager: boolean
  localInference: boolean
}

export interface NativeModelProgressEvent {
  jobId: string
  modelId: string
  status: DownloadJob['status'] | 'unknown'
  bytesDownloaded: number
  bytesTotal: number
  errorCode?: string
}

export interface NativeModelLoadProgressEvent {
  modelId: string
  stage: 'starting' | 'loading' | 'generating' | 'embedding' | 'ready' | 'idle' | string
  percent: number
  indeterminate?: boolean
}

/** Token-level delta tailed from the isolated inference process's stream file. */
export interface NativeModelInferDeltaEvent {
  modelId: string
  requestId: string
  delta: string
  kind?: 'text' | 'reasoning' | 'reset'
}

export type NativeAccelerationMode = 'auto' | 'extreme'
export type NativeAccelerationBackend = 'auto' | 'cpu' | 'gpu' | 'npu'

export interface NativeAccelerationSettings {
  mode: NativeAccelerationMode
  requestedBackend: NativeAccelerationBackend
}

export interface NativeAccelerationBenchmark {
  backend?: NativeAccelerationBackend
  activeBackend?: string
  modelPath?: string
  initializationMs?: number
  firstTokenMs?: number
  firstTextMs?: number
  prefillTokensPerSecond?: number
  decodeTokensPerSecond?: number
  inputTokens?: number
  outputTokens?: number
  reusedConversation?: boolean
  speculativeDecoding?: boolean
  ipcTransport?: 'binder' | 'file'
  residentBytes?: number
  gpuMemoryBytes?: number
  gpuLayers?: number
  offloadedLayers?: number
  cpuThreads?: number
  gpuDevice?: string
  thermalStatus?: number
  score?: number
  failureReason?: string
}

export interface NativeAccelerationProfile {
  schemaVersion: 1
  calibrationVersion?: string
  cacheKey: string
  mode: NativeAccelerationMode
  selectedBackend: Exclude<NativeAccelerationBackend, 'auto'>
  selectedModelPath: string
  modelVariant?: string
  declaredNpuCompatible?: boolean
  thermalStatus?: number
  profileKind?: 'safe-baseline' | 'verified-optimized' | 'deep-optimized'
  benchmarkElapsedMs?: number
  optimizedAt: number
  selected: NativeAccelerationBenchmark
  benchmarks: NativeAccelerationBenchmark[]
  screeningBenchmarks?: NativeAccelerationBenchmark[]
}

export interface NativeAccelerationRuntime extends NativeAccelerationBenchmark {
  requestedBackend?: NativeAccelerationBackend
  mode?: NativeAccelerationMode
  modelVariant?: string
  fallbackReason?: string
}

export interface LocalInferenceLiveMetrics extends LocalInferenceMetrics {
  modelId: string
  measuredAt: number
}

interface NativeModelManagerPlugin {
  list(): Promise<{ schemaVersion: 1; jobs: DownloadJob[] }>
  enqueue(options: { job: DownloadJob }): Promise<{ accepted: boolean; jobId: string }>
  pause(options: { jobId: string }): Promise<{ accepted: boolean; jobId: string }>
  resume(options: { jobId: string }): Promise<{ accepted: boolean; jobId: string }>
  cancel(options: { jobId: string }): Promise<{ accepted: boolean; jobId: string }>
  reconcile(): Promise<{ schemaVersion: 1; recovered: number }>
  capabilities(): Promise<NativeModelManagerCapabilities>
  deviceProfile(): Promise<DeviceCompatibilityProfile>
  healthCheck(options: {
    modelId: string
  }): Promise<{ status: 'supported' | 'warning' | 'unsupported' | 'unknown'; reason?: string; runtime?: string }>
  modelCapabilities(options: { modelId: string }): Promise<LocalRuntimeCapabilities>
  infer(options: {
    modelId: string
    requestId: string
    messages: unknown[]
    tools?: unknown
    maxTokens?: number
    maxContextTokens?: number
    sessionId?: string
    enableThinking?: boolean
    ephemeral?: boolean
  }): Promise<{
    events: Array<
      | { type: 'text'; text: string }
      | { type: 'reasoning'; text: string }
      | { type: 'tool-call'; name: string; arguments: unknown; callId: string }
      | { type: 'status'; status: string }
    >
    acceleration?: NativeAccelerationRuntime
    metrics?: LocalInferenceMetrics
  }>
  loadModel(options: { modelId: string; maxContextTokens?: number }): Promise<NativeModelRuntimeState>
  runtimeState(options: { modelId: string }): Promise<NativeModelRuntimeState>
  accelerationSettings(options: { modelId: string }): Promise<NativeAccelerationSettings>
  setAccelerationSettings(options: {
    modelId: string
    mode: NativeAccelerationMode
    requestedBackend: NativeAccelerationBackend
  }): Promise<NativeAccelerationSettings>
  optimizeModel(options: { modelId: string }): Promise<NativeAccelerationProfile>
  cancelInference(options: { requestId: string }): Promise<{ cancelled: boolean }>
  embed(options: { modelId: string; texts: string[] }): Promise<{ modelId: string; embeddings: number[][] }>
  unload(options?: { modelId?: string }): Promise<void>
  deleteModel(options: { modelId: string }): Promise<void>
  addListener(eventName: 'progress', listener: (event: NativeModelProgressEvent) => void): Promise<PluginListenerHandle>
  addListener(
    eventName: 'loadProgress',
    listener: (event: NativeModelLoadProgressEvent) => void,
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'inferDelta',
    listener: (event: NativeModelInferDeltaEvent) => void,
  ): Promise<PluginListenerHandle>
}

export interface NativeModelRuntimeState {
  modelId: string
  loaded: boolean
  runtime?: string
  eager?: boolean
  modelBytes?: number
  residentBytes?: number
  loadDurationMs?: number
  acceleration?: NativeAccelerationRuntime
}

export const yachiyoModelManagerNative = createFeatureGatedPlugin(
  'local-models',
  registerPlugin<NativeModelManagerPlugin>('YachiyoModelManager'),
)

export function createNativeModelDownloadSink() {
  return {
    enqueue: (job: DownloadJob) => yachiyoModelManagerNative.enqueue({ job }).then(() => undefined),
    pause: (job: DownloadJob) => yachiyoModelManagerNative.pause({ jobId: job.id }).then(() => undefined),
    resume: (job: DownloadJob) => yachiyoModelManagerNative.resume({ jobId: job.id }).then(() => undefined),
    cancel: (job: DownloadJob) => yachiyoModelManagerNative.cancel({ jobId: job.id }).then(() => undefined),
  }
}

/** Markup openers that must never leak into the live stream as partial text when tools are enabled. */
const TOOL_MARKUP_OPENERS = ['<tool_call>', '<start_function_call>', '<|call>'] as const
const MAX_TOOL_MARKUP_OPENER_LENGTH = Math.max(...TOOL_MARKUP_OPENERS.map((opener) => opener.length))
/** Conservative default token cap for ephemeral utility calls so native runtimes preserve main KV cache. */
const DEFAULT_EPHEMERAL_MAX_TOKENS = 384

/** 1:1 UTF-16 index-preserving ASCII lowercasing so opener offsets map identically to raw text. */
function toAsciiLower(value: string): string {
  let out = ''
  let changed = false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 65 && code <= 90) {
      if (!changed) {
        out = value.slice(0, i)
        changed = true
      }
      out += String.fromCharCode(code + 32)
    } else if (changed) {
      out += value[i]
    }
  }
  return changed ? out : value
}

function findFirstToolOpenerIndex(text: string, scanFrom: number): number {
  const startOffset = Math.max(0, scanFrom)
  const sliceLower = toAsciiLower(text.slice(startOffset))
  let found = -1
  for (const opener of TOOL_MARKUP_OPENERS) {
    const idx = sliceLower.indexOf(opener)
    if (idx >= 0) {
      const absolute = startOffset + idx
      found = found < 0 ? absolute : Math.min(found, absolute)
    }
  }
  return found
}

/**
 * Length of the prefix of `text` that is safe to show immediately: everything
 * before the first complete markup opener (case-insensitive), and before any
 * trailing substring that could still grow into one. `scanFrom` keeps streaming checks O(1) amortized.
 */
function streamSafeLength(text: string, scanFrom = 0): number {
  const startOffset = Math.max(0, scanFrom)
  const sliceLower = toAsciiLower(text.slice(startOffset))
  let safe = text.length
  for (const opener of TOOL_MARKUP_OPENERS) {
    const complete = sliceLower.indexOf(opener)
    if (complete >= 0) safe = Math.min(safe, startOffset + complete)
    // Only a suffix that is a strict prefix of an opener can still grow into
    // markup; hold back from its first possible start character.
    const earliestLocal = Math.max(0, sliceLower.length - opener.length + 1)
    for (let localStart = earliestLocal; localStart < sliceLower.length; localStart++) {
      if (sliceLower[localStart] === '<' && opener.startsWith(sliceLower.slice(localStart))) {
        safe = Math.min(safe, startOffset + localStart)
        break
      }
    }
  }
  return safe
}

// Default to 0ms adapter-side sleep so local Binder delta bursts flow straight into the single
// presentation-layer rAF coalescer (`StreamingPersistenceController`) without double-rAF stacking.
// Callers may still opt into explicit pacing via `NativeLocalInferenceAdapterOptions.flushIntervalMs`.
const DEFAULT_STREAM_FLUSH_INTERVAL_MS = 0
const STREAM_IMMEDIATE_FLUSH_CHARS = 64

const lastInferenceMetricsByModel = new Map<string, LocalInferenceLiveMetrics>()
const inFlightPrewarms = new Map<string, Promise<NativeModelRuntimeState | undefined>>()

export function getLastLocalInferenceMetrics(modelId: string): LocalInferenceLiveMetrics | undefined {
  return lastInferenceMetricsByModel.get(modelId)
}

export function clearLastLocalInferenceMetrics(modelId?: string): void {
  if (modelId) lastInferenceMetricsByModel.delete(modelId)
  else lastInferenceMetricsByModel.clear()
}

function nowMs(): number {
  return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now()
}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function buildLiveMetrics(params: {
  modelId: string
  acceleration?: NativeAccelerationRuntime
  metrics?: LocalInferenceMetrics
  rustLocalIpc?: boolean
  startedAt: number
  firstDeltaAt?: number
  firstTextAt?: number
  finishedAt: number
}): LocalInferenceLiveMetrics | undefined {
  const source = params.metrics || params.acceleration
  const observedFirstTokenMs =
    params.firstDeltaAt !== undefined ? Math.max(0, params.firstDeltaAt - params.startedAt) : undefined
  const observedFirstTextMs =
    params.firstTextAt !== undefined ? Math.max(0, params.firstTextAt - params.startedAt) : undefined
  const firstTokenMs = positiveFinite(source?.firstTokenMs) ?? observedFirstTokenMs
  const firstTextMs = positiveFinite(source?.firstTextMs) ?? observedFirstTextMs ?? firstTokenMs
  const outputTokens = positiveFinite(source?.outputTokens)
  const inputTokens = positiveFinite(source?.inputTokens)
  const prefillTokensPerSecond = positiveFinite(source?.prefillTokensPerSecond)
  let decodeTokensPerSecond = positiveFinite(source?.decodeTokensPerSecond)
  // Pure decode speed excludes TTFT; only fall back when native did not supply a direct measurement.
  if (decodeTokensPerSecond === undefined && outputTokens !== undefined && outputTokens > 1 && params.firstDeltaAt !== undefined) {
    const decodeSeconds = (params.finishedAt - params.firstDeltaAt) / 1000
    if (decodeSeconds > 0.005) {
      decodeTokensPerSecond = (outputTokens - 1) / decodeSeconds
    }
  }
  const activeBackend = source?.activeBackend || params.acceleration?.activeBackend || undefined
  const fallbackReason = source?.fallbackReason || params.acceleration?.fallbackReason || undefined
  const reusedConversation =
    typeof source?.reusedConversation === 'boolean'
      ? source.reusedConversation
      : typeof params.acceleration?.reusedConversation === 'boolean'
        ? params.acceleration.reusedConversation
        : undefined
  const speculativeDecoding =
    typeof source?.speculativeDecoding === 'boolean'
      ? source.speculativeDecoding
      : typeof params.acceleration?.speculativeDecoding === 'boolean'
        ? params.acceleration.speculativeDecoding
        : undefined
  const rawIpcTransport = source?.ipcTransport || params.acceleration?.ipcTransport
  const ipcTransport = rawIpcTransport === 'binder' || rawIpcTransport === 'file' ? rawIpcTransport : undefined
  const rustLocalIpc =
    typeof params.metrics?.rustLocalIpc === 'boolean'
      ? params.metrics.rustLocalIpc
      : params.rustLocalIpc === true
        ? true
        : undefined
  if (
    firstTokenMs === undefined &&
    firstTextMs === undefined &&
    decodeTokensPerSecond === undefined &&
    prefillTokensPerSecond === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    activeBackend === undefined &&
    fallbackReason === undefined &&
    reusedConversation === undefined &&
    speculativeDecoding === undefined &&
    ipcTransport === undefined &&
    rustLocalIpc === undefined
  ) {
    return undefined
  }
  return {
    modelId: params.modelId,
    measuredAt: Date.now(),
    ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
    ...(firstTextMs !== undefined ? { firstTextMs } : {}),
    ...(prefillTokensPerSecond !== undefined ? { prefillTokensPerSecond } : {}),
    ...(decodeTokensPerSecond !== undefined ? { decodeTokensPerSecond } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(activeBackend ? { activeBackend } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
    ...(reusedConversation !== undefined ? { reusedConversation } : {}),
    ...(speculativeDecoding !== undefined ? { speculativeDecoding } : {}),
    ...(ipcTransport ? { ipcTransport } : {}),
    ...(rustLocalIpc !== undefined ? { rustLocalIpc } : {}),
  }
}

function waitForPacingDelay(delayMs: number, onCancel?: (cancel: () => void) => void): Promise<void> {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timerId)
      resolve()
    }
    // Pure timer pacing (no nested requestAnimationFrame) avoids double-rAF latency stacking
    // with downstream StreamingPersistenceController frame coalescing.
    const timerId = setTimeout(finish, delayMs)
    onCancel?.(finish)
  })
}

export interface NativeLocalInferenceAdapterOptions {
  /** Frame-pacing coalesce window after the first visible token (ms). First token always flushes immediately. */
  flushIntervalMs?: number
}

export class NativeLocalInferenceAdapter implements LocalInferenceAdapter {
  private readonly flushIntervalMs: number

  constructor(options: NativeLocalInferenceAdapterOptions = {}) {
    this.flushIntervalMs = Math.max(0, options.flushIntervalMs ?? DEFAULT_STREAM_FLUSH_INTERVAL_MS)
  }

  async isAvailable(modelId: string): Promise<boolean> {
    return (await this.checkAvailability(modelId)).available
  }

  async checkAvailability(modelId: string): Promise<{ available: boolean; reason?: string; runtime?: string }> {
    const result = await yachiyoModelManagerNative.healthCheck({ modelId })
    return {
      available: result.status === 'supported' || result.status === 'warning',
      ...(result.reason ? { reason: result.reason } : {}),
      ...('runtime' in result && typeof result.runtime === 'string' ? { runtime: result.runtime } : {}),
    }
  }

  async prewarm(modelId: string, options?: { maxContextTokens?: number }): Promise<void> {
    await prewarmNativeModel(modelId, options)
  }

  async *stream(
    modelId: string,
    input: {
      messages: unknown[]
      tools?: unknown
      maxTokens?: number
      maxContextTokens?: number
      sessionId?: string
      enableThinking?: boolean
      ephemeral?: boolean
      signal?: AbortSignal
    },
  ): AsyncGenerator<
    | { type: 'text'; text: string }
    | { type: 'reasoning'; text: string }
    | { type: 'tool-call'; name: string; arguments: unknown; callId: string }
    | { type: 'status'; status: string }
    | { type: 'reset' }
    | ({ type: 'metrics' } & LocalInferenceMetrics)
  > {
    if (input.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    const requestId = `local-${globalThis.crypto?.randomUUID?.() || Date.now().toString(36)}`
    let wakeWaiter: (() => void) | null = null
    let cancelPacing: (() => void) | null = null
    const stopPacing = () => {
      const stop = cancelPacing
      cancelPacing = null
      stop?.()
    }
    const wake = () => {
      const notify = wakeWaiter
      wakeWaiter = null
      notify?.()
    }
    const cancel = () => {
      void yachiyoModelManagerNative.cancelInference({ requestId }).catch(() => undefined)
      stopPacing()
      wake()
    }
    input.signal?.addEventListener('abort', cancel, { once: true })

    type InferResult = Awaited<ReturnType<typeof yachiyoModelManagerNative.infer>>
    type QueuedDelta = { kind: 'text' | 'reasoning' | 'reset'; delta: string }
    const deltas: QueuedDelta[] = []
    let settled = false
    let failure: unknown
    let finalResult: InferResult | undefined
    let listener: Awaited<ReturnType<typeof yachiyoModelManagerNative.addListener>> | undefined
    const startedAt = nowMs()
    let firstDeltaAt: number | undefined
    let firstTextAt: number | undefined

    try {
      listener = await yachiyoModelManagerNative.addListener('inferDelta', (event) => {
        if (event.requestId !== requestId) return
        if (event.kind === 'reset') {
          deltas.length = 0
          firstDeltaAt = undefined
          firstTextAt = undefined
          deltas.push({ kind: 'reset', delta: '' })
          wake()
          return
        }
        if (typeof event.delta !== 'string' || !event.delta) return
        const kind = event.kind === 'reasoning' ? 'reasoning' : 'text'
        const timestamp = nowMs()
        if (firstDeltaAt === undefined) firstDeltaAt = timestamp
        if (kind === 'text' && firstTextAt === undefined) firstTextAt = timestamp
        deltas.push({ kind, delta: event.delta })
        wake()
      })
    } catch {
      // The final native result remains authoritative when delta events are unavailable.
    }

    const serializedTools = await serializeLocalTools(input.tools)
    const hasTools = Object.keys(serializedTools).length > 0
    if (input.signal?.aborted) {
      await listener?.remove().catch(() => undefined)
      input.signal?.removeEventListener('abort', cancel)
      throw new DOMException('Aborted', 'AbortError')
    }

    const inferPayload: Parameters<NativeModelManagerPlugin['infer']>[0] = {
      modelId,
      requestId,
      messages: serializeLocalModelMessages(input.messages),
      tools: serializedTools,
      maxTokens: input.maxTokens ?? (input.ephemeral ? DEFAULT_EPHEMERAL_MAX_TOKENS : undefined),
      ...(input.maxContextTokens !== undefined ? { maxContextTokens: input.maxContextTokens } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.enableThinking !== undefined ? { enableThinking: input.enableThinking } : {}),
      ...(input.ephemeral ? { ephemeral: true } : {}),
    }

    const inferPromise = yachiyoModelManagerNative
      .infer(inferPayload)
      .then((result) => {
        finalResult = result
        settled = true
        stopPacing()
        wake()
      })
      .catch((reason) => {
        failure = reason
        settled = true
        stopPacing()
        wake()
      })

    let pendingText = ''
    let streamedTextLength = 0
    let markupDetectedAt = -1
    let pendingReasoning = ''
    let streamedReasoningLength = 0
    let emittedAnyChunk = false
    let lastFlushAt = 0

    const flushReasoning = (): { type: 'reasoning'; text: string } | undefined => {
      if (pendingReasoning.length <= streamedReasoningLength) return undefined
      const chunk = pendingReasoning.slice(streamedReasoningLength)
      streamedReasoningLength = pendingReasoning.length
      emittedAnyChunk = true
      lastFlushAt = nowMs()
      return { type: 'reasoning', text: chunk }
    }

    const flushSafeText = (): { type: 'text'; text: string } | undefined => {
      if (pendingText.length <= streamedTextLength || markupDetectedAt >= 0) return undefined
      const scanFrom = Math.max(0, streamedTextLength - MAX_TOOL_MARKUP_OPENER_LENGTH + 1)
      const safe = hasTools ? streamSafeLength(pendingText, scanFrom) : pendingText.length
      if (hasTools && safe < pendingText.length) {
        // Lock out further live text once a complete tool opener has appeared (case-insensitive).
        const openerIdx = findFirstToolOpenerIndex(pendingText, scanFrom)
        if (openerIdx >= 0) {
          markupDetectedAt = openerIdx
        }
      }
      if (safe <= streamedTextLength) return undefined
      const chunk = pendingText.slice(streamedTextLength, safe)
      streamedTextLength = safe
      emittedAnyChunk = true
      lastFlushAt = nowMs()
      return { type: 'text', text: chunk }
    }

    try {
      // Event-driven streaming: 0ms wakeup on first token, completion, or abort;
      // subsequent rapid bursts coalesce smoothly across one animation frame.
      while (!settled || deltas.length > 0) {
        if (input.signal?.aborted) {
          void inferPromise.catch(() => undefined)
          throw new DOMException('Aborted', 'AbortError')
        }
        if (failure) throw failure
        if (deltas.length === 0) {
          await new Promise<void>((resolve) => {
            if (settled || deltas.length > 0 || input.signal?.aborted) {
              resolve()
              return
            }
            wakeWaiter = resolve
          })
          continue
        }

        const batch = deltas.splice(0, deltas.length)
        let sawKindBoundary = false
        let sawReset = false
        let previousKind: 'text' | 'reasoning' | undefined
        for (const item of batch) {
          if (item.kind === 'reset') {
            pendingText = ''
            streamedTextLength = 0
            markupDetectedAt = -1
            pendingReasoning = ''
            streamedReasoningLength = 0
            previousKind = undefined
            sawKindBoundary = true
            sawReset = true
            continue
          }
          if (previousKind && previousKind !== item.kind) sawKindBoundary = true
          previousKind = item.kind
          if (item.kind === 'reasoning') pendingReasoning += item.delta
          else pendingText += item.delta
        }
        if (sawReset && emittedAnyChunk) {
          emittedAnyChunk = false
          yield { type: 'reset' }
        }

        const bufferedChars =
          pendingText.length - streamedTextLength + (pendingReasoning.length - streamedReasoningLength)
        const shouldPace =
          emittedAnyChunk &&
          !settled &&
          !sawKindBoundary &&
          this.flushIntervalMs > 0 &&
          bufferedChars < STREAM_IMMEDIATE_FLUSH_CHARS
        if (shouldPace) {
          const elapsed = nowMs() - lastFlushAt
          const remaining = this.flushIntervalMs - elapsed
          if (remaining > 1) {
            await waitForPacingDelay(remaining, (cancelFn) => {
              cancelPacing = cancelFn
            })
            cancelPacing = null
            if (input.signal?.aborted) {
              void inferPromise.catch(() => undefined)
              throw new DOMException('Aborted', 'AbortError')
            }
            if (deltas.length > 0) {
              for (const item of deltas.splice(0, deltas.length)) {
                if (item.kind === 'reset') {
                  pendingText = ''
                  streamedTextLength = 0
                  markupDetectedAt = -1
                  pendingReasoning = ''
                  streamedReasoningLength = 0
                  if (emittedAnyChunk) {
                    emittedAnyChunk = false
                    yield { type: 'reset' }
                  }
                } else if (item.kind === 'reasoning') {
                  pendingReasoning += item.delta
                } else {
                  pendingText += item.delta
                }
              }
            }
          }
        }

        const reasoningChunk = flushReasoning()
        if (reasoningChunk) yield reasoningChunk
        const textChunk = flushSafeText()
        if (textChunk) yield textChunk
      }

      if (failure) throw failure
      if (input.signal?.aborted) throw new DOMException('Aborted', 'AbortError')

      const finishedAt = nowMs()
      const rustLocalIpc = await isRustCoreAvailable('localIpc').catch(() => false)
      const liveMetrics = buildLiveMetrics({
        modelId,
        acceleration: finalResult?.acceleration,
        metrics: finalResult?.metrics,
        rustLocalIpc,
        startedAt,
        firstDeltaAt,
        firstTextAt,
        finishedAt,
      })
      if (liveMetrics) {
        lastInferenceMetricsByModel.set(modelId, liveMetrics)
      }

      // Reconcile with the authoritative parsed events: text/reasoning already streamed
      // is emitted only once, markup never leaks, tool calls pass through.
      const streamedText = streamedTextLength > 0 ? pendingText.slice(0, streamedTextLength) : ''
      const streamedReasoning = streamedReasoningLength > 0 ? pendingReasoning.slice(0, streamedReasoningLength) : ''
      let textRemainderPending = true
      let reasoningRemainderPending = true
      for (const event of finalResult?.events ?? []) {
        if (input.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        // No event is executed here. Tool-call events are consumed by the model
        // orchestration layer and must pass the same Broker as cloud models.
        if (event.type === 'text') {
          if (!textRemainderPending) {
            yield event
            continue
          }
          textRemainderPending = false
          const rest = reconcileStreamedRemainder(streamedText, event.text)
          if (rest) yield { type: 'text', text: rest }
        } else if (event.type === 'reasoning') {
          if (!reasoningRemainderPending) {
            yield event
            continue
          }
          reasoningRemainderPending = false
          const rest = reconcileStreamedRemainder(streamedReasoning, event.text)
          if (rest) yield { type: 'reasoning', text: rest }
        } else {
          yield event
        }
      }

      if (liveMetrics) {
        const { modelId: _ignoredModelId, measuredAt: _ignoredMeasuredAt, ...metricsPayload } = liveMetrics
        yield { type: 'metrics', ...metricsPayload }
      }
    } finally {
      settled = true
      stopPacing()
      wake()
      void inferPromise.catch(() => undefined)
      await listener?.remove().catch(() => undefined)
      input.signal?.removeEventListener('abort', cancel)
    }
  }

  private cachedDeviceRamBytes: number | undefined
  private deviceRamLookup: Promise<number | undefined> | undefined

  getDeviceRamBytes(): Promise<number | undefined> {
    if (this.cachedDeviceRamBytes !== undefined) {
      return Promise.resolve(this.cachedDeviceRamBytes)
    }
    if (!this.deviceRamLookup) {
      this.deviceRamLookup = yachiyoModelManagerNative
        .deviceProfile()
        .then((profile) => {
          const ram = profile?.ramBytes
          if (typeof ram === 'number' && Number.isFinite(ram) && ram > 0) {
            this.cachedDeviceRamBytes = ram
            return ram
          }
          return undefined
        })
        .catch(() => undefined)
        .finally(() => {
          this.deviceRamLookup = undefined
        })
    }
    return this.deviceRamLookup
  }

  async unload(modelId?: string): Promise<void> {
    await yachiyoModelManagerNative.unload({ modelId })
  }

  /**
   * Strangler-Fig fallback: delegates malformed or unextracted local-model tool-call markup
   * to `yachiyo-local-ipc` inside `libyachiyo_core.so` when available on Android.
   */
  async repairToolCallOutput(input: {
    rawOutput: string
    allowedTools?: string[]
    requestId?: string
    maxCalls?: number
  }): Promise<Array<{ name: string; arguments: Record<string, unknown>; callId: string }>> {
    if (!input.rawOutput.trim()) return []
    if (!(await isRustCoreAvailable('localIpc').catch(() => false))) return []
    try {
      const result = await yachiyoRustCoreNative.localRepairToolCalls({
        rawOutput: input.rawOutput,
        allowedTools: input.allowedTools,
        requestId: input.requestId,
        maxCalls: input.maxCalls,
      })
      if (!result || !Array.isArray(result.events)) return []
      return result.events
        .filter((event): event is Extract<RustLocalParsedEvent, { type: 'toolCall' }> => event.type === 'toolCall')
        .map((event) => ({
          callId: event.callId,
          name: event.name,
          arguments: event.arguments,
        }))
    } catch {
      return []
    }
  }
}

/**
 * Estimates local-model prompt tokens via Rust Core (`yachiyo-storage`) when loaded,
 * falling back cleanly to a CJK-safe JS heuristic when unavailable.
 */
export async function estimateLocalPromptTokens(text: string, modelId?: string): Promise<number> {
  if (!text) return 0
  if (await isRustCoreAvailable('storage').catch(() => false)) {
    try {
      const result = await yachiyoRustCoreNative.estimateTokens({ text, model: modelId })
      if (Number.isFinite(result.tokens) && result.tokens >= 0) return result.tokens
    } catch {
      // Fall back to deterministic JS estimate below.
    }
  }
  return Math.ceil(text.length / 2.6)
}

function compactLocalToolJsonSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema
  const { $schema: _ignoredSchemaUri, ...rest } = schema as Record<string, unknown>
  return rest
}

/** Removes executable functions while preserving compact, deterministic schemas for KV-cache reuse. */
export async function serializeLocalTools(tools: unknown): Promise<Record<string, unknown>> {
  if (!tools || typeof tools !== 'object') return {}
  const entries = Object.entries(tools as ToolSet)
    .filter(([, value]) => Boolean(value && typeof value === 'object' && 'inputSchema' in value && typeof value.execute === 'function'))
    .sort(([left], [right]) => left.localeCompare(right))
  if (entries.length === 0) return {}

  const { asSchema } = await import('ai')
  const serialized = await Promise.all(
    entries.map(async ([name, value]) => {
      const schema = asSchema(value.inputSchema)
      const jsonSchema = compactLocalToolJsonSchema(await schema.jsonSchema)
      return [
        name,
        {
          description: typeof value.description === 'string' ? value.description : '',
          inputSchema: jsonSchema,
        },
      ] as const
    }),
  )
  return Object.fromEntries(serialized)
}

const BASE64_PAYLOAD_RE = /^[A-Za-z0-9+/=_-]+$/

function mediaPayload(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  // Reject non-base64 URL schemes early so text-only turns never trigger native vision/audio backends.
  if (/^(?:https?|file|blob|about):/i.test(trimmed)) return undefined
  const dataUrl = trimmed.match(/^data:[^,]*;base64,(.+)$/is)
  const raw = (dataUrl ? dataUrl[1] : trimmed.startsWith('data:') ? '' : trimmed).replace(/\s+/g, '')
  if (raw.length < 4 || !BASE64_PAYLOAD_RE.test(raw)) return undefined
  return raw
}

/**
 * Unwraps AI SDK persisted tool-result envelopes ({ type: 'json' | 'text' | 'error-text', value })
 * so live Step 1 tool outputs and persisted Turn 2 history produce identical native payloads & KV keys.
 */
function normalizeToolResponseOutput(output: unknown): unknown {
  if (output == null) return null
  if (typeof output === 'object' && !Array.isArray(output)) {
    const record = output as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length === 2 && typeof record.type === 'string' && 'value' in record) {
      if (record.type === 'json' || record.type === 'text') return record.value ?? null
      if (record.type === 'error-text') return { error: record.value ?? 'Tool call failed' }
    }
  }
  return output
}

/**
 * Computes the unemitted suffix of `finalText` given what was already streamed.
 * Tolerates minor leading/trailing whitespace normalization so the final tail is never dropped.
 */
export function reconcileStreamedRemainder(streamed: string, finalText: string): string {
  if (!finalText) return ''
  if (!streamed) return finalText
  if (finalText.startsWith(streamed)) return finalText.slice(streamed.length)
  const trimmedStreamedEnd = streamed.trimEnd()
  if (trimmedStreamedEnd && finalText.startsWith(trimmedStreamedEnd)) {
    return finalText.slice(trimmedStreamedEnd.length)
  }
  const trimmedStreamed = streamed.trim()
  if (trimmedStreamed) {
    const matchIndex = finalText.indexOf(trimmedStreamed)
    if (matchIndex >= 0 && matchIndex <= 16) {
      return finalText.slice(matchIndex + trimmedStreamed.length)
    }
  }
  let lcp = 0
  const maxPrefix = Math.min(streamed.length, finalText.length)
  while (lcp < maxPrefix && streamed.charCodeAt(lcp) === finalText.charCodeAt(lcp)) {
    lcp += 1
  }
  if (lcp > 0 && lcp >= Math.floor(maxPrefix * 0.5) && finalText.length > lcp) {
    return finalText.slice(lcp)
  }
  return ''
}

/** Converts AI SDK messages into a bounded JSON shape understood by the native runtimes. */
export function serializeLocalModelMessages(messages: unknown[]): unknown[] {
  return messages.map((message) => {
    if (!message || typeof message !== 'object') return message
    const record = message as Record<string, unknown>
    if (!Array.isArray(record.content)) return { role: record.role, content: record.content }
    const content = record.content.flatMap((part): unknown[] => {
      if (!part || typeof part !== 'object') return []
      const item = part as Record<string, unknown>
      if (item.type === 'text' && typeof item.text === 'string' && item.text.length > 0) {
        return [{ type: 'text', text: item.text }]
      }
      // Historical reasoning parts are intentionally omitted so multi-turn local prompts stay
      // lean and match LiteRT's filterChannelContentFromKvCache KV-prefix layout.
      if (item.type === 'reasoning') return []
      if (item.type === 'image') {
        const data = mediaPayload(item.image)
        return data ? [{ type: 'image', data, mediaType: item.mediaType || 'image/jpeg' }] : []
      }
      if (item.type === 'file') {
        const data = mediaPayload(item.data)
        const mediaType = typeof item.mediaType === 'string' ? item.mediaType : 'application/octet-stream'
        if (!data) return []
        if (mediaType.startsWith('image/')) return [{ type: 'image', data, mediaType }]
        if (mediaType.startsWith('audio/')) return [{ type: 'audio', data, mediaType }]
      }
      if (item.type === 'tool-call' && typeof item.toolName === 'string') {
        return [{ type: 'tool-call', name: item.toolName, arguments: item.input ?? {} }]
      }
      if (item.type === 'tool-result') {
        return [{ type: 'tool-response', name: item.toolName, response: normalizeToolResponseOutput(item.output) }]
      }
      return []
    })
    return { role: record.role, content }
  })
}

function parseLocalEmbeddingModelId(model?: string): string | undefined {
  const normalized = model?.trim()
  if (!normalized) return undefined
  const separator = normalized.indexOf(':')
  if (separator < 0) return normalized
  const provider = normalized.slice(0, separator)
  return provider === 'yachiyo-local' ? normalized.slice(separator + 1) : undefined
}

/** Uses installed .tflite jobs only; cloud embedding model identifiers deliberately fall back to lexical RAG. */
export class NativeMobileRagEmbeddingProvider {
  async embed(params: { texts: string[]; model?: string }): Promise<number[][]> {
    let modelId = parseLocalEmbeddingModelId(params.model)
    if (!modelId) {
      if (params.model) throw new Error('mobile_rag_local_embedding_not_selected')
      const jobs = (await yachiyoModelManagerNative.list()).jobs
      modelId = jobs.find(
        (job) => job.status === 'completed' && job.artifacts.some((artifact) => artifact.format === 'tflite'),
      )?.modelId
    }
    if (!modelId) throw new Error('local_embedding_model_not_downloaded')
    return (await yachiyoModelManagerNative.embed({ modelId, texts: params.texts })).embeddings
  }
}

/**
 * Deduplicated, idempotent background prewarm. Checks runtimeState first (which native fast-paths
 * without spawning a foreground service) so an already-loaded model is never reloaded.
 */
export function prewarmNativeModel(
  modelId: string,
  options?: { maxContextTokens?: number },
): Promise<NativeModelRuntimeState | undefined> {
  const normalized = modelId.trim()
  if (!normalized) return Promise.resolve(undefined)
  const existing = inFlightPrewarms.get(normalized)
  if (existing) return existing
  const task = (async () => {
    try {
      const state = await yachiyoModelManagerNative.runtimeState({ modelId: normalized })
      if (state?.loaded) return state
      return await yachiyoModelManagerNative.loadModel({
        modelId: normalized,
        ...(options?.maxContextTokens !== undefined ? { maxContextTokens: options.maxContextTokens } : {}),
      })
    } catch {
      return undefined
    } finally {
      inFlightPrewarms.delete(normalized)
    }
  })()
  inFlightPrewarms.set(normalized, task)
  return task
}

export const getNativeModelDeviceProfile = () => yachiyoModelManagerNative.deviceProfile()
export const listNativeModelJobs = () => yachiyoModelManagerNative.list()
export const deleteNativeModel = async (modelId: string) => {
  clearLastLocalInferenceMetrics(modelId)
  await yachiyoModelManagerNative.deleteModel({ modelId })
}
export const loadNativeModel = (modelId: string, options?: { maxContextTokens?: number }) =>
  yachiyoModelManagerNative.loadModel({
    modelId,
    ...(options?.maxContextTokens !== undefined ? { maxContextTokens: options.maxContextTokens } : {}),
  })
export const getNativeModelRuntimeState = (modelId: string) => yachiyoModelManagerNative.runtimeState({ modelId })
export const getNativeModelAccelerationSettings = (modelId: string) =>
  yachiyoModelManagerNative.accelerationSettings({ modelId })
export const setNativeModelAccelerationSettings = (
  modelId: string,
  settings: NativeAccelerationSettings,
) => yachiyoModelManagerNative.setAccelerationSettings({ modelId, ...settings })
export const optimizeNativeModel = (modelId: string) => yachiyoModelManagerNative.optimizeModel({ modelId })

export function subscribeNativeModelProgress(
  listener: (event: NativeModelProgressEvent) => void,
): Promise<PluginListenerHandle> {
  return yachiyoModelManagerNative.addListener('progress', listener)
}

export function subscribeNativeModelLoadProgress(
  listener: (event: NativeModelLoadProgressEvent) => void,
): Promise<PluginListenerHandle> {
  return yachiyoModelManagerNative.addListener('loadProgress', listener)
}
