import { ActionIcon, Badge, Flex, Stack, Text, Tooltip } from '@mantine/core'
import type { ProviderModelInfo } from '@shared/types'
import { formatNumber } from '@shared/utils'
import {
  IconBulb,
  IconCheck,
  IconCircleMinus,
  IconCirclePlus,
  IconDatabase,
  IconEye,
  IconLogout,
  IconSearch,
  IconSettings,
  IconStar,
  IconTool,
  IconTrash,
  IconX,
} from '@tabler/icons-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ScalableIcon } from '@/components/common/ScalableIcon'

export interface ProviderModelListProps {
  models: ProviderModelInfo[]
  showActions?: boolean
  showSearch?: boolean
  defaultChatModelId?: string
  onSetDefaultModel?: (model: ProviderModelInfo) => void
  onEditModel?: (model: ProviderModelInfo) => void
  onDeleteModel?: (modelId: string) => void
  onAddModel?: (model: ProviderModelInfo) => void
  onRemoveModel?: (modelId: string) => void
  displayedModelIds?: string[]
  className?: string
}

function capitalizeWord(value: string): string {
  if (!value) return value
  return value.charAt(0).toUpperCase() + value.slice(1)
}

function formatTokenCount(count?: number): string | null {
  if (!count) return null
  return formatNumber(count)
}

export function ProviderModelList({
  models,
  showActions = true,
  showSearch = true,
  defaultChatModelId,
  onSetDefaultModel,
  onEditModel,
  onDeleteModel,
  onAddModel,
  onRemoveModel,
  displayedModelIds,
  className,
}: ProviderModelListProps) {
  const { t } = useTranslation()
  const [searchQuery, setSearchQuery] = useState('')
  const trimmedQuery = searchQuery.trim()

  const filteredModels = useMemo(() => {
    if (!trimmedQuery) return models
    const query = trimmedQuery.toLocaleLowerCase()
    return models.filter((model) => {
      const searchable = [
        model.nickname || '',
        model.modelId,
        model.type || '',
        ...(model.capabilities || []),
      ]
        .join(' ')
        .toLocaleLowerCase()
      return searchable.includes(query)
    })
  }, [models, trimmedQuery])

  const displayedIdSet = useMemo(() => (displayedModelIds ? new Set(displayedModelIds) : null), [displayedModelIds])

  return (
    <Stack gap="sm" className={className}>
      {showSearch && models.length > 0 && (
        <div className="settings-search settings-model-search">
          <IconSearch size={17} aria-hidden="true" />
          <input
            type="search"
            value={searchQuery}
            placeholder={String(t('Search models...'))}
            aria-label={String(t('Search models...'))}
            onChange={(event) => setSearchQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && searchQuery) {
                event.preventDefault()
                setSearchQuery('')
              }
            }}
          />
          {trimmedQuery && (
            <span className="settings-search-count" aria-hidden="true">
              {filteredModels.length}/{models.length}
            </span>
          )}
          {searchQuery && (
            <button type="button" aria-label={String(t('清除搜索'))} onClick={() => setSearchQuery('')}>
              <IconX size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      <div className="settings-model-list-box" style={{ maxHeight: 'none', overflowY: 'visible' }}>
        {filteredModels.length > 0 ? (
          filteredModels.map((model) => {
            const isDefaultChat = Boolean(defaultChatModelId && model.modelId === defaultChatModelId)
            const isChatCapable = !model.type || model.type === 'chat'
            const hasMetadata = Boolean(
              (model.type && model.type !== 'chat') ||
                model.capabilities?.length ||
                model.contextWindow ||
                model.maxOutput
            )
            const displayName = model.nickname || model.modelId
            const showRawModelId = Boolean(model.nickname && model.nickname !== model.modelId)
            const isDisplayed = displayedIdSet ? displayedIdSet.has(model.modelId) : false

            return (
              <div
                key={model.modelId}
                className="settings-model-row"
                data-default={isDefaultChat || undefined}
              >
                <div className="settings-model-row-main">
                  <div className="settings-model-row-heading">
                    <Text
                      component="span"
                      size="sm"
                      fw={isDefaultChat ? 640 : 560}
                      className="settings-model-row-name"
                      title={displayName}
                      c={model.labels?.includes('recommended') || isDefaultChat ? 'chatbox-brand' : undefined}
                    >
                      {displayName}
                    </Text>
                    {model.labels?.includes('pro') && (
                      <Badge color="chatbox-brand" size="xs" variant="light" radius="sm">
                        Pro
                      </Badge>
                    )}
                    {model.labels?.includes('new') && (
                      <Badge color="chatbox-success" size="xs" variant="light" radius="sm">
                        New
                      </Badge>
                    )}
                  </div>

                  {showRawModelId && (
                    <code className="settings-model-row-id" title={model.modelId}>
                      {model.modelId}
                    </code>
                  )}

                  {hasMetadata && (
                    <div className="settings-model-caps">
                      {model.type && model.type !== 'chat' && (
                        <span className="settings-cap-badge" data-cap="type">
                          {t(capitalizeWord(model.type))}
                        </span>
                      )}

                      {model.capabilities?.includes('vision') && (
                        <span className="settings-cap-badge" data-cap="vision">
                          <ScalableIcon icon={IconEye} size={12} />
                          <span>{t('Vision')}</span>
                        </span>
                      )}

                      {model.capabilities?.includes('reasoning') && (
                        <span className="settings-cap-badge" data-cap="reasoning">
                          <ScalableIcon icon={IconBulb} size={12} />
                          <span>{t('Reasoning')}</span>
                        </span>
                      )}

                      {model.capabilities?.includes('tool_use') && (
                        <span className="settings-cap-badge" data-cap="tools">
                          <ScalableIcon icon={IconTool} size={12} />
                          <span>{t('Tool Use')}</span>
                        </span>
                      )}

                      {model.contextWindow && (
                        <Tooltip
                          label={`${t('Context Window')}: ${formatTokenCount(model.contextWindow)} ${t('tokens')}`}
                          events={{ hover: true, focus: true, touch: true }}
                        >
                          <span className="settings-cap-badge settings-cap-metric">
                            <ScalableIcon icon={IconDatabase} size={11} />
                            <span>{formatTokenCount(model.contextWindow)}</span>
                          </span>
                        </Tooltip>
                      )}

                      {model.maxOutput && (
                        <Tooltip
                          label={`${t('Max Output')}: ${formatTokenCount(model.maxOutput)} ${t('tokens')}`}
                          events={{ hover: true, focus: true, touch: true }}
                        >
                          <span className="settings-cap-badge settings-cap-metric">
                            <ScalableIcon icon={IconLogout} size={11} />
                            <span>{formatTokenCount(model.maxOutput)}</span>
                          </span>
                        </Tooltip>
                      )}
                    </div>
                  )}
                </div>

                {showActions && (
                  <div className="settings-model-row-actions">
                    {onSetDefaultModel && isChatCapable &&
                      (isDefaultChat ? (
                        <span className="settings-model-default-pill" data-active="true">
                          <IconCheck size={12} aria-hidden="true" />
                          <span>{t('当前默认')}</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="settings-model-default-btn"
                          onClick={() => onSetDefaultModel(model)}
                        >
                          <IconStar size={12} aria-hidden="true" />
                          <span>{t('设为聊天模型')}</span>
                        </button>
                      ))}

                    {onEditModel && (
                      <ActionIcon
                        size="md"
                        variant="subtle"
                        color="gray"
                        aria-label={String(t('Edit'))}
                        onClick={() => onEditModel(model)}
                      >
                        <ScalableIcon icon={IconSettings} size={17} />
                      </ActionIcon>
                    )}

                    {onDeleteModel && (
                      <ActionIcon
                        size="md"
                        variant="subtle"
                        color="red"
                        aria-label={String(t('Delete'))}
                        onClick={() => onDeleteModel(model.modelId)}
                      >
                        <ScalableIcon icon={IconTrash} size={17} />
                      </ActionIcon>
                    )}

                    {onAddModel &&
                      onRemoveModel &&
                      displayedIdSet &&
                      (isDisplayed ? (
                        <ActionIcon
                          size="md"
                          variant="subtle"
                          color="red"
                          aria-label={String(t('Remove'))}
                          onClick={() => onRemoveModel(model.modelId)}
                        >
                          <ScalableIcon icon={IconCircleMinus} size={19} />
                        </ActionIcon>
                      ) : (
                        <ActionIcon
                          size="md"
                          variant="subtle"
                          color="teal"
                          aria-label={String(t('Add'))}
                          onClick={() => onAddModel(model)}
                        >
                          <ScalableIcon icon={IconCirclePlus} size={19} />
                        </ActionIcon>
                      ))}
                  </div>
                )}
              </div>
            )
          })
        ) : (
          <Flex direction="column" align="center" justify="center" gap="xs" py="lg" px="sm">
            <Text component="span" size="sm" c="chatbox-tertiary" ta="center">
              {trimmedQuery ? t('No models found matching your search') : t('No models available')}
            </Text>
            {trimmedQuery && (
              <button type="button" className="settings-empty-clear" onClick={() => setSearchQuery('')}>
                {t('Reset')}
              </button>
            )}
          </Flex>
        )}
      </div>
    </Stack>
  )
}
