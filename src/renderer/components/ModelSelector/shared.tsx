import { Badge, Combobox, Flex, Text, Tooltip } from '@mantine/core'
import { ModelProviderEnum, type ProviderModelInfo } from '@shared/types'
import { IconBulb, IconDeviceMobile, IconEye, IconStar, IconStarFilled, IconTool } from '@tabler/icons-react'
import clsx from 'clsx'
import { useTranslation } from 'react-i18next'
import { ModelIcon } from '../icons/ModelIcon'
import { ScalableIcon } from '../common/ScalableIcon'

// Common styles
export const SELECTED_BG_CLASS = '!bg-chatbox-background-brand-secondary'
export const TRANSITION_DURATION = 200

// Helper function to group favorite models by provider
export type FavoriteModel = { provider?: { id: string; name: string; isCustom?: boolean }; model?: ProviderModelInfo }
export const groupFavoriteModels = (favoritedModels: FavoriteModel[] | undefined) => {
  if (!favoritedModels) return {}

  return favoritedModels.reduce(
    (acc, fm) => {
      const providerId = fm.provider?.id || 'unknown'
      if (!acc[providerId]) {
        acc[providerId] = {
          provider: fm.provider,
          models: [],
        }
      }
      acc[providerId].models.push(fm)
      return acc
    },
    {} as Record<string, { provider: FavoriteModel['provider']; models: FavoriteModel[] }>,
  )
}

export const ModelItem = ({
  providerId,
  providerName,
  model,
  isFavorited,
  isSelected,
  onToggleFavorited,
  hideFavoriteIcon,
}: {
  providerId: string
  providerName?: string
  model: ProviderModelInfo
  isFavorited: boolean
  isSelected?: boolean
  onToggleFavorited(): void
  hideFavoriteIcon?: boolean
}) => {
  const { t } = useTranslation()
  return (
    <Combobox.Option
      value={`${providerId}/${model.modelId}`}
      className={clsx(
        'flex flex-row items-center group -mx-xs px-xs',
        !isSelected && 'hover:bg-chatbox-background-brand-secondary-hover',
        isSelected && SELECTED_BG_CLASS,
      )}
    >
      <ModelIcon modelId={model.modelId} providerId={providerId} size={16} className="mr-xs flex-shrink-0" />
      <Text
        span
        className="min-w-0 flex-shrink truncate"
        c={model.labels?.includes('recommended') ? 'chatbox-brand' : 'chatbox-primary'}
      >
        {model.nickname || model.modelId}
      </Text>
      {providerName && (
        <Text span size="xs" c="chatbox-tertiary" className="ml-xxs flex-shrink-0">
          ({providerName})
        </Text>
      )}
      {model.labels?.includes('pro') && (
        <Badge color="chatbox-brand" size="xs" variant="light" ml="xxs" className="flex-shrink-0 flex-grow-0">
          Pro
        </Badge>
      )}
      {model.labels?.includes('new') && (
        <Badge color="chatbox-success" size="xs" variant="light" ml="xxs" className="flex-shrink-0 flex-grow-0">
          New
        </Badge>
      )}

      {model.capabilities?.includes('reasoning') && (
        <Tooltip label={t('Reasoning')} events={{ hover: true, focus: true, touch: true }}>
          <Text span c="chatbox-warning" className="flex items-center ml-xxs shrink-0" style={{ opacity: 0.7 }}>
            <ScalableIcon icon={IconBulb} size={14} />
          </Text>
        </Tooltip>
      )}
      {model.capabilities?.includes('vision') && (
        <Tooltip label={t('Vision')} events={{ hover: true, focus: true, touch: true }}>
          <Text span c="chatbox-brand" className="flex items-center ml-xxs shrink-0" style={{ opacity: 0.7 }}>
            <ScalableIcon icon={IconEye} size={14} />
          </Text>
        </Tooltip>
      )}
      {model.capabilities?.includes('tool_use') && (
        <Tooltip label={t('Tool Use')} events={{ hover: true, focus: true, touch: true }}>
          <Text span c="chatbox-success" className="flex items-center ml-xxs shrink-0" style={{ opacity: 0.7 }}>
            <ScalableIcon icon={IconTool} size={14} />
          </Text>
        </Tooltip>
      )}
      {providerId === ModelProviderEnum.Local && !model.capabilities?.includes('tool_use') && (
        <Badge color="gray" size="xs" variant="light" ml="xxs" className="flex-shrink-0 flex-grow-0">
          {t('Chat only')}
        </Badge>
      )}

      {!hideFavoriteIcon && (
        <Flex
          component="span"
          className={clsx(
            'ml-auto -m-xs p-xs',
            isFavorited
              ? 'text-chatbox-tint-brand'
              : 'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto text-chatbox-border-secondary hover:text-chatbox-tint-brand',
          )}
          onClick={(e) => {
            e.stopPropagation()
            onToggleFavorited()
          }}
        >
          {isFavorited ? (
            <ScalableIcon icon={IconStarFilled} className="text-inherit" />
          ) : (
            <ScalableIcon icon={IconStar} className="text-inherit" />
          )}
        </Flex>
      )}
    </Combobox.Option>
  )
}

export const ModelItemInDrawer = ({
  providerId,
  providerName,
  model,
  isFavorited,
  isSelected,
  onToggleFavorited,
  onSelect,
  hideFavoriteIcon,
}: {
  providerId: string
  providerName?: string
  model: ProviderModelInfo
  isFavorited?: boolean
  isSelected?: boolean
  onToggleFavorited?(): void
  onSelect?(): void
  hideFavoriteIcon?: boolean
}) => {
  const { t } = useTranslation()
  const isRecommended = model.labels?.includes('recommended')
  const isLocal = providerId === ModelProviderEnum.Local
  const hasReasoning = Boolean(model.capabilities?.includes('reasoning'))
  const hasVision = Boolean(model.capabilities?.includes('vision'))
  const hasTools = Boolean(model.capabilities?.includes('tool_use'))
  const isChatOnlyLocal = isLocal && !hasTools
  const hasMetaRow =
    isLocal ||
    hasReasoning ||
    hasVision ||
    hasTools ||
    Boolean(model.labels?.includes('pro')) ||
    Boolean(model.labels?.includes('new')) ||
    Boolean(providerName)

  return (
    <Flex
      component="div"
      key={model.modelId}
      data-selected={isSelected ? 'true' : undefined}
      align="center"
      px="sm"
      py={0}
      c={isRecommended ? 'chatbox-brand' : 'chatbox-secondary'}
      className={clsx(
        'yachiyo-mobile-model-item outline-none rounded-md border-0 min-w-0',
        isSelected ? SELECTED_BG_CLASS : 'bg-transparent active:bg-chatbox-background-brand-secondary-hover',
      )}
    >
      <button
        type="button"
        className="flex min-h-[48px] min-w-0 flex-1 cursor-pointer items-center border-0 bg-transparent py-2 text-left text-inherit outline-none [-webkit-tap-highlight-color:transparent]"
        onClick={() => {
          onSelect?.()
        }}
      >
        <ModelIcon modelId={model.modelId} providerId={providerId} size={20} className="mr-2.5 flex-shrink-0" />

        <span className="yachiyo-mobile-model-body">
          <Text
            span
            size="sm"
            fw={isSelected ? 650 : 500}
            className="yachiyo-mobile-model-name !text-inherit"
          >
            {model.nickname || model.modelId}
          </Text>
          {hasMetaRow && (
            <span className="yachiyo-mobile-model-caps">
              {providerName && <span className="yachiyo-model-cap yachiyo-model-cap-provider">{providerName}</span>}
              {isLocal && (
                <span className="yachiyo-model-cap" data-cap="local">
                  <IconDeviceMobile size={11} aria-hidden="true" />
                  <span>{t('本机')}</span>
                </span>
              )}
              {hasVision && (
                <span className="yachiyo-model-cap" data-cap="vision">
                  <IconEye size={11} aria-hidden="true" />
                  <span>{t('视觉')}</span>
                </span>
              )}
              {hasReasoning && (
                <span className="yachiyo-model-cap" data-cap="reasoning">
                  <IconBulb size={11} aria-hidden="true" />
                  <span>{t('推理')}</span>
                </span>
              )}
              {hasTools && (
                <span className="yachiyo-model-cap" data-cap="tools">
                  <IconTool size={11} aria-hidden="true" />
                  <span>{t('工具')}</span>
                </span>
              )}
              {isChatOnlyLocal && (
                <span className="yachiyo-model-cap" data-cap="muted">
                  <span>{t('Chat only')}</span>
                </span>
              )}
              {model.labels?.includes('pro') && (
                <span className="yachiyo-model-cap" data-cap="brand">
                  <span>Pro</span>
                </span>
              )}
              {model.labels?.includes('new') && (
                <span className="yachiyo-model-cap" data-cap="teal">
                  <span>New</span>
                </span>
              )}
            </span>
          )}
        </span>
      </button>

      {!hideFavoriteIcon && (
        <button
          type="button"
          aria-label={String(isFavorited ? t('Remove from favorites') : t('Favorite'))}
          aria-pressed={Boolean(isFavorited)}
          className={clsx(
            'ml-1 -mr-2 flex min-w-[44px] min-h-[44px] flex-shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 outline-none [-webkit-tap-highlight-color:transparent]',
            isFavorited ? 'text-chatbox-tint-brand' : 'text-chatbox-border-secondary',
          )}
          onClick={(e) => {
            e.stopPropagation()
            onToggleFavorited?.()
          }}
        >
          {isFavorited ? (
            <ScalableIcon icon={IconStarFilled} className="text-inherit" />
          ) : (
            <ScalableIcon icon={IconStar} className="text-inherit" />
          )}
        </button>
      )}
    </Flex>
  )
}
