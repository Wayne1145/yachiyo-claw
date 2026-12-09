import { App } from '@capacitor/app'
import { ActionIcon, Menu } from '@mantine/core'
import { ModelProviderEnum } from '@shared/types'
import type { LiquidGlassQuality } from '@shared/types/settings'
import {
  IconBolt,
  IconCalendarEvent,
  IconChevronLeft,
  IconChevronUp,
  IconCode,
  IconDots,
  IconDownload,
  IconHistory,
  IconMessagePlus,
  IconPalette,
  IconPlugConnected,
  IconPuzzle,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconSparkles,
  IconTerminal2,
  IconVolume,
} from '@tabler/icons-react'
import { useLocation } from '@tanstack/react-router'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { registerBuiltinFeatureOverlays } from '@/features/builtin-overlays'
import { getEnabledFeatureIds } from '@/features/feature-runtime'
import { getOverlays } from '@/features/ui-registry'
import { copyAgentSessionConfig, saveAgentSessionConfig } from '@/mobile/agent-session-config'
import {
  type AndroidShellTab,
  createYachiyoApiSettingsPatch,
  getAndroidShellTabs,
  hasConfiguredModelProvider,
  isAllowedAndroidShellPath,
  normalizeAndroidShellPathname,
  resolveAndroidShellBackAction,
  resolveAndroidShellParentPath,
  resolveAndroidShellTab,
  resolveAndroidShellWorkspaceView,
} from '@/mobile/android-app-shell'
import { ensureAgentTaskForChat, ensureChatSessionForTask } from '@/mobile/conversation-bridge'
import { triggerHaptic } from '@/mobile/haptics'
import { removeBuiltInDemoSessions } from '@/mobile/demo-session-cleanup'
import { syncInstalledLocalModelsIntoSettings } from '@/mobile/local-model-provider-sync'
import { refreshYachiyoModels } from '@/mobile/yachiyo-model-refresh'
import platform from '@/platform'
import {
  type AndroidInteractionState,
  getAndroidInteractionState,
  onAndroidInteractionStateChanged,
  syncAndroidSystemBars,
} from '@/platform/native/yachiyo_appearance'
import { yachiyoDownloadsNative } from '@/platform/native/yachiyo_downloads'
import {
  clearNativeLiquidGlassRegions,
  configureNativeLiquidGlassOverlay,
  getNativeLiquidGlassCapabilities,
  type NativeLiquidGlassCapabilities,
  onNativeLiquidGlassStateChanged,
} from '@/platform/native/yachiyo_liquid_glass'
import {
  addLiveIslandTapListener,
  consumePendingLiveIslandTapTarget,
  type LiveIslandTapTarget,
} from '@/platform/native/yachiyo_live_island'
import type { InstalledPluginRecord } from '@/plugins/installer'
import { router } from '@/router'
import { createSession, pruneAbandonedEmptySessions, useSession } from '@/stores/chatStore'
import { lastUsedModelStore } from '@/stores/lastUsedModelStore'
import { createEmpty, switchCurrentSession } from '@/stores/session/crud'
import { initEmptyChatSession } from '@/stores/sessionHelpers'
import { persistSettingsPatch, useSettingsStore } from '@/stores/settingsStore'
import { getTaskSession, listAllTaskSessions, taskSessionStore, useTaskSessionRecord } from '@/stores/taskSessionStore'
import { initThemeApplication, resolveSystemBarNavigationColor, useThemeStore } from '@/stores/themeStore'
import { add as addToast } from '@/stores/toastActions'
import { uiStore, useUIStore } from '@/stores/uiStore'
import { checkForUpdates, reopenUpdateDialog, useUpdateStore } from '@/stores/updateStore'
import {
  getCachedNativeLiquidGlassCapabilities,
  getLiquidGlassQualitySnapshot,
  observeLiquidGlassQuality,
  readLiquidGlassQualityPreference,
  setNativeLiquidGlassCapabilities,
  subscribeLiquidGlassQuality,
} from '@/themes/liquid-glass-quality'
import { MOON_PAPER_THEME_ID } from '@/themes/moon-paper'
import { startPendingThemeImportRecovery } from '@/themes/remote-theme'
import { AdaptiveActionCluster, type AdaptiveActionDescriptor } from './AdaptiveActionCluster'
import { AgentSessionControls, describeAgentMode } from './AgentSessionControls'
import { AndroidAppShellContext } from './AndroidAppShellContext'
import {
  AndroidCodingHeaderProvider,
  useAndroidCodingHeaderCurrentSlot,
  useAndroidCodingHeaderStore,
} from './AndroidCodingHeaderContext'
import type { DockQuickMenuVisibilityState } from './AndroidBottomNavigation'
import type { DockQuickAction } from './AndroidDockQuickMenu'
import { AndroidFlowGlassEnvironment, FlowGlassFilterDefinitions } from './AndroidFlowGlassEnvironment'
import { AndroidMainTabPager, type AndroidTabTransitionSnapshot } from './AndroidMainTabPager'
import { AndroidPagerHeaderActions, AndroidPagerHeaderTitle } from './AndroidPagerHeaderTransition'
import { AndroidSettingsHome, AndroidSettingsPanes } from './AndroidSettingsHome'
import {
  AndroidSettingsChromeTransition,
  type AndroidSettingsStackHandle,
  AndroidSettingsStackSurface,
} from './AndroidSettingsStackSurface'
import { AndroidSharedChromeHostProvider, AndroidStandardChromeLayer } from './AndroidSharedChrome'
import { AndroidTabPagePreview } from './AndroidTabPagePreview'
import { confirmAndroidDirtyGuards, hasActiveAndroidDirtyGuard } from './android-dirty-guard'
import { useAndroidShellLayout } from './android-landscape-layout'
import {
  AndroidPagerGestureLockProvider,
  hasOpenAndroidPagerBlockingLayer,
  useAndroidPagerGesturesLocked,
} from './android-pager-gesture-lock'
import {
  AndroidRetainedTabSurface,
  clearAndroidRetainedState,
  getAndroidRetainedState,
  setAndroidRetainedState,
} from './android-retained-state'
import type { AndroidTabPageActivity } from './android-tab-page-activity'
import {
  createNativeLiquidGlassRegionTracker,
  type NativeLiquidGlassAppearance,
  type NativeLiquidGlassRegionTracker,
  shouldTrackNativeLiquidGlassRegions,
} from './liquid-glass-regions'
import { resolveMobileTransition, SPRING_SHEET } from './mobile-motion'
import { YachiyoApiOnboarding } from './YachiyoApiOnboarding'
import { YachiyoChatLanding } from './YachiyoChatLanding'
import { YachiyoMark } from './YachiyoMark'
import './android-app-shell.css'
import './local-model-center.css'
import '@/components/settings/settings.css'
import './flow-glass.css'
import './landscape-workspace.css'

// Keep heavy secondary routes & drawers out of the cold-start bundle (loaded on first demand).
const PluginPageHost = lazy(() => import('@/plugins/PluginPageHost').then((m) => ({ default: m.PluginPageHost })))
const AndroidConversationHistory = lazy(() =>
  import('./AndroidConversationHistory').then((m) => ({ default: m.AndroidConversationHistory }))
)
const AndroidInteractive = lazy(() => import('./AndroidInteractive').then((m) => ({ default: m.AndroidInteractive })))
const AndroidTasksWorkspace = lazy(() =>
  import('./AndroidWorkspaceHome').then((m) => ({ default: m.AndroidTasksWorkspace }))
)
const AndroidAboutWorkspace = lazy(() =>
  import('./AndroidWorkspaceHome').then((m) => ({ default: m.AndroidAboutWorkspace }))
)

const LAZY_TAB_FALLBACK = <div className="yachiyo-lazy-fallback" aria-busy="true" />
const DOCK_MENU_TRANSITION_FALLBACK_MS = 360

const prewarmedChunkKeys = new Set<string>()

function runOncePrewarm(key: string, task: () => Promise<unknown>): void {
  if (prewarmedChunkKeys.has(key)) return
  prewarmedChunkKeys.add(key)
  void task().catch(() => {
    prewarmedChunkKeys.delete(key)
  })
}

function preloadShellTabResources(tab: AndroidShellTab): void {
  if (tab === 'interactive') {
    runOncePrewarm('chunk:interactive', () => import('./AndroidInteractive'))
    runOncePrewarm('route:/interactive', () =>
      router.preloadRoute({ to: '/interactive', search: { sessionId: undefined } })
    )
    return
  }
  if (tab === 'develop') {
    runOncePrewarm('chunk:coding-home', () => import('./coding/CodingHome'))
    runOncePrewarm('route:/develop', () => router.preloadRoute({ to: '/develop' }))
    return
  }
  if (tab === 'tasks') {
    runOncePrewarm('chunk:workspace-home', () => import('./AndroidWorkspaceHome'))
    runOncePrewarm('route:/tasks', () => router.preloadRoute({ to: '/tasks' }))
    return
  }
  if (tab === 'settings') {
    runOncePrewarm('chunk:theme-center', () => import('./ThemeCenter'))
    runOncePrewarm('chunk:workspace-home', () => import('./AndroidWorkspaceHome'))
    runOncePrewarm('route:/settings/themes', () => router.preloadRoute({ to: '/settings/themes' }))
    return
  }
  if (tab === 'chat') {
    runOncePrewarm('chunk:history', () => import('./AndroidConversationHistory'))
  }
}

function recordPendingDockQuickAction(eventName: string, action: string): void {
  try {
    sessionStorage.setItem(`yachiyo:pending-quick-action:${eventName}`, JSON.stringify({ action, ts: Date.now() }))
  } catch {
    // Ignore storage errors in restricted WebView environments.
  }
}

function fireDockQuickAction(eventName: string, action: string): void {
  window.dispatchEvent(new CustomEvent(eventName, { detail: { action } }))
}

const SETTINGS_HEADER_TITLES: Readonly<Record<string, string>> = {
  provider: 'Model Provider',
  'default-models': 'Default Models',
  'platform-accounts': '平台账号',
  'developer-environment': '开发环境',
  realtime: '实时语音 / 视频通话',
  usage: '用量统计',
  downloads: '下载管理',
  themes: '主题外观',
  features: '功能模块',
  chat: 'Chat Settings',
  general: 'General Settings',
  'document-parser': 'Document Parser',
  hotkeys: 'Keyboard Shortcuts',
  plugins: '插件',
  'local-models': '本地模型',
  mcp: 'MCP',
  'knowledge-base': '知识库',
  skills: 'Skills',
  speech: '语音',
  'web-search': 'Web Search',
  'user-memory': '用户与记忆',
  characters: '角色设定',
  'plugin-runtime-test': '插件运行时测试',
}

function resolveSettingsHeaderTitle(pathname: string, translate: (key: string) => string): string {
  const normalized = normalizeAndroidShellPathname(pathname)
  if (normalized === '/settings') return 'Yachiyo Claw'
  if (normalized === '/about') return translate('About')
  const section = normalized.split('/').filter(Boolean)[1]
  return translate((section && SETTINGS_HEADER_TITLES[section]) || 'Settings')
}

function dismissVisibleOverlayWithEscape(): boolean {
  if (typeof document === 'undefined' || !hasOpenAndroidPagerBlockingLayer()) return false
  const target = document.activeElement instanceof HTMLElement ? document.activeElement : document.body
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    code: 'Escape',
    keyCode: 27,
    bubbles: true,
    cancelable: true,
  })
  target.dispatchEvent(event)
  return true
}

async function navigateToLiveIslandTarget(target: LiveIslandTapTarget): Promise<void> {
  const scene = target.scene.trim().toLowerCase()
  const sessionId = target.sessionId.trim()

  if (scene === 'download') {
    await router.navigate({ to: '/settings/downloads' })
    return
  }
  if (scene === 'local_model') {
    await router.navigate({ to: '/settings/local-models' })
    return
  }
  if (scene === 'realtime') {
    await router.navigate({
      to: '/interactive',
      search: { sessionId: sessionId || undefined },
    })
    return
  }
  if (scene === 'build') {
    if (sessionId) {
      await router.navigate({ to: '/develop/$projectId', params: { projectId: sessionId } })
    } else {
      await router.navigate({ to: '/develop' })
    }
    return
  }
  if (scene === 'agent') {
    if (sessionId) {
      await router.navigate({ to: '/task/$taskId', params: { taskId: sessionId } })
    } else {
      await router.navigate({ to: '/tasks' })
    }
    return
  }
  if (scene === 'test') {
    await router.navigate({ to: '/settings/general' })
    return
  }
  if (sessionId) {
    switchCurrentSession(sessionId)
    await router.navigate({ to: '/session/$sessionId', params: { sessionId } })
    return
  }
  await router.navigate({ to: '/' })
}

function AndroidDevelopHeaderInjector({
  activeTab,
  normalizedPathname,
  standardHeaderTransition,
  fallback,
}: {
  activeTab: AndroidShellTab
  normalizedPathname: string
  standardHeaderTransition?: AndroidTabTransitionSnapshot
  fallback: ReactNode
}) {
  const { t } = useTranslation()
  const store = useAndroidCodingHeaderStore()
  const codingSlot = useAndroidCodingHeaderCurrentSlot()
  const isDevelop = activeTab === 'develop'

  const setPortalHost = useCallback(
    (node: HTMLDivElement | null) => {
      store?.setHostElement(node)
    },
    [store]
  )

  const handleBack = useCallback(() => {
    void (async () => {
      if (hasActiveAndroidDirtyGuard('back')) {
        const allowed = await confirmAndroidDirtyGuards({
          reason: 'back',
          fromPathname: normalizedPathname,
        })
        if (!allowed) return
      }
      if (codingSlot?.onBack) {
        codingSlot.onBack()
      } else {
        await router.navigate({ to: '/develop', search: {}, replace: true })
      }
    })()
  }, [codingSlot, normalizedPathname])

  const useInjectedSlot = isDevelop && Boolean(codingSlot) && !standardHeaderTransition

  return (
    <>
      {useInjectedSlot && codingSlot ? (
        codingSlot.customContent ? (
          <div className="yachiyo-coding-header-row" data-coding-header-mode={codingSlot.mode}>
            {codingSlot.customContent}
          </div>
        ) : (
          <div className="yachiyo-coding-header-row" data-coding-header-mode={codingSlot.mode}>
            {codingSlot.leading ??
              (codingSlot.mode === 'project' || codingSlot.onBack ? (
                <ActionIcon
                  className="yachiyo-coding-header-back"
                  variant="subtle"
                  color="gray"
                  size={44}
                  aria-label={codingSlot.backAriaLabel || String(t('返回'))}
                  onClick={handleBack}
                >
                  <IconChevronLeft size={22} />
                </ActionIcon>
              ) : (
                <YachiyoMark size={36} />
              ))}
            <div className="yachiyo-mobile-title yachiyo-coding-header-title">
              <strong>{codingSlot.title}</strong>
              {(codingSlot.subtitle || codingSlot.statusTone) && (
                <span className="yachiyo-mobile-title-meta yachiyo-coding-header-subtitle">
                  {codingSlot.statusTone && (
                    <i
                      className="yachiyo-connection-indicator yachiyo-coding-header-status"
                      data-status-tone={codingSlot.statusTone}
                      data-connected={codingSlot.statusTone === 'ready' || codingSlot.statusTone === 'running' ? 'true' : 'false'}
                      aria-hidden="true"
                    />
                  )}
                  {codingSlot.subtitle}
                </span>
              )}
            </div>
            {codingSlot.actions && <div className="yachiyo-coding-header-actions">{codingSlot.actions}</div>}
          </div>
        )
      ) : (
        fallback
      )}
      {isDevelop && <div ref={setPortalHost} className="yachiyo-coding-header-portal-host" />}
    </>
  )
}

export function AndroidNativeLiquidGlassRegionSync({
  shellElement,
  activeAppearance,
  quality,
  capabilities,
  suspended,
  transitioning,
  syncKey,
  dockMenuOpen = false,
}: {
  shellElement: HTMLElement | null
  activeAppearance: NativeLiquidGlassAppearance
  quality: LiquidGlassQuality
  capabilities: NativeLiquidGlassCapabilities | undefined
  suspended: boolean
  transitioning: boolean
  syncKey: string
  dockMenuOpen?: boolean
}) {
  const gesturesLocked = useAndroidPagerGesturesLocked()
  const trackerRef = useRef<NativeLiquidGlassRegionTracker | null>(null)
  // Keep native AGSL active when only the floating Dock Quick Menu (role="menu" popover) is open
  // so it snaps to the POPOVER preset without suspending or flashing the Dock.
  const effectiveSuspended = suspended || (gesturesLocked && !dockMenuOpen)
  const effectiveSuspendedRef = useRef(effectiveSuspended)
  const transitioningRef = useRef(transitioning)
  const prevTransitioningRef = useRef(transitioning)
  effectiveSuspendedRef.current = effectiveSuspended
  transitioningRef.current = transitioning

  const shouldTrack = shouldTrackNativeLiquidGlassRegions({
    activeAppearance,
    quality,
    capabilities,
  })

  useEffect(() => {
    if (!shouldTrack || !shellElement) return
    const tracker = createNativeLiquidGlassRegionTracker({
      root: shellElement,
      suspended: effectiveSuspendedRef.current,
      transitioning: transitioningRef.current,
    })
    trackerRef.current = tracker
    return () => {
      if (trackerRef.current === tracker) trackerRef.current = null
      tracker.stop()
    }
  }, [shouldTrack, shellElement])

  useEffect(() => {
    trackerRef.current?.setSuspended(effectiveSuspended)
  }, [effectiveSuspended])

  useEffect(() => {
    const wasTransitioning = prevTransitioningRef.current
    prevTransitioningRef.current = transitioning
    trackerRef.current?.setTransitioning(transitioning)
    if (wasTransitioning && !transitioning && dockMenuOpen) {
      trackerRef.current?.flushNow()
    }
  }, [dockMenuOpen, transitioning])

  useEffect(() => {
    if (!syncKey) return
    trackerRef.current?.scheduleSync()
  }, [syncKey])

  return null
}

export function AndroidAppShell({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const layout = useAndroidShellLayout()
  const location = useLocation()
  const lastConversationPathname = useRef(
    location.pathname === '/' || location.pathname.startsWith('/session/') || location.pathname.startsWith('/task/')
      ? location.pathname
      : '/'
  )
  const lastTabLocation = useRef(new Map<AndroidShellTab, { pathname: string; search: Record<string, unknown> }>())
  const conversationSettingsReturnRef = useRef<{ pathname: string; search: Record<string, unknown> }>()
  const tabNavigationTransactionRef = useRef(0)
  const agentToggleInFlightRef = useRef(false)
  const settingsStackRef = useRef<AndroidSettingsStackHandle>(null)
  const [historyOpened, setHistoryOpened] = useState(false)
  const [conversationHeaderCollapsed, setConversationHeaderCollapsed] = useState(true)
  const reduceMotion = Boolean(useReducedMotion())
  const [pagerTransition, setPagerTransition] = useState<AndroidTabTransitionSnapshot>()
  const [dockMenuState, setDockMenuState] = useState<DockQuickMenuVisibilityState>({
    open: false,
    transitioning: false,
  })
  const [shellElement, setShellElement] = useState<HTMLDivElement | null>(null)
  const [sharedChromeHost, setSharedChromeHost] = useState<HTMLElement | null>(null)
  const [interactionState, setInteractionState] = useState<AndroidInteractionState>({
    navigationMode: 'unknown',
    systemGestureInsetsCssPx: { left: 0, right: 0 },
    touchExplorationEnabled: false,
  })
  const customProviders = useSettingsStore((state) => state.customProviders)
  const defaultChatModel = useSettingsStore((state) => state.defaultChatModel)
  const licenseKey = useSettingsStore((state) => state.licenseKey)
  const providers = useSettingsStore((state) => state.providers)
  const featureOverrides = useSettingsStore((state) => state.featureOverrides)
  const setOpenSearchDialog = useUIStore((state) => state.setOpenSearchDialog)
  const openSearchDialog = useUIStore((state) => state.openSearchDialog)
  const openAboutDialog = useUIStore((state) => state.openAboutDialog)
  const hasPictureShow = useUIStore((state) => Boolean(state.pictureShow))
  const realTheme = useUIStore((state) => state.realTheme)
  const activeThemeId = useThemeStore((state) => state.activeThemeId)
  const previewingTheme = useThemeStore((state) => state.previewingTheme)
  const activeAppearance = activeThemeId === MOON_PAPER_THEME_ID && !previewingTheme ? 'moon-paper' : 'flow-glass'
  const [pluginState, setPluginState] = useState<{
    installed: readonly InstalledPluginRecord[]
    contributionPluginIds: readonly string[]
  }>({ installed: [], contributionPluginIds: [] })
  const installedPlugins = pluginState.installed
  const contributionPluginIds = pluginState.contributionPluginIds
  const settings = useMemo(
    () => ({ customProviders, defaultChatModel, licenseKey, providers }),
    [customProviders, defaultChatModel, licenseKey, providers]
  )
  const hasProvider = useMemo(() => hasConfiguredModelProvider(settings), [settings])
  const yachiyoApiKey = providers?.[ModelProviderEnum.Yachiyo]?.apiKey?.trim()

  useEffect(() => {
    if (!yachiyoApiKey) return
    let cancelled = false
    // Discovery is independent of credential persistence and never sends a test chat request.
    void refreshYachiyoModels(yachiyoApiKey, () => cancelled).catch(() => {
      if (!cancelled) addToast(t('模型列表暂未获取，可在 Yachiyo API 设置中刷新；API Key 已保存。'))
    })
    return () => {
      cancelled = true
    }
  }, [yachiyoApiKey, t])

  const enabledFeatureIds = useMemo(() => getEnabledFeatureIds('android', featureOverrides), [featureOverrides])
  const shellTabs = useMemo(() => {
    const core = getAndroidShellTabs(featureOverrides)
    const allowedContributions = new Set(contributionPluginIds)
    const pluginTabs = (enabledFeatureIds.has('plugins') ? installedPlugins : [])
      .filter((record) => allowedContributions.has(record.manifest.id) && record.manifest.contributions.tab)
      .map((record) => ({
        id: `plugin-${record.manifest.id}`,
        label: record.manifest.contributions.tab?.label ?? record.manifest.displayName,
        icon: IconPuzzle,
        order: record.manifest.contributions.tab?.order ?? 900,
        route: record.manifest.contributions.tab?.route ?? `/plugin/${record.manifest.id}`,
      }))
      .sort((a, b) => a.order - b.order)
    // Android's stable bottom bar supports five destinations; remaining plugin pages stay available
    // from their settings contributions and the plugin center.
    const availablePluginSlots = Math.max(0, 5 - core.length)
    return [...core, ...pluginTabs.slice(0, availablePluginSlots)].sort((a, b) => a.order - b.order)
  }, [contributionPluginIds, enabledFeatureIds, featureOverrides, installedPlugins])

  const shellOverlays = useMemo(() => {
    registerBuiltinFeatureOverlays()
    return getOverlays({ platform: 'android', enabledFeatureIds })
  }, [enabledFeatureIds])

  const activePlugin = installedPlugins.find(
    (record) =>
      location.pathname === `/plugin/${record.manifest.id}` ||
      location.pathname.startsWith(`/plugin/${record.manifest.id}/`)
  )
  const activePluginTabId = activePlugin ? `plugin-${activePlugin.manifest.id}` : undefined
  const activePluginHasShellTab = Boolean(activePluginTabId && shellTabs.some((tab) => tab.id === activePluginTabId))
  const activeTab = activePlugin
    ? activePluginHasShellTab && activePluginTabId
      ? activePluginTabId
      : 'settings'
    : resolveAndroidShellTab(location.pathname)
  const activeTabLabel = t(
    shellTabs.find((tab) => tab.id === activeTab)?.label ?? activePlugin?.manifest.displayName ?? '聊天'
  )
  const pagerTarget = pagerTransition ? shellTabs.find((tab) => tab.id === pagerTransition.targetId) : undefined
  const pagerTargetLabel = String(t(pagerTarget?.label ?? activeTabLabel))
  const pagerTargetPath = pagerTarget
    ? (lastTabLocation.current.get(pagerTarget.id)?.pathname ?? pagerTarget.route)
    : undefined
  const normalizedPathname = normalizeAndroidShellPathname(location.pathname)
  const workspaceView = resolveAndroidShellWorkspaceView(normalizedPathname)
  const isAllowedPath = isAllowedAndroidShellPath(normalizedPathname)
  const isAgentTaskPath = normalizedPathname === '/task' || normalizedPathname.startsWith('/task/')
  const isSettingsDetail = activeTab === 'settings' && normalizedPathname !== '/settings'
  const isInteractive = activeTab === 'interactive'
  const dockHistory = layout === 'wide' && (isInteractive || (activeTab === 'chat' && (hasProvider || isAgentTaskPath)))
  const [historyDock, setHistoryDock] = useState<HTMLElement | null>(null)
  const showChatHistory = activeTab === 'chat' && (historyOpened || (dockHistory && Boolean(historyDock)))

  useEffect(() => {
    if (dockHistory) setHistoryOpened(false)
  }, [dockHistory])

  const settingsHeaderTitle =
    activePlugin && !activePluginHasShellTab
      ? activePlugin.manifest.displayName
      : resolveSettingsHeaderTitle(location.pathname, (key) => String(t(key)))

  const returnToConversationSettingsSource = useCallback(async () => {
    const source = conversationSettingsReturnRef.current
    if (!source) return false
    conversationSettingsReturnRef.current = undefined
    lastTabLocation.current.set('settings', { pathname: '/settings', search: {} })
    await router.navigate({ to: source.pathname as '/', search: source.search, replace: true })
    return true
  }, [])

  useLayoutEffect(() => {
    // Apply persisted theme tokens before the shell is painted to avoid a default-color flash.
    initThemeApplication()
  }, [])

  const [glassQuality, setGlassQuality] = useState(() => getLiquidGlassQualitySnapshot())
  const [nativeGlassCapabilities, setNativeGlassCapabilitiesState] = useState<
    NativeLiquidGlassCapabilities | undefined
  >(() => getCachedNativeLiquidGlassCapabilities())

  useEffect(() => {
    const stopObserving = observeLiquidGlassQuality(readLiquidGlassQualityPreference())
    setGlassQuality(getLiquidGlassQualitySnapshot())
    const unsubscribe = subscribeLiquidGlassQuality(setGlassQuality)
    let disposed = false
    let stateListenerHandle: { remove: () => Promise<void> } | undefined

    void getNativeLiquidGlassCapabilities()
      .then((caps) => {
        if (disposed) return
        setNativeGlassCapabilitiesState(caps)
        setNativeLiquidGlassCapabilities(caps)
      })
      .catch(() => undefined)

    void onNativeLiquidGlassStateChanged((event) => {
      if (disposed) return
      if (event.capabilities) {
        setNativeGlassCapabilitiesState(event.capabilities)
        setNativeLiquidGlassCapabilities(event.capabilities)
      }
    })
      .then((handle) => {
        if (disposed) void handle.remove().catch(() => undefined)
        else stateListenerHandle = handle
      })
      .catch(() => undefined)

    return () => {
      disposed = true
      unsubscribe()
      stopObserving()
      if (stateListenerHandle) void stateListenerHandle.remove().catch(() => undefined)
      void clearNativeLiquidGlassRegions().catch(() => undefined)
    }
  }, [])

  useEffect(() => {
    const enabled = activeAppearance === 'flow-glass' && glassQuality.quality !== 'reduced'
    void configureNativeLiquidGlassOverlay({
      enabled,
      scheme: realTheme,
      quality: glassQuality.quality,
    }).catch(() => undefined)
    if (!enabled) {
      void clearNativeLiquidGlassRegions().catch(() => undefined)
    }
  }, [activeAppearance, realTheme, glassQuality.quality])

  useEffect(() => {
    const navigationBarColor = resolveSystemBarNavigationColor(activeAppearance, realTheme)
    void syncAndroidSystemBars({ scheme: realTheme, navigationBarColor })
      .then(setInteractionState)
      .catch(() => undefined)
  }, [activeAppearance, realTheme])

  useEffect(() => {
    let disposed = false
    let listenerHandle: Awaited<ReturnType<typeof onAndroidInteractionStateChanged>> | undefined
    void getAndroidInteractionState()
      .then((state) => {
        if (!disposed) setInteractionState(state)
      })
      .catch(() => undefined)
    void onAndroidInteractionStateChanged((state) => {
      if (!disposed) setInteractionState(state)
    }).then((handle) => {
      if (disposed) void handle.remove()
      else listenerHandle = handle
    })
    return () => {
      disposed = true
      if (listenerHandle) void listenerHandle.remove()
    }
  }, [])

  useEffect(() => {
    // Configure regional download defaults once. Failure is intentionally silent and retried at
    // the next launch; explicit settings saved by the user are never overwritten.
    void yachiyoDownloadsNative.initializeRegionalDefaults().catch(() => undefined)
  }, [])

  useEffect(() => {
    // Load plugin manager & recovery asynchronously post-paint to keep src/renderer/plugins out of cold start.
    let disposed = false
    let unsubscribeStore: (() => void) | undefined
    let stopRecovery: (() => void) | undefined

    void Promise.all([import('@/plugins/plugin-manager'), import('@/plugins/install-recovery')])
      .then(([{ initPluginTools, usePluginStore }, { startPendingPluginInstallRecovery }]) => {
        if (disposed) return
        initPluginTools()
        const sync = () => {
          const state = usePluginStore.getState()
          setPluginState({
            installed: state.installed,
            contributionPluginIds: state.contributionPluginIds,
          })
        }
        sync()
        unsubscribeStore = usePluginStore.subscribe(sync)
        void usePluginStore.getState().refresh()
        stopRecovery = startPendingPluginInstallRecovery(() => {
          void router.navigate({ to: '/settings/plugins' })
        })
      })
      .catch(() => undefined)

    return () => {
      disposed = true
      unsubscribeStore?.()
      stopRecovery?.()
    }
  }, [])

  useEffect(
    () =>
      startPendingThemeImportRecovery(() => {
        void router.navigate({ to: '/settings/themes' })
      }),
    []
  )

  useEffect(() => {
    void syncInstalledLocalModelsIntoSettings().catch(() => undefined)
  }, [])

  useEffect(() => {
    // New sessions are only drafts until the user sends content. Clear stale startup drafts once,
    // protecting any session a scheduled task is linked to (starred/branch sessions are kept by the store).
    void (async () => {
      try {
        const tasks = await listAllTaskSessions()
        const protectedIds = new Set(
          tasks.map((task) => task.linkedSessionId).filter((id): id is string => Boolean(id))
        )
        await pruneAbandonedEmptySessions(60_000, protectedIds)
      } catch {
        // Fall back to the default prune if the task index is unavailable.
        await pruneAbandonedEmptySessions().catch(() => undefined)
      }
    })()
  }, [])

  useEffect(() => {
    // A download notification tap sets a pending route natively; pick it up on launch and on resume.
    if (platform.type !== 'mobile') return
    let disposed = false
    const navigateDownloadRoute = (route: string | null | undefined) => {
      if (disposed) return
      if (route === 'downloads?openUpdate=true') {
        void router.navigate({ to: '/settings/downloads', search: { openUpdate: true } as never })
      } else if (route === 'downloads') {
        void router.navigate({ to: '/settings/downloads' })
      }
    }
    const consumePendingRoute = async () => {
      try {
        const { route } = await yachiyoDownloadsNative.consumePendingRoute()
        navigateDownloadRoute(route)
      } catch {
        // No native pending route (e.g. non-Android platform); nothing to do.
      }
    }
    void consumePendingRoute()
    const handles: Array<{ remove: () => Promise<void> }> = []
    const register = (promise: Promise<{ remove: () => Promise<void> }>) => {
      void promise
        .then((handle) => {
          if (disposed) void handle.remove().catch(() => undefined)
          else handles.push(handle)
        })
        .catch(() => undefined)
    }
    register(App.addListener('resume', () => void consumePendingRoute()))
    register(
      yachiyoDownloadsNative.addListener('route', ({ route }) => {
        if (!disposed && (route === 'downloads' || route === 'downloads?openUpdate=true')) {
          void yachiyoDownloadsNative.consumePendingRoute().catch(() => undefined)
          navigateDownloadRoute(route)
        }
      })
    )
    return () => {
      disposed = true
      for (const handle of handles) void handle.remove().catch(() => undefined)
    }
  }, [])

  useEffect(() => {
    // Tapping a Live Island / Hyper Island notification routes directly to its chat/task/download/build target.
    if (platform.type !== 'mobile') return
    let disposed = false
    const consumePendingIslandTap = async () => {
      const target = await consumePendingLiveIslandTapTarget()
      if (!disposed && target) {
        void navigateToLiveIslandTarget(target).catch(() => undefined)
      }
    }
    void consumePendingIslandTap()
    const handles: Array<{ remove: () => Promise<void> }> = []
    const register = (promise: Promise<{ remove: () => Promise<void> }>) => {
      void promise
        .then((handle) => {
          if (disposed) void handle.remove().catch(() => undefined)
          else handles.push(handle)
        })
        .catch(() => undefined)
    }
    register(App.addListener('resume', () => void consumePendingIslandTap()))
    register(
      addLiveIslandTapListener((target) => {
        if (disposed) return
        void consumePendingLiveIslandTapTarget().catch(() => undefined)
        void navigateToLiveIslandTarget(target).catch(() => undefined)
      })
    )
    return () => {
      disposed = true
      for (const handle of handles) void handle.remove().catch(() => undefined)
    }
  }, [])

  const navigateBackToConversation = useCallback(async () => {
    const savedTaskMatch = lastConversationPathname.current.match(/^\/task\/([^/]+)$/)
    if (savedTaskMatch?.[1]) {
      await router.navigate({
        to: '/task/$taskId',
        params: { taskId: savedTaskMatch[1] },
        replace: true,
      })
      return
    }
    const savedChatMatch = lastConversationPathname.current.match(/^\/session\/([^/]+)$/)
    if (savedChatMatch?.[1]) {
      await router.navigate({
        to: '/session/$sessionId',
        params: { sessionId: savedChatMatch[1] },
        replace: true,
      })
      return
    }
    await router.navigate({ to: '/', replace: true })
  }, [])

  useEffect(() => {
    if (normalizedPathname !== '/settings/chat') {
      conversationSettingsReturnRef.current = undefined
    }
  }, [normalizedPathname])

  useEffect(() => {
    if (normalizedPathname === '/' || normalizedPathname.startsWith('/session/')) {
      lastConversationPathname.current = normalizedPathname
    } else if (normalizedPathname.startsWith('/task/')) {
      lastConversationPathname.current = normalizedPathname
    }
  }, [normalizedPathname])

  useEffect(() => {
    if (!isAllowedAndroidShellPath(normalizedPathname)) return
    // Opening Chat Settings from a conversation header is temporary; do not pin it as the Settings tab landing page.
    if (activeTab === 'settings' && normalizedPathname === '/settings/chat' && conversationSettingsReturnRef.current) {
      return
    }
    lastTabLocation.current.set(activeTab, {
      pathname: normalizedPathname,
      search: location.search as Record<string, unknown>,
    })
  }, [activeTab, location.search, normalizedPathname])

  useEffect(() => {
    let disposed = false
    let removeListener: (() => Promise<void>) | undefined

    void App.addListener('backButton', async () => {
      const uiState = uiStore.getState()
      if (uiState.pictureShow) {
        uiState.setPictureShow(null)
        return
      }
      if (uiState.openSearchDialog) {
        uiState.setOpenSearchDialog(false)
        return
      }
      if (uiState.openAboutDialog) {
        uiState.setOpenAboutDialog(false)
        return
      }
      if (historyOpened) {
        setHistoryOpened(false)
        return
      }
      if (dismissVisibleOverlayWithEscape()) {
        return
      }

      if (hasActiveAndroidDirtyGuard('back')) {
        const allowed = await confirmAndroidDirtyGuards({
          reason: 'back',
          fromPathname: normalizedPathname,
        })
        if (!allowed) return
      }

      if (normalizedPathname === '/settings/chat' && (await returnToConversationSettingsSource())) return
      if (activeTab === 'settings' && (await settingsStackRef.current?.pop())) return
      if (layout === 'wide' && activeTab === 'settings' && normalizedPathname === '/settings/themes') {
        await navigateBackToConversation()
        return
      }
      if (normalizedPathname.startsWith('/develop/') && normalizedPathname !== '/develop') {
        await router.navigate({ to: '/develop', search: {}, replace: true })
        return
      }

      const parentPath = resolveAndroidShellParentPath(normalizedPathname)
      if (parentPath) {
        await router.navigate({ to: parentPath as '/', search: {}, replace: true })
        return
      }

      const action = resolveAndroidShellBackAction(normalizedPathname)
      if (action === 'settings') {
        await router.navigate({ to: '/settings', replace: true })
        return
      }
      if (action === 'chat') {
        await navigateBackToConversation()
        return
      }
      await App.minimizeApp()
    }).then((handle) => {
      if (disposed) void handle.remove()
      else removeListener = handle.remove
    })

    return () => {
      disposed = true
      if (removeListener) void removeListener()
    }
  }, [activeTab, historyOpened, layout, navigateBackToConversation, normalizedPathname, returnToConversationSettingsSource])

  useEffect(() => {
    // Staggered post-first-paint idle prewarming of secondary tab chunks & common settings routes
    // so switching between the first 3 tabs mounts instantaneously without touching cold-start sync JS.
    if (typeof window === 'undefined') return
    let cancelled = false
    const timers: Array<ReturnType<typeof setTimeout>> = []
    const idleHandles: number[] = []

    const scheduleIdle = (delayMs: number, fn: () => void) => {
      const timer = setTimeout(() => {
        if (cancelled) return
        const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number })
          .requestIdleCallback
        if (typeof ric === 'function') {
          const handle = ric(
            () => {
              if (!cancelled) fn()
            },
            { timeout: 1200 }
          )
          idleHandles.push(handle)
        } else {
          fn()
        }
      }, delayMs)
      timers.push(timer)
    }

    scheduleIdle(200, () => preloadShellTabResources('interactive'))
    scheduleIdle(320, () => preloadShellTabResources('develop'))
    scheduleIdle(440, () => preloadShellTabResources('tasks'))
    scheduleIdle(560, () => {
      preloadShellTabResources('chat')
      preloadShellTabResources('settings')
    })
    scheduleIdle(760, () => {
      runOncePrewarm('route:/settings/provider', () => router.preloadRoute({ to: '/settings/provider' }))
      runOncePrewarm('route:/settings/downloads', () => router.preloadRoute({ to: '/settings/downloads' }))
      runOncePrewarm('route:/settings/general', () => router.preloadRoute({ to: '/settings/general' }))
    })

    return () => {
      cancelled = true
      for (const timer of timers) clearTimeout(timer)
      const cic = (window as Window & { cancelIdleCallback?: (handle: number) => void }).cancelIdleCallback
      if (typeof cic === 'function') {
        for (const handle of idleHandles) cic(handle)
      }
    }
  }, [])

  useEffect(() => {
    void removeBuiltInDemoSessions()
  }, [])

  useEffect(() => {
    if (location.pathname.includes('chatbox-ai')) {
      void router.navigate({ to: '/settings', replace: true })
      return
    }
    if (!isAllowedPath) {
      void router.navigate({ to: '/', replace: true })
    }
  }, [isAllowedPath, location.pathname])

  const handleBeforeTabChange = useCallback(
    (targetTab: AndroidShellTab): boolean | Promise<boolean> => {
      if (!hasActiveAndroidDirtyGuard('tab-switch')) return true
      return confirmAndroidDirtyGuards({
        reason: 'tab-switch',
        fromPathname: normalizedPathname,
        targetTab,
      })
    },
    [normalizedPathname]
  )

  const handleTabChange = async (tab: AndroidShellTab) => {
    const transactionId = ++tabNavigationTransactionRef.current
    const isCurrentTransaction = () => transactionId === tabNavigationTransactionRef.current
    const taskMatch = location.pathname.match(/^\/task\/([^/]+)$/)
    const savedLocation = lastTabLocation.current.get(tab)

    if (tab === 'interactive') {
      const savedSessionId = savedLocation?.search.sessionId
      if (typeof savedSessionId === 'string') {
        await router.navigate({ to: '/interactive', search: { sessionId: savedSessionId }, replace: true })
        return
      }
      let sessionId = location.pathname.match(/^\/session\/([^/]+)$/)?.[1]
      if (!sessionId && taskMatch?.[1]) {
        sessionId = await ensureChatSessionForTask(taskMatch[1])
        if (!isCurrentTransaction()) return
      }
      if (!sessionId) {
        const savedChatMatch = lastConversationPathname.current.match(/^\/session\/([^/]+)$/)
        const savedTaskMatch = lastConversationPathname.current.match(/^\/task\/([^/]+)$/)
        sessionId = savedChatMatch?.[1]
        if (!sessionId && savedTaskMatch?.[1]) {
          sessionId = await ensureChatSessionForTask(savedTaskMatch[1])
          if (!isCurrentTransaction()) return
        }
      }
      if (!sessionId) {
        // Create the backing session silently without switching routes so returning to Chat
        // preserves `/` Welcome landing instead of leaving the user on an empty "Untitled" session.
        const silentSession = await createSession(initEmptyChatSession())
        sessionId = silentSession.id
        if (!isCurrentTransaction()) return
      }
      if (!isCurrentTransaction()) return
      await router.navigate({ to: '/interactive', search: { sessionId }, replace: true })
      return
    }

    if (tab !== 'chat') {
      if (savedLocation && isAllowedAndroidShellPath(savedLocation.pathname)) {
        await router.navigate({
          to: savedLocation.pathname as '/',
          search: savedLocation.search as never,
          replace: true,
        })
        return
      }
      if (savedLocation) lastTabLocation.current.delete(tab)
      const destination = shellTabs.find((candidate) => candidate.id === tab)
      if (destination) await router.navigate({ to: destination.route as '/', replace: true })
      return
    }
    if (taskMatch?.[1]) {
      taskSessionStore.getState().setCurrentTaskId(null)
      const sessionId = await ensureChatSessionForTask(taskMatch[1])
      if (!isCurrentTransaction()) return
      copyAgentSessionConfig(taskMatch[1], sessionId)
      saveAgentSessionConfig(sessionId, { enabled: false, allowDangerousForConversation: false })
      switchCurrentSession(sessionId)
      return
    }
    if (location.pathname === lastConversationPathname.current) return
    const savedTaskMatch = lastConversationPathname.current.match(/^\/task\/([^/]+)$/)
    if (savedTaskMatch?.[1]) {
      await router.navigate({
        to: '/task/$taskId',
        params: { taskId: savedTaskMatch[1] },
        replace: true,
      })
      return
    }
    const savedChatMatch = lastConversationPathname.current.match(/^\/session\/([^/]+)$/)
    if (savedChatMatch?.[1]) {
      await router.navigate({
        to: '/session/$sessionId',
        params: { sessionId: savedChatMatch[1] },
        replace: true,
      })
      return
    }
    await router.navigate({ to: '/', replace: true })
  }

  const handleTabReselect = useCallback(
    async (tab: AndroidShellTab) => {
      if (tab === 'settings' && normalizedPathname !== '/settings') {
        conversationSettingsReturnRef.current = undefined
        settingsStackRef.current?.reset()
        lastTabLocation.current.set('settings', { pathname: '/settings', search: {} })
        await router.navigate({ to: '/settings', search: {}, replace: true })
      } else if (tab === 'develop' && normalizedPathname !== '/develop') {
        if (hasActiveAndroidDirtyGuard('back')) {
          const allowed = await confirmAndroidDirtyGuards({
            reason: 'back',
            fromPathname: normalizedPathname,
          })
          if (!allowed) return
        }
        lastTabLocation.current.set('develop', { pathname: '/develop', search: {} })
        await router.navigate({ to: '/develop', search: {}, replace: true })
      }
    },
    [normalizedPathname]
  )

  const chatMatch = location.pathname.match(/^\/session\/([^/]+)$/)
  const taskMatch = location.pathname.match(/^\/task\/([^/]+)$/)
  const conversationConfigId = taskMatch?.[1] || chatMatch?.[1] || 'new'
  const { session: headerChatSession } = useSession(chatMatch?.[1] || null)
  const { data: headerTaskSession } = useTaskSessionRecord(taskMatch?.[1] || null)
  const rawChatTitle = headerChatSession?.name?.trim()
  const hasVisibleChatMessages = Boolean(
    headerChatSession?.messages?.some((message) => message.role === 'user' || message.role === 'assistant')
  )
  const sanitizedChatTitle =
    !hasVisibleChatMessages && (!rawChatTitle || rawChatTitle.toLowerCase() === 'untitled')
      ? undefined
      : rawChatTitle
  const conversationTitle = headerTaskSession?.name || sanitizedChatTitle
  const toolbarSessionId = chatMatch?.[1] || headerTaskSession?.linkedSessionId
  const showConversationTools = activeTab === 'chat'
  const interactiveSearch = location.search as Record<string, unknown>
  const interactiveSessionId = typeof interactiveSearch.sessionId === 'string' ? interactiveSearch.sessionId : undefined

  const handleAgentToggle = useCallback(
    async (enabled: boolean) => {
      if (agentToggleInFlightRef.current) return
      agentToggleInFlightRef.current = true
      try {
        if (enabled) {
          const fromLanding = !chatMatch?.[1]
          let chatSessionId = chatMatch?.[1]
          if (!chatSessionId) {
            const baseChat = initEmptyChatSession()
            const lastChatModel = lastUsedModelStore.getState().chat
            const effectiveSettings = {
              ...baseChat.settings,
              ...(lastChatModel?.provider && lastChatModel?.modelId
                ? { provider: lastChatModel.provider, modelId: lastChatModel.modelId }
                : {}),
            }
            const session = await createSession({ ...baseChat, settings: effectiveSettings })
            chatSessionId = session.id
            copyAgentSessionConfig('new', session.id)
          }
          const task = await ensureAgentTaskForChat(chatSessionId)
          copyAgentSessionConfig(chatSessionId, task.id)
          saveAgentSessionConfig(task.id, { enabled: true, configured: true })

          // Migrate unsent composer draft & session toggles into the newly activated Agent task.
          const sourceDraftKey = fromLanding ? 'input-box:new' : `input-box:${chatSessionId}`
          let migratedDraft = getAndroidRetainedState<string>(sourceDraftKey) || ''
          if (fromLanding && !migratedDraft) {
            try {
              migratedDraft = localStorage.getItem('new-chat') || ''
            } catch {
              // Ignore storage restrictions.
            }
          }
          if (migratedDraft) {
            setAndroidRetainedState(`input-box:${task.id}`, migratedDraft)
          }
          clearAndroidRetainedState(sourceDraftKey)
          if (fromLanding) {
            try {
              localStorage.removeItem('new-chat')
            } catch {
              // Ignore storage restrictions.
            }
            const uiState = uiStore.getState()
            if (uiState.newSessionState.knowledgeBase) {
              uiState.addSessionKnowledgeBase(task.id, uiState.newSessionState.knowledgeBase)
              uiState.setNewSessionState({})
            }
            const newWebBrowsing = uiState.sessionWebBrowsingMap.new
            if (newWebBrowsing !== undefined) {
              uiState.setSessionWebBrowsing(task.id, newWebBrowsing)
              uiState.clearSessionWebBrowsing('new')
            }
          }

          taskSessionStore.getState().setCurrentTaskId(task.id)
          setConversationHeaderCollapsed(true)
          await router.navigate({ to: '/task/$taskId', params: { taskId: task.id } })
          return
        }

        if (!taskMatch?.[1]) return
        const activeTaskId = taskMatch[1]
        taskSessionStore.getState().setCurrentTaskId(null)
        const task = await getTaskSession(activeTaskId)
        const sessionId = await ensureChatSessionForTask(activeTaskId)
        const targetChatId = task?.linkedSessionId || sessionId
        const taskDraft = getAndroidRetainedState<string>(`input-box:${activeTaskId}`)
        if (taskDraft) {
          setAndroidRetainedState(`input-box:${targetChatId}`, taskDraft)
          clearAndroidRetainedState(`input-box:${activeTaskId}`)
        }
        copyAgentSessionConfig(activeTaskId, sessionId)
        saveAgentSessionConfig(sessionId, { enabled: false, allowDangerousForConversation: false })
        setConversationHeaderCollapsed(true)
        switchCurrentSession(targetChatId)
      } catch (error) {
        const detail = error instanceof Error && error.message ? `：${error.message}` : ''
        addToast(t('切换 Agent 模式失败{{detail}}', { detail }))
      } finally {
        agentToggleInFlightRef.current = false
      }
    },
    [chatMatch, t, taskMatch]
  )

  const headerActions = useMemo<AdaptiveActionDescriptor[]>(() => {
    if (!showConversationTools) return []
    const startNewTopic = () => {
      void createEmpty('chat').then(async (session) => {
        switchCurrentSession(session.id)
        await router.navigate({ to: '/session/$sessionId', params: { sessionId: session.id } })
      })
    }
    const openConversationSettings = () => {
      conversationSettingsReturnRef.current = {
        pathname: location.pathname,
        search: location.search as Record<string, unknown>,
      }
      void router.navigate({ to: '/settings/chat', search: {} })
    }
    const toggleAgentDirect = () => {
      void handleAgentToggle(!isAgentTaskPath)
    }
    const agentStatusPill = (
      <span className="yachiyo-menu-status-pill" data-active={isAgentTaskPath ? 'true' : 'false'}>
        {t(isAgentTaskPath ? '已开启' : '未开启')}
      </span>
    )

    const actions: AdaptiveActionDescriptor[] = [
      {
        id: 'search',
        label: String(t('Search')),
        icon: IconSearch,
        priority: 40,
        collapseStrategy: 'keep',
        renderControl: () => (
          <ActionIcon
            variant="subtle"
            color="gray"
            size={44}
            aria-label={String(t('Search'))}
            onClick={() => setOpenSearchDialog(true, !toolbarSessionId)}
          >
            <IconSearch size={20} />
          </ActionIcon>
        ),
      },
      {
        id: 'history',
        label: String(t('会话记录')),
        icon: IconHistory,
        priority: 100,
        collapseStrategy: 'keep',
        renderControl: () => (
          <ActionIcon
            variant="subtle"
            color="gray"
            size={44}
            aria-label={String(t('会话记录'))}
            onClick={() => setHistoryOpened(true)}
          >
            <IconHistory size={21} />
          </ActionIcon>
        ),
      },
      {
        id: 'new-topic',
        label: String(t('New Thread')),
        icon: IconMessagePlus,
        priority: 20,
        collapseStrategy: 'overflow',
        menuAction: { onSelect: startNewTopic },
        renderControl: () => (
          <ActionIcon
            className="yachiyo-mobile-header-new-topic"
            variant="subtle"
            color="gray"
            size={44}
            aria-label={String(t('New Thread'))}
            onClick={startNewTopic}
          >
            <IconMessagePlus size={22} />
          </ActionIcon>
        ),
      },
      {
        id: 'more',
        label: String(t('More')),
        icon: IconDots,
        priority: 10,
        collapseStrategy: 'overflow',
        menuAction: {
          render: ({ closeMenu }) => (
            <>
              <Menu.Item
                leftSection={<IconBolt size={18} />}
                rightSection={agentStatusPill}
                data-active={isAgentTaskPath ? 'true' : 'false'}
                onClick={() => {
                  closeMenu()
                  toggleAgentDirect()
                }}
              >
                {t('Agent 模式')}
              </Menu.Item>
              <Menu.Item
                leftSection={<IconSettings size={18} />}
                onClick={() => {
                  closeMenu()
                  openConversationSettings()
                }}
              >
                {t('Chat Settings')}
              </Menu.Item>
            </>
          ),
        },
        renderControl: () => (
          <Menu position="bottom-end" withinPortal shadow="md">
            <Menu.Target>
              <ActionIcon
                className="yachiyo-mobile-header-more"
                variant="subtle"
                color="gray"
                size={44}
                aria-label={String(t('More'))}
              >
                <IconDots size={21} />
              </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown className="yachiyo-header-more-menu">
              <Menu.Item
                leftSection={<IconBolt size={18} />}
                rightSection={agentStatusPill}
                data-active={isAgentTaskPath ? 'true' : 'false'}
                onClick={toggleAgentDirect}
              >
                {t('Agent 模式')}
              </Menu.Item>
              <Menu.Item leftSection={<IconSettings size={18} />} onClick={openConversationSettings}>
                {t('Chat Settings')}
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        ),
      },
    ]
    return dockHistory ? actions.filter((action) => action.id !== 'history') : actions
  }, [
    dockHistory,
    handleAgentToggle,
    isAgentTaskPath,
    location.pathname,
    location.search,
    setOpenSearchDialog,
    showConversationTools,
    t,
    toolbarSessionId,
  ])

  const handleApiKeySubmit = async (apiKey: string) => {
    try {
      // This resolves only after the Android Keystore-backed storage adapter has committed the settings row.
      await persistSettingsPatch(createYachiyoApiSettingsPatch(settings, apiKey))
    } catch {
      throw new Error('settings_persist_failed')
    }
  }

  const handleReturnToChatFromError = useCallback(() => {
    void router.navigate({ to: '/', replace: true })
  }, [])

  const handleSettingsBack = useCallback(() => {
    if (normalizedPathname === '/settings/chat') {
      void returnToConversationSettingsSource().then((returned) => {
        if (returned) return
        return router.navigate({ to: '/settings', search: {}, replace: true })
      })
      return
    }
    void settingsStackRef.current?.pop().then((handled) => {
      if (handled) return
      if (layout === 'wide' && normalizedPathname === '/settings/themes') {
        return navigateBackToConversation()
      }
      return router.navigate({
        to: (resolveAndroidShellParentPath(normalizedPathname) || '/settings') as '/',
        search: {},
        replace: true,
      })
    })
  }, [layout, navigateBackToConversation, normalizedPathname, returnToConversationSettingsSource])

  useEffect(() => {
    if (activeTab !== 'chat' && historyOpened) {
      setHistoryOpened(false)
    }
  }, [activeTab, historyOpened])

  useEffect(() => {
    if (!dockMenuState.transitioning) return
    const timer = window.setTimeout(() => {
      setDockMenuState((prev) => (prev.transitioning ? { ...prev, transitioning: false } : prev))
    }, DOCK_MENU_TRANSITION_FALLBACK_MS)
    return () => window.clearTimeout(timer)
  }, [dockMenuState.transitioning])

  const getDockQuickActions = useCallback(
    (tab: AndroidShellTab): readonly DockQuickAction[] => {
      if (tab === 'chat') {
        return [
          {
            id: 'chat-new',
            label: String(t('新对话')),
            icon: <IconMessagePlus size={18} />,
            onSelect: () => {
              void createEmpty('chat').then((session) => switchCurrentSession(session.id))
            },
          },
          {
            id: 'chat-history',
            label: String(t('会话记录')),
            icon: <IconHistory size={18} />,
            onSelect: () => {
              if (activeTab === 'chat') {
                setHistoryOpened(true)
                return
              }
              void navigateBackToConversation().then(() => {
                setHistoryOpened(true)
              })
            },
          },
          {
            id: 'chat-search',
            label: String(t('搜索会话')),
            icon: <IconSearch size={18} />,
            onSelect: () => setOpenSearchDialog(true, !toolbarSessionId),
          },
          {
            id: 'chat-agent',
            label: String(isAgentTaskPath ? t('切回普通聊天') : t('Agent 模式')),
            icon: <IconBolt size={18} />,
            active: isAgentTaskPath,
            badge: String(isAgentTaskPath ? t('已开启') : t('已关闭')),
            onSelect: () => {
              void handleAgentToggle(!isAgentTaskPath)
            },
          },
        ]
      }
      if (tab === 'interactive') {
        return [
          {
            id: 'interactive-appearance',
            label: String(t('切换形象')),
            icon: <IconSparkles size={18} />,
            onSelect: () => {
              recordPendingDockQuickAction('yachiyo:interactive-quick-action', 'appearance')
              void router.navigate({ to: '/interactive', search: { sessionId: undefined } }).then(() => {
                fireDockQuickAction('yachiyo:interactive-quick-action', 'appearance')
              })
            },
          },
          {
            id: 'interactive-speech',
            label: String(t('语音服务')),
            icon: <IconVolume size={18} />,
            onSelect: () => void router.navigate({ to: '/settings/speech' }),
          },
          {
            id: 'interactive-settings',
            label: String(t('交互设置')),
            icon: <IconSettings size={18} />,
            onSelect: () => {
              recordPendingDockQuickAction('yachiyo:interactive-quick-action', 'settings')
              void router.navigate({ to: '/interactive', search: { sessionId: undefined } }).then(() => {
                fireDockQuickAction('yachiyo:interactive-quick-action', 'settings')
              })
            },
          },
        ]
      }
      if (tab === 'develop') {
        return [
          {
            id: 'develop-new',
            label: String(t('新建项目')),
            icon: <IconCode size={18} />,
            onSelect: () => {
              recordPendingDockQuickAction('yachiyo:develop-quick-action', 'create')
              void router.navigate({ to: '/develop' }).then(() => {
                fireDockQuickAction('yachiyo:develop-quick-action', 'create')
              })
            },
          },
          {
            id: 'develop-env',
            label: String(t('开发环境')),
            icon: <IconTerminal2 size={18} />,
            onSelect: () => void router.navigate({ to: '/settings/developer-environment' }),
          },
        ]
      }
      if (tab === 'tasks') {
        return [
          {
            id: 'tasks-new',
            label: String(t('新建定时任务')),
            icon: <IconCalendarEvent size={18} />,
            onSelect: () => {
              recordPendingDockQuickAction('yachiyo:tasks-quick-action', 'create')
              void router.navigate({ to: '/tasks' }).then(() => {
                fireDockQuickAction('yachiyo:tasks-quick-action', 'create')
              })
            },
          },
          {
            id: 'tasks-all',
            label: String(t('全部任务')),
            icon: <IconHistory size={18} />,
            onSelect: () => void router.navigate({ to: '/tasks' }),
          },
        ]
      }
      if (tab === 'settings') {
        const updateState = useUpdateStore.getState()
        const hasPendingUpdate =
          updateState.status === 'available' ||
          updateState.status === 'downloading' ||
          updateState.status === 'downloaded' ||
          updateState.status === 'permission-required' ||
          updateState.status === 'error' ||
          updateState.status === 'checking'
        return [
          {
            id: 'settings-update',
            label: String(hasPendingUpdate ? t('查看软件更新') : t('检查软件更新')),
            icon: <IconRefresh size={18} />,
            active: hasPendingUpdate,
            badge: updateState.version && hasPendingUpdate ? `v${updateState.version}` : undefined,
            onSelect: () => {
              if (hasPendingUpdate) {
                reopenUpdateDialog()
              } else {
                void checkForUpdates({ manual: true })
              }
            },
          },
          {
            id: 'settings-downloads',
            label: String(t('下载与更新')),
            icon: <IconDownload size={18} />,
            onSelect: () => void router.navigate({ to: '/settings/downloads' }),
          },
          {
            id: 'settings-themes',
            label: String(t('外观与主题')),
            icon: <IconPalette size={18} />,
            onSelect: () => void router.navigate({ to: '/settings/themes' }),
          },
          {
            id: 'settings-provider',
            label: String(t('模型供应商')),
            icon: <IconPlugConnected size={18} />,
            onSelect: () => void router.navigate({ to: '/settings/provider' }),
          },
        ]
      }
      return []
    },
    [activeTab, handleAgentToggle, isAgentTaskPath, navigateBackToConversation, setOpenSearchDialog, t, toolbarSessionId]
  )

  const renderTabPreview = (tab: AndroidShellTab) => {
    const descriptor = shellTabs.find((candidate) => candidate.id === tab)
    return (
      <AndroidTabPagePreview
        tab={tab}
        savedLocation={lastTabLocation.current.get(tab)}
        fallbackRoute={descriptor?.route || '/'}
      />
    )
  }

  const content = (() => {
    if (workspaceView === 'tasks') {
      return (
        <Suspense fallback={LAZY_TAB_FALLBACK}>
          <AndroidTasksWorkspace />
        </Suspense>
      )
    }
    if (activeTab === 'settings') {
      const settingsPage =
        workspaceView === 'settings' ? (
          <AndroidSettingsHome />
        ) : workspaceView === 'about' ? (
          <Suspense fallback={LAZY_TAB_FALLBACK}>
            <AndroidAboutWorkspace />
          </Suspense>
        ) : (
          <div className="yachiyo-settings-detail settings-surface">
            <div className="yachiyo-settings-detail-inner" style={{ minHeight: '100%', width: '100%' }}>
              {children}
            </div>
          </div>
        )
      return (
        <AndroidSettingsPanes home={workspaceView === 'settings'}>
          <AndroidSettingsStackSurface
            ref={settingsStackRef}
            pathname={location.pathname}
            search={location.search as Record<string, unknown>}
            homeContent={<AndroidSettingsHome />}
            onEdgePop={handleSettingsBack}
          >
            {settingsPage}
          </AndroidSettingsStackSurface>
        </AndroidSettingsPanes>
      )
    }
    if (isAgentTaskPath) return children
    if (activeTab === 'chat' && (!hasProvider || location.pathname === '/guide')) {
      return (
        <YachiyoApiOnboarding
          onSubmit={handleApiKeySubmit}
          onOpenProviders={() => void router.navigate({ to: '/settings/provider' })}
        />
      )
    }
    if (!isAllowedPath) return <YachiyoChatLanding />
    return children
  })()

  const renderSourceContent = (activity: AndroidTabPageActivity) => {
    if (activeTab === 'interactive') {
      return (
        <Suspense fallback={LAZY_TAB_FALLBACK}>
          <AndroidInteractive
            sessionId={interactiveSessionId}
            historyDock={dockHistory ? historyDock : null}
            onSessionChange={(sessionId) =>
              void router.navigate({ to: '/interactive', search: { sessionId }, replace: true })
            }
            activity={activity}
          />
        </Suspense>
      )
    }
    if (activeTab.startsWith('plugin-')) {
      return (
        <Suspense fallback={LAZY_TAB_FALLBACK}>
          <PluginPageHost pluginId={activeTab.slice('plugin-'.length)} activity={activity} />
        </Suspense>
      )
    }
    return (
      <AndroidRetainedTabSurface stateKey={`${activeTab}:${location.pathname}:${JSON.stringify(location.search)}`}>
        {content}
      </AndroidRetainedTabSurface>
    )
  }

  const standardHeaderTransition = pagerTransition?.targetId === 'interactive' ? undefined : pagerTransition
  const pagerTargetTitle = (() => {
    if (!pagerTarget) return conversationTitle || 'Yachiyo Claw'
    if (pagerTarget.id === 'settings') {
      return resolveSettingsHeaderTitle(pagerTargetPath ?? '/settings', (key) => String(t(key)))
    }
    if (pagerTarget.id === 'chat') {
      return conversationTitle || 'Yachiyo Claw'
    }
    return pagerTargetLabel
  })()
  const showAgentDisclosureBar = activeTab === 'chat' && (isAgentTaskPath || !conversationHeaderCollapsed)
  const nativeGlassSyncKey = `${normalizedPathname}|${activeTab}|${layout}|${dockHistory ? 'dock' : 'float'}|${conversationHeaderCollapsed ? '1' : '0'}|${headerActions.length}|${shellTabs.length}|${isSettingsDetail ? '1' : '0'}|${dockMenuState.open ? '1' : '0'}|${realTheme}`
  const nativeGlassSuspended = historyOpened || openSearchDialog || openAboutDialog || hasPictureShow
  const disclosureTransition = resolveMobileTransition(SPRING_SHEET, reduceMotion)

  const defaultStandardHeaderContent = (
    <>
      {activeTab === 'settings' ? (
        <AndroidSettingsChromeTransition pathname={location.pathname} className="yachiyo-settings-chrome-leading">
          {isSettingsDetail ? (
            <ActionIcon
              variant="subtle"
              color="gray"
              size={44}
              aria-label={String(t('返回设置'))}
              onClick={() => {
                triggerHaptic('selection')
                handleSettingsBack()
              }}
            >
              <IconChevronLeft size={22} />
            </ActionIcon>
          ) : (
            <YachiyoMark size={36} />
          )}
        </AndroidSettingsChromeTransition>
      ) : (
        <YachiyoMark size={36} />
      )}
      {activeTab === 'settings' ? (
        <AndroidSettingsChromeTransition pathname={location.pathname} className="yachiyo-settings-chrome-title">
          <AndroidPagerHeaderTitle
            title={settingsHeaderTitle}
            subtitle={String(t('Settings'))}
            targetTitle={pagerTargetTitle}
            targetSubtitle={pagerTargetLabel}
            connected={hasProvider}
            transition={standardHeaderTransition}
          />
        </AndroidSettingsChromeTransition>
      ) : (
        <AndroidPagerHeaderTitle
          title={conversationTitle || 'Yachiyo Claw'}
          subtitle={String(isAgentTaskPath ? t('Agent 对话') : activeTabLabel)}
          targetTitle={pagerTargetTitle}
          targetSubtitle={pagerTargetLabel}
          connected={hasProvider}
          transition={standardHeaderTransition}
        />
      )}
      {headerActions.length > 0 && (
        <AndroidPagerHeaderActions transition={standardHeaderTransition}>
          <AdaptiveActionCluster
            className="yachiyo-mobile-conversation-tools"
            ariaLabel={String(t('会话操作'))}
            actions={headerActions}
          />
        </AndroidPagerHeaderActions>
      )}
    </>
  )

  return (
    <AndroidAppShellContext.Provider value={true}>
      <AndroidCodingHeaderProvider>
        <AndroidPagerGestureLockProvider>
          <AndroidSharedChromeHostProvider host={sharedChromeHost}>
            <AndroidNativeLiquidGlassRegionSync
              shellElement={shellElement}
              activeAppearance={activeAppearance}
              quality={glassQuality.quality}
              capabilities={nativeGlassCapabilities}
              suspended={nativeGlassSuspended}
              transitioning={Boolean(pagerTransition) || dockMenuState.transitioning}
              syncKey={nativeGlassSyncKey}
              dockMenuOpen={dockMenuState.open}
            />
            <div
              ref={setShellElement}
              className="yachiyo-mobile-shell"
              data-active-tab={activeTab}
              data-shell-layout={layout}
              data-history-docked={dockHistory}
            >
              <AndroidFlowGlassEnvironment pathname={location.pathname} />
              {pagerTransition && pagerTargetPath && (
                <AndroidFlowGlassEnvironment pathname={pagerTargetPath} transitionOpacity={pagerTransition.progress} />
              )}
              <FlowGlassFilterDefinitions />
              {shellOverlays.map((Overlay, index) => (
                <Overlay key={`${Overlay.displayName || Overlay.name || 'feature-overlay'}-${index}`} />
              ))}
              {dockHistory && <div ref={setHistoryDock} className="yachiyo-history-dock" />}
              {showChatHistory && (
                <Suspense fallback={null}>
                  <AndroidConversationHistory
                    opened={historyOpened || dockHistory}
                    dock={dockHistory ? historyDock : null}
                    mode={isAgentTaskPath ? 'agent' : 'chat'}
                    currentId={location.pathname.split('/').at(-1)}
                    onClose={() => setHistoryOpened(false)}
                  />
                </Suspense>
              )}
              <div className="yachiyo-mobile-header-drawer">
                <div className="yachiyo-mobile-header-drawer-inner">
                  <header className="yachiyo-mobile-header" data-shell-tab={activeTab}>
                    <div className="yachiyo-mobile-header-primary">
                      <AndroidStandardChromeLayer activeInteractive={isInteractive} transition={pagerTransition}>
                        <AndroidDevelopHeaderInjector
                          activeTab={activeTab}
                          normalizedPathname={normalizedPathname}
                          standardHeaderTransition={standardHeaderTransition}
                          fallback={defaultStandardHeaderContent}
                        />
                      </AndroidStandardChromeLayer>
                      <div
                        ref={setSharedChromeHost}
                        className="yachiyo-shared-interactive-chrome-host"
                        aria-live="polite"
                      />
                    </div>
                    {showAgentDisclosureBar && (
                      <div
                        className="yachiyo-agent-disclosure"
                        data-glass="chrome"
                        data-collapsed={conversationHeaderCollapsed || undefined}
                      >
                        <button
                          type="button"
                          className="yachiyo-agent-disclosure-trigger"
                          aria-expanded={!conversationHeaderCollapsed}
                          onClick={() => {
                            triggerHaptic('selection')
                            setConversationHeaderCollapsed((value) => !value)
                          }}
                        >
                          <IconBolt size={18} aria-hidden />
                          <span>{describeAgentMode(conversationConfigId, isAgentTaskPath, (key) => String(t(key)))}</span>
                          <motion.span
                            className="yachiyo-mobile-header-collapse-glyph"
                            aria-hidden="true"
                            animate={{ rotate: conversationHeaderCollapsed ? 180 : 0 }}
                            transition={disclosureTransition}
                          >
                            <IconChevronUp size={18} />
                          </motion.span>
                        </button>
                        <AnimatePresence initial={false}>
                          {!conversationHeaderCollapsed && (
                            <motion.div
                              key="conversation-agent-controls"
                              className="yachiyo-mobile-header-collapsible"
                              data-state="expanded"
                              initial={reduceMotion ? { height: 0, opacity: 0 } : { height: 0, opacity: 0, y: -6 }}
                              animate={
                                reduceMotion ? { height: 'auto', opacity: 1 } : { height: 'auto', opacity: 1, y: 0 }
                              }
                              exit={reduceMotion ? { height: 0, opacity: 0 } : { height: 0, opacity: 0, y: -6 }}
                              transition={disclosureTransition}
                            >
                              <motion.div
                                className="yachiyo-mobile-header-collapsible-inner"
                                initial={reduceMotion ? false : { scale: 0.99, opacity: 0 }}
                                animate={{ scale: 1, opacity: 1 }}
                                exit={reduceMotion ? { opacity: 0 } : { scale: 0.99, opacity: 0 }}
                                transition={disclosureTransition}
                              >
                                <AgentSessionControls
                                  sessionId={conversationConfigId}
                                  enabled={isAgentTaskPath}
                                  onToggle={handleAgentToggle}
                                  showStatus={false}
                                />
                              </motion.div>
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </div>
                    )}
                  </header>
                </div>
              </div>

              <AndroidMainTabPager
                activeTab={activeTab}
                items={shellTabs}
                renderPreview={renderTabPreview}
                renderSource={renderSourceContent}
                onChange={handleTabChange}
                onPreloadTab={preloadShellTabResources}
                beforeChange={handleBeforeTabChange}
                onReselectTab={handleTabReselect}
                onTransitionChange={setPagerTransition}
                onReturnToChat={handleReturnToChatFromError}
                sourceResetKey={`${activeTab}:${normalizedPathname}`}
                interactionState={interactionState}
                verticalNavigation={layout !== 'portrait'}
                getQuickActions={getDockQuickActions}
                onQuickMenuStateChange={setDockMenuState}
              >
                {content}
              </AndroidMainTabPager>
            </div>
          </AndroidSharedChromeHostProvider>
        </AndroidPagerGestureLockProvider>
      </AndroidCodingHeaderProvider>
    </AndroidAppShellContext.Provider>
  )
}
