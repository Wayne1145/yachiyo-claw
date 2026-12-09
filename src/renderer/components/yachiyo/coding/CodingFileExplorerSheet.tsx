import { ActionIcon, Badge, Group, Loader, Text, TextInput } from '@mantine/core'
import {
  IconChevronDown,
  IconChevronRight,
  IconFile,
  IconFolderOpen,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconX,
} from '@tabler/icons-react'
import { type ReactNode, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { attachAppleRubberBand } from '../useAppleRubberBand'
import { detectFileLanguage, type DirectoryEntry } from './coding-utils'

export interface CodingFileExplorerProps {
  mode: 'sheet' | 'sidebar'
  fileFilter: string
  onFileFilterChange: (value: string) => void
  listError: string
  loadingFiles: boolean
  listMode: 'tree' | 'flat'
  treeEntries: Record<string, DirectoryEntry[]>
  expandedDirs: Record<string, boolean>
  flatFiles: string[]
  filteredFiles: string[]
  selected: string
  totalCountBadge: number
  filesTruncated?: boolean
  onToggleDirectory: (dirPath: string) => void
  onSelectFile: (path: string) => void
  onRequestNewFile: () => void
  onRefresh: () => void
}

export function CodingFileExplorerBody({
  mode,
  fileFilter,
  onFileFilterChange,
  listError,
  loadingFiles,
  listMode,
  treeEntries,
  expandedDirs,
  flatFiles,
  filteredFiles,
  selected,
  totalCountBadge,
  filesTruncated,
  onToggleDirectory,
  onSelectFile,
  onRequestNewFile,
  onRefresh,
}: CodingFileExplorerProps) {
  const { t } = useTranslation()
  const listScrollerRef = useRef<HTMLDivElement>(null)
  const listInnerRef = useRef<HTMLDivElement>(null)
  const rootEntriesCount = listMode === 'tree' ? (treeEntries['.']?.length ?? 0) : flatFiles.length
  const showFlatSearchList = Boolean(fileFilter.trim()) || listMode === 'flat'

  // Attach Apple rubber band only in sidebar mode (sheet mode uses AdaptiveModal's Vaul-safe scroll bounce
  // without transforming the sticky toolbar ancestor).
  useEffect(() => {
    if (mode !== 'sidebar') return
    const scroller = listScrollerRef.current
    const inner = listInnerRef.current
    if (!scroller || !inner) return
    return attachAppleRubberBand(scroller, inner, { alwaysBounce: true })
  }, [mode])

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
            onClick={() => onToggleDirectory(entry.path)}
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
            onClick={() => onSelectFile(entry.path)}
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

  return (
    <div className="coding-explorer-sheet-body" data-mode={mode}>
      <div className="coding-explorer-sheet-toolbar">
        <TextInput
          className="coding-explorer-search-input"
          value={fileFilter}
          onChange={(event) => onFileFilterChange(event.currentTarget.value)}
          placeholder={String(t('筛选文件'))}
          leftSection={<IconSearch size={15} />}
          rightSection={
            fileFilter ? (
              <ActionIcon
                size={36}
                variant="subtle"
                color="gray"
                aria-label={String(t('清除搜索'))}
                onClick={() => onFileFilterChange('')}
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
          onClick={onRequestNewFile}
        >
          <IconPlus size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="coding-explorer-icon-btn"
          aria-label={String(t('刷新文件列表'))}
          onClick={onRefresh}
        >
          <IconRefresh size={17} aria-hidden="true" />
        </button>
      </div>

      <div ref={listScrollerRef} className="coding-explorer-list" data-mode={mode}>
        <div
          ref={listInnerRef}
          className="coding-explorer-list-inner"
          style={{ display: 'flex', flexDirection: 'column' }}
        >
          {filesTruncated && (
            <Text size="xs" c="dimmed" px="xs" py={4} role="status">
              {t('文件数量超过 {{limit}} 个，仅展示前 {{limit}} 个文件，请使用上方筛选查找。', { limit: 1000 })}
            </Text>
          )}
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
                    onClick={() => onSelectFile(path)}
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
    </div>
  )
}

export function CodingFileExplorerSheet({
  opened,
  onClose,
  ...explorerProps
}: Omit<CodingFileExplorerProps, 'mode'> & {
  opened: boolean
  onClose: () => void
}) {
  const { t } = useTranslation()
  return (
    <AdaptiveModal
      className="coding-file-sheet"
      opened={opened}
      onClose={onClose}
      title={
        <Group justify="center" gap={6}>
          <Text fw={650} size="sm">
            {t('项目文件')}
          </Text>
          <Badge size="xs" variant="light" color="gray" className="coding-tabular">
            {explorerProps.totalCountBadge}
          </Badge>
        </Group>
      }
      centered
    >
      <CodingFileExplorerBody {...explorerProps} mode="sheet" />
    </AdaptiveModal>
  )
}
