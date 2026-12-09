import { z } from 'zod'
import { ErrorBoundary } from '@/components/common/ErrorBoundary'
import Toasts from '@/components/common/Toasts'
import { AndroidAppShell } from '@/components/yachiyo/AndroidAppShell'
import useAppTheme from '@/hooks/useAppTheme'
import { useSystemLanguageWhenInit } from '@/hooks/useDefaultSystemLanguage'
import { useI18nEffect } from '@/hooks/useI18nEffect'
import useNeedRoomForWinControls from '@/hooks/useNeedRoomForWinControls'
import { useIsSmallScreen, useSidebarWidth } from '@/hooks/useScreenChange'
import useShortcut from '@/hooks/useShortcut'
import '@/modals'
import NiceModal from '@ebay/nice-modal-react'
import {
  ActionIcon,
  Avatar,
  Button,
  Checkbox,
  Combobox,
  colorsTuple,
  createTheme,
  type DefaultMantineColor,
  Drawer,
  Flex,
  Input,
  type MantineColorsTuple,
  MantineProvider,
  Modal,
  NativeSelect,
  Popover,
  rem,
  SegmentedControl,
  Select,
  Slider,
  Switch,
  Text,
  Textarea,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import { createRootRoute, Outlet, useLocation } from '@tanstack/react-router'
import { lazy, Suspense, useEffect, useMemo, useRef } from 'react'
import { shouldUseAndroidAppShell } from '@/mobile/android-app-shell'
import SettingsModal, { navigateToSettings } from '@/modals/Settings'
import { prefetchModelRegistry } from '@/packages/model-registry'
import PictureDialog from '@/pages/PictureDialog'
import SearchDialog from '@/pages/SearchDialog'
import platform from '@/platform'
import { router } from '@/router'
import storage from '@/storage'
import { getSessionQueryOptions } from '@/stores/chatStore'
import { initOnboardingStore, onboardingStore } from '@/stores/onboardingStore'
import { initSettingsStore, settingsStore, useLanguage, useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { reopenUpdateDialog, useUpdateStore } from '@/stores/updateStore'
import { CHATBOX_BUILD_PLATFORM } from '@/variables'
import { blobToDataUrl } from './image-creator/-components/constants'

const DesktopSidebar = lazy(() => import('@/Sidebar'))
const LazyMobileUpdateDialog = lazy(() =>
  import('@/components/yachiyo/MobileUpdateDialog').then((m) => ({ default: m.MobileUpdateDialog }))
)

const UPDATE_DIALOG_VISIBLE_STATUSES = new Set([
  'available',
  'downloading',
  'downloaded',
  'permission-required',
  'error',
])

function MobileUpdateDialogGate() {
  const status = useUpdateStore((state) => state.status)
  const version = useUpdateStore((state) => state.version)
  const dismissedVersion = useUpdateStore((state) => state.dismissedVersion)
  const dialogOpen = useUpdateStore((state) => state.dialogOpen)
  const visible =
    platform.type === 'mobile' &&
    (dialogOpen || (Boolean(version) && dismissedVersion !== version && UPDATE_DIALOG_VISIBLE_STATUSES.has(status)))
  if (!visible) return null
  return (
    <Suspense fallback={null}>
      <LazyMobileUpdateDialog />
    </Suspense>
  )
}

function BackgroundImageOverlay() {
  const location = useLocation()
  const globalBackgroundImageKey = useSettingsStore((s) => s.backgroundImageKey)
  const showSidebar = useUIStore((s) => s.showSidebar)
  const sidebarWidth = useSidebarWidth()
  const isRootPage = location.pathname === '/'
  const isSessionPage = location.pathname.startsWith('/session/') && location.pathname.length > '/session/'.length
  const sessionId =
    isSessionPage && location.pathname !== '/session/new' ? location.pathname.slice('/session/'.length) : null
  // Select only backgroundImage so streaming message updates never re-render the overlay.
  const { data: sessionBackgroundImage } = useQuery({
    ...getSessionQueryOptions(sessionId ?? ''),
    enabled: !!sessionId,
    select: (session) => session?.backgroundImage,
  })
  const effectiveKey =
    sessionBackgroundImage?.type === 'storage-key'
      ? sessionBackgroundImage.storageKey
      : sessionBackgroundImage?.type === 'url'
        ? undefined
        : globalBackgroundImageKey
  const { data: blob } = useQuery({
    queryKey: ['image-in-storage', effectiveKey],
    queryFn: async () => {
      if (!effectiveKey) return null
      const b = await storage.getBlob(effectiveKey).catch(() => null)
      return b ?? null
    },
    enabled: !!effectiveKey,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60 * 1000,
  })
  const imageUrl = useMemo(
    () =>
      sessionBackgroundImage?.type === 'url'
        ? sessionBackgroundImage.url
        : effectiveKey && blob
          ? blobToDataUrl(blob)
          : undefined,
    [sessionBackgroundImage, effectiveKey, blob]
  )

  if (!isRootPage && !isSessionPage) return null
  if (!imageUrl) return null
  return (
    <div className="absolute z-0 top-0 left-0 w-full h-full">
      <div
        className="absolute top-0 left-0 w-full h-full bg-cover bg-center bg-no-repeat opacity-[0.16]"
        style={{
          backgroundImage: `
          url("${imageUrl.replace(/"/g, '%22')}")
        `,
        }}
      />
      <div className="hidden sm:block absolute top-0 left-0 w-full h-40 bg-gradient-to-b from-chatbox-background-primary from-0 to-transparent to-100%" />
      {showSidebar && (
        <div
          className="hidden sm:block absolute top-0 left-0 h-full bg-gradient-to-r from-chatbox-background-primary from-[25%] to-transparent to-100%"
          style={{
            width: `${sidebarWidth * 2}px`,
          }}
        />
      )}

      <Flex h={48} className="sm:hidden bg-chatbox-background-primary" />

      <Flex className="sm:hidden relative h-36 bg-gradient-to-b from-chatbox-background-primary from-0 to-transparent to-100%" />

      <Flex className="sm:hidden absolute bottom-0 left-0 w-full h-36 bg-gradient-to-t from-chatbox-background-primary from-0 to-transparent to-100%" />
    </div>
  )
}

function Root() {
  const useAndroidAppShell = shouldUseAndroidAppShell(platform.type, CHATBOX_BUILD_PLATFORM)
  const location = useLocation()
  const spellCheck = useSettingsStore((state) => state.spellCheck)
  const language = useLanguage()
  const initialized = useRef(false)

  useEffect(() => {
    if (initialized.current) {
      return
    }
    initialized.current = true
    let cancelled = false
    let dispatched = false
    let idleHandle: number | undefined
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined

    const runRegistryPrefetch = () => {
      if (cancelled || dispatched) return
      dispatched = true
      void prefetchModelRegistry()
    }

    const scheduleRegistryPrefetch = () => {
      if (cancelled) return
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        idleHandle = window.requestIdleCallback(runRegistryPrefetch, { timeout: 2500 })
      } else {
        timeoutHandle = setTimeout(runRegistryPrefetch, 1200)
      }
    }

    // Wait for stores to hydrate only if not already initialized by App.tsx
    const pendingHydrations: Promise<unknown>[] = []
    if (!settingsStore.persist.hasHydrated()) {
      pendingHydrations.push(initSettingsStore())
    }
    if (!onboardingStore.persist.hasHydrated()) {
      pendingHydrations.push(initOnboardingStore())
    }
    if (pendingHydrations.length > 0) {
      void Promise.allSettled(pendingHydrations).then(scheduleRegistryPrefetch)
    } else {
      scheduleRegistryPrefetch()
    }

    return () => {
      cancelled = true
      if (!dispatched) {
        initialized.current = false
      }
      if (
        idleHandle !== undefined &&
        typeof window !== 'undefined' &&
        typeof window.cancelIdleCallback === 'function'
      ) {
        window.cancelIdleCallback(idleHandle)
      }
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle)
      }
    }
  }, [])

  const showSidebar = useUIStore((s) => s.showSidebar)
  const sidebarWidth = useSidebarWidth()
  const isSmallScreen = useIsSmallScreen()

  useEffect(() => {
    // Only redirect to the last session when landing on the root route; never hijack deep links.
    if (router.state.location.pathname !== '/') {
      return
    }
    let sid = ''
    try {
      const parsed = JSON.parse(localStorage.getItem('_currentSessionIdCachedAtom') || '""')
      if (typeof parsed === 'string') {
        sid = parsed
      }
    } catch {
      sid = ''
    }
    const { startupPage } = settingsStore.getState()
    if (sid && startupPage === 'session') {
      router.navigate({
        to: '/session/$sessionId',
        params: { sessionId: sid },
        search: (prev) => prev,
        replace: true,
      })
    }
  }, [])

  useEffect(() => {
    if (platform.onNavigate) {
      // 移动端和其他平台的导航监听器
      return platform.onNavigate((path) => {
        // 如果是 settings 路径，使用 navigateToSettings 以保持与主页面设置按钮一致的行为
        // 在桌面端会打开 Modal，在移动端会正常导航
        if (path.startsWith('/settings')) {
          // 提取 settings 之后的路径部分（包含查询参数）
          const settingsPath = path.substring('/settings'.length)
          navigateToSettings(settingsPath || '/')
        } else {
          router.navigate({ to: path as '/', search: (prev) => prev })
        }
      })
    }
  }, [])

  useEffect(() => {
    const searchObj = location.search as Record<string, unknown> | undefined
    const shouldOpenUpdate = searchObj?.openUpdate === true || searchObj?.openUpdate === 'true'
    if (!shouldOpenUpdate) return
    reopenUpdateDialog()
    void router.navigate({
      to: location.pathname as '/',
      search: (prev) => {
        const next = { ...(prev as Record<string, unknown>) }
        delete next.openUpdate
        return next
      },
      replace: true,
    })
  }, [location.pathname, location.search])

  // Route → sidebar mode sync
  const setSidebarMode = useUIStore((s) => s.setSidebarMode)
  useEffect(() => {
    const pathname = location.pathname
    if (pathname === '/task' || pathname.startsWith('/task/')) {
      setSidebarMode('task')
    } else if (pathname === '/' || pathname.startsWith('/session/')) {
      setSidebarMode('chat')
    }
    // Other routes (settings, copilots, about, etc.) don't change sidebarMode
  }, [location.pathname, setSidebarMode])

  const { needRoomForMacWindowControls } = useNeedRoomForWinControls()
  useEffect(() => {
    if (needRoomForMacWindowControls) {
      document.documentElement.setAttribute('data-need-room-for-mac-controls', 'true')
    } else {
      document.documentElement.removeAttribute('data-need-room-for-mac-controls')
    }
  }, [needRoomForMacWindowControls])

  return (
    <div
      className={`box-border App relative${useAndroidAppShell ? ' yachiyo-app-shell-root' : ''}`}
      spellCheck={spellCheck}
      dir={language === 'ar' ? 'rtl' : 'ltr'}
    >
      {!useAndroidAppShell && <BackgroundImageOverlay />}
      {useAndroidAppShell ? (
        <AndroidAppShell>
          <ErrorBoundary key={location.pathname} name="main">
            <Outlet />
          </ErrorBoundary>
        </AndroidAppShell>
      ) : (
        <div className="flex h-full relative z-[1]">
          <Suspense fallback={null}>
            <DesktopSidebar />
          </Suspense>
          <div
            className="h-full w-full flex-1 min-w-0"
            style={
              !isSmallScreen && showSidebar
                ? language === 'ar'
                  ? { paddingRight: `${sidebarWidth}px` }
                  : { paddingLeft: `${sidebarWidth}px` }
                : undefined
            }
          >
            <ErrorBoundary key={location.pathname} name="main">
              <Outlet />
            </ErrorBoundary>
          </div>
        </div>
      )}
      <PictureDialog />
      <SearchDialog />
      <Toasts />
      <SettingsModal />
      <MobileUpdateDialogGate />
    </div>
  )
}

const createMantineTheme = (scale = 1) =>
  createTheme({
    /** Put your mantine theme override here */
    scale,
    defaultRadius: 'md',
    primaryColor: 'chatbox-brand',
    colors: {
      'chatbox-brand': colorsTuple(Array.from({ length: 10 }, () => 'var(--chatbox-tint-brand)')),
      'chatbox-gray': colorsTuple(Array.from({ length: 10 }, () => 'var(--chatbox-tint-gray)')),
      'chatbox-success': colorsTuple(Array.from({ length: 10 }, () => 'var(--chatbox-tint-success)')),
      'chatbox-error': colorsTuple(Array.from({ length: 10 }, () => 'var(--chatbox-tint-error)')),
      'chatbox-warning': colorsTuple(Array.from({ length: 10 }, () => 'var(--chatbox-tint-warning)')),

      'chatbox-primary': colorsTuple(Array.from({ length: 10 }, () => 'var(--chatbox-tint-primary)')),
      'chatbox-secondary': colorsTuple(Array.from({ length: 10 }, () => 'var(--chatbox-tint-secondary)')),
      'chatbox-tertiary': colorsTuple(Array.from({ length: 10 }, () => 'var(--chatbox-tint-tertiary)')),
    },
    headings: {
      fontWeight: 'Bold',
      sizes: {
        h1: {
          fontSize: 'calc(2.5rem * var(--mantine-scale))', // 40px
          lineHeight: '1.2', // 48px
        },
        h2: {
          fontSize: 'calc(2rem * var(--mantine-scale))', // 32px
          lineHeight: '1.25', //  40px
        },
        h3: {
          fontSize: 'calc(1.5rem * var(--mantine-scale))', // 24px
          lineHeight: '1.3333333333', // 32px
        },
        h4: {
          fontSize: 'calc(1.125rem * var(--mantine-scale))', // 18px
          lineHeight: '1.3333333333', // 24px
        },
        h5: {
          fontSize: 'calc(1rem * var(--mantine-scale))', // 16px
          lineHeight: '1.25', // 20px
        },
        h6: {
          fontSize: 'calc(0.75rem * var(--mantine-scale))', // 12px
          lineHeight: '1.3333333333', // 16px
        },
      },
    },
    fontSizes: {
      xxs: 'calc(0.625rem * var(--mantine-scale))', // 10px
      xs: 'calc(0.75rem * var(--mantine-scale))', // 12px
      sm: 'calc(0.875rem * var(--mantine-scale))', // 14px
      md: 'calc(1rem * var(--mantine-scale))', // 16px
      lg: 'calc(1.125rem * var(--mantine-scale))', // 18px
      xl: 'calc(1.25rem * var(--mantine-scale))', // 20px
    },
    lineHeights: {
      xxs: '1.3', // 13px
      xs: '1.3333333333', // 16px
      sm: '1.4285714286', // 20px
      md: '1.5', // 24px
      lg: '1.5555555556', // 28px
      xl: '1.6', // 32px
    },
    // One corner scale for the whole app (see --yachiyo-r-* in globals.css).
    // `xl` is the capsule: avatars, icon buttons and badges become circles/capsules.
    radius: {
      xs: 'var(--yachiyo-r-xs)',
      sm: 'var(--yachiyo-r-sm)',
      md: 'var(--yachiyo-r-control)',
      lg: 'var(--yachiyo-r-surface)',
      xl: 'var(--yachiyo-r-pill)',
      xxl: 'var(--yachiyo-r-pill)',
    },
    spacing: {
      '3xs': 'calc(0.125rem * var(--mantine-scale))',
      xxs: 'calc(0.25rem * var(--mantine-scale))',
      xs: 'calc(0.5rem * var(--mantine-scale))',
      sm: 'calc(0.75rem * var(--mantine-scale))',
      md: 'calc(1rem * var(--mantine-scale))',
      lg: 'calc(1.25rem * var(--mantine-scale))',
      xl: 'calc(1.5rem * var(--mantine-scale))',
      xxl: 'calc(2rem * var(--mantine-scale))',
    },
    components: {
      Text: Text.extend({
        defaultProps: {
          size: 'sm',
          c: 'chatbox-primary',
        },
      }),
      Title: Title.extend({
        defaultProps: {
          c: 'chatbox-primary',
        },
      }),
      Button: Button.extend({
        defaultProps: {
          color: 'chatbox-brand',
          radius: 'xl',
        },
        styles: () => ({
          root: {
            '--button-height-sm': rem('32px'),
            '--button-height-compact-xs': rem('24px'),
            fontWeight: '400',
            transition: 'transform 160ms ease, box-shadow 160ms ease, background-color 160ms ease',
          },
        }),
      }),
      Input: Input.extend({
        defaultProps: {
          radius: 'md',
        },
        styles: (_theme, props) => ({
          wrapper: {
            '--input-height-sm': rem('32px'),
            ...(props.error
              ? {
                  '--input-color': 'var(--chatbox-tint-error)',
                  '--input-bd': 'var(--chatbox-tint-error)',
                }
              : {}),
          },
        }),
      }),
      TextInput: TextInput.extend({
        defaultProps: {
          size: 'sm',
          radius: 'md',
        },
        styles: () => ({
          label: {
            marginBottom: 'var(--chatbox-spacing-xxs)',
            fontWeight: '600',
            lineHeight: '1.5',
          },
        }),
      }),
      Textarea: Textarea.extend({
        defaultProps: {
          size: 'sm',
          radius: 'md',
        },
        styles: () => ({
          label: {
            marginBottom: 'var(--chatbox-spacing-xxs)',
            fontWeight: '600',
            lineHeight: '1.5',
          },
        }),
      }),
      Select: Select.extend({
        defaultProps: {
          size: 'sm',
          allowDeselect: false,
          radius: 'md',
        },
        styles: () => ({
          label: {
            marginBottom: 'var(--chatbox-spacing-xxs)',
            fontWeight: '600',
            lineHeight: '1.5',
          },
        }),
      }),
      NativeSelect: NativeSelect.extend({
        defaultProps: {
          size: 'sm',
          radius: 'md',
        },
        styles: () => ({
          label: {
            marginBottom: 'var(--chatbox-spacing-xxs)',
            fontWeight: '600',
            lineHeight: '1.5',
          },
        }),
      }),
      Switch: Switch.extend({
        defaultProps: {
          size: 'sm',
        },
        styles: (_theme, props) => {
          return {
            label: {
              color: props.checked ? 'var(--chatbox-tint-primary)' : 'var(--chatbox-tint-tertiary)',
            },
          }
        },
      }),
      Checkbox: Checkbox.extend({
        defaultProps: {
          size: 'sm',
          radius: 'xs',
        },
        styles: (_theme, props) => ({
          label: {
            color: props.checked ? 'var(--chatbox-tint-primary)' : 'var(--chatbox-tint-tertiary)',
          },
        }),
      }),
      Modal: Modal.extend({
        defaultProps: {
          zIndex: 2000,
        },
        styles: () => ({
          title: {
            fontWeight: '600',
            color: 'var(--chatbox-tint-primary)',
            fontSize: 'var(--mantine-font-size-sm)',
          },
          close: {
            width: rem('24px'),
            height: rem('24px'),
            color: 'var(--chatbox-tint-secondary)',
          },
          content: {
            backgroundColor: 'var(--chatbox-background-primary)',
            borderRadius: 'var(--yachiyo-r-sheet)',
          },
          overlay: {
            '--overlay-bg': 'var(--chatbox-background-mask-overlay)',
          },
        }),
      }),
      Drawer: Drawer.extend({
        defaultProps: {
          zIndex: 2000,
        },
        styles: () => ({
          title: {
            fontWeight: '600',
            color: 'var(--chatbox-tint-primary)',
            fontSize: 'var(--mantine-font-size-sm)',
          },
          close: {
            width: rem('24px'),
            height: rem('24px'),
            color: 'var(--chatbox-tint-secondary)',
          },
          content: {
            backgroundColor: 'var(--chatbox-background-primary)',
            borderRadius: 'var(--yachiyo-r-sheet)',
          },
          overlay: {
            '--overlay-bg': 'var(--chatbox-background-mask-overlay)',
          },
        }),
      }),
      Combobox: Combobox.extend({
        defaultProps: {
          shadow: 'md',
          zIndex: 2100,
        },
      }),
      // Icon-only buttons are circles and segmented controls are capsules, as on iOS.
      ActionIcon: ActionIcon.extend({
        defaultProps: {
          radius: 'xl',
        },
      }),
      SegmentedControl: SegmentedControl.extend({
        defaultProps: {
          radius: 'xl',
        },
      }),
      Avatar: Avatar.extend({
        defaultProps: {
          radius: 'xl',
        },
        styles: () => ({
          image: {
            objectFit: 'contain',
          },
        }),
      }),
      Tooltip: Tooltip.extend({
        defaultProps: {
          zIndex: 3000,
        },
      }),
      Popover: Popover.extend({
        defaultProps: {
          zIndex: 3000,
        },
        styles: {
          dropdown: {
            borderRadius: 'var(--yachiyo-r-surface)',
          },
        },
      }),
      Slider: Slider.extend({
        classNames: {
          trackContainer: 'max-sm:pointer-events-none',
          thumb: 'max-sm:pointer-events-auto',
        },
      }),
    },
  })

export const Route = createRootRoute({
  validateSearch: z.object({
    settings: z.string().optional(),
    openUpdate: z.union([z.boolean(), z.string()]).optional(),
  }),
  component: () => {
    useI18nEffect()
    useSystemLanguageWhenInit()
    useShortcut()
    useAppTheme()
    const realTheme = useUIStore((state) => state.realTheme)
    const fontSize = useSettingsStore((state) => state.fontSize)
    useEffect(() => {
      document.documentElement.style.setProperty('--chatbox-msg-font-size', `${fontSize}px`)
    }, [fontSize])
    const mantineTheme = useMemo(() => createMantineTheme(), [])

    return (
      <MantineProvider theme={mantineTheme} forceColorScheme={realTheme}>
        <NiceModal.Provider>
          <ErrorBoundary>
            <Root />
          </ErrorBoundary>
        </NiceModal.Provider>
      </MantineProvider>
    )
  },
})

type ExtendedCustomColors =
  | 'chatbox-brand'
  | 'chatbox-gray'
  | 'chatbox-success'
  | 'chatbox-error'
  | 'chatbox-warning'
  | 'chatbox-primary'
  | 'chatbox-secondary'
  | 'chatbox-tertiary'
  | DefaultMantineColor

declare module '@mantine/core' {
  export interface MantineThemeColorsOverride {
    colors: Record<ExtendedCustomColors, MantineColorsTuple>
  }
}
