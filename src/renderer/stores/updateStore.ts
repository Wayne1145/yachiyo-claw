import { Capacitor } from '@capacitor/core'
import { DEFAULT_AUTO_DOWNLOAD_UPDATE } from '@shared/types/settings'
import { t } from 'i18next'
import { create } from 'zustand'
import platform from '@/platform'
import { yachiyoDownloadsNative } from '@/platform/native/yachiyo_downloads'
import {
  type NativeUpdateApkVariant,
  type NativeUpdateDownloadStatus,
  type UpdateSourceMode,
  yachiyoUpdateNative,
} from '@/platform/native/yachiyo_update'
import { settingsStore } from '@/stores/settingsStore'

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'permission-required'
  | 'error'

interface UpdateState {
  status: UpdateStatus
  progress: number
  bytesDownloaded: number
  bytesTotal: number
  bytesPerSecond: number
  version: string | null
  notes: string
  releaseUrl: string | null
  apk: NativeUpdateApkVariant | null
  variants: NativeUpdateApkVariant[]
  sourceMode: UpdateSourceMode
  activeSourceKind: UpdateSourceMode | ''
  activeSourceHost: string
  switchingSource: boolean
  paused: boolean
  error: string | null
  dismissedVersion: string | null
  dialogOpen: boolean
}

export interface UpdateIndicator {
  hasBadge: boolean
  tone: 'available' | 'downloading' | 'ready' | 'error' | 'idle'
  progress: number
  version: string | null
  status: UpdateStatus
}

export function getUpdateIndicator(
  state: Pick<UpdateState, 'status' | 'progress' | 'version'>
): UpdateIndicator {
  if (state.status === 'downloaded' || state.status === 'permission-required') {
    return {
      hasBadge: true,
      tone: 'ready',
      progress: 100,
      version: state.version,
      status: state.status,
    }
  }
  if (state.status === 'downloading') {
    return {
      hasBadge: true,
      tone: 'downloading',
      progress: state.progress,
      version: state.version,
      status: state.status,
    }
  }
  if (state.status === 'available') {
    return {
      hasBadge: true,
      tone: 'available',
      progress: state.progress,
      version: state.version,
      status: state.status,
    }
  }
  if (state.status === 'error') {
    return {
      hasBadge: false,
      tone: 'error',
      progress: state.progress,
      version: state.version,
      status: state.status,
    }
  }
  return {
    hasBadge: false,
    tone: 'idle',
    progress: state.progress,
    version: state.version,
    status: state.status,
  }
}

export function useUpdateIndicator(): UpdateIndicator {
  const status = useUpdateStore((state) => state.status)
  const progress = useUpdateStore((state) => state.progress)
  const version = useUpdateStore((state) => state.version)
  return getUpdateIndicator({ status, progress, version })
}

interface UpdateActions {
  dismiss(): void
}

export const useUpdateStore = create<UpdateState & UpdateActions>((set, get) => ({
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
  dialogOpen: false,

  dismiss() {
    const { status, version } = get()
    set({
      dialogOpen: false,
      dismissedVersion: version,
      ...(status === 'up-to-date' ? { status: 'idle' } : {}),
    })
  },
}))

const UPDATE_ERROR_KEYS: Record<string, string> = {
  update_version_not_newer: '更新包版本不高于当前版本，已清理旧安装包。',
  update_signature_mismatch: '更新包签名与当前应用不一致，安装已阻止。',
  update_package_invalid: '更新包不是有效的 Yachiyo Claw 安装包。',
  update_digest_mismatch: '更新包完整性校验失败，请重新下载。',
  download_integrity_failed: '更新包完整性校验失败，请重新下载。',
  verified_update_missing: '已下载的更新包不存在或已失效，请重新下载。',
  update_storage_unavailable: '无法写入更新包，请检查设备剩余空间。',
  update_install_failed: '无法启动 Android 安装程序，请检查安装权限后重试。',
  update_permission_settings_unavailable: '当前系统无法打开安装权限设置页，请在系统设置中手动允许安装未知应用。',
  update_download_failed: '更新下载失败，请检查网络或镜像设置后重试。',
  update_metadata_missing: '更新下载信息已失效，请重新检查更新。',
  update_check_timeout: '检查更新超时，请检查网络或切换国内加速后重试。',
  update_check_failed: '检查更新失败，请检查网络连接后重试。',
  update_sidecar_invalid: '更新校验文件无效，请切换下载源后重试。',
  update_sidecar_too_large: '更新校验文件异常，请切换下载源后重试。',
  update_redirect_not_allowed: '下载跳转地址不在允许的安全范围内，已阻止下载。',
  update_url_not_allowed: '更新包地址不在官方受信任范围内，已阻止下载。',
  download_range_mismatch: '镜像节点分段异常，请切换下载源后重试。',
  download_range_unsupported: '当前下载源不支持断点续传，请切换下载源后重试。',
  feature_disabled: '软件更新功能已在功能管理中关闭。',
}

export function humanizeUpdateError(error: unknown): string {
  const code = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const key = UPDATE_ERROR_KEYS[code] || '更新操作失败，请稍后重试。'
  const translated = t(key)
  return typeof translated === 'string' && translated ? translated : key
}

function isZhLanguage(language?: string): boolean {
  const lang = (language || '').toLowerCase()
  return !lang || lang.startsWith('zh')
}

const TRUSTED_UPDATE_REPO_PREFIX = '/wayne1145/yachiyo-claw'

/**
 * Only allow direct external navigation to official Yachiyo Claw GitHub repository HTTPS URLs.
 * Prevents hijacked mirrors from injecting phishing links or arbitrary schemes into release notes.
 */
export function sanitizeUpdateExternalHref(href?: string | null): string | null {
  if (!href) return null
  try {
    const parsed = new URL(href.trim())
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return null
    if (parsed.hostname.toLowerCase() !== 'github.com') return null
    const lowerPath = parsed.pathname.toLowerCase()
    if (lowerPath.includes('/../') || lowerPath.endsWith('/..') || lowerPath.includes('%2e%2e')) return null
    if (lowerPath !== TRUSTED_UPDATE_REPO_PREFIX && !lowerPath.startsWith(`${TRUSTED_UPDATE_REPO_PREFIX}/`)) {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

/**
 * Parses non-allowlisted https:// URLs so UI can show an explicit full-host confirmation
 * before opening external links; rejects all non-https schemes (intent:, javascript:, file:, http:).
 */
export function parseUntrustedHttpsHref(href?: string | null): { url: string; host: string } | null {
  if (!href) return null
  if (sanitizeUpdateExternalHref(href)) return null
  try {
    const parsed = new URL(href.trim())
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) return null
    return { url: parsed.toString(), host: parsed.host }
  } catch {
    return null
  }
}

export function formatUpdateBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const power = Math.max(0, Math.min(Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)), units.length - 1))
  return `${(value / 1024 ** power).toFixed(power > 1 ? 1 : 0)} ${units[power]}`
}

export function formatUpdateSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return ''
  return `${formatUpdateBytes(bytesPerSecond)}/s`
}

export function formatUpdateEta(remainingBytes: number, bytesPerSecond: number, language?: string): string {
  if (
    !Number.isFinite(remainingBytes) ||
    !Number.isFinite(bytesPerSecond) ||
    remainingBytes <= 0 ||
    bytesPerSecond <= 0
  ) {
    return ''
  }
  const seconds = Math.max(1, Math.round(remainingBytes / bytesPerSecond))
  const zh = isZhLanguage(language)
  if (seconds < 60) return zh ? `约 ${seconds} 秒` : `~${seconds}s left`
  const minutes = Math.floor(seconds / 60)
  const remSeconds = seconds % 60
  if (minutes < 60) {
    return zh ? `约 ${minutes} 分 ${remSeconds} 秒` : `~${minutes}m ${remSeconds}s left`
  }
  const hours = Math.floor(minutes / 60)
  return zh ? `约 ${hours} 小时 ${minutes % 60} 分` : `~${hours}h ${minutes % 60}m left`
}

export function formatUpdateRouteSummary(
  sourceMode: UpdateSourceMode,
  activeSourceKind: UpdateSourceMode | '',
  activeSourceHost: string,
  language?: string
): {
  title: string
  detail: string
  switchLabel: string
  isMirror: boolean
} {
  const zh = isZhLanguage(language)
  const effectiveKind = activeSourceKind || sourceMode
  const isMirror = effectiveKind === 'mirror'
  const host = activeSourceHost.trim()
  if (sourceMode === 'mirror') {
    const title = isMirror
      ? zh
        ? '国内高速镜像'
        : 'China Acceleration Mirror'
      : zh
        ? '已自动回退 GitHub 直连'
        : 'Auto Fallback · GitHub Direct'
    const detail = host
      ? isMirror
        ? zh
          ? `当前节点：${host}（多源测速 · 断点续传）`
          : `Node: ${host} (multi-mirror · resumable)`
        : zh
          ? `镜像暂不可用，已自动切至 ${host}`
          : `Mirrors unavailable; fell back to ${host}`
      : zh
        ? '多镜像并行测速择优，失败自动切换'
        : 'Parallel mirror race with auto failover'
    return {
      title,
      detail,
      switchLabel: zh ? '切到 GitHub 直连' : 'Switch to Direct',
      isMirror,
    }
  }

  return {
    title: zh ? 'GitHub 官方直连' : 'GitHub Direct',
    detail: zh ? '直接从 github.com 多线程下载' : 'Direct multi-thread download from github.com',
    switchLabel: zh ? '切到国内加速' : 'Use CN Mirror',
    isMirror: false,
  }
}

export function formatUpdatePackageSummary(apk: NativeUpdateApkVariant | null, language?: string): string {
  if (!apk) return ''
  const zh = isZhLanguage(language)
  const sizeText = apk.size > 0 ? formatUpdateBytes(apk.size) : ''
  const abiText = apk.abi === 'arm64-v8a' ? 'ARM64' : apk.abi === 'x86_64' ? 'x86_64' : zh ? '通用包' : 'Universal'
  const slimText = apk.isSlim ? (zh ? '精简高速版' : 'Slim') : zh ? '标准版' : 'Standard'
  return [abiText, slimText, sizeText].filter(Boolean).join(' · ')
}

export function getUpdateDialogCopy(language?: string) {
  const zh = isZhLanguage(language)
  return {
    availableLead: zh
      ? '新版本已准备好，支持多源加速下载与断点续传。'
      : 'A new release is ready with accelerated, resumable download.',
    downloadingLead: zh
      ? '正在后台高速下载，关闭窗口后仍会继续。'
      : 'Downloading in the background. You can safely close this sheet.',
    downloadedLead: zh
      ? '新版本安装包已就绪，点击下方按钮即可完成升级。'
      : 'The verified update package is ready to install.',
    permissionLead: zh
      ? '请允许 Yachiyo Claw 安装应用更新，授权后返回此处继续安装。'
      : 'Allow Yachiyo Claw to install app updates, then return here to continue.',
    errorLead: zh
      ? '更新遇到网络或校验问题，可切换下载线路后重试。'
      : 'Update encountered a network or verification issue. Try switching sources and retrying.',
    probingMirror: zh ? '正在并行测速优选最快节点…' : 'Selecting fastest download mirror…',
    pausedLabel: zh ? '已暂停，进度已保留' : 'Paused (progress saved)',
    pauseAction: zh ? '暂停' : 'Pause',
    resumeAction: zh ? '继续下载' : 'Resume',
    backgroundAction: zh ? '后台下载' : 'Continue in Background',
    openDownloadsAction: zh ? '前往下载管理' : 'Open Downloads',
    switchingRoute: zh ? '切换中…' : 'Switching…',
    packageLabel: zh ? '安装包' : 'Package',
    verifiedFooter: zh
      ? '安装包将在完整性与官方签名校验通过后才允许安装'
      : 'Packages are installed only after integrity and official signature checks pass',
    externalLinkConfirmTitle: zh ? '确认访问外部网站' : 'Confirm external website',
    externalLinkConfirmHint: zh
      ? '该链接不属于官方仓库域名，请核对完整域名后再打开：'
      : 'This link points outside the official repository. Verify the host before opening:',
    externalLinkOpenAction: zh ? '继续打开' : 'Open Link',
    externalLinkCancelAction: zh ? '取消' : 'Cancel',
    genericError: zh ? '更新操作失败，请稍后重试。' : 'Update failed. Please try again later.',
  }
}

function isNativeAndroidUpdaterAvailable(): boolean {
  return platform.type === 'mobile' && Capacitor.isNativePlatform()
}

export async function refreshUpdateDownloadSource(): Promise<void> {
  if (!isNativeAndroidUpdaterAvailable()) return
  try {
    const info = await yachiyoUpdateNative.getDownloadSource()
    if (info.available === false) return
    useUpdateStore.setState({
      sourceMode: info.mode === 'direct' ? 'direct' : 'mirror',
      activeSourceKind: info.activeSourceKind || info.mode || 'mirror',
      activeSourceHost: info.activeSourceHost || '',
    })
  } catch {
    // Non-fatal: keep default source mode.
  }
}

export async function switchUpdateDownloadSource(targetMode?: UpdateSourceMode): Promise<void> {
  const state = useUpdateStore.getState()
  const nextMode: UpdateSourceMode = targetMode ?? (state.sourceMode === 'mirror' ? 'direct' : 'mirror')
  useUpdateStore.setState({ switchingSource: true })
  try {
    if (isNativeAndroidUpdaterAvailable()) {
      const result = await yachiyoUpdateNative.setDownloadSource({ mode: nextMode })
      if (result.available === false) {
        throw new Error(result.reason || 'feature_disabled')
      }
      useUpdateStore.setState({
        sourceMode: result.mode,
        activeSourceKind: result.activeSourceKind || result.mode,
        activeSourceHost: result.activeSourceHost || '',
        switchingSource: false,
      })
      if (result.switchedActiveDownload || useUpdateStore.getState().status === 'downloading') {
        startUpdateDownloadMonitor()
      }
      return
    }
    useUpdateStore.setState({
      sourceMode: nextMode,
      activeSourceKind: nextMode,
      activeSourceHost: nextMode === 'direct' ? 'github.com' : '',
      switchingSource: false,
    })
  } catch (error) {
    useUpdateStore.setState({
      switchingSource: false,
      error: humanizeUpdateError(error),
    })
  }
}

export function selectUpdateApkVariant(url: string): void {
  const { variants } = useUpdateStore.getState()
  const matched = variants.find((variant) => variant.url === url)
  if (!matched) return
  useUpdateStore.setState({
    apk: matched,
    bytesTotal: matched.size,
  })
}

export async function requestInstallUpdate() {
  try {
    await platform.installUpdate()
  } catch (error) {
    if (error instanceof Error && error.message === 'install_permission_required') {
      useUpdateStore.setState({
        status: 'permission-required',
        error: null,
        dialogOpen: true,
        dismissedVersion: null,
      })
      return
    }
    useUpdateStore.setState({
      status: 'error',
      error: humanizeUpdateError(error),
      dialogOpen: true,
      dismissedVersion: null,
    })
  }
}

export async function openUpdateInstallPermissionSettings() {
  try {
    await platform.openUpdateInstallPermissionSettings?.()
    // Keep this state while Android Settings is in front. The visibility
    // listener below retries installation as soon as the user returns.
    useUpdateStore.setState({ status: 'permission-required', error: null })
  } catch {
    useUpdateStore.setState({
      status: 'error',
      error: t('Update failed'),
      dialogOpen: true,
      dismissedVersion: null,
    })
  }
}

export async function downloadUpdate(options?: { silent?: boolean; wifiOnly?: boolean }) {
  const state = useUpdateStore.getState()
  useUpdateStore.setState({
    status: 'downloading',
    progress: state.paused ? state.progress : 0,
    bytesPerSecond: 0,
    paused: false,
    error: null,
    ...(options?.silent ? {} : { dismissedVersion: null }),
  })
  try {
    if (isNativeAndroidUpdaterAvailable() && state.version && state.apk) {
      const payload = {
        version: state.version,
        url: state.apk.url,
        size: state.apk.size,
        sha256: state.apk.sha256,
        sha256SidecarUrl: state.apk.sha256SidecarUrl,
        sourceMode: state.sourceMode,
        ...(options?.wifiOnly ? { wifiOnly: true } : {}),
      } as Parameters<typeof yachiyoUpdateNative.downloadUpdate>[0]
      const response = await yachiyoUpdateNative.downloadUpdate(payload)
      if (response && response.available === false) {
        throw new Error(response.reason || 'feature_disabled')
      }
      startUpdateDownloadMonitor()
      return
    }
    if (state.paused && state.version && platform.resumeUpdate) {
      await platform.resumeUpdate(state.version)
      startUpdateDownloadMonitor()
      return
    }
    await platform.downloadUpdate?.()
    startUpdateDownloadMonitor()
  } catch (error) {
    const message = humanizeUpdateError(error)
    useUpdateStore.setState({ status: 'error', error: message, progress: 0, bytesPerSecond: 0, paused: false })
  }
}

export async function pauseUpdateDownload() {
  const { version } = useUpdateStore.getState()
  if (!version) return
  stopUpdateDownloadMonitor()
  try {
    if (platform.pauseUpdate) {
      await platform.pauseUpdate(version)
    } else if (isNativeAndroidUpdaterAvailable()) {
      await yachiyoUpdateNative.pauseDownload({ version })
    }
    useUpdateStore.setState({ status: 'available', paused: true, bytesPerSecond: 0, error: null })
  } catch (error) {
    useUpdateStore.setState({ status: 'error', error: humanizeUpdateError(error) })
  }
}

export async function retryUpdateAction() {
  useUpdateStore.setState({ dismissedVersion: null, dialogOpen: true })
  const state = useUpdateStore.getState()
  if (state.version && (state.apk || state.bytesTotal > 0)) {
    await downloadUpdate()
    return
  }
  await checkForUpdates({ manual: true })
}

function scheduleUpToDateAutoReset() {
  setTimeout(() => {
    const current = useUpdateStore.getState()
    if (current.status === 'up-to-date' && !current.dialogOpen) {
      useUpdateStore.setState({ status: 'idle' })
    }
  }, 3_000)
}

let activeCheckPromise: Promise<void> | null = null
let pendingRestorePromise: Promise<void> | null = null

async function maybeAutoDownloadAvailableUpdate(): Promise<void> {
  if (!isNativeAndroidUpdaterAvailable()) return
  const mode = settingsStore.getState().autoDownloadUpdate ?? DEFAULT_AUTO_DOWNLOAD_UPDATE
  if (mode === 'off') return
  const initial = useUpdateStore.getState()
  if (
    initial.status !== 'available' ||
    !initial.version ||
    !initial.apk ||
    initial.dismissedVersion === initial.version
  ) {
    return
  }
  const targetVersion = initial.version
  if (mode === 'wifi') {
    const net = await yachiyoDownloadsNative.networkStatus().catch(() => null)
    if (!net || !net.connected || !net.wifi || net.metered) return
  }
  const latest = useUpdateStore.getState()
  // Never start a background download after the user explicitly dismissed this version (docs/ANDROID_IN_APP_UPDATE.md:58).
  if (
    latest.status !== 'available' ||
    latest.version !== targetVersion ||
    !latest.apk ||
    latest.dismissedVersion === targetVersion
  ) {
    return
  }
  await downloadUpdate({ silent: true, wifiOnly: mode === 'wifi' })
}

export async function checkForUpdates(options?: { manual?: boolean }) {
  const manual = Boolean(options?.manual)
  if (activeCheckPromise) {
    if (manual) {
      useUpdateStore.setState({ dismissedVersion: null, dialogOpen: true })
    }
    return activeCheckPromise
  }

  const run = (async () => {
    if (pendingRestorePromise) {
      await pendingRestorePromise.catch(() => undefined)
    }

    const current = useUpdateStore.getState()
    const hasActiveTransferOrInstall =
      current.status === 'downloading' || current.status === 'downloaded' || current.status === 'permission-required'
    if (hasActiveTransferOrInstall) {
      if (manual) {
        useUpdateStore.setState({ dismissedVersion: null, dialogOpen: true })
      }
      return
    }

    useUpdateStore.setState({
      status: 'checking',
      error: null,
      ...(manual ? { dismissedVersion: null, dialogOpen: true } : {}),
    })
    try {
      if (isNativeAndroidUpdaterAvailable()) {
        const currentVersion = await platform.getVersion().catch(() => '')
        const nativeResult = await yachiyoUpdateNative.checkLatestRelease({ currentVersion })
        if (nativeResult.reason === 'feature_disabled') {
          useUpdateStore.setState({ status: 'idle', dialogOpen: false })
          return
        }
        const nextSourceMode: UpdateSourceMode =
          nativeResult.sourceMode === 'direct'
            ? 'direct'
            : nativeResult.sourceMode === 'mirror'
              ? 'mirror'
              : useUpdateStore.getState().sourceMode
        if (nativeResult.available && nativeResult.version && nativeResult.apk) {
          const { dismissedVersion, dialogOpen } = useUpdateStore.getState()
          const nextDismissedVersion = manual
            ? null
            : dismissedVersion === nativeResult.version
              ? dismissedVersion
              : null
          useUpdateStore.setState({
            status: 'available',
            version: nativeResult.version,
            notes: nativeResult.notes || '',
            releaseUrl: nativeResult.releaseUrl || null,
            apk: nativeResult.apk,
            variants:
              nativeResult.variants && nativeResult.variants.length > 0 ? nativeResult.variants : [nativeResult.apk],
            bytesDownloaded: 0,
            bytesTotal: nativeResult.apk.size || 0,
            bytesPerSecond: 0,
            progress: 0,
            paused: false,
            sourceMode: nextSourceMode,
            activeSourceKind: nextSourceMode,
            activeSourceHost: nextSourceMode === 'direct' ? 'github.com' : '',
            error: null,
            dismissedVersion: nextDismissedVersion,
            dialogOpen: manual ? true : dialogOpen,
          })
          if (!manual && nextDismissedVersion !== nativeResult.version) {
            void maybeAutoDownloadAvailableUpdate()
          }
          return
        }
        useUpdateStore.setState({
          status: 'up-to-date',
          sourceMode: nextSourceMode,
          error: null,
        })
        scheduleUpToDateAutoReset()
        return
      }

      const result = await platform.checkForUpdate?.()
      if (result && !result.started && useUpdateStore.getState().status === 'checking') {
        useUpdateStore.setState({ status: 'idle' })
      }
    } catch (error) {
      if (useUpdateStore.getState().status === 'checking') {
        const code = error instanceof Error ? error.message : ''
        const message = code && code in UPDATE_ERROR_KEYS ? humanizeUpdateError(code) : t('Failed to check for updates')
        useUpdateStore.setState({
          status: 'error',
          error: message,
          ...(manual ? { dismissedVersion: null, dialogOpen: true } : {}),
        })
      }
    }
  })()

  activeCheckPromise = run
  try {
    await run
  } finally {
    if (activeCheckPromise === run) {
      activeCheckPromise = null
    }
  }
}

let startupTimer: ReturnType<typeof setTimeout> | undefined

export function scheduleStartupUpdateCheck(enabled: boolean, delay = 3_000) {
  if (!enabled || platform.type !== 'mobile' || startupTimer) return
  startupTimer = setTimeout(() => {
    startupTimer = undefined
    void checkForUpdates({ manual: false })
  }, delay)
}

export function cancelStartupUpdateCheck() {
  if (startupTimer) {
    clearTimeout(startupTimer)
    startupTimer = undefined
  }
}

/** Explicitly opens the update dialog across every state (triggering a manual check when idle). */
export function openUpdateDialog() {
  const state = useUpdateStore.getState()
  if (state.status === 'idle') {
    void checkForUpdates({ manual: true })
    return
  }
  useUpdateStore.setState({ dialogOpen: true, dismissedVersion: null })
}

/** Allows Settings, About, Dock quick menu, and notifications to reopen or initiate an update dialog. */
export function reopenUpdateDialog() {
  openUpdateDialog()
}

/** Shared entrypoint for manual check actions (Dock quick menu, Settings, About). */
export function triggerManualUpdateCheck() {
  return checkForUpdates({ manual: true })
}

/** Legacy desktop entrypoint retained for existing callers. */
export function installUpdate() {
  void requestInstallUpdate()
}

let initialized = false
let downloadMonitorTimer: ReturnType<typeof setTimeout> | undefined
let downloadMonitorGeneration = 0
let consecutivePollErrors = 0
const MAX_CONSECUTIVE_POLL_ERRORS = 5

export function stopUpdateDownloadMonitor() {
  downloadMonitorGeneration += 1
  consecutivePollErrors = 0
  if (downloadMonitorTimer) clearTimeout(downloadMonitorTimer)
  downloadMonitorTimer = undefined
}

export function applyNativeUpdateDownloadStatus(result: NativeUpdateDownloadStatus): boolean {
  const current = useUpdateStore.getState()
  const version = result.version || current.version
  const sourcePatch: Partial<UpdateState> = {}
  if (result.sourceMode === 'mirror' || result.sourceMode === 'direct') {
    sourcePatch.sourceMode = result.sourceMode
  }
  if (result.activeSourceKind !== undefined) {
    sourcePatch.activeSourceKind = result.activeSourceKind
  }
  if (result.activeSourceHost !== undefined) {
    sourcePatch.activeSourceHost = result.activeSourceHost
  }

  if (result.ready) {
    useUpdateStore.setState({
      ...sourcePatch,
      status: 'downloaded',
      version,
      progress: 100,
      bytesDownloaded: result.bytesTotal ?? current.bytesTotal,
      bytesTotal: result.bytesTotal ?? current.bytesTotal,
      bytesPerSecond: 0,
      paused: false,
      error: null,
      dismissedVersion: null,
    })
    return false
  }
  if (result.status === 'queued' || result.status === 'downloading') {
    useUpdateStore.setState({
      ...sourcePatch,
      status: 'downloading',
      version,
      progress: Math.max(0, Math.min(100, result.progress || 0)),
      bytesDownloaded: Math.max(0, result.bytesDownloaded ?? current.bytesDownloaded),
      bytesTotal: Math.max(0, result.bytesTotal ?? current.bytesTotal),
      bytesPerSecond: Math.max(0, result.bytesPerSecond ?? 0),
      paused: false,
      error: null,
    })
    return true
  }
  if (result.status === 'paused') {
    useUpdateStore.setState({
      ...sourcePatch,
      status: 'available',
      version,
      progress: result.progress || 0,
      bytesDownloaded: Math.max(0, result.bytesDownloaded ?? current.bytesDownloaded),
      bytesTotal: Math.max(0, result.bytesTotal ?? current.bytesTotal),
      bytesPerSecond: 0,
      paused: true,
      error: null,
    })
    return false
  }
  if (result.status === 'failed') {
    useUpdateStore.setState({
      ...sourcePatch,
      status: 'error',
      version,
      progress: result.progress || 0,
      bytesDownloaded: Math.max(0, result.bytesDownloaded ?? current.bytesDownloaded),
      bytesTotal: Math.max(0, result.bytesTotal ?? current.bytesTotal),
      bytesPerSecond: 0,
      paused: false,
      error: humanizeUpdateError(result.error || 'update_download_failed'),
    })
    return false
  }
  if (result.status === 'cancelled') {
    useUpdateStore.setState({
      ...sourcePatch,
      status: 'idle',
      progress: 0,
      bytesDownloaded: 0,
      bytesTotal: 0,
      bytesPerSecond: 0,
      paused: false,
      error: null,
      dismissedVersion: null,
      dialogOpen: false,
    })
    return false
  }
  if (result.status === 'completed') {
    useUpdateStore.setState({
      ...sourcePatch,
      status: 'error',
      version,
      progress: 100,
      bytesPerSecond: 0,
      paused: false,
      error: t('更新包校验失败，请重新下载。'),
    })
    return false
  }
  if (result.status === 'idle') {
    useUpdateStore.setState({
      ...sourcePatch,
      status: 'idle',
      version: null,
      progress: 0,
      bytesDownloaded: 0,
      bytesTotal: 0,
      bytesPerSecond: 0,
      paused: false,
      error: null,
      dismissedVersion: null,
      dialogOpen: false,
    })
  }
  return false
}

async function pollUpdateDownload(generation: number) {
  downloadMonitorTimer = undefined
  if (generation !== downloadMonitorGeneration || platform.type !== 'mobile' || !platform.getUpdateDownloadStatus)
    return
  try {
    const status = await platform.getUpdateDownloadStatus()
    if (generation !== downloadMonitorGeneration) return
    consecutivePollErrors = 0
    const keepPolling = applyNativeUpdateDownloadStatus(status)
    if (keepPolling && generation === downloadMonitorGeneration) {
      downloadMonitorTimer = setTimeout(() => void pollUpdateDownload(generation), 1_000)
    }
  } catch {
    if (generation !== downloadMonitorGeneration) return
    consecutivePollErrors += 1
    if (consecutivePollErrors < MAX_CONSECUTIVE_POLL_ERRORS) {
      downloadMonitorTimer = setTimeout(() => void pollUpdateDownload(generation), 2_000)
    }
  }
}

export function startUpdateDownloadMonitor() {
  if (downloadMonitorTimer || platform.type !== 'mobile') return
  const generation = ++downloadMonitorGeneration
  consecutivePollErrors = 0
  downloadMonitorTimer = setTimeout(() => void pollUpdateDownload(generation), 250)
}

/**
 * Initialize update event listeners for desktop and Android.
 * Idempotent — safe to call multiple times (e.g., during hot reload).
 */
export function initUpdateListeners() {
  if (initialized) return
  initialized = true

  if (platform.onUpdaterChecking) {
    platform.onUpdaterChecking(() => {
      useUpdateStore.setState({ status: 'checking', error: null })
    })
  }

  if (platform.onUpdaterAvailable) {
    platform.onUpdaterAvailable((data) => {
      const { dismissedVersion } = useUpdateStore.getState()
      useUpdateStore.setState({
        status: 'available',
        version: data.version,
        notes: data.notes || '',
        releaseUrl: data.releaseUrl || null,
        paused: false,
        dismissedVersion: dismissedVersion === data.version ? dismissedVersion : null,
      })
    })
  }

  if (platform.onUpdaterNotAvailable) {
    platform.onUpdaterNotAvailable(() => {
      const { status } = useUpdateStore.getState()
      if (status === 'checking') {
        useUpdateStore.setState({ status: 'up-to-date' })
        scheduleUpToDateAutoReset()
      } else if (status !== 'idle') {
        useUpdateStore.setState({ status: 'idle' })
      }
    })
  }

  if (platform.onUpdaterProgress) {
    platform.onUpdaterProgress((data) => {
      const { progress, status, bytesPerSecond } = useUpdateStore.getState()
      if (status === 'downloading' && progress === data.percent && bytesPerSecond === data.bytesPerSecond) return
      useUpdateStore.setState({
        status: 'downloading',
        progress: data.percent,
        bytesDownloaded: Math.max(0, data.transferred || 0),
        bytesTotal: Math.max(0, data.total || 0),
        bytesPerSecond: Math.max(0, data.bytesPerSecond || 0),
        paused: false,
      })
    })
  }

  if (platform.onUpdaterDownloaded) {
    platform.onUpdaterDownloaded((data) => {
      // A finished download always re-surfaces the install prompt, even if the dialog was dismissed earlier.
      useUpdateStore.setState({
        status: 'downloaded',
        version: data.version,
        progress: 100,
        bytesPerSecond: 0,
        paused: false,
        dismissedVersion: null,
      })
    })
  }

  if (platform.onUpdaterError) {
    platform.onUpdaterError((data) => {
      stopUpdateDownloadMonitor()
      const message = data.message in UPDATE_ERROR_KEYS ? humanizeUpdateError(data.message) : data.message
      useUpdateStore.setState({
        status: 'error',
        error: message,
        progress: 0,
        bytesPerSecond: 0,
        paused: false,
      })
    })
  }

  if (platform.type === 'mobile' && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && useUpdateStore.getState().status === 'permission-required') {
        void requestInstallUpdate()
      }
    })
  }

  void refreshUpdateDownloadSource()
  void restorePendingInstall()
}

/**
 * On startup, restore the install prompt when a verified APK from a previous session is already on disk
 * (e.g. the download finished after the user closed the app).
 */
export async function restorePendingInstall() {
  if (platform.type !== 'mobile' || !platform.getUpdateDownloadStatus) return
  const task = (async () => {
    try {
      const result = await platform.getUpdateDownloadStatus?.()
      if (result && applyNativeUpdateDownloadStatus(result)) startUpdateDownloadMonitor()
    } catch {
      // A missing or unverifiable file simply leaves the updater idle.
    }
  })()
  pendingRestorePromise = task
  try {
    await task
  } finally {
    if (pendingRestorePromise === task) {
      pendingRestorePromise = null
    }
  }
}
