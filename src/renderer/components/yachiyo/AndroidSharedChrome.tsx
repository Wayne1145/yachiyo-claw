import { motion, useMotionValue, useReducedMotion, useTransform } from 'framer-motion'
import { createContext, type ReactNode, useContext, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { AndroidTabTransitionSnapshot } from './AndroidMainTabPager'
import { useAndroidPagerPagePresentation } from './android-pager-page-presentation'

const AndroidSharedChromeHostContext = createContext<HTMLElement | null>(null)

export function AndroidSharedChromeHostProvider({ host, children }: { host: HTMLElement | null; children: ReactNode }) {
  return <AndroidSharedChromeHostContext.Provider value={host}>{children}</AndroidSharedChromeHostContext.Provider>
}

export function AndroidInteractiveChrome({ children }: { children: ReactNode }) {
  const host = useContext(AndroidSharedChromeHostContext)
  const presentation = useAndroidPagerPagePresentation()
  const reducedMotion = useReducedMotion()
  const headerRef = useRef<HTMLElement | null>(null)
  const fallbackProgress = useMotionValue(0)
  const progress = presentation.progress ?? fallbackProgress
  const opacity = useTransform(progress, (value) => (presentation.role === 'target' ? value : 1 - value))
  const transform = useTransform(progress, (value) => {
    if (reducedMotion || !presentation.transitioning) return 'translate3d(0, 0, 0)'
    const distance = presentation.role === 'target' ? (1 - value) * 10 : -value * 10
    return `translate3d(${presentation.direction * distance}px, 0, 0)`
  })

  useLayoutEffect(() => {
    const node = headerRef.current
    if (!node) return
    node.inert = false
    if (!presentation.transitioning) {
      node.style.opacity = '1'
      node.style.transform = 'none'
    }
  }, [presentation.transitioning])

  // Pager previews are visual-only. A second portaled toolbar can leave an invisible
  // hit-test layer in Android WebView after a transition, so only the source owns chrome.
  if (presentation.role === 'target') return null

  const chrome = (
    <motion.header
      className="yachiyo-interactive-header"
      data-shared-chrome-layer={presentation.role}
      data-yachiyo-tab-swipe="block"
      aria-hidden={undefined}
      ref={(node) => {
        headerRef.current = node
        if (node) node.inert = false
      }}
      style={{
        opacity: presentation.transitioning ? opacity : 1,
        transform: presentation.transitioning ? transform : 'none',
        pointerEvents: 'auto',
      }}
    >
      {children}
    </motion.header>
  )

  return host ? createPortal(chrome, host) : chrome
}

export function AndroidStandardChromeLayer({
  activeInteractive,
  transition,
  children,
}: {
  activeInteractive: boolean
  transition?: AndroidTabTransitionSnapshot
  children: ReactNode
}) {
  const reducedMotion = useReducedMotion()
  const layerRef = useRef<HTMLDivElement | null>(null)
  const fallbackProgress = useMotionValue(0)
  const progress = transition?.progress ?? fallbackProgress
  const sourceInteractive = transition?.sourceId === 'interactive'
  const targetInteractive = transition?.targetId === 'interactive'
  const crossesInteractive = Boolean(sourceInteractive || targetInteractive)
  const opacity = useTransform(progress, (value) => {
    if (!transition) return activeInteractive ? 0 : 1
    if (sourceInteractive) return value
    if (targetInteractive) return 1 - value
    return 1
  })
  const transform = useTransform(progress, (value) => {
    if (reducedMotion || !transition || !crossesInteractive) return 'translate3d(0, 0, 0)'
    const distance = sourceInteractive ? (1 - value) * 10 : -value * 10
    return `translate3d(${transition.direction * distance}px, 0, 0)`
  })

  useLayoutEffect(() => {
    const node = layerRef.current
    if (!node) return
    node.inert = activeInteractive
    if (!transition) {
      node.style.opacity = activeInteractive ? '0' : '1'
      node.style.transform = 'none'
    }
  }, [activeInteractive, transition])

  return (
    <motion.div
      className="yachiyo-shared-standard-chrome"
      data-active={activeInteractive ? 'false' : 'true'}
      aria-hidden={activeInteractive || undefined}
      ref={(node) => {
        layerRef.current = node
        if (node) node.inert = activeInteractive
      }}
      style={{
        opacity: transition ? opacity : activeInteractive ? 0 : 1,
        transform: transition ? transform : 'none',
        pointerEvents: activeInteractive || crossesInteractive ? 'none' : 'auto',
      }}
    >
      {children}
    </motion.div>
  )
}
