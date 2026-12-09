import { type PluginListenerHandle, registerPlugin } from '@capacitor/core'
import { createFeatureGatedPlugin } from './feature-gated-plugin'

export type UpdateSourceMode = 'auto' | 'mirror' | 'direct'

export interface NativeUpdateProgressEvent {
  percent: number
  bytesPerSecond: number
  transferred: number
  total: number
}

export interface NativeUpdateApkVariant {
  name: string
  url: string
  size: number
  sha256?: string
  sha256SidecarUrl?: string
  abi: string
  isSlim: boolean
}

export interface NativeReleaseCheckResult {
  available: boolean
  upToDate?: boolean
  reason?: string
  currentVersion?: string
  primaryAbi?: string
  sourceMode?: UpdateSourceMode
  metadataHost?: string
  version?: string
  tag?: string
  title?: string
  notes?: string
  releaseUrl?: string
  apk?: NativeUpdateApkVariant
  variants?: NativeUpdateApkVariant[]
}

export interface NativeUpdateSourceInfo {
  mode: UpdateSourceMode
  githubMirror: boolean
  activeSourceKind: UpdateSourceMode | ''
  activeSourceHost: string
  availableMirrors: string[]
  available?: boolean
  reason?: string
}

export interface NativeSetUpdateSourceResult {
  mode: UpdateSourceMode
  githubMirror: boolean
  switchedActiveDownload: boolean
  activeSourceKind: UpdateSourceMode | ''
  activeSourceHost: string
  available?: boolean
  reason?: string
}

interface YachiyoUpdatePlugin {
  checkLatestRelease(options?: { currentVersion?: string }): Promise<NativeReleaseCheckResult>
  getDownloadSource(): Promise<NativeUpdateSourceInfo>
  setDownloadSource(options: { mode: UpdateSourceMode }): Promise<NativeSetUpdateSourceResult>
  downloadUpdate(options: {
    version: string
    url: string
    size: number
    sha256?: string
    sha256SidecarUrl?: string
    sourceMode?: UpdateSourceMode
    wifiOnly?: boolean
  }): Promise<{
    accepted?: boolean
    version: string
    sourceMode?: UpdateSourceMode
    available?: boolean
    reason?: string
  }>
  getInstallPermission(): Promise<{ granted: boolean }>
  openInstallPermissionSettings(): Promise<void>
  installUpdate(): Promise<{ permissionRequired: boolean }>
  getDownloadStatus(): Promise<NativeUpdateDownloadStatus>
  pauseDownload(options: { version: string }): Promise<{ accepted: boolean }>
  resumeDownload(options: { version: string }): Promise<{ accepted: boolean }>
  cancelDownload(options: { version: string }): Promise<{ accepted: boolean }>
  addListener(
    eventName: 'progress',
    listener: (event: NativeUpdateProgressEvent) => void
  ): Promise<PluginListenerHandle>
  addListener(eventName: 'downloaded', listener: (event: { version: string }) => void): Promise<PluginListenerHandle>
  addListener(eventName: 'error', listener: (event: { message: string }) => void): Promise<PluginListenerHandle>
}

export interface NativeUpdateDownloadStatus {
  ready: boolean
  version: string
  status: 'idle' | 'queued' | 'downloading' | 'paused' | 'completed' | 'failed' | 'cancelled'
  progress: number
  bytesDownloaded?: number
  bytesTotal?: number
  bytesPerSecond?: number
  sourceMode?: UpdateSourceMode
  activeSourceKind?: UpdateSourceMode | ''
  activeSourceHost?: string
  error?: string
}

export const yachiyoUpdateNative = createFeatureGatedPlugin(
  'updater',
  registerPlugin<YachiyoUpdatePlugin>('YachiyoUpdate')
)
