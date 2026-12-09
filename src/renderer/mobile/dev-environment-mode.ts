import { useCallback, useSyncExternalStore } from 'react'

export type DevEnvironmentMode = 'alpine' | 'ubuntu' | 'both'

export const DEFAULT_DEV_ENVIRONMENT_MODE: DevEnvironmentMode = 'both'
export const DEV_ENVIRONMENT_MODE_STORAGE_KEY = 'yachiyo:dev-environment-mode'

const listeners = new Set<(mode: DevEnvironmentMode) => void>()
let memoryMode: DevEnvironmentMode = DEFAULT_DEV_ENVIRONMENT_MODE

export function isDevEnvironmentMode(value: unknown): value is DevEnvironmentMode {
  return value === 'alpine' || value === 'ubuntu' || value === 'both'
}

function readStorage(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage
    }
  } catch {
    // Restricted WebView or sandboxed storage access falls back to memory.
  }
  return null
}

export function getDevEnvironmentMode(): DevEnvironmentMode {
  const storage = readStorage()
  if (storage) {
    try {
      const raw = storage.getItem(DEV_ENVIRONMENT_MODE_STORAGE_KEY)
      if (isDevEnvironmentMode(raw)) {
        memoryMode = raw
        return raw
      }
      if (raw === null) {
        memoryMode = DEFAULT_DEV_ENVIRONMENT_MODE
        return DEFAULT_DEV_ENVIRONMENT_MODE
      }
    } catch {
      // Fall back to in-memory mode when storage throws.
    }
  }
  return memoryMode
}

export function setDevEnvironmentMode(mode: DevEnvironmentMode): DevEnvironmentMode {
  const normalized: DevEnvironmentMode = isDevEnvironmentMode(mode) ? mode : DEFAULT_DEV_ENVIRONMENT_MODE
  memoryMode = normalized
  const storage = readStorage()
  if (storage) {
    try {
      storage.setItem(DEV_ENVIRONMENT_MODE_STORAGE_KEY, normalized)
    } catch {
      // Keep the in-memory mode even if storage quota is exhausted.
    }
  }
  for (const listener of listeners) {
    try {
      listener(normalized)
    } catch {
      // Isolate subscriber errors.
    }
  }
  return normalized
}

export function subscribeDevEnvironmentMode(listener: (mode: DevEnvironmentMode) => void): () => void {
  listeners.add(listener)
  const handleStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== DEV_ENVIRONMENT_MODE_STORAGE_KEY) return
    listener(getDevEnvironmentMode())
  }
  const hasWindowStorage = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
  if (hasWindowStorage) {
    window.addEventListener('storage', handleStorage)
  }
  return () => {
    listeners.delete(listener)
    if (hasWindowStorage) {
      window.removeEventListener('storage', handleStorage)
    }
  }
}

export function useDevEnvironmentMode(): [DevEnvironmentMode, (mode: DevEnvironmentMode) => void] {
  const mode = useSyncExternalStore(subscribeDevEnvironmentMode, getDevEnvironmentMode, () => DEFAULT_DEV_ENVIRONMENT_MODE)
  const update = useCallback((nextMode: DevEnvironmentMode) => {
    setDevEnvironmentMode(nextMode)
  }, [])
  return [mode, update]
}

export function isAlpineDevEnvironmentEnabled(mode: DevEnvironmentMode = getDevEnvironmentMode()): boolean {
  return mode === 'alpine' || mode === 'both'
}

export function isUbuntuDevEnvironmentEnabled(mode: DevEnvironmentMode = getDevEnvironmentMode()): boolean {
  return mode === 'ubuntu' || mode === 'both'
}
