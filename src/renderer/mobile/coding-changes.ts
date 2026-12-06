import { v4 as uuidv4 } from 'uuid'
import type { CodingChangeOperation, CodingChangeSet, CodingProjectRecord } from '@shared/types'
import { validateWorkspaceRelativePath } from '@shared/agent/workspace'
import { CORE_AGENT_PRINCIPAL } from '@shared/agent'
import platform from '@/platform'
import { codingProjectStorage } from '@/storage/CodingProjectStorage'
import { queryClient } from '@/stores/queryClient'
import { requestAgentApproval } from './agent-approval'

function notifyChangeSetsChanged(projectId: string): void {
  void queryClient.invalidateQueries({ queryKey: ['coding-changes', projectId] })
  void queryClient.invalidateQueries({ queryKey: ['coding-project', projectId] })
  void queryClient.invalidateQueries({ queryKey: ['coding-projects'] })
}

const MAX_CHANGESET_BYTES = 8 * 1024 * 1024
const MAX_CODING_FILE_BYTES = 1024 * 1024
const MAX_LCS_CELLS = 250_000

export type UnifiedDiffLineKind = 'meta' | 'hunk' | 'context' | 'add' | 'del'

export interface UnifiedDiffLine {
  kind: UnifiedDiffLineKind
  text: string
  oldLine?: number
  newLine?: number
}

export interface UnifiedDiffResult {
  added: number
  removed: number
  hunkCount: number
  lines: UnifiedDiffLine[]
  raw: string
}

interface RawEditOp {
  kind: 'context' | 'add' | 'del'
  text: string
  oldLine?: number
  newLine?: number
}

function splitLinesForDiff(value: string | undefined): string[] {
  if (!value) return []
  const normalized = value.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function computeLineEdits(before: readonly string[], after: readonly string[]): RawEditOp[] {
  let prefix = 0
  const maxPrefix = Math.min(before.length, after.length)
  while (prefix < maxPrefix && before[prefix] === after[prefix]) prefix += 1

  let suffix = 0
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const ops: RawEditOp[] = []
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ kind: 'context', text: before[i], oldLine: i + 1, newLine: i + 1 })
  }

  const midBefore = before.slice(prefix, before.length - suffix)
  const midAfter = after.slice(prefix, after.length - suffix)

  if (midBefore.length === 0) {
    for (let j = 0; j < midAfter.length; j += 1) {
      ops.push({ kind: 'add', text: midAfter[j], newLine: prefix + j + 1 })
    }
  } else if (midAfter.length === 0) {
    for (let i = 0; i < midBefore.length; i += 1) {
      ops.push({ kind: 'del', text: midBefore[i], oldLine: prefix + i + 1 })
    }
  } else if (midBefore.length * midAfter.length <= MAX_LCS_CELLS) {
    const rows = midBefore.length
    const cols = midAfter.length
    const dp = new Int32Array((rows + 1) * (cols + 1))
    const stride = cols + 1
    for (let i = rows - 1; i >= 0; i -= 1) {
      for (let j = cols - 1; j >= 0; j -= 1) {
        if (midBefore[i] === midAfter[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1
        } else {
          const down = dp[(i + 1) * stride + j]
          const right = dp[i * stride + (j + 1)]
          dp[i * stride + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < rows && j < cols) {
      if (midBefore[i] === midAfter[j]) {
        ops.push({ kind: 'context', text: midBefore[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 })
        i += 1
        j += 1
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ kind: 'del', text: midBefore[i], oldLine: prefix + i + 1 })
        i += 1
      } else {
        ops.push({ kind: 'add', text: midAfter[j], newLine: prefix + j + 1 })
        j += 1
      }
    }
    while (i < rows) {
      ops.push({ kind: 'del', text: midBefore[i], oldLine: prefix + i + 1 })
      i += 1
    }
    while (j < cols) {
      ops.push({ kind: 'add', text: midAfter[j], newLine: prefix + j + 1 })
      j += 1
    }
  } else {
    for (let i = 0; i < midBefore.length; i += 1) {
      ops.push({ kind: 'del', text: midBefore[i], oldLine: prefix + i + 1 })
    }
    for (let j = 0; j < midAfter.length; j += 1) {
      ops.push({ kind: 'add', text: midAfter[j], newLine: prefix + j + 1 })
    }
  }

  for (let s = 0; s < suffix; s += 1) {
    const oldIdx = before.length - suffix + s
    const newIdx = after.length - suffix + s
    ops.push({ kind: 'context', text: before[oldIdx], oldLine: oldIdx + 1, newLine: newIdx + 1 })
  }
  return ops
}

export function buildOperationUnifiedDiff(operation: CodingChangeOperation, contextLines = 3): UnifiedDiffResult {
  const before = operation.kind === 'create' ? [] : splitLinesForDiff(operation.baseContent)
  const after = operation.kind === 'delete' ? [] : splitLinesForDiff(operation.content)
  const oldPath = operation.kind === 'create' ? '/dev/null' : `a/${operation.path}`
  const newPath = operation.kind === 'delete' ? '/dev/null' : `b/${operation.path}`
  const edits = computeLineEdits(before, after)

  const changedIndices: number[] = []
  let added = 0
  let removed = 0
  for (let i = 0; i < edits.length; i += 1) {
    if (edits[i].kind === 'add') {
      added += 1
      changedIndices.push(i)
    } else if (edits[i].kind === 'del') {
      removed += 1
      changedIndices.push(i)
    }
  }

  const lines: UnifiedDiffLine[] = [
    { kind: 'meta', text: `--- ${oldPath}` },
    { kind: 'meta', text: `+++ ${newPath}` },
  ]

  if (changedIndices.length === 0) {
    const raw = lines.map((line) => line.text).join('\n')
    return { added: 0, removed: 0, hunkCount: 0, lines, raw }
  }

  const ranges: Array<{ start: number; end: number }> = []
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines)
    const end = Math.min(edits.length - 1, idx + contextLines)
    const prev = ranges[ranges.length - 1]
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end)
    } else {
      ranges.push({ start, end })
    }
  }

  for (const range of ranges) {
    const slice = edits.slice(range.start, range.end + 1)
    let oldCount = 0
    let newCount = 0
    let oldStart = 0
    let newStart = 0
    for (const op of slice) {
      if (op.kind !== 'add') {
        if (oldStart === 0 && op.oldLine) oldStart = op.oldLine
        oldCount += 1
      }
      if (op.kind !== 'del') {
        if (newStart === 0 && op.newLine) newStart = op.newLine
        newCount += 1
      }
    }
    lines.push({
      kind: 'hunk',
      text: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    })
    for (const op of slice) {
      const prefix = op.kind === 'add' ? '+' : op.kind === 'del' ? '-' : ' '
      lines.push({
        kind: op.kind,
        text: `${prefix}${op.text}`,
        oldLine: op.oldLine,
        newLine: op.newLine,
      })
    }
  }

  return {
    added,
    removed,
    hunkCount: ranges.length,
    lines,
    raw: lines.map((line) => line.text).join('\n'),
  }
}

async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function ensureProjectSandbox(project: CodingProjectRecord): Promise<void> {
  if (!platform.sandboxInit) return
  const initialized = await platform.sandboxInit({ workingDirectory: project.workspaceKey })
  if (!initialized?.success) throw new Error(initialized?.error || 'coding_sandbox_unavailable')
}

async function syncProjectChangingStatus(projectId: string, markDirtyExternal = false): Promise<void> {
  const project = await codingProjectStorage.get<CodingProjectRecord>('projects', projectId)
  if (!project) return
  const allChanges = await codingProjectStorage.list<CodingChangeSet>('changesets', projectId)
  const hasPending = allChanges.some((item) => item.state === 'pending')
  const nextStatus = hasPending ? 'changing' : project.status === 'changing' ? 'ready' : project.status
  const nextDirty = markDirtyExternal ? project.source.kind === 'saf' : project.dirtyExternalSync
  if (nextStatus !== project.status || nextDirty !== project.dirtyExternalSync) {
    await codingProjectStorage.put('projects', {
      ...project,
      status: nextStatus,
      dirtyExternalSync: nextDirty,
      updatedAt: Date.now(),
    })
  }
}

export interface ProposedCodingOperation {
  kind: 'create' | 'update' | 'delete'
  path: string
  content?: string
}

export async function proposeCodingChangeSet(
  project: CodingProjectRecord,
  objective: string,
  proposed: ProposedCodingOperation[]
): Promise<CodingChangeSet> {
  await ensureProjectSandbox(project)
  let bytes = 0
  const operations: CodingChangeOperation[] = []
  const paths = new Set<string>()
  for (const item of proposed) {
    const path = validateWorkspaceRelativePath(item.path)
    if (paths.has(path)) throw new Error(`coding_duplicate_path:${path}`)
    paths.add(path)
    const current = await platform.sandboxRead?.({ filePath: path, workingDirectory: project.workspaceKey })
    const baseContent = current?.success ? (current.content ?? '') : null
    if (item.kind === 'create') {
      if (baseContent !== null) throw new Error(`coding_file_exists:${path}`)
      const content = item.content ?? ''
      const contentBytes = new TextEncoder().encode(content).byteLength
      if (contentBytes > MAX_CODING_FILE_BYTES) throw new Error(`coding_file_too_large:${path}`)
      bytes += contentBytes
      operations.push({ kind: 'create', path, content })
      continue
    }
    if (baseContent === null) throw new Error(`coding_file_not_found:${path}`)
    const baseBytes = new TextEncoder().encode(baseContent).byteLength
    if (baseBytes > MAX_CODING_FILE_BYTES) throw new Error(`coding_file_too_large:${path}`)
    bytes += baseBytes
    if (item.kind === 'delete') {
      operations.push({ kind: 'delete', path, baseSha256: await sha256(baseContent), baseContent })
    } else {
      const content = item.content ?? ''
      const contentBytes = new TextEncoder().encode(content).byteLength
      if (contentBytes > MAX_CODING_FILE_BYTES) throw new Error(`coding_file_too_large:${path}`)
      bytes += contentBytes
      operations.push({ kind: 'update', path, content, baseSha256: await sha256(baseContent), baseContent })
    }
  }
  if (bytes > MAX_CHANGESET_BYTES) throw new Error('coding_changeset_too_large')
  const now = Date.now()
  const record: CodingChangeSet = {
    schemaVersion: 1,
    id: uuidv4(),
    projectId: project.id,
    objective: objective.trim().slice(0, 6_000),
    operations,
    state: 'pending',
    createdAt: now,
    updatedAt: now,
  }
  await codingProjectStorage.put('changesets', record)
  await codingProjectStorage.put('projects', { ...project, status: 'changing', updatedAt: now })
  notifyChangeSetsChanged(project.id)
  return record
}

async function currentContent(operation: CodingChangeOperation, workingDirectory: string): Promise<string | null> {
  const result = await platform.sandboxRead?.({ filePath: operation.path, workingDirectory })
  return result?.success ? (result.content ?? '') : null
}

async function findBaseConflict(
  operations: readonly CodingChangeOperation[],
  workingDirectory: string
): Promise<CodingChangeOperation | null> {
  for (const operation of operations) {
    const current = await currentContent(operation, workingDirectory)
    const conflicted =
      operation.kind === 'create'
        ? current !== null
        : current === null || (await sha256(current)) !== operation.baseSha256
    if (conflicted) return operation
  }
  return null
}

async function findRevertDrift(
  operations: readonly CodingChangeOperation[],
  workingDirectory: string
): Promise<CodingChangeOperation | null> {
  for (const operation of operations) {
    const current = await currentContent(operation, workingDirectory)
    if (operation.kind === 'delete') {
      if (current !== null) return operation
    } else {
      const expectedHash = await sha256(operation.content ?? '')
      if (current === null || (await sha256(current)) !== expectedHash) {
        return operation
      }
    }
  }
  return null
}

export async function applyCodingChangeSet(
  project: CodingProjectRecord,
  changeSet: CodingChangeSet,
  sessionId = project.taskId,
  includedPaths?: readonly string[]
): Promise<CodingChangeSet> {
  if (changeSet.projectId !== project.id || changeSet.state !== 'pending')
    throw new Error('coding_changeset_not_pending')
  await ensureProjectSandbox(project)
  const selectedPaths = includedPaths ? new Set(includedPaths.map(validateWorkspaceRelativePath)) : null
  const operations = selectedPaths
    ? changeSet.operations.filter((operation) => selectedPaths.has(operation.path))
    : changeSet.operations
  if (operations.length === 0 || (selectedPaths && operations.length !== selectedPaths.size)) {
    throw new Error('coding_changeset_selection_invalid')
  }
  const preApprovalConflict = await findBaseConflict(operations, project.workspaceKey)
  if (preApprovalConflict) {
    const conflict = {
      ...changeSet,
      state: 'conflict' as const,
      updatedAt: Date.now(),
      error: `coding_file_changed:${preApprovalConflict.path}`,
    }
    await codingProjectStorage.put('changesets', conflict)
    await syncProjectChangingStatus(project.id)
    notifyChangeSetsChanged(project.id)
    return conflict
  }
  const detail = operations.map((operation) => `${operation.kind}: ${operation.path}`).join('\n')
  const approved = await requestAgentApproval({
    principal: CORE_AGENT_PRINCIPAL,
    sessionId,
    title: `应用 ${operations.length} 项代码改动`,
    detail,
    risk: 'dangerous',
    mutating: true,
    alwaysAsk: true,
    rememberConversationApproval: false,
  })
  if (!approved) return changeSet

  // Re-verify persisted state and baseSha256 after approval to close the TOCTOU window.
  const latestRecord = await codingProjectStorage.get<CodingChangeSet>('changesets', changeSet.id).catch(() => null)
  if (latestRecord && latestRecord.state !== 'pending') {
    throw new Error('coding_changeset_not_pending')
  }
  const postApprovalConflict = await findBaseConflict(operations, project.workspaceKey)
  if (postApprovalConflict) {
    const conflict = {
      ...changeSet,
      state: 'conflict' as const,
      updatedAt: Date.now(),
      error: `coding_file_changed:${postApprovalConflict.path}`,
    }
    await codingProjectStorage.put('changesets', conflict)
    await syncProjectChangingStatus(project.id)
    notifyChangeSetsChanged(project.id)
    return conflict
  }

  const applying = { ...changeSet, state: 'applying' as const, updatedAt: Date.now() }
  await codingProjectStorage.put('changesets', applying)
  const completed: CodingChangeOperation[] = []
  try {
    for (const operation of operations) {
      if (operation.kind === 'delete') {
        if (!platform.sandboxDelete) throw new Error('coding_delete_unavailable')
        const result = await platform.sandboxDelete({
          filePath: operation.path,
          workingDirectory: project.workspaceKey,
        })
        if (!result.success) throw new Error(result.error || 'coding_delete_failed')
      } else {
        if (!platform.sandboxWrite) throw new Error('coding_write_unavailable')
        const result = await platform.sandboxWrite({
          filePath: operation.path,
          content: operation.content,
          workingDirectory: project.workspaceKey,
        })
        if (!result.success) throw new Error(result.error || 'coding_write_failed')
      }
      completed.push(operation)
    }
  } catch (error) {
    for (const operation of [...completed].reverse()) {
      if (operation.kind === 'create')
        await platform.sandboxDelete
          ?.({ filePath: operation.path, workingDirectory: project.workspaceKey })
          .catch(() => undefined)
      else
        await platform.sandboxWrite
          ?.({ filePath: operation.path, content: operation.baseContent ?? '', workingDirectory: project.workspaceKey })
          .catch(() => undefined)
    }
    const failed = {
      ...changeSet,
      state: 'failed' as const,
      updatedAt: Date.now(),
      error: error instanceof Error ? error.message : String(error),
    }
    await codingProjectStorage.put('changesets', failed)
    await syncProjectChangingStatus(project.id)
    notifyChangeSetsChanged(project.id)
    return failed
  }
  const remaining = changeSet.operations.filter((operation) => !operations.includes(operation))
  const now = Date.now()
  if (remaining.length > 0) {
    await codingProjectStorage.put('changesets', {
      ...changeSet,
      id: uuidv4(),
      operations,
      state: 'applied',
      createdAt: now,
      updatedAt: now,
    })
    const pending = { ...changeSet, operations: remaining, state: 'pending' as const, updatedAt: now }
    await codingProjectStorage.put('changesets', pending)
    await syncProjectChangingStatus(project.id, true)
    notifyChangeSetsChanged(project.id)
    return pending
  }
  const applied = { ...changeSet, state: 'applied' as const, updatedAt: now }
  await codingProjectStorage.put('changesets', applied)
  await syncProjectChangingStatus(project.id, true)
  notifyChangeSetsChanged(project.id)
  return applied
}

export async function revertCodingChangeSet(
  project: CodingProjectRecord,
  changeSet: CodingChangeSet,
  sessionId = project.taskId
): Promise<CodingChangeSet> {
  if (changeSet.projectId !== project.id || changeSet.state !== 'applied') {
    throw new Error('coding_changeset_not_applied')
  }
  await ensureProjectSandbox(project)
  const preApprovalDrift = await findRevertDrift(changeSet.operations, project.workspaceKey)
  if (preApprovalDrift) {
    throw new Error(`coding_revert_conflict:${preApprovalDrift.path}`)
  }
  const detail = changeSet.operations.map((operation) => `revert ${operation.kind}: ${operation.path}`).join('\n')
  const approved = await requestAgentApproval({
    principal: CORE_AGENT_PRINCIPAL,
    sessionId,
    title: `撤销 ${changeSet.operations.length} 项代码改动`,
    detail,
    risk: 'dangerous',
    mutating: true,
    alwaysAsk: true,
    rememberConversationApproval: false,
  })
  if (!approved) return changeSet

  // Re-verify post-approval so manual edits made during the approval prompt are never clobbered.
  const postApprovalDrift = await findRevertDrift(changeSet.operations, project.workspaceKey)
  if (postApprovalDrift) {
    throw new Error(`coding_revert_conflict:${postApprovalDrift.path}`)
  }

  const snapshots: Array<{ path: string; previous: string | null }> = []
  try {
    for (const operation of [...changeSet.operations].reverse()) {
      const existing = await currentContent(operation, project.workspaceKey)
      snapshots.push({ path: operation.path, previous: existing })
      if (operation.kind === 'create') {
        if (!platform.sandboxDelete) throw new Error('coding_delete_unavailable')
        if (existing !== null) {
          const result = await platform.sandboxDelete({
            filePath: operation.path,
            workingDirectory: project.workspaceKey,
          })
          if (!result.success) throw new Error(result.error || 'coding_delete_failed')
        }
      } else {
        if (!platform.sandboxWrite) throw new Error('coding_write_unavailable')
        const result = await platform.sandboxWrite({
          filePath: operation.path,
          content: operation.baseContent ?? '',
          workingDirectory: project.workspaceKey,
        })
        if (!result.success) throw new Error(result.error || 'coding_write_failed')
      }
    }
  } catch (error) {
    for (const snap of [...snapshots].reverse()) {
      if (snap.previous === null)
        await platform.sandboxDelete
          ?.({ filePath: snap.path, workingDirectory: project.workspaceKey })
          .catch(() => undefined)
      else
        await platform.sandboxWrite
          ?.({ filePath: snap.path, content: snap.previous, workingDirectory: project.workspaceKey })
          .catch(() => undefined)
    }
    throw error
  }
  const reverted: CodingChangeSet = { ...changeSet, state: 'reverted', updatedAt: Date.now() }
  await codingProjectStorage.put('changesets', reverted)
  await syncProjectChangingStatus(project.id, true)
  notifyChangeSetsChanged(project.id)
  return reverted
}

export async function rejectCodingChangeSet(changeSet: CodingChangeSet): Promise<CodingChangeSet> {
  const rejected = { ...changeSet, state: 'rejected' as const, updatedAt: Date.now() }
  await codingProjectStorage.put('changesets', rejected)
  await syncProjectChangingStatus(changeSet.projectId)
  notifyChangeSetsChanged(changeSet.projectId)
  return rejected
}

export async function rejectCodingChangeFiles(
  changeSet: CodingChangeSet,
  rejectedPaths: readonly string[]
): Promise<CodingChangeSet> {
  if (changeSet.state !== 'pending') throw new Error('coding_changeset_not_pending')
  const paths = new Set(rejectedPaths.map(validateWorkspaceRelativePath))
  const rejectedOperations = changeSet.operations.filter((operation) => paths.has(operation.path))
  if (rejectedOperations.length === 0 || rejectedOperations.length !== paths.size) {
    throw new Error('coding_changeset_selection_invalid')
  }
  const remaining = changeSet.operations.filter((operation) => !paths.has(operation.path))
  if (remaining.length === 0) return rejectCodingChangeSet(changeSet)
  const now = Date.now()
  await codingProjectStorage.put('changesets', {
    ...changeSet,
    id: uuidv4(),
    operations: rejectedOperations,
    state: 'rejected',
    createdAt: now,
    updatedAt: now,
  })
  const pending = { ...changeSet, operations: remaining, updatedAt: now }
  await codingProjectStorage.put('changesets', pending)
  notifyChangeSetsChanged(changeSet.projectId)
  return pending
}
