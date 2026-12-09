import { Alert, Button, Loader, Progress, Switch, Text, Title, UnstyledButton } from '@mantine/core'
import { YACHIYO_LATEST_RELEASE_URL, YACHIYO_RELEASES_URL } from '@shared/releases/yachiyo'
import { type AutoDownloadUpdateMode, DEFAULT_AUTO_DOWNLOAD_UPDATE } from '@shared/types/settings'
import {
  IconAlertTriangle,
  IconBrandGithub,
  IconCheck,
  IconChevronRight,
  IconDeviceMobile,
  IconDownload,
  IconExternalLink,
  IconFolderOpen,
  IconPlayerPlay,
  IconRefresh,
  IconShieldCheck,
  IconShieldLock,
} from '@tabler/icons-react'
import { Component, type ErrorInfo, type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import '@/components/settings/settings.css'
import {
  type AgentBackend,
  getAgentBackend,
  getAgentWorkingDirectory,
  getCachedRootCapability,
  getRootCapability,
  isAgentFullAccessEnabled,
  setAgentFullAccessEnabled,
  setAgentWorkingDirectory,
} from '@/mobile/agent-broker'
import { openChatSessionAsAgent } from '@/mobile/conversation-bridge'
import { triggerHaptic } from '@/mobile/haptics'
import platform from '@/platform'
import { yachiyoDeviceAccessNative } from '@/platform/native/yachiyo_device_access'
import type { UpdateSourceMode } from '@/platform/native/yachiyo_update'
import { createEmpty } from '@/stores/sessionActions'
import { useSettingsStore } from '@/stores/settingsStore'
import {
  checkForUpdates,
  openUpdateInstallPermissionSettings,
  reopenUpdateDialog,
  requestInstallUpdate,
  retryUpdateAction,
  switchUpdateDownloadSource,
  useUpdateStore,
} from '@/stores/updateStore'
import { AgentConfigurationPanel } from './AgentConfigurationPanel'
import { AndroidScheduledTasks } from './AndroidScheduledTasks'
import { AndroidWorkspaceDeliveryPanel } from './AndroidWorkspaceDeliveryPanel'
import { useAdaptiveControlDensity } from './useAdaptiveControlDensity'
import { useAppleRubberBand } from './useAppleRubberBand'
import { YachiyoMark } from './YachiyoMark'

class WorkspaceErrorBoundary extends Component<
  { children: ReactNode; label: string },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[${this.props.label}] caught rendering error:`, error, info.componentStack)
  }

  render() {
    if (this.state.error) {
      return (
        <WorkspaceErrorFallback
          error={this.state.error}
          onRetry={() => this.setState({ error: null })}
        />
      )
    }
    return this.props.children
  }
}

function WorkspaceErrorFallback({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <section className="schedule-error-fallback" role="alert" data-glass="card">
      <span className="schedule-error-icon" aria-hidden="true">
        <IconAlertTriangle size={24} />
      </span>
      <h2>{t('工作台页面暂时不可用')}</h2>
      <p>{t('页面渲染遇到异常，点击重试即可恢复。')}</p>
      {error.message && <code className="schedule-error-detail">{error.message}</code>}
      <Button
        className="yachiyo-primary-button"
        radius="xl"
        leftSection={<IconRefresh size={16} />}
        onClick={onRetry}
      >
        {t('重新加载')}
      </Button>
    </section>
  )
}

function StatusRow({
  label,
  value,
  tone = 'neutral',
  action,
}: {
  label: string
  value: string
  tone?: 'neutral' | 'ready'
  action?: ReactNode
}) {
  const { containerRef, density, pointerHandlers } = useAdaptiveControlDensity<HTMLDivElement>({
    contentKey: `${label}\u001f${value}\u001f${Boolean(action)}`,
  })

  return (
    <div
      ref={containerRef}
      className="yachiyo-status-row"
      data-density={density}
      data-has-action={action ? 'true' : undefined}
      {...pointerHandlers}
    >
      <span className="yachiyo-status-label">{label}</span>
      <div className="yachiyo-status-value">
        <strong data-tone={tone} title={value}>
          {value}
        </strong>
        {action}
      </div>
    </div>
  )
}

export function AndroidAgentWorkspace() {
  const { t } = useTranslation()
  const titleId = useId()
  const [fullAccess, setFullAccess] = useState(isAgentFullAccessEnabled)
  const [backend, setBackend] = useState<AgentBackend>(getAgentBackend)
  const [rootState, setRootState] = useState<'idle' | 'checking' | 'ready' | 'unavailable'>('idle')
  const [rootDetail, setRootDetail] = useState('')
  const [creating, setCreating] = useState(false)
  const [choosingDirectory, setChoosingDirectory] = useState(false)
  const [workingDirectory, setWorkingDirectory] = useState(getAgentWorkingDirectory)
  const [error, setError] = useState('')

  const refreshBackend = useCallback(async () => {
    try {
      if (backend === 'root') {
        const cached = getCachedRootCapability()
        if (!cached) {
          setRootState('idle')
          setRootDetail(String(t('点击下方按钮后才会向 Root 管理器申请授权')))
          return
        }
        setRootState(cached.available ? 'ready' : 'unavailable')
        setRootDetail(cached.detail)
        return
      }

      const permissions = await yachiyoDeviceAccessNative.getPermissionStatus()
      if (backend === 'shizuku') {
        setRootState(permissions.shizukuGranted ? 'ready' : 'unavailable')
        setRootDetail(
          permissions.shizukuGranted
            ? String(t('Shizuku 已授权'))
            : permissions.shizukuRunning
              ? String(t('Shizuku 已连接，等待授权'))
              : String(t('Shizuku 服务未运行'))
        )
        return
      }
      setRootState(permissions.accessibility ? 'ready' : 'unavailable')
      setRootDetail(permissions.accessibility ? String(t('无障碍服务已连接')) : String(t('无障碍服务未启用')))
    } catch (reason) {
      setRootState('unavailable')
      setRootDetail(String(t(reason instanceof Error ? reason.message : String(reason))))
    }
  }, [backend, t])

  useEffect(() => {
    void refreshBackend()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void refreshBackend()
    }
    document.addEventListener('visibilitychange', onVisibility)
    const timer =
      backend === 'root'
        ? undefined
        : window.setInterval(() => {
            if (document.visibilityState === 'visible') void refreshBackend()
          }, 1_500)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      if (timer) window.clearInterval(timer)
    }
  }, [backend, refreshBackend])

  const handleAuthorizeBackend = async () => {
    setRootState('checking')
    setError('')
    try {
      if (backend === 'root') {
        const root = await getRootCapability()
        setRootState(root.available ? 'ready' : 'unavailable')
        setRootDetail(root.detail)
        return
      }

      if (backend === 'shizuku') {
        const permissions = await yachiyoDeviceAccessNative.getPermissionStatus()
        if (permissions.shizukuRunning) {
          await yachiyoDeviceAccessNative.requestShizukuPermission()
          await refreshBackend()
        } else {
          await yachiyoDeviceAccessNative.openPermissionSettings('shizuku')
          setRootState('unavailable')
        }
        return
      }

      await yachiyoDeviceAccessNative.openPermissionSettings('accessibility')
      setRootState('unavailable')
    } catch (reason) {
      setRootState('unavailable')
      setRootDetail(String(t(reason instanceof Error ? reason.message : String(reason))))
    }
  }

  const handleFullAccessChange = (enabled: boolean) => {
    setAgentFullAccessEnabled(enabled)
    setFullAccess(enabled)
    setError('')
  }

  const handleBackendChange = (nextBackend: AgentBackend) => {
    setBackend(nextBackend)
    setRootDetail('')
    setRootState(nextBackend === 'root' && !getCachedRootCapability() ? 'idle' : 'checking')
  }

  const handleCreateTask = async () => {
    setCreating(true)
    setError('')
    try {
      setAgentWorkingDirectory(workingDirectory)
      const session = await createEmpty('chat')
      await openChatSessionAsAgent(session.id)
    } catch (reason) {
      setError(String(t(reason instanceof Error ? reason.message : String(reason))))
    } finally {
      setCreating(false)
    }
  }

  const handleChooseDirectory = async () => {
    setChoosingDirectory(true)
    setError('')
    try {
      const result = await platform.openDirectoryDialog?.()
      if (result?.path) {
        setAgentWorkingDirectory(result.path)
        setWorkingDirectory(result.path)
      }
    } catch (reason) {
      setError(String(t(reason instanceof Error ? reason.message : String(reason))))
    } finally {
      setChoosingDirectory(false)
    }
  }

  return (
    <main className="yachiyo-workspace" aria-labelledby={titleId}>
      <WorkspaceErrorBoundary label="AndroidAgentWorkspace">
        <section className="yachiyo-workspace-heading">
          <div className="yachiyo-workspace-icon">
            <IconDeviceMobile size={28} aria-hidden="true" />
          </div>
          <div>
            <Text className="yachiyo-eyebrow">DEVICE AGENT</Text>
            <Title id={titleId} order={1}>
              {t('Agent 工作台')}
            </Title>
          </div>
        </section>

        <section className="yachiyo-status-panel" data-glass="card" aria-label={String(t('Agent 状态'))}>
          <StatusRow
            label={t('{{backend}} 运行时', {
              backend: backend === 'root' ? 'Root' : backend === 'shizuku' ? 'Shizuku' : t('无障碍'),
            })}
            value={
              rootState === 'idle'
                ? t('尚未检测')
                : rootState === 'checking'
                  ? t('检测中')
                  : rootState === 'ready'
                    ? t('可用')
                    : t('不可用')
            }
            tone={rootState === 'ready' ? 'ready' : 'neutral'}
          />
          <StatusRow
            label={t('工作目录')}
            value={workingDirectory}
            action={
              <Button
                variant="light"
                size="compact-sm"
                loading={choosingDirectory}
                leftSection={<IconFolderOpen size={16} />}
                onClick={handleChooseDirectory}
              >
                {t('选择')}
              </Button>
            }
          />
        </section>

        <AgentConfigurationPanel onBackendChange={handleBackendChange} />

        <AndroidWorkspaceDeliveryPanel />

        <section className="yachiyo-agent-access-panel" data-glass="card">
          <IconShieldLock size={32} aria-hidden="true" />
          <div className="yachiyo-agent-access-copy">
            <Title order={2}>{t('完全访问模式')}</Title>
            <Text c="dimmed" size="sm">
              {t('允许 Agent 使用 Root Shell、读取界面并执行点击、滑动、输入、按键和应用启动操作。')}
            </Text>
          </div>
          <Switch
            size="lg"
            checked={fullAccess}
            onChange={(event) => handleFullAccessChange(event.currentTarget.checked)}
            aria-label={String(t('完全访问模式'))}
          />
        </section>

        {rootState !== 'ready' && (
          <Alert color="orange" icon={<IconAlertTriangle size={18} />} title={t('Agent 后端不可用')}>
            <Text size="sm">{rootDetail || t('请授权所选访问后端。')}</Text>
            <Button
              mt="sm"
              size="compact-sm"
              variant="light"
              leftSection={<IconRefresh size={16} />}
              loading={rootState === 'checking'}
              onClick={() => void handleAuthorizeBackend()}
            >
              {backend === 'root'
                ? t('检测并授权 Root')
                : backend === 'shizuku'
                  ? t('打开或授权 Shizuku')
                  : t('去开启无障碍服务')}
            </Button>
          </Alert>
        )}
        {error && <Alert color="red">{error}</Alert>}

        <section className="yachiyo-agent-launch-panel" data-glass="card">
          <div>
            <Title order={2}>{t('设备 Agent')}</Title>
            <Text c="dimmed" size="sm">
              {t('描述目标后，Agent 会先观察屏幕，再调用设备工具完成任务。')}
            </Text>
          </div>
          <Button
            className="yachiyo-primary-button"
            leftSection={<IconPlayerPlay size={18} />}
            disabled={rootState !== 'ready'}
            loading={creating}
            onClick={handleCreateTask}
          >
            {t('新建 Agent 任务')}
          </Button>
        </section>
      </WorkspaceErrorBoundary>
    </main>
  )
}

export function AndroidTasksWorkspace() {
  const { t } = useTranslation()

  return (
    <main className="yachiyo-workspace yachiyo-schedule-workspace" aria-label={String(t('任务'))}>
      <WorkspaceErrorBoundary label="AndroidTasksWorkspace">
        <AndroidScheduledTasks />
      </WorkspaceErrorBoundary>
    </main>
  )
}

export function AndroidAboutWorkspace() {
  const { t } = useTranslation()
  const titleId = useId()
  const scrollerRef = useRef<HTMLElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  useAppleRubberBand(scrollerRef, contentRef, { alwaysBounce: true })

  const [appVersion, setAppVersion] = useState('')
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

  useEffect(() => {
    let active = true
    void platform
      .getVersion?.()
      .then((value) => {
        if (active && value) setAppVersion(value)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])

  const handleUpdateAction = () => {
    triggerHaptic('selection')
    if (updateStatus === 'available' || updateStatus === 'downloading') {
      reopenUpdateDialog()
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
    if (updateStatus === 'checking') {
      reopenUpdateDialog()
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
        return { text: String(t('安装更新')), tone: 'positive' as const }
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

  const infoRows = [
    { label: String(t('当前版本')), value: appVersion ? `v${appVersion}` : String(t('读取中')) },
    { label: String(t('运行平台')), value: 'Android 11+' },
    { label: String(t('开源协议')), value: 'GPL-3.0' },
  ]

  return (
    <main
      ref={scrollerRef}
      className="yachiyo-workspace settings-surface"
      aria-labelledby={titleId}
      data-yachiyo-rubberband-self="true"
    >
      <div ref={contentRef} style={{ maxWidth: 860, margin: '0 auto' }}>
        <WorkspaceErrorBoundary label="AndroidAboutWorkspace">
          <section
            style={{
              display: 'flex',
              alignItems: 'center',
              padding: '8px 6px 20px',
            }}
          >
            <YachiyoMark size={64} />
            <div style={{ minWidth: 0, marginLeft: 16 }}>
              <Title
                id={titleId}
                order={1}
                style={{
                  margin: 0,
                  fontSize: '1.45rem',
                  fontWeight: 700,
                  lineHeight: 1.24,
                  letterSpacing: '-0.02em',
                }}
              >
                Yachiyo Claw
              </Title>
              <Text size="sm" c="chatbox-secondary" mt={3} style={{ fontVariantNumeric: 'tabular-nums' }}>
                {appVersion ? `v${appVersion} · ${t('AI 对话与设备 Agent')}` : t('AI 对话与设备 Agent')}
              </Text>
            </div>
          </section>

          <div className="settings-navigation-groups">
            <section className="settings-nav-group" aria-label={String(t('软件更新'))} data-group="model">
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
                  <div
                    style={{ padding: '0 15px 12px' }}
                    aria-label={String(t('更新下载进度'))}
                  >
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
                        triggerHaptic('selection')
                        setSettings({ autoUpdate: event.currentTarget.checked })
                      }}
                    />
                  </div>
                  <div className="settings-row-item">
                    <AdaptiveSelect
                      label={t('自动下载更新包')}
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
                        { value: 'mirror', label: String(t('国内加速镜像（推荐）')) },
                        { value: 'direct', label: String(t('GitHub 官方直连')) },
                      ]}
                      onChange={(value) => {
                        if (value === 'mirror' || value === 'direct') {
                          triggerHaptic('selection')
                          void switchUpdateDownloadSource(value as UpdateSourceMode)
                        }
                      }}
                    />
                  </div>
                </div>
              </div>
            </section>

            <section className="settings-nav-group" aria-label={String(t('应用与开源信息'))} data-group="app">
              <h2>{t('应用与开源信息')}</h2>
              <div className="settings-nav-list">
                {infoRows.map((row, index) => (
                  <div
                    key={row.label}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      minHeight: 52,
                      padding: '10px 15px',
                      borderTop: index > 0 ? '1px solid var(--settings-line)' : undefined,
                    }}
                  >
                    <Text size="sm" fw={520} c="chatbox-primary">
                      {row.label}
                    </Text>
                    <Text
                      size="sm"
                      c="chatbox-secondary"
                      style={{ fontVariantNumeric: 'tabular-nums', marginLeft: 12 }}
                    >
                      {row.value}
                    </Text>
                  </div>
                ))}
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
          </div>
        </WorkspaceErrorBoundary>
      </div>
    </main>
  )
}
