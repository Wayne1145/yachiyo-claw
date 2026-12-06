import { Box, Button, Divider, Stack } from '@mantine/core'
import { IconArrowDown, IconChevronDown, IconChevronsDown, IconChevronsUp, IconChevronUp } from '@tabler/icons-react'
import { clsx } from 'clsx'
import { type CSSProperties, type FC, memo, useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

export type MessageNavigationProps = {
  visible: boolean
  onVisibleChange?: (visible: boolean) => void
  onScrollToTop?: () => void
  onScrollToBottom?: () => void
  onScrollToPrev?: () => void
  onScrollToNext?: () => void
}

export const MessageNavigation: FC<MessageNavigationProps> = ({
  visible,
  onVisibleChange,
  onScrollToTop,
  onScrollToBottom,
  onScrollToPrev,
  onScrollToNext,
}) => {
  const { t } = useTranslation()
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
      }
    },
    []
  )

  const handleMouseEnter = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
    }
    onVisibleChange?.(true)
  }, [onVisibleChange])

  const handleMouseLeave = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
    }

    timerRef.current = setTimeout(() => {
      timerRef.current = null
      onVisibleChange?.(false)
    }, 2000)
  }, [onVisibleChange])

  return (
    <div
      className={clsx(
        'absolute right-0 py-6 pl-2 bottom-0 transition-all',
        visible ? '-translate-x-3 opacity-100' : 'translate-x-1/2 opacity-0'
      )}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      <Stack
        gap={6}
        p="xxs"
        className="rounded-xl border border-solid border-[var(--flow-divider,var(--chatbox-border-primary))] bg-chatbox-background-primary shadow-sm [&>.mantine-Divider-root]:border-chatbox-border-primary"
      >
        <MessageNavigationButton
          icon={<IconChevronsUp />}
          label={String(t('Return to the top'))}
          onClick={onScrollToTop}
        />
        <Divider />
        <MessageNavigationButton
          icon={<IconChevronUp />}
          label={String(t('Back to previous message'))}
          onClick={onScrollToPrev}
        />
        <Divider />
        <MessageNavigationButton icon={<IconChevronDown />} label={String(t('Next'))} onClick={onScrollToNext} />
        <Divider />
        <MessageNavigationButton
          icon={<IconChevronsDown />}
          label={String(t('Scroll to bottom'))}
          onClick={onScrollToBottom}
        />
      </Stack>
    </div>
  )
}

export default memo(MessageNavigation)

const MessageNavigationButton = ({
  icon,
  label,
  ...others
}: {
  icon: React.ReactElement
  label: string
  onClick?: () => void
}) => {
  const iconSize = 16
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={clsx(
        'flex border-0 outline-none [-webkit-tap-highlight-color:transparent] p-0.5 cursor-pointer text-chatbox-tint-tertiary active:translate-y-px',
        'bg-transparent hover:text-chatbox-tint-primary transition-colors'
      )}
      {...others}
    >
      <Box component="span" w={iconSize} h={iconSize} className="[&>svg]:w-full [&>svg]:h-full">
        {icon}
      </Box>
    </button>
  )
}

export const ScrollToBottomButton = memo(
  ({
    onClick,
    style,
    inAndroidAppShell = false,
  }: {
    onClick?(): void
    style?: CSSProperties
    inAndroidAppShell?: boolean
  }) => {
    const { t } = useTranslation()
    const label = String(t('Scroll to bottom'))

    return (
      <Box
        className={clsx('absolute right-3 z-20', !inAndroidAppShell && 'bottom-4 right-3')}
        style={
          inAndroidAppShell
            ? { bottom: 'calc(var(--yachiyo-message-footer-clearance, 0px) + 10px)' }
            : undefined
        }
      >
        <Button
          w={inAndroidAppShell ? 44 : 36}
          h={inAndroidAppShell ? 44 : 36}
          radius="xl"
          p={0}
          bg="var(--chatbox-background-primary)"
          c="chatbox-primary"
          aria-label={label}
          title={label}
          className="yachiyo-scroll-to-bottom shadow-md border border-solid border-[var(--flow-divider,var(--chatbox-border-primary))]"
          onClick={onClick}
          style={style}
        >
          <IconArrowDown size={18} stroke={2} />
        </Button>
      </Box>
    )
  }
)
