import { Capacitor, registerPlugin } from '@capacitor/core'

interface DiagnosticEvent {
  source: string
  event: string
  level: string
  kind?: string
  line?: number
  column?: number
  httpStatus?: number
  durationMs?: number
}

interface DiagnosticsPlugin {
  append(options: { entries: DiagnosticEvent[] }): Promise<void>
  read(): Promise<{ text: string }>
  share(): Promise<void>
  clear(): Promise<void>
}

export const yachiyoDiagnosticsNative = registerPlugin<DiagnosticsPlugin>('YachiyoDiagnostics')
const maxBatchSize = 100
let pending: DiagnosticEvent[] = []
let timer: ReturnType<typeof setTimeout> | undefined
let writing: Promise<void> | undefined

export function usesAndroidDiagnostics(): boolean {
  return Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('YachiyoDiagnostics')
}

export function recordAndroidDiagnostic(event: DiagnosticEvent) {
  if (!usesAndroidDiagnostics()) return
  if (pending.length === maxBatchSize) {
    // Keep the bridge bounded during error storms and prioritize new events.
    pending.shift()
  }
  pending.push(event)
  timer ??= setTimeout(() => void flushAndroidDiagnostics(), 400)
}

export function flushAndroidDiagnostics(): Promise<void> {
  if (timer !== undefined) {
    clearTimeout(timer)
    timer = undefined
  }
  if (writing) {
    return pending.length > 0 ? writing.then(flushAndroidDiagnostics) : writing
  }
  if (pending.length === 0) return Promise.resolve()
  const entries = pending
  pending = []
  // A busy or full journal cannot delay application logic or recurse into the logger.
  writing = yachiyoDiagnosticsNative
    .append({ entries })
    .catch(() => undefined)
    .finally(() => {
      writing = undefined
    })
  return writing
}

function diagnosticSource(logger: string): string {
  if (logger === 'migration') return 'migration'
  if (logger.includes('storage')) return 'storage'
  if (logger.includes('settings')) return 'settings'
  if (logger.includes('task-session')) return 'agent'
  if (logger === 'ErrorBoundary') return 'ui'
  return 'renderer'
}

export function recordRendererLog(logger: string, level: string, args: unknown[]) {
  if (!usesAndroidDiagnostics()) return
  const error = args.find((arg): arg is Error => arg instanceof Error)
  // Export only positions inside the bundled renderer, not a source URL, error text or stack.
  const frames = error?.stack?.split('\n').slice(1, 9) ?? []
  const position = frames
    .map((frame) => frame.match(/https:\/\/localhost\/assets\/[\w.-]+\.js:(\d+):(\d+)/))
    .find(Boolean)
  const event =
    logger === 'GlobalErrorHandler' && args[0] === 'Unhandled promise rejection:'
      ? 'unhandled_rejection'
      : logger === 'GlobalErrorHandler' && args[0] === 'Global error caught:'
        ? 'uncaught_exception'
        : 'log'
  recordAndroidDiagnostic({
    source: diagnosticSource(logger),
    event,
    level,
    kind: error?.name,
    line: position ? Number(position[1]) : undefined,
    column: position ? Number(position[2]) : undefined,
  })
}
