import { ActionIcon, Button, Collapse, Flex, Stack, Tabs, Text, TextInput } from '@mantine/core'
import type { ProviderModelInfo } from '@shared/types'
import { IconClock, IconCloud, IconDeviceMobile, IconKey, IconSearch, IconStar, IconX } from '@tabler/icons-react'
import clsx from 'clsx'
import { useAtom } from 'jotai'
import { forwardRef, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Drawer } from 'vaul'
import { useProviders } from '@/hooks/useProviders'
import { collapsedProvidersAtom } from '@/stores/atoms/uiAtoms'
import { lastUsedModelStore } from '@/stores/lastUsedModelStore'
import { useAndroidPagerGestureLock } from '@/components/yachiyo/android-pager-gesture-lock'
import { ModelIcon } from '../icons/ModelIcon'
import { ScalableIcon } from '../common/ScalableIcon'
import {
  groupProvidersByTier,
  loadRecentModels,
  type ProviderTierKey,
  recordRecentModel,
  resolveRecentModelItems,
} from './model-selector-utils'
import { ProviderHeader } from './ProviderHeader'
import { groupFavoriteModels, ModelItemInDrawer, SELECTED_BG_CLASS } from './shared'
import './mobile-model-selector.css'

type FilteredProvider = {
  id: string
  name: string
  isCustom?: boolean
  models?: ProviderModelInfo[]
}

interface MobileModelSelectorProps {
  children: React.ReactNode
  showAuto?: boolean
  autoText?: string
  selectedProviderId?: string
  selectedModelId?: string
  activeTab: string | null
  search: string
  filteredProviders: FilteredProvider[]
  onTabChange: (tab: string | null) => void
  onSearchChange: (search: string) => void
  onOptionSubmit: (val: string) => void
  modelFilter?: (model: ProviderModelInfo, providerId?: string) => boolean
}

export const MobileModelSelector = forwardRef<HTMLDivElement, MobileModelSelectorProps>(
  (
    {
      children,
      showAuto,
      autoText,
      selectedProviderId,
      selectedModelId,
      activeTab,
      search,
      filteredProviders,
      onTabChange,
      onSearchChange,
      onOptionSubmit,
      modelFilter,
    },
    _ref,
  ) => {
    const { t } = useTranslation()
    const {
      providers: allProviders,
      favoritedModels: allFavoritedModels,
      favoriteModel,
      unfavoriteModel,
      isFavoritedModel,
    } = useProviders()
    const [collapsedProviders, setCollapsedProviders] = useAtom(collapsedProvidersAtom)
    const [recentEntries, setRecentEntries] = useState(() => loadRecentModels())

    const favoritedModels = useMemo(() => {
      if (!allFavoritedModels || !modelFilter) return allFavoritedModels
      return allFavoritedModels.filter((fm) => fm.model && fm.provider && modelFilter(fm.model, fm.provider.id))
    }, [allFavoritedModels, modelFilter])
    const [open, setOpen] = useState(false)
    useAndroidPagerGestureLock(open)

    const recentModels = useMemo(() => {
      const lastUsed = lastUsedModelStore.getState()
      const fallbacks: Array<{ providerId: string; modelId: string }> = []
      if (selectedProviderId && selectedModelId) {
        fallbacks.push({ providerId: selectedProviderId, modelId: selectedModelId })
      }
      for (const entry of [lastUsed.chat, lastUsed.task, lastUsed.picture]) {
        if (entry?.provider && entry?.modelId) {
          fallbacks.push({ providerId: entry.provider, modelId: entry.modelId })
        }
      }
      return resolveRecentModelItems(recentEntries, allProviders, fallbacks, modelFilter)
    }, [recentEntries, allProviders, selectedProviderId, selectedModelId, modelFilter])

    const providerTiers = useMemo(
      () => groupProvidersByTier(filteredProviders, selectedProviderId),
      [filteredProviders, selectedProviderId],
    )
    const firstProviderId = providerTiers[0]?.providers[0]?.id

    const toggleProviderCollapse = (providerId: string) => {
      setCollapsedProviders((prev) => ({
        ...prev,
        [providerId]: !prev[providerId],
      }))
    }

    const handleOptionSubmit = (val: string) => {
      if (val) {
        const slashIdx = val.indexOf('/')
        if (slashIdx > 0) {
          const providerId = val.slice(0, slashIdx)
          const modelId = val.slice(slashIdx + 1)
          setRecentEntries(recordRecentModel(providerId, modelId))
        }
      }
      onOptionSubmit(val)
      onSearchChange('')
      onTabChange('all')
      setOpen(false)
    }

    const handleOpenChange = (nextOpen: boolean) => {
      setOpen(nextOpen)
      if (!nextOpen) {
        onSearchChange('')
        onTabChange('all')
        return
      }
      setRecentEntries(loadRecentModels())
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    }

    const renderTierIcon = (tier: ProviderTierKey) => {
      if (tier === 'local') return <IconDeviceMobile size={13} aria-hidden="true" />
      if (tier === 'oauth') return <IconKey size={13} aria-hidden="true" />
      return <IconCloud size={13} aria-hidden="true" />
    }

    // Render favorite tab content
    const renderFavoriteTab = () => {
      if (!favoritedModels || favoritedModels.length === 0) {
        return (
          <div className="yachiyo-mobile-model-empty">
            <span className="yachiyo-mobile-model-empty-icon" aria-hidden="true">
              <IconStar size={22} />
            </span>
            <Text size="sm" fw={600} c="chatbox-primary">
              {t('No favorite models')}
            </Text>
          </div>
        )
      }

      return (
        <Stack gap="md">
          {Object.entries(groupFavoriteModels(favoritedModels)).map(([providerId, group]) => (
            <Stack key={providerId} gap={4}>
              <ProviderHeader
                provider={group.provider || { id: providerId, name: providerId }}
                modelCount={group.models.length}
                showChevron={false}
                variant="mobile"
                className="yachiyo-mobile-model-provider"
              />
              {group.models.map((fm) => {
                if (!fm.provider || !fm.model) return null
                return (
                  <ModelItemInDrawer
                    key={`${fm.provider.id}/${fm.model.modelId}`}
                    providerId={fm.provider.id}
                    model={fm.model}
                    isFavorited={true}
                    isSelected={selectedProviderId === fm.provider.id && selectedModelId === fm.model.modelId}
                    onSelect={() => {
                      if (fm.provider && fm.model) {
                        handleOptionSubmit(`${fm.provider.id}/${fm.model.modelId}`)
                      }
                    }}
                    onToggleFavorited={() => {
                      if (fm.provider && fm.model) {
                        unfavoriteModel(fm.provider.id, fm.model.modelId)
                      }
                    }}
                  />
                )
              })}
            </Stack>
          ))}
        </Stack>
      )
    }

    return (
      <Drawer.Root open={open} onOpenChange={handleOpenChange} noBodyStyles>
        <Drawer.Trigger asChild>{children}</Drawer.Trigger>
        <Drawer.Portal>
          <Drawer.Overlay className="yachiyo-mobile-model-overlay fixed inset-0" />
          <Drawer.Content
            className="yachiyo-mobile-model-sheet fixed bottom-0 left-0 right-0 flex flex-col outline-none"
            data-searching={search.trim() ? 'true' : 'false'}
            data-yachiyo-tab-swipe="block"
          >
            <Stack gap={0} className="yachiyo-mobile-model-surface">
              <div data-vaul-handle aria-hidden />
              <Flex className="yachiyo-mobile-model-heading" align="center" justify="space-between" gap="sm">
                <Drawer.Title className="yachiyo-mobile-model-title">{t('Select Model')}</Drawer.Title>
                <Drawer.Close asChild>
                  <ActionIcon variant="subtle" color="gray" size={44} aria-label={t('Close')}>
                    <IconX size={20} />
                  </ActionIcon>
                </Drawer.Close>
              </Flex>
              <Tabs className="yachiyo-mobile-model-tabs" value={activeTab} onChange={onTabChange}>
                <Tabs.List grow>
                  <Tabs.Tab value="all">{t('All')}</Tabs.Tab>
                  <Tabs.Tab value="favorite">{t('Favorite')}</Tabs.Tab>
                </Tabs.List>
              </Tabs>

              <TextInput
                value={search}
                onFocus={() => onTabChange('all')}
                onChange={(event) => onSearchChange(event.currentTarget.value)}
                placeholder={t('Search models') as string}
                leftSection={<ScalableIcon icon={IconSearch} />}
                rightSectionWidth={44}
                rightSection={
                  search ? (
                    <ActionIcon
                      variant="subtle"
                      color="gray"
                      size={44}
                      aria-label={String(t('Clear'))}
                      onClick={() => onSearchChange('')}
                    >
                      <IconX size={16} />
                    </ActionIcon>
                  ) : null
                }
                className="yachiyo-mobile-model-search"
              />

              <Stack gap={0} className="flex-1 min-h-0 relative overflow-hidden">
                {activeTab === 'favorite' ? (
                  <Stack gap="md" className="yachiyo-mobile-model-list h-full overflow-y-auto scrollbar-none">
                    {renderFavoriteTab()}
                    <div className="h-[--mobile-safe-area-inset-bottom] min-h-4" />
                  </Stack>
                ) : (
                  <Stack gap="md" className="yachiyo-mobile-model-list h-full overflow-y-auto scrollbar-none">
                    {!search.trim() && recentModels.length > 0 && (
                      <section className="yachiyo-model-recent-section" aria-label={String(t('最近使用'))}>
                        <div className="yachiyo-model-section-eyebrow">
                          <IconClock size={12} aria-hidden="true" />
                          <span>{t('最近使用')}</span>
                        </div>
                        <div className="yachiyo-model-recent-strip" data-yachiyo-tab-swipe="block">
                          {recentModels.map(({ provider, model }) => {
                            const isSelected = selectedProviderId === provider.id && selectedModelId === model.modelId
                            return (
                              <button
                                key={`${provider.id}/${model.modelId}`}
                                type="button"
                                className="yachiyo-model-recent-chip"
                                data-selected={isSelected ? 'true' : undefined}
                                onClick={() => handleOptionSubmit(`${provider.id}/${model.modelId}`)}
                              >
                                <ModelIcon modelId={model.modelId} providerId={provider.id} size={16} className="shrink-0" />
                                <span className="yachiyo-model-recent-chip-label">{model.nickname || model.modelId}</span>
                              </button>
                            )
                          })}
                        </div>
                      </section>
                    )}

                    {showAuto && (
                      <Flex
                        component="button"
                        data-selected={!selectedProviderId && !selectedModelId ? 'true' : undefined}
                        align="center"
                        gap="xs"
                        px="sm"
                        py="xs"
                        className={clsx(
                          'yachiyo-mobile-model-item rounded-md outline-none',
                          !selectedProviderId && !selectedModelId
                            ? SELECTED_BG_CLASS
                            : 'bg-transparent active:bg-chatbox-background-brand-secondary-hover',
                        )}
                        onClick={() => {
                          handleOptionSubmit('')
                        }}
                      >
                        <Text
                          span
                          size="md"
                          c="chatbox-secondary"
                          lineClamp={1}
                          className="flex-grow-0 flex-shrink text-left"
                        >
                          {autoText || t('Auto')}
                        </Text>
                      </Flex>
                    )}
                    {providerTiers.length === 0 && !showAuto && (
                      <div className="yachiyo-mobile-model-empty">
                        <span className="yachiyo-mobile-model-empty-icon" aria-hidden="true">
                          <IconSearch size={22} />
                        </span>
                        <Text c="chatbox-secondary" size="sm" fw={600} ta="center">
                          {search.trim() ? t('No results found') : t('No eligible models available')}
                        </Text>
                        {search.trim() && (
                          <Button size="xs" radius="xl" variant="light" onClick={() => onSearchChange('')}>
                            {t('Clear')}
                          </Button>
                        )}
                      </div>
                    )}
                    {providerTiers.map((tier) => (
                      <Stack key={tier.key} gap="xs" className="yachiyo-model-tier-group">
                        {providerTiers.length > 1 && (
                          <div className="yachiyo-model-tier-header">
                            {renderTierIcon(tier.key)}
                            <span>{t(tier.labelKey)}</span>
                          </div>
                        )}
                        {tier.providers.map((provider) => {
                          const defaultExpanded = selectedProviderId
                            ? provider.id === selectedProviderId
                            : provider.id === firstProviderId
                          const isCollapsed = search.trim()
                            ? false
                            : (collapsedProviders[provider.id] ?? !defaultExpanded)
                          return (
                            <Stack key={provider.id} gap="xs">
                              <ProviderHeader
                                isCollapsed={isCollapsed}
                                provider={provider}
                                modelCount={provider.models?.length || 0}
                                onClick={() => toggleProviderCollapse(provider.id)}
                                variant="mobile"
                                className="yachiyo-mobile-model-provider"
                              />

                              <Collapse in={!isCollapsed}>
                                <Stack gap={4}>
                                  {provider.models?.map((model: ProviderModelInfo) => {
                                    const isFavorited = isFavoritedModel(provider.id, model.modelId)
                                    return (
                                      <ModelItemInDrawer
                                        key={model.modelId}
                                        providerId={provider.id}
                                        model={model}
                                        isFavorited={isFavorited}
                                        isSelected={selectedProviderId === provider.id && selectedModelId === model.modelId}
                                        onSelect={() => {
                                          handleOptionSubmit(`${provider.id}/${model.modelId}`)
                                        }}
                                        onToggleFavorited={() => {
                                          if (isFavorited) {
                                            unfavoriteModel(provider.id, model.modelId)
                                          } else {
                                            favoriteModel(provider.id, model.modelId)
                                          }
                                        }}
                                      />
                                    )
                                  })}
                                </Stack>
                              </Collapse>
                            </Stack>
                          )
                        })}
                      </Stack>
                    ))}

                    <div className="h-[--mobile-safe-area-inset-bottom] min-h-4" />
                  </Stack>
                )}
              </Stack>
            </Stack>
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
    )
  },
)
