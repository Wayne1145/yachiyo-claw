import type { ProviderModelInfo } from '../types'
import type { ModelDependencies } from '../types/adapters'
import { ApiError } from './errors'

interface ListModelsResponse {
  object: 'list'
  data: {
    id: string
    object: 'model'
    created: number
    owned_by?: string
    // OpenRouter specific fields
    name?: string
    context_length?: number
    context_window?: number
    max_context_length?: number
    input_token_limit?: number
    max_model_len?: number
    architecture?: {
      input_modalities?: string[]
      output_modalities?: string[]
      tokenizer?: string
    }
    pricing?: {
      prompt?: string
      completion?: string
      image?: string
      request?: string
      web_search?: string
      internal_reasoning?: string
    }
    top_provider?: {
      is_moderated?: boolean
    }
    canonical_slug?: string
    hugging_face_id?: string
    per_request_limits?: Record<string, unknown>
    supported_parameters?: string[]
  }[]
}

export async function fetchRemoteModels(
  params: {
    apiHost: string
    apiKey: string
    useProxy?: boolean
    extraHeaders?: Record<string, string>
    customFetch?: typeof globalThis.fetch
  },
  dependencies: ModelDependencies
): Promise<ProviderModelInfo[]> {
  const headers = {
    Authorization: `Bearer ${params.apiKey}`,
    ...(params.extraHeaders || {}),
  }
  const response = params.customFetch
    ? await params.customFetch(`${params.apiHost}/models`, {
        method: 'GET',
        headers,
      })
    : await dependencies.request.apiRequest({
        url: `${params.apiHost}/models`,
        method: 'GET',
        headers,
        useProxy: params.useProxy,
      })
  const json: ListModelsResponse = await response.json()
  if (!json.data) {
    throw new ApiError(JSON.stringify(json))
  }
  return json.data.map((item) => {
    const modelInfo: ProviderModelInfo = {
      modelId: item.id,
      type: 'chat',
    }

    if (item.name) {
      modelInfo.nickname = item.name
    }

    const contextWindow =
      item.context_length ??
      item.context_window ??
      item.max_context_length ??
      item.input_token_limit ??
      item.max_model_len
    if (contextWindow && contextWindow > 0) {
      modelInfo.contextWindow = contextWindow
    }

    if (item.architecture) {
      const capabilities: ProviderModelInfo['capabilities'] = []

      if (item.architecture.input_modalities?.includes('image')) {
        capabilities.push('vision')
      }

      if (item.pricing?.web_search && item.pricing.web_search !== '0') {
        capabilities.push('web_search')
      }

      if (item.pricing?.internal_reasoning && item.pricing.internal_reasoning !== '0') {
        capabilities.push('reasoning')
      }

      if (capabilities.length > 0) {
        modelInfo.capabilities = capabilities
      }
    }

    return modelInfo
  })
}
