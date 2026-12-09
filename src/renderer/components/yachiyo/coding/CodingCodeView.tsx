import { Alert, Button, Group, Loader, Menu, Stack, Text, TextInput } from '@mantine/core'
import {
  IconArchive,
  IconArrowBackUp,
  IconArrowForwardUp,
  IconCheck,
  IconChevronDown,
  IconCode,
  IconCopy,
  IconDots,
  IconFolderOpen,
  IconPlus,
  IconTrash,
} from '@tabler/icons-react'
import { type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { validateWorkspaceRelativePath } from '@shared/agent/workspace'
import type { CodingProjectRecord } from '@shared/types'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import platform from '@/platform'
import { codingProjectStorage } from '@/storage/CodingProjectStorage'
import { invalidateCodingProject } from '@/stores/codingProjectStore'
import { CodingFileExplorerBody, CodingFileExplorerSheet } from './CodingFileExplorerSheet'
import {
  copyTextToClipboard,
  detectFileLanguage,
  type DirectoryEntry,
  formatCodingError,
  isBinaryFilePath,
  MAX_READONLY_RENDER_LINES,
  MOBILE_SYMBOL_KEYS,
  parseSandboxLsOutput,
  pickEntryFile,
} from './coding-utils'
import { highlightCodeLines } from './highlightCodeLine'
import { useEditorHistory } from './useEditorHistory'

function lineStartOffset(text: string, zeroBasedLine: number): number {
  if (zeroBasedLine <= 0 || !text) return 0
  let line = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1
      if (line === zeroBasedLine) return i + 1
    }
  }
  return text.length
}

export function CodingCodeView({
  project,
  wideExplorerHost,
  workspaceRevision,
  discardSignal,
  onDirtyChange,
  onEditingChange,
}: {
  project: CodingProjectRecord
  wideExplorerHost: HTMLDivElement | null
  workspaceRevision: number
  discardSignal: number
  onDirtyChange: (dirty: boolean) => void
  onEditingChange: (editing: boolean) => void
}) {
  const { t } = useTranslation()
  const editorHistory = useEditorHistory('')
  const content = editorHistory.value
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
  const [savedContent, setSavedContent] = useState('')
  const [editing, setEditing] = useState(false)
  const [softWrap, setSoftWrap] = useState(false)
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null)
  const [externalDiskUpdate, setExternalDiskUpdate] = useState<
    { path: string; kind: 'updated'; diskContent: string } | { path: string; kind: 'deleted' } | null
  >(null)
  const [pendingAction, setPendingAction] = useState<
    { kind: 'open'; path: string } | { kind: 'new-file' } | { kind: 'discard-edit' } | null
  >(null)
  const [newFileOpen, setNewFileOpen] = useState(false)
  const [newFilePath, setNewFilePath] = useState('')
  const [newFileError, setNewFileError] = useState('')
  const [creatingFile, setCreatingFile] = useState(false)
  const [deleteFileTarget, setDeleteFileTarget] = useState<string | null>(null)
  const [deletingFile, setDeletingFile] = useState(false)
  const gutterRef = useRef<HTMLDivElement>(null)
  const editorTextareaRef = useRef<HTMLTextAreaElement>(null)
  const readonlyScrollRef = useRef<HTMLDivElement>(null)
  const pendingScrollLineRef = useRef<number | null>(null)
  const openReqSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const expandedDirsRef = useRef<Record<string, boolean>>({})
  expandedDirsRef.current = expandedDirs
  const autoOpenedRef = useRef(false)
  const selectedRef = useRef('')
  selectedRef.current = selected
  const selectedIsBinaryRef = useRef(false)
  selectedIsBinaryRef.current = selectedIsBinary
  const savedContentRef = useRef('')
  savedContentRef.current = savedContent
  const lastRevisionRef = useRef(workspaceRevision)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      openReqSeqRef.current += 1
    }
  }, [])

  const isDirty = editing && content !== savedContent
  const isDirtyRef = useRef(false)
  isDirtyRef.current = isDirty

  useEffect(() => {
    onDirtyChange(isDirty)
    return () => onDirtyChange(false)
  }, [isDirty, onDirtyChange])

  useEffect(() => {
    onEditingChange(editing)
    return () => onEditingChange(false)
  }, [editing, onEditingChange])

  useEffect(() => {
    if (discardSignal <= 0) return
    editorHistory.reset(savedContentRef.current, 0, 0)
    setEditing(false)
    setFeedback(null)
    setExternalDiskUpdate(null)
  }, [discardSignal, editorHistory.reset])

  const captureReadonlyTopLine = useCallback((): number => {
    const container = readonlyScrollRef.current
    if (!container || container.scrollTop <= 0) return 0
    const firstRow = container.querySelector<HTMLElement>('.coding-code-line')
    const rowHeight = firstRow && firstRow.offsetHeight > 0 ? firstRow.offsetHeight : 21.6
    return Math.max(0, Math.floor(container.scrollTop / rowHeight))
  }, [])

  const captureEditorTopLine = useCallback((): number => {
    const el = editorTextareaRef.current
    if (!el || el.scrollTop <= 0) return 0
    return Math.max(0, Math.floor(el.scrollTop / 22))
  }, [])

  const openFileNow = useCallback(
    async (path: string, startEditing = false) => {
      const reqSeq = ++openReqSeqRef.current
      setDrawerOpen(false)
      setExternalDiskUpdate(null)
      pendingScrollLineRef.current = 0
      if (isBinaryFilePath(path)) {
        setSelected(path)
        setSelectedIsBinary(true)
        editorHistory.reset('', 0, 0)
        setSavedContent('')
        setEditing(false)
        setFeedback(null)
        return
      }
      try {
        await platform.sandboxInit?.({ workingDirectory: project.workspaceKey })
        if (reqSeq !== openReqSeqRef.current || !mountedRef.current) return
        const result = await platform.sandboxRead?.({ filePath: path, workingDirectory: project.workspaceKey })
        if (reqSeq !== openReqSeqRef.current || !mountedRef.current) return
        if (result && !result.success) {
          if (result.error === 'sandbox_binary_file') {
            setSelected(path)
            setSelectedIsBinary(true)
            editorHistory.reset('', 0, 0)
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
        editorHistory.reset(text, 0, 0)
        setSavedContent(text)
        setEditing(startEditing)
        setFeedback(null)
      } catch (reason) {
        if (reqSeq !== openReqSeqRef.current || !mountedRef.current) return
        setFeedback({
          kind: 'error',
          text: reason instanceof Error && reason.message ? reason.message : String(t('读取文件失败。')),
        })
      }
    },
    [editorHistory.reset, project.workspaceKey, t]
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

  // Keep-Alive disk sync: when AI changesets are applied/reverted or SAF syncs in, refresh tree & hot-reload or surface conflict.
  useEffect(() => {
    if (workspaceRevision === lastRevisionRef.current) return
    lastRevisionRef.current = workspaceRevision
    let cancelled = false
    void (async () => {
      await refresh()
      const currentPath = selectedRef.current
      if (cancelled || !currentPath || selectedIsBinaryRef.current) return
      const res = await platform.sandboxRead
        ?.({ filePath: currentPath, workingDirectory: project.workspaceKey })
        .catch(() => null)
      if (cancelled || currentPath !== selectedRef.current) return
      if (!res?.success) {
        if (!isDirtyRef.current) {
          setSelected('')
          setSelectedIsBinary(false)
          editorHistory.reset('', 0, 0)
          setSavedContent('')
          setEditing(false)
          setExternalDiskUpdate(null)
        } else {
          // Surface a non-destructive banner when an AI changeset deletes a file with unsaved local edits.
          setExternalDiskUpdate({ path: currentPath, kind: 'deleted' })
        }
        return
      }
      const diskText = res.content ?? ''
      if (diskText === savedContentRef.current) {
        setExternalDiskUpdate(null)
        return
      }
      if (!isDirtyRef.current) {
        setSavedContent(diskText)
        editorHistory.reset(diskText, 0, 0)
        setExternalDiskUpdate(null)
      } else {
        setExternalDiskUpdate({ path: currentPath, kind: 'updated', diskContent: diskText })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [editorHistory.reset, project.workspaceKey, refresh, workspaceRevision])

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

  const enterEditMode = () => {
    pendingScrollLineRef.current = captureReadonlyTopLine()
    setEditing(true)
  }

  const requestExitEdit = () => {
    if (isDirty) {
      setPendingAction({ kind: 'discard-edit' })
      return
    }
    pendingScrollLineRef.current = captureEditorTopLine()
    setEditing(false)
    setFeedback(null)
  }

  const markSafDirtyIfNeeded = useCallback(async () => {
    if (project.source.kind !== 'saf') return
    await codingProjectStorage.put('projects', { ...project, dirtyExternalSync: true, updatedAt: Date.now() })
    invalidateCodingProject(project.id)
  }, [project])

  const save = useCallback(async () => {
    if (!selected || selectedIsBinary || saving) return
    const topLine = captureEditorTopLine()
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
      await markSafDirtyIfNeeded()
      const caretOffset = lineStartOffset(content, topLine)
      pendingScrollLineRef.current = topLine
      setSavedContent(content)
      editorHistory.reset(content, caretOffset, caretOffset)
      setExternalDiskUpdate(null)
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
  }, [
    captureEditorTopLine,
    content,
    editorHistory.reset,
    markSafDirtyIfNeeded,
    project.workspaceKey,
    saving,
    selected,
    selectedIsBinary,
    t,
  ])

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
      await markSafDirtyIfNeeded()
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
      await markSafDirtyIfNeeded()
      setDeleteFileTarget(null)
      if (selected === target) {
        openReqSeqRef.current += 1
        setSelected('')
        setSelectedIsBinary(false)
        editorHistory.reset('', 0, 0)
        setSavedContent('')
        setExternalDiskUpdate(null)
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

  const insertSnippet = useCallback(
    (snippet: string) => {
      const pairCenterOffset = snippet === '{ }' || snippet === '( )' || snippet === '[ ]' ? 1 : snippet.length
      const inserted = snippet === '{ }' ? '{}' : snippet === '( )' ? '()' : snippet === '[ ]' ? '[]' : snippet
      editorHistory.insertAtSelection(editorTextareaRef.current, inserted, pairCenterOffset)
    },
    [editorHistory.insertAtSelection]
  )

  const handleEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const mod = event.metaKey || event.ctrlKey
    if (mod && event.key.toLowerCase() === 's') {
      event.preventDefault()
      if (editing) void save()
      return
    }
    if (mod && !event.shiftKey && event.key.toLowerCase() === 'z') {
      event.preventDefault()
      editorHistory.undo(editorTextareaRef.current)
      return
    }
    if (mod && (event.key.toLowerCase() === 'y' || (event.shiftKey && event.key.toLowerCase() === 'z'))) {
      event.preventDefault()
      editorHistory.redo(editorTextareaRef.current)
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
        editorHistory.insertAtSelection(el, insertion, insertion.length)
      }
    }
  }

  // Restore viewport scroll line across Read <-> Edit transitions and focus editor at top visible line.
  useLayoutEffect(() => {
    if (!selected) return
    const targetLine = pendingScrollLineRef.current
    if (targetLine === null) return
    pendingScrollLineRef.current = null
    if (editing) {
      const el = editorTextareaRef.current
      if (!el) return
      const offset = lineStartOffset(el.value, targetLine)
      const targetTop = targetLine * 22
      try {
        el.focus({ preventScroll: true })
      } catch {
        el.focus()
      }
      try {
        el.setSelectionRange(offset, offset)
      } catch {
        // Ignore selection errors on detached controls.
      }
      editorHistory.syncSelection(el)
      el.scrollTop = targetTop
      if (gutterRef.current) gutterRef.current.scrollTop = targetTop
      return
    }
    const container = readonlyScrollRef.current
    if (!container) return
    const firstRow = container.querySelector<HTMLElement>('.coding-code-line')
    const rowHeight = firstRow && firstRow.offsetHeight > 0 ? firstRow.offsetHeight : 21.6
    container.scrollTop = Math.round(targetLine * rowHeight)
  }, [editing, editorHistory.syncSelection, selected])

  // Keep line-number gutter scroll position aligned when toggling softWrap off -> on -> off.
  useLayoutEffect(() => {
    if (!selected || !editing || softWrap) return
    if (gutterRef.current && editorTextareaRef.current) {
      gutterRef.current.scrollTop = editorTextareaRef.current.scrollTop
    }
  }, [editing, selected, softWrap])

  const currentLang = useMemo(() => detectFileLanguage(selected), [selected])
  // Fast integer newline count avoids splitting & rebuilding all gutter DOM nodes on 95% of typing keystrokes.
  const lineCount = useMemo(() => {
    let count = 1
    for (let i = 0; i < content.length; i += 1) {
      if (content.charCodeAt(i) === 10) count += 1
    }
    return count
  }, [content])
  const gutterItems = useMemo(
    () => Array.from({ length: lineCount }, (_, idx) => <span key={`ln-${idx + 1}`}>{idx + 1}</span>),
    [lineCount]
  )
  const readonlyLines = useMemo(() => (editing ? [] : content.split('\n')), [content, editing])
  const visibleReadonlyLines = useMemo(
    () => (readonlyLines.length > MAX_READONLY_RENDER_LINES ? readonlyLines.slice(0, MAX_READONLY_RENDER_LINES) : readonlyLines),
    [readonlyLines]
  )
  // Short-circuit readonly syntax tokenization while editing so keystrokes never trigger 1,500-line regex scans.
  const highlightedReadonlyLines = useMemo(() => {
    if (editing) return []
    return highlightCodeLines(visibleReadonlyLines, currentLang.ext).map((rawTokens, lineIdx) => {
      let offset = 0
      const tokens = rawTokens.map((token) => {
        const entry = { ...token, key: `${lineIdx}:${offset}` }
        offset += token.text.length
        return entry
      })
      return { lineNo: lineIdx + 1, tokens }
    })
  }, [currentLang.ext, editing, visibleReadonlyLines])
  const rootEntriesCount = listMode === 'tree' ? (treeEntries['.']?.length ?? 0) : flatFiles.length
  const totalCountBadge = flatFiles.length > 0 ? flatFiles.length : rootEntriesCount

  const explorerCommonProps = {
    fileFilter,
    onFileFilterChange: setFileFilter,
    listError,
    loadingFiles,
    listMode,
    treeEntries,
    expandedDirs,
    flatFiles,
    filteredFiles,
    selected,
    totalCountBadge,
    onToggleDirectory: (dirPath: string) => void toggleDirectory(dirPath),
    onSelectFile: requestOpen,
    onRequestNewFile: requestNewFile,
    onRefresh: () => void refresh(),
  }

  const wideSidebarExplorer = wideExplorerHost
    ? createPortal(
        <aside className="coding-wide-explorer" data-glass="card" aria-label={String(t('项目文件'))}>
          <div className="coding-wide-explorer-head">
            <strong>{t('项目文件')}</strong>
            <span className="coding-section-count coding-tabular">{totalCountBadge}</span>
          </div>
          <CodingFileExplorerBody {...explorerCommonProps} mode="sidebar" />
        </aside>,
        wideExplorerHost
      )
    : null

  return (
    <div className="coding-code-workspace">
      {wideSidebarExplorer}

      <section className="coding-editor-pane">
        {/* Single-row 44px file breadcrumb bar + direct edit/cancel/save controls */}
        <div className="coding-file-bar">
          <button
            type="button"
            className="coding-file-breadcrumb"
            aria-label={String(t('项目文件'))}
            onClick={() => {
              // Do not pop a duplicate 70vh bottom sheet when the unified wide sidebar is already visible.
              if (wideExplorerHost && wideExplorerHost.offsetParent !== null) return
              setDrawerOpen(true)
            }}
          >
            <IconFolderOpen size={16} aria-hidden="true" />
            {isDirty && <span className="coding-dirty-dot" title={String(t('未保存'))} aria-hidden="true" />}
            <span className="coding-file-breadcrumb-path">
              {selected || (loadingFiles ? String(t('正在工作...')) : String(t('项目文件')))}
            </span>
            <IconChevronDown size={15} className="coding-file-breadcrumb-caret" aria-hidden="true" />
          </button>

          <div className="coding-file-bar-actions">
            {selected && !selectedIsBinary && editing && (
              <button
                type="button"
                className="coding-file-cancel-btn"
                disabled={saving}
                onClick={requestExitEdit}
              >
                {t('取消')}
              </button>
            )}
            {selected && !selectedIsBinary && (
              <button
                type="button"
                className="coding-file-primary-btn"
                data-editing={editing ? 'true' : 'false'}
                disabled={saving}
                onClick={() => (editing ? void save() : enterEditMode())}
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
                {selected && !selectedIsBinary && editing && isDirty && (
                  <Menu.Item
                    leftSection={<IconArrowBackUp size={15} />}
                    onClick={() => {
                      editorHistory.reset(savedContent, 0, 0)
                      setEditing(false)
                      setFeedback(null)
                    }}
                  >
                    {t('撤销修改')}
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

        {externalDiskUpdate && externalDiskUpdate.path === selected && (
          <div className="coding-disk-conflict-bar" role="status">
            <span className="coding-disk-conflict-text">
              {externalDiskUpdate.kind === 'deleted'
                ? t('磁盘文件已被删除，可保存以重新创建或放弃当前编辑。')
                : t('磁盘文件已更新，是否重新加载？')}
            </span>
            <div className="coding-disk-conflict-actions">
              {externalDiskUpdate.kind === 'deleted' ? (
                <>
                  <button
                    type="button"
                    className="coding-disk-conflict-btn coding-disk-conflict-btn-primary coding-disk-conflict-keep"
                    onClick={() => setExternalDiskUpdate(null)}
                  >
                    {t('保留当前编辑')}
                  </button>
                  <button
                    type="button"
                    className="coding-disk-conflict-btn"
                    onClick={() => {
                      setSelected('')
                      setSelectedIsBinary(false)
                      editorHistory.reset('', 0, 0)
                      setSavedContent('')
                      setEditing(false)
                      setExternalDiskUpdate(null)
                    }}
                  >
                    {t('关闭文件')}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="coding-disk-conflict-btn coding-disk-conflict-btn-primary coding-disk-conflict-reload"
                    onClick={() => {
                      const nextText = externalDiskUpdate.diskContent
                      setSavedContent(nextText)
                      editorHistory.reset(nextText, 0, 0)
                      setExternalDiskUpdate(null)
                    }}
                  >
                    {t('重新加载')}
                  </button>
                  <button
                    type="button"
                    className="coding-disk-conflict-btn coding-disk-conflict-keep"
                    onClick={() => setExternalDiskUpdate(null)}
                  >
                    {t('保留当前编辑')}
                  </button>
                </>
              )}
            </div>
          </div>
        )}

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
              <div
                className="coding-code-frame"
                data-wrap={softWrap ? 'true' : 'false'}
                data-yachiyo-tab-swipe="block"
              >
                {!softWrap && (
                  <div className="coding-code-gutter coding-tabular" ref={gutterRef} aria-hidden="true">
                    {gutterItems}
                  </div>
                )}
                <textarea
                  ref={editorTextareaRef}
                  value={content}
                  onChange={(event) => {
                    const el = event.currentTarget
                    editorHistory.recordChange({
                      value: el.value,
                      selectionStart: el.selectionStart ?? el.value.length,
                      selectionEnd: el.selectionEnd ?? el.value.length,
                    })
                  }}
                  onSelect={(event) => editorHistory.syncSelection(event.currentTarget)}
                  onKeyUp={(event) => editorHistory.syncSelection(event.currentTarget)}
                  onPointerUp={(event) => editorHistory.syncSelection(event.currentTarget)}
                  onCompositionStart={(event) => editorHistory.beginComposition(event.currentTarget)}
                  onCompositionEnd={(event) => editorHistory.endComposition(event.currentTarget)}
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

              {/* Bottom thumb-zone Liquid Glass symbol toolbar with deterministic JS Undo/Redo */}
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
                  disabled={!editorHistory.canUndo}
                  onPointerDown={(event) => event.preventDefault()}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => editorHistory.undo(editorTextareaRef.current)}
                >
                  <IconArrowBackUp size={17} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="coding-symbol-btn coding-symbol-btn-icon"
                  aria-label={String(t('重做'))}
                  disabled={!editorHistory.canRedo}
                  onPointerDown={(event) => event.preventDefault()}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => editorHistory.redo(editorTextareaRef.current)}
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
              {lineCount > MAX_READONLY_RENDER_LINES && (
                <Alert color="yellow" className="coding-inline-alert">
                  {t('文件较大（{{lines}} 行），仅预览前 {{limit}} 行以保持流畅。', {
                    lines: lineCount,
                    limit: MAX_READONLY_RENDER_LINES,
                  })}
                </Alert>
              )}
              <div
                ref={readonlyScrollRef}
                className="coding-code-readonly"
                data-wrap={softWrap ? 'true' : 'false'}
                data-yachiyo-tab-swipe="block"
              >
                {highlightedReadonlyLines.map((entry) => (
                  <div className="coding-code-line" key={`ro-${entry.lineNo}`}>
                    <span className="coding-code-line-no coding-tabular" aria-hidden="true">
                      {entry.lineNo}
                    </span>
                    <span className="coding-code-line-text">
                      {entry.tokens.length === 1 && !entry.tokens[0].text
                        ? ' '
                        : entry.tokens.map((token) =>
                            token.kind === 'plain' ? (
                              token.text
                            ) : (
                              <span key={token.key} className={`coding-tok-${token.kind}`}>
                                {token.text}
                              </span>
                            )
                          )}
                    </span>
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

      <CodingFileExplorerSheet opened={drawerOpen} onClose={() => setDrawerOpen(false)} {...explorerCommonProps} />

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
          <Text size="sm">
            {pendingAction?.kind === 'discard-edit'
              ? t('当前文件有未保存的修改，继续操作将丢失这些修改。')
              : t('当前文件有未保存的修改，切换文件将丢失这些修改。')}
          </Text>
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
                } else if (action.kind === 'discard-edit') {
                  pendingScrollLineRef.current = captureEditorTopLine()
                  editorHistory.reset(savedContent, 0, 0)
                  setEditing(false)
                  setFeedback(null)
                } else {
                  editorHistory.reset(savedContent, 0, 0)
                  setEditing(false)
                  setNewFileError('')
                  setNewFileOpen(true)
                }
              }}
            >
              {pendingAction?.kind === 'discard-edit' ? t('放弃修改并继续') : t('放弃修改并切换')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>
    </div>
  )
}
