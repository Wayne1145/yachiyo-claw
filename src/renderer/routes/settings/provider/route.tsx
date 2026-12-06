import { SystemProviders } from '@shared/defaults'
import type { ModelProviderEnum, ProviderInfo, ProviderSettings } from '@shared/types'
import { createFileRoute, Outlet, useNavigate, useRouterState } from '@tanstack/react-router'
import { zodValidator } from '@tanstack/zod-adapter'
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { ProviderList } from '@/components/settings/provider/ProviderList'
import ProviderSpotlight, { providerSpotlight } from '@/components/settings/provider/ProviderSpotlight'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import { useProviderImport } from '@/hooks/useProviderImport'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import useVersion from '@/hooks/useVersion'
import { normalizeAndroidShellPathname } from '@/mobile/android-app-shell'
import { consumePendingProviderImport, MOBILE_PROVIDER_IMPORT_MARKER } from '@/platform/mobile_deep_link'
import { useSettingsStore } from '@/stores/settingsStore'
import { add as addToast } from '@/stores/toastActions'
import { decodeBase64 } from '@/utils/base64'
import { parseProviderFromJson } from '@/utils/provider-config'

const AddProviderModal = lazy(() =>
  import('@/components/settings/provider/AddProviderModal').then((module) => ({
    default: module.AddProviderModal,
  }))
)
const ImportProviderModal = lazy(() =>
  import('@/components/settings/provider/ImportProviderModal').then((module) => ({
    default: module.ImportProviderModal,
  }))
)

const searchSchema = z.object({
  import: z.string().optional(), // base64 encoded config
  custom: z.boolean().optional(),
})

export const Route = createFileRoute('/settings/provider')({
  component: RouteComponent,
  validateSearch: zodValidator(searchSchema),
})

function RouteComponent() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const isSmallScreen = useIsSmallScreen()
  const inAndroidAppShell = useInAndroidAppShell()
  const useSingleColumnLayout = isSmallScreen || inAndroidAppShell
  const routerState = useRouterState()
  const customProviders = useSettingsStore((state) => state.customProviders)
  const providersMap = useSettingsStore((state) => state.providers)
  const { isExceeded } = useVersion()

  const providers = useMemo<ProviderInfo[]>(() => {
    const systemProviders = SystemProviders().filter(
      (p) =>
        p.id !== 'chatbox-ai' &&
        p.id !== 'chatgpt-account' &&
        !(isExceeded && p.name.toLocaleLowerCase().match(/openai|claude|gemini/i)) &&
        !(inAndroidAppShell && p.id === 'yachiyo')
    )
    // The Android settings home owns the dedicated Yachiyo API entry.
    const yachiyo = systemProviders.find((p) => p.id === 'yachiyo')
    const others = systemProviders.filter((p) => p.id !== 'yachiyo')
    return [...(yachiyo ? [yachiyo] : []), ...others, ...(customProviders || [])].map((p) => ({
      ...p,
      ...(providersMap?.[p.id] || {}),
    }))
  }, [customProviders, inAndroidAppShell, isExceeded, providersMap])

  const allSystemProviders = useMemo(() => {
    return providers.filter((p) => !p.isCustom)
  }, [providers])

  const [newProviderModalOpened, setNewProviderModalOpened] = useState(false)

  const handleOpenSpotlight = useCallback(() => {
    providerSpotlight.open()
  }, [])

  const handleAddCustomProvider = useCallback(() => {
    setNewProviderModalOpened(true)
  }, [])

  const handleSelectProvider = useCallback(
    (providerId: string) => {
      navigate({
        to: '/settings/provider/$providerId',
        params: { providerId },
      })
    },
    [navigate]
  )

  // Import hook
  const {
    importModalOpened,
    setImportModalOpened,
    importedConfig,
    setImportedConfig,
    importError,
    setImportError,
    isImporting,
    existingProvider,
    checkExistingProvider,
    handleClipboardImport,
    handleCancelImport,
  } = useProviderImport(providers)

  const searchParams = Route.useSearch()

  // Show toast for import errors
  useEffect(() => {
    if (importError) {
      addToast(`${t('Import Error')}: ${importError}`)
      setImportError(null) // Clear the error after showing toast
    }
  }, [importError, t, setImportError])

  useEffect(() => {
    if (searchParams.custom) {
      setNewProviderModalOpened(true)
      navigate({
        to: '/settings/provider',
        search: (prev) => {
          const next = { ...prev }
          delete next.custom
          return next
        },
        replace: true,
      })
    }
  }, [searchParams.custom, navigate])
  // Handle deep link import
  const [deepLinkConfig, setDeepLinkConfig] = useState<
    ProviderInfo | (ProviderSettings & { id: ModelProviderEnum }) | null
  >(null)

  useEffect(() => {
    if (searchParams.import) {
      const encodedConfig =
        searchParams.import === MOBILE_PROVIDER_IMPORT_MARKER ? consumePendingProviderImport() : searchParams.import

      // A second StrictMode effect may observe the marker after its one-time value was consumed.
      if (!encodedConfig) {
        return
      }

      try {
        const decoded = decodeBase64(encodedConfig)
        setDeepLinkConfig(parseProviderFromJson(decoded) || null)
      } catch {
        console.error('Failed to parse deep link config')
        setImportError(t('Invalid deep link config format'))
        setDeepLinkConfig(null)
      } finally {
        // 暂时禁用了，会导致页面路径不对，获取不到assets
        // 保证移动端能够后退到settings页面
        // window.history.replaceState(null, '', '/settings')
        navigate({
          to: '/settings/provider',
          search: {},
          replace: true,
        })
      }
    }
  }, [searchParams.import, setImportError, t, navigate])

  useEffect(() => {
    if (deepLinkConfig) {
      checkExistingProvider(deepLinkConfig.id)
      setImportedConfig(deepLinkConfig)
      setImportModalOpened(true)
    }
  }, [deepLinkConfig, checkExistingProvider, setImportedConfig, setImportModalOpened])

  const handleImportModalClose = () => {
    handleCancelImport()
    setDeepLinkConfig(null)
  }

  const isProviderRoot = normalizeAndroidShellPathname(routerState.location.pathname) === '/settings/provider'

  return (
    <div className="settings-provider-layout">
      {(!useSingleColumnLayout || isProviderRoot) && (
        <ProviderList providers={providers} onAddProvider={handleOpenSpotlight} />
      )}
      {!(useSingleColumnLayout && isProviderRoot) && (
        <div className="settings-provider-content">
          <Outlet />
        </div>
      )}

      <Suspense fallback={null}>
        {newProviderModalOpened && (
          <AddProviderModal opened={newProviderModalOpened} onClose={() => setNewProviderModalOpened(false)} />
        )}
        {importModalOpened && (
          <ImportProviderModal
            opened={importModalOpened}
            onClose={handleImportModalClose}
            importedConfig={importedConfig}
            existingProvider={existingProvider}
          />
        )}
      </Suspense>

      <ProviderSpotlight
        allSystemProviders={allSystemProviders}
        onSelectProvider={handleSelectProvider}
        onAddCustomProvider={handleAddCustomProvider}
        onImportProvider={handleClipboardImport}
        isImporting={isImporting}
      />
    </div>
  )
}
