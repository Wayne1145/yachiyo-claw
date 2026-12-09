import { ModelProviderEnum, ModelProviderType } from '../../types'
import { createLazyModel, isOpenAICompatibleToolUseSupported } from '../lazy-model'
import { defineProvider } from '../registry'

export const xaiProvider = defineProvider({
  id: ModelProviderEnum.XAI,
  name: 'xAI',
  type: ModelProviderType.OpenAI,
  modelsDevProviderId: 'xai',
  curatedModelIds: ['grok-4.3', 'grok-4-1-fast', 'grok-4-1-fast-non-reasoning', 'grok-4-fast', 'grok-4'],
  urls: {
    website: 'https://x.ai/',
  },
  defaultSettings: {
    apiHost: 'https://api.x.ai',
    models: [
      {
        modelId: 'grok-4.3',
        contextWindow: 256_000,
        capabilities: ['vision', 'tool_use', 'reasoning'],
      },
      {
        modelId: 'grok-4',
        contextWindow: 256_000,
        capabilities: ['vision', 'tool_use', 'reasoning'],
      },
      {
        modelId: 'grok-4-fast',
        contextWindow: 2_000_000,
        capabilities: ['vision', 'tool_use', 'reasoning'],
      },
      {
        modelId: 'grok-4-1-fast',
        contextWindow: 2_000_000,
        capabilities: ['vision', 'tool_use', 'reasoning'],
      },
      {
        modelId: 'grok-4-1-fast-non-reasoning',
        contextWindow: 2_000_000,
        capabilities: ['vision', 'tool_use'],
      },
    ],
  },
  createModel: (config) => {
    return createLazyModel(
      {
        name: 'xAI',
        model: config.model,
        apiHost: 'https://api.x.ai/v1',
        isSupportToolUse: (scope) => isOpenAICompatibleToolUseSupported(config.model, scope),
      },
      async () => {
        const { default: XAI } = await import('./models/xai')
        return new XAI(
          {
            apiKey: config.effectiveApiKey,
            model: config.model,
            temperature: config.settings.temperature,
            topP: config.settings.topP,
            maxOutputTokens: config.settings.maxTokens,
            stream: config.settings.stream,
          },
          config.dependencies
        )
      }
    )
  },
  getDisplayName: (modelId, providerSettings) => {
    return `xAI API (${providerSettings?.models?.find((m) => m.modelId === modelId)?.nickname || modelId})`
  },
})
