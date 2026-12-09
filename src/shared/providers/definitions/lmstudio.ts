import { ModelProviderEnum, ModelProviderType } from '../../types'
import { createLazyModel, isOpenAICompatibleToolUseSupported } from '../lazy-model'
import { defineProvider } from '../registry'

export const lmStudioProvider = defineProvider({
  id: ModelProviderEnum.LMStudio,
  name: 'LM Studio',
  type: ModelProviderType.OpenAI,
  defaultSettings: {
    apiHost: 'http://127.0.0.1:1234',
  },
  createModel: (config) => {
    return createLazyModel(
      {
        name: 'LM Studio',
        model: config.model,
        apiHost: config.formattedApiHost,
        isSupportToolUse: (scope) => isOpenAICompatibleToolUseSupported(config.model, scope),
      },
      async () => {
        const { default: LMStudio } = await import('./models/lmstudio')
        return new LMStudio(
          {
            apiHost: config.formattedApiHost,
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
    return `LM Studio API (${providerSettings?.models?.find((m) => m.modelId === modelId)?.nickname || modelId})`
  },
})
