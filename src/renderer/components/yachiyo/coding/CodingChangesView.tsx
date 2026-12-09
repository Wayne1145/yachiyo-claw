import { Alert, Badge, Button, Group, Loader } from '@mantine/core'
import { IconArrowBackUp, IconCheck, IconChevronDown, IconChevronRight, IconGitBranch, IconRefresh, IconX } from '@tabler/icons-react'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { CodingChangeOperation, CodingChangeSet, CodingProjectRecord } from '@shared/types'
import {
  applyCodingChangeSet,
  buildOperationUnifiedDiff,
  rejectCodingChangeFiles,
  rejectCodingChangeSet,
  revertCodingChangeSet,
  type UnifiedDiffResult,
} from '@/mobile/coding-changes'
import { useCodingChangeSets, useCodingProject } from '@/stores/codingProjectStore'
import { useAppleRubberBand } from '../useAppleRubberBand'
import {
  changeStateBadgeColor,
  EMPTY_CHANGES,
  formatCodingError,
  formatRelativeTime,
  MAX_INITIAL_DIFF_LINES,
  operationKindLabelKey,
} from './coding-utils'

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
  onRun: (
    key: string,
    action: () => Promise<unknown>,
    options?: { successText?: string; mutatesWorkspace?: boolean }
  ) => Promise<void>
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
  const rejectKey = `reject:${change.id}:${operation.path}`
  const applyKey = `apply:${change.id}:${operation.path}`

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
              <button
                type="button"
                className="coding-diff-action-btn coding-diff-action-reject"
                disabled={Boolean(busy)}
                onClick={() => void onRun(rejectKey, () => rejectCodingChangeFiles(change, [operation.path]))}
              >
                {busy === rejectKey ? <Loader size={12} color="red" /> : null}
                <span>{t('拒绝')}</span>
              </button>
              <button
                type="button"
                className="coding-diff-action-btn coding-diff-action-apply"
                disabled={Boolean(busy)}
                onClick={() =>
                  void onRun(
                    applyKey,
                    () => applyCodingChangeSet(project, change, project.taskId, [operation.path]),
                    { mutatesWorkspace: true }
                  )
                }
              >
                {busy === applyKey ? <Loader size={12} /> : null}
                <span>{t('应用')}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {!collapsed && (
        <div className="coding-diff" role="region" aria-label={operation.path}>
          {diff.hunkCount === 0 ? (
            <div className="coding-diff-empty">{t('无内容变化。')}</div>
          ) : (
            <div className="coding-diff-scroll" data-yachiyo-tab-swipe="block">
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
                  <Button size="compact-sm" variant="subtle" onClick={() => setShowAllLines(true)}>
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

export function CodingChangesView({
  projectId,
  onWorkspaceFilesChanged,
}: {
  projectId: string
  onWorkspaceFilesChanged?: () => void
}) {
  const { t } = useTranslation()
  const { data: project } = useCodingProject(projectId)
  const { data: changes = EMPTY_CHANGES, refetch } = useCodingChangeSets(projectId)
  const [busy, setBusy] = useState('')
  const [feedback, setFeedback] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null)
  const changesScrollRef = useRef<HTMLDivElement>(null)
  const changesPaneRef = useRef<HTMLDivElement>(null)
  useAppleRubberBand(changesScrollRef, changesPaneRef, { alwaysBounce: true })

  const run = async (
    key: string,
    action: () => Promise<unknown>,
    options?: { successText?: string; mutatesWorkspace?: boolean }
  ) => {
    setBusy(key)
    setFeedback(null)
    try {
      await action()
      await refetch()
      if (options?.mutatesWorkspace) {
        onWorkspaceFilesChanged?.()
      }
      if (options?.successText) setFeedback({ kind: 'ok', text: options.successText })
    } catch (reason) {
      setFeedback({
        kind: 'error',
        text: formatCodingError(reason, t) || String(t('变更操作失败。')),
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
    <div ref={changesScrollRef} className="coding-pane-scroll">
      <div ref={changesPaneRef} className="coding-changes-pane">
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
                      className="coding-change-batch-btn"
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
                      className="coding-change-batch-btn"
                      size="compact-sm"
                      leftSection={<IconCheck size={14} />}
                      loading={busy === `apply:${change.id}`}
                      disabled={Boolean(busy) && busy !== `apply:${change.id}`}
                      onClick={() =>
                        void run(`apply:${change.id}`, () => applyCodingChangeSet(project, change), {
                          mutatesWorkspace: true,
                        })
                      }
                    >
                      {t('应用全部')}
                    </Button>
                  </div>
                )}
                {change.state === 'applied' && project && (
                  <Button
                    className="coding-change-batch-btn"
                    size="compact-sm"
                    variant="light"
                    color="gray"
                    leftSection={<IconArrowBackUp size={14} />}
                    loading={busy === `revert:${change.id}`}
                    disabled={Boolean(busy) && busy !== `revert:${change.id}`}
                      onClick={() =>
                        void run(`revert:${change.id}`, () => revertCodingChangeSet(project, change), {
                          successText: String(t('已撤销该变更集。')),
                          mutatesWorkspace: true,
                        })
                      }
                  >
                    {t('撤销改动')}
                  </Button>
                )}
              </div>

              {change.error && (
                <Alert color="red" className="coding-inline-alert" m="xs">
                  {formatCodingError(change.error, t)}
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
