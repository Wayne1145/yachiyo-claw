import { useEffect, useState } from 'react'

/**
 * Custom hook for tracking real-time elapsed time for thinking processes
 * Handles cleanup on component unmount and provides smooth 100ms updates
 * @param startTime - The timestamp when thinking started (in milliseconds)
 * @param isActive - Whether the thinking process is currently active
 * @returns The elapsed time in milliseconds
 */
export function useThinkingTimer(startTime: number | undefined, isActive: boolean): number {
  const [elapsedTime, setElapsedTime] = useState(0)

  useEffect(() => {
    if (!isActive || !startTime) {
      setElapsedTime(0)
      return
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let disposed = false

    const scheduleNext = (elapsed: number) => {
      if (disposed) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return
      }
      // Sub-minute formatting shows 0.1s precision; beyond 60s only whole seconds are displayed.
      const delay = elapsed >= 60_000 ? 1_000 : 100
      timer = setTimeout(tick, delay)
    }

    const tick = () => {
      timer = undefined
      if (disposed) return
      const elapsed = Math.max(0, Date.now() - startTime)
      setElapsedTime(elapsed)
      scheduleNext(elapsed)
    }

    const handleVisibilityChange = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (!disposed && typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
        tick()
      }
    }

    tick()

    const hasDocument = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
    if (hasDocument) {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }

    return () => {
      disposed = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (hasDocument) {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      }
    }
  }, [startTime, isActive])

  return elapsedTime
}

/**
 * Format elapsed time in a human-readable format
 * @param milliseconds - Time in milliseconds
 * @returns Formatted time string (e.g., "3.2s", "15.7s", "1m 23s")
 */
export function formatElapsedTime(milliseconds: number): string {
  if (milliseconds < 1000) {
    return '0.0s'
  }

  const totalSeconds = milliseconds / 1000

  if (totalSeconds < 60) {
    // Show one decimal place for seconds under 60
    return `${totalSeconds.toFixed(1)}s`
  }

  const minutes = Math.floor(totalSeconds / 60)
  const remainingSeconds = Math.floor(totalSeconds % 60)

  if (remainingSeconds === 0) {
    return `${minutes}m`
  }

  return `${minutes}m ${remainingSeconds}s`
}
