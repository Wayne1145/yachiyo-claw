import { ModelProviderEnum, ModelProviderType } from '../../types'
import { createLazyModel } from '../lazy-model'
import { defineProvider } from '../registry'
import { normalizeYachiyoModel } from './yachiyo-models'

export const YACHIYO_API_HOST = 'https://api.yachiyo8000.cn/v1'
// Model availability belongs to /models, not a release-time preset. Empty means not discovered yet.
export const YACHIYO_DEFAULT_MODEL = ''

export const yachiyoProvider = defineProvider({
  id: ModelProviderEnum.Yachiyo,
  name: 'Yachiyo API',
  description: 'Yachiyo Claw built-in OpenAI Chat Completions compatible service',
  type: ModelProviderType.OpenAI,
  urls: {
    website: 'https://yachiyo8000.cn',
    apiKey: 'https://yachiyo8000.cn',
  },
  defaultSettings: {
    apiHost: YACHIYO_API_HOST,
    apiPath: '/chat/completions',
    models: [],
  },
  createModel: (config) => {
    // Dynamic /models entries and older persisted settings may not contain
    // capability metadata. Normalize again at the provider boundary so Agent
    // tools cannot silently disappear from an otherwise capable GPT model.
    const model = normalizeYachiyoModel(config.model)
    if (model.apiStyle === 'openai-responses') {
      return createLazyModel({ name: 'OpenAI Responses', model, apiHost: YACHIYO_API_HOST }, async () => {
        const { default: OpenAIResponses } = await import('./models/openai-responses')
        return new OpenAIResponses(
          {
            apiKey: config.effectiveApiKey,
            apiHost: YACHIYO_API_HOST,
            apiPath: '/responses',
            model,
            temperature: config.settings.temperature,
            topP: config.settings.topP,
            maxOutputTokens: config.settings.maxTokens,
            stream: config.settings.stream,
            useProxy: config.providerSetting.useProxy || false,
            listModelsFallback: yachiyoProvider.defaultSettings?.models,
          },
          config.dependencies
        )
      })
    }

    if (model.apiStyle === 'anthropic') {
      return createLazyModel({ name: 'Claude', model, apiHost: YACHIYO_API_HOST }, async () => {
        const { default: Claude } = await import('./models/claude')
        return new Claude(
          {
            claudeApiKey: config.effectiveApiKey,
            claudeApiHost: YACHIYO_API_HOST,
            model,
            temperature: config.settings.temperature,
            topP: config.settings.topP,
            maxOutputTokens: config.settings.maxTokens,
            stream: config.settings.stream,
          },
          config.dependencies
        )
      })
    }

    return createLazyModel({ name: 'OpenAI', model, apiHost: YACHIYO_API_HOST }, async () => {
      const { default: OpenAI } = await import('./models/openai')
      return new OpenAI(
        {
          apiKey: config.effectiveApiKey,
          // This product endpoint is intentionally fixed in source configuration.
          apiHost: YACHIYO_API_HOST,
          model,
          dalleStyle: config.settings.dalleStyle || 'vivid',
          temperature: config.settings.temperature,
          topP: config.settings.topP,
          maxOutputTokens: config.settings.maxTokens,
          injectDefaultMetadata: config.globalSettings.injectDefaultMetadata,
          stream: config.settings.stream,
          useProxy: config.providerSetting.useProxy || false,
          listModelsFallback: yachiyoProvider.defaultSettings?.models,
        },
        config.dependencies
      )
    })
  },
  getDisplayName: (modelId, providerSettings) =>
    `Yachiyo API (${providerSettings?.models?.find((model) => model.modelId === modelId)?.nickname || modelId})`,
})
