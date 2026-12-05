import { afterEach, describe, expect, it, vi } from 'vitest'

const append = vi.hoisted(() => vi.fn(async (_payload: { entries: { durationMs?: number }[] }) => undefined))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'android', isPluginAvailable: () => true },
  registerPlugin: () => ({ append }),
}))

import { flushAndroidDiagnostics, recordAndroidDiagnostic, recordRendererLog } from './yachiyo_diagnostics'

describe('Android diagnostics bridge', () => {
  afterEach(async () => {
    await flushAndroidDiagnostics()
    append.mockClear()
  })

  it('records error type and bundled position without the error message, stack or arguments', async () => {
    const error = new TypeError('Authorization: Bearer sk-example-secret')
    error.stack = 'TypeError: private prompt\n    at f (https://localhost/assets/index-0123.js:120:34)'
    recordRendererLog('GlobalErrorHandler', 'error', ['Global error caught:', error, 'private request body'])
    await flushAndroidDiagnostics()
    expect(append).toHaveBeenCalledWith({
      entries: [
        { source: 'renderer', event: 'uncaught_exception', level: 'error', kind: 'TypeError', line: 120, column: 34 },
      ],
    })
  })

  it('limits bursts to the newest pending events', async () => {
    for (let durationMs = 0; durationMs < 150; durationMs++) {
      recordAndroidDiagnostic({ source: 'network', event: 'request', level: 'info', durationMs })
    }
    await flushAndroidDiagnostics()
    const { entries } = append.mock.calls[0]![0]
    expect(entries).toHaveLength(100)
    expect(entries[0]?.durationMs).toBe(50)
    expect(entries.at(-1)?.durationMs).toBe(149)
  })
})
