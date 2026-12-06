import { SystemProviders } from '@shared/defaults'
import { IconChevronRight, IconPuzzle, IconSearch, IconX } from '@tabler/icons-react'
import { Link, useRouterState } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import { useAndroidSettingsPanesContext } from '@/components/yachiyo/AndroidSettingsStackSurfaceContext'
import { useAndroidRetainedState } from '@/components/yachiyo/android-retained-state'
import { registerBuiltinFeatureUi } from '@/features/builtin-feature-ui'
import { registerBuiltinFeatures } from '@/features/builtin-features'
import { getEnabledFeatureIds, resolveRendererFeaturePlatform } from '@/features/feature-runtime'
import { getSettingsEntries } from '@/features/ui-registry'
import { normalizeAndroidShellPathname } from '@/mobile/android-app-shell'
import { getSharedUserContext } from '@/mobile/shared-user-context'
import { usePluginStore } from '@/plugins/plugin-manager'
import { useSettingsStore } from '@/stores/settingsStore'
import { useThemeStore } from '@/stores/themeStore'
import {
  CORE_SETTINGS,
  DEVELOPER_SETTINGS,
  filterSettings,
  HOTKEY_SETTINGS,
  resolveSettingsEntrySummary,
  SETTINGS_GROUPS,
  settingsGroup,
  type SettingsEntry,
} from './settings-catalog'
import './settings.css'

function hasConfiguredSharedMemory(): boolean {
  const context = getSharedUserContext()
  return Boolean(context.userProfile.trim() || context.memory.trim())
}

export function SettingsNavigation({
  compact = false,
  selectedRoute,
  widePane = false,
}: {
  compact?: boolean
  selectedRoute?: string
  widePane?: boolean
}) {
  const { t } = useTranslation()
  const [query, setQuery] = useAndroidRetainedState(`settings-search:${compact ? 'sidebar' : 'home'}`, '')
  const rawPathname = useRouterState({ select: (state) => state.location.pathname })
  const pathname = normalizeAndroidShellPathname(rawPathname)
  const normalizedSelectedRoute = selectedRoute ? normalizeAndroidShellPathname(selectedRoute) : undefined
  const inAndroidAppShell = useInAndroidAppShell()
  const panes = useAndroidSettingsPanesContext()
  const overrides = useSettingsStore((state) => state.featureOverrides)
  const providers = useSettingsStore((state) => state.providers)
  const customProviders = useSettingsStore((state) => state.customProviders)
  const defaultChatModel = useSettingsStore((state) => state.defaultChatModel)
  const mcp = useSettingsStore((state) => state.mcp)
  const skills = useSettingsStore((state) => state.skills)
  const webSearchProvider = useSettingsStore((state) => state.extension?.webSearch?.provider)
  const plugins = usePluginStore((state) => state.installed)
  const contributionPluginIds = usePluginStore((state) => state.contributionPluginIds)
  const activeThemeId = useThemeStore((state) => state.activeThemeId)
  const installedThemes = useThemeStore((state) => state.installed)
  const [hasUserMemory, setHasUserMemory] = useState<boolean>(() => (compact ? false : hasConfiguredSharedMemory()))
  const systemProviders = useMemo(() => (compact ? [] : SystemProviders()), [compact])

  useEffect(() => {
    if (compact) return
    const syncMemory = () => setHasUserMemory(hasConfiguredSharedMemory())
    syncMemory()
    if (typeof window !== 'undefined') {
      window.addEventListener('yachiyo-shared-user-context-changed', syncMemory)
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('yachiyo-shared-user-context-changed', syncMemory)
      }
    }
  }, [compact])

  const entries = useMemo(() => {
    registerBuiltinFeatures()
    registerBuiltinFeatureUi()
    const platform = inAndroidAppShell ? 'android' : resolveRendererFeaturePlatform()
    const enabledFeatureIds = getEnabledFeatureIds(platform, overrides)
    const contributed = (['model', 'capability', 'app'] as const).flatMap((group) =>
      getSettingsEntries(group, { platform, enabledFeatureIds }).map((entry) => ({ ...entry, group }))
    )
    const allowed = new Set(contributionPluginIds)
    const pluginEntries = (enabledFeatureIds.has('plugins') ? plugins : [])
      .filter((record) => allowed.has(record.manifest.id))
      .flatMap((record) => record.manifest.contributions.settingsEntries ?? [])
      .map((entry) => ({ ...entry, icon: IconPuzzle }))
    const all: SettingsEntry[] = [
      ...CORE_SETTINGS,
      ...contributed,
      ...pluginEntries,
      ...(platform === 'android' ? [] : [HOTKEY_SETTINGS]),
      ...(process.env.NODE_ENV === 'development' ? [DEVELOPER_SETTINGS] : []),
    ]
    return all.map((entry) => ({ ...entry, group: settingsGroup(entry) })).sort((a, b) => a.order - b.order)
  }, [inAndroidAppShell, overrides, plugins, contributionPluginIds])
  const visible = filterSettings(entries, query, (key) => String(t(key)))
  const summaryInput = useMemo(
    () => ({
      providers,
      customProviders,
      defaultChatModel,
      mcp,
      skills,
      webSearchProvider,
      activeThemeId,
      installedThemes,
      hasSharedUserMemory: hasUserMemory,
      installedPluginsCount: plugins.length,
      systemProviders,
    }),
    [
      providers,
      customProviders,
      defaultChatModel,
      mcp,
      skills,
      webSearchProvider,
      activeThemeId,
      installedThemes,
      hasUserMemory,
      plugins.length,
      systemProviders,
    ]
  )
  const trimmedQuery = query.trim()

  return (
    <div
      className={`settings-surface settings-navigation ${compact ? 'settings-navigation-compact' : 'settings-home'}`}
    >
      <header className="settings-page-heading">
        <div>
          <h1>{t('设置')}</h1>
          {!compact && <p>{t('让 Yachiyo 更适合你')}</p>}
        </div>
      </header>
      <div className="settings-search">
        <IconSearch size={19} aria-hidden="true" />
        <input
          type="search"
          aria-label={String(t('搜索设置'))}
          placeholder={String(t('搜索设置'))}
          value={query}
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
            <IconX size={17} />
          </button>
        )}
      </div>
      <nav aria-label={String(t('设置分类'))} className="settings-navigation-groups">
        {SETTINGS_GROUPS.map((group) => {
          const items = visible.filter((entry) => entry.group === group.id)
          if (!items.length) return null
          return (
            <section
              key={group.id}
              className="settings-nav-group"
              aria-label={String(t(group.title))}
              data-group={group.id}
            >
              <h2>{t(group.title)}</h2>
              <div className="settings-nav-list">
                {items.map((item) => {
                  const Icon = item.icon
                  const effectivePath = normalizedSelectedRoute || pathname
                  const active =
                    effectivePath === item.route ||
                    (item.route === '/settings/provider' &&
                      pathname.startsWith('/settings/provider/') &&
                      pathname !== '/settings/provider/yachiyo') ||
                    (item.route.startsWith('/plugin/') && pathname.startsWith(`${item.route}/`))
                  // In wide split-pane mode, /settings already displays ThemeCenter as the default pane.
                  // Routing the catalog's Themes item to /settings keeps the split-pane unified without
                  // spawning a redundant /settings/themes -> /settings back hop.
                  const targetRoute = widePane && item.route === '/settings/themes' ? '/settings' : item.route
                  const summary = compact
                    ? null
                    : resolveSettingsEntrySummary(item.route, summaryInput, (key) => String(t(key)))
                  return (
                    <Link
                      key={item.route}
                      to={targetRoute as '/settings'}
                      replace={widePane || undefined}
                      className="settings-nav-row"
                      aria-current={active ? 'page' : undefined}
                      onClick={(event) => {
                        if (widePane) {
                          if (pathname === targetRoute) {
                            event.preventDefault()
                            return
                          }
                          panes?.markCatalogSwitch()
                        }
                      }}
                    >
                      <span className="settings-nav-icon" aria-hidden="true">
                        <Icon size={compact ? 18 : 20} stroke={1.75} />
                      </span>
                      <span className="settings-nav-copy">
                        <strong>{t(item.label)}</strong>
                        {!compact && <small>{t(item.detail)}</small>}
                      </span>
                      {summary && (
                        <span
                          className="settings-nav-summary"
                          data-tone={summary.tone || 'default'}
                          title={summary.text}
                        >
                          {summary.tone === 'positive' && (
                            <span className="settings-nav-summary-dot" aria-hidden="true" />
                          )}
                          <span className="settings-nav-summary-text">{summary.text}</span>
                        </span>
                      )}
                      {!compact && <IconChevronRight size={17} className="settings-nav-chevron" aria-hidden="true" />}
                    </Link>
                  )
                })}
              </div>
            </section>
          )
        })}
      </nav>
      {visible.length === 0 && (
        <div className="settings-empty" role="status">
          <IconSearch size={28} aria-hidden="true" />
          <strong>{t('没有找到相关设置')}</strong>
          <p>{t('试试模型、主题、语音或备份')}</p>
          {query && (
            <button type="button" className="settings-empty-clear" onClick={() => setQuery('')}>
              {t('Reset')}
            </button>
          )}
        </div>
      )}
      {!compact && <p className="settings-home-footer">Yachiyo Claw</p>}
    </div>
  )
}
