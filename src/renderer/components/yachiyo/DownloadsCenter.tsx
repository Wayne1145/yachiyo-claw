import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Loader,
  NumberInput,
  Progress,
  Stack,
  Switch,
  Text,
  TextInput,
  Title,
  UnstyledButton,
} from '@mantine/core'
import { YACHIYO_LATEST_RELEASE_URL, YACHIYO_RELEASES_URL } from '@shared/releases/yachiyo'
import { type AutoDownloadUpdateMode, DEFAULT_AUTO_DOWNLOAD_UPDATE } from '@shared/types/settings'
import {
  IconArrowLeft,
  IconBrandGithub,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconDownload,
  IconExternalLink,
  IconPlayerPause,
  IconPlayerPlay,
  IconRefresh,
  IconSettings,
  IconShieldCheck,
  IconTrash,
  IconX,
} from '@tabler/icons-react'
import type { TFunction } from 'i18next'
import type { DownloadJob, ModelArtifact } from '@shared/models/model-catalog'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import '@/components/settings/settings.css'
import { useSettingsConfirmation } from '@/components/settings/useSettingsConfirmation'
import { triggerHaptic } from '@/mobile/haptics'
import platform from '@/platform'
import { router } from '@/router'
import { useSettingsStore } from '@/stores/settingsStore'
import { add as addToast } from '@/stores/toastActions'
import {
  cancelStartupUpdateCheck,
  checkForUpdates,
  openUpdateInstallPermissionSettings,
  refreshUpdateDownloadSource,
  reopenUpdateDialog,
  requestInstallUpdate,
  restorePendingInstall,
  retryUpdateAction,
  switchUpdateDownloadSource,
  useUpdateStore,
} from '@/stores/updateStore'
import {
  subscribeNativeModelProgress,
  yachiyoModelManagerNative,
} from '@/platform/native/yachiyo_model_manager'
import { syncInstalledLocalModelsIntoSettings } from '@/mobile/local-model-provider-sync'
import { type NativeDownloadTask, yachiyoDownloadsNative } from '@/platform/native/yachiyo_downloads'
import { yachiyoSandboxNative } from '@/platform/native/yachiyo_sandbox'
import { type UpdateSourceMode, yachiyoUpdateNative } from '@/platform/native/yachiyo_update'
import { useInAndroidAppShell } from './AndroidAppShellContext'
import { downloadProgress, humanizeDownloadError, requireAcceptedDownloadAction } from './download-ui'
import { formatModelBytes } from './format-model-bytes'
import './local-model-center.css'

function etaLabel(remaining: number, bytesPerSecond: number, t: TFunction) {
  if (bytesPerSecond <= 0 || remaining <= 0) return ''
  const seconds = Math.round(remaining / bytesPerSecond)
  if (seconds < 60) return t('剩余约 {{seconds}} 秒', { seconds })
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t('剩余约 {{minutes}} 分 {{seconds}} 秒', { minutes, seconds: seconds % 60 })
  const hours = Math.floor(minutes / 60)
  return t('剩余约 {{hours}} 小时 {{minutes}} 分', { hours, minutes: minutes % 60 })
}

function translatedDownloadError(error: string | undefined, t: TFunction): string {
  const message = humanizeDownloadError(error)
  const http = message.match(/^下载服务器返回错误（HTTP (\d{3})）$/)
  if (http) return t('下载服务器返回错误（HTTP {{status}}）', { status: http[1] })
  const detail = message.match(/^下载失败（(.+)）$/)
  if (detail) return t('下载失败（{{detail}}）', { detail: detail[1] })
  return t(message)
}

const labelKeys: Record<NativeDownloadTask['status'], string> = {
  queued: '等待下载',
  downloading: '正在下载',
  paused: '已暂停',
  completed: '已完成',
  failed: '下载失败',
  cancelled: '已取消',
}

const kindLabelKeys: Record<string, string> = {
  update: '软件更新',
  sandbox: 'Linux 沙箱',
  model: '本地模型',
  plugin: '插件包',
  skill: 'Skill 包',
  theme: '主题包',
  resource: '应用资源',
}

const isTerminal = (status: string) => status === 'completed' || status === 'failed' || status === 'cancelled'

function statusColorForTask(status: NativeDownloadTask['status']): string {
  if (status === 'completed') return 'chatbox-success'
  if (status === 'paused') return 'chatbox-warning'
  if (status === 'failed') return 'red'
  if (status === 'downloading' || status === 'queued') return 'chatbox-brand'
  return 'gray'
}

type DownloadedModelArtifact = ModelArtifact & { completedBytes?: number }

interface SavedDownloadSettings {
  proxy: string
  threads: number
  wifiOnly: boolean
  retryCount: number
  huggingFaceMirror: boolean
  githubMirror: boolean
  linuxMirror: boolean
}

const DEFAULT_SAVED_DOWNLOAD_SETTINGS: SavedDownloadSettings = {
  proxy: '',
  threads: 8,
  wifiOnly: false,
  retryCount: 3,
  huggingFaceMirror: false,
  githubMirror: false,
  linuxMirror: false,
}

export function DownloadsCenter() {
  const { t, i18n } = useTranslation()
  const { confirm, confirmation } = useSettingsConfirmation()
  const inAndroidAppShell = useInAndroidAppShell()
  const [nativeTasks, setNativeTasks] = useState<NativeDownloadTask[]>([])
  const [modelJobs, setModelJobs] = useState(new Map<string, DownloadJob>())
  const [loading, setLoading] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [advancedSettingsOpen, setAdvancedSettingsOpen] = useState(false)
  const [savingSettings, setSavingSettings] = useState(false)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [cancelTarget, setCancelTarget] = useState<NativeDownloadTask | null>(null)
  const [expandedShardsByTaskId, setExpandedShardsByTaskId] = useState<Record<string, boolean>>({})
  const [proxy, setProxy] = useState(DEFAULT_SAVED_DOWNLOAD_SETTINGS.proxy)
  const [threads, setThreads] = useState(DEFAULT_SAVED_DOWNLOAD_SETTINGS.threads)
  const [wifiOnly, setWifiOnly] = useState(DEFAULT_SAVED_DOWNLOAD_SETTINGS.wifiOnly)
  const [retryCount, setRetryCount] = useState(DEFAULT_SAVED_DOWNLOAD_SETTINGS.retryCount)
  const [huggingFaceMirror, setHuggingFaceMirror] = useState(DEFAULT_SAVED_DOWNLOAD_SETTINGS.huggingFaceMirror)
  const [githubMirror, setGithubMirror] = useState(DEFAULT_SAVED_DOWNLOAD_SETTINGS.githubMirror)
  const [linuxMirror, setLinuxMirror] = useState(DEFAULT_SAVED_DOWNLOAD_SETTINGS.linuxMirror)
  const [error, setError] = useState<string | null>(null)
  const savedSettingsRef = useRef<SavedDownloadSettings>(DEFAULT_SAVED_DOWNLOAD_SETTINGS)
  const mountedRef = useRef(true)

  const formatTaskTitle = useCallback(
    (title: string) => {
      if (!title) return ''
      if (i18n.exists(title, { nsSeparator: false, keySeparator: false })) {
        return String(t(title, { nsSeparator: false, keySeparator: false }))
      }
      return title
    },
    [i18n, t]
  )

  const applySavedSettingsToForm = useCallback((saved: SavedDownloadSettings) => {
    setProxy(saved.proxy)
    setThreads(saved.threads)
    setWifiOnly(saved.wifiOnly)
    setRetryCount(saved.retryCount)
    setHuggingFaceMirror(saved.huggingFaceMirror)
    setGithubMirror(saved.githubMirror)
    setLinuxMirror(saved.linuxMirror)
  }, [])

  const closeSettingsModal = useCallback(() => {
    applySavedSettingsToForm(savedSettingsRef.current)
    setSettingsError(null)
    setSettingsOpen(false)
  }, [applySavedSettingsToForm])
  const refreshInFlightRef = useRef(false)
  const pendingRefreshRef = useRef<{ clearError: boolean; silent: boolean } | null>(null)
  const lastSyncedModelsKeyRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      pendingRefreshRef.current = null
    }
  }, [])

  const refresh = useCallback(
    async (clearExistingError = false, silent = false) => {
      if (refreshInFlightRef.current) {
        const previous = pendingRefreshRef.current
        pendingRefreshRef.current = {
          clearError: Boolean(previous?.clearError || clearExistingError),
          silent: previous ? previous.silent && silent : silent,
        }
        return
      }
      refreshInFlightRef.current = true
      if (!silent) setLoading(true)
      try {
        const [downloads, models] = await Promise.all([
          yachiyoDownloadsNative.list(),
          yachiyoModelManagerNative.list().catch(() => ({ schemaVersion: 1 as const, jobs: [] })),
        ])
        if (!mountedRef.current) return
        setNativeTasks(Array.isArray(downloads.tasks) ? downloads.tasks : [])
        setModelJobs(new Map(models.jobs.map((job) => [job.id, job])))
        const completedKey = models.jobs
          .filter((job) => job.status === 'completed')
          .map((job) => `${job.id}:${job.modelId}:${job.updatedAt}`)
          .sort()
          .join('|')
        if (completedKey !== lastSyncedModelsKeyRef.current) {
          lastSyncedModelsKeyRef.current = completedKey
          void syncInstalledLocalModelsIntoSettings(models.jobs).catch(() => undefined)
        }
        if (clearExistingError) setError(null)
      } catch (cause) {
        if (!mountedRef.current) return
        setError(cause instanceof Error ? translatedDownloadError(cause.message, t) : t('下载任务读取失败'))
      } finally {
        refreshInFlightRef.current = false
        if (mountedRef.current && !silent) setLoading(false)
        const pending = pendingRefreshRef.current
        if (mountedRef.current && pending) {
          pendingRefreshRef.current = null
          void refresh(pending.clearError, pending.silent)
        }
      }
    },
    [t]
  )

  const hasActiveDownloads = nativeTasks.some((task) => task.status === 'queued' || task.status === 'downloading')

  useEffect(() => {
    void refresh(true)
  }, [refresh])

  useEffect(() => {
    if (!hasActiveDownloads) return
    const id = window.setInterval(() => void refresh(false, true), 1200)
    return () => window.clearInterval(id)
  }, [hasActiveDownloads, refresh])

  useEffect(() => {
    let active = true
    let handle: { remove: () => Promise<void> } | undefined
    void subscribeNativeModelProgress((event) => {
      if (!active) return
      if (event.status === 'completed' || event.status === 'failed' || event.status === 'cancelled') {
        void refresh(false, true)
      }
    })
      .then((next) => {
        if (!active) void next.remove().catch(() => undefined)
        else handle = next
      })
      .catch(() => undefined)
    return () => {
      active = false
      void handle?.remove().catch(() => undefined)
    }
  }, [refresh])

  useEffect(() => {
    void yachiyoDownloadsNative
      .getSettings()
      .then((value) => {
        if (!mountedRef.current) return
        const nextSaved: SavedDownloadSettings = {
          proxy: value.proxy,
          threads: value.threads,
          wifiOnly: value.wifiOnly,
          retryCount: value.retryCount,
          huggingFaceMirror: value.huggingFaceMirror,
          githubMirror: value.githubMirror,
          linuxMirror: value.linuxMirror,
        }
        savedSettingsRef.current = nextSaved
        applySavedSettingsToForm(nextSaved)
      })
      .catch((cause) => {
        if (!mountedRef.current) return
        setError(cause instanceof Error ? translatedDownloadError(cause.message, t) : t('下载设置读取失败'))
      })
  }, [applySavedSettingsToForm, t])

  const controlModel = async (task: NativeDownloadTask, type: 'pause' | 'resume' | 'cancel') => {
    try {
      const result = await yachiyoModelManagerNative[type]({ jobId: task.id })
      requireAcceptedDownloadAction(result)
      await refresh(true)
    } catch (cause) {
      setError(cause instanceof Error ? translatedDownloadError(cause.message, t) : t('本地模型下载操作失败'))
    }
  }

  const controlUpdate = async (task: NativeDownloadTask, type: 'pause' | 'resume' | 'cancel') => {
    const version = task.id.replace(/^update-/, '')
    try {
      const result =
        type === 'pause'
          ? await yachiyoUpdateNative.pauseDownload({ version })
          : type === 'cancel'
            ? await yachiyoUpdateNative.cancelDownload({ version })
            : await yachiyoUpdateNative.resumeDownload({ version })
      requireAcceptedDownloadAction(result)
      await Promise.all([refresh(true), restorePendingInstall()])
    } catch (cause) {
      setError(cause instanceof Error ? translatedDownloadError(cause.message, t) : t('更新下载操作失败'))
    }
  }

  const controlSandbox = async (type: 'pause' | 'resume' | 'cancel') => {
    try {
      const result =
        type === 'pause'
          ? await yachiyoSandboxNative.pauseDownload()
          : type === 'cancel'
            ? await yachiyoSandboxNative.cancelDownload()
            : await yachiyoSandboxNative.resumeDownload()
      requireAcceptedDownloadAction(result)
      await refresh(true)
    } catch (cause) {
      setError(cause instanceof Error ? translatedDownloadError(cause.message, t) : t('Linux 环境下载操作失败'))
    }
  }

  const controlGeneric = async (task: NativeDownloadTask, type: 'pause' | 'resume' | 'cancel') => {
    try {
      const result = await yachiyoDownloadsNative[type]({ id: task.id })
      requireAcceptedDownloadAction(result)
      await refresh(true)
    } catch (cause) {
      setError(cause instanceof Error ? translatedDownloadError(cause.message, t) : t('下载操作失败'))
    }
  }

  const removeTask = async (task: NativeDownloadTask) => {
    try {
      if (!['update', 'sandbox', 'model'].includes(task.kind)) {
        const approved = await confirm(
          String(t('确定删除已下载的“{{title}}”文件吗？删除后需重新下载。', { title: formatTaskTitle(task.title) }))
        )
        if (!approved || !mountedRef.current) return
        await yachiyoDownloadsNative.removeArtifact({ id: task.id })
        await refresh(true)
        return
      }
      const result = await yachiyoDownloadsNative.remove({ id: task.id })
      if (mountedRef.current) setNativeTasks(result.tasks)
    } catch (cause) {
      if (mountedRef.current) {
        setError(cause instanceof Error ? translatedDownloadError(cause.message, t) : t('下载记录移除失败'))
      }
    }
  }

  const saveSettings = async () => {
    setSavingSettings(true)
    setSettingsError(null)
    try {
      const value = await yachiyoDownloadsNative.saveSettings({
        proxy,
        threads,
        wifiOnly,
        retryCount,
        huggingFaceMirror,
        githubMirror,
        linuxMirror,
      })
      if (!mountedRef.current) return
      const nextSaved: SavedDownloadSettings = {
        proxy: value.proxy,
        threads: value.threads,
        wifiOnly: value.wifiOnly,
        retryCount: value.retryCount,
        huggingFaceMirror: value.huggingFaceMirror,
        githubMirror: value.githubMirror,
        linuxMirror: value.linuxMirror,
      }
      savedSettingsRef.current = nextSaved
      applySavedSettingsToForm(nextSaved)
      setSettingsError(null)
      setSettingsOpen(false)
      setError(null)
      void refreshUpdateDownloadSource()
      addToast(t('下载设置已保存'))
    } catch (cause) {
      if (!mountedRef.current) return
      setSettingsError(cause instanceof Error ? translatedDownloadError(cause.message, t) : t('下载设置保存失败'))
    } finally {
      if (mountedRef.current) setSavingSettings(false)
    }
  }

  const autoUpdate = useSettingsStore((state) => state.autoUpdate)
  const autoDownloadUpdate = useSettingsStore((state) => state.autoDownloadUpdate ?? DEFAULT_AUTO_DOWNLOAD_UPDATE)
  const setSettings = useSettingsStore((state) => state.setSettings)
  const updateStatus = useUpdateStore((state) => state.status)
  const updateProgress = useUpdateStore((state) => state.progress)
  const updateVersion = useUpdateStore((state) => state.version)
  const updateError = useUpdateStore((state) => state.error)
  const updatePaused = useUpdateStore((state) => state.paused)
  const sourceMode = useUpdateStore((state) => state.sourceMode)
  const switchingSource = useUpdateStore((state) => state.switchingSource)

  const handleUpdateAction = () => {
    triggerHaptic('selection')
    if (updateStatus === 'available' || updateStatus === 'downloading' || updateStatus === 'checking') {
      void reopenUpdateDialog()
      return
    }
    if (updateStatus === 'downloaded') {
      void requestInstallUpdate()
      return
    }
    if (updateStatus === 'permission-required') {
      void openUpdateInstallPermissionSettings()
      return
    }
    if (updateStatus === 'error') {
      void retryUpdateAction()
      return
    }
    void checkForUpdates({ manual: true })
  }

  const updateSubtitle = (() => {
    switch (updateStatus) {
      case 'checking':
        return String(t('正在检查更新…'))
      case 'available':
        if (updatePaused) {
          return String(t('下载已暂停 ({{progress}}%)', { progress: updateProgress }))
        }
        return updateVersion
          ? String(t('发现新版本 v{{version}}', { version: updateVersion }))
          : String(t('发现新版本'))
      case 'downloading':
        return String(t('正在下载 {{progress}}%', { progress: updateProgress }))
      case 'downloaded':
        return updateVersion
          ? String(t('已就绪 v{{version}}', { version: updateVersion }))
          : String(t('安装包已就绪'))
      case 'permission-required':
        return String(t('需要安装权限'))
      case 'error':
        return updateError || String(t('检查更新失败'))
      case 'up-to-date':
        return String(t('已是最新版本'))
      default:
        return String(t('点击检查更新'))
    }
  })()

  const updateSummaryBadge = (() => {
    switch (updateStatus) {
      case 'available':
        return { text: updatePaused ? String(t('继续下载')) : String(t('查看更新')), tone: 'positive' as const }
      case 'downloading':
        return { text: `${Math.max(0, Math.min(100, Math.round(updateProgress)))}%`, tone: 'accent' as const }
      case 'downloaded':
        return { text: String(t('立即安装')), tone: 'positive' as const }
      case 'permission-required':
        return { text: String(t('前往授权')), tone: 'positive' as const }
      case 'error':
        return { text: String(t('重试')), tone: 'default' as const }
      case 'up-to-date':
        return { text: String(t('已是最新')), tone: 'default' as const }
      default:
        return { text: String(t('检查更新')), tone: 'default' as const }
    }
  })()

  const UpdateIcon =
    updateStatus === 'downloaded' || updateStatus === 'permission-required'
      ? IconShieldCheck
      : updateStatus === 'downloading'
        ? IconDownload
        : updateStatus === 'up-to-date'
          ? IconCheck
          : IconRefresh

  const showUpdateProgress =
    updateStatus === 'downloading' || (updateStatus === 'available' && updatePaused && updateProgress > 0)

  return (
    <main className="settings-surface local-model-center local-model-download-queue">
      <header className="local-model-heading">
        <div className="yachiyo-download-heading-lead">
          {!inAndroidAppShell && (
            <ActionIcon
              size={44}
              radius="xl"
              variant="subtle"
              aria-label={t('返回设置')}
              onClick={() => void router.navigate({ to: '/settings' })}
            >
              <IconArrowLeft size={20} />
            </ActionIcon>
          )}
          <div className="local-model-heading-copy">
            <Title order={2} className={inAndroidAppShell ? 'sr-only' : undefined}>
              {t('下载管理')}
            </Title>
            <Text size="sm" c="dimmed">
              {t('下载任务会在应用重启后继续调度')}
            </Text>
          </div>
        </div>
        <div className="yachiyo-download-heading-actions">
          <ActionIcon
            size={44}
            radius="xl"
            variant="default"
            aria-label={t('下载器设置')}
            onClick={() => {
              if (settingsOpen) {
                closeSettingsModal()
              } else {
                setSettingsError(null)
                setSettingsOpen(true)
              }
            }}
          >
            <IconSettings size={20} />
          </ActionIcon>
          <ActionIcon
            size={44}
            radius="xl"
            variant="default"
            aria-label={t('刷新下载列表')}
            loading={loading}
            onClick={() => void refresh(true)}
          >
            <IconRefresh size={20} />
          </ActionIcon>
        </div>
      </header>

      {error && (
        <section className="local-model-detail-error yachiyo-download-error-banner" role="alert">
          <Text size="sm" c="red" style={{ overflowWrap: 'anywhere', flex: '1 1 180px' }}>
            {error}
          </Text>
          <Button
            radius="xl"
            variant="default"
            leftSection={<IconRefresh size={16} />}
            onClick={() => void refresh(true)}
          >
            {t('重试')}
          </Button>
        </section>
      )}

      <AdaptiveModal opened={settingsOpen} onClose={closeSettingsModal} title={t('下载器设置')} centered className="settings-surface">
        <Stack gap="md">
          <Switch
            checked={wifiOnly}
            onChange={(event) => setWifiOnly(event.currentTarget.checked)}
            label={t('仅在 Wi-Fi 下下载')}
          />
          <TextInput
            value={proxy}
            onChange={(event) => setProxy(event.currentTarget.value)}
            label={t('代理服务器（HTTP / SOCKS5）')}
            placeholder="http://127.0.0.1:7890"
            description={t('支持 http:// 与 socks5://；若已开启 Clash TUN 模式，留空即可自动接管。')}
          />
          <Stack gap="sm">
            <Text size="xs" fw={700} c="dimmed">
              {t('国内镜像加速')}
            </Text>
            <Switch
              checked={huggingFaceMirror}
              onChange={(event) => setHuggingFaceMirror(event.currentTarget.checked)}
              label={t('使用 Hugging Face 镜像')}
              description={t('模型搜索和模型文件下载通过 hf-mirror.com 访问。')}
            />
            <Switch
              checked={githubMirror}
              onChange={(event) => setGithubMirror(event.currentTarget.checked)}
              label={t('使用 GitHub 镜像')}
              description={t('软件更新安装包优先通过多节点国内加速镜像下载，失败自动回退官方源。')}
            />
            <Switch
              checked={linuxMirror}
              onChange={(event) => setLinuxMirror(event.currentTarget.checked)}
              label={t('使用 Linux 开发环境镜像')}
              description={t('Linux 基础系统、Python、Node.js 和 Android 开发工具优先通过中国大陆镜像下载。')}
            />
          </Stack>
          <div
            className="yachiyo-download-settings-disclosure"
            data-expanded={advancedSettingsOpen ? 'true' : 'false'}
          >
            <button
              type="button"
              className="local-model-acceleration-toggle"
              aria-expanded={advancedSettingsOpen}
              onClick={() => setAdvancedSettingsOpen((value) => !value)}
            >
              <span className="local-model-acceleration-toggle-label">{t('高级网络参数')}</span>
              <IconChevronDown size={16} aria-hidden="true" className="local-model-acceleration-chevron" />
            </button>
            {advancedSettingsOpen && (
              <Stack gap="sm" className="yachiyo-download-settings-advanced">
                <NumberInput
                  value={threads}
                  onChange={(value) => setThreads(typeof value === 'number' ? value : 8)}
                  min={1}
                  max={64}
                  label={t('并发线程数')}
                  description={t('默认 8，最高 64；服务端不支持分段下载时会自动回退。')}
                />
                <NumberInput
                  value={retryCount}
                  onChange={(value) => setRetryCount(typeof value === 'number' ? value : 3)}
                  min={0}
                  max={16}
                  label={t('失败重试次数')}
                  description={t('下载失败后自动重试的次数，默认 3 次。')}
                />
              </Stack>
            )}
          </div>
          {settingsError && (
            <Alert color="red" variant="light" role="alert">
              <Text size="sm" style={{ overflowWrap: 'anywhere' }}>
                {settingsError}
              </Text>
            </Alert>
          )}
          <AdaptiveModal.Actions>
            <Button radius="xl" variant="default" onClick={closeSettingsModal}>
              {t('取消')}
            </Button>
            <Button radius="xl" loading={savingSettings} onClick={() => void saveSettings()}>
              {t('保存下载设置')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>

      <AdaptiveModal
        opened={Boolean(cancelTarget)}
        onClose={() => setCancelTarget(null)}
        title={t('取消下载')}
        centered
        size="sm"
        className="settings-surface"
      >
        <Stack gap="md">
          <Text size="sm">
            {t('确定要取消“{{title}}”的下载吗？', { title: cancelTarget ? formatTaskTitle(cancelTarget.title) : '' })}
          </Text>
          <AdaptiveModal.Actions>
            <Button radius="xl" variant="default" onClick={() => setCancelTarget(null)}>
              {t('继续下载')}
            </Button>
            <Button
              radius="xl"
              color="chatbox-error"
              onClick={() => {
                const target = cancelTarget
                setCancelTarget(null)
                if (!target) return
                const cancelControl =
                  target.kind === 'sandbox'
                    ? controlSandbox('cancel')
                    : target.kind === 'update'
                      ? controlUpdate(target, 'cancel')
                      : target.kind === 'model'
                        ? controlModel(target, 'cancel')
                        : controlGeneric(target, 'cancel')
                void cancelControl
              }}
            >
              {t('确认取消')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>

      <section className="settings-nav-group" aria-label={String(t('软件更新'))} data-group="model" data-testid="downloads-software-update">
        <h2>{t('软件更新')}</h2>
        <div className="settings-nav-list">
          <UnstyledButton
            type="button"
            className="settings-nav-row"
            style={{ width: '100%', textAlign: 'left' }}
            aria-label={String(t('软件更新'))}
            onClick={handleUpdateAction}
          >
            <span className="settings-nav-icon" aria-hidden="true">
              <UpdateIcon size={20} stroke={1.75} />
            </span>
            <span className="settings-nav-copy">
              <strong>{t('软件更新')}</strong>
              <small>{updateSubtitle}</small>
            </span>
            {updateStatus === 'checking' ? (
              <Loader size={16} color="chatbox-brand" style={{ marginLeft: 8, flexShrink: 0 }} />
            ) : (
              <>
                <span className="settings-nav-summary" data-tone={updateSummaryBadge.tone}>
                  {updateSummaryBadge.tone === 'positive' && (
                    <span className="settings-nav-summary-dot" aria-hidden="true" />
                  )}
                  <span className="settings-nav-summary-text">{updateSummaryBadge.text}</span>
                </span>
                <IconChevronRight size={17} className="settings-nav-chevron" aria-hidden="true" />
              </>
            )}
          </UnstyledButton>
          {showUpdateProgress && (
            <div style={{ padding: '0 15px 12px' }} aria-label={String(t('更新下载进度'))}>
              <Progress
                value={updateProgress}
                size="xs"
                radius="xl"
                color="chatbox-brand"
                animated={updateStatus === 'downloading'}
              />
            </div>
          )}

          <div
            className="settings-row-group"
            style={{
              borderTop: '1px solid var(--settings-line)',
              padding: '12px 15px 15px',
            }}
          >
            <div className="settings-row-item">
              <Switch
                label={t('启动时自动检查更新')}
                description={t('应用启动后在后台静默检查官方新版本。')}
                checked={autoUpdate}
                onChange={(event) => {
                  const checked = event.currentTarget.checked
                  triggerHaptic('selection')
                  setSettings({ autoUpdate: checked })
                  if (!checked) {
                    cancelStartupUpdateCheck()
                  }
                }}
              />
            </div>
            <div className="settings-row-item">
              <AdaptiveSelect
                label={t('自动下载更新包')}
                description={
                  !autoUpdate
                    ? String(t('请先开启「启动时自动检查更新」以启用后台自动下载。'))
                    : undefined
                }
                disabled={!autoUpdate}
                value={autoDownloadUpdate}
                data={[
                  { value: 'off', label: String(t('关闭（仅提醒）')) },
                  { value: 'wifi', label: String(t('仅 Wi-Fi 自动下载（推荐）')) },
                  { value: 'always', label: String(t('始终自动下载')) },
                ]}
                onChange={(value) => {
                  if (value === 'wifi' || value === 'off' || value === 'always') {
                    triggerHaptic('selection')
                    setSettings({ autoDownloadUpdate: value as AutoDownloadUpdateMode })
                  }
                }}
              />
            </div>
            <div className="settings-row-item">
              <AdaptiveSelect
                label={t('更新下载通道')}
                value={sourceMode}
                disabled={switchingSource}
                data={[
                  { value: 'auto', label: String(t('智能优选（推荐）')) },
                  { value: 'mirror', label: String(t('国内加速镜像')) },
                  { value: 'direct', label: String(t('GitHub 官方直连')) },
                ]}
                onChange={(value) => {
                  if (value === 'auto' || value === 'mirror' || value === 'direct') {
                    triggerHaptic('selection')
                    void switchUpdateDownloadSource(value as UpdateSourceMode)
                  }
                }}
              />
            </div>
          </div>

          <UnstyledButton
            type="button"
            className="settings-nav-row"
            style={{
              width: '100%',
              textAlign: 'left',
              borderTop: '1px solid var(--settings-line)',
            }}
            aria-label="GitHub Releases"
            onClick={() => {
              triggerHaptic('selection')
              void platform.openLink(updateVersion ? YACHIYO_LATEST_RELEASE_URL : YACHIYO_RELEASES_URL)
            }}
          >
            <span className="settings-nav-icon" aria-hidden="true">
              <IconBrandGithub size={20} stroke={1.75} />
            </span>
            <span className="settings-nav-copy">
              <strong>GitHub Releases</strong>
              <small>{t('手动备用下载')}</small>
            </span>
            <IconExternalLink size={16} className="settings-nav-chevron" aria-hidden="true" />
          </UnstyledButton>
        </div>
      </section>

      <Stack gap="sm">
        {nativeTasks.length === 0 && (
          <section className="local-model-queue-empty">
            <span className="local-model-empty-icon" aria-hidden="true">
              <IconDownload size={24} />
            </span>
            <Stack gap={4} align="center">
              <Text fw={650} size="md">
                {t('暂无下载任务')}
              </Text>
              <Text c="dimmed" size="sm" ta="center" style={{ maxWidth: 320, lineHeight: 1.55 }}>
                {t('模型、插件与开发环境下载会显示在这里。')}
              </Text>
            </Stack>
            <Button
              size="md"
              radius="xl"
              variant="light"
              color="chatbox-brand"
              onClick={() => void router.navigate({ to: '/settings/local-models' })}
            >
              {t('浏览本地模型')}
            </Button>
          </section>
        )}

        {nativeTasks.map((task) => {
          const progress = downloadProgress(task.bytesDownloaded, task.bytesTotal)
          const eta =
            task.status === 'downloading'
              ? etaLabel(task.bytesTotal - task.bytesDownloaded, task.bytesPerSecond, t)
              : ''
          const modelArtifacts = (modelJobs.get(task.id)?.artifacts || []) as DownloadedModelArtifact[]
          const completedShardCount = modelArtifacts.filter(
            (item) => (item.sizeBytes || 0) > 0 && (item.completedBytes || 0) >= (item.sizeBytes || 0)
          ).length
          const collapsibleShards = task.kind === 'model' && modelArtifacts.length > 2
          const shardsExpanded = Boolean(expandedShardsByTaskId[task.id])
          const showShards = task.kind === 'model' && modelArtifacts.length > 1 && (!collapsibleShards || shardsExpanded)
          const statusColor = statusColorForTask(task.status)
          const control = (type: 'pause' | 'resume' | 'cancel') =>
            task.kind === 'sandbox'
              ? controlSandbox(type)
              : task.kind === 'update'
                ? controlUpdate(task, type)
                : task.kind === 'model'
                  ? controlModel(task, type)
                  : controlGeneric(task, type)

          return (
            <section key={task.id} className="local-model-queue-row" data-status={task.status}>
              <div className="yachiyo-download-card-head">
                <div className="yachiyo-download-card-title">
                  <Text fw={650} style={{ overflowWrap: 'anywhere' }}>
                    {formatTaskTitle(task.title)}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {t(kindLabelKeys[task.kind] || '应用下载')}
                  </Text>
                </div>
                <Badge variant="light" radius="xl" style={{ flexShrink: 0 }} color={statusColor}>
                  {t(labelKeys[task.status])}
                </Badge>
              </div>
              {collapsibleShards && (
                <button
                  type="button"
                  className="yachiyo-download-parts-toggle"
                  aria-expanded={shardsExpanded}
                  data-expanded={shardsExpanded ? 'true' : 'false'}
                  onClick={() =>
                    setExpandedShardsByTaskId((current) => ({
                      ...current,
                      [task.id]: !current[task.id],
                    }))
                  }
                >
                  <span>
                    {shardsExpanded
                      ? t('收起分片详情')
                      : t('查看 {{count}} 个分片', { count: modelArtifacts.length })}
                  </span>
                  <span className="yachiyo-download-parts-toggle-meta">
                    <span>
                      {t('{{done}}/{{total}} 分片已完成', {
                        done: completedShardCount,
                        total: modelArtifacts.length,
                      })}
                    </span>
                    <IconChevronDown size={15} aria-hidden="true" className="local-model-acceleration-chevron" />
                  </span>
                </button>
              )}
              {showShards && (
                <div className="yachiyo-download-parts" aria-label={String(t('模型分片进度'))}>
                  {modelArtifacts.map((artifact, index) => {
                    const completed = Math.min(artifact.completedBytes || 0, artifact.sizeBytes || 0)
                    const partProgress = downloadProgress(completed, artifact.sizeBytes || 0)
                    return (
                      <div className="yachiyo-download-part" key={artifact.id || artifact.path}>
                        <div className="yachiyo-download-part-head">
                          <Text size="xs" truncate style={{ minWidth: 0 }}>
                            {t('分片 {{index}}', { index: index + 1 })} · {artifact.filename || artifact.path}
                          </Text>
                          <Text size="xs" c="dimmed" style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
                            {partProgress.toFixed(0)}%
                          </Text>
                        </div>
                        <Progress value={partProgress} radius="xl" size="xs" color={statusColor} />
                        <Text size="xs" c="dimmed" style={{ fontVariantNumeric: 'tabular-nums' }}>
                          {formatModelBytes(completed)} / {formatModelBytes(artifact.sizeBytes || 0)}
                        </Text>
                      </div>
                    )
                  })}
                </div>
              )}
              <Progress
                value={progress}
                animated={task.status === 'downloading'}
                color={statusColor}
                radius="xl"
              />
              <div className="yachiyo-download-stats-row">
                <Text size="xs" c="dimmed" style={{ minWidth: 0, fontVariantNumeric: 'tabular-nums' }}>
                  {formatModelBytes(task.bytesDownloaded)} / {formatModelBytes(task.bytesTotal)}
                  {task.bytesPerSecond > 0 ? ` · ${formatModelBytes(task.bytesPerSecond)}/s` : ''}
                  {eta ? ` · ${eta}` : ''}
                </Text>
                <Text size="xs" fw={600} style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
                  {progress.toFixed(1)}%
                </Text>
              </div>
              {task.error && (
                <Text size="xs" c="red" style={{ overflowWrap: 'anywhere' }}>
                  {translatedDownloadError(task.error, t)}
                </Text>
              )}
              <div className="yachiyo-download-task-actions">
                {task.kind === 'update' && task.status === 'completed' && (
                  <Button
                    radius="xl"
                    mih={44}
                    leftSection={<IconShieldCheck size={16} />}
                    onClick={() => void requestInstallUpdate()}
                  >
                    {t('立即安装')}
                  </Button>
                )}
                {task.status === 'downloading' || task.status === 'queued' ? (
                  <Button
                    radius="xl"
                    variant="default"
                    leftSection={<IconPlayerPause size={16} />}
                    onClick={() => void control('pause')}
                  >
                    {t('暂停')}
                  </Button>
                ) : task.status === 'paused' || task.status === 'failed' ? (
                  <Button
                    radius="xl"
                    variant="default"
                    leftSection={<IconPlayerPlay size={16} />}
                    onClick={() => void control('resume')}
                  >
                    {t('继续')}
                  </Button>
                ) : null}
                {!isTerminal(task.status) ? (
                  <ActionIcon
                    size={44}
                    radius="xl"
                    color="red"
                    variant="subtle"
                    aria-label={t('取消下载')}
                    onClick={() => setCancelTarget(task)}
                  >
                    <IconX size={18} />
                  </ActionIcon>
                ) : (
                  <ActionIcon
                    size={44}
                    radius="xl"
                    color="gray"
                    variant="subtle"
                    aria-label={t('移除记录')}
                    onClick={() => void removeTask(task)}
                  >
                    <IconTrash size={17} />
                  </ActionIcon>
                )}
              </div>
            </section>
          )
        })}
      </Stack>
      {confirmation}
    </main>
  )
}
