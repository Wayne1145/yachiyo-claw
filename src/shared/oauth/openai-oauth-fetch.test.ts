import type { ModelDependencies } from '@shared/types/adapters'
import { describe, expect, it, vi } from 'vitest'
import {
  createOpenAIOAuthFetch,
  normalizeResponsesCallId,
  normalizeResponsesPayload,
  sanitizeResponsesInput,
  sanitizeToolsForResponses,
  UNSUPPORTED_RESPONSES_FIELDS,
} from './openai-oauth-fetch'

function createDependencies() {
  const apiRequest = vi
    .fn()
    .mockImplementation(() =>
      Promise.resolve(
        new Response('data: {"type":"response.completed","response":{"id":"resp_1"}}\n\ndata: [DONE]\n', { status: 200 })
      )
    )
  const dependencies: ModelDependencies = {
    request: {
      fetchWithOptions: vi.fn(),
      apiRequest,
    },
    storage: {
      saveImage: vi.fn(),
      getImage: vi.fn(),
    },
    sentry: {
      captureException: vi.fn(),
      withScope: vi.fn(),
    },
    getRemoteConfig: vi.fn(),
    platformType: 'desktop',
  }

  return { apiRequest, dependencies }
}

describe('createOpenAIOAuthFetch', () => {
  it('preserves request metadata and rewrites codex-compatible requests', async () => {
    const { apiRequest, dependencies } = createDependencies()
    const fetcher = createOpenAIOAuthFetch(
      dependencies,
      {
        getCredential: vi.fn().mockResolvedValue({
          accessToken: 'oauth-token',
        }),
        getAccessToken: vi.fn(),
        clear: vi.fn(),
      },
      { accountId: 'acct_123' }
    )

    const request = new Request('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'old-key',
      },
      body: JSON.stringify({ input: 'hello' }),
    })

    const response = await fetcher(request)
    const json = await response.json()

    expect(json).toEqual({ id: 'resp_1' })
    expect(apiRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://chatgpt.com/backend-api/codex/responses',
        method: 'POST',
        headers: expect.objectContaining({
          authorization: 'Bearer oauth-token',
          'chatgpt-account-id': 'acct_123',
          'content-type': 'application/json',
        }),
      })
    )

    const { body } = apiRequest.mock.calls[0][0] as { body: string }
    expect(JSON.parse(body)).toMatchObject({
      input: 'hello',
      instructions: 'You are a helpful assistant.',
      store: false,
      stream: true,
    })
  })

  it('normalizes Codex tool_choice, sanitizes tool schemas ($schema/oneOf/strict), and cleans input history', async () => {
    const { apiRequest, dependencies } = createDependencies()
    const fetcher = createOpenAIOAuthFetch(
      dependencies,
      {
        getCredential: vi.fn().mockResolvedValue({ accessToken: 'oauth-token' }),
        getAccessToken: vi.fn(),
        clear: vi.fn(),
      },
      { accountId: 'acct_agent' }
    )

    const payloadWithTools = {
      model: 'gpt-6.2-sol',
      tool_choice: 'required',
      input: [
        { role: 'system', content: 'Agent prompt' },
        { type: 'item_reference', id: 'rs_stale' },
        { role: 'user', content: [{ type: 'input_text', text: '你好' }] },
        {
          role: 'assistant',
          id: 'local-invalid-id',
          content: [
            { type: 'output_text', text: '' },
            { type: 'output_text', text: '你好！' },
          ],
        },
        { role: 'assistant', content: [{ type: 'output_text', text: '' }] },
        { role: 'user', content: [{ type: 'input_text', text: '继续' }] },
      ],
      tools: [
        {
          type: 'function',
          name: 'workspace_patch',
          strict: true,
          parameters: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: {
              operation: {
                oneOf: [
                  {
                    $schema: 'https://json-schema.org/draft/2020-12/schema',
                    type: 'object',
                    properties: { kind: { const: 'replace' } },
                    required: ['kind'],
                  },
                ],
              },
              optionalNote: { type: 'string' },
            },
            required: ['operation'],
          },
        },
      ],
    }

    await fetcher(
      new Request('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payloadWithTools),
      })
    )

    const sentRaw = (apiRequest.mock.calls[0][0] as { body: string }).body
    const sent = JSON.parse(sentRaw)
    expect(sent.tool_choice).toBe('auto')
    expect(sentRaw).not.toContain('"$schema"')
    expect(sentRaw).not.toContain('"oneOf"')
    expect(sent.tools[0].strict).toBeUndefined()
    expect(sent.tools[0].parameters.properties.operation.anyOf).toHaveLength(1)
    expect(sent.input).toEqual([
      { role: 'developer', content: 'Agent prompt' },
      { role: 'user', content: [{ type: 'input_text', text: '你好' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: '你好！' }] },
      { role: 'user', content: [{ type: 'input_text', text: '继续' }] },
    ])

    // When tools are empty/missing, tool_choice must be removed completely.
    await fetcher(
      new Request('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-6.2-sol', input: [{ role: 'user', content: 'hi' }], tool_choice: 'required', tools: [] }),
      })
    )
    const sentNoTools = JSON.parse((apiRequest.mock.calls[1][0] as { body: string }).body)
    expect(sentNoTools).not.toHaveProperty('tool_choice')
  })

  it('strips all 17 unsupported Codex fields, normalizes blank instructions, and sends Codex headers', async () => {
    const { apiRequest, dependencies } = createDependencies()
    const fetcher = createOpenAIOAuthFetch(
      dependencies,
      {
        getCredential: vi.fn().mockResolvedValue({ accessToken: 'oauth-token' }),
        getAccessToken: vi.fn(),
        clear: vi.fn(),
      },
      { accountId: 'acct_headers' }
    )

    const unsupportedBag = Object.fromEntries(UNSUPPORTED_RESPONSES_FIELDS.map((field) => [field, 'strip-me']))
    await fetcher(
      new Request('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-5.3-codex',
          instructions: '   \n\t  ',
          prompt_cache_key: 'session_cache_42',
          input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
          ...unsupportedBag,
        }),
      })
    )

    const callArg = apiRequest.mock.calls[0][0] as { headers: Record<string, string>; body: string }
    expect(callArg.headers.originator).toBe('codex_cli_rs')
    expect(callArg.headers['openai-beta']).toBe('responses=experimental')
    expect(callArg.headers['user-agent']).toMatch(/^codex_cli_rs\//)
    expect(callArg.headers.session_id).toBe('session_cache_42')
    expect(callArg.headers.conversation_id).toBe('session_cache_42')

    const sent = JSON.parse(callArg.body) as Record<string, unknown>
    expect(sent.instructions).toBe('You are a helpful assistant.')
    for (const field of UNSUPPORTED_RESPONSES_FIELDS) {
      expect(sent).not.toHaveProperty(field)
    }
  })

  it('closes all Responses HTTP 400 gaps: item_reference in chatgpt mode, bidirectional call pairing, non-string outputs, invalid IDs, orphaned reasoning, and empty input fallback', () => {
    const normalized = normalizeResponsesPayload(
      {
        model: 'gpt-5.4',
        store: true,
        temperature: 0.7,
        input: [
          { type: 'item_reference', id: 'rs_stale_chatgpt' },
          { role: 'user', id: 'local-user-1', content: [{ type: 'input_text', text: 'Inspect ubuntu' }] },
          // Orphaned reasoning before an unpaired function_call -> both must be dropped!
          { type: 'reasoning', id: 'rs_orphan_call', encrypted_content: 'enc_orphan' },
          { type: 'function_call', id: 'bad_fc_id', call_id: 'call_unpaired', name: 'android_observe', arguments: {} },
          // Orphaned output with no matching preceding call -> dropped!
          { type: 'function_call_output', id: 'bad_fco_id', call_id: 'call_missing', output: 'orphan' },
          // Valid paired reasoning + function_call + array output (coerced to JSON string)
          { type: 'reasoning', id: 'rs_valid_1', encrypted_content: 'enc_valid' },
          {
            type: 'function_call',
            id: 'fc_valid_1',
            call_id: 'call_ok',
            name: 'sandbox_bash',
            arguments: { command: 'uname -a' },
          },
          {
            type: 'function_call_output',
            id: 'invalid_fco',
            call_id: 'call_ok',
            output: [{ type: 'input_text', text: 'Linux 6.8' }],
          },
          // Orphaned reasoning with bad ID followed by user message -> dropped!
          { type: 'reasoning', id: 'not_rs_prefix', encrypted_content: 'enc_stale' },
          { role: 'user', id: 'msg_valid_2', content: [{ type: 'input_text', text: 'Continue' }] },
        ],
      },
      'chatgpt'
    )

    expect(normalized.store).toBe(false)
    expect(normalized.stream).toBe(true)
    expect(normalized).not.toHaveProperty('temperature')
    expect(normalized.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'Inspect ubuntu' }] },
      { type: 'reasoning', id: 'rs_valid_1', encrypted_content: 'enc_valid' },
      {
        type: 'function_call',
        id: 'fc_valid_1',
        call_id: 'call_ok',
        name: 'sandbox_bash',
        arguments: '{"command":"uname -a"}',
      },
      {
        type: 'function_call_output',
        call_id: 'call_ok',
        output: '[{"type":"input_text","text":"Linux 6.8"}]',
      },
      { role: 'user', id: 'msg_valid_2', content: [{ type: 'input_text', text: 'Continue' }] },
    ])

    // If sanitization drops every item, fall back safely so OpenAI never receives input: [].
    const emptyFallback = sanitizeResponsesInput(
      [
        { type: 'item_reference', id: 'rs_1' },
        { type: 'reasoning', id: 'rs_2', encrypted_content: 'enc' },
        { type: 'function_call', call_id: 'orphan', name: 'x', arguments: '{}' },
      ],
      'codex',
      { store: false }
    )
    expect(emptyFallback).toEqual([{ role: 'user', content: [{ type: 'input_text', text: 'Continue.' }] }])
  })

  it('strips stateless reasoning without encrypted_content, maps >64-char call_id deterministically, flattens root anyOf tool schemas, and guarantees a non-developer input item', () => {
    const oversizedCallId =
      'mcp_github_enterprise_repository_pull_request_review_comment_call_0123456789abcdef_extra_long_suffix'
    expect(oversizedCallId.length).toBeGreaterThan(64)

    const mappedCallId = normalizeResponsesCallId(oversizedCallId)
    expect(mappedCallId.length).toBeLessThanOrEqual(64)
    expect(normalizeResponsesCallId(oversizedCallId)).toBe(mappedCallId)

    const normalized = normalizeResponsesPayload(
      {
        model: 'gpt-5.4',
        store: false,
        input: [
          { role: 'system', content: 'Developer rules' },
          // Missing encrypted_content under store=false -> MUST be stripped!
          { type: 'reasoning', id: 'rs_no_enc', summary: [{ type: 'summary_text', text: 'local thought' }] },
          // Blank encrypted_content under store=false -> MUST be stripped!
          { type: 'reasoning', id: 'rs_blank_enc', encrypted_content: '   ' },
          // Valid encrypted reasoning + oversized >64 char paired call_id
          { type: 'reasoning', id: 'rs_keep_enc', encrypted_content: 'enc_payload_ok' },
          { type: 'function_call', call_id: oversizedCallId, name: 'mcp_review', arguments: { pr: 7 } },
          { type: 'function_call_output', call_id: oversizedCallId, output: 'approved' },
        ],
        tools: [
          {
            type: 'function',
            name: 'device_action',
            strict: true,
            parameters: {
              oneOf: [
                {
                  type: 'object',
                  properties: {
                    action: { const: 'tap' },
                    x: { type: 'number' },
                  },
                  required: ['action', 'x'],
                },
                {
                  type: 'object',
                  properties: {
                    action: { const: 'back' },
                  },
                  required: ['action'],
                },
              ],
            },
          },
        ],
      },
      'codex'
    )

    expect(normalized.input).toEqual([
      { role: 'developer', content: 'Developer rules' },
      { type: 'reasoning', id: 'rs_keep_enc', encrypted_content: 'enc_payload_ok' },
      { type: 'function_call', call_id: mappedCallId, name: 'mcp_review', arguments: '{"pr":7}' },
      { type: 'function_call_output', call_id: mappedCallId, output: 'approved' },
    ])

    const [deviceTool] = normalized.tools as Array<{
      type: string
      name: string
      strict?: boolean
      parameters: Record<string, unknown>
    }>
    expect(deviceTool.strict).toBeUndefined()
    expect(deviceTool.parameters.type).toBe('object')
    expect(deviceTool.parameters).not.toHaveProperty('anyOf')
    expect(deviceTool.parameters).not.toHaveProperty('oneOf')
    expect(deviceTool.parameters.required).toEqual(['action'])
    expect(deviceTool.parameters.properties).toEqual({
      action: { enum: ['tap', 'back'] },
      x: { type: 'number' },
    })

    // Also verify sanitizeToolsForResponses flattens direct root anyOf directly.
    const [directUnionTool] = sanitizeToolsForResponses([
      {
        type: 'function',
        name: 'union_root',
        parameters: {
          anyOf: [
            { type: 'object', properties: { mode: { const: 'a' }, a: { type: 'string' } }, required: ['mode', 'a'] },
            { type: 'object', properties: { mode: { const: 'b' }, b: { type: 'number' } }, required: ['mode', 'b'] },
          ],
        },
      },
    ]) as Array<{ parameters: Record<string, unknown> }>
    expect(directUnionTool.parameters.type).toBe('object')
    expect(directUnionTool.parameters).not.toHaveProperty('anyOf')
    expect(directUnionTool.parameters.required).toEqual(['mode'])

    // If only a system/developer item survives after stripping empty user messages,
    // append a fallback user turn so Responses API never receives developer-only input.
    const devOnly = sanitizeResponsesInput(
      [
        { role: 'system', content: 'System instructions' },
        { role: 'user', content: [{ type: 'input_text', text: '' }] },
      ],
      'chatgpt',
      { store: false }
    )
    expect(devOnly).toEqual([
      { role: 'developer', content: 'System instructions' },
      { role: 'user', content: [{ type: 'input_text', text: 'Continue.' }] },
    ])
  })

  it('auto-refreshes and retries once on 401 without clearing credentials, and clears only on invalid_grant', async () => {
    const { apiRequest, dependencies } = createDependencies()
    apiRequest
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(
        new Response('data: {"type":"response.completed","response":{"id":"resp_retried"}}\n\ndata: [DONE]\n', {
          status: 200,
        })
      )

    const clear = vi.fn()
    const forceRefresh = vi.fn().mockResolvedValue({
      accessToken: 'oauth-fresh',
      extra: { accountId: 'acct_fresh' },
    })
    const fetcher = createOpenAIOAuthFetch(
      dependencies,
      {
        getCredential: vi.fn().mockResolvedValue({ accessToken: 'oauth-stale', extra: { accountId: 'acct_stale' } }),
        getAccessToken: vi.fn(),
        forceRefresh,
        clear,
      },
      { accountId: 'acct_stale' }
    )

    const response = await fetcher(
      new Request('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'retry test' }),
      })
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ id: 'resp_retried' })
    expect(forceRefresh).toHaveBeenCalledWith('oauth-stale')
    expect(apiRequest).toHaveBeenCalledTimes(2)
    expect(apiRequest.mock.calls[1][0].headers.authorization).toBe('Bearer oauth-fresh')
    expect(apiRequest.mock.calls[1][0].headers['chatgpt-account-id']).toBe('acct_fresh')
    expect(clear).not.toHaveBeenCalled()

    // Explicit invalid_grant during 401 refresh clears credentials
    apiRequest.mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
    forceRefresh.mockRejectedValueOnce(new Error('invalid_grant'))
    const failed = await fetcher(
      new Request('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'revoked' }),
      })
    )
    expect(failed.status).toBe(401)
    expect(clear).toHaveBeenCalledTimes(1)
  })
})
