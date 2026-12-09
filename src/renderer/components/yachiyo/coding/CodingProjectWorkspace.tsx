import { Alert, Button, Center, Loader, Menu, Stack, Text } from '@mantine/core'
import {
  IconArrowLeft,
  IconChevronRight,
  IconDots,
  IconFolderOpen,
  IconPlayerPlay,
  IconRobot,
  IconSettings,
  IconTrash,
} from '@tabler/icons-react'
import { useNavigate, useParams } from '@tanstack/react-router'
import { LayoutGroup, motion, useReducedMotion } from 'framer-motion'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { v4 as uuidv4 } from 'uuid'
import { getBuildTargetProfile, type ToolchainCapabilitySnapshot } from '@shared/types'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { buildErrorFixPrompt } from '@/mobile/coding-builds'
import { deleteCodingProject, inspectCodingToolchain, syncCodingExternalWorkspace } from '@/mobile/coding-projects'
import { triggerHaptic } from '@/mobile/haptics'
import platform from '@/platform'
import { codingProjectStorage } from '@/storage/CodingProjectStorage'
import { useCodingBuildRuns, useCodingChangeSets, useCodingProject } from '@/stores/codingProjectStore'
import { type AndroidCodingHeaderStatusTone, useAndroidCodingHeaderSlot } from '../AndroidCodingHeaderContext'
import { useAndroidDirtyGuard } from '../android-dirty-guard'
import { CodingProjectSummary } from '../CodingProjectSummary'
import { LAYOUT_GROUPS, LAYOUT_IDS, resolveMobileTransition, SPRING_SNAPPY } from '../mobile-motion'
import { consumeSharedOrigin } from '../sharedTransitionOrigin'
import { CodingChangesView } from './CodingChangesView'
import { CodingCodeView } from './CodingCodeView'
import { CodingConversationView } from './CodingConversationView'
import { CodingRunView } from './CodingRunView'
import {
  CodingErrorBoundary,
  compactTargetSubtitle,
  type DirtyPromptState,
  EMPTY_BUILDS,
  EMPTY_CHANGES,
  formatCodingError,
  openProjectInAgent,
  type QueuedAiPrompt,
  type WorkspaceTabId,
} from './coding-utils'

function CodingProjectWorkspaceInner() {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const reducedMotion = useReducedMotion()
  const tabTransition = useMemo(() => resolveMobileTransition(SPRING_SNAPPY, reducedMotion), [reducedMotion])
  const { projectId } = useParams({ from: '/develop/$projectId' })
  const { data: project, isLoading, refetch } = useCodingProject(projectId)
  const { data: changes = EMPTY_CHANGES } = useCodingChangeSets(projectId)
  const { data: builds = EMPTY_BUILDS } = useCodingBuildRuns(projectId)
  const [tab, setTab] = useState<WorkspaceTabId>('project')
  // Keep-Alive tabs: lazily mount each tab on first visit and retain state via CSS `hidden`.
  const [mountedTabs, setMountedTabs] = useState<ReadonlySet<WorkspaceTabId>>(() => new Set<WorkspaceTabId>(['project']))
  const [wideExplorerHost, setWideExplorerHost] = useState<HTMLDivElement | null>(null)
  const [capability, setCapability] = useState<ToolchainCapabilitySnapshot | null>(null)
  const [hasUnsavedFile, setHasUnsavedFile] = useState(false)
  const [isEditingFile, setIsEditingFile] = useState(false)
  const [workspaceRevision, setWorkspaceRevision] = useState(0)
  const [discardSignal, setDiscardSignal] = useState(0)
  const [dirtyPrompt, setDirtyPrompt] = useState<DirtyPromptState | null>(null)
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const [deletingProject, setDeletingProject] = useState(false)
  const [syncingOut, setSyncingOut] = useState(false)
  const [syncMessage, setSyncMessage] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null)
  const [queuedPrompt, setQueuedPrompt] = useState<QueuedAiPrompt | null>(null)
  const [quickActionTrigger, setQuickActionTrigger] = useState<{ id: string; kind: 'build' | 'preview' } | null>(null)
  const workspaceRef = useRef<HTMLElement>(null)

  const hasUnsavedRef = useRef(false)
  hasUnsavedRef.current = hasUnsavedFile
  const dirtyPromptRef = useRef<DirtyPromptState | null>(null)
  dirtyPromptRef.current = dirtyPrompt

  const selectTab = useCallback((nextTab: WorkspaceTabId) => {
    setMountedTabs((prev) => {
      if (prev.has(nextTab)) return prev
      const next = new Set(prev)
      next.add(nextTab)
      return next
    })
    setTab(nextTab)
  }, [])

  const prevProjectIdRef = useRef(projectId)
  // Reset mounted tabs cleanly when navigating between different projects.
  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return
    prevProjectIdRef.current = projectId
    setTab('project')
    setMountedTabs(new Set<WorkspaceTabId>(['project']))
  }, [projectId])

  // Continuous FLIP entrance from the originating CodingHome project card into the workspace.
  const loadedProjectId = project?.id
  useLayoutEffect(() => {
    if (reducedMotion || !loadedProjectId) return
    const origin = consumeSharedOrigin(`coding-project:${loadedProjectId}`)
    const el = workspaceRef.current
    if (!origin || !el) return
    const targetRect = el.getBoundingClientRect()
    if (targetRect.width <= 0 || targetRect.height <= 0) return

    const dx = origin.left + origin.width / 2 - (targetRect.left + targetRect.width / 2)
    const dy = origin.top + origin.height / 2 - (targetRect.top + targetRect.height / 2)
    const clampedDx = Math.max(-64, Math.min(64, dx))
    const clampedDy = Math.max(-180, Math.min(180, dy))
    const scaleX = Math.max(0.88, Math.min(1, origin.width / targetRect.width))
    const scaleY = Math.max(0.72, Math.min(1, origin.height / targetRect.height))

    el.style.transformOrigin = '50% 50%'
    el.style.borderRadius = origin.borderRadius || '22px'
    el.style.opacity = '0.92'
    el.style.transform = `translate3d(${clampedDx.toFixed(1)}px, ${clampedDy.toFixed(1)}px, 0) scale(${scaleX.toFixed(3)}, ${scaleY.toFixed(3)})`
    void el.offsetWidth

    const appleCurve = 'var(--yachiyo-ease-apple, cubic-bezier(0.22, 1, 0.36, 1))'
    el.style.transition = `transform 340ms ${appleCurve}, opacity 220ms ${appleCurve}, border-radius 340ms ${appleCurve}`
    el.style.transform = 'translate3d(0, 0, 0) scale(1, 1)'
    el.style.opacity = '1'
    el.style.borderRadius = '0px'

    const clearStyles = () => {
      el.style.removeProperty('transform')
      el.style.removeProperty('transform-origin')
      el.style.removeProperty('transition')
      el.style.removeProperty('opacity')
      el.style.removeProperty('border-radius')
    }
    const timer = window.setTimeout(clearStyles, 370)
    return () => {
      window.clearTimeout(timer)
      clearStyles()
    }
  }, [loadedProjectId, reducedMotion])

  useEffect(() => {
    return () => {
      dirtyPromptRef.current?.onCancel()
    }
  }, [])

  useEffect(() => {
    if (project) void platform.sandboxInit?.({ workingDirectory: project.workspaceKey })
  }, [project])

  useEffect(() => {
    void inspectCodingToolchain()
      .then(setCapability)
      .catch(() => undefined)
  }, [])

  // Browser/WebView unload guard for unsaved edits.
  useEffect(() => {
    if (!hasUnsavedFile) return
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [hasUnsavedFile])

  // Global Android dirty guard protecting hardware back button, Shell header back, and bottom tab switches.
  useAndroidDirtyGuard(
    project ? `coding-workspace:${project.id}` : undefined,
    useMemo(
      () => ({
        isDirty: () => hasUnsavedRef.current,
        message: String(t('当前文件有未保存的修改，继续操作将丢失这些修改。')),
        confirmLeave: () =>
          new Promise<boolean>((resolve) => {
            setDirtyPrompt({
              onConfirm: () => {
                hasUnsavedRef.current = false
                setHasUnsavedFile(false)
                setDiscardSignal((n) => n + 1)
                resolve(true)
              },
              onCancel: () => resolve(false),
            })
          }),
      }),
      [t]
    )
  )

  const guardedNavigate = useCallback((action: () => void) => {
    if (hasUnsavedRef.current) {
      setDirtyPrompt({
        onConfirm: () => {
          hasUnsavedRef.current = false
          setHasUnsavedFile(false)
          setDiscardSignal((n) => n + 1)
          action()
        },
        onCancel: () => undefined,
      })
      return
    }
    action()
  }, [])

  const pendingChangesCount = useMemo(() => changes.filter((item) => item.state === 'pending').length, [changes])
  const latestBuild = useMemo(
    () => [...builds].filter((item) => item.kind !== 'preview').sort((a, b) => b.startedAt - a.startedAt)[0] || null,
    [builds]
  )
  const hasActivePreview = useMemo(
    () => builds.some((run) => run.kind === 'preview' && (run.state === 'queued' || run.state === 'running')),
    [builds]
  )
  const isBuildActive = Boolean(latestBuild && (latestBuild.state === 'queued' || latestBuild.state === 'running'))
  const hasFailedBuild = latestBuild?.state === 'failed'

  const handleAskAiToFix = useCallback(
    (prompt: string) => {
      setQueuedPrompt({ id: uuidv4(), text: prompt, autoSend: true })
      selectTab('conversation')
    },
    [selectTab]
  )

  const handleConsumeQueuedPrompt = useCallback(() => {
    setQueuedPrompt(null)
  }, [])

  const handleRequestBuildErrorPrompt = useCallback(async () => {
    if (!project) return String(t('请检查最近一次构建或运行中的潜在报错，并帮我提出修复改动。'))
    const failedRun = [...builds].sort((a, b) => b.startedAt - a.startedAt).find((run) => run.state === 'failed')
    if (failedRun?.nativeJobId) {
      const out = await platform.sandboxReadJobOutput
        ?.({ jobId: failedRun.nativeJobId, stdoutOffset: 0, stderrOffset: 0 })
        .catch(() => null)
      const rawLog = `${out?.stdout || ''}${out?.stderr || ''}`
      if (rawLog.trim()) {
        return buildErrorFixPrompt({
          projectName: project.name,
          targetLabel: getBuildTargetProfile(project.targetId).label,
          runKind: failedRun.kind,
          command: failedRun.command,
          exitCode: failedRun.exitCode,
          log: rawLog,
        })
      }
    }
    return String(t('请检查最近一次构建或运行中的潜在报错，并帮我提出修复改动。'))
  }, [builds, project, t])

  const profile = project ? getBuildTargetProfile(project.targetId) : null
  const primaryActionKind: 'build' | 'preview' = profile?.category === 'web' ? 'preview' : 'build'
  const canPrimaryAction = Boolean(
    profile && (profile.verification === 'local-build-and-verify' || profile.category === 'web')
  )

  const syncOut = useCallback(async () => {
    if (!project) return
    setSyncingOut(true)
    setSyncMessage(null)
    try {
      const result = await syncCodingExternalWorkspace(project, 'out')
      if (!result?.success) {
        setSyncMessage({
          kind: 'error',
          text: formatCodingError(result?.error, t) || String(t('写回失败，请检查外部目录权限后重试。')),
        })
        return
      }
      await codingProjectStorage.put('projects', { ...project, dirtyExternalSync: false, updatedAt: Date.now() })
      await refetch()
      setSyncMessage({ kind: 'ok', text: String(t('已写回外部目录。')) })
    } finally {
      setSyncingOut(false)
    }
  }, [project, refetch, t])

  const bumpWorkspaceRevision = useCallback(() => {
    setWorkspaceRevision((n) => n + 1)
  }, [])

  const triggerPrimaryRun = useCallback(() => {
    selectTab('run')
    setQuickActionTrigger({ id: uuidv4(), kind: primaryActionKind })
  }, [primaryActionKind, selectTab])

  const headerStatusTone: AndroidCodingHeaderStatusTone =
    capability && !capability.sandboxReady
      ? 'warning'
      : hasFailedBuild
        ? 'error'
        : isBuildActive
          ? 'running'
          : hasActivePreview
            ? 'ready'
            : pendingChangesCount > 0
              ? 'warning'
              : 'ready'

  const projectHeaderActions = useMemo(() => {
    if (!project) return null
    return (
      <div className="coding-shell-header-actions">
        {canPrimaryAction && (
          <button
            type="button"
            className="coding-header-run-pill"
            data-running={isBuildActive ? 'true' : 'false'}
            onClick={triggerPrimaryRun}
          >
            {isBuildActive ? <Loader size={13} /> : <IconPlayerPlay size={14} aria-hidden="true" />}
            <span>{t(primaryActionKind === 'preview' ? '预览' : '构建')}</span>
          </button>
        )}
        <Menu position="bottom-end" withinPortal shadow="md">
          <Menu.Target>
            <button
              type="button"
              className="coding-header-icon-btn"
              aria-label={String(t('展开更多工具'))}
            >
              <IconDots size={18} aria-hidden="true" />
            </button>
          </Menu.Target>
          <Menu.Dropdown className="coding-glass-menu">
            <Menu.Item
              leftSection={<IconRobot size={15} />}
              onClick={() => guardedNavigate(() => void openProjectInAgent(project, navigate))}
            >
              {t('使用此项目')}
            </Menu.Item>
            {project.source.kind === 'saf' && (
              <Menu.Item
                leftSection={<IconFolderOpen size={15} />}
                disabled={syncingOut}
                onClick={() => void syncOut()}
              >
                {t('写回目录')}
              </Menu.Item>
            )}
            <Menu.Item
              leftSection={<IconSettings size={15} />}
              onClick={() => guardedNavigate(() => void navigate({ to: '/settings/developer-environment' }))}
            >
              {t('配置开发环境')}
            </Menu.Item>
            <Menu.Item
              color="red"
              leftSection={<IconTrash size={15} />}
              onClick={() => setDeleteConfirmOpen(true)}
            >
              {t('删除项目')}
            </Menu.Item>
          </Menu.Dropdown>
        </Menu>
      </div>
    )
  }, [
    canPrimaryAction,
    guardedNavigate,
    isBuildActive,
    navigate,
    primaryActionKind,
    project,
    syncOut,
    syncingOut,
    t,
    triggerPrimaryRun,
  ])

  const inShellHeader = useAndroidCodingHeaderSlot(
    useMemo(
      () =>
        project
          ? {
              key: `/develop/${project.id}`,
              mode: 'project' as const,
              title: project.name,
              subtitle: compactTargetSubtitle(project.targetId),
              statusTone: headerStatusTone,
              // AndroidAppShell handleBack runs confirmAndroidDirtyGuards before invoking onBack,
              // so onBack navigates directly without triggering a duplicate confirmation prompt.
              onBack: () => void navigate({ to: '/develop' }),
              backAriaLabel: String(t('返回项目列表')),
              actions: projectHeaderActions,
            }
          : null,
      [headerStatusTone, navigate, project, projectHeaderActions, t]
    )
  )

  const handleDeleteCurrentProject = async () => {
    if (!project) return
    setDeletingProject(true)
    try {
      await deleteCodingProject(project.id)
      hasUnsavedRef.current = false
      setHasUnsavedFile(false)
      setDeleteConfirmOpen(false)
      await navigate({ to: '/develop' })
    } finally {
      setDeletingProject(false)
    }
  }

  if (isLoading) {
    return (
      <main className="coding-workspace" data-shell-header={inShellHeader ? 'true' : 'false'}>
        <Center flex={1}>
          <Loader />
        </Center>
      </main>
    )
  }

  if (!project) {
    return (
      <main className="coding-workspace" data-shell-header={inShellHeader ? 'true' : 'false'}>
        <Alert color="red" m="md">
          {t('开发项目不存在或记录已损坏。')}
        </Alert>
      </main>
    )
  }

  const workspaceTabs: ReadonlyArray<{
    id: WorkspaceTabId
    label: string
    ariaLabel: string
    dotTone?: 'changing' | 'building' | 'failed' | 'ready'
    count?: number
  }> = [
    { id: 'conversation', label: 'AI', ariaLabel: String(t('AI 编程')) },
    {
      id: 'project',
      label: String(t('文件')),
      ariaLabel: String(t('文件')),
      dotTone: hasUnsavedFile ? 'changing' : undefined,
    },
    {
      id: 'changes',
      label: String(t('改动')),
      ariaLabel: String(t('变更 Diff')),
      count: pendingChangesCount > 0 ? pendingChangesCount : undefined,
    },
    {
      id: 'run',
      label: String(t('运行')),
      ariaLabel: String(t('构建与预览')),
      dotTone: hasFailedBuild
        ? 'failed'
        : isBuildActive
          ? 'building'
          : hasActivePreview
            ? 'ready'
            : undefined,
    },
  ]

  return (
    <main
      ref={workspaceRef}
      className="coding-workspace"
      data-shell-header={inShellHeader ? 'true' : 'false'}
      data-editing={isEditingFile && tab === 'project' ? 'true' : 'false'}
    >
      {/* Graceful compact 48px fallback header ONLY when rendered outside AndroidAppShell */}
      {!inShellHeader && (
        <header className="coding-fallback-header" data-glass="chrome">
          <button
            type="button"
            className="coding-header-icon-btn"
            aria-label={String(t('返回项目列表'))}
            onClick={() => guardedNavigate(() => void navigate({ to: '/develop' }))}
          >
            <IconArrowLeft size={20} aria-hidden="true" />
          </button>
          <div className="coding-fallback-header-title">
            <span className="coding-fallback-title-line">
              <strong>{project.name}</strong>
              <i
                className="coding-status-dot"
                data-tone={
                  headerStatusTone === 'error'
                    ? 'failed'
                    : headerStatusTone === 'running'
                      ? 'building'
                      : headerStatusTone === 'warning'
                        ? 'offline'
                        : 'ready'
                }
                aria-hidden="true"
              />
            </span>
            <small>{compactTargetSubtitle(project.targetId)}</small>
          </div>
          {projectHeaderActions}
        </header>
      )}

      {/* Single-row equal 4-column Liquid Glass segmented tab bar with layoutId="coding-workspace-tab-pill" */}
      <div className="coding-workspace-tabbar-wrap">
        <LayoutGroup id={LAYOUT_GROUPS.codingWorkspaceTabs}>
          <div className="coding-workspace-segmented" data-glass="chrome" role="tablist">
            {workspaceTabs.map((item) => {
              const active = tab === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-label={item.ariaLabel}
                  className="coding-workspace-tab-btn"
                  data-active={active ? 'true' : 'false'}
                  onClick={() => {
                    if (item.id === tab) return
                    triggerHaptic('selection')
                    selectTab(item.id)
                  }}
                >
                  {active && (
                    <motion.span
                      layoutId={LAYOUT_IDS.codingWorkspaceTabPill}
                      transition={tabTransition}
                      className="coding-workspace-tab-pill"
                      aria-hidden="true"
                    />
                  )}
                  <span className="coding-workspace-tab-content">
                    <span>{item.label}</span>
                    {item.dotTone && <i className="coding-tab-dot" data-tone={item.dotTone} aria-hidden="true" />}
                    {typeof item.count === 'number' && (
                      <span className="coding-tab-count coding-tabular">{item.count}</span>
                    )}
                  </span>
                </button>
              )
            })}
          </div>
        </LayoutGroup>
      </div>

      {capability && !capability.sandboxReady && tab !== 'run' && (
        <div className="coding-sandbox-notice coding-sandbox-notice-compact" role="status">
          <button
            type="button"
            className="coding-sandbox-notice-link"
            onClick={() => guardedNavigate(() => void navigate({ to: '/settings/developer-environment' }))}
          >
            <span className="coding-status-dot" data-tone="offline" aria-hidden="true" />
            <span className="coding-sandbox-notice-text">{t('沙箱未安装')}</span>
            <span className="coding-sandbox-notice-cta">
              {t('配置开发环境')}
              <IconChevronRight size={14} aria-hidden="true" />
            </span>
          </button>
        </div>
      )}

      {project.source.kind === 'saf' && project.dirtyExternalSync && (
        <div className="coding-sandbox-notice coding-sandbox-notice-compact" role="status">
          <span className="coding-sandbox-notice-text">{t('项目修改尚未写回外部目录。')}</span>
          <button
            type="button"
            className="coding-sync-back-btn"
            disabled={syncingOut}
            onClick={() => void syncOut()}
          >
            {syncingOut ? <Loader size={13} /> : null}
            <span>{t('写回目录')}</span>
          </button>
        </div>
      )}

      {syncMessage && (
        <Alert color={syncMessage.kind === 'error' ? 'red' : 'green'} className="coding-inline-alert">
          {syncMessage.text}
        </Alert>
      )}

      <div className="coding-project-layout">
        {/* Single unified wide sidebar (256px): stacks summary + inline explorer without double-sidebar squeeze */}
        <div className="coding-wide-summary-slot">
          <CodingProjectSummary project={project} onShowRuns={() => selectTab('run')} />
          <div ref={setWideExplorerHost} className="coding-wide-explorer-host" hidden={tab !== 'project'} />
        </div>

        <div className="coding-workspace-stage">
          {mountedTabs.has('conversation') && (
            <div className="coding-tab-panel" hidden={tab !== 'conversation'} aria-hidden={tab !== 'conversation'}>
              <CodingConversationView
                key={project.taskId}
                taskId={project.taskId}
                hasFailedBuild={hasFailedBuild}
                queuedPrompt={queuedPrompt}
                onConsumeQueuedPrompt={handleConsumeQueuedPrompt}
                onRequestBuildErrorPrompt={handleRequestBuildErrorPrompt}
                onSwitchTab={selectTab}
              />
            </div>
          )}
          {mountedTabs.has('project') && (
            <div className="coding-tab-panel" hidden={tab !== 'project'} aria-hidden={tab !== 'project'}>
              <CodingCodeView
                key={project.id}
                project={project}
                wideExplorerHost={wideExplorerHost}
                workspaceRevision={workspaceRevision}
                discardSignal={discardSignal}
                onDirtyChange={setHasUnsavedFile}
                onEditingChange={setIsEditingFile}
              />
            </div>
          )}
          {mountedTabs.has('changes') && (
            <div className="coding-tab-panel" hidden={tab !== 'changes'} aria-hidden={tab !== 'changes'}>
              <CodingChangesView
                key={project.id}
                projectId={project.id}
                onWorkspaceFilesChanged={bumpWorkspaceRevision}
              />
            </div>
          )}
          {mountedTabs.has('run') && (
            <div className="coding-tab-panel" hidden={tab !== 'run'} aria-hidden={tab !== 'run'}>
              <CodingRunView
                key={project.id}
                projectId={project.id}
                isActive={tab === 'run'}
                capability={capability}
                onAskAiToFix={handleAskAiToFix}
                quickActionTrigger={quickActionTrigger}
              />
            </div>
          )}
        </div>
      </div>

      <AdaptiveModal
        opened={Boolean(dirtyPrompt)}
        onClose={() => {
          const prompt = dirtyPrompt
          setDirtyPrompt(null)
          prompt?.onCancel()
        }}
        title={t('有未保存的更改')}
        centered
        size="sm"
      >
        <Stack gap="sm">
          <Text size="sm">{t('当前文件有未保存的修改，继续操作将丢失这些修改。')}</Text>
          <AdaptiveModal.Actions>
            <Button
              variant="subtle"
              color="gray"
              onClick={() => {
                const prompt = dirtyPrompt
                setDirtyPrompt(null)
                prompt?.onCancel()
              }}
            >
              {t('继续编辑')}
            </Button>
            <Button
              color="red"
              onClick={() => {
                const prompt = dirtyPrompt
                setDirtyPrompt(null)
                prompt?.onConfirm()
              }}
            >
              {t('放弃修改并继续')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>

      <AdaptiveModal
        opened={deleteConfirmOpen}
        onClose={() => setDeleteConfirmOpen(false)}
        title={t('删除项目')}
        centered
        size="sm"
      >
        <Stack gap="sm">
          <Text size="sm">{t('确定要删除项目“{{name}}”的记录吗？', { name: project.name })}</Text>
          <AdaptiveModal.Actions>
            <Button variant="subtle" color="gray" onClick={() => setDeleteConfirmOpen(false)}>
              {t('取消')}
            </Button>
            <Button color="red" loading={deletingProject} onClick={() => void handleDeleteCurrentProject()}>
              {t('删除')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>
    </main>
  )
}

export function CodingProjectWorkspace() {
  const { t } = useTranslation()
  return (
    <CodingErrorBoundary retryLabel={String(t('重试'))} fallbackTitle={String(t('开发'))}>
      <CodingProjectWorkspaceInner />
    </CodingErrorBoundary>
  )
}
