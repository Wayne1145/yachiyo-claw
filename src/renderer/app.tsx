import { SplashScreen } from '@capacitor/splash-screen'
import '@mantine/core/styles.css'
import '@mantine/spotlight/styles.css'
import * as Sentry from '@sentry/react'
import { RouterProvider } from '@tanstack/react-router'
import { useAtomValue } from 'jotai'
import { StrictMode, useState } from 'react'
import ReactDOM from 'react-dom/client'
import { useTranslation } from 'react-i18next'
import { ErrorBoundary } from './components/common/ErrorBoundary'
import { ProtectedSettingsRecovery } from './components/common/ProtectedSettingsRecovery'
import i18n, { ensureLocaleLoaded, getPreferredInitialLanguage } from './i18n'
import { getLogger } from './lib/utils'
import platform from './platform'
import { isProtectedMobileSettingsError } from './platform/storages'
import reportWebVitals from './reportWebVitals'
import { router } from './router'
import './static/globals.css'
import './static/index.css'
import './themes/moon-paper.css'
import { StorageKey } from './storage'
import { initLogAtom, migrationProcessAtom } from './stores/atoms/utilAtoms'
import * as migration from './stores/migration'
import queryClient from './stores/queryClient'
import { CHATBOX_BUILD_TARGET } from './variables'

const log = getLogger('index')

// 按需加载 polyfill

// 全局错误处理
import './setup/global_error_handler'

// 引入保护代码
import './setup/protect'
import { QueryClientProvider } from '@tanstack/react-query'
import { registerBuiltinFeatures } from '@/features/builtin-features'
import { getDesiredFeatureIds, getEnabledFeatureIds } from '@/features/feature-runtime'
import { runFeatureAppResume, runFeatureInit } from '@/features/lifecycle-runner'
import { runNativeFeatureSelfCheck } from '@/features/native-health'
import { initLastUsedModelStore } from './stores/lastUsedModelStore'
import { initOnboardingStore } from './stores/onboardingStore'
import { initRecentDirectoriesStore } from './stores/recentDirectoriesStore'
import { initSettingsStore, primeSettingsStoreHydrationSnapshot, settingsStore } from './stores/settingsStore'
import { initUpdateListeners, scheduleStartupUpdateCheck } from './stores/updateStore'

// 开发环境下引入错误测试工具
// if (process.env.NODE_ENV === 'development') {
//   import('./utils/error-testing')
// }

// 引入移动端安全区域代码，主要为了解决异形屏幕的问题
if (CHATBOX_BUILD_TARGET === 'mobile_app') {
  void import('./setup/mobile_safe_area')
}

function scheduleIdleTask(task: () => void, timeoutMs: number): void {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(
      () => {
        task()
      },
      { timeout: timeoutMs }
    )
    return
  }
  setTimeout(task, Math.min(timeoutMs, 250))
}

let builtinFeatureLifecyclesPromise: Promise<void> | null = null

function ensureBuiltinFeatureLifecyclesRegistered(): Promise<void> {
  if (!builtinFeatureLifecyclesPromise) {
    builtinFeatureLifecyclesPromise = import('@/features/builtin-lifecycles')
      .then(({ registerBuiltinFeatureLifecycles }) => {
        registerBuiltinFeatureLifecycles()
      })
      .catch((error) => {
        builtinFeatureLifecyclesPromise = null
        throw error
      })
  }
  return builtinFeatureLifecyclesPromise
}

// ==========执行初始化==============
async function initializeApp(): Promise<migration.MigrateResult> {
  log.info('initializeApp')

  try {
    // 数据迁移
    const result = await migration.migrate()
    log.info('migrate done')
    return result
  } catch (e) {
    if (platform.type === 'mobile' && isProtectedMobileSettingsError(e)) {
      throw e
    }
    log.error('migrate error', e)
    Sentry.captureException(e as Error)
    return { migrated: false, configVersion: migration.CurrentVersion }
  }
}

// ==========渲染节点==============

function InitPage() {
  const { t } = useTranslation()
  const initLog = useAtomValue(initLogAtom)
  const [showLoadingLog, setShowLoadingLog] = useState(false)
  const migrationProcess = useAtomValue(migrationProcessAtom)

  return (
    <div className="flex flex-col items-center absolute top-0 left-0 w-full h-full px-4">
      <p className="font-roboto font-normal text-sm text-chatbox-tint-secondary mt-4 mb-2">
        {migrationProcess ? t('正在迁移数据… ({{progress}})', { progress: migrationProcess }) : t('正在加载…')}
      </p>
      <div>
        <button
          type="button"
          className="min-h-[44px] border-0 bg-transparent px-4 py-2 rounded-full cursor-pointer select-none text-sm font-medium text-chatbox-tint-brand"
          onClick={() => setShowLoadingLog(!showLoadingLog)}
        >
          {showLoadingLog ? t('隐藏启动日志') : t('查看启动日志')}
        </button>
      </div>
      {/* 倒叙展示，能够看到最新的日志 */}
      {showLoadingLog && (
        <pre className="whitespace-pre-wrap flex-1 w-full max-w-md overflow-y-auto m-0 p-2 text-xs text-chatbox-tint-secondary">
          {[...initLog].reverse().join('\n')}
        </pre>
      )}
    </div>
  )
}

// initializeApp执行时间少于1s的话，将不会看到log
const appRoot = ReactDOM.createRoot(document.getElementById('root') as HTMLElement)
let loadingRoot: ReturnType<typeof ReactDOM.createRoot> | undefined
const tid = setTimeout(() => {
  loadingRoot = ReactDOM.createRoot(document.getElementById('log-root') as HTMLElement)
  loadingRoot.render(
    <StrictMode>
      <ErrorBoundary>
        <InitPage />
      </ErrorBoundary>
    </StrictMode>
  )
  if (platform.type === 'mobile') {
    void SplashScreen.hide()
  }
}, 1000)

function stopLoadingPage() {
  clearTimeout(tid)
  loadingRoot?.unmount()
  loadingRoot = undefined
}

function hideSplashScreen(immediately = false) {
  if (platform.type === 'mobile') {
    void SplashScreen.hide()
  }

  const element = document.querySelector<HTMLElement>('.splash-screen')
  if (!element) return
  // Never block taps behind a fading splash screen, especially when OS animations are disabled.
  element.style.pointerEvents = 'none'
  if (immediately) {
    element.remove()
    return
  }

  let removed = false
  const removeOnce = () => {
    if (removed) return
    removed = true
    element.remove()
  }
  element.addEventListener('animationend', removeOnce, { once: true })
  // Guarantee cleanup even if prefers-reduced-motion or Android animator scale = 0 suppresses animationend.
  window.setTimeout(removeOnce, 600)
  element.classList.add('splash-screen-fade-out')
}

async function resetProtectedMobileSettings() {
  // Recovery is intentionally scoped to one row; chats and all other local data remain untouched.
  await platform.delStoreValue(StorageKey.Settings)
  window.location.reload()
}

async function renderProtectedSettingsRecovery() {
  stopLoadingPage()
  const preferredLanguage = getPreferredInitialLanguage()
  await ensureLocaleLoaded(preferredLanguage).catch(() => undefined)
  await i18n.changeLanguage(preferredLanguage).catch(() => undefined)
  appRoot.render(
    <StrictMode>
      <ProtectedSettingsRecovery onReset={resetProtectedMobileSettings} />
    </StrictMode>
  )
  hideSplashScreen(true)
}

function schedulePostPaintBackgroundWork(autoUpdate: boolean, enabledFeatureIds: ReadonlySet<string>) {
  // Run non-first-paint feature lifecycle initializers in parallel right after first paint
  // instead of serially blocking initial React mount (and keep `builtin-lifecycles` -> `ai` off cold-start entry).
  window.setTimeout(() => {
    void ensureBuiltinFeatureLifecyclesRegistered()
      .then(() => runFeatureInit(enabledFeatureIds))
      .catch((error) => log.warn('Deferred feature lifecycle init failed:', error))
  }, 0)

  // Defer non-critical background jobs & gallery stylesheet until after first paint so cold start stays instant.
  scheduleIdleTask(() => {
    void import('photoswipe/dist/photoswipe.css')
    void import('./setup/token_estimation_init')
    void import('./setup/mcp_bootstrap')
    if (platform.type === 'mobile') {
      initUpdateListeners()
      scheduleStartupUpdateCheck(autoUpdate)
    }
  }, 600)

  // Defer heavier storage scans (orphan blob cleanup, RAG attachment maintenance, storage persistence)
  // well past initial interaction so SQLite/IndexedDB never contend with active session hydration.
  window.setTimeout(() => {
    scheduleIdleTask(() => {
      void import('./setup/storage_clear')
      if (platform.type === 'mobile') {
        void import('./setup/session_attachment_rag_maintenance')
          .then(({ initSessionAttachmentRagMaintenance }) => initSessionAttachmentRagMaintenance())
          .catch((error) => log.warn('Failed to initialize session attachment RAG maintenance:', error))
      }
      if (window.navigator.storage) {
        void navigator.storage.persisted().then((persisted) => {
          if (!persisted) {
            void navigator.storage.persist()
          }
        })
      }
    }, 2000)
  }, 1500)
}

async function startApp() {
  // Prefetch only the cached/system active single locale in parallel with SQLite settings hydration.
  const preferredLanguage = getPreferredInitialLanguage()
  const initialLocaleLoad = ensureLocaleLoaded(preferredLanguage).catch((error) => {
    log.warn('Failed to preload initial language bundle:', error)
  })

  // Probe before Zustand hydration, which does not expose storage failures to its completion listener.
  // Run the read-only probe in parallel with storage migration checks to avoid a serial cold-start waterfall.
  if (platform.type === 'mobile') {
    const [settingsProbe, migrationResult] = await Promise.all([
      platform.getStoreValue(StorageKey.Settings),
      initializeApp(),
    ])
    if (!migrationResult.migrated) {
      primeSettingsStoreHydrationSnapshot(settingsProbe)
    }
  } else {
    await initializeApp()
  }
  stopLoadingPage()

  // Hydrate all startup stores in parallel; tolerate non-critical secondary store failures cleanly.
  // Android mobile does not use upstream Chatbox cloud auth, so skip cold-start hydration there.
  const secondaryHydrations: Promise<unknown>[] = [
    initLastUsedModelStore(),
    initOnboardingStore(),
    initRecentDirectoriesStore(),
  ]
  if (platform.type !== 'mobile') {
    secondaryHydrations.push(import('./stores/authInfoStore').then(({ initAuthInfoStore }) => initAuthInfoStore()))
  }
  const [settingsResult, secondaryStoreResults] = await Promise.all([
    initSettingsStore().then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (reason: unknown) => ({ status: 'rejected' as const, reason })
    ),
    Promise.allSettled(secondaryHydrations),
  ])
  for (const result of secondaryStoreResults) {
    if (result.status === 'rejected') {
      log.warn('Secondary store hydration failed during startup:', result.reason)
    }
  }
  let settings = settingsStore.getState().getSettings()
  if (settingsResult.status === 'fulfilled') {
    settings = settingsResult.value
  } else {
    if (platform.type === 'mobile' && isProtectedMobileSettingsError(settingsResult.reason)) {
      throw settingsResult.reason
    }
    log.error('Settings store hydration failed, continuing with defaults:', settingsResult.reason)
    Sentry.captureException(settingsResult.reason)
  }

  registerBuiltinFeatures()
  const initiallyEnabledFeatures = getDesiredFeatureIds(undefined, settings.featureOverrides)
  runNativeFeatureSelfCheck(initiallyEnabledFeatures)
  const enabledFeatureIds = getEnabledFeatureIds(undefined, settings.featureOverrides)

  await initialLocaleLoad
  const targetLanguage = settings.language || preferredLanguage
  if (targetLanguage && (i18n.language !== targetLanguage || !i18n.hasResourceBundle(targetLanguage, 'translation'))) {
    await ensureLocaleLoaded(targetLanguage).catch((error) => {
      log.warn('Failed to load initial language bundle:', error)
    })
    await i18n.changeLanguage(targetLanguage).catch((error) => {
      log.warn('Failed to switch initial language:', error)
    })
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void ensureBuiltinFeatureLifecyclesRegistered()
        .then(() => runFeatureAppResume(getEnabledFeatureIds()))
        .catch((error) => log.warn('Feature resume lifecycle failed:', error))
    }
  })
  // Cleanup is intentionally not captured — listeners persist for the app lifetime

  // 初始化完成，可以开始渲染
  appRoot.render(
    <StrictMode>
      <ErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </ErrorBoundary>
    </StrictMode>
  )

  hideSplashScreen()
  schedulePostPaintBackgroundWork(settings.autoUpdate, enabledFeatureIds)

  if (platform.type === 'mobile') {
    // Let the router mount approval surfaces before replaying interrupted Agent rounds.
    window.setTimeout(() => {
      void import('./stores/taskSessionActions')
        .then(({ recoverInterruptedAgentRuns }) => recoverInterruptedAgentRuns())
        .catch((error) => log.error('Agent recovery failed:', error))
    }, 750)
  }
}

void startApp().catch((error: unknown) => {
  if (platform.type === 'mobile' && isProtectedMobileSettingsError(error)) {
    void renderProtectedSettingsRecovery()
    return
  }

  stopLoadingPage()
  hideSplashScreen(true)
  // Preserve the existing generic startup-error path for desktop and unrelated mobile failures.
  Sentry.captureException(error)
  log.error('initializeApp error', error)
})

// If you want to start measuring performance in your app, pass a function
// to log results (for example: reportWebVitals(console.log))
// or send to an analytics endpoint. Learn more: https://bit.ly/CRA-vitals
reportWebVitals()
