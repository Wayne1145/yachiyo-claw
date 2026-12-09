/** @vitest-environment jsdom */
import { MantineProvider } from '@mantine/core'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { useUpdateStore } from '@/stores/updateStore'
import { AndroidAboutWorkspace } from './AndroidWorkspaceHome'

const mocks = vi.hoisted(() => ({
  checkForUpdates: vi.fn(),
  requestInstallUpdate: vi.fn(),
  openUpdateInstallPermissionSettings: vi.fn(),
  retryUpdateAction: vi.fn(),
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

vi.mock('@/hooks/useVersion', () => ({
  default: () => ({ version: '0.0.31', needCheckUpdate: false }),
}))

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
  useUpdateStore.setState({
    status: 'idle',
    progress: 0,
    version: null,
    error: null,
    paused: false,
    dismissedVersion: null,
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
  it('triggers in-app checkForUpdates and clears dismissedVersion from idle state', () => {
    useUpdateStore.setState({ dismissedVersion: '0.0.32' })
    renderAbout()

    const checkBtn = screen.getByRole('button', { name: '检查更新' })
    fireEvent.click(checkBtn)

    expect(useUpdateStore.getState().dismissedVersion).toBeNull()
    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('reopens a previously dismissed update dialog when an update is available', () => {
    useUpdateStore.setState({
      status: 'available',
      version: '0.0.32',
      dismissedVersion: '0.0.32',
    })
    renderAbout()

    expect(screen.getByText('发现新版本 v0.0.32')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '查看更新' }))

    expect(useUpdateStore.getState().dismissedVersion).toBeNull()
  })

  it('shows live download progress bar and reopens dialog during background download', () => {
    useUpdateStore.setState({
      status: 'downloading',
      version: '0.0.32',
      progress: 42,
      dismissedVersion: '0.0.32',
    })
    renderAbout()

    expect(screen.getByText('正在下载 42%')).toBeTruthy()
    expect(screen.getByLabelText('更新下载进度')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '查看进度' }))
    expect(useUpdateStore.getState().dismissedVersion).toBeNull()
  })

  it('triggers install when update package is downloaded and ready', () => {
    useUpdateStore.setState({
      status: 'downloaded',
      version: '0.0.32',
      progress: 100,
      dismissedVersion: '0.0.32',
    })
    renderAbout()

    expect(screen.getByText('已就绪 v0.0.32')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '安装更新' }))

    expect(useUpdateStore.getState().dismissedVersion).toBeNull()
    expect(mocks.requestInstallUpdate).toHaveBeenCalledTimes(1)
  })
})
