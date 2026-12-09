import { createFetchWithProxy } from '@shared/models/utils/fetch-proxy'
import type { ModelDependencies } from '@shared/types/adapters'
import { isInvalidGrantOAuthError, type OAuthCredentialManager } from './credential-manager'
import { headersToRecord } from './fetch-utils'

async function snapshotRequestBody(input: RequestInfo | URL, init?: RequestInit): Promise<RequestInit['body'] | undefined> {
  if (init?.body !== undefined) return init.body
  if (input instanceof Request && input.method !== 'GET' && input.method !== 'HEAD') {
    const buf = await input.clone().arrayBuffer()
    return buf.byteLength > 0 ? buf : undefined
  }
  return undefined
}

export function createBearerOAuthFetch(
  dependencies: ModelDependencies,
  credentialManager: OAuthCredentialManager,
  options?: {
    useProxy?: boolean
    staticHeaders?: Record<string, string>
  }
): typeof globalThis.fetch {
  const baseFetch = createFetchWithProxy(options?.useProxy, dependencies)

  const buildHeaders = (input: RequestInfo | URL, init: RequestInit | undefined, token: string): Record<string, string> => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers.set(key, value)
      })
    }
    headers.delete('Authorization')
    headers.delete('x-api-key')
    headers.set('Authorization', `Bearer ${token}`)
    for (const [key, value] of Object.entries(options?.staticHeaders || {})) {
      headers.set(key, value)
    }
    return headersToRecord(headers)
  }

  return async (input, init) => {
    const token = await credentialManager.getAccessToken()
    const requestTarget = input instanceof Request ? input.url : input
    const body = await snapshotRequestBody(input, init)
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const baseInit: RequestInit = {
      ...(input instanceof Request ? { method: input.method, signal } : {}),
      ...init,
      ...(body !== undefined ? { body } : {}),
    }

    const response = await baseFetch(requestTarget, {
      ...baseInit,
      headers: buildHeaders(input, init, token),
    })

    if (response.status === 401 && !signal?.aborted && typeof credentialManager.forceRefresh === 'function') {
      try {
        const refreshed = await credentialManager.forceRefresh(token)
        if (refreshed?.accessToken && refreshed.accessToken !== token) {
          return await baseFetch(requestTarget, {
            ...baseInit,
            headers: buildHeaders(input, init, refreshed.accessToken),
          })
        }
      } catch (error) {
        if (isInvalidGrantOAuthError(error)) {
          credentialManager.clear()
        }
      }
    }

    return response
  }
}
