export const STREAM_IDLE_TIMEOUT_ERROR = 'agent_stream_idle_timeout'
export const LLM_STREAM_IDLE_TIMEOUT_MS = 60_000

export function isStreamIdleTimeoutError(error: unknown): boolean {
  if (error instanceof Error) {
    return error.message === STREAM_IDLE_TIMEOUT_ERROR
  }
  if (typeof error === 'string') {
    return error === STREAM_IDLE_TIMEOUT_ERROR
  }
  return false
}

export async function nextAgentStreamPart<T>(
  iterator: AsyncIterator<T>,
  timeoutMs: number,
  onTimeout: () => void
): Promise<IteratorResult<T>> {
  // Non-positive or non-finite timeoutMs pauses the watchdog (e.g. while a bounded foreground tool runs).
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return await iterator.next()
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const nextPromise = iterator.next()
  try {
    return await Promise.race([
      nextPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Reject with the idle-timeout error before triggering abort so Promise.race
          // always classifies timeouts as `agent_stream_idle_timeout`, and swallow any
          // subsequent rejection from the orphaned `iterator.next()` call.
          void nextPromise.catch(() => undefined)
          reject(new Error(STREAM_IDLE_TIMEOUT_ERROR))
          onTimeout()
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
