import { SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { ActionIcon, Badge, Button, Flex, Group, PasswordInput, Stack, Text, Title, Tooltip } from '@mantine/core'
import { IconCheck, IconInfoCircle, IconX } from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { ofetch } from 'ofetch'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { PROVIDERS_WITH_PARSE_LINK } from '@/packages/web-search'
import { BochaSearch } from '@/packages/web-search/bocha'
import { QUERIT_SEARCH_URL } from '@/packages/web-search/querit'
import platform from '@/platform'
import { useSettingsStore } from '@/stores/settingsStore'

export const Route = createFileRoute('/settings/web-search')({
  component: RouteComponent,
})

const WEB_SEARCH_CHECK_TIMEOUT_MS = 15_000

function RouteComponent() {
  const { t } = useTranslation()
  const setSettings = useSettingsStore((state) => state.setSettings)
  const extension = useSettingsStore((state) => state.extension)

  const mountedRef = useRef(true)
  const queritCheckRef = useRef(0)
  const bochaCheckRef = useRef(0)
  const tavilyCheckRef = useRef(0)
  const queritAbortRef = useRef<AbortController | null>(null)
  const bochaAbortRef = useRef<AbortController | null>(null)
  const tavilyAbortRef = useRef<AbortController | null>(null)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      queritAbortRef.current?.abort()
      bochaAbortRef.current?.abort()
      tavilyAbortRef.current?.abort()
    }
  }, [])

  const [checkingQuerit, setCheckingQuerit] = useState(false)
  const [queritAvailable, setQueritAvailable] = useState<boolean>()
  const checkQuerit = async () => {
    const apiKey = extension.webSearch.queritApiKey?.trim()
    if (!apiKey) return
    const checkId = ++queritCheckRef.current
    queritAbortRef.current?.abort()
    const controller = new AbortController()
    queritAbortRef.current = controller
    const timeoutId = window.setTimeout(() => controller.abort(), WEB_SEARCH_CHECK_TIMEOUT_MS)
    setCheckingQuerit(true)
    setQueritAvailable(undefined)
    try {
      await ofetch(QUERIT_SEARCH_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: { query: 'Yachiyo Claw' },
      })
      if (mountedRef.current && queritCheckRef.current === checkId) setQueritAvailable(true)
    } catch {
      if (mountedRef.current && queritCheckRef.current === checkId) setQueritAvailable(false)
    } finally {
      window.clearTimeout(timeoutId)
      if (queritAbortRef.current === controller) queritAbortRef.current = null
      if (mountedRef.current && queritCheckRef.current === checkId) setCheckingQuerit(false)
    }
  }

  const [checkingBocha, setCheckingBocha] = useState(false)
  const [bochaAvailable, setBochaAvailable] = useState<boolean>()
  const checkBocha = async () => {
    const apiKey = extension.webSearch.bochaApiKey?.trim()
    if (!apiKey) return
    const checkId = ++bochaCheckRef.current
    bochaAbortRef.current?.abort()
    const controller = new AbortController()
    bochaAbortRef.current = controller
    let timeoutId: number | undefined
    setCheckingBocha(true)
    setBochaAvailable(undefined)
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = window.setTimeout(() => {
          controller.abort()
          reject(new Error('bocha_check_timeout'))
        }, WEB_SEARCH_CHECK_TIMEOUT_MS)
      })
      await Promise.race([new BochaSearch(apiKey).search('Yachiyo Claw'), timeoutPromise])
      if (mountedRef.current && bochaCheckRef.current === checkId) setBochaAvailable(true)
    } catch {
      if (mountedRef.current && bochaCheckRef.current === checkId) setBochaAvailable(false)
    } finally {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId)
      if (bochaAbortRef.current === controller) bochaAbortRef.current = null
      if (mountedRef.current && bochaCheckRef.current === checkId) setCheckingBocha(false)
    }
  }

  const [checkingTavily, setCheckingTavily] = useState(false)
  const [tavilyAvailable, setTavilyAvailable] = useState<boolean>()
  const checkTavily = async () => {
    const apiKey = extension.webSearch.tavilyApiKey?.trim()
    if (!apiKey) return
    const checkId = ++tavilyCheckRef.current
    tavilyAbortRef.current?.abort()
    const controller = new AbortController()
    tavilyAbortRef.current = controller
    const timeoutId = window.setTimeout(() => controller.abort(), WEB_SEARCH_CHECK_TIMEOUT_MS)
    setCheckingTavily(true)
    setTavilyAvailable(undefined)
    try {
      await ofetch('https://api.tavily.com/search', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: {
          query: 'Yachiyo Claw',
          search_depth: 'basic',
          include_domains: [],
          exclude_domains: [],
        },
      })
      if (mountedRef.current && tavilyCheckRef.current === checkId) setTavilyAvailable(true)
    } catch {
      if (mountedRef.current && tavilyCheckRef.current === checkId) setTavilyAvailable(false)
    } finally {
      window.clearTimeout(timeoutId)
      if (tavilyAbortRef.current === controller) tavilyAbortRef.current = null
      if (mountedRef.current && tavilyCheckRef.current === checkId) setCheckingTavily(false)
    }
  }

  const effectiveProvider =
    extension.webSearch.provider === 'build-in' || !extension.webSearch.provider ? 'bing' : extension.webSearch.provider
  const supportsParseLink = PROVIDERS_WITH_PARSE_LINK.has(effectiveProvider)

  return (
    <SettingsPage title={t('Web Search')} description={t('搜索服务与网页检索')}>
      <SettingsSection title={t('Search Provider')}>
        <AdaptiveSelect
          comboboxProps={{ withinPortal: true, withArrow: true }}
          data={[
            { value: 'bing', label: String(t('Bing Search (Free)')) },
            { value: 'tavily', label: 'Tavily' },
            { value: 'bocha', label: 'Bocha' },
            { value: 'querit', label: 'Querit' },
          ]}
          value={effectiveProvider}
          onChange={(e) =>
            e &&
            setSettings({
              extension: {
                ...extension,
                webSearch: {
                  ...extension.webSearch,
                  provider: e as 'build-in' | 'bing' | 'tavily' | 'bocha' | 'querit',
                },
              },
            })
          }
          label={t('Search Provider')}
          w="100%"
        />

        <Stack gap={6}>
          <Text size="xs" c="chatbox-tertiary">
            {t('Provided tools')}
          </Text>
          <Group gap="xs" wrap="wrap">
            {[
              { label: t('Web Search'), supported: true },
              { label: t('Read Webpage'), supported: supportsParseLink },
            ].map(({ label, supported }) => (
              <Badge
                key={label}
                variant="light"
                color={supported ? 'chatbox-brand' : 'gray'}
                size="sm"
                leftSection={supported ? <IconCheck size={12} /> : <IconX size={12} />}
              >
                {label}
              </Badge>
            ))}
          </Group>
        </Stack>

        {effectiveProvider === 'bing' && (
          <Text size="xs" c="chatbox-tertiary">
            {t(
              'Bing Search is provided for free use, but it may have limitations and is subject to change by Microsoft.'
            )}
          </Text>
        )}

        {/* Tavily API Key */}
        {effectiveProvider === 'tavily' && (
          <Stack gap="xs">
            <Text size="sm" fw={600}>
              {t('Tavily API Key')}
            </Text>
            <div className="settings-inline-row">
              <PasswordInput
                value={extension.webSearch.tavilyApiKey || ''}
                onChange={(e) => {
                  tavilyCheckRef.current += 1
                  setCheckingTavily(false)
                  setTavilyAvailable(undefined)
                  setSettings({
                    extension: {
                      ...extension,
                      webSearch: {
                        ...extension.webSearch,
                        tavilyApiKey: e.currentTarget.value,
                      },
                    },
                  })
                }}
                error={tavilyAvailable === false}
              />
              <Button
                color="chatbox-brand"
                variant="light"
                onClick={checkTavily}
                loading={checkingTavily}
                disabled={!extension.webSearch.tavilyApiKey?.trim()}
              >
                {t('Check')}
              </Button>
            </div>

            {typeof tavilyAvailable === 'boolean' ? (
              tavilyAvailable ? (
                <Text size="xs" c="chatbox-success" role="status">
                  {t('Connection successful!')}
                </Text>
              ) : (
                <Text size="xs" c="chatbox-error" role="alert">
                  {t('API key invalid!')}
                </Text>
              )
            ) : null}
            <Button
              variant="transparent"
              size="xs"
              px={0}
              className="self-start"
              onClick={() => platform.openLink('https://app.tavily.com')}
            >
              {t('Get API Key')}
            </Button>
          </Stack>
        )}

        {/* BoCha API Key */}
        {effectiveProvider === 'bocha' && (
          <Stack gap="xs">
            <Text size="sm" fw={600}>
              {t('BoCha API Key')}
            </Text>
            <div className="settings-inline-row">
              <PasswordInput
                value={extension.webSearch.bochaApiKey || ''}
                onChange={(e) => {
                  bochaCheckRef.current += 1
                  setCheckingBocha(false)
                  setBochaAvailable(undefined)
                  setSettings({
                    extension: {
                      ...extension,
                      webSearch: {
                        ...extension.webSearch,
                        bochaApiKey: e.currentTarget.value,
                      },
                    },
                  })
                }}
                error={bochaAvailable === false}
              />
              <Button
                color="chatbox-brand"
                variant="light"
                onClick={checkBocha}
                loading={checkingBocha}
                disabled={!extension.webSearch.bochaApiKey?.trim()}
              >
                {t('Check')}
              </Button>
            </div>

            {typeof bochaAvailable === 'boolean' ? (
              bochaAvailable ? (
                <Text size="xs" c="chatbox-success" role="status">
                  {t('Connection successful!')}
                </Text>
              ) : (
                <Text size="xs" c="chatbox-error" role="alert">
                  {t('API key invalid!')}
                </Text>
              )
            ) : null}
            <Button
              variant="transparent"
              size="xs"
              px={0}
              className="self-start"
              onClick={() => platform.openLink('https://open.bochaai.com')}
            >
              {t('Get API Key')}
            </Button>
          </Stack>
        )}

        {/* Querit API Key */}
        {effectiveProvider === 'querit' && (
          <Stack gap="xs">
            <Text size="sm" fw={600}>
              {t('Querit API Key')}
            </Text>
            <div className="settings-inline-row">
              <PasswordInput
                value={extension.webSearch.queritApiKey || ''}
                onChange={(e) => {
                  queritCheckRef.current += 1
                  setCheckingQuerit(false)
                  setQueritAvailable(undefined)
                  setSettings({
                    extension: {
                      ...extension,
                      webSearch: {
                        ...extension.webSearch,
                        queritApiKey: e.currentTarget.value,
                      },
                    },
                  })
                }}
                placeholder={t('Enter your Querit API Key') || 'Enter your Querit API Key'}
                error={queritAvailable === false}
              />
              <Button
                color="chatbox-brand"
                variant="light"
                onClick={checkQuerit}
                loading={checkingQuerit}
                disabled={!extension.webSearch.queritApiKey?.trim()}
              >
                {t('Check')}
              </Button>
            </div>

            {typeof queritAvailable === 'boolean' ? (
              queritAvailable ? (
                <Text size="xs" c="chatbox-success" role="status">
                  {t('Connection successful!')}
                </Text>
              ) : (
                <Text size="xs" c="chatbox-error" role="alert">
                  {t('API key invalid!')}
                </Text>
              )
            ) : null}

            <Button
              variant="transparent"
              size="xs"
              px={0}
              className="self-start"
              onClick={() => platform.openLink('https://www.querit.ai')}
            >
              {t('Get API Key')}
            </Button>

            {/* Querit Configuration Options */}
            <Stack mt="sm" gap="sm">
              <Title order={6}>{t('Querit Search Options')}</Title>

              <div className="settings-field-grid">
                {/* Max Results */}
                <Stack gap="xxs">
                  <Flex align="center" gap="xs">
                    <Text size="sm" fw={580}>
                      {t('Max Results')}
                    </Text>
                    <Tooltip
                      label={t('Maximum number of results to return.')}
                      withArrow
                      events={{ hover: true, focus: true, touch: true }}
                    >
                      <ActionIcon
                        variant="subtle"
                        color="gray"
                        size={36}
                        radius="xl"
                        aria-label={String(t('Maximum number of results to return.'))}
                      >
                        <ScalableIcon icon={IconInfoCircle} size={17} />
                      </ActionIcon>
                    </Tooltip>
                  </Flex>
                  <AdaptiveSelect
                    comboboxProps={{ withinPortal: true, withArrow: true }}
                    data={[
                      { value: '1', label: '1' },
                      { value: '2', label: '2' },
                      { value: '3', label: '3' },
                      { value: '4', label: '4' },
                      { value: '5', label: '5' },
                      { value: '6', label: '6' },
                      { value: '7', label: '7' },
                      { value: '8', label: '8' },
                      { value: '9', label: '9' },
                      { value: '10', label: '10' },
                    ]}
                    value={String(extension.webSearch.queritMaxResults || 5)}
                    onChange={(e) =>
                      e &&
                      setSettings({
                        extension: {
                          ...extension,
                          webSearch: {
                            ...extension.webSearch,
                            queritMaxResults: Number.parseInt(e, 10),
                          },
                        },
                      })
                    }
                    w="100%"
                  />
                </Stack>

                {/* Time Range */}
                <Stack gap="xxs">
                  <Flex align="center" gap="xs">
                    <Text size="sm" fw={580}>
                      {t('Time Range')}
                    </Text>
                    <Tooltip
                      label={t('Time range of the search. For example, the last month.')}
                      withArrow
                      events={{ hover: true, focus: true, touch: true }}
                    >
                      <ActionIcon
                        variant="subtle"
                        color="gray"
                        size={36}
                        radius="xl"
                        aria-label={String(t('Time range of the search. For example, the last month.'))}
                      >
                        <ScalableIcon icon={IconInfoCircle} size={17} />
                      </ActionIcon>
                    </Tooltip>
                  </Flex>
                  <AdaptiveSelect
                    comboboxProps={{ withinPortal: true, withArrow: true }}
                    data={[
                      { value: 'none', label: String(t('None')) },
                      { value: 'd1', label: String(t('Day')) },
                      { value: 'w1', label: String(t('Week')) },
                      { value: 'm1', label: String(t('Month')) },
                      { value: 'y1', label: String(t('Year')) },
                    ]}
                    value={extension.webSearch.queritTimeRange || 'none'}
                    onChange={(e) =>
                      e &&
                      setSettings({
                        extension: {
                          ...extension,
                          webSearch: {
                            ...extension.webSearch,
                            queritTimeRange: e,
                          },
                        },
                      })
                    }
                    w="100%"
                  />
                </Stack>
              </div>
            </Stack>
          </Stack>
        )}
      </SettingsSection>
    </SettingsPage>
  )
}
