import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { useSettingsConfirmation } from '@/components/settings/useSettingsConfirmation'
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Flex,
  Group,
  Progress,
  SegmentedControl,
  Stack,
  Text,
  Textarea,
} from '@mantine/core'
import {
  IconCheck,
  IconCopy,
  IconDownload,
  IconFolder,
  IconPlayerPlay,
  IconPlayerStop,
  IconRefresh,
  IconTerminal2,
  IconTrash,
  IconX,
} from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  type DevEnvironmentMode,
  isDevEnvironmentMode,
  useDevEnvironmentMode,
} from '@/mobile/dev-environment-mode'
import { copyToClipboard } from '@/packages/navigator'
import {
  type NativeSandboxJob,
  type NativeSandboxProgress,
  type NativeSandboxStatus,
  type NativeUbuntuStatus,
  yachiyoSandboxNative,
} from '@/platform/native/yachiyo_sandbox'
import { usePluginStore } from '@/plugins/plugin-manager'
import { add as addToast } from '@/stores/toastActions'

export const Route = createFileRoute('/settings/developer-environment')({
  component: DeveloperEnvironmentPage,
})

const JOB_STATE_KEYS: Record<string, string> = {
  queued: '等待中',
  running: '运行中',
  completed: '已完成',
  succeeded: '已完成',
  done: '已完成',
  failed: '失败',
  stopped: '已取消',
  cancelled: '已取消',
  interrupted: '已取消',
}

const MAX_JOB_OUTPUT_CHARS = 200_000
const UBUNTU_JOB_POLL_INTERVAL_MS = 250

const ALPINE_DIAGNOSTIC_PRESETS = [
  'node -v',
  'python3 --version',
  'git --version',
  'uname -a',
  'ls -la',
] as const

const UBUNTU_DIAGNOSTIC_PRESETS = [
  'cat /etc/os-release',
  'uname -a',
  'apt --version',
  'python3 --version',
  'node -v',
] as const

type TerminalTarget = 'alpine' | 'ubuntu'

interface TerminalRunResult {
  target: TerminalTarget
  command: string
  stdout: string
  stderr: string
  exitCode: number
  durationMs: number
}

type SandboxExecWithWorkingDirOptions = Parameters<typeof yachiyoSandboxNative.exec>[0] & {
  workingDirectory?: string
}

function formatStorageSize(bytes: number | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
  }
  if (bytes >= 1024 * 1024) {
    return `${Math.round(bytes / (1024 * 1024))} MB`
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function formatSpeed(bytesPerSecond: number | undefined): string | null {
  const size = formatStorageSize(bytesPerSecond)
  return size ? `${size}/s` : null
}

function formatTransferProgress(transferred: number, total: number): string | null {
  const transferredLabel = formatStorageSize(transferred)
  const totalLabel = formatStorageSize(total)
  if (!transferredLabel || !totalLabel) return null
  return `${transferredLabel} / ${totalLabel}`
}

function isUbuntuStateInProgress(state: NativeUbuntuStatus['state'] | undefined): boolean {
  return state === 'queued' || state === 'downloading' || state === 'extracting' || state === 'configuring'
}

function resolveUbuntuStateBadge(ubuntuStatus: NativeUbuntuStatus | null): { labelKey: string; color: string } {
  if (!ubuntuStatus || !ubuntuStatus.available || ubuntuStatus.state === 'unsupported') {
    return { labelKey: '当前设备不支持', color: 'gray' }
  }
  if (ubuntuStatus.ready || ubuntuStatus.state === 'ready') {
    return { labelKey: '已就绪', color: 'chatbox-success' }
  }
  switch (ubuntuStatus.state) {
    case 'queued':
      return { labelKey: '等待下载', color: 'chatbox-brand' }
    case 'downloading':
      return { labelKey: '正在下载', color: 'chatbox-brand' }
    case 'paused':
      return { labelKey: '已暂停', color: 'yellow' }
    case 'extracting':
      return { labelKey: '正在解压', color: 'chatbox-brand' }
    case 'configuring':
      return { labelKey: '正在配置', color: 'chatbox-brand' }
    case 'configuration_required':
      return { labelKey: '待完成配置', color: 'yellow' }
    case 'failed':
      return { labelKey: '安装失败', color: 'red' }
    case 'cancelled':
      return { labelKey: '已取消', color: 'gray' }
    default:
      return { labelKey: '未下载', color: 'gray' }
  }
}

function resolveUbuntuProgressStageKey(state: NativeUbuntuStatus['state'] | undefined): string {
  switch (state) {
    case 'queued':
      return '等待下载 Ubuntu 24.04'
    case 'downloading':
      return '正在下载 Ubuntu 24.04 镜像'
    case 'paused':
      return 'Ubuntu 24.04 下载已暂停'
    case 'extracting':
      return '正在解压 Ubuntu 24.04 文件系统'
    case 'configuring':
      return '正在配置 Ubuntu 24.04 环境'
    default:
      return '正在下载 Ubuntu 24.04 镜像'
  }
}

function resolveModeBadge(mode: DevEnvironmentMode): { labelKey: string; color: string } {
  switch (mode) {
    case 'alpine':
      return { labelKey: '仅 Alpine', color: 'gray' }
    case 'ubuntu':
      return { labelKey: '仅 Ubuntu', color: 'chatbox-brand' }
    default:
      return { labelKey: '双环境并行', color: 'chatbox-success' }
  }
}

function resolveModeDescriptionKey(mode: DevEnvironmentMode): string {
  switch (mode) {
    case 'alpine':
      return '仅向 Agent 暴露轻量 Alpine 沙箱，已隐藏 Ubuntu 24.04 插件工具；随时可切回双环境。'
    case 'ubuntu':
      return '仅向 Agent 暴露完整 Ubuntu 24.04 工具，内置 Alpine 沙箱将暂停暴露；需先手动下载 Ubuntu 系统镜像。'
    default:
      return 'Agent 可同时使用轻量 Alpine 沙箱与完整 Ubuntu 24.04，按任务自由切换或协同执行。'
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms)
  })
}

function clampOutput(current: string, addition: string): string {
  if (!addition) return current
  const combined = `${current}${addition}`
  return combined.length > MAX_JOB_OUTPUT_CHARS ? combined.slice(-MAX_JOB_OUTPUT_CHARS) : combined
}

function DeveloperEnvironmentPage() {
  const { t } = useTranslation()
  const [devMode, setDevMode] = useDevEnvironmentMode()
  const { confirm, confirmation } = useSettingsConfirmation()
  const installedPlugins = usePluginStore((state) => state.installed)

  const [status, setStatus] = useState<NativeSandboxStatus | null>(null)
  const [ubuntuStatus, setUbuntuStatus] = useState<NativeUbuntuStatus | null>(null)
  const [progress, setProgress] = useState<NativeSandboxProgress | null>(null)
  const [busy, setBusy] = useState<
    'install' | 'android-toolchain' | 'reset' | 'ubuntu-install' | 'ubuntu-remove' | null
  >(null)
  const [runningCommand, setRunningCommand] = useState(false)
  const [manualRefreshing, setManualRefreshing] = useState(false)
  const [terminalTarget, setTerminalTarget] = useState<TerminalTarget>(() =>
    devMode === 'ubuntu' ? 'ubuntu' : 'alpine'
  )
  const [command, setCommand] = useState('node -v && python3 --version && git --version')
  const [lastResult, setLastResult] = useState<TerminalRunResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ubuntuError, setUbuntuError] = useState<string | null>(null)
  const [resetOpen, setResetOpen] = useState(false)
  const [jobs, setJobs] = useState<NativeSandboxJob[]>([])
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null)
  const [jobOutput, setJobOutput] = useState<Record<string, string>>({})
  const [copiedTarget, setCopiedTarget] = useState<'workspace' | 'output' | 'job' | null>(null)
  const outputOffsets = useRef<Record<string, { stdout: number; stderr: number }>>({})
  const selectedJobIdRef = useRef<string | null>(null)
  selectedJobIdRef.current = selectedJobId
  const copyTimerRef = useRef<number | null>(null)
  const mountedRef = useRef(true)
  const refreshingRef = useRef(false)
  const runSeqRef = useRef(0)
  const activeUbuntuJobIdRef = useRef<string | null>(null)

  const readSingleJobOutput = useCallback(async (jobId: string) => {
    const offsets = outputOffsets.current[jobId] || { stdout: 0, stderr: 0 }
    const chunk = await yachiyoSandboxNative
      .readJobOutput({ jobId, stdoutOffset: offsets.stdout, stderrOffset: offsets.stderr })
      .catch(() => null)
    if (!mountedRef.current || !chunk) return
    outputOffsets.current[jobId] = { stdout: chunk.stdoutOffset, stderr: chunk.stderrOffset }
    if (chunk.stdout || chunk.stderr) {
      setJobOutput((current) => ({
        ...current,
        [jobId]: clampOutput(current[jobId] || '', `${chunk.stdout}${chunk.stderr}`),
      }))
    }
  }, [])

  const handleCopy = useCallback(
    (text: string, target: 'workspace' | 'output' | 'job') => {
      if (!text) return
      copyToClipboard(text)
      setCopiedTarget(target)
      addToast(String(t('已复制')))
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) {
          setCopiedTarget((current) => (current === target ? null : current))
        }
      }, 1_800)
    },
    [t]
  )

  const refresh = useCallback(
    async (manual = false) => {
      if (refreshingRef.current) return
      refreshingRef.current = true
      if (manual) {
        setManualRefreshing(true)
        setError(null)
        setUbuntuError(null)
      }
      try {
        const [nextStatus, nextUbuntu, queue] = await Promise.all([
          yachiyoSandboxNative.status(),
          typeof yachiyoSandboxNative.ubuntuStatus === 'function'
            ? yachiyoSandboxNative.ubuntuStatus().catch(() => null)
            : Promise.resolve(null),
          yachiyoSandboxNative.listJobs().catch(() => ({ jobs: [] as NativeSandboxJob[] })),
        ])
        if (!mountedRef.current) return
        setStatus(nextStatus)
        setUbuntuStatus(nextUbuntu)
        setJobs(queue.jobs)
        const currentSelectedId = selectedJobIdRef.current
        if (currentSelectedId) {
          const selectedJob = queue.jobs.find((job) => job.id === currentSelectedId)
          const needsRead =
            selectedJob &&
            (selectedJob.state === 'queued' ||
              selectedJob.state === 'running' ||
              !outputOffsets.current[currentSelectedId])
          if (needsRead) {
            await readSingleJobOutput(currentSelectedId)
          }
        }
      } catch (statusError) {
        if (mountedRef.current) {
          setError(statusError instanceof Error ? statusError.message : String(statusError))
        }
      } finally {
        refreshingRef.current = false
        if (manual && mountedRef.current) setManualRefreshing(false)
      }
    },
    [readSingleJobOutput]
  )

  useEffect(() => {
    if (!selectedJobId) return
    if (!outputOffsets.current[selectedJobId]) {
      void readSingleJobOutput(selectedJobId)
    }
  }, [selectedJobId, readSingleJobOutput])

  useEffect(() => {
    mountedRef.current = true
    let disposed = false
    void refresh()
    let handle: { remove: () => Promise<void> } | undefined
    void yachiyoSandboxNative
      .addListener('progress', (nextProgress) => {
        if (!disposed) setProgress(nextProgress)
      })
      .then((value) => {
        if (disposed) void value.remove().catch(() => undefined)
        else handle = value
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      mountedRef.current = false
      runSeqRef.current += 1
      activeUbuntuJobIdRef.current = null
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      void handle?.remove().catch(() => undefined)
    }
  }, [refresh])

  useEffect(() => {
    const sandboxInstalling = status?.state === 'installing' || status?.state === 'installing_toolchain'
    const ubuntuInstalling = isUbuntuStateInProgress(ubuntuStatus?.state)
    if (!sandboxInstalling && !ubuntuInstalling && !jobs.some((job) => job.state === 'queued' || job.state === 'running')) {
      return
    }
    const timer = window.setInterval(() => void refresh(), 1_500)
    return () => window.clearInterval(timer)
  }, [jobs, refresh, status?.state, ubuntuStatus?.state])

  const install = async () => {
    setBusy('install')
    setError(null)
    try {
      await yachiyoSandboxNative.install()
      await yachiyoSandboxNative.init({ workingDirectory: 'default' })
      await refresh()
    } catch (installError) {
      if (mountedRef.current) {
        setError(installError instanceof Error ? installError.message : String(installError))
      }
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  const installUbuntu = async () => {
    setBusy('ubuntu-install')
    setUbuntuError(null)
    try {
      await yachiyoSandboxNative.installUbuntu()
      addToast(String(t('已开始下载完整 Ubuntu 24.04')))
      await refresh()
    } catch (installError) {
      if (mountedRef.current) {
        setUbuntuError(installError instanceof Error ? installError.message : String(installError))
      }
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  const removeUbuntu = async () => {
    const approved = await confirm(
      String(
        t(
          '确定移除完整 Ubuntu 24.04 系统镜像吗？此操作会释放存储空间，不会删除官方插件与工作区项目，后续可随时重新手动下载。'
        )
      )
    )
    if (!approved) return
    setBusy('ubuntu-remove')
    setUbuntuError(null)
    try {
      const result = await yachiyoSandboxNative.removeUbuntu()
      if (!result.success) throw new Error('ubuntu_remove_failed')
      if (mountedRef.current && lastResult?.target === 'ubuntu') {
        setLastResult(null)
      }
      addToast(String(t('已移除完整 Ubuntu 24.04')))
      await refresh()
    } catch (removeError) {
      if (mountedRef.current) {
        setUbuntuError(removeError instanceof Error ? removeError.message : String(removeError))
      }
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  const executeUbuntuCommand = async (trimmedCommand: string, seq: number, startedAt: number) => {
    const started = await yachiyoSandboxNative.startUbuntuPluginJob({
      pluginId: 'ubuntu-runtime',
      command: trimmedCommand,
      timeout: 120_000,
    })
    if (!started.accepted || !started.jobId) {
      throw new Error('ubuntu_job_start_failed')
    }
    const jobId = started.jobId
    activeUbuntuJobIdRef.current = jobId
    let stdout = ''
    let stderr = ''
    let stdoutOffset = 0
    let stderrOffset = 0
    let finalJob: NativeSandboxJob | null = null

    try {
      while (mountedRef.current && runSeqRef.current === seq) {
        const [job, chunk] = await Promise.all([
          yachiyoSandboxNative.queryJob({ jobId }),
          yachiyoSandboxNative
            .readJobOutput({ jobId, stdoutOffset, stderrOffset })
            .catch(() => null),
        ])
        if (chunk) {
          stdoutOffset = chunk.stdoutOffset
          stderrOffset = chunk.stderrOffset
          stdout = clampOutput(stdout, chunk.stdout)
          stderr = clampOutput(stderr, chunk.stderr)
        }
        finalJob = job
        if (job.state !== 'queued' && job.state !== 'running') {
          break
        }
        await delay(UBUNTU_JOB_POLL_INTERVAL_MS)
      }

      if (mountedRef.current && runSeqRef.current === seq) {
        const trailing = await yachiyoSandboxNative
          .readJobOutput({ jobId, stdoutOffset, stderrOffset })
          .catch(() => null)
        if (trailing) {
          stdout = clampOutput(stdout, trailing.stdout)
          stderr = clampOutput(stderr, trailing.stderr)
        }
        const exitCode =
          typeof finalJob?.exitCode === 'number'
            ? finalJob.exitCode
            : finalJob?.state === 'succeeded'
              ? 0
              : 1
        setLastResult({
          target: 'ubuntu',
          command: trimmedCommand,
          stdout,
          stderr,
          exitCode,
          durationMs: Math.max(1, Date.now() - startedAt),
        })
      }
    } finally {
      if (activeUbuntuJobIdRef.current === jobId) {
        activeUbuntuJobIdRef.current = null
      }
    }
  }

  const runCommand = async (overrideCommand?: string, overrideTarget?: TerminalTarget) => {
    const target = overrideTarget ?? terminalTarget
    const trimmedCommand = (overrideCommand ?? command).trim()
    if (!trimmedCommand || runningCommand || busy !== null) return
    if (overrideTarget !== undefined && overrideTarget !== terminalTarget) {
      setTerminalTarget(overrideTarget)
    }
    if (overrideCommand !== undefined) {
      setCommand(overrideCommand)
    }
    const seq = ++runSeqRef.current
    setRunningCommand(true)
    setError(null)
    const startedAt = Date.now()
    try {
      if (target === 'ubuntu') {
        await executeUbuntuCommand(trimmedCommand, seq, startedAt)
      } else {
        if (!status?.workingDirectory) {
          await yachiyoSandboxNative.init({ workingDirectory: 'default' })
        }
        if (runSeqRef.current !== seq || !mountedRef.current) return
        const execOptions: SandboxExecWithWorkingDirOptions = {
          command: trimmedCommand,
          timeout: 120_000,
          workingDirectory: 'default',
        }
        const result = await yachiyoSandboxNative.exec(execOptions)
        if (mountedRef.current && runSeqRef.current === seq) {
          setLastResult({
            target: 'alpine',
            command: trimmedCommand,
            stdout: result.stdout || '',
            stderr: result.stderr || '',
            exitCode: result.exitCode,
            durationMs: Math.max(1, Date.now() - startedAt),
          })
        }
      }
    } catch (runError) {
      if (mountedRef.current && runSeqRef.current === seq) {
        setError(runError instanceof Error ? runError.message : String(runError))
      }
    } finally {
      if (mountedRef.current && runSeqRef.current === seq) {
        setRunningCommand(false)
      }
    }
  }

  const stopRunningCommand = () => {
    runSeqRef.current += 1
    setRunningCommand(false)
    const activeUbuntuJobId = activeUbuntuJobIdRef.current
    activeUbuntuJobIdRef.current = null
    if (activeUbuntuJobId) {
      if (typeof yachiyoSandboxNative.stopJob === 'function') {
        void yachiyoSandboxNative.stopJob({ jobId: activeUbuntuJobId }).catch(() => undefined)
      }
      addToast(String(t('Ubuntu 任务已被中止')))
      return
    }
    if (typeof yachiyoSandboxNative.kill === 'function') {
      void yachiyoSandboxNative.kill().catch(() => undefined)
    }
  }

  const installAndroidToolchain = async () => {
    setBusy('android-toolchain')
    setError(null)
    try {
      if (!status?.workingDirectory) {
        await yachiyoSandboxNative.init({ workingDirectory: 'default' })
      }
      const result = await yachiyoSandboxNative.installAndroidToolchain()
      if (!result.accepted) throw new Error(result.reason || 'android_toolchain_install_unavailable')
      if (mountedRef.current) setSelectedJobId(result.jobId || null)
      await refresh()
    } catch (installError) {
      if (mountedRef.current) {
        setError(installError instanceof Error ? installError.message : String(installError))
      }
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  const stopJob = async (jobId: string) => {
    setError(null)
    try {
      await yachiyoSandboxNative.stopJob({ jobId })
      await refresh()
    } catch (stopError) {
      if (mountedRef.current) {
        setError(stopError instanceof Error ? stopError.message : String(stopError))
      }
    }
  }

  const reset = async () => {
    setBusy('reset')
    setResetOpen(false)
    setError(null)
    try {
      const result = await yachiyoSandboxNative.reset()
      if (!result.success) throw new Error(result.error || 'sandbox_reset_failed')
      if (mountedRef.current) {
        setLastResult((current) => (current?.target === 'ubuntu' ? current : null))
        setProgress(null)
        setSelectedJobId(null)
        setJobOutput({})
        outputOffsets.current = {}
      }
      await refresh()
    } catch (resetError) {
      if (mountedRef.current) {
        setError(resetError instanceof Error ? resetError.message : String(resetError))
      }
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  const handleModeChange = (value: string | null) => {
    if (!isDevEnvironmentMode(value)) return
    setDevMode(value)
    if (value === 'alpine' && terminalTarget === 'ubuntu' && !runningCommand) {
      setTerminalTarget('alpine')
    } else if (value === 'ubuntu' && ubuntuStatus?.ready && !runningCommand) {
      setTerminalTarget('ubuntu')
    }
  }

  const stageNames: Record<string, string> = {
    copying_bundled_rootfs: '准备内置 Alpine Linux',
    downloading: '下载 Alpine Linux',
    extracting: '安装 Linux 文件系统',
    rootfs_ready: 'Linux 基础环境已就绪',
    installing_toolchain: '安装 Python、Node.js 和 Git',
    ready: '开发环境已就绪',
  }
  const sandboxInstalling = status?.state === 'installing' || status?.state === 'installing_toolchain'
  const showInstallProgress = Boolean((progress || sandboxInstalling) && !status?.toolchainReady)
  const sandboxStatusLabel = status?.toolchainReady
    ? '可用'
    : sandboxInstalling
      ? '正在安装'
      : status?.installed
        ? '基础环境已安装'
        : '未安装'
  const freeStorageLabel = formatStorageSize(status?.freeBytes)
  const transferProgressLabel =
    progress && progress.total > 0 ? formatTransferProgress(progress.transferred, progress.total) : null
  const workspaceDisplay = status?.workingDirectory?.trim() || String(t('默认内部工作区'))
  const hasCopyableWorkspacePath = Boolean(status?.workingDirectory?.trim())
  const runtimeSummaryParts = [
    status?.distribution || 'Alpine Linux',
    'PRoot',
    status?.abi || null,
    status?.toolchainReady ? 'Python · Node.js · Git' : null,
  ].filter(Boolean)

  const ubuntuAvailable = Boolean(ubuntuStatus?.available && ubuntuStatus.state !== 'unsupported')
  const ubuntuReady = Boolean(ubuntuStatus?.ready || ubuntuStatus?.state === 'ready')
  const ubuntuInProgress = isUbuntuStateInProgress(ubuntuStatus?.state)
  const ubuntuDownload = ubuntuStatus?.download
  const showUbuntuProgress = Boolean(
    ubuntuAvailable && !ubuntuReady && (ubuntuInProgress || ubuntuStatus?.state === 'paused')
  )
  const ubuntuDownloadPercent =
    ubuntuDownload && ubuntuDownload.bytesTotal > 0
      ? Math.min(100, Math.round((ubuntuDownload.bytesDownloaded / ubuntuDownload.bytesTotal) * 100))
      : null
  const ubuntuTransferLabel =
    ubuntuDownload && ubuntuDownload.bytesTotal > 0
      ? formatTransferProgress(ubuntuDownload.bytesDownloaded, ubuntuDownload.bytesTotal)
      : null
  const ubuntuSpeedLabel =
    ubuntuStatus?.state === 'downloading' ? formatSpeed(ubuntuDownload?.bytesPerSecond) : null
  const ubuntuFreeStorageLabel = formatStorageSize(ubuntuStatus?.freeBytes ?? status?.freeBytes)
  const ubuntuRequiredStorageLabel = formatStorageSize(ubuntuStatus?.requiredFreeBytes)
  const ubuntuBadge = resolveUbuntuStateBadge(ubuntuStatus)
  const ubuntuPluginRecord = installedPlugins.find((item) => item.manifest.id === 'ubuntu-runtime')
  const showPluginMissingHint = installedPlugins.length > 0 && !ubuntuPluginRecord
  const ubuntuActionLabelKey =
    ubuntuStatus?.state === 'paused'
      ? '继续下载 Ubuntu 24.04'
      : ubuntuStatus?.state === 'failed' ||
          ubuntuStatus?.state === 'cancelled' ||
          ubuntuStatus?.state === 'configuration_required'
        ? '重试安装 Ubuntu 24.04'
        : '下载并安装完整 Ubuntu 24.04'

  const modeBadge = resolveModeBadge(devMode)
  const activePresets = terminalTarget === 'ubuntu' ? UBUNTU_DIAGNOSTIC_PRESETS : ALPINE_DIAGNOSTIC_PRESETS
  const activeTargetReady = terminalTarget === 'ubuntu' ? ubuntuReady : Boolean(status?.toolchainReady)
  const formattedConsoleText = lastResult
    ? [lastResult.stdout.trimEnd(), lastResult.stderr.trimEnd()].filter(Boolean).join('\n')
    : ''
  const selectedJobText = selectedJobId ? jobOutput[selectedJobId] || '' : ''
  const runningJobsCount = jobs.filter((job) => job.state === 'queued' || job.state === 'running').length

  return (
    <SettingsPage
      title={t('本地开发环境')}
      description={t('Alpine 轻量沙箱与完整 Ubuntu 24.04 双环境管理')}
    >
      <SettingsSection
        title={t('开发环境模式')}
        action={
          <Group gap="sm" wrap="nowrap">
            <Badge color={modeBadge.color} variant="light" radius="xl">
              {t(modeBadge.labelKey)}
            </Badge>
            <ActionIcon
              size={36}
              variant="subtle"
              color="gray"
              aria-label={String(t('刷新状态'))}
              loading={manualRefreshing}
              disabled={manualRefreshing}
              onClick={() => void refresh(true)}
            >
              <IconRefresh size={18} />
            </ActionIcon>
          </Group>
        }
      >
        <AdaptiveSelect
          label={t('选择 Agent 使用的 Linux 环境')}
          value={devMode}
          onChange={handleModeChange}
          allowDeselect={false}
          data={[
            { value: 'both', label: String(t('同时使用 Alpine 与 Ubuntu（推荐）')) },
            { value: 'alpine', label: String(t('仅使用 Alpine 轻量沙箱')) },
            { value: 'ubuntu', label: String(t('仅使用完整 Ubuntu 24.04')) },
          ]}
        />

        <div className="settings-subcard">
          <Text size="xs" c="chatbox-tertiary">
            {t(resolveModeDescriptionKey(devMode))}
          </Text>
        </div>

        {devMode === 'ubuntu' && !ubuntuReady && (
          <Alert color="yellow" variant="light">
            <Stack gap="xs">
              <Text size="xs">
                {t('当前已切换为仅 Ubuntu 24.04 模式，但 Ubuntu 系统镜像尚未就绪。请先手动下载，或暂时切回双环境。')}
              </Text>
              <div className="settings-actions">
                {ubuntuAvailable && !ubuntuInProgress && (
                  <Button
                    size="xs"
                    radius="xl"
                    mih={44}
                    color="chatbox-brand"
                    leftSection={<IconDownload size={15} />}
                    loading={busy === 'ubuntu-install'}
                    disabled={busy !== null}
                    onClick={() => void installUbuntu()}
                  >
                    {t(ubuntuActionLabelKey)}
                  </Button>
                )}
                <Button
                  size="xs"
                  radius="xl"
                  mih={44}
                  variant="light"
                  color="gray"
                  onClick={() => setDevMode('both')}
                >
                  {t('切回双环境')}
                </Button>
              </div>
            </Stack>
          </Alert>
        )}
      </SettingsSection>

      <SettingsSection
        title={t('Alpine 轻量沙箱')}
        action={
          <Group gap="xs" wrap="nowrap">
            {devMode === 'ubuntu' && (
              <Badge color="gray" variant="outline" radius="xl" size="sm">
                {t('当前模式已暂停暴露')}
              </Badge>
            )}
            <Badge
              color={status?.toolchainReady ? 'chatbox-success' : sandboxInstalling ? 'chatbox-brand' : 'gray'}
              variant="light"
              radius="xl"
            >
              {t(sandboxStatusLabel)}
            </Badge>
          </Group>
        }
      >
        <div className="settings-dev-hero">
          <div className="settings-dev-hero-top">
            <div className="settings-dev-hero-copy">
              <div className="settings-dev-hero-title">
                <Text size="sm" fw={650}>
                  {status?.distribution || 'Alpine Linux'} · PRoot
                </Text>
              </div>
              <Text size="xs" c="chatbox-tertiary">
                {runtimeSummaryParts.join(' · ')}
              </Text>
            </div>
            {freeStorageLabel && (
              <span className="settings-dev-meta-pill">
                {t('可用存储 {{storage}}', { storage: freeStorageLabel })}
              </span>
            )}
          </div>

          <div className="settings-dev-path-pill">
            <IconFolder size={15} className="settings-dev-path-icon" aria-hidden="true" />
            <div className="settings-dev-path-copy">
              <span className="settings-dev-path-label">{t('当前工作区')}</span>
              <code className="settings-dev-path-value" title={workspaceDisplay}>
                {workspaceDisplay}
              </code>
            </div>
            {hasCopyableWorkspacePath && (
              <ActionIcon
                size={36}
                variant="subtle"
                color={copiedTarget === 'workspace' ? 'chatbox-success' : 'gray'}
                aria-label={String(t('Copy'))}
                onClick={() => handleCopy(status?.workingDirectory?.trim() || '', 'workspace')}
              >
                {copiedTarget === 'workspace' ? <IconCheck size={15} /> : <IconCopy size={15} />}
              </ActionIcon>
            )}
          </div>
        </div>

        {showInstallProgress && (
          <div className="settings-dev-progress">
            <Flex justify="space-between" align="baseline" gap="xs" wrap="wrap">
              <Text size="sm" fw={600}>
                {progress
                  ? t(stageNames[progress.stage] || progress.stage)
                  : status?.state === 'installing_toolchain'
                    ? t(stageNames.installing_toolchain)
                    : t('恢复安装状态')}
              </Text>
              <Group gap="xs" wrap="nowrap">
                {transferProgressLabel && (
                  <Text size="xs" c="chatbox-tertiary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {transferProgressLabel}
                  </Text>
                )}
                {progress && progress.total > 0 && (
                  <Text size="xs" fw={600} c="chatbox-brand" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {progress.percent}%
                  </Text>
                )}
              </Group>
            </Flex>
            <Progress
              value={progress && progress.total > 0 ? progress.percent : 100}
              animated={!progress || progress.total <= 0}
              color="chatbox-brand"
              radius="xl"
              size="sm"
            />
          </div>
        )}

        {(error || status?.error) && (
          <Alert color="red" variant="light">
            {error || status?.error}
          </Alert>
        )}

        {!status?.toolchainReady && (
          <div className="settings-actions">
            <Button
              radius="xl"
              mih={44}
              color="chatbox-brand"
              loading={busy === 'install' && !showInstallProgress}
              disabled={sandboxInstalling || busy !== null}
              onClick={() => void install()}
            >
              {sandboxInstalling ? t('正在安装') : status?.installed ? t('继续安装开发工具') : t('安装开发环境')}
            </Button>
          </div>
        )}

        {status?.toolchainReady && (
          <div className="settings-subcard">
            <Flex justify="space-between" align="center" gap="md" wrap="wrap">
              <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                <Group gap="xs" mb={4}>
                  <Text size="sm" fw={620}>
                    Android SDK / Gradle
                  </Text>
                  <Badge
                    color={status.androidToolchainReady ? 'chatbox-success' : 'gray'}
                    variant="light"
                    radius="xl"
                    size="sm"
                  >
                    {status.androidToolchainReady ? t('已就绪') : t('未安装')}
                  </Badge>
                </Group>
                <Text size="xs" c="chatbox-tertiary">
                  {status.androidToolchainVariant === 'arm64-patched-aapt2'
                    ? t('ARM64 工具链，使用校验后的原生 AAPT2')
                    : status.androidToolchainVariant === 'x86_64-official'
                      ? t('Google 官方 x86_64 Android SDK 工具链')
                      : t('当前 CPU 架构不支持完整 Android 构建工具链')}
                </Text>
              </div>
              {!status.androidToolchainReady && (
                <Button
                  size="xs"
                  radius="xl"
                  mih={44}
                  variant="light"
                  color="chatbox-brand"
                  leftSection={<IconDownload size={15} />}
                  loading={busy === 'android-toolchain'}
                  disabled={!status.androidToolchainSupported || busy !== null}
                  onClick={() => void installAndroidToolchain()}
                >
                  {t('安装工具链')}
                </Button>
              )}
            </Flex>
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        title={t('完整 Ubuntu 24.04 环境')}
        action={
          <Group gap="xs" wrap="nowrap">
            {devMode === 'alpine' && (
              <Badge color="gray" variant="outline" radius="xl" size="sm">
                {t('当前模式已暂停暴露')}
              </Badge>
            )}
            <Badge color={ubuntuBadge.color} variant="light" radius="xl">
              {t(ubuntuBadge.labelKey)}
            </Badge>
          </Group>
        }
      >
        <div className="settings-dev-hero">
          <div className="settings-dev-hero-top">
            <div className="settings-dev-hero-copy">
              <div className="settings-dev-hero-title">
                <Text size="sm" fw={650}>
                  Ubuntu {ubuntuStatus?.version || '24.04'} · PRoot
                </Text>
                {ubuntuStatus?.architecture && (
                  <Badge size="xs" radius="xl" variant="light" color="gray">
                    {ubuntuStatus.architecture}
                  </Badge>
                )}
                {ubuntuPluginRecord && (
                  <Badge size="xs" radius="xl" variant="light" color="chatbox-brand">
                    {t('官方插件已预装')} · v{ubuntuPluginRecord.manifest.version}
                  </Badge>
                )}
              </div>
              <Text size="xs" c="chatbox-tertiary">
                {t('完整 glibc · apt 软件包管理 · 原生构建工具（插件已预装，系统镜像按需手动下载）')}
              </Text>
            </div>
            {(ubuntuFreeStorageLabel || ubuntuRequiredStorageLabel) && (
              <Group gap="xs" wrap="wrap">
                {ubuntuRequiredStorageLabel && (
                  <span className="settings-dev-meta-pill">
                    {t('需要约 {{storage}}', { storage: ubuntuRequiredStorageLabel })}
                  </span>
                )}
                {ubuntuFreeStorageLabel && (
                  <span className="settings-dev-meta-pill">
                    {t('可用存储 {{storage}}', { storage: ubuntuFreeStorageLabel })}
                  </span>
                )}
              </Group>
            )}
          </div>
        </div>

        {showPluginMissingHint && (
          <Alert color="gray" variant="light">
            {t('Ubuntu 插件未安装，可在插件中心重新安装以向 Agent 暴露工具。')}
          </Alert>
        )}

        {showUbuntuProgress && (
          <div className="settings-dev-progress">
            <Flex justify="space-between" align="baseline" gap="xs" wrap="wrap">
              <Text size="sm" fw={600}>
                {t(resolveUbuntuProgressStageKey(ubuntuStatus?.state))}
              </Text>
              <Group gap="xs" wrap="nowrap">
                {ubuntuTransferLabel && (
                  <Text size="xs" c="chatbox-tertiary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {ubuntuTransferLabel}
                  </Text>
                )}
                {ubuntuSpeedLabel && (
                  <Text size="xs" c="chatbox-tertiary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {ubuntuSpeedLabel}
                  </Text>
                )}
                {ubuntuDownloadPercent !== null && (
                  <Text size="xs" fw={600} c="chatbox-brand" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {ubuntuDownloadPercent}%
                  </Text>
                )}
              </Group>
            </Flex>
            <Progress
              value={ubuntuDownloadPercent !== null ? ubuntuDownloadPercent : 100}
              animated={ubuntuInProgress && ubuntuDownloadPercent === null}
              color={ubuntuStatus?.state === 'paused' ? 'yellow' : 'chatbox-brand'}
              radius="xl"
              size="sm"
            />
          </div>
        )}

        {(ubuntuError || ubuntuStatus?.error) && (
          <Alert color="red" variant="light">
            {ubuntuError || ubuntuStatus?.error}
          </Alert>
        )}

        {!ubuntuAvailable ? (
          <Text size="xs" c="chatbox-tertiary">
            {t('当前设备或平台不支持完整 Ubuntu 24.04 运行环境。')}
          </Text>
        ) : ubuntuReady ? (
          <div className="settings-actions">
            <Button
              radius="xl"
              mih={44}
              variant="light"
              color="chatbox-brand"
              leftSection={<IconTerminal2 size={16} />}
              disabled={runningCommand || busy !== null}
              onClick={() => void runCommand('cat /etc/os-release && uname -a', 'ubuntu')}
            >
              {t('验证环境')}
            </Button>
            <Button
              radius="xl"
              mih={44}
              variant="light"
              color="red"
              leftSection={<IconTrash size={16} />}
              loading={busy === 'ubuntu-remove'}
              disabled={busy !== null}
              onClick={() => void removeUbuntu()}
            >
              {t('移除 Ubuntu')}
            </Button>
          </div>
        ) : (
          <div className="settings-actions">
            <Button
              radius="xl"
              mih={44}
              color="chatbox-brand"
              leftSection={<IconDownload size={16} />}
              loading={busy === 'ubuntu-install' && !showUbuntuProgress}
              disabled={ubuntuInProgress || busy !== null}
              onClick={() => void installUbuntu()}
            >
              {ubuntuInProgress ? t(resolveUbuntuProgressStageKey(ubuntuStatus?.state)) : t(ubuntuActionLabelKey)}
            </Button>
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        title={t('终端自检')}
        action={
          lastResult && (
            <Badge
              size="sm"
              radius="xl"
              variant="light"
              color={lastResult.exitCode === 0 ? 'chatbox-success' : 'red'}
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              {lastResult.exitCode === 0 ? t('通过') : t('失败')} · exit {lastResult.exitCode}
            </Badge>
          )
        }
      >
        <SegmentedControl
          fullWidth
          radius="xl"
          aria-label={String(t('测试目标环境'))}
          value={terminalTarget}
          disabled={runningCommand}
          onChange={(value) => {
            if (value === 'alpine' || value === 'ubuntu') {
              setTerminalTarget(value)
            }
          }}
          data={[
            { value: 'alpine', label: 'Alpine Linux' },
            { value: 'ubuntu', label: 'Ubuntu 24.04' },
          ]}
        />

        {terminalTarget === 'ubuntu' && !ubuntuReady && (
          <Alert color="yellow" variant="light">
            {t('完整 Ubuntu 24.04 尚未就绪，请先在上方手动下载并安装后再运行 Ubuntu 终端自检。')}
          </Alert>
        )}

        <div className="settings-dev-presets" role="group" aria-label={String(t('终端自检'))}>
          {activePresets.map((preset) => {
            const active = command.trim() === preset
            return (
              <button
                key={`${terminalTarget}-${preset}`}
                type="button"
                className="settings-dev-preset-chip"
                data-active={active || undefined}
                disabled={runningCommand || busy !== null}
                onClick={() => {
                  if (activeTargetReady) {
                    void runCommand(preset, terminalTarget)
                  } else {
                    setCommand(preset)
                  }
                }}
              >
                <IconTerminal2 size={13} aria-hidden="true" />
                <span>{preset}</span>
              </button>
            )
          })}
        </div>

        <Textarea
          aria-label={String(t('Command'))}
          value={command}
          onChange={(event) => setCommand(event.currentTarget.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && activeTargetReady) {
              event.preventDefault()
              void runCommand()
            }
          }}
          autosize
          minRows={2}
          maxRows={6}
          disabled={!activeTargetReady || runningCommand || busy !== null}
          styles={{ input: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '0.82rem' } }}
        />

        <div className="settings-actions">
          <Button
            radius="xl"
            mih={44}
            leftSection={<IconPlayerPlay size={16} />}
            variant="light"
            color="chatbox-brand"
            loading={runningCommand}
            disabled={!activeTargetReady || runningCommand || busy !== null || !command.trim()}
            onClick={() => void runCommand()}
          >
            {t('运行')}
          </Button>
          {runningCommand && (
            <Button
              radius="xl"
              mih={44}
              variant="light"
              color="red"
              leftSection={<IconPlayerStop size={16} />}
              onClick={stopRunningCommand}
            >
              {t('中止')}
            </Button>
          )}
          {lastResult && (
            <Button
              radius="xl"
              variant="subtle"
              color="gray"
              size="xs"
              leftSection={<IconX size={14} />}
              disabled={runningCommand}
              onClick={() => setLastResult(null)}
            >
              {t('清空')}
            </Button>
          )}
        </div>

        {lastResult && (
          <div className="settings-dev-console">
            <div className="settings-dev-console-bar">
              <Group gap="xs" wrap="nowrap" style={{ minWidth: 0, flex: 1 }}>
                <Badge size="xs" radius="xl" variant="light" color={lastResult.target === 'ubuntu' ? 'chatbox-brand' : 'gray'}>
                  {lastResult.target === 'ubuntu' ? 'Ubuntu 24.04' : 'Alpine'}
                </Badge>
                <code className="settings-dev-console-cmd" title={lastResult.command}>
                  $ {lastResult.command}
                </code>
              </Group>
              <div className="settings-dev-console-meta">
                <span className="settings-dev-duration">{lastResult.durationMs} ms</span>
                <ActionIcon
                  size={36}
                  variant="subtle"
                  color={copiedTarget === 'output' ? 'chatbox-success' : 'gray'}
                  aria-label={String(t('Copy'))}
                  disabled={!formattedConsoleText}
                  onClick={() => handleCopy(formattedConsoleText, 'output')}
                >
                  {copiedTarget === 'output' ? <IconCheck size={14} /> : <IconCopy size={14} />}
                </ActionIcon>
                <ActionIcon
                  size={36}
                  variant="subtle"
                  color="gray"
                  aria-label={String(t('清空'))}
                  onClick={() => setLastResult(null)}
                >
                  <IconX size={14} />
                </ActionIcon>
              </div>
            </div>
            <pre className="settings-dev-console-body">
              {lastResult.stdout && <span>{lastResult.stdout}</span>}
              {lastResult.stderr && (
                <span className="settings-dev-console-stderr">
                  {lastResult.stdout ? '\n' : ''}
                  {lastResult.stderr}
                </span>
              )}
              {!formattedConsoleText && (
                <span className="settings-dev-console-empty">[exit {lastResult.exitCode}]</span>
              )}
            </pre>
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        title={t('后台任务')}
        action={
          <Badge
            variant="light"
            color={runningJobsCount > 0 ? 'chatbox-brand' : 'gray'}
            radius="xl"
            style={{ fontVariantNumeric: 'tabular-nums' }}
          >
            {jobs.length}
          </Badge>
        }
      >
        {jobs.length === 0 ? (
          <Text size="sm" c="chatbox-tertiary">
            {t('暂无后台构建或开发服务。')}
          </Text>
        ) : (
          <Stack gap="xs">
            {jobs.slice(0, 12).map((job) => {
              const active = job.state === 'queued' || job.state === 'running'
              const stateLabel = JOB_STATE_KEYS[job.state] ? t(JOB_STATE_KEYS[job.state]) : job.state
              return (
                <div key={job.id} className="settings-subcard">
                  <Flex justify="space-between" align="center" gap="sm">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <Group gap={6} wrap="nowrap">
                        <Text size="sm" fw={600} truncate>
                          {job.id}
                        </Text>
                        {job.runtimeId && (
                          <Badge size="xs" variant="light" color="gray" radius="sm">
                            {job.runtimeId}
                          </Badge>
                        )}
                      </Group>
                      <Text size="xs" c="chatbox-tertiary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                        {stateLabel}
                        {job.exitCode == null ? '' : ` · exit ${job.exitCode}`}
                      </Text>
                    </div>
                    <Group gap="sm" wrap="nowrap">
                      <Button
                        size="compact-sm"
                        variant={selectedJobId === job.id ? 'light' : 'subtle'}
                        color={selectedJobId === job.id ? 'chatbox-brand' : 'gray'}
                        onClick={() => setSelectedJobId((current) => (current === job.id ? null : job.id))}
                      >
                        {t('日志')}
                      </Button>
                      {active && (
                        <ActionIcon
                          size={36}
                          variant="subtle"
                          color="red"
                          aria-label={String(t('停止后台任务'))}
                          onClick={() => void stopJob(job.id)}
                        >
                          <IconPlayerStop size={16} />
                        </ActionIcon>
                      )}
                    </Group>
                  </Flex>
                </div>
              )
            })}
            {jobs.length > 12 && (
              <Text size="xs" c="chatbox-tertiary">
                {t('仅展示最近 12 条任务（共 {{count}} 条）', { count: jobs.length })}
              </Text>
            )}
            {selectedJobId && (
              <div className="settings-dev-console">
                <div className="settings-dev-console-bar">
                  <code className="settings-dev-console-cmd" title={selectedJobId}>
                    {selectedJobId}
                  </code>
                  <div className="settings-dev-console-meta">
                    <ActionIcon
                      size={36}
                      variant="subtle"
                      color={copiedTarget === 'job' ? 'chatbox-success' : 'gray'}
                      aria-label={String(t('Copy'))}
                      disabled={!selectedJobText}
                      onClick={() => handleCopy(selectedJobText, 'job')}
                    >
                      {copiedTarget === 'job' ? <IconCheck size={14} /> : <IconCopy size={14} />}
                    </ActionIcon>
                    <ActionIcon
                      size={36}
                      variant="subtle"
                      color="gray"
                      aria-label={String(t('Close'))}
                      onClick={() => setSelectedJobId(null)}
                    >
                      <IconX size={14} />
                    </ActionIcon>
                  </div>
                </div>
                <pre className="settings-dev-console-body">{selectedJobText || t('等待任务输出...')}</pre>
              </div>
            )}
          </Stack>
        )}
      </SettingsSection>

      <SettingsSection title={t('修复环境')} description={t('删除 Linux 系统后可重新安装，工作区项目会保留。')}>
        <div className="settings-actions">
          <Button
            radius="xl"
            mih={44}
            color="red"
            variant="light"
            leftSection={<IconTrash size={16} />}
            loading={busy === 'reset'}
            disabled={busy !== null}
            onClick={() => setResetOpen(true)}
          >
            {t('重置')}
          </Button>
        </div>
      </SettingsSection>

      <AdaptiveModal
        opened={resetOpen}
        onClose={() => setResetOpen(false)}
        title={t('重置 Linux 环境')}
        centered
        className="settings-surface"
      >
        <Text size="sm">{t('Linux 系统和已安装的软件包会被删除，项目工作区不会被删除。')}</Text>
        <AdaptiveModal.Actions>
          <Button variant="default" onClick={() => setResetOpen(false)}>
            {t('取消')}
          </Button>
          <Button color="red" onClick={() => void reset()}>
            {t('确认重置')}
          </Button>
        </AdaptiveModal.Actions>
      </AdaptiveModal>

      {confirmation}
    </SettingsPage>
  )
}
