import { createFetchWithProxy } from '@shared/models/utils/fetch-proxy'
import type { ModelDependencies } from '@shared/types/adapters'
import type { OAuthCredentialManager } from './credential-manager'
import { headersToRecord } from './fetch-utils'

const CODEX_ENDPOINT = 'https://chatgpt.com/backend-api/codex/responses'
export const CODEX_CLIENT_VERSION = '0.169.0'
export const CODEX_ORIGINATOR = 'codex_cli_rs'
export const CODEX_USER_AGENT = `${CODEX_ORIGINATOR}/${CODEX_CLIENT_VERSION}`
export const CODEX_DEFAULT_INSTRUCTIONS = 'You are a helpful assistant.'

export const UNSUPPORTED_RESPONSES_FIELDS = [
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
] as const

const OPENAI_MESSAGE_ID_RE = /^msg_[A-Za-z0-9_-]+$/
const OPENAI_FUNCTION_CALL_ID_RE = /^fc_[A-Za-z0-9_-]+$/
const OPENAI_FUNCTION_CALL_OUTPUT_ID_RE = /^fco_[A-Za-z0-9_-]+$/
const OPENAI_REASONING_ID_RE = /^rs_[A-Za-z0-9_-]+$/
const VALID_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function sanitizeJsonSchemaForResponses(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeJsonSchemaForResponses(item))
  }
  if (!isPlainRecord(node)) {
    return node
  }
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === '$schema') continue
    if (key === 'oneOf') {
      const sanitizedBranches = Array.isArray(value)
        ? value.map((branch) => sanitizeJsonSchemaForResponses(branch))
        : [sanitizeJsonSchemaForResponses(value)]
      if (Array.isArray(result.anyOf)) {
        result.anyOf = [...result.anyOf, ...sanitizedBranches]
      } else {
        result.anyOf = sanitizedBranches
      }
      continue
    }
    if (key === 'anyOf' && Array.isArray(value)) {
      const sanitizedBranches = value.map((branch) => sanitizeJsonSchemaForResponses(branch))
      if (Array.isArray(result.anyOf)) {
        result.anyOf = [...result.anyOf, ...sanitizedBranches]
      } else {
        result.anyOf = sanitizedBranches
      }
      continue
    }
    result[key] = sanitizeJsonSchemaForResponses(value)
  }
  return result
}

function isStrictCompatibleSchema(node: unknown): boolean {
  if (!isPlainRecord(node)) return true

  const properties = isPlainRecord(node.properties) ? node.properties : undefined
  if (node.type === 'object' || properties) {
    if (node.additionalProperties !== false) return false
    if (properties) {
      const required = new Set(
        Array.isArray(node.required) ? node.required.filter((entry): entry is string => typeof entry === 'string') : []
      )
      for (const [propName, propSchema] of Object.entries(properties)) {
        if (!required.has(propName)) return false
        if (!isStrictCompatibleSchema(propSchema)) return false
      }
    }
  } else if (isPlainRecord(node.additionalProperties) && !isStrictCompatibleSchema(node.additionalProperties)) {
    return false
  }

  if (node.items !== undefined) {
    if (Array.isArray(node.items)) {
      if (!node.items.every((item) => isStrictCompatibleSchema(item))) return false
    } else if (!isStrictCompatibleSchema(node.items)) {
      return false
    }
  }
  for (const listKey of ['prefixItems', 'anyOf', 'allOf', 'oneOf'] as const) {
    const list = node[listKey]
    if (Array.isArray(list) && !list.every((entry) => isStrictCompatibleSchema(entry))) {
      return false
    }
  }
  for (const defsKey of ['$defs', 'definitions'] as const) {
    const defs = node[defsKey]
    if (isPlainRecord(defs) && !Object.values(defs).every((entry) => isStrictCompatibleSchema(entry))) {
      return false
    }
  }
  return true
}

export function sanitizeToolsForResponses(tools: unknown[]): unknown[] {
  return tools.map((tool) => {
    if (!isPlainRecord(tool)) return tool
    if (tool.type !== 'function') {
      if (isPlainRecord(tool.parameters)) {
        return { ...tool, parameters: sanitizeJsonSchemaForResponses(tool.parameters) }
      }
      return tool
    }
    const rawParams = isPlainRecord(tool.parameters)
      ? (sanitizeJsonSchemaForResponses(tool.parameters) as Record<string, unknown>)
      : {}
    const parameters: Record<string, unknown> = { ...rawParams }
    if (parameters.type === undefined) {
      parameters.type = 'object'
    }
    if (parameters.type === 'object' && !isPlainRecord(parameters.properties)) {
      parameters.properties = {}
    }
    const cleanedTool: Record<string, unknown> = {
      ...tool,
      parameters,
    }
    if (cleanedTool.strict === true && !isStrictCompatibleSchema(parameters)) {
      delete cleanedTool.strict
    }
    return cleanedTool
  })
}

export function normalizeResponsesToolChoice(body: Record<string, unknown>, mode: 'codex' | 'chatgpt'): void {
  if (!Array.isArray(body.tools) || body.tools.length === 0) {
    delete body.tool_choice
    return
  }
  body.tools = sanitizeToolsForResponses(body.tools)
  if (mode === 'codex' && body.tool_choice !== undefined && body.tool_choice !== 'auto') {
    body.tool_choice = 'auto'
  }
}

function sanitizeOptionalItemId(item: Record<string, unknown>, validPattern: RegExp): void {
  if (!('id' in item)) return
  if (typeof item.id !== 'string' || !validPattern.test(item.id.trim())) {
    delete item.id
  } else {
    item.id = item.id.trim()
  }
}

function coerceToolStringField(value: unknown, fallback: string): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return fallback
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function isValidResponsesReasoningFollower(item: Record<string, unknown> | undefined): boolean {
  if (!item) return false
  if (item.role === 'assistant') return true
  if (typeof item.type === 'string' && item.type.endsWith('_call')) return true
  return false
}

export function sanitizeResponsesInput(
  input: unknown[],
  mode: 'codex' | 'chatgpt',
  options?: { store?: unknown }
): unknown[] {
  const stripItemReferences = options?.store !== true || mode === 'codex'
  const cleaned: Record<string, unknown>[] = []

  for (const item of input) {
    if (!isPlainRecord(item)) continue
    if (stripItemReferences && item.type === 'item_reference') continue

    const next: Record<string, unknown> = item.role === 'system' ? { ...item, role: 'developer' } : { ...item }

    if (next.type === 'function_call') {
      if (typeof next.call_id !== 'string' || !next.call_id.trim()) continue
      if (typeof next.name !== 'string' || !next.name.trim()) continue
      next.call_id = next.call_id.trim()
      next.name = next.name.trim()
      sanitizeOptionalItemId(next, OPENAI_FUNCTION_CALL_ID_RE)
      next.arguments = coerceToolStringField(next.arguments, '{}')
      cleaned.push(next)
      continue
    }

    if (next.type === 'function_call_output') {
      if (typeof next.call_id !== 'string' || !next.call_id.trim()) continue
      next.call_id = next.call_id.trim()
      sanitizeOptionalItemId(next, OPENAI_FUNCTION_CALL_OUTPUT_ID_RE)
      next.output = coerceToolStringField(next.output, '')
      cleaned.push(next)
      continue
    }

    if (next.type === 'reasoning') {
      sanitizeOptionalItemId(next, OPENAI_REASONING_ID_RE)
      cleaned.push(next)
      continue
    }

    if (next.role === 'user' || next.role === 'assistant' || next.role === 'developer') {
      sanitizeOptionalItemId(next, OPENAI_MESSAGE_ID_RE)
      if (Array.isArray(next.content)) {
        const filteredParts = next.content.filter((part) => {
          if (!isPlainRecord(part)) return false
          if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
            return typeof part.text === 'string' && part.text.length > 0
          }
          return true
        })
        if (filteredParts.length === 0) continue
        next.content = filteredParts
      } else if (typeof next.content === 'string' && next.content.length === 0) {
        continue
      }
    }

    cleaned.push(next)
  }

  // Bidirectional pairing: keep only function_call items that have a matching subsequent
  // function_call_output with the same call_id, and drop orphaned/out-of-order/duplicate items.
  const callIndexById = new Map<string, number>()
  const pairedCallIndices = new Set<number>()
  const pairedOutputIndices = new Set<number>()
  for (let i = 0; i < cleaned.length; i++) {
    const item = cleaned[i]
    if (item.type === 'function_call' && typeof item.call_id === 'string') {
      if (!callIndexById.has(item.call_id)) {
        callIndexById.set(item.call_id, i)
      }
    } else if (item.type === 'function_call_output' && typeof item.call_id === 'string') {
      const callIdx = callIndexById.get(item.call_id)
      if (callIdx !== undefined && !pairedCallIndices.has(callIdx)) {
        pairedCallIndices.add(callIdx)
        pairedOutputIndices.add(i)
      }
    }
  }

  const paired = cleaned.filter((item, idx) => {
    if (item.type === 'function_call') return pairedCallIndices.has(idx)
    if (item.type === 'function_call_output') return pairedOutputIndices.has(idx)
    return true
  })

  // Strip orphaned reasoning items after pairing so a reasoning item whose paired
  // function_call was dropped (or pruned) never reaches OpenAI Responses without a follower.
  const withoutOrphanedReasoning: Record<string, unknown>[] = []
  let nextKept: Record<string, unknown> | undefined
  for (let i = paired.length - 1; i >= 0; i--) {
    const item = paired[i]
    if (item.type === 'reasoning' && !isValidResponsesReasoningFollower(nextKept)) {
      continue
    }
    withoutOrphanedReasoning.push(item)
    nextKept = item
  }
  withoutOrphanedReasoning.reverse()

  if (withoutOrphanedReasoning.length === 0) {
    return [{ role: 'user', content: [{ type: 'input_text', text: 'Continue.' }] }]
  }
  return withoutOrphanedReasoning
}

export function normalizeResponsesPayload(
  parsed: Record<string, unknown>,
  mode: 'codex' | 'chatgpt'
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...parsed }
  // Sign in with ChatGPT and Codex Responses require inline, stateless input and streaming.
  for (const field of UNSUPPORTED_RESPONSES_FIELDS) {
    delete body[field]
  }
  body.store = false
  if (Array.isArray(body.input)) {
    body.input = sanitizeResponsesInput(body.input, mode, { store: false })
  }
  normalizeResponsesToolChoice(body, mode)
  if (mode === 'codex' && (typeof body.instructions !== 'string' || !body.instructions.trim())) {
    body.instructions = CODEX_DEFAULT_INSTRUCTIONS
  }
  body.stream = true
  return body
}

function generateFallbackSessionId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return `codex-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function shouldRewriteUrl(input: RequestInfo | URL): boolean {
  try {
    const url = new URL(input instanceof Request ? input.url : String(input))
    return url.pathname.includes('/v1/responses') || url.pathname.includes('/chat/completions')
  } catch {
    return false
  }
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.')
  if (parts.length !== 3) return undefined

  try {
    const payload = parts[1]
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '==='.slice((base64.length + 3) % 4)
    const json = atob(padded)
    const parsed: unknown = JSON.parse(json)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    return undefined
  }

  return undefined
}

function extractAccountIdFromToken(token: string): string | undefined {
  const claims = decodeJwtPayload(token)
  if (!claims) return undefined

  const authClaim = claims['https://api.openai.com/auth']
  if (authClaim && typeof authClaim === 'object' && !Array.isArray(authClaim)) {
    const accountId = (authClaim as Record<string, unknown>).chatgpt_account_id
    if (typeof accountId === 'string' && accountId.length > 0) {
      return accountId
    }
  }

  return undefined
}

async function bufferCodexStream(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text()
  const lines = text.split('\n')
  let lastResponseData: Record<string, unknown> | undefined

  for (const line of lines) {
    if (!line.startsWith('data: ')) continue
    const jsonStr = line.slice(6)
    if (jsonStr === '[DONE]') break

    try {
      const event: unknown = JSON.parse(jsonStr)
      if (event && typeof event === 'object' && !Array.isArray(event)) {
        const payload = event as Record<string, unknown>
        if (payload.type === 'response.completed' || payload.type === 'response.done') {
          const responseData = payload.response
          if (responseData && typeof responseData === 'object' && !Array.isArray(responseData)) {
            lastResponseData = responseData as Record<string, unknown>
          }
        }
      }
    } catch {
      // Ignore malformed SSE lines from intermediate chunks.
    }
  }

  return lastResponseData ?? { error: { message: 'Failed to parse streaming response from Codex endpoint' } }
}

async function readRequestBody(request?: Request): Promise<RequestInit['body'] | undefined> {
  if (!request || request.method === 'GET' || request.method === 'HEAD') {
    return undefined
  }

  const buffer = await request.clone().arrayBuffer()
  return buffer.byteLength > 0 ? buffer : undefined
}

async function bodyToString(body: RequestInit['body'] | undefined): Promise<string | undefined> {
  if (!body) {
    return undefined
  }
  if (typeof body === 'string') {
    return body
  }
  if (body instanceof URLSearchParams) {
    return body.toString()
  }
  if (body instanceof Blob) {
    return await body.text()
  }
  if (body instanceof ArrayBuffer) {
    return new TextDecoder().decode(body)
  }
  if (ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(body)
  }
  return undefined
}

export function createOpenAIOAuthFetch(
  dependencies: ModelDependencies,
  credentialManager: OAuthCredentialManager,
  options?: { useProxy?: boolean; accountId?: string }
): typeof globalThis.fetch {
  const baseFetch = createFetchWithProxy(options?.useProxy, dependencies)
  let codexSessionOwner: string | undefined
  let codexSessionId: string | undefined

  function resolveCodexSessionId(accountKey: string, promptCacheKey: unknown): string {
    if (typeof promptCacheKey === 'string') {
      const trimmed = promptCacheKey.trim()
      if (trimmed && VALID_SESSION_ID_RE.test(trimmed)) return trimmed
    }
    if (!codexSessionId || codexSessionOwner !== accountKey) {
      codexSessionOwner = accountKey
      codexSessionId = generateFallbackSessionId()
    }
    return codexSessionId
  }

  return async (input, init) => {
    const credential = await credentialManager.getCredential()
    const originalRequest = input instanceof Request ? input : undefined
    const requestBody = init?.body ?? (await readRequestBody(originalRequest))
    const headers = new Headers(originalRequest?.headers)
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers.set(key, value)
      })
    }
    headers.delete('Authorization')
    headers.delete('x-api-key')
    headers.set('Authorization', `Bearer ${credential.accessToken}`)

    const accountId =
      (typeof credential.extra?.accountId === 'string' ? credential.extra.accountId : undefined) ??
      options?.accountId ??
      extractAccountIdFromToken(credential.accessToken)
    if (accountId) {
      headers.set('ChatGPT-Account-Id', accountId)
    }

    const isCodexRewrite = shouldRewriteUrl(input)
    let requestInput = input
    let patchedInit: RequestInit = {
      method: originalRequest?.method,
      signal: originalRequest?.signal,
      cache: originalRequest?.cache,
      credentials: originalRequest?.credentials,
      integrity: originalRequest?.integrity,
      keepalive: originalRequest?.keepalive,
      mode: originalRequest?.mode,
      redirect: originalRequest?.redirect,
      referrer: originalRequest?.referrer,
      referrerPolicy: originalRequest?.referrerPolicy,
      ...init,
      body: requestBody,
      headers: headersToRecord(headers),
    }
    let needsBuffer = false

    if (isCodexRewrite) {
      requestInput = CODEX_ENDPOINT
      let promptCacheKey: unknown

      const bodyString = await bodyToString(requestBody)
      if (bodyString) {
        try {
          const parsed: unknown = JSON.parse(bodyString)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const rawBody = parsed as Record<string, unknown>
            promptCacheKey = rawBody.prompt_cache_key
            if (rawBody.stream !== true) {
              needsBuffer = true
            }
            const normalizedBody = normalizeResponsesPayload(rawBody, 'codex')
            patchedInit = { ...patchedInit, body: JSON.stringify(normalizedBody) }
          }
        } catch {
          // Leave the request body unchanged if it isn't JSON.
        }
      }

      const sessionId = resolveCodexSessionId(accountId ?? 'codex-default', promptCacheKey)
      if (!headers.has('originator')) {
        headers.set('originator', CODEX_ORIGINATOR)
      }
      if (!headers.has('User-Agent')) {
        headers.set('User-Agent', CODEX_USER_AGENT)
      }
      if (!headers.has('OpenAI-Beta')) {
        headers.set('OpenAI-Beta', 'responses=experimental')
      }
      if (!headers.has('session_id')) {
        headers.set('session_id', sessionId)
      }
      if (!headers.has('conversation_id')) {
        headers.set('conversation_id', sessionId)
      }
      patchedInit = { ...patchedInit, headers: headersToRecord(headers) }
    }

    const response = await baseFetch(requestInput, patchedInit)

    if (needsBuffer && response.ok && response.body) {
      const buffered = await bufferCodexStream(response)
      return new Response(JSON.stringify(buffered), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    return response
  }
}
