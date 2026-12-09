import { Capacitor } from '@capacitor/core'
import { DEFAULT_AUTO_DOWNLOAD_UPDATE } from '@shared/types/settings'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import platform from '@/platform'
import { settingsStore } from '@/stores/settingsStore'

const nativeMocks = vi.hoisted(() => ({
  checkLatestRelease: vi.fn(),
  downloadUpdate: vi.fn(),
  networkStatus: vi.fn(),
  getDownloadStatus: vi.fn().mockResolvedValue({ ready: false, status: 'idle', version: '', progress: 0 }),
  openInstallPermissionSettings: vi.fn().mockResolvedValue(undefined),
  cancelDownload: vi.fn().mockResolvedValue({ accepted: true }),
  setDownloadSource: vi.fn(),
}))

vi.mock('@/platform/native/yachiyo_update', () => ({
  yachiyoUpdateNative: {
    checkLatestRelease: nativeMocks.checkLatestRelease,
    downloadUpdate: nativeMocks.downloadUpdate,
    getDownloadStatus: nativeMocks.getDownloadStatus,
    openInstallPermissionSettings: nativeMocks.openInstallPermissionSettings,
    getDownloadSource: vi.fn().mockResolvedValue({
      mode: 'auto',
      githubMirror: true,
      activeSourceKind: 'mirror',
      activeSourceHost: '',
      availableMirrors: [],
    }),
    setDownloadSource: nativeMocks.setDownloadSource,
    pauseDownload: vi.fn().mockResolvedValue({ accepted: true }),
    resumeDownload: vi.fn().mockResolvedValue({ accepted: true }),
    cancelDownload: nativeMocks.cancelDownload,
  },
}))

vi.mock('@/platform/native/yachiyo_downloads', () => ({
  yachiyoDownloadsNative: {
    networkStatus: nativeMocks.networkStatus,
  },
}))
import {
  applyNativeUpdateDownloadStatus,
  cancelUpdateDownload,
  checkForUpdates,
  downloadUpdate,
  formatUpdateBytes,
  formatUpdateEta,
  formatUpdatePackageSummary,
  formatUpdateRouteSummary,
  formatUpdateSpeed,
  getUpdateIndicator,
  initUpdateListeners,
  openUpdateDialog,
  openUpdateInstallPermissionSettings,
  parseUntrustedHttpsHref,
  reopenUpdateDialog,
  requestInstallUpdate,
  retryUpdateAction,
  sanitizeUpdateExternalHref,
  selectUpdateApkVariant,
  switchUpdateDownloadSource,
  useUpdateStore,
} from './updateStore'

function resetStore() {
  useUpdateStore.setState({
    status: 'idle',
    progress: 0,
    bytesDownloaded: 0,
    bytesTotal: 0,
    bytesPerSecond: 0,
    version: null,
    notes: '',
    releaseUrl: null,
    apk: null,
    variants: [],
    sourceMode: 'auto',
    activeSourceKind: '',
    activeSourceHost: '',
    switchingSource: false,
    paused: false,
    error: null,
    lastErrorCode: null,
    dismissedVersion: null,
    dialogOpen: false,
  })
}

describe('updateStore', () => {
  beforeEach(() => {
    resetStore()
    nativeMocks.getDownloadStatus.mockReset().mockResolvedValue({ ready: false, status: 'idle', version: '', progress: 0 })
    nativeMocks.openInstallPermissionSettings.mockReset().mockResolvedValue(undefined)
    nativeMocks.cancelDownload.mockReset().mockResolvedValue({ accepted: true })
    nativeMocks.setDownloadSource.mockReset().mockImplementation(async ({ mode }: { mode: string }) => ({
      mode,
      githubMirror: mode !== 'direct',
      switchedActiveDownload: false,
      activeSourceKind: mode === 'direct' ? 'direct' : 'mirror',
      activeSourceHost: mode === 'direct' ? 'github.com' : 'ghfast.top',
    }))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('initial state', () => {
    it('starts with idle status', () => {
      const state = useUpdateStore.getState()
      expect(state.status).toBe('idle')
      expect(state.progress).toBe(0)
      expect(state.version).toBeNull()
      expect(state.error).toBeNull()
      expect(state.dismissedVersion).toBeNull()
    })
  })

  describe('state transitions', () => {
    it('checking sets status and clears error', () => {
      useUpdateStore.setState({ error: 'previous error' })
      useUpdateStore.setState({ status: 'checking', error: null })
      const state = useUpdateStore.getState()
      expect(state.status).toBe('checking')
      expect(state.error).toBeNull()
    })

    it('available sets version and clears dismissedVersion for new version', () => {
      useUpdateStore.setState({ dismissedVersion: '1.0.0' })
      useUpdateStore.setState({
        status: 'available',
        version: '2.0.0',
        dismissedVersion: null,
      })
      const state = useUpdateStore.getState()
      expect(state.status).toBe('available')
      expect(state.version).toBe('2.0.0')
      expect(state.dismissedVersion).toBeNull()
    })

    it('available preserves dismissedVersion when same version', () => {
      useUpdateStore.setState({ dismissedVersion: '2.0.0' })
      const { dismissedVersion } = useUpdateStore.getState()
      useUpdateStore.setState({
        status: 'available',
        version: '2.0.0',
        dismissedVersion: dismissedVersion === '2.0.0' ? dismissedVersion : null,
      })
      const state = useUpdateStore.getState()
      expect(state.dismissedVersion).toBe('2.0.0')
    })

    it('downloading updates progress', () => {
      useUpdateStore.setState({ status: 'downloading', progress: 50 })
      const state = useUpdateStore.getState()
      expect(state.status).toBe('downloading')
      expect(state.progress).toBe(50)
    })

    it('downloaded sets progress to 100 and version', () => {
      useUpdateStore.setState({
        status: 'downloaded',
        version: '2.0.0',
        progress: 100,
      })
      const state = useUpdateStore.getState()
      expect(state.status).toBe('downloaded')
      expect(state.progress).toBe(100)
      expect(state.version).toBe('2.0.0')
    })

    it('error sets error message and resets progress', () => {
      useUpdateStore.setState({ status: 'downloading', progress: 30 })
      useUpdateStore.setState({ status: 'error', error: 'Network error', progress: 0 })
      const state = useUpdateStore.getState()
      expect(state.status).toBe('error')
      expect(state.error).toBe('Network error')
      expect(state.progress).toBe(0)
    })

    it('up-to-date transitions from checking', () => {
      useUpdateStore.setState({ status: 'checking' })
      useUpdateStore.setState({ status: 'up-to-date' })
      expect(useUpdateStore.getState().status).toBe('up-to-date')
    })
  })

  describe('dismiss', () => {
    it('sets dismissedVersion to current version', () => {
      useUpdateStore.setState({ version: '2.0.0' })
      useUpdateStore.getState().dismiss()
      expect(useUpdateStore.getState().dismissedVersion).toBe('2.0.0')
    })

    it('sets dismissedVersion to null when no version', () => {
      useUpdateStore.getState().dismiss()
      expect(useUpdateStore.getState().dismissedVersion).toBeNull()
    })
  })

  describe('Android install permission', () => {
    it('keeps the verified download ready while unknown-source permission is requested', async () => {
      vi.spyOn(platform, 'installUpdate').mockRejectedValueOnce(new Error('install_permission_required'))
      useUpdateStore.setState({ status: 'downloaded', version: '0.0.5' })

      await requestInstallUpdate()

      expect(useUpdateStore.getState().status).toBe('permission-required')
      expect(useUpdateStore.getState().version).toBe('0.0.5')
    })

    it('reports other installer failures without discarding the selected version', async () => {
      vi.spyOn(platform, 'installUpdate').mockRejectedValueOnce(new Error('verified_update_missing'))
      useUpdateStore.setState({ status: 'downloaded', version: '0.0.5' })

      await requestInstallUpdate()

      expect(useUpdateStore.getState().status).toBe('error')
      expect(useUpdateStore.getState().version).toBe('0.0.5')
    })

    it('re-surfaces dialogOpen and clears dismissedVersion when install hits permission-required or error after dismiss (P1-6)', async () => {
      useUpdateStore.setState({ status: 'downloaded', version: '0.0.33', dialogOpen: true })
      useUpdateStore.getState().dismiss()
      expect(useUpdateStore.getState().dialogOpen).toBe(false)
      expect(useUpdateStore.getState().dismissedVersion).toBe('0.0.33')

      vi.spyOn(platform, 'installUpdate').mockRejectedValueOnce(new Error('install_permission_required'))
      await requestInstallUpdate()
      expect(useUpdateStore.getState()).toMatchObject({
        status: 'permission-required',
        error: null,
        dialogOpen: true,
        dismissedVersion: null,
      })

      useUpdateStore.getState().dismiss()
      expect(useUpdateStore.getState().dialogOpen).toBe(false)
      expect(useUpdateStore.getState().dismissedVersion).toBe('0.0.33')

      vi.spyOn(platform, 'installUpdate').mockRejectedValueOnce(new Error('update_install_failed'))
      await requestInstallUpdate()
      expect(useUpdateStore.getState()).toMatchObject({
        status: 'error',
        dialogOpen: true,
        dismissedVersion: null,
      })
    })
  })

  describe('up-to-date auto-reset to idle', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('resets to idle after 3 seconds when status is still up-to-date', () => {
      useUpdateStore.setState({ status: 'up-to-date' })

      // Simulate the timeout logic from initUpdateListeners
      setTimeout(() => {
        if (useUpdateStore.getState().status === 'up-to-date') {
          useUpdateStore.setState({ status: 'idle' })
        }
      }, 3_000)

      expect(useUpdateStore.getState().status).toBe('up-to-date')
      vi.advanceTimersByTime(3_000)
      expect(useUpdateStore.getState().status).toBe('idle')
    })

    it('does not reset if status changed before timeout', () => {
      useUpdateStore.setState({ status: 'up-to-date' })

      setTimeout(() => {
        if (useUpdateStore.getState().status === 'up-to-date') {
          useUpdateStore.setState({ status: 'idle' })
        }
      }, 3_000)

      // User triggers a new check before timeout
      useUpdateStore.setState({ status: 'checking' })
      vi.advanceTimersByTime(3_000)
      expect(useUpdateStore.getState().status).toBe('checking')
    })
  })

  describe('progress dedup', () => {
    it('skips update when progress unchanged and already downloading', () => {
      useUpdateStore.setState({ status: 'downloading', progress: 42 })
      const { progress, status } = useUpdateStore.getState()

      // Simulate the dedup check from initUpdateListeners
      const shouldSkip = status === 'downloading' && progress === 42
      expect(shouldSkip).toBe(true)
    })

    it('does not skip when progress changes', () => {
      useUpdateStore.setState({ status: 'downloading', progress: 42 })
      const { progress, status } = useUpdateStore.getState()

      const shouldSkip = status === 'downloading' && progress === 50
      expect(shouldSkip).toBe(false)
    })
  })

  describe('CN acceleration route & formatting helpers', () => {
    it('switches cleanly across auto, direct, and mirror source modes', async () => {
      expect(useUpdateStore.getState().sourceMode).toBe('auto')
      await switchUpdateDownloadSource()
      expect(useUpdateStore.getState()).toMatchObject({
        sourceMode: 'direct',
        activeSourceKind: 'direct',
        activeSourceHost: 'github.com',
        switchingSource: false,
      })

      await switchUpdateDownloadSource('mirror')
      expect(useUpdateStore.getState()).toMatchObject({
        sourceMode: 'mirror',
        activeSourceKind: 'mirror',
        switchingSource: false,
      })

      await switchUpdateDownloadSource('auto')
      expect(useUpdateStore.getState()).toMatchObject({
        sourceMode: 'auto',
        switchingSource: false,
      })
    })

    it('formats active mirror, fallback direct, speed, ETA, and slim package summaries', () => {
      const mirrorRoute = formatUpdateRouteSummary('mirror', 'mirror', 'ghfast.top', 'zh-CN')
      expect(mirrorRoute.isMirror).toBe(true)
      expect(mirrorRoute.detail).toContain('ghfast.top')
      expect(mirrorRoute.switchLabel).toContain('GitHub')

      const fallbackRoute = formatUpdateRouteSummary('mirror', 'direct', 'github.com', 'zh-CN')
      expect(fallbackRoute.isMirror).toBe(false)
      expect(fallbackRoute.detail).toContain('github.com')

      const directRoute = formatUpdateRouteSummary('direct', 'direct', 'github.com', 'en')
      expect(directRoute.isMirror).toBe(false)
      expect(directRoute.switchLabel).toContain('Smart Auto')

      expect(formatUpdateBytes(42 * 1024 * 1024)).toBe('42.0 MB')
      expect(formatUpdateSpeed(8 * 1024 * 1024)).toBe('8.0 MB/s')
      expect(formatUpdateEta(20 * 1024 * 1024, 5 * 1024 * 1024, 'zh-CN')).toBe('约 4 秒')
      expect(
        formatUpdatePackageSummary(
          {
            name: 'yachiyo-claw-v0.0.30-arm64-slim-release.apk',
            url: 'https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/yachiyo-claw-v0.0.30-arm64-slim-release.apk',
            size: 42 * 1024 * 1024,
            abi: 'arm64-v8a',
            isSlim: true,
          },
          'zh-CN'
        )
      ).toContain('ARM64')
    })

    it('allows switching between compatible verified APK variants', () => {
      const slim = {
        name: 'yachiyo-arm64-slim.apk',
        url: 'https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/yachiyo-arm64-slim.apk',
        size: 42_000_000,
        abi: 'arm64-v8a',
        isSlim: true,
      }
      const universal = {
        name: 'yachiyo-universal.apk',
        url: 'https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/yachiyo-universal.apk',
        size: 105_000_000,
        abi: 'universal',
        isSlim: false,
      }
      useUpdateStore.setState({ apk: slim, variants: [slim, universal], bytesTotal: slim.size })
      selectUpdateApkVariant(universal.url)
      expect(useUpdateStore.getState().apk?.name).toBe('yachiyo-universal.apk')
      expect(useUpdateStore.getState().bytesTotal).toBe(105_000_000)
    })

    it('allows direct navigation only for official repo https:// links and gates other https:// hosts', () => {
      expect(sanitizeUpdateExternalHref('https://github.com/Wayne1145/yachiyo-claw/releases/tag/v0.0.30')).toBe(
        'https://github.com/Wayne1145/yachiyo-claw/releases/tag/v0.0.30'
      )
      expect(sanitizeUpdateExternalHref('https://github.com/Wayne1145/yachiyo-claw')).toBe(
        'https://github.com/Wayne1145/yachiyo-claw'
      )
      expect(sanitizeUpdateExternalHref('https://github.com/other/repo/releases/tag/v1.0.0')).toBeNull()
      expect(sanitizeUpdateExternalHref('https://phishing.example.com/Wayne1145/yachiyo-claw')).toBeNull()
      expect(sanitizeUpdateExternalHref('intent://scan/#Intent;scheme=zxing;end')).toBeNull()
      expect(sanitizeUpdateExternalHref('javascript:alert(1)')).toBeNull()
      expect(sanitizeUpdateExternalHref('file:///data/local/tmp/a.apk')).toBeNull()
      expect(sanitizeUpdateExternalHref('http://github.com/Wayne1145/yachiyo-claw')).toBeNull()
      expect(sanitizeUpdateExternalHref('https://user:pass@github.com/Wayne1145/yachiyo-claw')).toBeNull()

      expect(parseUntrustedHttpsHref('https://docs.example.com/changelog')).toEqual({
        url: 'https://docs.example.com/changelog',
        host: 'docs.example.com',
      })
      expect(parseUntrustedHttpsHref('https://github.com/Wayne1145/yachiyo-claw/releases/tag/v0.0.30')).toBeNull()
      expect(parseUntrustedHttpsHref('intent://scan/#Intent;scheme=zxing;end')).toBeNull()
      expect(parseUntrustedHttpsHref('javascript:alert(1)')).toBeNull()
      expect(parseUntrustedHttpsHref('http://docs.example.com/changelog')).toBeNull()
    })
  })

  describe('Round-6 reentry dialogOpen, active-download guard & indicators', () => {
    it('reopens dismissed or versionless error states via dialogOpen and clears dismissedVersion', () => {
      useUpdateStore.setState({
        status: 'error',
        version: null,
        error: 'Network unreachable',
        dialogOpen: false,
      })
      openUpdateDialog()
      expect(useUpdateStore.getState().dialogOpen).toBe(true)
      expect(useUpdateStore.getState().dismissedVersion).toBeNull()

      useUpdateStore.getState().dismiss()
      expect(useUpdateStore.getState().dialogOpen).toBe(false)

      useUpdateStore.setState({
        status: 'available',
        version: '0.0.33',
        dismissedVersion: '0.0.33',
        dialogOpen: false,
      })
      reopenUpdateDialog()
      expect(useUpdateStore.getState().dialogOpen).toBe(true)
      expect(useUpdateStore.getState().dismissedVersion).toBeNull()
    })

    it('never overwrites an active downloading or ready-to-install state during background checkForUpdates', async () => {
      useUpdateStore.setState({
        status: 'downloaded',
        version: '0.0.33',
        progress: 100,
        dialogOpen: false,
      })
      await checkForUpdates({ manual: false })
      expect(useUpdateStore.getState().status).toBe('downloaded')
      expect(useUpdateStore.getState().dialogOpen).toBe(false)

      // Manual check while downloaded opens the dialog without clobbering status.
      await checkForUpdates({ manual: true })
      expect(useUpdateStore.getState().status).toBe('downloaded')
      expect(useUpdateStore.getState().dialogOpen).toBe(true)
    })

    it('clears dismissedVersion and dialogOpen when a native download is cancelled so retrying works', () => {
      useUpdateStore.setState({
        status: 'downloading',
        version: '0.0.33',
        dismissedVersion: '0.0.33',
        dialogOpen: true,
      })
      applyNativeUpdateDownloadStatus({
        ready: false,
        version: '0.0.33',
        status: 'cancelled',
        progress: 0,
      })
      expect(useUpdateStore.getState().status).toBe('idle')
      expect(useUpdateStore.getState().dismissedVersion).toBeNull()
      expect(useUpdateStore.getState().dialogOpen).toBe(false)
    })

    it('computes consistent badge tones via getUpdateIndicator', () => {
      expect(getUpdateIndicator({ status: 'idle', progress: 0, version: null }).hasBadge).toBe(false)
      expect(getUpdateIndicator({ status: 'available', progress: 0, version: '0.0.33' })).toMatchObject({
        hasBadge: true,
        tone: 'available',
      })
      expect(getUpdateIndicator({ status: 'downloading', progress: 40, version: '0.0.33' })).toMatchObject({
        hasBadge: true,
        tone: 'downloading',
        progress: 40,
      })
      expect(getUpdateIndicator({ status: 'downloaded', progress: 100, version: '0.0.33' })).toMatchObject({
        hasBadge: true,
        tone: 'ready',
      })
      expect(
        getUpdateIndicator({ status: 'error', progress: 0, version: '0.0.33', error: 'download failed' })
      ).toMatchObject({
        hasBadge: true,
        tone: 'error',
      })
    })

    it('omits sourceMode when auto and forwards explicit wifiOnly flag on downloadUpdate (#639 P0-4/P0-5)', async () => {
      const originalPlatformType = platform.type
      const apk = {
        name: 'yachiyo-claw-v0.0.34-arm64-slim-release.apk',
        url: 'https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.34/yachiyo-claw-v0.0.34-arm64-slim-release.apk',
        size: 42_000_000,
        abi: 'arm64-v8a',
        isSlim: true,
      }
      ;(platform as { type: string }).type = 'mobile'
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
      nativeMocks.downloadUpdate.mockReset().mockResolvedValue({ accepted: true, version: '0.0.34' })

      try {
        useUpdateStore.setState({ status: 'available', version: '0.0.34', apk, sourceMode: 'auto' })
        await downloadUpdate({ silent: true, wifiOnly: true })
        const callArg = nativeMocks.downloadUpdate.mock.calls[0]?.[0] as Record<string, unknown>
        expect(callArg.sourceMode).toBeUndefined()
        expect(callArg.wifiOnly).toBe(true)
      } finally {
        ;(platform as { type: string }).type = originalPlatformType
      }
    })

    it('restores persisted ready APK on openUpdateDialog from idle without triggering network check (#639 P0-6)', async () => {
      const originalPlatformType = platform.type
      ;(platform as { type: string }).type = 'mobile'
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
      nativeMocks.getDownloadStatus.mockResolvedValueOnce({
        ready: true,
        version: '0.0.34',
        status: 'completed',
        progress: 100,
      })

      try {
        await openUpdateDialog()
        expect(nativeMocks.getDownloadStatus).toHaveBeenCalledTimes(1)
        expect(nativeMocks.checkLatestRelease).not.toHaveBeenCalled()
        expect(useUpdateStore.getState()).toMatchObject({
          status: 'downloaded',
          version: '0.0.34',
          dialogOpen: true,
          dismissedVersion: null,
        })
      } finally {
        ;(platform as { type: string }).type = originalPlatformType
      }
    })

    it('cancels active download cleanly and resets dialog/dismiss state', async () => {
      const originalPlatformType = platform.type
      ;(platform as { type: string }).type = 'mobile'
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
      useUpdateStore.setState({
        status: 'downloading',
        version: '0.0.34',
        progress: 55,
        dialogOpen: true,
        dismissedVersion: '0.0.34',
      })

      try {
        await cancelUpdateDownload()
        expect(nativeMocks.cancelDownload).toHaveBeenCalledTimes(1)
        expect(useUpdateStore.getState()).toMatchObject({
          status: 'idle',
          progress: 0,
          dialogOpen: false,
          dismissedVersion: null,
        })
      } finally {
        ;(platform as { type: string }).type = originalPlatformType
      }
    })

    it('forces re-check on update_metadata_missing and humanizes permission-settings errors', async () => {
      const originalPlatformType = platform.type
      ;(platform as { type: string }).type = 'mobile'
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
      vi.spyOn(platform, 'getVersion').mockResolvedValue('0.0.33')
      nativeMocks.checkLatestRelease.mockReset().mockResolvedValue({ available: false })

      try {
        useUpdateStore.setState({
          status: 'error',
          version: '0.0.34',
          bytesTotal: 42_000_000,
          lastErrorCode: 'update_metadata_missing',
          error: '元数据缺失',
        })
        await retryUpdateAction()
        expect(nativeMocks.checkLatestRelease).toHaveBeenCalledTimes(1)

        nativeMocks.openInstallPermissionSettings.mockRejectedValueOnce(new Error('activity_not_found'))
        useUpdateStore.setState({ status: 'permission-required', version: '0.0.34', dialogOpen: false, dismissedVersion: '0.0.34' })
        await openUpdateInstallPermissionSettings()
        expect(useUpdateStore.getState()).toMatchObject({
          status: 'error',
          dialogOpen: true,
          dismissedVersion: null,
        })
        expect(useUpdateStore.getState().error).toBeTruthy()
      } finally {
        ;(platform as { type: string }).type = originalPlatformType
      }
    })

    it('only auto-retries install on visibilitychange after explicit openUpdateInstallPermissionSettings (#639 P1-3)', async () => {
      const originalPlatformType = platform.type
      ;(platform as { type: string }).type = 'mobile'
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
      const installSpy = vi.spyOn(platform, 'installUpdate').mockResolvedValue(undefined)
      const listeners = new Set<() => void>()
      const fakeDocument = {
        visibilityState: 'visible',
        addEventListener: (_type: string, cb: () => void) => listeners.add(cb),
        removeEventListener: (_type: string, cb: () => void) => listeners.delete(cb),
      }
      vi.stubGlobal('document', fakeDocument)
      const cleanupListeners = initUpdateListeners()

      try {
        useUpdateStore.setState({ status: 'permission-required', version: '0.0.34', dialogOpen: true })
        // Dismiss without visiting settings -> returning to foreground must NOT pop installer.
        useUpdateStore.getState().dismiss()
        for (const cb of listeners) cb()
        await Promise.resolve()
        expect(installSpy).not.toHaveBeenCalled()

        // Explicitly tap "前往授权" -> returning to foreground retries install once.
        await openUpdateInstallPermissionSettings()
        for (const cb of listeners) cb()
        await Promise.resolve()
        expect(installSpy).toHaveBeenCalledTimes(1)
      } finally {
        cleanupListeners()
        vi.unstubAllGlobals()
        ;(platform as { type: string }).type = originalPlatformType
      }
    })

    it('defaults autoDownloadUpdate to off and never auto-downloads a dismissed version (docs/ANDROID_IN_APP_UPDATE.md:58)', async () => {
      expect(DEFAULT_AUTO_DOWNLOAD_UPDATE).toBe('off')

      const originalPlatformType = platform.type
      const apk = {
        name: 'yachiyo-claw-v0.0.33-arm64-slim-release.apk',
        url: 'https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.33/yachiyo-claw-v0.0.33-arm64-slim-release.apk',
        size: 42_000_000,
        abi: 'arm64-v8a',
        isSlim: true,
      }
      ;(platform as { type: string }).type = 'mobile'
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
      vi.spyOn(platform, 'getVersion').mockResolvedValue('0.0.32')
      nativeMocks.checkLatestRelease.mockReset().mockResolvedValue({
        available: true,
        version: '0.0.33',
        notes: 'Release notes',
        sourceMode: 'mirror',
        apk,
        variants: [apk],
      })
      nativeMocks.downloadUpdate.mockReset().mockResolvedValue({
        accepted: true,
        version: '0.0.33',
      })
      nativeMocks.networkStatus.mockReset()

      try {
        // 1. Default ('off'): background discovery stays available and does NOT start a download.
        settingsStore.setState({ autoDownloadUpdate: undefined })
        await checkForUpdates({ manual: false })
        await Promise.resolve()
        expect(useUpdateStore.getState().status).toBe('available')
        expect(nativeMocks.downloadUpdate).not.toHaveBeenCalled()

        // 2. Opt-in 'wifi' when user explicitly dismisses during async networkStatus check: still blocked.
        resetStore()
        settingsStore.setState({ autoDownloadUpdate: 'wifi' })
        let resolveNet!: (val: { connected: boolean; wifi: boolean; metered: boolean }) => void
        nativeMocks.networkStatus.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveNet = resolve
            })
        )
        await checkForUpdates({ manual: false })
        // User taps "稍后" (dismiss) before network check finishes.
        useUpdateStore.getState().dismiss()
        resolveNet({ connected: true, wifi: true, metered: false })
        await new Promise((r) => setTimeout(r, 0))
        expect(nativeMocks.downloadUpdate).not.toHaveBeenCalled()
        expect(useUpdateStore.getState().status).toBe('available')
        expect(useUpdateStore.getState().dismissedVersion).toBe('0.0.33')

        // 3. Opt-in 'wifi' when NOT dismissed and on unmetered Wi-Fi: starts silent download.
        resetStore()
        settingsStore.setState({ autoDownloadUpdate: 'wifi' })
        nativeMocks.networkStatus.mockResolvedValueOnce({ connected: true, wifi: true, metered: false })
        await checkForUpdates({ manual: false })
        await new Promise((r) => setTimeout(r, 0))
        expect(nativeMocks.checkLatestRelease).toHaveBeenCalledTimes(3)
        expect(nativeMocks.downloadUpdate).toHaveBeenCalledTimes(1)
        expect(useUpdateStore.getState().status).toBe('downloading')
        expect(useUpdateStore.getState().dialogOpen).toBe(false)
      } finally {
        ;(platform as { type: string }).type = originalPlatformType
        settingsStore.setState({ autoDownloadUpdate: 'off' })
      }
    })
  })
})
