import type { ModelDependencies } from '@shared/types/adapters'
import { describe, expect, it, vi } from 'vitest'
import { createCopilotOAuthFetch } from './copilot-oauth-fetch'

function createDependencies() {
  const apiRequest = vi.fn().mockResolvedValue(new Response(null, { status: 200 }))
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

describe('createCopilotOAuthFetch', () => {
  it('forwards oauth headers as a plain record for proxied requests', async () => {
    const { apiRequest, dependencies } = createDependencies()
    const fetcher = createCopilotOAuthFetch(dependencies, {
      getCredential: vi.fn(),
      getAccessToken: vi.fn().mockResolvedValue('copilot-token'),
      clear: vi.fn(),
    })

    await fetcher('https://api.githubcopilot.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"messages":[]}',
    })

    expect(apiRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: 'Bearer copilot-token',
          'content-type': 'application/json',
          'openai-intent': 'conversation-edits',
        }),
      })
    )
  })

  it('refreshes and retries once on 401 without clearing credentials, clearing only on invalid_grant', async () => {
    const { apiRequest, dependencies } = createDependencies()
    apiRequest
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))

    const clear = vi.fn()
    const forceRefresh = vi.fn().mockResolvedValue({ accessToken: 'copilot-refreshed' })
    const fetcher = createCopilotOAuthFetch(dependencies, {
      getCredential: vi.fn(),
      getAccessToken: vi.fn().mockResolvedValue('copilot-stale'),
      forceRefresh,
      clear,
    })

    const response = await fetcher('https://api.githubcopilot.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"messages":[]}',
    })

    expect(response.status).toBe(200)
    expect(forceRefresh).toHaveBeenCalledWith('copilot-stale')
    expect(apiRequest).toHaveBeenCalledTimes(2)
    expect(apiRequest.mock.calls[1][0].headers.authorization).toBe('Bearer copilot-refreshed')
    expect(clear).not.toHaveBeenCalled()

    // Non-invalid_grant 403 must NOT clear stored credentials
    apiRequest.mockResolvedValueOnce(new Response('forbidden', { status: 403 }))
    const forbidden = await fetcher('https://api.githubcopilot.com/chat/completions', { method: 'POST' })
    expect(forbidden.status).toBe(403)
    expect(clear).not.toHaveBeenCalled()

    // Explicit invalid_grant during 401 refresh clears credentials
    apiRequest.mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
    forceRefresh.mockRejectedValueOnce(new Error('invalid_grant'))
    const stillUnauthorized = await fetcher('https://api.githubcopilot.com/chat/completions', { method: 'POST' })
    expect(stillUnauthorized.status).toBe(401)
    expect(clear).toHaveBeenCalledTimes(1)
  })
})
