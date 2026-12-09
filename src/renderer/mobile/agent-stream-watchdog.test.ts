import { describe, expect, it, vi } from 'vitest'
import {
  isStreamIdleTimeoutError,
  LLM_STREAM_IDLE_TIMEOUT_MS,
  nextAgentStreamPart,
  STREAM_IDLE_TIMEOUT_ERROR,
} from './agent-stream-watchdog'

describe('agent stream watchdog', () => {
  it('returns the next part before the timeout', async () => {
    const iterator = (async function* () {
      yield 1
    })()
    await expect(nextAgentStreamPart(iterator, 100, vi.fn())).resolves.toEqual({ value: 1, done: false })
  })

  it('aborts and rejects when the stream stops making progress', async () => {
    const onTimeout = vi.fn()
    const iterator: AsyncIterator<number> = { next: () => new Promise(() => undefined) }
    await expect(nextAgentStreamPart(iterator, 5, onTimeout)).rejects.toThrow(STREAM_IDLE_TIMEOUT_ERROR)
    expect(onTimeout).toHaveBeenCalledOnce()
  })

  it('pauses the watchdog cleanly when timeoutMs is <= 0 (e.g. during long tool execution)', async () => {
    const onTimeout = vi.fn()
    const iterator: AsyncIterator<number> = {
      next: () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ value: 42, done: false }), 25)
        }),
    }
    await expect(nextAgentStreamPart(iterator, 0, onTimeout)).resolves.toEqual({ value: 42, done: false })
    expect(onTimeout).not.toHaveBeenCalled()
    expect(LLM_STREAM_IDLE_TIMEOUT_MS).toBe(60_000)
  })

  it('recognizes stream idle timeout errors without confusing them with user aborts', () => {
    expect(isStreamIdleTimeoutError(new Error(STREAM_IDLE_TIMEOUT_ERROR))).toBe(true)
    expect(isStreamIdleTimeoutError(STREAM_IDLE_TIMEOUT_ERROR)).toBe(true)
    expect(isStreamIdleTimeoutError(new DOMException('The request was aborted.', 'AbortError'))).toBe(false)
    expect(isStreamIdleTimeoutError(new Error('network_error'))).toBe(false)
  })
})
