import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchSub2ApiBilling, parseSub2ApiBilling, sub2ApiEndpoints } from './sub2api-billing'

const { nativeHttp, rustCoreAvailable, validateUrlSsrf } = vi.hoisted(() => ({
  nativeHttp: vi.fn(),
  rustCoreAvailable: vi.fn(),
  validateUrlSsrf: vi.fn(),
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  CapacitorHttp: { request: nativeHttp },
}))
vi.mock('@/platform/native/yachiyo_rust_core', () => ({
  isRustCoreAvailable: rustCoreAvailable,
  yachiyoRustCoreNative: { validateUrlSsrf },
}))

beforeEach(() => {
  nativeHttp.mockReset()
  rustCoreAvailable.mockReset()
  validateUrlSsrf.mockReset()
  rustCoreAvailable.mockResolvedValue(false)
})

describe('sub2api billing', () => {
  it('preserves v1 and reverse-proxy prefixes', () => {
    expect(sub2ApiEndpoints('https://api.test/proxy/v1/chat/completions').billing).toBe(
      'https://api.test/proxy/v1/sub2api/billing' + '?include=group'
    )
    expect(sub2ApiEndpoints('https://api.test').usage).toBe('https://api.test/v1/usage')
  })
  it('does not send credentials over insecure remote endpoints', () => {
    expect(() => sub2ApiEndpoints('http://api.test')).toThrow('HTTPS')
    expect(() => sub2ApiEndpoints('https://key@api.test')).toThrow()
  })
  it('distinguishes balance from key quota and keeps unknown values unknown', () => {
    const result = parseSub2ApiBilling(
      { object: 'sub2api.key_billing', effective_rate_multiplier: 0.75 },
      { mode: 'quota_limited', remaining: 5 }
    )
    expect(result).toMatchObject({ multiplier: 0.75, balance: undefined, keyQuota: { remaining: 5 } })
    expect(parseSub2ApiBilling({}, {})).toMatchObject({ multiplier: undefined, balance: undefined })
  })

  it('uses explicit group and effective multiplier with subscription limits and expiry', () => {
    expect(
      parseSub2ApiBilling(
        {
          object: 'sub2api.key_billing',
          group_name: 'Preferred',
          effective_rate_multiplier: 0,
          group_rate_multiplier: 1,
        },
        {
          mode: 'unrestricted',
          planName: 'Monthly plan',
          remaining: 0,
          subscription: {
            daily_limit_usd: 5,
            daily_usage_usd: 0,
            weekly_limit_usd: 15,
            weekly_usage_usd: 4,
            monthly_limit_usd: 30,
            monthly_usage_usd: 30,
            expires_at: '2027-01-01T00:00:00Z',
          },
        }
      )
    ).toMatchObject({
      groupName: 'Preferred',
      multiplier: 0,
      keyQuota: undefined,
      subscription: {
        name: 'Monthly plan',
        daily: { used: 0, limit: 5 },
        weekly: { used: 4, limit: 15 },
        monthly: { used: 30, limit: 30 },
        remaining: 0,
        expiresAt: '2027-01-01T00:00:00Z',
      },
    })
  })

  it('keeps wallet, key quota, and subscription fields separate', () => {
    expect(
      parseSub2ApiBilling({}, { mode: 'unrestricted', planName: '钱包余额', balance: 0, remaining: 0 })
    ).toMatchObject({ balance: 0, keyQuota: undefined, subscription: undefined, groupName: undefined })
    expect(
      parseSub2ApiBilling(
        {},
        {
          mode: 'quota_limited',
          remaining: 1,
          quota: { limit: 5, used: 5, remaining: 0 },
          subscription: { daily_usage_usd: 2 },
        }
      )
    ).toMatchObject({ keyQuota: { used: 5, limit: 5, remaining: 0 }, subscription: { remaining: undefined } })
  })

  it('uses the plan name as group fallback without inventing quota', () => {
    expect(parseSub2ApiBilling(undefined, { mode: 'unrestricted', planName: 'Premium' })).toMatchObject({
      groupName: 'Premium',
      subscription: { daily: { limit: undefined, used: undefined }, remaining: undefined },
    })
  })

  it('parses stringified JSON responses returned by native CapacitorHttp', async () => {
    nativeHttp
      .mockResolvedValueOnce({
        status: 200,
        data: JSON.stringify({ object: 'sub2api.key_billing', group_name: 'Codex Pro', effective_rate_multiplier: 0.5 }),
      })
      .mockResolvedValueOnce({
        status: 200,
        data: JSON.stringify({ balance: 12.5 }),
      })
    const result = await fetchSub2ApiBilling('https://sub2.example', 'sk-test')
    expect(result).toMatchObject({ groupName: 'Codex Pro', multiplier: 0.5, balance: 12.5 })
  })

  it('blocks billing requests denied by RustCore SSRF policy before sending credentials', async () => {
    rustCoreAvailable.mockResolvedValue(true)
    validateUrlSsrf.mockResolvedValueOnce({ allowed: false, code: 'ssrf_blocked' })
    await expect(fetchSub2ApiBilling('https://169.254.169.254', 'sk-secret')).rejects.toThrow('Invalid API host')
    expect(nativeHttp).not.toHaveBeenCalled()
  })
})
