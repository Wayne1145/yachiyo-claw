import { newConfigs, settings } from '@shared/defaults'
import { ApiError } from '@shared/models/errors'
import { CHATGPT_ACCOUNT_API_HOST, chatGptAccountProvider } from '@shared/providers/definitions/chatgpt-account'
import OpenAIResponses from '@shared/providers/definitions/models/openai-responses'
import type { ModelDependencies } from '@shared/types/adapters'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchChatGptAccount, listChatGptModels, testChatGptAccountModel } from './chatgpt-account'

const { token, request } = vi.hoisted(() => ({ token: vi.fn(), request: vi.fn() }))
vi.mock('@/platform/native/yachiyo_chatgpt_account', () => ({
  chatGptAccountNative: { getAccessToken: token },
}))
vi.mock('@/utils/mobile-request', () => ({ handleMobileRequest: request }))

afterEach(() => vi.resetAllMocks())

function eventStream(...events: object[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

describe('ChatGPT account model transport', () => {
  it('rejects altered hosts or paths before accessing the bearer token', async () => {
    await expect(fetchChatGptAccount('https://example.com/v1/models')).rejects.toThrow('endpoint_denied')
    await expect(fetchChatGptAccount('https://api.openai.com/v1/files')).rejects.toThrow('endpoint_denied')
    expect(token).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it('replaces supplied credentials and accepts only the supported model endpoints', async () => {
    token.mockResolvedValue({ accessToken: 'mock-credential' })
    request.mockResolvedValue(new Response('{}'))
    const body = JSON.stringify({
      model: 'example', input: 'OK', stream: false, store: true, max_output_tokens: 16,
      previous_response_id: 'resp_old', temperature: 0.5, max_tool_calls: 3,
    })
    await fetchChatGptAccount('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong', 'OpenAI-Organization': 'ignored' },
      body,
    })
    const [url, method, headers, sentBody, options] = request.mock.calls[0]
    expect(url).toBe('https://api.openai.com/v1/responses')
    expect(method).toBe('POST')
    expect(headers.get('authorization')).toBe('Bearer mock-credential')
    expect(headers.has('openai-organization')).toBe(false)
    expect(JSON.parse(sentBody)).toEqual({
      model: 'example',
      input: [{ role: 'user', content: 'OK' }],
      stream: true,
      store: false,
    })
    expect(options.disableRedirects).toBe(true)
  })

  it('normalizes system messages without changing tool calls and outputs', async () => {
    token.mockResolvedValue({ accessToken: 'mock-credential' })
    request.mockResolvedValue(new Response('{}'))
    const history = [
      { role: 'system', content: 'Instructions' },
      { type: 'function_call', call_id: 'test-call', name: 'sample', arguments: '{}' },
      { type: 'function_call_output', call_id: 'test-call', output: 'Done' },
    ]
    const responses = new Request('https://api.openai.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'example', input: history }),
    })
    await fetchChatGptAccount(responses)
    expect(JSON.parse(request.mock.calls[0][3]).input).toEqual([{ ...history[0], role: 'developer' }, ...history.slice(1)])
  })

  it('lists visible, valid, distinct slugs through both normal model-list entry points', async () => {
    token.mockResolvedValue({ accessToken: 'mock-credential' })
    request.mockImplementation(async () =>
      new Response(JSON.stringify({
        object: 'model_catalog',
        models: [
          { slug: 'gpt-5.4', visibility: 'list', display_name: 'GPT Example' },
          { slug: 'gpt-5.4', visibility: 'list', display_name: 'Duplicate' },
          { slug: 'gpt-5.2', visibility: 'hidden' },
          { slug: 'gpt-5.3' },
          { slug: 'a b', visibility: 'list' },
          null,
        ],
      }))
    )
    const catalog = await listChatGptModels()
    expect(catalog).toHaveLength(1)
    expect(catalog[0]).toMatchObject({ modelId: 'gpt-5.4', nickname: 'GPT Example', type: 'chat' })
    const dependencies = { chatGptAccount: { fetch: fetchChatGptAccount } } as ModelDependencies
    const model = chatGptAccountProvider.createModel({
      model: catalog[0],
      settings: { stream: false },
      globalSettings: settings(),
      config: newConfigs(),
      dependencies,
      providerSetting: {},
      formattedApiHost: CHATGPT_ACCOUNT_API_HOST,
      formattedApiPath: '/responses',
      effectiveApiKey: '',
    })
    if (!(model instanceof OpenAIResponses)) throw new Error('Expected the Responses provider')
    expect(model.options.stream).toBe(true)
    expect(await model.listModels()).toEqual(catalog)
  })

  it('only reports a successful test after reading the completed event', async () => {
    token.mockResolvedValue({ accessToken: 'mock-credential' })
    request.mockResolvedValue(eventStream(
      { type: 'response.created' },
      { type: 'response.output_text.delta', delta: 'OK.' },
      { type: 'response.completed' },
    ))
    await expect(testChatGptAccountModel('example')).resolves.toBeUndefined()
    expect(JSON.parse(request.mock.calls[0][3])).toEqual({
      model: 'example', input: [{ role: 'user', content: 'Reply with OK.' }], stream: true, store: false,
    })
  })

  it.each([
    [{ type: 'response.output_text.delta' }, 'chatgpt_account_response_incomplete'],
    [{ type: 'response.incomplete' }, 'chatgpt_account_response_incomplete'],
    [{ type: 'response.failed', response: { error: { code: 'unrecognized', message: 'private' } } }, 'chatgpt_account_response_failed'],
    [{ type: 'error', code: 'subscription_sharing_usage_limit_exceeded' }, 'subscription_sharing_usage_limit_exceeded'],
  ])('rejects unsuccessful response event %j', async (event, expected) => {
    token.mockResolvedValue({ accessToken: 'mock-credential' })
    request.mockResolvedValue(eventStream(event))
    await expect(testChatGptAccountModel('example')).rejects.toThrow(expected)
  })

  it('keeps the HTTP status and documented code without forwarding arbitrary upstream error data', async () => {
    token.mockResolvedValue({ accessToken: 'mock-credential' })
    request.mockRejectedValue(new ApiError('Status Code 403', JSON.stringify({
      error: { code: 'subscription_sharing_user_not_eligible', message: 'private' },
    }), 403))
    await expect(testChatGptAccountModel('example')).rejects.toMatchObject({
      statusCode: 403,
      message: 'API Error: subscription_sharing_user_not_eligible',
      responseBody: '{"error":{"code":"subscription_sharing_user_not_eligible"}}',
    })
  })
})
