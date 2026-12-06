import { Button } from '@mantine/core'
import { ModelProviderEnum, type ProviderBaseInfo } from '@shared/types'
import { IconChevronRight, IconPlus, IconSearch, IconX } from '@tabler/icons-react'
import { Link, useRouterState } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import { useProviders } from '@/hooks/useProviders'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { useSettingsStore } from '@/stores/settingsStore'
import { FEATURED_PROVIDER_IDS, ProviderIconImage } from './providerIcons'

interface ProviderListProps {
  providers: ProviderBaseInfo[]
  onAddProvider: () => void
}

export function ProviderList({ providers, onAddProvider }: ProviderListProps) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const isSmallScreen = useIsSmallScreen()
  const inAndroidAppShell = useInAndroidAppShell()
  const useSingleColumnLayout = isSmallScreen || inAndroidAppShell
  const routerState = useRouterState()
  const defaultChatProvider = useSettingsStore((state) => state.defaultChatModel?.provider)

  const providerId = useMemo(() => {
    const pathSegments = routerState.location.pathname.split('/').filter(Boolean)
    const providerIndex = pathSegments.indexOf('provider')
    return providerIndex !== -1 ? pathSegments[providerIndex + 1] : undefined
  }, [routerState.location.pathname])

  const { providers: availableProviders } = useProviders()

  const activatedProviderMap = useMemo(
    () => new Map(availableProviders.map((provider) => [provider.id, provider])),
    [availableProviders]
  )

  // Yachiyo is the product service. Chatbox AI is filtered before this list.
  const sortedProviders = useMemo(() => {
    const yachiyo = providers.filter((p) => p.id === ModelProviderEnum.Yachiyo)
    const activated: ProviderBaseInfo[] = []
    const featured: ProviderBaseInfo[] = []

    for (const p of providers) {
      if (p.id === ModelProviderEnum.Yachiyo) continue

      if (activatedProviderMap.has(p.id) || p.isCustom) {
        activated.push(p)
      } else if (FEATURED_PROVIDER_IDS.includes(p.id)) {
        featured.push(p)
      }
    }

    return [...yachiyo, ...activated, ...featured]
  }, [providers, activatedProviderMap])

  const trimmedQuery = query.trim()
  const visible = (trimmedQuery ? providers : sortedProviders).filter((provider) =>
    `${provider.name} ${provider.id}`.toLocaleLowerCase().includes(trimmedQuery.toLocaleLowerCase())
  )
  return (
    <div className="settings-provider-list settings-surface" data-single={useSingleColumnLayout}>
      <header className="settings-page-heading" data-has-detail-content="true">
        <div>
          <h1>{t('Model Provider')}</h1>
          <p>{t('选择服务商，配置连接与模型')}</p>
        </div>
      </header>
      <div className="settings-provider-toolbar">
        <div className="settings-search">
          <IconSearch size={18} aria-hidden="true" />
          <input
            type="search"
            value={query}
            placeholder={String(t('搜索服务商'))}
            aria-label={String(t('搜索服务商'))}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query) {
                event.preventDefault()
                setQuery('')
              }
            }}
          />
          {trimmedQuery && visible.length > 0 && (
            <span className="settings-search-count" aria-hidden="true">
              {visible.length}
            </span>
          )}
          {query && (
            <button type="button" aria-label={String(t('清除搜索'))} onClick={() => setQuery('')}>
              <IconX size={16} aria-hidden="true" />
            </button>
          )}
        </div>
        <Button variant="light" leftSection={<IconPlus size={18} />} onClick={onAddProvider}>
          {t('Add')}
        </Button>
      </div>
      {visible.length > 0 && (
        <nav className="settings-nav-list" aria-label={String(t('Model Provider'))}>
          {visible.map((provider) => {
            const activeInfo = activatedProviderMap.get(provider.id)
            const configured = Boolean(activeInfo)
            const modelCount = activeInfo?.models?.length ?? 0
            const isDefaultProvider = Boolean(defaultChatProvider && defaultChatProvider === provider.id)
            return (
              <Link
                key={provider.id}
                to="/settings/provider/$providerId"
                params={{ providerId: provider.id }}
                className="settings-nav-row"
                aria-current={provider.id === providerId ? 'page' : undefined}
              >
                <span className="settings-nav-icon">
                  <ProviderIconImage providerId={provider.id} size={22} />
                </span>
                <span className="settings-nav-copy">
                  <strong>{provider.name}</strong>
                  <small className="settings-provider-status" data-configured={configured || undefined}>
                    {configured && <span className="settings-provider-status-dot" aria-hidden="true" />}
                    {configured
                      ? modelCount > 0
                        ? `${t('已配置')} · ${modelCount}`
                        : t('已配置')
                      : t('未配置')}
                  </small>
                </span>
                {isDefaultProvider && (
                  <span className="settings-nav-summary" data-tone="accent">
                    <span className="settings-nav-summary-text">{t('默认')}</span>
                  </span>
                )}
                <IconChevronRight size={17} className="settings-nav-chevron" aria-hidden="true" />
              </Link>
            )
          })}
        </nav>
      )}
      {visible.length === 0 && (
        <div className="settings-empty" role="status">
          <IconSearch size={26} aria-hidden="true" />
          <strong>{t('没有找到相关设置')}</strong>
          {query && (
            <button type="button" className="settings-empty-clear" onClick={() => setQuery('')}>
              {t('Reset')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
