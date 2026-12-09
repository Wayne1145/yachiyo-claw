import { ModelProviderEnum, ModelProviderType } from '../../types'
import { createLazyModel, isOpenAICompatibleToolUseSupported } from '../lazy-model'
import { defineProvider } from '../registry'

export const deepseekProvider = defineProvider({
  id: ModelProviderEnum.DeepSeek,
  name: 'DeepSeek',
  type: ModelProviderType.OpenAI,
  modelsDevProviderId: 'deepseek',
  curatedModelIds: ['deepseek-chat', 'deepseek-reasoner'],
  urls: {
    website: 'https://www.deepseek.com/',
  },
  defaultSettings: {
    models: [
      {
        modelId: 'deepseek-chat',
        contextWindow: 128_000,
        capabilities: ['tool_use'],
      },
      {
        modelId: 'deepseek-reasoner',
        contextWindow: 128_000,
        capabilities: ['reasoning', 'tool_use'],
      },
    ],
  },
  createModel: (config) => {
    return createLazyModel(
      {
        name: 'DeepSeek',
        model: config.model,
        apiHost: 'https://api.deepseek.com',
        isSupportToolUse: (scope) => isOpenAICompatibleToolUseSupported(config.model, scope),
      },
      async () => {
        const { default: DeepSeek } = await import('./models/deepseek')
        return new DeepSeek(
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
    return `DeepSeek API (${providerSettings?.models?.find((m) => m.modelId === modelId)?.nickname || modelId})`
  },
})
