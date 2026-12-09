import { ModelProviderEnum, ModelProviderType } from '../../types'
import { createOAuthCredentialManager, createOpenAIOAuthFetch } from '../../oauth'
import { createLazyModel } from '../lazy-model'
import { defineProvider } from '../registry'

export const openaiProvider = defineProvider({
  id: ModelProviderEnum.OpenAI,
  name: 'OpenAI',
  type: ModelProviderType.OpenAI,
  modelsDevProviderId: 'openai',
  curatedModelIds: [
    'gpt-5.4',
    'gpt-5.4-mini',
    'gpt-5.4-nano',
    'gpt-5.2',
    'gpt-5.2-pro',
    'o4-mini',
    'o3-pro',
    'gpt-4.1',
    'gpt-4.1-mini',
    'text-embedding-3-small',
    'text-embedding-3-large',
  ],
  urls: {
    website: 'https://openai.com',
  },
  defaultSettings: {
    apiHost: 'https://api.openai.com',
    // https://platform.openai.com/docs/models
    models: [
      {
        modelId: 'gpt-5.4',
        capabilities: ['vision', 'tool_use', 'reasoning'],
        contextWindow: 1_050_000,
        maxOutput: 128_000,
      },
      {
        modelId: 'gpt-5.4-mini',
        capabilities: ['vision', 'tool_use', 'reasoning'],
        contextWindow: 400_000,
        maxOutput: 128_000,
      },
      {
        modelId: 'gpt-5.4-nano',
        capabilities: ['vision', 'tool_use', 'reasoning'],
        contextWindow: 400_000,
        maxOutput: 128_000,
      },
      {
        modelId: 'gpt-5.2',
        capabilities: ['vision', 'tool_use', 'reasoning'],
        contextWindow: 400_000,
        maxOutput: 128_000,
      },
      {
        modelId: 'gpt-5.2-pro',
        capabilities: ['vision', 'tool_use', 'reasoning'],
        contextWindow: 400_000,
        maxOutput: 128_000,
      },
      {
        modelId: 'o4-mini',
        capabilities: ['vision', 'tool_use', 'reasoning'],
        contextWindow: 200_000,
        maxOutput: 100_000,
      },
      {
        modelId: 'o3-pro',
        capabilities: ['vision', 'tool_use', 'reasoning'],
        contextWindow: 200_000,
        maxOutput: 100_000,
      },
      {
        modelId: 'gpt-4.1',
        capabilities: ['vision', 'tool_use'],
        contextWindow: 1_047_576,
        maxOutput: 32_768,
      },
      {
        modelId: 'gpt-4.1-mini',
        capabilities: ['vision', 'tool_use'],
        contextWindow: 1_047_576,
        maxOutput: 32_768,
      },
      {
        modelId: 'gpt-4o',
        capabilities: ['vision', 'tool_use'],
        contextWindow: 128_000,
        maxOutput: 16_384,
      },
      {
        modelId: 'gpt-4o-mini',
        capabilities: ['vision', 'tool_use'],
        contextWindow: 128_000,
        maxOutput: 16_384,
      },
      {
        modelId: 'o3-mini',
        capabilities: ['vision', 'tool_use', 'reasoning'],
        contextWindow: 200_000,
        maxOutput: 100_000,
      },
      {
        modelId: 'text-embedding-3-small',
        type: 'embedding',
      },
      {
        modelId: 'text-embedding-3-large',
        type: 'embedding',
      },
    ],
  },
  createModel: (config) => {
    const isOAuth = config.providerSetting.activeAuthMode === 'oauth' && !!config.providerSetting.oauth?.accessToken
    const credentialManager = createOAuthCredentialManager(
      ModelProviderEnum.OpenAI,
      config.providerSetting,
      config.dependencies
    )
    const oauthFetch =
      isOAuth && credentialManager ? createOpenAIOAuthFetch(config.dependencies, credentialManager) : undefined

    if (isOAuth) {
      return createLazyModel(
        { name: 'OpenAI Responses', model: config.model, apiHost: config.formattedApiHost },
        async () => {
          const { default: OpenAIResponses } = await import('./models/openai-responses')
          return new OpenAIResponses(
            {
              apiKey: 'oauth-placeholder',
              apiHost: config.formattedApiHost,
              apiPath: '/responses',
              model: config.model,
              temperature: config.settings.temperature,
              topP: config.settings.topP,
              maxOutputTokens: config.settings.maxTokens,
              stream: config.settings.stream,
              useProxy: false,
              customFetch: oauthFetch,
              listModelsFallback: config.providerSetting.models || openaiProvider.defaultSettings?.models,
              skipRemoteModelList: true,
              forceStatelessResponses: true,
            },
            config.dependencies
          )
        }
      )
    }

    return createLazyModel({ name: 'OpenAI', model: config.model, apiHost: config.formattedApiHost }, async () => {
      const { default: OpenAI } = await import('./models/openai')
      return new OpenAI(
        {
          apiKey: config.effectiveApiKey,
          apiHost: config.formattedApiHost,
          model: config.model,
          dalleStyle: config.settings.dalleStyle || 'vivid',
          temperature: config.settings.temperature,
          topP: config.settings.topP,
          maxOutputTokens: config.settings.maxTokens,
          injectDefaultMetadata: config.globalSettings.injectDefaultMetadata,
          useProxy: false,
          stream: config.settings.stream,
        },
        config.dependencies
      )
    })
  },
  getDisplayName: (modelId, providerSettings, sessionType) => {
    if (sessionType === 'picture') {
      return 'OpenAI API (DALL-E-3)'
    }
    return `OpenAI API (${providerSettings?.models?.find((m) => m.modelId === modelId)?.nickname || modelId})`
  },
})
