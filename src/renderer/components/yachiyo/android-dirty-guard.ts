import { useEffect, useRef } from 'react'

export type AndroidDirtyGuardReason = 'back' | 'tab-switch' | 'route-leave'

export interface AndroidDirtyGuardContext {
  reason: AndroidDirtyGuardReason
  fromPathname?: string
  toPathname?: string
  targetTab?: string
}

export interface AndroidDirtyGuardDescriptor {
  /** Return true when the guarded view currently has unsaved edits. */
  isDirty: () => boolean
  /** Fallback prompt text used when confirmLeave is omitted. */
  message?: string
  /** Optional reason filter. Defaults to protecting all reasons ('back', 'tab-switch', 'route-leave'). */
  reasons?: readonly AndroidDirtyGuardReason[]
  /**
   * Called before leaving while dirty.
   * Return/resolve `true` to allow leaving, or `false` to cancel navigation.
   */
  confirmLeave?: (context: AndroidDirtyGuardContext) => Promise<boolean> | boolean
}

const DEFAULT_DIRTY_MESSAGE = '当前有未保存的修改，确定放弃并离开吗？'

const registry = new Map<string, AndroidDirtyGuardDescriptor>()
let confirmationInFlight = false

function matchesReason(guard: AndroidDirtyGuardDescriptor, reason?: AndroidDirtyGuardReason): boolean {
  if (!reason || !guard.reasons || guard.reasons.length === 0) return true
  return guard.reasons.includes(reason)
}

function safeIsDirty(guard: AndroidDirtyGuardDescriptor): boolean {
  try {
    return Boolean(guard.isDirty())
  } catch {
    return false
  }
}

/** Register an unsaved-changes guard by stable ID. Returns an unregister callback. */
export function registerAndroidDirtyGuard(id: string, descriptor: AndroidDirtyGuardDescriptor): () => void {
  const normalizedId = id.trim()
  if (!normalizedId) return () => undefined
  registry.set(normalizedId, descriptor)
  return () => {
    if (registry.get(normalizedId) === descriptor) {
      registry.delete(normalizedId)
    }
  }
}

/** Remove a previously registered dirty guard by ID. */
export function unregisterAndroidDirtyGuard(id: string): void {
  registry.delete(id.trim())
}

/** Synchronous check for whether any registered guard is currently dirty for the given reason. */
export function hasActiveAndroidDirtyGuard(reason?: AndroidDirtyGuardReason): boolean {
  for (const guard of registry.values()) {
    if (matchesReason(guard, reason) && safeIsDirty(guard)) {
      return true
    }
  }
  return false
}

/**
 * Prompts every currently dirty guard matching `context.reason`.
 * Returns `true` if navigation may proceed, or `false` if any guard blocked navigation
 * (or if another dirty confirmation is already active).
 */
export async function confirmAndroidDirtyGuards(context: AndroidDirtyGuardContext): Promise<boolean> {
  if (confirmationInFlight) return false

  const activeGuards = Array.from(registry.values()).filter(
    (guard) => matchesReason(guard, context.reason) && safeIsDirty(guard)
  )
  if (activeGuards.length === 0) return true

  confirmationInFlight = true
  try {
    for (const guard of activeGuards) {
      let allowed: boolean
      if (typeof guard.confirmLeave === 'function') {
        allowed = Boolean(await guard.confirmLeave(context))
      } else if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        allowed = window.confirm(guard.message || DEFAULT_DIRTY_MESSAGE)
      } else {
        allowed = true
      }
      if (!allowed) return false
    }
    return true
  } catch {
    return false
  } finally {
    confirmationInFlight = false
  }
}

/** Clear all guards (primarily for unit tests). */
export function clearAndroidDirtyGuards(): void {
  registry.clear()
  confirmationInFlight = false
}

/** React hook that keeps a dirty guard registered for the lifetime of the component. */
export function useAndroidDirtyGuard(id: string | undefined, descriptor: AndroidDirtyGuardDescriptor | null): void {
  const descriptorRef = useRef(descriptor)
  descriptorRef.current = descriptor
  const enabled = Boolean(descriptor)

  useEffect(() => {
    const normalizedId = id?.trim()
    if (!normalizedId || !enabled) return
    const proxy: AndroidDirtyGuardDescriptor = {
      isDirty: () => Boolean(descriptorRef.current?.isDirty()),
      get message() {
        return descriptorRef.current?.message
      },
      get reasons() {
        return descriptorRef.current?.reasons
      },
      confirmLeave: (context) => {
        const current = descriptorRef.current
        if (!current) return true
        if (typeof current.confirmLeave === 'function') return current.confirmLeave(context)
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          return window.confirm(current.message || DEFAULT_DIRTY_MESSAGE)
        }
        return true
      },
    }
    return registerAndroidDirtyGuard(normalizedId, proxy)
  }, [id, enabled])
}
