import {
  createContext,
  createElement,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from 'react'

export type AndroidCodingHeaderMode = 'home' | 'project'
export type AndroidCodingHeaderStatusTone = 'idle' | 'ready' | 'running' | 'warning' | 'error'

export interface AndroidCodingHeaderSlot {
  /** Stable route/owner key (e.g. '/develop' or '/develop/proj-1') so unmounting never clears a newer owner. */
  key: string
  /** 'home' for /develop, 'project' for /develop/$projectId. */
  mode: AndroidCodingHeaderMode
  /** Primary title rendered in the 56px shell header. */
  title: string
  /** Optional compact secondary metadata (e.g. 'Vite · TS'). */
  subtitle?: string
  /** Optional status indicator tone rendered beside the title/subtitle. */
  statusTone?: AndroidCodingHeaderStatusTone
  /** Back handler for project mode (`[← 返回]`). */
  onBack?: () => void
  /** Accessible label for the back button. */
  backAriaLabel?: string
  /** Optional custom leading control (overrides default back button / app mark). */
  leading?: ReactNode
  /** Optional trailing glass action capsule / controls (e.g. `[▶] [⋯]`). */
  actions?: ReactNode
  /** Optional full-row override inside the 56px shell header primary area. */
  customContent?: ReactNode
}

export interface AndroidCodingHeaderStore {
  getSlot: () => AndroidCodingHeaderSlot | null
  setSlot: (slot: AndroidCodingHeaderSlot | null) => void
  clearSlot: (key: string) => void
  getHostElement: () => HTMLElement | null
  setHostElement: (element: HTMLElement | null) => void
  subscribe: (listener: () => void) => () => void
}

function createAndroidCodingHeaderStore(): AndroidCodingHeaderStore {
  let currentSlot: AndroidCodingHeaderSlot | null = null
  let currentHost: HTMLElement | null = null
  const listeners = new Set<() => void>()

  const emit = () => {
    for (const listener of listeners) listener()
  }

  return {
    getSlot: () => currentSlot,
    setSlot: (slot) => {
      if (currentSlot === slot) return
      currentSlot = slot
      emit()
    },
    clearSlot: (key) => {
      if (!currentSlot || currentSlot.key !== key) return
      currentSlot = null
      emit()
    },
    getHostElement: () => currentHost,
    setHostElement: (element) => {
      if (currentHost === element) return
      currentHost = element
      emit()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export const AndroidCodingHeaderContext = createContext<AndroidCodingHeaderStore | null>(null)

export function AndroidCodingHeaderProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createAndroidCodingHeaderStore)
  return createElement(AndroidCodingHeaderContext.Provider, { value: store }, children)
}

/** Returns true when rendered inside AndroidAppShell's unified 56px header host. */
export function useAndroidCodingHeaderAvailable(): boolean {
  return useContext(AndroidCodingHeaderContext) !== null
}

/** Returns the underlying store (or null outside AndroidAppShell) for imperative or custom integrations. */
export function useAndroidCodingHeaderStore(): AndroidCodingHeaderStore | null {
  return useContext(AndroidCodingHeaderContext)
}

/** Subscribes to the currently registered coding header slot without re-rendering AndroidAppShell itself. */
export function useAndroidCodingHeaderCurrentSlot(): AndroidCodingHeaderSlot | null {
  const store = useContext(AndroidCodingHeaderContext)
  return useSyncExternalStore(
    (listener) => (store ? store.subscribe(listener) : () => undefined),
    () => (store ? store.getSlot() : null),
    () => null
  )
}

/** Subscribes to the optional DOM portal host element inside the global 56px header. */
export function useAndroidCodingHeaderHost(): HTMLElement | null {
  const store = useContext(AndroidCodingHeaderContext)
  return useSyncExternalStore(
    (listener) => (store ? store.subscribe(listener) : () => undefined),
    () => (store ? store.getHostElement() : null),
    () => null
  )
}

/**
 * Registers a declarative header slot into AndroidAppShell's global 56px Liquid Glass header.
 * Safe to call on every render (store updates only notify the isolated header consumer, never the route subtree).
 * Automatically clears the slot when `slot` becomes null or the component unmounts.
 */
export function useAndroidCodingHeaderSlot(slot: AndroidCodingHeaderSlot | null): boolean {
  const store = useContext(AndroidCodingHeaderContext)
  const slotKey = slot?.key

  useLayoutEffect(() => {
    if (!store) return
    if (!slot) return
    store.setSlot(slot)
  })

  useLayoutEffect(() => {
    if (!store || !slotKey) return
    return () => {
      store.clearSlot(slotKey)
    }
  }, [store, slotKey])

  return store !== null
}
