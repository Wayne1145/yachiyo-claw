import type { LanguageModelV3 } from '@ai-sdk/provider'
import {
  APICallError,
  type EmbeddingModel,
  type FinishReason,
  experimental_generateImage as generateImage,
  type ImageModel,
  type JSONValue,
  type LanguageModelUsage,
  hasToolCall,
  type ModelMessage,
  type Provider,
  pruneMessages,
  simulateStreamingMiddleware,
  stepCountIs,
  streamText,
  type TextStreamPart,
  type ToolCallRepairFunction,
  type ToolSet,
  type TypedToolCall,
  type TypedToolError,
  type TypedToolResult,
  wrapLanguageModel,
} from 'ai'
import { ANDROID_PRUNABLE_TOOL_RESULTS } from '../agent/android-tool-stages'
import { createRetryable, isErrorAttempt, type RetryContext } from 'ai-retry'
import type {
  MessageContentParts,
  MessageReasoningPart,
  MessageTextPart,
  MessageToolCallPart,
  ProviderModelInfo,
  StreamTextResult,
} from '../types'
import type { ModelDependencies } from '../types/adapters'
import { ApiError, ChatboxAIAPIError } from './errors'
import type {
  CallChatCompletionOptions,
  ChatStreamOptions,
  AgentRequestEvent,
  ModelInterface,
  ModelStatus,
  ModelStreamPart,
} from './types'
import { resolveAgentActiveTools } from '../agent/android-tool-stages'
import { isDeepSeekChatModel } from './utils/deepseek-compat'

const RETRY_CONFIG = {
  MAX_ATTEMPTS: 5,
  INITIAL_DELAY_MS: 1000,
  BACKOFF_FACTOR: 2,
} as const

export const repairWrappedToolCall: ToolCallRepairFunction<ToolSet> = async ({
  toolCall,
  tools,
  inputSchema,
}) => {
  if (!tools[toolCall.toolName]) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(toolCall.input)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null

  const entries = Object.entries(parsed)
  if (entries.length !== 1 || (entries[0][0] !== 'arguments' && entries[0][0] !== 'input')) return null

  const [wrapper, rawInner] = entries[0]
  const schema = await inputSchema({ toolName: toolCall.toolName })
  const properties = schema && typeof schema === 'object' ? schema.properties : undefined
  if (properties && wrapper in properties) return null

  let inner = rawInner
  if (typeof inner === 'string') {
    try {
      inner = JSON.parse(inner)
    } catch {
      return null
    }
  }
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return null

  return { ...toolCall, input: JSON.stringify(inner) }
}

function resolveMaxSteps(options: { maxSteps?: number; maxModelRequests?: number; agentMode?: boolean }): number {
  if (!options.agentMode) {
    return options.maxSteps ?? Number.MAX_SAFE_INTEGER
  }
  // This is a runaway-loop ceiling, not a usage budget. Healthy runs normally stop through a terminal tool.
  return Math.min(options.maxSteps ?? 48, options.maxModelRequests ?? 48)
}

function resolveStopConditions(options: { maxSteps?: number; maxModelRequests?: number; agentMode?: boolean }) {
  const stepLimit = stepCountIs(resolveMaxSteps(options))
  if (!options.agentMode) return stepLimit
  return [hasToolCall('agent_complete'), hasToolCall('agent_blocked'), stepLimit]
}

function applyAgentCallLimits(callSettings: CallSettings, options: { maxOutputTokens?: number; agentMode?: boolean }) {
  if (!options.agentMode || options.maxOutputTokens === undefined) return callSettings

  const requested = options.maxOutputTokens
  const configured = callSettings.maxOutputTokens
  return {
    ...callSettings,
    maxOutputTokens: configured === undefined ? requested : Math.min(configured, requested),
  }
}

function isValidAssistantReasoningFollower(part: unknown): boolean {
  if (!part || typeof part !== 'object') return false
  const record = part as { type?: unknown; text?: unknown }
  if (record.type === 'reasoning') return false
  if (record.type === 'text') {
    return typeof record.text === 'string' && record.text.length > 0
  }
  return record.type === 'tool-call' || record.type === 'file' || record.type === 'tool-result'
}

/**
 * Strips orphaned `reasoning` parts left behind after `pruneMessages` drops older
 * `android_observe` tool calls (OpenAI Responses rejects orphaned `rs_*` items
 * without a required following tool-call/output item with HTTP 400).
 */
export function pruneOrphanedReasoningMessages(messages: ModelMessage[]): ModelMessage[] {
  const result: ModelMessage[] = []
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) {
      result.push(message)
      continue
    }
    const keptReversed: typeof message.content = []
    let nextSignificant: unknown
    for (let i = message.content.length - 1; i >= 0; i--) {
      const part = message.content[i]
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text') {
        const text = (part as { text?: unknown }).text
        if (typeof text === 'string' && text.length === 0) {
          continue
        }
      }
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'reasoning') {
        if (!isValidAssistantReasoningFollower(nextSignificant)) {
          continue
        }
      }
      keptReversed.push(part)
      nextSignificant = part
    }
    if (keptReversed.length === 0) {
      continue
    }
    keptReversed.reverse()
    result.push({
      ...message,
      content: keptReversed,
    })
  }
  return result
}

function hasAnthropicThinkingEnabled(providerOptions: Record<string, unknown> | undefined): boolean {
  if (!providerOptions) return false
  for (const key of ['anthropic', 'claude'] as const) {
    const scope = providerOptions[key]
    if (!scope || typeof scope !== 'object') continue
    const thinking = (scope as { thinking?: unknown }).thinking
    if (!thinking || typeof thinking !== 'object') continue
    const record = thinking as { type?: unknown; budgetTokens?: unknown }
    if (record.type === 'enabled') return true
    if (record.type !== 'disabled' && typeof record.budgetTokens === 'number' && record.budgetTokens > 0) {
      return true
    }
  }
  return false
}

/**
 * Anthropic API (direct or via OpenRouter) rejects HTTP 400 when `thinking: { type: 'enabled' }`
 * is combined with forced tool choice (`tool_choice: { type: 'any' }` / `toolChoice: 'required'`).
 */
export function isThinkingIncompatibleWithForcedToolChoice(
  callSettings: CallSettings | undefined,
  options: { providerOptions?: Record<string, unknown> } | undefined,
  modelId?: string
): boolean {
  if (
    hasAnthropicThinkingEnabled(callSettings?.providerOptions) ||
    hasAnthropicThinkingEnabled(options?.providerOptions)
  ) {
    return true
  }
  const isAnthropicModel = typeof modelId === 'string' && /(?:^|\/)claude|anthropic/i.test(modelId)
  if (isAnthropicModel) {
    for (const scope of [callSettings?.providerOptions?.openrouter, options?.providerOptions?.openrouter]) {
      if (!scope || typeof scope !== 'object') continue
      const reasoning = (scope as { reasoning?: unknown }).reasoning
      if (!reasoning || typeof reasoning !== 'object') continue
      const record = reasoning as { enabled?: unknown; effort?: unknown; max_tokens?: unknown; exclude?: unknown }
      if (record.enabled === false || record.effort === 'none') continue
      if (
        record.enabled === true ||
        (typeof record.effort === 'string' && record.effort.trim().length > 0) ||
        (typeof record.max_tokens === 'number' && record.max_tokens > 0)
      ) {
        return true
      }
    }
  }
  return false
}

export function createAgentStepHook(options: {
  agentMode?: boolean
  onAgentRequest?: (stepNumber: number) => void | Promise<void>
  activeTools?: string[]
  tools?: ToolSet
  disableForcedToolChoice?: boolean
  beforeRequest?: (event: AgentRequestEvent) => void | Promise<void>
}) {
  if (!options.agentMode) return undefined
  return async ({ stepNumber, messages }: { stepNumber: number; messages: ModelMessage[] }) => {
    const prunedMessages = pruneOrphanedReasoningMessages(
      pruneMessages({
        messages,
        toolCalls: [{ type: 'before-last-2-messages', tools: [...ANDROID_PRUNABLE_TOOL_RESULTS] }],
      })
    )
    // `undefined` means every registered tool is initially visible. Route from
    // the real tool names instead of manufacturing Android tools that may not
    // exist when phone control is disabled.
    const activeTools = resolveAgentActiveTools(
      stepNumber,
      messages,
      options.activeTools,
      options.tools ? Object.keys(options.tools) : undefined,
    )
    await options.onAgentRequest?.(stepNumber)
    await options.beforeRequest?.({
      stepNumber,
      messages: prunedMessages,
      tools: options.tools,
      activeTools,
    })
    const toolChoice = options.disableForcedToolChoice ? ('auto' as const) : ('required' as const)
    // Keep the latest semantic observation and its paired tool call, while
    // pruning older screen trees from subsequent model requests.
    return {
      messages: prunedMessages,
      activeTools,
      // Agent runs terminate through agent_complete/agent_blocked; downgrade forced
      // toolChoice to `auto` when provider thinking forbids forced tool use.
      ...(options.tools && Object.keys(options.tools).length > 0 ? { toolChoice } : {}),
    }
  }
}

/**
 * Retryable from a billing-safety perspective: upstream rejected or crashed
 * before running the model, so retrying will not cause duplicate charges.
 * Covers 5xx (server-side failure) and 429 (rate-limited before processing).
 */
function isRetryableStatusCode(code: number): boolean {
  return code === 429 || (code >= 500 && code < 600)
}

function isRetryableStatusError(error: unknown): boolean {
  if (APICallError.isInstance(error)) {
    const statusCode = error.statusCode
    return statusCode !== undefined && isRetryableStatusCode(statusCode)
  }
  if (error && typeof error === 'object' && 'statusCode' in error) {
    const statusCode = (error as { statusCode: unknown }).statusCode
    return typeof statusCode === 'number' && isRetryableStatusCode(statusCode)
  }
  if (error instanceof ApiError && error.message) {
    const match = error.message.match(/Status Code (\d+)/)
    if (match) {
      return isRetryableStatusCode(parseInt(match[1], 10))
    }
  }
  return false
}

function describeUnknownError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>
    const direct = [record.message, record.error, record.detail, record.code].find(
      (value) => typeof value === 'string' && value.trim(),
    )
    if (typeof direct === 'string') return direct
    try {
      return JSON.stringify(error, Object.getOwnPropertyNames(error))
    } catch {
      return Object.prototype.toString.call(error)
    }
  }
  return String(error)
}

class StatusQueue {
  private queue: ModelStatus[] = []
  private version = 0
  private waiters = new Set<() => void>()

  push(status: ModelStatus): void {
    this.queue.push(status)
    this.version += 1
    for (const waiter of this.waiters) {
      waiter()
    }
    this.waiters.clear()
  }

  shift(): ModelStatus | undefined {
    return this.queue.shift()
  }

  getVersion(): number {
    return this.version
  }

  waitForChange(version: number): { promise: Promise<void>; cancel: () => void } {
    if (this.version !== version || this.queue.length > 0) {
      return { promise: Promise.resolve(), cancel: () => undefined }
    }

    let resolveWaiter: (() => void) | undefined
    const promise = new Promise<void>((resolve) => {
      resolveWaiter = resolve
      this.waiters.add(resolve)
    })

    return {
      promise,
      cancel: () => {
        if (resolveWaiter) {
          this.waiters.delete(resolveWaiter)
        }
      },
    }
  }
}

// ai sdk CallSettings类型的子集
export interface CallSettings {
  temperature?: number
  topP?: number
  maxOutputTokens?: number
  providerOptions?: Record<string, Record<string, JSONValue>>
  system?: string
}

interface ToolExecutionResult {
  toolCallId: string
  result: unknown
  isError?: boolean
}

export default abstract class AbstractAISDKModel implements ModelInterface {
  public name = 'AI SDK Model'
  public injectDefaultMetadata = true
  public modelId = ''

  public isSupportToolUse() {
    return this.options.model.capabilities?.includes('tool_use') || false
  }
  public isSupportVision() {
    return this.options.model.capabilities?.includes('vision') || false
  }
  public isSupportReasoning() {
    return this.options.model.capabilities?.includes('reasoning') || false
  }

  static isSupportTextEmbedding() {
    return false
  }

  public constructor(
    public options: { model: ProviderModelInfo; stream?: boolean; apiHost?: string },
    protected dependencies: ModelDependencies,
  ) {
    this.modelId = options.model.modelId
  }

  protected abstract getProvider(
    options: CallChatCompletionOptions,
  ): Pick<Provider, 'languageModel'> & Partial<Pick<Provider, 'embeddingModel' | 'imageModel'>>

  protected abstract getChatModel(options: CallChatCompletionOptions): LanguageModelV3

  protected getImageModel(): ImageModel | null {
    return null
  }

  protected getTextEmbeddingModel(options: CallChatCompletionOptions): EmbeddingModel | null {
    const provider = this.getProvider(options)
    if (provider.embeddingModel) {
      return provider.embeddingModel(this.options.model.modelId)
    }
    return null
  }

  public isSupportSystemMessage() {
    return true
  }

  public shouldPreserveReasoning() {
    return this.name === 'DeepSeek' || isDeepSeekChatModel(this.options.model.modelId, this.options.apiHost)
  }

  protected getCallSettings(_options: CallChatCompletionOptions): CallSettings {
    return {}
  }

  public async chat(messages: ModelMessage[], options: CallChatCompletionOptions): Promise<StreamTextResult> {
    try {
      return await this._callChatCompletion(messages, options)
    } catch (e) {
      if (e instanceof ChatboxAIAPIError) {
        throw e
      }
      // 如果当前模型不支持图片输入，抛出对应的错误
      if (
        e instanceof ApiError &&
        e.message.includes('Invalid content type. image_url is only supported by certain models.')
      ) {
        // 根据当前 IP，判断是否在错误中推荐 Chatbox AI 4
        const remoteConfig = this.dependencies.getRemoteConfig()
        if (remoteConfig.setting_chatboxai_first) {
          throw ChatboxAIAPIError.fromCodeName('model_not_support_image', 'model_not_support_image')
        } else {
          throw ChatboxAIAPIError.fromCodeName('model_not_support_image', 'model_not_support_image_2')
        }
      }

      // 添加请求信息到 Sentry
      this.dependencies.sentry.withScope((scope) => {
        scope.setTag('provider_name', this.name)
        scope.setExtra('messages', JSON.stringify(messages))
        scope.setExtra('options', JSON.stringify(options))
        this.dependencies.sentry.captureException(e)
      })
      throw e
    }
  }

  protected shouldDisableForcedAgentToolChoice(
    callSettings: CallSettings,
    options: CallChatCompletionOptions
  ): boolean {
    return isThinkingIncompatibleWithForcedToolChoice(callSettings, options, this.modelId)
  }

  public async *chatStream<T extends ToolSet>(
    messages: ModelMessage[],
    options: ChatStreamOptions,
  ): AsyncGenerator<ModelStreamPart<T>> {
    let baseModel = this.getChatModel(options)
    const callSettings = this.getCallSettings(options)

    if (this.options.stream === false) {
      baseModel = wrapLanguageModel({
        model: baseModel,
        middleware: simulateStreamingMiddleware(),
      })
    }

    const statusQueue = new StatusQueue()

    const retryableStatusAttempt = (context: RetryContext<LanguageModelV3>) => {
      if (isErrorAttempt(context.current)) {
        const { error } = context.current
        if (isRetryableStatusError(error)) {
          return {
            model: baseModel,
            maxAttempts: RETRY_CONFIG.MAX_ATTEMPTS,
            delay: RETRY_CONFIG.INITIAL_DELAY_MS,
            backoffFactor: RETRY_CONFIG.BACKOFF_FACTOR,
          }
        }
      }
      return undefined
    }

    // This wrapper retries only 429/5xx failures that arrive before a usable
    // stream. Agent follow-up requests need that protection as much as chat.
    const model = createRetryable({
          model: baseModel,
          retries: [retryableStatusAttempt],
          onError: (context) => {
            if (isErrorAttempt(context.current)) {
              const { error } = context.current
              const errorMessage = error instanceof Error ? error.message : String(error)
              console.debug(`[ai-retry] Error on attempt ${context.attempts.length}:`, errorMessage)
            }
          },
          onRetry: (context) => {
            const attemptNumber = context.attempts.length + 1
            const lastError = context.attempts[context.attempts.length - 1]
            const errorMessage =
              lastError && 'error' in lastError
                ? lastError.error instanceof Error
                  ? lastError.error.message
                  : String(lastError.error)
                : 'Unknown error'

            console.debug(`[ai-retry] Retrying attempt ${attemptNumber}/${RETRY_CONFIG.MAX_ATTEMPTS}`)

            statusQueue.push({
              type: 'retrying',
              attempt: attemptNumber,
              maxAttempts: RETRY_CONFIG.MAX_ATTEMPTS,
              error: errorMessage,
            })
          },
        })

    let lifecycleStep = 0
    const result = streamText({
      model,
      messages,
      stopWhen: resolveStopConditions(options),
      prepareStep: createAgentStepHook({
        ...options,
        tools: options.tools,
        disableForcedToolChoice: this.shouldDisableForcedAgentToolChoice(callSettings, options),
        beforeRequest: options.agentLifecycle?.beforeRequest,
      }),
      activeTools: options.activeTools,
      tools: options.tools as T | undefined,
      experimental_repairToolCall: repairWrappedToolCall as ToolCallRepairFunction<T>,
      abortSignal: options.signal,
      ...applyAgentCallLimits(callSettings, options),
      // Billable POST retries are handled explicitly by the `ai-retry` wrapper above
      // (covers 5xx and 429, which are safe because upstream hasn't processed the request).
      // AI SDK's default retry (2x) would also fire on arbitrary network errors, which
      // could double-charge if the server processed the request before the connection died.
      // Kept last so provider `callSettings` cannot accidentally re-enable retries.
      maxRetries: 0,
      onStepFinish: async (event) => {
        await options.agentLifecycle?.onStepFinish?.({
          stepNumber: lifecycleStep++,
          usage: event.usage,
          result: { text: event.text, toolCalls: event.toolCalls, toolResults: event.toolResults },
        })
      },
      onFinish: async (event) => {
        await options.agentLifecycle?.onFinish?.({
          usage: event.totalUsage,
          result: { text: event.text, toolCalls: event.toolCalls, toolResults: event.toolResults },
        })
      },
      onAbort: async () => options.agentLifecycle?.onAbort?.(),
      onError: async ({ error }) => options.agentLifecycle?.onError?.(error),
    })

    const streamIterator = result.fullStream[Symbol.asyncIterator]()
    let nextChunk: Promise<IteratorResult<TextStreamPart<T>>> | null = null
    let completed = false

    try {
      while (true) {
        let status = statusQueue.shift()
        while (status) {
          yield { type: 'status', status }
          status = statusQueue.shift()
        }

        if (!nextChunk) {
          nextChunk = streamIterator.next()
        }

        const currentVersion = statusQueue.getVersion()
        const statusWait = statusQueue.waitForChange(currentVersion)
        let next: { type: 'chunk'; iteration: IteratorResult<TextStreamPart<T>> } | { type: 'status' }
        try {
          next = await Promise.race([
            nextChunk.then((iteration) => ({ type: 'chunk' as const, iteration })),
            statusWait.promise.then(() => ({ type: 'status' as const })),
          ])
        } catch (error) {
          nextChunk = null
          this.handleError(error, ' while streaming')
        } finally {
          statusWait.cancel()
        }

        if (next.type === 'status') {
          continue
        }

        nextChunk = null
        if (next.iteration.done) {
          completed = true
          break
        }

        const chunk = next.iteration.value
        if (chunk.type === 'error') {
          this.handleError(chunk.error)
        }

        yield chunk
      }
    } finally {
      if (nextChunk) {
        void nextChunk.catch(() => undefined)
      }
      if (!completed) {
        await streamIterator.return?.().catch(() => undefined)
      }
    }

    let status = statusQueue.shift()
    while (status) {
      yield { type: 'status', status }
      status = statusQueue.shift()
    }
  }

  public async paint(
    params: {
      prompt: string
      images?: { imageUrl: string }[]
      num: number
      aspectRatio?: string
    },
    signal?: AbortSignal,
    callback?: (picBase64: string) => void | Promise<void>,
  ): Promise<string[]> {
    const imageModel = this.getImageModel()
    if (!imageModel) {
      throw new ApiError('Provider doesnt support image generation')
    }
    const result = await generateImage({
      model: imageModel,
      prompt: params.prompt,
      // images 暂时不支持
      n: params.num,
      abortSignal: signal,
      // Image generation is billable; network-error retries could double-charge.
      maxRetries: 0,
    })
    const dataUrls = result.images.map((image) => `data:${image.mediaType};base64,${image.base64}`)
    for (const dataUrl of dataUrls) {
      await callback?.(dataUrl)
    }
    return dataUrls
  }

  /**
   * Adds a content part to the message and handles timing for reasoning parts
   * @param contentPart - The content part to add
   * @param contentParts - Array of existing content parts
   * @param options - Call options with result change callback
   */
  private addContentPart(
    contentPart: MessageContentParts[number],
    contentParts: MessageContentParts,
    options: CallChatCompletionOptions,
  ): void {
    // Handle timing for reasoning parts in non-streaming mode
    if (contentPart.type === 'reasoning') {
      const reasoningPart = contentPart as MessageReasoningPart
      const now = Date.now()
      reasoningPart.startTime = now
      // In non-streaming mode, reasoning content arrives complete, so we set
      // a minimal duration to indicate the thinking process occurred
      reasoningPart.duration = 1
    }
    contentParts.push(contentPart)
    options.onResultChange?.({ contentParts })
  }

  private processToolCalls<T extends ToolSet>(
    toolCalls: TypedToolCall<T>[],
    contentParts: MessageContentParts,
    options: CallChatCompletionOptions,
  ): void {
    for (const toolCall of toolCalls) {
      const args = toolCall.input
      this.addContentPart(
        {
          type: 'tool-call',
          state: 'call',
          toolCallId: toolCall.toolCallId,
          toolName: toolCall.toolName,
          args,
        },
        contentParts,
        options,
      )
    }
  }

  private processToolResults<T extends ToolSet>(
    toolResults: TypedToolResult<T>[],
    contentParts: MessageContentParts,
    options: CallChatCompletionOptions,
  ): void {
    for (const toolResult of toolResults) {
      const result = toolResult.output
      const mappedResult: ToolExecutionResult = {
        toolCallId: toolResult.toolCallId,
        result,
      }
      this.updateToolResultPart(mappedResult, contentParts)
      options.onResultChange?.({ contentParts })
    }
  }

  private processToolErrors<T extends ToolSet>(
    toolErrors: TypedToolError<T>[],
    contentParts: MessageContentParts,
    options: CallChatCompletionOptions,
  ): void {
    for (const toolError of toolErrors) {
      const serializedError =
        toolError.error instanceof Error
          ? {
              name: toolError.error.name,
              message: toolError.error.message,
              stack: toolError.error.stack,
            }
          : toolError.error
      const mappedResult: ToolExecutionResult = {
        toolCallId: toolError.toolCallId,
        result: {
          error: serializedError,
          input: toolError.input,
          toolName: toolError.toolName,
        },
        isError: true,
      }
      this.updateToolResultPart(mappedResult, contentParts)
      options.onResultChange?.({ contentParts })
    }
  }

  private updateToolResultPart(toolResult: ToolExecutionResult, contentParts: MessageContentParts): void {
    const toolCallPart = contentParts.find((p) => p.type === 'tool-call' && p.toolCallId === toolResult.toolCallId) as
      | MessageToolCallPart
      | undefined

    if (toolCallPart) {
      const isError = toolResult.isError || (toolResult.result as unknown) instanceof Error
      if (isError) {
        if ((toolResult.result as unknown) instanceof Error) {
          const error = toolResult.result as Error
          console.debug('mcp tool execute error', error)
          toolCallPart.result = {
            name: error.name,
            message: error.message,
            stack: error.stack,
          }
        } else {
          console.debug('mcp tool execute error', toolResult.result)
          toolCallPart.result = toolResult.result ?? {
            message: 'Unknown tool error',
          }
        }
        toolCallPart.state = 'error'
      } else {
        toolCallPart.state = 'result'
        toolCallPart.result = toolResult.result
      }
    }
  }

  private createOrUpdateContentPart<T extends MessageTextPart | MessageReasoningPart>(
    textDelta: string,
    contentParts: MessageContentParts,
    currentPart: T | undefined,
    type: T['type'],
  ): T {
    if (!currentPart) {
      currentPart = { type, text: '' } as T
      contentParts.push(currentPart)
    }
    currentPart.text += textDelta
    return currentPart
  }

  private createOrUpdateTextPart(
    textDelta: string,
    contentParts: MessageContentParts,
    currentTextPart: MessageTextPart | undefined,
  ): MessageTextPart {
    return this.createOrUpdateContentPart(textDelta, contentParts, currentTextPart, 'text')
  }

  /**
   * Creates or updates a reasoning part with timing information for streaming responses
   * @param textDelta - New text to append to the reasoning content
   * @param contentParts - Array of message content parts
   * @param currentReasoningPart - Existing reasoning part to update, if any
   * @returns The updated or newly created reasoning part
   */
  private createOrUpdateReasoningPart(
    textDelta: string,
    contentParts: MessageContentParts,
    currentReasoningPart: MessageReasoningPart | undefined,
  ): MessageReasoningPart {
    if (!currentReasoningPart) {
      // Create new reasoning part with start time for timer tracking in streaming mode
      currentReasoningPart = {
        type: 'reasoning',
        text: '',
        startTime: Date.now(), // Capture when thinking begins
      }
      contentParts.push(currentReasoningPart)
    }
    currentReasoningPart.text += textDelta
    return currentReasoningPart
  }

  private async processImageFile(
    mimeType: string,
    base64: string,
    contentParts: MessageContentParts,
    responseType: 'response' = 'response',
  ): Promise<void> {
    const storageKey = await this.dependencies.storage.saveImage(responseType, `data:${mimeType};base64,${base64}`)
    contentParts.push({ type: 'image', storageKey })
  }

  private async processStreamChunk<T extends ToolSet>(
    chunk: TextStreamPart<T>,
    contentParts: MessageContentParts,
    currentTextPart: MessageTextPart | undefined,
    currentReasoningPart: MessageReasoningPart | undefined,
    _options: CallChatCompletionOptions,
  ): Promise<{
    currentTextPart: MessageTextPart | undefined
    currentReasoningPart: MessageReasoningPart | undefined
  }> {
    // Finalize reasoning duration when transitioning to other content types
    const finalizeReasoningDuration = () => {
      if (currentReasoningPart?.startTime && !currentReasoningPart.duration) {
        currentReasoningPart.duration = Date.now() - currentReasoningPart.startTime
      }
    }

    switch (chunk.type) {
      case 'text-delta':
        finalizeReasoningDuration()
        // clear current reasoning part
        return {
          currentTextPart: this.createOrUpdateTextPart(chunk.text, contentParts, currentTextPart),
          currentReasoningPart: undefined,
        }

      case 'reasoning-delta':
        // 部分提供方会随文本返回空的reasoning，防止分割正常的content；
        // 但已进入reasoning阶段时必须保留纯空白/换行token，避免思维链断行与空格丢失。
        if (currentReasoningPart || chunk.text.trim()) {
          return {
            currentTextPart: undefined,
            currentReasoningPart: this.createOrUpdateReasoningPart(chunk.text, contentParts, currentReasoningPart),
          }
        }
        break

      case 'tool-call':
        finalizeReasoningDuration()
        this.processToolCalls([chunk], contentParts, _options)
        return {
          currentTextPart: undefined,
          currentReasoningPart: undefined,
        }

      case 'tool-result':
        this.processToolResults([chunk], contentParts, _options)
        break
      case 'tool-error':
        finalizeReasoningDuration()
        this.processToolErrors([chunk], contentParts, _options)
        break

      case 'file':
        if (chunk.file.mediaType?.startsWith('image/') && chunk.file.base64) {
          await this.processImageFile(chunk.file.mediaType, chunk.file.base64, contentParts)
          return {
            currentTextPart: undefined,
            currentReasoningPart: undefined,
          }
        }
        break
      case 'error':
        this.handleError(chunk.error)
        break
      case 'finish':
        break
      default:
        break
    }

    return { currentTextPart, currentReasoningPart }
  }

  private handleError(error: unknown, context: string = ''): never {
    if (APICallError.isInstance(error)) {
      const responseBody = this.sanitizeResponseBody(error.statusCode, error.responseBody)
      throw new ApiError(`Error from ${this.name}${context}`, responseBody, error.statusCode)
    }
    if (error instanceof ApiError) {
      throw error
    }
    if (error instanceof ChatboxAIAPIError) {
      throw error
    }
    throw new ApiError(`Error from ${this.name}${context}: ${describeUnknownError(error)}`)
  }

  /**
   * Sanitize HTML error pages (e.g., 502/503/504 gateway errors) from response bodies.
   */
  private sanitizeResponseBody(statusCode: number | undefined, responseBody: string | undefined): string {
    if (!responseBody) return ''
    const trimmed = responseBody.trimStart().toLowerCase()
    if (trimmed.startsWith('<!doctype') || trimmed.startsWith('<html')) {
      const statusMessages: Record<number, string> = {
        502: 'Bad Gateway',
        503: 'Service Unavailable',
        504: 'Gateway Timeout',
      }
      const statusMsg = statusCode ? statusMessages[statusCode] || `HTTP ${statusCode}` : 'Server Error'
      return `${statusMsg} - The server returned an HTML error page instead of a valid response.`
    }
    return responseBody
  }

  /**
   * Finalizes the result and ensures all reasoning parts have duration set
   * This is a fallback to ensure timing is captured even if not set during streaming
   * @param contentParts - Array of message content parts
   * @param usage - Token usage information
   * @param options - Call options with result change callback
   * @returns The finalized stream text result
   */
  private finalizeResult(
    contentParts: MessageContentParts,
    result: {
      usage?: LanguageModelUsage
      finishReason?: FinishReason
    },
    options: CallChatCompletionOptions,
  ): StreamTextResult {
    // Fallback: Set final duration for any reasoning parts that don't have it yet
    // This should rarely be needed since we capture duration at transition points,
    // but provides safety for edge cases
    const now = Date.now()
    for (const part of contentParts) {
      if (part.type === 'reasoning' && part.startTime && !part.duration) {
        part.duration = now - part.startTime
      }
    }

    options.onResultChange?.({
      contentParts,
      tokenCount: result.usage?.outputTokens,
      tokensUsed: result.usage?.totalTokens,
    })
    return { contentParts, usage: result.usage, finishReason: result.finishReason }
  }

  private async handleStreamingCompletion<T extends ToolSet>(
    model: LanguageModelV3,
    coreMessages: ModelMessage[],
    options: CallChatCompletionOptions<T>,
    callSettings: CallSettings,
  ): Promise<StreamTextResult> {
    let lifecycleStep = 0
    const result = streamText({
      model,
      messages: coreMessages,
      stopWhen: resolveStopConditions(options),
      prepareStep: createAgentStepHook({
        ...options,
        tools: options.tools,
        disableForcedToolChoice: this.shouldDisableForcedAgentToolChoice(callSettings, options),
        beforeRequest: options.agentLifecycle?.beforeRequest,
      }),
      activeTools: options.activeTools,
      tools: options.tools,
      experimental_repairToolCall: repairWrappedToolCall as ToolCallRepairFunction<T>,
      abortSignal: options.signal,
      ...applyAgentCallLimits(callSettings, options),
      // Billable POST retries are handled explicitly by the `ai-retry` wrapper in
      // _callChatCompletion (covers 5xx and 429, which are safe because upstream
      // hasn't processed the request). AI SDK's default retry (2x) would fire on
      // arbitrary network errors too, which could double-charge if the server
      // processed the request before the connection died.
      // Kept last so provider `callSettings` cannot accidentally re-enable retries.
      maxRetries: 0,
      onStepFinish: async (event) => {
        await options.agentLifecycle?.onStepFinish?.({
          stepNumber: lifecycleStep++,
          usage: event.usage,
          result: { text: event.text, toolCalls: event.toolCalls, toolResults: event.toolResults },
        })
      },
      onFinish: async (event) => {
        await options.agentLifecycle?.onFinish?.({
          usage: event.totalUsage,
          result: { text: event.text, toolCalls: event.toolCalls, toolResults: event.toolResults },
        })
      },
      onAbort: async () => options.agentLifecycle?.onAbort?.(),
      onError: async ({ error }) => options.agentLifecycle?.onError?.(error),
    })

    const contentParts: MessageContentParts = []
    let currentTextPart: MessageTextPart | undefined
    let currentReasoningPart: MessageReasoningPart | undefined

    try {
      for await (const chunk of result.fullStream) {
        // console.debug('stream chunk', chunk)

        // Handle error chunks
        if (chunk.type === 'error') {
          this.handleError(chunk.error)
        }

        const chunkResult = await this.processStreamChunk(
          chunk,
          contentParts,
          currentTextPart,
          currentReasoningPart,
          options,
        )
        currentTextPart = chunkResult.currentTextPart
        currentReasoningPart = chunkResult.currentReasoningPart

        options.onResultChange?.({ contentParts })
      }
    } catch (error) {
      // Ensure reasoning parts get their duration set even if streaming is interrupted
      if (currentReasoningPart?.startTime && !currentReasoningPart.duration) {
        currentReasoningPart.duration = Date.now() - currentReasoningPart.startTime
      }
      throw error
    }

    return this.finalizeResult(
      contentParts,
      {
        usage: await result.totalUsage,
        finishReason: await result.finishReason,
      },
      options,
    )
  }

  private async _callChatCompletion<T extends ToolSet>(
    coreMessages: ModelMessage[],
    options: CallChatCompletionOptions<T>,
  ): Promise<StreamTextResult> {
    let baseModel = this.getChatModel(options)
    const callSettings = this.getCallSettings(options)

    if (this.options.stream === false) {
      baseModel = wrapLanguageModel({
        model: baseModel,
        middleware: simulateStreamingMiddleware(),
      })
    }

    const retryableStatusAttempt = (context: RetryContext<LanguageModelV3>) => {
      if (isErrorAttempt(context.current)) {
        const { error } = context.current
        if (isRetryableStatusError(error)) {
          return {
            model: baseModel,
            maxAttempts: RETRY_CONFIG.MAX_ATTEMPTS,
            delay: RETRY_CONFIG.INITIAL_DELAY_MS,
            backoffFactor: RETRY_CONFIG.BACKOFF_FACTOR,
          }
        }
      }
      return undefined
    }

    const model = options.agentMode
      ? baseModel
      : createRetryable({
          model: baseModel,
          retries: [retryableStatusAttempt],
          onError: (context) => {
            if (isErrorAttempt(context.current)) {
              const { error } = context.current
              const errorMessage = error instanceof Error ? error.message : String(error)
              console.debug(`[ai-retry] Error on attempt ${context.attempts.length}:`, errorMessage)
            }
          },
          onRetry: (context) => {
            const attemptNumber = context.attempts.length + 1
            const lastError = context.attempts[context.attempts.length - 1]
            const errorMessage =
              lastError && 'error' in lastError
                ? lastError.error instanceof Error
                  ? lastError.error.message
                  : String(lastError.error)
                : 'Unknown error'

            console.debug(`[ai-retry] Retrying attempt ${attemptNumber}/${RETRY_CONFIG.MAX_ATTEMPTS}`)

            options.onStatusChange?.({
              type: 'retrying',
              attempt: attemptNumber,
              maxAttempts: RETRY_CONFIG.MAX_ATTEMPTS,
              error: errorMessage,
            })
          },
        })

    try {
      const result = await this.handleStreamingCompletion(
        model,
        coreMessages,
        options,
        applyAgentCallLimits(callSettings, options),
      )
      options.onStatusChange?.(null)
      return result
    } catch (error) {
      options.onStatusChange?.(null)
      throw error
    }
  }
}
