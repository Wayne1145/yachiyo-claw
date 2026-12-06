import { Capacitor } from '@capacitor/core'
import {
  isRustCoreAvailable,
  yachiyoRustCoreNative,
  type RustMcpCallToolResult,
  type RustMcpListToolsResult,
  type RustMcpServerConfig,
  type RustMcpToolInfo,
} from '@/platform/native/yachiyo_rust_core'

export interface McpEndpointPolicy {
  allowLan?: boolean
  allowedHosts?: readonly string[]
  allowedPorts?: readonly number[]
}

export interface McpHttpServiceOptions {
  endpoint: string
  headers?: Record<string, string>
  policy?: McpEndpointPolicy
  protocolVersion?: string
  maxResponseBytes?: number
  fetchImpl?: typeof fetch
  useRustCore?: boolean
}

export type McpToolInfo = RustMcpToolInfo
export type McpListToolsResponse = RustMcpListToolsResult
export type McpCallToolResponse = RustMcpCallToolResult

export interface McpHttpResponse<T = unknown> {
  messages: T[]
  sessionId?: string
  resumable: boolean
}

export interface McpPkceStateStore {
  set(state: string, value: { verifier: string; redirectUri: string; expiresAt: number }): Promise<void>
  take(state: string): Promise<{ verifier: string; redirectUri: string; expiresAt: number } | null>
}

const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const SENSITIVE_QUERY_KEY = /(?:token|secret|password|passwd|authorization|api[-_]?key|access[-_]?key)/i

function isPrivateIpv4(hostname: string): boolean {
  const octets = hostname.split('.').map(Number)
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return false
  return (
    octets[0] === 10 ||
    octets[0] === 127 ||
    octets[0] === 0 ||
    (octets[0] === 169 && octets[1] === 254) ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168) ||
    (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127)
  )
}

function parseMappedIpv4(host: string): string | null {
  if (!host.startsWith('::ffff:')) return null
  const tail = host.slice(7)
  if (tail.includes('.')) return tail
  const parts = tail.split(':')
  if (parts.length !== 2) return null
  const hi = Number.parseInt(parts[0], 16)
  const lo = Number.parseInt(parts[1], 16)
  if (!Number.isInteger(hi) || !Number.isInteger(lo) || hi < 0 || hi > 0xffff || lo < 0 || lo > 0xffff) return null
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

function isPrivateIpv6(host: string): boolean {
  if (!host.includes(':')) return false
  const mappedIpv4 = parseMappedIpv4(host)
  if (mappedIpv4) return isPrivateIpv4(mappedIpv4)
  return (
    host === '::' ||
    host === '::1' ||
    /^0+(?::0+){7}$/.test(host) ||
    /^0+(?::0+){6}:0*1$/.test(host) ||
    /^f[cd][0-9a-f]{2}:/.test(host) ||
    /^fe[89ab][0-9a-f]:/.test(host)
  )
}

function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    isPrivateIpv4(host) ||
    isPrivateIpv6(host)
  )
}

export function assertSafeMcpEndpoint(input: string, policy: McpEndpointPolicy = {}): URL {
  let endpoint: URL
  try {
    endpoint = new URL(input)
  } catch {
    throw new Error('mcp_endpoint_invalid')
  }
  if (endpoint.protocol !== 'https:') throw new Error('mcp_https_required')
  if (endpoint.username || endpoint.password) throw new Error('mcp_url_credentials_forbidden')
  for (const key of endpoint.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEY.test(key)) throw new Error('mcp_secret_query_forbidden')
  }
  if (!policy.allowLan && isPrivateHostname(endpoint.hostname)) throw new Error('mcp_private_endpoint_blocked')
  if (policy.allowedHosts?.length) {
    const allowed = policy.allowedHosts.some((host) => host.toLowerCase() === endpoint.hostname.toLowerCase())
    if (!allowed) throw new Error('mcp_host_not_allowed')
  }
  if (policy.allowedPorts?.length) {
    const port = endpoint.port ? Number(endpoint.port) : 443
    if (!policy.allowedPorts.includes(port)) throw new Error('mcp_port_not_allowed')
  }
  return endpoint
}

function mapRustSsrfDenial(code?: string, reason?: string): Error {
  const normalized = `${code ?? ''} ${reason ?? ''}`.toLowerCase()
  if (normalized.includes('scheme') || normalized.includes('https')) return new Error('mcp_https_required')
  if (normalized.includes('credential') || normalized.includes('userinfo')) {
    return new Error('mcp_url_credentials_forbidden')
  }
  if (normalized.includes('host_not_allowed') || normalized.includes('allowlist')) {
    return new Error('mcp_host_not_allowed')
  }
  return new Error('mcp_private_endpoint_blocked')
}

/**
 * Authoritative async MCP endpoint validation. Runs fast synchronous boundary checks first,
 * then delegates to Rust Core's unified SSRF policy engine (`validateUrlSsrf`) on Android native
 * when available, falling back seamlessly to local validation when `.so` is absent.
 */
export async function validateMcpEndpointAsync(
  input: string,
  policy: McpEndpointPolicy = {},
  options: { useRustCore?: boolean } = {}
): Promise<URL> {
  const endpoint = assertSafeMcpEndpoint(input, policy)
  const rustEnabled = options.useRustCore ?? Capacitor.isNativePlatform()
  if (!rustEnabled || !(await isRustCoreAvailable('net'))) {
    return endpoint
  }
  try {
    const result = await yachiyoRustCoreNative.validateUrlSsrf({
      url: endpoint.toString(),
      policy: {
        allowLocalhost: false,
        allowPrivateLan: policy.allowLan === true,
        allowHttp: false,
        allowedHosts: policy.allowedHosts ? [...policy.allowedHosts] : [],
      },
    })
    if (result && result.allowed === false) {
      throw mapRustSsrfDenial(result.code, result.reason)
    }
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === 'mcp_private_endpoint_blocked' ||
        error.message === 'mcp_https_required' ||
        error.message === 'mcp_url_credentials_forbidden' ||
        error.message === 'mcp_host_not_allowed')
    ) {
      throw error
    }
    // Bridge errors degrade cleanly because local assertSafeMcpEndpoint already validated the URL.
  }
  return endpoint
}

function boundedJson(value: unknown, depth = 0): unknown {
  if (depth >= 12) return '[truncated]'
  if (typeof value === 'string') return value.length > 32_768 ? `${value.slice(0, 32_768)}[truncated]` : value
  if (Array.isArray(value)) return value.slice(0, 1_000).map((item) => boundedJson(item, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 1_000)
        .map(([key, item]) => [key, boundedJson(item, depth + 1)])
    )
  }
  return value
}

function parseSse(text: string): unknown[] {
  const messages: unknown[] = []
  for (const block of text.replace(/\r\n/g, '\n').split('\n\n')) {
    const payload = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
    if (!payload || payload === '[DONE]') continue
    try {
      messages.push(boundedJson(JSON.parse(payload)))
    } catch {
      throw new Error('mcp_sse_payload_invalid')
    }
  }
  return messages
}

async function readBoundedResponse(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') || 0)
  if (declared > maxBytes) throw new Error('mcp_response_too_large')
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > maxBytes) throw new Error('mcp_response_too_large')
    return new TextDecoder().decode(bytes)
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error('mcp_response_too_large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

let nextMcpRequestSeq = 0

function createMcpRequestId(prefix: string): string {
  nextMcpRequestSeq += 1
  return `mcp-${prefix}-${Date.now().toString(36)}-${nextMcpRequestSeq}`
}

async function runCancellableRustMcp<T>(
  prefix: string,
  signal: AbortSignal | undefined,
  invoke: (requestId: string) => Promise<T>
): Promise<T> {
  if (signal?.aborted) {
    throw new Error('mcp_request_aborted')
  }
  const requestId = createMcpRequestId(prefix)
  if (!signal) {
    return invoke(requestId)
  }
  let onAbort: (() => void) | null = null
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      if (typeof yachiyoRustCoreNative.cancelRequest === 'function') {
        void yachiyoRustCoreNative.cancelRequest({ requestId }).catch(() => undefined)
      }
      reject(new Error('mcp_request_aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([invoke(requestId), abortPromise])
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

function isMcpAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (error instanceof Error) {
    if (error.message === 'mcp_request_aborted' || error.name === 'AbortError') return true
    if (/cancelled|canceled|aborted/i.test(error.message)) return true
  }
  return false
}

function isRustSsrfError(error: unknown): boolean {
  return error instanceof Error && /ssrf|private_endpoint|host_not_allowed|https_required|credentials/i.test(error.message)
}

/**
 * Streamable HTTP transport for Android. It never supports stdio and accepts
 * secrets only as ephemeral headers supplied by the caller.
 */
export class McpHttpService {
  private readonly endpoint: URL
  private readonly fetchImpl: typeof fetch
  private readonly headers: Record<string, string>
  private readonly policy: McpEndpointPolicy
  private readonly protocolVersion: string
  private readonly maxResponseBytes: number
  private readonly useRustCore: boolean
  private sessionId?: string

  constructor(options: McpHttpServiceOptions) {
    this.policy = options.policy ?? {}
    this.endpoint = assertSafeMcpEndpoint(options.endpoint, this.policy)
    this.fetchImpl = options.fetchImpl || fetch
    this.headers = { ...(options.headers || {}) }
    this.protocolVersion = options.protocolVersion || DEFAULT_PROTOCOL_VERSION
    this.maxResponseBytes = options.maxResponseBytes || DEFAULT_MAX_RESPONSE_BYTES
    this.useRustCore = options.useRustCore ?? (Capacitor.isNativePlatform() && !options.fetchImpl)
  }

  getSessionId(): string | undefined {
    return this.sessionId
  }

  clearSession(): void {
    this.sessionId = undefined
  }

  private buildRustServerConfig(): RustMcpServerConfig {
    return {
      url: this.endpoint.toString(),
      headers: {
        'MCP-Protocol-Version': this.protocolVersion,
        ...this.headers,
      },
      sessionId: this.sessionId,
      ssrfPolicy: {
        allowLocalhost: false,
        allowPrivateLan: this.policy.allowLan === true,
        allowHttp: false,
        allowedHosts: this.policy.allowedHosts ? [...this.policy.allowedHosts] : [],
      },
    }
  }

  private async canUseRustAgent(): Promise<boolean> {
    return this.useRustCore && (await isRustCoreAvailable('agent'))
  }

  async listTools(signal?: AbortSignal): Promise<McpListToolsResponse> {
    if (signal?.aborted) throw new Error('mcp_request_aborted')
    assertSafeMcpEndpoint(this.endpoint.toString(), this.policy)
    // Collapse SSRF + MCP into a single Rust call: Rust's McpClient enforces `ssrfPolicy` internally.
    if (await this.canUseRustAgent()) {
      try {
        const result = await runCancellableRustMcp('list', signal, (requestId) =>
          yachiyoRustCoreNative.mcpListTools({
            requestId,
            server: this.buildRustServerConfig(),
          })
        )
        if (result.sessionId) this.sessionId = result.sessionId.slice(0, 512)
        return {
          sessionId: this.sessionId,
          tools: Array.isArray(result.tools) ? result.tools : [],
        }
      } catch (error) {
        if (isMcpAbortError(error, signal)) throw new Error('mcp_request_aborted')
        if (isRustSsrfError(error)) {
          throw mapRustSsrfDenial(error instanceof Error ? error.message : '', error instanceof Error ? error.message : '')
        }
        // Fall back transparently to JS JSON-RPC HTTP transport.
      }
    }
    await validateMcpEndpointAsync(this.endpoint.toString(), this.policy, { useRustCore: this.useRustCore })
    const response = await this.fetchJsonRpc<{ result?: { tools?: RustMcpToolInfo[] } }>(
      { jsonrpc: '2.0', id: `list-${Date.now()}`, method: 'tools/list', params: {} },
      signal
    )
    const first = response.messages[0]
    const rawTools = first && typeof first === 'object' ? first.result?.tools : undefined
    return {
      sessionId: response.sessionId,
      tools: Array.isArray(rawTools) ? rawTools : [],
    }
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal
  ): Promise<McpCallToolResponse> {
    if (signal?.aborted) throw new Error('mcp_request_aborted')
    assertSafeMcpEndpoint(this.endpoint.toString(), this.policy)
    // Collapse SSRF + MCP into a single Rust call: Rust's McpClient enforces `ssrfPolicy` internally.
    if (await this.canUseRustAgent()) {
      try {
        const result = await runCancellableRustMcp('call', signal, (requestId) =>
          yachiyoRustCoreNative.mcpCallTool({
            requestId,
            server: this.buildRustServerConfig(),
            toolName,
            arguments: args,
          })
        )
        if (result.sessionId) this.sessionId = result.sessionId.slice(0, 512)
        return {
          sessionId: this.sessionId,
          isError: Boolean(result.isError),
          content: boundedJson(result.content),
          text: typeof result.text === 'string' ? result.text : '',
        }
      } catch (error) {
        if (isMcpAbortError(error, signal)) throw new Error('mcp_request_aborted')
        if (isRustSsrfError(error)) {
          throw mapRustSsrfDenial(error instanceof Error ? error.message : '', error instanceof Error ? error.message : '')
        }
        // Fall back transparently to JS JSON-RPC HTTP transport.
      }
    }
    await validateMcpEndpointAsync(this.endpoint.toString(), this.policy, { useRustCore: this.useRustCore })
    const response = await this.fetchJsonRpc<{
      result?: { isError?: boolean; content?: unknown }
      error?: { message?: string }
    }>(
      {
        jsonrpc: '2.0',
        id: `call-${Date.now()}`,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      },
      signal
    )
    const first = response.messages[0]
    if (first?.error) {
      throw new Error(first.error.message || 'mcp_tool_call_failed')
    }
    const content = first?.result?.content ?? []
    const text = Array.isArray(content)
      ? content
          .map((item) => (item && typeof item === 'object' && 'text' in item ? String((item as { text?: unknown }).text ?? '') : ''))
          .filter(Boolean)
          .join('\n')
      : typeof content === 'string'
        ? content
        : ''
    return {
      sessionId: response.sessionId,
      isError: Boolean(first?.result?.isError),
      content,
      text,
    }
  }

  async call<T = unknown>(message: unknown, signal?: AbortSignal): Promise<McpHttpResponse<T>> {
    if (signal?.aborted) throw new Error('mcp_request_aborted')
    assertSafeMcpEndpoint(this.endpoint.toString(), this.policy)
    if (this.useRustCore && message && typeof message === 'object' && 'method' in message && (await this.canUseRustAgent())) {
      const rpc = message as { id?: unknown; method?: unknown; params?: Record<string, unknown> }
      if (rpc.method === 'tools/list') {
        try {
          const listed = await runCancellableRustMcp('rpc-list', signal, (requestId) =>
            yachiyoRustCoreNative.mcpListTools({
              requestId,
              server: this.buildRustServerConfig(),
            })
          )
          if (listed.sessionId) this.sessionId = listed.sessionId.slice(0, 512)
          const payload = boundedJson({
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            result: { tools: Array.isArray(listed.tools) ? listed.tools : [] },
          })
          return { messages: [payload as T], sessionId: this.sessionId, resumable: Boolean(this.sessionId) }
        } catch (error) {
          if (isMcpAbortError(error, signal)) throw new Error('mcp_request_aborted')
          if (isRustSsrfError(error)) {
            throw mapRustSsrfDenial(error instanceof Error ? error.message : '', error instanceof Error ? error.message : '')
          }
        }
      } else if (rpc.method === 'tools/call' && typeof rpc.params?.name === 'string') {
        try {
          const called = await runCancellableRustMcp('rpc-call', signal, (requestId) =>
            yachiyoRustCoreNative.mcpCallTool({
              requestId,
              server: this.buildRustServerConfig(),
              toolName: rpc.params?.name as string,
              arguments:
                rpc.params?.arguments && typeof rpc.params.arguments === 'object'
                  ? (rpc.params.arguments as Record<string, unknown>)
                  : {},
            })
          )
          if (called.sessionId) this.sessionId = called.sessionId.slice(0, 512)
          const payload = boundedJson({
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            result: { isError: Boolean(called.isError), content: called.content, text: called.text },
          })
          return { messages: [payload as T], sessionId: this.sessionId, resumable: Boolean(this.sessionId) }
        } catch (error) {
          if (isMcpAbortError(error, signal)) throw new Error('mcp_request_aborted')
          if (isRustSsrfError(error)) {
            throw mapRustSsrfDenial(error instanceof Error ? error.message : '', error instanceof Error ? error.message : '')
          }
        }
      }
    }
    if (this.useRustCore) {
      await validateMcpEndpointAsync(this.endpoint.toString(), this.policy, { useRustCore: true })
    }
    return this.fetchJsonRpc<T>(message, signal)
  }

  private async fetchJsonRpc<T = unknown>(message: unknown, signal?: AbortSignal): Promise<McpHttpResponse<T>> {
    const headers: Record<string, string> = {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': this.protocolVersion,
      ...this.headers,
    }
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId
    const response = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      signal,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
    })
    if (!response.ok) {
      if (response.status === 404 || response.status === 410) this.sessionId = undefined
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500
      throw new Error(retryable ? `mcp_retryable_http_${response.status}` : `mcp_http_${response.status}`)
    }
    const nextSessionId = response.headers.get('mcp-session-id') || undefined
    if (nextSessionId) this.sessionId = nextSessionId.slice(0, 512)
    if (response.status === 202 || response.status === 204) {
      return { messages: [], sessionId: this.sessionId, resumable: Boolean(this.sessionId) }
    }
    const text = await readBoundedResponse(response, this.maxResponseBytes)
    const contentType = response.headers.get('content-type')?.toLowerCase() || ''
    const messages = contentType.includes('text/event-stream')
      ? parseSse(text)
      : [boundedJson(JSON.parse(text))]
    return { messages: messages as T[], sessionId: this.sessionId, resumable: Boolean(this.sessionId) }
  }

  async close(signal?: AbortSignal): Promise<void> {
    if (!this.sessionId) return
    const sessionId = this.sessionId
    this.sessionId = undefined
    await this.fetchImpl(this.endpoint, {
      method: 'DELETE',
      headers: {
        'MCP-Protocol-Version': this.protocolVersion,
        'Mcp-Session-Id': sessionId,
        ...this.headers,
      },
      signal,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
    })
  }
}

function base64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function randomUrlToken(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return base64Url(bytes)
}

export async function createMcpPkceAuthorization(input: {
  authorizationEndpoint: string
  clientId: string
  redirectUri: string
  scopes: string[]
  store: McpPkceStateStore
  now?: number
}): Promise<{ url: string; state: string }> {
  const endpoint = assertSafeMcpEndpoint(input.authorizationEndpoint)
  const redirect = new URL(input.redirectUri)
  if (!['https:', 'yachiyoclaw:'].includes(redirect.protocol)) throw new Error('mcp_oauth_redirect_invalid')
  const verifier = randomUrlToken(48)
  const state = randomUrlToken(32)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  await input.store.set(state, {
    verifier,
    redirectUri: redirect.toString(),
    expiresAt: (input.now ?? Date.now()) + 10 * 60 * 1_000,
  })
  endpoint.searchParams.set('response_type', 'code')
  endpoint.searchParams.set('client_id', input.clientId)
  endpoint.searchParams.set('redirect_uri', redirect.toString())
  endpoint.searchParams.set('scope', input.scopes.join(' '))
  endpoint.searchParams.set('state', state)
  endpoint.searchParams.set('code_challenge', base64Url(digest))
  endpoint.searchParams.set('code_challenge_method', 'S256')
  return { url: endpoint.toString(), state }
}

export async function consumeMcpPkceCallback(input: {
  callbackUrl: string
  store: McpPkceStateStore
  now?: number
}): Promise<{ code: string; verifier: string; redirectUri: string }> {
  const callback = new URL(input.callbackUrl)
  const state = callback.searchParams.get('state') || ''
  const code = callback.searchParams.get('code') || ''
  if (!state || !code) throw new Error('mcp_oauth_callback_invalid')
  const record = await input.store.take(state)
  if (!record || record.expiresAt <= (input.now ?? Date.now())) throw new Error('mcp_oauth_state_invalid')
  return { code, verifier: record.verifier, redirectUri: record.redirectUri }
}
