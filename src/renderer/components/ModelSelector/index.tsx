import type { ComboboxProps } from '@mantine/core'
import type { ModelProvider, ProviderModelInfo } from '@shared/types'
import { forwardRef, lazy, type PropsWithChildren, Suspense, useMemo, useState } from 'react'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import { useProviders } from '@/hooks/useProviders'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { MobileModelSelector } from './MobileModelSelector'
import { fuzzyScoreModel, recordRecentModel } from './model-selector-utils'

const LazyDesktopModelSelector = lazy(() =>
  import('./DesktopModelSelector').then((module) => ({ default: module.DesktopModelSelector }))
)

export type { FavoriteModel } from './shared'
// Re-export shared components and utilities
export { groupFavoriteModels, ModelItem, ModelItemInDrawer, SELECTED_BG_CLASS, TRANSITION_DURATION } from './shared'

export type ModelSelectorProps = PropsWithChildren<
  {
    showAuto?: boolean
    autoText?: string
    onSelect?: (provider: ModelProvider | string, model: string) => void
    onDropdownOpen?: () => void
    modelFilter?: (model: ProviderModelInfo, providerId?: string) => boolean
    selectedProviderId?: string
    selectedModelId?: string
    searchPosition?: 'top' | 'bottom'
  } & ComboboxProps
>

export const ModelSelector = forwardRef<HTMLDivElement, ModelSelectorProps>(
  (
    {
      showAuto,
      autoText,
      onSelect,
      onDropdownOpen,
      children,
      modelFilter,
      selectedProviderId,
      selectedModelId,
      searchPosition = 'bottom',
      ...comboboxProps
    },
    ref
  ) => {
    const { providers } = useProviders()
    const [activeTab, setActiveTab] = useState<string | null>('all')
    const [search, setSearch] = useState('')

    const filteredProviders = useMemo(() => {
      const trimmedSearch = search.trim()
      const filtered = providers.map((provider) => {
        const scoredModels = (provider.models || [])
          .filter((model) => (!model.type || model.type === 'chat') && (!modelFilter || modelFilter(model, provider.id)))
          .map((model) => ({
            model,
            score: fuzzyScoreModel(trimmedSearch, provider, model),
          }))
          .filter((entry) => entry.score > 0)

        if (trimmedSearch) {
          scoredModels.sort((left, right) => right.score - left.score)
        }

        return {
          ...provider,
          models: scoredModels.map((entry) => entry.model),
        }
      })

      return filtered
    }, [providers, search, modelFilter])

    const handleOptionSubmit = (val: string) => {
      if (!val) {
        onSelect?.('', '')
      } else {
        const selectedProvider = providers.find((p) =>
          (p.models || p.defaultSettings?.models)?.find((m) => val === `${p.id}/${m.modelId}`)
        )
        const selectedModel = (selectedProvider?.models || selectedProvider?.defaultSettings?.models)?.find(
          (m) => val === `${selectedProvider.id}/${m.modelId}`
        )

        if (selectedProvider && selectedModel) {
          recordRecentModel(selectedProvider.id, selectedModel.modelId)
          onSelect?.(selectedProvider.id, selectedModel.modelId)
        }
      }
    }

    const isSmallScreen = useIsSmallScreen()
    const inAndroidAppShell = useInAndroidAppShell()
    const useMobileSheet = isSmallScreen || inAndroidAppShell

    return useMobileSheet ? (
      <MobileModelSelector
        ref={ref}
        showAuto={showAuto}
        autoText={autoText}
        selectedProviderId={selectedProviderId}
        selectedModelId={selectedModelId}
        activeTab={activeTab}
        search={search}
        filteredProviders={filteredProviders}
        onTabChange={setActiveTab}
        onSearchChange={setSearch}
        onOptionSubmit={handleOptionSubmit}
        modelFilter={modelFilter}
      >
        {children}
      </MobileModelSelector>
    ) : (
      <Suspense fallback={<>{children}</>}>
        <LazyDesktopModelSelector
          ref={ref}
          showAuto={showAuto}
          autoText={autoText}
          selectedProviderId={selectedProviderId}
          selectedModelId={selectedModelId}
          activeTab={activeTab}
          search={search}
          filteredProviders={filteredProviders}
          onTabChange={setActiveTab}
          onSearchChange={setSearch}
          onOptionSubmit={handleOptionSubmit}
          onDropdownOpen={onDropdownOpen}
          modelFilter={modelFilter}
          comboboxProps={comboboxProps}
          searchPosition={searchPosition}
        >
          {children}
        </LazyDesktopModelSelector>
      </Suspense>
    )
  }
)

export default ModelSelector
