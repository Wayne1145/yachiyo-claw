import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Center,
  Group,
  Loader,
  Menu,
  Stack,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core'
import {
  IconAlertTriangle,
  IconArchive,
  IconArrowBackUp,
  IconArrowForwardUp,
  IconArrowLeft,
  IconBrandAndroid,
  IconBrowser,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCode,
  IconCopy,
  IconDeviceMobile,
  IconDots,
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
import { LayoutGroup, motion, useReducedMotion } from 'framer-motion'
import {
  Component,
  type ErrorInfo,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { v4 as uuidv4 } from 'uuid'
import { validateWorkspaceRelativePath } from '@shared/agent/workspace'
import {
  createMessage,
  getBuildTargetProfile,
  type BuildTargetId,
  type CodingArtifact,
  type CodingBuildRun,
  type CodingChangeOperation,
  type CodingChangeSet,
  type CodingProjectRecord,
  type Message,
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
import {
  type AndroidCodingHeaderStatusTone,
  useAndroidCodingHeaderSlot,
} from './AndroidCodingHeaderContext'
import { useAndroidDirtyGuard } from './android-dirty-guard'
import { CodingProjectSummary } from './CodingProjectSummary'
import {
  LAYOUT_GROUPS,
  LAYOUT_IDS,
  resolveMobileTransition,
  SPRING_SNAPPY,
} from './mobile-motion'
import { MessageProjectCards } from './ProjectPreviewCard'
import './coding-workspace.css'

// Module-level empty arrays prevent render-time reference churn & infinite useEffect loops.
const EMPTY_PROJECTS: readonly CodingProjectRecord[] = []
const EMPTY_CHANGES: readonly CodingChangeSet[] = []
const EMPTY_BUILDS: readonly CodingBuildRun[] = []
const EMPTY_ARTIFACTS: readonly CodingArtifact[] = []
const EMPTY_MESSAGES: readonly Message[] = []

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

const ENTRY_FILE_CANDIDATES = [
  'src/main.ts',
  'src/main.tsx',
  'src/App.tsx',
  'src/index.ts',
  'src/index.mjs',
  'src/index.js',
  'index.html',
  'main.py',
  'app.js',
  'package.json',
  'README.md',
] as const

const MAX_READONLY_RENDER_LINES = 1500
const MAX_INITIAL_DIFF_LINES = 300
const PREVIEW_READY_TIMEOUT_MS = 40_000
const MOBILE_SYMBOL_KEYS = ['{ }', '( )', '[ ]', '=', '=>', ';', "'", '"', '/', ':'] as const

type HomeCategoryFilter = 'all' | 'web' | 'android' | 'runtime'
type WorkspaceTabId = 'conversation' | 'project' | 'changes' | 'run'
type RunSubTabId = 'preview' | 'logs' | 'artifacts'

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

interface DirtyPromptState {
  onConfirm: () => void
  onCancel: () => void
}

class CodingErrorBoundary extends Component<
  { children: ReactNode; retryLabel: string; fallbackTitle: string },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Error is rendered cleanly in-place with a one-tap recovery control.
  }

  render() {
    if (this.state.error) {
      return (
        <main className="coding-home coding-error-shell">
          <div className="coding-error-card" data-glass="card" role="alert">
            <IconAlertTriangle size={22} aria-hidden="true" />
            <div className="coding-error-card-copy">
              <strong>{this.props.fallbackTitle}</strong>
              <p>{this.state.error.message || this.props.fallbackTitle}</p>
            </div>
            <Button
              size="compact-sm"
              variant="light"
              onClick={() => this.setState({ error: null })}
            >
              {this.props.retryLabel}
            </Button>
          </div>
        </main>
      )
    }
    return this.props.children
  }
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

function pickEntryFile(files: readonly string[]): string | null {
  if (files.length === 0) return null
  const textFiles = files.filter((item) => !isBinaryFilePath(item))
  if (textFiles.length === 0) return null
  const set = new Set(textFiles)
  for (const candidate of ENTRY_FILE_CANDIDATES) {
    if (set.has(candidate)) return candidate
  }
  const mainActivity = textFiles.find((item) => item.endsWith('/MainActivity.kt') || item === 'MainActivity.kt')
  if (mainActivity) return mainActivity
  return textFiles[0]
}

function compactTargetSubtitle(targetId: BuildTargetId): string {
  if (targetId === 'web-static') return 'HTML · JS'
  if (targetId === 'web-vite') return 'Vite · TS'
  if (targetId === 'web-pwa') return 'PWA · TS'
  if (targetId === 'node') return 'Node.js'
  if (targetId === 'python') return 'Python 3'
  if (targetId === 'android-capacitor') return 'Capacitor · APK'
  if (targetId === 'android-kotlin') return 'Kotlin · APK'
  return getBuildTargetProfile(targetId).label
}

function targetBadgeKind(targetId: BuildTargetId): 'web' | 'android' | 'python' | 'node' | 'other' {
  if (targetId.startsWith('android')) return 'android'
  if (targetId === 'python') return 'python'
  if (targetId === 'node') return 'node'
  if (targetId.startsWith('web')) return 'web'
  return 'other'
}

function TargetIcon({ targetId, size = 18 }: { targetId: BuildTargetId; size?: number }) {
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

/**
 * Inserts text into a textarea while preserving the browser's native Undo/Redo stack
 * via execCommand('insertText') with setRangeText fallback.
 */
function insertTextPreservingUndo(
  el: HTMLTextAreaElement,
  inserted: string,
  caretOffsetFromStart: number,
  onSync: (nextValue: string) => void
): void {
  if (document.activeElement !== el) {
    el.focus()
  }
  const start = el.selectionStart ?? el.value.length
  const end = el.selectionEnd ?? el.value.length
  const before = el.value
  const expectedValue = before.slice(0, start) + inserted + before.slice(end)
  let appliedViaExecCommand = false
  try {
    if (typeof document.execCommand === 'function') {
      const ok = document.execCommand('insertText', false, inserted)
      appliedViaExecCommand = ok && el.value === expectedValue
    }
  } catch {
    appliedViaExecCommand = false
  }
  if (!appliedViaExecCommand) {
    if (typeof el.setRangeText === 'function') {
      el.setRangeText(inserted, start, end, 'end')
    } else {
      el.value = expectedValue
    }
  }
  const nextValue = el.value
  const caret = start + caretOffsetFromStart
  onSync(nextValue)
  requestAnimationFrame(() => {
    try {
      el.setSelectionRange(caret, caret)
    } catch {
      // Ignore selection restoration errors if textarea unmounted.
    }
  })
}

async function openProjectInAgent(
  project: CodingProjectRecord,
  navigate: ReturnType<typeof useNavigate>
): Promise<void> {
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

function CodingHomeInner() {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const { data: projects = EMPTY_PROJECTS, refetch } = useCodingProjects()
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
    setWizardStep(0)
    setCheckingPreflight(false)
    setError('')
    if (template) {
      setTargetId(template.targetId)
      setSelectedTemplateId(template.id)
      setName(template.defaultName)
    } else {
      const match = CODING_TEMPLATE_GALLERY.find((item) => item.targetId === targetId) || CODING_TEMPLATE_GALLERY[0]
      setTargetId(match.targetId)
      setSelectedTemplateId(match.id)
      setName(match.defaultName)
    }
    setOpened(true)
  }, [targetId])

  const sandboxReady = Boolean(capability?.sandboxReady)
  const homeHeaderStatus: AndroidCodingHeaderStatusTone = !capability
    ? 'idle'
    : sandboxReady
      ? 'ready'
      : 'warning'

  const headerActions = useMemo(
    () => (
      <div className="coding-shell-header-actions">
        <button
          type="button"
          className="coding-header-icon-btn"
          aria-label={String(t('配置开发环境'))}
          onClick={() => void navigate({ to: '/settings/developer-environment' })}
        >
          <span
            className="coding-status-dot"
            data-tone={sandboxReady ? 'ready' : 'offline'}
            aria-hidden="true"
          />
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
    [navigate, openWizard, sandboxReady, t]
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

  const selectedProfile = getBuildTargetProfile(targetId)

  return (
    <main className="coding-home" data-shell-header={inShellHeader ? 'true' : 'false'}>
      {!inShellHeader && (
        <header className="coding-fallback-header" data-glass="chrome">
          <div className="coding-fallback-header-title">
            <strong>{t('开发')}</strong>
          </div>
          {headerActions}
        </header>
      )}

      <div className="coding-home-stack">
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
                      onClick={() => void navigate({ to: '/develop/$projectId', params: { projectId: project.id } })}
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
                    data-glass="card"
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
                    data-glass="card"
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
              <div className="coding-target-picker-grid" role="radiogroup" aria-label={String(t('目标'))}>
                {CODING_TEMPLATE_GALLERY.map((item) => {
                  const selected = targetId === item.targetId
                  const kind = targetBadgeKind(item.targetId)
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className="coding-target-option"
                      data-selected={selected ? 'true' : 'false'}
                      onClick={() => {
                        setTargetId(item.targetId)
                        setSelectedTemplateId(item.id)
                      }}
                    >
                      <span className="coding-target-icon coding-target-icon-sm" data-target-kind={kind} aria-hidden="true">
                        <TargetIcon targetId={item.targetId} size={16} />
                      </span>
                      <span className="coding-target-option-copy">
                        <strong>{t(item.titleKey)}</strong>
                        <small>{item.badge}</small>
                      </span>
                      {selected && <IconCheck size={15} className="coding-target-option-check" aria-hidden="true" />}
                    </button>
                  )
                })}
              </div>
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

export function CodingHome() {
  const { t } = useTranslation()
  return (
    <CodingErrorBoundary retryLabel={String(t('重试'))} fallbackTitle={String(t('开发'))}>
      <CodingHomeInner />
    </CodingErrorBoundary>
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
  onSwitchTab: (tab: WorkspaceTabId) => void
}) {
  const { t } = useTranslation()
  const { data: session } = useTaskSessionRecord(taskId)
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')
  const viewportRef = useRef<HTMLDivElement>(null)
  const shouldAutoScrollRef = useRef(true)
  const lastConsumedPromptIdRef = useRef('')

  const messages = (session?.messages ?? EMPTY_MESSAGES) as readonly Message[]
  const lastMessage = messages[messages.length - 1]
  const isStreaming = Boolean(messages.some((item) => item.generating))
  const scrollTrigger = `${messages.length}:${lastMessage?.id ?? ''}:${lastMessage ? getMessageText(lastMessage).length : 0}:${lastMessage?.error ?? ''}:${lastMessage?.contentParts?.length ?? 0}`

  useEffect(() => {
    if (!scrollTrigger || !shouldAutoScrollRef.current) return
    requestAnimationFrame(() => {
      const viewport = viewportRef.current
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
        action: () => {
          setInput(String(t('请检查当前项目的移动端响应式布局、触控目标和深浅色适配，并提出最小改动方案。')))
        },
      },
      {
        id: 'unit-tests',
        label: String(t('补充单元测试')),
        highlight: false,
        action: () => {
          setInput(String(t('请为当前项目的核心逻辑补充简洁可靠的单元测试，并说明运行方式。')))
        },
      },
      {
        id: 'explain-structure',
        label: String(t('解释项目结构')),
        highlight: false,
        action: () => {
          setInput(String(t('请概览当前项目的目录结构、入口文件、依赖与构建流程。')))
        },
      },
    ],
    [hasFailedBuild, onRequestBuildErrorPrompt, t]
  )

  const visiblePrompts = useMemo(() => {
    if (messages.length === 0) return quickPrompts
    if (hasFailedBuild) return quickPrompts.filter((chip) => chip.id === 'fix-build')
    return []
  }, [hasFailedBuild, messages.length, quickPrompts])

  return (
    <div className="coding-chat-pane">
      {isStreaming && (
        <div className="coding-stream-status" data-glass="chrome" role="status">
          <span className="coding-status-dot" data-tone="building" aria-hidden="true" />
          <span className="coding-stream-status-text">{t('AI 正在编写与分析…')}</span>
          <button type="button" className="coding-stream-stop" onClick={() => void handleStopGeneration()}>
            <IconPlayerStop size={13} aria-hidden="true" />
            <span>{t('停止')}</span>
          </button>
        </div>
      )}

      <div
        ref={viewportRef}
        className="coding-chat-scroll"
        onScroll={(event) => {
          const el = event.currentTarget
          shouldAutoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }}
      >
        <div className="coding-chat-messages">
          {!messages.length && (
            <div className="coding-chat-empty">
              <div className="coding-chat-empty-mark" aria-hidden="true">
                <IconRobot size={24} />
              </div>
              <p>{t('开始与 Agent 对话，描述你要实现的功能。')}</p>
            </div>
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
              <article key={message.id} className="coding-message" data-role={message.role}>
                {message.role === 'assistant' && (
                  <div className="coding-message-meta">
                    <span>{t('AI 编程助手')}</span>
                    {message.generating && <span className="coding-message-live-dot" aria-hidden="true" />}
                  </div>
                )}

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
                    <div className="coding-user-bubble">{text}</div>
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
              </article>
            )
          })}
        </div>
      </div>

      {visiblePrompts.length > 0 && (
        <div
          className="coding-prompt-chips"
          role="group"
          aria-label={String(t('AI 编程'))}
          data-yachiyo-tab-swipe="block"
        >
          {visiblePrompts.map((chip) => (
            <button
              key={chip.id}
              type="button"
              className="coding-prompt-chip"
              data-glass="chrome"
              data-highlight={chip.highlight ? 'true' : 'false'}
              onClick={() => void chip.action()}
            >
              {chip.highlight && <IconWand size={13} aria-hidden="true" />}
              <span>{chip.label}</span>
            </button>
          ))}
        </div>
      )}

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

      <div className="coding-composer-shell" data-glass="chrome">
        <Textarea
          className="coding-composer-input"
          autosize
          minRows={1}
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
          <button
            type="button"
            className="coding-composer-send coding-composer-stop"
            aria-label={String(t('停止生成'))}
            onClick={() => void handleStopGeneration()}
          >
            <IconPlayerStop size={18} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className="coding-composer-send"
            aria-label={String(t('发送'))}
            disabled={!input.trim() || sending}
            onClick={() => void dispatchText(input)}
          >
            {sending ? <Loader size={16} color="white" /> : <IconSend size={18} aria-hidden="true" />}
          </button>
        )}
      </div>
    </div>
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
  const [loadingFiles, setLoadingFiles] = useState(true)
  const [listMode, setListMode] = useState<'tree' | 'flat'>('flat')
  const [listError, setListError] = useState('')
  const [fileFilter, setFileFilter] = useState('')
  const [drawerOpen, setDrawerOpen] = useState(false)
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
  const expandedDirsRef = useRef<Record<string, boolean>>({})
  expandedDirsRef.current = expandedDirs
  const autoOpenedRef = useRef(false)
  const selectedRef = useRef('')
  selectedRef.current = selected

  const isDirty = editing && content !== savedContent

  useEffect(() => {
    onDirtyChange(isDirty)
    return () => onDirtyChange(false)
  }, [isDirty, onDirtyChange])

  useEffect(() => {
    onEditingChange(editing)
    return () => onEditingChange(false)
  }, [editing, onEditingChange])

  const openFileNow = useCallback(
    async (path: string, startEditing = false) => {
      setDrawerOpen(false)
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
        const result = await platform.sandboxRead?.({ filePath: path, workingDirectory: project.workspaceKey })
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

  const loadDirectory = useCallback(
    async (dirPath: string): Promise<DirectoryEntry[] | null> => {
      if (typeof platform.sandboxLs !== 'function') return null
      const result = await platform.sandboxLs({ dirPath, workingDirectory: project.workspaceKey })
      if (!result?.success) {
        setListError(result?.error || String(t('文件列表加载失败。')))
        return null
      }
      const parsed = parseSandboxLsOutput(result.content || '', dirPath)
      setTreeEntries((prev) => ({ ...prev, [dirPath]: parsed }))
      return parsed
    },
    [project.workspaceKey, t]
  )

  const refresh = useCallback(async () => {
    setLoadingFiles(true)
    setListError('')
    try {
      await platform.sandboxInit?.({ workingDirectory: project.workspaceKey })
      let discoveredFiles: string[] = []
      if (typeof platform.sandboxLs === 'function') {
        const rootEntries = await loadDirectory('.')
        if (rootEntries !== null) {
          setListMode('tree')
          // Preserve currently expanded folders and refresh their contents without collapsing the tree.
          const openDirs = Object.entries(expandedDirsRef.current)
            .filter(([, isOpen]) => isOpen)
            .map(([dir]) => dir)
          if (openDirs.length > 0) {
            await Promise.all(openDirs.map((dir) => loadDirectory(dir).catch(() => null)))
          }
          const findResult = await platform.sandboxFind
            ?.({ dirPath: '.', pattern: '*', workingDirectory: project.workspaceKey })
            .catch(() => null)
          if (findResult?.success) {
            discoveredFiles = (findResult.content || '')
              .split('\n')
              .map((item) => item.trim().replace(/^\.\//, ''))
              .filter(Boolean)
              .sort((a, b) => a.localeCompare(b))
              .slice(0, 1000)
            setFlatFiles(discoveredFiles)
          } else {
            discoveredFiles = rootEntries.filter((entry) => !entry.isDir).map((entry) => entry.path)
          }
          if (!autoOpenedRef.current && !selectedRef.current) {
            const entryFile = pickEntryFile(discoveredFiles)
            if (entryFile) {
              autoOpenedRef.current = true
              void openFileNow(entryFile)
            }
          }
          return
        }
      }
      const result = await platform.sandboxFind?.({
        dirPath: '.',
        pattern: '*',
        workingDirectory: project.workspaceKey,
      })
      if (result && !result.success) {
        setListError(result.error || String(t('文件列表加载失败。')))
        setFlatFiles([])
        return
      }
      setListMode('flat')
      discoveredFiles = result?.success
        ? (result.content || '')
            .split('\n')
            .map((item) => item.trim().replace(/^\.\//, ''))
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b))
            .slice(0, 1000)
        : []
      setFlatFiles(discoveredFiles)
      if (!autoOpenedRef.current && !selectedRef.current) {
        const entryFile = pickEntryFile(discoveredFiles)
        if (entryFile) {
          autoOpenedRef.current = true
          void openFileNow(entryFile)
        }
      }
    } finally {
      setLoadingFiles(false)
    }
  }, [loadDirectory, openFileNow, project.workspaceKey, t])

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

  const requestOpen = (path: string) => {
    if (path === selected) {
      setDrawerOpen(false)
      return
    }
    if (isDirty) {
      setPendingAction({ kind: 'open', path })
      return
    }
    void openFileNow(path)
  }

  const requestNewFile = () => {
    setDrawerOpen(false)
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
      const result = await platform.sandboxWrite?.({
        filePath: selected,
        content,
        workingDirectory: project.workspaceKey,
      })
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
      const result = await platform.sandboxWrite?.({
        filePath: validated,
        content: '',
        workingDirectory: project.workspaceKey,
      })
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
      const result = await platform.sandboxDelete?.({ filePath: target, workingDirectory: project.workspaceKey })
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

  const runEditorHistoryCommand = useCallback((command: 'undo' | 'redo') => {
    const el = editorTextareaRef.current
    if (!el) return
    if (document.activeElement !== el) el.focus()
    try {
      if (typeof document.execCommand === 'function') {
        document.execCommand(command)
      }
    } catch {
      // Ignore unsupported execCommand environments.
    }
    setContent(el.value)
  }, [])

  const insertSnippet = useCallback((snippet: string) => {
    const el = editorTextareaRef.current
    const pairCenterOffset = snippet === '{ }' || snippet === '( )' || snippet === '[ ]' ? 1 : snippet.length
    const inserted = snippet === '{ }' ? '{}' : snippet === '( )' ? '()' : snippet === '[ ]' ? '[]' : snippet
    if (!el) {
      setContent((prev) => prev + inserted)
      return
    }
    insertTextPreservingUndo(el, inserted, pairCenterOffset, setContent)
  }, [])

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
      const lineStart = el.value.lastIndexOf('\n', start - 1) + 1
      const currentLine = el.value.slice(lineStart, start)
      const baseIndent = currentLine.match(/^\s*/)?.[0] || ''
      const extraIndent = /[{:([]\s*$/.test(currentLine) ? '  ' : ''
      if (baseIndent.length > 0 || extraIndent.length > 0) {
        event.preventDefault()
        const insertion = `\n${baseIndent}${extraIndent}`
        insertTextPreservingUndo(el, insertion, insertion.length, setContent)
      }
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
            style={{ paddingLeft: 12 + depth * 14 }}
            aria-expanded={isOpen}
            onClick={() => void toggleDirectory(entry.path)}
          >
            {isOpen ? (
              <IconChevronDown size={15} aria-hidden="true" />
            ) : (
              <IconChevronRight size={15} aria-hidden="true" />
            )}
            <IconFolderOpen size={15} aria-hidden="true" />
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
            className="coding-tree-file-row"
            style={{ paddingLeft: 14 + depth * 14 }}
            data-active={selected === entry.path ? 'true' : 'false'}
            onClick={() => requestOpen(entry.path)}
          >
            <IconFile size={15} aria-hidden="true" />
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
  const rootEntriesCount = listMode === 'tree' ? (treeEntries['.']?.length ?? 0) : flatFiles.length
  const totalCountBadge = flatFiles.length > 0 ? flatFiles.length : rootEntriesCount
  const showFlatSearchList = Boolean(fileFilter.trim()) || listMode === 'flat'

  const fileExplorerBody = (
    <div className="coding-explorer-sheet-body">
      <div className="coding-explorer-sheet-toolbar">
        <TextInput
          className="coding-explorer-search-input"
          value={fileFilter}
          onChange={(event) => setFileFilter(event.currentTarget.value)}
          placeholder={String(t('筛选文件'))}
          leftSection={<IconSearch size={15} />}
          rightSection={
            fileFilter ? (
              <ActionIcon
                size={36}
                variant="subtle"
                color="gray"
                aria-label={String(t('清除搜索'))}
                onClick={() => setFileFilter('')}
              >
                <IconX size={14} />
              </ActionIcon>
            ) : null
          }
        />
        <button
          type="button"
          className="coding-explorer-icon-btn"
          aria-label={String(t('新建文件'))}
          onClick={requestNewFile}
        >
          <IconPlus size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="coding-explorer-icon-btn"
          aria-label={String(t('刷新文件列表'))}
          onClick={() => void refresh()}
        >
          <IconRefresh size={17} aria-hidden="true" />
        </button>
      </div>

      <div className="coding-explorer-list">
        {listError ? (
          <Text size="xs" c="red" px="xs" py="sm" role="alert">
            {listError}
          </Text>
        ) : loadingFiles && totalCountBadge === 0 ? (
          <Group justify="center" py="lg">
            <Loader size="xs" />
          </Group>
        ) : showFlatSearchList ? (
          flatFiles.length === 0 ? (
            <Text size="xs" c="dimmed" px="xs" py="sm">
              {loadingFiles ? t('正在工作...') : t('暂无文件。')}
            </Text>
          ) : filteredFiles.length === 0 ? (
            <Text size="xs" c="dimmed" px="xs" py="sm">
              {t('没有匹配的文件。')}
            </Text>
          ) : (
            filteredFiles.map((path) => {
              const lang = detectFileLanguage(path)
              return (
                <button
                  type="button"
                  key={path}
                  className="coding-tree-file-row"
                  data-active={selected === path ? 'true' : 'false'}
                  onClick={() => requestOpen(path)}
                >
                  <IconFile size={15} aria-hidden="true" />
                  <span>{path}</span>
                  <small className="coding-file-ext">{lang.ext}</small>
                </button>
              )
            })
          )
        ) : rootEntriesCount === 0 ? (
          <Text size="xs" c="dimmed" px="xs" py="sm">
            {t('暂无文件。')}
          </Text>
        ) : (
          renderTreeLevel('.', 0)
        )}
      </div>
    </div>
  )

  return (
    <div className="coding-code-workspace">
      {/* Desktop/wide inline sidebar only; completely hidden on portrait mobile */}
      <aside className="coding-wide-explorer" data-glass="card" aria-label={String(t('项目文件'))}>
        <div className="coding-wide-explorer-head">
          <strong>{t('项目文件')}</strong>
          <span className="coding-section-count coding-tabular">{totalCountBadge}</span>
        </div>
        {fileExplorerBody}
      </aside>

      <section className="coding-editor-pane">
        {/* Single-row 44px file breadcrumb bar + exactly 2 equal-height controls */}
        <div className="coding-file-bar">
          <button
            type="button"
            className="coding-file-breadcrumb"
            aria-label={String(t('项目文件'))}
            onClick={() => setDrawerOpen(true)}
          >
            <IconFolderOpen size={16} aria-hidden="true" />
            {isDirty && <span className="coding-dirty-dot" title={String(t('未保存'))} aria-hidden="true" />}
            <span className="coding-file-breadcrumb-path">
              {selected || (loadingFiles ? String(t('正在工作...')) : String(t('项目文件')))}
            </span>
            <IconChevronDown size={15} className="coding-file-breadcrumb-caret" aria-hidden="true" />
          </button>

          <div className="coding-file-bar-actions">
            {selected && !selectedIsBinary && (
              <button
                type="button"
                className="coding-file-primary-btn"
                data-editing={editing ? 'true' : 'false'}
                disabled={saving}
                onClick={() => (editing ? void save() : setEditing(true))}
              >
                {saving ? <Loader size={13} color="white" /> : null}
                <span>{t(editing ? '保存' : '编辑')}</span>
              </button>
            )}
            <Menu position="bottom-end" withinPortal shadow="md">
              <Menu.Target>
                <button
                  type="button"
                  className="coding-file-more-btn"
                  aria-label={String(t('展开更多工具'))}
                >
                  <IconDots size={18} aria-hidden="true" />
                </button>
              </Menu.Target>
              <Menu.Dropdown className="coding-glass-menu">
                {selected && !selectedIsBinary && (
                  <>
                    <Menu.Item
                      leftSection={softWrap ? <IconCheck size={15} /> : <IconCode size={15} />}
                      onClick={() => setSoftWrap((prev) => !prev)}
                    >
                      {t('自动换行')}
                    </Menu.Item>
                    <Menu.Item
                      leftSection={copied ? <IconCheck size={15} /> : <IconCopy size={15} />}
                      onClick={() => void handleCopyContent()}
                    >
                      {t(copied ? '已复制' : '复制')}
                    </Menu.Item>
                  </>
                )}
                {selected && !selectedIsBinary && editing && (
                  <Menu.Item
                    leftSection={<IconArrowBackUp size={15} />}
                    onClick={() => {
                      setContent(savedContent)
                      setEditing(false)
                      setFeedback(null)
                    }}
                  >
                    {t(isDirty ? '撤销修改' : '取消')}
                  </Menu.Item>
                )}
                <Menu.Item leftSection={<IconPlus size={15} />} onClick={requestNewFile}>
                  {t('新建文件')}
                </Menu.Item>
                {selected && (
                  <Menu.Item
                    color="red"
                    leftSection={<IconTrash size={15} />}
                    onClick={() => setDeleteFileTarget(selected)}
                  >
                    {t('删除文件')}
                  </Menu.Item>
                )}
              </Menu.Dropdown>
            </Menu>
          </div>
        </div>

        {feedback && (
          <div
            className="coding-editor-feedback"
            data-kind={feedback.kind}
            role={feedback.kind === 'error' ? 'alert' : 'status'}
          >
            {feedback.text}
          </div>
        )}

        {selected ? (
          selectedIsBinary ? (
            <div className="coding-editor-empty">
              <IconArchive size={22} aria-hidden="true" />
              <Text size="sm" c="dimmed" ta="center">
                {t('该文件为二进制格式，暂不支持在文本编辑器中打开或修改。')}
              </Text>
            </div>
          ) : editing ? (
            <div className="coding-editor-active-wrap">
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

              {/* Bottom thumb-zone Liquid Glass symbol toolbar — prevents keyboard blur on tap */}
              <div
                className="coding-symbol-bar"
                data-glass="chrome"
                data-yachiyo-tab-swipe="block"
                role="toolbar"
                aria-label={String(t('插入缩进'))}
              >
                <button
                  type="button"
                  className="coding-symbol-btn coding-symbol-btn-icon"
                  aria-label={String(t('撤销'))}
                  onPointerDown={(event) => event.preventDefault()}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => runEditorHistoryCommand('undo')}
                >
                  <IconArrowBackUp size={17} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="coding-symbol-btn coding-symbol-btn-icon"
                  aria-label="Redo"
                  onPointerDown={(event) => event.preventDefault()}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => runEditorHistoryCommand('redo')}
                >
                  <IconArrowForwardUp size={17} aria-hidden="true" />
                </button>
                <span className="coding-symbol-divider" aria-hidden="true" />
                <button
                  type="button"
                  className="coding-symbol-btn"
                  onPointerDown={(event) => event.preventDefault()}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => insertSnippet('  ')}
                >
                  Tab
                </button>
                {MOBILE_SYMBOL_KEYS.map((symbol) => (
                  <button
                    key={symbol}
                    type="button"
                    className="coding-symbol-btn"
                    onPointerDown={(event) => event.preventDefault()}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => insertSnippet(symbol)}
                  >
                    {symbol}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="coding-readonly-wrap">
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
            </div>
          )
        ) : (
          <div className="coding-editor-empty">
            {loadingFiles ? (
              <Loader size="sm" />
            ) : (
              <>
                <IconCode size={24} aria-hidden="true" />
                <Text c="dimmed" size="sm">
                  {t('选择一个文件查看内容。')}
                </Text>
                <Group gap="xs">
                  <Button size="compact-sm" variant="light" onClick={() => setDrawerOpen(true)}>
                    {t('项目文件')}
                  </Button>
                  <Button size="compact-sm" variant="subtle" leftSection={<IconPlus size={15} />} onClick={requestNewFile}>
                    {t('新建文件')}
                  </Button>
                </Group>
              </>
            )}
          </div>
        )}
      </section>

      {/* 70vh Liquid Glass Bottom Sheet File Drawer */}
      <AdaptiveModal
        className="coding-file-sheet"
        opened={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={
          <Group justify="center" gap={6}>
            <Text fw={650} size="sm">
              {t('项目文件')}
            </Text>
            <Badge size="xs" variant="light" color="gray" className="coding-tabular">
              {totalCountBadge}
            </Badge>
          </Group>
        }
        centered
      >
        {fileExplorerBody}
      </AdaptiveModal>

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

function OperationDiffBlock({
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
    <div className="coding-diff-section">
      <div className="coding-diff-header">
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

        <div className="coding-diff-header-right">
          <span className="coding-diff-stat-add coding-tabular">+{diff.added}</span>
          <span className="coding-diff-stat-del coding-tabular">-{diff.removed}</span>
          {change.state === 'pending' && project && (
            <div className="coding-diff-file-actions">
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
            </div>
          )}
        </div>
      </div>

      {!collapsed && (
        <div className="coding-diff" role="region" aria-label={operation.path}>
          {diff.hunkCount === 0 ? (
            <div className="coding-diff-empty">{t('无内容变化。')}</div>
          ) : (
            <div className="coding-diff-scroll">
              {renderedLines.map((line, index) => (
                <div
                  key={`${operation.path}:${line.kind}:${line.oldLine ?? ''}:${line.newLine ?? ''}:${index}`}
                  className="coding-diff-line"
                  data-kind={line.kind}
                >
                  <span className="coding-diff-ln coding-diff-ln-single coding-tabular" aria-hidden="true">
                    {line.newLine ?? line.oldLine ?? ''}
                  </span>
                  <span className="coding-diff-ln coding-diff-ln-old coding-tabular" aria-hidden="true">
                    {line.oldLine ?? ''}
                  </span>
                  <span className="coding-diff-ln coding-diff-ln-new coding-tabular" aria-hidden="true">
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
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function ChangesView({ projectId }: { projectId: string }) {
  const { t } = useTranslation()
  const { data: project } = useCodingProject(projectId)
  const { data: changes = EMPTY_CHANGES, refetch } = useCodingChangeSets(projectId)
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
    <div className="coding-pane-scroll">
      <div className="coding-changes-pane">
        <div className="coding-section-head">
          <Group gap="xs">
            <span className="coding-section-title">{t('变更集')}</span>
            {pendingCount > 0 && (
              <Badge size="xs" variant="light" color="yellow" className="coding-tabular">
                {t('{{count}} 项待审', { count: pendingCount })}
              </Badge>
            )}
          </Group>
          <button
            type="button"
            className="coding-icon-action-btn"
            aria-label={String(t('刷新变更'))}
            onClick={() => void refetch()}
          >
            <IconRefresh size={16} aria-hidden="true" />
          </button>
        </div>

        {feedback && (
          <Alert
            color={feedback.kind === 'error' ? 'red' : 'green'}
            role={feedback.kind === 'error' ? 'alert' : 'status'}
            className="coding-inline-alert"
          >
            {feedback.text}
          </Alert>
        )}

        {sortedChanges.length === 0 && (
          <div className="coding-empty-state" data-glass="card">
            <IconGitBranch size={18} aria-hidden="true" />
            <span>{t('Agent 提出的文件修改会在这里等待审查。')}</span>
          </div>
        )}

        {sortedChanges.map((change) => {
          const entry = computedChangeDiffs.get(change.id)
          const totals = entry?.totals ?? { added: 0, removed: 0 }
          return (
            <section key={change.id} className="coding-change-group" data-glass="card">
              <div className="coding-change-head">
                <div className="coding-change-meta">
                  <strong className="coding-change-objective">{change.objective}</strong>
                  <div className="coding-change-subline">
                    <Badge size="xs" variant="light" color={changeStateBadgeColor(change.state)}>
                      {t(change.state)}
                    </Badge>
                    <span className="coding-tabular">
                      {t('{{count}} 个文件', { count: change.operations.length })} ·{' '}
                      {formatRelativeTime(change.createdAt, t)}
                    </span>
                    <span className="coding-diff-stat-add coding-tabular">+{totals.added}</span>
                    <span className="coding-diff-stat-del coding-tabular">-{totals.removed}</span>
                  </div>
                </div>
                {change.state === 'pending' && project && (
                  <div className="coding-change-batch-actions">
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
                  </div>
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
              </div>

              {change.error && (
                <Alert color="red" className="coding-inline-alert" m="xs">
                  {change.error}
                </Alert>
              )}

              <div className="coding-change-operations">
                {change.operations.map((operation) => {
                  const precomputed = entry?.diffs.get(operation.path) ?? buildOperationUnifiedDiff(operation)
                  return (
                    <OperationDiffBlock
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
              </div>
            </section>
          )
        })}
      </div>
    </div>
  )
}

function RunView({
  projectId,
  capability,
  onAskAiToFix,
  quickActionTrigger,
}: {
  projectId: string
  capability: ToolchainCapabilitySnapshot | null
  onAskAiToFix: (prompt: string) => void
  quickActionTrigger: { id: string; kind: 'build' | 'preview' } | null
}) {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const reducedMotion = useReducedMotion()
  const pillTransition = useMemo(() => resolveMobileTransition(SPRING_SNAPPY, reducedMotion), [reducedMotion])
  const { data: project } = useCodingProject(projectId)
  const { data: builds = EMPTY_BUILDS, refetch } = useCodingBuildRuns(projectId)
  const { data: artifacts = EMPTY_ARTIFACTS, refetch: refetchArtifacts } = useCodingArtifacts(projectId)

  const profile = project ? getBuildTargetProfile(project.targetId) : null
  const isWebProject = profile?.category === 'web'
  const [subTab, setSubTab] = useState<RunSubTabId>('preview')
  const [selectedRunId, setSelectedRunId] = useState('')
  const [log, setLog] = useState('')
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [copiedLog, setCopiedLog] = useState(false)
  const [previewReloadKey, setPreviewReloadKey] = useState(0)
  const [previewStartingPort, setPreviewStartingPort] = useState<number | null>(null)
  const [previewStartingRun, setPreviewStartingRun] = useState<CodingBuildRun | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [inspection, setInspection] = useState<(NativeApkInspection & { workspacePath: string }) | null>(null)
  const [busy, setBusy] = useState('')
  const mountedRef = useRef(true)
  const previewProbeCancelledRef = useRef(false)
  const previewStartingRunRef = useRef<CodingBuildRun | null>(null)
  previewStartingRunRef.current = previewStartingRun
  const lastTriggerRef = useRef('')

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      previewProbeCancelledRef.current = true
    }
  }, [])
  const logContainerRef = useRef<HTMLDivElement>(null)
  const logAutoScrollRef = useRef(true)
  const logCursorRef = useRef<{ runId: string; stdoutOffset: number; stderrOffset: number; text: string }>({
    runId: '',
    stdoutOffset: 0,
    stderrOffset: 0,
    text: '',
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

  // Incremental offset-based log polling (never re-fetches full log from offset=0 every 1.5s).
  const readLog = useCallback(async (run: CodingBuildRun, reset = false) => {
    setSelectedRunId(run.id)
    if (!run.nativeJobId) {
      logCursorRef.current = { runId: run.id, stdoutOffset: 0, stderrOffset: 0, text: '' }
      setLog('')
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
    const baseText = sameRun ? logCursorRef.current.text : ''
    const nextText = chunk ? `${baseText}${chunk}` : baseText
    const nextStdoutOffset =
      typeof out.stdoutOffset === 'number' ? out.stdoutOffset : stdoutOffset + (out.stdout?.length ?? 0)
    const nextStderrOffset =
      typeof out.stderrOffset === 'number' ? out.stderrOffset : stderrOffset + (out.stderr?.length ?? 0)
    logCursorRef.current = {
      runId: run.id,
      stdoutOffset: nextStdoutOffset,
      stderrOffset: nextStderrOffset,
      text: nextText,
    }
    setLog(nextText)
  }, [])

  const selectedRunRef = useRef<CodingBuildRun | null>(null)
  selectedRunRef.current = selectedRun

  useEffect(() => {
    const activeRun = selectedRunRef.current
    if (!activeRun?.nativeJobId) return
    void readLog(activeRun, logCursorRef.current.runId !== activeRun.id)
    if (activeRun.state !== 'queued' && activeRun.state !== 'running') return
    const timer = window.setInterval(() => {
      const current = selectedRunRef.current
      if (current) void readLog(current, false)
    }, 1_500)
    return () => window.clearInterval(timer)
  }, [selectedRun?.id, selectedRun?.nativeJobId, selectedRun?.state, selectedRun?.completedAt, readLog])

  useEffect(() => {
    const el = logContainerRef.current
    if (!el || !logAutoScrollRef.current) return
    el.scrollTop = el.scrollHeight
  }, [log, errorsOnly, effectiveSubTab])

  const start = useCallback(
    async (kind: 'install' | 'build' | 'test' | 'preview') => {
      if (!project || !profile) return
      setBusy(kind)
      setPreviewError('')
      setSubTab(kind === 'preview' ? 'preview' : 'logs')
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
        logCursorRef.current = { runId: run.id, stdoutOffset: 0, stderrOffset: 0, text: '' }
        setLog('')
        setSelectedRunId(run.id)

        if (kind === 'preview' && previewPort > 0) {
          previewProbeCancelledRef.current = false
          setPreviewStartingRun(run)
          setPreviewStartingPort(previewPort)
          let ready = false
          let probeError = 'preview_timeout'
          const deadline = Date.now() + PREVIEW_READY_TIMEOUT_MS
          while (Date.now() < deadline) {
            if (previewProbeCancelledRef.current || !mountedRef.current) break
            const remaining = Math.max(1_000, Math.min(20_000, deadline - Date.now()))
            const probe = await waitForLocalPreviewReady({
              port: previewPort,
              path: '/',
              timeoutMs: remaining,
              nativeJobId: run.nativeJobId,
            })
            if (previewProbeCancelledRef.current || !mountedRef.current) break
            if (probe.ready) {
              ready = true
              break
            }
            probeError = probe.error || 'preview_timeout'
            if (probeError === 'preview_process_exited') break
          }
          if (mountedRef.current) {
            setPreviewStartingPort(null)
            setPreviewStartingRun(null)
          }
          if (previewProbeCancelledRef.current || !mountedRef.current) {
            await stopCodingBuildRun(run).catch(() => undefined)
            if (mountedRef.current) await refetch()
            return
          }
          if (!ready) {
            // Always stop timed-out / broken preview jobs so no orphan server process leaks.
            await stopCodingBuildRun(run).catch(() => undefined)
            setPreviewError(formatCodingError(probeError, t))
            await readLog(run, true)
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
        if (mountedRef.current) {
          setPreviewStartingPort(null)
          setPreviewStartingRun(null)
          setLog(formatCodingError(reason, t))
        }
      } finally {
        if (mountedRef.current) setBusy('')
      }
    },
    [profile, project, readLog, refetch, t]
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
      setLog(String(t('未找到 APK。请先完成 Debug 构建。')))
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
    selectedRun?.state === 'failed' || (log.trim().length > 0 && logAnalysis.errorCount > 0)
  )

  const subTabs: ReadonlyArray<{ id: RunSubTabId; label: string; badge?: number | 'dot' }> = useMemo(() => {
    const list: Array<{ id: RunSubTabId; label: string; badge?: number | 'dot' }> = []
    if (isWebProject) {
      list.push({ id: 'preview', label: String(t('预览')), badge: safePreviewUrl ? 'dot' : undefined })
    }
    list.push({
      id: 'logs',
      label: String(t('日志')),
      badge: logAnalysis.errorCount > 0 ? logAnalysis.errorCount : undefined,
    })
    list.push({
      id: 'artifacts',
      label: String(t('产物')),
      badge: artifacts.length > 0 ? artifacts.length : undefined,
    })
    return list
  }, [artifacts.length, isWebProject, logAnalysis.errorCount, safePreviewUrl, t])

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
                  onClick={() => setSubTab(item.id)}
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
          <button
            type="button"
            className="coding-sandbox-notice-link"
            onClick={() => void navigate({ to: '/settings/developer-environment' })}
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

      {capability?.sandboxReady && profile?.category === 'android' && !capability.androidToolchainReady && (
        <div className="coding-sandbox-notice coding-sandbox-notice-compact" role="status">
          <button
            type="button"
            className="coding-sandbox-notice-link"
            onClick={() => void navigate({ to: '/settings/developer-environment' })}
          >
            <span className="coding-status-dot" data-tone="offline" aria-hidden="true" />
            <span className="coding-sandbox-notice-text">Android SDK {t('未安装')}</span>
            <span className="coding-sandbox-notice-cta">
              {t('配置开发环境')}
              <IconChevronRight size={14} aria-hidden="true" />
            </span>
          </button>
        </div>
      )}

      {effectiveSubTab === 'preview' && isWebProject && (
        <div className="coding-preview-panel">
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
                  disabled={busy === 'preview'}
                  onClick={() => void start('preview')}
                >
                  {busy === 'preview' ? <Loader size={13} color="white" /> : <IconPlayerPlay size={14} aria-hidden="true" />}
                  <span>{t('预览')}</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="coding-icon-action-btn"
                    aria-label={String(t('重新加载预览'))}
                    disabled={!safePreviewUrl}
                    onClick={() => setPreviewReloadKey((value) => value + 1)}
                  >
                    <IconRefresh size={16} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="coding-icon-action-btn"
                    aria-label={String(t('外部打开'))}
                    disabled={!safePreviewUrl}
                    onClick={() => void openExternalPreview()}
                  >
                    <IconExternalLink size={16} aria-hidden="true" />
                  </button>
                  {(activePreviewRun || previewStartingRun) && (
                    <button
                      type="button"
                      className="coding-icon-action-btn coding-icon-action-danger"
                      aria-label={String(t('停止预览'))}
                      onClick={() => {
                        previewProbeCancelledRef.current = true
                        const targetRun = activePreviewRun || previewStartingRunRef.current
                        setPreviewStartingPort(null)
                        setPreviewStartingRun(null)
                        if (targetRun) void stop(targetRun)
                      }}
                    >
                      <IconPlayerStop size={16} aria-hidden="true" />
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
                onClick={() => {
                  previewProbeCancelledRef.current = true
                  const targetRun = previewStartingRunRef.current || activePreviewRun
                  setPreviewStartingPort(null)
                  setPreviewStartingRun(null)
                  if (targetRun) void stop(targetRun)
                }}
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
                loading={busy === 'preview'}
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
                loading={busy === 'preview'}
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

          <div className="coding-log-toolbar">
            {sortedBuilds.length > 0 ? (
              <select
                className="coding-run-select"
                aria-label={String(t('运行记录'))}
                value={selectedRun?.id || ''}
                onChange={(event) => {
                  const nextRun = sortedBuilds.find((item) => item.id === event.currentTarget.value)
                  if (nextRun) void readLog(nextRun, true)
                }}
              >
                {sortedBuilds.map((run) => (
                  <option key={run.id} value={run.id}>
                    {`${String(t(run.kind))} · ${String(t(run.state))} · ${formatRelativeTime(run.startedAt, t)} (${formatDurationMs(run.startedAt, run.completedAt)})`}
                  </option>
                ))}
              </select>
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
                {logAnalysis.errorCount > 0 ? ` (${logAnalysis.errorCount})` : ''}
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

            {showAiFixCta && (
              <button
                type="button"
                className="coding-ai-fix-fab"
                data-glass="chrome"
                onClick={handleSendErrorToAi}
              >
                <IconWand size={16} aria-hidden="true" />
                <span>{t('把报错发给 AI 修复')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {effectiveSubTab === 'artifacts' && (
        <div className="coding-pane-scroll">
          <div className="coding-artifacts-pane">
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
  const [capability, setCapability] = useState<ToolchainCapabilitySnapshot | null>(null)
  const [hasUnsavedFile, setHasUnsavedFile] = useState(false)
  const [isEditingFile, setIsEditingFile] = useState(false)
  const [dirtyPrompt, setDirtyPrompt] = useState<DirtyPromptState | null>(null)
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const [deletingProject, setDeletingProject] = useState(false)
  const [syncingOut, setSyncingOut] = useState(false)
  const [syncMessage, setSyncMessage] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null)
  const [queuedPrompt, setQueuedPrompt] = useState<QueuedAiPrompt | null>(null)
  const [quickActionTrigger, setQuickActionTrigger] = useState<{ id: string; kind: 'build' | 'preview' } | null>(null)

  const hasUnsavedRef = useRef(false)
  hasUnsavedRef.current = hasUnsavedFile
  const dirtyPromptRef = useRef<DirtyPromptState | null>(null)
  dirtyPromptRef.current = dirtyPrompt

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

  const triggerPrimaryRun = useCallback(() => {
    guardedNavigate(() => {
      setTab('run')
      setQuickActionTrigger({ id: uuidv4(), kind: primaryActionKind })
    })
  }, [guardedNavigate, primaryActionKind])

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
            {isBuildActive ? (
              <Loader size={13} />
            ) : (
              <IconPlayerPlay size={14} aria-hidden="true" />
            )}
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
                    guardedNavigate(() => setTab(item.id))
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
          <Button size="compact-xs" variant="light" loading={syncingOut} onClick={() => void syncOut()}>
            {t('写回目录')}
          </Button>
        </div>
      )}

      {syncMessage && (
        <Alert color={syncMessage.kind === 'error' ? 'red' : 'green'} className="coding-inline-alert">
          {syncMessage.text}
        </Alert>
      )}

      <div className="coding-project-layout">
        {/* CodingProjectSummary is hidden on portrait/rail via CSS, shown only on wide tablet/desktop sidebar */}
        <div className="coding-wide-summary-slot">
          <CodingProjectSummary project={project} onShowRuns={() => guardedNavigate(() => setTab('run'))} />
        </div>

        <div className="coding-workspace-stage">
          {tab === 'conversation' && (
            <ConversationView
              key={project.taskId}
              taskId={project.taskId}
              hasFailedBuild={hasFailedBuild}
              queuedPrompt={queuedPrompt}
              onConsumeQueuedPrompt={handleConsumeQueuedPrompt}
              onRequestBuildErrorPrompt={handleRequestBuildErrorPrompt}
              onSwitchTab={setTab}
            />
          )}
          {tab === 'project' && (
            <ProjectView
              key={project.id}
              project={project}
              onDirtyChange={setHasUnsavedFile}
              onEditingChange={setIsEditingFile}
            />
          )}
          {tab === 'changes' && <ChangesView key={project.id} projectId={project.id} />}
          {tab === 'run' && (
            <RunView
              key={project.id}
              projectId={project.id}
              capability={capability}
              onAskAiToFix={handleAskAiToFix}
              quickActionTrigger={quickActionTrigger}
            />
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
