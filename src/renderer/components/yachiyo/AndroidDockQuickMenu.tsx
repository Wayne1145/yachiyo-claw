import { AnimatePresence, LayoutGroup, motion } from 'framer-motion'
import { type CSSProperties, type ReactNode, type RefObject, useEffect, useMemo } from 'react'
import { createPortal } from 'react-dom'
import type { AndroidShellTab } from '@/mobile/android-app-shell'
import { triggerHaptic } from '@/mobile/haptics'
import { REDUCED_TRANSITION, resolveMobileTransition, SPRING_DOCK_MENU, SPRING_SNAPPY } from './mobile-motion'

export interface DockQuickAction {
  id: string
  label: string
  icon: ReactNode
  active?: boolean
  danger?: boolean
  badge?: string
  onSelect: () => void
}

export interface DockQuickMenuAnchor {
  left: number
  top: number
  width: number
  height: number
}

export interface DockQuickMenuState {
  tab: AndroidShellTab
  tabLabel: string
  anchorRect: DockQuickMenuAnchor
  actions: readonly DockQuickAction[]
}

const MENU_WIDTH_PX = 228
const MENU_EDGE_MARGIN_PX = 12
const MENU_OFFSET_PX = 10

function estimateMenuHeight(actionCount: number): number {
  // Header strip (32px) + 46px per action + vertical padding (16px)
  return 48 + Math.max(1, actionCount) * 46
}

export function AndroidDockQuickMenu({
  menu,
  vertical,
  reducedMotion,
  highlightedActionId,
  menuRef,
  onClose,
  onSelectAction,
  onTransitionStateChange,
  onSettled,
}: {
  menu: DockQuickMenuState | null
  vertical: boolean
  reducedMotion: boolean
  highlightedActionId: string | null
  menuRef: RefObject<HTMLDivElement>
  onClose: () => void
  onSelectAction: (action: DockQuickAction) => void
  onTransitionStateChange?: (transitioning: boolean) => void
  onSettled?: () => void
}) {
  useEffect(() => {
    if (!menu) return
    onTransitionStateChange?.(true)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [menu, onClose, onTransitionStateChange])

  const positioning = useMemo(() => {
    if (!menu || typeof window === 'undefined') return null
    const viewportWidth = window.innerWidth || 390
    const viewportHeight = window.innerHeight || 844
    const menuWidth = Math.min(MENU_WIDTH_PX, viewportWidth - MENU_EDGE_MARGIN_PX * 2)
    const estimatedHeight = estimateMenuHeight(menu.actions.length)
    const { anchorRect } = menu
    const anchorCenterX = anchorRect.left + anchorRect.width / 2
    const anchorCenterY = anchorRect.top + anchorRect.height / 2

    if (vertical) {
      const left = Math.min(
        viewportWidth - menuWidth - MENU_EDGE_MARGIN_PX,
        Math.max(MENU_EDGE_MARGIN_PX, anchorRect.left + anchorRect.width + MENU_OFFSET_PX)
      )
      const top = Math.min(
        viewportHeight - estimatedHeight - MENU_EDGE_MARGIN_PX,
        Math.max(MENU_EDGE_MARGIN_PX, anchorCenterY - estimatedHeight / 2)
      )
      const originY = Math.max(18, Math.min(estimatedHeight - 18, anchorCenterY - top))
      return {
        style: {
          position: 'fixed',
          left,
          top,
          width: menuWidth,
          transformOrigin: `left ${Math.round(originY)}px`,
        } as CSSProperties,
      }
    }

    const left = Math.min(
      viewportWidth - menuWidth - MENU_EDGE_MARGIN_PX,
      Math.max(MENU_EDGE_MARGIN_PX, anchorCenterX - menuWidth / 2)
    )
    const bottom = Math.max(
      MENU_EDGE_MARGIN_PX,
      viewportHeight - anchorRect.top + MENU_OFFSET_PX
    )
    const originX = Math.max(24, Math.min(menuWidth - 24, anchorCenterX - left))
    return {
      style: {
        position: 'fixed',
        left,
        bottom,
        width: menuWidth,
        transformOrigin: `${Math.round(originX)}px bottom`,
      } as CSSProperties,
    }
  }, [menu, vertical])

  if (typeof document === 'undefined') return null

  const openTransition = resolveMobileTransition(SPRING_DOCK_MENU, reducedMotion)
  const exitTransition = reducedMotion
    ? REDUCED_TRANSITION
    : { type: 'spring' as const, stiffness: 520, damping: 42, mass: 0.85 }

  const initialVariant = reducedMotion
    ? { opacity: 0 }
    : {
        opacity: 0,
        scaleX: 0.42,
        scaleY: 0.28,
        x: vertical ? -14 : 0,
        y: vertical ? 0 : 14,
      }

  const animateVariant = {
    opacity: 1,
    scaleX: 1,
    scaleY: 1,
    x: 0,
    y: 0,
  }

  const exitVariant = reducedMotion
    ? { opacity: 0, transition: exitTransition }
    : {
        opacity: 0,
        scaleX: 0.42,
        scaleY: 0.28,
        x: vertical ? -12 : 0,
        y: vertical ? 0 : 12,
        transition: exitTransition,
      }

  return createPortal(
    <AnimatePresence
      onExitComplete={() => {
        onTransitionStateChange?.(false)
      }}
    >
      {menu && positioning && (
        <div key={`dock-quick-menu-backdrop-${menu.tab}`} className="yachiyo-dock-quick-menu-portal">
          <motion.div
            className="yachiyo-dock-quick-menu-backdrop"
            data-yachiyo-tab-swipe="block"
            data-yachiyo-bounce="block"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={reducedMotion ? REDUCED_TRANSITION : { duration: 0.14 }}
            onPointerDown={(event) => {
              event.stopPropagation()
              event.preventDefault()
            }}
            onPointerUp={(event) => {
              event.stopPropagation()
            }}
            onClick={(event) => {
              event.stopPropagation()
              onClose()
            }}
          />
          <motion.div
            ref={menuRef}
            role="menu"
            aria-label={menu.tabLabel}
            className="yachiyo-dock-quick-menu"
            data-glass="sheet"
            data-yachiyo-glass-surface="popover"
            data-yachiyo-glass-priority="1"
            data-yachiyo-tab-swipe="block"
            data-yachiyo-bounce="block"
            data-orientation={vertical ? 'vertical' : 'horizontal'}
            style={positioning.style}
            initial={initialVariant}
            animate={animateVariant}
            exit={exitVariant}
            transition={openTransition}
            onAnimationStart={() => onTransitionStateChange?.(true)}
            onAnimationComplete={() => {
              onTransitionStateChange?.(false)
              onSettled?.()
            }}
          >
            <div className="yachiyo-dock-quick-menu-header">{menu.tabLabel}</div>
            <LayoutGroup id="yachiyo-dock-quick-menu">
              <div className="yachiyo-dock-quick-menu-list">
                {menu.actions.map((action) => {
                  const highlighted = highlightedActionId === action.id
                  return (
                    <button
                      key={action.id}
                      type="button"
                      role="menuitem"
                      className="yachiyo-dock-quick-menu-item"
                      data-dock-action-id={action.id}
                      data-highlighted={highlighted ? 'true' : undefined}
                      data-active={action.active ? 'true' : undefined}
                      data-danger={action.danger ? 'true' : undefined}
                      onClick={(event) => {
                        event.stopPropagation()
                        triggerHaptic('confirm')
                        onSelectAction(action)
                      }}
                    >
                      {highlighted && (
                        <motion.span
                          layoutId={reducedMotion ? undefined : 'yachiyo-dock-quick-menu-highlight'}
                          className="yachiyo-dock-quick-menu-highlight"
                          transition={resolveMobileTransition(SPRING_SNAPPY, reducedMotion)}
                          aria-hidden="true"
                        />
                      )}
                      <span className="yachiyo-dock-quick-menu-icon" aria-hidden="true">
                        {action.icon}
                      </span>
                      <span className="yachiyo-dock-quick-menu-label">{action.label}</span>
                      {action.badge && <span className="yachiyo-dock-quick-menu-badge">{action.badge}</span>}
                    </button>
                  )
                })}
              </div>
            </LayoutGroup>
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    document.body
  )
}
