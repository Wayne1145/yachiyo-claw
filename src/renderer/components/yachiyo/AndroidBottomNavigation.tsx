import {
  LayoutGroup,
  motion,
  type MotionValue,
  useMotionValue,
  useMotionValueEvent,
  useReducedMotion,
  useTransform,
} from 'framer-motion'
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { type AndroidShellTab, getAndroidShellTabs } from '@/mobile/android-app-shell'
import { useSettingsStore } from '@/stores/settingsStore'
import {
  LAYOUT_GROUPS,
  LAYOUT_IDS,
  resolveMobileTransition,
  SPRING_SNAPPY,
  SPRING_TAP,
  TAP_PRESS_ICON_SCALE,
} from './mobile-motion'

type BottomNavigationStyle = CSSProperties & {
  '--yachiyo-tab-count': number
}

export interface BottomNavigationTransition {
  sourceIndex: number
  targetIndex: number
  progress: MotionValue<number>
  source?: 'tap' | 'drag'
}

const ICON_VARIANTS = {
  rest: { scale: 1 },
  active: { scale: 1.04 },
  tap: { scale: TAP_PRESS_ICON_SCALE },
}

export function AndroidBottomNavigation({
  activeTab,
  onChange,
  items: providedItems,
  presentationIndex,
  transition,
  reducedMotion,
  vertical = false,
}: {
  activeTab: AndroidShellTab
  onChange: (tab: AndroidShellTab) => void
  items?: readonly ReturnType<typeof getAndroidShellTabs>[number][]
  presentationIndex?: MotionValue<number>
  transition?: BottomNavigationTransition
  reducedMotion?: boolean
  vertical?: boolean
}) {
  const { t, i18n } = useTranslation()
  const overrides = useSettingsStore((state) => state.featureOverrides)
  const defaultItems = useMemo(() => getAndroidShellTabs(overrides), [overrides])
  const items = providedItems ?? defaultItems
  const prefersReducedMotion = useReducedMotion()
  const shouldReduceMotion = reducedMotion ?? Boolean(prefersReducedMotion)
  const activeIndex = items.findIndex((item) => item.id === activeTab)
  const direction = i18n.dir() === 'rtl' ? -1 : 1

  const isTapTransition = Boolean(transition && transition.source === 'tap')
  const isLiveDrag = Boolean(transition && transition.source !== 'tap' && !shouldReduceMotion)

  // On tap, hand the shared layoutId pill straight to the target slot so Framer Motion springs smoothly
  // (interruptible mid-flight). During finger drag, anchor to the source slot and track delta 1:1.
  const pillOwnerIndex =
    activeIndex < 0 ? -1 : isTapTransition && !shouldReduceMotion && transition ? transition.targetIndex : activeIndex

  const pillRef = useRef<HTMLSpanElement | null>(null)
  const lensInnerRef = useRef<HTMLSpanElement | null>(null)
  const wasLiveDragRef = useRef(false)
  const fallbackPresentationIndex = useMotionValue(Math.max(0, activeIndex))
  const resolvedPresentationIndex = presentationIndex ?? fallbackPresentationIndex
  const fallbackProgress = useMotionValue(0)
  const resolvedProgress = transition?.progress ?? fallbackProgress

  useEffect(() => {
    if (!presentationIndex) fallbackPresentationIndex.set(Math.max(0, activeIndex))
  }, [activeIndex, fallbackPresentationIndex, presentationIndex])

  const hasTransition = Boolean(transition)
  const hasPresentationIndex = Boolean(presentationIndex)

  const syncDragOffset = useCallback(
    (currentPresentationIndex: number) => {
      const node = pillRef.current
      if (!node || !isLiveDrag) return
      if (activeIndex < 0 || !hasPresentationIndex) {
        node.style.removeProperty('transform')
        return
      }
      const delta = currentPresentationIndex - activeIndex
      if (Math.abs(delta) < 0.0005) {
        node.style.removeProperty('transform')
        return
      }
      node.style.transform = vertical
        ? `translate3d(0, ${(delta * 100).toFixed(3)}%, 0)`
        : `translate3d(${(delta * direction * 100).toFixed(3)}%, 0, 0)`
    },
    [activeIndex, direction, hasPresentationIndex, isLiveDrag, vertical]
  )

  const syncSwell = useCallback(
    (progressValue: number) => {
      const inner = lensInnerRef.current
      if (!inner) return
      if (!hasTransition || shouldReduceMotion) {
        inner.style.removeProperty('transform')
        return
      }
      const clamped = Math.max(0, Math.min(1, progressValue))
      const bell = Math.sin(clamped * Math.PI)
      const primaryScale = 1 + 0.07 * bell
      const crossScale = 1 + 0.035 * bell
      inner.style.transform = vertical
        ? `scale3d(${crossScale.toFixed(4)}, ${primaryScale.toFixed(4)}, 1)`
        : `scale3d(${primaryScale.toFixed(4)}, ${crossScale.toFixed(4)}, 1)`
    },
    [hasTransition, shouldReduceMotion, vertical]
  )

  useMotionValueEvent(resolvedPresentationIndex, 'change', syncDragOffset)
  useMotionValueEvent(resolvedProgress, 'change', syncSwell)

  useLayoutEffect(() => {
    const wasLiveDrag = wasLiveDragRef.current
    wasLiveDragRef.current = isLiveDrag
    if (isLiveDrag) {
      syncDragOffset(resolvedPresentationIndex.get())
    } else if (wasLiveDrag) {
      // Only clear imperative drag offset on live-drag exit; never wipe Framer Motion's in-flight layoutId transform.
      pillRef.current?.style.removeProperty('transform')
    }
  }, [isLiveDrag, resolvedPresentationIndex, syncDragOffset])

  useLayoutEffect(() => {
    if (!hasTransition || shouldReduceMotion) {
      lensInnerRef.current?.style.removeProperty('transform')
    } else {
      syncSwell(resolvedProgress.get())
    }
  }, [hasTransition, resolvedProgress, shouldReduceMotion, syncSwell])

  const style: BottomNavigationStyle = {
    '--yachiyo-tab-count': Math.max(1, items.length),
  }
  const pillTransition = resolveMobileTransition(SPRING_SNAPPY, shouldReduceMotion)

  return (
    <nav
      className="yachiyo-bottom-nav"
      data-transitioning={transition ? 'true' : 'false'}
      data-orientation={vertical ? 'vertical' : 'horizontal'}
      aria-label={String(t('主导航'))}
    >
      <LayoutGroup id={LAYOUT_GROUPS.bottomNav}>
        <div className="yachiyo-bottom-nav-grid" data-glass="chrome" style={style}>
          {pillOwnerIndex < 0 && <span className="yachiyo-bottom-nav-lens" hidden aria-hidden="true" />}
          {items.map((item, index) => (
            <AndroidBottomNavigationItem
              key={item.id}
              item={item}
              index={index}
              active={activeTab === item.id}
              hostsPill={index === pillOwnerIndex}
              pillRef={pillRef}
              lensInnerRef={lensInnerRef}
              pillTransition={pillTransition}
              label={String(t(item.label))}
              transition={transition}
              reducedMotion={shouldReduceMotion}
              onChange={onChange}
            />
          ))}
        </div>
      </LayoutGroup>
    </nav>
  )
}

function AndroidBottomNavigationItem({
  item,
  index,
  active,
  hostsPill,
  pillRef,
  lensInnerRef,
  pillTransition,
  label,
  transition,
  reducedMotion,
  onChange,
}: {
  item: ReturnType<typeof getAndroidShellTabs>[number]
  index: number
  active: boolean
  hostsPill: boolean
  pillRef: React.MutableRefObject<HTMLSpanElement | null>
  lensInnerRef: React.MutableRefObject<HTMLSpanElement | null>
  pillTransition: ReturnType<typeof resolveMobileTransition>
  label: string
  transition?: BottomNavigationTransition
  reducedMotion: boolean
  onChange: (tab: AndroidShellTab) => void
}) {
  const Icon = item.icon
  const fallbackActivation = useMotionValue(active ? 1 : 0)
  useEffect(() => fallbackActivation.set(active ? 1 : 0), [active, fallbackActivation])

  const transitionActivation = useTransform(transition?.progress ?? fallbackActivation, (progress) => {
    if (!transition) return active ? 1 : 0
    if (index === transition.sourceIndex) return 1 - progress
    if (index === transition.targetIndex) return progress
    return 0
  })

  const itemOpacity = useTransform(transitionActivation, [0, 1], [0.76, 1])
  const itemTransform = useTransform(transitionActivation, [0, 1], ['translate3d(0, 1px, 0)', 'translate3d(0, 0, 0)'])
  const supportsColorMix = useMemo(
    () =>
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      CSS.supports('color', 'color-mix(in srgb, #000 50%, #fff)'),
    []
  )
  const labelColor = useTransform(transitionActivation, (value) => {
    if (value >= 0.999) return 'var(--yachiyo-tab-active-label-color)'
    if (value <= 0.001) return 'var(--yachiyo-tab-idle-color)'
    if (!supportsColorMix) {
      return value >= 0.5 ? 'var(--yachiyo-tab-active-label-color)' : 'var(--yachiyo-tab-idle-color)'
    }
    return `color-mix(in srgb, var(--yachiyo-tab-active-label-color) ${(value * 100).toFixed(1)}%, var(--yachiyo-tab-idle-color))`
  })
  const iconColor = useTransform(transitionActivation, (value) => {
    if (value >= 0.999) return 'var(--yachiyo-tab-active-icon-color)'
    if (value <= 0.001) return 'var(--yachiyo-tab-idle-color)'
    if (!supportsColorMix) {
      return value >= 0.5 ? 'var(--yachiyo-tab-active-icon-color)' : 'var(--yachiyo-tab-idle-color)'
    }
    return `color-mix(in srgb, var(--yachiyo-tab-active-icon-color) ${(value * 100).toFixed(1)}%, var(--yachiyo-tab-idle-color))`
  })

  return (
    <motion.button
      type="button"
      className="yachiyo-bottom-nav-item"
      data-active={active ? 'true' : 'false'}
      data-pill-host={hostsPill ? 'true' : undefined}
      aria-current={active ? 'page' : undefined}
      initial={false}
      animate={active && !reducedMotion ? 'active' : 'rest'}
      whileTap={reducedMotion ? undefined : 'tap'}
      onClick={() => onChange(item.id)}
    >
      {hostsPill && (
        <motion.span
          ref={pillRef}
          layoutId={reducedMotion ? undefined : LAYOUT_IDS.bottomNavPill}
          className="yachiyo-bottom-nav-lens"
          transition={pillTransition}
          aria-hidden="true"
        >
          <span ref={lensInnerRef} className="yachiyo-bottom-nav-lens-inner" />
        </motion.span>
      )}
      <motion.span
        className="yachiyo-bottom-nav-item-content"
        style={{
          color: labelColor,
          opacity: itemOpacity,
          transform: reducedMotion ? 'none' : itemTransform,
        }}
      >
        <motion.span
          className="yachiyo-bottom-nav-icon"
          variants={reducedMotion ? undefined : ICON_VARIANTS}
          transition={resolveMobileTransition(SPRING_TAP, reducedMotion)}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            lineHeight: 0,
            color: iconColor,
          }}
          aria-hidden="true"
        >
          <Icon size={22} stroke={active ? 2.1 : 1.75} aria-hidden="true" />
        </motion.span>
        <span>{label}</span>
      </motion.span>
    </motion.button>
  )
}
