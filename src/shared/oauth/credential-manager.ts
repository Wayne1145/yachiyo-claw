import type { ModelDependencies } from '../types/adapters'
import type { ProviderSettings } from '../types/settings'
import { toOAuthProviderId, toOAuthSettingsProviderId } from './provider-mapping'
import type { OAuthCredentials } from './types'

const REFRESH_EARLY_MS = 2 * 60 * 1000
const INVALID_GRANT_RE = /\binvalid_grant\b|refresh[_\s-]?token\b.*(?:revoked|expired|invalid|reused)/i

function shouldRefreshCredential(credential: OAuthCredentials): boolean {
  if (!credential.expiresAt) return false
  return credential.expiresAt <= Date.now() + REFRESH_EARLY_MS
}

export function isInvalidGrantOAuthError(error: unknown, depth = 0): boolean {
  if (depth > 3 || error == null) return false
  if (typeof error === 'string') return INVALID_GRANT_RE.test(error)
  if (error instanceof Error) {
    if (INVALID_GRANT_RE.test(error.message)) return true
    if ('cause' in error && isInvalidGrantOAuthError(error.cause, depth + 1)) return true
  }
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>
    for (const key of ['code', 'error', 'error_description', 'message', 'responseBody', 'detail', 'cause']) {
      if (isInvalidGrantOAuthError(record[key], depth + 1)) return true
    }
  }
  return false
}

export interface OAuthCredentialManager {
  getCredential(): Promise<OAuthCredentials>
  getAccessToken(): Promise<string>
  forceRefresh?(staleAccessToken?: string): Promise<OAuthCredentials>
  clear(): void
}

export function createOAuthCredentialManager(
  chatboxProviderId: string,
  providerSetting: ProviderSettings,
  dependencies: ModelDependencies
): OAuthCredentialManager | undefined {
  if (dependencies.platformType !== 'desktop' || providerSetting.activeAuthMode !== 'oauth' || !providerSetting.oauth) {
    return undefined
  }

  const oauthProviderId = toOAuthProviderId(chatboxProviderId)
  const settingsProviderId = toOAuthSettingsProviderId(chatboxProviderId)
  if (!oauthProviderId || !settingsProviderId) {
    return undefined
  }

  let credential: OAuthCredentials | undefined = providerSetting.oauth
  let refreshPromise: Promise<OAuthCredentials> | undefined

  const persistCredential = (nextCredential: OAuthCredentials) => {
    credential = nextCredential
    dependencies.oauth?.persistCredential(settingsProviderId, nextCredential)
  }

  const clearCredential = () => {
    credential = undefined
    dependencies.oauth?.clearCredential(settingsProviderId)
  }

  const refreshCredential = async (): Promise<OAuthCredentials> => {
    if (!credential) {
      throw new Error(`OAuth credential missing for provider: ${chatboxProviderId}`)
    }
    if (!dependencies.oauth) {
      return credential
    }
    if (!refreshPromise) {
      refreshPromise = dependencies.oauth
        .refreshCredential(oauthProviderId, credential)
        .then((nextCredential) => {
          persistCredential(nextCredential)
          return nextCredential
        })
        .catch((error) => {
          // Only permanently clear credentials on `invalid_grant`; transient network/5xx errors
          // must preserve `refreshToken` so the next request can recover without re-login.
          if (isInvalidGrantOAuthError(error)) {
            clearCredential()
          }
          throw error
        })
        .finally(() => {
          refreshPromise = undefined
        })
    }
    return refreshPromise
  }

  return {
    async getCredential() {
      if (!credential) {
        throw new Error(`OAuth credential missing for provider: ${chatboxProviderId}`)
      }
      if (shouldRefreshCredential(credential)) {
        return refreshCredential()
      }
      return credential
    },
    async getAccessToken() {
      const nextCredential = await this.getCredential()
      return nextCredential.accessToken
    },
    async forceRefresh(staleAccessToken?: string) {
      if (!credential) {
        throw new Error(`OAuth credential missing for provider: ${chatboxProviderId}`)
      }
      // Single-flight dedupe: if another concurrent request already rotated the token, reuse it.
      if (staleAccessToken && credential.accessToken !== staleAccessToken && !shouldRefreshCredential(credential)) {
        return credential
      }
      return refreshCredential()
    },
    clear() {
      clearCredential()
    },
  }
}
