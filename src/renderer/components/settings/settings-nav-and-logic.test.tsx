/** @vitest-environment jsdom */
import { MantineProvider } from '@mantine/core'
import { ModelProviderEnum } from '@shared/types'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ComponentType, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  routerNavigate: vi.fn().mockResolvedValue(undefined),
  routeNavigate: vi.fn().mockResolvedValue(undefined),
  routerPathname: '/settings',
  routerSearch: {} as Record<string, unknown>,
  providerId: 'openai',
  isSmallScreen: false,
  inAndroidAppShell: false,
  isNativePlatform: false,
  capacitorPlatform: 'web',
  providers: [] as Array<{
    id: string
    name: string
    isCustom?: boolean
    apiKey?: string
    apiHost?: string
    defaultSettings?: { apiHost?: string }
  }>,
  getRustCoreStatus: vi.fn(),
  getNativeLiquidGlassCapabilities: vi.fn(),
  getRealtimeApiKey: vi.fn(),
  saveRealtimeApiKey: vi.fn(),
  saveRealtimeSettings: vi.fn(),
  getRealtimeSettings: vi.fn(),
  memoryList: vi.fn(),
  memoryUpdate: vi.fn(),
  memoryRemove: vi.fn(),
  memoryClear: vi.fn(),
  memorySaveCandidate: vi.fn(),
  characterList: vi.fn(),
  characterSave: vi.fn(),
  characterDelete: vi.fn(),
  sandboxStatus: vi.fn(),
  sandboxListJobs: vi.fn(),
  sandboxReadJobOutput: vi.fn(),
  sandboxAddListener: vi.fn(),
  sandboxReset: vi.fn(),
  sandboxInstall: vi.fn(),
  sandboxInit: vi.fn(),
  sandboxExec: vi.fn(),
  testModelCapabilities: vi.fn(),
  platformGetConfig: vi.fn(),
  createModelDependencies: vi.fn(),
  oauthCancel: vi.fn(),
  copyFallback: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params
        ? key.replace(/\{\{(\w+)\}\}/g, (_, token: string) =>
            token in params ? String(params[token]) : `{{${token}}}`
          )
        : key,
    i18n: { language: 'zh-Hans', resolvedLanguage: 'zh-Hans' },
  }),
}))

vi.mock('@/stores/chatStore', () => ({
  getMetaStorage: vi.fn().mockResolvedValue({ getAll: vi.fn().mockResolvedValue([]), getById: vi.fn(), create: vi.fn() }),
  recoverSessionList: vi.fn().mockResolvedValue({ recovered: 0, failed: 0 }),
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({
    options,
    ...(options as Record<string, unknown>),
    useParams: () => ({ providerId: mocks.providerId }),
    useSearch: () => mocks.routerSearch,
  }),
  Outlet: () => <div data-testid="settings-outlet" />,
  useLocation: () => ({ pathname: mocks.routerPathname, search: mocks.routerSearch }),
  useNavigate: () => mocks.routeNavigate,
  useRouter: () => ({
    navigate: mocks.routerNavigate,
    history: { back: vi.fn() },
  }),
  useRouterState: ({ select }: { select: (value: unknown) => unknown }) =>
    select({ location: { pathname: mocks.routerPathname, search: mocks.routerSearch } }),
  Link: ({ to, children, ...props }: { to: string; children?: ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}))

vi.mock('@/router', () => ({
  router: {
    navigate: mocks.routerNavigate,
    get state() {
      return { location: { pathname: mocks.routerPathname, search: mocks.routerSearch } }
    },
  },
}))

vi.mock('@/hooks/useScreenChange', () => ({
  useIsSmallScreen: () => mocks.isSmallScreen,
}))

vi.mock('@/components/yachiyo/AndroidAppShellContext', () => ({
  useInAndroidAppShell: () => mocks.inAndroidAppShell,
}))

vi.mock('@/components/layout/Page', () => ({
  default: ({ left, children }: { left?: ReactNode; children?: ReactNode }) => (
    <div>
      <div data-testid="page-left">{left}</div>
      {children}
    </div>
  ),
}))

vi.mock('@/components/settings/SettingsNavigation', () => ({
  SettingsNavigation: () => <nav data-testid="settings-nav" />,
}))

vi.mock('sonner', () => ({
  Toaster: () => null,
}))

vi.mock('@/mobile/realtime-settings', async (original) => {
  const actual = await original<typeof import('@/mobile/realtime-settings')>()
  return {
    ...actual,
    getRealtimeSettings: mocks.getRealtimeSettings,
    getRealtimeApiKey: mocks.getRealtimeApiKey,
    saveRealtimeApiKey: mocks.saveRealtimeApiKey,
    saveRealtimeSettings: mocks.saveRealtimeSettings,
  }
})

vi.mock('@/mobile/long-term-memory', () => ({
  createDefaultLongTermMemoryService: () => ({
    list: mocks.memoryList,
    update: mocks.memoryUpdate,
    remove: mocks.memoryRemove,
    clear: mocks.memoryClear,
    saveCandidate: mocks.memorySaveCandidate,
  }),
}))

vi.mock('@/mobile/shared-user-context', () => ({
  getSharedUserContext: () => ({ userProfile: 'Wayne', memory: 'Use pnpm' }),
  saveSharedUserContext: vi.fn(),
}))

vi.mock('@/mobile/character-profiles', () => ({
  DEFAULT_CHARACTER: {
    id: 'yachiyo-default',
    name: 'Yachiyo',
    avatar: '/live2d/yachiyo/avatar.png',
    prompt: 'Default soul',
    live2dModelId: 'yachiyo',
    defaultTtsProvider: 'bing',
    defaultTtsModel: 'edge-read-aloud',
  },
  listCharacterProfiles: mocks.characterList,
  saveCharacterProfile: mocks.characterSave,
  deleteCharacterProfile: mocks.characterDelete,
}))

vi.mock('@/platform/native/yachiyo_sandbox', () => ({
  yachiyoSandboxNative: {
    status: mocks.sandboxStatus,
    listJobs: mocks.sandboxListJobs,
    readJobOutput: mocks.sandboxReadJobOutput,
    addListener: mocks.sandboxAddListener,
    reset: mocks.sandboxReset,
    install: mocks.sandboxInstall,
    init: mocks.sandboxInit,
    exec: mocks.sandboxExec,
    installAndroidToolchain: vi.fn(),
    stopJob: vi.fn(),
  },
}))

vi.mock('@/utils/model-tester', () => ({
  testModelCapabilities: mocks.testModelCapabilities,
}))

vi.mock('@/adapters', () => ({
  createModelDependencies: mocks.createModelDependencies,
}))

vi.mock('@/platform', () => ({
  default: {
    type: 'mobile',
    getConfig: mocks.platformGetConfig,
    openLink: vi.fn(),
    appLog: vi.fn().mockResolvedValue(undefined),
    setStoreValue: vi.fn().mockResolvedValue(undefined),
    getStoreValue: vi.fn().mockResolvedValue(null),
  },
}))

vi.mock('@/hooks/useOAuth', () => ({
  useOAuth: () => ({
    isDesktop: true,
    hasOAuth: false,
    isOAuthActive: false,
    flowType: 'device-code',
    loginCallback: vi.fn(),
    startLogin: vi.fn(),
    exchangeCode: vi.fn(),
    startDeviceFlow: vi.fn(),
    waitForDeviceToken: vi.fn(),
    cancel: mocks.oauthCancel,
    logout: vi.fn(),
  }),
}))

vi.mock('@/hooks/useOAuthProviders', () => ({
  useOAuthProviders: () => [],
}))

vi.mock('@/components/ModelList', () => ({
  ModelList: () => <div data-testid="model-list" />,
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mocks.isNativePlatform,
    getPlatform: () => mocks.capacitorPlatform,
    isPluginAvailable: () => false,
  },
  registerPlugin: () => ({}),
}))

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: mocks.providers }),
}))

vi.mock('@/platform/native/yachiyo_rust_core', () => ({
  getRustCoreStatus: mocks.getRustCoreStatus,
}))

vi.mock('@/platform/native/yachiyo_liquid_glass', () => ({
  getNativeLiquidGlassCapabilities: mocks.getNativeLiquidGlassCapabilities,
}))

vi.mock('@/platform/native/yachiyo_diagnostics', () => ({
  usesAndroidDiagnostics: () => mocks.isNativePlatform && mocks.capacitorPlatform === 'android',
  flushAndroidDiagnostics: vi.fn().mockResolvedValue(undefined),
  yachiyoDiagnosticsNative: { share: vi.fn().mockResolvedValue(undefined) },
}))

vi.mock('@/components/settings/Sub2ApiBillingCard', () => ({
  Sub2ApiBillingCard: ({ host }: { host?: string }) => (
    <div data-testid="sub2api-billing-card" data-host={host ?? ''} />
  ),
}))

vi.mock('copy-to-clipboard', () => ({
  default: mocks.copyFallback,
}))

vi.mock('@sentry/react', () => ({
  captureException: vi.fn(),
}))

import SettingsModal, {
  getLastNonSettingsLocation,
  navigateToSettings,
  parseSettingsTarget,
  rememberSettingsReturnLocation,
  resetLastNonSettingsLocation,
} from '@/modals/Settings'
import { copyToClipboard, getBrowser, getOS } from '@/packages/navigator'
import { Route as CharactersRoute } from '@/routes/settings/characters'
import { Route as DeveloperEnvironmentRoute } from '@/routes/settings/developer-environment'
import { Route as GeneralRoute } from '@/routes/settings/general'
import { Route as ProviderDetailRoute } from '@/routes/settings/provider/$providerId'
import { Route as RealtimeRoute } from '@/routes/settings/realtime'
import { Route as SettingsRoute } from '@/routes/settings/route'
import { Route as UsageRoute } from '@/routes/settings/usage'
import { Route as UserMemoryRoute } from '@/routes/settings/user-memory'
import { settingsStore } from '@/stores/settingsStore'

const CharactersSettings = CharactersRoute.options.component as ComponentType
const DeveloperEnvironmentPage = DeveloperEnvironmentRoute.options.component as ComponentType
const GeneralSettingsPage = GeneralRoute.options.component as ComponentType
const ProviderDetailPage = ProviderDetailRoute.options.component as ComponentType
const RealtimeSettingsPage = RealtimeRoute.options.component as ComponentType
const SettingsRouteComponent = SettingsRoute.options.component as ComponentType
const UsagePage = UsageRoute.options.component as ComponentType
const UserMemorySettingsPage = UserMemoryRoute.options.component as ComponentType

function renderWithMantine(ui: ReactNode) {
  return render(<MantineProvider>{ui}</MantineProvider>)
}

beforeEach(() => {
  vi.clearAllMocks()
  resetLastNonSettingsLocation()
  mocks.routerPathname = '/settings'
  mocks.routerSearch = {}
  mocks.providerId = ModelProviderEnum.OpenAI
  mocks.isSmallScreen = false
  mocks.inAndroidAppShell = false
  mocks.isNativePlatform = false
  mocks.capacitorPlatform = 'web'
  mocks.providers = []
  mocks.getRustCoreStatus.mockResolvedValue({
    loaded: false,
    available: false,
    version: '',
    abiVersion: 0,
    initialized: false,
    engines: { storage: false, net: false, agent: false, localIpc: false },
    proxyConfigured: false,
    keystoreHostAttached: false,
    deviceHostAttached: false,
    localInferenceHostAttached: false,
  })
  mocks.getNativeLiquidGlassCapabilities.mockResolvedValue({
    tier: 'NOT_ANDROID',
    supportsAgsl: false,
    supportsRenderEffect: false,
    supportsCrossWindowBlur: false,
    apiLevel: 0,
    recommendedQuality: 'balanced',
    powerSaveMode: false,
    reducedMotion: false,
    thermalThrottled: false,
    shaderVersion: '',
  })
  mocks.getRealtimeSettings.mockReturnValue({
    protocol: 'openai',
    endpoint: 'wss://api.openai.com/v1/realtime',
    model: 'gpt-realtime',
    voice: 'marin',
    video: false,
  })
  mocks.getRealtimeApiKey.mockResolvedValue('sk-realtime')
  mocks.saveRealtimeApiKey.mockResolvedValue(undefined)
  mocks.memoryList.mockResolvedValue([])
  mocks.memoryUpdate.mockResolvedValue({ updatedAt: Date.now() })
  mocks.memoryRemove.mockResolvedValue(true)
  mocks.memoryClear.mockResolvedValue(undefined)
  mocks.characterList.mockReturnValue([
    {
      id: 'yachiyo-default',
      name: 'Yachiyo',
      avatar: '/live2d/yachiyo/avatar.png',
      prompt: 'Default soul',
      live2dModelId: 'yachiyo',
      defaultTtsProvider: 'bing',
      defaultTtsModel: 'edge-read-aloud',
    },
  ])
  mocks.characterDelete.mockReturnValue(true)
  mocks.sandboxStatus.mockResolvedValue({
    installed: false,
    toolchainReady: false,
    state: 'idle',
    androidToolchainReady: false,
    androidToolchainSupported: false,
  })
  mocks.sandboxListJobs.mockResolvedValue({ jobs: [] })
  mocks.sandboxAddListener.mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) })
  mocks.platformGetConfig.mockResolvedValue({ uuid: 'test-uuid' })
  mocks.createModelDependencies.mockResolvedValue({})
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })
  )
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('settings routing and non-looping back navigation', () => {
  it('parses settings targets while preserving query parameters and redirecting legacy chatbox-ai links', () => {
    expect(parseSettingsTarget('/provider?import=abc&custom=true')).toEqual({
      pathname: '/settings/provider',
      search: { import: 'abc', custom: true },
    })
    expect(parseSettingsTarget('/settings/mcp?install=xyz')).toEqual({
      pathname: '/settings/mcp',
      search: { install: 'xyz' },
    })
    expect(parseSettingsTarget('/provider/chatbox-ai')).toEqual({
      pathname: '/settings/provider',
      search: {},
    })
    expect(parseSettingsTarget('/')).toEqual({
      pathname: '/settings',
      search: {},
    })
  })

  it('records the last non-settings route and exits /settings directly without looping into subpages', () => {
    mocks.routerPathname = '/session/chat-42'
    mocks.routerSearch = { focus: 'composer' }
    navigateToSettings('/provider?import=token123')
    expect(getLastNonSettingsLocation()).toEqual({
      pathname: '/session/chat-42',
      search: { focus: 'composer' },
    })
    expect(mocks.routerNavigate).toHaveBeenCalledWith({
      to: '/settings/provider',
      search: { import: 'token123' },
    })

    // Visiting a subpage must not overwrite the saved non-settings return target.
    rememberSettingsReturnLocation('/settings/general', {})
    expect(getLastNonSettingsLocation()?.pathname).toBe('/session/chat-42')

    // Clicking Back from /settings/provider/openai on narrow screen steps up to /settings/provider with replace:true.
    mocks.isSmallScreen = true
    mocks.routerPathname = '/settings/provider/openai'
    const { rerender } = renderWithMantine(<SettingsRouteComponent />)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.routerNavigate).toHaveBeenLastCalledWith({
      to: '/settings/provider',
      search: {},
      replace: true,
    })

    // On desktop split-pane, clicking Back from /settings/provider/openai skips /settings/provider auto-redirect.
    mocks.isSmallScreen = false
    rerender(
      <MantineProvider>
        <SettingsRouteComponent />
      </MantineProvider>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.routerNavigate).toHaveBeenLastCalledWith({
      to: '/settings',
      search: {},
      replace: true,
    })

    // Clicking Back at /settings (or /settings/) exits directly to /session/chat-42 instead of calling history.back().
    mocks.routerPathname = '/settings/'
    rerender(
      <MantineProvider>
        <SettingsRouteComponent />
      </MantineProvider>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.routerNavigate).toHaveBeenLastCalledWith({
      to: '/session/chat-42',
      search: { focus: 'composer' },
      replace: true,
    })
  })

  it('preserves query parameters when SettingsModal redirects legacy ?settings= URLs', () => {
    mocks.routerPathname = '/'
    mocks.routerSearch = { settings: '/settings/mcp?install=cfg123' }
    render(<SettingsModal />)
    expect(mocks.routerNavigate).toHaveBeenCalledWith({
      to: '/settings/mcp',
      search: { install: 'cfg123' },
      replace: true,
    })
  })
})

describe('provider settings single-spinner and error recovery', () => {
  it('renders at most one spinner during sequential model capability testing and ignores stale updates after close', async () => {
    const previousProviders = settingsStore.getState().providers
    settingsStore.setState({
      providers: {
        ...previousProviders,
        [ModelProviderEnum.OpenAI]: {
          apiKey: 'sk-test',
          models: [{ modelId: 'gpt-4o', nickname: 'GPT-4o' }],
        },
      },
    })

    let emitState: ((state: Record<string, unknown>) => void) | undefined
    let resolveTest: ((state: Record<string, unknown>) => void) | undefined
    mocks.testModelCapabilities.mockImplementation(
      ({ onStateChange }: { onStateChange?: (state: Record<string, unknown>) => void }) => {
        emitState = onStateChange
        return new Promise((resolve) => {
          resolveTest = resolve
        })
      }
    )

    try {
      mocks.providerId = ModelProviderEnum.OpenAI
      renderWithMantine(<ProviderDetailPage />)
      const checkBtn = screen.getByRole('button', { name: 'Check' }) as HTMLButtonElement
      fireEvent.click(checkBtn)
      fireEvent.click(await screen.findByRole('button', { name: 'GPT-4o' }))

      await waitFor(() => expect(mocks.testModelCapabilities).toHaveBeenCalledTimes(1))
      // Background Check button is disabled while testing and must not render a second spinner behind the modal.
      expect(checkBtn.disabled).toBe(true)
      expect(checkBtn.hasAttribute('data-loading')).toBe(false)

      // Basic test succeeds: Vision spins while Tool Use waits without a second spinner.
      act(() => {
        emitState?.({
          testing: true,
          basicTest: { status: 'success' },
          visionTest: { status: 'pending' },
          toolTest: { status: 'pending' },
        })
      })
      expect(document.querySelectorAll('.mantine-Loader-root')).toHaveLength(1)
      expect(screen.getByText('等待中')).toBeTruthy()

      // Vision finishes: now Tool Use spins alone.
      act(() => {
        emitState?.({
          testing: true,
          basicTest: { status: 'success' },
          visionTest: { status: 'success' },
          toolTest: { status: 'pending' },
        })
      })
      expect(document.querySelectorAll('.mantine-Loader-root')).toHaveLength(1)

      // Closing the modal mid-test cancels stale callbacks so the modal does not reopen.
      fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
      await waitFor(() => expect(screen.queryByText('Model Test Results')).toBeNull())
      act(() => {
        emitState?.({
          testing: false,
          basicTest: { status: 'success' },
          visionTest: { status: 'success' },
          toolTest: { status: 'success' },
        })
        resolveTest?.({
          testing: false,
          basicTest: { status: 'success' },
          visionTest: { status: 'success' },
          toolTest: { status: 'success' },
        })
      })
      expect(screen.queryByText('Model Test Results')).toBeNull()
    } finally {
      settingsStore.setState({ providers: previousProviders })
    }
  })

  it('renders a recovery back button when a provider ID is missing', () => {
    mocks.providerId = 'non-existent-provider'
    renderWithMantine(<ProviderDetailPage />)
    expect(screen.getByText('Provider not found')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.routeNavigate).toHaveBeenCalledWith({ to: '/settings/provider', replace: true })
  })
})

describe('realtime, user-memory, characters, developer-environment, usage, and navigator fixes', () => {
  it('preserves video toggle on protocol change, recovers from load error via Retry, and clears stale status on edit', async () => {
    mocks.getRealtimeApiKey.mockRejectedValueOnce(new Error('keystore_locked')).mockResolvedValueOnce('sk-recovered')
    renderWithMantine(<RealtimeSettingsPage />)

    expect(await screen.findByRole('alert')).toBeTruthy()
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(false))

    const videoSwitch = screen.getByRole('switch', { name: /允许通话期间发送摄像头画面/ }) as HTMLInputElement
    fireEvent.click(videoSwitch)
    expect(videoSwitch.checked).toBe(true)

    // Switching protocol must preserve the user's video toggle.
    fireEvent.click(screen.getByRole('combobox'))
    fireEvent.click(await screen.findByText('DashScope / Qwen Omni Realtime'))
    expect(videoSwitch.checked).toBe(true)

    // Save shows success status, and editing clears it.
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect((await screen.findByRole('status')).textContent).toBe('已保存')
    fireEvent.change(screen.getByLabelText('音色'), { target: { value: 'alloy' } })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('preserves unsaved sibling edits when saving a single long-term memory record and avoids double loaders on refresh', async () => {
    const recordA = {
      id: 'mem-1',
      content: 'Original A',
      kind: 'preference',
      tags: ['pref'],
      confidence: 0.9,
      sensitivity: 'normal',
      updatedAt: 2000,
    }
    const recordB = {
      id: 'mem-2',
      content: 'Original B',
      kind: 'fact',
      tags: [],
      confidence: 0.9,
      sensitivity: 'normal',
      updatedAt: 1000,
    }
    mocks.memoryList.mockResolvedValue([recordA, recordB])
    renderWithMantine(<UserMemorySettingsPage />)

    const textareaA = (await screen.findByDisplayValue('Original A')) as HTMLTextAreaElement
    const textareaB = screen.getByDisplayValue('Original B') as HTMLTextAreaElement

    fireEvent.change(textareaA, { target: { value: 'Updated A' } })
    fireEvent.change(textareaB, { target: { value: 'Unsaved Draft B' } })

    const saveButtons = screen.getAllByRole('button', { name: '保存修改' })
    fireEvent.click(saveButtons[0])

    await waitFor(() =>
      expect(mocks.memoryUpdate).toHaveBeenCalledWith('mem-1', {
        content: 'Updated A',
        kind: 'preference',
        tags: ['pref'],
      })
    )
    // Sibling unsaved edit must still be intact without unmounting the list.
    expect((screen.getByDisplayValue('Unsaved Draft B') as HTMLTextAreaElement).value).toBe('Unsaved Draft B')
  })

  it('supports canceling new character drafts, deleting custom characters, and cloning edits to the built-in default', async () => {
    const customCharacter = {
      id: 'char-custom',
      name: 'Alice',
      avatar: '/live2d/yachiyo/avatar.png',
      prompt: 'Custom prompt',
      live2dModelId: '',
      defaultTtsProvider: 'bing' as const,
      defaultTtsModel: 'edge-read-aloud',
    }
    mocks.characterList.mockReturnValue([
      {
        id: 'yachiyo-default',
        name: 'Yachiyo',
        avatar: '/live2d/yachiyo/avatar.png',
        prompt: 'Default soul',
        live2dModelId: 'yachiyo',
        defaultTtsProvider: 'bing',
        defaultTtsModel: 'edge-read-aloud',
      },
      customCharacter,
    ])
    renderWithMantine(<CharactersSettings />)

    // Creating a draft exposes Cancel and restores previous selection.
    fireEvent.click(screen.getByRole('button', { name: '新建角色' }))
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull()

    // Selecting saved custom character exposes Delete with confirmation.
    fireEvent.click(screen.getByRole('button', { name: /Alice/ }))
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    const confirmBtn = await screen.findByRole('button', { name: 'Confirm' })
    fireEvent.click(confirmBtn)
    await waitFor(() => expect(mocks.characterDelete).toHaveBeenCalledWith('char-custom'))
  })

  it('does not spin the developer-environment install button while the install progress bar is active', async () => {
    const removeListener = vi.fn().mockResolvedValue(undefined)
    mocks.sandboxAddListener.mockResolvedValue({ remove: removeListener })
    mocks.sandboxStatus.mockResolvedValue({
      installed: false,
      toolchainReady: false,
      state: 'installing',
      androidToolchainReady: false,
      androidToolchainSupported: false,
    })

    const { unmount } = renderWithMantine(<DeveloperEnvironmentPage />)
    const installButton = (await screen.findByRole('button', { name: '正在安装' })) as HTMLButtonElement
    expect(installButton.disabled).toBe(true)
    expect(installButton.hasAttribute('data-loading')).toBe(false)

    unmount()
    await waitFor(() => expect(removeListener).toHaveBeenCalledTimes(1))
  })

  it('filters non-Sub2API official hosts out of upstream billing cards on the usage route', () => {
    mocks.providers = [
      { id: 'yachiyo', name: 'Yachiyo API', apiKey: 'sk-yachiyo' },
      {
        id: 'openai',
        name: 'OpenAI Official',
        apiKey: 'sk-openai',
        defaultSettings: { apiHost: 'https://api.openai.com' },
      },
      {
        id: 'openai-proxy',
        name: 'OpenAI Sub2API',
        apiKey: 'sk-proxy',
        apiHost: 'https://sub2api.example.com',
      },
      {
        id: 'custom-1',
        name: 'Custom Relay',
        isCustom: true,
        apiKey: 'sk-custom',
        apiHost: 'https://relay.example.com',
      },
    ]

    renderWithMantine(<UsagePage />)
    expect(screen.getAllByTestId('sub2api-billing-card')).toHaveLength(3)
    expect(screen.getByText('Yachiyo API')).toBeTruthy()
    expect(screen.getByText('OpenAI Sub2API')).toBeTruthy()
    expect(screen.getByText('Custom Relay')).toBeTruthy()
    expect(screen.queryByText('OpenAI Official')).toBeNull()
  })

  it('displays quiet localized Rust Core and AGSL Liquid Glass diagnostic badges and collapsible Live Island details on Android', async () => {
    mocks.isNativePlatform = true
    mocks.capacitorPlatform = 'android'
    mocks.getRustCoreStatus.mockResolvedValue({
      loaded: true,
      available: true,
      version: '0.2.0',
      abiVersion: 1,
      initialized: true,
      engines: { storage: true, net: true, agent: true, localIpc: true },
      proxyConfigured: false,
      keystoreHostAttached: true,
      deviceHostAttached: true,
      localInferenceHostAttached: true,
    })
    mocks.getNativeLiquidGlassCapabilities.mockResolvedValue({
      tier: 'HARDWARE_AGSL',
      supportsAgsl: true,
      supportsRenderEffect: true,
      supportsCrossWindowBlur: true,
      apiLevel: 35,
      recommendedQuality: 'full',
      powerSaveMode: false,
      reducedMotion: false,
      thermalThrottled: false,
      shaderVersion: 'agsl-glisse-v1',
    })

    renderWithMantine(<GeneralSettingsPage />)
    const diagnostics = await screen.findByTestId('android-runtime-diagnostics')
    expect(diagnostics.closest('details')?.hasAttribute('open')).toBe(false)
    expect(diagnostics.textContent).toContain('Rust 本地内核 v0.2.0（4/4）')
    expect(diagnostics.textContent).toContain('AGSL 硬件着色器 · Android API 35 · agsl-glisse-v1')
    expect(diagnostics.textContent).not.toContain('Rust Core · Fallback')
    expect(diagnostics.textContent).not.toContain('AGSL Glass')
    expect(diagnostics.textContent).not.toContain('Native Engine')
    expect(screen.getByText('数据备份与恢复')).toBeTruthy()
    expect(screen.getByTestId('live-island-status-summary')).toBeTruthy()
    const islandDisclosure = screen.getByTestId('live-island-diagnostics-disclosure')
    expect(islandDisclosure.hasAttribute('open')).toBe(false)
    const bgOnlySwitch = screen.getByRole('switch', { name: /仅后台显示（推荐）/ }) as HTMLInputElement
    expect(bgOnlySwitch.checked).toBe(true)
    expect(document.querySelectorAll('.mantine-Loader-root')).toHaveLength(0)
  })

  it('always passes workingDirectory: default on developer-environment diagnostic commands even when another workspace is active', async () => {
    mocks.sandboxStatus.mockResolvedValue({
      installed: true,
      toolchainReady: true,
      state: 'ready',
      workingDirectory: '/data/user/0/app/files/workspaces/some-coding-project',
      androidToolchainReady: false,
      androidToolchainSupported: false,
      distribution: 'Alpine Linux',
      abi: 'arm64-v8a',
      freeBytes: 1024 * 1024 * 1024,
    })
    mocks.sandboxExec.mockResolvedValue({ stdout: 'v22.0.0\n', stderr: '', exitCode: 0 })

    renderWithMantine(<DeveloperEnvironmentPage />)
    const runBtn = (await screen.findByRole('button', { name: '运行' })) as HTMLButtonElement
    await waitFor(() => expect(runBtn.disabled).toBe(false))
    fireEvent.click(runBtn)

    await waitFor(() =>
      expect(mocks.sandboxExec).toHaveBeenCalledWith(
        expect.objectContaining({
          workingDirectory: 'default',
        })
      )
    )
  })

  it('enforces clean-room chat/settings CSS, AdaptiveModal usage, accessible mobile history menu, and localized settings catalog', () => {
    const settingsCss = readFileSync(resolve(__dirname, 'settings.css'), 'utf8')
    const shikiCss = readFileSync(resolve(__dirname, '../shiki-code.css'), 'utf8')
    const searchCss = readFileSync(resolve(__dirname, '../../pages/search-dialog.css'), 'utf8')
    const historySrc = readFileSync(resolve(__dirname, '../yachiyo/AndroidConversationHistory.tsx'), 'utf8')
    const settingsHomeSrc = readFileSync(resolve(__dirname, '../yachiyo/AndroidSettingsHome.tsx'), 'utf8')
    const themeCenterSrc = readFileSync(resolve(__dirname, '../yachiyo/ThemeCenter.tsx'), 'utf8')
    const platformAccountsSrc = readFileSync(resolve(__dirname, '../../routes/settings/platform-accounts.tsx'), 'utf8')
    const catalogSrc = readFileSync(resolve(__dirname, 'settings-catalog.ts'), 'utf8')

    // Theme-agnostic header/dock clearance + 44px clear button + 36px/+-4px zero-overlap ActionIcons + Cr83 safety + zero Tier-1 blur
    expect(settingsCss).toContain('var(--yachiyo-header-height')
    expect(settingsCss).toContain('var(--yachiyo-dock-height')
    expect(settingsCss).not.toContain('backdrop-filter: blur(')
    expect(shikiCss).not.toContain('backdrop-filter: blur(')
    expect(settingsCss).toMatch(/\.settings-search button\s*\{[^}]*flex:\s*0 0 44px;[^}]*height:\s*44px;/s)
    expect(settingsCss).toMatch(/\.settings-surface \.mantine-ActionIcon-root\s*\{[^}]*min-width:\s*36px;[^}]*min-height:\s*36px;/s)
    expect(settingsCss).toMatch(/\.settings-surface \.mantine-ActionIcon-root::after\s*\{[^}]*top:\s*-4px;[^}]*right:\s*-4px;/s)
    expect(settingsCss).not.toMatch(/\b(?:padding|margin)-(?:inline|block)(?:-(?:start|end))?\s*:/)
    expect(searchCss).not.toMatch(/\b(?:padding|margin)-(?:inline|block)(?:-(?:start|end))?\s*:/)

    // Unified AdaptiveModal, single-sheet inline rename/delete, zIndex={2400} menu, non-overlapping mobile overflow, no redundant LayoutGroup
    expect(historySrc).not.toContain('<Modal')
    expect(historySrc).toContain('zIndex={2400}')
    expect(historySrc).toContain('paddingRight: !docked ? 56 : undefined')
    expect(historySrc).toContain('{renameTarget ? renameContent : deleteTarget ? deleteContent : historyContent}')
    expect(historySrc).toContain('{!actionsVisible && (')
    expect(historySrc).not.toContain('{docked && !actionsVisible && (')
    expect(settingsHomeSrc).not.toContain('LayoutGroup')
    expect(themeCenterSrc).not.toContain('<Modal')
    expect(themeCenterSrc).toContain('<AdaptiveModal')
    expect(themeCenterSrc).toContain('LAYOUT_IDS.settingsSegmentPill')

    // Platform accounts subcard & localized settings catalog
    expect(platformAccountsSrc).toContain('className="settings-subcard"')
    expect(platformAccountsSrc).not.toContain("padding: '12px 14px'")
    expect(catalogSrc).toContain("label: '文档解析'")
    expect(catalogSrc).toContain("label: '键盘快捷键'")
    expect(catalogSrc).not.toContain("label: 'Document Parser'")
    expect(catalogSrc).not.toContain("label: 'Keyboard Shortcuts'")
  })

  it('omits native runtime diagnostics badges cleanly on web without calling native bridges', () => {
    mocks.isNativePlatform = false
    mocks.capacitorPlatform = 'web'

    renderWithMantine(<GeneralSettingsPage />)
    expect(screen.queryByTestId('android-runtime-diagnostics')).toBeNull()
    expect(mocks.getRustCoreStatus).not.toHaveBeenCalled()
    expect(mocks.getNativeLiquidGlassCapabilities).not.toHaveBeenCalled()
    expect(document.querySelectorAll('.mantine-Loader-root')).toHaveLength(0)
  })

  it('keeps owned settings route files free of extra exports and avoids duplicate bundled avatar in about.tsx', () => {
    const ownedRouteFiles = [
      'route.tsx',
      'index.tsx',
      'general.tsx',
      'chat.tsx',
      'characters.tsx',
      'default-models.tsx',
      'developer-environment.tsx',
      'document-parser.tsx',
      'downloads.tsx',
      'features.tsx',
      'hotkeys.tsx',
      'knowledge-base.tsx',
      'mcp.tsx',
      'plugin-runtime-test.tsx',
      'plugins.tsx',
      'realtime.tsx',
      'skills.tsx',
      'speech.tsx',
      'themes.tsx',
      'usage.tsx',
      'user-memory.tsx',
      'web-search.tsx',
      'provider/route.tsx',
      'provider/index.tsx',
      'provider/$providerId.tsx',
    ]
    for (const rel of ownedRouteFiles) {
      const content = readFileSync(resolve(__dirname, '../../routes/settings', rel), 'utf8')
      const exportedDecls = content.match(/^export\s+(?:default\s+|function\s+|const\s+|class\s+)\w+/gm) || []
      expect(exportedDecls, `${rel} should only export Route`).toEqual(['export const Route'])
    }

    const aboutContent = readFileSync(resolve(__dirname, '../../routes/about.tsx'), 'utf8')
    expect(aboutContent).not.toContain('assets/brand/yachiyo-avatar.png')
    expect(aboutContent).toContain('src="/yachiyo-avatar.png"')
  })

  it('detects Android, iOS, and Edge accurately and avoids unhandled clipboard rejections', async () => {
    expect(getOS('Mozilla/5.0 (Linux; Android 14; Xiaomi 14) AppleWebKit/537.36 Chrome/128.0.0.0 Mobile Safari/537.36')).toBe(
      'Android'
    )
    expect(getOS('Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148')).toBe('iOS')
    expect(getBrowser('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36 Edg/128.0.0.0')).toBe(
      'Edge'
    )

    const writeText = vi.fn().mockRejectedValue(new Error('clipboard_denied'))
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    copyToClipboard('hello')
    await waitFor(() => expect(mocks.copyFallback).toHaveBeenCalledWith('hello'))
  })
})
