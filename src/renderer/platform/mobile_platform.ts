import { App } from '@capacitor/app'
import { Browser } from '@capacitor/browser'
import { Capacitor } from '@capacitor/core'
import { Device } from '@capacitor/device'
import { CORE_AGENT_PRINCIPAL } from '@shared/agent'
import { validateWorkspaceRelativePath } from '@shared/agent/workspace'
import * as defaults from '@shared/defaults'
import type { Config, Settings, ShortcutSetting } from '@shared/types'
import { getLatestYachiyoAndroidRelease, type YachiyoAndroidRelease } from '@shared/releases/yachiyo'
import { v4 as uuidv4 } from 'uuid'
import { getLocalforage } from '@/storage/lazy-localforage'
import { parseLocale } from '@/i18n/parser'
import { executeAgentAction, getAgentWorkingDirectory, setAgentWorkingDirectory } from '@/mobile/agent-broker'
import { getActiveAgentRun, requestAgentApproval } from '@/mobile/agent-approval'
import { runWorkspaceBrokeredAction } from '@/mobile/workspace-action-broker'
import { yachiyoArtifactNative } from '@/platform/native/yachiyo_artifact'
import { yachiyoSandboxNative } from '@/platform/native/yachiyo_sandbox'
import { yachiyoUpdateNative } from '@/platform/native/yachiyo_update'
import { parseBrowserEvaluation, yachiyoWorkspaceNative } from '@/platform/native/yachiyo_workspace'
import type { ImageGenerationStorage } from '@/storage/ImageGenerationStorage'
import type { SessionMetaStorage } from '@/storage/SessionMetaStorage'
import { SQLiteImageGenerationStorage } from '@/storage/SQLiteImageGenerationStorage'
import { SQLiteSessionMetaStorage } from '@/storage/SQLiteSessionMetaStorage'
import { IndexedDBTaskSessionStorage, type TaskSessionStorage } from '@/storage/TaskSessionStorage'
import { getBestEffortFileNativePath } from '@/utils/file-native-path'
import { CHATBOX_BUILD_PLATFORM } from '@/variables'
import { getBrowser, getOS } from '../packages/navigator'
import type { Platform, PlatformType } from './interfaces'
import type { KnowledgeBaseController } from './knowledge-base/interface'
import { acceptMobileDeepLink, consumePendingMcpOAuthCallback } from './mobile_deep_link'
import MobileExporter from './mobile_exporter'
import mobileLogger from './mobile_logger'
import type { SessionAttachmentRagController } from './session-attachment-rag/interface'
import { MobileSQLiteStorage } from './storages'
import { parseTextFileLocally } from './web_platform_utils'

export default class MobilePlatform extends MobileSQLiteStorage implements Platform {
  public type: PlatformType = 'mobile'

  public exporter = new MobileExporter()

  private navigationCallback: ((path: string) => void) | null = null
  private pendingNavigationPath: string | null = null
  private _imageGenerationStorage: ImageGenerationStorage | null = null
  private _taskSessionStorage: TaskSessionStorage | null = null
  private _sessionMetaStorage: SessionMetaStorage | null = null
  private _mobileRagRuntimePromise: Promise<{
    knowledgeBaseController: KnowledgeBaseController
    sessionAttachmentRagController: SessionAttachmentRagController
  }> | null = null
  private _lazyKnowledgeBaseController: KnowledgeBaseController | null = null
  private _lazySessionAttachmentRagController: SessionAttachmentRagController | null = null
  private readonly windowFocusListeners = new Set<() => void>()
  private lastWindowFocusedAt = 0
  private readonly handleVisibilityFocus = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      this.notifyWindowFocused()
    }
  }
  private agentWorkingDirectory = getAgentWorkingDirectory()
  private pendingUpdate: YachiyoAndroidRelease | null = null
  private updateCheckRunning = false
  private readonly updaterCheckingListeners = new Set<() => void>()
  private readonly updaterAvailableListeners = new Set<(data: { version: string; notes?: string; releaseUrl?: string }) => void>()
  private readonly updaterNotAvailableListeners = new Set<() => void>()
  private readonly updaterProgressListeners = new Set<
    (data: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void
  >()
  private readonly updaterDownloadedListeners = new Set<(data: { version: string }) => void>()
  private readonly updaterErrorListeners = new Set<(data: { message: string }) => void>()

  constructor() {
    super()
    mobileLogger.init().catch((e) => console.error('Failed to init mobile logger:', e))
    // 监听深度链接 (Deep Links)
    App.addListener('appUrlOpen', (event) => {
      this.handleDeepLink(event.url)
    })
    // 监听前后台恢复，供 APK 安装返回校验等场景复用 onWindowFocused 契约
    App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) {
        this.notifyWindowFocused()
      }
    })
    if (Capacitor.isNativePlatform()) {
      void yachiyoUpdateNative.addListener('progress', (event) => {
        for (const listener of this.updaterProgressListeners) listener(event)
      })
      void yachiyoUpdateNative.addListener('downloaded', (event) => {
        for (const listener of this.updaterDownloadedListeners) listener(event)
      })
      void yachiyoUpdateNative.addListener('error', (event) => {
        for (const listener of this.updaterErrorListeners) listener(event)
      })
    }
  }

  // 处理深度链接
  private handleDeepLink(url: string): void {
    const result = acceptMobileDeepLink(url)
    if (result.kind === 'navigate') {
      this.triggerNavigation(result.path)
    } else if (result.kind === 'handled') {
      const callbackUrl = consumePendingMcpOAuthCallback()
      if (callbackUrl) {
        void import('@/packages/mcp/controller')
          .then(({ mcpController }) => mcpController.completeMobileOAuth(callbackUrl))
          .catch(() => console.warn('MCP OAuth callback could not be completed.'))
      }
    } else if (result.kind === 'rejected') {
      // Only a fixed reason code is logged; URLs can contain provider credentials.
      console.warn('Rejected mobile deep link:', result.reason)
    }
  }

  // 触发导航
  private triggerNavigation(path: string): void {
    if (this.navigationCallback) {
      this.navigationCallback(path)
    } else {
      this.pendingNavigationPath = path
      console.warn('Navigation callback not set; navigation deferred')
    }
  }

  // 设置导航回调（类似 electronAPI.onNavigate）
  public onNavigate(callback: (path: string) => void): () => void {
    this.navigationCallback = callback
    if (this.pendingNavigationPath) {
      const path = this.pendingNavigationPath
      this.pendingNavigationPath = null
      callback(path)
    }
    return () => {
      this.navigationCallback = null
    }
  }

  public async getVersion(): Promise<string> {
    return (await App.getInfo()).version
  }
  public async getPlatform(): Promise<string> {
    return CHATBOX_BUILD_PLATFORM
  }
  public async getArch(): Promise<string> {
    return 'arm64'
  }
  public async shouldUseDarkColors(): Promise<boolean> {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
  }
  public onSystemThemeChange(callback: () => void): () => void {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', callback)
    return () => {
      window.matchMedia('(prefers-color-scheme: dark)').removeEventListener('change', callback)
    }
  }
  private notifyWindowFocused(): void {
    const now = Date.now()
    if (now - this.lastWindowFocusedAt < 150) return
    this.lastWindowFocusedAt = now
    for (const listener of this.windowFocusListeners) {
      try {
        listener()
      } catch (error) {
        console.error('Window focus listener failed:', error)
      }
    }
  }

  public onWindowShow(callback: () => void): () => void {
    return this.onWindowFocused(callback)
  }
  public onWindowFocused(callback: () => void): () => void {
    this.windowFocusListeners.add(callback)
    if (typeof document !== 'undefined' && this.windowFocusListeners.size === 1) {
      document.addEventListener('visibilitychange', this.handleVisibilityFocus)
    }
    return () => {
      this.windowFocusListeners.delete(callback)
      if (typeof document !== 'undefined' && this.windowFocusListeners.size === 0) {
        document.removeEventListener('visibilitychange', this.handleVisibilityFocus)
      }
    }
  }
  public onUpdateDownloaded(callback: () => void): () => void {
    const listener = () => callback()
    this.updaterDownloadedListeners.add(listener)
    return () => this.updaterDownloadedListeners.delete(listener)
  }
  public onUpdaterChecking(callback: () => void): () => void {
    this.updaterCheckingListeners.add(callback)
    return () => this.updaterCheckingListeners.delete(callback)
  }
  public onUpdaterAvailable(callback: (data: { version: string; notes?: string; releaseUrl?: string }) => void): () => void {
    this.updaterAvailableListeners.add(callback)
    return () => this.updaterAvailableListeners.delete(callback)
  }
  public onUpdaterNotAvailable(callback: () => void): () => void {
    this.updaterNotAvailableListeners.add(callback)
    return () => this.updaterNotAvailableListeners.delete(callback)
  }
  public onUpdaterProgress(
    callback: (data: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void,
  ): () => void {
    this.updaterProgressListeners.add(callback)
    return () => this.updaterProgressListeners.delete(callback)
  }
  public onUpdaterDownloaded(callback: (data: { version: string }) => void): () => void {
    this.updaterDownloadedListeners.add(callback)
    return () => this.updaterDownloadedListeners.delete(callback)
  }
  public onUpdaterError(callback: (data: { message: string }) => void): () => void {
    this.updaterErrorListeners.add(callback)
    return () => this.updaterErrorListeners.delete(callback)
  }
  public async openLink(url: string): Promise<void> {
    try {
      // 使用 Browser.open 打开
      // 原生插件不受 JavaScript 用户手势限制，可以在异步调用后正常工作
      // iOS: 会使用 SFSafariViewController 而不是普通 webview
      // Android: 使用 Chrome Custom Tabs
      await Browser.open({
        url,
      })
    } catch (error) {
      console.error('Failed to open link with Browser plugin:', error)
      // 降级方案：使用 window.open（但在异步调用后可能被阻止）
      window.open(url)
    }
  }
  public async getDeviceName(): Promise<string> {
    try {
      const info = await Device.getInfo()

      // iOS: 直接返回 model 型号（如 "iPhone13,4"），官网会 mapping 成 "iPhone 13 Pro Max"
      if (info.platform === 'ios') {
        return info.model
      }

      // Android: 使用降级策略
      // 优先使用 name（用户自定义的设备名称）
      if (info.name) {
        return info.name
      }
      // 如果没有 name，返回 manufacturer + model
      if (info.manufacturer && info.model) {
        return `${info.manufacturer} ${info.model}`
      }
      // 降级到 model 或 platform
      return info.model || info.platform || getOS()
    } catch (error) {
      console.error('Failed to get device info:', error)
      // 降级方案：返回 OS 信息
      return getOS()
    }
  }
  public async getInstanceName(): Promise<string> {
    return `${getOS()} / ${getBrowser()}`
  }
  public async getLocale() {
    const lang = window.navigator.language
    return parseLocale(lang)
  }
  public async ensureShortcutConfig(config: ShortcutSetting): Promise<void> {
    return
  }
  public async ensureProxyConfig(config: { proxy?: string }): Promise<void> {
    return
  }
  public async relaunch(): Promise<void> {
    location.reload()
  }

  public async getConfig(): Promise<Config> {
    let value = await this.getStoreValue('configs')
    if (value === undefined || value === null) {
      value = defaults.newConfigs()
      this.setStoreValue('configs', value)
    }
    return value
  }
  public async getSettings(): Promise<Settings> {
    let value = await this.getStoreValue('settings')
    if (value === undefined || value === null) {
      value = defaults.settings()
      this.setStoreValue('settings', value)
    }
    return value
  }

  public async getStoreBlob(key: string): Promise<string | null> {
    const localforage = await getLocalforage()
    return localforage.getItem<string>(key)
  }
  public async setStoreBlob(key: string, value: string): Promise<void> {
    const localforage = await getLocalforage()
    await localforage.setItem(key, value)
  }
  public async delStoreBlob(key: string) {
    const localforage = await getLocalforage()
    return localforage.removeItem(key)
  }
  public async listStoreBlobKeys(): Promise<string[]> {
    const localforage = await getLocalforage()
    return localforage.keys()
  }

  // Yachiyo mobile builds never send events to upstream analytics services.
  public initTracking(): void {}
  public trackingEvent(_name: string, _params: { [key: string]: string }): void {}

  public async appLog(level: string, message: string): Promise<void> {
    mobileLogger.log(level, message)
  }

  public async exportLogs(): Promise<string> {
    return mobileLogger.exportLogs()
  }

  public async clearLogs(): Promise<void> {
    return mobileLogger.clearLogs()
  }

  public async ensureAutoLaunch(enable: boolean) {
    return
  }

  async parseFileLocally(file: File): Promise<{ key?: string; isSupported: boolean }> {
    const result = await parseTextFileLocally(file)
    if (!result.isSupported) {
      return { isSupported: false }
    }
    const key = `parseFile-${uuidv4()}`
    await this.setStoreBlob(key, result.text)
    return { key, isSupported: true }
  }

  getLocalFilePath(file: File): string {
    return getBestEffortFileNativePath(file)
  }

  public async parseUrl(url: string): Promise<{ key: string; title: string }> {
    throw new Error('Not implemented')
  }

  public async isFullscreen() {
    return true
  }

  public async setFullscreen(enabled: boolean): Promise<void> {
    return
  }

  public async checkForUpdate(): Promise<{ started: boolean }> {
    if (this.updateCheckRunning) return { started: false }
    this.updateCheckRunning = true
    for (const listener of this.updaterCheckingListeners) listener()
    try {
      this.pendingUpdate = await getLatestYachiyoAndroidRelease(await this.getVersion())
      if (!this.pendingUpdate) {
        for (const listener of this.updaterNotAvailableListeners) listener()
      } else {
        for (const listener of this.updaterAvailableListeners) {
          listener({ version: this.pendingUpdate.version, notes: this.pendingUpdate.notes, releaseUrl: this.pendingUpdate.releaseUrl })
        }
      }
      return { started: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'update_check_failed'
      for (const listener of this.updaterErrorListeners) listener({ message })
      throw error
    } finally {
      this.updateCheckRunning = false
    }
  }

  public async downloadUpdate(): Promise<void> {
    const update = this.pendingUpdate
    if (!update) {
      const status = await yachiyoUpdateNative.getDownloadStatus()
      if (!status.version) throw new Error('update_metadata_missing')
      await yachiyoUpdateNative.resumeDownload({ version: status.version })
      return
    }
    await yachiyoUpdateNative.downloadUpdate({
      version: update.version,
      url: update.apk.url,
      size: update.apk.size,
      sha256: update.apk.sha256,
      sha256SidecarUrl: update.apk.sha256SidecarUrl,
    })
  }

  public async openUpdateInstallPermissionSettings(): Promise<void> {
    await yachiyoUpdateNative.openInstallPermissionSettings()
  }

  public async getUpdateDownloadStatus(): Promise<import('./native/yachiyo_update').NativeUpdateDownloadStatus> {
    try {
      const result = await yachiyoUpdateNative.getDownloadStatus()
      return result
    } catch {
      return { ready: false, version: '', status: 'idle', progress: 0 }
    }
  }

  public async pauseUpdate(version: string): Promise<void> {
    await yachiyoUpdateNative.pauseDownload({ version })
  }

  public async resumeUpdate(version: string): Promise<void> {
    await yachiyoUpdateNative.resumeDownload({ version })
  }

  public async cancelUpdate(version: string): Promise<void> {
    await yachiyoUpdateNative.cancelDownload({ version })
  }

  public async installUpdate(): Promise<void> {
    const result = await yachiyoUpdateNative.installUpdate()
    if (result.permissionRequired) throw new Error('install_permission_required')
  }

  private loadMobileRagRuntime() {
    if (!this._mobileRagRuntimePromise) {
      this._mobileRagRuntimePromise = Promise.all([
        import('./mobile-rag-controller'),
        import('@/platform/native/yachiyo_model_manager'),
      ])
        .then(
          ([
            { MobileKnowledgeBaseController, MobileSessionAttachmentRagController },
            { NativeMobileRagEmbeddingProvider },
          ]) => {
            const embeddingProvider = new NativeMobileRagEmbeddingProvider()
            return {
              knowledgeBaseController: new MobileKnowledgeBaseController(this, { embeddingProvider }),
              sessionAttachmentRagController: new MobileSessionAttachmentRagController(this, { embeddingProvider }),
            }
          }
        )
        .catch((error) => {
          this._mobileRagRuntimePromise = null
          throw error
        })
    }
    return this._mobileRagRuntimePromise
  }

  public getKnowledgeBaseController(): KnowledgeBaseController {
    if (!this._lazyKnowledgeBaseController) {
      this._lazyKnowledgeBaseController = {
        list: async () => (await this.loadMobileRagRuntime()).knowledgeBaseController.list(),
        create: async (params) => (await this.loadMobileRagRuntime()).knowledgeBaseController.create(params),
        delete: async (id) => (await this.loadMobileRagRuntime()).knowledgeBaseController.delete(id),
        listFiles: async (kbId) => (await this.loadMobileRagRuntime()).knowledgeBaseController.listFiles(kbId),
        countFiles: async (kbId) => (await this.loadMobileRagRuntime()).knowledgeBaseController.countFiles(kbId),
        listFilesPaginated: async (kbId, offset, limit) =>
          (await this.loadMobileRagRuntime()).knowledgeBaseController.listFilesPaginated(kbId, offset, limit),
        uploadFile: async (kbId, file) =>
          (await this.loadMobileRagRuntime()).knowledgeBaseController.uploadFile(kbId, file),
        deleteFile: async (fileId) => (await this.loadMobileRagRuntime()).knowledgeBaseController.deleteFile(fileId),
        retryFile: async (fileId, useRemoteParsing) =>
          (await this.loadMobileRagRuntime()).knowledgeBaseController.retryFile(fileId, useRemoteParsing),
        pauseFile: async (fileId) => (await this.loadMobileRagRuntime()).knowledgeBaseController.pauseFile(fileId),
        resumeFile: async (fileId) => (await this.loadMobileRagRuntime()).knowledgeBaseController.resumeFile(fileId),
        search: async (kbId, query) => (await this.loadMobileRagRuntime()).knowledgeBaseController.search(kbId, query),
        update: async (params) => (await this.loadMobileRagRuntime()).knowledgeBaseController.update(params),
        getFilesMeta: async (kbId, fileIds) =>
          (await this.loadMobileRagRuntime()).knowledgeBaseController.getFilesMeta(kbId, fileIds),
        readFileChunks: async (kbId, chunks) =>
          (await this.loadMobileRagRuntime()).knowledgeBaseController.readFileChunks(kbId, chunks),
        testMineruConnection: async (apiToken) =>
          (await this.loadMobileRagRuntime()).knowledgeBaseController.testMineruConnection(apiToken),
      }
    }
    return this._lazyKnowledgeBaseController
  }

  public getSessionAttachmentRagController(): SessionAttachmentRagController {
    if (!this._lazySessionAttachmentRagController) {
      this._lazySessionAttachmentRagController = {
        create: async (params) => (await this.loadMobileRagRuntime()).sessionAttachmentRagController.create(params),
        getAttachments: async (ids) =>
          (await this.loadMobileRagRuntime()).sessionAttachmentRagController.getAttachments(ids),
        retryAttachment: async (attachmentId) =>
          (await this.loadMobileRagRuntime()).sessionAttachmentRagController.retryAttachment(attachmentId),
        rebindAttachment: async (params) =>
          (await this.loadMobileRagRuntime()).sessionAttachmentRagController.rebindAttachment(params),
        deleteAttachment: async (attachmentId) =>
          (await this.loadMobileRagRuntime()).sessionAttachmentRagController.deleteAttachment(attachmentId),
        deleteMessageAttachments: async (messageId) =>
          (await this.loadMobileRagRuntime()).sessionAttachmentRagController.deleteMessageAttachments(messageId),
        deleteSessionAttachments: async (sessionId) =>
          (await this.loadMobileRagRuntime()).sessionAttachmentRagController.deleteSessionAttachments(sessionId),
        cleanupOrphans: async (params) =>
          (await this.loadMobileRagRuntime()).sessionAttachmentRagController.cleanupOrphans(params),
        getDebugSnapshot: async () =>
          (await this.loadMobileRagRuntime()).sessionAttachmentRagController.getDebugSnapshot(),
        clearAll: async () => (await this.loadMobileRagRuntime()).sessionAttachmentRagController.clearAll(),
        runMaintenance: async (params) =>
          (await this.loadMobileRagRuntime()).sessionAttachmentRagController.runMaintenance(params),
        query: async (params) => (await this.loadMobileRagRuntime()).sessionAttachmentRagController.query(params),
        readParents: async (params) =>
          (await this.loadMobileRagRuntime()).sessionAttachmentRagController.readParents(params),
      }
    }
    return this._lazySessionAttachmentRagController
  }

  public getImageGenerationStorage(): ImageGenerationStorage {
    if (!this._imageGenerationStorage) {
      this._imageGenerationStorage = new SQLiteImageGenerationStorage()
    }
    return this._imageGenerationStorage
  }

  public getTaskSessionStorage(): TaskSessionStorage {
    if (!this._taskSessionStorage) {
      this._taskSessionStorage = new IndexedDBTaskSessionStorage()
    }
    return this._taskSessionStorage
  }

  public getSessionMetaStorage(): SessionMetaStorage {
    if (!this._sessionMetaStorage) {
      this._sessionMetaStorage = new SQLiteSessionMetaStorage()
    }
    return this._sessionMetaStorage
  }

  private resolveSandboxExecutionScope(): { taskId: string; dedupeByParameters: boolean } {
    const activeAgentRun = getActiveAgentRun()
    if (activeAgentRun) {
      return { taskId: activeAgentRun, dedupeByParameters: true }
    }
    // Interactive user actions from Coding IDE (build / test / install / preview / git)
    // run outside an automated Agent retry loop and must get an isolated run id without
    // permanent cross-run parameter deduplication.
    return { taskId: `manual-${uuidv4()}`, dedupeByParameters: false }
  }

  public async sandboxInit(config: { workingDirectory: string }) {
    this.agentWorkingDirectory = config.workingDirectory
    return yachiyoSandboxNative.init(config)
  }

  public async sandboxExec(params: {
    command: string
    timeout?: number
    alwaysAsk?: boolean
    workingDirectory?: string
  }) {
    const approved = await requestAgentApproval({
      principal: CORE_AGENT_PRINCIPAL,
      title: '执行 Linux 沙箱命令',
      detail: params.command,
      risk: 'dangerous',
      alwaysAsk: params.alwaysAsk,
    })
    if (!approved) return { stdout: '', stderr: '用户拒绝了此操作', exitCode: 126 }
    const scope = this.resolveSandboxExecutionScope()
    return executeAgentAction({
      featureId: 'sandbox',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'sandbox.command.exec',
      backend: 'sandbox',
      parameters: params,
      taskId: scope.taskId,
      sideEffect: true,
      dedupeByParameters: scope.dedupeByParameters,
      execute: () =>
        yachiyoSandboxNative.exec({
          command: params.command,
          timeout: params.timeout,
          ...(params.workingDirectory ? { workingDirectory: params.workingDirectory } : {}),
        }),
      resultToJson: (result) => ({ exitCode: result.exitCode }),
    })
  }

  public async sandboxStartBackground(params: {
    command: string
    timeout?: number
    alwaysAsk?: boolean
    workingDirectory?: string
  }) {
    const approved = await requestAgentApproval({
      principal: CORE_AGENT_PRINCIPAL,
      title: '启动 Linux 沙箱后台任务',
      detail: params.command,
      risk: 'dangerous',
      alwaysAsk: params.alwaysAsk,
    })
    if (!approved) throw new Error('sandbox_background_approval_denied')
    const scope = this.resolveSandboxExecutionScope()
    return executeAgentAction({
      featureId: 'sandbox',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'sandbox.command.start_background',
      backend: 'sandbox',
      parameters: params,
      taskId: scope.taskId,
      sideEffect: true,
      dedupeByParameters: scope.dedupeByParameters,
      execute: () =>
        yachiyoSandboxNative.startBackground({
          command: params.command,
          timeout: params.timeout,
          ...(params.workingDirectory ? { workingDirectory: params.workingDirectory } : {}),
        }),
      isSuccess: (result) => result.accepted,
      resultToJson: (result) => ({ accepted: result.accepted, jobId: result.jobId }),
    })
  }

  public async sandboxListJobs() {
    return yachiyoSandboxNative.listJobs()
  }

  public async sandboxQueryJob(params: { jobId: string }) {
    return yachiyoSandboxNative.queryJob(params)
  }

  public async sandboxReadJobOutput(params: { jobId: string; stdoutOffset?: number; stderrOffset?: number }) {
    return yachiyoSandboxNative.readJobOutput(params)
  }

  public async sandboxStopJob(params: { jobId: string }) {
    const approved = await requestAgentApproval({
      principal: CORE_AGENT_PRINCIPAL,
      title: '停止 Linux 沙箱后台任务',
      detail: params.jobId,
      risk: 'safe',
    })
    if (!approved) throw new Error('sandbox_stop_approval_denied')
    const scope = this.resolveSandboxExecutionScope()
    return executeAgentAction({
      featureId: 'sandbox',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'sandbox.command.stop_background',
      backend: 'sandbox',
      parameters: params,
      taskId: scope.taskId,
      sideEffect: true,
      dedupeByParameters: scope.dedupeByParameters,
      execute: () => yachiyoSandboxNative.stopJob(params),
      isSuccess: (result) => result.accepted,
    })
  }

  public async sandboxInstallAndroidToolchain() {
    const approved = await requestAgentApproval({
      principal: CORE_AGENT_PRINCIPAL,
      title: '安装 Android SDK 与 Gradle 工具链',
      detail: '将在 Linux 沙箱中下载并安装 JDK、Gradle、Android SDK Platform 35 和 Build Tools 35。',
      risk: 'dangerous',
    })
    if (!approved) return { accepted: false, reason: 'android_toolchain_approval_denied' }
    const scope = this.resolveSandboxExecutionScope()
    return executeAgentAction({
      featureId: 'sandbox',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'sandbox.toolchain.install_android',
      backend: 'sandbox',
      parameters: { version: 1 },
      taskId: scope.taskId,
      sideEffect: true,
      dedupeByParameters: scope.dedupeByParameters,
      execute: () => yachiyoSandboxNative.installAndroidToolchain(),
      isSuccess: (result) => result.accepted,
    })
  }

  public async sandboxKill() {
    return yachiyoSandboxNative.kill()
  }

  public async sandboxCheckAvailability() {
    const result = await yachiyoSandboxNative.checkAvailability()
    return { available: result.available, reason: result.reason }
  }

  public async codingGit(operation:
    | { kind: 'status' }
    | { kind: 'diff'; staged: boolean }
    | { kind: 'create-branch'; name: string }
    | { kind: 'commit'; message: string }
    | { kind: 'restore-files'; paths: string[] }
  ) {
    const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
    let command: string
    let title = ''
    let detail = ''
    if (operation.kind === 'status') command = 'git status --short --branch'
    else if (operation.kind === 'diff') command = `git diff${operation.staged ? ' --cached' : ''} --`
    else if (operation.kind === 'create-branch') {
      if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(operation.name)) throw new Error('coding_git_branch_invalid')
      command = `git switch -c ${quote(operation.name)}`
      title = '创建 Git 分支'
      detail = operation.name
    } else if (operation.kind === 'commit') {
      const message = operation.message.trim()
      if (!message || message.length > 500) throw new Error('coding_git_commit_message_invalid')
      const summary = await yachiyoSandboxNative.exec({ command: 'git status --short', timeout: 120_000 })
      if (summary.exitCode !== 0) return summary
      command = `git add --all && git commit -m ${quote(message)}`
      title = '提交 Git 改动'
      detail = `${summary.stdout.trim() || '没有文件改动'}\n\n提交信息: ${message}`
    } else {
      const paths = operation.paths.map(validateWorkspaceRelativePath)
      if (paths.length === 0 || paths.length > 50) throw new Error('coding_git_restore_paths_invalid')
      command = `git restore -- ${paths.map(quote).join(' ')}`
      title = '恢复 Git 文件'
      detail = paths.join('\n')
    }
    const mutating = operation.kind !== 'status' && operation.kind !== 'diff'
    if (mutating) {
      const approved = await requestAgentApproval({
        principal: CORE_AGENT_PRINCIPAL,
        title,
        detail,
        risk: 'dangerous',
        mutating: true,
        alwaysAsk: true,
        rememberConversationApproval: false,
      })
      if (!approved) return { stdout: '', stderr: 'coding_git_approval_denied', exitCode: 126 }
    }
    const scope = this.resolveSandboxExecutionScope()
    return executeAgentAction({
      featureId: 'sandbox',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'sandbox.command.exec',
      backend: 'sandbox',
      parameters: { command, timeout: 120_000 },
      taskId: scope.taskId,
      sideEffect: mutating,
      dedupeByParameters: mutating && scope.dedupeByParameters,
      execute: () => yachiyoSandboxNative.exec({ command, timeout: 120_000 }),
      resultToJson: (result) => ({ exitCode: result.exitCode }),
    })
  }

  public async sandboxStatus() {
    return yachiyoSandboxNative.status()
  }

  public async sandboxRead(params: { filePath: string; workingDirectory?: string }) {
    return yachiyoSandboxNative.read(params)
  }

  public async sandboxWrite(params: { filePath: string; content: string; workingDirectory?: string }) {
    return yachiyoSandboxNative.write(params)
  }

  public async sandboxDelete(params: { filePath: string; workingDirectory?: string }) {
    return yachiyoSandboxNative.delete(params)
  }

  public async sandboxEdit(params: { filePath: string; search: string; replace: string; workingDirectory?: string }) {
    return yachiyoSandboxNative.edit(params)
  }

  public async sandboxLs(params: { dirPath: string; workingDirectory?: string }) {
    return yachiyoSandboxNative.list(params)
  }

  public async sandboxGrep(params: {
    pattern: string
    dirPath?: string
    include?: string
    workingDirectory?: string
  }) {
    return yachiyoSandboxNative.grep(params)
  }

  public async sandboxFind(params: { dirPath: string; pattern?: string; workingDirectory?: string }) {
    return yachiyoSandboxNative.find(params)
  }

  public async sandboxReset() {
    return yachiyoSandboxNative.reset()
  }

  public async openDirectoryDialog(): Promise<{ canceled: boolean; path?: string }> {
    const result = await yachiyoWorkspaceNative.pickExternalWorkspace()
    if (!result.canceled && result.workspaceKey) {
      setAgentWorkingDirectory(result.workspaceKey)
      this.agentWorkingDirectory = result.workspaceKey
      const synced = await this.syncExternalWorkspace('in')
      if (!synced.success) throw new Error(synced.error || 'workspace_sync_in_failed')
      const initialized = await this.sandboxInit({ workingDirectory: result.workspaceKey })
      if (!initialized.success) throw new Error(initialized.error || 'sandbox_init_failed')
    }
    return { canceled: Boolean(result.canceled), path: result.workspaceKey }
  }

  public externalWorkspaceStatus() {
    return yachiyoWorkspaceNative.getExternalWorkspace()
  }

  public async pickExternalWorkspace() {
    const result = await yachiyoWorkspaceNative.pickExternalWorkspace()
    if (!result.canceled && result.workspaceKey) {
      setAgentWorkingDirectory(result.workspaceKey)
      this.agentWorkingDirectory = result.workspaceKey
    }
    return result
  }

  public async syncExternalWorkspace(direction: 'in' | 'out') {
    return runWorkspaceBrokeredAction({
      title: direction === 'in' ? '导入外部工作区' : '写回外部工作区',
      detail: direction === 'in' ? '将已授权目录复制到 Linux 沙箱工作区' : '将沙箱中的项目文件覆盖写入已授权目录（不会自动删除外部文件）',
      risk: direction === 'in' ? 'safe' : 'dangerous',
      mutating: true,
    }, () => direction === 'in' ? yachiyoWorkspaceNative.syncFromExternal() : yachiyoWorkspaceNative.syncToExternal(), {
      success: false,
      error: 'workspace_sync_denied',
    })
  }

  public async exportWorkspaceZip(options: { name?: string; share?: boolean }) {
    return runWorkspaceBrokeredAction({
      title: '导出项目',
      detail: `创建 ZIP${options.share ? ' 并打开系统分享面板' : ''}: ${options.name || 'yachiyo-project.zip'}`,
      risk: options.share ? 'dangerous' : 'safe',
      mutating: true,
    }, () => yachiyoWorkspaceNative.exportZip(options), { success: false, error: 'workspace_export_denied' })
  }

  public registerWorkspacePreview(options: { port: number; path?: string }) {
    return yachiyoWorkspaceNative.registerPreview(options)
  }

  public openWorkspacePreview(id: string) {
    return yachiyoWorkspaceNative.openPreview({ id })
  }

  public inspectWorkspaceApk(params: { workspaceKey: string; path: string }) {
    return yachiyoArtifactNative.inspectApk(params)
  }

  public async installWorkspaceApk(params: { workspaceKey: string; path: string; expectedSha256: string }) {
    return runWorkspaceBrokeredAction({
      title: '安装工作区 APK',
      detail: `${params.path}\nSHA-256: ${params.expectedSha256}`,
      risk: 'dangerous',
      mutating: true,
      alwaysAsk: true,
    }, () => yachiyoArtifactNative.installApk(params), { accepted: false, packageName: '', sha256: '' })
  }

  public workspacePackageStatus(packageName: string) { return yachiyoArtifactNative.packageStatus({ packageName }) }
  public launchWorkspacePackage(packageName: string) {
    return runWorkspaceBrokeredAction({
      title: '启动工作区应用',
      detail: packageName,
      risk: 'dangerous',
      mutating: true,
      alwaysAsk: true,
    }, () => yachiyoArtifactNative.launchPackage({ packageName }), { launched: false })
  }
  public workspaceInstallPermission() { return yachiyoArtifactNative.installPermission() }
  public openWorkspaceInstallPermission() { return yachiyoArtifactNative.openInstallPermission() }

  public async controlledBrowserNavigate(url: string) {
    return runWorkspaceBrokeredAction({
      title: '受控浏览器导航',
      detail: url,
      risk: 'dangerous',
      mutating: true,
    }, () => yachiyoWorkspaceNative.browserNavigate({ url }), { success: false, error: 'browser_navigation_denied' })
  }

  public async controlledBrowserClick(target: { ref?: string; selector?: string }) {
    const result = await runWorkspaceBrokeredAction({
      title: '受控浏览器点击',
      detail: target.ref || target.selector || '',
      risk: 'dangerous',
      mutating: true,
    }, () => yachiyoWorkspaceNative.browserClick(target), { success: false, error: 'browser_click_denied' })
    return { ...result, value: parseBrowserEvaluation(result.value) }
  }

  public async controlledBrowserType(target: { ref?: string; selector?: string }, text: string) {
    const result = await runWorkspaceBrokeredAction({
      title: '受控浏览器输入',
      detail: `${target.ref || target.selector || ''}\n${text.slice(0, 240)}`,
      risk: 'dangerous',
      mutating: true,
    }, () => yachiyoWorkspaceNative.browserType({ ...target, text }), { success: false, error: 'browser_type_denied' })
    return { ...result, value: parseBrowserEvaluation(result.value) }
  }

  public async controlledBrowserAction(params: Parameters<NonNullable<Platform['controlledBrowserAction']>>[0]) {
    const mutating = !['wait'].includes(params.action)
    const invoke = () => yachiyoWorkspaceNative.browserAction(params)
    const result = mutating
      ? await runWorkspaceBrokeredAction({
          title: '受控浏览器操作',
          detail: `${params.action}: ${params.ref || params.selector || params.value || ''}`,
          risk: 'dangerous',
          mutating: true,
        }, invoke, { success: false, error: 'browser_action_denied' })
      : await invoke()
    return { ...result, value: parseBrowserEvaluation(result.value) }
  }

  public async controlledBrowserSnapshot() {
    const result = await yachiyoWorkspaceNative.browserSnapshot()
    return { ...result, value: parseBrowserEvaluation(result.value) }
  }

  public controlledBrowserScreenshot() {
    return yachiyoWorkspaceNative.browserScreenshot()
  }

  public minimize() {
    return Promise.resolve()
  }

  public maximize() {
    return Promise.resolve()
  }

  public unmaximize() {
    return Promise.resolve()
  }

  public closeWindow() {
    return Promise.resolve()
  }

  public isMaximized() {
    return Promise.resolve(true)
  }

  public onMaximizedChange() {
    return () => null
  }
}
