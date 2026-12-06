import { Box, Button, Group, Stack, Text } from '@mantine/core'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { fetchSub2ApiBilling, type Sub2ApiBilling } from '@/mobile/sub2api-billing'

export function Sub2ApiBillingCard({
  host,
  apiKey,
  automatic = false,
}: {
  host?: string
  apiKey?: string
  automatic?: boolean
}) {
  const { t, i18n } = useTranslation()
  const language = i18n.resolvedLanguage || i18n.language
  const [value, setValue] = useState<Sub2ApiBilling>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [manualRequest, setManualRequest] = useState<{ host?: string; apiKey?: string; seq: number }>({ seq: 0 })
  const prevCredsRef = useRef<{ host?: string; apiKey?: string }>({ host, apiKey })
  const manualMatch =
    manualRequest.seq > 0 && manualRequest.host === host && manualRequest.apiKey === apiKey
  const requestSeq = manualMatch ? manualRequest.seq : 0
  useEffect(() => {
    let active = true
    const credsChanged = prevCredsRef.current.host !== host || prevCredsRef.current.apiKey !== apiKey
    prevCredsRef.current = { host, apiKey }
    if (credsChanged) setValue(undefined)
    setError('')
    setLoading(false)
    if (!host || !apiKey || (!automatic && requestSeq === 0)) return
    // Provider settings update on each edit. Wait briefly before sending an edited key.
    const timer = setTimeout(
      () => {
        setLoading(true)
        void fetchSub2ApiBilling(host, apiKey, language)
          .then((result) => {
            if (active) setValue(result)
          })
          .catch(() => {
            if (active) setError('上游未提供 sub2api 账单接口，或密钥无权访问')
          })
          .finally(() => {
            if (active) setLoading(false)
          })
      },
      automatic && requestSeq === 0 ? 400 : 0
    )
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [host, apiKey, automatic, requestSeq, language])
  const unavailable = t('未提供')
  const money = new Intl.NumberFormat(language, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 })
  const amount = (number?: number) => (number === undefined ? unavailable : money.format(number))
  const subscription = value?.subscription
  const quota = value?.keyQuota
  return (
    <div className="settings-billing-card">
      <Group justify="space-between" align="center" gap="xs" wrap="wrap">
        <Text size="sm" fw={600}>
          {t('分组与额度')}
        </Text>
        <Button
          size="xs"
          variant="light"
          radius="xl"
          loading={loading}
          disabled={!host || !apiKey || loading}
          onClick={() => setManualRequest((prev) => ({ host, apiKey, seq: prev.seq + 1 }))}
        >
          {t('刷新账单')}
        </Button>
      </Group>
      {value ? (
        <Stack gap="xs" style={{ fontVariantNumeric: 'tabular-nums' }}>
          <Stack gap={4}>
            <Text size="sm" fw={500} style={{ overflowWrap: 'anywhere' }}>
              {t('Key 所属分组')} · {value.groupName ?? unavailable}
            </Text>
            <Text size="sm">
              {t('有效倍率')} · {value.multiplier === undefined ? unavailable : `${value.multiplier}×`}
            </Text>
            {value.balance !== undefined && (
              <Text size="sm">
                {t('账户余额')} · {amount(value.balance)}
              </Text>
            )}
          </Stack>
          {quota && (
            <Box style={{ paddingTop: 8, borderTop: '1px solid var(--settings-line)' }}>
              <Stack gap={2}>
                <Text size="sm" fw={500}>
                  {t('密钥剩余额度')} · {amount(quota.remaining)}
                </Text>
                {(quota.used !== undefined || quota.limit !== undefined) && (
                  <Text size="xs" c="dimmed">
                    {t('已用 {{used}} / 上限 {{limit}}', { used: amount(quota.used), limit: amount(quota.limit) })}
                  </Text>
                )}
              </Stack>
            </Box>
          )}
          {subscription && (
            <Box style={{ paddingTop: 8, borderTop: '1px solid var(--settings-line)' }}>
              <Stack gap={3}>
                <Text size="sm" fw={500}>
                  {t('订阅剩余额度')} · {amount(subscription.remaining)}
                </Text>
                {(
                  [
                    ['每日套餐额度', subscription.daily],
                    ['每周套餐额度', subscription.weekly],
                    ['每月套餐额度', subscription.monthly],
                  ] as const
                ).map(([label, period]) => (
                  <Text size="xs" c="dimmed" key={label}>
                    {t(label)} ·{' '}
                    {t('已用 {{used}} / 上限 {{limit}}', {
                      used: amount(period.used),
                      limit: amount(period.limit),
                    })}
                  </Text>
                ))}
                <Text size="xs" c="dimmed">
                  {t('套餐到期时间')} ·{' '}
                  {subscription.expiresAt ? new Date(subscription.expiresAt).toLocaleString(language) : unavailable}
                </Text>
              </Stack>
            </Box>
          )}
          <Text size="xs" c="dimmed">
            {new Date(value.at).toLocaleString(language)}
          </Text>
          {error && (
            <Text size="xs" c="red" role="status">
              {t(error)}
            </Text>
          )}
        </Stack>
      ) : (
        <Text size="xs" c={error ? 'red' : 'dimmed'} role={error ? 'status' : undefined}>
          {error ? t(error) : t('按上游返回的真实账单显示；不支持的接口不会被当作零余额。')}
        </Text>
      )}
    </div>
  )
}
