import { YACHIYO_API_HOST, YACHIYO_DEFAULT_MODEL } from '@shared/providers/definitions/yachiyo'
import { normalizeYachiyoModels, selectYachiyoChatModelId } from '@shared/providers/definitions/yachiyo-models'
import { ModelProviderEnum, type ProviderModelInfo, type Settings } from '@shared/types'
import { registerBuiltinFeatureUi } from '@/features/builtin-feature-ui'
import { registerBuiltinFeatures } from '@/features/builtin-features'
import { getEnabledFeatureIds } from '@/features/feature-runtime'
import { findFeatureTabForPath, getEnabledTabs, getOwnedRoutes, routeMatchesFeaturePath } from '@/features/ui-registry'
import { settingsStore } from '@/stores/settingsStore'

export const YACHIYO_API_PROVIDER_ID = ModelProviderEnum.Yachiyo
export { YACHIYO_API_HOST as YACHIYO_API_BASE_URL, YACHIYO_DEFAULT_MODEL as YACHIYO_DEFAULT_MODEL_ID }

export type AndroidShellTab = 'chat' | 'settings' | (string & {})
export type AndroidShellWorkspaceView = 'tasks' | 'about' | 'settings' | 'route'
export type AndroidShellBackAction = 'chat' | 'settings' | 'minimize'

type AndroidShellSettings = Pick<Settings, 'customProviders' | 'defaultChatModel' | 'licenseKey' | 'providers'>

function androidFeatureEnvironment(overrides = settingsStore.getState().featureOverrides) {
  return { platform: 'android' as const, enabledFeatureIds: getEnabledFeatureIds('android', overrides) }
}

const CORE_ANDROID_SETTINGS_ROUTES = [
  '/settings/provider',
  '/settings/default-models',
  '/settings/downloads',
  '/settings/usage',
  '/settings/platform-accounts',
  '/settings/realtime',
  '/settings/themes',
  '/settings/features',
  '/settings/chat',
  '/settings/general',
  '/settings/document-parser',
  '/settings/hotkeys',
  '/settings/plugin-runtime-test',
] as const

export function normalizeAndroidShellPathname(pathname: string): string {
  const trimmed = pathname.trim()
  if (!trimmed) return '/'
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] || '/'
  const normalized = withoutQuery.length > 1 ? withoutQuery.replace(/\/+$/, '') : withoutQuery
  return normalized || '/'
}

export function shouldUseAndroidAppShell(platformType: string, buildPlatform: string): boolean {
  // Browser previews use web storage and transports while rendering the Android UI.
  return (platformType === 'mobile' || platformType === 'web') && buildPlatform === 'android'
}

export function resolveAndroidShellTab(pathname: string, workspaceTab?: 'tasks'): AndroidShellTab {
  if (workspaceTab) return workspaceTab
  const normalizedPath = normalizeAndroidShellPathname(pathname)
  if (normalizedPath === '/about' || normalizedPath === '/settings' || normalizedPath.startsWith('/settings/')) {
    return 'settings'
  }
  registerBuiltinFeatures()
  registerBuiltinFeatureUi()
  return findFeatureTabForPath(normalizedPath, androidFeatureEnvironment())?.id ?? 'chat'
}

export function resolveAndroidShellWorkspaceView(pathname: string, workspaceTab?: 'tasks'): AndroidShellWorkspaceView {
  const normalizedPath = normalizeAndroidShellPathname(pathname)
  if (resolveAndroidShellTab(normalizedPath, workspaceTab) === 'tasks') return 'tasks'
  if (normalizedPath === '/about') return 'about'
  if (normalizedPath === '/settings') return 'settings'
  return 'route'
}

export function resolveAndroidShellBackAction(pathname: string): AndroidShellBackAction {
  const normalizedPath = normalizeAndroidShellPathname(pathname)
  if (normalizedPath === '/about' || normalizedPath.startsWith('/settings/')) return 'settings'
  if (normalizedPath === '/settings') return 'chat'
  if (normalizedPath.startsWith('/plugin/')) return 'chat'
  registerBuiltinFeatures()
  registerBuiltinFeatureUi()
  const tab = findFeatureTabForPath(normalizedPath, androidFeatureEnvironment())
  if (tab && tab.id !== 'chat') return 'chat'
  return 'minimize'
}

export function resolveAndroidShellParentPath(pathname: string): string | undefined {
  const normalizedPath = normalizeAndroidShellPathname(pathname)
  // On Android, Yachiyo API is a top-level destination in Settings Home and is hidden from /settings/provider.
  if (normalizedPath === '/settings/provider/yachiyo' || normalizedPath.startsWith('/settings/provider/yachiyo/')) {
    return '/settings'
  }
  const providerDetail = normalizedPath.match(/^\/settings\/provider\/[^/]+(?:\/.*)?$/)
  if (providerDetail) return '/settings/provider'

  const pluginChild = normalizedPath.match(/^\/plugin\/([^/]+)\/.+$/)
  if (pluginChild?.[1]) return `/plugin/${pluginChild[1]}`
  if (/^\/plugin\/[^/]+$/.test(normalizedPath)) return '/settings/plugins'

  if (normalizedPath !== '/settings' && normalizedPath.startsWith('/settings/')) return '/settings'
  if (normalizedPath === '/about') return '/settings'
  return undefined
}

export function resolveSettingsBackTarget(
  pathname: string,
  options: { isSmallScreen: boolean; inAndroidAppShell: boolean }
): string | undefined {
  const normalizedPath = normalizeAndroidShellPathname(pathname)
  if (normalizedPath === '/settings') return undefined
  if (options.inAndroidAppShell) return resolveAndroidShellParentPath(normalizedPath)
  const isProviderDetail = /^\/settings\/provider\/[^/]+(?:\/.*)?$/.test(normalizedPath)
  if (isProviderDetail) {
    // Desktop split-pane auto-redirects /settings/provider to /settings/provider/openai,
    // so stepping back to /settings/provider on wide screens would bounce straight back into the detail page.
    return options.isSmallScreen ? '/settings/provider' : '/settings'
  }
  if (normalizedPath.startsWith('/settings/') || normalizedPath === '/about') return '/settings'
  return undefined
}

export function isAllowedAndroidShellPath(pathname: string): boolean {
  const normalizedPath = normalizeAndroidShellPathname(pathname)
  const corePath =
    normalizedPath === '/' ||
    normalizedPath === '/about' ||
    normalizedPath === '/task' ||
    normalizedPath.startsWith('/task/') ||
    normalizedPath.startsWith('/session/') ||
    normalizedPath === '/settings' ||
    CORE_ANDROID_SETTINGS_ROUTES.some((route) => normalizedPath === route || normalizedPath.startsWith(`${route}/`))
  if (corePath) return true
  registerBuiltinFeatures()
  registerBuiltinFeatureUi()
  return getOwnedRoutes(androidFeatureEnvironment()).some((route) => routeMatchesFeaturePath(normalizedPath, route))
}

export function getAndroidShellTabs(overrides?: Readonly<Record<string, boolean>>) {
  registerBuiltinFeatures()
  registerBuiltinFeatureUi()
  return getEnabledTabs(androidFeatureEnvironment(overrides))
}

export function hasConfiguredModelProvider(
  settings: Pick<Settings, 'customProviders' | 'licenseKey' | 'providers'>
): boolean {
  if (settings.licenseKey?.trim()) return true
  const customProviderIds = new Set(settings.customProviders?.map((provider) => provider.id) || [])

  return Object.entries(settings.providers || {}).some(([providerId, provider]) => {
    if (customProviderIds.has(providerId)) return Boolean(provider.models?.length)
    if (provider.apiKey?.trim() || provider.oauth?.accessToken?.trim()) return true
    if (provider.accessKey?.trim() && provider.secretKey?.trim()) return true
    return (
      (providerId === ModelProviderEnum.Local ||
        providerId === ModelProviderEnum.ChatGPTAccount ||
        providerId === ModelProviderEnum.Ollama ||
        providerId === ModelProviderEnum.LMStudio) &&
      Boolean(provider.models?.length)
    )
  })
}

export function createYachiyoApiSettingsPatch(
  settings: AndroidShellSettings,
  apiKey: string,
  models?: ProviderModelInfo[]
): Partial<Settings> {
  const normalizedApiKey = apiKey.trim()
  if (!normalizedApiKey) {
    throw new Error('api_key_required')
  }

  const existingSettings = settings.providers?.[ModelProviderEnum.Yachiyo]
  const providerModels =
    models &&
    normalizeYachiyoModels(models).map((model) => {
      const previousModel = existingSettings?.models?.find((candidate) => candidate.modelId === model.modelId)
      return previousModel ? { ...previousModel, ...model } : model
    })

  return {
    providers: {
      ...(settings.providers || {}),
      [ModelProviderEnum.Yachiyo]: {
        ...existingSettings,
        apiKey: normalizedApiKey,
        apiHost: YACHIYO_API_HOST,
        apiPath: '/chat/completions',
        activeAuthMode: 'apikey',
        ...(providerModels ? { models: providerModels } : {}),
      },
    },
    defaultChatModel: {
      provider: ModelProviderEnum.Yachiyo,
      model: selectYachiyoChatModelId(
        providerModels || existingSettings?.models || [],
        settings.defaultChatModel?.provider === ModelProviderEnum.Yachiyo ? settings.defaultChatModel.model : ''
      ),
    },
  }
}
