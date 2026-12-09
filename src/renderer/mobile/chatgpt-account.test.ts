import { newConfigs, settings } from '@shared/defaults'
import { ApiError } from '@shared/models/errors'
import { resolveModel } from '@shared/providers'
import { CHATGPT_ACCOUNT_API_HOST, chatGptAccountProvider } from '@shared/providers/definitions/chatgpt-account'
import OpenAIResponses from '@shared/providers/definitions/models/openai-responses'
import type { ModelDependencies } from '@shared/types/adapters'
import { afterEach, describe, expect, it, vi } from 'vitest'
import platform from '@/platform'
import { buildToolsForSession } from '@/stores/session/tools-builder'
import {
  CODEX_ACCOUNT_API_HOST,
  fetchChatGptAccount,
  listChatGptModels,
  testChatGptAccountModel,
} from './chatgpt-account'

const { token, request, rustCoreAvailable, codexNormalizeRequest, validateUrlSsrf } = vi.hoisted(() => ({
  token: vi.fn(),
  request: vi.fn(),
  rustCoreAvailable: vi.fn(),
  codexNormalizeRequest: vi.fn(),
  validateUrlSsrf: vi.fn(),
}))
vi.mock('@/platform/native/yachiyo_chatgpt_account', () => ({
  chatGptAccountNative: { getAccessToken: token },
}))
vi.mock('@/platform/native/yachiyo_rust_core', () => ({
  isRustCoreAvailable: rustCoreAvailable,
  yachiyoRustCoreNative: { codexNormalizeRequest, validateUrlSsrf },
}))
vi.mock('@/utils/mobile-request', () => ({ handleMobileRequest: request }))
vi.mock('@/variables', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/variables')>()),
  CHATBOX_BUILD_PLATFORM: 'android',
}))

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
    const model = await resolveModel(
      chatGptAccountProvider.createModel({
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
    )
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

  it('rejects invalid response bodies before requesting a bearer token', async () => {
    await expect(
      fetchChatGptAccount('https://api.openai.com/v1/responses', { method: 'POST', body: '{bad json' })
    ).rejects.toThrow('chatgpt_account_invalid_request')
    expect(token).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it('routes Codex OAuth sessions to chatgpt.com/backend-api/codex with required headers and instructions', async () => {
    const jwtPayload = Buffer.from(
      JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_from_jwt' } })
    ).toString('base64url')
    const codexJwt = `eyJhbGciOiJSUzI1NiJ9.${jwtPayload}.sig`

    token.mockResolvedValue({ accessToken: codexJwt, authMode: 'codex' })
    request.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          models: [
            {
              slug: 'gpt-5.3-codex',
              visibility: 'list',
              display_name: 'GPT-5.3 Codex',
              context_window: 272_000,
              input_modalities: ['text', 'image'],
              supported_reasoning_levels: [{ effort: 'medium' }],
              supported_in_api: true,
            },
          ],
        })
      )
    )

    const models = await listChatGptModels()
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      modelId: 'gpt-5.3-codex',
      nickname: 'GPT-5.3 Codex',
      type: 'chat',
      contextWindow: 272_000,
      capabilities: expect.arrayContaining(['vision', 'reasoning', 'tool_use']),
    })

    const [modelsUrl, modelsMethod, modelsHeaders] = request.mock.calls[0]
    expect(modelsUrl).toMatch(new RegExp(`^${CODEX_ACCOUNT_API_HOST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/models\\?client_version=`))
    expect(modelsMethod).toBe('GET')
    expect(modelsHeaders.get('authorization')).toBe(`Bearer ${codexJwt}`)
    expect(modelsHeaders.get('chatgpt-account-id')).toBe('acct_from_jwt')
    expect(modelsHeaders.get('originator')).toBe('codex_cli_rs')
    expect(modelsHeaders.get('user-agent')).toMatch(/^codex_cli_rs\//)

    token.mockResolvedValue({ accessToken: codexJwt, authMode: 'codex', accountId: 'acct_explicit' })
    request.mockResolvedValueOnce(eventStream({ type: 'response.done' }))

    await expect(testChatGptAccountModel('gpt-5.3-codex')).resolves.toBeUndefined()
    const [respUrl, respMethod, respHeaders, respBody] = request.mock.calls[1]
    expect(respUrl).toBe(`${CODEX_ACCOUNT_API_HOST}/responses`)
    expect(respMethod).toBe('POST')
    expect(respHeaders.get('chatgpt-account-id')).toBe('acct_explicit')
    expect(respHeaders.get('originator')).toBe('codex_cli_rs')
    expect(respHeaders.get('openai-beta')).toBe('responses=experimental')
    expect(JSON.parse(respBody)).toEqual({
      model: 'gpt-5.3-codex',
      input: [{ role: 'user', content: 'Reply with OK.' }],
      instructions: 'You are a helpful assistant.',
      stream: true,
      store: false,
    })
  })

  it('preserves explicit Codex instructions and retries once with forceRefresh on HTTP 401', async () => {
    token
      .mockResolvedValueOnce({ accessToken: 'stale-token', authMode: 'codex', accountId: 'acct_1' })
      .mockResolvedValueOnce({ accessToken: 'fresh-token', authMode: 'codex', accountId: 'acct_1' })
    request
      .mockRejectedValueOnce(new ApiError('Status Code 401', JSON.stringify({ error: { code: 'token_expired' } }), 401))
      .mockResolvedValueOnce(new Response('ok'))

    const response = await fetchChatGptAccount('https://api.openai.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gpt-5.4',
        instructions: 'Custom coding prompt',
        input: [{ role: 'system', content: 'Repo rules' }, { role: 'user', content: 'Hi' }],
      }),
    })
    expect(response.ok).toBe(true)
    expect(token).toHaveBeenNthCalledWith(1)
    expect(token).toHaveBeenNthCalledWith(2, { forceRefresh: true, staleAccessToken: 'stale-token' })
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[1][2].get('authorization')).toBe('Bearer fresh-token')
    expect(JSON.parse(request.mock.calls[1][3])).toEqual({
      model: 'gpt-5.4',
      instructions: 'Custom coding prompt',
      input: [{ role: 'developer', content: 'Repo rules' }, { role: 'user', content: 'Hi' }],
      stream: true,
      store: false,
    })
  })

  it('coalesces concurrent HTTP 401 refreshes into a single native forceRefresh call', async () => {
    let resolveRefresh!: (value: { accessToken: string; authMode: 'codex'; accountId: string }) => void
    const refreshPromise = new Promise<{ accessToken: string; authMode: 'codex'; accountId: string }>((resolve) => {
      resolveRefresh = resolve
    })
    token
      .mockResolvedValueOnce({ accessToken: 'expiring-token', authMode: 'codex', accountId: 'acct_1' })
      .mockReturnValueOnce(refreshPromise)

    request
      .mockRejectedValueOnce(new ApiError('Status Code 401', JSON.stringify({ error: { code: 'token_expired' } }), 401))
      .mockRejectedValueOnce(new ApiError('Status Code 401', JSON.stringify({ error: { code: 'token_expired' } }), 401))
      .mockResolvedValueOnce(new Response('first-ok'))
      .mockResolvedValueOnce(new Response('second-ok'))

    const req1 = fetchChatGptAccount('https://api.openai.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-5.4', input: 'first', stream: true }),
    })
    const req2 = fetchChatGptAccount('https://api.openai.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-5.4', input: 'second', stream: true }),
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    resolveRefresh({ accessToken: 'rotated-token', authMode: 'codex', accountId: 'acct_1' })
    const [res1, res2] = await Promise.all([req1, req2])

    expect(await res1.text()).toBe('first-ok')
    expect(await res2.text()).toBe('second-ok')
    // 1 coalesced initial read + 1 coalesced forceRefresh = 2 total native bridge calls.
    expect(token).toHaveBeenCalledTimes(2)
    expect(token).toHaveBeenNthCalledWith(2, { forceRefresh: true, staleAccessToken: 'expiring-token' })
  })

  it('strips Codex-unsupported fields, preserves reasoning/tools/session headers, and buffers non-streaming SSE into JSON', async () => {
    token.mockResolvedValue({ accessToken: 'codex-tok', authMode: 'codex', accountId: 'acct_9' })
    request.mockResolvedValueOnce(
      eventStream(
        { type: 'response.created', response: { id: 'resp_codex_1' } },
        { type: 'response.reasoning_summary_text.delta', delta: 'Thinking...' },
        { type: 'response.output_text.delta', delta: 'Hello' },
        { type: 'response.function_call_arguments.delta', delta: '{}' },
        {
          type: 'response.completed',
          response: { id: 'resp_codex_1', status: 'completed', output: [{ type: 'message', content: 'Hello' }] },
        }
      )
    )

    const response = await fetchChatGptAccount('https://api.openai.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gpt-5.3-codex',
        stream: false,
        store: true,
        service_tier: 'flex',
        max_output_tokens: 1024,
        prompt_cache_key: 'session-abc-123',
        reasoning: { effort: 'high', summary: 'auto' },
        include: ['reasoning.encrypted_content'],
        tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} } }],
        tool_choice: 'auto',
        parallel_tool_calls: true,
        input: [
          { type: 'item_reference', id: 'rs_stale' },
          { role: 'user', content: 'Check repo' },
        ],
      }),
    })

    const [, , headers, sentBody] = request.mock.calls[0]
    expect(headers.get('session_id')).toBe('session-abc-123')
    expect(headers.get('conversation_id')).toBe('session-abc-123')
    expect(JSON.parse(sentBody)).toEqual({
      model: 'gpt-5.3-codex',
      stream: true,
      store: false,
      instructions: 'You are a helpful assistant.',
      prompt_cache_key: 'session-abc-123',
      reasoning: { effort: 'high', summary: 'auto' },
      include: ['reasoning.encrypted_content'],
      tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} } }],
      tool_choice: 'auto',
      parallel_tool_calls: true,
      input: [{ role: 'user', content: 'Check repo' }],
    })
    expect(response.headers.get('content-type')).toBe('application/json')
    expect(await response.json()).toEqual({
      id: 'resp_codex_1',
      status: 'completed',
      output: [{ type: 'message', content: 'Hello' }],
    })
  })

  it('falls back to curated Codex models on non-auth catalog failures while propagating 401/403 errors', async () => {
    token.mockResolvedValue({ accessToken: 'codex-tok', authMode: 'codex', accountId: 'acct_1' })
    request.mockRejectedValueOnce(new ApiError('Status Code 404', '{}', 404))
    const fallback = await listChatGptModels()
    expect(fallback.some((m) => m.modelId === 'gpt-5.4')).toBe(true)
    expect(fallback.some((m) => m.modelId === 'gpt-5.3-codex' && m.capabilities?.includes('reasoning'))).toBe(true)

    request.mockResolvedValueOnce(new Response(JSON.stringify({ models: [{ slug: 'gpt-5.3-codex', visibility: 'list' }] })))
    const sparse = await listChatGptModels()
    expect(sparse[0]).toMatchObject({
      modelId: 'gpt-5.3-codex',
      capabilities: expect.arrayContaining(['vision', 'tool_use', 'reasoning']),
    })

    // Auth failures must never be masked by fallback models.
    token
      .mockResolvedValueOnce({ accessToken: 'codex-tok', authMode: 'codex', accountId: 'acct_1' })
      .mockResolvedValueOnce({ accessToken: 'codex-tok', authMode: 'codex', accountId: 'acct_1' })
    request.mockRejectedValueOnce(new ApiError('Status Code 401', JSON.stringify({ error: { code: 'token_expired' } }), 401))
    await expect(listChatGptModels()).rejects.toMatchObject({ statusCode: 401 })
  })

  it('enables forceReasoning in ChatGptAccountResponses for reasoning-capable Codex models', async () => {
    const dependencies = { chatGptAccount: { fetch: fetchChatGptAccount } } as ModelDependencies
    const model = await resolveModel(
      chatGptAccountProvider.createModel({
        model: { modelId: 'gpt-5.3-codex', capabilities: ['vision', 'tool_use', 'reasoning'], type: 'chat' },
        settings: { stream: true },
        globalSettings: settings(),
        config: newConfigs(),
        dependencies,
        providerSetting: {},
        formattedApiHost: CHATGPT_ACCOUNT_API_HOST,
        formattedApiPath: '/responses',
        effectiveApiKey: '',
      })
    )
    const callSettings = (
      model as unknown as { getCallSettings: (opts: Record<string, unknown>) => Record<string, unknown> }
    ).getCallSettings({
      providerOptions: { openai: { reasoningEffort: 'high' } },
    })
    expect(callSettings.providerOptions).toMatchObject({
      openai: { reasoningEffort: 'high', store: false, forceReasoning: true },
    })
  })

  it('surfaces Codex detail.code errors cleanly', async () => {
    token.mockResolvedValue({ accessToken: 'codex-token', authMode: 'codex', accountId: 'acct_1' })
    request.mockRejectedValue(
      new ApiError('Status Code 429', JSON.stringify({ detail: { code: 'usage_limit_reached' } }), 429)
    )
    await expect(testChatGptAccountModel('gpt-5.4')).rejects.toMatchObject({
      statusCode: 429,
      message: 'API Error: usage_limit_reached',
    })
  })

  it('normalizes Codex requests and verifies pinned upstream endpoints purely in JS with zero RustCore JNI round-trips', async () => {
    rustCoreAvailable.mockResolvedValue(true)
    token.mockResolvedValue({ accessToken: 'codex-tok', authMode: 'codex', accountId: 'acct_rust' })
    request.mockResolvedValueOnce(new Response('ok'))

    await fetchChatGptAccount('https://api.openai.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gpt-5.4',
        input: 'hello',
        prompt_cache_key: 'sess-rust-1',
        service_tier: 'flex',
        temperature: 0.9,
        stream: true,
      }),
    })

    // Both negative-ROI codexNormalizeRequest and pinned-host validateUrlSsrf JNI hops are permanently removed.
    expect(rustCoreAvailable).not.toHaveBeenCalled()
    expect(codexNormalizeRequest).not.toHaveBeenCalled()
    expect(validateUrlSsrf).not.toHaveBeenCalled()
    const [url, , headers, sentBody] = request.mock.calls[0]
    expect(url).toBe(`${CODEX_ACCOUNT_API_HOST}/responses`)
    expect(headers.get('authorization')).toBe('Bearer codex-tok')
    expect(headers.get('chatgpt-account-id')).toBe('acct_rust')
    expect(headers.get('originator')).toBe('codex_cli_rs')
    expect(headers.get('openai-beta')).toBe('responses=experimental')
    expect(headers.get('session_id')).toBe('sess-rust-1')
    expect(headers.get('conversation_id')).toBe('sess-rust-1')
    expect(JSON.parse(sentBody)).toEqual({
      model: 'gpt-5.4',
      instructions: 'You are a helpful assistant.',
      prompt_cache_key: 'sess-rust-1',
      input: [{ role: 'user', content: 'hello' }],
      stream: true,
      store: false,
    })
  })

  it('sanitizes Codex upstream 400 detail/message/param diagnostics while redacting secrets, emails, and query strings', async () => {
    token.mockResolvedValue({ accessToken: 'codex-tok', authMode: 'codex', accountId: 'acct_400' })
    request.mockRejectedValueOnce(
      new ApiError(
        'Status Code 400',
        JSON.stringify({
          detail:
            'Invalid tool_choice for user alice@example.com with Bearer secret_token_123 sk-1234567890abcdef at https://chatgpt.com/backend-api/codex/responses?token=leak&foo=bar',
        }),
        400
      )
    )

    const err1 = await fetchChatGptAccount('https://api.openai.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6.2-sol', input: 'hi', stream: true }),
    }).catch((e) => e)

    expect(err1).toBeInstanceOf(ApiError)
    if (!(err1 instanceof ApiError)) throw new Error('Expected ApiError')
    expect(err1.statusCode).toBe(400)
    expect(err1.message).toBe('API Error: chatgpt_account_request_failed')
    const parsed1 = JSON.parse(err1.responseBody || '{}')
    expect(parsed1.error.code).toBe('chatgpt_account_request_failed')
    expect(parsed1.error.message).toContain('Invalid tool_choice')
    expect(parsed1.error.message).not.toContain('alice@example.com')
    expect(parsed1.error.message).not.toContain('secret_token_123')
    expect(parsed1.error.message).not.toContain('sk-1234567890abcdef')
    expect(parsed1.error.message).not.toContain('token=leak')
    expect(parsed1.error.message.length).toBeLessThanOrEqual(240)

    // Structured OpenAI invalid_request_error preserves sanitized message & param
    request.mockRejectedValueOnce(
      new ApiError(
        'Status Code 400',
        JSON.stringify({
          error: {
            type: 'invalid_request_error',
            message: `Schema validation failed: ${'x'.repeat(300)}`,
            param: 'tools[2].parameters',
          },
        }),
        400
      )
    )
    const err2 = await fetchChatGptAccount('https://api.openai.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6.2-sol', input: 'hi', stream: true }),
    }).catch((e) => e)
    expect(err2).toBeInstanceOf(ApiError)
    if (!(err2 instanceof ApiError)) throw new Error('Expected ApiError')
    const parsed2 = JSON.parse(err2.responseBody || '{}')
    expect(parsed2.error.code).toBe('invalid_request_error')
    expect(parsed2.error.param).toBe('tools[2].parameters')
    expect(parsed2.error.message.length).toBeLessThanOrEqual(240)

    // FastAPI validation array `{ detail: [{ loc, msg }] }` is also surfaced cleanly
    request.mockRejectedValueOnce(
      new ApiError(
        'Status Code 422',
        JSON.stringify({
          detail: [{ loc: ['body', 'tool_choice'], msg: 'Input should be "auto"' }],
        }),
        422
      )
    )
    const err3 = await fetchChatGptAccount('https://api.openai.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6.2-sol', input: 'hi', stream: true }),
    }).catch((e) => e)
    expect(err3).toBeInstanceOf(ApiError)
    if (!(err3 instanceof ApiError)) throw new Error('Expected ApiError')
    const parsed3 = JSON.parse(err3.responseBody || '{}')
    expect(parsed3.error.param).toBe('body.tool_choice')
    expect(parsed3.error.message).toContain('Input should be "auto"')
  })

  it('E2E: ChatGptAccountResponses + real Agent buildToolsForSession after normal chat history sends a valid Codex payload', async () => {
    token.mockResolvedValue({ accessToken: 'codex-tok-e2e', authMode: 'codex', accountId: 'acct_e2e' })
    request.mockResolvedValueOnce(
      eventStream(
        { type: 'response.created', response: { id: 'resp_e2e_1' } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { id: 'msg_e2e_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] },
        },
        { type: 'response.output_text.delta', item_id: 'msg_e2e_1', output_index: 0, content_index: 0, delta: '好的，已切换至 Agent 模式。' },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            id: 'msg_e2e_1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: '好的，已切换至 Agent 模式。', annotations: [] }],
          },
        },
        {
          type: 'response.completed',
          response: {
            id: 'resp_e2e_1',
            status: 'completed',
            usage: { input_tokens: 100, output_tokens: 12, total_tokens: 112 },
          },
        }
      )
    )

    const dependencies = { chatGptAccount: { fetch: fetchChatGptAccount } } as ModelDependencies
    const model = chatGptAccountProvider.createModel({
      model: {
        modelId: 'gpt-6.2-sol',
        nickname: 'GPT-6.2-Sol',
        type: 'chat',
        capabilities: ['vision', 'tool_use', 'reasoning'],
      },
      settings: { stream: true, reasoningStrength: 'medium' },
      globalSettings: settings(),
      config: newConfigs(),
      dependencies,
      providerSetting: {},
      formattedApiHost: CHATGPT_ACCOUNT_API_HOST,
      formattedApiPath: '/responses',
      effectiveApiKey: '',
    })

    const originalPlatformType = platform.type
    platform.type = 'mobile'
    let tools: Awaited<ReturnType<typeof buildToolsForSession>>['tools']
    let instructions: string
    try {
      const built = await buildToolsForSession(model, {
        messages: [],
        featureOptions: {
          'core-agent': { agentMode: true },
          sandbox: { sandboxEnabled: true },
          workspace: { sandboxEnabled: true },
          'web-search': { webBrowsing: false },
        },
      })
      tools = built.tools
      instructions = built.instructions
    } finally {
      platform.type = originalPlatformType
    }

    // Ensure real Android Agent + Sandbox + Workspace tools were built (including workspace_apply_patch & workspace_preview).
    expect(tools).toHaveProperty('agent_complete')
    expect(tools).toHaveProperty('workspace_apply_patch')
    expect(tools).toHaveProperty('workspace_preview')

    await model.chat(
      [
        { role: 'system', content: instructions || 'You are an Agent assistant.' },
        { role: 'user', content: [{ type: 'text', text: '你好' }] },
        { role: 'assistant', content: [{ type: 'text', text: '你好！' }] },
        { role: 'user', content: [{ type: 'text', text: '继续' }] },
      ],
      {
        agentMode: true,
        tools,
        providerOptions: { openai: { reasoningEffort: 'medium' } },
      }
    )

    expect(request).toHaveBeenCalledTimes(1)
    const [url, method, headers, sentBody] = request.mock.calls[0]
    expect(url).toBe(`${CODEX_ACCOUNT_API_HOST}/responses`)
    expect(method).toBe('POST')
    expect(headers.get('chatgpt-account-id')).toBe('acct_e2e')

    // Raw JSON checks: ZERO unsupported schema keywords or RE2-incompatible lookarounds
    expect(sentBody).not.toContain('"oneOf"')
    expect(sentBody).not.toContain('"$schema"')
    expect(sentBody).not.toContain('(?!')
    expect(sentBody).not.toContain('(?=')
    expect(sentBody).not.toContain('(?<!')
    expect(sentBody).not.toContain('(?<=')

    const parsed = JSON.parse(sentBody) as {
      model: string
      store: boolean
      stream: boolean
      instructions: string
      tool_choice: unknown
      reasoning?: { effort?: string }
      tools: Array<{ type: string; name?: string; strict?: boolean; parameters?: Record<string, unknown> }>
      input: Array<Record<string, unknown>>
    }

    expect(parsed.model).toBe('gpt-6.2-sol')
    expect(parsed.store).toBe(false)
    expect(parsed.stream).toBe(true)
    expect(typeof parsed.instructions).toBe('string')
    expect(parsed.instructions.trim().length).toBeGreaterThan(0)
    expect(parsed.tool_choice).toBe('auto')
    expect(parsed.reasoning?.effort).toBe('medium')

    // Every function tool has a valid object schema with properties and no incompatible strict flag
    const previewTool = parsed.tools.find((t) => t.name === 'workspace_preview')
    expect(previewTool?.parameters?.type).toBe('object')
    expect((previewTool?.parameters?.properties as Record<string, { pattern?: string }>)?.path?.pattern).toBe(
      '^\\/[^\\\\]*$'
    )
    const patchTool = parsed.tools.find((t) => t.name === 'workspace_apply_patch')
    expect(JSON.stringify(patchTool)).toContain('"anyOf"')
    expect(JSON.stringify(patchTool)).not.toContain('"oneOf"')

    // Conversation history from normal chat -> Agent is valid Codex input
    expect(parsed.input).toHaveLength(4)
    expect(parsed.input[0]).toMatchObject({ role: 'developer' })
    expect(parsed.input[1]).toEqual({ role: 'user', content: [{ type: 'input_text', text: '你好' }] })
    expect(parsed.input[2]).toEqual({ role: 'assistant', content: [{ type: 'output_text', text: '你好！' }] })
    expect(parsed.input[3]).toEqual({ role: 'user', content: [{ type: 'input_text', text: '继续' }] })
  })

  it('sanitizes item_reference, unpaired tool calls, orphaned reasoning, non-string tool outputs, and invalid IDs in chatgpt mode with store=false', async () => {
    token.mockResolvedValue({ accessToken: 'mock-credential', authMode: 'chatgpt' })
    request.mockResolvedValue(new Response('{}'))

    const dirtyInput = [
      { type: 'item_reference', id: 'rs_ref_1' },
      { role: 'user', id: 'local-u1', content: [{ type: 'input_text', text: 'Check ubuntu' }] },
      { type: 'reasoning', id: 'rs_orphan_step', encrypted_content: 'enc_old' },
      { type: 'function_call', id: 'bad-id', call_id: 'orphan_call', name: 'android_observe', arguments: '{}' },
      { type: 'function_call_output', call_id: 'missing_call', output: 'stale' },
      { type: 'reasoning', id: 'rs_ok_step', encrypted_content: 'enc_ok' },
      { type: 'function_call', id: 'fc_ok_1', call_id: 'call_valid', name: 'sandbox_bash', arguments: '{"command":"id"}' },
      {
        type: 'function_call_output',
        id: 'bad-fco',
        call_id: 'call_valid',
        output: [{ type: 'text', text: 'uid=0(root)' }],
      },
      { type: 'reasoning', id: 'rs_trailing_orphan', encrypted_content: 'enc_trailing' },
    ]

    await fetchChatGptAccount('https://api.openai.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-5.4', store: true, input: dirtyInput }),
    })

    const sent = JSON.parse(request.mock.calls[0][3] as string) as { store: boolean; input: unknown[] }
    expect(sent.store).toBe(false)
    expect(sent.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'Check ubuntu' }] },
      { type: 'reasoning', id: 'rs_ok_step', encrypted_content: 'enc_ok' },
      { type: 'function_call', id: 'fc_ok_1', call_id: 'call_valid', name: 'sandbox_bash', arguments: '{"command":"id"}' },
      { type: 'function_call_output', call_id: 'call_valid', output: '[{"type":"text","text":"uid=0(root)"}]' },
    ])
  })
})
