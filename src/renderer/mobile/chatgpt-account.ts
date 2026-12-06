import { ApiError } from '@shared/models/errors'
import {
  normalizeResponsesToolChoice,
  sanitizeResponsesInput,
} from '@shared/oauth/openai-oauth-fetch'
import {
  CHATGPT_ACCOUNT_API_HOST,
  getCodexFallbackModels,
  listChatGptAccountModels,
} from '@shared/providers/definitions/chatgpt-account'
import { parseJsonEventStream } from 'ai'
import { v4 as uuid } from 'uuid'
import { z } from 'zod'
import {
  type ChatGptAccessTokenResult,
  type ChatGptAuthMode,
  chatGptAccountNative,
} from '@/platform/native/yachiyo_chatgpt_account'
import { handleMobileRequest } from '@/utils/mobile-request'

export const CODEX_ACCOUNT_API_HOST = 'https://chatgpt.com/backend-api/codex'
const CODEX_CLIENT_VERSION = '0.169.0'
const CODEX_ORIGINATOR = 'codex_cli_rs'
const CODEX_USER_AGENT = `codex_cli_rs/${CODEX_CLIENT_VERSION}`
const CODEX_DEFAULT_INSTRUCTIONS = 'You are a helpful assistant.'
const TEST_TIMEOUT_MS = 30_000
const unsupportedResponseFields = [
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'prompt',
  'prompt_cache_retention',
  'previous_response_id',
  'safety_identifier',
  'service_tier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
]
const publicErrorCodes = new Set([
  'subscription_sharing_user_not_eligible',
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_usage_unavailable',
  'subscription_sharing_unsupported_capability',
  'subscription_sharing_route_not_supported',
  'subscription_sharing_invalid_user',
  'subscription_sharing_user_unavailable',
  'chatpass_v2_scope_not_authorized',
  'chatpass_v2_invalid_authorization_context',
  'usage_limit_reached',
  'rate_limit_exceeded',
  'insufficient_quota',
  'billing_hard_limit_reached',
  'model_not_found',
  'unsupported_model',
  'context_length_exceeded',
  'context_window_exceeded',
  'token_expired',
  'account_deactivated',
  'invalid_api_key',
  'authentication_error',
  'permission_error',
  'invalid_request_error',
  'server_error',
  'overloaded',
])

const responseEventSchema = z.object({
  type: z.string(),
  code: z.unknown().optional(),
  error: z.object({ code: z.unknown().optional(), type: z.unknown().optional() }).nullish(),
  response: z
    .object({
      error: z.object({ code: z.unknown().optional(), type: z.unknown().optional() }).nullish(),
    })
    .passthrough()
    .optional(),
})

let inFlightTokenRead: Promise<ChatGptAccessTokenResult> | null = null
let inFlightForceRefresh: { staleToken: string; promise: Promise<ChatGptAccessTokenResult> } | null = null
let codexSessionOwner: string | undefined
let codexSessionId: string | undefined

function getCodexSessionId(accountKey: string, promptCacheKey: unknown): string {
  if (typeof promptCacheKey === 'string') {
    const trimmed = promptCacheKey.trim()
    if (trimmed && /^[A-Za-z0-9._:-]{1,128}$/.test(trimmed)) return trimmed
  }
  if (!codexSessionId || codexSessionOwner !== accountKey) {
    codexSessionOwner = accountKey
    codexSessionId = uuid()
  }
  return codexSessionId
}

function getAccessTokenSingleFlight(): Promise<ChatGptAccessTokenResult> {
  if (!inFlightTokenRead) {
    inFlightTokenRead = chatGptAccountNative.getAccessToken().finally(() => {
      inFlightTokenRead = null
    })
  }
  return inFlightTokenRead
}

function forceRefreshAccessTokenSingleFlight(staleAccessToken: string): Promise<ChatGptAccessTokenResult> {
  if (inFlightForceRefresh && inFlightForceRefresh.staleToken === staleAccessToken) {
    return inFlightForceRefresh.promise
  }
  const promise = chatGptAccountNative
    .getAccessToken({ forceRefresh: true, staleAccessToken })
    .finally(() => {
      if (inFlightForceRefresh?.promise === promise) {
        inFlightForceRefresh = null
      }
    })
  inFlightForceRefresh = { staleToken: staleAccessToken, promise }
  return promise
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJson(text: string | undefined): unknown {
  try {
    return text === undefined ? undefined : JSON.parse(text)
  } catch {
    return undefined
  }
}

function publicErrorCode(code: unknown): string | undefined {
  return typeof code === 'string' && publicErrorCodes.has(code) ? code : undefined
}

const MAX_UPSTREAM_DIAGNOSTIC_LENGTH = 240

function sanitizeUpstreamDiagnostic(raw: unknown, maxLength = MAX_UPSTREAM_DIAGNOSTIC_LENGTH): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted-key]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{4,}\b/g, '[redacted-jwt]')
    .replace(/([?&](?:access_token|refresh_token|id_token|token|api_key|key|secret|auth|signature)=)[^&\s"'<>]+/gi, '$1[redacted]')
    .replace(/\b(https?:\/\/[^\s?#"<>]+)\?[^\s#"<>]*/gi, '$1')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return undefined
  if (cleaned.length <= maxLength) return cleaned
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`
}

function extractUpstreamDiagnostic(
  payload: unknown,
  providerError: Record<string, unknown> | undefined,
  detailObject: Record<string, unknown> | undefined,
  detailString: string | undefined
): { message?: string; param?: string } {
  let rawMessage: unknown = providerError?.message ?? detailObject?.message ?? detailString
  let rawParam: unknown = providerError?.param ?? detailObject?.param

  // FastAPI / Pydantic validation errors often return `{ detail: [{ loc: [...], msg: "..." }] }`.
  if (rawMessage === undefined && isObject(payload) && Array.isArray(payload.detail)) {
    const firstIssue = payload.detail.find((entry): entry is Record<string, unknown> => isObject(entry))
    if (firstIssue) {
      const loc = Array.isArray(firstIssue.loc)
        ? firstIssue.loc.filter((seg) => typeof seg === 'string' || typeof seg === 'number').join('.')
        : undefined
      if (typeof firstIssue.msg === 'string') {
        rawMessage = loc ? `${loc}: ${firstIssue.msg}` : firstIssue.msg
      }
      if (rawParam === undefined && loc) {
        rawParam = loc
      }
    }
  }

  const message = sanitizeUpstreamDiagnostic(rawMessage)
  const param = sanitizeUpstreamDiagnostic(rawParam, 120)
  return {
    ...(message ? { message } : {}),
    ...(param ? { param } : {}),
  }
}

function requestError(status: number | undefined, errorBody: string | undefined): ApiError {
  const payload = parseJson(errorBody)
  const providerError = isObject(payload) && isObject(payload.error) ? payload.error : undefined
  const detailObject = isObject(payload) && isObject(payload.detail) ? payload.detail : undefined
  const detailString = isObject(payload) && typeof payload.detail === 'string' ? payload.detail : undefined
  const code = publicErrorCode(
    providerError?.code ?? providerError?.type ?? detailObject?.code ?? detailObject?.type ?? detailString
  )

  // Preserve strict minimal body for documented account/quota/auth codes; attach sanitized upstream
  // diagnostics for invalid-request / unrecognized 4xx/5xx failures so schema or parameter rejections are actionable.
  if (code && code !== 'invalid_request_error') {
    return new ApiError(code, JSON.stringify({ error: { code } }), status)
  }

  const resolvedCode = code ?? 'chatgpt_account_request_failed'
  const diagnostic = extractUpstreamDiagnostic(payload, providerError, detailObject, detailString)
  const responsePayload =
    code || diagnostic.message || diagnostic.param
      ? JSON.stringify({
          error: {
            code: resolvedCode,
            ...diagnostic,
          },
        })
      : undefined

  return new ApiError(resolvedCode, responsePayload, status)
}

function extractAccountIdFromJwt(token: string): string | undefined {
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '==='.slice((base64.length + 3) % 4)
    const binary = atob(padded)
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
    const claims = parseJson(new TextDecoder().decode(bytes))
    if (!isObject(claims)) return undefined
    const authClaim = claims['https://api.openai.com/auth']
    if (!isObject(authClaim)) return undefined
    const accountId = authClaim.chatgpt_account_id
    return typeof accountId === 'string' && /^[A-Za-z0-9._:-]{1,256}$/.test(accountId) ? accountId : undefined
  } catch {
    return undefined
  }
}

function parseResponsesBody(raw: string | undefined): Record<string, unknown> {
  const body = parseJson(raw)
  if (!isObject(body)) throw new Error('chatgpt_account_invalid_request')
  const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input
  if (!Array.isArray(input)) throw new Error('chatgpt_account_invalid_request')
  return { ...body, input }
}

function normalizeResponsesBody(parsed: Record<string, unknown>, authMode: ChatGptAuthMode): string {
  const body: Record<string, unknown> = { ...parsed }
  const input = body.input as unknown[]
  // Sign in with ChatGPT and Codex Responses require inline, stateless input and streaming.
  for (const field of unsupportedResponseFields) delete body[field]
  body.input = sanitizeResponsesInput(input, authMode)
  normalizeResponsesToolChoice(body, authMode)
  if (authMode === 'codex' && (typeof body.instructions !== 'string' || !body.instructions.trim())) {
    body.instructions = CODEX_DEFAULT_INSTRUCTIONS
  }
  body.stream = true
  body.store = false
  return JSON.stringify(body)
}

const PINNED_UPSTREAM_HOSTS = new Set(['api.openai.com', 'chatgpt.com'])

function isAllowedUpstreamUrlLocally(targetUrl: string): boolean {
  try {
    const parsed = new URL(targetUrl)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password || parsed.port) return false
    const host = parsed.hostname.toLowerCase()
    if (!PINNED_UPSTREAM_HOSTS.has(host)) return false
    if (host === 'api.openai.com') {
      return parsed.pathname === '/v1/models' || parsed.pathname === '/v1/responses'
    }
    return parsed.pathname === '/backend-api/codex/models' || parsed.pathname === '/backend-api/codex/responses'
  } catch {
    return false
  }
}

function assertPinnedUpstreamUrl(targetUrl: string): void {
  if (!isAllowedUpstreamUrlLocally(targetUrl)) {
    throw new Error('chatgpt_account_endpoint_denied')
  }
}

function buildUpstreamRequest(
  models: boolean,
  parsedBody: Record<string, unknown> | undefined,
  auth: ChatGptAccessTokenResult
): { url: string; headers: Headers; body: string | undefined; authMode: ChatGptAuthMode } {
  const authMode: ChatGptAuthMode = auth.authMode === 'codex' ? 'codex' : 'chatgpt'
  if (authMode === 'codex') {
    const accountId = auth.accountId || extractAccountIdFromJwt(auth.accessToken)
    if (models) {
      const targetUrl = `${CODEX_ACCOUNT_API_HOST}/models?client_version=${CODEX_CLIENT_VERSION}`
      const headers = new Headers({
        Authorization: `Bearer ${auth.accessToken}`,
        originator: CODEX_ORIGINATOR,
        'User-Agent': CODEX_USER_AGENT,
        Accept: 'application/json',
      })
      if (accountId) {
        headers.set('ChatGPT-Account-Id', accountId)
      }
      return { url: targetUrl, headers, body: undefined, authMode }
    }
    if (!parsedBody) throw new Error('chatgpt_account_invalid_request')
    const sessionId = getCodexSessionId(accountId ?? 'codex-default', parsedBody.prompt_cache_key)
    const targetUrl = `${CODEX_ACCOUNT_API_HOST}/responses`
    const headers = new Headers({
      Authorization: `Bearer ${auth.accessToken}`,
      originator: CODEX_ORIGINATOR,
      'User-Agent': CODEX_USER_AGENT,
      'Content-Type': 'application/json',
      'OpenAI-Beta': 'responses=experimental',
      session_id: sessionId,
      conversation_id: sessionId,
    })
    if (accountId) {
      headers.set('ChatGPT-Account-Id', accountId)
    }
    return { url: targetUrl, headers, body: normalizeResponsesBody(parsedBody, 'codex'), authMode }
  }

  const targetUrl = models ? `${CHATGPT_ACCOUNT_API_HOST}/models` : `${CHATGPT_ACCOUNT_API_HOST}/responses`
  const headers = new Headers({
    Authorization: `Bearer ${auth.accessToken}`,
    'Content-Type': 'application/json',
  })
  if (models) return { url: targetUrl, headers, body: undefined, authMode }
  if (!parsedBody) throw new Error('chatgpt_account_invalid_request')
  return { url: targetUrl, headers, body: normalizeResponsesBody(parsedBody, 'chatgpt'), authMode }
}

function isEventStreamResponse(response: Response): boolean {
  const contentType = response.headers.get('content-type') ?? ''
  return contentType.toLowerCase().includes('text/event-stream')
}

async function bufferResponsesEventStream(response: Response): Promise<Response> {
  if (!response.body) throw new Error('chatgpt_account_response_invalid')
  const reader = parseJsonEventStream({ stream: response.body, schema: responseEventSchema }).getReader()
  let completedPayload: Record<string, unknown> | undefined
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value.success) throw new Error('chatgpt_account_response_invalid')
      const event = value.value
      if (event.type === 'response.completed' || event.type === 'response.done' || event.type === 'response.incomplete') {
        if (isObject(event.response)) {
          completedPayload = event.response
        }
      } else if (event.type === 'response.failed' || event.type === 'error') {
        const code = publicErrorCode(
          event.response?.error?.code ??
            event.response?.error?.type ??
            event.error?.code ??
            event.error?.type ??
            event.code
        )
        throw new ApiError(code ?? 'chatgpt_account_response_failed', code && JSON.stringify({ error: { code } }))
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  if (!completedPayload) throw new Error('chatgpt_account_response_incomplete')
  return new Response(JSON.stringify(completedPayload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function sendUpstreamRequest(
  models: boolean,
  method: string,
  parsedBody: Record<string, unknown> | undefined,
  auth: ChatGptAccessTokenResult,
  signal: AbortSignal | undefined
): Promise<{ response: Response; authMode: ChatGptAuthMode }> {
  const target = buildUpstreamRequest(models, parsedBody, auth)
  assertPinnedUpstreamUrl(target.url)
  let response: Response
  try {
    response = await handleMobileRequest(target.url, method, target.headers, target.body, {
      signal,
      disableRedirects: true,
    })
  } catch (error) {
    if (error instanceof ApiError) throw requestError(error.statusCode, error.responseBody)
    throw error
  }
  if (!response.ok) throw requestError(response.status, await response.text())
  return { response, authMode: target.authMode }
}

async function fetchChatGptAccountWithMeta(
  input: Parameters<typeof globalThis.fetch>[0],
  init?: Parameters<typeof globalThis.fetch>[1]
): Promise<{ response: Response; authMode: ChatGptAuthMode }> {
  const request = input instanceof Request ? input : undefined
  const url = request?.url ?? input.toString()
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
  const models = method === 'GET' && url === `${CHATGPT_ACCOUNT_API_HOST}/models`
  const responses = method === 'POST' && url === `${CHATGPT_ACCOUNT_API_HOST}/responses`
  if (!models && !responses) throw new Error('chatgpt_account_endpoint_denied')

  const signal = init?.signal ?? request?.signal ?? undefined
  signal?.throwIfAborted()
  let parsedBody: Record<string, unknown> | undefined
  let callerRequestedStream = false
  if (responses) {
    const raw = init?.body === undefined ? await request?.clone().text() : init.body
    if (typeof raw !== 'string') throw new Error('chatgpt_account_invalid_request')
    parsedBody = parseResponsesBody(raw)
    callerRequestedStream = parsedBody.stream === true
  }

  const auth = await getAccessTokenSingleFlight()
  let result: { response: Response; authMode: ChatGptAuthMode }
  try {
    result = await sendUpstreamRequest(models, method, parsedBody, auth, signal)
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 401 && !signal?.aborted) {
      const refreshed = await forceRefreshAccessTokenSingleFlight(auth.accessToken)
      if (refreshed?.accessToken && refreshed.accessToken !== auth.accessToken) {
        result = await sendUpstreamRequest(models, method, parsedBody, refreshed, signal)
      } else {
        throw error
      }
    } else {
      throw error
    }
  }

  if (responses && !callerRequestedStream && isEventStreamResponse(result.response)) {
    return {
      response: await bufferResponsesEventStream(result.response),
      authMode: result.authMode,
    }
  }
  return result
}

export const fetchChatGptAccount: typeof globalThis.fetch = async (input, init) => {
  const { response } = await fetchChatGptAccountWithMeta(input, init)
  return response
}

function isAuthOrAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (error instanceof ApiError && (error.statusCode === 401 || error.statusCode === 403)) return true
  if (error instanceof Error) {
    if (error.name === 'AbortError') return true
    const code = error.message.replace(/^API Error: /, '')
    if (
      code.startsWith('oauth_') ||
      code === 'chatgpt_account_endpoint_denied' ||
      code === 'token_expired' ||
      code === 'account_deactivated' ||
      code === 'invalid_api_key' ||
      code === 'authentication_error' ||
      code === 'permission_error'
    ) {
      return true
    }
  }
  return false
}

export async function listChatGptModels() {
  let observedAuthMode: ChatGptAuthMode | undefined
  const trackedFetch: typeof globalThis.fetch = async (input, init) => {
    const result = await fetchChatGptAccountWithMeta(input, init)
    observedAuthMode = result.authMode
    return result.response
  }
  try {
    const models = await listChatGptAccountModels(trackedFetch)
    if (models.length > 0 || observedAuthMode !== 'codex') {
      return models
    }
    return getCodexFallbackModels()
  } catch (error) {
    if (isAuthOrAbortError(error)) throw error
    if (observedAuthMode === undefined) {
      const token = await getAccessTokenSingleFlight().catch(() => undefined)
      observedAuthMode = token?.authMode === 'codex' ? 'codex' : 'chatgpt'
    }
    if (observedAuthMode === 'codex') {
      return getCodexFallbackModels()
    }
    throw error
  }
}

export async function testChatGptAccountModel(modelId: string, signal?: AbortSignal): Promise<void> {
  const controller = new AbortController()
  const timeoutError = new Error('chatgpt_account_test_timeout')
  const timeout = setTimeout(() => controller.abort(timeoutError), TEST_TIMEOUT_MS)
  const onAbort = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  try {
    const response = await fetchChatGptAccount(`${CHATGPT_ACCOUNT_API_HOST}/responses`, {
      method: 'POST',
      body: JSON.stringify({ model: modelId, input: 'Reply with OK.', stream: true }),
      signal: controller.signal,
    })
    if (!response.body) throw new Error('chatgpt_account_response_invalid')

    const reader = parseJsonEventStream({ stream: response.body, schema: responseEventSchema }).getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) throw new Error('chatgpt_account_response_incomplete')
        if (!value.success) throw new Error('chatgpt_account_response_invalid')
        const event = value.value
        if (event.type === 'response.completed' || event.type === 'response.done') return
        if (event.type === 'response.incomplete') throw new Error('chatgpt_account_response_incomplete')
        if (event.type === 'response.failed' || event.type === 'error') {
          const code = publicErrorCode(
            event.response?.error?.code ??
              event.response?.error?.type ??
              event.error?.code ??
              event.error?.type ??
              event.code
          )
          throw new Error(code ?? 'chatgpt_account_response_failed')
        }
      }
    } finally {
      void reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  } catch (error) {
    if (controller.signal.reason === timeoutError) throw timeoutError
    throw error
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', onAbort)
  }
}
