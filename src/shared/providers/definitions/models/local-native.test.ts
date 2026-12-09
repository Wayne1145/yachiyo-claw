import { beforeEach, describe, expect, it, vi } from 'vitest'
import { tool } from 'ai'
import { z } from 'zod'
import type { LocalInferenceAdapter, ModelDependencies } from '../../../types/adapters'

const rustCoreMocks = vi.hoisted(() => ({
  isRustCoreAvailable: vi.fn(async (_engine?: string) => false),
  localStabilizePrompt: vi.fn(),
  localRepairToolCalls: vi.fn(),
}))

vi.mock('@/platform/native/yachiyo_rust_core', () => ({
  isRustCoreAvailable: (engine?: string) => rustCoreMocks.isRustCoreAvailable(engine),
  yachiyoRustCoreNative: {
    localStabilizePrompt: (...args: unknown[]) => rustCoreMocks.localStabilizePrompt(...args),
    localRepairToolCalls: (...args: unknown[]) => rustCoreMocks.localRepairToolCalls(...args),
  },
}))

import LocalNativeModel, {
  clampLocalContextTokensByDeviceRam,
  clearLocalSessionCaches,
  repairLocalToolCallsWithRustFallback,
  stabilizeLocalConversationWithRustFallback,
} from './local-native'

function dependencies(adapter: LocalInferenceAdapter): ModelDependencies {
  return { localInference: adapter } as ModelDependencies
}

describe('LocalNativeModel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearLocalSessionCaches()
    rustCoreMocks.isRustCoreAvailable.mockResolvedValue(false)
  })
  it('reports the precise native availability failure', async () => {
    const adapter = {
      isAvailable: vi.fn(async () => false),
      checkAvailability: vi.fn(async () => ({ available: false, reason: 'local_model_file_missing' })),
      stream: vi.fn(),
    } as unknown as LocalInferenceAdapter
    const model = new LocalNativeModel({ modelId: 'gemma-4-e4b' } as never, dependencies(adapter))

    await expect(model.chatStream([], {}).next()).rejects.toThrow(
      'local_model_not_available:local_model_file_missing',
    )
  })

  it('executes structured calls through the supplied broker-backed tool and continues the local loop', async () => {
    let request = 0
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'llama.cpp' })),
      async *stream(_modelId, input) {
        request += 1
        if (request === 1) {
          expect(input.tools).toHaveProperty('device_info')
          yield { type: 'tool-call', name: 'device_info', arguments: {}, callId: 'call-1' }
        } else {
          expect(JSON.stringify(input.messages)).toContain('Pixel')
          yield { type: 'text', text: 'The device is a Pixel.' }
        }
      },
    }
    const execute = vi.fn(async () => ({ model: 'Pixel' }))
    const model = new LocalNativeModel(
      { modelId: 'gemma-4-e4b', capabilities: ['tool_use'] } as never,
      dependencies(adapter),
    )
    const events = []

    for await (const event of model.chatStream([], {
      agentMode: true,
      tools: {
        device_info: tool({ description: 'Device info', inputSchema: z.object({}), execute }),
      },
    })) {
      events.push(event)
    }

    expect(execute).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ toolCallId: 'call-1', messages: expect.any(Array) }),
    )
    expect(events.map((event) => event.type)).toEqual(['tool-call', 'tool-result', 'text-delta', 'finish'])
  })

  it('does not expose tools to a chat-only local model', async () => {
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'llama.cpp' })),
      async *stream(_modelId, input) {
        expect(input.tools).toBeUndefined()
        yield { type: 'text', text: 'chat only' }
      },
    }
    const model = new LocalNativeModel({ modelId: 'gemma-3-270m-it', capabilities: [] } as never, dependencies(adapter))

    expect(model.isSupportToolUse()).toBe(false)
    for await (const _event of model.chatStream([], {
      tools: {
        device_info: tool({ description: 'Device info', inputSchema: z.object({}), execute: async () => ({}) }),
      },
    })) {
      // Exhaust the stream so the adapter assertions run.
    }
  })

  it('uses a compact system prompt for sub-1B chat-only models', async () => {
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'llama.cpp' })),
      async *stream(_modelId, input) {
        const system = input.messages[0] as { role: string; content: string }
        expect(system.role).toBe('system')
        expect(system.content).toContain('You are 月见八千代')
        expect(system.content).toContain('Always return visible plain text')
        expect(system.content).not.toContain('very long persona detail')
        yield { type: 'text', text: 'visible response' }
      },
    }
    const model = new LocalNativeModel(
      { modelId: 'gemma-3-270m-it-GGUF', capabilities: [] } as never,
      dependencies(adapter),
    )

    for await (const _event of model.chatStream(
      [
        {
          role: 'system',
          content: '_你不是机器人。你是月见八千代。_\nvery long persona detail'.repeat(100),
        },
        { role: 'user', content: 'hello' },
      ],
      {},
    )) {
      // Exhaust the stream so the adapter assertions run.
    }
  })

  it('keeps explicitly requested tools inside the small-model tool window', async () => {
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'litert-lm' })),
      async *stream(_modelId, input) {
        const system = input.messages[0] as { role: string; content: string }
        expect(system.content).toContain('tool-using on-device agent')
        expect(system.content.length).toBeLessThan(400)
        expect(Object.keys(input.tools as object)).toHaveLength(1)
        expect(input.tools).toHaveProperty('hello-yachiyo_echo')
        yield { type: 'text', text: 'tool window ready' }
      },
    }
    const tools = Object.fromEntries(
      ['sandbox_exec', 'workspace_read', 'memory_search', 'web_search', 'camera_capture', 'hello-yachiyo_echo'].map(
        (name) => [name, tool({ description: `${name} description`, inputSchema: z.object({}), execute: async () => ({}) })],
      ),
    )
    const model = new LocalNativeModel(
      { modelId: 'functiongemma-270m', capabilities: ['tool_use'] } as never,
      dependencies(adapter),
    )

    for await (const _event of model.chatStream(
      [
        { role: 'system', content: '_你不是机器人。你是月见八千代。_\nfull agent policy'.repeat(100) },
        { role: 'user', content: 'Use hello-yachiyo_echo now.' },
      ],
      { agentMode: true, tools },
    )) {
      // Exhaust the stream so the adapter assertions run.
    }
  })

  it('defaults enableThinking to false, forwards sessionId, streams reasoning, and records native usage metrics', async () => {
    const receivedInputs: Array<Record<string, unknown>> = []
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'litert-lm' })),
      async *stream(_modelId, input) {
        receivedInputs.push(input as unknown as Record<string, unknown>)
        yield { type: 'reasoning', text: 'step 1' }
        yield { type: 'text', text: 'final answer' }
        yield { type: 'metrics', inputTokens: 120, outputTokens: 25, decodeTokensPerSecond: 36.2 }
      },
    }
    const model = new LocalNativeModel({ modelId: 'gemma-4-e4b', capabilities: ['reasoning'] } as never, dependencies(adapter))

    const defaultEvents = []
    for await (const event of model.chatStream([{ role: 'user', content: 'hi' }], { sessionId: 'chat-1' })) {
      defaultEvents.push(event)
    }
    expect(receivedInputs[0]).toMatchObject({ sessionId: 'chat-1', enableThinking: false })
    expect(defaultEvents.map((event) => event.type)).toEqual(['reasoning-delta', 'text-delta', 'finish'])
    expect(defaultEvents.at(-1)).toMatchObject({
      type: 'finish',
      totalUsage: { inputTokens: 120, outputTokens: 25, totalTokens: 145 },
    })

    for await (const _event of model.chatStream([{ role: 'user', content: 'hi' }], {
      sessionId: 'chat-1',
      providerOptions: { openai: { reasoningEffort: 'medium' } },
    })) {
      // Exhaust stream
    }
    expect(receivedInputs[1]).toMatchObject({ enableThinking: true })
  })

  it('compacts bloated system prompts, caps oversized tool sets, and trims long histories to a user-first window for 4B models', async () => {
    let capturedMessages: Array<{ role: string; content: unknown }> = []
    let capturedToolNames: string[] = []
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'litert-lm' })),
      async *stream(_modelId, input) {
        capturedMessages = input.messages as Array<{ role: string; content: unknown }>
        capturedToolNames = Object.keys((input.tools as Record<string, unknown>) || {})
        yield { type: 'text', text: 'ok' }
      },
    }
    const tools = Object.fromEntries(
      Array.from({ length: 14 }, (_, index) => [
        index === 13 ? 'weather_lookup' : `tool_${index.toString().padStart(2, '0')}`,
        tool({ description: `Tool ${index}`, inputSchema: z.object({}), execute: async () => ({}) }),
      ]),
    )
    const longSystem = [
      'Current model: gemma-4-e4b',
      `<agent_soul>\nYou are Yachiyo.\n${'extra lore '.repeat(200)}\n</agent_soul>`,
      `<agent_operating_instructions>\n${'long rule '.repeat(250)}\n</agent_operating_instructions>`,
      '<shared_user_context>\nPrefers concise Chinese answers.\n</shared_user_context>',
    ].join('\n\n')
    const longHistory = Array.from({ length: 16 }, (_, index) => [
      { role: 'user' as const, content: `Turn ${index}: ${'history '.repeat(120)}` },
      { role: 'assistant' as const, content: `Reply ${index}: ${'answer '.repeat(120)}` },
    ]).flat()
    const model = new LocalNativeModel(
      { modelId: 'litert-community/gemma-4-E4B-it-litert-lm', capabilities: ['tool_use'], contextWindow: 2048 } as never,
      dependencies(adapter),
    )

    for await (const _event of model.chatStream(
      [{ role: 'system', content: longSystem }, ...longHistory, { role: 'user', content: 'Use weather_lookup please' }],
      { agentMode: true, tools },
    )) {
      // Exhaust stream
    }

    expect(capturedMessages[0].role).toBe('system')
    expect(String(capturedMessages[0].content).length).toBeLessThanOrEqual(1600)
    expect(capturedMessages[1].role).toBe('user')
    expect(capturedMessages.length).toBeLessThan(longHistory.length + 2)
    expect(capturedToolNames.length).toBeLessThanOrEqual(8)
    expect(capturedToolNames).toContain('weather_lookup')
    expect(capturedToolNames).toEqual([...capturedToolNames].sort())
  })

  it('stabilizes system prompt across turns when only volatile long-term memory drifts, and refreshes on static edits', async () => {
    clearLocalSessionCaches()
    const seenSystemPrompts: string[] = []
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'litert-lm' })),
      async *stream(_modelId, input) {
        const sys = (input.messages as Array<{ role: string; content: string }>)[0]
        seenSystemPrompts.push(sys.content)
        yield { type: 'text', text: 'ok' }
      },
    }
    const model = new LocalNativeModel({ modelId: 'gemma-4-e4b', capabilities: [] } as never, dependencies(adapter))

    const baseSystem = (memory: string, persona = 'You are Yachiyo.') =>
      `<agent_soul>\n${persona}\n</agent_soul>\n<user_profile>\nPrefers concise answers.\n</user_profile>\n<relevant_long_term_memory>\n${memory}\n</relevant_long_term_memory>`

    // Turn 1 seeds the session system prompt cache.
    for await (const _e of model.chatStream(
      [
        { role: 'system', content: baseSystem('Memory from query A') },
        { role: 'user', content: 'Turn 1' },
      ],
      { sessionId: 'stable-sys-1' },
    )) {
      // exhaust
    }
    // Turn 2 has different retrieved <relevant_long_term_memory>, but identical static instructions.
    for await (const _e of model.chatStream(
      [
        { role: 'system', content: baseSystem('Completely different memory from query B') },
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'Turn 2' },
      ],
      { sessionId: 'stable-sys-1' },
    )) {
      // exhaust
    }
    // Turn 3 updates static persona text -> cache must invalidate and reflect the new persona.
    for await (const _e of model.chatStream(
      [
        { role: 'system', content: baseSystem('Memory C', 'You are Yachiyo, updated mode.') },
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'Turn 2' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'Turn 3' },
      ],
      { sessionId: 'stable-sys-1' },
    )) {
      // exhaust
    }

    expect(seenSystemPrompts[1]).toBe(seenSystemPrompts[0])
    expect(seenSystemPrompts[2]).toContain('updated mode')
    expect(seenSystemPrompts[2]).not.toBe(seenSystemPrompts[0])
  })

  it('pins the capped local tool subset per session across turns unless a new tool is explicitly named', async () => {
    clearLocalSessionCaches()
    const seenToolSets: string[][] = []
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'litert-lm' })),
      async *stream(_modelId, input) {
        seenToolSets.push(Object.keys((input.tools as Record<string, unknown>) || {}))
        yield { type: 'text', text: 'ok' }
      },
    }
    const tools = Object.fromEntries(
      [
        ['alpha_tool', 'Alpha helper'],
        ['beta_tool', 'Beta helper'],
        ['gamma_tool', 'Gamma helper'],
        ['delta_tool', 'Delta helper'],
        ['epsilon_tool', 'Epsilon helper'],
        ['zeta_tool', 'Zeta helper'],
        ['calendar_sync', 'Schedule appointments and reminders for meetings'],
        ['weather_report', 'Forecast rain and sunshine'],
      ].map(([name, description]) => [
        name,
        tool({ description, inputSchema: z.object({}), execute: async () => ({}) }),
      ]),
    )
    const model = new LocalNativeModel(
      { modelId: 'gemma-4-e4b', capabilities: ['tool_use'] } as never,
      dependencies(adapter),
    )

    // Turn 1 picks top 6 chat tools.
    for await (const _e of model.chatStream([{ role: 'user', content: 'Hello there' }], {
      sessionId: 'stable-tools-1',
      tools,
    })) {
      // exhaust
    }
    // Turn 2 mentions description keywords ("appointments", "reminders", "meetings") — must NOT churn tool subset.
    for await (const _e of model.chatStream(
      [
        { role: 'user', content: 'Hello there' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'Tell me about appointments and reminders for meetings' },
      ],
      { sessionId: 'stable-tools-1', tools },
    )) {
      // exhaust
    }
    // Turn 3 explicitly names `weather_report` — allowed to swap it into the pinned window.
    for await (const _e of model.chatStream(
      [
        { role: 'user', content: 'Hello there' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'Please call weather_report now' },
      ],
      { sessionId: 'stable-tools-1', tools },
    )) {
      // exhaust
    }

    expect(seenToolSets[0]).toHaveLength(6)
    expect(seenToolSets[1]).toEqual(seenToolSets[0])
    expect(seenToolSets[2]).toHaveLength(6)
    expect(seenToolSets[2]).toContain('weather_report')
  })

  it('executes multiple tool calls per step and repairs fenced JSON and stringified schema fields', async () => {
    let step = 0
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'litert-lm' })),
      async *stream(_modelId, input) {
        step += 1
        if (step === 1) {
          yield {
            type: 'tool-call',
            name: 'search_notes',
            arguments: '```json\n{"limit": "5", "includeArchived": "true", "tags": "[\\"work\\"]",}\n```',
            callId: 'call-a',
          }
          yield {
            type: 'tool-call',
            name: 'read_clock',
            arguments: { tz: 'Asia/Tokyo' },
            callId: 'call-b',
          }
        } else {
          const serialized = JSON.stringify(input.messages)
          expect(serialized).toContain('note-1')
          expect(serialized).toContain('09:30')
          yield { type: 'text', text: 'Found note-1 at 09:30.' }
        }
      },
    }
    const searchNotes = vi.fn(async (args) => ({ matched: 'note-1', args }))
    const readClock = vi.fn(async () => ({ now: '09:30' }))
    const model = new LocalNativeModel(
      { modelId: 'gemma-4-e4b', capabilities: ['tool_use'] } as never,
      dependencies(adapter),
    )

    const events = []
    for await (const event of model.chatStream([{ role: 'user', content: 'Check notes and time' }], {
      tools: {
        search_notes: tool({
          description: 'Search notes',
          inputSchema: z.object({
            limit: z.number().int(),
            includeArchived: z.boolean(),
            tags: z.array(z.string()),
          }),
          execute: searchNotes,
        }),
        read_clock: tool({
          description: 'Read clock',
          inputSchema: z.object({ tz: z.string() }),
          execute: readClock,
        }),
      },
    })) {
      events.push(event)
    }

    expect(searchNotes).toHaveBeenCalledWith(
      { limit: 5, includeArchived: true, tags: ['work'] },
      expect.objectContaining({ toolCallId: 'call-a' }),
    )
    expect(readClock).toHaveBeenCalledWith({ tz: 'Asia/Tokyo' }, expect.objectContaining({ toolCallId: 'call-b' }))
    expect(events.filter((event) => event.type === 'tool-result')).toHaveLength(2)
    expect(events.at(-1)).toMatchObject({ type: 'finish', finishReason: 'stop' })
  })

  it('marks auxiliary chat() calls without sessionId as ephemeral to protect active KV cache', async () => {
    const receivedInputs: Array<Record<string, unknown>> = []
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'litert-lm' })),
      async *stream(_modelId, input) {
        receivedInputs.push(input as unknown as Record<string, unknown>)
        yield { type: 'text', text: 'summary' }
      },
    }
    const model = new LocalNativeModel({ modelId: 'gemma-4-e4b', capabilities: [] } as never, dependencies(adapter))

    const res1 = await model.chat([{ role: 'user', content: 'Summarize' }], {})
    const res2 = await model.chat([{ role: 'user', content: 'Continue' }], { sessionId: 'active-chat' })

    expect(res1.contentParts).toEqual([{ type: 'text', text: 'summary' }])
    expect(res2.contentParts).toEqual([{ type: 'text', text: 'summary' }])
    expect(receivedInputs[0].ephemeral).toBe(true)
    expect(receivedInputs[1].ephemeral).toBeUndefined()
  })

  it('recovers unextracted tool-call markup and malformed tool arguments through adapter.repairToolCallOutput', async () => {
    let step = 0
    const repairToolCallOutput = vi.fn(async ({ rawOutput }: { rawOutput: string }) => {
      if (rawOutput.includes("'city'")) {
        return [{ callId: 'repaired-1', name: 'weather_lookup', arguments: { city: 'Tokyo' } }]
      }
      return []
    })
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'litert-lm' })),
      repairToolCallOutput,
      async *stream(_modelId, input) {
        step += 1
        if (step === 1) {
          // Simulate raw text markup that escaped primary extraction
          yield {
            type: 'text',
            text: "<tool_call>{'name':'weather_lookup','arguments':{'city':'Tokyo'}}</tool_call>",
          }
        } else {
          expect(JSON.stringify(input.messages)).toContain('Sunny 22C')
          yield { type: 'text', text: 'Tokyo is sunny and 22C.' }
        }
      },
    }
    const weatherExecute = vi.fn(async (args) => ({ forecast: 'Sunny 22C', args }))
    const model = new LocalNativeModel(
      { modelId: 'gemma-4-e4b', capabilities: ['tool_use'] } as never,
      dependencies(adapter),
    )

    const events = []
    for await (const event of model.chatStream([{ role: 'user', content: 'Weather in Tokyo?' }], {
      tools: {
        weather_lookup: tool({
          description: 'Weather lookup',
          inputSchema: z.object({ city: z.string() }),
          execute: weatherExecute,
        }),
      },
    })) {
      events.push(event)
    }

    expect(repairToolCallOutput).toHaveBeenCalledTimes(1)
    expect(weatherExecute).toHaveBeenCalledWith(
      { city: 'Tokyo' },
      expect.objectContaining({ toolCallId: 'repaired-1' }),
    )
    expect(events.at(-1)).toMatchObject({ type: 'finish', finishReason: 'stop' })
  })

  it('delegates prompt stabilization to Rust Core when localIpc is available and keeps Turn-1 KV-cache hash identical across volatile memory drift', async () => {
    rustCoreMocks.isRustCoreAvailable.mockResolvedValue(true)
    rustCoreMocks.localStabilizePrompt.mockImplementation(async (req: { messages: Array<{ role: string; content: string }>; tools: Array<{ name: string }> }) => {
      const sys = req.messages.find((m) => m.role === 'system')?.content || ''
      const memMatch = sys.match(/<relevant_long_term_memory>([\s\S]*?)<\/relevant_long_term_memory>/i)
      const staticSys = sys.replace(/<relevant_long_term_memory>[\s\S]*?<\/relevant_long_term_memory>/gi, '').trim()
      const userMessages = req.messages.filter((m) => m.role !== 'system')
      const lastUser = userMessages.at(-1)
      const updatedHistory = userMessages.map((m, idx) =>
        idx === userMessages.length - 1 && memMatch
          ? { ...m, content: `<relevant_long_term_memory>\n${memMatch[1].trim()}\n</relevant_long_term_memory>\n\n${m.content}` }
          : m,
      )
      return {
        messages: [
          { role: 'system', content: staticSys },
          ...updatedHistory,
        ],
        systemPrompt: staticSys,
        turn1Hash: 'sha256-turn1-identical-hash',
        toolsSignature: 'sig-24-hex-chars',
        pinnedToolNames: req.tools.map((t) => t.name).sort().slice(0, 2),
        extractedMemoryContext: memMatch ? memMatch[1].trim() : undefined,
        trimmedMessageCount: 0,
        estimatedTokens: lastUser ? 48 : 24,
      }
    })

    const tools = {
      zeta_tool: tool({ description: 'Zeta', inputSchema: z.object({ q: z.string() }), execute: async () => ({}) }),
      alpha_tool: tool({ description: 'Alpha', inputSchema: z.object({ a: z.number() }), execute: async () => ({}) }),
      beta_tool: tool({ description: 'Beta', inputSchema: z.object({}), execute: async () => ({}) }),
    }
    const modelInfo = { modelId: 'gemma-4-e4b', capabilities: ['tool_use'] } as never

    const turn1 = await stabilizeLocalConversationWithRustFallback({
      messages: [
        { role: 'system', content: '<agent_soul>You are Yachiyo.</agent_soul>\n<relevant_long_term_memory>Lives in Tokyo</relevant_long_term_memory>' },
        { role: 'user', content: 'Turn 1' },
      ],
      model: modelInfo,
      maxContextTokens: 4096,
      candidateTools: tools,
      agentMode: false,
      enableThinking: false,
      sessionId: 'rust-kv-session',
    })

    const turn2 = await stabilizeLocalConversationWithRustFallback({
      messages: [
        { role: 'system', content: '<agent_soul>You are Yachiyo.</agent_soul>\n<relevant_long_term_memory>Prefers green tea</relevant_long_term_memory>' },
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'Hello' },
        { role: 'user', content: 'Turn 2' },
      ],
      model: modelInfo,
      maxContextTokens: 4096,
      candidateTools: tools,
      agentMode: false,
      enableThinking: false,
      sessionId: 'rust-kv-session',
    })

    expect(turn1.usedRustCore).toBe(true)
    expect(turn2.usedRustCore).toBe(true)
    expect(turn1.turn1Hash).toBe('sha256-turn1-identical-hash')
    expect(turn2.turn1Hash).toBe(turn1.turn1Hash)
    expect(turn1.messages[0]).toEqual({ role: 'system', content: '<agent_soul>You are Yachiyo.</agent_soul>' })
    expect(turn2.messages[0]).toEqual(turn1.messages[0])
    expect(String(turn2.messages.at(-1)?.content)).toContain('Prefers green tea')
    expect(Object.keys(turn1.tools || {})).toEqual(['alpha_tool', 'beta_tool'])
    expect(rustCoreMocks.localStabilizePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        modelFamily: 'gemma-4-e4b',
        maxSystemChars: 1600,
        maxContextChars: 7987,
        maxTools: 6,
        suppressThinking: true,
      }),
    )

    // Multimodal parts stay intact when Rust Core stabilizes the conversation.
    const multimodal = await stabilizeLocalConversationWithRustFallback({
      messages: [
        { role: 'system', content: '<agent_soul>You are Yachiyo.</agent_soul>\n<relevant_long_term_memory>Likes cats</relevant_long_term_memory>' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this photo' },
            { type: 'image', image: 'aW1hZ2U=', mediaType: 'image/png' },
          ],
        },
      ],
      model: modelInfo,
      maxContextTokens: 4096,
      candidateTools: tools,
      agentMode: false,
      enableThinking: false,
      sessionId: 'rust-kv-session',
    })
    expect(multimodal.usedRustCore).toBe(true)
    expect(Array.isArray(multimodal.messages[1].content)).toBe(true)
    expect(JSON.stringify(multimodal.messages[1].content)).toContain('"type":"image"')
    expect(JSON.stringify(multimodal.messages[1].content)).toContain('Likes cats')

    // Transient Rust Core error falls back cleanly while keeping Turn-1 cached system prompt byte-identical!
    rustCoreMocks.localStabilizePrompt.mockRejectedValueOnce(new Error('jni_transient_error'))
    const fallbackTurn = await stabilizeLocalConversationWithRustFallback({
      messages: [
        { role: 'system', content: '<agent_soul>You are Yachiyo.</agent_soul>\n<relevant_long_term_memory>Turn 3 drift</relevant_long_term_memory>' },
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'Hello' },
        { role: 'user', content: 'Turn 3' },
      ],
      model: modelInfo,
      maxContextTokens: 4096,
      candidateTools: tools,
      agentMode: false,
      enableThinking: false,
      sessionId: 'rust-kv-session',
    })
    expect(fallbackTurn.usedRustCore).toBe(false)
    expect(fallbackTurn.messages[0]).toEqual(turn1.messages[0])
  })

  it('delegates multi-tool repair directly to yachiyoRustCoreNative.localRepairToolCalls and falls back identically to TS when unavailable or on error', async () => {
    rustCoreMocks.isRustCoreAvailable.mockResolvedValue(true)
    rustCoreMocks.localStabilizePrompt.mockRejectedValue(new Error('stabilize_fallback'))
    rustCoreMocks.localRepairToolCalls.mockResolvedValue({
      events: [
        { type: 'text', text: 'Checking ' },
        { type: 'toolCall', callId: 'rust-1', name: 'weather_lookup', arguments: { city: 'Tokyo' }, repaired: true },
        { type: 'toolCall', callId: 'rust-2', name: 'clock_now', arguments: { tz: 'Asia/Tokyo' }, repaired: false },
        { type: 'toolCall', callId: 'rust-blocked', name: 'forbidden_shell', arguments: {}, repaired: false },
      ],
      repairedCount: 1,
      droppedCount: 0,
      safePrefixLen: 9,
    })

    let step = 0
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'litert-lm' })),
      async *stream(_modelId, input) {
        step += 1
        if (step === 1) {
          yield {
            type: 'text',
            text: "Checking <tool_call>{'name':'weather_lookup','arguments':{'city':'Tokyo',}}</tool_call><tool_call>{\"name\":\"clock_now\",\"arguments\":{\"tz\":\"Asia/Tokyo\"}}</tool_call>",
          }
        } else {
          const serialized = JSON.stringify(input.messages)
          expect(serialized).toContain('Sunny 22C')
          expect(serialized).toContain('12:00')
          yield { type: 'text', text: 'Tokyo is Sunny 22C at 12:00.' }
        }
      },
    }
    const weatherExecute = vi.fn(async () => ({ forecast: 'Sunny 22C' }))
    const clockExecute = vi.fn(async () => ({ time: '12:00' }))
    const model = new LocalNativeModel(
      { modelId: 'gemma-4-e4b', capabilities: ['tool_use'] } as never,
      dependencies(adapter),
    )

    const events = []
    for await (const event of model.chatStream([{ role: 'user', content: 'Weather and time?' }], {
      tools: {
        weather_lookup: tool({
          description: 'Weather',
          inputSchema: z.object({ city: z.string() }),
          execute: weatherExecute,
        }),
        clock_now: tool({
          description: 'Clock',
          inputSchema: z.object({ tz: z.string() }),
          execute: clockExecute,
        }),
      },
    })) {
      events.push(event)
    }

    expect(rustCoreMocks.localRepairToolCalls).toHaveBeenCalledTimes(1)
    expect(weatherExecute).toHaveBeenCalledWith({ city: 'Tokyo' }, expect.objectContaining({ toolCallId: 'rust-1' }))
    expect(clockExecute).toHaveBeenCalledWith({ tz: 'Asia/Tokyo' }, expect.objectContaining({ toolCallId: 'rust-2' }))
    expect(events.filter((event) => event.type === 'tool-result')).toHaveLength(2)
    expect(events.at(-1)).toMatchObject({ type: 'finish', finishReason: 'stop' })

    // When Rust Core errors or is unavailable, pure-TS fallback produces identical repaired multi-tool calls.
    rustCoreMocks.localRepairToolCalls.mockRejectedValueOnce(new Error('bridge_down'))
    const tsMulti = await repairLocalToolCallsWithRustFallback({
      rawOutput:
        "Checking <tool_call>```json\n{'name':'weather_lookup','arguments':{'city':'Tokyo','metric':True,},}\n```</tool_call>" +
        '<tool_call>{"name":"clock_now","arguments":{"tz":"Asia/Tokyo"}}</tool_call>' +
        '<tool_call>{"name":"shell_exec","arguments":{}}</tool_call>',
      allowedTools: ['weather_lookup', 'clock_now'],
      requestId: 'req-ts',
      maxCalls: 4,
    })
    expect(tsMulti.usedRustCore).toBe(false)
    expect(tsMulti.calls).toEqual([
      { callId: 'req-ts-tool-1', name: 'weather_lookup', arguments: { city: 'Tokyo', metric: true } },
      { callId: 'req-ts-tool-2', name: 'clock_now', arguments: { tz: 'Asia/Tokyo' } },
    ])

    // FunctionGemma fallback when Rust Core is unavailable.
    rustCoreMocks.isRustCoreAvailable.mockResolvedValue(false)
    const fg = await repairLocalToolCallsWithRustFallback({
      rawOutput: '<start_function_call>call:weather_lookup{city:<escape>Tokyo<escape>,days:3}<end_function_call>',
      allowedTools: ['weather_lookup'],
      requestId: 'fg-1',
    })
    expect(fg.usedRustCore).toBe(false)
    expect(fg.calls).toEqual([
      { callId: 'fg-1-tool-1', name: 'weather_lookup', arguments: { city: 'Tokyo', days: 3 } },
    ])
  })

  it('honors providerOptions.local.enableThinking, truncates huge tool outputs, and trims multi-step loops', async () => {
    const seenInputs: Array<{ enableThinking?: boolean; messages: unknown[] }> = []
    let callCount = 0
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'llama.cpp' })),
      async *stream(_modelId, input) {
        callCount += 1
        seenInputs.push({ enableThinking: input.enableThinking, messages: [...input.messages] })
        if (callCount === 1) {
          yield { type: 'text', text: 'partial before crash' }
          yield { type: 'reset' }
          yield { type: 'tool-call', name: 'read_big', arguments: {}, callId: 'big-1' }
        } else {
          yield { type: 'text', text: 'Done safely.' }
        }
      },
    }
    const model = new LocalNativeModel(
      { modelId: 'qwen3-4b-gguf', capabilities: ['tool_use', 'reasoning'], contextWindow: 2048 } as never,
      dependencies(adapter),
    )

    for await (const _event of model.chatStream([{ role: 'user', content: 'Read big file' }], {
      providerOptions: { local: { enableThinking: true } },
      tools: {
        read_big: tool({
          description: 'Reads a large file',
          inputSchema: z.object({}),
          execute: async () => ({ content: 'x'.repeat(25_000) }),
        }),
      },
    })) {
      // Exhaust stream
    }

    expect(seenInputs[0].enableThinking).toBe(true)
    const step2Json = JSON.stringify(seenInputs[1].messages)
    expect(step2Json).not.toContain('partial before crash')
    expect(step2Json.length).toBeLessThan(6_000)
  })

  it('clamps local prompt context budget by device RAM to match native LocalModelMemoryPolicy', () => {
    const gib = 1024 * 1024 * 1024
    expect(clampLocalContextTokensByDeviceRam(4096, 4 * gib)).toBe(2048)
    expect(clampLocalContextTokensByDeviceRam(8192, 6 * gib)).toBe(4096)
    expect(clampLocalContextTokensByDeviceRam(8192, 12 * gib)).toBe(8192)
    expect(clampLocalContextTokensByDeviceRam(2048, 12 * gib)).toBe(2048)
    expect(clampLocalContextTokensByDeviceRam(4096, undefined)).toBe(4096)
  })

  it('parses Gemma 4 native <|call>call:NAME{...}<call|> tool tags with <|"|> delimiters and executes them end-to-end', async () => {
    const repaired = await repairLocalToolCallsWithRustFallback({
      rawOutput:
        '<|call>call:write_file{path:<|"|>src/a.ts<|"|>,content:<|"|>const x = { a: "hi, world" };<|"|>,meta:{line:7,tags:[<|"|>ts<|"|>,<|"|>gemma4<|"|>]},overwrite:true}<call|>' +
        '<|call>call:default_api:clock_now{tz:<|"|>Asia/Tokyo<|"|>}<call|>' +
        '<|call>call:forbidden_shell{cmd:<|"|>rm -rf /<|"|>}<call|>',
      allowedTools: ['write_file', 'clock_now'],
      requestId: 'gemma4-req',
      maxCalls: 4,
    })

    expect(repaired.usedRustCore).toBe(false)
    expect(repaired.calls).toEqual([
      {
        callId: 'gemma4-req-tool-1',
        name: 'write_file',
        arguments: {
          path: 'src/a.ts',
          content: 'const x = { a: "hi, world" };',
          meta: { line: 7, tags: ['ts', 'gemma4'] },
          overwrite: true,
        },
      },
      {
        callId: 'gemma4-req-tool-2',
        name: 'clock_now',
        arguments: { tz: 'Asia/Tokyo' },
      },
    ])

    // End-to-end fallback execution when native emits raw <|call> text instead of a structured tool-call event.
    let step = 0
    const execute = vi.fn(async (args: { city: string }) => ({ city: args.city, tempC: 22 }))
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'llama.cpp' })),
      async *stream() {
        step += 1
        if (step === 1) {
          yield {
            type: 'text',
            text: '<|call>call:weather_lookup{city:<|"|>Tokyo, JP<|"|>}<call|>',
          }
        } else {
          yield { type: 'text', text: 'Tokyo is 22C.' }
        }
      },
    }
    const model = new LocalNativeModel(
      { modelId: 'gemma-4-E4B-it-GGUF', capabilities: ['tool_use'] } as never,
      dependencies(adapter),
    )

    const events = []
    for await (const event of model.chatStream([{ role: 'user', content: 'Weather in Tokyo?' }], {
      tools: {
        weather_lookup: tool({
          description: 'Look up weather',
          inputSchema: z.object({ city: z.string() }),
          execute,
        }),
      },
    })) {
      events.push(event)
    }

    expect(execute).toHaveBeenCalledWith(
      { city: 'Tokyo, JP' },
      expect.objectContaining({ toolCallId: 'local-gemma-4-E4B-it-GGUF-0-tool-1' }),
    )
    expect(events.map((e) => e.type)).toContain('tool-call')
    expect(events.map((e) => e.type)).toContain('tool-result')
  })

  it('caps ephemeral utility chat calls to 384 maxOutputTokens by default while honoring explicit overrides', async () => {
    const received: Array<{ maxTokens?: number; ephemeral?: boolean }> = []
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'llama.cpp' })),
      async *stream(_modelId, input) {
        received.push({ maxTokens: input.maxTokens, ephemeral: input.ephemeral })
        yield { type: 'text', text: 'Short Title' }
      },
    }
    const model = new LocalNativeModel({ modelId: 'gemma-4-e4b' } as never, dependencies(adapter))

    await model.chat([{ role: 'user', content: 'Summarize title' }], {})
    await model.chat([{ role: 'user', content: 'Custom cap' }], { maxOutputTokens: 128 })
    await model.chat([{ role: 'user', content: 'Session turn' }], { sessionId: 'chat-42' })

    expect(received).toEqual([
      { maxTokens: 384, ephemeral: true },
      { maxTokens: 128, ephemeral: true },
      { maxTokens: undefined, ephemeral: undefined },
    ])
  })

  it('forwards { type: reset } to stream consumers and clears stale pre-reset text in chat()', async () => {
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'llama.cpp' })),
      async *stream() {
        yield { type: 'text', text: 'stale pre-crash text ' }
        yield { type: 'reset' }
        yield { type: 'text', text: 'clean retry reply' }
      },
    }
    const model = new LocalNativeModel({ modelId: 'deepseek-r1-7b-gguf' } as never, dependencies(adapter))

    const events = []
    for await (const event of model.chatStream([{ role: 'user', content: 'hi' }], {})) {
      events.push(event)
    }
    expect(events.map((event) => event.type)).toEqual(['text-delta', 'reset', 'text-delta', 'finish'])

    const result = await model.chat([{ role: 'user', content: 'hi' }], {})
    expect(result.contentParts).toEqual([{ type: 'text', text: 'clean retry reply' }])
  })

  it('falls back to TS Gemma 4 parser when Rust localRepairToolCalls returns empty events for <|call>', async () => {
    rustCoreMocks.isRustCoreAvailable.mockResolvedValue(true)
    rustCoreMocks.localRepairToolCalls.mockResolvedValue({
      events: [],
      repairedCount: 0,
      droppedCount: 0,
      safePrefixLen: 0,
    })

    const repaired = await repairLocalToolCallsWithRustFallback({
      rawOutput: '<|call>call:weather_lookup{city:<|"|>Tokyo<|"|>}<call|>',
      allowedTools: ['weather_lookup'],
      requestId: 'rust-empty-g4',
    })

    expect(repaired.usedRustCore).toBe(false)
    expect(repaired.calls).toEqual([
      { callId: 'rust-empty-g4-tool-1', name: 'weather_lookup', arguments: { city: 'Tokyo' } },
    ])
  })

  it('truncates oversized single-turn user paste with head+tail preservation when tools share a small context', async () => {
    let capturedUserText = ''
    const adapter: LocalInferenceAdapter = {
      isAvailable: vi.fn(async () => true),
      checkAvailability: vi.fn(async () => ({ available: true, runtime: 'llama.cpp' })),
      async *stream(_modelId, input) {
        const userMsg = (input.messages as Array<{ role?: string; content?: unknown }>).find((m) => m.role === 'user')
        capturedUserText = typeof userMsg?.content === 'string' ? userMsg.content : ''
        yield { type: 'text', text: 'Analyzed log.' }
      },
    }
    const model = new LocalNativeModel(
      { modelId: 'gemma-4-e4b', capabilities: ['tool_use'], contextWindow: 2048 } as never,
      dependencies(adapter),
    )
    const hugePaste = `HEAD_MARKER ${'log line 1234567890 '.repeat(1000)} TAIL_MARKER`
    const tools = Object.fromEntries(
      ['tool_a', 'tool_b', 'tool_c', 'tool_d'].map((name) => [
        name,
        tool({ description: `${name} desc`, inputSchema: z.object({}), execute: async () => ({}) }),
      ]),
    )

    for await (const _event of model.chatStream(
      [
        { role: 'system', content: 'You are Yachiyo.' },
        { role: 'user', content: hugePaste },
      ],
      { tools },
    )) {
      // Exhaust stream
    }

    expect(capturedUserText.length).toBeLessThan(3500)
    expect(capturedUserText).toContain('HEAD_MARKER')
    expect(capturedUserText).toContain('TAIL_MARKER')
    expect(capturedUserText).toContain('[truncated for local context]')
  })
})
