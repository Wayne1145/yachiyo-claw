import { ModelProviderEnum, ModelProviderType } from '../../types'
import { createLazyModel } from '../lazy-model'
import { defineProvider } from '../registry'

export const localProvider = defineProvider({
  id: ModelProviderEnum.Local,
  name: '本地模型',
  type: ModelProviderType.OpenAI,
  defaultSettings: { models: [] },
  createModel: (config) =>
    createLazyModel({ name: 'Yachiyo Local', model: config.model }, async () => {
      const { default: LocalNativeModel } = await import('./models/local-native')
      return new LocalNativeModel(config.model, config.dependencies)
    }),
  getDisplayName: (modelId, providerSettings) =>
    providerSettings?.models?.find((model) => model.modelId === modelId)?.nickname || modelId,
})
