import type { ModalProps as MantineModalProps } from '@mantine/core'
import { Button, type ButtonProps, Flex, Stack, Text } from '@mantine/core'
import { motion, useReducedMotion } from 'framer-motion'
import { Children, type HTMLAttributes, isValidElement, type ReactNode, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Drawer } from 'vaul'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import { useAndroidPagerGestureLock } from '@/components/yachiyo/android-pager-gesture-lock'
import { resolveMobileTransition, SPRING_SNAPPY } from '@/components/yachiyo/mobile-motion'
import { useAdaptiveControlDensity } from '@/components/yachiyo/useAdaptiveControlDensity'
import { attachAppleRubberBand } from '@/components/yachiyo/useAppleRubberBand'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { triggerHaptic } from '@/mobile/haptics'
import { Modal } from '../layout/Overlay'
import '../yachiyo/adaptive-action-cluster.css'

let activeSheetDepthCount = 0

function isReducedMotionPreferred(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

function syncShellSheetDepth(active: boolean) {
  if (typeof document === 'undefined') return
  const shell = document.querySelector<HTMLElement>('.yachiyo-mobile-shell')
  if (!shell) return
  if (active) {
    shell.classList.add('yachiyo-shell-sheet-depth')
  } else {
    shell.removeAttribute('data-sheet-dragging')
    shell.style.removeProperty('transform')
    shell.classList.remove('yachiyo-shell-sheet-depth')
  }
}

/**
 * Live-couples Vaul drag progress (0 = fully open, 1 = fully dismissed) to the
 * background shell scale at 120Hz on the GPU compositor. Pass `null` on release.
 */
export function setMobileSheetDepthProgress(progress: number | null) {
  if (typeof document === 'undefined') return
  const shell = document.querySelector<HTMLElement>('.yachiyo-mobile-shell')
  if (!shell) return
  if (progress === null || isReducedMotionPreferred()) {
    shell.removeAttribute('data-sheet-dragging')
    shell.style.removeProperty('transform')
    return
  }
  const clamped = Math.max(0, Math.min(1, progress))
  const scale = 0.965 + 0.035 * clamped
  shell.setAttribute('data-sheet-dragging', 'true')
  shell.style.transform = `scale3d(${scale.toFixed(4)}, ${scale.toFixed(4)}, 1)`
}

export function useMobileSheetDepth(active: boolean) {
  useEffect(() => {
    if (!active) return
    activeSheetDepthCount += 1
    if (activeSheetDepthCount === 1) {
      syncShellSheetDepth(true)
    }
    return () => {
      setMobileSheetDepthProgress(null)
      activeSheetDepthCount = Math.max(0, activeSheetDepthCount - 1)
      if (activeSheetDepthCount === 0) {
        syncShellSheetDepth(false)
      }
    }
  }, [active])
}

function AdaptiveModalWideScrollBody({ children }: { children: ReactNode }) {
  const innerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const inner = innerRef.current
    const scroller = inner?.closest<HTMLElement>('.mantine-Modal-body')
    if (!inner || !scroller) return
    return attachAppleRubberBand(scroller, inner, { allowTop: true, allowBottom: true })
  }, [])

  return (
    <div ref={innerRef} className="yachiyo-adaptive-scroll-inner">
      {children}
    </div>
  )
}

function AdaptiveSheetScrollBody({ title, children }: { title?: ReactNode; children: ReactNode }) {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const innerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const scroller = scrollerRef.current
    const inner = innerRef.current
    if (!scroller || !inner) return
    // Leave top edge free for Vaul drag-to-dismiss while enabling Apple elastic bottom bounce.
    return attachAppleRubberBand(scroller, inner, { allowTop: false, allowBottom: true })
  }, [])

  return (
    <div ref={scrollerRef} className="yachiyo-adaptive-scroll overflow-y-auto">
      <Stack ref={innerRef} gap="md" className="yachiyo-adaptive-scroll-inner">
        {title && typeof title === 'string' && (
          <Text size="md" fw={650} className="yachiyo-adaptive-title text-center">
            {title}
          </Text>
        )}
        {title && typeof title !== 'string' && <div className="yachiyo-adaptive-title">{title}</div>}
        {children}
      </Stack>
    </div>
  )
}

export interface AdaptiveModalProps extends Omit<MantineModalProps, 'opened' | 'onClose'> {
  opened: boolean
  onClose: () => void
}

const PORTALED_POPOVER_SELECTOR =
  '.yachiyo-select-dropdown, .mantine-Popover-dropdown, .mantine-Combobox-dropdown, .mantine-Menu-dropdown'

function shouldPreserveSheetOnOutsideEvent(event: { target: EventTarget | null; preventDefault: () => void }) {
  const target = event.target
  if (target instanceof Element && target.closest(PORTALED_POPOVER_SELECTOR)) {
    event.preventDefault()
  }
}

export function AdaptiveModal({
  opened,
  onClose,
  children,
  title,
  className,
  classNames,
  ...props
}: AdaptiveModalProps) {
  const isSmallScreen = useIsSmallScreen()
  const inAndroidAppShell = useInAndroidAppShell()
  const prevOpenedRef = useRef(opened)
  useAndroidPagerGestureLock(opened)
  useMobileSheetDepth(opened && isSmallScreen)

  useEffect(() => {
    if (opened && !prevOpenedRef.current && isSmallScreen) {
      triggerHaptic('impact-light')
    }
    prevOpenedRef.current = opened
  }, [opened, isSmallScreen])

  if (isSmallScreen) {
    const allowOutsideDismiss = props.closeOnClickOutside !== false
    const allowEscapeDismiss = props.closeOnEscape !== undefined ? props.closeOnEscape : allowOutsideDismiss
    const handleOutsideEvent = (event: { target: EventTarget | null; preventDefault: () => void }) => {
      if (!allowOutsideDismiss) {
        event.preventDefault()
        return
      }
      shouldPreserveSheetOnOutsideEvent(event)
    }

    const isFullScreen = Boolean(props.fullScreen)

    return (
      <Drawer.Root
        open={opened}
        dismissible={allowOutsideDismiss}
        onOpenChange={(open) => {
          if (!open) {
            setMobileSheetDepthProgress(null)
            onClose()
          }
        }}
        onDrag={(_event, percentageDragged) => {
          if (!isFullScreen) {
            setMobileSheetDepthProgress(percentageDragged)
          }
        }}
        onRelease={() => {
          setMobileSheetDepthProgress(null)
        }}
        noBodyStyles
        repositionInputs={false}
      >
        <Drawer.Portal>
          <Drawer.Overlay className="yachiyo-adaptive-overlay fixed inset-0 bg-chatbox-background-mask-overlay" />
          <Drawer.Content
            className={`yachiyo-adaptive-surface yachiyo-adaptive-sheet flex flex-col h-fit fixed bottom-0 left-0 right-0 outline-none bg-chatbox-background-primary ${className ?? ''}`.trim()}
            data-glass="sheet"
            data-fullscreen={isFullScreen ? 'true' : undefined}
            data-yachiyo-tab-swipe="block"
            onPointerDownOutside={handleOutsideEvent}
            onInteractOutside={handleOutsideEvent}
            onEscapeKeyDown={(event) => {
              if (!allowEscapeDismiss) {
                event.preventDefault()
              }
            }}
          >
            {!isFullScreen && <Drawer.Handle className="yachiyo-adaptive-handle" />}
            <AdaptiveSheetScrollBody title={title}>{children}</AdaptiveSheetScrollBody>
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
    )
  }

  const androidContentClass =
    'max-h-[calc(100vh-24px-var(--mobile-safe-area-inset-top,0px)-var(--mobile-safe-area-inset-bottom,0px))] flex flex-col overflow-hidden'
  const androidBodyClass =
    'yachiyo-adaptive-scroll overflow-y-auto pb-[calc(20px+var(--mobile-safe-area-inset-bottom,0px))]'
  const modalClassNames: MantineModalProps['classNames'] = inAndroidAppShell
    ? {
        ...classNames,
        content: `${classNames?.content ?? ''} ${androidContentClass}`.trim(),
        body: `${classNames?.body ?? ''} ${androidBodyClass}`.trim(),
      }
    : classNames

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={title}
      className={className}
      classNames={modalClassNames}
      {...props}
    >
      {inAndroidAppShell ? <AdaptiveModalWideScrollBody>{children}</AdaptiveModalWideScrollBody> : children}
    </Modal>
  )
}

function AdaptiveModalActions({ children }: { children: ReactNode }) {
  const isSmallScreen = useIsSmallScreen()
  const inAndroidAppShell = useInAndroidAppShell()

  if (inAndroidAppShell) {
    return <AndroidAdaptiveModalActions>{children}</AndroidAdaptiveModalActions>
  }

  if (isSmallScreen) {
    return (
      <Stack gap="xs" mt="md" className="flex-col-reverse">
        {children}
      </Stack>
    )
  }

  return (
    <Flex gap="md" mt="md" justify="flex-end" align="center">
      {children}
    </Flex>
  )
}

function getModalActionLayoutKey(children: ReactNode): string {
  return Children.toArray(children)
    .map((child, index) => {
      if (typeof child === 'string' || typeof child === 'number') {
        return `${index}:${child}`
      }
      if (!isValidElement<{ children?: ReactNode }>(child)) {
        return `${index}:${typeof child}`
      }

      const type = child.type as unknown
      let typeName = typeof type === 'string' ? type : 'component'
      if ((typeof type === 'function' || typeof type === 'object') && type !== null) {
        const namedType = type as { displayName?: unknown; name?: unknown }
        if (typeof namedType.displayName === 'string') typeName = namedType.displayName
        else if (typeof namedType.name === 'string') typeName = namedType.name
      }
      const nestedChildren = child.props.children as unknown
      const nestedKey =
        typeof nestedChildren === 'function'
          ? 'render-function'
          : getModalActionLayoutKey(nestedChildren as ReactNode)
      return `${String(child.key ?? index)}:${typeName}:${nestedKey}`
    })
    .join('|')
}

function AndroidAdaptiveModalActions({ children }: { children: ReactNode }) {
  const reduceMotion = useReducedMotion()
  const actionChildren = Children.toArray(children)
  const contentKey = getModalActionLayoutKey(actionChildren)
  const { containerRef, density, pointerHandlers } = useAdaptiveControlDensity<HTMLDivElement>({ contentKey })
  const actionTransition = resolveMobileTransition(SPRING_SNAPPY, reduceMotion)
  return (
    <motion.div
      ref={containerRef}
      layout={!reduceMotion}
      transition={actionTransition}
      className="yachiyo-adaptive-modal-actions"
      data-density={density}
      data-yachiyo-tab-swipe="block"
      {...pointerHandlers}
    >
      {actionChildren.map((child, index) => (
        <motion.div
          key={isValidElement(child) && child.key !== null ? child.key : `modal-action-${index}`}
          layout={reduceMotion ? false : 'position'}
          transition={actionTransition}
          className="yachiyo-adaptive-modal-action"
        >
          {child}
        </motion.div>
      ))}
    </motion.div>
  )
}

AdaptiveModal.Actions = AdaptiveModalActions

function AdaptiveModalCloseButton(props: ButtonProps & HTMLAttributes<HTMLButtonElement>) {
  const { t } = useTranslation()

  return (
    <Button color="chatbox-gray" variant="light" {...props}>
      {props.children || t('Cancel')}
    </Button>
  )
}

AdaptiveModal.CloseButton = AdaptiveModalCloseButton
