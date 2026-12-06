import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Center,
  Group,
  Loader,
  ScrollArea,
  SegmentedControl,
  Stack,
  Tabs,
  Text,
  Textarea,
  TextInput,
  Title,
} from '@mantine/core'
import {
  IconAlertTriangle,
  IconArchive,
  IconArrowBackUp,
  IconArrowLeft,
  IconBrandAndroid,
  IconBrowser,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCode,
  IconCopy,
  IconDeviceMobile,
  IconExternalLink,
  IconFile,
  IconFolderCode,
  IconFolderOpen,
  IconGitBranch,
  IconPlayerPlay,
  IconPlayerStop,
  IconPlus,
  IconRefresh,
  IconRobot,
  IconSearch,
  IconSend,
  IconSettings,
  IconTerminal2,
  IconTrash,
  IconWand,
  IconX,
} from '@tabler/icons-react'
import { useNavigate, useParams } from '@tanstack/react-router'
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { v4 as uuidv4 } from 'uuid'
import { validateWorkspaceRelativePath } from '@shared/agent/workspace'
import {
  createMessage,
  getBuildTargetProfile,
  type BuildTargetId,
  type CodingBuildRun,
  type CodingChangeOperation,
  type CodingChangeSet,
  type CodingProjectRecord,
  type MessageToolCallPart,
  type ToolchainCapabilitySnapshot,
} from '@shared/types'
import { getMessageText } from '@shared/utils/message'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import Markdown from '@/components/Markdown'
import platform from '@/platform'
import { setAgentWorkingDirectory } from '@/mobile/agent-broker'
import { saveAgentSessionConfig } from '@/mobile/agent-session-config'
import {
  applyCodingChangeSet,
  buildOperationUnifiedDiff,
  rejectCodingChangeFiles,
  rejectCodingChangeSet,
  revertCodingChangeSet,
  type UnifiedDiffResult,
} from '@/mobile/coding-changes'
import {
  analyzeBuildLog,
  artifactPathMatches,
  buildErrorFixPrompt,
  buildPreviewCommand,
  pickPreviewPort,
  startCodingBuildRun,
  stopCodingBuildRun,
  waitForLocalPreviewReady,
} from '@/mobile/coding-builds'
import {
  codingErrorMessageKey,
  createCodingProject,
  deleteCodingProject,
  importCodingProject,
  inspectCodingToolchain,
  syncCodingExternalWorkspace,
} from '@/mobile/coding-projects'
import { CODING_TEMPLATE_GALLERY, type CodingTemplateCatalogItem } from '@/mobile/coding-templates'
import { localPreviewUrl } from '@/mobile/message-project-previews'
import { codingProjectStorage } from '@/storage/CodingProjectStorage'
import { cancelTaskGeneration, submitTaskMessage } from '@/stores/taskSessionActions'
import { taskSessionStore, useTaskSessionRecord } from '@/stores/taskSessionStore'
import {
  invalidateCodingArtifacts,
  invalidateCodingBuildRuns,
  useCodingArtifacts,
  useCodingBuildRuns,
  useCodingChangeSets,
  useCodingProject,
  useCodingProjects,
} from '@/stores/codingProjectStore'
import type { NativeApkInspection } from '@/platform/native/yachiyo_artifact'
import { CodingProjectSummary } from './CodingProjectSummary'
import { MessageProjectCards } from './ProjectPreviewCard'
import './coding-workspace.css'

const CREATE_TARGETS: BuildTargetId[] = [
  'web-static',
  'web-vite',
  'web-pwa',
  'node',
  'python',
  'android-capacitor',
  'android-kotlin',
]

const IGNORED_EXPLORER_DIRS = new Set([
  'node_modules',
  '.git',
  '.gradle',
  'dist',
  '.next',
  '.cache',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.cxx',
  '.nuxt',
  '.svelte-kit',
  'build',
])

const BINARY_FILE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'ico',
  'avif',
  'pdf',
  'zip',
  'gz',
  'tgz',
  'tar',
  '7z',
  'rar',
  'apk',
  'aab',
  'jar',
  'so',
  'dll',
  'exe',
  'dylib',
  'wasm',
  'ttf',
  'otf',
  'woff',
  'woff2',
  'mp3',
  'mp4',
  'm4a',
  'wav',
  'ogg',
  'webm',
  'sqlite',
  'db',
  'moc3',
  'bin',
  'class',
  'dex',
  'pyc',
])

const MAX_READONLY_RENDER_LINES = 1500
const MAX_INITIAL_DIFF_LINES = 300
const MOBILE_SYMBOL_KEYS = ['{ }', '( )', '[ ]', '=', '=>', ';', "'", '"', '/', ':'] as const

type HomeCategoryFilter = 'all' | 'web' | 'android' | 'runtime'

interface QueuedAiPrompt {
  id: string
  text: string
  autoSend: boolean
}

interface ProjectHomeMeta {
  pendingChanges: number
  lastBuildState?: CodingBuildRun['state']
}

interface DirectoryEntry {
  name: string
  path: string
  isDir: boolean
  size: number
}

function isBinaryFilePath(filePath: string): boolean {
  const dot = filePath.lastIndexOf('.')
  if (dot < 0) return false
  return BINARY_FILE_EXTENSIONS.has(filePath.slice(dot + 1).toLowerCase())
}

function isTouchDeviceViewport(): boolean {
  if (typeof window === 'undefined') return false
  return Boolean(window.matchMedia?.('(pointer: coarse)')?.matches || window.innerWidth <= 768)
}

function parseSandboxLsOutput(raw: string, parentDir: string): DirectoryEntry[] {
  const entries: DirectoryEntry[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const kind = parts[0].trim()
    const size = Number.parseInt(parts[1], 10) || 0
    const name = parts.slice(2).join('\t').trim()
    if (!name || name === '.' || name === '..') continue
    const isDir = kind === 'd'
    if (isDir && IGNORED_EXPLORER_DIRS.has(name)) continue
    const path = parentDir === '.' ? name : `${parentDir}/${name}`
    entries.push({ name, path, isDir, size })
  }
  return entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

function supportLabelKey(level: string) {
  if (level === 'stable') return '正式支持'
  if (level === 'beta') return 'Beta'
  if (level === 'source-only') return '仅源码'
  return '需要远程构建'
}

function targetBadgeKind(targetId: BuildTargetId): 'web' | 'android' | 'python' | 'node' | 'other' {
  if (targetId.startsWith('android')) return 'android'
  if (targetId === 'python') return 'python'
  if (targetId === 'node') return 'node'
  if (targetId.startsWith('web')) return 'web'
  return 'other'
}

function TargetIcon({ targetId, size = 20 }: { targetId: BuildTargetId; size?: number }) {
  if (targetId.startsWith('android')) return <IconBrandAndroid size={size} aria-hidden="true" />
  if (targetId === 'python') return <IconFolderCode size={size} aria-hidden="true" />
  if (targetId === 'node') return <IconTerminal2 size={size} aria-hidden="true" />
  if (targetId === 'web-pwa') return <IconDeviceMobile size={size} aria-hidden="true" />
  if (targetId === 'web-vite') return <IconCode size={size} aria-hidden="true" />
  return <IconBrowser size={size} aria-hidden="true" />
}

function detectFileLanguage(filePath: string): { label: string; ext: string } {
  const lower = filePath.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const ext = dot >= 0 ? lower.slice(dot + 1) : ''
  if (ext === 'ts') return { label: 'TypeScript', ext: 'TS' }
  if (ext === 'tsx') return { label: 'TSX', ext: 'TSX' }
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return { label: 'JavaScript', ext: 'JS' }
  if (ext === 'jsx') return { label: 'JSX', ext: 'JSX' }
  if (ext === 'html' || ext === 'htm') return { label: 'HTML', ext: 'HTML' }
  if (ext === 'css' || ext === 'scss') return { label: 'CSS', ext: 'CSS' }
  if (ext === 'json' || ext === 'webmanifest') return { label: 'JSON', ext: 'JSON' }
  if (ext === 'py') return { label: 'Python', ext: 'PY' }
  if (ext === 'kt' || ext === 'kts') return { label: 'Kotlin', ext: 'KT' }
  if (ext === 'xml') return { label: 'XML', ext: 'XML' }
  if (ext === 'md') return { label: 'Markdown', ext: 'MD' }
  if (ext === 'sh' || ext === 'bash') return { label: 'Shell', ext: 'SH' }
  if (ext === 'yml' || ext === 'yaml') return { label: 'YAML', ext: 'YML' }
  return { label: 'Text', ext: ext ? ext.slice(0, 4).toUpperCase() : 'TXT' }
}

function formatDurationMs(startedAt: number, completedAt?: number): string {
  const elapsedMs = Math.max(0, (completedAt || Date.now()) - startedAt)
  if (elapsedMs < 1000) return `${elapsedMs}ms`
  const seconds = elapsedMs / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const mins = Math.floor(seconds / 60)
  const remSec = Math.floor(seconds % 60)
  return `${mins}m ${String(remSec).padStart(2, '0')}s`
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to legacy textarea copy for Android WebView contexts.
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', 'true')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const copied = document.execCommand('copy')
    document.body.removeChild(area)
    return copied
  } catch {
    return false
  }
}

function formatRelativeTime(timestamp: number, t: (key: string, opts?: Record<string, unknown>) => unknown): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (diffSec < 60) return String(t('刚刚'))
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return String(t('{{count}} 分钟前', { count: diffMin }))
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return String(t('{{count}} 小时前', { count: diffHr }))
  return String(t('{{count}} 天前', { count: Math.floor(diffHr / 24) }))
}

function runStateBadgeColor(state: CodingBuildRun['state']): string {
  if (state === 'completed') return 'green'
  if (state === 'failed') return 'red'
  if (state === 'running' || state === 'queued') return 'chatbox-brand'
  if (state === 'needs-check') return 'yellow'
  return 'gray'
}

function changeStateBadgeColor(state: CodingChangeSet['state']): string {
  if (state === 'applied') return 'green'
  if (state === 'pending' || state === 'applying') return 'yellow'
  if (state === 'conflict' || state === 'failed') return 'red'
  return 'gray'
}

function operationKindLabelKey(kind: CodingChangeOperation['kind']): string {
  if (kind === 'create') return '新增'
  if (kind === 'delete') return '删除操作'
  return '修改'
}

function formatCodingError(reason: unknown, t: (key: string) => unknown): string {
  const mappedKey = codingErrorMessageKey(reason)
  if (mappedKey) return String(t(mappedKey))
  return reason instanceof Error ? reason.message : String(reason)
}

function toolCallDisplayLabel(
  part: MessageToolCallPart,
  t: (key: string) => unknown
): { label: string; actionTab?: 'changes' | 'run'; actionLabelKey?: string } {
  if (part.toolName === 'coding_propose_changes') {
    return { label: String(t('提议代码改动')), actionTab: 'changes', actionLabelKey: '查看 Diff' }
  }
  if (part.toolName === 'coding_run_profile') {
    return { label: String(t('执行构建命令')), actionTab: 'run', actionLabelKey: '查看日志' }
  }
  return { label: part.toolName }
}

export function CodingHome() {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const { data: projects = [], refetch } = useCodingProjects()
  const [opened, setOpened] = useState(false)
  const [wizardStep, setWizardStep] = useState<0 | 1>(0)
  const [checkingPreflight, setCheckingPreflight] = useState(false)
  const [targetId, setTargetId] = useState<BuildTargetId>('web-static')
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | undefined>('static-web-v1')
  const [name, setName] = useState('my-web-app')
  const [packageName, setPackageName] = useState('com.example.myapp')
  const [busy, setBusy] = useState<'create' | 'import' | 'delete' | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<CodingProjectRecord | null>(null)
  const [error, setError] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<HomeCategoryFilter>('all')
  const [projectMetaMap, setProjectMetaMap] = useState<Record<string, ProjectHomeMeta>>({})
  const [capability, setCapability] = useState<ToolchainCapabilitySnapshot | null>(null)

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
      setProjectMetaMap({})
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

  const openWizard = (template?: CodingTemplateCatalogItem) => {
    setWizardStep(0)
    setCheckingPreflight(false)
    setError('')
    if (template) {
      setTargetId(template.targetId)
      setSelectedTemplateId(template.id)
      setName(template.defaultName)
    } else {
      setSelectedTemplateId(undefined)
    }
    setOpened(true)
  }

  const isStepZeroInvalid =
    !name.trim() ||
    (targetId.startsWith('android') && !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(packageName))

  const proceedToConfirm = async () => {
    if (isStepZeroInvalid) return
    setWizardStep(1)
    setCheckingPreflight(true)
    setError('')
    try {
      setCapability(await inspectCodingToolchain())
    } catch (reason) {
      setError(formatCodingError(reason, t))
    } finally {
      setCheckingPreflight(false)
    }
  }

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

  const create = async () => {
    setBusy('create')
    setError('')
    try {
      const project = await createCodingProject({
        name: name.trim(),
        targetId,
        packageName: packageName.trim(),
        templateId: selectedTemplateId,
      })
      setOpened(false)
      await navigate({ to: '/develop/$projectId', params: { projectId: project.id } })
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

  const filteredProjects = useMemo(() => {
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
  }, [categoryFilter, projects, searchQuery])

  const freeGb = capability && capability.freeBytes > 0 ? (capability.freeBytes / 1024 ** 3).toFixed(1) : null
  const selectedProfile = getBuildTargetProfile(targetId)
  const resolvedTemplateLabel =
    selectedTemplateId ||
    selectedProfile.templateId ||
    CODING_TEMPLATE_GALLERY.find((item) => item.targetId === targetId)?.id ||
    targetId

  return (
    <main className="coding-home">
      <Stack gap="lg">
        <div className="coding-home-intro">
          <Title order={1} size="h2">
            {t('手机开发')}
          </Title>
          <Text c="dimmed" size="sm">
            {t('在本机创建、审查、运行并交付 Web 与 Android 项目。')}
          </Text>
        </div>

        {error && (
          <Alert color="red" role="alert">
            {error}
          </Alert>
        )}

        <Box className="coding-capability-band">
          <Group className="coding-capability-header" justify="space-between" wrap="nowrap">
            <Group gap="xs" wrap="nowrap">
              <span
                className="coding-status-dot"
                data-tone={capability?.sandboxReady ? 'ready' : 'offline'}
                aria-hidden="true"
              />
              <Text fw={700}>{t('本地工具链')}</Text>
            </Group>
            <Button
              className="coding-refresh-control"
              aria-label={String(t('刷新本地工具链状态'))}
              size="compact-sm"
              variant="subtle"
              onClick={refreshCapability}
            >
              <IconRefresh size={16} />
            </Button>
          </Group>
          <Group className="coding-capability-status" gap="xs" mt="xs">
            <Badge color={capability?.sandboxReady ? 'green' : 'gray'}>
              Linux {t(capability?.sandboxReady ? '就绪' : '未安装')}
            </Badge>
            <Badge color={capability?.androidToolchainReady ? 'green' : 'gray'}>
              Android SDK {t(capability?.androidToolchainReady ? '就绪' : '未安装')}
            </Badge>
            <Badge variant="light">{capability?.abi || t('检测中')}</Badge>
            {freeGb && (
              <Badge variant="light" className="coding-tabular">
                {t('{{gb}} GB 可用', { gb: freeGb })}
              </Badge>
            )}
          </Group>
          {(!capability?.sandboxReady || !capability?.androidToolchainReady) && (
            <Button
              className="coding-environment-action"
              mt="sm"
              size="xs"
              variant="light"
              leftSection={<IconSettings size={15} />}
              onClick={() => void navigate({ to: '/settings/developer-environment' })}
            >
              {t('配置开发环境')}
            </Button>
          )}
        </Box>

        <Group grow align="stretch" className="coding-home-actions">
          <Button
            className="coding-home-action coding-home-action-primary"
            h={52}
            leftSection={<IconCode size={20} />}
            onClick={() => openWizard()}
          >
            {t('新建项目')}
          </Button>
          <Button
            className="coding-home-action coding-home-action-secondary"
            h={52}
            variant="light"
            leftSection={<IconFolderOpen size={20} />}
            loading={busy === 'import'}
            onClick={() => void importProject()}
          >
            {t('导入目录')}
          </Button>
        </Group>

        <section className="coding-recent-projects">
          <Group justify="space-between" align="center" mb="sm" gap="xs">
            <Text fw={700}>{t('最近项目')}</Text>
            {projects.length > 0 && (
              <Badge variant="light" color="gray" className="coding-tabular">
                {projects.length}
              </Badge>
            )}
          </Group>

          {projects.length > 0 && (
            <Stack gap="xs" mb="sm" className="coding-home-filter-bar">
              <TextInput
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.currentTarget.value)}
                placeholder={String(t('搜索项目名称或目标'))}
                leftSection={<IconSearch size={16} />}
                rightSection={
                  searchQuery ? (
                    <ActionIcon
                      size={36}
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
              <div className="coding-filter-pills" role="group" aria-label={String(t('目标'))}>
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
            </Stack>
          )}

          <Stack gap="sm">
            {projects.length === 0 && (
              <Box className="coding-empty-state">
                <IconFolderOpen aria-hidden="true" size={20} />
                <Text c="dimmed" size="sm">
                  {t('还没有开发项目。')}
                </Text>
              </Box>
            )}
            {projects.length > 0 && filteredProjects.length === 0 && (
              <Box className="coding-empty-state coding-empty-state-filter">
                <IconSearch aria-hidden="true" size={18} />
                <Text c="dimmed" size="sm" style={{ flex: 1 }}>
                  {t('未找到匹配的项目。')}
                </Text>
                <Button
                  size="compact-sm"
                  variant="subtle"
                  onClick={() => {
                    setSearchQuery('')
                    setCategoryFilter('all')
                  }}
                >
                  {t('清除筛选')}
                </Button>
              </Box>
            )}
            {filteredProjects.map((project) => {
              const meta = projectMetaMap[project.id]
              const profile = getBuildTargetProfile(project.targetId)
              const kind = targetBadgeKind(project.targetId)
              const statusTone =
                project.status === 'building'
                  ? 'building'
                  : project.status === 'failed' || meta?.lastBuildState === 'failed'
                    ? 'failed'
                    : meta?.pendingChanges
                      ? 'changing'
                      : 'ready'
              return (
                <div className="coding-project-item" key={project.id}>
                  <button
                    type="button"
                    className="coding-project-row"
                    onClick={() => void navigate({ to: '/develop/$projectId', params: { projectId: project.id } })}
                  >
                    <div className="coding-target-icon" data-target-kind={kind} aria-hidden="true">
                      <TargetIcon targetId={project.targetId} size={20} />
                    </div>
                    <span className="coding-project-row-copy">
                      <span className="coding-project-row-title">
                        <strong>{project.name}</strong>
                        <i className="coding-status-dot" data-tone={statusTone} aria-hidden="true" />
                      </span>
                      <small className="coding-tabular">
                        {profile.label} · {formatRelativeTime(project.updatedAt, t)}
                      </small>
                    </span>
                    <div className="coding-project-row-badges">
                      {meta && meta.pendingChanges > 0 ? (
                        <Badge size="xs" variant="light" color="yellow" className="coding-tabular">
                          {t('{{count}} 项待审', { count: meta.pendingChanges })}
                        </Badge>
                      ) : project.dirtyExternalSync ? (
                        <Badge size="xs" variant="light" color="yellow">
                          {t('待同步')}
                        </Badge>
                      ) : (
                        <Badge size="xs" variant="light">
                          {t(supportLabelKey(project.supportLevel))}
                        </Badge>
                      )}
                    </div>
                  </button>
                  <ActionIcon
                    className="coding-project-delete"
                    size={44}
                    variant="subtle"
                    color="red"
                    aria-label={String(t('删除 {{name}}', { name: project.name }))}
                    onClick={() => setDeleteTarget(project)}
                  >
                    <IconTrash size={17} />
                  </ActionIcon>
                </div>
              )
            })}
          </Stack>
        </section>

        <section className="coding-template-gallery">
          <div className="coding-section-heading">
            <Text fw={700}>{t('模板画廊')}</Text>
            <Text size="xs" c="dimmed">
              {t('一键选择起点模板，立刻开启本地开发。')}
            </Text>
          </div>
          <div className="coding-template-grid">
            {CODING_TEMPLATE_GALLERY.map((template) => {
              const kind = targetBadgeKind(template.targetId)
              const blockedBySdk = Boolean(
                template.requiresAndroidSdk && capability && !capability.androidToolchainReady
              )
              return (
                <button
                  key={template.id}
                  type="button"
                  className="coding-template-card"
                  onClick={() => openWizard(template)}
                >
                  <div className="coding-template-card-head">
                    <div className="coding-target-icon" data-target-kind={kind} aria-hidden="true">
                      <TargetIcon targetId={template.targetId} size={18} />
                    </div>
                    <Badge size="xs" variant="light" color={blockedBySdk ? 'gray' : 'chatbox-brand'}>
                      {template.badge}
                    </Badge>
                  </div>
                  <strong>{t(template.titleKey)}</strong>
                  <p>{t(template.descriptionKey)}</p>
                </button>
              )
            })}
          </div>
        </section>
      </Stack>

      <AdaptiveModal
        className="coding-create-modal"
        opened={opened}
        onClose={() => setOpened(false)}
        title={t('新建开发项目')}
        centered
      >
        <Stack gap="md">
          <Group justify="space-between" align="center" gap="xs" className="coding-create-step-banner">
            <Text size="sm" fw={650}>
              {wizardStep === 0 ? t('目标与项目') : t('环境检查与确认')}
            </Text>
            <Badge variant="light" color="chatbox-brand" className="coding-tabular">
              {wizardStep + 1} / 2
            </Badge>
          </Group>
          {wizardStep === 0 ? (
            <Stack gap="sm">
              <SegmentedControl
                value={targetId}
                onChange={(value) => {
                  const nextTarget = value as BuildTargetId
                  setTargetId(nextTarget)
                  const match = CODING_TEMPLATE_GALLERY.find((item) => item.targetId === nextTarget)
                  setSelectedTemplateId(match?.id)
                }}
                data={CREATE_TARGETS.map((id) => ({
                  value: id,
                  label: getBuildTargetProfile(id).label.replace(' Android APK', ''),
                }))}
                fullWidth
                orientation="vertical"
              />
              <Text size="xs" c="dimmed">
                {t('固定模板 {{templateId}}，创建后立即执行最小构建。', {
                  templateId: resolvedTemplateLabel,
                })}
              </Text>
              <TextInput label={t('项目名称')} value={name} onChange={(event) => setName(event.currentTarget.value)} />
              {targetId.startsWith('android') && (
                <TextInput
                  label={t('Android 包名')}
                  value={packageName}
                  onChange={(event) => setPackageName(event.currentTarget.value)}
                  error={!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(packageName) ? t('请输入有效包名') : undefined}
                />
              )}
            </Stack>
          ) : checkingPreflight ? (
            <Group justify="center" py="xl">
              <Loader size="sm" />
              <Text size="sm">{t('正在检查 ABI、工具链与可用空间')}</Text>
            </Group>
          ) : (
            <Stack gap="sm">
              <Group gap="xs">
                <Badge color={capability?.sandboxReady ? 'green' : 'red'}>
                  Linux {t(capability?.sandboxReady ? '就绪' : '未就绪')}
                </Badge>
                {targetId.startsWith('android') && (
                  <Badge color={capability?.androidToolchainReady ? 'green' : 'red'}>
                    Android SDK {t(capability?.androidToolchainReady ? '就绪' : '未就绪')}
                  </Badge>
                )}
              </Group>
              <Alert color={targetId === 'android-kotlin' ? 'yellow' : 'chatbox-brand'}>
                {t('预计额外下载 {{download}}；最低可用空间 {{minimum}} GB，建议 {{recommended}} GB。', {
                  download: targetId.startsWith('android')
                    ? capability?.androidToolchainReady
                      ? '0 MB'
                      : t('约 2 GB')
                    : capability?.sandboxReady
                      ? '0 MB'
                      : t('约 250 MB'),
                  minimum: Math.round(selectedProfile.minimumFreeBytes / 1024 ** 3),
                  recommended: Math.round(selectedProfile.recommendedFreeBytes / 1024 ** 3),
                })}
              </Alert>
              {(!capability?.sandboxReady || (targetId.startsWith('android') && !capability?.androidToolchainReady)) && (
                <Button
                  size="xs"
                  variant="light"
                  leftSection={<IconSettings size={15} />}
                  onClick={() => {
                    setOpened(false)
                    void navigate({ to: '/settings/developer-environment' })
                  }}
                >
                  {t('配置开发环境')}
                </Button>
              )}
              <Text size="sm" c="dimmed">
                {t(
                  '将创建 {{target}} 项目“{{name}}”，写入应用私有工作区并启动首次构建。依赖下载和构建命令会单独请求确认。',
                  { target: selectedProfile.label, name: name.trim() }
                )}
              </Text>
              {error && (
                <Alert color="red" role="alert">
                  {error}
                </Alert>
              )}
            </Stack>
          )}
          <AdaptiveModal.Actions>
            {wizardStep === 0 ? (
              <Button variant="subtle" color="gray" onClick={() => setOpened(false)}>
                {t('取消')}
              </Button>
            ) : (
              <Button
                variant="subtle"
                color="gray"
                disabled={checkingPreflight || busy === 'create'}
                onClick={() => setWizardStep(0)}
              >
                {t('上一步')}
              </Button>
            )}
            {wizardStep === 0 ? (
              <Button disabled={isStepZeroInvalid} onClick={() => void proceedToConfirm()}>
                {t('下一步')}
              </Button>
            ) : (
              <Button loading={busy === 'create'} disabled={checkingPreflight} onClick={() => void create()}>
                {t('确认创建')}
              </Button>
            )}
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>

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

function ConversationView({
  taskId,
  hasFailedBuild,
  queuedPrompt,
  onConsumeQueuedPrompt,
  onRequestBuildErrorPrompt,
  onSwitchTab,
}: {
  taskId: string
  hasFailedBuild: boolean
  queuedPrompt: QueuedAiPrompt | null
  onConsumeQueuedPrompt: () => void
  onRequestBuildErrorPrompt: () => Promise<string>
  onSwitchTab: (tab: 'conversation' | 'project' | 'changes' | 'run') => void
}) {
  const { t } = useTranslation()
  const { data: session } = useTaskSessionRecord(taskId)
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')
  const scrollAreaRef = useRef<HTMLDivElement>(null)
  const shouldAutoScrollRef = useRef(true)
  const lastConsumedPromptIdRef = useRef('')

  useEffect(() => {
    const viewport = scrollAreaRef.current?.querySelector('.mantine-ScrollArea-viewport')
    if (!viewport) return
    const onScroll = () => {
      shouldAutoScrollRef.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 80
    }
    viewport.addEventListener('scroll', onScroll, { passive: true })
    return () => viewport.removeEventListener('scroll', onScroll)
  }, [])

  const messages = session?.messages ?? []
  const lastMessage = messages[messages.length - 1]
  const isStreaming = Boolean(messages.some((item) => item.generating))
  const scrollTrigger = `${messages.length}:${lastMessage?.id ?? ''}:${lastMessage ? getMessageText(lastMessage).length : 0}:${lastMessage?.error ?? ''}:${lastMessage?.contentParts?.length ?? 0}`

  useEffect(() => {
    if (!scrollTrigger || !shouldAutoScrollRef.current) return
    requestAnimationFrame(() => {
      const viewport = scrollAreaRef.current?.querySelector('.mantine-ScrollArea-viewport')
      if (viewport && shouldAutoScrollRef.current) {
        viewport.scrollTop = viewport.scrollHeight
      }
    })
  }, [scrollTrigger])

  const dispatchText = useCallback(
    async (rawText: string) => {
      const trimmed = rawText.trim()
      if (!trimmed || sending || isStreaming) return
      setSending(true)
      setSendError('')
      shouldAutoScrollRef.current = true
      const message = createMessage('user', trimmed)
      setInput('')
      try {
        await submitTaskMessage(taskId, message, { needGenerating: true })
      } catch (reason) {
        setInput(trimmed)
        setSendError(formatCodingError(reason, t) || String(t('发送失败，请重试。')))
      } finally {
        setSending(false)
      }
    },
    [isStreaming, sending, t, taskId]
  )

  const handleStopGeneration = useCallback(async () => {
    await cancelTaskGeneration(taskId).catch(() => undefined)
  }, [taskId])

  useEffect(() => {
    if (!queuedPrompt || queuedPrompt.id === lastConsumedPromptIdRef.current) return
    lastConsumedPromptIdRef.current = queuedPrompt.id
    onConsumeQueuedPrompt()
    if (queuedPrompt.autoSend && !sending && !isStreaming) {
      void dispatchText(queuedPrompt.text)
    } else {
      setInput(queuedPrompt.text)
    }
  }, [dispatchText, isStreaming, onConsumeQueuedPrompt, queuedPrompt, sending])

  const quickPrompts = useMemo(
    () => [
      {
        id: 'fix-build',
        label: String(t('修复构建报错')),
        highlight: hasFailedBuild,
        action: async () => {
          const prompt = await onRequestBuildErrorPrompt()
          setInput(prompt)
        },
      },
      {
        id: 'mobile-fit',
        label: String(t('优化移动端适配')),
        highlight: false,
        action: async () => {
          setInput(String(t('请检查当前项目的移动端响应式布局、触控目标和深浅色适配，并提出最小改动方案。')))
        },
      },
      {
        id: 'unit-tests',
        label: String(t('补充单元测试')),
        highlight: false,
        action: async () => {
          setInput(String(t('请为当前项目的核心逻辑补充简洁可靠的单元测试，并说明运行方式。')))
        },
      },
      {
        id: 'explain-structure',
        label: String(t('解释项目结构')),
        highlight: false,
        action: async () => {
          setInput(String(t('请概览当前项目的目录结构、入口文件、依赖与构建流程。')))
        },
      },
    ],
    [hasFailedBuild, onRequestBuildErrorPrompt, t]
  )

  return (
    <Stack className="coding-pane" gap="xs">
      {isStreaming && (
        <div className="coding-stream-status" role="status">
          <span className="coding-status-dot" data-tone="building" aria-hidden="true" />
          <Text size="xs" fw={600}>
            {t('AI 正在编写与分析…')}
          </Text>
          <Button
            size="compact-xs"
            variant="subtle"
            color="red"
            leftSection={<IconPlayerStop size={13} />}
            onClick={() => void handleStopGeneration()}
          >
            {t('停止')}
          </Button>
        </div>
      )}

      <ScrollArea flex={1} ref={scrollAreaRef} className="coding-chat-scroll">
        <Stack gap="sm" pb="xs">
          {!messages.length && (
            <Box className="coding-chat-empty">
              <IconRobot size={24} aria-hidden="true" />
              <Text c="dimmed" size="sm" ta="center">
                {t('开始与 Agent 对话，描述你要实现的功能。')}
              </Text>
            </Box>
          )}
          {messages.map((message, msgIndex) => {
            const text = getMessageText(message, true, false)
            const reasoningParts = (message.contentParts || []).filter((part) => part.type === 'reasoning')
            const toolCallParts = (message.contentParts || []).filter(
              (part): part is MessageToolCallPart => part.type === 'tool-call'
            )
            const previousUserMessage =
              message.role === 'assistant'
                ? messages
                    .slice(0, msgIndex)
                    .reverse()
                    .find((candidate) => candidate.role === 'user')
                : undefined
            return (
              <Box key={message.id} className="coding-message" data-role={message.role}>
                <div className="coding-message-meta">
                  <span>{message.role === 'user' ? t('你') : t('AI 编程助手')}</span>
                  {message.generating && <span className="coding-message-live-dot" aria-hidden="true" />}
                </div>

                {reasoningParts.length > 0 && (
                  <details className="coding-reasoning-details">
                    <summary>{t('思考过程')}</summary>
                    <div className="coding-reasoning-body">
                      {reasoningParts.map((part, idx) => (
                        <Text key={`${message.id}-r-${idx}`} size="xs" c="dimmed" style={{ whiteSpace: 'pre-wrap' }}>
                          {part.text}
                        </Text>
                      ))}
                    </div>
                  </details>
                )}

                {toolCallParts.length > 0 && (
                  <div className="coding-tool-chips">
                    {toolCallParts.map((part) => {
                      const info = toolCallDisplayLabel(part, t)
                      const tone = part.state === 'error' ? 'failed' : part.state === 'result' ? 'ready' : 'building'
                      const stateLabel =
                        part.state === 'error' ? t('执行出错') : part.state === 'result' ? t('已完成') : t('执行中')
                      return (
                        <div key={part.toolCallId} className="coding-tool-chip" data-tone={tone}>
                          <i className="coding-status-dot" data-tone={tone} aria-hidden="true" />
                          <span className="coding-tool-chip-name">{info.label}</span>
                          <span className="coding-tool-chip-state">{stateLabel}</span>
                          {info.actionTab && info.actionLabelKey && part.state === 'result' && (
                            <button
                              type="button"
                              className="coding-tool-chip-link"
                              onClick={() => {
                                if (info.actionTab) onSwitchTab(info.actionTab)
                              }}
                            >
                              {t(info.actionLabelKey)}
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {text ? (
                  message.role === 'assistant' ? (
                    <div className="coding-message-markdown">
                      <Markdown uniqueId={message.id} generating={Boolean(message.generating)}>
                        {text}
                      </Markdown>
                    </div>
                  ) : (
                    <Text size="sm" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                      {text}
                    </Text>
                  )
                ) : message.generating ? (
                  <Text size="sm" c="dimmed">
                    {t('正在工作...')}
                  </Text>
                ) : null}

                {message.error && (
                  <Alert color="red" role="alert" mt="xs" className="coding-message-error">
                    <Group justify="space-between" align="center" gap="xs" wrap="wrap">
                      <Text size="xs" style={{ flex: '1 1 160px', minWidth: 0, overflowWrap: 'anywhere' }}>
                        {message.error}
                      </Text>
                      {previousUserMessage && !isStreaming && (
                        <Button
                          size="compact-xs"
                          variant="light"
                          color="red"
                          onClick={() => void dispatchText(getMessageText(previousUserMessage, true, false))}
                        >
                          {t('重试')}
                        </Button>
                      )}
                    </Group>
                  </Alert>
                )}

                <MessageProjectCards message={message} sessionName={session?.name} />
              </Box>
            )
          })}
        </Stack>
      </ScrollArea>

      <div className="coding-prompt-chips" role="group" aria-label={String(t('AI 编程'))}>
        {quickPrompts.map((chip) => (
          <button
            key={chip.id}
            type="button"
            className="coding-prompt-chip"
            data-highlight={chip.highlight ? 'true' : 'false'}
            onClick={() => void chip.action()}
          >
            {chip.highlight && <IconWand size={13} aria-hidden="true" />}
            <span>{chip.label}</span>
          </button>
        ))}
      </div>

      {sendError && (
        <Alert color="red" role="alert" className="coding-inline-alert">
          <Group justify="space-between" align="center" gap="xs" wrap="nowrap">
            <Text size="xs" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              {sendError}
            </Text>
            <Button
              size="compact-xs"
              variant="light"
              color="red"
              disabled={!input.trim() || sending || isStreaming}
              onClick={() => void dispatchText(input)}
            >
              {t('重试')}
            </Button>
          </Group>
        </Alert>
      )}

      <Group align="flex-end" wrap="nowrap" gap="xs" className="coding-composer-row">
        <Textarea
          flex={1}
          style={{ minWidth: 0 }}
          className="coding-composer-input"
          autosize
          minRows={2}
          maxRows={5}
          placeholder={String(t('描述要实现或修改的内容'))}
          value={input}
          onChange={(event) => setInput(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void dispatchText(input)
              return
            }
            if (event.key === 'Enter' && !event.shiftKey && !isTouchDeviceViewport()) {
              event.preventDefault()
              void dispatchText(input)
            }
          }}
        />
        {isStreaming ? (
          <Button
            aria-label={String(t('停止生成'))}
            color="red"
            variant="light"
            px="sm"
            style={{ minHeight: 44, minWidth: 44, flexShrink: 0 }}
            onClick={() => void handleStopGeneration()}
          >
            <IconPlayerStop size={19} />
          </Button>
        ) : (
          <Button
            aria-label={String(t('发送'))}
            px="sm"
            style={{ minHeight: 44, minWidth: 44, flexShrink: 0 }}
            loading={sending}
            disabled={!input.trim()}
            onClick={() => void dispatchText(input)}
          >
            <IconSend size={19} />
          </Button>
        )}
      </Group>
    </Stack>
  )
}

function ProjectView({
  project,
  onDirtyChange,
  onEditingChange,
}: {
  project: CodingProjectRecord
  onDirtyChange: (dirty: boolean) => void
  onEditingChange: (editing: boolean) => void
}) {
  const { t } = useTranslation()
  const [treeEntries, setTreeEntries] = useState<Record<string, DirectoryEntry[]>>({})
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({})
  const [flatFiles, setFlatFiles] = useState<string[]>([])
  const [listMode, setListMode] = useState<'tree' | 'flat'>('flat')
  const [listError, setListError] = useState('')
  const [fileFilter, setFileFilter] = useState('')
  const [explorerCollapsed, setExplorerCollapsed] = useState(false)
  const [selected, setSelected] = useState('')
  const [selectedIsBinary, setSelectedIsBinary] = useState(false)
  const [content, setContent] = useState('')
  const [savedContent, setSavedContent] = useState('')
  const [editing, setEditing] = useState(false)
  const [softWrap, setSoftWrap] = useState(false)
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null)
  const [pendingAction, setPendingAction] = useState<
    { kind: 'open'; path: string } | { kind: 'new-file' } | null
  >(null)
  const [newFileOpen, setNewFileOpen] = useState(false)
  const [newFilePath, setNewFilePath] = useState('')
  const [newFileError, setNewFileError] = useState('')
  const [creatingFile, setCreatingFile] = useState(false)
  const [deleteFileTarget, setDeleteFileTarget] = useState<string | null>(null)
  const [deletingFile, setDeletingFile] = useState(false)
  const gutterRef = useRef<HTMLDivElement>(null)
  const editorTextareaRef = useRef<HTMLTextAreaElement>(null)

  const isDirty = editing && content !== savedContent
  const isTouch = isTouchDeviceViewport()

  useEffect(() => {
    onDirtyChange(isDirty)
    return () => onDirtyChange(false)
  }, [isDirty, onDirtyChange])

  useEffect(() => {
    onEditingChange(editing)
    if (editing && typeof window !== 'undefined' && window.innerWidth <= 520) {
      setExplorerCollapsed(true)
    }
    return () => onEditingChange(false)
  }, [editing, onEditingChange])

  const loadDirectory = useCallback(
    async (dirPath: string): Promise<DirectoryEntry[] | null> => {
      if (typeof platform.sandboxLs !== 'function') return null
      const result = await platform.sandboxLs({ dirPath })
      if (!result?.success) {
        setListError(result?.error || String(t('文件列表加载失败。')))
        return null
      }
      const parsed = parseSandboxLsOutput(result.content || '', dirPath)
      setTreeEntries((prev) => ({ ...prev, [dirPath]: parsed }))
      return parsed
    },
    [t]
  )

  const refresh = useCallback(async () => {
    setListError('')
    await platform.sandboxInit?.({ workingDirectory: project.workspaceKey })
    if (typeof platform.sandboxLs === 'function') {
      const rootEntries = await loadDirectory('.')
      if (rootEntries !== null) {
        setListMode('tree')
        setExpandedDirs({})
        // Also warm flat list in background when small/pruned so instant search works cleanly.
        const findResult = await platform.sandboxFind?.({ dirPath: '.', pattern: '*' }).catch(() => null)
        if (findResult?.success) {
          setFlatFiles(
            (findResult.content || '')
              .split('\n')
              .map((item) => item.trim().replace(/^\.\//, ''))
              .filter(Boolean)
              .sort((a, b) => a.localeCompare(b))
              .slice(0, 1000)
          )
        }
        return
      }
    }
    const result = await platform.sandboxFind?.({ dirPath: '.', pattern: '*' })
    if (result && !result.success) {
      setListError(result.error || String(t('文件列表加载失败。')))
      setFlatFiles([])
      return
    }
    setListMode('flat')
    setFlatFiles(
      result?.success
        ? (result.content || '')
            .split('\n')
            .map((item) => item.trim().replace(/^\.\//, ''))
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b))
            .slice(0, 1000)
        : []
    )
  }, [loadDirectory, project.workspaceKey, t])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const toggleDirectory = async (dirPath: string) => {
    const nextOpen = !expandedDirs[dirPath]
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: nextOpen }))
    if (nextOpen && !treeEntries[dirPath]) {
      await platform.sandboxInit?.({ workingDirectory: project.workspaceKey })
      await loadDirectory(dirPath)
    }
  }

  const filteredFiles = useMemo(() => {
    const query = fileFilter.trim().toLowerCase()
    if (!query) return flatFiles
    return flatFiles.filter((path) => path.toLowerCase().includes(query))
  }, [fileFilter, flatFiles])

  const openFileNow = useCallback(
    async (path: string, startEditing = false) => {
      if (isBinaryFilePath(path)) {
        setSelected(path)
        setSelectedIsBinary(true)
        setContent('')
        setSavedContent('')
        setEditing(false)
        setFeedback(null)
        return
      }
      try {
        await platform.sandboxInit?.({ workingDirectory: project.workspaceKey })
        const result = await platform.sandboxRead?.({ filePath: path })
        if (result && !result.success) {
          if (result.error === 'sandbox_binary_file') {
            setSelected(path)
            setSelectedIsBinary(true)
            setContent('')
            setSavedContent('')
            setEditing(false)
            setFeedback(null)
            return
          }
          throw new Error(formatCodingError(result.error, t) || String(t('读取文件失败。')))
        }
        const text = result?.content || ''
        setSelected(path)
        setSelectedIsBinary(false)
        setContent(text)
        setSavedContent(text)
        setEditing(startEditing)
        setFeedback(null)
      } catch (reason) {
        setFeedback({
          kind: 'error',
          text: reason instanceof Error && reason.message ? reason.message : String(t('读取文件失败。')),
        })
      }
    },
    [project.workspaceKey, t]
  )

  const requestOpen = (path: string) => {
    if (path === selected) return
    if (isDirty) {
      setPendingAction({ kind: 'open', path })
      return
    }
    void openFileNow(path)
  }

  const requestNewFile = () => {
    if (isDirty) {
      setPendingAction({ kind: 'new-file' })
      return
    }
    setNewFileError('')
    setNewFileOpen(true)
  }

  const save = useCallback(async () => {
    if (!selected || selectedIsBinary || saving) return
    setSaving(true)
    setFeedback(null)
    try {
      await platform.sandboxInit?.({ workingDirectory: project.workspaceKey })
      const result = await platform.sandboxWrite?.({ filePath: selected, content })
      if (!result?.success) throw new Error(result?.error || String(t('文件保存失败。')))
      if (project.source.kind === 'saf') {
        await codingProjectStorage.put('projects', { ...project, dirtyExternalSync: true, updatedAt: Date.now() })
      }
      setSavedContent(content)
      setEditing(false)
      setFeedback({ kind: 'ok', text: String(t('文件已保存。')) })
    } catch (reason) {
      setFeedback({
        kind: 'error',
        text: reason instanceof Error && reason.message ? reason.message : String(t('文件保存失败。')),
      })
    } finally {
      setSaving(false)
    }
  }, [content, project, saving, selected, selectedIsBinary, t])

  const handleCreateFile = async () => {
    const raw = newFilePath.trim()
    let validated = ''
    try {
      validated = validateWorkspaceRelativePath(raw)
    } catch {
      setNewFileError(String(t('请输入合法的相对文件路径（不能包含 .. 或以 / 开头）。')))
      return
    }
    setCreatingFile(true)
    setNewFileError('')
    try {
      await platform.sandboxInit?.({ workingDirectory: project.workspaceKey })
      const result = await platform.sandboxWrite?.({ filePath: validated, content: '' })
      if (!result?.success) throw new Error(result?.error || String(t('创建文件失败。')))
      if (project.source.kind === 'saf') {
        await codingProjectStorage.put('projects', { ...project, dirtyExternalSync: true, updatedAt: Date.now() })
      }
      setNewFileOpen(false)
      setNewFilePath('')
      await refresh()
      await openFileNow(validated, true)
      setFeedback({ kind: 'ok', text: String(t('文件已创建。')) })
    } catch (reason) {
      setNewFileError(reason instanceof Error && reason.message ? reason.message : String(t('创建文件失败。')))
    } finally {
      setCreatingFile(false)
    }
  }

  const handleDeleteFile = async () => {
    const target = deleteFileTarget
    if (!target) return
    setDeletingFile(true)
    try {
      await platform.sandboxInit?.({ workingDirectory: project.workspaceKey })
      const result = await platform.sandboxDelete?.({ filePath: target })
      if (!result?.success) throw new Error(result?.error || String(t('删除文件失败。')))
      if (project.source.kind === 'saf') {
        await codingProjectStorage.put('projects', { ...project, dirtyExternalSync: true, updatedAt: Date.now() })
      }
      setDeleteFileTarget(null)
      if (selected === target) {
        setSelected('')
        setSelectedIsBinary(false)
        setContent('')
        setSavedContent('')
        setEditing(false)
      }
      await refresh()
      setFeedback({ kind: 'ok', text: String(t('文件已删除。')) })
    } catch (reason) {
      setFeedback({
        kind: 'error',
        text: reason instanceof Error && reason.message ? reason.message : String(t('删除文件失败。')),
      })
      setDeleteFileTarget(null)
    } finally {
      setDeletingFile(false)
    }
  }

  const handleCopyContent = async () => {
    const ok = await copyTextToClipboard(content)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } else {
      setFeedback({ kind: 'error', text: String(t('复制失败。')) })
    }
  }

  const insertSnippet = useCallback((snippet: string) => {
    const el = editorTextareaRef.current
    if (!el) {
      setContent((prev) => prev + snippet)
      return
    }
    const start = el.selectionStart ?? content.length
    const end = el.selectionEnd ?? content.length
    const pairCenterOffset = snippet === '{ }' || snippet === '( )' || snippet === '[ ]' ? 1 : snippet.length
    const inserted = snippet === '{ }' ? '{}' : snippet === '( )' ? '()' : snippet === '[ ]' ? '[]' : snippet
    const next = content.slice(0, start) + inserted + content.slice(end)
    setContent(next)
    const caret = start + pairCenterOffset
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(caret, caret)
    })
  }, [content])

  const handleEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault()
      if (editing) void save()
      return
    }
    if (event.key === 'Tab') {
      event.preventDefault()
      insertSnippet('  ')
      return
    }
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      const el = event.currentTarget
      const start = el.selectionStart ?? 0
      const end = el.selectionEnd ?? 0
      const lineStart = content.lastIndexOf('\n', start - 1) + 1
      const currentLine = content.slice(lineStart, start)
      const baseIndent = currentLine.match(/^\s*/)?.[0] || ''
      const extraIndent = /[{:(\[]\s*$/.test(currentLine) ? '  ' : ''
      const insertion = `\n${baseIndent}${extraIndent}`
      event.preventDefault()
      const next = content.slice(0, start) + insertion + content.slice(end)
      setContent(next)
      const caret = start + insertion.length
      requestAnimationFrame(() => {
        el.setSelectionRange(caret, caret)
      })
    }
  }

  const renderTreeLevel = (dirPath: string, depth: number): ReactNode[] => {
    const entries = treeEntries[dirPath] || []
    const rows: ReactNode[] = []
    for (const entry of entries) {
      if (entry.isDir) {
        const isOpen = Boolean(expandedDirs[entry.path])
        rows.push(
          <button
            type="button"
            key={`dir:${entry.path}`}
            className="coding-tree-dir-row"
            style={{ paddingLeft: 9 + depth * 14 }}
            aria-expanded={isOpen}
            onClick={() => void toggleDirectory(entry.path)}
          >
            {isOpen ? (
              <IconChevronDown size={14} aria-hidden="true" />
            ) : (
              <IconChevronRight size={14} aria-hidden="true" />
            )}
            <IconFolderOpen size={14} aria-hidden="true" />
            <span>{entry.name}</span>
          </button>
        )
        if (isOpen) {
          rows.push(...renderTreeLevel(entry.path, depth + 1))
        }
      } else {
        const lang = detectFileLanguage(entry.path)
        rows.push(
          <button
            type="button"
            key={`file:${entry.path}`}
            style={{ paddingLeft: 12 + depth * 14 }}
            data-active={selected === entry.path ? 'true' : 'false'}
            onClick={() => requestOpen(entry.path)}
          >
            <IconFile size={14} aria-hidden="true" />
            <span>{entry.name}</span>
            <small className="coding-file-ext">{lang.ext}</small>
          </button>
        )
      }
    }
    return rows
  }

  const codeLines = useMemo(() => content.split('\n'), [content])
  const visibleReadonlyLines = useMemo(
    () => (codeLines.length > MAX_READONLY_RENDER_LINES ? codeLines.slice(0, MAX_READONLY_RENDER_LINES) : codeLines),
    [codeLines]
  )
  const language = selected ? detectFileLanguage(selected) : null
  const rootEntriesCount = listMode === 'tree' ? (treeEntries['.']?.length ?? 0) : flatFiles.length
  const totalCountBadge = flatFiles.length > 0 ? flatFiles.length : rootEntriesCount
  const showFlatSearchList = Boolean(fileFilter.trim()) || listMode === 'flat'

  return (
    <div className="coding-project-pane" data-explorer-collapsed={explorerCollapsed ? 'true' : 'false'}>
      <aside className="coding-explorer-pane">
        <Group justify="space-between" p="xs" gap="xs" wrap="nowrap" className="coding-explorer-header">
          <Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
            <ActionIcon
              size={36}
              variant="subtle"
              aria-label={String(t(explorerCollapsed ? '展开文件栏' : '收起文件栏'))}
              onClick={() => setExplorerCollapsed((prev) => !prev)}
            >
              {explorerCollapsed ? <IconChevronRight size={16} /> : <IconChevronDown size={16} />}
            </ActionIcon>
            <Text fw={700} size="sm" truncate>
              {t('项目文件')}
            </Text>
            <Badge size="xs" variant="light" color="gray" className="coding-tabular">
              {totalCountBadge}
            </Badge>
          </Group>
          <Group gap={2} wrap="nowrap">
            <ActionIcon
              size={36}
              variant="subtle"
              aria-label={String(t('新建文件'))}
              onClick={requestNewFile}
            >
              <IconPlus size={16} />
            </ActionIcon>
            <ActionIcon
              size={36}
              variant="subtle"
              aria-label={String(t('刷新文件列表'))}
              onClick={() => void refresh()}
            >
              <IconRefresh size={16} />
            </ActionIcon>
          </Group>
        </Group>

        {!explorerCollapsed && (
          <>
            {totalCountBadge > 0 && (
              <div className="coding-explorer-search">
                <TextInput
                  size="xs"
                  value={fileFilter}
                  onChange={(event) => setFileFilter(event.currentTarget.value)}
                  placeholder={String(t('筛选文件'))}
                  leftSection={<IconSearch size={13} />}
                  rightSection={
                    fileFilter ? (
                      <ActionIcon
                        size={26}
                        variant="subtle"
                        color="gray"
                        aria-label={String(t('清除搜索'))}
                        onClick={() => setFileFilter('')}
                      >
                        <IconX size={12} />
                      </ActionIcon>
                    ) : null
                  }
                />
              </div>
            )}

            <div className="coding-explorer-list">
              {listError ? (
                <Text size="xs" c="red" px="xs" pb="sm" role="alert">
                  {listError}
                </Text>
              ) : showFlatSearchList ? (
                flatFiles.length === 0 ? (
                  <Text size="xs" c="dimmed" px="xs" pb="sm">
                    {t('暂无文件。')}
                  </Text>
                ) : filteredFiles.length === 0 ? (
                  <Text size="xs" c="dimmed" px="xs" pb="sm">
                    {t('没有匹配的文件。')}
                  </Text>
                ) : (
                  filteredFiles.map((path) => {
                    const lang = detectFileLanguage(path)
                    return (
                      <button
                        type="button"
                        key={path}
                        data-active={selected === path ? 'true' : 'false'}
                        onClick={() => requestOpen(path)}
                      >
                        <IconFile size={14} aria-hidden="true" />
                        <span>{path}</span>
                        <small className="coding-file-ext">{lang.ext}</small>
                      </button>
                    )
                  })
                )
              ) : rootEntriesCount === 0 ? (
                <Text size="xs" c="dimmed" px="xs" pb="sm">
                  {t('暂无文件。')}
                </Text>
              ) : (
                renderTreeLevel('.', 0)
              )}
            </div>
          </>
        )}
      </aside>

      <section className="coding-editor-pane">
        {selected ? (
          <Stack h="100%" gap="xs" className="coding-editor-stack">
            <div className="coding-editor-toolbar">
              <div className="coding-editor-file-meta">
                <div className="coding-editor-path-row">
                  {isDirty && <span className="coding-dirty-dot" title={String(t('未保存'))} aria-hidden="true" />}
                  <Text fw={700} size="sm" className="coding-editor-path">
                    {selected}
                  </Text>
                  {language && (
                    <Badge size="xs" variant="light">
                      {language.label}
                    </Badge>
                  )}
                  {isDirty && (
                    <Badge size="xs" variant="light" color="yellow">
                      {t('未保存')}
                    </Badge>
                  )}
                </div>
                {!selectedIsBinary && (
                  <Text size="xs" c="dimmed" className="coding-tabular">
                    {t('{{lines}} 行 · {{chars}} 字符', { lines: codeLines.length, chars: content.length })}
                    {editing && !isTouch ? ` · ${t('快捷键 Ctrl/Cmd + S 保存')}` : ''}
                  </Text>
                )}
              </div>
              <Group gap={6} wrap="wrap" className="coding-editor-actions">
                {!selectedIsBinary && (
                  <>
                    <Button
                      size="compact-xs"
                      variant={softWrap ? 'light' : 'subtle'}
                      color={softWrap ? 'chatbox-brand' : 'gray'}
                      onClick={() => setSoftWrap((prev) => !prev)}
                    >
                      {t('自动换行')}
                    </Button>
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      color="gray"
                      leftSection={copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
                      onClick={() => void handleCopyContent()}
                    >
                      {t(copied ? '已复制' : '复制')}
                    </Button>
                  </>
                )}
                <ActionIcon
                  size={36}
                  variant="subtle"
                  color="red"
                  aria-label={String(t('删除文件'))}
                  onClick={() => setDeleteFileTarget(selected)}
                >
                  <IconTrash size={15} />
                </ActionIcon>
                {!selectedIsBinary && editing && (
                  <Button
                    size="compact-sm"
                    variant="subtle"
                    color="gray"
                    disabled={saving}
                    onClick={() => {
                      setContent(savedContent)
                      setEditing(false)
                      setFeedback(null)
                    }}
                  >
                    {t(isDirty ? '撤销修改' : '取消')}
                  </Button>
                )}
                {!selectedIsBinary && (
                  <Button
                    size="compact-sm"
                    variant={editing ? 'filled' : 'light'}
                    loading={saving}
                    onClick={() => (editing ? void save() : setEditing(true))}
                  >
                    {t(editing ? '保存' : '编辑')}
                  </Button>
                )}
              </Group>
            </div>

            {feedback && (
              <Text
                size="xs"
                c={feedback.kind === 'error' ? 'red' : 'dimmed'}
                role={feedback.kind === 'error' ? 'alert' : 'status'}
              >
                {feedback.text}
              </Text>
            )}

            {selectedIsBinary ? (
              <Box className="coding-editor-empty">
                <IconArchive size={22} aria-hidden="true" />
                <Text size="sm" c="dimmed" ta="center">
                  {t('该文件为二进制格式，暂不支持在文本编辑器中打开或修改。')}
                </Text>
              </Box>
            ) : editing ? (
              <>
                <div className="coding-symbol-bar" role="toolbar" aria-label={String(t('插入缩进'))}>
                  <button type="button" className="coding-symbol-btn" onClick={() => insertSnippet('  ')}>
                    Tab
                  </button>
                  {MOBILE_SYMBOL_KEYS.map((symbol) => (
                    <button
                      key={symbol}
                      type="button"
                      className="coding-symbol-btn"
                      onClick={() => insertSnippet(symbol)}
                    >
                      {symbol}
                    </button>
                  ))}
                </div>
                <div className="coding-code-frame" data-wrap={softWrap ? 'true' : 'false'}>
                  {!softWrap && (
                    <div className="coding-code-gutter coding-tabular" ref={gutterRef} aria-hidden="true">
                      {codeLines.map((_, idx) => (
                        <span key={`ln-${idx + 1}`}>{idx + 1}</span>
                      ))}
                    </div>
                  )}
                  <textarea
                    ref={editorTextareaRef}
                    value={content}
                    onChange={(event) => setContent(event.currentTarget.value)}
                    onKeyDown={handleEditorKeyDown}
                    onScroll={(event) => {
                      if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop
                    }}
                    className="coding-code-textarea"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    wrap={softWrap ? 'soft' : 'off'}
                    aria-label={selected}
                  />
                </div>
              </>
            ) : (
              <>
                {codeLines.length > MAX_READONLY_RENDER_LINES && (
                  <Alert color="yellow" className="coding-inline-alert">
                    {t('文件较大（{{lines}} 行），仅预览前 {{limit}} 行以保持流畅。', {
                      lines: codeLines.length,
                      limit: MAX_READONLY_RENDER_LINES,
                    })}
                  </Alert>
                )}
                <div className="coding-code-readonly" data-wrap={softWrap ? 'true' : 'false'}>
                  {visibleReadonlyLines.map((line, idx) => (
                    <div className="coding-code-line" key={`ro-${idx + 1}`}>
                      <span className="coding-code-line-no coding-tabular" aria-hidden="true">
                        {idx + 1}
                      </span>
                      <span className="coding-code-line-text">{line || ' '}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </Stack>
        ) : (
          <Box className="coding-editor-empty">
            <IconCode size={22} aria-hidden="true" />
            <Text c="dimmed" size="sm">
              {t('选择一个文件查看内容。')}
            </Text>
            <Button size="compact-sm" variant="light" leftSection={<IconPlus size={15} />} onClick={requestNewFile}>
              {t('新建文件')}
            </Button>
          </Box>
        )}
      </section>

      <AdaptiveModal
        opened={newFileOpen}
        onClose={() => setNewFileOpen(false)}
        title={t('新建文件')}
        centered
        size="sm"
      >
        <Stack gap="sm">
          <TextInput
            label={t('文件路径')}
            placeholder={String(t('例如：src/utils.ts'))}
            value={newFilePath}
            onChange={(event) => {
              setNewFilePath(event.currentTarget.value)
              setNewFileError('')
            }}
            error={newFileError || undefined}
          />
          <AdaptiveModal.Actions>
            <Button variant="subtle" color="gray" onClick={() => setNewFileOpen(false)}>
              {t('取消')}
            </Button>
            <Button loading={creatingFile} disabled={!newFilePath.trim()} onClick={() => void handleCreateFile()}>
              {t('创建')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>

      <AdaptiveModal
        opened={Boolean(deleteFileTarget)}
        onClose={() => setDeleteFileTarget(null)}
        title={t('删除文件')}
        centered
        size="sm"
      >
        <Stack gap="sm">
          <Text size="sm">
            {t('确定要永久删除文件“{{path}}”吗？此操作无法撤销。', { path: deleteFileTarget ?? '' })}
          </Text>
          <AdaptiveModal.Actions>
            <Button variant="subtle" color="gray" onClick={() => setDeleteFileTarget(null)}>
              {t('取消')}
            </Button>
            <Button color="red" loading={deletingFile} onClick={() => void handleDeleteFile()}>
              {t('删除')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>

      <AdaptiveModal
        opened={Boolean(pendingAction)}
        onClose={() => setPendingAction(null)}
        title={t('有未保存的更改')}
        centered
        size="sm"
      >
        <Stack gap="sm">
          <Text size="sm">{t('当前文件有未保存的修改，切换文件将丢失这些修改。')}</Text>
          <AdaptiveModal.Actions>
            <Button variant="subtle" color="gray" onClick={() => setPendingAction(null)}>
              {t('继续编辑')}
            </Button>
            <Button
              color="red"
              onClick={() => {
                const action = pendingAction
                setPendingAction(null)
                if (!action) return
                if (action.kind === 'open') {
                  void openFileNow(action.path)
                } else {
                  setContent(savedContent)
                  setEditing(false)
                  setNewFileError('')
                  setNewFileOpen(true)
                }
              }}
            >
              {t('放弃修改并切换')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>
    </div>
  )
}

function OperationDiffCard({
  change,
  operation,
  diff,
  defaultCollapsed,
  project,
  busy,
  onRun,
}: {
  change: CodingChangeSet
  operation: CodingChangeOperation
  diff: UnifiedDiffResult
  defaultCollapsed: boolean
  project: CodingProjectRecord | null | undefined
  busy: string
  onRun: (key: string, action: () => Promise<unknown>) => Promise<void>
}) {
  const { t } = useTranslation()
  const [collapsed, setCollapsed] = useState(defaultCollapsed)
  const [showAllLines, setShowAllLines] = useState(false)
  const kindColor = operation.kind === 'create' ? 'green' : operation.kind === 'delete' ? 'red' : 'chatbox-brand'
  const renderedLines =
    !showAllLines && diff.lines.length > MAX_INITIAL_DIFF_LINES
      ? diff.lines.slice(0, MAX_INITIAL_DIFF_LINES)
      : diff.lines
  const hiddenLineCount = diff.lines.length - renderedLines.length

  return (
    <Box className="coding-diff-card" mt="sm">
      <div className="coding-diff-card-header">
        <button
          type="button"
          className="coding-diff-toggle"
          aria-expanded={!collapsed}
          aria-label={String(t(collapsed ? '展开 Diff' : '收起 Diff'))}
          onClick={() => setCollapsed((prev) => !prev)}
        >
          {collapsed ? (
            <IconChevronRight size={15} aria-hidden="true" />
          ) : (
            <IconChevronDown size={15} aria-hidden="true" />
          )}
          <Badge size="xs" variant="light" color={kindColor}>
            {t(operationKindLabelKey(operation.kind))}
          </Badge>
          <span className="coding-diff-filepath">{operation.path}</span>
        </button>
        <Group gap={6} wrap="nowrap" className="coding-diff-card-stats">
          <span className="coding-diff-stat-add coding-tabular">+{diff.added}</span>
          <span className="coding-diff-stat-del coding-tabular">-{diff.removed}</span>
          {change.state === 'pending' && project && (
            <Group gap={4} wrap="nowrap">
              <Button
                size="compact-xs"
                color="red"
                variant="subtle"
                loading={busy === `reject:${change.id}:${operation.path}`}
                disabled={Boolean(busy) && busy !== `reject:${change.id}:${operation.path}`}
                onClick={() =>
                  void onRun(`reject:${change.id}:${operation.path}`, () =>
                    rejectCodingChangeFiles(change, [operation.path])
                  )
                }
              >
                {t('拒绝')}
              </Button>
              <Button
                size="compact-xs"
                variant="light"
                loading={busy === `apply:${change.id}:${operation.path}`}
                disabled={Boolean(busy) && busy !== `apply:${change.id}:${operation.path}`}
                onClick={() =>
                  void onRun(`apply:${change.id}:${operation.path}`, () =>
                    applyCodingChangeSet(project, change, project.taskId, [operation.path])
                  )
                }
              >
                {t('应用')}
              </Button>
            </Group>
          )}
        </Group>
      </div>

      {!collapsed && (
        <div className="coding-diff" role="region" aria-label={operation.path}>
          {diff.hunkCount === 0 ? (
            <div className="coding-diff-empty">{t('无内容变化。')}</div>
          ) : (
            <>
              {renderedLines.map((line, index) => (
                <div
                  key={`${operation.path}:${line.kind}:${line.oldLine ?? ''}:${line.newLine ?? ''}:${index}`}
                  className="coding-diff-line"
                  data-kind={line.kind}
                >
                  <span className="coding-diff-ln coding-tabular" aria-hidden="true">
                    {line.oldLine ?? ''}
                  </span>
                  <span className="coding-diff-ln coding-tabular" aria-hidden="true">
                    {line.newLine ?? ''}
                  </span>
                  <span className="coding-diff-code">{line.text}</span>
                </div>
              ))}
              {hiddenLineCount > 0 && (
                <div className="coding-diff-more">
                  <Button size="compact-xs" variant="subtle" onClick={() => setShowAllLines(true)}>
                    {t('展开剩余 {{count}} 行', { count: hiddenLineCount })}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </Box>
  )
}

function ChangesView({ projectId }: { projectId: string }) {
  const { t } = useTranslation()
  const { data: project } = useCodingProject(projectId)
  const { data: changes = [], refetch } = useCodingChangeSets(projectId)
  const [busy, setBusy] = useState('')
  const [feedback, setFeedback] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null)

  const run = async (key: string, action: () => Promise<unknown>, successText?: string) => {
    setBusy(key)
    setFeedback(null)
    try {
      await action()
      await refetch()
      if (successText) setFeedback({ kind: 'ok', text: successText })
    } catch (reason) {
      setFeedback({
        kind: 'error',
        text: reason instanceof Error && reason.message ? reason.message : String(t('变更操作失败。')),
      })
    } finally {
      setBusy('')
    }
  }

  const sortedChanges = useMemo(() => [...changes].sort((a, b) => b.createdAt - a.createdAt), [changes])
  const pendingCount = useMemo(() => changes.filter((item) => item.state === 'pending').length, [changes])

  // Memoize unified diff computation ONCE per changeset list so renders never recompute O(N^2) LCS.
  const computedChangeDiffs = useMemo(() => {
    const map = new Map<
      string,
      { totals: { added: number; removed: number }; diffs: Map<string, UnifiedDiffResult> }
    >()
    for (const change of sortedChanges) {
      let added = 0
      let removed = 0
      const diffs = new Map<string, UnifiedDiffResult>()
      for (const op of change.operations) {
        const diff = buildOperationUnifiedDiff(op)
        added += diff.added
        removed += diff.removed
        diffs.set(op.path, diff)
      }
      map.set(change.id, { totals: { added, removed }, diffs })
    }
    return map
  }, [sortedChanges])

  return (
    <Stack className="coding-pane" gap="sm">
      <Group justify="space-between" align="center">
        <Group gap="xs">
          <Text fw={700}>{t('变更集')}</Text>
          {pendingCount > 0 && (
            <Badge size="xs" variant="light" color="yellow" className="coding-tabular">
              {t('{{count}} 项待审', { count: pendingCount })}
            </Badge>
          )}
        </Group>
        <Button
          size="compact-sm"
          variant="subtle"
          aria-label={String(t('刷新变更'))}
          onClick={() => void refetch()}
        >
          <IconRefresh size={16} />
        </Button>
      </Group>

      {feedback && (
        <Alert color={feedback.kind === 'error' ? 'red' : 'green'} role={feedback.kind === 'error' ? 'alert' : 'status'}>
          {feedback.text}
        </Alert>
      )}

      {sortedChanges.length === 0 && (
        <Box className="coding-empty-state">
          <IconGitBranch size={18} aria-hidden="true" />
          <Text c="dimmed" size="sm">
            {t('Agent 提出的文件修改会在这里等待审查。')}
          </Text>
        </Box>
      )}

      {sortedChanges.map((change) => {
        const entry = computedChangeDiffs.get(change.id)
        const totals = entry?.totals ?? { added: 0, removed: 0 }
        return (
          <Box key={change.id} className="coding-change">
            <Group justify="space-between" align="flex-start" wrap="wrap" gap="xs">
              <div style={{ flex: '1 1 180px', minWidth: 0, overflowWrap: 'anywhere' }}>
                <Text fw={700} size="sm">
                  {change.objective}
                </Text>
                <Group gap={6} mt={4} align="center">
                  <Badge size="xs" variant="light" color={changeStateBadgeColor(change.state)}>
                    {t(change.state)}
                  </Badge>
                  <Text size="xs" c="dimmed" className="coding-tabular">
                    {t('{{count}} 个文件', { count: change.operations.length })} ·{' '}
                    {formatRelativeTime(change.createdAt, t)}
                  </Text>
                  <span className="coding-diff-stat-add coding-tabular">+{totals.added}</span>
                  <span className="coding-diff-stat-del coding-tabular">-{totals.removed}</span>
                </Group>
              </div>
              {change.state === 'pending' && project && (
                <Group gap="xs" wrap="wrap">
                  <Button
                    size="compact-sm"
                    color="red"
                    variant="light"
                    leftSection={<IconX size={14} />}
                    loading={busy === `reject:${change.id}`}
                    disabled={Boolean(busy) && busy !== `reject:${change.id}`}
                    onClick={() => void run(`reject:${change.id}`, () => rejectCodingChangeSet(change))}
                  >
                    {t('拒绝全部')}
                  </Button>
                  <Button
                    size="compact-sm"
                    leftSection={<IconCheck size={14} />}
                    loading={busy === `apply:${change.id}`}
                    disabled={Boolean(busy) && busy !== `apply:${change.id}`}
                    onClick={() => void run(`apply:${change.id}`, () => applyCodingChangeSet(project, change))}
                  >
                    {t('应用全部')}
                  </Button>
                </Group>
              )}
              {change.state === 'applied' && project && (
                <Button
                  size="compact-sm"
                  variant="light"
                  color="gray"
                  leftSection={<IconArrowBackUp size={14} />}
                  loading={busy === `revert:${change.id}`}
                  disabled={Boolean(busy) && busy !== `revert:${change.id}`}
                  onClick={() =>
                    void run(
                      `revert:${change.id}`,
                      () => revertCodingChangeSet(project, change),
                      String(t('已撤销该变更集。'))
                    )
                  }
                >
                  {t('撤销改动')}
                </Button>
              )}
            </Group>

            {change.error && (
              <Alert color="red" mt="xs">
                {change.error}
              </Alert>
            )}

            {change.operations.map((operation) => {
              const precomputed = entry?.diffs.get(operation.path) ?? buildOperationUnifiedDiff(operation)
              return (
                <OperationDiffCard
                  key={operation.path}
                  change={change}
                  operation={operation}
                  diff={precomputed}
                  defaultCollapsed={change.state !== 'pending'}
                  project={project}
                  busy={busy}
                  onRun={run}
                />
              )
            })}
          </Box>
        )
      })}
    </Stack>
  )
}

function RunView({
  projectId,
  capability,
  onAskAiToFix,
  onStartQuickAction,
  quickActionTrigger,
}: {
  projectId: string
  capability: ToolchainCapabilitySnapshot | null
  onAskAiToFix: (prompt: string) => void
  onStartQuickAction?: () => void
  quickActionTrigger: { id: string; kind: 'build' | 'preview' } | null
}) {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const { data: project } = useCodingProject(projectId)
  const { data: builds = [], refetch } = useCodingBuildRuns(projectId)
  const { data: artifacts = [], refetch: refetchArtifacts } = useCodingArtifacts(projectId)
  const [selectedRunId, setSelectedRunId] = useState('')
  const [log, setLog] = useState('')
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [copiedLog, setCopiedLog] = useState(false)
  const [previewViewport, setPreviewViewport] = useState<'mobile' | 'full'>('mobile')
  const [previewReloadKey, setPreviewReloadKey] = useState(0)
  const [previewStartingPort, setPreviewStartingPort] = useState<number | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [inspection, setInspection] = useState<(NativeApkInspection & { workspacePath: string }) | null>(null)
  const [busy, setBusy] = useState('')
  const lastTriggerRef = useRef('')
  const logContainerRef = useRef<HTMLDivElement>(null)
  const logAutoScrollRef = useRef(true)

  const profile = project ? getBuildTargetProfile(project.targetId) : null
  const sortedBuilds = useMemo(() => [...builds].sort((a, b) => b.startedAt - a.startedAt), [builds])
  const selectedRun = useMemo(
    () => sortedBuilds.find((item) => item.id === selectedRunId) || sortedBuilds[0] || null,
    [selectedRunId, sortedBuilds]
  )
  // Honest preview status: ONLY an active queued/running preview run counts as live!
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

  const logAnalysis = useMemo(() => analyzeBuildLog(log), [log])
  const visibleLogLines = useMemo(
    () => (errorsOnly ? logAnalysis.lines.filter((line) => line.severity !== 'plain') : logAnalysis.lines),
    [errorsOnly, logAnalysis.lines]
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

  const readLog = useCallback(async (run: CodingBuildRun) => {
    setSelectedRunId(run.id)
    if (!run.nativeJobId) return
    const out = await platform.sandboxReadJobOutput?.({ jobId: run.nativeJobId, stdoutOffset: 0, stderrOffset: 0 })
    setLog(`${out?.stdout || ''}${out?.stderr || ''}`)
  }, [])

  // Initial & completion read + live 1.5s polling while selected run is actively executing.
  useEffect(() => {
    if (!selectedRun?.nativeJobId) return
    void readLog(selectedRun)
    if (selectedRun.state !== 'queued' && selectedRun.state !== 'running') return
    const timer = window.setInterval(() => {
      void readLog(selectedRun)
    }, 1_500)
    return () => window.clearInterval(timer)
  }, [selectedRun?.id, selectedRun?.nativeJobId, selectedRun?.state, selectedRun?.completedAt, readLog])

  // Auto-scroll build log when user is near the bottom.
  useEffect(() => {
    const el = logContainerRef.current
    if (!el || !logAutoScrollRef.current) return
    el.scrollTop = el.scrollHeight
  }, [log, errorsOnly])

  const start = useCallback(
    async (kind: 'install' | 'build' | 'test' | 'preview') => {
      if (!project || !profile) return
      setBusy(kind)
      setPreviewError('')
      onStartQuickAction?.()
      try {
        let previewPort = 0
        let command = ''
        if (kind === 'preview') {
          if (profile.category !== 'web') return
          previewPort = await pickPreviewPort(project.id)
          command = buildPreviewCommand(profile.id, previewPort)
        } else {
          command =
            kind === 'install'
              ? profile.installCommand || ''
              : kind === 'test'
                ? profile.testCommand || ''
                : profile.buildCommand
        }
        if (!command) return
        const run = await startCodingBuildRun(project, kind, command, kind === 'build' ? 900_000 : 600_000)
        setSelectedRunId(run.id)
        if (kind === 'preview' && previewPort > 0) {
          setPreviewStartingPort(previewPort)
          const probe = await waitForLocalPreviewReady({
            port: previewPort,
            path: '/',
            timeoutMs: 15_000,
            nativeJobId: run.nativeJobId,
          })
          setPreviewStartingPort(null)
          if (!probe.ready) {
            setPreviewError(formatCodingError(probe.error || 'preview_timeout', t))
            await readLog(run)
            await refetch()
            return
          }
          if (platform.registerWorkspacePreview) {
            const preview = await platform.registerWorkspacePreview({ port: previewPort, path: '/' })
            if (preview.success && preview.id && preview.url) {
              const current = await codingProjectStorage.get<CodingBuildRun>('builds', run.id)
              await codingProjectStorage.put('builds', {
                ...(current || run),
                preview: { id: preview.id, url: preview.url },
              })
              invalidateCodingBuildRuns(project.id)
            }
          }
        }
        await refetch()
      } catch (reason) {
        setPreviewStartingPort(null)
        setLog(formatCodingError(reason, t))
      } finally {
        setBusy('')
      }
    },
    [onStartQuickAction, profile, project, readLog, refetch, t]
  )

  useEffect(() => {
    if (!quickActionTrigger || !project || !profile || quickActionTrigger.id === lastTriggerRef.current) return
    lastTriggerRef.current = quickActionTrigger.id
    void start(quickActionTrigger.kind)
  }, [profile, project, quickActionTrigger, start])

  const scanApk = async () => {
    if (!project || !platform.inspectWorkspaceApk) return
    await platform.sandboxInit?.({ workingDirectory: project.workspaceKey })
    const found = await platform.sandboxFind?.({ dirPath: '.', pattern: '*.apk' })
    const path = (found?.content || '')
      .split('\n')
      .map((candidate) => candidate.trim())
      .filter((candidate) => artifactPathMatches(candidate, project.buildConfig.artifactPatterns))
      .at(-1)
    if (!path) {
      setLog(String(t('未找到 APK。请先完成 Debug 构建。')))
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
    selectedRun?.state === 'failed' || (log.trim().length > 0 && logAnalysis.errorCount > 0)
  )

  return (
    <Stack className="coding-pane" gap="sm">
      {capability && !capability.sandboxReady && (
        <Alert color="yellow" className="coding-readiness-banner" icon={<IconAlertTriangle size={18} />}>
          <Group justify="space-between" align="center" gap="xs" wrap="wrap">
            <Text size="xs" style={{ flex: '1 1 180px' }}>
              {t('本地沙箱尚未安装，构建、终端运行与本地预览需要先完成开发环境配置。')}
            </Text>
            <Button
              size="compact-xs"
              variant="light"
              leftSection={<IconSettings size={14} />}
              onClick={() => void navigate({ to: '/settings/developer-environment' })}
            >
              {t('配置开发环境')}
            </Button>
          </Group>
        </Alert>
      )}

      {capability && capability.sandboxReady && profile?.category === 'android' && !capability.androidToolchainReady && (
        <Alert color="yellow" className="coding-readiness-banner" icon={<IconAlertTriangle size={18} />}>
          <Group justify="space-between" align="center" gap="xs" wrap="wrap">
            <Text size="xs" style={{ flex: '1 1 180px' }}>
              {t('Android SDK 工具链尚未安装，编译 APK 需要先完成配置。')}
            </Text>
            <Button
              size="compact-xs"
              variant="light"
              leftSection={<IconSettings size={14} />}
              onClick={() => void navigate({ to: '/settings/developer-environment' })}
            >
              {t('配置开发环境')}
            </Button>
          </Group>
        </Alert>
      )}

      <Group gap="xs" wrap="wrap" className="coding-run-actions">
        <Button
          leftSection={<IconPlayerPlay size={16} />}
          loading={busy === 'build'}
          disabled={!profile || profile.verification !== 'local-build-and-verify'}
          onClick={() => void start('build')}
        >
          {t('构建')}
        </Button>
        {profile?.testCommand && (
          <Button variant="light" loading={busy === 'test'} onClick={() => void start('test')}>
            {t('测试')}
          </Button>
        )}
        {profile?.category === 'web' && (
          <Button
            variant="light"
            leftSection={<IconBrowser size={16} />}
            loading={busy === 'preview'}
            onClick={() => void start('preview')}
          >
            {t('预览')}
          </Button>
        )}
        {profile?.installCommand && (
          <Button variant="light" loading={busy === 'install'} onClick={() => void start('install')}>
            {t('安装依赖')}
          </Button>
        )}
      </Group>

      {profile?.verification === 'remote-build-required' && (
        <Alert>{t('此目标需要远程构建。首版尚未配置 RemoteBuildProvider，只能准备源码。')}</Alert>
      )}
      {profile?.verification === 'local-source-only' && (
        <Alert>{t('此目标在手机端仅支持源码编辑，不会标记为本机构建或验证成功。')}</Alert>
      )}

      {profile?.category === 'web' && (
        <Box className="coding-preview-panel">
          <div className="coding-preview-toolbar">
            <Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
              <span
                className="coding-status-dot"
                data-tone={previewStartingPort ? 'building' : safePreviewUrl ? 'ready' : 'offline'}
                aria-hidden="true"
              />
              <Text fw={700} size="sm">
                {t('实时预览')}
              </Text>
              {safePreviewUrl && (
                <Text size="xs" c="dimmed" className="coding-preview-url" dir="ltr">
                  {safePreviewUrl.replace(/^http:\/\//, '')}
                </Text>
              )}
            </Group>
            <Group gap={4} wrap="nowrap" className="coding-preview-controls">
              <div className="coding-viewport-toggle" role="group" aria-label={String(t('实时预览'))}>
                <button
                  type="button"
                  data-active={previewViewport === 'mobile' ? 'true' : 'false'}
                  onClick={() => setPreviewViewport('mobile')}
                >
                  <IconDeviceMobile size={13} aria-hidden="true" />
                  <span>{t('手机 375px')}</span>
                </button>
                <button
                  type="button"
                  data-active={previewViewport === 'full' ? 'true' : 'false'}
                  onClick={() => setPreviewViewport('full')}
                >
                  <span>{t('铺满')}</span>
                </button>
              </div>
              <ActionIcon
                size={36}
                variant="subtle"
                aria-label={String(t('重新加载预览'))}
                disabled={!safePreviewUrl}
                onClick={() => setPreviewReloadKey((value) => value + 1)}
              >
                <IconRefresh size={15} />
              </ActionIcon>
              <ActionIcon
                size={36}
                variant="subtle"
                aria-label={String(t('外部打开'))}
                disabled={!safePreviewUrl}
                onClick={() => void openExternalPreview()}
              >
                <IconExternalLink size={15} />
              </ActionIcon>
              {activePreviewRun && (
                <ActionIcon
                  size={36}
                  variant="subtle"
                  color="red"
                  aria-label={String(t('停止预览'))}
                  onClick={() => void stop(activePreviewRun)}
                >
                  <IconPlayerStop size={15} />
                </ActionIcon>
              )}
            </Group>
          </div>
          {previewStartingPort ? (
            <Group gap="xs" className="coding-preview-placeholder">
              <Loader size="xs" />
              <Text size="xs" c="dimmed" className="coding-tabular">
                {t('正在启动预览服务（端口 {{port}}）…', { port: previewStartingPort })}
              </Text>
            </Group>
          ) : previewError ? (
            <Alert color="red" m="xs" role="alert">
              {previewError}
            </Alert>
          ) : safePreviewUrl ? (
            <div className="coding-preview-stage" data-viewport={previewViewport}>
              <iframe
                key={`${safePreviewUrl}:${previewReloadKey}`}
                src={safePreviewUrl}
                title={String(t('实时预览'))}
                sandbox="allow-scripts allow-forms allow-modals"
                className="coding-preview-iframe"
              />
            </div>
          ) : (
            <Text size="xs" c="dimmed" className="coding-preview-placeholder">
              {t('启动本地预览服务后，可在此直接切换手机/铺满视口调试。')}
            </Text>
          )}
        </Box>
      )}

      {showAiFixCta && (
        <Box className="coding-ai-fix-banner" role="region" aria-label={String(t('把报错发给 AI 修复'))}>
          <div className="coding-ai-fix-copy">
            <Group gap={6} wrap="nowrap">
              <IconWand size={16} aria-hidden="true" />
              <Text fw={700} size="sm">
                {t('把报错发给 AI 修复')}
              </Text>
              {logAnalysis.errorCount > 0 && (
                <Badge size="xs" color="red" variant="light" className="coding-tabular">
                  {t('{{count}} 错误', { count: logAnalysis.errorCount })}
                </Badge>
              )}
            </Group>
            <Text size="xs" c="dimmed">
              {t('检测到构建失败或错误日志，可一键发送上下文给 AI 定位并生成修复补丁。')}
            </Text>
          </div>
          <Button
            size="compact-md"
            color="chatbox-brand"
            leftSection={<IconWand size={16} />}
            onClick={handleSendErrorToAi}
          >
            {t('把报错发给 AI 修复')}
          </Button>
        </Box>
      )}

      <div className="coding-run-split">
        <Stack gap="xs" className="coding-run-history">
          <Text fw={700} size="sm">
            {t('运行记录')}
          </Text>
          {sortedBuilds.length === 0 ? (
            <Text size="xs" c="dimmed">
              {t('暂无运行记录，点击上方“构建”或“预览”开始。')}
            </Text>
          ) : (
            sortedBuilds.map((run) => {
              const isSelected = selectedRun?.id === run.id
              return (
                <Group key={run.id} wrap="nowrap" gap={6}>
                  <button
                    type="button"
                    className="coding-run-row"
                    data-active={isSelected ? 'true' : 'false'}
                    onClick={() => void readLog(run)}
                  >
                    <IconTerminal2 size={18} aria-hidden="true" />
                    <span>
                      <strong className="coding-run-row-head">
                        <span>{t(run.kind)}</span>
                        <Badge size="xs" variant="light" color={runStateBadgeColor(run.state)}>
                          {t(run.state)}
                        </Badge>
                      </strong>
                      <small className="coding-tabular">
                        {formatRelativeTime(run.startedAt, t)} · {formatDurationMs(run.startedAt, run.completedAt)}
                        {typeof run.exitCode === 'number' ? ` · exit ${run.exitCode}` : ''}
                      </small>
                    </span>
                  </button>
                  {(run.state === 'queued' || run.state === 'running') && (
                    <Button
                      size="compact-xs"
                      color="red"
                      variant="light"
                      leftSection={<IconPlayerStop size={13} />}
                      onClick={() => void stop(run)}
                    >
                      {t('停止')}
                    </Button>
                  )}
                </Group>
              )
            })
          )}
        </Stack>

        {log && (
          <Box className="coding-log-panel">
            <div className="coding-log-header">
              <Group gap={6} wrap="wrap">
                <Text fw={700} size="sm">
                  {t('构建日志')}
                </Text>
                {logAnalysis.errorCount > 0 && (
                  <Badge size="xs" color="red" variant="light" className="coding-tabular">
                    {t('{{count}} 错误', { count: logAnalysis.errorCount })}
                  </Badge>
                )}
                {logAnalysis.warningCount > 0 && (
                  <Badge size="xs" color="yellow" variant="light" className="coding-tabular">
                    {t('{{count}} 警告', { count: logAnalysis.warningCount })}
                  </Badge>
                )}
              </Group>
              <Group gap={4} wrap="nowrap">
                <Button
                  size="compact-xs"
                  variant={errorsOnly ? 'filled' : 'subtle'}
                  color={errorsOnly ? 'red' : 'gray'}
                  onClick={() => setErrorsOnly((prev) => !prev)}
                >
                  {t('仅看错误')}
                </Button>
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="gray"
                  leftSection={copiedLog ? <IconCheck size={13} /> : <IconCopy size={13} />}
                  onClick={() => void handleCopyLog()}
                >
                  {t(copiedLog ? '已复制' : '复制日志')}
                </Button>
                {selectedRun?.nativeJobId && (
                  <ActionIcon
                    size={36}
                    variant="subtle"
                    aria-label={String(t('刷新日志'))}
                    onClick={() => void readLog(selectedRun)}
                  >
                    <IconRefresh size={15} />
                  </ActionIcon>
                )}
              </Group>
            </div>
            <div
              className="coding-log"
              role="log"
              ref={logContainerRef}
              onScroll={(event) => {
                const el = event.currentTarget
                logAutoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
              }}
            >
              {visibleLogLines.length === 0 ? (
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
          </Box>
        )}
      </div>

      <Group justify="space-between" mt="xs">
        <Text fw={700} size="sm">
          {t('产物')}
        </Text>
        {profile?.delivery === 'install-apk' && (
          <Button size="compact-sm" variant="light" onClick={() => void scanApk()}>
            {t('检查 APK')}
          </Button>
        )}
      </Group>

      {artifacts.length === 0 ? (
        <Text c="dimmed" size="sm">
          {t('构建完成后，可检查、分享或安装的产物会显示在这里。')}
        </Text>
      ) : (
        <Stack gap={6}>
          {artifacts.map((artifact) => (
            <Group key={artifact.id} gap="xs" wrap="nowrap" align="center" className="coding-artifact-row">
              <IconArchive size={16} style={{ flexShrink: 0 }} aria-hidden="true" />
              <Text size="sm" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                {artifact.path}
              </Text>
              <Badge size="xs" variant="light" className="coding-tabular">
                {formatBytes(artifact.size)} · {t(artifact.state)}
              </Badge>
            </Group>
          ))}
        </Stack>
      )}

      {inspection && (
        <Box className="coding-change">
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
        </Box>
      )}
    </Stack>
  )
}

export function CodingProjectWorkspace() {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const { projectId } = useParams({ from: '/develop/$projectId' })
  const { data: project, isLoading, refetch } = useCodingProject(projectId)
  const { data: changes = [] } = useCodingChangeSets(projectId)
  const { data: builds = [] } = useCodingBuildRuns(projectId)
  const [tab, setTab] = useState<string | null>('conversation')
  const [capability, setCapability] = useState<ToolchainCapabilitySnapshot | null>(null)
  const [hasUnsavedFile, setHasUnsavedFile] = useState(false)
  const [isEditingFile, setIsEditingFile] = useState(false)
  const [pendingNavAction, setPendingNavAction] = useState<(() => void) | null>(null)
  const [syncingOut, setSyncingOut] = useState(false)
  const [syncMessage, setSyncMessage] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null)
  const [queuedPrompt, setQueuedPrompt] = useState<QueuedAiPrompt | null>(null)
  const [quickActionTrigger, setQuickActionTrigger] = useState<{ id: string; kind: 'build' | 'preview' } | null>(null)

  useEffect(() => {
    if (project) void platform.sandboxInit?.({ workingDirectory: project.workspaceKey })
  }, [project])

  useEffect(() => {
    void inspectCodingToolchain()
      .then(setCapability)
      .catch(() => undefined)
  }, [])

  // Guard browser/WebView unload when an editor buffer has unsaved modifications.
  useEffect(() => {
    if (!hasUnsavedFile) return
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [hasUnsavedFile])

  const guardedNavigate = useCallback(
    (action: () => void) => {
      if (hasUnsavedFile) {
        setPendingNavAction(() => action)
        return
      }
      action()
    },
    [hasUnsavedFile]
  )

  const pendingChangesCount = useMemo(() => changes.filter((item) => item.state === 'pending').length, [changes])
  const latestBuild = useMemo(
    () => [...builds].filter((item) => item.kind !== 'preview').sort((a, b) => b.startedAt - a.startedAt)[0] || null,
    [builds]
  )
  const isBuildActive = Boolean(latestBuild && (latestBuild.state === 'queued' || latestBuild.state === 'running'))
  const hasFailedBuild = latestBuild?.state === 'failed'

  const handleAskAiToFix = useCallback((prompt: string) => {
    setQueuedPrompt({ id: uuidv4(), text: prompt, autoSend: true })
    setTab('conversation')
  }, [])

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

  if (isLoading) {
    return (
      <main className="coding-workspace">
        <Center flex={1}>
          <Loader />
        </Center>
      </main>
    )
  }
  if (!project) {
    return (
      <main className="coding-workspace">
        <Alert color="red" m="md">
          {t('开发项目不存在或记录已损坏。')}
        </Alert>
      </main>
    )
  }

  const profile = getBuildTargetProfile(project.targetId)
  const statusTone =
    capability && !capability.sandboxReady
      ? 'offline'
      : isBuildActive
        ? 'building'
        : hasFailedBuild
          ? 'failed'
          : pendingChangesCount > 0
            ? 'changing'
            : 'ready'

  const statusLabel =
    capability && !capability.sandboxReady
      ? t('沙箱未安装')
      : isBuildActive
        ? t('构建中')
        : hasFailedBuild
          ? t('构建失败')
          : pendingChangesCount > 0
            ? t('待审查')
            : t('沙箱就绪')

  const primaryActionKind: 'build' | 'preview' = profile.id === 'web-static' ? 'preview' : 'build'
  const canPrimaryAction = profile.verification === 'local-build-and-verify' || profile.category === 'web'

  const syncOut = async () => {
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
  }

  const activateProjectNow = async () => {
    setAgentWorkingDirectory(project.workspaceKey)
    saveAgentSessionConfig(project.taskId, {
      enabled: true,
      configured: true,
      deviceControlEnabled: false,
      workingDirectory: project.workspaceKey,
    })
    await platform.sandboxInit?.({ workingDirectory: project.workspaceKey })
    taskSessionStore.getState().setCurrentTaskId(project.taskId)
    await navigate({ to: '/task/$taskId', params: { taskId: project.taskId } })
  }

  const triggerPrimaryRun = () => {
    setTab('run')
    setQuickActionTrigger({ id: uuidv4(), kind: primaryActionKind })
  }

  return (
    <main className="coding-workspace" data-editing={isEditingFile && tab === 'project' ? 'true' : 'false'}>
      <header className="coding-project-header">
        <div className="coding-project-header-left">
          <ActionIcon
            className="coding-back-button"
            size={44}
            variant="subtle"
            aria-label={String(t('返回项目列表'))}
            onClick={() => guardedNavigate(() => void navigate({ to: '/develop' }))}
          >
            <IconArrowLeft size={20} />
          </ActionIcon>
          <div className="coding-project-title-block">
            <div className="coding-project-title-line">
              <Text fw={800} className="coding-project-name" title={project.name}>
                {project.name}
              </Text>
              <span className="coding-status-pill" data-tone={statusTone}>
                <i className="coding-status-dot" data-tone={statusTone} aria-hidden="true" />
                <span>{statusLabel}</span>
              </span>
            </div>
            <div className="coding-project-subtitle">
              <span className="coding-target-chip" data-target-kind={targetBadgeKind(project.targetId)}>
                <TargetIcon targetId={project.targetId} size={12} />
                <span>{profile.label}</span>
              </span>
              <Badge size="xs" variant="light">
                {t(supportLabelKey(project.supportLevel))}
              </Badge>
            </div>
          </div>
        </div>
        <Group gap={6} wrap="nowrap" className="coding-project-header-actions">
          <Button
            size="compact-sm"
            variant="light"
            leftSection={<IconRobot size={15} />}
            onClick={() => guardedNavigate(() => void activateProjectNow())}
          >
            {t('使用此项目')}
          </Button>
          {canPrimaryAction && (
            <Button
              size="compact-sm"
              leftSection={primaryActionKind === 'preview' ? <IconBrowser size={15} /> : <IconPlayerPlay size={15} />}
              loading={isBuildActive}
              onClick={triggerPrimaryRun}
            >
              {t(primaryActionKind === 'preview' ? '预览' : '构建')}
            </Button>
          )}
        </Group>
      </header>

      {capability && !capability.sandboxReady && tab !== 'run' && (
        <div className="coding-workspace-readiness">
          <IconAlertTriangle size={16} aria-hidden="true" />
          <Text size="xs" style={{ flex: 1, minWidth: 0 }}>
            {t('本地沙箱尚未安装，构建、终端运行与本地预览需要先完成开发环境配置。')}
          </Text>
          <Button
            size="compact-xs"
            variant="light"
            onClick={() => guardedNavigate(() => void navigate({ to: '/settings/developer-environment' }))}
          >
            {t('配置开发环境')}
          </Button>
        </div>
      )}

      {project.source.kind === 'saf' && project.dirtyExternalSync && (
        <Alert color="yellow" className="coding-sync-alert">
          <Group justify="space-between" align="center" gap="xs" wrap="wrap">
            <Text size="xs">{t('项目修改尚未写回外部目录。')}</Text>
            <Button size="compact-xs" variant="light" loading={syncingOut} onClick={() => void syncOut()}>
              {t('写回目录')}
            </Button>
          </Group>
        </Alert>
      )}

      {syncMessage && (
        <Alert color={syncMessage.kind === 'error' ? 'red' : 'green'} className="coding-sync-alert">
          {syncMessage.text}
        </Alert>
      )}

      <div className="coding-project-layout">
        <CodingProjectSummary project={project} onShowRuns={() => setTab('run')} />
        <Tabs value={tab} onChange={setTab} className="coding-tabs">
          <Tabs.List grow>
            <Tabs.Tab value="conversation" leftSection={<IconSend size={15} />}>
              {t('AI 编程')}
            </Tabs.Tab>
            <Tabs.Tab value="project" leftSection={<IconFile size={15} />}>
              <span className="coding-tab-label-wrap">
                <span>{t('文件')}</span>
                {hasUnsavedFile && <i className="coding-tab-dot" data-tone="changing" aria-hidden="true" />}
              </span>
            </Tabs.Tab>
            <Tabs.Tab value="changes" leftSection={<IconGitBranch size={15} />}>
              <span className="coding-tab-label-wrap">
                <span>{t('变更 Diff')}</span>
                {pendingChangesCount > 0 && (
                  <span className="coding-tab-count coding-tabular">{pendingChangesCount}</span>
                )}
              </span>
            </Tabs.Tab>
            <Tabs.Tab value="run" leftSection={<IconTerminal2 size={15} />}>
              <span className="coding-tab-label-wrap">
                <span>{t('构建与预览')}</span>
                {(isBuildActive || hasFailedBuild) && (
                  <i
                    className="coding-tab-dot"
                    data-tone={hasFailedBuild ? 'failed' : 'building'}
                    aria-hidden="true"
                  />
                )}
              </span>
            </Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="conversation">
            <ConversationView
              key={project.taskId}
              taskId={project.taskId}
              hasFailedBuild={hasFailedBuild}
              queuedPrompt={queuedPrompt}
              onConsumeQueuedPrompt={handleConsumeQueuedPrompt}
              onRequestBuildErrorPrompt={handleRequestBuildErrorPrompt}
              onSwitchTab={setTab}
            />
          </Tabs.Panel>
          <Tabs.Panel value="project">
            <ProjectView
              key={project.id}
              project={project}
              onDirtyChange={setHasUnsavedFile}
              onEditingChange={setIsEditingFile}
            />
          </Tabs.Panel>
          <Tabs.Panel value="changes">
            <ChangesView key={project.id} projectId={project.id} />
          </Tabs.Panel>
          <Tabs.Panel value="run">
            <RunView
              key={project.id}
              projectId={project.id}
              capability={capability}
              onAskAiToFix={handleAskAiToFix}
              quickActionTrigger={quickActionTrigger}
            />
          </Tabs.Panel>
        </Tabs>
      </div>

      <AdaptiveModal
        opened={Boolean(pendingNavAction)}
        onClose={() => setPendingNavAction(null)}
        title={t('有未保存的更改')}
        centered
        size="sm"
      >
        <Stack gap="sm">
          <Text size="sm">{t('当前文件有未保存的修改，继续操作将丢失这些修改。')}</Text>
          <AdaptiveModal.Actions>
            <Button variant="subtle" color="gray" onClick={() => setPendingNavAction(null)}>
              {t('继续编辑')}
            </Button>
            <Button
              color="red"
              onClick={() => {
                const action = pendingNavAction
                setPendingNavAction(null)
                setHasUnsavedFile(false)
                action?.()
              }}
            >
              {t('放弃修改并继续')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>
    </main>
  )
}
