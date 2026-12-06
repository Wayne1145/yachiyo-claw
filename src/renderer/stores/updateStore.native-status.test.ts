import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const platformMock = vi.hoisted(() => ({
  type: 'mobile' as const,
  getUpdateDownloadStatus: vi.fn(),
}))

vi.mock('@/platform', () => ({
  default: platformMock,
}))

import {
  applyNativeUpdateDownloadStatus,
  startUpdateDownloadMonitor,
  stopUpdateDownloadMonitor,
  useUpdateStore,
} from './updateStore'

describe('Android update download recovery', () => {
  beforeEach(() => {
    vi.useRealTimers()
    stopUpdateDownloadMonitor()
    platformMock.getUpdateDownloadStatus.mockReset()
    useUpdateStore.setState({
      status: 'idle',
      progress: 0,
      version: null,
      notes: '',
      releaseUrl: null,
      error: null,
      dismissedVersion: null,
    })
  })

  afterEach(() => {
    stopUpdateDownloadMonitor()
    vi.useRealTimers()
  })

  it('restores an in-flight task with speed and mirror telemetry and keeps polling', () => {
    expect(
      applyNativeUpdateDownloadStatus({
        ready: false,
        version: '0.0.11',
        status: 'downloading',
        progress: 43,
        bytesDownloaded: 18_000_000,
        bytesTotal: 42_000_000,
        bytesPerSecond: 6_500_000,
        sourceMode: 'mirror',
        activeSourceKind: 'mirror',
        activeSourceHost: 'gh-proxy.com',
      })
    ).toBe(true)
    expect(useUpdateStore.getState()).toMatchObject({
      status: 'downloading',
      version: '0.0.11',
      progress: 43,
      bytesDownloaded: 18_000_000,
      bytesTotal: 42_000_000,
      bytesPerSecond: 6_500_000,
      sourceMode: 'mirror',
      activeSourceKind: 'mirror',
      activeSourceHost: 'gh-proxy.com',
      paused: false,
    })
  })

  it('tracks paused state with preserved progress for instant resume', () => {
    expect(
      applyNativeUpdateDownloadStatus({
        ready: false,
        version: '0.0.11',
        status: 'paused',
        progress: 61,
        bytesDownloaded: 25_620_000,
        bytesTotal: 42_000_000,
        bytesPerSecond: 0,
        sourceMode: 'mirror',
        activeSourceKind: 'mirror',
        activeSourceHost: 'ghfast.top',
      })
    ).toBe(false)
    expect(useUpdateStore.getState()).toMatchObject({
      status: 'available',
      version: '0.0.11',
      progress: 61,
      bytesDownloaded: 25_620_000,
      bytesTotal: 42_000_000,
      bytesPerSecond: 0,
      paused: true,
    })
  })

  it('re-surfaces a verified package even after the old dialog was dismissed', () => {
    useUpdateStore.setState({ dismissedVersion: '0.0.11' })
    expect(
      applyNativeUpdateDownloadStatus({ ready: true, version: '0.0.11', status: 'completed', progress: 100 })
    ).toBe(false)
    expect(useUpdateStore.getState()).toMatchObject({
      status: 'downloaded',
      version: '0.0.11',
      progress: 100,
      dismissedVersion: null,
    })
  })

  it('turns a persisted failure into a visible error state', () => {
    applyNativeUpdateDownloadStatus({
      ready: false,
      version: '0.0.11',
      status: 'failed',
      progress: 12,
      error: 'update_digest_mismatch',
    })
    expect(useUpdateStore.getState()).toMatchObject({
      status: 'error',
      progress: 12,
      error: '更新包完整性校验失败，请重新下载。',
    })
  })

  it('clears a stale install prompt when native state is idle', () => {
    useUpdateStore.setState({ status: 'downloaded', version: '0.0.11', progress: 100 })
    applyNativeUpdateDownloadStatus({ ready: false, version: '', status: 'idle', progress: 0 })
    expect(useUpdateStore.getState()).toMatchObject({ status: 'idle', version: null, progress: 0, error: null })
  })

  it('stops polling when stopUpdateDownloadMonitor is called during an in-flight request', async () => {
    vi.useFakeTimers()
    let resolvePoll!: (value: { ready: boolean; version: string; status: 'downloading'; progress: number }) => void
    platformMock.getUpdateDownloadStatus.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePoll = resolve
        })
    )

    startUpdateDownloadMonitor()
    await vi.advanceTimersByTimeAsync(250)
    expect(platformMock.getUpdateDownloadStatus).toHaveBeenCalledTimes(1)

    stopUpdateDownloadMonitor()
    resolvePoll({ ready: false, version: '0.0.12', status: 'downloading', progress: 50 })
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(5_000)

    expect(platformMock.getUpdateDownloadStatus).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().status).toBe('idle')
  })

  it('stops polling after repeated consecutive poll failures instead of looping forever', async () => {
    vi.useFakeTimers()
    platformMock.getUpdateDownloadStatus.mockRejectedValue(new Error('bridge_disconnected'))

    startUpdateDownloadMonitor()
    await vi.advanceTimersByTimeAsync(250)
    await vi.advanceTimersByTimeAsync(20_000)

    expect(platformMock.getUpdateDownloadStatus).toHaveBeenCalledTimes(5)
  })
})
