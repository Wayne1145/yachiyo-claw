import { describe, expect, it, vi } from 'vitest'
import type { ModelDependencies } from '../types/adapters'
import { createOAuthCredentialManager, isInvalidGrantOAuthError } from './credential-manager'
import type { OAuthCredentials } from './types'

function createDependencies(overrides?: Partial<NonNullable<ModelDependencies['oauth']>>): ModelDependencies {
  return {
    request: {
      fetchWithOptions: vi.fn(),
      apiRequest: vi.fn(),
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
    oauth: {
      refreshCredential: vi.fn(),
      persistCredential: vi.fn(),
      clearCredential: vi.fn(),
      ...overrides,
    },
    platformType: 'desktop',
  }
}

describe('createOAuthCredentialManager', () => {
  it('refreshes near-expiry credentials and persists them', async () => {
    const nextCredential: OAuthCredentials = {
      accessToken: 'new-token',
      refreshToken: 'new-refresh',
      expiresAt: Date.now() + 60 * 60 * 1000,
    }
    const dependencies = createDependencies({
      refreshCredential: vi.fn().mockResolvedValue(nextCredential),
    })

    const manager = createOAuthCredentialManager(
      'openai',
      {
        oauth: {
          accessToken: 'old-token',
          refreshToken: 'old-refresh',
          expiresAt: Date.now() + 30 * 1000,
        },
        activeAuthMode: 'oauth',
      },
      dependencies
    )

    expect(manager).toBeDefined()
    await expect(manager!.getAccessToken()).resolves.toBe('new-token')
    expect(dependencies.oauth?.refreshCredential).toHaveBeenCalledWith('openai', expect.any(Object))
    expect(dependencies.oauth?.persistCredential).toHaveBeenCalledWith('openai', nextCredential)
  })

  it('clears stored credentials through the mapped settings provider', () => {
    const dependencies = createDependencies()
    const manager = createOAuthCredentialManager(
      'openai-responses',
      {
        oauth: {
          accessToken: 'token',
        },
        activeAuthMode: 'oauth',
      },
      dependencies
    )

    manager!.clear()
    expect(dependencies.oauth?.clearCredential).toHaveBeenCalledWith('openai')
  })

  it('supports single-flight forceRefresh with stale-token deduplication and clears only on invalid_grant', async () => {
    let resolveRefresh!: (cred: OAuthCredentials) => void
    const refreshCredential = vi.fn(
      () =>
        new Promise<OAuthCredentials>((resolve) => {
          resolveRefresh = resolve
        })
    )
    const dependencies = createDependencies({ refreshCredential })

    const manager = createOAuthCredentialManager(
      'openai',
      {
        oauth: {
          accessToken: 'stale-token',
          refreshToken: 'refresh-1',
          expiresAt: Date.now() + 60 * 60 * 1000,
        },
        activeAuthMode: 'oauth',
      },
      dependencies
    )!

    // Two concurrent 401 callers force-refreshing the same stale token must share ONE refresh request.
    const p1 = manager.forceRefresh!('stale-token')
    const p2 = manager.forceRefresh!('stale-token')
    expect(refreshCredential).toHaveBeenCalledTimes(1)

    const refreshed: OAuthCredentials = {
      accessToken: 'fresh-token',
      refreshToken: 'refresh-2',
      expiresAt: Date.now() + 60 * 60 * 1000,
    }
    resolveRefresh(refreshed)

    await expect(Promise.all([p1, p2])).resolves.toEqual([refreshed, refreshed])
    // A late 401 caller still holding the old stale token gets the fresh token without refreshing again.
    await expect(manager.forceRefresh!('stale-token')).resolves.toEqual(refreshed)
    expect(refreshCredential).toHaveBeenCalledTimes(1)

    // Transient refresh failure must NOT wipe stored credentials.
    refreshCredential.mockRejectedValueOnce(new Error('HTTP 503 Service Unavailable'))
    await expect(manager.forceRefresh!('fresh-token')).rejects.toThrow('503')
    expect(dependencies.oauth?.clearCredential).not.toHaveBeenCalled()

    // Explicit invalid_grant MUST clear stored credentials.
    refreshCredential.mockRejectedValueOnce(new Error('OAuth refresh failed: invalid_grant'))
    await expect(manager.forceRefresh!('fresh-token')).rejects.toThrow('invalid_grant')
    expect(dependencies.oauth?.clearCredential).toHaveBeenCalledWith('openai')
  })

  it('classifies invalid_grant OAuth errors precisely', () => {
    expect(isInvalidGrantOAuthError(new Error('invalid_grant: token revoked'))).toBe(true)
    expect(isInvalidGrantOAuthError('Refresh token has been revoked')).toBe(true)
    expect(isInvalidGrantOAuthError(new Error('Status Code 401 Unauthorized'))).toBe(false)
    expect(isInvalidGrantOAuthError(new Error('network timeout'))).toBe(false)
  })
})
