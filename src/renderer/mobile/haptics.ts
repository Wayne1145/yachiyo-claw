import { Capacitor, registerPlugin } from '@capacitor/core'

export type YachiyoHapticStyle =
  | 'selection'
  | 'impact-light'
  | 'impact-medium'
  | 'long-press'
  | 'confirm'
  | 'reject'

interface YachiyoHapticPlugin {
  triggerHaptic(options: { style: YachiyoHapticStyle }): Promise<{ performed?: boolean }>
}

const yachiyoHapticsNative = registerPlugin<YachiyoHapticPlugin>('YachiyoAppearance')

const SELECTION_MIN_INTERVAL_MS = 18
let lastSelectionTimestamp = 0

function isNativeAndroidHapticsAvailable(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
  } catch {
    return false
  }
}

/**
 * Triggers a lightweight, zero-permission native Android haptic feedback pulse.
 * Respects the OS Haptic Feedback setting (never bypasses system preference)
 * and silently no-ops on desktop/web/test environments.
 */
export function triggerHaptic(style: YachiyoHapticStyle = 'selection'): void {
  if (!isNativeAndroidHapticsAvailable()) return

  if (style === 'selection') {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    if (now - lastSelectionTimestamp < SELECTION_MIN_INTERVAL_MS) return
    lastSelectionTimestamp = now
  }

  try {
    const result = yachiyoHapticsNative.triggerHaptic({ style })
    if (result && typeof result.catch === 'function') {
      void result.catch(() => undefined)
    }
  } catch {
    // Non-fatal: ignore bridge unavailability.
  }
}
