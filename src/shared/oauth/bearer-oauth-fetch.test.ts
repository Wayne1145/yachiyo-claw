import type { ModelDependencies } from '@shared/types/adapters'
import { describe, expect, it, vi } from 'vitest'
import { createBearerOAuthFetch } from './bearer-oauth-fetch'

function createDependencies() {
  const apiRequest = vi.fn().mockResolvedValue(new Response('{"ok":true}', { status: 200 }))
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

describe('createBearerOAuthFetch', () => {
  it('retries once on 401 with forceRefresh and preserves request body without clearing credentials', async () => {
    const { apiRequest, dependencies } = createDependencies()
    apiRequest
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))

    const clear = vi.fn()
    const forceRefresh = vi.fn().mockResolvedValue({ accessToken: 'fresh-token' })
    const fetcher = createBearerOAuthFetch(dependencies, {
      getCredential: vi.fn(),
      getAccessToken: vi.fn().mockResolvedValue('stale-token'),
      forceRefresh,
      clear,
    })

    const response = await fetcher(
      new Request('https://api.example.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      })
    )

    expect(response.status).toBe(200)
    expect(forceRefresh).toHaveBeenCalledWith('stale-token')
    expect(apiRequest).toHaveBeenCalledTimes(2)
    expect(apiRequest.mock.calls[1][0].headers.authorization).toBe('Bearer fresh-token')
    const retriedBody = apiRequest.mock.calls[1][0].body
    const decodedRetriedBody =
      typeof retriedBody === 'string' ? retriedBody : new TextDecoder().decode(retriedBody as ArrayBuffer)
    expect(decodedRetriedBody).toBe(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }))
    expect(clear).not.toHaveBeenCalled()
  })

  it('clears credentials only when forceRefresh fails with invalid_grant and never blindly on 403', async () => {
    const { apiRequest, dependencies } = createDependencies()
    const clear = vi.fn()
    const forceRefresh = vi.fn()
    const fetcher = createBearerOAuthFetch(dependencies, {
      getCredential: vi.fn(),
      getAccessToken: vi.fn().mockResolvedValue('stale-token'),
      forceRefresh,
      clear,
    })

    apiRequest.mockResolvedValueOnce(new Response('forbidden', { status: 403 }))
    await expect(fetcher('https://api.example.com/v1/chat', { method: 'POST' })).resolves.toHaveProperty('status', 403)
    expect(clear).not.toHaveBeenCalled()

    apiRequest.mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
    forceRefresh.mockRejectedValueOnce(new Error('token refresh failed: invalid_grant'))
    await expect(fetcher('https://api.example.com/v1/chat', { method: 'POST' })).resolves.toHaveProperty('status', 401)
    expect(clear).toHaveBeenCalledTimes(1)
  })
})
