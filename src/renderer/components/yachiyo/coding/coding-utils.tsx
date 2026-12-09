import { Button } from '@mantine/core'
import {
  IconAlertTriangle,
  IconBrandAndroid,
  IconBrowser,
  IconCode,
  IconDeviceMobile,
  IconFolderCode,
  IconTerminal2,
} from '@tabler/icons-react'
import type { useNavigate } from '@tanstack/react-router'
import { Component, type ErrorInfo, type ReactNode } from 'react'
import {
  getBuildTargetProfile,
  type BuildTargetId,
  type CodingArtifact,
  type CodingBuildRun,
  type CodingChangeOperation,
  type CodingChangeSet,
  type CodingProjectRecord,
  type Message,
  type MessageToolCallPart,
} from '@shared/types'
import { setAgentWorkingDirectory } from '@/mobile/agent-broker'
import { saveAgentSessionConfig } from '@/mobile/agent-session-config'
import { codingErrorMessagePayload } from '@/mobile/coding-projects'
import platform from '@/platform'
import { taskSessionStore } from '@/stores/taskSessionStore'

// Module-level empty arrays prevent render-time reference churn & infinite useEffect loops.
export const EMPTY_PROJECTS: readonly CodingProjectRecord[] = []
export const EMPTY_CHANGES: readonly CodingChangeSet[] = []
export const EMPTY_BUILDS: readonly CodingBuildRun[] = []
export const EMPTY_ARTIFACTS: readonly CodingArtifact[] = []
export const EMPTY_MESSAGES: readonly Message[] = []

export const IGNORED_EXPLORER_DIRS = new Set([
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

export const BINARY_FILE_EXTENSIONS = new Set([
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

export const ENTRY_FILE_CANDIDATES = [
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

export const MAX_READONLY_RENDER_LINES = 1500
export const MAX_INITIAL_DIFF_LINES = 300
export const MAX_LOG_RENDER_LINES = 3_000
export const PREVIEW_READY_TIMEOUT_MS = 40_000
export const MOBILE_SYMBOL_KEYS = ['{ }', '( )', '[ ]', '=', '=>', ';', "'", '"', '/', ':'] as const

export type HomeCategoryFilter = 'all' | 'web' | 'android' | 'runtime'
export type WorkspaceTabId = 'conversation' | 'project' | 'changes' | 'run'
export type RunSubTabId = 'preview' | 'logs' | 'artifacts'

export interface QueuedAiPrompt {
  id: string
  text: string
  autoSend: boolean
}

export interface ProjectHomeMeta {
  pendingChanges: number
  lastBuildState?: CodingBuildRun['state']
}

export interface DirectoryEntry {
  name: string
  path: string
  isDir: boolean
  size: number
}

export interface DirtyPromptState {
  onConfirm: () => void
  onCancel: () => void
}

export class CodingErrorBoundary extends Component<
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
            <Button size="compact-sm" variant="light" onClick={() => this.setState({ error: null })}>
              {this.props.retryLabel}
            </Button>
          </div>
        </main>
      )
    }
    return this.props.children
  }
}

export function isBinaryFilePath(filePath: string): boolean {
  const dot = filePath.lastIndexOf('.')
  if (dot < 0) return false
  return BINARY_FILE_EXTENSIONS.has(filePath.slice(dot + 1).toLowerCase())
}

export function isTouchDeviceViewport(): boolean {
  if (typeof window === 'undefined') return false
  return Boolean(window.matchMedia?.('(pointer: coarse)')?.matches || window.innerWidth <= 768)
}

export function parseSandboxLsOutput(raw: string, parentDir: string): DirectoryEntry[] {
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

export function pickEntryFile(files: readonly string[]): string | null {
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

export function compactTargetSubtitle(targetId: BuildTargetId): string {
  if (targetId === 'web-static') return 'HTML · JS'
  if (targetId === 'web-vite') return 'Vite · TS'
  if (targetId === 'web-pwa') return 'PWA · TS'
  if (targetId === 'node') return 'Node.js'
  if (targetId === 'python') return 'Python 3'
  if (targetId === 'android-capacitor') return 'Capacitor · APK'
  if (targetId === 'android-kotlin') return 'Kotlin · APK'
  return getBuildTargetProfile(targetId).label
}

export function targetBadgeKind(targetId: BuildTargetId): 'web' | 'android' | 'python' | 'node' | 'other' {
  if (targetId.startsWith('android')) return 'android'
  if (targetId === 'python') return 'python'
  if (targetId === 'node') return 'node'
  if (targetId.startsWith('web')) return 'web'
  return 'other'
}

export function TargetIcon({ targetId, size = 18 }: { targetId: BuildTargetId; size?: number }) {
  if (targetId.startsWith('android')) return <IconBrandAndroid size={size} aria-hidden="true" />
  if (targetId === 'python') return <IconFolderCode size={size} aria-hidden="true" />
  if (targetId === 'node') return <IconTerminal2 size={size} aria-hidden="true" />
  if (targetId === 'web-pwa') return <IconDeviceMobile size={size} aria-hidden="true" />
  if (targetId === 'web-vite') return <IconCode size={size} aria-hidden="true" />
  return <IconBrowser size={size} aria-hidden="true" />
}

export function detectFileLanguage(filePath: string): { label: string; ext: string } {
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

export function formatDurationMs(startedAt: number, completedAt?: number): string {
  const elapsedMs = Math.max(0, (completedAt || Date.now()) - startedAt)
  if (elapsedMs < 1000) return `${elapsedMs}ms`
  const seconds = elapsedMs / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const mins = Math.floor(seconds / 60)
  const remSec = Math.floor(seconds % 60)
  return `${mins}m ${String(remSec).padStart(2, '0')}s`
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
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

export function formatRelativeTime(timestamp: number, t: (key: string, opts?: Record<string, unknown>) => unknown): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (diffSec < 60) return String(t('刚刚'))
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return String(t('{{count}} 分钟前', { count: diffMin }))
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return String(t('{{count}} 小时前', { count: diffHr }))
  return String(t('{{count}} 天前', { count: Math.floor(diffHr / 24) }))
}

export function changeStateBadgeColor(state: CodingChangeSet['state']): string {
  if (state === 'applied') return 'green'
  if (state === 'pending' || state === 'applying') return 'yellow'
  if (state === 'conflict' || state === 'failed') return 'red'
  return 'gray'
}

export function operationKindLabelKey(kind: CodingChangeOperation['kind']): string {
  if (kind === 'create') return '新增'
  if (kind === 'delete') return '删除操作'
  return '修改'
}

export function formatCodingError(
  reason: unknown,
  t: (key: string, opts?: Record<string, unknown>) => unknown
): string {
  const payload = codingErrorMessagePayload(reason)
  if (payload) return String(t(payload.key, payload.params))
  return reason instanceof Error ? reason.message : String(reason)
}

export function toolCallDisplayLabel(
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

export async function openProjectInAgent(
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
