/**
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addVhFallbackForDvh } from '@/setup/dvh_fallback'

const mocks = vi.hoisted(() => ({
  appListeners: new Map<string, (event: unknown) => void>(),
  executeAgentAction: vi.fn(),
  requestAgentApproval: vi.fn(),
  getActiveAgentRun: vi.fn<() => string | null>(() => null),
  sandboxStartBackground: vi.fn(),
  sandboxExec: vi.fn(),
  ragList: vi.fn(),
  ragQuery: vi.fn(),
  ragConstructorCalls: 0,
}))

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn((eventName: string, listener: (event: unknown) => void) => {
      mocks.appListeners.set(eventName, listener)
      return Promise.resolve({ remove: vi.fn() })
    }),
    getInfo: vi.fn().mockResolvedValue({ version: '0.0.34' }),
  },
}))

vi.mock('@capacitor/browser', () => ({ Browser: { open: vi.fn() } }))
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({}),
}))
vi.mock('@capacitor/device', () => ({ Device: { getInfo: vi.fn().mockResolvedValue({ platform: 'android' }) } }))

vi.mock('@/mobile/agent-broker', () => ({
  executeAgentAction: (...args: unknown[]) => mocks.executeAgentAction(...args),
  getAgentWorkingDirectory: () => '/workspace',
  setAgentWorkingDirectory: vi.fn(),
}))

vi.mock('@/mobile/agent-approval', () => ({
  getActiveAgentRun: () => mocks.getActiveAgentRun(),
  requestAgentApproval: (...args: unknown[]) => mocks.requestAgentApproval(...args),
}))

vi.mock('@/platform/native/yachiyo_sandbox', () => ({
  yachiyoSandboxNative: {
    startBackground: (...args: unknown[]) => mocks.sandboxStartBackground(...args),
    exec: (...args: unknown[]) => mocks.sandboxExec(...args),
    init: vi.fn().mockResolvedValue({ success: true }),
    listJobs: vi.fn().mockResolvedValue({ jobs: [] }),
    queryJob: vi.fn(),
    readJobOutput: vi.fn(),
    stopJob: vi.fn().mockResolvedValue({ accepted: true }),
    installAndroidToolchain: vi.fn().mockResolvedValue({ accepted: true }),
    kill: vi.fn(),
    checkAvailability: vi.fn().mockResolvedValue({ available: true }),
    status: vi.fn(),
    read: vi.fn(),
    write: vi.fn(),
    delete: vi.fn(),
    edit: vi.fn(),
    list: vi.fn(),
    grep: vi.fn(),
    find: vi.fn(),
    reset: vi.fn(),
  },
}))

vi.mock('./mobile_logger', () => ({
  default: {
    init: vi.fn().mockResolvedValue(undefined),
    log: vi.fn(),
    exportLogs: vi.fn(),
    clearLogs: vi.fn(),
  },
}))

vi.mock('./storages', () => ({
  IndexedDBStorage: class {},
  MemoryStorage: class {},
  MobileSQLiteStorage: class {},
}))

vi.mock('./mobile-rag-controller', () => ({
  MobileKnowledgeBaseController: class {
    constructor() {
      mocks.ragConstructorCalls += 1
    }
    list = () => mocks.ragList()
  },
  MobileSessionAttachmentRagController: class {
    query = (params: unknown) => mocks.ragQuery(params)
  },
}))

vi.mock('@/platform/native/yachiyo_model_manager', () => ({
  NativeMobileRagEmbeddingProvider: class {},
}))

import MobilePlatform from './mobile_platform'

describe('Round-7 MobilePlatform & Vite dvh regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.appListeners.clear()
    mocks.ragConstructorCalls = 0
    mocks.getActiveAgentRun.mockReturnValue(null)
    mocks.requestAgentApproval.mockResolvedValue(true)
    mocks.sandboxStartBackground.mockResolvedValue({ accepted: true, jobId: 'job-1' })
    mocks.sandboxExec.mockResolvedValue({ stdout: 'ok', stderr: '', exitCode: 0 })
    mocks.executeAgentAction.mockImplementation(async (options: { execute: () => Promise<unknown> }) =>
      options.execute()
    )
    mocks.ragList.mockResolvedValue([{ id: 1, name: 'KB' }])
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('isolates repeated manual IDE builds with unique manual-* scopes and dedupeByParameters=false', async () => {
    const platform = new MobilePlatform()

    await platform.sandboxStartBackground({ command: 'npm run build', workingDirectory: 'coding:app-1' })
    await platform.sandboxStartBackground({ command: 'npm run build', workingDirectory: 'coding:app-1' })

    expect(mocks.executeAgentAction).toHaveBeenCalledTimes(2)
    const firstCall = mocks.executeAgentAction.mock.calls[0][0] as { taskId: string; dedupeByParameters: boolean }
    const secondCall = mocks.executeAgentAction.mock.calls[1][0] as { taskId: string; dedupeByParameters: boolean }
    expect(firstCall.taskId).toMatch(/^manual-/)
    expect(secondCall.taskId).toMatch(/^manual-/)
    expect(firstCall.taskId).not.toBe(secondCall.taskId)
    expect(firstCall.dedupeByParameters).toBe(false)
    expect(secondCall.dedupeByParameters).toBe(false)

    // Inside an active automated Agent run, keep the active run id and parameter deduplication.
    mocks.getActiveAgentRun.mockReturnValue('agent-run-42')
    await platform.sandboxStartBackground({ command: 'npm run build', workingDirectory: 'coding:app-1' })
    const agentCall = mocks.executeAgentAction.mock.calls[2][0] as { taskId: string; dedupeByParameters: boolean }
    expect(agentCall.taskId).toBe('agent-run-42')
    expect(agentCall.dedupeByParameters).toBe(true)
  })

  it('wires onWindowFocused to Capacitor appStateChange and visibilitychange with deduplication and cleanup', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-10T00:00:00Z'))
    const docListeners = new Map<string, Set<() => void>>()
    const mockDocument = {
      visibilityState: 'visible',
      addEventListener: vi.fn((type: string, fn: () => void) => {
        const set = docListeners.get(type) ?? new Set()
        set.add(fn)
        docListeners.set(type, set)
      }),
      removeEventListener: vi.fn((type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn)
      }),
      dispatchVisibilityChange: () => {
        for (const fn of docListeners.get('visibilitychange') ?? []) fn()
      },
    }
    vi.stubGlobal('document', mockDocument)
    try {
      const platform = new MobilePlatform()
      const onFocus = vi.fn()
      const unsubscribe = platform.onWindowFocused(onFocus)

      const appStateListener = mocks.appListeners.get('appStateChange')
      expect(appStateListener).toBeTypeOf('function')

      // Inactive transitions must not trigger focus callbacks.
      appStateListener?.({ isActive: false })
      expect(onFocus).not.toHaveBeenCalled()

      // Returning from APK installer fires appStateChange({ isActive: true }).
      appStateListener?.({ isActive: true })
      expect(onFocus).toHaveBeenCalledTimes(1)

      // Coalesce an immediate duplicate visibilitychange within 150ms.
      mockDocument.visibilityState = 'visible'
      mockDocument.dispatchVisibilityChange()
      expect(onFocus).toHaveBeenCalledTimes(1)

      // After the dedupe window, visibilitychange triggers cleanly.
      vi.advanceTimersByTime(200)
      mockDocument.dispatchVisibilityChange()
      expect(onFocus).toHaveBeenCalledTimes(2)

      unsubscribe()
      vi.advanceTimersByTime(200)
      appStateListener?.({ isActive: true })
      mockDocument.dispatchVisibilityChange()
      expect(onFocus).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('lazily constructs mobile RAG controllers only when first invoked', async () => {
    const platform = new MobilePlatform()
    expect(mocks.ragConstructorCalls).toBe(0)

    const kbController = platform.getKnowledgeBaseController()
    expect(mocks.ragConstructorCalls).toBe(0)

    const list = await kbController.list()
    expect(mocks.ragConstructorCalls).toBe(1)
    expect(list).toEqual([{ id: 1, name: 'KB' }])
  })

  it('emits dual vh + dvh declarations idempotently without touching @supports preludes or comments', () => {
    expect(addVhFallbackForDvh('.a { height: 100dvh; }')).toBe('.a { height: 100vh; height: 100dvh; }')
    // Idempotent when a vh fallback already precedes dvh.
    expect(addVhFallbackForDvh('.a { height: 100vh; height: 100dvh; }')).toBe('.a { height: 100vh; height: 100dvh; }')
    // Handles minified declarations without trailing semicolons and calc()/min()/decimals.
    expect(addVhFallbackForDvh('.m{max-height:min(88.5dvh,780px)!important}')).toBe(
      '.m{max-height:min(88.5vh,780px)!important;max-height:min(88.5dvh,780px)!important}'
    )
    // Preserves @supports preludes and comment text verbatim.
    const nested = '@supports (height: 100dvh) { /* 100dvh */ .b { min-height: calc(100dvh - 56px); } }'
    expect(addVhFallbackForDvh(nested)).toBe(
      '@supports (height: 100dvh) { /* 100dvh */ .b { min-height: calc(100vh - 56px); min-height: calc(100dvh - 56px); } }'
    )
  })
})
