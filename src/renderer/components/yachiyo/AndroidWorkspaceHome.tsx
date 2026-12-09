import { Alert, Button, Progress, Switch, Text, Title, UnstyledButton } from '@mantine/core'
import { YACHIYO_LATEST_RELEASE_URL, YACHIYO_RELEASES_URL } from '@shared/releases/yachiyo'
import {
  IconAlertTriangle,
  IconDeviceMobile,
  IconExternalLink,
  IconFolderOpen,
  IconPlayerPlay,
  IconRefresh,
  IconShieldLock,
} from '@tabler/icons-react'
import { Component, type ErrorInfo, type ReactNode, useCallback, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useVersion from '@/hooks/useVersion'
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
import platform from '@/platform'
import { yachiyoDeviceAccessNative } from '@/platform/native/yachiyo_device_access'
import { createEmpty } from '@/stores/sessionActions'
import {
  checkForUpdates,
  openUpdateInstallPermissionSettings,
  reopenUpdateDialog,
  requestInstallUpdate,
  retryUpdateAction,
  useUpdateStore,
} from '@/stores/updateStore'
import { AgentConfigurationPanel } from './AgentConfigurationPanel'
import { AndroidScheduledTasks } from './AndroidScheduledTasks'
import { AndroidWorkspaceDeliveryPanel } from './AndroidWorkspaceDeliveryPanel'
import { useAdaptiveControlDensity } from './useAdaptiveControlDensity'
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
  const { version, needCheckUpdate } = useVersion()
  const updateStatus = useUpdateStore((state) => state.status)
  const updateProgress = useUpdateStore((state) => state.progress)
  const updateVersion = useUpdateStore((state) => state.version)
  const updateError = useUpdateStore((state) => state.error)
  const updatePaused = useUpdateStore((state) => state.paused)

  const handleUpdateAction = () => {
    if (updateStatus === 'available' || updateStatus === 'downloading') {
      reopenUpdateDialog()
      return
    }
    if (updateStatus === 'downloaded') {
      reopenUpdateDialog()
      void requestInstallUpdate()
      return
    }
    if (updateStatus === 'permission-required') {
      reopenUpdateDialog()
      void openUpdateInstallPermissionSettings()
      return
    }
    if (updateStatus === 'error') {
      useUpdateStore.setState({ dismissedVersion: null })
      void retryUpdateAction()
      return
    }
    useUpdateStore.setState({ dismissedVersion: null })
    void checkForUpdates()
  }

  const updateValue = (() => {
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
        return needCheckUpdate ? String(t('发现新版本')) : String(t('已是最新版本'))
    }
  })()

  const updateTone: 'neutral' | 'ready' =
    updateStatus === 'available' ||
    updateStatus === 'downloading' ||
    updateStatus === 'downloaded' ||
    updateStatus === 'permission-required' ||
    updateStatus === 'up-to-date' ||
    (updateStatus === 'idle' && needCheckUpdate)
      ? 'ready'
      : 'neutral'

  const updateActionLabel = (() => {
    switch (updateStatus) {
      case 'checking':
        return String(t('检查中…'))
      case 'available':
        return updatePaused ? String(t('继续下载')) : String(t('查看更新'))
      case 'downloading':
        return String(t('查看进度'))
      case 'downloaded':
        return String(t('安装更新'))
      case 'permission-required':
        return String(t('前往授权'))
      case 'error':
        return String(t('重试'))
      default:
        return String(t('检查更新'))
    }
  })()

  const showUpdateProgress =
    updateStatus === 'downloading' || (updateStatus === 'available' && updatePaused && updateProgress > 0)
  const isPrimaryUpdateAction = updateStatus === 'available' || updateStatus === 'downloaded'

  return (
    <main className="yachiyo-workspace" aria-labelledby={titleId}>
      <WorkspaceErrorBoundary label="AndroidAboutWorkspace">
        <section className="yachiyo-about-brand">
          <YachiyoMark size={72} />
          <div>
            <Text className="yachiyo-eyebrow">OPEN SOURCE · ANDROID</Text>
            <Title id={titleId} order={1}>
              Yachiyo Claw
            </Title>
            <Text c="dimmed">{t('AI 对话与设备 Agent')}</Text>
          </div>
        </section>

        <section className="yachiyo-status-panel" data-glass="card" aria-label={String(t('应用信息'))}>
          <StatusRow label={t('版本')} value={version ? `v${version}` : t('读取中')} />
          <StatusRow label={t('平台')} value="Android 11+" />
          <StatusRow label={t('许可证')} value="GPL-3.0" />
          <StatusRow
            label={t('更新')}
            value={updateValue}
            tone={updateTone}
            action={
              <Button
                size="xs"
                mih={44}
                radius="xl"
                variant={isPrimaryUpdateAction ? 'filled' : 'light'}
                className={isPrimaryUpdateAction ? 'yachiyo-primary-button' : undefined}
                loading={updateStatus === 'checking'}
                onClick={handleUpdateAction}
              >
                {updateActionLabel}
              </Button>
            }
          />
          {showUpdateProgress && (
            <div className="yachiyo-about-update-progress" aria-label={String(t('更新下载进度'))}>
              <Progress
                value={updateProgress}
                size="xs"
                radius="xl"
                color="chatbox-brand"
                animated={updateStatus === 'downloading'}
              />
            </div>
          )}
          <StatusRow
            label={t('发布页')}
            value="GitHub Releases"
            action={
              <UnstyledButton
                className="yachiyo-about-release-action"
                type="button"
                aria-label={String(t('查看 Releases'))}
                onClick={() =>
                  void platform.openLink(
                    needCheckUpdate || updateVersion ? YACHIYO_LATEST_RELEASE_URL : YACHIYO_RELEASES_URL
                  )
                }
              >
                {t('查看 Releases')}
                <IconExternalLink size={14} stroke={1.8} aria-hidden="true" />
              </UnstyledButton>
            }
          />
        </section>
      </WorkspaceErrorBoundary>
    </main>
  )
}
