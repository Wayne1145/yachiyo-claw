import { ModelProviderEnum, ModelProviderType } from '../../types'
import { createLazyModel, isGeminiSystemMessageSupported } from '../lazy-model'
import { defineProvider } from '../registry'

export const geminiProvider = defineProvider({
  id: ModelProviderEnum.Gemini,
  name: 'Gemini',
  type: ModelProviderType.Gemini,
  modelsDevProviderId: 'google',
  curatedModelIds: [
    'gemini-3.5-flash',
    'gemini-3.1-pro-preview',
    'gemini-3.1-flash-lite',
    'gemini-3-flash-preview',
    'gemini-3-pro-image-preview',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.5-pro',
    'gemini-2.5-flash-image',
  ],
  urls: {
    website: 'https://gemini.google.com/',
  },
  defaultSettings: {
    apiHost: 'https://generativelanguage.googleapis.com',
    // https://ai.google.dev/models/gemini
    models: [
      {
        modelId: 'gemini-3.5-flash',
        capabilities: ['vision', 'reasoning', 'tool_use'],
        contextWindow: 1_048_576,
        maxOutput: 65_536,
      },
      {
        modelId: 'gemini-3.1-pro-preview',
        capabilities: ['vision', 'reasoning', 'tool_use'],
        contextWindow: 1_048_576,
        maxOutput: 65_536,
      },
      {
        modelId: 'gemini-3.1-flash-lite',
        capabilities: ['vision', 'reasoning', 'tool_use'],
        contextWindow: 1_048_576,
        maxOutput: 65_536,
      },
      {
        modelId: 'gemini-3-flash-preview',
        capabilities: ['vision', 'reasoning', 'tool_use'],
        contextWindow: 1_048_576,
        maxOutput: 65_536,
      },
      {
        modelId: 'gemini-3-pro-image-preview',
        capabilities: ['vision', 'reasoning'],
        contextWindow: 65_536,
        maxOutput: 32_768,
      },
      {
        modelId: 'gemini-2.5-flash',
        capabilities: ['vision', 'reasoning', 'tool_use'],
        contextWindow: 1_048_576,
        maxOutput: 65_536,
      },
      {
        modelId: 'gemini-2.5-flash-lite',
        capabilities: ['vision', 'reasoning', 'tool_use'],
        contextWindow: 1_048_576,
        maxOutput: 65_536,
      },
      {
        modelId: 'gemini-2.5-pro',
        capabilities: ['vision', 'reasoning', 'tool_use'],
        contextWindow: 1_048_576,
        maxOutput: 65_536,
      },
      {
        modelId: 'gemini-2.5-flash-image',
        capabilities: ['vision'],
        contextWindow: 32_768,
        maxOutput: 8_192,
      },
    ],
  },
  createModel: (config) => {
    return createLazyModel(
      {
        name: 'Google Gemini',
        model: config.model,
        apiHost: config.formattedApiHost,
        isSupportSystemMessage: () => isGeminiSystemMessageSupported(config.model.modelId),
      },
      async () => {
        const { default: Gemini } = await import('./models/gemini')
        return new Gemini(
          {
            geminiAPIKey: config.effectiveApiKey,
            geminiAPIHost: config.formattedApiHost,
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
    return `Gemini API (${providerSettings?.models?.find((m) => m.modelId === modelId)?.nickname || modelId})`
  },
})
