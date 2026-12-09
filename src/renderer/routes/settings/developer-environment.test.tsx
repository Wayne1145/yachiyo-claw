/** @vitest-environment jsdom */
import { MantineProvider } from '@mantine/core'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentType, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDevEnvironmentMode, setDevEnvironmentMode } from '@/mobile/dev-environment-mode'

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  ubuntuStatus: vi.fn(),
  install: vi.fn(),
  init: vi.fn(),
  exec: vi.fn(),
  kill: vi.fn(),
  installUbuntu: vi.fn(),
  removeUbuntu: vi.fn(),
  startUbuntuPluginJob: vi.fn(),
  queryJob: vi.fn(),
  readJobOutput: vi.fn(),
  stopJob: vi.fn(),
  listJobs: vi.fn(),
  reset: vi.fn(),
  installAndroidToolchain: vi.fn(),
  addListener: vi.fn(),
  toastAdd: vi.fn(),
  installedPlugins: [] as Array<{ manifest: { id: string; version: string } }>,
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

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({
    options,
    ...(options as Record<string, unknown>),
  }),
}))

vi.mock('@/components/settings/SettingsPage', () => ({
  SettingsPage: ({ title, description, children }: { title?: ReactNode; description?: ReactNode; children?: ReactNode }) => (
    <div>
      <h1>{title}</h1>
      <p>{description}</p>
      {children}
    </div>
  ),
  SettingsSection: ({
    title,
    description,
    action,
    children,
  }: {
    title?: ReactNode
    description?: ReactNode
    action?: ReactNode
    children?: ReactNode
  }) => (
    <section>
      <div>
        <h2>{title}</h2>
        {description && <p>{description}</p>}
        {action}
      </div>
      {children}
    </section>
  ),
}))

vi.mock('@/components/common/AdaptiveModal', () => {
  const AdaptiveModal = ({
    opened,
    title,
    children,
  }: {
    opened: boolean
    title?: ReactNode
    children?: ReactNode
  }) =>
    opened ? (
      <div role="dialog" aria-label={typeof title === 'string' ? title : 'dialog'}>
        {title && <h3>{title}</h3>}
        {children}
      </div>
    ) : null
  AdaptiveModal.Actions = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  return { AdaptiveModal }
})

vi.mock('@/components/AdaptiveSelect', () => ({
  AdaptiveSelect: ({
    label,
    value,
    onChange,
    data,
  }: {
    label?: ReactNode
    value?: string | null
    onChange?: (value: string | null) => void
    data?: Array<{ value: string; label: string }>
  }) => (
    <label>
      <span>{label}</span>
      <select
        aria-label={typeof label === 'string' ? label : 'mode-select'}
        value={value ?? ''}
        onChange={(event) => onChange?.(event.currentTarget.value)}
      >
        {(data ?? []).map((item) => (
          <option key={item.value} value={item.value}>
            {item.label}
          </option>
        ))}
      </select>
    </label>
  ),
}))

vi.mock('@/platform/native/yachiyo_sandbox', () => ({
  yachiyoSandboxNative: {
    status: mocks.status,
    ubuntuStatus: mocks.ubuntuStatus,
    install: mocks.install,
    init: mocks.init,
    exec: mocks.exec,
    kill: mocks.kill,
    installUbuntu: mocks.installUbuntu,
    removeUbuntu: mocks.removeUbuntu,
    startUbuntuPluginJob: mocks.startUbuntuPluginJob,
    queryJob: mocks.queryJob,
    readJobOutput: mocks.readJobOutput,
    stopJob: mocks.stopJob,
    listJobs: mocks.listJobs,
    reset: mocks.reset,
    installAndroidToolchain: mocks.installAndroidToolchain,
    addListener: mocks.addListener,
  },
}))

vi.mock('@/plugins/plugin-manager', () => ({
  usePluginStore: (selector: (state: { installed: typeof mocks.installedPlugins }) => unknown) =>
    selector({ installed: mocks.installedPlugins }),
}))

vi.mock('@/packages/navigator', () => ({
  copyToClipboard: vi.fn(),
}))

vi.mock('@/stores/toastActions', () => ({
  add: mocks.toastAdd,
}))

import { Route as DeveloperEnvironmentRoute } from './developer-environment'

const DeveloperEnvironmentPage = DeveloperEnvironmentRoute.options.component as ComponentType

function renderPage() {
  return render(
    <MantineProvider>
      <DeveloperEnvironmentPage />
    </MantineProvider>
  )
}

function defaultAlpineStatus() {
  return {
    state: 'ready',
    installed: true,
    toolchainReady: true,
    androidToolchainReady: false,
    androidToolchainSupported: true,
    androidToolchainVariant: 'arm64-patched-aapt2' as const,
    workingDirectory: '/data/user/0/app/files/workspace',
    platform: 'android-proot-alpine' as const,
    distribution: 'Alpine Linux',
    freeBytes: 8 * 1024 * 1024 * 1024,
    abi: 'arm64-v8a',
  }
}

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  localStorage.clear()
  setDevEnvironmentMode('both')
  vi.clearAllMocks()
  mocks.installedPlugins = [{ manifest: { id: 'ubuntu-runtime', version: '1.0.1' } }]
  mocks.status.mockResolvedValue(defaultAlpineStatus())
  mocks.ubuntuStatus.mockResolvedValue({
    available: true,
    runtimeId: 'ubuntu-24.04',
    version: '24.04',
    installed: false,
    ready: false,
    state: 'not_downloaded',
    architecture: 'arm64',
    freeBytes: 8 * 1024 * 1024 * 1024,
    requiredFreeBytes: 2 * 1024 * 1024 * 1024,
  })
  mocks.listJobs.mockResolvedValue({ jobs: [] })
  mocks.addListener.mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) })
  mocks.installUbuntu.mockResolvedValue({ accepted: true, state: 'downloading', downloadId: 'ubuntu-dl-1' })
  mocks.removeUbuntu.mockResolvedValue({ success: true })
  mocks.stopJob.mockResolvedValue({ accepted: true, jobId: 'ubuntu-job-1' })
})

afterEach(() => {
  cleanup()
  setDevEnvironmentMode('both')
})

describe('DeveloperEnvironmentPage dual-environment workflow', () => {
  it('never auto-downloads Ubuntu on mount and persists dev environment mode switching', async () => {
    renderPage()

    await screen.findByText(/官方插件已预装/)
    expect(mocks.installUbuntu).not.toHaveBeenCalled()
    expect(getDevEnvironmentMode()).toBe('both')

    const modeSelect = screen.getByLabelText('选择 Agent 使用的 Linux 环境') as HTMLSelectElement
    fireEvent.change(modeSelect, { target: { value: 'alpine' } })
    expect(getDevEnvironmentMode()).toBe('alpine')

    fireEvent.change(modeSelect, { target: { value: 'ubuntu' } })
    expect(getDevEnvironmentMode()).toBe('ubuntu')
    expect(
      await screen.findByText(
        '当前已切换为仅 Ubuntu 24.04 模式，但 Ubuntu 系统镜像尚未就绪。请先手动下载，或暂时切回双环境。'
      )
    ).toBeTruthy()
  })

  it('starts Ubuntu download only when the user manually taps download and displays live progress', async () => {
    mocks.ubuntuStatus
      .mockResolvedValueOnce({
        available: true,
        runtimeId: 'ubuntu-24.04',
        version: '24.04',
        installed: false,
        ready: false,
        state: 'not_downloaded',
        architecture: 'arm64',
        freeBytes: 8 * 1024 * 1024 * 1024,
        requiredFreeBytes: 2 * 1024 * 1024 * 1024,
      })
      .mockResolvedValue({
        available: true,
        runtimeId: 'ubuntu-24.04',
        version: '24.04',
        installed: false,
        ready: false,
        state: 'downloading',
        architecture: 'arm64',
        download: {
          id: 'ubuntu-dl-1',
          kind: 'sandbox',
          title: 'Ubuntu 24.04',
          status: 'downloading',
          bytesDownloaded: 150 * 1024 * 1024,
          bytesTotal: 300 * 1024 * 1024,
          bytesPerSecond: 10 * 1024 * 1024,
          updatedAt: Date.now(),
        },
      })

    renderPage()
    const downloadButton = await screen.findByRole('button', { name: '下载并安装完整 Ubuntu 24.04' })
    expect(mocks.installUbuntu).not.toHaveBeenCalled()

    fireEvent.click(downloadButton)
    await waitFor(() => expect(mocks.installUbuntu).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('50%')).toBeTruthy()
    expect(screen.getByText('150 MB / 300 MB')).toBeTruthy()
  })

  it('requires settings confirmation before calling removeUbuntu when Ubuntu is ready', async () => {
    mocks.ubuntuStatus.mockResolvedValue({
      available: true,
      runtimeId: 'ubuntu-24.04',
      version: '24.04',
      installed: true,
      ready: true,
      state: 'ready',
      architecture: 'arm64',
    })

    renderPage()
    const removeButton = await screen.findByRole('button', { name: '移除 Ubuntu' })
    fireEvent.click(removeButton)

    const cancelButton = await screen.findByRole('button', { name: 'Cancel' })
    fireEvent.click(cancelButton)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(mocks.removeUbuntu).not.toHaveBeenCalled()

    fireEvent.click(removeButton)
    const confirmButton = await screen.findByRole('button', { name: 'Confirm' })
    fireEvent.click(confirmButton)
    await waitFor(() => expect(mocks.removeUbuntu).toHaveBeenCalledTimes(1))
  })

  it('executes diagnostic commands against Ubuntu 24.04 via startUbuntuPluginJob and stops via stopJob', async () => {
    mocks.ubuntuStatus.mockResolvedValue({
      available: true,
      runtimeId: 'ubuntu-24.04',
      version: '24.04',
      installed: true,
      ready: true,
      state: 'ready',
      architecture: 'arm64',
    })
    mocks.startUbuntuPluginJob.mockResolvedValue({ accepted: true, jobId: 'ubuntu-job-1' })
    mocks.queryJob.mockResolvedValue({
      id: 'ubuntu-job-1',
      state: 'succeeded',
      timeoutMs: 120_000,
      createdAt: 1,
      updatedAt: 2,
      pid: 42,
      exitCode: 0,
      runtimeId: 'ubuntu-24.04',
    })
    mocks.readJobOutput
      .mockResolvedValueOnce({
        stdout: 'Ubuntu 24.04.2 LTS\n',
        stderr: '',
        stdoutOffset: 19,
        stderrOffset: 0,
      })
      .mockResolvedValue({
        stdout: '',
        stderr: '',
        stdoutOffset: 19,
        stderrOffset: 0,
      })

    renderPage()
    const verifyButton = await screen.findByRole('button', { name: '验证环境' })
    fireEvent.click(verifyButton)

    await waitFor(() =>
      expect(mocks.startUbuntuPluginJob).toHaveBeenCalledWith({
        pluginId: 'ubuntu-runtime',
        command: 'cat /etc/os-release && uname -a',
        timeout: 120_000,
      })
    )
    expect(await screen.findByText('Ubuntu 24.04.2 LTS')).toBeTruthy()
    expect(mocks.exec).not.toHaveBeenCalled()

    // Now test aborting an in-flight Ubuntu job invokes stopJob instead of Alpine kill().
    mocks.startUbuntuPluginJob.mockResolvedValueOnce({ accepted: true, jobId: 'ubuntu-job-2' })
    mocks.queryJob.mockResolvedValue({
      id: 'ubuntu-job-2',
      state: 'running',
      timeoutMs: 120_000,
      createdAt: 1,
      updatedAt: 2,
      pid: 43,
      exitCode: null,
      runtimeId: 'ubuntu-24.04',
    })
    fireEvent.click(screen.getByRole('button', { name: '运行' }))
    const abortButton = await screen.findByRole('button', { name: '中止' })
    fireEvent.click(abortButton)

    await waitFor(() => expect(mocks.stopJob).toHaveBeenCalledWith({ jobId: 'ubuntu-job-2' }))
    expect(mocks.kill).not.toHaveBeenCalled()
  })
})
