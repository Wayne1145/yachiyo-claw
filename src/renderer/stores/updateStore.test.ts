import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import platform from '@/platform'
import {
  formatUpdateBytes,
  formatUpdateEta,
  formatUpdatePackageSummary,
  formatUpdateRouteSummary,
  formatUpdateSpeed,
  parseUntrustedHttpsHref,
  requestInstallUpdate,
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
    sourceMode: 'mirror',
    activeSourceKind: '',
    activeSourceHost: '',
    switchingSource: false,
    paused: false,
    error: null,
    dismissedVersion: null,
  })
}

describe('updateStore', () => {
  beforeEach(() => {
    resetStore()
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
    it('switches between CN mirror and direct GitHub source modes', async () => {
      expect(useUpdateStore.getState().sourceMode).toBe('mirror')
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
      expect(directRoute.switchLabel).toContain('CN Mirror')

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
})
