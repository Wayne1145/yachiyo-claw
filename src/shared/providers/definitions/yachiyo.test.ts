import { describe, expect, it, vi } from 'vitest'
import { chatSessionSettings } from '../../defaults'
import { ModelProviderEnum, ModelProviderType } from '../../types'
import type { ModelDependencies } from '../../types/adapters'
import { resolveModel } from '../lazy-model'
import Claude from './models/claude'
import OpenAI from './models/openai'
import OpenAIResponses from './models/openai-responses'
import { YACHIYO_API_HOST, YACHIYO_DEFAULT_MODEL, yachiyoProvider } from './yachiyo'

const DISCOVERED_MODEL = 'gpt-upstream-current'

function createDependencies(apiRequest = vi.fn()): ModelDependencies {
  return {
    request: {
      apiRequest,
      fetchWithOptions: vi.fn(),
    },
    storage: {
      getImage: vi.fn(),
      saveImage: vi.fn(),
    },
    sentry: {
      captureException: vi.fn(),
      withScope: vi.fn(),
    },
    getRemoteConfig: vi.fn(),
    platformType: 'mobile',
  }
}

function createYachiyoModel(
  dependencies: ModelDependencies,
  apiKey = 'test-key',
  formattedApiHost = YACHIYO_API_HOST,
  apiStyle: 'openai' | 'openai-responses' | 'anthropic' = 'openai'
) {
  return yachiyoProvider.createModel({
    settings: chatSessionSettings(),
    globalSettings: {} as never,
    config: { uuid: 'test' },
    dependencies,
    providerSetting: {},
    formattedApiHost,
    formattedApiPath: '/chat/completions',
    model: { modelId: DISCOVERED_MODEL, apiStyle },
    effectiveApiKey: apiKey,
  })
}

describe('Yachiyo provider', () => {
  it('uses the built-in endpoint without a hardcoded model catalog', () => {
    expect(yachiyoProvider.id).toBe(ModelProviderEnum.Yachiyo)
    expect(yachiyoProvider.type).toBe(ModelProviderType.OpenAI)
    expect(yachiyoProvider.defaultSettings).toMatchObject({
      apiHost: YACHIYO_API_HOST,
      apiPath: '/chat/completions',
      models: [],
    })
    expect(chatSessionSettings()).toMatchObject({
      provider: ModelProviderEnum.Yachiyo,
      modelId: YACHIYO_DEFAULT_MODEL,
    })
  })

  it('supports Responses and Anthropic transports for each configured model', async () => {
    const responses = await resolveModel(
      createYachiyoModel(createDependencies(), 'test-key', YACHIYO_API_HOST, 'openai-responses')
    )
    const anthropic = await resolveModel(
      createYachiyoModel(createDependencies(), 'test-key', YACHIYO_API_HOST, 'anthropic')
    )

    expect(responses).toBeInstanceOf(OpenAIResponses)
    expect((responses as OpenAIResponses).options).toMatchObject({
      apiHost: YACHIYO_API_HOST,
      apiPath: '/responses',
    })
    expect(anthropic).toBeInstanceOf(Claude)
    expect((anthropic as Claude).options.claudeApiHost).toBe(YACHIYO_API_HOST)
  })

  it('creates the shared OpenAI Chat Completions transport', async () => {
    const lazy = createYachiyoModel(createDependencies())
    expect(lazy.isSupportToolUse()).toBe(true)
    const model = await resolveModel(lazy)

    expect(model).toBeInstanceOf(OpenAI)
    expect((model as OpenAI).options).toMatchObject({
      apiKey: 'test-key',
      apiHost: YACHIYO_API_HOST,
      model: { modelId: DISCOVERED_MODEL },
    })
    expect(model.isSupportToolUse()).toBe(true)
  })

  it('ignores a stored host override for the product service', async () => {
    const model = await resolveModel(createYachiyoModel(createDependencies(), 'test-key', 'https://untrusted.example/v1'))

    expect((model as OpenAI).options.apiHost).toBe(YACHIYO_API_HOST)
  })

  it('lists models from the authenticated v1 endpoint', async () => {
    const apiRequest = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          object: 'list',
          data: [{ id: DISCOVERED_MODEL, object: 'model', created: 0 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    const model = await resolveModel(createYachiyoModel(createDependencies(apiRequest), 'secret-test-key'))

    await expect((model as OpenAI).listModels()).resolves.toEqual([{ modelId: DISCOVERED_MODEL, type: 'chat' }])
    expect(apiRequest).toHaveBeenCalledWith({
      url: `${YACHIYO_API_HOST}/models`,
      method: 'GET',
      headers: { Authorization: 'Bearer secret-test-key' },
      useProxy: false,
    })
  })
})
