import type { ModelMessage } from 'ai'
import type { CallChatCompletionOptions, ChatStreamOptions, ModelInterface, ModelStreamPart } from '../models/types'
import { isDeepSeekChatModel } from '../models/utils/deepseek-compat'
import type { ProviderModelInfo, StreamTextResult, ToolUseScope } from '../types'

export type ResolvableModel = ModelInterface & {
  listModels?: () => Promise<ProviderModelInfo[]>
  isSupportReasoning?: () => boolean
  isSupportAudio?: () => boolean
}

export interface LazyModelInterface extends ResolvableModel {
  readonly isLazyModel: true
  resolve(): Promise<ResolvableModel>
}

export interface LazyModelDescriptor {
  name: string
  model: ProviderModelInfo
  apiHost?: string
  isSupportVision?: () => boolean
  isSupportToolUse?: (scope?: ToolUseScope) => boolean
  isSupportSystemMessage?: () => boolean
  isSupportReasoning?: () => boolean
  isSupportAudio?: () => boolean
  shouldPreserveReasoning?: () => boolean
}

const GEMINI_NO_SYSTEM_MESSAGE_MODELS = new Set([
  'gemini-2.0-flash-exp',
  'gemini-2.0-flash-thinking-exp',
  'gemini-2.0-flash-exp-image-generation',
  'gemini-2.5-flash-image-preview',
])

export function isGeminiSystemMessageSupported(modelId: string): boolean {
  return !GEMINI_NO_SYSTEM_MESSAGE_MODELS.has(modelId)
}

export function isOpenAICompatibleToolUseSupported(
  model: ProviderModelInfo,
  scope?: ToolUseScope,
  restrictedScopes: readonly ToolUseScope[] = ['web-browsing', 'read-file']
): boolean {
  if (scope && restrictedScopes.includes(scope) && /deepseek-(v3|r1)$/.test(model.modelId.toLowerCase())) {
    return false
  }
  return Boolean(model.capabilities?.includes('tool_use'))
}

export function isLazyModel(model: unknown): model is LazyModelInterface {
  return Boolean(
    model &&
      typeof model === 'object' &&
      'isLazyModel' in model &&
      (model as { isLazyModel?: unknown }).isLazyModel === true &&
      typeof (model as { resolve?: unknown }).resolve === 'function'
  )
}

export async function resolveModel(model: ModelInterface): Promise<ResolvableModel> {
  if (isLazyModel(model)) {
    return model.resolve()
  }
  return model as ResolvableModel
}

/**
 * Wraps a dynamically imported model class in a synchronous `ModelInterface` proxy so provider
 * registry lookups and synchronous capability checks (`isSupportToolUse`, `isSupportVision`, etc.)
 * never pull `@ai-sdk/*` provider bundles into the renderer's initial paint.
 */
export function createLazyModel(
  descriptor: LazyModelDescriptor,
  load: () => Promise<ResolvableModel>
): LazyModelInterface {
  let instancePromise: Promise<ResolvableModel> | null = null

  const resolve = (): Promise<ResolvableModel> => {
    if (!instancePromise) {
      instancePromise = load().catch((err) => {
        instancePromise = null
        throw err
      })
    }
    return instancePromise
  }

  return {
    isLazyModel: true,
    name: descriptor.name,
    modelId: descriptor.model.modelId,
    isSupportVision() {
      return descriptor.isSupportVision
        ? descriptor.isSupportVision()
        : Boolean(descriptor.model.capabilities?.includes('vision'))
    },
    isSupportToolUse(scope?: ToolUseScope) {
      return descriptor.isSupportToolUse
        ? descriptor.isSupportToolUse(scope)
        : Boolean(descriptor.model.capabilities?.includes('tool_use'))
    },
    isSupportSystemMessage() {
      return descriptor.isSupportSystemMessage ? descriptor.isSupportSystemMessage() : true
    },
    isSupportReasoning() {
      return descriptor.isSupportReasoning
        ? descriptor.isSupportReasoning()
        : Boolean(descriptor.model.capabilities?.includes('reasoning'))
    },
    isSupportAudio() {
      return descriptor.isSupportAudio
        ? descriptor.isSupportAudio()
        : Boolean(descriptor.model.capabilities?.includes('audio_input'))
    },
    shouldPreserveReasoning() {
      return descriptor.shouldPreserveReasoning
        ? descriptor.shouldPreserveReasoning()
        : descriptor.name === 'DeepSeek' || isDeepSeekChatModel(descriptor.model.modelId, descriptor.apiHost)
    },
    resolve,
    async chat(messages: ModelMessage[], options: CallChatCompletionOptions): Promise<StreamTextResult> {
      const real = await resolve()
      return real.chat(messages, options)
    },
    async *chatStream(messages: ModelMessage[], options: ChatStreamOptions): AsyncGenerator<ModelStreamPart> {
      const real = await resolve()
      yield* real.chatStream(messages, options)
    },
    async paint(params, signal, callback) {
      const real = await resolve()
      return real.paint(params, signal, callback)
    },
    async listModels() {
      const real = await resolve()
      return real.listModels ? real.listModels() : []
    },
  }
}
