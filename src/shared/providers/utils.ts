import type { ModelInterface } from '../models/types'
import { ModelProviderType } from '../types'
import type { ModelDependencies } from '../types/adapters'
import {
  createLazyModel,
  isGeminiSystemMessageSupported,
  isOpenAICompatibleToolUseSupported,
} from './lazy-model'
import type { CreateModelConfig } from './types'

export function createCustomProviderModel(
  config: CreateModelConfig,
  customProviderType: ModelProviderType | undefined,
  dependencies: ModelDependencies
): ModelInterface {
  const { settings, providerSetting, formattedApiHost, formattedApiPath, model } = config

  switch (customProviderType) {
    case ModelProviderType.Claude:
      return createLazyModel({ name: 'Custom Claude', model, apiHost: formattedApiHost }, async () => {
        const { default: CustomClaude } = await import('./definitions/models/custom-claude')
        return new CustomClaude(
          {
            apiKey: config.effectiveApiKey,
            apiHost: formattedApiHost,
            model,
            temperature: settings.temperature,
            topP: settings.topP,
            maxOutputTokens: settings.maxTokens,
            stream: settings.stream,
          },
          dependencies
        )
      })
    case ModelProviderType.Gemini:
      return createLazyModel(
        {
          name: 'Custom Gemini',
          model,
          apiHost: formattedApiHost,
          isSupportSystemMessage: () => isGeminiSystemMessageSupported(model.modelId),
        },
        async () => {
          const { default: CustomGemini } = await import('./definitions/models/custom-gemini')
          return new CustomGemini(
            {
              apiKey: config.effectiveApiKey,
              apiHost: formattedApiHost,
              model,
              temperature: settings.temperature,
              topP: settings.topP,
              maxOutputTokens: settings.maxTokens,
              stream: settings.stream,
            },
            dependencies
          )
        }
      )
    case ModelProviderType.OpenAIResponses:
      return createLazyModel({ name: 'Custom OpenAI Responses', model, apiHost: formattedApiHost }, async () => {
        const { default: CustomOpenAIResponses } = await import('./definitions/models/custom-openai-responses')
        return new CustomOpenAIResponses(
          {
            apiKey: config.effectiveApiKey,
            apiHost: formattedApiHost,
            apiPath: formattedApiPath,
            model,
            temperature: settings.temperature,
            topP: settings.topP,
            maxOutputTokens: settings.maxTokens,
            stream: settings.stream,
            useProxy: providerSetting.useProxy,
          },
          dependencies
        )
      })
    case ModelProviderType.OpenAI:
    default:
      return createLazyModel(
        {
          name: 'Custom OpenAI',
          model,
          apiHost: formattedApiHost,
          isSupportToolUse: (scope) => isOpenAICompatibleToolUseSupported(model, scope),
        },
        async () => {
          const { default: CustomOpenAI } = await import('./definitions/models/custom-openai')
          return new CustomOpenAI(
            {
              apiKey: config.effectiveApiKey,
              apiHost: formattedApiHost,
              apiPath: formattedApiPath,
              model,
              temperature: settings.temperature,
              topP: settings.topP,
              maxOutputTokens: settings.maxTokens,
              stream: settings.stream,
              useProxy: providerSetting.useProxy,
            },
            dependencies
          )
        }
      )
  }
}
