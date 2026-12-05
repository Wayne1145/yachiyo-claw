import { ApiError } from '@shared/models/errors'
import { CHATGPT_ACCOUNT_API_HOST, listChatGptAccountModels } from '@shared/providers/definitions/chatgpt-account'
import { parseJsonEventStream } from 'ai'
import { z } from 'zod'
import { chatGptAccountNative } from '@/platform/native/yachiyo_chatgpt_account'
import { handleMobileRequest } from '@/utils/mobile-request'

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
])

const responseEventSchema = z.object({
  type: z.string(),
  code: z.unknown().optional(),
  error: z.object({ code: z.unknown().optional() }).nullish(),
  response: z.object({ error: z.object({ code: z.unknown().optional() }).nullish() }).optional(),
})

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

function requestError(status: number | undefined, errorBody: string | undefined): ApiError {
  const payload = parseJson(errorBody)
  const providerError = isObject(payload) && isObject(payload.error) ? payload.error : undefined
  const code = publicErrorCode(providerError?.code)
  return new ApiError(code ?? 'chatgpt_account_request_failed', code && JSON.stringify({ error: { code } }), status)
}

function normalizeResponsesBody(raw: string | undefined): string {
  const body = parseJson(raw)
  if (!isObject(body)) throw new Error('chatgpt_account_invalid_request')
  const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input
  if (!Array.isArray(input)) throw new Error('chatgpt_account_invalid_request')
  // Sign in with ChatGPT requires inline, stateless input and supports streaming only.
  for (const field of unsupportedResponseFields) delete body[field]
  body.input = input.map((item: unknown) => (isObject(item) && item.role === 'system' ? { ...item, role: 'developer' } : item))
  body.stream = true
  body.store = false
  return JSON.stringify(body)
}

export const fetchChatGptAccount: typeof globalThis.fetch = async (input, init) => {
  const request = input instanceof Request ? input : undefined
  const url = request?.url ?? input.toString()
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
  const models = method === 'GET' && url === `${CHATGPT_ACCOUNT_API_HOST}/models`
  const responses = method === 'POST' && url === `${CHATGPT_ACCOUNT_API_HOST}/responses`
  if (!models && !responses) throw new Error('chatgpt_account_endpoint_denied')

  const signal = init?.signal ?? request?.signal ?? undefined
  signal?.throwIfAborted()
  let body: string | undefined
  if (responses) {
    const raw = init?.body === undefined ? await request?.clone().text() : init.body
    if (typeof raw !== 'string') throw new Error('chatgpt_account_invalid_request')
    body = normalizeResponsesBody(raw)
  }

  const { accessToken } = await chatGptAccountNative.getAccessToken()
  const headers = new Headers({
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  })
  let response: Response
  try {
    response = await handleMobileRequest(url, method, headers, body, { signal, disableRedirects: true })
  } catch (error) {
    if (error instanceof ApiError) throw requestError(error.statusCode, error.responseBody)
    throw error
  }
  if (!response.ok) throw requestError(response.status, await response.text())
  return response
}

export function listChatGptModels() {
  return listChatGptAccountModels(fetchChatGptAccount)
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
      body: JSON.stringify({ model: modelId, input: 'Reply with OK.' }),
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
        if (event.type === 'response.completed') return
        if (event.type === 'response.incomplete') throw new Error('chatgpt_account_response_incomplete')
        if (event.type === 'response.failed' || event.type === 'error') {
          const code = publicErrorCode(event.response?.error?.code ?? event.error?.code ?? event.code)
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
