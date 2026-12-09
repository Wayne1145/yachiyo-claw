import { ModelProviderEnum, ModelProviderType } from '../../types'
import { createLazyModel, isOpenAICompatibleToolUseSupported } from '../lazy-model'
import { defineProvider } from '../registry'

const OLLAMA_VISION_PREFIXES = [
  'gemma3',
  'llava',
  'llama3.2-vision',
  'llava-llama3',
  'moondream',
  'bakllava',
  'llava-phi3',
  'granite3.2-vision',
  'qwen3',
]

const OLLAMA_TOOL_USE_PREFIXES = [
  'qwq',
  'llama3.3',
  'llama3.2',
  'llama3.1',
  'mistral',
  'qwen2.5',
  'qwen2.5-coder',
  'qwen2',
  'mistral-nemo',
  'mixtral',
  'smollm2',
  'mistral-small',
  'command-r',
  'hermes3',
  'mistral-large',
  'qwen3',
]

export const ollamaProvider = defineProvider({
  id: ModelProviderEnum.Ollama,
  name: 'Ollama',
  type: ModelProviderType.OpenAI,
  defaultSettings: {
    apiHost: 'http://127.0.0.1:11434',
  },
  createModel: (config) => {
    return createLazyModel(
      {
        name: 'Ollama',
        model: config.model,
        apiHost: config.formattedApiHost,
        isSupportVision: () =>
          OLLAMA_VISION_PREFIXES.some((prefix) => config.model.modelId.startsWith(prefix)) ||
          Boolean(config.model.capabilities?.includes('vision')),
        isSupportToolUse: (scope) =>
          OLLAMA_TOOL_USE_PREFIXES.some((prefix) => config.model.modelId.startsWith(prefix)) ||
          isOpenAICompatibleToolUseSupported(config.model, scope),
      },
      async () => {
        const { default: Ollama } = await import('./models/ollama')
        return new Ollama(
          {
            ollamaHost: config.formattedApiHost,
            model: config.model,
            temperature: config.settings.temperature,
            topP: config.settings.topP,
            maxOutputTokens: config.settings.maxTokens,
            stream: config.settings.stream,
            useProxy: config.providerSetting.useProxy,
          },
          config.dependencies
        )
      }
    )
  },
  getDisplayName: (modelId, providerSettings) => {
    return `Ollama (${providerSettings?.models?.find((m) => m.modelId === modelId)?.nickname || modelId})`
  },
})
