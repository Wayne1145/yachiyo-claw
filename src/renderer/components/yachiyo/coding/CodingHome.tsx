import { ActionIcon, Alert, Button, Loader, Menu, Stack, Text, TextInput } from '@mantine/core'
import {
  IconChevronRight,
  IconDots,
  IconFolderOpen,
  IconPlus,
  IconRefresh,
  IconRobot,
  IconSearch,
  IconSettings,
  IconTrash,
  IconX,
} from '@tabler/icons-react'
import { useNavigate } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  getBuildTargetProfile,
  type CodingBuildRun,
  type CodingChangeSet,
  type CodingProjectRecord,
  type ToolchainCapabilitySnapshot,
} from '@shared/types'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { deleteCodingProject, importCodingProject, inspectCodingToolchain } from '@/mobile/coding-projects'
import { CODING_TEMPLATE_GALLERY, type CodingTemplateCatalogItem } from '@/mobile/coding-templates'
import { codingProjectStorage } from '@/storage/CodingProjectStorage'
import { useCodingProjects } from '@/stores/codingProjectStore'
import { triggerHaptic } from '@/mobile/haptics'
import { type AndroidCodingHeaderStatusTone, useAndroidCodingHeaderSlot } from '../AndroidCodingHeaderContext'
import { captureSharedOrigin } from '../sharedTransitionOrigin'
import { useAppleRubberBand } from '../useAppleRubberBand'
import { CreateProjectModal } from './CreateProjectModal'
import {
  CodingErrorBoundary,
  compactTargetSubtitle,
  EMPTY_PROJECTS,
  formatCodingError,
  formatRelativeTime,
  type HomeCategoryFilter,
  openProjectInAgent,
  type ProjectHomeMeta,
  TargetIcon,
  targetBadgeKind,
} from './coding-utils'

export const DEVELOP_QUICK_ACTION_EVENT = 'yachiyo:develop-quick-action'
export const DEVELOP_PENDING_QUICK_ACTION_KEY = `yachiyo:pending-quick-action:${DEVELOP_QUICK_ACTION_EVENT}`
export const DEVELOP_QUICK_ACTION_TTL_MS = 5_000

export function consumePendingDevelopQuickAction(
  storage: Pick<Storage, 'getItem' | 'removeItem'> | null | undefined,
  now = Date.now()
): string | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(DEVELOP_PENDING_QUICK_ACTION_KEY)
    if (!raw) return null
    storage.removeItem(DEVELOP_PENDING_QUICK_ACTION_KEY)
    const parsed = JSON.parse(raw) as { action?: unknown; ts?: unknown } | null
    if (!parsed || typeof parsed.action !== 'string') return null
    const ts = typeof parsed.ts === 'number' ? parsed.ts : Number.NaN
    if (!Number.isFinite(ts) || now - ts > DEVELOP_QUICK_ACTION_TTL_MS || now - ts < -DEVELOP_QUICK_ACTION_TTL_MS) {
      return null
    }
    return parsed.action
  } catch {
    try {
      storage.removeItem(DEVELOP_PENDING_QUICK_ACTION_KEY)
    } catch {
      // Ignore storage access errors in restricted WebViews.
    }
    return null
  }
}

export function clearPendingDevelopQuickAction(storage: Pick<Storage, 'removeItem'> | null | undefined): void {
  if (!storage) return
  try {
    storage.removeItem(DEVELOP_PENDING_QUICK_ACTION_KEY)
  } catch {
    // Ignore storage access errors in restricted WebViews.
  }
}

function CodingHomeInner() {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const { data: projects = EMPTY_PROJECTS, refetch } = useCodingProjects()
  const [wizardOpen, setWizardOpen] = useState(false)
  const [wizardTemplate, setWizardTemplate] = useState<CodingTemplateCatalogItem | undefined>(undefined)
  const [busy, setBusy] = useState<'import' | 'delete' | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<CodingProjectRecord | null>(null)
  const [error, setError] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<HomeCategoryFilter>('all')
  const [projectMetaMap, setProjectMetaMap] = useState<Record<string, ProjectHomeMeta>>({})
  const [capability, setCapability] = useState<ToolchainCapabilitySnapshot | null>(null)
  const homeScrollRef = useRef<HTMLElement>(null)
  const homeStackRef = useRef<HTMLDivElement>(null)
  useAppleRubberBand(homeScrollRef, homeStackRef, { alwaysBounce: true })

  const refreshCapability = useCallback(() => {
    void inspectCodingToolchain()
      .then(setCapability)
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    refreshCapability()
  }, [refreshCapability])

  useEffect(() => {
    let cancelled = false
    if (projects.length === 0) {
      setProjectMetaMap((prev) => (Object.keys(prev).length === 0 ? prev : {}))
      return
    }
    void Promise.all(
      projects.map(async (project) => {
        const [changes, builds] = await Promise.all([
          codingProjectStorage.list<CodingChangeSet>('changesets', project.id).catch(() => []),
          codingProjectStorage.list<CodingBuildRun>('builds', project.id).catch(() => []),
        ])
        const pendingChanges = changes.filter((item) => item.state === 'pending').length
        const latestBuild = [...builds]
          .filter((item) => item.kind !== 'preview')
          .sort((a, b) => b.startedAt - a.startedAt)[0]
        return [project.id, { pendingChanges, lastBuildState: latestBuild?.state }] as const
      })
    ).then((entries) => {
      if (!cancelled) setProjectMetaMap(Object.fromEntries(entries))
    })
    return () => {
      cancelled = true
    }
  }, [projects])

  const openWizard = useCallback((template?: CodingTemplateCatalogItem) => {
    setWizardTemplate(template)
    setWizardOpen(true)
  }, [])

  // Handle Dock long-press quick actions both when already mounted (live event) and on lazy first mount (sessionStorage pending slot).
  useEffect(() => {
    const storage = typeof window !== 'undefined' ? window.sessionStorage : undefined
    const dispatchAction = (action: unknown) => {
      if (action === 'create') {
        openWizard()
      }
    }
    const pendingAction = consumePendingDevelopQuickAction(storage)
    if (pendingAction) {
      dispatchAction(pendingAction)
    }
    const onQuickAction = (event: Event) => {
      clearPendingDevelopQuickAction(storage)
      const detail = (event as CustomEvent<{ action?: unknown }>).detail
      dispatchAction(detail?.action)
    }
    window.addEventListener(DEVELOP_QUICK_ACTION_EVENT, onQuickAction)
    return () => {
      window.removeEventListener(DEVELOP_QUICK_ACTION_EVENT, onQuickAction)
    }
  }, [openWizard])

  const sandboxReady = Boolean(capability?.sandboxReady)
  const homeHeaderStatus: AndroidCodingHeaderStatusTone = !capability
    ? 'idle'
    : sandboxReady
      ? 'ready'
      : 'warning'

  // Single status signal: Shell header already shows statusTone beside title, so keep settings icon clean.
  const headerActions = useMemo(
    () => (
      <div className="coding-shell-header-actions">
        <button
          type="button"
          className="coding-header-icon-btn"
          aria-label={String(t('配置开发环境'))}
          onClick={() => void navigate({ to: '/settings/developer-environment' })}
        >
          <IconSettings size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="coding-header-icon-btn coding-header-icon-btn-accent"
          aria-label={String(t('新建项目'))}
          onClick={() => openWizard()}
        >
          <IconPlus size={19} aria-hidden="true" />
        </button>
      </div>
    ),
    [navigate, openWizard, t]
  )

  const inShellHeader = useAndroidCodingHeaderSlot(
    useMemo(
      () => ({
        key: '/develop',
        mode: 'home' as const,
        title: String(t('开发')),
        statusTone: homeHeaderStatus,
        actions: headerActions,
      }),
      [headerActions, homeHeaderStatus, t]
    )
  )

  const removeProject = async () => {
    const target = deleteTarget
    if (!target) return
    setBusy('delete')
    setError('')
    try {
      await deleteCodingProject(target.id)
      setDeleteTarget(null)
      await refetch()
    } catch (reason) {
      setError(formatCodingError(reason, t))
    } finally {
      setBusy(null)
    }
  }

  const importProject = async () => {
    setBusy('import')
    setError('')
    try {
      const project = await importCodingProject()
      if (project) await navigate({ to: '/develop/$projectId', params: { projectId: project.id } })
    } catch (reason) {
      setError(formatCodingError(reason, t))
    } finally {
      setBusy(null)
    }
  }

  const showFilterControls = projects.length >= 4

  const filteredProjects = useMemo(() => {
    if (!showFilterControls) return projects
    const normalized = searchQuery.trim().toLowerCase()
    return projects.filter((project) => {
      const profile = getBuildTargetProfile(project.targetId)
      if (categoryFilter !== 'all' && profile.category !== categoryFilter) return false
      if (!normalized) return true
      return (
        project.name.toLowerCase().includes(normalized) ||
        profile.label.toLowerCase().includes(normalized) ||
        project.targetId.toLowerCase().includes(normalized)
      )
    })
  }, [categoryFilter, projects, searchQuery, showFilterControls])

  return (
    <main ref={homeScrollRef} className="coding-home" data-shell-header={inShellHeader ? 'true' : 'false'}>
      {!inShellHeader && (
        <header className="coding-fallback-header" data-glass="chrome">
          <div className="coding-fallback-header-title">
            <span className="coding-fallback-title-line">
              <strong>{t('开发')}</strong>
              {capability && (
                <i
                  className="coding-status-dot"
                  data-tone={sandboxReady ? 'ready' : 'offline'}
                  aria-hidden="true"
                />
              )}
            </span>
          </div>
          {headerActions}
        </header>
      )}

      <div ref={homeStackRef} className="coding-home-stack">
        {error && (
          <Alert color="red" role="alert" className="coding-inline-alert">
            {error}
          </Alert>
        )}

        {/* Only shown when sandbox is not ready; 0px height when ready */}
        {capability && !capability.sandboxReady && (
          <div className="coding-sandbox-notice" role="status">
            <button
              type="button"
              className="coding-sandbox-notice-link"
              onClick={() => void navigate({ to: '/settings/developer-environment' })}
            >
              <span className="coding-status-dot" data-tone="offline" aria-hidden="true" />
              <span className="coding-sandbox-notice-text">{t('沙箱未安装')}</span>
              <span className="coding-sandbox-notice-cta">
                {t('配置开发环境')}
                <IconChevronRight size={15} aria-hidden="true" />
              </span>
            </button>
            <button
              type="button"
              className="coding-refresh-control"
              aria-label={String(t('刷新本地工具链状态'))}
              onClick={refreshCapability}
            >
              <IconRefresh size={16} aria-hidden="true" />
            </button>
          </div>
        )}

        {/* Pure CSS 2-column grid for equal half-width buttons at every viewport */}
        <div className="coding-home-actions">
          <button
            type="button"
            className="coding-home-action coding-home-action-primary"
            onClick={() => openWizard()}
          >
            <IconPlus size={19} aria-hidden="true" />
            <span>{t('新建项目')}</span>
          </button>
          <button
            type="button"
            className="coding-home-action coding-home-action-secondary"
            data-glass="chrome"
            disabled={busy === 'import'}
            onClick={() => void importProject()}
          >
            {busy === 'import' ? <Loader size={16} /> : <IconFolderOpen size={19} aria-hidden="true" />}
            <span>{t('导入目录')}</span>
          </button>
        </div>

        <section className="coding-recent-projects" aria-label={String(t('最近项目'))}>
          <div className="coding-section-head">
            <span className="coding-section-title">{t('最近项目')}</span>
            {projects.length > 0 && <span className="coding-section-count coding-tabular">{projects.length}</span>}
          </div>

          {showFilterControls && (
            <div className="coding-home-filter-bar">
              <TextInput
                className="coding-search-input"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.currentTarget.value)}
                placeholder={String(t('搜索项目名称或目标'))}
                leftSection={<IconSearch size={16} />}
                rightSection={
                  searchQuery ? (
                    <ActionIcon
                      size={40}
                      variant="subtle"
                      color="gray"
                      aria-label={String(t('清除搜索'))}
                      onClick={() => setSearchQuery('')}
                    >
                      <IconX size={15} />
                    </ActionIcon>
                  ) : null
                }
              />
              <div
                className="coding-filter-pills"
                role="group"
                aria-label={String(t('目标'))}
                data-yachiyo-tab-swipe="block"
              >
                {(
                  [
                    ['all', '全部'],
                    ['web', 'Web'],
                    ['android', 'Android'],
                    ['runtime', '运行时'],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className="coding-filter-pill"
                    data-active={categoryFilter === value ? 'true' : 'false'}
                    onClick={() => setCategoryFilter(value)}
                  >
                    {label === 'Web' || label === 'Android' ? label : t(label)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {projects.length === 0 ? (
            <div className="coding-empty-state" data-glass="card">
              <IconFolderOpen aria-hidden="true" size={20} />
              <span>{t('还没有开发项目。')}</span>
            </div>
          ) : filteredProjects.length === 0 ? (
            <div className="coding-empty-state coding-empty-state-filter" data-glass="card">
              <IconSearch aria-hidden="true" size={18} />
              <span className="coding-empty-state-copy">{t('未找到匹配的项目。')}</span>
              <button
                type="button"
                className="coding-inline-link-btn"
                onClick={() => {
                  setSearchQuery('')
                  setCategoryFilter('all')
                }}
              >
                {t('清除筛选')}
              </button>
            </div>
          ) : (
            <div className="coding-project-group" data-glass="card">
              {filteredProjects.map((project) => {
                const meta = projectMetaMap[project.id]
                const kind = targetBadgeKind(project.targetId)
                const statusTone =
                  project.status === 'building'
                    ? 'building'
                    : project.status === 'failed' || meta?.lastBuildState === 'failed'
                      ? 'failed'
                      : meta?.pendingChanges
                        ? 'changing'
                        : null
                return (
                  <div className="coding-project-item" key={project.id}>
                    <button
                      type="button"
                      className="coding-project-row"
                      onClick={(event) => {
                        const cardEl = event.currentTarget.closest<HTMLElement>('.coding-project-item') ?? event.currentTarget
                        captureSharedOrigin(`coding-project:${project.id}`, cardEl)
                        triggerHaptic('selection')
                        void navigate({ to: '/develop/$projectId', params: { projectId: project.id } })
                      }}
                    >
                      <span className="coding-target-icon" data-target-kind={kind} aria-hidden="true">
                        <TargetIcon targetId={project.targetId} size={18} />
                      </span>
                      <span className="coding-project-row-copy">
                        <span className="coding-project-row-title">
                          <strong>{project.name}</strong>
                          {statusTone && <i className="coding-status-dot" data-tone={statusTone} aria-hidden="true" />}
                        </span>
                        <small className="coding-tabular">
                          {compactTargetSubtitle(project.targetId)} · {formatRelativeTime(project.updatedAt, t)}
                        </small>
                      </span>
                      {meta && meta.pendingChanges > 0 ? (
                        <span className="coding-row-pill coding-row-pill-warn coding-tabular">
                          {t('{{count}} 项待审', { count: meta.pendingChanges })}
                        </span>
                      ) : project.dirtyExternalSync ? (
                        <span className="coding-row-pill coding-row-pill-warn">{t('待同步')}</span>
                      ) : null}
                    </button>
                    <Menu position="bottom-end" withinPortal shadow="md">
                      <Menu.Target>
                        <button
                          type="button"
                          className="coding-row-more-btn"
                          aria-label={String(t('展开更多工具'))}
                        >
                          <IconDots size={18} aria-hidden="true" />
                        </button>
                      </Menu.Target>
                      <Menu.Dropdown className="coding-glass-menu">
                        <Menu.Item
                          leftSection={<IconRobot size={15} />}
                          onClick={() => void openProjectInAgent(project, navigate)}
                        >
                          {t('使用此项目')}
                        </Menu.Item>
                        <Menu.Item
                          color="red"
                          leftSection={<IconTrash size={15} />}
                          onClick={() => setDeleteTarget(project)}
                        >
                          {t('删除项目')}
                        </Menu.Item>
                      </Menu.Dropdown>
                    </Menu>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        <section className="coding-template-gallery" aria-label={String(t('模板画廊'))}>
          <div className="coding-section-head">
            <span className="coding-section-title">{t('模板画廊')}</span>
          </div>
          {projects.length > 0 ? (
            <div className="coding-template-strip" data-yachiyo-tab-swipe="block">
              {CODING_TEMPLATE_GALLERY.map((template) => {
                const kind = targetBadgeKind(template.targetId)
                return (
                  <button
                    key={template.id}
                    type="button"
                    className="coding-template-chip-card"
                    onClick={() => openWizard(template)}
                  >
                    <span className="coding-template-chip-head">
                      <span className="coding-target-icon coding-target-icon-sm" data-target-kind={kind} aria-hidden="true">
                        <TargetIcon targetId={template.targetId} size={15} />
                      </span>
                      <span className="coding-template-badge">{template.badge}</span>
                    </span>
                    <strong className="coding-template-chip-title">{t(template.titleKey)}</strong>
                  </button>
                )
              })}
            </div>
          ) : (
            <div className="coding-template-grid">
              {CODING_TEMPLATE_GALLERY.map((template) => {
                const kind = targetBadgeKind(template.targetId)
                return (
                  <button
                    key={template.id}
                    type="button"
                    className="coding-template-card"
                    onClick={() => openWizard(template)}
                  >
                    <span className="coding-template-card-head">
                      <span className="coding-target-icon coding-target-icon-sm" data-target-kind={kind} aria-hidden="true">
                        <TargetIcon targetId={template.targetId} size={16} />
                      </span>
                      <span className="coding-template-badge">{template.badge}</span>
                    </span>
                    <strong>{t(template.titleKey)}</strong>
                    <p>{t(template.descriptionKey)}</p>
                  </button>
                )
              })}
            </div>
          )}
        </section>
      </div>

      <CreateProjectModal
        opened={wizardOpen}
        initialTemplate={wizardTemplate}
        capability={capability}
        onCapabilityChange={setCapability}
        onClose={() => setWizardOpen(false)}
        onOpenSettings={() => void navigate({ to: '/settings/developer-environment' })}
        onCreated={(projectId) => void navigate({ to: '/develop/$projectId', params: { projectId } })}
      />

      <AdaptiveModal
        opened={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title={t('删除项目')}
        centered
        size="sm"
      >
        <Stack gap="sm">
          <Text size="sm">{t('确定要删除项目“{{name}}”的记录吗？', { name: deleteTarget?.name ?? '' })}</Text>
          <AdaptiveModal.Actions>
            <Button variant="subtle" color="gray" onClick={() => setDeleteTarget(null)}>
              {t('取消')}
            </Button>
            <Button color="red" loading={busy === 'delete'} onClick={() => void removeProject()}>
              {t('删除')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>
    </main>
  )
}

export function CodingHome() {
  const { t } = useTranslation()
  return (
    <CodingErrorBoundary retryLabel={String(t('重试'))} fallbackTitle={String(t('开发'))}>
      <CodingHomeInner />
    </CodingErrorBoundary>
  )
}
