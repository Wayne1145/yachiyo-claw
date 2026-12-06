import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { isRustCoreAvailable, yachiyoRustCoreNative } from '@/platform/native/yachiyo_rust_core'

interface Quota {
  limit?: number
  used?: number
  remaining?: number
}

interface SubscriptionQuota {
  name?: string
  daily: Quota
  weekly: Quota
  monthly: Quota
  remaining?: number
  expiresAt?: string
}

export interface Sub2ApiBilling {
  groupName?: string
  multiplier?: number
  balance?: number
  keyQuota?: Quota
  subscription?: SubscriptionQuota
  at: number
}

export function sub2ApiEndpoints(host: string): { billing: string; usage: string } {
  const url = new URL(host)
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  ) {
    throw new Error('HTTPS is required for billing credentials')
  }
  if (url.username || url.password || url.search || url.hash) throw new Error('Invalid API host')
  const base = url.href.replace(/\/(?:chat\/completions|responses)\/?$/, '').replace(/\/$/, '')
  const v1 = base.endsWith('/v1') ? base : `${base}/v1`
  // Sub2API only returns the group's display name when requested explicitly.
  return { billing: `${v1}/sub2api/billing?include=group`, usage: `${v1}/usage` }
}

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

function number(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function displayName(value: unknown) {
  return typeof value === 'string' ? value.trim().slice(0, 200) || undefined : undefined
}

function timestamp(value: unknown) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined
}

export function parseSub2ApiBilling(billing: unknown, usage: unknown, now = Date.now()): Sub2ApiBilling {
  const rawBilling = record(billing)
  const b = rawBilling.object === 'sub2api.key_billing' ? rawBilling : {}
  const u = record(usage)
  const balance = number(u.balance)
  const key = record(u.quota)
  const keyLimit = number(key.limit)
  const keyUsed = number(key.used)
  const keyRemaining = number(key.remaining) ?? (u.mode === 'quota_limited' ? number(u.remaining) : undefined)
  const keyQuota =
    keyLimit !== undefined || keyUsed !== undefined || keyRemaining !== undefined
      ? { limit: keyLimit, used: keyUsed, remaining: keyRemaining }
      : undefined
  const subscriptionData = record(u.subscription)
  const planName = displayName(u.planName)
  // For unrestricted keys Sub2API uses planName for either a subscription group or a wallet label.
  const isSubscription =
    Object.keys(subscriptionData).length > 0 ||
    (u.mode === 'unrestricted' && planName !== undefined && balance === undefined)
  const subscription = isSubscription
    ? {
        name: planName,
        daily: { limit: number(subscriptionData.daily_limit_usd), used: number(subscriptionData.daily_usage_usd) },
        weekly: { limit: number(subscriptionData.weekly_limit_usd), used: number(subscriptionData.weekly_usage_usd) },
        monthly: {
          limit: number(subscriptionData.monthly_limit_usd),
          used: number(subscriptionData.monthly_usage_usd),
        },
        remaining: number(subscriptionData.remaining) ?? (u.mode !== 'quota_limited' ? number(u.remaining) : undefined),
        expiresAt: timestamp(subscriptionData.expires_at),
      }
    : undefined
  return {
    groupName: displayName(b.group_name) ?? subscription?.name,
    multiplier:
      number(b.effective_rate_multiplier) ?? number(b.resolved_rate_multiplier) ?? number(b.group_rate_multiplier),
    balance,
    keyQuota,
    subscription,
    at: timestamp(b.observed_at) ? Date.parse(String(b.observed_at)) : now,
  }
}

async function assertBillingUrlAllowed(url: string): Promise<void> {
  let checkResult: { allowed?: boolean } | undefined
  try {
    if (!(await isRustCoreAvailable('net'))) return
    checkResult = await yachiyoRustCoreNative.validateUrlSsrf({
      url,
      policy: { allowLocalhost: true, allowPrivateLan: true, allowHttp: url.startsWith('http://') },
    })
  } catch {
    return
  }
  if (checkResult && checkResult.allowed === false) {
    throw new Error('Invalid API host')
  }
}

export async function fetchSub2ApiBilling(host: string, apiKey: string, language?: string): Promise<Sub2ApiBilling> {
  const key = apiKey.trim()
  if (!key) throw new Error('API key required')
  const endpoints = sub2ApiEndpoints(host)
  await assertBillingUrlAllowed(endpoints.billing)
  const headers = {
    Authorization: `Bearer ${key}`,
    Accept: 'application/json',
    ...(language ? { 'Accept-Language': language } : {}),
  }
  const read = async (url: string) => {
    if (Capacitor.isNativePlatform()) {
      const response = await CapacitorHttp.request({
        url,
        method: 'GET',
        headers,
        responseType: 'json',
        connectTimeout: 12000,
        readTimeout: 12000,
        disableRedirects: true,
      })
      return response.status === 200 ? parseJsonPayload(response.data) : undefined
    }
    const response = await fetch(url, {
      headers,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
    })
    return response.ok ? response.json() : undefined
  }
  const results = await Promise.allSettled([read(endpoints.billing), read(endpoints.usage)])
  const result = parseSub2ApiBilling(
    results[0].status === 'fulfilled' ? results[0].value : undefined,
    results[1].status === 'fulfilled' ? results[1].value : undefined
  )
  if (
    result.multiplier === undefined &&
    result.balance === undefined &&
    result.groupName === undefined &&
    !result.keyQuota &&
    !result.subscription
  ) {
    throw new Error('上游未提供 sub2api 账单接口，或密钥无权访问')
  }
  return result
}
