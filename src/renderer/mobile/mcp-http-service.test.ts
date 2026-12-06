import { beforeEach, describe, expect, it, vi } from 'vitest'

const mcpRustMocks = vi.hoisted(() => ({
  isNativePlatform: false,
  status: vi.fn(),
  cancelRequest: vi.fn(),
  validateUrlSsrf: vi.fn(),
  mcpListTools: vi.fn(),
  mcpCallTool: vi.fn(),
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mcpRustMocks.isNativePlatform,
  },
  registerPlugin: (name: string) => {
    if (name === 'YachiyoRustCore') {
      return {
        status: (...args: unknown[]) => mcpRustMocks.status(...args),
        cancelRequest: (...args: unknown[]) => mcpRustMocks.cancelRequest(...args),
        validateUrlSsrf: (...args: unknown[]) => mcpRustMocks.validateUrlSsrf(...args),
        mcpListTools: (...args: unknown[]) => mcpRustMocks.mcpListTools(...args),
        mcpCallTool: (...args: unknown[]) => mcpRustMocks.mcpCallTool(...args),
      }
    }
    return {}
  },
}))

import { resetRustCoreStatusCache } from '@/platform/native/yachiyo_rust_core'
import {
  assertSafeMcpEndpoint,
  consumeMcpPkceCallback,
  createMcpPkceAuthorization,
  McpHttpService,
  validateMcpEndpointAsync,
} from './mcp-http-service'

const READY_RUST_STATUS = {
  loaded: true,
  available: true,
  version: '0.1.0',
  abiVersion: 1,
  initialized: true,
  engines: { storage: true, net: true, agent: true, localIpc: true },
  proxyConfigured: false,
  keystoreHostAttached: true,
  deviceHostAttached: false,
  localInferenceHostAttached: false,
}

beforeEach(() => {
  vi.clearAllMocks()
  mcpRustMocks.isNativePlatform = false
  resetRustCoreStatusCache()
})

describe('mobile MCP HTTP service', () => {
  it('requires HTTPS and blocks private endpoints and secrets in query strings', () => {
    expect(() => assertSafeMcpEndpoint('http://example.com/mcp')).toThrow('mcp_https_required')
    expect(() => assertSafeMcpEndpoint('https://127.0.0.1/mcp')).toThrow('mcp_private_endpoint_blocked')
    expect(() => assertSafeMcpEndpoint('https://[::1]/mcp')).toThrow('mcp_private_endpoint_blocked')
    expect(() => assertSafeMcpEndpoint('https://[::]/mcp')).toThrow('mcp_private_endpoint_blocked')
    expect(() => assertSafeMcpEndpoint('https://[fc00::1]/mcp')).toThrow('mcp_private_endpoint_blocked')
    expect(() => assertSafeMcpEndpoint('https://[fe80::1]/mcp')).toThrow('mcp_private_endpoint_blocked')
    expect(() => assertSafeMcpEndpoint('https://[::ffff:127.0.0.1]/mcp')).toThrow('mcp_private_endpoint_blocked')
    expect(assertSafeMcpEndpoint('https://feature.example.com/mcp').hostname).toBe('feature.example.com')
    expect(assertSafeMcpEndpoint('https://feedback.example.com/mcp').hostname).toBe('feedback.example.com')
    expect(assertSafeMcpEndpoint('https://fcm.googleapis.com/mcp').hostname).toBe('fcm.googleapis.com')
    expect(assertSafeMcpEndpoint('https://fd.example.org/mcp').hostname).toBe('fd.example.org')
    expect(() => assertSafeMcpEndpoint('https://example.com/mcp?api_key=secret')).toThrow('mcp_secret_query_forbidden')
    expect(assertSafeMcpEndpoint('https://192.168.1.5/mcp', { allowLan: true }).hostname).toBe('192.168.1.5')
  })

  it('aborts reading oversized chunked responses without buffering unbounded data', async () => {
    let chunksPulled = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1
        controller.enqueue(new Uint8Array(64).fill(65))
      },
    })
    const fetchImpl = vi.fn(async () => new Response(stream, { status: 200 }))
    const service = new McpHttpService({
      endpoint: 'https://mcp.example.com',
      maxResponseBytes: 100,
      fetchImpl: fetchImpl as typeof fetch,
    })

    await expect(service.call({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).rejects.toThrow('mcp_response_too_large')
    expect(chunksPulled).toBeLessThanOrEqual(3)
  })

  it('tracks a resumable session and parses bounded SSE responses', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response('data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'session-1' },
      })
    )
    const service = new McpHttpService({ endpoint: 'https://mcp.example.com', fetchImpl: fetchImpl as typeof fetch })
    const first = await service.call({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(first.sessionId).toBe('session-1')
    expect(first.messages).toEqual([{ jsonrpc: '2.0', id: 1, result: { ok: true } }])
    await service.call({ jsonrpc: '2.0', id: 2, method: 'resources/list' })
    const calls = fetchImpl.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit?]>
    expect(calls[1]?.[1]?.headers).toMatchObject({ 'Mcp-Session-Id': 'session-1' })
  })

  it('binds PKCE callbacks to one stored state', async () => {
    const values = new Map<string, { verifier: string; redirectUri: string; expiresAt: number }>()
    const store = {
      set: async (state: string, value: { verifier: string; redirectUri: string; expiresAt: number }) => {
        values.set(state, value)
      },
      take: async (state: string) => {
        const value = values.get(state) || null
        values.delete(state)
        return value
      },
    }
    const authorization = await createMcpPkceAuthorization({
      authorizationEndpoint: 'https://auth.example.com/authorize',
      clientId: 'mobile-client',
      redirectUri: 'yachiyoclaw://oauth/mcp',
      scopes: ['mcp'],
      store,
      now: 1_000,
    })
    const result = await consumeMcpPkceCallback({
      callbackUrl: `yachiyoclaw://oauth/mcp?code=code-1&state=${authorization.state}`,
      store,
      now: 2_000,
    })
    expect(result.code).toBe('code-1')
    expect(result.verifier.length).toBeGreaterThan(40)
    await expect(
      consumeMcpPkceCallback({
        callbackUrl: `yachiyoclaw://oauth/mcp?code=code-2&state=${authorization.state}`,
        store,
        now: 2_000,
      })
    ).rejects.toThrow('mcp_oauth_state_invalid')
  })

  it('collapses SSRF + MCP into 1 Rust call, wires AbortSignal cancellation, and falls back only on non-abort transport failures', async () => {
    mcpRustMocks.isNativePlatform = true
    mcpRustMocks.status.mockResolvedValue(READY_RUST_STATUS)
    mcpRustMocks.validateUrlSsrf.mockResolvedValueOnce({
      allowed: false,
      code: 'ssrf_blocked',
      reason: 'private ip resolved',
    })

    await expect(validateMcpEndpointAsync('https://rebind.example.com/mcp')).rejects.toThrow(
      'mcp_private_endpoint_blocked'
    )

    mcpRustMocks.validateUrlSsrf.mockClear()
    mcpRustMocks.validateUrlSsrf.mockResolvedValue({ allowed: true })
    mcpRustMocks.cancelRequest.mockResolvedValue({ cancelled: true, requestId: 'mcp-call-1' })
    mcpRustMocks.mcpListTools.mockResolvedValueOnce({
      sessionId: 'rust-mcp-sess-1',
      tools: [{ name: 'search_docs', description: 'Search docs', inputSchema: { type: 'object' } }],
    })
    mcpRustMocks.mcpCallTool.mockResolvedValueOnce({
      sessionId: 'rust-mcp-sess-1',
      isError: false,
      content: [{ type: 'text', text: 'Found 3 docs' }],
      text: 'Found 3 docs',
    })

    const fetchFallback = vi.fn(async () =>
      new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'fallback_tool', description: '', inputSchema: {} }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )
    const service = new McpHttpService({
      endpoint: 'https://mcp.example.com',
      headers: { Authorization: 'Bearer token-1' },
      fetchImpl: fetchFallback as typeof fetch,
      useRustCore: true,
    })

    const listed = await service.listTools()
    expect(listed.sessionId).toBe('rust-mcp-sess-1')
    expect(listed.tools.map((tool) => tool.name)).toEqual(['search_docs'])
    expect(fetchFallback).not.toHaveBeenCalled()
    // Single-call Rust MCP must NOT emit a redundant separate validateUrlSsrf JNI call on the happy path.
    expect(mcpRustMocks.validateUrlSsrf).not.toHaveBeenCalled()

    const called = await service.callTool('search_docs', { q: 'rust' })
    expect(called.isError).toBe(false)
    expect(called.text).toBe('Found 3 docs')
    expect(mcpRustMocks.validateUrlSsrf).not.toHaveBeenCalled()
    expect(mcpRustMocks.mcpCallTool).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: expect.any(String),
        toolName: 'search_docs',
        arguments: { q: 'rust' },
        server: expect.objectContaining({ sessionId: 'rust-mcp-sess-1' }),
      })
    )

    // AbortSignal cancels in-flight Rust MCP call via cancelRequest and never falls back to fetchImpl.
    const abortController = new AbortController()
    let capturedRequestId = ''
    let resolveStarted!: () => void
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve
    })
    mcpRustMocks.mcpCallTool.mockImplementationOnce(
      (req: { requestId?: string }) =>
        new Promise(() => {
          capturedRequestId = req.requestId || ''
          resolveStarted()
        })
    )
    const pendingCall = service.callTool('slow_tool', {}, abortController.signal)
    await started
    abortController.abort()
    await expect(pendingCall).rejects.toThrow('mcp_request_aborted')
    expect(capturedRequestId).not.toBe('')
    expect(mcpRustMocks.cancelRequest).toHaveBeenCalledWith({ requestId: capturedRequestId })
    expect(fetchFallback).not.toHaveBeenCalled()

    // When Rust Core errors unexpectedly (non-abort, non-SSRF), listTools validates and falls back cleanly to fetchImpl once.
    mcpRustMocks.mcpListTools.mockRejectedValueOnce(new Error('native_transport_error'))
    const fallbackListed = await service.listTools()
    expect(fallbackListed.tools.map((tool) => tool.name)).toEqual(['fallback_tool'])
    expect(fetchFallback).toHaveBeenCalledTimes(1)
    expect(mcpRustMocks.mcpListTools).toHaveBeenCalledTimes(2)
  })
})
