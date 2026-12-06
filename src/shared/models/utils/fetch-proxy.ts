import type { ModelDependencies } from '../../types/adapters'
import { normalizeDeepSeekChatBody } from './deepseek-compat'

function isHeadersInstance(input: HeadersInit): input is Headers {
  return typeof Headers !== 'undefined' && input instanceof Headers
}

function normalizeHeaders(input?: HeadersInit): Record<string, string> {
  if (!input) return {}
  if (isHeadersInstance(input)) {
    const result: Record<string, string> = {}
    input.forEach((value, key) => {
      result[key] = value
    })
    return result
  }
  if (Array.isArray(input)) {
    const result: Record<string, string> = {}
    for (const [key, value] of input) {
      result[key] = value
    }
    return result
  }
  return { ...input }
}

/**
 * Creates a fetch function that uses proxy when enabled,
 * or falls back to apiRequest for mobile CORS handling
 */
export function createFetchWithProxy(useProxy: boolean | undefined, dependencies: ModelDependencies) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const isRequest = typeof Request !== 'undefined' && input instanceof Request
    const requestUrl = isRequest ? input.url : input.toString()
    const method = (init?.method || (isRequest ? input.method : undefined) || 'GET').toUpperCase()
    const headers = {
      ...(isRequest ? normalizeHeaders(input.headers) : {}),
      ...normalizeHeaders(init?.headers),
    }
    const signal = init?.signal || (isRequest ? input.signal : undefined) || undefined

    if (method === 'POST') {
      // POST to AI providers may be billable; a transient network error can occur
      // after the server already processed the request. Retrying would double-charge.
      const response = await dependencies.request.apiRequest({
        url: requestUrl,
        method: 'POST',
        headers,
        body: normalizeDeepSeekChatBody(requestUrl, init?.body),
        signal,
        useProxy,
        retry: 0,
      })
      return response
    }

    const response = await dependencies.request.apiRequest({
      url: requestUrl,
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : init?.body,
      signal,
      useProxy,
      ...(method === 'GET' || method === 'HEAD' ? {} : { retry: 0 }),
    })
    return response
  }
}
