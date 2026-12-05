import { Button, Group, Stack, Text } from '@mantine/core'
import { useEffect, useState } from 'react'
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
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    setValue(undefined)
    setError('')
    setLoading(false)
    if (!host || !apiKey || (!automatic && !attempt)) return
    // Provider settings update on each edit. Wait briefly before sending an edited key.
    const timer = setTimeout(
      () => {
        setLoading(true)
        void fetchSub2ApiBilling(host, apiKey, language)
          .then((result) => {
            if (active) setValue(result)
          })
          .catch(() => {
            if (active) setError(String(t('上游未提供 sub2api 账单接口，或密钥无权访问')))
          })
          .finally(() => {
            if (active) setLoading(false)
          })
      },
      automatic ? 400 : 0
    )
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [host, apiKey, automatic, attempt, language, t])
  const unavailable = t('未提供')
  const money = new Intl.NumberFormat(language, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 })
  const amount = (number?: number) => (number === undefined ? unavailable : money.format(number))
  const subscription = value?.subscription
  const quota = value?.keyQuota
  return (
    <div className="settings-billing-card">
      <Group justify="space-between" gap="xs" wrap="wrap">
        <Text size="sm" fw={600}>
          {t('分组与额度')}
        </Text>
        <Button
          size="xs"
          variant="light"
          radius="xl"
          loading={loading}
          disabled={!host || !apiKey}
          onClick={() => setAttempt((v) => v + 1)}
        >
          {t('刷新账单')}
        </Button>
      </Group>
      {value ? (
        <Stack gap={4}>
          <Text size="sm" style={{ overflowWrap: 'anywhere' }}>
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
          {quota && (
            <Stack gap={2}>
              <Text size="sm">
                {t('密钥剩余额度')} · {amount(quota.remaining)}
              </Text>
              {(quota.used !== undefined || quota.limit !== undefined) && (
                <Text size="xs" c="dimmed">
                  {t('已用 {{used}} / 上限 {{limit}}', { used: amount(quota.used), limit: amount(quota.limit) })}
                </Text>
              )}
            </Stack>
          )}
          {subscription && (
            <Stack gap={2}>
              <Text size="sm">
                {t('订阅剩余额度')} · {amount(subscription.remaining)}
              </Text>
              {(
                [
                  ['每日套餐额度', subscription.daily],
                  ['每周套餐额度', subscription.weekly],
                  ['每月套餐额度', subscription.monthly],
                ] as const
              ).map(([label, period]) => (
                <Text size="xs" key={label}>
                  {t(label)} ·{' '}
                  {t('已用 {{used}} / 上限 {{limit}}', {
                    used: amount(period.used),
                    limit: amount(period.limit),
                  })}
                </Text>
              ))}
              <Text size="xs">
                {t('套餐到期时间')} ·{' '}
                {subscription.expiresAt ? new Date(subscription.expiresAt).toLocaleString(language) : unavailable}
              </Text>
            </Stack>
          )}
          <Text size="xs" c="dimmed">
            {new Date(value.at).toLocaleString(language)}
          </Text>
        </Stack>
      ) : (
        <Text size="xs" c={error ? 'red' : 'dimmed'}>
          {error || t('按上游返回的真实账单显示；不支持的接口不会被当作零余额。')}
        </Text>
      )}
    </div>
  )
}
