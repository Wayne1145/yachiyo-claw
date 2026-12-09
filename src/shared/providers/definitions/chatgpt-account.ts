import { enrichModelFromRegistry } from '../../model-registry/enrich'
import { ModelProviderEnum, ModelProviderType, type ProviderModelInfo } from '../../types'
import { createLazyModel } from '../lazy-model'
import { defineProvider } from '../registry'

export const CHATGPT_ACCOUNT_API_HOST = 'https://api.openai.com/v1'

export const CODEX_FALLBACK_MODELS: readonly ProviderModelInfo[] = [
  {
    modelId: 'gpt-5.4',
    nickname: 'GPT-5.4',
    type: 'chat',
    capabilities: ['vision', 'tool_use', 'reasoning'],
    contextWindow: 1_050_000,
    maxOutput: 128_000,
  },
  {
    modelId: 'gpt-5.4-mini',
    nickname: 'GPT-5.4 Mini',
    type: 'chat',
    capabilities: ['vision', 'tool_use', 'reasoning'],
    contextWindow: 400_000,
    maxOutput: 128_000,
  },
  {
    modelId: 'gpt-5.3-codex',
    nickname: 'GPT-5.3 Codex',
    type: 'chat',
    capabilities: ['vision', 'tool_use', 'reasoning'],
    contextWindow: 400_000,
    maxOutput: 128_000,
  },
  {
    modelId: 'gpt-5.2-codex',
    nickname: 'GPT-5.2 Codex',
    type: 'chat',
    capabilities: ['vision', 'tool_use', 'reasoning'],
    contextWindow: 400_000,
    maxOutput: 128_000,
  },
  {
    modelId: 'gpt-5.2',
    nickname: 'GPT-5.2',
    type: 'chat',
    capabilities: ['vision', 'tool_use', 'reasoning'],
    contextWindow: 400_000,
    maxOutput: 128_000,
  },
  {
    modelId: 'gpt-5.1-codex',
    nickname: 'GPT-5.1 Codex',
    type: 'chat',
    capabilities: ['vision', 'tool_use', 'reasoning'],
    contextWindow: 400_000,
    maxOutput: 128_000,
  },
]

export function getCodexFallbackModels(): ProviderModelInfo[] {
  return CODEX_FALLBACK_MODELS.map((model) =>
    enrichModelFromRegistry<ProviderModelInfo>(
      { ...model, capabilities: model.capabilities ? [...model.capabilities] : undefined },
      ModelProviderEnum.ChatGPTAccount
    )
  )
}

function inferOpenAiModelDefaults(modelId: string): Partial<ProviderModelInfo> {
  const lower = modelId.toLowerCase()
  if (/^gpt-5|codex|^o[134](?:$|[-.])/.test(lower)) {
    return {
      capabilities: ['vision', 'tool_use', 'reasoning'],
      contextWindow: 400_000,
    }
  }
  if (/^gpt-4(?:\.1|o)/.test(lower)) {
    return {
      capabilities: ['vision', 'tool_use'],
    }
  }
  return {}
}

export async function listChatGptAccountModels(fetch: typeof globalThis.fetch): Promise<ProviderModelInfo[]> {
  const response = await fetch(`${CHATGPT_ACCOUNT_API_HOST}/models`)
  if (!response.ok) throw new Error('chatgpt_account_model_list_invalid')
  const result = await response.json()
  if (!Array.isArray(result?.models)) throw new Error('chatgpt_account_model_list_invalid')
  const seen = new Set<string>()
  const models: ProviderModelInfo[] = []
  for (const entry of result.models) {
    if (entry?.visibility !== 'list') continue
    const id = entry.slug
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) || seen.has(id)) continue
    seen.add(id)
    const nickname = typeof entry.display_name === 'string' ? entry.display_name.trim() || undefined : undefined
    const contextWindow =
      typeof entry.context_window === 'number' && Number.isSafeInteger(entry.context_window) && entry.context_window > 0
        ? entry.context_window
        : undefined
    const capabilities: NonNullable<ProviderModelInfo['capabilities']> = []
    if (Array.isArray(entry.input_modalities) && entry.input_modalities.includes('image')) {
      capabilities.push('vision')
    }
    if (Array.isArray(entry.supported_reasoning_levels) && entry.supported_reasoning_levels.length > 0) {
      capabilities.push('reasoning')
    }
    if (entry.supported_in_api === true || capabilities.length > 0) {
      capabilities.push('tool_use')
    }
    const inferred = inferOpenAiModelDefaults(id)
    const baseModel: ProviderModelInfo = {
      modelId: id,
      nickname,
      type: 'chat',
      ...(contextWindow !== undefined
        ? { contextWindow }
        : inferred.contextWindow !== undefined
          ? { contextWindow: inferred.contextWindow }
          : {}),
      ...(capabilities.length > 0
        ? { capabilities }
        : inferred.capabilities
          ? { capabilities: inferred.capabilities }
          : {}),
    }
    models.push(enrichModelFromRegistry<ProviderModelInfo>(baseModel, ModelProviderEnum.ChatGPTAccount))
  }
  return models
}

export const chatGptAccountProvider = defineProvider({
  id: ModelProviderEnum.ChatGPTAccount,
  name: 'ChatGPT',
  type: ModelProviderType.OpenAIResponses,
  modelsDevProviderId: 'openai',
  defaultSettings: { apiHost: CHATGPT_ACCOUNT_API_HOST, models: [] },
  createModel: ({ model, dependencies }) => {
    const transport = dependencies.chatGptAccount
    if (!transport) throw new Error('chatgpt_account_unavailable')
    return createLazyModel(
      { name: 'OpenAI Responses', model, apiHost: CHATGPT_ACCOUNT_API_HOST },
      async () => {
        const { default: ChatGptAccountResponses } = await import('./models/chatgpt-account')
        return new ChatGptAccountResponses(
          {
            apiKey: 'native-chatgpt-account',
            apiHost: CHATGPT_ACCOUNT_API_HOST,
            apiPath: '/responses',
            model,
            stream: true,
            forceStatelessResponses: true,
          },
          dependencies,
          transport.fetch
        )
      }
    )
  },
})
