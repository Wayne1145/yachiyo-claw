export async function nextAgentStreamPart<T>(
  iterator: AsyncIterator<T>,
  timeoutMs: number,
  onTimeout: () => void
): Promise<IteratorResult<T>> {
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
          reject(new Error('agent_stream_idle_timeout'))
          onTimeout()
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
