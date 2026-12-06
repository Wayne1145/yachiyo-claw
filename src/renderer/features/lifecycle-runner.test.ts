import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  beginAgentRun,
  registerFeatureLifecycle,
  resetFeatureLifecycleRegistry,
  runFeatureInit,
} from './lifecycle-runner'

afterEach(resetFeatureLifecycleRegistry)

const runContext = () => ({
  agentRunId: 'run-1',
  taskId: 'task-1',
  abortSignal: new AbortController().signal,
  requestAbort: vi.fn(),
  featureOptions: {},
})

describe('feature lifecycle runner', () => {
  it('cleans up in reverse order and dispose is idempotent', async () => {
    const calls: string[] = []
    registerFeatureLifecycle({
      featureId: 'one',
      onAgentRunStart: () => () => {
        calls.push('one')
      },
    })
    registerFeatureLifecycle({
      featureId: 'two',
      onAgentRunStart: () => () => {
        calls.push('two')
      },
    })
    const handle = await beginAgentRun(runContext(), new Set(['one', 'two']))
    await handle.disposeAll()
    await handle.disposeAll()
    expect(calls).toEqual(['two', 'one'])
  })

  it('runs every cleanup before reporting aggregate failures', async () => {
    const cleanup = vi.fn()
    registerFeatureLifecycle({
      featureId: 'one',
      onAgentRunStart: () => () => {
        throw new Error('one')
      },
    })
    registerFeatureLifecycle({ featureId: 'two', onAgentRunStart: () => cleanup })
    const handle = await beginAgentRun(runContext(), new Set(['one', 'two']))
    await expect(handle.disposeAll()).rejects.toBeInstanceOf(AggregateError)
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('isolates init failures', async () => {
    const second = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    registerFeatureLifecycle({
      featureId: 'one',
      init: () => {
        throw new Error('no')
      },
    })
    registerFeatureLifecycle({ featureId: 'two', init: second })
    expect(await runFeatureInit(new Set(['one', 'two']))).toEqual(['one'])
    expect(second).toHaveBeenCalledOnce()
  })

  it('runs independent feature initializers in parallel within the same wave', async () => {
    const started: string[] = []
    let releaseBoth!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseBoth = resolve
    })

    registerFeatureLifecycle({
      featureId: 'alpha',
      init: async () => {
        started.push('alpha')
        if (started.length === 2) releaseBoth()
        await gate
      },
    })
    registerFeatureLifecycle({
      featureId: 'beta',
      init: async () => {
        started.push('beta')
        if (started.length === 2) releaseBoth()
        await gate
      },
    })

    // Sequential execution would deadlock waiting for beta to start; parallel wave execution resolves cleanly.
    const failed = await runFeatureInit(new Set(['alpha', 'beta']))
    expect(failed).toEqual([])
    expect(started).toEqual(['alpha', 'beta'])
  })
})
