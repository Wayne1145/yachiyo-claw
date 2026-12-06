import { Flex, Text } from '@mantine/core'
import { IconChevronDown, IconServer, IconStarFilled } from '@tabler/icons-react'
import clsx from 'clsx'
import { useTranslation } from 'react-i18next'
import Divider from '../common/Divider'
import ProviderIcon from '../icons/ProviderIcon'
import { ScalableIcon } from '../common/ScalableIcon'

interface ProviderHeaderProps {
  provider: {
    id: string
    name: string
    isCustom?: boolean
  }
  modelCount?: number
  isCollapsed?: boolean
  showChevron?: boolean
  showModelCount?: boolean
  onClick?: () => void
  variant?: 'default' | 'favorite' | 'mobile' | 'mobile-favorite'
  className?: string
  style?: React.CSSProperties
}

export const ProviderHeader = ({
  provider,
  modelCount,
  isCollapsed = false,
  showChevron = true,
  showModelCount = true,
  onClick,
  variant = 'default',
  className = '',
  style,
}: ProviderHeaderProps) => {
  const { t } = useTranslation()
  const isClickable = !!onClick
  const isFavorite = variant === 'favorite' || variant === 'mobile-favorite'
  const isMobile = variant === 'mobile' || variant === 'mobile-favorite'

  // 根据是否是移动端决定样式
  const iconSize = isMobile ? 16 : 12
  const padding = isMobile ? 'py-xs pb-0 px-xxs' : 'px-sm py-xs'
  const textColor = isMobile ? 'chatbox-tertiary' : 'chatbox-secondary'
  const textWeight = isMobile ? 600 : 500
  const iconClass = isMobile
    ? 'text-inherit'
    : isFavorite
      ? 'text-chatbox-tint-tertiary'
      : provider.isCustom
        ? 'text-chatbox-tint-gray'
        : ''

  // Desktop 版本的容器样式
  const desktopContainerClass = `${isClickable ? 'cursor-pointer select-none hover:bg-chatbox-background-primary-hover' : ''} ${padding} sticky top-0 z-10 bg-chatbox-background-primary border-0 border-b border-solid border-chatbox-border-primary ${className}`

  // Mobile 版本的容器样式
  const mobileContainerClass = `${padding} ${isMobile ? 'text-chatbox-tint-tertiary' : ''} sticky top-0 z-10 bg-chatbox-background-primary ${className}`

  const containerClass = isMobile ? mobileContainerClass : desktopContainerClass

  const handleClick = onClick
    ? (e: React.MouseEvent | React.KeyboardEvent) => {
        e.preventDefault()
        e.stopPropagation()
        onClick()
      }
    : undefined

  const handleKeyDown = isClickable
    ? (e: React.KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          e.stopPropagation()
          onClick()
        }
      }
    : undefined

  return (
    <div
      className={containerClass}
      style={{
        userSelect: isClickable && !isMobile ? 'none' : undefined,
        ...style,
      }}
      onClick={!isMobile ? handleClick : undefined}
      onKeyDown={!isMobile ? handleKeyDown : undefined}
      role={isClickable && !isMobile ? 'button' : undefined}
      aria-expanded={isClickable && !isMobile && showChevron ? !isCollapsed : undefined}
      tabIndex={isClickable && !isMobile ? 0 : undefined}
    >
      <Flex
        align="center"
        gap="xs"
        className={clsx('min-w-0', isMobile && 'min-h-[44px]', isMobile && onClick && 'cursor-pointer select-none')}
        onClick={isMobile ? handleClick : undefined}
        onKeyDown={isMobile ? handleKeyDown : undefined}
        role={isClickable && isMobile ? 'button' : undefined}
        aria-expanded={isClickable && isMobile && showChevron ? !isCollapsed : undefined}
        tabIndex={isClickable && isMobile ? 0 : undefined}
      >
        {showChevron && !isFavorite && (
          <ScalableIcon
            icon={IconChevronDown}
            size={12}
            className={clsx('shrink-0 transition-transform', isCollapsed ? '-rotate-90' : '')}
          />
        )}
        {isFavorite ? (
          <ScalableIcon icon={IconStarFilled} size={iconSize} className={clsx('shrink-0', iconClass)} />
        ) : provider.isCustom ? (
          <ScalableIcon icon={IconServer} size={iconSize} className={clsx('shrink-0', iconClass)} />
        ) : (
          // ProviderIcon renders its own SVG icon per provider.id and doesn't conform
          // to tabler's IconProps interface, so we render it directly instead of
          // wrapping in ScalableIcon which expects a tabler-compatible icon component.
          <ProviderIcon size={iconSize} provider={provider.id} className={clsx('shrink-0', iconClass)} />
        )}
        <Text span c={textColor} size="sm" fw={textWeight} className="min-w-0 flex-1 truncate">
          {t(provider.name)}
        </Text>
        {(showModelCount || isMobile) && modelCount !== undefined && (
          <Text span c="dimmed" size="xs" ml="auto" className="shrink-0" style={{ fontVariantNumeric: 'tabular-nums' }}>
            {modelCount}
          </Text>
        )}
      </Flex>

      {isMobile && <Divider className="mt-xs" />}
    </div>
  )
}
