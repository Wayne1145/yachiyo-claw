/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createChatLiveIslandTracker,
  dismissActivity,
  finishActivity,
  formatLiveIslandRatePill,
  getLiveIslandBackgroundOnly,
  isLiveIslandEnabled,
  LIVE_ISLAND_BACKGROUND_ONLY_STORAGE_KEY,
  LIVE_ISLAND_ENABLED_STORAGE_KEY,
  LIVE_ISLAND_FINISH_DISMISS_DELAY_MS,
  LIVE_ISLAND_UPDATE_INTERVAL_MS,
  resetLiveIslandControllerForTests,
  setLiveIslandBackgroundOnly,
  setLiveIslandEnabled,
  startActivity,
  updateActivity,
} from './live-island-controller'

const nativeMocks = vi.hoisted(() => ({
  isAndroid: true,
  upsertNativeLiveIsland: vi.fn(),
  dismissNativeLiveIsland: vi.fn(),
  setNativeLiveIslandEnabled: vi.fn(),
  setNativeLiveIslandBackgroundOnly: vi.fn(),
}))

vi.mock('@/platform/native/yachiyo_live_island', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/platform/native/yachiyo_live_island')>()
  return {
    ...actual,
    isNativeAndroidLiveIslandSupported: vi.fn(() => nativeMocks.isAndroid),
    upsertNativeLiveIsland: nativeMocks.upsertNativeLiveIsland,
    dismissNativeLiveIsland: nativeMocks.dismissNativeLiveIsland,
    setNativeLiveIslandEnabled: nativeMocks.setNativeLiveIslandEnabled,
    setNativeLiveIslandBackgroundOnly: nativeMocks.setNativeLiveIslandBackgroundOnly,
  }
})

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('live-island-controller', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-06T00:00:00Z'))
    vi.clearAllMocks()
    resetLiveIslandControllerForTests()
    window.localStorage.clear()
    setDocumentVisibility('visible')
    nativeMocks.isAndroid = true
    nativeMocks.upsertNativeLiveIsland.mockResolvedValue({
      posted: true,
      id: 'active',
      notificationId: 52001,
      protocol: 'XIAOMI_HYPER_ISLAND',
    })
    nativeMocks.dismissNativeLiveIsland.mockResolvedValue({ dismissed: true })
    nativeMocks.setNativeLiveIslandEnabled.mockResolvedValue({ enabled: true })
    nativeMocks.setNativeLiveIslandBackgroundOnly.mockResolvedValue({ backgroundOnly: true })
  })

  afterEach(() => {
    resetLiveIslandControllerForTests()
    setDocumentVisibility('visible')
    vi.useRealTimers()
  })

  it('defaults enabled and backgroundOnly to true on Android native and persists toggles', async () => {
    expect(isLiveIslandEnabled()).toBe(true)
    expect(getLiveIslandBackgroundOnly()).toBe(true)

    await setLiveIslandEnabled(false)
    expect(window.localStorage.getItem(LIVE_ISLAND_ENABLED_STORAGE_KEY)).toBe('false')
    expect(isLiveIslandEnabled()).toBe(false)
    expect(nativeMocks.setNativeLiveIslandEnabled).toHaveBeenCalledWith(false)
    expect(nativeMocks.dismissNativeLiveIsland).toHaveBeenCalledTimes(1)

    await setLiveIslandEnabled(true)
    expect(window.localStorage.getItem(LIVE_ISLAND_ENABLED_STORAGE_KEY)).toBe('true')
    expect(isLiveIslandEnabled()).toBe(true)

    await setLiveIslandBackgroundOnly(false)
    expect(window.localStorage.getItem(LIVE_ISLAND_BACKGROUND_ONLY_STORAGE_KEY)).toBe('false')
    expect(getLiveIslandBackgroundOnly()).toBe(false)
    expect(nativeMocks.setNativeLiveIslandBackgroundOnly).toHaveBeenCalledWith(false)
  })

  it('throttles rapid streaming updates to 800ms and delivers the latest coalesced payload', async () => {
    await startActivity({
      id: 'chat:s1',
      scene: 'chat',
      title: 'Gemma 4 正在回复',
      shortText: '生成中',
      indeterminate: true,
      sessionId: 's1',
    })
    expect(nativeMocks.upsertNativeLiveIsland).toHaveBeenCalledTimes(1)

    for (let i = 1; i <= 10; i++) {
      vi.advanceTimersByTime(20)
      await updateActivity({
        id: 'chat:s1',
        scene: 'chat',
        title: 'Gemma 4 正在回复',
        subtitle: `chunk-${i}`,
        shortText: `${i * 5}t/s`,
        indeterminate: true,
        sessionId: 's1',
      })
    }

    expect(nativeMocks.upsertNativeLiveIsland).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(LIVE_ISLAND_UPDATE_INTERVAL_MS)
    expect(nativeMocks.upsertNativeLiveIsland).toHaveBeenCalledTimes(2)
    expect(nativeMocks.upsertNativeLiveIsland).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'chat:s1',
        subtitle: 'chunk-10',
        shortText: '50t/s',
        sessionId: 's1',
      })
    )
  })

  it('suppresses foreground chat spam by default, surfaces on background, and auto-dismisses on foreground return', () => {
    const tracker = createChatLiveIslandTracker({ sessionId: 'sess-bg', modelLabel: 'Gemma 4 E4B' })
    tracker.start()
    tracker.onChunk({ approxChars: 90, elapsedMs: 1000 })
    vi.advanceTimersByTime(LIVE_ISLAND_UPDATE_INTERVAL_MS)

    // While in foreground with backgroundOnly=true, zero chat notifications should be posted!
    expect(nativeMocks.upsertNativeLiveIsland).not.toHaveBeenCalled()

    // User switches away -> immediately surfaces live progress on the island with sessionId!
    setDocumentVisibility('hidden')
    expect(nativeMocks.upsertNativeLiveIsland).toHaveBeenCalledTimes(1)
    expect(nativeMocks.upsertNativeLiveIsland).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'chat:sess-bg',
        sessionId: 'sess-bg',
        shortText: '30t/s',
      })
    )

    // User returns to foreground -> auto-dismisses so foreground stays clean!
    setDocumentVisibility('visible')
    expect(nativeMocks.dismissNativeLiveIsland).toHaveBeenCalledWith({ id: 'chat:sess-bg' })

    // Finishing while foreground triggers no extra notification.
    tracker.finish()
    expect(nativeMocks.upsertNativeLiveIsland).toHaveBeenCalledTimes(1)
  })

  it('emits chat island in foreground when backgroundOnly is explicitly turned off', async () => {
    await setLiveIslandBackgroundOnly(false)
    vi.clearAllMocks()

    expect(formatLiveIslandRatePill(48.4)).toBe('48t/s')
    expect(formatLiveIslandRatePill(6.34)).toBe('6.3t/s')
    expect(formatLiveIslandRatePill(0)).toBe('生成中')

    const tracker = createChatLiveIslandTracker({ sessionId: 'sess-9', modelLabel: 'Gemma 4 E4B' })
    tracker.start()
    expect(nativeMocks.upsertNativeLiveIsland).toHaveBeenCalledTimes(1)

    tracker.onChunk({ approxChars: 120, elapsedMs: 1000 })
    vi.advanceTimersByTime(LIVE_ISLAND_UPDATE_INTERVAL_MS)
    expect(nativeMocks.upsertNativeLiveIsland).toHaveBeenCalledTimes(2)
    expect(nativeMocks.upsertNativeLiveIsland).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'chat:sess-9',
        sessionId: 'sess-9',
        shortText: '40t/s',
      })
    )

    tracker.finish({ aborted: true })
    expect(nativeMocks.dismissNativeLiveIsland).toHaveBeenCalledWith({ id: 'chat:sess-9' })
  })

  it('cancels queued throttled updates when finishing and auto-dismisses after delay', async () => {
    await startActivity({
      id: 'build:p1',
      scene: 'build',
      title: '正在构建 APK',
      progress: 10,
      shortText: '10%',
    })
    vi.advanceTimersByTime(100)
    await updateActivity({
      id: 'build:p1',
      scene: 'build',
      title: '正在构建 APK',
      progress: 40,
      shortText: '40%',
    })

    await finishActivity({
      id: 'build:p1',
      scene: 'build',
      title: '构建完成',
      subtitle: 'APK 已生成',
      shortText: '完成',
    })

    expect(nativeMocks.upsertNativeLiveIsland).toHaveBeenCalledTimes(2)
    expect(nativeMocks.upsertNativeLiveIsland).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'build:p1',
        title: '构建完成',
        ongoing: false,
        progress: 100,
      })
    )

    vi.advanceTimersByTime(LIVE_ISLAND_FINISH_DISMISS_DELAY_MS)
    expect(nativeMocks.dismissNativeLiveIsland).toHaveBeenCalledWith({ id: 'build:p1' })

    await dismissActivity('build:p1')
    expect(nativeMocks.dismissNativeLiveIsland).toHaveBeenCalledWith({ id: 'build:p1' })
  })

  it('does not post when disabled or on non-Android web platform', async () => {
    await setLiveIslandEnabled(false)
    vi.clearAllMocks()

    await startActivity({ id: 'a1', scene: 'agent', title: 'Agent 运行中' })
    await updateActivity({ id: 'a1', scene: 'agent', title: 'Agent 运行中' })
    expect(nativeMocks.upsertNativeLiveIsland).not.toHaveBeenCalled()

    await setLiveIslandEnabled(true)
    nativeMocks.isAndroid = false
    vi.clearAllMocks()

    await startActivity({ id: 'a2', scene: 'realtime', title: '实时语音' })
    expect(nativeMocks.upsertNativeLiveIsland).not.toHaveBeenCalled()
  })
})
