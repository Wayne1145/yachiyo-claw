import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { isRustCoreAvailable, yachiyoRustCoreNative } from '@/platform/native/yachiyo_rust_core'

export const SUB2API_ACCOUNT_PLATFORMS = ['openai', 'anthropic', 'grok', 'antigravity'] as const
export type Sub2ApiAccountPlatform = (typeof SUB2API_ACCOUNT_PLATFORMS)[number]

export interface Sub2ApiOAuthAttempt {
  readonly platform: Sub2ApiAccountPlatform
  readonly authorizationUrl: string
  readonly redirectUri: string
  readonly state: string
  readonly sessionId: string
}

export interface Sub2ApiAccount {
  id: number
  name: string
  platform: Sub2ApiAccountPlatform
}

export interface Sub2ApiQuotaWindow {
  label: string
  remainingPercent?: number
  remaining?: number
  limit?: number
  resetsAt?: number
}

export interface Sub2ApiAccountQuota {
  windows: Sub2ApiQuotaWindow[]
  plan?: string
  balance?: string
  resetCards?: number
  claudeResetCredits?: Sub2ApiClaudeResetCredits
  fetchedAt?: number
}

export interface Sub2ApiClaudeResetCredits {
  eligible?: boolean
  availableCount?: number
  redeemable: boolean
  cooldownUntil?: number
  weeklyResetsAt?: number
  fetchedAt?: number
}

export interface Sub2ApiClaudeResetResult {
  outcome: 'reset' | 'already_used' | 'not_limited' | 'cooldown' | 'ineligible' | 'unknown'
  replayed: boolean
  cleared: string[]
  reason?: string
  cooldownUntil?: number
  credits?: Sub2ApiClaudeResetCredits
}

export interface Sub2ApiQuotaResetResult {
  windowsReset?: number
  quota?: Sub2ApiAccountQuota
}

export interface Sub2ApiAccountClient {
  begin(platform: Sub2ApiAccountPlatform, replaces?: Sub2ApiOAuthAttempt): Promise<Sub2ApiOAuthAttempt>
  finish(
    attempt: Sub2ApiOAuthAttempt,
    callbackUrl: string,
    options?: { name?: string; groupId?: number }
  ): Promise<Sub2ApiAccount>
  list(platform: Sub2ApiAccountPlatform, page?: number): Promise<{ accounts: Sub2ApiAccount[]; pages: number }>
  quota(account: Sub2ApiAccount): Promise<Sub2ApiAccountQuota>
  resetOpenAiQuota(account: Sub2ApiAccount): Promise<Sub2ApiQuotaResetResult>
  resetClaudeQuota(account: Sub2ApiAccount, idempotencyKey: string): Promise<Sub2ApiClaudeResetResult>
}

const PROVIDERS = {
  openai: {
    name: 'Codex',
    authorizeOrigins: ['https://auth.openai.com'],
    begin: '/openai/generate-auth-url',
    finish: '/openai/create-from-oauth',
    serverCreatesAccount: true,
  },
  anthropic: {
    name: 'Claude',
    authorizeOrigins: [
      'https://claude.com',
      'https://claude.ai',
      'https://platform.claude.com',
      'https://console.anthropic.com',
    ],
    begin: '/accounts/generate-auth-url',
    finish: '/accounts/exchange-code',
    serverCreatesAccount: false,
  },
  grok: {
    name: 'Grok',
    // The Sub2API OAuth provider uses auth.x.ai. accounts.x.ai is its separate SSO host.
    authorizeOrigins: ['https://auth.x.ai'],
    begin: '/grok/oauth/auth-url',
    finish: '/grok/oauth/create-from-oauth',
    serverCreatesAccount: true,
  },
  antigravity: {
    name: 'Gemini / Antigravity',
    authorizeOrigins: ['https://accounts.google.com'],
    begin: '/antigravity/oauth/auth-url',
    finish: '/antigravity/oauth/exchange-code',
    serverCreatesAccount: false,
  },
} as const

const CLAUDE_CODE_PAGES = [
  'https://platform.claude.com/oauth/code/callback',
  'https://console.anthropic.com/oauth/code/callback',
]
const REQUEST_TIMEOUT_MS = 30_000
const CLAUDE_RESET_TIMEOUT_MS = 70_000
const ATTEMPT_LIFETIME_MS = 30 * 60_000
const CLAUDE_RESET_OUTCOMES = ['reset', 'already_used', 'not_limited', 'cooldown', 'ineligible', 'unknown'] as const
const CLAUDE_RESET_WINDOWS = ['five_hour', 'seven_day', 'seven_day_overage_included']
const CLAUDE_RESET_REASONS = [
  'no_grant',
  'unknown_grant',
  'not_next_grant',
  'grant_id_required',
  'tenure',
  'other_experiment',
  'stamp_indeterminate',
  'reset_unconfirmed',
  'authorization_rejected',
  'claim_unconfirmed',
  'upstream_unavailable',
  'result_persistence_failed',
]
const CLAUDE_RESET_ERRORS = [
  'CLAUDE_RESET_BUSY',
  'CLAUDE_RESET_NOT_AVAILABLE',
  'CLAUDE_RESET_UNRESOLVED',
  'CLAUDE_RESET_UPSTREAM_UNAVAILABLE',
  'IDEMPOTENCY_IN_PROGRESS',
  'IDEMPOTENCY_RETRY_BACKOFF',
]

export class Sub2ApiAccountError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number
  ) {
    super(code)
    this.name = 'Sub2ApiAccountError'
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function parseJsonPayload(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 180) : undefined
}

function positiveId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Sub2ApiAccountError('sub2api_account_invalid_id')
  }
  return value
}

function requirePlatform(platform: Sub2ApiAccountPlatform) {
  if (!SUB2API_ACCOUNT_PLATFORMS.includes(platform)) throw new Sub2ApiAccountError('sub2api_account_invalid_platform')
  return PROVIDERS[platform]
}

function containsSpaceOrControl(value: string) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code <= 32 || code === 127) return true
  }
  return false
}

function parseUrl(input: unknown, errorCode: string): URL {
  if (typeof input !== 'string' || input.length > 16_384) throw new Sub2ApiAccountError(errorCode)
  const value = input.trim()
  if (!value || containsSpaceOrControl(value) || value.includes('\\')) {
    throw new Sub2ApiAccountError(errorCode)
  }
  try {
    const url = new URL(value)
    if (url.username || url.password || !/^https?:\/\//i.test(value)) throw new Error()
    return url
  } catch {
    throw new Sub2ApiAccountError(errorCode)
  }
}

export function normalizeSub2ApiAccountOrigin(input: string): string {
  const url = parseUrl(input, 'sub2api_account_invalid_origin')
  const isLocalHttp = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)
  if ((url.protocol !== 'https:' && !isLocalHttp) || url.pathname !== '/' || url.search || url.hash) {
    throw new Sub2ApiAccountError('sub2api_account_invalid_origin')
  }
  return url.origin
}

function isEquivalentLoopbackOrigin(left: URL, right: URL): boolean {
  return (
    left.protocol === 'http:' &&
    right.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(left.hostname) &&
    LOOPBACK_HOSTS.has(right.hostname) &&
    left.port === right.port
  )
}

function exactlyOne(url: URL, key: string) {
  const values = url.searchParams.getAll(key)
  if (values.length > 1) throw new Sub2ApiAccountError('sub2api_oauth_duplicate_parameter')
  return values[0]
}

function redirectFromAuthorization(authorization: URL, platform: Sub2ApiAccountPlatform) {
  const redirectUri = exactlyOne(authorization, 'redirect_uri')
  const redirect = parseUrl(redirectUri, 'sub2api_oauth_invalid_redirect')
  if (redirect.search || redirect.hash) throw new Sub2ApiAccountError('sub2api_oauth_invalid_redirect')
  if (platform === 'anthropic' && CLAUDE_CODE_PAGES.includes(redirect.href)) return redirect.href
  if (['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname) && redirect.port && redirect.pathname !== '/') {
    return redirect.href
  }
  throw new Sub2ApiAccountError('sub2api_oauth_invalid_redirect')
}

function parsedCode(code: string | undefined, state: string | undefined, expectedState: string) {
  if (!state || state !== expectedState) throw new Sub2ApiAccountError('sub2api_oauth_state_mismatch')
  if (!code || code.length > 8192 || containsSpaceOrControl(code) || code.includes('#')) {
    throw new Sub2ApiAccountError('sub2api_oauth_invalid_code')
  }
  return { code, state }
}

export function parseSub2ApiOAuthCallback(input: string, attempt: Sub2ApiOAuthAttempt) {
  const value = input.trim()
  if (value.length > 16_384) throw new Sub2ApiAccountError('sub2api_oauth_invalid_callback')
  if (attempt.platform === 'anthropic' && !/^https?:/i.test(value)) {
    // Claude's hosted callback displays a code with the state joined by '#'.
    const parts = value.split(/#|%23/i)
    if (parts.length !== 2) throw new Sub2ApiAccountError('sub2api_oauth_invalid_callback')
    return parsedCode(parts[0].trim(), parts[1].trim(), attempt.state)
  }

  const callback = parseUrl(value, 'sub2api_oauth_invalid_callback')
  const expected = parseUrl(attempt.redirectUri, 'sub2api_oauth_invalid_redirect')
  const originMatches = callback.origin === expected.origin || isEquivalentLoopbackOrigin(callback, expected)
  if (!originMatches || callback.pathname !== expected.pathname || callback.hash) {
    throw new Sub2ApiAccountError('sub2api_oauth_invalid_callback')
  }

  const error = exactlyOne(callback, 'error')
  const code = exactlyOne(callback, 'code')
  const state = exactlyOne(callback, 'state')
  if (error !== undefined) {
    if (state !== attempt.state) throw new Sub2ApiAccountError('sub2api_oauth_state_mismatch')
    throw new Sub2ApiAccountError('sub2api_oauth_denied')
  }
  if (attempt.platform === 'anthropic' && code?.includes('#')) {
    const parts = code.split('#')
    if (parts.length !== 2 || (state !== undefined && state !== parts[1])) {
      throw new Sub2ApiAccountError('sub2api_oauth_state_mismatch')
    }
    return parsedCode(parts[0], parts[1], attempt.state)
  }
  return parsedCode(code, state, attempt.state)
}

function parseAccount(value: unknown, platform: Sub2ApiAccountPlatform): Sub2ApiAccount {
  const account = record(value)
  if (account.platform !== platform || account.type !== 'oauth') {
    throw new Sub2ApiAccountError('sub2api_account_invalid_response')
  }
  return { id: positiveId(account.id), name: text(account.name) ?? PROVIDERS[platform].name, platform }
}

function exchangeCredentials(value: unknown, platform: 'anthropic' | 'antigravity'): Record<string, unknown> {
  const token = record(value)
  if (typeof token.access_token !== 'string' || !token.access_token.trim()) {
    throw new Sub2ApiAccountError('sub2api_oauth_invalid_token_response')
  }
  const fields =
    platform === 'anthropic'
      ? ['access_token', 'refresh_token', 'token_type', 'scope', 'org_uuid', 'account_uuid', 'email_address']
      : ['access_token', 'refresh_token', 'token_type', 'project_id', 'email', 'plan_type']
  const credentials: Record<string, unknown> = {}
  for (const key of fields) {
    const value = token[key]
    if (typeof value === 'string' && value.length <= 16_384 && value.trim()) credentials[key] = value
  }
  if (!credentials.access_token) throw new Sub2ApiAccountError('sub2api_oauth_invalid_token_response')
  const rawExpiresAt =
    number(token.expires_at) ??
    (typeof token.expires_at === 'string' && /^\d+$/.test(token.expires_at.trim())
      ? Number(token.expires_at.trim())
      : undefined)
  if (rawExpiresAt !== undefined && Number.isSafeInteger(rawExpiresAt) && rawExpiresAt > 0) {
    credentials.expires_at = String(Math.floor(rawExpiresAt))
  } else {
    const expiresIn = number(token.expires_in)
    if (expiresIn !== undefined && expiresIn > 0) {
      credentials.expires_at = String(Math.floor(Date.now() / 1000 + expiresIn))
    }
  }
  return credentials
}

function time(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value > 1e12 ? value : value * 1000
  if (typeof value !== 'string' || value.length > 48) return undefined
  const valueTime = Date.parse(value)
  return Number.isFinite(valueTime) ? valueTime : undefined
}

function remainingPercent(used: unknown): number | undefined {
  const percent = number(used)
  return percent === undefined || percent < 0 ? undefined : Math.max(0, 100 - percent)
}

function openAiWindows(target: Sub2ApiQuotaWindow[], value: unknown, prefix = '') {
  const limit = record(value)
  for (const key of ['primary_window', 'secondary_window']) {
    const slot = record(limit[key])
    const percent = remainingPercent(slot.used_percent)
    const resetsAt = time(slot.reset_at)
    if (percent === undefined && resetsAt === undefined) continue
    const seconds = number(slot.limit_window_seconds)
    const label = seconds === 18_000 ? '5h' : seconds === 604_800 ? '7d' : key
    target.push({ label: prefix ? `${prefix} · ${label}` : label, remainingPercent: percent, resetsAt })
  }
}

function usageWindow(target: Sub2ApiQuotaWindow[], label: string, value: unknown, resetField = 'resets_at') {
  const usage = record(value)
  const percent = remainingPercent(usage.utilization)
  const resetsAt = time(usage[resetField])
  const limit = number(usage.limit_requests)
  const used = number(usage.used_requests)
  if (percent === undefined && resetsAt === undefined && limit === undefined) return
  target.push({
    label,
    remainingPercent: percent,
    resetsAt,
    limit,
    remaining: limit !== undefined && used !== undefined ? Math.max(0, limit - used) : undefined,
  })
}

function parseClaudeResetCredits(value: unknown): Sub2ApiClaudeResetCredits | undefined {
  const status = record(value)
  if (typeof status.eligible !== 'boolean') return undefined
  const count = number(status.available_count)
  const availableCount = count !== undefined && Number.isSafeInteger(count) && count >= 0 ? count : undefined
  const redeemable =
    status.eligible &&
    availableCount !== undefined &&
    availableCount > 0 &&
    Array.isArray(status.credits) &&
    status.credits.some((credit) => record(credit).redeemable === true)
  return {
    eligible: status.eligible,
    availableCount,
    redeemable,
    cooldownUntil: time(status.cooldown_until),
    weeklyResetsAt: time(status.weekly_resets_at),
    fetchedAt: time(status.fetched_at),
  }
}

function parseClaudeResetResult(value: unknown): Sub2ApiClaudeResetResult {
  const data = record(value)
  const outcome = CLAUDE_RESET_OUTCOMES.find((outcome) => outcome === data.outcome) ?? 'unknown'
  const windows = Array.isArray(data.cleared) ? data.cleared : []
  return {
    outcome,
    cleared: CLAUDE_RESET_WINDOWS.filter((window) => windows.includes(window)),
    reason: CLAUDE_RESET_REASONS.find((reason) => reason === data.reason),
    replayed: data.replayed === true,
    credits: parseClaudeResetCredits(data.credits),
    cooldownUntil: time(data.cooldown_until),
  }
}

export function parseSub2ApiAccountQuota(platform: Sub2ApiAccountPlatform, value: unknown): Sub2ApiAccountQuota {
  const data = record(value)
  const windows: Sub2ApiQuotaWindow[] = []
  switch (platform) {
    case 'openai': {
      openAiWindows(windows, data.rate_limit)
      if (Array.isArray(data.additional_rate_limits)) {
        for (const value of data.additional_rate_limits.slice(0, 50)) {
          const limit = record(value)
          const name = text(limit.limit_name) ?? text(limit.metered_feature)
          if (name) openAiWindows(windows, limit.rate_limit, name)
        }
      }
      const credits = record(data.credits)
      const resetCards = number(record(data.rate_limit_reset_credits).available_count)
      return {
        windows,
        plan: text(data.plan_type),
        balance: text(credits.balance),
        resetCards:
          resetCards !== undefined && Number.isSafeInteger(resetCards) && resetCards >= 0 ? resetCards : undefined,
        fetchedAt: time(data.fetched_at),
      }
    }
    case 'grok': {
      const snapshot = record(data.snapshot)
      const billing = record(data.billing)
      for (const key of ['requests', 'tokens']) {
        const window = record(snapshot[key])
        const remaining = number(window.remaining)
        const limit = number(window.limit)
        const resetsAt = time(window.reset_at) ?? time(window.reset_unix)
        if (remaining !== undefined || limit !== undefined || resetsAt !== undefined) {
          windows.push({ label: key, remaining, limit, resetsAt })
        }
      }
      const billingRemaining = remainingPercent(billing.usage_percent ?? billing.used_percent)
      if (billingRemaining !== undefined) {
        const label = billing.period_type === 'monthly' ? 'monthly' : 'weekly'
        windows.push({
          label,
          remainingPercent: billingRemaining,
          resetsAt: time(billing.period_end) ?? time(billing.billing_period_end),
        })
      }
      const balance = number(billing.prepaid_balance)
      return {
        windows,
        balance: balance !== undefined ? String(balance) : undefined,
        plan: text(billing.plan) ?? text(snapshot.subscription_tier),
        fetchedAt: time(data.fetched_at),
      }
    }
    case 'anthropic':
      for (const key of ['five_hour', 'seven_day', 'seven_day_sonnet', 'seven_day_fable']) {
        usageWindow(windows, key, data[key])
      }
      return { windows, fetchedAt: time(data.updated_at) }
    case 'antigravity':
      for (const [model, quota] of Object.entries(record(data.antigravity_quota)).slice(0, 150)) {
        usageWindow(windows, model.slice(0, 150), quota, 'reset_time')
      }
      return { windows, plan: text(data.subscription_tier), fetchedAt: time(data.updated_at) }
  }
}

async function assertSub2ApiOriginAllowed(url: string, allowHttp: boolean): Promise<void> {
  let checkResult: { allowed?: boolean } | undefined
  try {
    if (!(await isRustCoreAvailable('net'))) return
    checkResult = await yachiyoRustCoreNative.validateUrlSsrf({
      url,
      policy: { allowLocalhost: true, allowPrivateLan: true, allowHttp },
    })
  } catch {
    return
  }
  if (checkResult && checkResult.allowed === false) {
    throw new Sub2ApiAccountError('sub2api_account_invalid_origin')
  }
}

export function createSub2ApiAccountClient(host: string, adminKey: string): Sub2ApiAccountClient {
  const origin = normalizeSub2ApiAccountOrigin(host)
  const isLocalHttpOrigin = origin.startsWith('http://')
  const key = adminKey.trim()
  if (!key || key.length > 8192 || /[^\x21-\x7e]/.test(key))
    throw new Sub2ApiAccountError('sub2api_account_invalid_admin_key')
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'x-api-key': key }
  const attempts = new WeakMap<Sub2ApiOAuthAttempt, number>()
  const resetsInFlight = new Set<number>()
  let originSsrfVerified = false

  async function request(method: 'GET' | 'POST', path: string, data?: unknown, idempotencyKey?: string) {
    const url = `${origin}/api/v1/admin${path}`
    if (!originSsrfVerified) {
      await assertSub2ApiOriginAllowed(url, isLocalHttpOrigin)
      originSsrfVerified = true
    }
    const isNative = Capacitor.isNativePlatform()
    const requestHeaders = idempotencyKey ? { ...headers, 'Idempotency-Key': idempotencyKey } : headers
    const readTimeout = idempotencyKey ? CLAUDE_RESET_TIMEOUT_MS : REQUEST_TIMEOUT_MS
    let status: number
    let payload: unknown
    try {
      if (isNative) {
        const result = await CapacitorHttp.request({
          url,
          method,
          headers: requestHeaders,
          data,
          responseType: 'json',
          disableRedirects: true,
          connectTimeout: REQUEST_TIMEOUT_MS,
          readTimeout,
        })
        status = result.status
        payload = parseJsonPayload(result.data)
      } else {
        const result = await fetch(url, {
          method,
          headers: requestHeaders,
          body: data === undefined ? undefined : JSON.stringify(data),
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
          signal: AbortSignal.timeout(readTimeout),
        })
        status = result.status
        payload = await result.json().catch(() => undefined)
      }
    } catch {
      throw new Sub2ApiAccountError('sub2api_account_request_failed')
    }
    const response = record(payload)
    if (status < 200 || status >= 300) {
      if (idempotencyKey && status === 409) {
        const reason = CLAUDE_RESET_ERRORS.find((reason) => reason === response.reason)
        if (reason) throw new Sub2ApiAccountError(reason, status)
      }
      const code =
        status === 401 || status === 403
          ? 'sub2api_account_admin_access_denied'
          : status === 404
            ? 'sub2api_account_endpoint_unavailable'
            : status === 429
              ? 'sub2api_account_rate_limited'
              : status >= 500
                ? 'sub2api_account_upstream_unavailable'
                : 'sub2api_account_request_failed'
      throw new Sub2ApiAccountError(code, status)
    }
    if (response.code !== 0 || !('data' in response)) {
      throw new Sub2ApiAccountError('sub2api_account_invalid_response', status)
    }
    return response.data
  }

  return {
    async begin(platform, replaces) {
      const provider = requirePlatform(platform)
      const data = record(await request('POST', provider.begin, {}))
      const url = parseUrl(data.auth_url, 'sub2api_oauth_invalid_authorization_url')
      if (!(provider.authorizeOrigins as readonly string[]).includes(url.origin) || url.hash) {
        throw new Sub2ApiAccountError('sub2api_oauth_invalid_authorization_url')
      }
      const state = exactlyOne(url, 'state')
      const sessionId = data.session_id
      if (
        !state ||
        state.length > 1024 ||
        typeof sessionId !== 'string' ||
        !sessionId ||
        sessionId.length > 1024 ||
        (data.state !== undefined && data.state !== state)
      ) {
        throw new Sub2ApiAccountError('sub2api_oauth_invalid_session')
      }
      const attempt = Object.freeze({
        platform,
        authorizationUrl: url.href,
        redirectUri: redirectFromAuthorization(url, platform),
        state,
        sessionId,
      })
      if (replaces) attempts.delete(replaces)
      attempts.set(attempt, Date.now() + ATTEMPT_LIFETIME_MS)
      return attempt
    },

    async finish(attempt, callbackUrl, options) {
      const expiry = attempts.get(attempt)
      if (expiry === undefined || expiry <= Date.now()) throw new Sub2ApiAccountError('sub2api_oauth_session_expired')
      const { code, state } = parseSub2ApiOAuthCallback(callbackUrl, attempt)
      const platform = attempt.platform
      const provider = requirePlatform(platform)
      const name = text(options?.name) ?? provider.name
      const groupIds = options?.groupId === undefined ? [] : [positiveId(options.groupId)]
      // An accepted callback can trigger a server-side account creation. Never replay the exchange.
      attempts.delete(attempt)
      const registration = { name, group_ids: groupIds, concurrency: 1, priority: 50 }
      const exchange = { code, state, session_id: attempt.sessionId, redirect_uri: attempt.redirectUri }
      if (provider.serverCreatesAccount) {
        return parseAccount(await request('POST', provider.finish, { ...exchange, ...registration }), platform)
      }
      if (platform !== 'anthropic' && platform !== 'antigravity') {
        throw new Sub2ApiAccountError('sub2api_account_invalid_platform')
      }
      const token = await request('POST', provider.finish, exchange)
      const credentials = exchangeCredentials(token, platform)
      const account = await request('POST', '/accounts', { ...registration, platform, type: 'oauth', credentials })
      return parseAccount(account, platform)
    },

    async list(platform, page = 1) {
      requirePlatform(platform)
      const query = new URLSearchParams({
        platform,
        type: 'oauth',
        page: String(positiveId(page)),
        page_size: '50',
        lite: '1',
      })
      const data = record(await request('GET', `/accounts?${query}`))
      if (!Array.isArray(data.items)) throw new Sub2ApiAccountError('sub2api_account_invalid_response')
      const accounts = data.items.flatMap((value) => {
        try {
          return [parseAccount(value, platform)]
        } catch {
          return []
        }
      })
      const pages = number(data.pages)
      return { accounts, pages: pages !== undefined && Number.isSafeInteger(pages) ? Math.max(1, pages) : 1 }
    },

    async quota(account) {
      requirePlatform(account.platform)
      const id = positiveId(account.id)
      if (account.platform === 'anthropic') {
        const [usage, reset] = await Promise.allSettled([
          request('GET', `/accounts/${id}/usage`),
          request('GET', `/accounts/${id}/claude/reset-credits`),
        ])
        const credits = reset.status === 'fulfilled' ? parseClaudeResetCredits(reset.value) : undefined
        if (usage.status === 'rejected' && !credits) throw usage.reason
        const quota = parseSub2ApiAccountQuota('anthropic', usage.status === 'fulfilled' ? usage.value : undefined)
        if (!credits) return quota
        return { ...quota, resetCards: credits.availableCount, claudeResetCredits: credits }
      }
      const path =
        account.platform === 'openai' || account.platform === 'grok'
          ? `/${account.platform}/accounts/${id}/quota`
          : `/accounts/${id}/usage`
      return parseSub2ApiAccountQuota(account.platform, await request('GET', path))
    },

    async resetOpenAiQuota(account) {
      if (account.platform !== 'openai') throw new Sub2ApiAccountError('sub2api_account_reset_unsupported')
      const id = positiveId(account.id)
      if (resetsInFlight.has(id)) throw new Sub2ApiAccountError('sub2api_account_reset_pending')
      resetsInFlight.add(id)
      try {
        const result = record(await request('POST', `/openai/accounts/${id}/reset-quota`, {}))
        return {
          windowsReset: number(result.windows_reset),
          quota: result.quota ? parseSub2ApiAccountQuota('openai', result.quota) : undefined,
        }
      } finally {
        resetsInFlight.delete(id)
      }
    },

    async resetClaudeQuota(account, idempotencyKey) {
      if (account.platform !== 'anthropic') throw new Sub2ApiAccountError('sub2api_account_reset_unsupported')
      const id = positiveId(account.id)
      if (!/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) {
        throw new Sub2ApiAccountError('sub2api_claude_reset_invalid_key')
      }
      if (resetsInFlight.has(id)) throw new Sub2ApiAccountError('sub2api_account_reset_pending')
      resetsInFlight.add(id)
      try {
        const result = await request('POST', `/accounts/${id}/claude/reset-credits/redeem`, undefined, idempotencyKey)
        return parseClaudeResetResult(result)
      } catch (error) {
        // A timeout, proxy error or invalid body cannot establish whether the server consumed the card.
        if (
          error instanceof Sub2ApiAccountError &&
          (error.status === undefined || error.status >= 500 || error.code === 'sub2api_account_invalid_response')
        ) {
          return parseClaudeResetResult(undefined)
        }
        throw error
      } finally {
        resetsInFlight.delete(id)
      }
    },
  }
}
