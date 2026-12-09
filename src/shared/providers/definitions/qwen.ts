import { ModelProviderEnum, ModelProviderType } from '../../types'
import { createLazyModel } from '../lazy-model'
import { defineProvider } from '../registry'

const QWEN_API_HOST = 'https://dashscope.aliyuncs.com/compatible-mode/v1'

export const qwenProvider = defineProvider({
  id: ModelProviderEnum.Qwen,
  name: 'Qwen',
  type: ModelProviderType.OpenAI,
  modelsDevProviderId: 'alibaba',
  curatedModelIds: ['qwen3.7-max', 'qwen3.6-plus', 'qwen3.6-flash', 'qwen3-coder-plus', 'qwen3-vl-plus'],
  urls: {
    website: 'https://chat.qwen.ai',
    docs: 'https://qwenlm.github.io/qwen-code-docs/en/users/overview/',
  },
  defaultSettings: {
    apiHost: QWEN_API_HOST,
    models: [
      {
        modelId: 'qwen3.7-max',
        capabilities: ['tool_use'],
      },
      {
        modelId: 'qwen3.6-plus',
        capabilities: ['tool_use'],
      },
      {
        modelId: 'qwen3.6-flash',
        capabilities: ['tool_use'],
      },
      {
        modelId: 'qwen3-coder-plus',
        capabilities: ['tool_use'],
      },
      {
        modelId: 'qwen3-vl-plus',
        capabilities: ['vision', 'tool_use'],
      },
    ],
  },
  createModel: (config) => {
    const apiHost = config.formattedApiHost || QWEN_API_HOST
    return createLazyModel({ name: 'OpenAI', model: config.model, apiHost }, async () => {
      const { default: OpenAI } = await import('./models/openai')
      return new OpenAI(
        {
          apiKey: config.effectiveApiKey,
          apiHost,
          model: config.model,
          dalleStyle: 'vivid',
          temperature: config.settings.temperature,
          topP: config.settings.topP,
          maxOutputTokens: config.settings.maxTokens,
          injectDefaultMetadata: config.globalSettings.injectDefaultMetadata,
          useProxy: config.providerSetting.useProxy || false,
          stream: config.settings.stream,
          listModelsFallback: config.providerSetting.models || qwenProvider.defaultSettings?.models,
        },
        config.dependencies
      )
    })
  },
  getDisplayName: (modelId, providerSettings) => {
    return `Qwen (${providerSettings?.models?.find((m) => m.modelId === modelId)?.nickname || modelId})`
  },
})
