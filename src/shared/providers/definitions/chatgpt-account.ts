import { enrichModelFromRegistry } from '../../model-registry/enrich'
import { ModelProviderEnum, ModelProviderType, type ProviderModelInfo } from '../../types'
import type { ModelDependencies } from '../../types/adapters'
import { defineProvider } from '../registry'
import OpenAIResponses from './models/openai-responses'

export const CHATGPT_ACCOUNT_API_HOST = 'https://api.openai.com/v1'

export async function listChatGptAccountModels(fetch: typeof globalThis.fetch): Promise<ProviderModelInfo[]> {
  const response = await fetch(`${CHATGPT_ACCOUNT_API_HOST}/models`)
  if (!response.ok) throw new Error('chatgpt_account_model_list_invalid')
  const result = await response.json()
  if (!Array.isArray(result?.models)) throw new Error('chatgpt_account_model_list_invalid')
  const seen = new Set<string>()
  const models: ProviderModelInfo[] = []
  for (const entry of result.models) {
    if (entry?.visibility !== 'list') continue
    const id = entry.slug
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) || seen.has(id)) continue
    seen.add(id)
    const nickname = typeof entry.display_name === 'string' ? entry.display_name.trim() : undefined
    models.push(
      enrichModelFromRegistry<ProviderModelInfo>({ modelId: id, nickname, type: 'chat' }, ModelProviderEnum.ChatGPTAccount)
    )
  }
  return models
}

class ChatGptAccountResponses extends OpenAIResponses {
  constructor(
    options: Omit<ConstructorParameters<typeof OpenAIResponses>[0], 'customFetch'>,
    dependencies: ModelDependencies,
    private readonly transport: typeof globalThis.fetch
  ) {
    super({ ...options, customFetch: transport }, dependencies)
  }

  public override listModels() {
    return listChatGptAccountModels(this.transport)
  }
}

export const chatGptAccountProvider = defineProvider({
  id: ModelProviderEnum.ChatGPTAccount,
  name: 'ChatGPT',
  type: ModelProviderType.OpenAIResponses,
  modelsDevProviderId: 'openai',
  defaultSettings: { apiHost: CHATGPT_ACCOUNT_API_HOST, models: [] },
  createModel: ({ model, dependencies }) => {
    const transport = dependencies.chatGptAccount
    if (!transport) throw new Error('chatgpt_account_unavailable')
    return new ChatGptAccountResponses(
      {
        apiKey: 'native-chatgpt-account',
        apiHost: CHATGPT_ACCOUNT_API_HOST,
        apiPath: '/responses',
        model,
        stream: true,
        forceStatelessResponses: true,
      },
      dependencies,
      transport.fetch
    )
  },
})
