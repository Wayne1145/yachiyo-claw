import { motion, type MotionValue, useMotionValue, useReducedMotion, useTransform } from 'framer-motion'
import { type CSSProperties, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { getAndroidShellTabs, type AndroidShellTab } from '@/mobile/android-app-shell'
import { useSettingsStore } from '@/stores/settingsStore'

type BottomNavigationStyle = CSSProperties & {
  '--yachiyo-tab-count': number
}

interface BottomNavigationTransition {
  sourceIndex: number
  targetIndex: number
  progress: MotionValue<number>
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
  const fallbackPresentationIndex = useMotionValue(activeIndex)
  const resolvedPresentationIndex = presentationIndex ?? fallbackPresentationIndex
  useEffect(() => {
    if (!presentationIndex) fallbackPresentationIndex.set(activeIndex)
  }, [activeIndex, fallbackPresentationIndex, presentationIndex])
  const direction = i18n.dir() === 'rtl' ? -1 : 1
  const lensPosition = (index: number) =>
    vertical ? `translate3d(0, ${index * 100}%, 0)` : `translate3d(${index * direction * 100}%, 0, 0)`
  const lensTransform = useTransform(resolvedPresentationIndex, lensPosition)
  const reducedLensTransform = lensPosition(Math.max(0, activeIndex))
  const fallbackTransitionProgress = useMotionValue(0)
  const lensSwellTransform = useTransform(transition?.progress ?? fallbackTransitionProgress, (progress) => {
    if (!transition || shouldReduceMotion) return 'scale3d(1, 1, 1)'
    const bell = Math.sin(Math.max(0, Math.min(1, progress)) * Math.PI)
    const primaryScale = 1 + 0.09 * bell
    const crossScale = 1 + 0.05 * bell
    return vertical
      ? `scale3d(${crossScale.toFixed(4)}, ${primaryScale.toFixed(4)}, 1)`
      : `scale3d(${primaryScale.toFixed(4)}, ${crossScale.toFixed(4)}, 1)`
  })
  const style: BottomNavigationStyle = {
    '--yachiyo-tab-count': Math.max(1, items.length),
  }
  return (
    <nav
      className="yachiyo-bottom-nav"
      data-transitioning={transition ? 'true' : 'false'}
      aria-label={String(t('主导航'))}
    >
      <div className="yachiyo-bottom-nav-grid" style={style}>
        <motion.span
          className="yachiyo-bottom-nav-lens"
          style={{ transform: shouldReduceMotion ? reducedLensTransform : lensTransform }}
          aria-hidden="true"
          hidden={activeIndex < 0}
        >
          {/* Translate the frame without distorting corner radii; apply liquid gel swell only during live motion. */}
          {shouldReduceMotion ? (
            <span className="yachiyo-bottom-nav-lens-inner" />
          ) : (
            <motion.span
              className="yachiyo-bottom-nav-lens-inner"
              style={transition ? { transform: lensSwellTransform } : undefined}
            />
          )}
        </motion.span>
        {items.map((item, index) => (
          <AndroidBottomNavigationItem
            key={item.id}
            item={item}
            index={index}
            active={activeTab === item.id}
            label={String(t(item.label))}
            transition={transition}
            reducedMotion={shouldReduceMotion}
            onChange={onChange}
          />
        ))}
      </div>
    </nav>
  )
}

function AndroidBottomNavigationItem({
  item,
  index,
  active,
  label,
  transition,
  reducedMotion,
  onChange,
}: {
  item: ReturnType<typeof getAndroidShellTabs>[number]
  index: number
  active: boolean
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
    () => typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('color', 'color-mix(in srgb, #000 50%, #fff)'),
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
    <button
      type="button"
      className="yachiyo-bottom-nav-item"
      data-active={active ? 'true' : 'false'}
      aria-current={active ? 'page' : undefined}
      onClick={() => onChange(item.id)}
    >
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
    </button>
  )
}
