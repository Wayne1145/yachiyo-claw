import type { ModelDependencies } from '@shared/types/adapters'
import { describe, expect, it, vi } from 'vitest'
import { createOpenAIOAuthFetch } from './openai-oauth-fetch'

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
})
