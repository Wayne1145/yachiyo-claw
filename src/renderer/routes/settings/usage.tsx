import { Badge, Button, Group, SimpleGrid, Text } from '@mantine/core'
import { Capacitor } from '@capacitor/core'
import { YACHIYO_API_HOST } from '@shared/providers/definitions/yachiyo'
import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { Sub2ApiBillingCard } from '@/components/settings/Sub2ApiBillingCard'
import { useProviders } from '@/hooks/useProviders'
import { triggerHaptic } from '@/mobile/haptics'
import { aggregateUsage, readUsageEntries, USAGE_CHANGED } from '@/mobile/usage-statistics'
import { yachiyoUsageNative } from '@/platform/native/yachiyo_usage'

export const Route = createFileRoute('/settings/usage')({ component: UsagePage })

const NON_SUB2API_OFFICIAL_HOSTS = new Set([
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'api.x.ai',
  'api.deepseek.com',
  'api.groq.com',
  'api.mistral.ai',
  'api.perplexity.ai',
  'openrouter.ai',
  'api.siliconflow.cn',
  'open.bigmodel.cn',
  'api.moonshot.cn',
  'api.moonshot.ai',
  'api.minimax.chat',
  'api.minimaxi.com',
  'dashscope.aliyuncs.com',
  'ark.cn-beijing.volces.com',
  'ai-gateway.vercel.sh',
])

const QUICK_RANGES = [1, 7, 30, 90] as const

function isSub2ApiBillingCandidate(provider: {
  id: string
  isCustom?: boolean
  apiKey?: string
  apiHost?: string
  defaultSettings?: { apiHost?: string }
}): boolean {
  if (!provider.apiKey?.trim()) return false
  if (provider.id === 'yachiyo') return true
  const rawHost = (provider.apiHost || provider.defaultSettings?.apiHost || '').trim()
  if (!rawHost) return false
  if (provider.isCustom) return true
  if (!provider.apiHost?.trim()) return false
  try {
    const hostname = new URL(rawHost.includes('://') ? rawHost : `https://${rawHost}`).hostname.toLowerCase()
    return !NON_SUB2API_OFFICIAL_HOSTS.has(hostname)
  } catch {
    return false
  }
}

const dateValue = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

function parseDateTimestamp(value: string, fallback: Date): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return fallback.getTime()
  const parsed = new Date(`${value}T00:00:00`)
  return Number.isNaN(parsed.getTime()) ? fallback.getTime() : parsed.getTime()
}

function UsagePage() {
  const { t } = useTranslation()
  const { providers } = useProviders()
  const [entries, setEntries] = useState(readUsageEntries)
  const [nativeEntries, setNativeEntries] = useState<ReturnType<typeof readUsageEntries>>([])
  const [start, setStart] = useState(() => dateValue(new Date(Date.now() - 6 * 86400000)))
  const [end, setEnd] = useState(() => dateValue(new Date()))
  useEffect(() => {
    let active = true
    const refresh = () => setEntries(readUsageEntries())
    window.addEventListener(USAGE_CHANGED, refresh)
    if (Capacitor.isNativePlatform())
      void yachiyoUsageNative
        .readEntries()
        .then((result) => {
          if (active) setNativeEntries(result.entries)
        })
        .catch(() => undefined)
    return () => {
      active = false
      window.removeEventListener(USAGE_CHANGED, refresh)
    }
  }, [])
  const stats = useMemo(() => {
    const today = new Date()
    const defaultStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6)
    const defaultEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate())
    const startTs = parseDateTimestamp(start, defaultStart)
    const endStartTs = parseDateTimestamp(end, defaultEnd)
    const rangeStart = Math.min(startTs, endStartTs)
    const until = new Date(Math.max(startTs, endStartTs))
    until.setDate(until.getDate() + 1)
    return aggregateUsage(
      [...new Map([...nativeEntries, ...entries].map((entry) => [entry.id, entry])).values()],
      rangeStart,
      until.getTime()
    )
  }, [entries, nativeEntries, start, end])
  const billingProviders = useMemo(() => providers.filter((p) => isSub2ApiBillingCandidate(p)), [providers])
  const format = (value: number) => value.toLocaleString()
  const todayStr = dateValue(new Date())
  const yesterdayStr = dateValue(new Date(Date.now() - 86400000))
  const dateOptions = useMemo(() => {
    const options: Array<{ value: string; label: string }> = []
    const seen = new Set<string>()
    const base = new Date()
    for (let offset = 0; offset < 90; offset += 1) {
      const candidate = new Date(base.getFullYear(), base.getMonth(), base.getDate() - offset)
      const iso = dateValue(candidate)
      seen.add(iso)
      const suffix = iso === todayStr ? ` · ${t('今天')}` : iso === yesterdayStr ? ` · ${t('昨天')}` : ''
      options.push({ value: iso, label: `${iso}${suffix}` })
    }
    for (const extra of [start, end]) {
      if (extra && !seen.has(extra)) {
        seen.add(extra)
        options.push({ value: extra, label: extra })
      }
    }
    return options
  }, [todayStr, yesterdayStr, start, end, t])
  const startDateOptions = useMemo(
    () => dateOptions.filter((option) => option.value <= end || option.value === start),
    [dateOptions, end, start]
  )
  const endDateOptions = useMemo(
    () => dateOptions.filter((option) => option.value >= start || option.value === end),
    [dateOptions, start, end]
  )
  const activeQuickRange = QUICK_RANGES.find(
    (days) => end === todayStr && start === dateValue(new Date(Date.now() - (days - 1) * 86400000))
  )
  const maxDailyTotal = useMemo(
    () => stats.daily.reduce((max, [, total]) => Math.max(max, total), 0),
    [stats.daily]
  )

  return (
    <SettingsPage title={t('用量统计')} description={t('本机最近 90 天的模型用量，不保存消息内容或密钥。')}>
      <SettingsSection title={t('统计区间')}>
        <Group gap="xs" wrap="wrap">
          {QUICK_RANGES.map((days) => {
            const active = activeQuickRange === days
            return (
              <Button
                key={days}
                size="xs"
                variant={active ? 'filled' : 'light'}
                aria-pressed={active}
                onClick={() => {
                  triggerHaptic('selection')
                  setEnd(dateValue(new Date()))
                  setStart(dateValue(new Date(Date.now() - (days - 1) * 86400000)))
                }}
              >
                {t('{{days}} 天', { days })}
              </Button>
            )
          })}
        </Group>
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
          <AdaptiveSelect
            label={t('开始日期')}
            value={start}
            data={startDateOptions}
            onChange={(value) => {
              if (!value) return
              triggerHaptic('selection')
              setStart(value)
              if (value > end) setEnd(value)
            }}
          />
          <AdaptiveSelect
            label={t('结束日期')}
            value={end}
            data={endDateOptions}
            onChange={(value) => {
              if (!value) return
              triggerHaptic('selection')
              setEnd(value)
              if (value < start) setStart(value)
            }}
          />
        </SimpleGrid>
      </SettingsSection>

      <SettingsSection title={t('消耗总览')}>
        <div className="settings-stat-hero">
          <span className="settings-stat-hero-number">{format(stats.total)}</span>
          <Text component="span" size="sm" c="chatbox-tertiary">
            tokens
          </Text>
        </div>
        <div className="settings-stat-grid">
          {[
            [t('输入'), stats.input],
            [t('输出'), stats.output],
            [t('推理（输出子集）'), stats.reasoning],
            [t('缓存命中（输入子集）'), stats.cached],
          ].map(([label, count]) => (
            <div key={label} className="settings-stat-tile">
              <Text size="xs" c="chatbox-tertiary">
                {label}
              </Text>
              <strong>{format(Number(count))}</strong>
            </div>
          ))}
        </div>
        <Group gap="xs" wrap="wrap">
          <Badge variant="light" color="chatbox-brand" size="md">
            {t('缓存命中率')} · {stats.cacheKnown ? `${(stats.cacheRate * 100).toFixed(1)}%` : t('未提供')}
          </Badge>
          <Badge variant="light" color="gray" size="md">
            {t('工具调用')} · {stats.toolCalls}
          </Badge>
          {stats.byMode.map((item) => (
            <Badge variant="outline" color="gray" size="md" key={item.mode}>
              {t(item.mode === 'agent' ? 'Agent' : item.mode === 'realtime' ? '实时通话' : '聊天')} ·{' '}
              {format(item.total)}
            </Badge>
          ))}
        </Group>
        <Text size="xs" c="chatbox-tertiary">
          {t('含工具调用轮次消耗')} · {format(stats.toolRoundTokens)} tokens
        </Text>
        <Text size="xs" c="chatbox-tertiary">
          {t('工具轮次包含正常推理；上游通常不单独报告工具 schema 的 token。未返回 usage 的请求不计入。')}
        </Text>
      </SettingsSection>

      <SettingsSection title={t('每日总消耗')}>
        {stats.daily.length ? (
          <div className="settings-row-group">
            {stats.daily.map(([day, total]) => {
              const widthPct = maxDailyTotal > 0 ? Math.max(2, Math.round((total / maxDailyTotal) * 100)) : 0
              return (
                <div key={day} className="settings-row-item settings-daily-row">
                  <Group justify="space-between" gap="xs" wrap="nowrap">
                    <Text size="sm" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {day}
                    </Text>
                    <Text size="sm" fw={600} style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {format(total)} tokens
                    </Text>
                  </Group>
                  <div className="settings-daily-bar-track" aria-hidden="true">
                    <div className="settings-daily-bar-fill" style={{ width: `${widthPct}%` }} />
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <Text c="chatbox-tertiary" size="sm">
            {t('所选区间暂无已上报用量。统计从此版本开始记录。')}
          </Text>
        )}
      </SettingsSection>

      <SettingsSection title={t('上游账单')} description={t('仅向所选 API 的原地址查询，不上传到其他服务。')}>
        {billingProviders.length > 0 ? (
          <div className="settings-row-group">
            {billingProviders.map((p) => (
              <div key={p.id} className="settings-row-item">
                <Text fw={600} size="sm">
                  {p.name}
                </Text>
                <Sub2ApiBillingCard
                  host={p.id === 'yachiyo' ? YACHIYO_API_HOST : p.apiHost || p.defaultSettings?.apiHost}
                  apiKey={p.apiKey}
                  automatic={p.id === 'yachiyo'}
                />
              </div>
            ))}
          </div>
        ) : (
          <Text c="chatbox-tertiary" size="sm">
            {t('按上游返回的真实账单显示；不支持的接口不会被当作零余额。')}
          </Text>
        )}
      </SettingsSection>
    </SettingsPage>
  )
}
