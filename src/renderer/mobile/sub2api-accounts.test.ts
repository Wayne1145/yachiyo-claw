import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createSub2ApiAccountClient,
  normalizeSub2ApiAccountOrigin,
  parseSub2ApiAccountQuota,
  parseSub2ApiOAuthCallback,
  type Sub2ApiAccountPlatform,
  type Sub2ApiOAuthAttempt,
} from './sub2api-accounts'

const { nativeRequest, rustCoreAvailable, validateUrlSsrf } = vi.hoisted(() => ({
  nativeRequest: vi.fn(),
  rustCoreAvailable: vi.fn(),
  validateUrlSsrf: vi.fn(),
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  CapacitorHttp: { request: nativeRequest },
}))
vi.mock('@/platform/native/yachiyo_rust_core', () => ({
  isRustCoreAvailable: rustCoreAvailable,
  yachiyoRustCoreNative: { validateUrlSsrf },
}))

const origin = 'https://sub2.example'
const beginExamples = [
  [
    'openai',
    'https://auth.openai.com/oauth/authorize',
    'http://localhost:1455/auth/callback',
    '/openai/generate-auth-url',
    '/openai/create-from-oauth',
  ],
  [
    'anthropic',
    'https://claude.com/cai/oauth/authorize',
    'https://platform.claude.com/oauth/code/callback',
    '/accounts/generate-auth-url',
    '/accounts/exchange-code',
  ],
  [
    'grok',
    'https://auth.x.ai/oauth2/authorize',
    'http://127.0.0.1:56121/callback',
    '/grok/oauth/auth-url',
    '/grok/oauth/create-from-oauth',
  ],
  [
    'antigravity',
    'https://accounts.google.com/o/oauth2/v2/auth',
    'http://localhost:8085/callback',
    '/antigravity/oauth/auth-url',
    '/antigravity/oauth/exchange-code',
  ],
] as const satisfies readonly [Sub2ApiAccountPlatform, string, string, string, string][]

function reply(data: unknown, status = 200) {
  nativeRequest.mockResolvedValueOnce({ status, data: { code: 0, data } })
}

function authorizationUrl(endpoint: string, redirect: string, state = 'session-state') {
  const url = new URL(endpoint)
  url.searchParams.set('redirect_uri', redirect)
  url.searchParams.set('state', state)
  return url.href
}

function client() {
  return createSub2ApiAccountClient(origin, 'test-admin-key')
}

beforeEach(() => {
  nativeRequest.mockReset()
  rustCoreAvailable.mockReset()
  validateUrlSsrf.mockReset()
  rustCoreAvailable.mockResolvedValue(false)
})

describe('Sub2API account management', () => {
  it('fixes the management API to the explicitly supplied HTTPS origin', () => {
    expect(normalizeSub2ApiAccountOrigin(`${origin}/`)).toBe(origin)
    for (const invalid of [
      'http://sub2.example',
      'https://user:pw@sub2.example',
      `${origin}/v1`,
      `${origin}/#fragment`,
      `${origin}/?q=1`,
    ]) {
      expect(() => clientWithOrigin(invalid)).toThrow('sub2api_account_invalid_origin')
    }
    expect(() => createSub2ApiAccountClient(origin, 'x\r\nAuthorization: x')).toThrow(
      'sub2api_account_invalid_admin_key'
    )
    expect(nativeRequest).not.toHaveBeenCalled()
  })

  function clientWithOrigin(host: string) {
    return createSub2ApiAccountClient(host, 'test-admin-key')
  }

  it.each(beginExamples)(
    'exchanges %s callbacks with the correct Sub2API routes',
    async (platform, endpoint, redirect, begin, finish) => {
      const accountClient = client()
      reply({ auth_url: authorizationUrl(endpoint, redirect), session_id: 'upstream-session' })
      const attempt = await accountClient.begin(platform)
      expect(attempt).toMatchObject({ platform, redirectUri: redirect, state: 'session-state' })
      expect(nativeRequest.mock.calls[0][0]).toMatchObject({
        url: `${origin}/api/v1/admin${begin}`,
        method: 'POST',
        disableRedirects: true,
        headers: { 'x-api-key': 'test-admin-key' },
      })
      const separateExchange = platform === 'anthropic' || platform === 'antigravity'
      if (separateExchange)
        reply({
          access_token: 'upstream-access',
          refresh_token: 'upstream-refresh',
          expires_at: 1800000000,
          extra: 'discard',
        })
      reply({ id: 9, name: 'Test account', platform, type: 'oauth', credentials: { secret: 'discard' } })
      const callback = `${redirect}?code=auth-code&state=session-state`
      const account = await accountClient.finish(attempt, callback, { groupId: 4 })
      expect(account).toEqual({ id: 9, name: 'Test account', platform })
      expect(nativeRequest.mock.calls[1][0]).toMatchObject({
        url: `${origin}/api/v1/admin${finish}`,
        data: { session_id: 'upstream-session', code: 'auth-code', state: 'session-state', redirect_uri: redirect },
      })
      if (separateExchange) {
        expect(nativeRequest.mock.calls[2][0]).toMatchObject({
          url: `${origin}/api/v1/admin/accounts`,
          data: {
            platform,
            type: 'oauth',
            group_ids: [4],
            credentials: {
              access_token: 'upstream-access',
              refresh_token: 'upstream-refresh',
              expires_at: '1800000000',
            },
          },
        })
        expect(nativeRequest.mock.calls[2][0].data.credentials).not.toHaveProperty('extra')
      } else {
        expect(nativeRequest.mock.calls[1][0].data.group_ids).toEqual([4])
      }
      const count = nativeRequest.mock.calls.length
      await expect(accountClient.finish(attempt, callback)).rejects.toThrow('sub2api_oauth_session_expired')
      expect(nativeRequest).toHaveBeenCalledTimes(count)
    }
  )

  it('rejects a mismatched callback or another client without consuming the valid attempt', async () => {
    const [platform, endpoint, redirect] = beginExamples[0]
    const accountClient = client()
    reply({ auth_url: authorizationUrl(endpoint, redirect), session_id: 'a' })
    const attempt = await accountClient.begin(platform)
    const payload = '?code=a&state=session-state'
    await expect(accountClient.finish(attempt, `${redirect}?code=a&state=other`)).rejects.toThrow('state_mismatch')
    await expect(accountClient.finish(attempt, `${redirect}${payload}&code=b`)).rejects.toThrow('duplicate')
    await expect(accountClient.finish(attempt, `http://localhost:1460/auth/callback${payload}`)).rejects.toThrow(
      'invalid_callback'
    )
    await expect(accountClient.finish(attempt, `http://localhost:1455/another${payload}`)).rejects.toThrow(
      'invalid_callback'
    )
    await expect(accountClient.finish(attempt, `${redirect}${payload}#malformed`)).rejects.toThrow('invalid_callback')
    await expect(client().finish(attempt, `${redirect}${payload}`)).rejects.toThrow('session_expired')
    expect(nativeRequest).toHaveBeenCalledTimes(1)
    reply({ id: 11, name: 'Valid', type: 'oauth', platform })
    await expect(accountClient.finish(attempt, `${redirect}${payload}`)).resolves.toMatchObject({ id: 11 })
  })

  it('parses Claude hosted copy-code and full callback forms with the same state check', () => {
    const [platform, endpoint, redirectUri] = beginExamples[1]
    const attempt: Sub2ApiOAuthAttempt = {
      platform,
      redirectUri,
      sessionId: 'a',
      state: 'session-state',
      authorizationUrl: endpoint,
    }
    expect(parseSub2ApiOAuthCallback('copied-code#session-state', attempt)).toEqual({
      code: 'copied-code',
      state: 'session-state',
    })
    expect(parseSub2ApiOAuthCallback(`${redirectUri}?code=escaped%23session-state`, attempt)).toEqual({
      code: 'escaped',
      state: 'session-state',
    })
    expect(() => parseSub2ApiOAuthCallback('copied-code#different-state', attempt)).toThrow('state_mismatch')
  })

  it('rejects unrelated authorization hosts and non-loopback desktop callbacks', async () => {
    reply({
      auth_url: authorizationUrl('https://auth.openai.com.bad.example/auth', 'http://localhost:1455/auth/callback'),
      session_id: 'a',
    })
    await expect(client().begin('openai')).rejects.toThrow('invalid_authorization_url')
    reply({
      auth_url: authorizationUrl('https://auth.openai.com/auth', 'https://evil.example/auth/callback'),
      session_id: 'a',
    })
    await expect(client().begin('openai')).rejects.toThrow('invalid_redirect')
  })

  it('accepts the Grok OAuth issuer, without accepting the separate Grok SSO host', async () => {
    const [platform, endpoint, redirect] = beginExamples[2]
    const accountClient = client()
    const auth = new URL(authorizationUrl(endpoint, redirect))
    auth.searchParams.set('code_challenge_method', 'S256')
    auth.searchParams.set('scope', 'openid profile email offline_access grok-cli:access api:access')
    reply({ auth_url: auth.href, session_id: 'grok', state: 'session-state' })
    await expect(accountClient.begin(platform)).resolves.toMatchObject({
      authorizationUrl: auth.href,
      redirectUri: redirect,
    })
    auth.hostname = 'accounts.x.ai'
    reply({ auth_url: auth.href, session_id: 'sso' })
    await expect(accountClient.begin(platform)).rejects.toThrow('invalid_authorization_url')
  })

  it('keeps the Claude consent scopes and callback generated by the administrator-owned server', async () => {
    const [platform, endpoint, redirect] = beginExamples[1]
    const auth = new URL(authorizationUrl(endpoint, redirect))
    auth.searchParams.set('code', 'true')
    auth.searchParams.set('code_challenge_method', 'S256')
    auth.searchParams.set(
      'scope',
      'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload'
    )
    reply({ auth_url: auth.href, session_id: 'claude' })
    await expect(client().begin(platform)).resolves.toMatchObject({
      authorizationUrl: auth.href,
      redirectUri: redirect,
    })
  })

  it('reads Claude reset cards and returns usage if the instance has no Claude reset feature', async () => {
    const account = { id: 3, name: 'Claude', platform: 'anthropic' } as const
    reply({ five_hour: { utilization: 65 } })
    reply({ eligible: true, available_count: 0, credits: [], weekly_resets_at: '2026-12-12T03:00:00Z' })
    expect(await client().quota(account)).toMatchObject({
      windows: [{ label: 'five_hour', remainingPercent: 35 }],
      resetCards: 0,
      claudeResetCredits: { redeemable: false, availableCount: 0, weeklyResetsAt: Date.parse('2026-12-12T03:00:00Z') },
    })
    expect(nativeRequest.mock.calls[1][0]).toMatchObject({
      url: `${origin}/api/v1/admin/accounts/3/claude/reset-credits`,
      method: 'GET',
    })
    reply({ five_hour: { utilization: 65 } })
    nativeRequest.mockResolvedValueOnce({ status: 404 })
    expect(await client().quota(account)).toMatchObject({ windows: [{ remainingPercent: 35 }] })
  })

  it('uses one idempotency key for a Claude confirmation and never retries an ambiguous response automatically', async () => {
    const account = { id: 3, name: 'Claude', platform: 'anthropic' } as const
    const confirmation = 'per-confirmation-key'
    const accountClient = client()
    nativeRequest.mockRejectedValueOnce(new Error('timeout'))
    expect(await accountClient.resetClaudeQuota(account, confirmation)).toMatchObject({
      outcome: 'unknown',
      replayed: false,
    })
    expect(nativeRequest).toHaveBeenCalledTimes(1)
    expect(nativeRequest.mock.calls[0][0]).toMatchObject({
      url: `${origin}/api/v1/admin/accounts/3/claude/reset-credits/redeem`,
      method: 'POST',
      data: undefined,
      disableRedirects: true,
      headers: { 'Idempotency-Key': confirmation },
    })
    reply({
      outcome: 'reset',
      replayed: true,
      cleared: ['five_hour', 'internal-id'],
      credits: { eligible: true, available_count: 0, credits: [] },
    })
    expect(await accountClient.resetClaudeQuota(account, confirmation)).toMatchObject({
      outcome: 'reset',
      replayed: true,
      cleared: ['five_hour'],
      credits: { availableCount: 0 },
    })
    expect(nativeRequest.mock.calls[1][0].headers['Idempotency-Key']).toBe(confirmation)
  })

  it.each(['reset', 'already_used', 'not_limited', 'cooldown', 'ineligible', 'unknown'] as const)(
    'keeps the distinct Claude %s result',
    async (outcome) => {
      const account = { id: 3, name: 'Claude', platform: 'anthropic' } as const
      reply({ outcome, reason: 'not_next_grant', cooldown_until: '2026-12-10T10:00:00Z', replayed: false })
      expect(await client().resetClaudeQuota(account, 'operation-key')).toMatchObject({
        outcome,
        reason: 'not_next_grant',
        cooldownUntil: Date.parse('2026-12-10T10:00:00Z'),
        replayed: false,
      })
    }
  )

  it('lists only classified account metadata and uses the dedicated Codex reset endpoint', async () => {
    const accountClient = client()
    reply({
      pages: 2,
      items: [
        { id: 17, name: 'Codex', platform: 'openai', type: 'oauth', credentials: { secret: 'discard' } },
        { id: 19, name: 'Other', platform: 'grok', type: 'oauth' },
        { id: 21, name: 'API key', platform: 'openai', type: 'apikey' },
      ],
    })
    const { accounts, pages } = await accountClient.list('openai', 2)
    expect(accounts).toEqual([{ id: 17, name: 'Codex', platform: 'openai' }])
    expect(pages).toBe(2)
    expect(nativeRequest.mock.calls[0][0].url).toBe(
      `${origin}/api/v1/admin/accounts?platform=openai&type=oauth&page=2&page_size=50&lite=1`
    )
    reply({ windows_reset: 1, credit: { id: 'discard' }, quota: { rate_limit_reset_credits: { available_count: 0 } } })
    expect(await accountClient.resetOpenAiQuota(accounts[0])).toMatchObject({
      windowsReset: 1,
      quota: { resetCards: 0 },
    })
    expect(nativeRequest.mock.calls[1][0]).toMatchObject({
      url: `${origin}/api/v1/admin/openai/accounts/17/reset-quota`,
      method: 'POST',
    })
    await expect(accountClient.resetOpenAiQuota({ id: 2, platform: 'grok', name: 'Grok' })).rejects.toThrow(
      'reset_unsupported'
    )
    expect(nativeRequest).toHaveBeenCalledTimes(2)
  })

  it('accepts string expires_at or expires_in fallback when exchanging Claude/Antigravity tokens', async () => {
    const accountClient = client()
    const [platform, endpoint, redirect] = beginExamples[3]
    reply({ auth_url: authorizationUrl(endpoint, redirect), session_id: 'anti-session' })
    const attempt = await accountClient.begin(platform)
    reply({
      access_token: 'anti-access',
      refresh_token: 'anti-refresh',
      expires_in: 3600,
    })
    reply({ id: 44, name: 'Gemini', platform, type: 'oauth' })
    await accountClient.finish(attempt, `${redirect}?code=code-1&state=session-state`)
    const savedExpires = Number(nativeRequest.mock.calls[2][0].data.credentials.expires_at)
    expect(Number.isSafeInteger(savedExpires)).toBe(true)
    expect(savedExpires).toBeGreaterThan(Math.floor(Date.now() / 1000))
  })

  it('parses stringified CapacitorHttp JSON payloads and accepts equivalent loopback callback hosts', async () => {
    expect(normalizeSub2ApiAccountOrigin('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080')
    const [platform, endpoint, redirect] = beginExamples[0]
    const accountClient = createSub2ApiAccountClient('http://localhost:8080', 'test-admin-key')
    nativeRequest.mockResolvedValueOnce({
      status: 200,
      data: JSON.stringify({
        code: 0,
        data: { auth_url: authorizationUrl(endpoint, redirect), session_id: 'str-session' },
      }),
    })
    const attempt = await accountClient.begin(platform)
    expect(parseSub2ApiOAuthCallback('http://127.0.0.1:1455/auth/callback?code=c1&state=session-state', attempt)).toEqual({
      code: 'c1',
      state: 'session-state',
    })
    expect(() =>
      parseSub2ApiOAuthCallback('http://127.0.0.1:1456/auth/callback?code=c1&state=session-state', attempt)
    ).toThrow('invalid_callback')
  })

  it('maps HTTP 429 and 5xx instance responses to actionable Sub2API error codes', async () => {
    const accountClient = client()
    nativeRequest.mockResolvedValueOnce({ status: 429, data: {} })
    await expect(accountClient.list('openai')).rejects.toThrow('sub2api_account_rate_limited')

    nativeRequest.mockResolvedValueOnce({ status: 503, data: {} })
    await expect(accountClient.list('openai')).rejects.toThrow('sub2api_account_upstream_unavailable')
  })

  it('delegates Sub2API origin SSRF checks to RustCore when available and blocks denied targets before HTTP', async () => {
    rustCoreAvailable.mockResolvedValue(true)
    validateUrlSsrf.mockResolvedValueOnce({ allowed: false, code: 'ssrf_blocked', reason: 'link_local' })
    const blockedClient = createSub2ApiAccountClient('https://169.254.169.254', 'test-admin-key')
    await expect(blockedClient.list('openai')).rejects.toThrow('sub2api_account_invalid_origin')
    expect(nativeRequest).not.toHaveBeenCalled()

    validateUrlSsrf.mockResolvedValueOnce({ allowed: true })
    reply({ items: [], pages: 1 })
    reply({ items: [], pages: 1 })
    const allowedClient = client()
    await allowedClient.list('openai', 1)
    await allowedClient.list('openai', 2)
    // Origin SSRF validation is cached per immutable client instance.
    expect(validateUrlSsrf).toHaveBeenCalledTimes(2)
    expect(nativeRequest).toHaveBeenCalledTimes(2)
  })
})

describe('Sub2API quota responses', () => {
  it('preserves exhausted windows and zero balances, with unknown data left absent', () => {
    const quota = parseSub2ApiAccountQuota('openai', {
      credit: { id: 'discard' },
      rate_limit: {
        primary_window: { used_percent: 100, reset_at: 1800000000, limit_window_seconds: 18000 },
        secondary_window: null,
      },
      rate_limit_reset_credits: { available_count: 0 },
      credits: { balance: '0.00' },
    })
    expect(quota).toMatchObject({
      balance: '0.00',
      resetCards: 0,
      windows: [{ label: '5h', remainingPercent: 0, resetsAt: 1800000000000 }],
    })
    expect(parseSub2ApiAccountQuota('openai', {}).resetCards).toBeUndefined()
    expect(parseSub2ApiAccountQuota('grok', { snapshot: { tokens: { limit: 900, remaining: 0 } } }).windows).toEqual([
      { label: 'tokens', limit: 900, remaining: 0, resetsAt: undefined },
    ])
    expect(parseSub2ApiAccountQuota('anthropic', { five_hour: { utilization: 55 } }).windows[0].remainingPercent).toBe(
      45
    )
    expect(
      parseSub2ApiAccountQuota('antigravity', { antigravity_quota: { 'gemini-pro': { utilization: 0 } } }).windows[0]
    ).toMatchObject({ label: 'gemini-pro', remainingPercent: 100 })
  })
})
