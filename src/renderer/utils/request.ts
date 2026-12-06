import platform from '@/platform'
import { recordAndroidDiagnostic, usesAndroidDiagnostics } from '@/platform/native/yachiyo_diagnostics'
import { ApiError, BaseError, NetworkError } from '../../shared/models/errors'
import { isLocalHost } from '../../shared/utils/network_utils'
import { handleMobileRequest } from './mobile-request'

interface RequestOptions {
  method: string
  headers?: RequestInit['headers']
  body?: RequestInit['body']
  signal?: AbortSignal
  retry?: number
  useProxy?: boolean
  connectTimeoutMs?: number
  readTimeoutMs?: number
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function createAbortError(signal?: AbortSignal): DOMException {
  const message = signal?.reason instanceof Error ? signal.reason.message : 'The request was aborted.'
  return new DOMException(message, 'AbortError')
}

async function waitWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await new Promise((resolve) => setTimeout(resolve, delayMs))
    return
  }
  if (signal.aborted) {
    throw createAbortError(signal)
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(createAbortError(signal))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function retryRequest<T>(fn: () => Promise<T>, retry: number, url: string, signal?: AbortSignal): Promise<T> {
  let requestError: BaseError | null = null

  for (let i = 0; i <= retry; i++) {
    if (signal?.aborted) {
      throw createAbortError(signal)
    }
    try {
      return await fn()
    } catch (error) {
      // API responses and explicit cancellation must not be replayed.
      if (error instanceof ApiError || isAbortError(error) || signal?.aborted) {
        throw signal?.aborted && !isAbortError(error) ? createAbortError(signal) : error
      }
      let origin = 'unknown'
      try {
        origin = new URL(url, typeof window !== 'undefined' ? window.location.origin : 'http://localhost').origin
      } catch {}
      const message = error instanceof Error ? error.message : 'Unknown request error'
      requestError = error instanceof BaseError ? error : new NetworkError(message, origin)

      if (i < retry) {
        await waitWithAbort(500, signal)
      }
    }
  }

  throw requestError || new Error('Unknown error')
}

function buildHeaders(options: RequestOptions, url: string): Headers {
  const headers = new Headers(options.headers)
  if (!headers.has('Content-Type') && !(typeof FormData !== 'undefined' && options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json')
  }

  if (options.useProxy && !isLocalHost(url) && platform.type !== 'mobile') {
    headers.set('CHATBOX-TARGET-URI', url)
    headers.set('CHATBOX-PLATFORM', platform.type)
  }

  return headers
}

async function doRequest(url: string, options: RequestOptions): Promise<Response> {
  const { signal, useProxy = false, body, method, connectTimeoutMs, readTimeoutMs } = options
  const retry = options.retry ?? (method.toUpperCase() === 'GET' ? 3 : 0)
  let requestUrl = url
  const headers = buildHeaders(options, url)

  if (useProxy && !isLocalHost(url) && platform.type !== 'mobile') {
    const version = await platform.getVersion()
    headers.set('CHATBOX-VERSION', version || 'unknown')
    requestUrl = 'https://cors-proxy.chatboxai.app/proxy-api/completions'
  }

  const makeRequest = async () => {
    // Android API traffic must bypass WebView fetch so every provider works without CORS exceptions.
    if (platform.type === 'mobile') {
      return handleMobileRequest(requestUrl, method, headers, body, { signal, connectTimeoutMs, readTimeoutMs })
    }

    const response = await fetch(requestUrl, { method, headers, body, signal })
    if (!response.ok) {
      const errorBody = await response.text().catch(() => null)
      throw new ApiError(`Status Code ${response.status}`, errorBody ?? undefined, response.status)
    }
    return response
  }

  if (!usesAndroidDiagnostics()) return retryRequest(makeRequest, retry, requestUrl, signal)
  const startedAt = performance.now()
  try {
    const result = await retryRequest(makeRequest, retry, requestUrl, signal)
    recordAndroidDiagnostic({
      source: 'network',
      event: 'request',
      level: 'info',
      httpStatus: result.status,
      durationMs: Math.round(performance.now() - startedAt),
    })
    return result
  } catch (error) {
    recordAndroidDiagnostic({
      source: 'network',
      event: 'request',
      level: isAbortError(error) ? 'debug' : 'warn',
      kind:
        error instanceof ApiError
          ? 'ApiError'
          : error instanceof NetworkError
            ? 'NetworkError'
            : error instanceof Error
              ? error.name
              : 'UnknownError',
      httpStatus: error instanceof ApiError ? error.statusCode : undefined,
      durationMs: Math.round(performance.now() - startedAt),
    })
    throw error
  }
}

export const apiRequest = {
  request(url: string, options: RequestOptions) {
    return doRequest(url, options)
  },

  post(url: string, headers: Record<string, string>, body: RequestInit['body'], options?: Partial<RequestOptions>) {
    return doRequest(url, { ...options, method: 'POST', headers, body })
  },

  get(url: string, headers: Record<string, string>, options?: Partial<RequestOptions>) {
    return doRequest(url, { ...options, method: 'GET', headers })
  },
}

export function fetchWithProxy(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const isRequest = typeof Request !== 'undefined' && input instanceof Request
  const url = isRequest ? input.url : input.toString()
  const headers = init?.headers ?? (isRequest ? input.headers : undefined)
  return doRequest(url, {
    method: init?.method || (isRequest ? input.method : 'GET'),
    headers,
    body: init?.body,
    signal: init?.signal || (isRequest ? input.signal : undefined) || undefined,
    useProxy: true,
  })
}
