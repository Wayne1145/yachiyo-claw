/** @vitest-environment jsdom */

import fs from 'node:fs'
import path from 'node:path'
import { MantineProvider } from '@mantine/core'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DownloadJob, RemoteModel } from '@shared/models/model-catalog'
import { ModelProviderEnum } from '@shared/types'
import i18n from '@/i18n'
import { settingsStore } from '@/stores/settingsStore'
import { confirmAndroidDirtyGuards } from './android-dirty-guard'
import { AndroidAppShellContext } from './AndroidAppShellContext'

const mocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn(() => true),
  searchMobileModelCatalog: vi.fn(),
  getModel: vi.fn(),
  createDownloadJob: vi.fn(),
  checkCompatibility: vi.fn((..._args: unknown[]) => ({
    status: 'supported' as const,
    issues: [],
    reasons: [],
    warnings: [],
    failures: [],
    checks: {
      androidApi: 'pass' as const,
      abi: 'pass' as const,
      ram: 'pass' as const,
      storage: 'pass' as const,
      format: 'pass' as const,
      runtime: 'pass' as const,
    },
  })),
  listNativeModelJobs: vi.fn(),
  getNativeModelDeviceProfile: vi.fn(),
  getNativeModelRuntimeState: vi.fn(),
  getNativeModelAccelerationSettings: vi.fn(),
  setNativeModelAccelerationSettings: vi.fn(),
  loadNativeModel: vi.fn(),
  optimizeNativeModel: vi.fn(),
  deleteNativeModel: vi.fn(),
  prewarmNativeModel: vi.fn(),
  subscribeNativeModelLoadProgress: vi.fn(),
  getLastLocalInferenceMetrics: vi.fn(),
  clearLastLocalInferenceMetrics: vi.fn(),
  healthCheck: vi.fn(),
  unload: vi.fn(),
  routerNavigate: vi.fn(),
  getDownloadSettings: vi.fn(),
  networkStatus: vi.fn(),
  syncInstalledLocalModelsIntoSettings: vi.fn(),
  getRustCoreStatus: vi.fn(),
}))

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@capacitor/core')>()
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => mocks.isNativePlatform(),
    },
  }
})

vi.mock('@/router', () => ({
  router: { navigate: (...args: unknown[]) => mocks.routerNavigate(...args) },
}))

vi.mock('@/mobile/model-catalog-controller', () => ({
  createMobileModelCatalogController: () => ({
    getModel: (...args: unknown[]) => mocks.getModel(...args),
    createDownloadJob: (...args: unknown[]) => mocks.createDownloadJob(...args),
    checkCompatibility: (...args: unknown[]) => mocks.checkCompatibility(...args),
  }),
  searchMobileModelCatalog: (...args: unknown[]) => mocks.searchMobileModelCatalog(...args),
}))

vi.mock('@/mobile/local-model-provider-sync', () => ({
  inferContextWindowForJob: () => 4096,
  inferLocalModelContextTokens: () => 4096,
  syncInstalledLocalModelsIntoSettings: (...args: unknown[]) => mocks.syncInstalledLocalModelsIntoSettings(...args),
}))

vi.mock('@/platform/native/yachiyo_downloads', () => ({
  yachiyoDownloadsNative: {
    getSettings: () => mocks.getDownloadSettings(),
    networkStatus: () => mocks.networkStatus(),
  },
}))

vi.mock('@/platform/native/yachiyo_rust_core', () => ({
  getRustCoreStatus: (...args: unknown[]) => mocks.getRustCoreStatus(...args),
}))

vi.mock('@/platform/native/yachiyo_model_manager', () => ({
  clearLastLocalInferenceMetrics: (...args: unknown[]) => mocks.clearLastLocalInferenceMetrics(...args),
  deleteNativeModel: (...args: unknown[]) => mocks.deleteNativeModel(...args),
  getLastLocalInferenceMetrics: (...args: unknown[]) => mocks.getLastLocalInferenceMetrics(...args),
  getNativeModelAccelerationSettings: (...args: unknown[]) => mocks.getNativeModelAccelerationSettings(...args),
  getNativeModelDeviceProfile: () => mocks.getNativeModelDeviceProfile(),
  getNativeModelRuntimeState: (...args: unknown[]) => mocks.getNativeModelRuntimeState(...args),
  loadNativeModel: (...args: unknown[]) => mocks.loadNativeModel(...args),
  listNativeModelJobs: () => mocks.listNativeModelJobs(),
  optimizeNativeModel: (...args: unknown[]) => mocks.optimizeNativeModel(...args),
  prewarmNativeModel: (...args: unknown[]) => mocks.prewarmNativeModel(...args),
  setNativeModelAccelerationSettings: (...args: unknown[]) => mocks.setNativeModelAccelerationSettings(...args),
  subscribeNativeModelLoadProgress: (...args: unknown[]) => mocks.subscribeNativeModelLoadProgress(...args),
  yachiyoModelManagerNative: {
    healthCheck: (...args: unknown[]) => mocks.healthCheck(...args),
    unload: (...args: unknown[]) => mocks.unload(...args),
    pause: vi.fn(),
    resume: vi.fn(),
    cancel: vi.fn(),
  },
}))

import { LocalModelCenter } from './LocalModelCenter'

function makeRemoteModel(id = 'google/gemma-4-E4B-it-litert-lm'): RemoteModel {
  return {
    id,
    modelId: id,
    source: 'huggingface',
    repository: id,
    name: 'gemma-4-E4B-it-litert-lm',
    displayName: 'Gemma 4 E4B Instruct',
    revision: '0123456789abcdef0123456789abcdef01234567',
    revisionPinned: true,
    gated: false,
    architecture: ['Gemma4ForConditionalGeneration'],
    parameterCount: 4_500_000_000,
    tags: ['litertlm'],
    formats: ['litertlm'],
    runtimeCandidates: ['litert-lm'],
    downloads: 12_345,
    artifacts: [
      {
        id: 'art-1',
        modelId: id,
        source: 'huggingface',
        path: 'gemma-4-E4B-it.litertlm',
        filename: 'gemma-4-E4B-it.litertlm',
        url: 'https://huggingface.co/google/gemma-4-E4B-it-litert-lm/resolve/main/gemma-4-E4B-it.litertlm',
        downloadUrl: 'https://huggingface.co/google/gemma-4-E4B-it-litert-lm/resolve/main/gemma-4-E4B-it.litertlm',
        revision: '0123456789abcdef0123456789abcdef01234567',
        sha256: 'a'.repeat(64),
        sizeBytes: 3_660_000_000,
        format: 'litertlm',
        runtime: 'litert-lm',
        required: true,
        companion: false,
      },
    ],
  }
}

function makeCompletedJob(modelId = 'google/gemma-4-E4B-it-litert-lm'): DownloadJob {
  return {
    id: 'job-gemma',
    modelId,
    source: 'huggingface',
    repository: modelId,
    revision: '0123456789abcdef0123456789abcdef01234567',
    status: 'completed',
    artifactIds: ['art-1'],
    artifacts: makeRemoteModel(modelId).artifacts,
    bytesTotal: 3_660_000_000,
    bytesDownloaded: 3_660_000_000,
    maxConcurrentSegments: 4,
    segments: [],
    allowUnpinnedRevision: false,
    createdAt: 100,
    updatedAt: 200,
  }
}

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
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
})

beforeEach(async () => {
  vi.clearAllMocks()
  await i18n.changeLanguage('zh-Hans')
  settingsStore.setState({ defaultChatModel: undefined })
  mocks.isNativePlatform.mockReturnValue(true)
  mocks.listNativeModelJobs.mockResolvedValue({ jobs: [] })
  mocks.getNativeModelDeviceProfile.mockResolvedValue({
    soc: 'Qualcomm SM8650',
    ramBytes: 12_000_000_000,
    availableRamBytes: 6_000_000_000,
    availableStorageBytes: 40_000_000_000,
    supportedRuntimes: ['litert-lm', 'llama.cpp'],
    supportedFormats: ['litertlm', 'gguf'],
  })
  mocks.getNativeModelRuntimeState.mockResolvedValue({ modelId: 'google/gemma-4-E4B-it-litert-lm', loaded: false })
  mocks.getNativeModelAccelerationSettings.mockResolvedValue({ mode: 'auto', requestedBackend: 'auto' })
  mocks.healthCheck.mockResolvedValue({ status: 'supported' })
  mocks.subscribeNativeModelLoadProgress.mockResolvedValue({ remove: vi.fn(async () => undefined) })
  mocks.getLastLocalInferenceMetrics.mockReturnValue(undefined)
  mocks.syncInstalledLocalModelsIntoSettings.mockResolvedValue(false)
  mocks.getDownloadSettings.mockResolvedValue({ wifiOnly: false })
  mocks.networkStatus.mockResolvedValue({ wifi: true, connected: true })
  mocks.searchMobileModelCatalog.mockResolvedValue({ models: [], failures: [] })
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
})

function renderCenter(inAndroidAppShell = false) {
  return render(
    <MantineProvider>
      <AndroidAppShellContext.Provider value={inAndroidAppShell}>
        <LocalModelCenter />
      </AndroidAppShellContext.Provider>
    </MantineProvider>,
  )
}

describe('LocalModelCenter UX, single-spinner, and dark-mode contracts', () => {
  it('renders only a single centered spinner during catalog search and uses quiet placeholders for pending row sizes', async () => {
    let resolveSearch!: (value: { models: RemoteModel[]; failures: unknown[] }) => void
    mocks.searchMobileModelCatalog.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSearch = resolve
        }),
    )
    const modelWithoutArtifacts = { ...makeRemoteModel(), artifacts: [] }
    mocks.getModel.mockImplementation(() => new Promise(() => undefined))

    const { container } = renderCenter(true)

    // While searching: Search button is disabled without spinning; only one centered Loader renders.
    const searchBtn = screen.getByRole('button', { name: '搜索' }) as HTMLButtonElement
    expect(searchBtn.disabled).toBe(true)
    expect(searchBtn.getAttribute('data-loading')).toBeNull()
    expect(container.querySelectorAll('.mantine-Loader-root')).toHaveLength(1)
    // Orphan eyebrow is hidden inside AndroidAppShell where top bar already owns the title.
    expect(screen.queryByText('ON-DEVICE MODELS')).toBeNull()

    resolveSearch({ models: [modelWithoutArtifacts], failures: [] })

    await waitFor(() => expect(screen.getByText('Gemma 4 E4B Instruct')).toBeTruthy())
    // Rows with pending download sizes show quiet '--' placeholders instead of per-row spinning Loaders.
    expect(container.querySelectorAll('.mantine-Loader-root')).toHaveLength(0)
    expect(container.querySelector('.local-model-size-pending')?.textContent).toBe('--')
  })

  it('shows inline retry inside results on search failure and inside detail view on detail fetch failure', async () => {
    const model = makeRemoteModel()
    mocks.searchMobileModelCatalog
      .mockResolvedValueOnce({
        models: [],
        failures: [
          { source: 'huggingface', error: new Error('network') },
          { source: 'modelscope', error: new Error('network') },
        ],
      })
      .mockResolvedValueOnce({ models: [model], failures: [] })
    mocks.getModel.mockRejectedValueOnce(new Error('detail_timeout')).mockResolvedValueOnce(model)

    renderCenter()
    const retrySearch = await screen.findByRole('button', { name: '重试' })
    fireEvent.click(retrySearch)

    const row = await screen.findByText('Gemma 4 E4B Instruct')
    fireEvent.click(row)

    const retryDetail = await screen.findByRole('button', { name: '重试' })
    fireEvent.click(retryDetail)

    await waitFor(() => expect(screen.getByText('设备运行评估')).toBeTruthy())
  })

  it('prevents duplicate download enqueues on rapid double tap and disables set-default when already active', async () => {
    const model = makeRemoteModel()
    let resolveEnqueue!: () => void
    mocks.searchMobileModelCatalog.mockResolvedValue({ models: [model], failures: [] })
    mocks.getModel.mockResolvedValue(model)
    mocks.createDownloadJob.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveEnqueue = resolve
        }),
    )

    renderCenter()
    fireEvent.click(await screen.findByText('Gemma 4 E4B Instruct'))

    const downloadButton = await screen.findByRole('button', { name: /下载到应用目录/ })
    fireEvent.click(downloadButton)
    fireEvent.click(downloadButton)
    await waitFor(() => expect(mocks.createDownloadJob).toHaveBeenCalledTimes(1))
    resolveEnqueue()
    await waitFor(() => expect(mocks.routerNavigate).toHaveBeenCalledWith({ to: '/settings/downloads' }))
  })

  it('uses a single button spinner during optimization without spinning the Load button or adding a second Loader', async () => {
    const job = makeCompletedJob()
    let resolveOptimize!: (profile: unknown) => void
    mocks.listNativeModelJobs.mockResolvedValue({ jobs: [job] })
    mocks.getLastLocalInferenceMetrics.mockReturnValue({
      modelId: job.modelId,
      measuredAt: Date.now(),
      activeBackend: 'CPU',
      firstTextMs: 180,
      prefillTokensPerSecond: 120,
      decodeTokensPerSecond: 14.5,
      reusedConversation: true,
      speculativeDecoding: true,
      ipcTransport: 'binder',
      fallbackReason: 'gpu_initialization_failed',
    })
    mocks.optimizeNativeModel.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveOptimize = resolve
        }),
    )
    settingsStore.setState({
      defaultChatModel: { provider: ModelProviderEnum.Local, model: job.modelId },
    })

    const { container } = renderCenter()
    fireEvent.click(await screen.findByText('已安装 (1)'))

    // Fallback notice stays immediately actionable while telemetry & overrides start collapsed for calm cards.
    await waitFor(() => expect(screen.getByText(/GPU 加速初始化失败/)).toBeTruthy())
    expect(screen.getByRole('button', { name: '切换 GPU 尝试' })).toBeTruthy()
    expect(screen.queryByText('KV 缓存已命中')).toBeNull()

    const disclosureBtn = screen.getByRole('button', { name: /性能详情与高级覆盖/ })
    expect(disclosureBtn.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(disclosureBtn)
    expect(disclosureBtn.getAttribute('aria-expanded')).toBe('true')

    // Level-2 engineering diagnostics stay collapsed behind a second toggle until requested.
    expect(screen.queryByText('KV 缓存已命中')).toBeNull()
    const diagBtn = screen.getByRole('button', { name: '查看底层诊断信息' })
    expect(diagBtn.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(diagBtn)

    await waitFor(() => expect(screen.getByText('KV 缓存已命中')).toBeTruthy())
    expect(screen.getByText('MTP 投机解码')).toBeTruthy()
    expect(screen.getByText('Binder 直推流')).toBeTruthy()

    const optimizeBtn = screen.getByRole('button', { name: '重新优化' })
    fireEvent.click(optimizeBtn)

    await waitFor(() => expect(optimizeBtn.getAttribute('data-loading')).toBe('true'))
    expect(container.querySelectorAll('button[data-loading="true"]')).toHaveLength(1)
    expect(container.querySelectorAll('.local-model-runtime-progress .mantine-Loader-root')).toHaveLength(0)
    expect(screen.getByRole('button', { name: '加载到内存' }).hasAttribute('disabled')).toBe(true)

    resolveOptimize({
      schemaVersion: 1,
      cacheKey: 'k',
      mode: 'auto',
      selectedBackend: 'gpu',
      selectedModelPath: '/models/gemma.litertlm',
      optimizedAt: Date.now(),
      selected: { backend: 'gpu', decodeTokensPerSecond: 36.2 },
      benchmarks: [],
    })
    await waitFor(() => expect(mocks.clearLastLocalInferenceMetrics).toHaveBeenCalledWith(job.modelId))
  })

  it('uses only the runtime progress bar when loading a model into memory (zero button or card spinners)', async () => {
    const job = makeCompletedJob()
    let resolveLoad!: (state: unknown) => void
    mocks.listNativeModelJobs.mockResolvedValue({ jobs: [job] })
    mocks.loadNativeModel.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve
        }),
    )

    const { container } = renderCenter()
    fireEvent.click(await screen.findByText('已安装 (1)'))

    const loadBtn = await screen.findByRole('button', { name: '加载到内存' })
    fireEvent.click(loadBtn)

    await waitFor(() => expect(screen.getByRole('button', { name: '加载中' }).hasAttribute('disabled')).toBe(true))
    expect(container.querySelectorAll('button[data-loading="true"]')).toHaveLength(0)
    expect(container.querySelectorAll('.mantine-Loader-root')).toHaveLength(0)
    expect(container.querySelector('.local-model-runtime-progress .mantine-Progress-root')).toBeTruthy()

    resolveLoad({ modelId: job.modelId, loaded: true, eager: true })
    await waitFor(() => expect(screen.getByRole('button', { name: '已完整预加载' })).toBeTruthy())
  })

  it('preserves in-flight loading progress bar when installedModelIdsKey refreshes (#452 P2)', async () => {
    const firstJob = makeCompletedJob('google/gemma-4-E4B-it-litert-lm')
    const secondJob: DownloadJob = {
      ...makeCompletedJob('Qwen/Qwen2.5-3B-Instruct-GGUF'),
      id: 'job-qwen',
      updatedAt: 300,
    }
    let resolveLoad!: (state: unknown) => void
    mocks.listNativeModelJobs.mockResolvedValueOnce({ jobs: [firstJob] }).mockResolvedValue({
      jobs: [firstJob, secondJob],
    })
    mocks.loadNativeModel.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve
        }),
    )

    const { container } = renderCenter()
    fireEvent.click(await screen.findByText('已安装 (1)'))

    const loadBtn = await screen.findByRole('button', { name: '加载到内存' })
    fireEvent.click(loadBtn)

    await waitFor(() => expect(screen.getByRole('button', { name: '加载中' }).hasAttribute('disabled')).toBe(true))
    expect(container.querySelector('.local-model-runtime-progress .mantine-Progress-root')).toBeTruthy()

    // Simulate a second model finishing in the background while the first is still loading ->
    // visibilitychange triggers refreshJobs(), updating installedModelIdsKey and re-fetching runtimeState.
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    fireEvent(document, new Event('visibilitychange'))

    await waitFor(() => expect(screen.getByText('已安装 (2)')).toBeTruthy())
    await waitFor(() =>
      expect(mocks.getNativeModelRuntimeState).toHaveBeenCalledWith('Qwen/Qwen2.5-3B-Instruct-GGUF'),
    )
    // First model's active loading progress bar and disabled "加载中" state MUST survive the refresh!
    expect(screen.getByRole('button', { name: '加载中' }).hasAttribute('disabled')).toBe(true)
    expect(container.querySelector('.local-model-runtime-progress .mantine-Progress-root')).toBeTruthy()

    resolveLoad({ modelId: firstJob.modelId, loaded: true, eager: true })
    await waitFor(() => expect(screen.getByRole('button', { name: '已完整预加载' })).toBeTruthy())
  })

  it('surfaces Rust local core badge inside the installed performance panel when loaded and omits it when unavailable', async () => {
    const job = makeCompletedJob()
    mocks.listNativeModelJobs.mockResolvedValue({ jobs: [job] })

    // 1. When getRustCoreStatus() reports loaded: false, no Rust badge renders.
    const firstRender = renderCenter()
    fireEvent.click(await screen.findByText('已安装 (1)'))
    fireEvent.click(await screen.findByRole('button', { name: /性能详情与高级覆盖/ }))
    await waitFor(() => expect(screen.getByText('重新优化')).toBeTruthy())
    expect(screen.queryByText('Rust 本地内核')).toBeNull()
    expect(firstRender.container.querySelectorAll('.mantine-Loader-root')).toHaveLength(0)
    firstRender.unmount()

    // 2. When getRustCoreStatus() reports loaded: true with localIpc ready, subtle badge renders cleanly inside expanded details with zero spinners.
    mocks.getRustCoreStatus.mockResolvedValue({
      loaded: true,
      available: true,
      version: '0.1.0',
      abiVersion: 1,
      initialized: true,
      engines: { storage: true, net: true, agent: true, localIpc: true },
      proxyConfigured: false,
      keystoreHostAttached: true,
      deviceHostAttached: true,
      localInferenceHostAttached: true,
    })

    const { container } = renderCenter()
    fireEvent.click(await screen.findByText('已安装 (1)'))
    fireEvent.click(await screen.findByRole('button', { name: /性能详情与高级覆盖/ }))
    fireEvent.click(await screen.findByRole('button', { name: '查看底层诊断信息' }))

    await waitFor(() => expect(screen.getByText(/Rust 本地内核/)).toBeTruthy())
    const badge = container.querySelector('[data-rust-core="local-ipc"]')
    expect(badge).toBeTruthy()
    expect(badge?.textContent).toContain('v0.1.0')
    expect(badge?.getAttribute('title')).toBeNull()
    expect(container.querySelectorAll('.mantine-Loader-root')).toHaveLength(0)
  })

  it('uses a tactile AdaptiveModal version sheet and closes sheet then detail cleanly on Android back guard', async () => {
    const base = makeRemoteModel()
    const model: RemoteModel = {
      ...base,
      artifacts: [
        base.artifacts[0],
        {
          ...base.artifacts[0],
          id: 'art-2',
          path: 'gemma-4-E4B-it-Q4_K_M.gguf',
          filename: 'gemma-4-E4B-it-Q4_K_M.gguf',
          sizeBytes: 2_550_000_000,
          format: 'gguf',
          runtime: 'llama.cpp',
        },
      ],
    }
    mocks.searchMobileModelCatalog.mockResolvedValue({ models: [model], failures: [] })
    mocks.getModel.mockResolvedValue(model)

    renderCenter(true)
    fireEvent.click(await screen.findByText('Gemma 4 E4B Instruct'))

    const trigger = await screen.findByRole('button', { name: '选择模型文件与量化' })
    expect(trigger.textContent).toContain('gemma-4-E4B-it.litertlm')

    // Open the 2-line artifact picker sheet and switch to Q4_K_M GGUF without triggering a searchable Select.
    fireEvent.click(trigger)
    const option = await screen.findByRole('button', { name: /Q4_K_M/ })
    fireEvent.click(option)
    await waitFor(() => expect(trigger.textContent).toContain('gemma-4-E4B-it-Q4_K_M.gguf'))

    // Re-open the version sheet: first Android Back closes only the sheet, second Back closes detail view.
    fireEvent.click(trigger)
    await screen.findByRole('button', { name: /Q4_K_M/ })
    let allowed = true
    await act(async () => {
      allowed = await confirmAndroidDirtyGuards({ reason: 'back' })
    })
    expect(allowed).toBe(false)
    expect(screen.getByText('设备运行评估')).toBeTruthy()

    await act(async () => {
      allowed = await confirmAndroidDirtyGuards({ reason: 'back' })
    })
    expect(allowed).toBe(false)
    await waitFor(() => expect(screen.queryByText('设备运行评估')).toBeNull())
    expect(screen.getByText('Gemma 4 E4B Instruct')).toBeTruthy()
  })

  it('keeps local-model-center.css free of light-only hardcoded backgrounds, dead selectors, 10px radii, and Chromium 83 violations', () => {
    const css = fs.readFileSync(path.join(__dirname, 'local-model-center.css'), 'utf8')
    expect(css).not.toContain('#f5fbf7')
    expect(css).not.toContain('#fffaf0')
    expect(css).not.toContain('#fff6f7')
    expect(css).not.toContain('#fff3dc')
    expect(css).not.toContain('#fff3f7')
    expect(css).not.toContain('#efb4c8')
    expect(css).not.toContain('--mantine-color-pink-1')
    expect(css).not.toContain('--mantine-color-yellow-1')
    expect(css).not.toContain('--yachiyo-r-sm')
    expect(css).not.toContain('.local-model-loader')
    expect(css).not.toContain('.local-model-queue-list')
    expect(css).not.toContain('.local-model-queue-row-heading')
    expect(css).not.toContain('.local-model-queue-stats')
    expect(css).toContain("html[data-theme='dark'] .local-model-compatibility[data-status='supported']")
    expect(css).toContain("html[data-theme='dark'] .local-model-source-mark[data-source='modelscope']")
    expect(css).toContain("html[data-theme='dark'] .local-model-fallback-notice")
    expect(css).toContain('var(--flow-field-fill, var(--yachiyo-surface-muted')

    // Android 11 Chromium 83 does not support color-mix(): every color-mix() declaration must have
    // an immediate plain fallback declaration for the same CSS property directly above it.
    const lines = css.split(/\r?\n/)
    const missingFallbacks: string[] = []
    for (let index = 0; index < lines.length; index += 1) {
      const current = lines[index].trim()
      if (!current.includes('color-mix(')) continue
      const property = current.split(':')[0]?.trim()
      const previous = lines[index - 1]?.trim() || ''
      const previousProperty = previous.split(':')[0]?.trim()
      if (!property || previousProperty !== property || previous.includes('color-mix(')) {
        missingFallbacks.push(`line ${index + 1}: ${current}`)
      }
    }
    expect(missingFallbacks).toEqual([])
    expect(css).not.toMatch(/\b(?:padding|margin)-(?:inline|block)/)
    expect(css).not.toMatch(/:is\(|:where\(|(?<![a-zA-Z0-9_-])inset\s*:/)
    for (const blockMatch of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\{([^{}]+)\}/g)) {
      const block = blockMatch[1]
      if (/display:\s*(?:inline-)?flex\b/.test(block)) {
        expect(block).not.toMatch(/(?:^|;)\s*gap\s*:/)
      }
    }
  })
})
