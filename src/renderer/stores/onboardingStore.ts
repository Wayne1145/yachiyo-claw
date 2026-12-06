import { createStore, useStore } from 'zustand'
import { type PersistStorage, persist, type StorageValue } from 'zustand/middleware'
import storage from '@/storage'

export interface OnboardingState {
  /** Whether the user has completed the onboarding guide */
  completed: boolean
}

interface OnboardingActions {
  /** Mark onboarding as completed */
  markCompleted: () => void
  /** Reset onboarding state (for testing/debugging) */
  reset: () => void
}

export const onboardingStore = createStore<OnboardingState & OnboardingActions>()(
  persist(
    (set) => ({
      completed: false,

      markCompleted: () => set({ completed: true }),

      reset: () => set({ completed: false }),
    }),
    {
      name: 'onboarding',
      storage: {
        getItem: async (key): Promise<StorageValue<OnboardingState> | null> => {
          const res = await storage.getItem<OnboardingState | null>(key, null)
          if (res) {
            return { state: res }
          }
          return null
        },
        setItem: async (name, value) => {
          await storage.setItem(name, value.state)
        },
        removeItem: async (name) => await storage.removeItem(name),
      } satisfies PersistStorage<OnboardingState>,
      skipHydration: true,
    }
  )
)

// React hooks for accessing the store
export const useOnboardingStore = <T>(selector: (state: OnboardingState & OnboardingActions) => T): T =>
  useStore(onboardingStore, selector)

export const useOnboardingCompleted = () => useOnboardingStore((s) => s.completed)

// Initialize onboarding store and wait for hydration to complete
let _initOnboardingStorePromise: Promise<OnboardingState> | undefined
export const initOnboardingStore = async () => {
  if (!_initOnboardingStorePromise) {
    if (onboardingStore.persist.hasHydrated()) {
      _initOnboardingStorePromise = Promise.resolve(onboardingStore.getState())
    } else {
      _initOnboardingStorePromise = new Promise<OnboardingState>((resolve) => {
        const unsub = onboardingStore.persist.onFinishHydration((val) => {
          unsub()
          resolve(val)
        })
        onboardingStore.persist.rehydrate()
      })
    }
  }
  return await _initOnboardingStorePromise
}
