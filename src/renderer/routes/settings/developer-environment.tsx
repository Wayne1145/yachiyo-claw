import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { ActionIcon, Alert, Badge, Button, Flex, Group, Progress, Stack, Text, Textarea } from '@mantine/core'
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
import { copyToClipboard } from '@/packages/navigator'
import {
  type NativeSandboxJob,
  type NativeSandboxProgress,
  type NativeSandboxStatus,
  type NativeUbuntuStatus,
  yachiyoSandboxNative,
} from '@/platform/native/yachiyo_sandbox'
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

const DIAGNOSTIC_PRESETS = [
  'node -v',
  'python3 --version',
  'git --version',
  'uname -a',
  'ls -la',
] as const

interface TerminalRunResult {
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

function formatTransferProgress(transferred: number, total: number): string | null {
  const transferredLabel = formatStorageSize(transferred)
  const totalLabel = formatStorageSize(total)
  if (!transferredLabel || !totalLabel) return null
  return `${transferredLabel} / ${totalLabel}`
}

function DeveloperEnvironmentPage() {
  const { t } = useTranslation()
  const [status, setStatus] = useState<NativeSandboxStatus | null>(null)
  const [ubuntuStatus, setUbuntuStatus] = useState<NativeUbuntuStatus | null>(null)
  const [progress, setProgress] = useState<NativeSandboxProgress | null>(null)
  const [busy, setBusy] = useState<'install' | 'android-toolchain' | 'reset' | null>(null)
  const [runningCommand, setRunningCommand] = useState(false)
  const [manualRefreshing, setManualRefreshing] = useState(false)
  const [command, setCommand] = useState('node -v && python3 --version && git --version')
  const [lastResult, setLastResult] = useState<TerminalRunResult | null>(null)
  const [error, setError] = useState<string | null>(null)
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

  const readSingleJobOutput = useCallback(async (jobId: string) => {
    const offsets = outputOffsets.current[jobId] || { stdout: 0, stderr: 0 }
    const chunk = await yachiyoSandboxNative
      .readJobOutput({ jobId, stdoutOffset: offsets.stdout, stderrOffset: offsets.stderr })
      .catch(() => null)
    if (!mountedRef.current || !chunk) return
    outputOffsets.current[jobId] = { stdout: chunk.stdoutOffset, stderr: chunk.stderrOffset }
    if (chunk.stdout || chunk.stderr) {
      setJobOutput((current) => {
        const combined = `${current[jobId] || ''}${chunk.stdout}${chunk.stderr}`
        const bounded =
          combined.length > MAX_JOB_OUTPUT_CHARS ? combined.slice(-MAX_JOB_OUTPUT_CHARS) : combined
        return {
          ...current,
          [jobId]: bounded,
        }
      })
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

  const refresh = useCallback(async (manual = false) => {
    if (refreshingRef.current) return
    refreshingRef.current = true
    if (manual) {
      setManualRefreshing(true)
      setError(null)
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
  }, [readSingleJobOutput])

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
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      void handle?.remove().catch(() => undefined)
    }
  }, [refresh])

  useEffect(() => {
    const sandboxInstalling = status?.state === 'installing' || status?.state === 'installing_toolchain'
    if (!sandboxInstalling && !jobs.some((job) => job.state === 'queued' || job.state === 'running')) return
    const timer = window.setInterval(() => void refresh(), 1_500)
    return () => window.clearInterval(timer)
  }, [jobs, refresh, status?.state])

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

  const runCommand = async (overrideCommand?: string) => {
    const trimmedCommand = (overrideCommand ?? command).trim()
    if (!trimmedCommand || runningCommand || busy !== null) return
    if (overrideCommand !== undefined) {
      setCommand(overrideCommand)
    }
    const seq = ++runSeqRef.current
    setRunningCommand(true)
    setError(null)
    const startedAt = Date.now()
    try {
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
          command: trimmedCommand,
          stdout: result.stdout || '',
          stderr: result.stderr || '',
          exitCode: result.exitCode,
          durationMs: Math.max(1, Date.now() - startedAt),
        })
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
        setLastResult(null)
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
  const formattedConsoleText = lastResult
    ? [lastResult.stdout.trimEnd(), lastResult.stderr.trimEnd()].filter(Boolean).join('\n')
    : ''
  const selectedJobText = selectedJobId ? jobOutput[selectedJobId] || '' : ''
  const runningJobsCount = jobs.filter((job) => job.state === 'queued' || job.state === 'running').length

  return (
    <SettingsPage title={t('本地开发环境')} description={t('Alpine Linux · PRoot · 应用私有工作区')}>
      <SettingsSection
        title={t('Linux 沙箱')}
        action={
          <Group gap="sm" wrap="nowrap">
            <Badge
              color={status?.toolchainReady ? 'chatbox-success' : sandboxInstalling ? 'chatbox-brand' : 'gray'}
              variant="light"
              radius="xl"
            >
              {t(sandboxStatusLabel)}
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
        <div className="settings-dev-hero">
          <div className="settings-dev-hero-top">
            <div className="settings-dev-hero-copy">
              <div className="settings-dev-hero-title">
                <Text size="sm" fw={650}>
                  {status?.distribution || 'Alpine Linux'} · PRoot
                </Text>
                {ubuntuStatus?.available && (
                  <Badge
                    size="xs"
                    radius="xl"
                    variant="light"
                    color={ubuntuStatus.ready ? 'chatbox-success' : ubuntuStatus.installed ? 'chatbox-brand' : 'gray'}
                  >
                    Ubuntu {ubuntuStatus.version || '24.04'} ·{' '}
                    {ubuntuStatus.ready ? t('已就绪') : ubuntuStatus.installed ? t('基础环境已安装') : t('未安装')}
                  </Badge>
                )}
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
                  <Badge color={status.androidToolchainReady ? 'chatbox-success' : 'gray'} variant="light" radius="xl" size="sm">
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
        <div className="settings-dev-presets" role="group" aria-label={String(t('终端自检'))}>
          {DIAGNOSTIC_PRESETS.map((preset) => {
            const active = command.trim() === preset
            return (
              <button
                key={preset}
                type="button"
                className="settings-dev-preset-chip"
                data-active={active || undefined}
                disabled={runningCommand || busy !== null}
                onClick={() => {
                  if (status?.toolchainReady) {
                    void runCommand(preset)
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
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && status?.toolchainReady) {
              event.preventDefault()
              void runCommand()
            }
          }}
          autosize
          minRows={2}
          maxRows={6}
          disabled={!status?.toolchainReady || runningCommand || busy !== null}
          styles={{ input: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '0.82rem' } }}
        />

        <div className="settings-actions">
          <Button
            leftSection={<IconPlayerPlay size={16} />}
            variant="light"
            color="chatbox-brand"
            loading={runningCommand}
            disabled={!status?.toolchainReady || runningCommand || busy !== null || !command.trim()}
            onClick={() => void runCommand()}
          >
            {t('运行')}
          </Button>
          {runningCommand && (
            <Button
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
              <code className="settings-dev-console-cmd" title={lastResult.command}>
                $ {lastResult.command}
              </code>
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
    </SettingsPage>
  )
}
