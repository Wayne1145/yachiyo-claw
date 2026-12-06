/** biome-ignore-all lint/suspicious/noExplicitAny: any */
/** biome-ignore-all lint/suspicious/noFallthroughSwitchClause: migrate */

import * as defaults from '@shared/defaults'
import { YACHIYO_SOUL } from '@shared/personas/yachiyo'
import { normalizeYachiyoModels } from '@shared/providers/definitions/yachiyo-models'
import { ModelProviderEnum, type Settings, SettingsSchema } from '@shared/types'
import type { DocumentParserConfig } from '@shared/types/settings'
import deepmerge from 'deepmerge'
import type { WritableDraft } from 'immer'
import { useCallback, useMemo } from 'react'
import { createStore, useStore } from 'zustand'
import { type PersistStorage, persist, type StorageValue, subscribeWithSelector } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import { getLogger } from '@/lib/utils'
import platform from '@/platform'
import storage, { StorageKey } from '@/storage'
import { mergeProviderSettings, type ProviderSettingsUpdate } from './providerSettings'

const log = getLogger('settings-store')
const SETTINGS_STORAGE_VERSION = 8

let _preloadedSettingsSnapshot: (Settings & { __version?: number }) | null | undefined

/**
 * Prime a one-shot raw settings snapshot already fetched during mobile startup
 * so Zustand hydration avoids a duplicate SQLite read of the exact same row.
 */
export function primeSettingsStoreHydrationSnapshot(snapshot: unknown): void {
  if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
    _preloadedSettingsSnapshot = snapshot as Settings & { __version?: number }
  }
}

const settingsPersistStorage: PersistStorage<Settings> = {
  getItem: async (key): Promise<StorageValue<Settings> | null> => {
    let res: (Settings & { __version?: number }) | null
    if (_preloadedSettingsSnapshot !== undefined && key === StorageKey.Settings) {
      res = _preloadedSettingsSnapshot
      _preloadedSettingsSnapshot = undefined
    } else {
      res = await storage.getItem<(Settings & { __version?: number }) | null>(key, null)
    }
    if (res) {
      const { __version = 0, ...state } = res
      return {
        state: state as Settings,
        version: __version,
      }
    }

    return null
  },
  setItem: async (name, value) => {
    await storage.setItem(name, { ...value.state, __version: value.version || 0 })
  },
  removeItem: async (name) => await storage.removeItem(name),
}

/** Default document parser: basic text support only, until the user configures a parser. */
export function getPlatformDefaultDocumentParser(): DocumentParserConfig {
  return { type: 'none' }
}

type Action = {
  setSettings: (nextStateOrUpdater: Partial<Settings> | ((state: WritableDraft<Settings>) => void)) => void
  getSettings: () => Settings
}

export const settingsStore = createStore<Settings & Action>()(
  subscribeWithSelector(
    persist(
      immer((set, get) => ({
        ...SettingsSchema.parse(defaults.settings()),
        setSettings: (val) => set(val),
        getSettings: () => {
          const store = get()
          return SettingsSchema.parse(store)
        },
      })),
      {
        name: 'settings',
        storage: settingsPersistStorage,
        version: SETTINGS_STORAGE_VERSION,
        partialize: (state) => {
          try {
            return SettingsSchema.parse(state)
          } catch {
            return state
          }
        },
        migrate: (persisted: any, version) => {
          // merge the newly added fields in defaults.settings() into the persisted values (deep merge).
          const settings: any = deepmerge(defaults.settings(), persisted, {
            arrayMerge: (_target, source) => source,
          })

          switch (version) {
            case 0:
              // fix typo
              settings.shortcuts.inputBoxSendMessage =
                settings.shortcuts.inpubBoxSendMessage || settings.shortcuts.inputBoxSendMessage
              settings.shortcuts.inputBoxSendMessageWithoutResponse =
                settings.shortcuts.inpubBoxSendMessageWithoutResponse ||
                settings.shortcuts.inputBoxSendMessageWithoutResponse
            case 1:
              if (settings.licenseKey && !settings.licenseActivationMethod) {
                settings.licenseActivationMethod = 'manual'
                settings.memorizedManualLicenseKey = settings.licenseKey
              }
            case 2:
              // Add skills defaults for existing users upgrading from before skills feature
              if (!settings.skills) {
                settings.skills = defaults.settings().skills
              } else if (settings.skills.translationEnabled === undefined) {
                settings.skills.translationEnabled = true
              }
            case 3:
            case 4:
              if (!settings.defaultPrompt || settings.defaultPrompt === 'You are a helpful assistant.') {
                settings.defaultPrompt = YACHIYO_SOUL
              }
            case 5:
              if (settings.extension?.webSearch?.provider === 'build-in') {
                settings.extension.webSearch.provider = 'bing'
              }
            case 6:
              if (settings.extension?.webSearch?.provider === 'build-in') {
                settings.extension.webSearch.provider = 'bing'
              }
              if (settings.extension?.documentParser?.type === 'chatbox-ai') {
                settings.extension.documentParser = getPlatformDefaultDocumentParser()
              }
            case 7: {
              const yachiyoSettings = settings.providers?.[ModelProviderEnum.Yachiyo]
              if (yachiyoSettings?.models) {
                yachiyoSettings.models = normalizeYachiyoModels(yachiyoSettings.models)
              }
            }
            default:
              break
          }

          // Apply platform-specific default for documentParser if not set
          if (!settings.extension?.documentParser) {
            settings.extension = {
              ...settings.extension,
              documentParser: getPlatformDefaultDocumentParser(),
            }
          }

          return SettingsSchema.parse(settings)
        },
        skipHydration: true,
      }
    )
  )
)

let _initSettingsStorePromise: Promise<Settings> | undefined
export const initSettingsStore = async () => {
  if (!_initSettingsStorePromise) {
    if (settingsStore.persist.hasHydrated()) {
      _initSettingsStorePromise = Promise.resolve(settingsStore.getState())
    } else {
      _initSettingsStorePromise = new Promise<Settings>((resolve) => {
        const unsub = settingsStore.persist.onFinishHydration((val) => {
          const providers = val?.providers
          const providersCount =
            providers && typeof providers === 'object' && !Array.isArray(providers) ? Object.keys(providers).length : 0
          if (providersCount === 0) {
            log.info(`[CONFIG_DEBUG] onFinishHydration: providersCount=0`)
          }
          unsub()
          resolve(val)
        })
        settingsStore.persist.rehydrate()
      })
    }
  }

  return await _initSettingsStorePromise
}

settingsStore.subscribe((state, prevState) => {
  // 如果快捷键配置发生变化，需要重新注册快捷键
  if (state.shortcuts !== prevState.shortcuts) {
    platform.ensureShortcutConfig(state.shortcuts)
  }
  // 如果代理配置发生变化，需要重新注册代理
  if (state.proxy !== prevState.proxy) {
    platform.ensureProxyConfig({ proxy: state.proxy })
  }
  // 如果开机自启动配置发生变化，需要重新设置开机自启动
  if (Boolean(state.autoLaunch) !== Boolean(prevState.autoLaunch)) {
    platform.ensureAutoLaunch(state.autoLaunch)
  }
})

export function useSettingsStore<U>(selector: Parameters<typeof useStore<typeof settingsStore, U>>[1]) {
  return useStore<typeof settingsStore, U>(settingsStore, selector)
}

export async function persistSettingsPatch(nextSettings: Partial<Settings>): Promise<void> {
  const currentSettings = SettingsSchema.parse(settingsStore.getState())
  const persistedSettings = SettingsSchema.parse({ ...currentSettings, ...nextSettings })

  // Credential-bearing onboarding must observe the real Keystore/SQLite write,
  // while the regular store can continue using its debounced persistence path.
  await storage.setItemNow(StorageKey.Settings, {
    ...persistedSettings,
    __version: SETTINGS_STORAGE_VERSION,
  })
  settingsStore.getState().setSettings(nextSettings)
}

export const useLanguage = () => useSettingsStore((state) => state.language)
export const useTheme = () => useSettingsStore((state) => state.theme)
export const useMcpSettings = () => useSettingsStore((state) => state.mcp)

export const useProviderSettings = (providerId: string) => {
  const providerSettings = useSettingsStore((state) => state.providers?.[providerId])

  const setProviderSettings = useCallback(
    (val: ProviderSettingsUpdate) => {
      settingsStore.setState((currentSettings) => {
        return mergeProviderSettings(currentSettings, providerId, val)
      })
    },
    [providerId]
  )

  return useMemo(
    () => ({
      providerSettings,
      setProviderSettings,
    }),
    [providerSettings, setProviderSettings]
  )
}
