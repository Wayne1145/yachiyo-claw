import { Alert, Badge, Button, Group, Loader, Text } from '@mantine/core'
import {
  IconArchive,
  IconBrowser,
  IconCheck,
  IconChevronRight,
  IconCopy,
  IconExternalLink,
  IconPlayerPlay,
  IconPlayerStop,
  IconRefresh,
  IconWand,
} from '@tabler/icons-react'
import { useNavigate } from '@tanstack/react-router'
import { LayoutGroup, motion, useReducedMotion } from 'framer-motion'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { v4 as uuidv4 } from 'uuid'
import { getBuildTargetProfile, type CodingBuildRun, type ToolchainCapabilitySnapshot } from '@shared/types'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import {
  appendBuildLogChunk,
  artifactPathMatches,
  buildErrorFixPrompt,
  buildPreviewCommand,
  createEmptyBuildLogState,
  type IncrementalBuildLogState,
  isPortInUseError,
  pickPreviewPort,
  startCodingBuildRun,
  stopCodingBuildRun,
  waitForLocalPreviewReady,
} from '@/mobile/coding-builds'
import { triggerHaptic } from '@/mobile/haptics'
import { localPreviewUrl } from '@/mobile/message-project-previews'
import platform from '@/platform'
import type { NativeApkInspection } from '@/platform/native/yachiyo_artifact'
import { codingProjectStorage } from '@/storage/CodingProjectStorage'
import {
  invalidateCodingArtifacts,
  invalidateCodingBuildRuns,
  useCodingArtifacts,
  useCodingBuildRuns,
  useCodingProject,
} from '@/stores/codingProjectStore'
import { LAYOUT_GROUPS, LAYOUT_IDS, resolveMobileTransition, SPRING_SNAPPY } from '../mobile-motion'
import { useAppleRubberBand } from '../useAppleRubberBand'
import {
  copyTextToClipboard,
  EMPTY_ARTIFACTS,
  EMPTY_BUILDS,
  formatBytes,
  formatCodingError,
  formatDurationMs,
  formatRelativeTime,
  MAX_LOG_RENDER_LINES,
  PREVIEW_READY_TIMEOUT_MS,
  type RunSubTabId,
} from './coding-utils'

export function CodingRunView({
  projectId,
  isActive,
  capability,
  onAskAiToFix,
  onGuardedNavigate,
  quickActionTrigger,
}: {
  projectId: string
  isActive: boolean
  capability: ToolchainCapabilitySnapshot | null
  onAskAiToFix: (prompt: string) => void
  onGuardedNavigate?: (action: () => void) => void
  quickActionTrigger: { id: string; kind: 'build' | 'preview' } | null
}) {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const reducedMotion = useReducedMotion()
  const pillTransition = useMemo(() => resolveMobileTransition(SPRING_SNAPPY, reducedMotion), [reducedMotion])
  const { data: project } = useCodingProject(projectId)
  const { data: builds = EMPTY_BUILDS, refetch } = useCodingBuildRuns(projectId, { active: isActive })
  const { data: artifacts = EMPTY_ARTIFACTS, refetch: refetchArtifacts } = useCodingArtifacts(projectId)

  const profile = project ? getBuildTargetProfile(project.targetId) : null
  const isWebProject = profile?.category === 'web'
  const [subTab, setSubTab] = useState<RunSubTabId>('preview')
  const [selectedRunId, setSelectedRunId] = useState('')
  const [logState, setLogState] = useState<IncrementalBuildLogState>(() => createEmptyBuildLogState())
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [copiedLog, setCopiedLog] = useState(false)
  const [previewReloadKey, setPreviewReloadKey] = useState(0)
  const [previewStartingPort, setPreviewStartingPort] = useState<number | null>(null)
  const [previewStartingRun, setPreviewStartingRun] = useState<CodingBuildRun | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [inspection, setInspection] = useState<(NativeApkInspection & { workspacePath: string }) | null>(null)
  const [busy, setBusy] = useState('')
  const [previewBusy, setPreviewBusy] = useState(false)
  const [stoppingPreview, setStoppingPreview] = useState(false)
  const mountedRef = useRef(true)
  // Isolated sequence counters prevent Build/Test runs from superseding or wedging an active Preview startup.
  const previewSeqRef = useRef(0)
  const buildSeqRef = useRef(0)
  const previewAbortRef = useRef<AbortController | null>(null)
  const previewStartingRunRef = useRef<CodingBuildRun | null>(null)
  previewStartingRunRef.current = previewStartingRun
  const lastTriggerRef = useRef('')

  const logContainerRef = useRef<HTMLDivElement>(null)
  const logContentRef = useRef<HTMLDivElement>(null)
  const artifactsScrollRef = useRef<HTMLDivElement>(null)
  const artifactsPaneRef = useRef<HTMLDivElement>(null)

  useAppleRubberBand(logContainerRef, logContentRef, { alwaysBounce: true })
  useAppleRubberBand(artifactsScrollRef, artifactsPaneRef, { alwaysBounce: true })

  const openDeveloperEnvironment = useCallback(() => {
    const go = () => void navigate({ to: '/settings/developer-environment' })
    if (onGuardedNavigate) {
      onGuardedNavigate(go)
    } else {
      go()
    }
  }, [navigate, onGuardedNavigate])

  const setStaticLog = useCallback((text: string) => {
    const nextState = text ? appendBuildLogChunk(createEmptyBuildLogState(), text) : createEmptyBuildLogState()
    logCursorRef.current = { runId: '', stdoutOffset: 0, stderrOffset: 0, state: nextState }
    setLogState(nextState)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      previewSeqRef.current += 1
      buildSeqRef.current += 1
      previewAbortRef.current?.abort()
      previewAbortRef.current = null
    }
  }, [])

  const logAutoScrollRef = useRef(true)
  const logCursorRef = useRef<{
    runId: string
    stdoutOffset: number
    stderrOffset: number
    state: IncrementalBuildLogState
  }>({
    runId: '',
    stdoutOffset: 0,
    stderrOffset: 0,
    state: createEmptyBuildLogState(),
  })
  const logReqSeqRef = useRef(0)

  // Non-web targets hide Preview and default straight to Logs.
  const effectiveSubTab: RunSubTabId = !isWebProject && subTab === 'preview' ? 'logs' : subTab

  const sortedBuilds = useMemo(() => [...builds].sort((a, b) => b.startedAt - a.startedAt), [builds])
  const selectedRun = useMemo(
    () => sortedBuilds.find((item) => item.id === selectedRunId) || sortedBuilds[0] || null,
    [selectedRunId, sortedBuilds]
  )
  const activePreviewRun = useMemo(
    () =>
      sortedBuilds.find(
        (run) => run.kind === 'preview' && run.preview && (run.state === 'queued' || run.state === 'running')
      ) || null,
    [sortedBuilds]
  )
  const safePreviewUrl = useMemo(
    () => (activePreviewRun?.preview?.url ? localPreviewUrl(activePreviewRun.preview.url)?.href || '' : ''),
    [activePreviewRun]
  )

  const log = logState.rawText
  const filteredLogLines = useMemo(
    () => (errorsOnly ? logState.lines.filter((line) => line.severity !== 'plain') : logState.lines),
    [errorsOnly, logState.lines]
  )
  const isLogTruncated = filteredLogLines.length > MAX_LOG_RENDER_LINES || (!errorsOnly && logState.truncated)
  const truncatedTotalLines = errorsOnly ? filteredLogLines.length : Math.max(filteredLogLines.length, logState.totalLines)
  const visibleLogLines = useMemo(
    () =>
      filteredLogLines.length > MAX_LOG_RENDER_LINES
        ? filteredLogLines.slice(-MAX_LOG_RENDER_LINES)
        : filteredLogLines,
    [filteredLogLines]
  )

  const runSelectData = useMemo(
    () =>
      sortedBuilds.map((run) => ({
        value: run.id,
        label: `${String(t(run.kind))} · ${String(t(run.state))} · ${formatRelativeTime(run.startedAt, t)} (${formatDurationMs(run.startedAt, run.completedAt)})`,
      })),
    [sortedBuilds, t]
  )

  useEffect(() => {
    if (!inspection || !platform.workspacePackageStatus) return
    return platform.onWindowFocused(() => {
      void (async () => {
        const status = await platform.workspacePackageStatus?.(inspection.packageName)
        if (!status?.installed || status.versionCode !== inspection.versionCode) return
        const artifact = artifacts.find((candidate) => candidate.sha256 === inspection.sha256)
        if (artifact) {
          await codingProjectStorage.put('artifacts', { ...artifact, state: 'verified' })
          invalidateCodingArtifacts(projectId)
        }
        await refetchArtifacts()
      })()
    })
  }, [artifacts, inspection, projectId, refetchArtifacts])

  // Incremental offset-based log polling + bounded ring-buffer parsing (O(new lines) per poll).
  const readLog = useCallback(async (run: CodingBuildRun, reset = false) => {
    setSelectedRunId(run.id)
    if (!run.nativeJobId) {
      const empty = createEmptyBuildLogState()
      logCursorRef.current = { runId: run.id, stdoutOffset: 0, stderrOffset: 0, state: empty }
      setLogState(empty)
      return
    }
    const reqId = ++logReqSeqRef.current
    const sameRun = !reset && logCursorRef.current.runId === run.id
    const stdoutOffset = sameRun ? logCursorRef.current.stdoutOffset : 0
    const stderrOffset = sameRun ? logCursorRef.current.stderrOffset : 0
    const out = await platform.sandboxReadJobOutput?.({
      jobId: run.nativeJobId,
      stdoutOffset,
      stderrOffset,
    })
    if (reqId !== logReqSeqRef.current || !out) return
    const chunk = `${out.stdout || ''}${out.stderr || ''}`
    const baseState = sameRun ? logCursorRef.current.state : createEmptyBuildLogState()
    const nextState = chunk ? appendBuildLogChunk(baseState, chunk) : baseState
    const nextStdoutOffset =
      typeof out.stdoutOffset === 'number' ? out.stdoutOffset : stdoutOffset + (out.stdout?.length ?? 0)
    const nextStderrOffset =
      typeof out.stderrOffset === 'number' ? out.stderrOffset : stderrOffset + (out.stderr?.length ?? 0)
    const prevState = logCursorRef.current.state
    logCursorRef.current = {
      runId: run.id,
      stdoutOffset: nextStdoutOffset,
      stderrOffset: nextStderrOffset,
      state: nextState,
    }
    if (!sameRun || nextState !== prevState) {
      setLogState(nextState)
    }
  }, [])

  const selectedRunRef = useRef<CodingBuildRun | null>(null)
  selectedRunRef.current = selectedRun
  const selectedRunIdValue = selectedRun?.id
  const selectedRunJobId = selectedRun?.nativeJobId
  const selectedRunState = selectedRun?.state
  const selectedRunCompletedAt = selectedRun?.completedAt

  useEffect(() => {
    if (!isActive || !selectedRunIdValue || !selectedRunJobId) return
    const activeRun = selectedRunRef.current
    if (!activeRun || activeRun.id !== selectedRunIdValue) return
    void readLog(activeRun, logCursorRef.current.runId !== selectedRunIdValue)
    if (selectedRunCompletedAt !== undefined || (selectedRunState !== 'queued' && selectedRunState !== 'running')) {
      return
    }
    const timer = window.setInterval(() => {
      const current = selectedRunRef.current
      if (current) void readLog(current, false)
    }, 1_500)
    return () => window.clearInterval(timer)
  }, [isActive, selectedRunIdValue, selectedRunJobId, selectedRunState, selectedRunCompletedAt, readLog])

  const visibleLogCount = visibleLogLines.length
  useEffect(() => {
    if (effectiveSubTab !== 'logs' || (visibleLogCount === 0 && !log)) return
    const el = logContainerRef.current
    if (!el || !logAutoScrollRef.current) return
    el.scrollTop = el.scrollHeight
  }, [log, visibleLogCount, effectiveSubTab])

  const cancelPreviewStartup = useCallback(() => {
    if (stoppingPreview) return
    previewSeqRef.current += 1
    previewAbortRef.current?.abort()
    previewAbortRef.current = null
    const targetRun = previewStartingRunRef.current || activePreviewRun
    setPreviewStartingPort(null)
    setPreviewStartingRun(null)
    setPreviewBusy(false)
    if (targetRun) {
      setStoppingPreview(true)
      void stopCodingBuildRun(targetRun)
        .catch(() => undefined)
        .then(() => refetch())
        .finally(() => {
          if (mountedRef.current) setStoppingPreview(false)
        })
    }
  }, [activePreviewRun, refetch, stoppingPreview])

  const start = useCallback(
    async (kind: 'install' | 'build' | 'test' | 'preview') => {
      if (!project || !profile) return
      if (kind === 'preview') {
        if (profile.category !== 'web') return
        const previewSeq = ++previewSeqRef.current
        previewAbortRef.current?.abort()
        previewAbortRef.current = null
        setPreviewBusy(true)
        setPreviewError('')
        setSubTab('preview')
        try {
          let previewPort = await pickPreviewPort(project.id)
          if (previewSeq !== previewSeqRef.current || !mountedRef.current) return

          for (let attempt = 0; attempt < 2; attempt += 1) {
            const previewCommand = buildPreviewCommand(profile.id, previewPort)
            const run = await startCodingBuildRun(project, kind, previewCommand, 600_000)
            if (previewSeq !== previewSeqRef.current || !mountedRef.current) {
              await stopCodingBuildRun(run).catch(() => undefined)
              return
            }
            const empty = createEmptyBuildLogState()
            logCursorRef.current = { runId: run.id, stdoutOffset: 0, stderrOffset: 0, state: empty }
            setLogState(empty)
            setSelectedRunId(run.id)

            const controller = new AbortController()
            previewAbortRef.current = controller
            setPreviewStartingRun(run)
            setPreviewStartingPort(previewPort)

            const probe = await waitForLocalPreviewReady({
              port: previewPort,
              path: '/',
              timeoutMs: PREVIEW_READY_TIMEOUT_MS,
              nativeJobId: run.nativeJobId,
              signal: controller.signal,
            })

            const superseded = previewSeq !== previewSeqRef.current || !mountedRef.current || controller.signal.aborted
            if (previewAbortRef.current === controller) {
              previewAbortRef.current = null
            }
            if (superseded) {
              await stopCodingBuildRun(run).catch(() => undefined)
              if (mountedRef.current) {
                if (previewStartingRunRef.current?.id === run.id) {
                  setPreviewStartingPort(null)
                  setPreviewStartingRun(null)
                }
                if (previewSeq === previewSeqRef.current) {
                  await refetch()
                }
              }
              return
            }

            if (!probe.ready) {
              // Always stop timed-out / broken preview jobs so no orphan server process leaks.
              await stopCodingBuildRun(run).catch(() => undefined)
              let rawOutput = ''
              if (probe.error === 'preview_process_exited' && run.nativeJobId) {
                const out = await platform.sandboxReadJobOutput
                  ?.({ jobId: run.nativeJobId, stdoutOffset: 0, stderrOffset: 0 })
                  .catch(() => null)
                rawOutput = `${out?.stdout || ''}${out?.stderr || ''}`
              }
              // Auto-retry once on a fresh port if the dev server exited due to a port collision (EADDRINUSE).
              if (attempt === 0 && probe.error === 'preview_process_exited' && isPortInUseError(rawOutput)) {
                const picked = await pickPreviewPort(project.id)
                if (previewSeq !== previewSeqRef.current || !mountedRef.current) return
                previewPort = picked === previewPort ? (previewPort < 65_000 ? previewPort + 1 : 4173) : picked
                continue
              }
              setPreviewStartingPort(null)
              setPreviewStartingRun(null)
              setPreviewError(formatCodingError(probe.error || 'preview_timeout', t))
              await readLog(run, true)
              await refetch()
              return
            }

            setPreviewStartingPort(null)
            setPreviewStartingRun(null)
            if (platform.registerWorkspacePreview) {
              const preview = await platform.registerWorkspacePreview({ port: previewPort, path: '/' })
              if (previewSeq !== previewSeqRef.current || !mountedRef.current) return
              if (preview.success && preview.id && preview.url) {
                const current = await codingProjectStorage.get<CodingBuildRun>('builds', run.id)
                await codingProjectStorage.put('builds', {
                  ...(current || run),
                  preview: { id: preview.id, url: preview.url },
                })
                invalidateCodingBuildRuns(project.id)
              }
            }
            break
          }
          if (mountedRef.current) await refetch()
        } catch (reason) {
          if (mountedRef.current && previewSeq === previewSeqRef.current) {
            const message = formatCodingError(reason, t)
            setPreviewStartingPort(null)
            setPreviewStartingRun(null)
            setStaticLog(message)
            setPreviewError(message)
          }
        } finally {
          if (mountedRef.current && previewSeq === previewSeqRef.current) setPreviewBusy(false)
        }
        return
      }

      const runSeq = ++buildSeqRef.current
      setBusy(kind)
      setSubTab('logs')
      try {
        const command =
          kind === 'install'
            ? profile.installCommand || ''
            : kind === 'test'
              ? profile.testCommand || ''
              : profile.buildCommand
        if (!command) return
        const run = await startCodingBuildRun(project, kind, command, kind === 'build' ? 900_000 : 600_000)
        if (runSeq !== buildSeqRef.current || !mountedRef.current) return
        const empty = createEmptyBuildLogState()
        logCursorRef.current = { runId: run.id, stdoutOffset: 0, stderrOffset: 0, state: empty }
        setLogState(empty)
        setSelectedRunId(run.id)
        if (mountedRef.current) await refetch()
      } catch (reason) {
        if (mountedRef.current && runSeq === buildSeqRef.current) {
          setStaticLog(formatCodingError(reason, t))
        }
      } finally {
        if (mountedRef.current && runSeq === buildSeqRef.current) setBusy('')
      }
    },
    [profile, project, readLog, refetch, setStaticLog, t]
  )

  useEffect(() => {
    if (!quickActionTrigger || !project || !profile || quickActionTrigger.id === lastTriggerRef.current) return
    lastTriggerRef.current = quickActionTrigger.id
    void start(quickActionTrigger.kind)
  }, [profile, project, quickActionTrigger, start])

  const scanApk = async () => {
    if (!project || !platform.inspectWorkspaceApk) return
    await platform.sandboxInit?.({ workingDirectory: project.workspaceKey })
    const found = await platform.sandboxFind?.({
      dirPath: '.',
      pattern: '*.apk',
      workingDirectory: project.workspaceKey,
    })
    const path = (found?.content || '')
      .split('\n')
      .map((candidate) => candidate.trim())
      .filter((candidate) => artifactPathMatches(candidate, project.buildConfig.artifactPatterns))
      .at(-1)
    if (!path) {
      setStaticLog(String(t('未找到 APK。请先完成 Debug 构建。')))
      setSubTab('logs')
      return
    }
    const inspected = await platform.inspectWorkspaceApk({ workspaceKey: project.workspaceKey, path })
    setInspection({ ...inspected, workspacePath: path })
    await codingProjectStorage.put('artifacts', {
      schemaVersion: 1,
      id: uuidv4(),
      projectId,
      buildRunId: sortedBuilds[0]?.id || 'manual',
      type: 'apk',
      path,
      size: inspected.size,
      sha256: inspected.sha256,
      state: 'inspected',
      packageName: inspected.packageName,
      versionName: inspected.versionName,
      signerSha256: inspected.signerSha256,
      permissions: inspected.permissions,
      createdAt: Date.now(),
    })
    invalidateCodingArtifacts(projectId)
    await refetchArtifacts()
  }

  const installApk = async () => {
    if (!project || !inspection || inspection.hostPackageBlocked || !inspection.signatureMatchesInstalled) return
    const permission = await platform.workspaceInstallPermission?.()
    if (permission && !permission.allowed) {
      await platform.openWorkspaceInstallPermission?.()
      return
    }
    await platform.installWorkspaceApk?.({
      workspaceKey: project.workspaceKey,
      path: inspection.workspacePath,
      expectedSha256: inspection.sha256,
    })
  }

  const stop = async (run: CodingBuildRun) => {
    await stopCodingBuildRun(run)
    await refetch()
  }

  const openExternalPreview = async () => {
    if (activePreviewRun?.preview?.id && platform.openWorkspacePreview) {
      const opened = await platform.openWorkspacePreview(activePreviewRun.preview.id).catch(() => null)
      if (opened?.success) return
    }
    if (safePreviewUrl) {
      await platform.openLink(safePreviewUrl).catch(() => undefined)
    }
  }

  const handleCopyLog = async () => {
    if (!log) return
    const ok = await copyTextToClipboard(log)
    if (ok) {
      setCopiedLog(true)
      window.setTimeout(() => setCopiedLog(false), 1600)
    }
  }

  const handleSendErrorToAi = () => {
    if (!project || !profile) return
    const prompt = buildErrorFixPrompt({
      projectName: project.name,
      targetLabel: profile.label,
      runKind: selectedRun?.kind || 'build',
      command: selectedRun?.command || profile.buildCommand,
      exitCode: selectedRun?.exitCode,
      log,
    })
    onAskAiToFix(prompt)
  }

  const showAiFixCta = Boolean(
    selectedRun?.state === 'failed' || (log.trim().length > 0 && logState.errorCount > 0)
  )

  const subTabs: ReadonlyArray<{ id: RunSubTabId; label: string; badge?: number | 'dot' }> = useMemo(() => {
    const list: Array<{ id: RunSubTabId; label: string; badge?: number | 'dot' }> = []
    if (isWebProject) {
      list.push({ id: 'preview', label: String(t('预览')), badge: safePreviewUrl ? 'dot' : undefined })
    }
    list.push({
      id: 'logs',
      label: String(t('日志')),
      badge: logState.errorCount > 0 ? logState.errorCount : undefined,
    })
    list.push({
      id: 'artifacts',
      label: String(t('产物')),
      badge: artifacts.length > 0 ? artifacts.length : undefined,
    })
    return list
  }, [artifacts.length, isWebProject, logState.errorCount, safePreviewUrl, t])

  return (
    <div className="coding-run-pane">
      {/* Top 36px Liquid Glass sub-switcher with layoutId="coding-run-mode-pill" */}
      <div className="coding-run-top-bar">
        <LayoutGroup id={LAYOUT_GROUPS.codingRunModes}>
          <div
            className="coding-sub-segmented"
            data-glass="chrome"
            data-columns={subTabs.length}
            role="tablist"
            aria-label={String(t('构建与预览'))}
          >
            {subTabs.map((item) => {
              const active = effectiveSubTab === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="coding-sub-segmented-btn"
                  data-active={active ? 'true' : 'false'}
                  onClick={() => {
                    if (effectiveSubTab === item.id) return
                    triggerHaptic('selection')
                    setSubTab(item.id)
                  }}
                >
                  {active && (
                    <motion.span
                      layoutId={LAYOUT_IDS.codingRunModePill}
                      transition={pillTransition}
                      className="coding-sub-segmented-pill"
                      aria-hidden="true"
                    />
                  )}
                  <span className="coding-sub-segmented-label">
                    <span>{item.label}</span>
                    {item.badge === 'dot' ? (
                      <i className="coding-tab-dot" data-tone="ready" aria-hidden="true" />
                    ) : typeof item.badge === 'number' ? (
                      <span className="coding-tab-count coding-tabular">{item.badge}</span>
                    ) : null}
                  </span>
                </button>
              )
            })}
          </div>
        </LayoutGroup>
      </div>

      {capability && !capability.sandboxReady && (
        <div className="coding-sandbox-notice coding-sandbox-notice-compact" role="status">
          <button type="button" className="coding-sandbox-notice-link" onClick={openDeveloperEnvironment}>
            <span className="coding-status-dot" data-tone="offline" aria-hidden="true" />
            <span className="coding-sandbox-notice-text">{t('沙箱未安装')}</span>
            <span className="coding-sandbox-notice-cta">
              {t('配置开发环境')}
              <IconChevronRight size={14} aria-hidden="true" />
            </span>
          </button>
        </div>
      )}

      {capability?.sandboxReady && profile?.category === 'android' && !capability.androidToolchainReady && (
        <div className="coding-sandbox-notice coding-sandbox-notice-compact" role="status">
          <button type="button" className="coding-sandbox-notice-link" onClick={openDeveloperEnvironment}>
            <span className="coding-status-dot" data-tone="offline" aria-hidden="true" />
            <span className="coding-sandbox-notice-text">Android SDK {t('未安装')}</span>
            <span className="coding-sandbox-notice-cta">
              {t('配置开发环境')}
              <IconChevronRight size={14} aria-hidden="true" />
            </span>
          </button>
        </div>
      )}

      {/* Keep Preview mounted across logs/artifacts sub-tab switches so local iframe does not reload */}
      {isWebProject && (
        <div className="coding-preview-panel" hidden={effectiveSubTab !== 'preview'}>
          <div className="coding-preview-toolbar">
            <div className="coding-preview-address">
              <span
                className="coding-status-dot"
                data-tone={previewStartingPort ? 'building' : safePreviewUrl ? 'ready' : 'offline'}
                aria-hidden="true"
              />
              <span className="coding-preview-url" dir="ltr">
                {safePreviewUrl ? safePreviewUrl.replace(/^http:\/\//, '') : t('实时预览')}
              </span>
            </div>
            <div className="coding-preview-controls">
              {!safePreviewUrl && !previewStartingPort ? (
                <button
                  type="button"
                  className="coding-preview-start-btn"
                  disabled={previewBusy || stoppingPreview}
                  onClick={() => void start('preview')}
                >
                  {previewBusy ? <Loader size={13} color="white" /> : <IconPlayerPlay size={14} aria-hidden="true" />}
                  <span>{t('预览')}</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="coding-icon-action-btn"
                    aria-label={String(t('重新加载预览'))}
                    disabled={!safePreviewUrl || stoppingPreview}
                    onClick={() => setPreviewReloadKey((value) => value + 1)}
                  >
                    <IconRefresh size={16} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="coding-icon-action-btn"
                    aria-label={String(t('外部打开'))}
                    disabled={!safePreviewUrl || stoppingPreview}
                    onClick={() => void openExternalPreview()}
                  >
                    <IconExternalLink size={16} aria-hidden="true" />
                  </button>
                  {(activePreviewRun || previewStartingRun) && (
                    <button
                      type="button"
                      className="coding-icon-action-btn coding-icon-action-danger"
                      aria-label={String(t('停止预览'))}
                      disabled={stoppingPreview}
                      onClick={cancelPreviewStartup}
                    >
                      {stoppingPreview ? <Loader size={14} color="red" /> : <IconPlayerStop size={16} aria-hidden="true" />}
                    </button>
                  )}
                </>
              )}
            </div>
          </div>

          {previewStartingPort ? (
            <div className="coding-preview-empty">
              <Loader size="sm" />
              <Text size="xs" c="dimmed" className="coding-tabular">
                {t('正在启动预览服务（端口 {{port}}）…', { port: previewStartingPort })}
              </Text>
              <Button
                size="compact-sm"
                color="red"
                variant="light"
                leftSection={<IconPlayerStop size={14} />}
                loading={stoppingPreview}
                disabled={stoppingPreview}
                onClick={cancelPreviewStartup}
              >
                {t('停止预览')}
              </Button>
            </div>
          ) : previewError ? (
            <div className="coding-preview-empty">
              <Alert color="red" role="alert" className="coding-inline-alert">
                {previewError}
              </Alert>
              <Group gap="xs">
                <Button size="compact-sm" variant="light" onClick={() => setSubTab('logs')}>
                  {t('查看日志')}
                </Button>
                <Button size="compact-sm" onClick={() => void start('preview')}>
                  {t('重试')}
                </Button>
              </Group>
            </div>
          ) : safePreviewUrl ? (
            <div className="coding-preview-stage">
              <iframe
                key={`${safePreviewUrl}:${previewReloadKey}`}
                src={safePreviewUrl}
                title={String(t('实时预览'))}
                sandbox="allow-scripts allow-same-origin allow-forms allow-modals"
                className="coding-preview-iframe"
              />
            </div>
          ) : (
            <div className="coding-preview-empty">
              <IconBrowser size={26} aria-hidden="true" />
              <Text size="sm" c="dimmed" ta="center">
                {t('暂无运行记录，点击上方“构建”或“预览”开始。')}
              </Text>
              <Button
                size="compact-md"
                leftSection={<IconPlayerPlay size={15} />}
                loading={previewBusy}
                disabled={stoppingPreview}
                onClick={() => void start('preview')}
              >
                {t('预览')}
              </Button>
            </div>
          )}
        </div>
      )}

      {effectiveSubTab === 'logs' && (
        <div className="coding-log-shell">
          {/* Consolidated 2-row compact log header: Row 1 run actions, Row 2 AdaptiveSelect + log controls */}
          <div className="coding-log-header-stack">
            <div className="coding-run-actions-strip" data-yachiyo-tab-swipe="block">
              <Button
                size="compact-sm"
                leftSection={<IconPlayerPlay size={14} />}
                loading={busy === 'build'}
                disabled={!profile || profile.verification !== 'local-build-and-verify'}
                onClick={() => void start('build')}
              >
                {t('构建')}
              </Button>
              {profile?.testCommand && (
                <Button size="compact-sm" variant="light" loading={busy === 'test'} onClick={() => void start('test')}>
                  {t('测试')}
                </Button>
              )}
              {isWebProject && (
                <Button
                  size="compact-sm"
                  variant="light"
                  leftSection={<IconBrowser size={14} />}
                  loading={previewBusy}
                  disabled={stoppingPreview}
                  onClick={() => void start('preview')}
                >
                  {t('预览')}
                </Button>
              )}
              {profile?.installCommand && (
                <Button
                  size="compact-sm"
                  variant="light"
                  loading={busy === 'install'}
                  onClick={() => void start('install')}
                >
                  {t('安装依赖')}
                </Button>
              )}
              {selectedRun && (selectedRun.state === 'queued' || selectedRun.state === 'running') && (
                <Button
                  size="compact-sm"
                  color="red"
                  variant="light"
                  leftSection={<IconPlayerStop size={14} />}
                  onClick={() => void stop(selectedRun)}
                >
                  {t('停止')}
                </Button>
              )}
            </div>

            <div className="coding-log-toolbar">
              {runSelectData.length > 0 ? (
                <div className="coding-run-select-wrap">
                  <AdaptiveSelect
                    className="coding-run-select"
                    aria-label={String(t('运行记录'))}
                    allowDeselect={false}
                    data={runSelectData}
                    value={selectedRun?.id || null}
                    onChange={(value) => {
                      if (!value) return
                      const nextRun = sortedBuilds.find((item) => item.id === value)
                      if (nextRun) void readLog(nextRun, true)
                    }}
                  />
                </div>
              ) : (
                <span className="coding-log-toolbar-title">{t('构建日志')}</span>
              )}

              <div className="coding-log-toolbar-controls">
                <button
                  type="button"
                  className="coding-log-toggle-pill"
                  data-active={errorsOnly ? 'true' : 'false'}
                  onClick={() => setErrorsOnly((prev) => !prev)}
                >
                  {t('仅看错误')}
                  {logState.errorCount > 0 ? ` (${logState.errorCount})` : ''}
                </button>
                <button
                  type="button"
                  className="coding-icon-action-btn"
                  aria-label={String(t(copiedLog ? '已复制' : '复制日志'))}
                  disabled={!log}
                  onClick={() => void handleCopyLog()}
                >
                  {copiedLog ? <IconCheck size={15} aria-hidden="true" /> : <IconCopy size={15} aria-hidden="true" />}
                </button>
                {selectedRun?.nativeJobId && (
                  <button
                    type="button"
                    className="coding-icon-action-btn"
                    aria-label={String(t('刷新日志'))}
                    onClick={() => void readLog(selectedRun, true)}
                  >
                    <IconRefresh size={15} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          </div>

          {profile?.verification === 'remote-build-required' && (
            <Alert className="coding-inline-alert">
              {t('此目标需要远程构建。首版尚未配置 RemoteBuildProvider，只能准备源码。')}
            </Alert>
          )}
          {profile?.verification === 'local-source-only' && (
            <Alert className="coding-inline-alert">
              {t('此目标在手机端仅支持源码编辑，不会标记为本机构建或验证成功。')}
            </Alert>
          )}

          <div className="coding-log-surface">
            <div
              className="coding-log"
              role="log"
              ref={logContainerRef}
              onScroll={(event) => {
                const el = event.currentTarget
                logAutoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
              }}
            >
              <div ref={logContentRef}>
                {isLogTruncated && (
                  <div className="coding-log-truncated-banner" role="status">
                    {t('仅显示最近 {{limit}} 行（共 {{total}} 行），复制或发送给 AI 仍使用完整日志。', {
                      limit: MAX_LOG_RENDER_LINES,
                      total: truncatedTotalLines,
                    })}
                  </div>
                )}
                {!log ? (
                  <div className="coding-log-empty">{t('暂无运行记录，点击上方“构建”或“预览”开始。')}</div>
                ) : visibleLogLines.length === 0 ? (
                  <div className="coding-log-empty">{t('当前过滤条件下没有匹配的错误或警告行。')}</div>
                ) : (
                  visibleLogLines.map((line) => (
                    <div className="coding-log-line" key={`log-${line.number}`} data-severity={line.severity}>
                      <span className="coding-log-ln coding-tabular" aria-hidden="true">
                        {line.number}
                      </span>
                      <span className="coding-log-text">{line.text || ' '}</span>
                    </div>
                  ))
                )}
              </div>
            </div>

            {showAiFixCta && (
              <button type="button" className="coding-ai-fix-fab" onClick={handleSendErrorToAi}>
                <IconWand size={16} aria-hidden="true" />
                <span>{t('把报错发给 AI 修复')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {effectiveSubTab === 'artifacts' && (
        <div ref={artifactsScrollRef} className="coding-pane-scroll">
          <div ref={artifactsPaneRef} className="coding-artifacts-pane">
            <div className="coding-section-head">
              <span className="coding-section-title">{t('产物')}</span>
              {profile?.delivery === 'install-apk' && (
                <Button size="compact-sm" variant="light" onClick={() => void scanApk()}>
                  {t('检查 APK')}
                </Button>
              )}
            </div>

            {artifacts.length === 0 ? (
              <div className="coding-empty-state" data-glass="card">
                <IconArchive size={18} aria-hidden="true" />
                <span>{t('构建完成后，可检查、分享或安装的产物会显示在这里。')}</span>
              </div>
            ) : (
              <div className="coding-artifact-group" data-glass="card">
                {artifacts.map((artifact) => (
                  <div key={artifact.id} className="coding-artifact-row">
                    <IconArchive size={17} aria-hidden="true" />
                    <span className="coding-artifact-path">{artifact.path}</span>
                    <Badge size="xs" variant="light" className="coding-tabular">
                      {formatBytes(artifact.size)} · {t(artifact.state)}
                    </Badge>
                  </div>
                ))}
              </div>
            )}

            {inspection && (
              <div className="coding-change-group coding-apk-inspection" data-glass="card">
                <Text fw={700} style={{ overflowWrap: 'anywhere' }}>
                  {inspection.packageName} · {inspection.versionName || inspection.versionCode}
                </Text>
                <Text size="xs" className="coding-tabular" style={{ overflowWrap: 'anywhere' }}>
                  SHA-256: {inspection.sha256}
                </Text>
                <Text size="xs" style={{ overflowWrap: 'anywhere' }}>
                  {t('签名')}: {inspection.signerSha256}
                </Text>
                <Text size="xs" style={{ overflowWrap: 'anywhere' }}>
                  {t('权限')} ({inspection.permissions.length}): {inspection.permissions.join(', ') || t('无')}
                </Text>
                {inspection.hostPackageBlocked && (
                  <Alert color="red" mt="xs">
                    {t('禁止安装与 Yachiyo Claw 相同包名的 APK。')}
                  </Alert>
                )}
                {!inspection.signatureMatchesInstalled && (
                  <Alert color="red" mt="xs">
                    {t('签名与已安装应用不匹配，不能覆盖安装。')}
                  </Alert>
                )}
                <Group mt="sm">
                  <Button
                    disabled={inspection.hostPackageBlocked || !inspection.signatureMatchesInstalled}
                    onClick={() => void installApk()}
                  >
                    {t('确认并打开系统安装器')}
                  </Button>
                  {inspection.installed && (
                    <Button variant="light" onClick={() => void platform.launchWorkspacePackage?.(inspection.packageName)}>
                      {t('启动应用')}
                    </Button>
                  )}
                </Group>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
