/** @vitest-environment jsdom */
import { MantineProvider } from '@mantine/core'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { settingsStore } from '@/stores/settingsStore'
import { useUpdateStore } from '@/stores/updateStore'
import { AndroidAboutWorkspace } from './AndroidWorkspaceHome'

const mocks = vi.hoisted(() => ({
  checkForUpdates: vi.fn(),
  requestInstallUpdate: vi.fn(),
  openUpdateInstallPermissionSettings: vi.fn(),
  retryUpdateAction: vi.fn(),
  switchUpdateDownloadSource: vi.fn(),
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, params?: Record<string, unknown>) =>
        params
          ? Object.entries(params).reduce((acc, [name, val]) => acc.replace(`{{${name}}}`, String(val)), key)
          : key,
    }),
  }
})

vi.mock('./AndroidScheduledTasks', () => ({ AndroidScheduledTasks: () => null }))
vi.mock('./AgentConfigurationPanel', () => ({ AgentConfigurationPanel: () => null }))
vi.mock('./AndroidWorkspaceDeliveryPanel', () => ({ AndroidWorkspaceDeliveryPanel: () => null }))
vi.mock('@/mobile/agent-broker', () => ({
  getAgentBackend: vi.fn(),
  getAgentWorkingDirectory: vi.fn(),
  getCachedRootCapability: vi.fn(),
  getRootCapability: vi.fn(),
  isAgentFullAccessEnabled: vi.fn(),
  setAgentFullAccessEnabled: vi.fn(),
  setAgentWorkingDirectory: vi.fn(),
}))
vi.mock('@/mobile/conversation-bridge', () => ({ openChatSessionAsAgent: vi.fn() }))
vi.mock('@/stores/sessionActions', () => ({ createEmpty: vi.fn() }))

vi.mock('@/stores/updateStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/updateStore')>()
  return {
    ...actual,
    checkForUpdates: mocks.checkForUpdates,
    requestInstallUpdate: mocks.requestInstallUpdate,
    openUpdateInstallPermissionSettings: mocks.openUpdateInstallPermissionSettings,
    retryUpdateAction: mocks.retryUpdateAction,
    switchUpdateDownloadSource: mocks.switchUpdateDownloadSource,
  }
})

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  settingsStore.setState({
    autoUpdate: true,
    autoDownloadUpdate: 'off',
  })
  useUpdateStore.setState({
    status: 'idle',
    progress: 0,
    version: null,
    error: null,
    paused: false,
    sourceMode: 'mirror',
    switchingSource: false,
    dismissedVersion: null,
    dialogOpen: false,
  })
})

afterEach(cleanup)

function renderAbout() {
  return render(
    <MantineProvider>
      <AndroidAboutWorkspace />
    </MantineProvider>
  )
}

describe('AndroidAboutWorkspace updater integration', () => {
  it('shows tap-to-check copy in idle state (never lies up-to-date) and triggers manual check', () => {
    useUpdateStore.setState({ dismissedVersion: '0.0.32' })
    renderAbout()

    expect(screen.getByText('点击检查更新')).toBeTruthy()
    expect(screen.queryByText('已是最新版本')).toBeNull()

    const updateRow = screen.getByRole('button', { name: '软件更新' })
    fireEvent.click(updateRow)

    expect(mocks.checkForUpdates).toHaveBeenCalledWith({ manual: true })
  })

  it('reopens a previously dismissed update dialog when an update is available', () => {
    useUpdateStore.setState({
      status: 'available',
      version: '0.0.32',
      dismissedVersion: '0.0.32',
      dialogOpen: false,
    })
    renderAbout()

    expect(screen.getByText('发现新版本 v0.0.32')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '软件更新' }))

    expect(useUpdateStore.getState().dismissedVersion).toBeNull()
    expect(useUpdateStore.getState().dialogOpen).toBe(true)
  })

  it('shows live download progress bar and reopens dialog during background download', () => {
    useUpdateStore.setState({
      status: 'downloading',
      version: '0.0.32',
      progress: 42,
      dismissedVersion: '0.0.32',
      dialogOpen: false,
    })
    renderAbout()

    expect(screen.getByText('正在下载 42%')).toBeTruthy()
    expect(screen.getByLabelText('更新下载进度')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '软件更新' }))
    expect(useUpdateStore.getState().dismissedVersion).toBeNull()
    expect(useUpdateStore.getState().dialogOpen).toBe(true)
  })

  it('triggers install directly without stacking the update modal when APK is ready', () => {
    useUpdateStore.setState({
      status: 'downloaded',
      version: '0.0.32',
      progress: 100,
      dismissedVersion: '0.0.32',
      dialogOpen: false,
    })
    renderAbout()

    expect(screen.getByText('已就绪 v0.0.32')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '软件更新' }))

    expect(mocks.requestInstallUpdate).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().dialogOpen).toBe(false)
  })

  it('persists autoUpdate toggle and autoDownloadUpdate preferences and marks self-owned rubber-band scroll container', () => {
    const { container } = renderAbout()

    const mainEl = container.querySelector('main.yachiyo-workspace')
    expect(mainEl?.getAttribute('data-yachiyo-rubberband-self')).toBe('true')

    const autoCheckSwitch = screen.getByRole('switch', { name: /启动时自动检查更新/ }) as HTMLInputElement
    expect(autoCheckSwitch.checked).toBe(true)
    fireEvent.click(autoCheckSwitch)
    expect(settingsStore.getState().autoUpdate).toBe(false)
  })
})
