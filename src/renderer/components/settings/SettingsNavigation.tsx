import { SystemProviders } from '@shared/defaults'
import {
  IconAlertTriangle,
  IconChevronRight,
  IconDownload,
  IconPuzzle,
  IconRefresh,
  IconSearch,
  IconShieldCheck,
  IconX,
} from '@tabler/icons-react'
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
import { triggerHaptic } from '@/mobile/haptics'
import { getSharedUserContext } from '@/mobile/shared-user-context'
import platform from '@/platform'
import { usePluginStore } from '@/plugins/plugin-store'
import { useSettingsStore } from '@/stores/settingsStore'
import { useThemeStore } from '@/stores/themeStore'
import { reopenUpdateDialog, useUpdateStore } from '@/stores/updateStore'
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
  const updateStatus = useUpdateStore((state) => state.status)
  const updateVersion = useUpdateStore((state) => state.version)
  const updateProgress = useUpdateStore((state) => state.progress)
  const updatePaused = useUpdateStore((state) => state.paused)
  const updateError = useUpdateStore((state) => state.error)
  const [appVersion, setAppVersion] = useState('')
  const [hasUserMemory, setHasUserMemory] = useState<boolean>(() => (compact ? false : hasConfiguredSharedMemory()))
  const systemProviders = useMemo(() => (compact ? [] : SystemProviders()), [compact])

  useEffect(() => {
    if (compact) return
    let active = true
    void platform
      .getVersion?.()
      .then((value) => {
        if (active && value) setAppVersion(value)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [compact])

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
      updateStatus,
      updateVersion,
      updateProgress,
      appVersion,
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
      updateStatus,
      updateVersion,
      updateProgress,
      appVersion,
      systemProviders,
    ]
  )
  const trimmedQuery = query.trim()
  const showUpdateBanner =
    !compact &&
    !trimmedQuery &&
    (updateStatus === 'available' ||
      updateStatus === 'downloading' ||
      updateStatus === 'downloaded' ||
      updateStatus === 'permission-required' ||
      (updateStatus === 'error' && Boolean(updateError)))
  const bannerTone =
    updateStatus === 'downloaded' || updateStatus === 'permission-required'
      ? 'positive'
      : updateStatus === 'error'
        ? 'warning'
        : 'accent'
  const bannerTitle =
    updateStatus === 'error'
      ? t('软件更新遇到问题')
      : updateStatus === 'downloaded'
        ? updateVersion
          ? t('更新已就绪 · v{{version}}', { version: updateVersion })
          : t('更新安装包已就绪')
        : updateStatus === 'permission-required'
          ? t('软件更新待授权安装')
          : updateStatus === 'downloading'
            ? updateVersion
              ? t('正在下载 v{{version}}', { version: updateVersion })
              : t('正在下载软件更新')
            : updateVersion
              ? t('软件更新 · v{{version}}', { version: updateVersion })
              : t('发现新版本')
  const bannerDesc =
    updateStatus === 'error'
      ? updateError || t('点击切换下载线路或重试更新')
      : updateStatus === 'downloaded'
        ? t('安装包已通过安全校验，点击立即安装')
        : updateStatus === 'permission-required'
          ? t('允许安装未知应用权限后即可继续升级')
          : updateStatus === 'downloading'
            ? t('正在后台高速下载，点击查看进度与线路')
            : updatePaused
              ? t('下载已暂停，点击继续下载新版本')
              : t('点击查看更新日志、切换通道或立即下载')
  const bannerBadge =
    updateStatus === 'error'
      ? t('重试')
      : updateStatus === 'downloaded'
        ? t('立即安装')
        : updateStatus === 'permission-required'
          ? t('前往授权')
          : updateStatus === 'downloading'
            ? `${Math.max(0, Math.min(100, Math.round(updateProgress)))}%`
            : updatePaused
              ? t('继续下载')
              : t('查看更新')
  const BannerIcon =
    updateStatus === 'error'
      ? IconAlertTriangle
      : updateStatus === 'downloaded' || updateStatus === 'permission-required'
        ? IconShieldCheck
        : updateStatus === 'downloading'
          ? IconDownload
          : IconRefresh
  const showBannerProgress =
    updateStatus === 'downloading' || (updateStatus === 'available' && updatePaused && updateProgress > 0)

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
      {showUpdateBanner && (
        <button
          type="button"
          className="settings-update-banner"
          data-status={updateStatus}
          data-tone={bannerTone}
          data-testid="settings-update-banner"
          onClick={() => {
            triggerHaptic('selection')
            reopenUpdateDialog()
          }}
        >
          <span className="settings-update-banner-icon" aria-hidden="true">
            <BannerIcon size={20} stroke={1.85} />
          </span>
          <span className="settings-update-banner-copy">
            <strong className="settings-update-banner-title">{bannerTitle}</strong>
            <span className="settings-update-banner-desc">{bannerDesc}</span>
          </span>
          <span className="settings-update-banner-trailing">
            <span className="settings-update-banner-badge">{bannerBadge}</span>
            <IconChevronRight size={17} aria-hidden="true" />
          </span>
          {showBannerProgress && (
            <span className="settings-update-banner-progress" aria-hidden="true">
              <span
                className="settings-update-banner-progress-bar"
                style={{ width: `${Math.max(4, Math.min(100, Math.round(updateProgress)))}%` }}
              />
            </span>
          )}
        </button>
      )}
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
