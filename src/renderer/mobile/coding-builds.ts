import { v4 as uuidv4 } from 'uuid'
import type { BuildTargetId, CodingBuildRun, CodingProjectRecord } from '@shared/types'
import platform from '@/platform'
import { yachiyoWorkspaceNative } from '@/platform/native/yachiyo_workspace'
import { codingProjectStorage } from '@/storage/CodingProjectStorage'
import { queryClient } from '@/stores/queryClient'

const ACTIVE_STATES = new Set<CodingBuildRun['state']>(['queued', 'running'])

function notifyBuildRunsChanged(projectId: string): void {
  void queryClient.invalidateQueries({ queryKey: ['coding-builds', projectId] })
  void queryClient.invalidateQueries({ queryKey: ['coding-project', projectId] })
  void queryClient.invalidateQueries({ queryKey: ['coding-projects'] })
}

export type BuildLogLineSeverity = 'error' | 'warning' | 'plain'

export interface BuildLogLine {
  number: number
  text: string
  severity: BuildLogLineSeverity
}

export const MAX_BUILD_LOG_BUFFER_CHARS = 256 * 1024
export const MAX_BUILD_LOG_STORED_LINES = 6_000

export interface BuildLogAnalysis {
  totalLines: number
  errorCount: number
  warningCount: number
  lines: BuildLogLine[]
  errorLines: BuildLogLine[]
  errorContextLines: BuildLogLine[]
  warningLines: BuildLogLine[]
  summaryTail: string
}

export interface IncrementalBuildLogState {
  completedLines: BuildLogLine[]
  lines: BuildLogLine[]
  pendingPartial: string
  pendingCarriageReturn: boolean
  nextLineNumber: number
  completedErrorCount: number
  completedWarningCount: number
  errorCount: number
  warningCount: number
  totalLines: number
  rawText: string
  truncated: boolean
}

export function createEmptyBuildLogState(): IncrementalBuildLogState {
  return {
    completedLines: [],
    lines: [],
    pendingPartial: '',
    pendingCarriageReturn: false,
    nextLineNumber: 1,
    completedErrorCount: 0,
    completedWarningCount: 0,
    errorCount: 0,
    warningCount: 0,
    totalLines: 0,
    rawText: '',
    truncated: false,
  }
}

/**
 * Incrementally appends a raw stdout/stderr chunk into a bounded ring buffer, classifying ONLY newly
 * arrived lines so 1.5s polling never re-scans megabytes of historical build logs.
 */
export function appendBuildLogChunk(
  prev: IncrementalBuildLogState,
  chunk: string,
  options?: { maxLines?: number; maxChars?: number }
): IncrementalBuildLogState {
  if (!chunk) return prev
  const maxLines = Math.max(1, options?.maxLines ?? MAX_BUILD_LOG_STORED_LINES)
  const maxChars = Math.max(64, options?.maxChars ?? MAX_BUILD_LOG_BUFFER_CHARS)

  const normalizedChunk = chunk.replace(/\r\n/g, '\n')
  const basePartial =
    prev.pendingCarriageReturn && normalizedChunk.startsWith('\n')
      ? prev.pendingPartial.slice(0, -1)
      : prev.pendingPartial
  const combined = basePartial + normalizedChunk
  const nextPendingCarriageReturn = normalizedChunk.endsWith('\r')

  const parts = combined.split('\n')
  const nextPendingPartial = parts.pop() ?? ''

  let completedLines = prev.completedLines
  let nextLineNumber = prev.nextLineNumber
  let completedErrorCount = prev.completedErrorCount
  let completedWarningCount = prev.completedWarningCount
  let truncated = prev.truncated

  if (parts.length > 0) {
    completedLines = [...prev.completedLines]
    for (const rawLine of parts) {
      const text = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      const severity = classifyBuildLogLine(text)
      completedLines.push({ number: nextLineNumber, text, severity })
      nextLineNumber += 1
      if (severity === 'error') completedErrorCount += 1
      else if (severity === 'warning') completedWarningCount += 1
    }
    if (completedLines.length > maxLines) {
      const dropCount = completedLines.length - maxLines
      for (let i = 0; i < dropCount; i += 1) {
        const dropped = completedLines[i]
        if (dropped.severity === 'error') completedErrorCount = Math.max(0, completedErrorCount - 1)
        else if (dropped.severity === 'warning') completedWarningCount = Math.max(0, completedWarningCount - 1)
      }
      completedLines = completedLines.slice(dropCount)
      truncated = true
    }
  }

  let rawText = prev.rawText + chunk
  if (rawText.length > maxChars) {
    rawText = rawText.slice(-maxChars)
    const firstNewline = rawText.indexOf('\n')
    if (firstNewline >= 0 && firstNewline < 256 && firstNewline + 1 < rawText.length) {
      rawText = rawText.slice(firstNewline + 1)
    }
    truncated = true
  }

  let lines = completedLines
  let errorCount = completedErrorCount
  let warningCount = completedWarningCount
  let totalLines = nextLineNumber - 1

  if (nextPendingPartial.length > 0) {
    const visiblePartial = nextPendingPartial.endsWith('\r')
      ? nextPendingPartial.slice(0, -1)
      : nextPendingPartial
    const partialSeverity = classifyBuildLogLine(visiblePartial)
    const partialLine: BuildLogLine = {
      number: nextLineNumber,
      text: visiblePartial,
      severity: partialSeverity,
    }
    lines = [...completedLines, partialLine]
    if (partialSeverity === 'error') errorCount += 1
    else if (partialSeverity === 'warning') warningCount += 1
    totalLines = nextLineNumber
  }

  return {
    completedLines,
    lines,
    pendingPartial: nextPendingPartial,
    pendingCarriageReturn: nextPendingCarriageReturn,
    nextLineNumber,
    completedErrorCount,
    completedWarningCount,
    errorCount,
    warningCount,
    totalLines,
    rawText,
    truncated,
  }
}

const ERROR_LINE_PATTERN =
  /(?:^|\s)(?:error\s+TS\d+:|fatal:|exception:|traceback\s+\(most recent call last\):|syntaxerror:|typeerror:|referenceerror:|rangeerror:|modulenotfounderror:|indentationerror:|npm\s+ERR!|ERR_[A-Z0-9_]+|FAILURE:\s+Build failed|Execution failed for task|X\s+\[ERROR\]|\[ERROR\]|FAIL\s+\S+)|(?:^\s*error:)|(?:^e:\s+(?:file:\/\/|\S+\.kt\b|\S+:\d+))/i

const WARNING_LINE_PATTERN =
  /(?:^|\s)(?:warning\s+TS\d+:|npm\s+WARN|DeprecationWarning|\[WARN\]|\bWARN\b)|(?:^\s*warning:)|(?:^w:\s+(?:file:\/\/|\S+\.kt\b|\S+:\d+))/i

const STACK_CONTINUATION_PATTERN =
  /^\s+(?:at\s+\S+|File\s+"[^"]+",\s+line\s+\d+|\^+|~+|\|\s|Caused by:|[A-Za-z_][\w.]*(?:Error|Exception):)/

export function classifyBuildLogLine(line: string): BuildLogLineSeverity {
  if (!line.trim()) return 'plain'
  if (ERROR_LINE_PATTERN.test(line)) return 'error'
  if (WARNING_LINE_PATTERN.test(line)) return 'warning'
  return 'plain'
}

export function analyzeBuildLog(rawLog: string): BuildLogAnalysis {
  const normalized = rawLog.replace(/\r\n/g, '\n')
  if (!normalized.trim()) {
    return {
      totalLines: 0,
      errorCount: 0,
      warningCount: 0,
      lines: [],
      errorLines: [],
      errorContextLines: [],
      warningLines: [],
      summaryTail: '',
    }
  }
  const rawLines = normalized.split('\n')
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()
  const lines: BuildLogLine[] = []
  const errorLines: BuildLogLine[] = []
  const errorContextMap = new Map<number, BuildLogLine>()
  const warningLines: BuildLogLine[] = []

  for (let index = 0; index < rawLines.length; index += 1) {
    const text = rawLines[index]
    const severity = classifyBuildLogLine(text)
    const entry: BuildLogLine = { number: index + 1, text, severity }
    lines.push(entry)
    if (severity === 'error') errorLines.push(entry)
    else if (severity === 'warning') warningLines.push(entry)
  }

  // Capture multi-line stack frames / code snippets immediately following detected errors.
  for (const errLine of errorLines) {
    errorContextMap.set(errLine.number, errLine)
    const startIdx = errLine.number
    for (let offset = 0; offset < 5 && startIdx + offset < lines.length; offset += 1) {
      const candidate = lines[startIdx + offset]
      if (candidate.severity === 'error' || STACK_CONTINUATION_PATTERN.test(candidate.text)) {
        errorContextMap.set(candidate.number, candidate)
      } else if (!candidate.text.trim()) {
        break
      }
    }
  }

  const errorContextLines = [...errorContextMap.values()].sort((a, b) => a.number - b.number)
  const tailLines = rawLines.slice(-45).join('\n')
  return {
    totalLines: lines.length,
    errorCount: errorLines.length,
    warningCount: warningLines.length,
    lines,
    errorLines,
    errorContextLines,
    warningLines,
    summaryTail: tailLines.length > 2800 ? tailLines.slice(-2800) : tailLines,
  }
}

export function buildErrorFixPrompt(input: {
  projectName: string
  targetLabel: string
  runKind: string
  command: string
  exitCode?: number | null
  log: string
}): string {
  const analysis = analyzeBuildLog(input.log)
  const excerptSource = analysis.errorContextLines.length > 0 ? analysis.errorContextLines : analysis.errorLines
  const keyErrors = excerptSource
    .slice(0, 24)
    .map((line) => `L${line.number}: ${line.text}`)
    .join('\n')
  const tail = analysis.summaryTail || input.log.trim().slice(-2400)
  const exitText = typeof input.exitCode === 'number' ? ` (exit code ${input.exitCode})` : ''
  const parts = [
    `请帮我修复项目「${input.projectName}」(${input.targetLabel}) 的 ${input.runKind} 报错${exitText}。`,
    `执行命令：\`${input.command}\``,
  ]
  if (keyErrors) {
    parts.push(`关键报错与堆栈：\n\`\`\`\n${keyErrors}\n\`\`\``)
  }
  if (tail) {
    parts.push(`完整日志尾部：\n\`\`\`\n${tail}\n\`\`\``)
  }
  parts.push('请定位根本原因，并通过代码变更集提出最小、安全的修复方案。')
  return parts.join('\n\n')
}

export function deterministicPreviewPort(projectId: string): number {
  let hash = 0
  for (let i = 0; i < projectId.length; i += 1) {
    hash = (hash * 31 + projectId.charCodeAt(i)) >>> 0
  }
  return 4173 + (hash % 2000)
}

export async function pickPreviewPort(projectId: string): Promise<number> {
  const native = yachiyoWorkspaceNative as unknown as {
    findAvailablePort?: () => Promise<{ success?: boolean; port?: number }>
  }
  if (typeof native?.findAvailablePort === 'function') {
    try {
      const probed = await native.findAvailablePort()
      if (probed?.success && typeof probed.port === 'number' && probed.port >= 1024 && probed.port <= 65_535) {
        return probed.port
      }
    } catch {
      // Fall back to deterministic per-project high port on web/mock environments.
    }
  }
  return deterministicPreviewPort(projectId)
}

export function buildPreviewCommand(targetId: BuildTargetId, port: number): string {
  if (targetId === 'web-static') {
    return `python3 -m http.server ${port} --bind 127.0.0.1`
  }
  return `npm run dev -- --host 127.0.0.1 --port ${port} --strictPort`
}

const PORT_IN_USE_PATTERN =
  /EADDRINUSE|address already in use|port\s+\d+\s+is\s+already\s+in\s+use|already in use.*strictPort/i

export function isPortInUseError(logText: string): boolean {
  return PORT_IN_USE_PATTERN.test(logText)
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise
  if (signal.aborted) return Promise.resolve(null)
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      resolve(null)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

export async function waitForLocalPreviewReady(options: {
  port: number
  path?: string
  timeoutMs?: number
  nativeJobId?: string
  signal?: AbortSignal
}): Promise<{ ready: boolean; error?: string }> {
  const path = options.path || '/'
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? 15_000, 45_000))
  const deadline = Date.now() + timeoutMs
  const native = yachiyoWorkspaceNative as unknown as {
    waitForPreviewReady?: (args: {
      port: number
      path?: string
      timeoutMs?: number
    }) => Promise<{ ready?: boolean; error?: string }>
  }
  const hasNativeProbe = typeof native?.waitForPreviewReady === 'function'

  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      return { ready: false, error: 'preview_cancelled' }
    }
    if (options.nativeJobId && platform.sandboxQueryJob) {
      const job = await raceWithSignal(
        platform.sandboxQueryJob({ jobId: options.nativeJobId }).catch(() => null),
        options.signal
      )
      if (options.signal?.aborted) {
        return { ready: false, error: 'preview_cancelled' }
      }
      if (job && !ACTIVE_STATES.has(mapNativeState(job.state))) {
        return { ready: false, error: 'preview_process_exited' }
      }
    }
    const remaining = Math.max(500, deadline - Date.now())
    if (hasNativeProbe) {
      const slice = Math.min(remaining, 1_500)
      try {
        const result = await raceWithSignal(
          native.waitForPreviewReady?.({ port: options.port, path, timeoutMs: slice }) ?? Promise.resolve(undefined),
          options.signal
        )
        if (options.signal?.aborted) return { ready: false, error: 'preview_cancelled' }
        if (result?.ready) return { ready: true }
      } catch {
        // Retry until deadline or job exit.
      }
    } else {
      const controller = new AbortController()
      const onOuterAbort = () => controller.abort()
      options.signal?.addEventListener('abort', onOuterAbort, { once: true })
      const timer = setTimeout(() => controller.abort(), Math.min(remaining, 1_000))
      try {
        await fetch(`http://127.0.0.1:${options.port}${path}`, {
          method: 'GET',
          mode: 'no-cors',
          signal: controller.signal,
        })
        return { ready: true }
      } catch {
        if (options.signal?.aborted) return { ready: false, error: 'preview_cancelled' }
        await sleepWithSignal(350, options.signal)
      } finally {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onOuterAbort)
      }
    }
  }
  if (options.signal?.aborted) return { ready: false, error: 'preview_cancelled' }
  return { ready: false, error: 'preview_timeout' }
}

export function artifactPathMatches(path: string, patterns: readonly string[]): boolean {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '')
  return patterns.some((pattern) => {
    const normalizedPattern = pattern.replace(/\\/g, '/').replace(/^\.\//, '')
    const escaped = normalizedPattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL is a deliberate placeholder for ** while single * is expanded
    const regex = escaped.replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*')
    return new RegExp(`^${regex}$`).test(normalized)
  })
}

function mapNativeState(state: string): CodingBuildRun['state'] {
  if (state === 'succeeded') return 'completed'
  if (state === 'failed') return 'failed'
  if (state === 'cancelled') return 'cancelled'
  if (state === 'interrupted') return 'needs-check'
  return state === 'running' ? 'running' : 'queued'
}

export async function reconcileCodingBuildRuns(project: CodingProjectRecord): Promise<CodingBuildRun[]> {
  const runs = await codingProjectStorage.list<CodingBuildRun>('builds', project.id)
  let anyChanged = false
  const reconciled = await Promise.all(
    runs.map(async (run) => {
      if (!ACTIVE_STATES.has(run.state) || !run.nativeJobId || !platform.sandboxQueryJob) return run
      try {
        const native = await platform.sandboxQueryJob({ jobId: run.nativeJobId })
        const state = mapNativeState(native.state)
        const completedAt = ACTIVE_STATES.has(state) ? run.completedAt : native.updatedAt || Date.now()
        const exitCode = native.exitCode ?? run.exitCode
        // Avoid redundant IndexedDB writes and preserve concurrent metadata updates (e.g. preview registration).
        if (state === run.state && exitCode === run.exitCode && completedAt === run.completedAt) {
          return run
        }
        anyChanged = true
        const latestStored = await codingProjectStorage.get<CodingBuildRun>('builds', run.id)
        const base = latestStored || run
        const next: CodingBuildRun = {
          ...base,
          state,
          exitCode,
          ...(completedAt !== undefined ? { completedAt } : {}),
        }
        await codingProjectStorage.put('builds', next)
        return next
      } catch {
        anyChanged = true
        const latestStored = await codingProjectStorage.get<CodingBuildRun>('builds', run.id)
        const next: CodingBuildRun = { ...(latestStored || run), state: 'needs-check', completedAt: Date.now() }
        await codingProjectStorage.put('builds', next)
        return next
      }
    })
  )
  const activeNonPreview = reconciled.some((run) => run.kind !== 'preview' && ACTIVE_STATES.has(run.state))
  const latestNonPreview = [...reconciled]
    .filter((run) => run.kind !== 'preview')
    .sort((left, right) => right.startedAt - left.startedAt)[0]
  const freshProject = (await codingProjectStorage.get<CodingProjectRecord>('projects', project.id)) || project
  const status = activeNonPreview
    ? 'building'
    : latestNonPreview?.state === 'failed'
      ? 'failed'
      : freshProject.status === 'changing'
        ? 'changing'
        : 'ready'
  if (status !== freshProject.status) {
    await codingProjectStorage.put('projects', { ...freshProject, status, updatedAt: Date.now() })
    anyChanged = true
  }
  if (anyChanged) {
    void queryClient.invalidateQueries({ queryKey: ['coding-project', project.id] })
    void queryClient.invalidateQueries({ queryKey: ['coding-projects'] })
  }
  return reconciled
}

export async function stopCodingBuildRun(run: CodingBuildRun): Promise<CodingBuildRun> {
  if (run.nativeJobId) {
    await platform.sandboxStopJob?.({ jobId: run.nativeJobId }).catch(() => undefined)
  }
  const latestStored = await codingProjectStorage.get<CodingBuildRun>('builds', run.id)
  const cancelled: CodingBuildRun = {
    ...(latestStored || run),
    state: 'cancelled',
    completedAt: Date.now(),
  }
  await codingProjectStorage.put('builds', cancelled)
  notifyBuildRunsChanged(run.projectId)
  return cancelled
}

export async function startCodingBuildRun(
  project: CodingProjectRecord,
  kind: CodingBuildRun['kind'],
  command: string,
  timeout: number
): Promise<CodingBuildRun> {
  if (!command.trim()) throw new Error('coding_command_unavailable')
  const runs = await reconcileCodingBuildRuns(project)
  if (kind === 'preview') {
    // Decouple preview from the build/test lock and cleanly replace any prior active preview server.
    const activePreviews = runs.filter((run) => run.kind === 'preview' && ACTIVE_STATES.has(run.state))
    for (const prev of activePreviews) {
      await stopCodingBuildRun(prev)
    }
  } else if (runs.some((run) => run.kind !== 'preview' && ACTIVE_STATES.has(run.state))) {
    throw new Error('coding_build_already_running')
  }
  if (!platform.sandboxStartBackground) throw new Error('coding_background_unavailable')
  if (platform.sandboxInit) {
    const initialized = await platform.sandboxInit({ workingDirectory: project.workspaceKey })
    if (!initialized?.success) throw new Error(initialized?.error || 'coding_sandbox_unavailable')
  }
  const native = await platform.sandboxStartBackground({
    command,
    timeout,
    alwaysAsk: true,
    workingDirectory: project.workspaceKey,
  })
  if (!native.accepted) throw new Error('coding_background_rejected')
  const now = Date.now()
  const run: CodingBuildRun = {
    schemaVersion: 1,
    id: uuidv4(),
    projectId: project.id,
    kind,
    command,
    state: 'queued',
    nativeJobId: native.jobId,
    startedAt: now,
  }
  await codingProjectStorage.put('builds', run)
  if (kind !== 'preview') {
    const freshProject = (await codingProjectStorage.get<CodingProjectRecord>('projects', project.id)) || project
    await codingProjectStorage.put('projects', { ...freshProject, status: 'building', updatedAt: now })
  }
  notifyBuildRunsChanged(project.id)
  return run
}
