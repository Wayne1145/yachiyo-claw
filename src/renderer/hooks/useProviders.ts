import { SystemProviders } from '@shared/defaults'
import { isUsingOAuth, mergeSharedOAuthProviderSettings } from '@shared/oauth'
import { ModelProviderEnum, type ProviderInfo } from '@shared/types'
import { useCallback, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { enrichModelsFromRegistry, useModelRegistryVersion } from '@/packages/model-registry'
import platform from '@/platform'
import { useSettingsStore } from '@/stores/settingsStore'

export const useProviders = () => {
  const registryVersion = useModelRegistryVersion()

  const { providerSettingsMap, customProviders, favoritedModelRefs, setSettings } = useSettingsStore(
    useShallow((state) => ({
      providerSettingsMap: state.providers,
      customProviders: state.customProviders,
      favoritedModelRefs: state.favoritedModels,
      setSettings: state.setSettings,
    })),
  )

  const allProviderBaseInfos = useMemo(
    // The retired ChatboxAI cloud provider is filtered out on every platform.
    () =>
      [...SystemProviders(), ...(customProviders || [])].filter(
        (provider) => provider.id !== ModelProviderEnum.ChatboxAI,
      ),
    [customProviders],
  )
  const providers = useMemo(() => {
    void registryVersion
    return allProviderBaseInfos
      .map((p) => {
        const providerSettings = mergeSharedOAuthProviderSettings(p.id, providerSettingsMap)
        if (
          (!p.isCustom &&
            (providerSettings?.apiKey ||
              isUsingOAuth(providerSettings || {}, platform.type) ||
              (p.id === ModelProviderEnum.Bedrock && providerSettings?.accessKey && providerSettings?.secretKey))) ||
          ((p.isCustom || p.id === ModelProviderEnum.Ollama || p.id === ModelProviderEnum.LMStudio) &&
            providerSettings?.models?.length) ||
          (p.id === ModelProviderEnum.Local && providerSettings?.models?.length) ||
          (p.id === ModelProviderEnum.ChatGPTAccount && platform.type === 'mobile' && providerSettings?.models?.length)
        ) {
          const baseModels = providerSettings?.models || p.defaultSettings?.models || []
          return {
            ...p,
            ...providerSettings,
            // 如果没有自定义 models 列表，使用 defaultSettings，否则被自定义的列表（可能有添加或删除部分 model）覆盖, 不能包含用户排除过的 models
            models: enrichModelsFromRegistry(baseModels, p.id),
          } as ProviderInfo
        } else {
          return null
        }
      })
      .filter((p): p is ProviderInfo => !!p)
  }, [providerSettingsMap, allProviderBaseInfos, registryVersion])

  const favoritedModels = useMemo(() => {
    if (!favoritedModelRefs) {
      return undefined
    }
    const providerById = new Map(providers.map((p) => [p.id, p]))
    return favoritedModelRefs
      .map((m) => {
        const provider = providerById.get(m.provider)
        const model = (provider?.models || provider?.defaultSettings?.models)?.find((mm) => mm.modelId === m.model)

        if (provider && model) {
          return {
            provider,
            model,
          }
        }
        return undefined
      })
      .filter((fm): fm is NonNullable<typeof fm> => !!fm)
  }, [favoritedModelRefs, providers])

  const favoritedModelKeySet = useMemo(() => {
    const keys = new Set<string>()
    if (favoritedModels) {
      for (const fm of favoritedModels) {
        keys.add(`${fm.provider.id}\0${fm.model.modelId}`)
      }
    }
    return keys
  }, [favoritedModels])

  const favoriteModel = useCallback(
    (provider: string, model: string) => {
      setSettings((draft) => {
        const current = draft.favoritedModels ?? []
        if (!current.some((m) => m.provider === provider && m.model === model)) {
          draft.favoritedModels = [...current, { provider, model }]
        }
      })
    },
    [setSettings],
  )

  const unfavoriteModel = useCallback(
    (provider: string, model: string) => {
      setSettings((draft) => {
        draft.favoritedModels = (draft.favoritedModels ?? []).filter(
          (m) => m.provider !== provider || m.model !== model,
        )
      })
    },
    [setSettings],
  )

  const isFavoritedModel = useCallback(
    (provider: string, model: string) => favoritedModelKeySet.has(`${provider}\0${model}`),
    [favoritedModelKeySet],
  )

  return useMemo(
    () => ({
      providers,
      favoritedModels,
      favoriteModel,
      unfavoriteModel,
      isFavoritedModel,
    }),
    [providers, favoritedModels, favoriteModel, unfavoriteModel, isFavoritedModel],
  )
}
