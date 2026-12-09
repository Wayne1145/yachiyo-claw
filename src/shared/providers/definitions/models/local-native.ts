import { asSchema, type ModelMessage, type Tool, type ToolSet } from 'ai'
import {
  isRustCoreAvailable,
  type RustLocalChatMessage,
  type RustLocalParsedEvent,
  type RustLocalPromptStabilizeResult,
  type RustLocalToolSpec,
  yachiyoRustCoreNative,
} from '@/platform/native/yachiyo_rust_core'
import type { ProviderModelInfo, ProviderOptions, StreamTextResult } from '../../../types'
import type { LocalInferenceAdapter, ModelDependencies } from '../../../types/adapters'
import type {
  CallChatCompletionOptions,
  ChatStreamOptions,
  ModelInterface,
  ModelStreamPart,
} from '../../../models/types'
import { selectAndroidActiveTools } from '../../../agent/android-tool-stages'

const DEFAULT_LOCAL_CONTEXT_TOKENS = 4096
const SUB_1B_LOCAL_CONTEXT_TOKENS = 2048
const DEFAULT_LOCAL_EPHEMERAL_MAX_OUTPUT_TOKENS = 384
const MAX_LOCAL_SYSTEM_PROMPT_CHARS = 1600
const MAX_LOCAL_AGENT_TOOLS = 8
// Plain chat with memory (4) + web search (2) exposes 6 tools; keeping 6 avoids per-turn tool churn.
const MAX_LOCAL_CHAT_TOOLS = 6
const MAX_LOCAL_TOOL_CALLS_PER_TURN = 4
// Conservative char-per-token estimate (handles CJK + JSON schemas safely without underestimating).
const CHARS_PER_TOKEN_BUDGET = 2.6
const MAX_CACHED_SYSTEM_SESSIONS = 32
const VOLATILE_MEMORY_BLOCK_RE = /<(?:relevant_)?long_term_memory\b[^>]*>[\s\S]*?<\/(?:relevant_)?long_term_memory>/gi
const VALID_LOCAL_TOOL_NAME_RE = /^[A-Za-z0-9._:-]{1,120}$/
const VALID_LOCAL_CALL_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const VALID_LOCAL_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,100}$/

export interface StabilizedLocalConversationResult<T extends ToolSet = ToolSet> {
  messages: ModelMessage[]
  tools: T | undefined
  turn1Hash?: string
  toolsSignature?: string
  usedRustCore: boolean
}

export interface RepairedLocalToolCall {
  callId: string
  name: string
  arguments: Record<string, unknown>
}

const sessionStableSystemPrompts = new Map<string, { staticFingerprint: string; prompt: string; turn1Hash?: string }>()
const sessionPinnedToolNames = new Map<string, string[]>()

export function clearLocalSessionSystemPromptCache(sessionKeyPrefix?: string): void {
  if (!sessionKeyPrefix) {
    sessionStableSystemPrompts.clear()
    sessionPinnedToolNames.clear()
    return
  }
  for (const key of sessionStableSystemPrompts.keys()) {
    if (key.startsWith(sessionKeyPrefix)) sessionStableSystemPrompts.delete(key)
  }
  for (const key of sessionPinnedToolNames.keys()) {
    if (key.startsWith(sessionKeyPrefix)) sessionPinnedToolNames.delete(key)
  }
}

export const clearLocalSessionCaches = clearLocalSessionSystemPromptCache

export default class LocalNativeModel implements ModelInterface {
  readonly name = 'Yachiyo Local'
  readonly modelId: string

  constructor(
    private readonly model: ProviderModelInfo,
    private readonly dependencies: ModelDependencies
  ) {
    this.modelId = model.modelId
  }

  isSupportVision(): boolean {
    return this.model.capabilities?.includes('vision') || false
  }

  isSupportAudio(): boolean {
    return this.model.capabilities?.includes('audio_input') || false
  }

  isSupportToolUse(): boolean {
    return this.model.capabilities?.includes('tool_use') || false
  }

  isSupportSystemMessage(): boolean {
    return true
  }

  async chat(messages: ModelMessage[], options: CallChatCompletionOptions): Promise<StreamTextResult> {
    let text = ''
    // Auxiliary non-streaming utility calls (summary/OCR/model-test) without a sessionId run as
    // ephemeral requests with a conservative output cap so native runtimes can preserve the active
    // chat session's KV cache on seq_id=0 without evicting it for a 2048-token default reservation.
    const streamOptions: ChatStreamOptions & { ephemeral?: boolean } = {
      ...options,
      ...(!options.sessionId
        ? {
            ephemeral: true,
            ...(options.maxOutputTokens === undefined
              ? { maxOutputTokens: DEFAULT_LOCAL_EPHEMERAL_MAX_OUTPUT_TOKENS }
              : {}),
          }
        : {}),
    }
    for await (const event of this.chatStream(messages, streamOptions)) {
      if (event.type === 'text-delta') text += event.text
      else if (event.type === 'reset') text = ''
    }
    const contentParts = [{ type: 'text' as const, text }]
    options.onResultChange?.({ contentParts })
    return { contentParts, finishReason: 'stop' }
  }

  async *chatStream<T extends ToolSet>(
    messages: ModelMessage[],
    options: ChatStreamOptions & { ephemeral?: boolean }
  ): AsyncGenerator<ModelStreamPart<T>> {
    const adapter = this.dependencies.localInference
    if (!adapter) throw new Error('local_model_not_available:local_inference_adapter_missing')
    const availability = adapter.checkAvailability
      ? await adapter.checkAvailability(this.modelId)
      : { available: await adapter.isAvailable(this.modelId) }
    if (!availability.available) {
      throw new Error(`local_model_not_available:${availability.reason || 'local_model_health_check_failed'}`)
    }

    const deviceRamBytes = await adapter.getDeviceRamBytes?.().catch(() => undefined)
    const promptBudgetTokens = clampLocalContextTokensByDeviceRam(
      resolveLocalPromptBudgetTokens(this.model),
      deviceRamBytes,
    )
    const explicitMaxContextTokens = resolveExplicitLocalContextTokens(this.model)
    const enableThinking = resolveLocalEnableThinking(options.providerOptions)
    const requestedSteps = options.maxSteps ?? (options.agentMode ? 24 : 8)
    const maxSteps = Math.min(Math.max(Math.min(requestedSteps, options.maxModelRequests ?? requestedSteps), 1), 64)
    const allTools = (this.isSupportToolUse() ? options.tools : undefined) as T | undefined
    const initialActiveTools =
      options.agentMode && options.activeTools?.length
        ? selectAndroidActiveTools(0, messages, options.activeTools)
        : options.activeTools
    const stabilized = await stabilizeLocalConversationWithRustFallback({
      messages,
      model: this.model,
      maxContextTokens: promptBudgetTokens,
      candidateTools: filterTools(allTools, initialActiveTools),
      agentMode: Boolean(options.agentMode),
      enableThinking,
      sessionId: options.sessionId,
    })
    let conversation = [...stabilized.messages]
    const usage: {
      inputTokens: number | undefined
      outputTokens: number | undefined
      totalTokens: number | undefined
    } = { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined }
    let stepNumber = 0
    try {
      while (stepNumber < maxSteps) {
        if (stepNumber > 0) {
          const stepToolOverhead = estimateLocalToolOverheadChars(
            filterTools(allTools, options.activeTools),
            computeLocalContextCharBudget(promptBudgetTokens),
          )
          conversation = trimConversationToContextBudget(conversation, promptBudgetTokens, stepToolOverhead)
        }
        const activeTools =
          options.agentMode && options.activeTools?.length
            ? selectAndroidActiveTools(stepNumber, conversation, options.activeTools)
            : options.activeTools
        const visibleTools =
          stepNumber === 0 && sameToolNameSelection(activeTools, initialActiveTools)
            ? stabilized.tools
            : limitToolsForLocalModel(
                filterTools(allTools, activeTools),
                conversation,
                this.model,
                Boolean(options.agentMode),
                options.sessionId,
              )
        await options.onAgentRequest?.(stepNumber)
        await options.agentLifecycle?.beforeRequest?.({
          stepNumber,
          messages: conversation,
          tools: visibleTools,
          activeTools,
        })

        let responseText = ''
        const toolCalls: Array<{ name: string; arguments: unknown; callId: string }> = []
        const effectiveMaxTokens =
          options.maxOutputTokens ?? (options.ephemeral ? DEFAULT_LOCAL_EPHEMERAL_MAX_OUTPUT_TOKENS : undefined)
        for await (const event of adapter.stream(this.modelId, {
          messages: conversation,
          tools: visibleTools,
          maxTokens: effectiveMaxTokens,
          ...(explicitMaxContextTokens !== undefined ? { maxContextTokens: explicitMaxContextTokens } : {}),
          sessionId: options.sessionId,
          enableThinking,
          ...(options.ephemeral ? { ephemeral: true } : {}),
          signal: options.signal,
        })) {
          if (event.type === 'text' && event.text) {
            responseText += event.text
            yield { type: 'text-delta', id: `local-${this.modelId}-${stepNumber}`, text: event.text } as ModelStreamPart<T>
          } else if (event.type === 'reasoning' && event.text) {
            yield {
              type: 'reasoning-delta',
              id: `local-reasoning-${this.modelId}-${stepNumber}`,
              text: event.text,
            } as ModelStreamPart<T>
          } else if (event.type === 'tool-call' && toolCalls.length < MAX_LOCAL_TOOL_CALLS_PER_TURN) {
            toolCalls.push(event)
          } else if (event.type === 'reset') {
            responseText = ''
            toolCalls.length = 0
            yield { type: 'reset' } as ModelStreamPart<T>
          } else if (event.type === 'status') {
            yield { type: 'status', status: event.status as never } as ModelStreamPart<T>
          } else if (event.type === 'metrics') {
            if (event.inputTokens !== undefined) {
              usage.inputTokens = (usage.inputTokens ?? 0) + event.inputTokens
            }
            if (event.outputTokens !== undefined) {
              usage.outputTokens = (usage.outputTokens ?? 0) + event.outputTokens
            }
            if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
              usage.totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
            }
          }
        }

        const adapterRepair = adapter.repairToolCallOutput?.bind(adapter)
        if (toolCalls.length === 0 && visibleTools && hasLocalToolCallMarkup(responseText)) {
          const { calls: recovered } = await repairLocalToolCallsWithRustFallback({
            rawOutput: responseText,
            allowedTools: Object.keys(visibleTools),
            requestId: `local-${this.modelId}-${stepNumber}`,
            maxCalls: MAX_LOCAL_TOOL_CALLS_PER_TURN,
            adapterRepair,
          })
          for (const call of recovered) {
            if (toolCalls.length < MAX_LOCAL_TOOL_CALLS_PER_TURN) toolCalls.push(call)
          }
        }

        if (toolCalls.length === 0) {
          await options.agentLifecycle?.onStepFinish?.({ stepNumber, usage, result: { text: responseText } })
          yield { type: 'finish', finishReason: 'stop', totalUsage: usage } as ModelStreamPart<T>
          await options.agentLifecycle?.onFinish?.({ usage, result: { text: responseText, local: true } })
          return
        }

        const stepCallChunks: Array<{
          type: 'tool-call'
          toolCallId: string
          toolName: string
          input: unknown
          dynamic: boolean
        }> = []
        const stepToolResults: Array<{ toolCallId: string; toolName: string; output: unknown }> = []
        const assistantToolCallParts: Array<{
          type: 'tool-call'
          toolCallId: string
          toolName: string
          input: unknown
        }> = []
        const toolResultParts: Array<{
          type: 'tool-result'
          toolCallId: string
          toolName: string
          output: unknown
        }> = []

        for (const toolCall of toolCalls) {
          const tool = visibleTools?.[toolCall.name] as Tool<unknown, unknown> | undefined
          let parsedArgs = parseRawToolArguments(toolCall.arguments)
          if (typeof parsedArgs === 'string' && parsedArgs.trim()) {
            const { calls: repaired } = await repairLocalToolCallsWithRustFallback({
              rawOutput: `<tool_call>{"name":${JSON.stringify(toolCall.name)},"arguments":${parsedArgs}}</tool_call>`,
              allowedTools: [toolCall.name],
              requestId: toolCall.callId,
              maxCalls: 1,
              adapterRepair,
            })
            const matched = repaired.find((entry) => entry.name === toolCall.name)
            if (matched?.arguments && typeof matched.arguments === 'object') {
              parsedArgs = matched.arguments
            }
          }
          const callChunk = {
            type: 'tool-call' as const,
            toolCallId: toolCall.callId,
            toolName: toolCall.name,
            input: parsedArgs,
            dynamic: !tool,
          }
          stepCallChunks.push(callChunk)
          yield callChunk as ModelStreamPart<T>

          let output: unknown
          let validatedArgs: unknown = parsedArgs
          let toolError: unknown
          try {
            if (!tool?.execute) throw new Error(`local_model_tool_unavailable:${toolCall.name}`)
            const schema = asSchema(tool.inputSchema)
            const validation = await validateAndRepairLocalToolArguments(schema, parsedArgs)
            if (!validation.success) throw validation.error
            validatedArgs = validation.value
            output = await collectToolOutput(
              tool.execute(validatedArgs, {
                toolCallId: toolCall.callId,
                messages: conversation,
                abortSignal: options.signal,
              }),
            )
            stepToolResults.push({ toolCallId: toolCall.callId, toolName: toolCall.name, output })
            yield {
              type: 'tool-result',
              toolCallId: toolCall.callId,
              toolName: toolCall.name,
              input: validatedArgs,
              output,
              dynamic: !tool,
            } as ModelStreamPart<T>
          } catch (error) {
            toolError = error
            output = { error: error instanceof Error ? error.message : String(error) }
            yield {
              type: 'tool-error',
              toolCallId: toolCall.callId,
              toolName: toolCall.name,
              input: validatedArgs,
              error,
              dynamic: !tool,
            } as ModelStreamPart<T>
          }

          const maxToolOutputChars = Math.max(1200, Math.floor(computeLocalContextCharBudget(promptBudgetTokens) * 0.45))
          assistantToolCallParts.push({
            type: 'tool-call',
            toolCallId: toolCall.callId,
            toolName: toolCall.name,
            input: validatedArgs,
          })
          toolResultParts.push({
            type: 'tool-result',
            toolCallId: toolCall.callId,
            toolName: toolCall.name,
            output: truncateToolResultOutputForLocalBudget(output, maxToolOutputChars),
          })
          void toolError
        }

        conversation.push({
          role: 'assistant',
          content: [
            ...(responseText ? [{ type: 'text' as const, text: responseText }] : []),
            ...assistantToolCallParts,
          ],
        } as ModelMessage)
        conversation.push({
          role: 'tool',
          content: toolResultParts,
        } as ModelMessage)
        await options.agentLifecycle?.onStepFinish?.({
          stepNumber,
          usage,
          result: {
            text: responseText,
            toolCalls: stepCallChunks,
            toolResults: stepToolResults,
          },
        })
        stepNumber += 1
      }

      throw new Error(`local_model_agent_step_limit:${maxSteps}`)
    } catch (error) {
      if (options.signal?.aborted) await options.agentLifecycle?.onAbort?.()
      else await options.agentLifecycle?.onError?.(error)
      throw error
    }
  }

  async paint(): Promise<string[]> {
    throw new Error('local_model_image_generation_unsupported')
  }
}

export function resolveLocalEnableThinking(providerOptions?: ProviderOptions): boolean {
  if (!providerOptions) return false
  if (typeof providerOptions.local?.enableThinking === 'boolean') {
    return providerOptions.local.enableThinking
  }
  const google = providerOptions.google?.thinkingConfig
  if (google) {
    if (typeof google.thinkingBudget === 'number') return google.thinkingBudget > 0
    if (typeof google.thinkingLevel === 'string') {
      const level: string = google.thinkingLevel
      return level !== 'minimal' && level !== 'off'
    }
    if (typeof google.includeThoughts === 'boolean') return google.includeThoughts
  }
  const claude = providerOptions.claude?.thinking
  if (claude) return claude.type === 'enabled'
  const openai = providerOptions.openai?.reasoningEffort
  if (openai) return openai !== 'none'
  const openrouter = providerOptions.openrouter?.reasoning
  if (openrouter && typeof openrouter.enabled === 'boolean') return openrouter.enabled
  return false
}

function resolveExplicitLocalContextTokens(model: ProviderModelInfo): number | undefined {
  if (typeof model.contextWindow === 'number' && Number.isFinite(model.contextWindow) && model.contextWindow >= 512) {
    return Math.min(Math.round(model.contextWindow), 8192)
  }
  const ekv = model.modelId.match(/ekv(\d{3,5})/i)
  if (ekv) {
    const parsed = Number.parseInt(ekv[1], 10)
    if (Number.isFinite(parsed) && parsed >= 512) return Math.min(parsed, 8192)
  }
  return undefined
}

const GIB = 1024 * 1024 * 1024

export function clampLocalContextTokensByDeviceRam(tokens: number, deviceRamBytes?: number): number {
  if (typeof deviceRamBytes !== 'number' || !Number.isFinite(deviceRamBytes) || deviceRamBytes <= 0) {
    return tokens
  }
  const ramCeiling = deviceRamBytes < 6 * GIB ? 2048 : deviceRamBytes < 8 * GIB ? 4096 : 8192
  return Math.min(tokens, ramCeiling)
}

function resolveLocalPromptBudgetTokens(model: ProviderModelInfo): number {
  return (
    resolveExplicitLocalContextTokens(model) ??
    (isSubOneBillionModel(model.modelId) ? SUB_1B_LOCAL_CONTEXT_TOKENS : DEFAULT_LOCAL_CONTEXT_TOKENS)
  )
}

function filterTools<T extends ToolSet>(tools: T | undefined, activeTools?: string[]): T | undefined {
  if (!tools) return undefined
  const entries = activeTools?.length
    ? Object.entries(tools).filter(([name]) => activeTools.includes(name))
    : Object.entries(tools)
  if (entries.length === 0) return undefined
  return Object.fromEntries(entries) as T
}

function collectUsedToolNames(messages: ModelMessage[]): Set<string> {
  const used = new Set<string>()
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (!part || typeof part !== 'object') continue
      const item = part as Record<string, unknown>
      if ((item.type === 'tool-call' || item.type === 'tool-result') && typeof item.toolName === 'string') {
        used.add(item.toolName)
      }
    }
  }
  return used
}

function setPinnedSessionTools(cacheKey: string, names: string[]): void {
  sessionPinnedToolNames.delete(cacheKey)
  sessionPinnedToolNames.set(cacheKey, names)
  if (sessionPinnedToolNames.size > MAX_CACHED_SYSTEM_SESSIONS) {
    const oldestKey = sessionPinnedToolNames.keys().next().value
    if (oldestKey !== undefined) sessionPinnedToolNames.delete(oldestKey)
  }
}

function limitToolsForLocalModel<T extends ToolSet>(
  tools: T | undefined,
  messages: ModelMessage[],
  model: ProviderModelInfo,
  agentMode: boolean,
  sessionId?: string,
): T | undefined {
  if (!tools) return undefined
  const entries = Object.entries(tools)
  if (entries.length === 0) return undefined

  const maxTools = isSubOneBillionModel(model.modelId)
    ? 1
    : agentMode
      ? MAX_LOCAL_AGENT_TOOLS
      : MAX_LOCAL_CHAT_TOOLS

  if (entries.length <= maxTools) {
    // Keep tool key ordering deterministic across turns so native KV-cache tool signatures match.
    return Object.fromEntries([...entries].sort(([left], [right]) => left.localeCompare(right))) as T
  }

  const latestUserText = [...messages]
    .reverse()
    .find((message) => message.role === 'user')
  const query = modelMessageText(latestUserText || ({ role: 'user', content: '' } as ModelMessage)).toLowerCase()
  const scored = entries.map(([name, definition], index) => ({
    name,
    definition,
    index,
    score: localToolRelevance(name, definition, query),
  }))

  const cacheKey = sessionId ? `${model.modelId}:${sessionId}:${agentMode ? 'agent' : 'chat'}` : undefined
  const entryMap = new Map(entries)
  const usedInConversation = collectUsedToolNames(messages)

  if (cacheKey) {
    const cachedNames = sessionPinnedToolNames.get(cacheKey)
    if (cachedNames?.length) {
      const validPinned = cachedNames.filter((name) => entryMap.has(name))
      const pinnedSet = new Set(validPinned)
      const explicitSwapThreshold = maxTools === 1 ? 250 : 10_000
      const hasExplicitUnpinnedMatch = scored.some(
        (item) => !pinnedSet.has(item.name) && item.score >= explicitSwapThreshold,
      )
      const hasMissingUsedTool = [...usedInConversation].some(
        (name) => entryMap.has(name) && !pinnedSet.has(name),
      )

      if (validPinned.length === maxTools && !hasExplicitUnpinnedMatch && !hasMissingUsedTool) {
        // Reuse the exact pinned tool subset across turns so native toolsSignature stays stable
        // and LiteRT-LM preserves the conversation KV cache.
        const sortedPinned = [...validPinned].sort((left, right) => left.localeCompare(right))
        setPinnedSessionTools(cacheKey, sortedPinned)
        return Object.fromEntries(
          sortedPinned.flatMap((name) => {
            const definition = entryMap.get(name)
            return definition !== undefined ? ([[name, definition]] as const) : []
          }),
        ) as T
      }

      if (validPinned.length > 0) {
        const chosenNames: string[] = []
        const addName = (name: string) => {
          if (chosenNames.length < maxTools && entryMap.has(name) && !chosenNames.includes(name)) {
            chosenNames.push(name)
          }
        }
        // 1. Honor explicit user requests for a specific tool first.
        for (const item of [...scored]
          .filter((candidate) => candidate.score >= explicitSwapThreshold)
          .sort((left, right) => right.score - left.score || left.index - right.index)) {
          addName(item.name)
        }
        // 2. Keep tools already called in this conversation and previously pinned session tools.
        for (const name of usedInConversation) addName(name)
        for (const name of validPinned) addName(name)
        // 3. Fill any remaining slots by relevance.
        for (const item of [...scored].sort((left, right) => right.score - left.score || left.index - right.index)) {
          addName(item.name)
        }
        chosenNames.sort((left, right) => left.localeCompare(right))
        setPinnedSessionTools(cacheKey, chosenNames)
        return Object.fromEntries(
          chosenNames.flatMap((name) => {
            const definition = entryMap.get(name)
            return definition !== undefined ? ([[name, definition]] as const) : []
          }),
        ) as T
      }
    }
  }

  const ranked = [...scored]
    .sort((left, right) => {
      const leftUsed = usedInConversation.has(left.name) ? 1 : 0
      const rightUsed = usedInConversation.has(right.name) ? 1 : 0
      return rightUsed - leftUsed || right.score - left.score || left.index - right.index
    })
    .slice(0, maxTools)
    .sort((left, right) => left.name.localeCompare(right.name))
  if (cacheKey) {
    setPinnedSessionTools(
      cacheKey,
      ranked.map((item) => item.name),
    )
  }
  return Object.fromEntries(ranked.map(({ name, definition }) => [name, definition])) as T
}

function localToolRelevance(name: string, definition: unknown, query: string): number {
  const normalizedName = name.toLowerCase()
  let score = query.includes(normalizedName) ? 10_000 : 0
  const nameTokens = normalizedName.split(/[^a-z0-9\u4e00-\u9fff]+/).filter((token) => token.length >= 2)
  for (const token of nameTokens) if (query.includes(token)) score += 250

  const description =
    definition && typeof definition === 'object' && 'description' in definition
      ? String((definition as { description?: unknown }).description || '').toLowerCase()
      : ''
  for (const token of description.split(/[^a-z0-9\u4e00-\u9fff]+/).filter((token) => token.length >= 3)) {
    if (query.includes(token)) score += 10
  }
  return score
}

async function collectToolOutput(value: unknown): Promise<unknown> {
  const resolved = await value
  if (!resolved || typeof resolved !== 'object' || !(Symbol.asyncIterator in resolved)) return resolved
  const outputs: unknown[] = []
  for await (const item of resolved as AsyncIterable<unknown>) outputs.push(item)
  return outputs.length <= 1 ? outputs[0] : outputs
}

function hasLocalToolCallMarkup(text: string): boolean {
  const lower = text.toLowerCase()
  if (lower.includes('<tool_call>') || lower.includes('<start_function_call>') || lower.includes('<|call>')) return true
  if (
    text.includes('```') &&
    /"?name"?\s*:/.test(text) &&
    /"?(?:arguments|parameters|args)"?\s*:/.test(text)
  ) {
    return true
  }
  return false
}

function sameToolNameSelection(left?: readonly string[], right?: readonly string[]): boolean {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function computeLocalContextCharBudget(maxContextTokens: number): number {
  const promptTokenBudget = Math.max(512, Math.floor(maxContextTokens * 0.75))
  return Math.floor(promptTokenBudget * CHARS_PER_TOKEN_BUDGET)
}

function buildSubOneBillionSystemPrompt(original: string, toolMode: boolean): string {
  const identity = original.match(/你是([^。\n_]{1,32})/)?.[1]?.trim() || 'Yachiyo'
  return toolMode
    ? [
        `You are ${identity}, a tool-using on-device agent.`,
        'Follow the latest user instruction directly.',
        'When a provided tool can fulfill the request, call the single visible tool with valid arguments.',
        'Never invent tool results. After the app returns a tool result, use it in a concise final answer.',
      ].join(' ')
    : [
        `You are ${identity}, a calm and accurate assistant.`,
        'Follow the latest user instruction directly and answer in the language the user requests.',
        'Always return visible plain text. Never answer with only whitespace or Markdown fences.',
        'Be concise because you are running as a small on-device model.',
      ].join(' ')
}

function hasStructuredNonTextParts(messages: ModelMessage[]): boolean {
  for (const message of messages) {
    if (message.role === 'system' || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (!part || typeof part !== 'object') continue
      if ((part as { type?: unknown }).type !== 'text') return true
    }
  }
  return false
}

function normalizeRustMessageRole(role: string): ModelMessage['role'] {
  const normalized = role.trim().toLowerCase()
  if (normalized === 'system' || normalized === 'user' || normalized === 'assistant' || normalized === 'tool') {
    return normalized
  }
  if (normalized === 'model') return 'assistant'
  return 'user'
}

function attachExtractedMemoryToLatestUser(messages: ModelMessage[], memoryContext: string): ModelMessage[] {
  const trimmedMemory = memoryContext.trim()
  if (!trimmedMemory) return messages
  const memoryBlock = `<relevant_long_term_memory>\n${trimmedMemory}\n</relevant_long_term_memory>`
  const next = [...messages]
  for (let index = next.length - 1; index >= 0; index -= 1) {
    const candidate = next[index]
    if (candidate.role !== 'user') continue
    if (typeof candidate.content === 'string') {
      if (candidate.content.includes(memoryBlock)) return next
      next[index] = {
        ...candidate,
        content: candidate.content.trim() ? `${memoryBlock}\n\n${candidate.content}` : memoryBlock,
      } as ModelMessage
      return next
    }
    if (Array.isArray(candidate.content)) {
      const combinedText = modelMessageText(candidate)
      if (combinedText.includes(memoryBlock)) return next
      next[index] = {
        ...candidate,
        content: [{ type: 'text', text: memoryBlock }, ...candidate.content],
      } as ModelMessage
      return next
    }
  }
  return next
}

async function buildRustLocalToolSpecs(tools: ToolSet | undefined): Promise<RustLocalToolSpec[]> {
  if (!tools) return []
  const entries = Object.entries(tools)
  if (entries.length === 0) return []
  return Promise.all(
    entries.map(async ([name, definition]) => {
      const description =
        definition && typeof definition === 'object' && 'description' in definition && typeof definition.description === 'string'
          ? definition.description
          : undefined
      let inputSchema: Record<string, unknown> | undefined
      if (definition && typeof definition === 'object' && 'inputSchema' in definition && definition.inputSchema) {
        try {
          const rawSchema = await Promise.resolve(asSchema(definition.inputSchema).jsonSchema)
          if (rawSchema && typeof rawSchema === 'object' && !Array.isArray(rawSchema)) {
            const { $schema: _ignored, ...rest } = rawSchema as Record<string, unknown>
            inputSchema = rest
          }
        } catch {
          inputSchema = undefined
        }
      }
      return {
        name,
        ...(description !== undefined ? { description } : {}),
        ...(inputSchema !== undefined ? { inputSchema } : {}),
      }
    }),
  )
}

function isValidRustStabilizeResult(value: unknown): value is RustLocalPromptStabilizeResult {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    Array.isArray(record.messages) &&
    typeof record.systemPrompt === 'string' &&
    typeof record.turn1Hash === 'string' &&
    typeof record.toolsSignature === 'string' &&
    Array.isArray(record.pinnedToolNames)
  )
}

function setCachedSessionSystemPrompt(
  modelId: string,
  sessionId: string,
  staticFingerprint: string,
  prompt: string,
  turn1Hash?: string,
): void {
  const cacheKey = `${modelId}:${sessionId}`
  sessionStableSystemPrompts.delete(cacheKey)
  sessionStableSystemPrompts.set(cacheKey, { staticFingerprint, prompt, turn1Hash })
  if (sessionStableSystemPrompts.size > MAX_CACHED_SYSTEM_SESSIONS) {
    const oldestKey = sessionStableSystemPrompts.keys().next().value
    if (oldestKey !== undefined) sessionStableSystemPrompts.delete(oldestKey)
  }
}

/**
 * Strangler-Fig prompt stabilizer: delegates KV-cache prompt compaction, volatile memory
 * extraction, Turn-1 hashing, user-first trimming, and tool pinning to `yachiyo-local-ipc`
 * inside `libyachiyo_core.so` when loaded on Android, falling back identically to TS otherwise.
 */
export async function stabilizeLocalConversationWithRustFallback<T extends ToolSet>(input: {
  messages: ModelMessage[]
  model: ProviderModelInfo
  maxContextTokens: number
  candidateTools: T | undefined
  agentMode: boolean
  enableThinking: boolean
  sessionId?: string
}): Promise<StabilizedLocalConversationResult<T>> {
  const tsFallback = (): StabilizedLocalConversationResult<T> => {
    const pinnedTools = limitToolsForLocalModel(
      input.candidateTools,
      input.messages,
      input.model,
      input.agentMode,
      input.sessionId,
    )
    const toolOverheadChars = estimateLocalToolOverheadChars(
      pinnedTools,
      computeLocalContextCharBudget(input.maxContextTokens),
    )
    const preparedMessages = prepareLocalConversation(
      input.messages,
      input.model,
      input.maxContextTokens,
      input.sessionId,
      toolOverheadChars,
    )
    return {
      messages: preparedMessages,
      tools: pinnedTools,
      usedRustCore: false,
    }
  }

  if (!(await isRustCoreAvailable('localIpc').catch(() => false))) {
    return tsFallback()
  }

  try {
    const sub1b = isSubOneBillionModel(input.model.modelId)
    const toolMode = input.model.capabilities?.includes('tool_use') || false
    const preprocessedMessages = sub1b
      ? input.messages.map((message) => {
          if (message.role !== 'system') return message
          return {
            ...message,
            content: buildSubOneBillionSystemPrompt(modelMessageText(message), toolMode),
          } as ModelMessage
        })
      : input.messages

    const rawSystemText = preprocessedMessages
      .filter((message) => message.role === 'system')
      .map((message) => modelMessageText(message).trim())
      .filter(Boolean)
      .join('\n\n')
    const staticFingerprint = rawSystemText.replace(VOLATILE_MEMORY_BLOCK_RE, '').replace(/\s+/g, ' ').trim()

    const hasStructured = hasStructuredNonTextParts(preprocessedMessages)
    const rustMessages: RustLocalChatMessage[] = preprocessedMessages.map((message) => {
      if (message.role === 'system') {
        return { role: 'system', content: modelMessageText(message) }
      }
      const usedTools = collectUsedToolNames([message])
      const firstToolName = usedTools.values().next().value
      return {
        role: message.role,
        content: hasStructured ? rustBudgetContentText(message) : modelMessageText(message),
        ...(firstToolName ? { name: firstToolName } : {}),
      }
    })

    const maxTools = sub1b ? 1 : input.agentMode ? MAX_LOCAL_AGENT_TOOLS : MAX_LOCAL_CHAT_TOOLS
    const rustTools = await buildRustLocalToolSpecs(input.candidateTools)
    const rustResult = await yachiyoRustCoreNative.localStabilizePrompt({
      messages: rustMessages,
      tools: rustTools,
      modelFamily: input.model.modelId,
      maxSystemChars: MAX_LOCAL_SYSTEM_PROMPT_CHARS,
      maxContextChars: computeLocalContextCharBudget(input.maxContextTokens),
      maxTools,
      suppressThinking: !input.enableThinking,
    })

    if (!isValidRustStabilizeResult(rustResult)) {
      return tsFallback()
    }
    if (preprocessedMessages.length > 0 && rustResult.messages.length === 0) {
      return tsFallback()
    }

    if (input.sessionId && rustResult.systemPrompt) {
      setCachedSessionSystemPrompt(
        input.model.modelId,
        input.sessionId,
        staticFingerprint,
        rustResult.systemPrompt,
        rustResult.turn1Hash || undefined,
      )
    }

    let finalMessages: ModelMessage[]
    if (!hasStructuredNonTextParts(preprocessedMessages)) {
      finalMessages = rustResult.messages.map(
        (message) =>
          ({
            role: normalizeRustMessageRole(message.role),
            content: typeof message.content === 'string' ? message.content : '',
          }) as ModelMessage,
      )
    } else {
      const historyMessages = preprocessedMessages.filter((message) => message.role !== 'system')
      const trimCount = Math.max(
        0,
        Math.min(
          typeof rustResult.trimmedMessageCount === 'number' && Number.isFinite(rustResult.trimmedMessageCount)
            ? Math.floor(rustResult.trimmedMessageCount)
            : 0,
          Math.max(0, historyMessages.length - 1),
        ),
      )
      const keptHistory = historyMessages.slice(trimCount)
      while (keptHistory.length > 1 && keptHistory[0].role !== 'user') {
        keptHistory.shift()
      }
      const withMemory = rustResult.extractedMemoryContext
        ? attachExtractedMemoryToLatestUser(keptHistory, rustResult.extractedMemoryContext)
        : keptHistory
      const systemEntries: ModelMessage[] = rustResult.systemPrompt
        ? [{ role: 'system', content: rustResult.systemPrompt } as ModelMessage]
        : []
      finalMessages = trimConversationToContextBudget([...systemEntries, ...withMemory], input.maxContextTokens)
    }

    let pinnedTools: T | undefined
    if (input.candidateTools) {
      const candidateEntries = Object.entries(input.candidateTools)
      if (candidateEntries.length > 0) {
        const entryMap = new Map(candidateEntries)
        const validPinnedNames = [
          ...new Set(
            rustResult.pinnedToolNames.filter(
              (name): name is string => typeof name === 'string' && entryMap.has(name),
            ),
          ),
        ]
          .slice(0, maxTools)
          .sort((left, right) => left.localeCompare(right))

        if (validPinnedNames.length > 0) {
          if (input.sessionId) {
            const cacheKey = `${input.model.modelId}:${input.sessionId}:${input.agentMode ? 'agent' : 'chat'}`
            setPinnedSessionTools(cacheKey, validPinnedNames)
          }
          pinnedTools = Object.fromEntries(
            validPinnedNames.flatMap((name) => {
              const definition = entryMap.get(name)
              return definition !== undefined ? ([[name, definition]] as const) : []
            }),
          ) as T
        } else {
          pinnedTools = limitToolsForLocalModel(
            input.candidateTools,
            finalMessages,
            input.model,
            input.agentMode,
            input.sessionId,
          )
        }
      }
    }

    const rustToolOverhead = estimateLocalToolOverheadChars(
      pinnedTools,
      computeLocalContextCharBudget(input.maxContextTokens),
    )
    finalMessages = trimConversationToContextBudget(finalMessages, input.maxContextTokens, rustToolOverhead)

    return {
      messages: finalMessages,
      tools: pinnedTools,
      turn1Hash: rustResult.turn1Hash || undefined,
      toolsSignature: rustResult.toolsSignature || undefined,
      usedRustCore: true,
    }
  } catch {
    return tsFallback()
  }
}

function boundedLocalRequestId(requestId?: string): string {
  const trimmed = requestId?.trim() || ''
  return VALID_LOCAL_REQUEST_ID_RE.test(trimmed) ? trimmed : 'local'
}

function repairMalformedJsonText(input: string): string {
  let out = ''
  let inDouble = false
  let inSingle = false
  let escaped = false
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (inDouble) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (escaped) {
        out += ch === "'" ? "'" : `\\${ch}`
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === "'") {
        out += '"'
        inSingle = false
      } else if (ch === '"') {
        out += '\\"'
      } else {
        out += ch
      }
      continue
    }
    if (ch === '"') {
      inDouble = true
      out += ch
      continue
    }
    if (ch === "'") {
      inSingle = true
      out += '"'
      continue
    }
    if (ch === ',') {
      let lookahead = i + 1
      while (lookahead < input.length && /\s/.test(input[lookahead])) lookahead += 1
      if (lookahead < input.length && (input[lookahead] === '}' || input[lookahead] === ']')) {
        continue
      }
    }
    out += ch
  }
  return out
    .replace(/\bTrue\b/g, 'true')
    .replace(/\bFalse\b/g, 'false')
    .replace(/\bNone\b/g, 'null')
}

function parseTolerantJsonValue(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const unfenced = trimmed.replace(/^```(?:json|tool[_-]call)?\s*/i, '').replace(/\s*```$/, '').trim()
  const repaired = repairMalformedJsonText(unfenced)
  const candidates = [unfenced, repaired]
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate)
    } catch {
      // Try next tolerant candidate.
    }
  }
  return undefined
}

function extractTsToolCallFromJson(
  item: unknown,
  allowedSet: Set<string>,
  reqId: string,
  callIndex: number,
): RepairedLocalToolCall | undefined {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
  const obj = item as Record<string, unknown>
  const name = typeof obj.name === 'string' ? obj.name.trim() : ''
  if (!VALID_LOCAL_TOOL_NAME_RE.test(name) || !allowedSet.has(name)) return undefined

  const rawArgs = obj.arguments ?? obj.parameters ?? obj.args
  let argsRecord: Record<string, unknown>
  if (rawArgs == null) {
    argsRecord = {}
  } else if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (!trimmed) {
      argsRecord = {}
    } else {
      const parsed = parseTolerantJsonValue(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
      argsRecord = parsed as Record<string, unknown>
    }
  } else if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    argsRecord = rawArgs as Record<string, unknown>
  } else {
    return undefined
  }

  const rawId = obj.call_id ?? obj.callId ?? obj.id
  const callId =
    typeof rawId === 'string' && VALID_LOCAL_CALL_ID_RE.test(rawId) ? rawId : `${reqId}-tool-${callIndex}`

  return { callId, name, arguments: argsRecord }
}

const GEMMA4_STRING_DELIMITER = '<|"|>'

function findMatchingBracketEnd(
  source: string,
  openIndex: number,
  openChar: '{' | '[',
  closeChar: '}' | ']',
): number {
  let depth = 0
  let cursor = openIndex
  while (cursor < source.length) {
    if (source.startsWith(GEMMA4_STRING_DELIMITER, cursor)) {
      const end = source.indexOf(GEMMA4_STRING_DELIMITER, cursor + GEMMA4_STRING_DELIMITER.length)
      if (end < 0) return -1
      cursor = end + GEMMA4_STRING_DELIMITER.length
      continue
    }
    if (source.startsWith('<escape>', cursor)) {
      const after = cursor + '<escape>'.length
      const endSame = source.indexOf('<escape>', after)
      const endXml = source.indexOf('</escape>', after)
      if (endSame >= 0 && (endXml < 0 || endSame <= endXml)) {
        cursor = endSame + '<escape>'.length
        continue
      }
      if (endXml >= 0) {
        cursor = endXml + '</escape>'.length
        continue
      }
      return -1
    }
    const ch = source[cursor]
    if (ch === '"' || ch === "'") {
      const quote = ch
      cursor += 1
      while (cursor < source.length) {
        if (source[cursor] === '\\') {
          cursor += 2
          continue
        }
        if (source[cursor] === quote) {
          cursor += 1
          break
        }
        cursor += 1
      }
      continue
    }
    if (ch === openChar) depth += 1
    else if (ch === closeChar) {
      depth -= 1
      if (depth === 0) return cursor
    }
    cursor += 1
  }
  return -1
}

function parseGemmaArgValueTs(source: string, start: number): { value: unknown; next: number } | undefined {
  let cursor = start
  while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1
  if (cursor >= source.length) return undefined

  if (source.startsWith(GEMMA4_STRING_DELIMITER, cursor)) {
    const contentStart = cursor + GEMMA4_STRING_DELIMITER.length
    const end = source.indexOf(GEMMA4_STRING_DELIMITER, contentStart)
    if (end < 0) return undefined
    return { value: source.slice(contentStart, end), next: end + GEMMA4_STRING_DELIMITER.length }
  }

  if (source.startsWith('<escape>', cursor)) {
    const contentStart = cursor + '<escape>'.length
    const endSame = source.indexOf('<escape>', contentStart)
    const endXml = source.indexOf('</escape>', contentStart)
    if (endSame >= 0 && (endXml < 0 || endSame <= endXml)) {
      return { value: source.slice(contentStart, endSame), next: endSame + '<escape>'.length }
    }
    if (endXml >= 0) {
      return { value: source.slice(contentStart, endXml), next: endXml + '</escape>'.length }
    }
    return undefined
  }

  if (source[cursor] === '{') {
    const close = findMatchingBracketEnd(source, cursor, '{', '}')
    if (close < 0) return undefined
    const nested = parseFunctionGemmaArgsTs(source.slice(cursor + 1, close))
    if (!nested) return undefined
    return { value: nested, next: close + 1 }
  }

  if (source[cursor] === '[') {
    const close = findMatchingBracketEnd(source, cursor, '[', ']')
    if (close < 0) return undefined
    const body = source.slice(cursor + 1, close)
    const items: unknown[] = []
    let itemCursor = 0
    while (itemCursor < body.length) {
      while (itemCursor < body.length && (body[itemCursor] === ',' || /\s/.test(body[itemCursor]))) itemCursor += 1
      if (itemCursor >= body.length) break
      const parsedItem = parseGemmaArgValueTs(body, itemCursor)
      if (!parsedItem) return undefined
      items.push(parsedItem.value)
      itemCursor = parsedItem.next
      while (itemCursor < body.length && /\s/.test(body[itemCursor])) itemCursor += 1
      if (itemCursor < body.length && body[itemCursor] !== ',') return undefined
    }
    return { value: items, next: close + 1 }
  }

  let depth = 0
  let inDouble = false
  let inSingle = false
  let escaped = false
  let end = source.length
  for (let i = cursor; i < source.length; i += 1) {
    if (!inDouble && !inSingle && source.startsWith(GEMMA4_STRING_DELIMITER, i)) {
      const delimEnd = source.indexOf(GEMMA4_STRING_DELIMITER, i + GEMMA4_STRING_DELIMITER.length)
      if (delimEnd < 0) return undefined
      i = delimEnd + GEMMA4_STRING_DELIMITER.length - 1
      continue
    }
    const ch = source[i]
    if (inDouble) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === "'") inSingle = false
      continue
    }
    if (ch === '"') inDouble = true
    else if (ch === "'") inSingle = true
    else if (ch === '{' || ch === '[') depth += 1
    else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1)
    else if (ch === ',' && depth === 0) {
      end = i
      break
    }
  }
  const rawVal = source.slice(cursor, end).trim()
  if (!rawVal) return undefined
  const parsed = parseTolerantJsonValue(rawVal)
  if (parsed === undefined) return undefined
  return { value: parsed, next: end }
}

function parseFunctionGemmaArgsTs(input: string): Record<string, unknown> | undefined {
  const value = input.trim()
  const result: Record<string, unknown> = {}
  let cursor = 0
  while (cursor < value.length) {
    while (cursor < value.length && (value[cursor] === ',' || /\s/.test(value[cursor]))) cursor += 1
    if (cursor >= value.length) break
    const colon = value.indexOf(':', cursor)
    if (colon < 0) return undefined
    let key = value.slice(cursor, colon).trim()
    if (
      key.startsWith(GEMMA4_STRING_DELIMITER) &&
      key.endsWith(GEMMA4_STRING_DELIMITER) &&
      key.length > GEMMA4_STRING_DELIMITER.length * 2
    ) {
      key = key.slice(GEMMA4_STRING_DELIMITER.length, -GEMMA4_STRING_DELIMITER.length).trim()
    } else if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
      key = key.slice(1, -1).trim()
    }
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(key)) return undefined
    const parsed = parseGemmaArgValueTs(value, colon + 1)
    if (!parsed) return undefined
    result[key] = parsed.value
    cursor = parsed.next
    while (cursor < value.length && /\s/.test(value[cursor])) cursor += 1
    if (cursor < value.length && value[cursor] !== ',') return undefined
  }
  return result
}

function resolveAllowedGemmaToolName(rawName: string, allowedSet: Set<string>): string | undefined {
  const trimmed = rawName.trim()
  if (allowedSet.has(trimmed)) return trimmed
  if (trimmed.startsWith('default_api:')) {
    const unqualified = trimmed.slice('default_api:'.length)
    if (allowedSet.has(unqualified)) return unqualified
  }
  return undefined
}

function extractGemmaStyleCallsTs(
  rawOutput: string,
  openTag: string,
  closeTag: string,
  allowUnclosedCloseTag: boolean,
  allowedSet: Set<string>,
  reqId: string,
  calls: RepairedLocalToolCall[],
  cap: number,
): void {
  const lower = rawOutput.toLowerCase()
  const openLower = openTag.toLowerCase()
  const closeLower = closeTag.toLowerCase()
  let searchFrom = 0
  while (calls.length < cap) {
    const pos = lower.indexOf(openLower, searchFrom)
    if (pos < 0) break
    let cursor = pos + openTag.length
    while (cursor < rawOutput.length && /\s/.test(rawOutput[cursor])) cursor += 1
    const headerMatch = /^call:([A-Za-z0-9._:-]{1,120})\s*\{/i.exec(rawOutput.slice(cursor))
    if (!headerMatch) {
      searchFrom = pos + openTag.length
      continue
    }
    const braceStart = cursor + headerMatch[0].length - 1
    const braceEnd = findMatchingBracketEnd(rawOutput, braceStart, '{', '}')
    if (braceEnd < 0) {
      searchFrom = pos + openTag.length
      continue
    }
    let afterBrace = braceEnd + 1
    while (afterBrace < rawOutput.length && /\s/.test(rawOutput[afterBrace])) afterBrace += 1
    const hasCloseTag = lower.startsWith(closeLower, afterBrace)
    if (!hasCloseTag && !(allowUnclosedCloseTag && afterBrace >= rawOutput.length)) {
      searchFrom = braceEnd + 1
      continue
    }
    const resolvedName = resolveAllowedGemmaToolName(headerMatch[1], allowedSet)
    if (resolvedName) {
      const args = parseFunctionGemmaArgsTs(rawOutput.slice(braceStart + 1, braceEnd))
      if (args) {
        calls.push({ callId: `${reqId}-tool-${calls.length + 1}`, name: resolvedName, arguments: args })
      }
    }
    searchFrom = hasCloseTag ? afterBrace + closeTag.length : braceEnd + 1
  }
}

/** Pure-TS fallback matching `yachiyo-local-ipc::repair_tool_calls` for multi-tool repair when `.so` is absent. */
export function repairLocalToolCallsTs(
  rawOutput: string,
  allowedTools: string[],
  requestId?: string,
  maxCalls = MAX_LOCAL_TOOL_CALLS_PER_TURN,
): RepairedLocalToolCall[] {
  if (!rawOutput.trim() || allowedTools.length === 0) return []
  const allowedSet = new Set(allowedTools.map((name) => name.trim()).filter(Boolean))
  if (allowedSet.size === 0) return []
  const cap = Math.max(1, Math.min(maxCalls, MAX_LOCAL_TOOL_CALLS_PER_TURN))
  const reqId = boundedLocalRequestId(requestId)
  const calls: RepairedLocalToolCall[] = []

  // Pass 1: <tool_call>...</tool_call> (including unclosed trailing tag).
  const xmlRe = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/gi
  let xmlMatch = xmlRe.exec(rawOutput)
  while (xmlMatch && calls.length < cap) {
    const parsed = parseTolerantJsonValue(xmlMatch[1])
    const candidates = Array.isArray(parsed) ? parsed : parsed !== undefined ? [parsed] : []
    for (const candidate of candidates) {
      if (calls.length >= cap) break
      const extracted = extractTsToolCallFromJson(candidate, allowedSet, reqId, calls.length + 1)
      if (extracted) calls.push(extracted)
    }
    xmlMatch = xmlRe.exec(rawOutput)
  }
  if (calls.length > 0) return calls

  // Pass 2: FunctionGemma <start_function_call>call:NAME{...}<end_function_call>
  // and Gemma 4 native <|call>call:NAME{...}<call|> (with <|"|> string delimiters).
  extractGemmaStyleCallsTs(rawOutput, '<start_function_call>', '<end_function_call>', false, allowedSet, reqId, calls, cap)
  if (calls.length > 0) return calls

  extractGemmaStyleCallsTs(rawOutput, '<|call>', '<call|>', true, allowedSet, reqId, calls, cap)
  if (calls.length > 0) return calls

  // Pass 3: Standalone Markdown fenced JSON tool call block.
  const fenceRe = /```(?:json|tool[_-]call)?\s*\r?\n([\s\S]*?)```/gi
  let fenceMatch = fenceRe.exec(rawOutput)
  while (fenceMatch && calls.length < cap) {
    const parsed = parseTolerantJsonValue(fenceMatch[1])
    const candidates = Array.isArray(parsed) ? parsed : parsed !== undefined ? [parsed] : []
    for (const candidate of candidates) {
      if (calls.length >= cap) break
      if (
        !candidate ||
        typeof candidate !== 'object' ||
        Array.isArray(candidate) ||
        !('arguments' in candidate || 'parameters' in candidate || 'args' in candidate)
      ) {
        continue
      }
      const extracted = extractTsToolCallFromJson(candidate, allowedSet, reqId, calls.length + 1)
      if (extracted) calls.push(extracted)
    }
    fenceMatch = fenceRe.exec(rawOutput)
  }
  return calls
}

function normalizeRepairedToolCalls(
  rawCalls: Array<{ callId: string; name: string; arguments: unknown }>,
  allowedSet: Set<string>,
  reqId: string,
  cap: number,
): RepairedLocalToolCall[] {
  const normalized: RepairedLocalToolCall[] = []
  for (const entry of rawCalls) {
    if (normalized.length >= cap) break
    if (!entry || typeof entry.name !== 'string' || !allowedSet.has(entry.name)) continue
    const args =
      entry.arguments && typeof entry.arguments === 'object' && !Array.isArray(entry.arguments)
        ? (entry.arguments as Record<string, unknown>)
        : {}
    const callId =
      typeof entry.callId === 'string' && VALID_LOCAL_CALL_ID_RE.test(entry.callId)
        ? entry.callId
        : `${reqId}-tool-${normalized.length + 1}`
    normalized.push({ callId, name: entry.name, arguments: args })
  }
  return normalized
}

/**
 * Strangler-Fig tool-call repair: uses the adapter repair hook or `yachiyoRustCoreNative.localRepairToolCalls`
 * when Rust Core `localIpc` is loaded on Android, falling back identically to `repairLocalToolCallsTs`.
 */
export async function repairLocalToolCallsWithRustFallback(input: {
  rawOutput: string
  allowedTools: string[]
  requestId?: string
  maxCalls?: number
  adapterRepair?: LocalInferenceAdapter['repairToolCallOutput']
}): Promise<{ calls: RepairedLocalToolCall[]; usedRustCore: boolean }> {
  if (!input.rawOutput.trim() || input.allowedTools.length === 0) {
    return { calls: [], usedRustCore: false }
  }
  const allowedList = [...new Set(input.allowedTools.map((name) => name.trim()).filter(Boolean))]
  const allowedSet = new Set(allowedList)
  if (allowedSet.size === 0) {
    return { calls: [], usedRustCore: false }
  }
  const cap = Math.max(1, Math.min(input.maxCalls ?? MAX_LOCAL_TOOL_CALLS_PER_TURN, MAX_LOCAL_TOOL_CALLS_PER_TURN))
  const reqId = boundedLocalRequestId(input.requestId)

  let adapterSucceeded = false
  if (input.adapterRepair) {
    try {
      const adapterCalls = await input.adapterRepair({
        rawOutput: input.rawOutput,
        allowedTools: allowedList,
        requestId: input.requestId,
        maxCalls: cap,
      })
      adapterSucceeded = true
      const normalized = normalizeRepairedToolCalls(adapterCalls, allowedSet, reqId, cap)
      if (normalized.length > 0) {
        return { calls: normalized, usedRustCore: true }
      }
    } catch {
      adapterSucceeded = false
    }
  }

  if (!adapterSucceeded && (await isRustCoreAvailable('localIpc').catch(() => false))) {
    try {
      const rustResult = await yachiyoRustCoreNative.localRepairToolCalls({
        rawOutput: input.rawOutput,
        allowedTools: allowedList,
        requestId: input.requestId,
        maxCalls: cap,
      })
      if (rustResult && Array.isArray(rustResult.events)) {
        const rustCalls = rustResult.events
          .filter((event): event is Extract<RustLocalParsedEvent, { type: 'toolCall' }> => event.type === 'toolCall')
          .map((event) => ({
            callId: event.callId,
            name: event.name,
            arguments: event.arguments,
          }))
        const normalized = normalizeRepairedToolCalls(rustCalls, allowedSet, reqId, cap)
        if (normalized.length > 0 || !input.rawOutput.toLowerCase().includes('<|call>')) {
          return {
            calls: normalized,
            usedRustCore: true,
          }
        }
      }
    } catch {
      // Fall through cleanly to pure-TS repair fallback below.
    }
  }

  return {
    calls: repairLocalToolCallsTs(input.rawOutput, allowedList, input.requestId, cap),
    usedRustCore: false,
  }
}

function parseRawToolArguments(raw: unknown): unknown {
  if (raw == null) return {}
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trim()
  if (!trimmed) return {}
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const candidates = [unfenced, unfenced.replace(/,\s*([}\]])/g, '$1')]
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate)
    } catch {
      // Fall through to next safe repair candidate.
    }
  }
  return raw
}

function coerceRecordToJsonSchema(
  value: Record<string, unknown>,
  jsonSchema: unknown,
): Record<string, unknown> | undefined {
  if (!jsonSchema || typeof jsonSchema !== 'object' || !('properties' in jsonSchema)) return undefined
  const properties = (jsonSchema as { properties?: Record<string, { type?: string | string[] }> }).properties
  if (!properties || typeof properties !== 'object') return undefined

  let changed = false
  const next: Record<string, unknown> = { ...value }
  for (const [key, fieldValue] of Object.entries(value)) {
    if (typeof fieldValue !== 'string') continue
    const propSchema = properties[key]
    if (!propSchema) continue
    const types = Array.isArray(propSchema.type) ? propSchema.type : propSchema.type ? [propSchema.type] : []
    const trimmed = fieldValue.trim()
    if (types.includes('boolean') && (trimmed === 'true' || trimmed === 'false')) {
      next[key] = trimmed === 'true'
      changed = true
    } else if ((types.includes('number') || types.includes('integer')) && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed)
      if (Number.isFinite(numeric) && (!types.includes('integer') || Number.isInteger(numeric))) {
        next[key] = numeric
        changed = true
      }
    } else if ((types.includes('array') && trimmed.startsWith('[')) || (types.includes('object') && trimmed.startsWith('{'))) {
      try {
        const parsed = JSON.parse(trimmed)
        if ((types.includes('array') && Array.isArray(parsed)) || (types.includes('object') && parsed && typeof parsed === 'object' && !Array.isArray(parsed))) {
          next[key] = parsed
          changed = true
        }
      } catch {
        // Leave malformed string untouched so schema validation reports the error accurately.
      }
    }
  }
  return changed ? next : undefined
}

async function validateAndRepairLocalToolArguments(
  schema: ReturnType<typeof asSchema>,
  args: unknown,
): Promise<{ success: true; value: unknown } | { success: false; error: Error }> {
  if (!schema.validate) return { success: true, value: args }
  const initial = await schema.validate(args)
  if (initial.success) return initial
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const jsonSchema = await Promise.resolve(schema.jsonSchema).catch(() => undefined)
    const coerced = coerceRecordToJsonSchema(args as Record<string, unknown>, jsonSchema)
    if (coerced) {
      const retry = await schema.validate(coerced)
      if (retry.success) return retry
    }
  }
  return initial
}

function findXmlTagBody(text: string, tag: string): string | undefined {
  const openPattern = new RegExp(`<${tag}(?:\\s+[^>]*)?>`, 'i')
  const openMatch = openPattern.exec(text)
  if (!openMatch) return undefined
  const bodyStart = openMatch.index + openMatch[0].length
  const close = `</${tag}>`
  const end = text.toLowerCase().indexOf(close.toLowerCase(), bodyStart)
  return end < 0 ? undefined : text.slice(bodyStart, end).trim()
}

function firstMeaningfulLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return ''
}

function compactTaggedSection(tag: string, body: string, maxChars: number): string {
  const open = `<${tag}>\n`
  const close = `\n</${tag}>`
  const budget = Math.max(0, maxChars - open.length - close.length - 3)
  const trimmed = body.length <= budget ? body : `${body.slice(0, budget).trim()}...`
  return `${open}${trimmed}${close}`
}

/**
 * Compacts verbose cloud/desktop system prompts for on-device models so cold prefill stays small
 * and the resulting instruction stays deterministic across turns for native KV-cache reuse.
 */
export function compactLocalSystemPrompt(original: string, maxChars = MAX_LOCAL_SYSTEM_PROMPT_CHARS): string {
  const normalized = original.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (normalized.length <= maxChars) return normalized

  const firstTag = normalized.indexOf('<')
  if (firstTag >= 0) {
    const sections: string[] = []
    const prefix = normalized.slice(0, firstTag).trim()
    if (prefix) sections.push(prefix.slice(0, Math.min(prefix.length, 240)).trim())

    const soul = findXmlTagBody(normalized, 'agent_soul')
    if (soul) sections.push(compactTaggedSection('agent_soul', firstMeaningfulLine(soul), 220))

    const userProfile = findXmlTagBody(normalized, 'user_profile') || findXmlTagBody(normalized, 'shared_user_context')
    if (userProfile) sections.push(compactTaggedSection('user_profile', userProfile, 240))

    const staticMemory = findXmlTagBody(normalized, 'memory')
    if (staticMemory) sections.push(compactTaggedSection('memory', staticMemory, 220))

    const relevantMemory = findXmlTagBody(normalized, 'relevant_long_term_memory') || findXmlTagBody(normalized, 'long_term_memory')
    if (relevantMemory) sections.push(compactTaggedSection('relevant_long_term_memory', relevantMemory, 240))

    if (
      findXmlTagBody(normalized, 'agent_operating_instructions') !== undefined ||
      findXmlTagBody(normalized, 'agent_kernel') !== undefined
    ) {
      sections.push(
        '<agent_operating_instructions>\nUse provided tools for actionable work. Never invent tool results. Be concise and accurate.\n</agent_operating_instructions>',
      )
    }

    const agentStatus = findXmlTagBody(normalized, 'agent_status')
    if (agentStatus) sections.push(compactTaggedSection('agent_status', firstMeaningfulLine(agentStatus), 160))

    const sandboxStatus = findXmlTagBody(normalized, 'sandbox_status')
    if (sandboxStatus) {
      sections.push(compactTaggedSection('sandbox_status', firstMeaningfulLine(sandboxStatus), 160))
    } else if (findXmlTagBody(normalized, 'coding_sandbox') !== undefined) {
      sections.push('<coding_sandbox>\nUse coding tools for project files and commands.\n</coding_sandbox>')
    } else if (findXmlTagBody(normalized, 'local_linux_sandbox') !== undefined) {
      sections.push('<local_linux_sandbox>\nLocal Linux sandbox tools are available for files and commands.\n</local_linux_sandbox>')
    }

    const phone = findXmlTagBody(normalized, 'phone_control')
    if (phone) sections.push(compactTaggedSection('phone_control', firstMeaningfulLine(phone), 160))

    if (findXmlTagBody(normalized, 'camera_capture') !== undefined) {
      sections.push('<camera_capture>\nUse camera_capture when a fresh visual observation is needed.\n</camera_capture>')
    }

    if (sections.length >= 2) {
      const joined = sections.join('\n\n')
      return joined.length <= maxChars ? joined : joined.slice(0, maxChars).trimEnd()
    }
  }

  const headLength = Math.floor(maxChars * 0.6)
  const tailLength = Math.max(0, maxChars - headLength - 6)
  return `${normalized.slice(0, headLength).trimEnd()}\n...\n${normalized.slice(normalized.length - tailLength).trimStart()}`
}

function stabilizeSessionSystemPrompt(
  modelId: string,
  sessionId: string | undefined,
  rawSystemPrompt: string,
  compactedSystemPrompt: string,
  userTurnCount: number,
): string {
  if (!sessionId) return compactedSystemPrompt
  const cacheKey = `${modelId}:${sessionId}`
  const staticFingerprint = rawSystemPrompt.replace(VOLATILE_MEMORY_BLOCK_RE, '').replace(/\s+/g, ' ').trim()
  const cached = sessionStableSystemPrompts.get(cacheKey)

  if (userTurnCount > 1 && cached && cached.staticFingerprint === staticFingerprint) {
    // Refresh LRU position and reuse Turn 1's byte-identical system prompt so volatile
    // per-turn <relevant_long_term_memory> query drift never busts native KV-cache reuse.
    sessionStableSystemPrompts.delete(cacheKey)
    sessionStableSystemPrompts.set(cacheKey, cached)
    return cached.prompt
  }

  sessionStableSystemPrompts.delete(cacheKey)
  sessionStableSystemPrompts.set(cacheKey, { staticFingerprint, prompt: compactedSystemPrompt })
  if (sessionStableSystemPrompts.size > MAX_CACHED_SYSTEM_SESSIONS) {
    const oldestKey = sessionStableSystemPrompts.keys().next().value
    if (oldestKey !== undefined) sessionStableSystemPrompts.delete(oldestKey)
  }
  return compactedSystemPrompt
}

function estimateMessageChars(message: ModelMessage): number {
  if (typeof message.content === 'string') return message.content.length + 16
  if (!Array.isArray(message.content)) return 32
  let chars = 16
  for (const part of message.content) {
    if (!part || typeof part !== 'object') continue
    const item = part as Record<string, unknown>
    if (item.type === 'text' || item.type === 'reasoning') {
      chars += typeof item.text === 'string' ? item.text.length : 0
    } else if (item.type === 'image' || item.type === 'file') {
      // Reserve fixed prompt budget for multimodal media tokens instead of raw base64 length.
      chars += 768
    } else {
      try {
        chars += JSON.stringify(item).length
      } catch {
        chars += 128
      }
    }
  }
  return chars
}

function estimateLocalToolOverheadChars(tools: ToolSet | undefined, charBudget: number): number {
  if (!tools) return 0
  const count = Object.keys(tools).length
  if (count === 0) return 0
  // Native GGUF LocalToolProtocol injects up to ~4096 chars of compact tool definitions;
  // reserve a proportional share while keeping at least 512 chars for user/system prompt text.
  return Math.min(Math.max(0, charBudget - 512), Math.min(4096, count * 420))
}

function truncateTextHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const marker = '\n...[truncated for local context]...\n'
  if (maxChars <= marker.length + 16) return text.slice(0, Math.max(16, maxChars))
  const contentBudget = maxChars - marker.length
  const headChars = Math.floor(contentBudget * 0.65)
  const tailChars = Math.max(0, contentBudget - headChars)
  return `${text.slice(0, headChars).trimEnd()}${marker}${text.slice(text.length - tailChars).trimStart()}`
}

function clampMessageToCharBudget(message: ModelMessage, maxChars: number): ModelMessage {
  if (estimateMessageChars(message) <= maxChars) return message
  if (typeof message.content === 'string') {
    const textBudget = Math.max(128, maxChars - 16)
    return {
      ...message,
      content: truncateTextHeadTail(message.content, textBudget),
    } as ModelMessage
  }
  if (!Array.isArray(message.content)) return message
  let nonTextChars = 16
  let totalTextChars = 0
  for (const part of message.content) {
    if (!part || typeof part !== 'object') continue
    const item = part as Record<string, unknown>
    if (item.type === 'text' && typeof item.text === 'string') {
      totalTextChars += item.text.length
    } else if (item.type === 'image' || item.type === 'file') {
      nonTextChars += 768
    } else {
      try {
        nonTextChars += JSON.stringify(item).length
      } catch {
        nonTextChars += 128
      }
    }
  }
  if (totalTextChars === 0) return message
  const allowedTextChars = Math.max(128, maxChars - nonTextChars)
  if (totalTextChars <= allowedTextChars) return message
  let remaining = allowedTextChars
  const nextParts = message.content.map((part) => {
    if (!part || typeof part !== 'object') return part
    const item = part as Record<string, unknown>
    if (item.type !== 'text' || typeof item.text !== 'string') return part
    const share = Math.max(64, Math.floor((item.text.length / totalTextChars) * allowedTextChars))
    const budget = Math.min(remaining, share)
    remaining = Math.max(0, remaining - budget)
    return { ...item, text: truncateTextHeadTail(item.text, Math.max(64, budget)) }
  })
  return { ...message, content: nextParts } as ModelMessage
}

/** Keeps history within the local model's context budget while preserving system prompt and recent turns. */
function trimConversationToContextBudget(
  messages: ModelMessage[],
  maxContextTokens: number,
  toolOverheadChars = 0,
): ModelMessage[] {
  // Reserve 25% of context for the model's reply; keep at least 512 tokens for prompt input.
  const charBudget = computeLocalContextCharBudget(maxContextTokens)
  const effectiveBudget = Math.max(512, charBudget - Math.max(0, toolOverheadChars))

  const systemMessages: ModelMessage[] = []
  const historyMessages: ModelMessage[] = []
  for (const message of messages) {
    if (message.role === 'system') systemMessages.push(message)
    else historyMessages.push(message)
  }

  const systemChars = systemMessages.reduce((sum, message) => sum + estimateMessageChars(message), 0)
  const historyBudget = Math.max(384, effectiveBudget - systemChars)
  const totalHistoryChars = historyMessages.reduce((sum, message) => sum + estimateMessageChars(message), 0)

  if (historyMessages.length <= 2) {
    if (totalHistoryChars <= historyBudget) {
      return [...systemMessages, ...historyMessages]
    }
    if (historyMessages.length === 1) {
      return [...systemMessages, clampMessageToCharBudget(historyMessages[0], historyBudget)]
    }
    // 2 history messages exceeding budget: favor the latest turn while keeping head+tail of each.
    const latestBudget = Math.max(256, Math.floor(historyBudget * 0.65))
    const earlierBudget = Math.max(128, historyBudget - latestBudget)
    return [
      ...systemMessages,
      clampMessageToCharBudget(historyMessages[0], earlierBudget),
      clampMessageToCharBudget(historyMessages[1], latestBudget),
    ]
  }

  if (totalHistoryChars <= historyBudget) {
    return [...systemMessages, ...historyMessages]
  }

  // Keep the most recent turns that fit in budget; always retain at least the latest turn.
  let usedChars = systemChars
  const kept: ModelMessage[] = []
  for (let index = historyMessages.length - 1; index >= 0; index -= 1) {
    const candidate = historyMessages[index]
    const cost = estimateMessageChars(candidate)
    if (kept.length > 0 && usedChars + cost > effectiveBudget) break
    kept.push(candidate)
    usedChars += cost
  }
  kept.reverse()
  // Strict chat templates (e.g. Gemma 4) require conversations to start on a user turn after system.
  while (kept.length > 1 && kept[0].role !== 'user') {
    kept.shift()
  }
  if (kept.length === 1 && estimateMessageChars(kept[0]) > historyBudget) {
    kept[0] = clampMessageToCharBudget(kept[0], historyBudget)
  }
  return [...systemMessages, ...kept]
}

function prepareLocalConversation(
  messages: ModelMessage[],
  model: ProviderModelInfo,
  maxContextTokens: number,
  sessionId?: string,
  toolOverheadChars = 0,
): ModelMessage[] {
  const userTurnCount = messages.reduce((count, message) => count + (message.role === 'user' ? 1 : 0), 0)
  const compacted = isSubOneBillionModel(model.modelId)
    ? messages.map((message) => {
        if (message.role !== 'system') return message
        const toolMode = model.capabilities?.includes('tool_use') || false
        const original = modelMessageText(message)
        return { ...message, content: buildSubOneBillionSystemPrompt(original, toolMode) } as ModelMessage
      })
    : messages.map((message) => {
        if (message.role !== 'system') return message
        const original = modelMessageText(message)
        const compactPrompt = stabilizeSessionSystemPrompt(
          model.modelId,
          sessionId,
          original,
          compactLocalSystemPrompt(original),
          userTurnCount,
        )
        return compactPrompt === original ? message : ({ ...message, content: compactPrompt } as ModelMessage)
      })

  return trimConversationToContextBudget(compacted, maxContextTokens, toolOverheadChars)
}

function isSubOneBillionModel(modelId: string): boolean {
  const matches = [...modelId.matchAll(/(?:^|[-_/.])(\d+(?:\.\d+)?)\s*([mb])(?=$|[-_/.])/gi)]
  return matches.some((match) => {
    const value = Number.parseFloat(match[1])
    return Number.isFinite(value) && (match[2].toLowerCase() === 'm' ? value < 1000 : value < 1)
  })
}

function truncateToolResultOutputForLocalBudget(output: unknown, maxChars: number): unknown {
  if (output == null || maxChars <= 0) return output
  if (typeof output === 'string') {
    return output.length <= maxChars ? output : `${output.slice(0, maxChars)}\n...[truncated for local context]`
  }
  try {
    const serialized = JSON.stringify(output)
    if (!serialized || serialized.length <= maxChars) return output
    return {
      truncated: true,
      preview: `${serialized.slice(0, Math.max(256, maxChars - 64))}...`,
    }
  } catch {
    return String(output).slice(0, maxChars)
  }
}

function rustBudgetContentText(message: ModelMessage): string {
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const chunks: string[] = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const item = part as Record<string, unknown>
    if (item.type === 'text' && typeof item.text === 'string') {
      chunks.push(item.text)
    } else if (item.type === 'image' || item.type === 'file') {
      // Match estimateMessageChars' 768-char prompt weight so Rust computes accurate trim counts.
      chunks.push('m'.repeat(768))
    } else if (item.type === 'tool-call' || item.type === 'tool-result') {
      try {
        chunks.push(JSON.stringify(item))
      } catch {
        chunks.push('[tool]')
      }
    }
  }
  return chunks.join('\n')
}

function modelMessageText(message: ModelMessage): string {
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part): part is { type: 'text'; text: string } => {
      return Boolean(part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
    })
    .map((part) => part.text)
    .join('\n')
}
