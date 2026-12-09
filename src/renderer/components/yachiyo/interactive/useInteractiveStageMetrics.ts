import { type RefObject, useEffect, useState } from 'react'
import type { AndroidTabPageActivity } from '../android-tab-page-activity'

const MIN_STAGE_HEIGHT_PX = 180

export interface InteractiveStageMetrics {
  topInset: number
  bottomInset: number
}

/**
 * Measures the portal-mounted top header and bottom composer dock into CSS custom properties
 * (--interactive-stage-top / --interactive-stage-bottom), retrying via MutationObserver + rAF
 * if the shared header Portal mounts after frame 0.
 */
export function useInteractiveStageMetrics(
  pageRef: RefObject<HTMLElement | null>,
  controlsRef: RefObject<HTMLElement | null>,
  activity: AndroidTabPageActivity,
  controlsHidden = false
): InteractiveStageMetrics {
  const [metrics, setMetrics] = useState<InteractiveStageMetrics>({ topInset: 76, bottomInset: 0 })

  useEffect(() => {
    if (activity === 'inactive') return
    const page = pageRef.current
    const controls = controlsRef.current
    if (!page || !controls || typeof ResizeObserver === 'undefined') return

    let disposed = false
    let observedHeader: Element | null = null
    let rafId = 0

    const measure = () => {
      const header = observedHeader || document.querySelector('.yachiyo-interactive-header')
      const bounds = page.getBoundingClientRect()
      if (!(bounds.width > 0) || !(bounds.height > 0)) return
      let top = header ? Math.max(0, header.getBoundingClientRect().bottom - bounds.top) + 12 : 76
      const controlsRect = controlsHidden ? undefined : controls.getBoundingClientRect()
      let bottom =
        controlsRect && controlsRect.height > 0 ? Math.max(0, bounds.bottom - controlsRect.top) + 12 : 12
      const minStageHeight = Math.min(MIN_STAGE_HEIGHT_PX, Math.floor(bounds.height * 0.45))
      const maxInsetTotal = Math.max(0, bounds.height - minStageHeight)
      if (top + bottom > maxInsetTotal) {
        bottom = Math.max(0, maxInsetTotal - top)
        if (top > maxInsetTotal) {
          top = maxInsetTotal
          bottom = 0
        }
      }
      const roundedTop = Math.round(top)
      const roundedBottom = Math.round(bottom)
      page.style.setProperty('--interactive-stage-top', `${roundedTop}px`)
      page.style.setProperty('--interactive-stage-bottom', `${roundedBottom}px`)
      setMetrics((prev) =>
        prev.topInset === roundedTop && prev.bottomInset === roundedBottom
          ? prev
          : { topInset: roundedTop, bottomInset: roundedBottom }
      )
    }

    const observer = new ResizeObserver(measure)
    observer.observe(page)
    observer.observe(controls)

    let mutationObserver: MutationObserver | undefined
    const attachHeaderIfMounted = (): boolean => {
      if (disposed || observedHeader) return Boolean(observedHeader)
      const header = document.querySelector('.yachiyo-interactive-header')
      if (!header) return false
      observedHeader = header
      observer.observe(header)
      mutationObserver?.disconnect()
      mutationObserver = undefined
      measure()
      return true
    }

    if (!attachHeaderIfMounted()) {
      measure()
      if (typeof MutationObserver !== 'undefined') {
        const portalHost = document.querySelector('.yachiyo-shared-interactive-chrome-host') || document.body
        mutationObserver = new MutationObserver(() => {
          attachHeaderIfMounted()
        })
        mutationObserver.observe(portalHost, { childList: true, subtree: true })
      }
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          attachHeaderIfMounted()
        })
      }
    } else {
      measure()
    }

    return () => {
      disposed = true
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      mutationObserver?.disconnect()
      observer.disconnect()
    }
  }, [activity, controlsHidden, controlsRef, pageRef])

  return metrics
}
