/** @vitest-environment jsdom */
import { MantineProvider } from '@mantine/core'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import platform from '@/platform'
import { settingsStore } from '@/stores/settingsStore'
import { useUpdateStore } from '@/stores/updateStore'
import { DownloadsCenter } from './DownloadsCenter'

const mocks = vi.hoisted(() => ({
  checkForUpdates: vi.fn(),
  cancelStartupUpdateCheck: vi.fn(),
  requestInstallUpdate: vi.fn(),
  openUpdateInstallPermissionSettings: vi.fn(),
  retryUpdateAction: vi.fn(),
  switchUpdateDownloadSource: vi.fn(),
  refreshUpdateDownloadSource: vi.fn(),
  restorePendingInstall: vi.fn().mockResolvedValue(undefined),
  listTasks: vi.fn().mockResolvedValue({ tasks: [] }),
  getSettings: vi.fn().mockResolvedValue({
    threads: 4,
    maxConcurrentTasks: 2,
    speedLimitKbps: 0,
    githubMirror: true,
    proxyUrl: '',
  }),
  saveSettings: vi.fn().mockResolvedValue(undefined),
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

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => false,
    getPlatform: () => 'web',
  },
  registerPlugin: vi.fn(() => ({})),
}))

vi.mock('@/router', () => ({
  router: { navigate: vi.fn() },
}))

vi.mock('@/platform/native/yachiyo_downloads', () => ({
  yachiyoDownloadsNative: {
    listTasks: mocks.listTasks,
    getSettings: mocks.getSettings,
    saveSettings: mocks.saveSettings,
    pauseTask: vi.fn(),
    resumeTask: vi.fn(),
    cancelTask: vi.fn(),
    deleteTask: vi.fn(),
  },
}))

vi.mock('@/platform/native/yachiyo_model_manager', () => ({
  subscribeNativeModelProgress: vi.fn().mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) }),
  yachiyoModelManagerNative: {
    pauseDownload: vi.fn(),
    resumeDownload: vi.fn(),
    cancelDownload: vi.fn(),
    deleteModel: vi.fn(),
  },
}))

vi.mock('@/platform/native/yachiyo_sandbox', () => ({
  yachiyoSandboxNative: {
    pauseDownload: vi.fn(),
    resumeDownload: vi.fn(),
    cancelDownload: vi.fn(),
  },
}))

vi.mock('@/platform/native/yachiyo_update', () => ({
  yachiyoUpdateNative: {
    pauseDownload: vi.fn(),
    resumeDownload: vi.fn(),
    cancelDownload: vi.fn(),
  },
}))

vi.mock('@/stores/updateStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/updateStore')>()
  return {
    ...actual,
    checkForUpdates: mocks.checkForUpdates,
    cancelStartupUpdateCheck: mocks.cancelStartupUpdateCheck,
    requestInstallUpdate: mocks.requestInstallUpdate,
    openUpdateInstallPermissionSettings: mocks.openUpdateInstallPermissionSettings,
    retryUpdateAction: mocks.retryUpdateAction,
    switchUpdateDownloadSource: mocks.switchUpdateDownloadSource,
    refreshUpdateDownloadSource: mocks.refreshUpdateDownloadSource,
    restorePendingInstall: mocks.restorePendingInstall,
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
    sourceMode: 'auto',
    switchingSource: false,
    dismissedVersion: null,
    dialogOpen: false,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

function renderDownloads() {
  return render(
    <MantineProvider>
      <DownloadsCenter />
    </MantineProvider>
  )
}

describe('DownloadsCenter Software Update section (#645)', () => {
  it('triggers manual update check in idle state and never fakes up-to-date', () => {
    renderDownloads()

    expect(screen.getByTestId('downloads-software-update')).toBeTruthy()
    expect(screen.getByText('点击检查更新')).toBeTruthy()
    expect(screen.queryByText('已是最新版本')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '软件更新' }))
    expect(mocks.checkForUpdates).toHaveBeenCalledWith({ manual: true })
  })

  it('reopens dismissed available update dialog and shows live progress while downloading', () => {
    useUpdateStore.setState({
      status: 'available',
      version: '0.0.34',
      dismissedVersion: '0.0.34',
      dialogOpen: false,
    })
    const { rerender } = renderDownloads()

    expect(screen.getByText('发现新版本 v0.0.34')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '软件更新' }))
    expect(useUpdateStore.getState().dialogOpen).toBe(true)
    expect(useUpdateStore.getState().dismissedVersion).toBeNull()

    useUpdateStore.setState({
      status: 'downloading',
      version: '0.0.34',
      progress: 42,
      dialogOpen: false,
    })
    rerender(
      <MantineProvider>
        <DownloadsCenter />
      </MantineProvider>
    )
    expect(screen.getByText('正在下载 42%')).toBeTruthy()
    expect(screen.getByLabelText('更新下载进度')).toBeTruthy()
  })

  it('triggers direct install when downloaded and cancels startup check when autoUpdate is disabled', async () => {
    useUpdateStore.setState({
      status: 'downloaded',
      version: '0.0.34',
      progress: 100,
    })
    renderDownloads()

    fireEvent.click(screen.getByRole('button', { name: '软件更新' }))
    expect(mocks.requestInstallUpdate).toHaveBeenCalledTimes(1)

    const autoCheckSwitch = screen.getByRole('switch', { name: /启动时自动检查更新/ }) as HTMLInputElement
    expect(autoCheckSwitch.checked).toBe(true)
    fireEvent.click(autoCheckSwitch)

    expect(settingsStore.getState().autoUpdate).toBe(false)
    expect(mocks.cancelStartupUpdateCheck).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(screen.getByText('请先开启「启动时自动检查更新」以启用后台自动下载。')).toBeTruthy()
    )
  })

  it('opens official GitHub Releases from the manual fallback row', () => {
    const openLinkSpy = vi.spyOn(platform, 'openLink').mockResolvedValue(undefined)
    renderDownloads()

    fireEvent.click(screen.getByRole('button', { name: 'GitHub Releases' }))
    expect(openLinkSpy).toHaveBeenCalledWith('https://github.com/Wayne1145/yachiyo-claw/releases')
  })
})
