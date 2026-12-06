import { createContext, type ReactNode, useContext, useMemo, useRef } from 'react'

export interface AndroidSettingsPanesContextValue {
  wide: boolean
  markCatalogSwitch: () => void
  consumeCatalogSwitch: () => boolean
}

const AndroidSettingsPanesContext = createContext<AndroidSettingsPanesContextValue | null>(null)

export function AndroidSettingsPanesProvider({ wide, children }: { wide: boolean; children: ReactNode }) {
  const catalogSwitchPendingRef = useRef(false)
  const value = useMemo<AndroidSettingsPanesContextValue>(
    () => ({
      wide,
      markCatalogSwitch: () => {
        catalogSwitchPendingRef.current = true
      },
      consumeCatalogSwitch: () => {
        const pending = catalogSwitchPendingRef.current
        catalogSwitchPendingRef.current = false
        return pending
      },
    }),
    [wide]
  )
  return <AndroidSettingsPanesContext.Provider value={value}>{children}</AndroidSettingsPanesContext.Provider>
}

export function useAndroidSettingsPanesContext() {
  return useContext(AndroidSettingsPanesContext)
}
