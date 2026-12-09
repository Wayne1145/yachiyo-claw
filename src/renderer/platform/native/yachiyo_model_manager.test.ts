import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearLastLocalInferenceMetrics,
  createNativeModelDownloadSink,
  estimateLocalPromptTokens,
  getLastLocalInferenceMetrics,
  NativeLocalInferenceAdapter,
  NativeMobileRagEmbeddingProvider,
  prewarmNativeModel,
  reconcileStreamedRemainder,
  serializeLocalModelMessages,
  serializeLocalTools,
  getNativeModelAccelerationSettings,
  optimizeNativeModel,
  setNativeModelAccelerationSettings,
} from './yachiyo_model_manager'
import { tool } from 'ai'
import { z } from 'zod'

const native = vi.hoisted(() => ({
  enqueue: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  cancel: vi.fn(),
  healthCheck: vi.fn(),
  modelCapabilities: vi.fn(),
  infer: vi.fn(),
  loadModel: vi.fn(),
  runtimeState: vi.fn(),
  cancelInference: vi.fn(),
  embed: vi.fn(),
  list: vi.fn(),
  addListener: vi.fn(),
  unload: vi.fn(),
  deleteModel: vi.fn(),
  deviceProfile: vi.fn(),
  accelerationSettings: vi.fn(),
  setAccelerationSettings: vi.fn(),
  optimizeModel: vi.fn(),
}))

const rustCoreMocks = vi.hoisted(() => ({
  isRustCoreAvailable: vi.fn(async (_engine?: string) => false),
  localRepairToolCalls: vi.fn(),
  estimateTokens: vi.fn(),
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: vi.fn(() => false) },
  registerPlugin: vi.fn(() => native),
}))

vi.mock('./yachiyo_rust_core', () => ({
  isRustCoreAvailable: (engine?: string) => rustCoreMocks.isRustCoreAvailable(engine),
  yachiyoRustCoreNative: {
    localRepairToolCalls: (...args: unknown[]) => rustCoreMocks.localRepairToolCalls(...args),
    estimateTokens: (...args: unknown[]) => rustCoreMocks.estimateTokens(...args),
  },
}))

describe('YachiyoModelManager bridge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearLastLocalInferenceMetrics()
    rustCoreMocks.isRustCoreAvailable.mockResolvedValue(false)
  })

  it('passes the validated download plan to the native worker', async () => {
    native.enqueue.mockResolvedValue({ accepted: true, jobId: 'job-1' })
    const sink = createNativeModelDownloadSink()
    const job = { id: 'job-1', modelId: 'org/model' } as never
    await sink.enqueue(job)
    expect(native.enqueue).toHaveBeenCalledWith({ job })
  })

  it('keeps local inference events behind the shared adapter boundary', async () => {
    native.healthCheck.mockResolvedValue({ status: 'supported' })
    native.infer.mockResolvedValue({ events: [{ type: 'text', text: 'hello' }] })
    const adapter = new NativeLocalInferenceAdapter()
    expect(await adapter.isAvailable('model-1')).toBe(true)
    await expect(adapter.stream('model-1', { messages: [] }).next()).resolves.toMatchObject({
      value: { type: 'text', text: 'hello' },
    })
    expect(native.infer).toHaveBeenCalledWith(expect.objectContaining({ messages: [] }))
  })

  it('reads, updates, and re-optimizes per-model acceleration settings', async () => {
    native.accelerationSettings.mockResolvedValue({ mode: 'auto', requestedBackend: 'auto' })
    native.setAccelerationSettings.mockResolvedValue({ mode: 'extreme', requestedBackend: 'gpu' })
    native.optimizeModel.mockResolvedValue({
      schemaVersion: 1,
      cacheKey: 'profile-key',
      mode: 'extreme',
      selectedBackend: 'gpu',
      selectedModelPath: '/models/model.gguf',
      optimizedAt: 1,
      selected: { backend: 'gpu', decodeTokensPerSecond: 24, gpuLayers: 28 },
      benchmarks: [],
    })

    await expect(getNativeModelAccelerationSettings('model-1')).resolves.toEqual({
      mode: 'auto',
      requestedBackend: 'auto',
    })
    await expect(
      setNativeModelAccelerationSettings('model-1', { mode: 'extreme', requestedBackend: 'gpu' }),
    ).resolves.toEqual({ mode: 'extreme', requestedBackend: 'gpu' })
    await expect(optimizeNativeModel('model-1')).resolves.toMatchObject({
      selectedBackend: 'gpu',
      selected: { decodeTokensPerSecond: 24, gpuLayers: 28 },
    })
    expect(native.setAccelerationSettings).toHaveBeenCalledWith({
      modelId: 'model-1',
      mode: 'extreme',
      requestedBackend: 'gpu',
    })
  })

  it('keeps the native health reason so callers can distinguish missing registrations and files', async () => {
    native.healthCheck.mockResolvedValue({ status: 'unsupported', reason: 'local_model_file_missing' })
    const adapter = new NativeLocalInferenceAdapter()

    await expect(adapter.checkAvailability('model-1')).resolves.toEqual({
      available: false,
      reason: 'local_model_file_missing',
    })
  })

  it('serializes tool descriptions and JSON schemas without executable functions', async () => {
    const execute = vi.fn()
    const serialized = await serializeLocalTools({
      inspect: tool({
        description: 'Inspect a project file',
        inputSchema: z.object({ path: z.string() }),
        execute,
      }),
    })

    expect(serialized).toMatchObject({
      inspect: {
        description: 'Inspect a project file',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      },
    })
    expect(JSON.stringify(serialized)).not.toContain('execute')
  })

  it('forwards cancellation to the native inference request', async () => {
    native.healthCheck.mockResolvedValue({ status: 'supported' })
    native.infer.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ events: [] }), 10)))
    native.cancelInference.mockResolvedValue({ cancelled: true })
    const adapter = new NativeLocalInferenceAdapter()
    const controller = new AbortController()
    const stream = adapter.stream('model-1', { messages: [], signal: controller.signal })
    const pending = stream.next()
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(native.cancelInference).toHaveBeenCalledWith({ requestId: expect.stringMatching(/^local-/) })
  })

  it('uses an explicitly configured installed local embedding model', async () => {
    native.embed.mockResolvedValue({ modelId: 'embedder', embeddings: [[0, 1]] })
    const provider = new NativeMobileRagEmbeddingProvider()

    await expect(provider.embed({ model: 'yachiyo-local:embedder', texts: ['hello'] })).resolves.toEqual([[0, 1]])
    expect(native.embed).toHaveBeenCalledWith({ modelId: 'embedder', texts: ['hello'] })
  })

  it('selects the first completed TFLite model for attachment RAG', async () => {
    native.list.mockResolvedValue({
      jobs: [
        { modelId: 'chat', status: 'completed', artifacts: [{ format: 'litertlm' }] },
        { modelId: 'embedding', status: 'completed', artifacts: [{ format: 'tflite' }] },
      ],
    })
    native.embed.mockResolvedValue({ modelId: 'embedding', embeddings: [[1, 0]] })
    const provider = new NativeMobileRagEmbeddingProvider()

    await expect(provider.embed({ texts: ['query'] })).resolves.toEqual([[1, 0]])
    expect(native.embed).toHaveBeenCalledWith({ modelId: 'embedding', texts: ['query'] })
  })

  it('serializes base64 image/audio content for native runtimes', () => {
    expect(
      serializeLocalModelMessages([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this' },
            { type: 'image', image: 'aW1hZ2U=', mediaType: 'image/png' },
            { type: 'file', data: 'data:audio/wav;base64,YXVkaW8=', mediaType: 'audio/wav' },
          ],
        },
      ]),
    ).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this' },
          { type: 'image', data: 'aW1hZ2U=', mediaType: 'image/png' },
          { type: 'audio', data: 'YXVkaW8=', mediaType: 'audio/wav' },
        ],
      },
    ])
  })

  it('does not pass remote media URLs to a local runtime', () => {
    expect(
      serializeLocalModelMessages([{ role: 'user', content: [{ type: 'image', image: 'https://example.com/a.png' }] }]),
    ).toEqual([{ role: 'user', content: [] }])
  })

  it('preserves broker tool calls and results for the next native inference step', () => {
    expect(
      serializeLocalModelMessages([
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'device_info', input: {} }],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-1',
              toolName: 'device_info',
              output: { model: 'SM-S9280' },
            },
          ],
        },
      ]),
    ).toEqual([
      { role: 'assistant', content: [{ type: 'tool-call', name: 'device_info', arguments: {} }] },
      {
        role: 'tool',
        content: [{ type: 'tool-response', name: 'device_info', response: { model: 'SM-S9280' } }],
      },
    ])
  })

  it('streams inferDelta text and reasoning via event-driven wakeup without duplicating reconciled events', async () => {
    let deltaHandler: ((event: { modelId: string; requestId: string; delta: string; kind?: 'text' | 'reasoning' }) => void) | undefined
    native.addListener.mockImplementation(async (eventName, handler) => {
      if (eventName === 'inferDelta') deltaHandler = handler
      return { remove: vi.fn(async () => undefined) }
    })
    native.infer.mockImplementation(async ({ requestId }) => {
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, kind: 'reasoning', delta: 'plan ' })
      await new Promise((resolve) => setTimeout(resolve, 2))
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, kind: 'text', delta: 'Hello ' })
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, kind: 'text', delta: 'world!' })
      return {
        events: [
          { type: 'reasoning', text: 'plan ' },
          { type: 'text', text: 'Hello world!' },
        ],
        acceleration: {
          activeBackend: 'GPU',
          firstTokenMs: 120,
          firstTextMs: 145,
          decodeTokensPerSecond: 38.4,
          prefillTokensPerSecond: 210,
          inputTokens: 64,
          outputTokens: 16,
          reusedConversation: true,
        },
      }
    })

    const adapter = new NativeLocalInferenceAdapter({ flushIntervalMs: 0 })
    const yielded: unknown[] = []
    for await (const event of adapter.stream('gemma-4-e4b', {
      messages: [{ role: 'user', content: 'hi' }],
      sessionId: 'session-1',
      enableThinking: true,
      maxContextTokens: 4096,
    })) {
      yielded.push(event)
    }

    expect(native.infer).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'gemma-4-e4b',
        sessionId: 'session-1',
        enableThinking: true,
        maxContextTokens: 4096,
      }),
    )
    const textCombined = yielded
      .filter((item): item is { type: 'text'; text: string } => (item as { type: string }).type === 'text')
      .map((item) => item.text)
      .join('')
    const reasoningCombined = yielded
      .filter((item): item is { type: 'reasoning'; text: string } => (item as { type: string }).type === 'reasoning')
      .map((item) => item.text)
      .join('')
    expect(reasoningCombined).toBe('plan ')
    expect(textCombined).toBe('Hello world!')
    expect(yielded.at(-1)).toMatchObject({
      type: 'metrics',
      activeBackend: 'GPU',
      decodeTokensPerSecond: 38.4,
      reusedConversation: true,
      inputTokens: 64,
      outputTokens: 16,
    })
    expect(getLastLocalInferenceMetrics('gemma-4-e4b')).toMatchObject({
      activeBackend: 'GPU',
      decodeTokensPerSecond: 38.4,
      firstTextMs: 145,
    })
  })

  it('holds back split tool markup when tools are active, but streams angle brackets immediately without tools', async () => {
    let deltaHandler: ((event: { modelId: string; requestId: string; delta: string }) => void) | undefined
    native.addListener.mockImplementation(async (eventName, handler) => {
      if (eventName === 'inferDelta') deltaHandler = handler
      return { remove: vi.fn(async () => undefined) }
    })

    // 1. With tools enabled, split <tool_call> never leaks into text chunks.
    native.infer.mockImplementationOnce(async ({ requestId }) => {
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: 'Checking <tool_' })
      await new Promise((resolve) => setTimeout(resolve, 2))
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: 'call>{"name":"ping","arguments":{}}</tool_call>' })
      return {
        events: [
          { type: 'text', text: 'Checking ' },
          { type: 'tool-call', name: 'ping', arguments: {}, callId: 'call-1' },
        ],
      }
    })
    const adapter = new NativeLocalInferenceAdapter({ flushIntervalMs: 0 })
    const withTools: unknown[] = []
    for await (const event of adapter.stream('gemma-4-e4b', {
      messages: [],
      tools: { ping: tool({ description: 'Ping', inputSchema: z.object({}), execute: async () => ({}) }) },
    })) {
      withTools.push(event)
    }
    expect(withTools.filter((item) => (item as { type: string }).type === 'text')).toEqual([
      { type: 'text', text: 'Checking ' },
    ])
    expect(withTools).toContainEqual({ type: 'tool-call', name: 'ping', arguments: {}, callId: 'call-1' })

    // 1b. With tools enabled, split Gemma 4 <|call> opener never leaks into live text chunks.
    native.infer.mockImplementationOnce(async ({ requestId }) => {
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: 'Looking up <|ca' })
      await new Promise((resolve) => setTimeout(resolve, 2))
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: 'll>call:ping{}<call|>' })
      return {
        events: [
          { type: 'text', text: 'Looking up ' },
          { type: 'tool-call', name: 'ping', arguments: {}, callId: 'call-g4' },
        ],
      }
    })
    const withGemma4Tools: unknown[] = []
    for await (const event of adapter.stream('gemma-4-e4b', {
      messages: [],
      tools: { ping: tool({ description: 'Ping', inputSchema: z.object({}), execute: async () => ({}) }) },
    })) {
      withGemma4Tools.push(event)
    }
    expect(withGemma4Tools.filter((item) => (item as { type: string }).type === 'text')).toEqual([
      { type: 'text', text: 'Looking up ' },
    ])
    expect(withGemma4Tools).toContainEqual({ type: 'tool-call', name: 'ping', arguments: {}, callId: 'call-g4' })

    // 1c. Uppercase/mixed-case <TOOL_CALL> and <|CALL> openers are also held back cleanly.
    native.infer.mockImplementationOnce(async ({ requestId }) => {
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: 'Calling <TOOL_' })
      await new Promise((resolve) => setTimeout(resolve, 2))
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: 'CALL>{"name":"ping","arguments":{}}</TOOL_CALL>' })
      return {
        events: [
          { type: 'text', text: 'Calling ' },
          { type: 'tool-call', name: 'ping', arguments: {}, callId: 'call-upper' },
        ],
      }
    })
    const withUpperTools: unknown[] = []
    for await (const event of adapter.stream('gemma-4-e4b', {
      messages: [],
      tools: { ping: tool({ description: 'Ping', inputSchema: z.object({}), execute: async () => ({}) }) },
    })) {
      withUpperTools.push(event)
    }
    expect(withUpperTools.filter((item) => (item as { type: string }).type === 'text')).toEqual([
      { type: 'text', text: 'Calling ' },
    ])
    expect(withUpperTools).toContainEqual({ type: 'tool-call', name: 'ping', arguments: {}, callId: 'call-upper' })

    // 2. Without tools, trailing "<" streams immediately instead of holding back.
    native.infer.mockImplementationOnce(async ({ requestId }) => {
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: 'a <' })
      await new Promise((resolve) => setTimeout(resolve, 2))
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: ' b' })
      return { events: [{ type: 'text', text: 'a < b' }] }
    })
    const withoutTools: Array<{ type: string; text?: string }> = []
    for await (const event of adapter.stream('gemma-4-e4b', { messages: [] })) {
      if (event.type === 'text') withoutTools.push(event)
    }
    expect(withoutTools.map((item) => item.text)).toEqual(['a <', ' b'])
  })

  it('sorts serialized tool keys deterministically and strips $schema noise', async () => {
    const serialized = await serializeLocalTools({
      z_tool: tool({ description: 'Z', inputSchema: z.object({ a: z.string() }), execute: async () => ({}) }),
      a_tool: tool({ description: 'A', inputSchema: z.object({ b: z.number() }), execute: async () => ({}) }),
    })

    expect(Object.keys(serialized)).toEqual(['a_tool', 'z_tool'])
    expect(JSON.stringify(serialized)).not.toContain('"$schema"')
  })

  it('flushes the first visible token immediately and coalesces rapid subsequent bursts smoothly', async () => {
    let deltaHandler: ((event: { modelId: string; requestId: string; delta: string }) => void) | undefined
    native.addListener.mockImplementation(async (eventName, handler) => {
      if (eventName === 'inferDelta') deltaHandler = handler
      return { remove: vi.fn(async () => undefined) }
    })
    let resolveInfer!: (value: { events: Array<{ type: 'text'; text: string }>; acceleration: { outputTokens: number } }) => void
    native.infer.mockImplementation(
      ({ requestId }) =>
        new Promise((resolve) => {
          resolveInfer = resolve
          // First token arrives immediately; three rapid tokens arrive within 4ms.
          queueMicrotask(() => {
            deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: 'Hi' })
            setTimeout(() => {
              deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: ' a' })
              deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: ' b' })
              deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: ' c' })
            }, 3)
            setTimeout(() => {
              resolveInfer({
                events: [{ type: 'text', text: 'Hi a b c' }],
                acceleration: { outputTokens: 5 },
              })
            }, 25)
          })
        }),
    )

    const adapter = new NativeLocalInferenceAdapter({ flushIntervalMs: 30 })
    const chunks: string[] = []
    for await (const event of adapter.stream('gemma-4-e4b', { messages: [] })) {
      if (event.type === 'text') chunks.push(event.text)
    }

    expect(chunks[0]).toBe('Hi')
    expect(chunks.join('')).toBe('Hi a b c')
    // Three rapid tokens coalesced into one subsequent flush instead of three separate UI updates.
    expect(chunks.length).toBeLessThanOrEqual(2)
    const cached = getLastLocalInferenceMetrics('gemma-4-e4b')
    expect(cached?.firstTokenMs).toBeGreaterThanOrEqual(0)
    expect(cached?.decodeTokensPerSecond).toBeGreaterThan(0)
  })

  it('streams rapid local deltas immediately by default without invoking requestAnimationFrame', async () => {
    const rafSpy = vi.fn((cb: FrameRequestCallback) => {
      cb(16)
      return 1
    })
    const originalRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = rafSpy
    try {
      let deltaHandler: ((event: { modelId: string; requestId: string; delta: string }) => void) | undefined
      native.addListener.mockImplementation((eventName, handler) => {
        if (eventName === 'inferDelta') deltaHandler = handler
        return Promise.resolve({ remove: vi.fn(() => Promise.resolve()) })
      })
      native.infer.mockImplementation(async ({ requestId }) => {
        deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: 'Hi' })
        await new Promise((resolve) => setTimeout(resolve, 2))
        deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, delta: ' there' })
        return { events: [{ type: 'text', text: 'Hi there' }] }
      })

      const adapter = new NativeLocalInferenceAdapter()
      const chunks: string[] = []
      for await (const event of adapter.stream('gemma-4-e4b', { messages: [] })) {
        if (event.type === 'text') chunks.push(event.text)
      }

      expect(chunks.join('')).toBe('Hi there')
      expect(rafSpy).not.toHaveBeenCalled()
    } finally {
      globalThis.requestAnimationFrame = originalRaf
    }
  })

  it('deduplicates prewarmNativeModel calls and skips loading when already resident', async () => {
    native.runtimeState.mockResolvedValueOnce({ modelId: 'gemma-4-e4b', loaded: true })
    await prewarmNativeModel('gemma-4-e4b')
    expect(native.loadModel).not.toHaveBeenCalled()

    let resolveLoad!: (value: { modelId: string; loaded: boolean }) => void
    let notifyLoadStarted!: () => void
    const loadStarted = new Promise<void>((resolve) => {
      notifyLoadStarted = resolve
    })
    native.runtimeState.mockResolvedValue({ modelId: 'gemma-4-e4b', loaded: false })
    native.loadModel.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve
          notifyLoadStarted()
        }),
    )
    const first = prewarmNativeModel('gemma-4-e4b')
    const second = prewarmNativeModel('gemma-4-e4b')
    await loadStarted
    resolveLoad({ modelId: 'gemma-4-e4b', loaded: true })
    await Promise.all([first, second])
    expect(native.loadModel).toHaveBeenCalledTimes(1)
  })

  it('forwards ephemeral flag and extracts speculativeDecoding and ipcTransport telemetry', async () => {
    native.addListener.mockResolvedValue({ remove: vi.fn(async () => undefined) })
    native.infer.mockResolvedValue({
      events: [{ type: 'text', text: 'fast' }],
      acceleration: {
        activeBackend: 'GPU',
        firstTokenMs: 85,
        decodeTokensPerSecond: 42.5,
        reusedConversation: true,
        speculativeDecoding: true,
        ipcTransport: 'binder',
      },
    })

    const adapter = new NativeLocalInferenceAdapter({ flushIntervalMs: 0 })
    const events: unknown[] = []
    for await (const event of adapter.stream('gemma-4-e4b', {
      messages: [{ role: 'user', content: 'ping' }],
      ephemeral: true,
    })) {
      events.push(event)
    }

    expect(native.infer).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, maxTokens: 384 }))
    expect(events.at(-1)).toMatchObject({
      type: 'metrics',
      activeBackend: 'GPU',
      reusedConversation: true,
      speculativeDecoding: true,
      ipcTransport: 'binder',
    })
    expect(getLastLocalInferenceMetrics('gemma-4-e4b')).toMatchObject({
      speculativeDecoding: true,
      ipcTransport: 'binder',
    })
  })

  it('strips historical reasoning parts, empty text, and malformed media payloads to avoid triggering vision/audio backends', () => {
    expect(
      serializeLocalModelMessages([
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'internal thought' },
            { type: 'text', text: '' },
            { type: 'text', text: 'final reply' },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'image', image: 'blob:https://app.local/123' },
            { type: 'image', image: 'file:///storage/emulated/0/a.jpg' },
            { type: 'image', image: 'data:image/png;utf8,notbase64' },
            { type: 'image', image: '   ' },
            { type: 'file', data: 'not valid base64!!!', mediaType: 'audio/wav' },
            { type: 'text', text: 'still text only' },
          ],
        },
      ]),
    ).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'final reply' }] },
      { role: 'user', content: [{ type: 'text', text: 'still text only' }] },
    ])
  })

  it('delegates tool-call repair and prompt token estimation to Rust Core when loaded, with safe JS fallback', async () => {
    const adapter = new NativeLocalInferenceAdapter({ flushIntervalMs: 0 })

    // Unavailable path -> clean fallback without throwing
    expect(await adapter.repairToolCallOutput({ rawOutput: '<tool_call>bad</tool_call>' })).toEqual([])
    expect(await estimateLocalPromptTokens('hello world')).toBe(Math.ceil('hello world'.length / 2.6))

    // Available path -> delegates to yachiyoRustCoreNative and surfaces rustLocalIpc telemetry
    rustCoreMocks.isRustCoreAvailable.mockResolvedValue(true)
    rustCoreMocks.localRepairToolCalls.mockResolvedValue({
      events: [
        { type: 'text', text: 'Checking ' },
        { type: 'toolCall', callId: 'rust-call-1', name: 'search_notes', arguments: { q: 'gemma' }, repaired: true },
      ],
      repairedCount: 1,
      droppedCount: 0,
      safePrefixLen: 9,
    })
    rustCoreMocks.estimateTokens.mockResolvedValue({
      tokens: 17,
      chars: 42,
      cjkChars: 10,
      asciiWords: 3,
    })

    const repaired = await adapter.repairToolCallOutput({
      rawOutput: "<tool_call>{'name':'search_notes','arguments':{'q':'gemma'}}</tool_call>",
      allowedTools: ['search_notes'],
      requestId: 'req-1',
    })
    expect(repaired).toEqual([{ callId: 'rust-call-1', name: 'search_notes', arguments: { q: 'gemma' } }])
    expect(await estimateLocalPromptTokens('你好 Gemma 4 E4B', 'gemma-4-e4b')).toBe(17)

    native.addListener.mockResolvedValue({ remove: vi.fn(async () => undefined) })
    native.infer.mockResolvedValue({
      events: [{ type: 'text', text: 'ok' }],
      acceleration: { activeBackend: 'GPU', decodeTokensPerSecond: 38 },
    })
    const events: unknown[] = []
    for await (const event of adapter.stream('gemma-4-e4b', { messages: [] })) {
      events.push(event)
    }
    expect(events.at(-1)).toMatchObject({ type: 'metrics', rustLocalIpc: true })

    // Malformed native repair payload degrades to [] cleanly without throwing.
    rustCoreMocks.localRepairToolCalls.mockResolvedValueOnce({ events: undefined })
    expect(await adapter.repairToolCallOutput({ rawOutput: '<tool_call>{}</tool_call>' })).toEqual([])
  })

  it('unwraps persisted AI SDK tool-result envelopes so Turn 2 matches live Step 1 payloads', () => {
    expect(
      serializeLocalModelMessages([
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-1',
              toolName: 'device_info',
              output: { type: 'json', value: { model: 'SM-S9280' } },
            },
            {
              type: 'tool-result',
              toolCallId: 'call-2',
              toolName: 'read_file',
              output: { type: 'error-text', value: 'permission denied' },
            },
          ],
        },
      ]),
    ).toEqual([
      {
        role: 'tool',
        content: [
          { type: 'tool-response', name: 'device_info', response: { model: 'SM-S9280' } },
          { type: 'tool-response', name: 'read_file', response: { error: 'permission denied' } },
        ],
      },
    ])
  })

  it('resets buffered deltas cleanly on native crash-fallback retry and preserves trimmed final tails', async () => {
    let deltaHandler:
      | ((event: { modelId: string; requestId: string; delta: string; kind?: 'text' | 'reasoning' | 'reset' }) => void)
      | undefined
    native.addListener.mockImplementation(async (eventName, handler) => {
      if (eventName === 'inferDelta') deltaHandler = handler
      return { remove: vi.fn(async () => undefined) }
    })
    native.infer.mockImplementation(async ({ requestId }) => {
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, kind: 'text', delta: 'half-crashed ' })
      await new Promise((resolve) => setTimeout(resolve, 2))
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, kind: 'reset', delta: '' })
      deltaHandler?.({ modelId: 'gemma-4-e4b', requestId, kind: 'text', delta: 'Clean retry' })
      return {
        events: [{ type: 'text', text: 'Clean retry answer!' }],
      }
    })

    const adapter = new NativeLocalInferenceAdapter({ flushIntervalMs: 0 })
    const yielded: Array<{ type: string; text?: string }> = []
    for await (const event of adapter.stream('gemma-4-e4b', { messages: [{ role: 'user', content: 'hi' }] })) {
      yielded.push(event as { type: string; text?: string })
    }

    const resetIdx = yielded.findIndex((item) => item.type === 'reset')
    expect(resetIdx).toBeGreaterThan(0)
    const afterResetText = yielded
      .slice(resetIdx + 1)
      .filter((item) => item.type === 'text')
      .map((item) => item.text || '')
      .join('')
    expect(afterResetText).toBe('Clean retry answer!')

    expect(reconcileStreamedRemainder('Sure!\n', 'Sure! Here is the answer.')).toBe(' Here is the answer.')
    expect(reconcileStreamedRemainder('Hello world', '  Hello world, done.')).toBe(', done.')
  })
})
