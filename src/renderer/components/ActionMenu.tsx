import { Menu, type MenuItemProps, type MenuProps, Stack, Text, useMantineTheme } from '@mantine/core'
import { IconCheck, type IconProps } from '@tabler/icons-react'
import { type FC, type MouseEventHandler, type ReactElement, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Drawer } from 'vaul'
import { setMobileSheetDepthProgress, useMobileSheetDepth } from '@/components/common/AdaptiveModal'
import { attachAppleRubberBand } from '@/components/yachiyo/useAppleRubberBand'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { triggerHaptic } from '@/mobile/haptics'
import { Divider } from './common/Divider'
import { ScalableIcon } from './common/ScalableIcon'
import { useAndroidPagerGestureLock } from './yachiyo/android-pager-gesture-lock'

export type ActionMenuItemProps =
  | {
      divider?: false
      text: string
      icon?: React.ElementType<IconProps>
      color?: MenuItemProps['color']
      disabled?: boolean
      onClick?: MouseEventHandler<HTMLButtonElement>
      doubleCheck?:
        | boolean
        | {
            text?: string // 二次确认的文字，默认 t('Confirm?')
            icon?: React.ElementType<IconProps>
            color?: MenuItemProps['color']
            timeout?: number // 二次确认的超时时间，默认 5000 毫秒
          } // 点击时需要二次确认
    }
  | {
      divider: true
    }

export type ActionMenuProps = {
  children: ReactElement
  items: ActionMenuItemProps[]
  title?: string
  type?: 'desktop' | 'mobile' | 'auto'
} & MenuProps

export const ActionMenu: FC<ActionMenuProps> = ({ type = 'auto', ...props }) => {
  const isSmallScreen = useIsSmallScreen()

  if ((isSmallScreen && type === 'auto') || type === 'mobile') {
    return <MobileActionMenu {...props} />
  }

  return <DesktopActionMenu {...props} />
}

const DesktopActionMenu: FC<ActionMenuProps> = ({
  children,
  items,
  title,
  position = 'bottom-start',
  ...menuProps
}) => {
  const theme = useMantineTheme()

  return (
    <Menu position={position} {...menuProps}>
      <Menu.Target>{children}</Menu.Target>

      <Menu.Dropdown miw={150} onClick={(e) => e.stopPropagation()}>
        {items.map((item, index) =>
          item.divider ? (
            <Divider key={`divider-${item.divider}-${index}`} className="my-xxs" />
          ) : item.doubleCheck ? (
            <DoubleCheckMenuItem
              key={`${item.text}${index}`}
              color={item.color ?? 'chatbox-error'}
              text={item.text}
              icon={item.icon}
              doubleCheckText={item.doubleCheck === true ? undefined : item.doubleCheck.text}
              doubleCheckIcon={item.doubleCheck === true ? undefined : item.doubleCheck.icon}
              doubleCheckColor={item.doubleCheck === true ? undefined : item.doubleCheck.color}
              disabled={item.disabled}
              onClick={item.onClick}
            />
          ) : (
            <Menu.Item
              key={`${item.text}${index}`}
              leftSection={item.icon ? <ScalableIcon icon={item.icon} size={14} /> : undefined}
              color={item.color || 'chatbox-primary'}
              disabled={item.disabled}
              style={{
                color: theme.variantColorResolver({ color: item.color || 'chatbox-primary', theme, variant: 'light' })
                  .color,
              }}
              onClick={item.onClick}
            >
              {item.text}
            </Menu.Item>
          )
        )}
      </Menu.Dropdown>
    </Menu>
  )
}

const MobileActionMenu: FC<ActionMenuProps> = ({ children, items, title, opened, onChange }) => {
  const { t } = useTranslation()
  const [internalOpen, setInternalOpen] = useState(false)
  const isControlled = opened !== undefined
  const isOpen = isControlled ? opened : internalOpen
  const prevOpenRef = useRef(isOpen)

  const setOpen = (nextOpen: boolean) => {
    if (!nextOpen) {
      setMobileSheetDepthProgress(null)
    }
    if (!isControlled) {
      setInternalOpen(nextOpen)
    }
    onChange?.(nextOpen)
  }

  useAndroidPagerGestureLock(isOpen)
  useMobileSheetDepth(isOpen)

  useEffect(() => {
    if (isOpen && !prevOpenRef.current) {
      triggerHaptic('impact-light')
    }
    prevOpenRef.current = isOpen
  }, [isOpen])

  const handleItemClick = (onClick?: MouseEventHandler<HTMLButtonElement>) => {
    return async (e: React.MouseEvent<HTMLButtonElement>) => {
      triggerHaptic('selection')
      if (onClick) {
        await onClick(e)
      }
      setOpen(false)
    }
  }

  return (
    <Drawer.Root
      open={isOpen}
      onOpenChange={setOpen}
      onDrag={(_event, percentageDragged) => setMobileSheetDepthProgress(percentageDragged)}
      onRelease={() => setMobileSheetDepthProgress(null)}
      noBodyStyles
      repositionInputs={false}
    >
      <Drawer.Trigger asChild>{children}</Drawer.Trigger>
      <Drawer.Portal>
        <Drawer.Overlay className="yachiyo-adaptive-overlay fixed inset-0 bg-chatbox-background-mask-overlay" />
        <Drawer.Content
          className="yachiyo-adaptive-surface yachiyo-adaptive-sheet flex flex-col h-fit fixed bottom-0 left-0 right-0 outline-none bg-chatbox-background-primary"
          data-glass="sheet"
          data-yachiyo-tab-swipe="block"
        >
          <Drawer.Handle className="yachiyo-adaptive-handle" />
          <MobileActionMenuScrollBody>
            {Drawer.Title ? (
              <Drawer.Title
                className={
                  title
                    ? 'yachiyo-adaptive-title text-center mb-2 text-base font-semibold text-chatbox-tint-tertiary'
                    : 'sr-only'
                }
              >
                {title || t('Actions')}
              </Drawer.Title>
            ) : title ? (
              <Text c="chatbox-tertiary" size="md" fw={650} className="yachiyo-adaptive-title text-center mb-2">
                {title}
              </Text>
            ) : null}
            <Stack gap={2}>
              {items.map((item, index) =>
                item.divider ? (
                  <Divider key={`divider-${item.divider}-${index}`} className="my-1.5" />
                ) : item.doubleCheck ? (
                  <MobileDoubleCheckMenuItem
                    key={`${item.text}${index}`}
                    item={item}
                    sheetOpen={isOpen}
                    onConfirm={handleItemClick(item.onClick)}
                  />
                ) : (
                  <button
                    key={`${item.text}${index}`}
                    type="button"
                    onClick={handleItemClick(item.onClick)}
                    disabled={item.disabled}
                    className="flex min-h-[48px] w-full cursor-pointer items-center justify-center rounded-xl border-0 bg-transparent px-4 py-3 outline-none transition-colors active:bg-chatbox-background-secondary disabled:opacity-50 [-webkit-tap-highlight-color:transparent]"
                  >
                    {item.icon && (
                      <span className="mr-2 inline-flex shrink-0 items-center text-chatbox-tint-secondary">
                        <ScalableIcon icon={item.icon} size={18} />
                      </span>
                    )}
                    <Text span lineClamp={1} fw={600} c={item.color || 'chatbox-primary'}>
                      {item.text}
                    </Text>
                  </button>
                )
              )}
              <Divider className="my-1.5" />
              <Drawer.Close asChild>
                <button
                  type="button"
                  onClick={() => triggerHaptic('selection')}
                  className="flex min-h-[48px] w-full cursor-pointer items-center justify-center rounded-xl border-0 bg-transparent px-4 py-3 outline-none transition-colors active:bg-chatbox-background-secondary [-webkit-tap-highlight-color:transparent]"
                >
                  <Text c="chatbox-tertiary" span lineClamp={1} fw={600}>
                    {t('Cancel')}
                  </Text>
                </button>
              </Drawer.Close>
            </Stack>
          </MobileActionMenuScrollBody>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  )
}

function MobileActionMenuScrollBody({ children }: { children: React.ReactNode }) {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const innerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const scroller = scrollerRef.current
    const inner = innerRef.current
    if (!scroller || !inner) return
    return attachAppleRubberBand(scroller, inner, { allowTop: false, allowBottom: true })
  }, [])

  return (
    <div ref={scrollerRef} className="yachiyo-adaptive-scroll overflow-y-auto">
      <div ref={innerRef} className="yachiyo-adaptive-scroll-inner">
        {children}
      </div>
    </div>
  )
}

const MobileDoubleCheckMenuItem: FC<{
  item: Extract<ActionMenuItemProps, { divider?: false }>
  sheetOpen: boolean
  onConfirm?: (e: React.MouseEvent<HTMLButtonElement>) => void | Promise<void>
}> = ({ item, sheetOpen, onConfirm }) => {
  const [armed, setArmed] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const confirmingRef = useRef(false)
  const { t } = useTranslation()

  const doubleCheckConfig = item.doubleCheck && item.doubleCheck !== true ? item.doubleCheck : {}
  const timeout = doubleCheckConfig.timeout ?? 5000

  useEffect(() => {
    if (!sheetOpen) {
      setArmed(false)
    }
  }, [sheetOpen])

  useEffect(() => {
    if (!armed) return
    const tid = setTimeout(() => {
      setArmed(false)
    }, timeout)
    return () => clearTimeout(tid)
  }, [armed, timeout])

  if (!item.doubleCheck) return null

  const doubleCheckText = doubleCheckConfig.text ?? t('Confirm?')
  const doubleCheckIcon = doubleCheckConfig.icon ?? IconCheck
  const doubleCheckColor = doubleCheckConfig.color ?? item.color ?? 'chatbox-error'
  const baseColor = doubleCheckConfig.color || item.color || 'chatbox-error'

  return (
    <button
      type="button"
      disabled={confirming || item.disabled}
      onClick={async (e) => {
        if (!armed) {
          triggerHaptic('selection')
          setArmed(true)
          return
        }
        if (confirmingRef.current) return
        confirmingRef.current = true
        setConfirming(true)
        triggerHaptic('confirm')
        try {
          await onConfirm?.(e)
        } finally {
          confirmingRef.current = false
          setConfirming(false)
          setArmed(false)
        }
      }}
      className={
        armed
          ? 'flex min-h-[48px] w-full cursor-pointer items-center justify-center rounded-xl border border-solid border-chatbox-border-error bg-chatbox-background-error-secondary px-4 py-3 outline-none transition-colors disabled:opacity-50 [-webkit-tap-highlight-color:transparent]'
          : 'flex min-h-[48px] w-full cursor-pointer items-center justify-center rounded-xl border border-solid border-transparent bg-transparent px-4 py-3 outline-none transition-colors active:bg-chatbox-background-secondary disabled:opacity-50 [-webkit-tap-highlight-color:transparent]'
      }
    >
      {armed ? (
        <span className="mr-2 inline-flex shrink-0 items-center text-chatbox-tint-error">
          <ScalableIcon icon={doubleCheckIcon} size={18} />
        </span>
      ) : item.icon ? (
        <span className="mr-2 inline-flex shrink-0 items-center text-chatbox-tint-error">
          <ScalableIcon icon={item.icon} size={18} />
        </span>
      ) : null}
      <Text span lineClamp={1} fw={600} c={armed ? doubleCheckColor : baseColor}>
        {armed ? doubleCheckText : item.text}
      </Text>
    </button>
  )
}

export default ActionMenu

const DoubleCheckMenuItem = ({
  timeout = 5000,
  text,
  onClick,
  icon,
  doubleCheckText,
  doubleCheckIcon,
  doubleCheckColor,
  ...menuItemProps
}: {
  timeout?: number
  text: string
  icon?: React.ElementType<IconProps>
  onClick?: MouseEventHandler<HTMLButtonElement>
  doubleCheckText?: string
  doubleCheckIcon?: React.ElementType<IconProps>
  doubleCheckColor?: MenuItemProps['color']
} & MenuItemProps) => {
  const { t } = useTranslation()
  const [showConfirm, setShowConfirm] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const confirmingRef = useRef(false)
  useEffect(() => {
    if (showConfirm) {
      const tid = setTimeout(() => {
        setShowConfirm(false)
      }, timeout)

      return () => clearTimeout(tid)
    }
  }, [showConfirm, timeout])

  const theme = useMantineTheme()

  return !showConfirm ? (
    <Menu.Item
      closeMenuOnClick={false}
      leftSection={icon ? <ScalableIcon icon={icon} size={14} /> : undefined}
      onClick={() => setShowConfirm(true)}
      {...menuItemProps}
      style={{
        color: menuItemProps.color
          ? theme.variantColorResolver({ color: menuItemProps.color, theme, variant: 'light' }).color
          : undefined,
      }}
    >
      {text}
    </Menu.Item>
  ) : (
    <Menu.Item
      leftSection={<ScalableIcon icon={doubleCheckIcon || IconCheck} size={14} />}
      disabled={confirming}
      onClick={async (event) => {
        if (confirmingRef.current) return
        confirmingRef.current = true
        setConfirming(true)
        try {
          await onClick?.(event)
        } finally {
          confirmingRef.current = false
          setConfirming(false)
          setShowConfirm(false)
        }
      }}
      {...menuItemProps}
      color={doubleCheckColor ?? menuItemProps.color}
      style={{
        color:
          (doubleCheckColor ?? menuItemProps.color)
            ? theme.variantColorResolver({ color: doubleCheckColor ?? menuItemProps.color, theme, variant: 'light' })
                .color
            : undefined,
      }}
    >
      {doubleCheckText ?? t('Confirm?')}
    </Menu.Item>
  )
}
