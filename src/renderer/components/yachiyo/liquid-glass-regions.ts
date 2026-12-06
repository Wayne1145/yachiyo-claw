import { Capacitor } from '@capacitor/core'
import type { LiquidGlassQuality } from '@shared/types/settings'
import {
  clearNativeLiquidGlassRegions,
  MAX_NATIVE_LIQUID_GLASS_REGIONS,
  type NativeLiquidGlassCapabilities,
  type NativeLiquidGlassRegion,
  type NativeLiquidGlassRole,
  type NativeLiquidGlassShape,
  setNativeLiquidGlassRegions,
} from '@/platform/native/yachiyo_liquid_glass'
import { hasOpenAndroidPagerBlockingLayer } from './android-pager-gesture-lock'

export type NativeLiquidGlassAppearance = 'flow-glass' | 'moon-paper'

export interface NativeLiquidGlassTrackingEligibility {
  activeAppearance: NativeLiquidGlassAppearance
  quality: LiquidGlassQuality
  capabilities?: NativeLiquidGlassCapabilities | null
  isNativeAndroid?: boolean
}

export interface NativeLiquidGlassRegionTrackerOptions {
  root?: ParentNode | null
  documentRef?: Document
  windowRef?: Window
  suspended?: boolean
  transitioning?: boolean
  /** Delay (ms) before restoring native rims after viewport/IME resize settles. Default: 160ms. */
  viewportSettleMs?: number
  setRegions?: (regions: readonly NativeLiquidGlassRegion[]) => Promise<unknown>
  clearRegions?: () => Promise<unknown>
}

export interface NativeLiquidGlassRegionTracker {
  scheduleSync: () => void
  flushNow: () => void
  setSuspended: (suspended: boolean) => void
  setTransitioning: (transitioning: boolean) => void
  stop: () => void
}

const NATIVE_GLASS_REGIONS_ATTR = 'yachiyoNativeGlassRegions'
const DEFAULT_VIEWPORT_SETTLE_MS = 160
const MAX_UNSCALED_VIEWPORT_SCALE = 1.01

const EXTRA_BLOCKING_OVERLAY_SELECTOR = [
  '.yachiyo-adaptive-overlay',
  '.yachiyo-mobile-model-sheet',
  '.mantine-Modal-overlay',
  '.mantine-Drawer-overlay',
].join(',')

const PORTAL_OVERLAY_SELECTOR = [
  '.yachiyo-adaptive-overlay',
  '.yachiyo-mobile-model-sheet',
  '.mantine-Modal-root',
  '.mantine-Modal-overlay',
  '.mantine-Drawer-root',
  '.mantine-Drawer-overlay',
  '.mantine-Menu-dropdown',
  '.mantine-Popover-dropdown',
  '.mantine-Combobox-dropdown',
  '[role="dialog"]',
  '[role="menu"]',
  '[role="listbox"]',
].join(',')

const TRACKED_CHROME_SELECTOR = [
  '.yachiyo-bottom-nav-grid',
  '.yachiyo-mobile-header-drawer',
  '.yachiyo-mobile-conversation-tools',
  '.yachiyo-agent-disclosure',
  '.yachiyo-mobile-header .mantine-ActionIcon-root',
  '.yachiyo-interactive-header',
  '.yachiyo-interactive-header .mantine-ActionIcon-root',
  '.yachiyo-interactive-header .yachiyo-character-selector',
  '.yachiyo-interactive-header .yachiyo-interactive-llm-selector',
  '.yachiyo-interactive-header .yachiyo-interactive-mode-control',
  '.yachiyo-chat-composer-surface',
  '.yachiyo-task-composer-panel',
  '.yachiyo-shared-standard-chrome',
].join(',')

const WATCHED_SHELL_ATTRIBUTES = [
  'hidden',
  'inert',
  'aria-hidden',
  'data-active-tab',
  'data-shell-layout',
  'data-yachiyo-pager-gesture-lock',
]

const WATCHED_CHROME_ATTRIBUTES = [
  'class',
  'hidden',
  'inert',
  'aria-hidden',
  'data-active',
  'data-collapsed',
  'data-hidden',
  'data-state',
  'data-phase',
]

function isNativeAndroidRuntime(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
  } catch {
    return false
  }
}

export function isNativeLiquidGlassHardwareCapable(
  capabilities: NativeLiquidGlassCapabilities | null | undefined
): boolean {
  if (!capabilities) return false
  if (capabilities.tier !== 'HARDWARE_AGSL' && capabilities.tier !== 'HARDWARE_BLUR') return false
  return capabilities.supportsAgsl || capabilities.supportsRenderEffect
}

export function shouldTrackNativeLiquidGlassRegions(options: NativeLiquidGlassTrackingEligibility): boolean {
  const nativeAndroid = options.isNativeAndroid ?? isNativeAndroidRuntime()
  if (!nativeAndroid) return false
  if (options.activeAppearance !== 'flow-glass') return false
  if (options.quality === 'reduced') return false
  return isNativeLiquidGlassHardwareCapable(options.capabilities)
}

function quantizeHalfPx(value: number): number {
  return Math.round(value * 2) / 2
}

interface VisualViewportMetrics {
  width: number
  height: number
  offsetLeft: number
  offsetTop: number
  scale: number
}

function readVisualViewportMetrics(windowRef: Window | undefined): VisualViewportMetrics {
  const vv = windowRef?.visualViewport
  const width =
    vv && typeof vv.width === 'number' && Number.isFinite(vv.width) && vv.width > 0
      ? vv.width
      : windowRef?.innerWidth || 0
  const height =
    vv && typeof vv.height === 'number' && Number.isFinite(vv.height) && vv.height > 0
      ? vv.height
      : windowRef?.innerHeight || 0
  const offsetLeft = vv && typeof vv.offsetLeft === 'number' && Number.isFinite(vv.offsetLeft) ? vv.offsetLeft : 0
  const offsetTop = vv && typeof vv.offsetTop === 'number' && Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0
  const scale =
    vv && typeof vv.scale === 'number' && Number.isFinite(vv.scale) && vv.scale > 0 ? vv.scale : 1
  return { width, height, offsetLeft, offsetTop, scale }
}

function isTransparentColor(value: string | undefined): boolean {
  if (!value) return true
  const normalized = value.trim().toLowerCase()
  if (!normalized || normalized === 'transparent') return true
  const rgbaMatch = normalized.match(/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)$/)
  if (rgbaMatch) return Number.parseFloat(rgbaMatch[1]) <= 0.01
  return false
}

function parseComputedCornerRadiusPx(style: CSSStyleDeclaration | undefined): number | undefined {
  if (!style) return undefined
  const raw = style.borderTopLeftRadius || style.borderRadius
  if (!raw) return undefined
  const firstToken = raw.trim().split(/\s+/)[0]
  if (!firstToken) return undefined
  if (firstToken.endsWith('%')) {
    const pct = Number.parseFloat(firstToken)
    if (!Number.isFinite(pct) || pct <= 0) return undefined
    return pct >= 50 ? Number.POSITIVE_INFINITY : undefined
  }
  const parsed = Number.parseFloat(firstToken)
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  return parsed
}

function hasPaintedGlassSurface(element: Element, windowRef: Window | undefined): boolean {
  if (!windowRef || typeof windowRef.getComputedStyle !== 'function') return false
  const style = windowRef.getComputedStyle(element)
  const parsedRadius = parseComputedCornerRadiusPx(style)
  if (parsedRadius !== undefined && parsedRadius > 0) return true
  if (!isTransparentColor(style.backgroundColor)) return true
  if (style.backgroundImage && style.backgroundImage !== 'none') return true
  const backdrop =
    style.getPropertyValue('backdrop-filter') || style.getPropertyValue('-webkit-backdrop-filter')
  return Boolean(backdrop && backdrop !== 'none')
}

function hasHiddenOrInertAncestor(element: Element): boolean {
  let current: Element | null = element
  while (current) {
    if (
      current.hasAttribute('hidden') ||
      current.getAttribute('aria-hidden') === 'true' ||
      current.hasAttribute('inert') ||
      current.hasAttribute('data-hidden') ||
      current.getAttribute('data-state') === 'closed' ||
      current.classList.contains('yachiyo-main-tab-page-target')
    ) {
      return true
    }
    if ((current as HTMLElement).inert === true) return true
    if (
      current.classList.contains('yachiyo-shared-standard-chrome') &&
      current.getAttribute('data-active') === 'false'
    ) {
      return true
    }
    if (current instanceof HTMLElement && current.style.opacity !== '') {
      const inlineOpacity = Number.parseFloat(current.style.opacity)
      if (Number.isFinite(inlineOpacity) && inlineOpacity < 0.95) return true
    }
    current = current.parentElement
  }
  return false
}

interface VisibleElementMeasurement {
  left: number
  top: number
  width: number
  height: number
  style?: CSSStyleDeclaration
}

function isElementVisibleInViewport(
  element: Element,
  windowRef: Window | undefined,
  viewport: VisualViewportMetrics
): VisibleElementMeasurement | null {
  if (!element.isConnected) return null
  if (hasHiddenOrInertAncestor(element)) return null

  let style: CSSStyleDeclaration | undefined
  if (windowRef && typeof windowRef.getComputedStyle === 'function') {
    style = windowRef.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return null
    }
    if (style.opacity !== '') {
      const opacity = Number.parseFloat(style.opacity)
      if (Number.isFinite(opacity) && opacity < 0.95) return null
    }
  }

  const rect = element.getBoundingClientRect()
  if (
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width < 2 ||
    rect.height < 2
  ) {
    return null
  }

  // Convert layout-viewport coordinates into visible WebView visual-viewport CSS px so
  // IME panning or keyboard scroll offsets never drift the native specular rim overlay.
  const left = rect.left - viewport.offsetLeft
  const top = rect.top - viewport.offsetTop
  const right = left + rect.width
  const bottom = top + rect.height

  if (viewport.width > 0 && viewport.height > 0) {
    if (right <= 0 || bottom <= 0 || left >= viewport.width || top >= viewport.height) {
      return null
    }
  }

  return { left, top, width: rect.width, height: rect.height, style }
}

function resolveRegionGeometry(
  measured: VisibleElementMeasurement,
  defaultShape: NativeLiquidGlassShape,
  fallbackCornerRadiusPx?: number
): { shape: NativeLiquidGlassShape; cornerRadius: number } {
  const width = quantizeHalfPx(measured.width)
  const height = quantizeHalfPx(measured.height)
  const halfMin = quantizeHalfPx(Math.min(width, height) * 0.5)
  const parsedRadius = parseComputedCornerRadiusPx(measured.style)

  if (parsedRadius !== undefined) {
    if (parsedRadius >= halfMin - 0.5) {
      const shape: NativeLiquidGlassShape =
        defaultShape === 'circle' || Math.abs(width - height) <= 1.5 ? 'circle' : 'capsule'
      return { shape, cornerRadius: halfMin }
    }
    return {
      shape: 'rounded-rect',
      cornerRadius: quantizeHalfPx(Math.min(parsedRadius, halfMin)),
    }
  }

  if (defaultShape === 'capsule' || defaultShape === 'circle') {
    return { shape: defaultShape, cornerRadius: halfMin }
  }
  const fallback = fallbackCornerRadiusPx !== undefined ? Math.min(fallbackCornerRadiusPx, halfMin) : halfMin
  return { shape: 'rounded-rect', cornerRadius: quantizeHalfPx(fallback) }
}

export function hasBlockingLiquidGlassOverlay(root?: ParentNode | null, windowRef?: Window): boolean {
  const queryRoot = root ?? (typeof document === 'undefined' ? undefined : document)
  if (!queryRoot) return false
  if (hasOpenAndroidPagerBlockingLayer(queryRoot)) return true
  const viewport = readVisualViewportMetrics(windowRef)
  const extras = Array.from(queryRoot.querySelectorAll(EXTRA_BLOCKING_OVERLAY_SELECTOR))
  for (const element of extras) {
    if (isElementVisibleInViewport(element, windowRef, viewport)) return true
  }
  return false
}

export interface MeasuredLiquidGlassChrome {
  regions: NativeLiquidGlassRegion[]
  observedElements: Element[]
}

export function measureNativeLiquidGlassChrome(options?: {
  root?: ParentNode | null
  windowRef?: Window
  transitioning?: boolean
}): MeasuredLiquidGlassChrome {
  const root = options?.root ?? (typeof document === 'undefined' ? undefined : document)
  const windowRef = options?.windowRef ?? (typeof window === 'undefined' ? undefined : window)
  const transitioning = Boolean(options?.transitioning)
  if (!root) return { regions: [], observedElements: [] }

  const viewport = readVisualViewportMetrics(windowRef)
  // Suspend native unscaled overlay while the user is pinch-zoomed so rims never decouple.
  if (viewport.scale > MAX_UNSCALED_VIEWPORT_SCALE) {
    return { regions: [], observedElements: [] }
  }

  const regions: NativeLiquidGlassRegion[] = []
  const observedElements: Element[] = []
  const seenElements = new Set<Element>()
  const usedIds = new Set<string>()

  const trackElement = (element: Element | null | undefined) => {
    if (!element || seenElements.has(element)) return
    seenElements.add(element)
    observedElements.push(element)
  }

  const pushRegion = (
    element: Element,
    id: string,
    role: NativeLiquidGlassRole,
    defaultShape: NativeLiquidGlassShape,
    fallbackCornerRadiusPx?: number
  ): boolean => {
    trackElement(element)
    if (regions.length >= MAX_NATIVE_LIQUID_GLASS_REGIONS || usedIds.has(id)) return false
    const measured = isElementVisibleInViewport(element, windowRef, viewport)
    if (!measured) return false
    const { shape, cornerRadius } = resolveRegionGeometry(measured, defaultShape, fallbackCornerRadiusPx)
    usedIds.add(id)
    regions.push({
      id,
      x: quantizeHalfPx(measured.left),
      y: quantizeHalfPx(measured.top),
      width: quantizeHalfPx(measured.width),
      height: quantizeHalfPx(measured.height),
      cornerRadius,
      shape,
      role,
    })
    return true
  }

  // 1. Floating bottom navigation capsule (or landscape vertical rail) stays stationary during tab swipes.
  const navGrid = root.querySelector('.yachiyo-bottom-nav-grid')
  if (navGrid) {
    pushRegion(navGrid, 'nav', 'nav', 'capsule')
  }

  // During an active horizontal pager drag/settle, omit moving page-interior and cross-fading header regions
  // so native AGSL rims never lag behind GPU-translated tab content.
  if (transitioning) {
    return { regions, observedElements }
  }

  // 2. Floating header glass capsules inside .yachiyo-mobile-header-drawer.
  // In Flow Glass the drawer wrapper itself is transparent; measure the real floating glass pills inside it
  // and only treat .yachiyo-mobile-header-drawer itself as a capsule when explicitly styled as a glass surface.
  const headerDrawer = root.querySelector('.yachiyo-mobile-header-drawer')
  if (headerDrawer) trackElement(headerDrawer)
  const headerScope: ParentNode = headerDrawer ?? root

  let measuredInnerHeaderSurface = false

  const headerTools = headerScope.querySelector('.yachiyo-mobile-conversation-tools')
  if (headerTools && pushRegion(headerTools, 'header-tools', 'header', 'capsule')) {
    measuredInnerHeaderSurface = true
  }

  const agentDisclosure = headerScope.querySelector('.yachiyo-agent-disclosure')
  if (agentDisclosure && pushRegion(agentDisclosure, 'header-agent', 'header', 'rounded-rect', 22)) {
    measuredInnerHeaderSurface = true
  }

  const standaloneHeaderButtons = Array.from(
    headerScope.querySelectorAll('.yachiyo-mobile-header .mantine-ActionIcon-root')
  )
  let headerActionIndex = 0
  for (const button of standaloneHeaderButtons) {
    if (button.closest('.yachiyo-mobile-conversation-tools, .yachiyo-agent-disclosure')) continue
    if (pushRegion(button, `header-action-${headerActionIndex}`, 'control', 'circle')) {
      headerActionIndex += 1
      measuredInnerHeaderSurface = true
    }
  }

  const interactiveHeaderControls = Array.from(
    headerScope.querySelectorAll(
      '.yachiyo-interactive-header .mantine-ActionIcon-root, .yachiyo-interactive-header .yachiyo-character-selector, .yachiyo-interactive-header .yachiyo-interactive-llm-selector, .yachiyo-interactive-header .yachiyo-interactive-mode-control'
    )
  )
  let interactiveControlIndex = 0
  for (const control of interactiveHeaderControls) {
    const isCircle =
      control.classList.contains('mantine-ActionIcon-root') ||
      control.getAttribute('data-compact') === 'true'
    const role: NativeLiquidGlassRole = isCircle ? 'control' : 'header'
    const shape: NativeLiquidGlassShape = isCircle ? 'circle' : 'capsule'
    if (pushRegion(control, `header-interactive-${interactiveControlIndex}`, role, shape)) {
      interactiveControlIndex += 1
      measuredInnerHeaderSurface = true
    }
  }

  if (headerDrawer && !measuredInnerHeaderSurface && hasPaintedGlassSurface(headerDrawer, windowRef)) {
    pushRegion(headerDrawer, 'header', 'header', 'capsule')
  }

  // 3. Floating composer glass capsule (Agent task panel wraps a transparent inner chat composer surface).
  const taskComposerPanel = root.querySelector('.yachiyo-task-composer-panel')
  let measuredComposer = false
  if (taskComposerPanel && pushRegion(taskComposerPanel, 'composer', 'composer', 'rounded-rect', 28)) {
    measuredComposer = true
  }

  if (!measuredComposer) {
    const chatComposers = Array.from(root.querySelectorAll('.yachiyo-chat-composer-surface'))
    for (const composer of chatComposers) {
      if (composer.closest('.yachiyo-task-composer-panel')) continue
      if (pushRegion(composer, 'composer', 'composer', 'capsule', 28)) break
    }
  }

  return { regions, observedElements }
}

export function serializeNativeLiquidGlassRegions(regions: readonly NativeLiquidGlassRegion[]): string {
  if (regions.length === 0) return ''
  return regions
    .map(
      (region) =>
        `${region.id}|${region.x}|${region.y}|${region.width}|${region.height}|${region.cornerRadius}|${region.shape}|${region.role ?? ''}`
    )
    .join(';')
}

function nodeMatchesSelectorTree(node: Node, selector: string): boolean {
  if (!(node instanceof Element)) return false
  if (node.matches(selector)) return true
  return node.childElementCount > 0 && node.querySelector(selector) !== null
}

function mutationsMatchSelector(mutations: readonly MutationRecord[], selector: string): boolean {
  for (const mutation of mutations) {
    if (mutation.type === 'attributes') {
      if (mutation.target instanceof Element && mutation.target.matches(selector)) {
        return true
      }
      continue
    }
    if (mutation.type === 'childList') {
      for (const added of Array.from(mutation.addedNodes)) {
        if (nodeMatchesSelectorTree(added, selector)) return true
      }
      for (const removed of Array.from(mutation.removedNodes)) {
        if (nodeMatchesSelectorTree(removed, selector)) return true
      }
    }
  }
  return false
}

export function setNativeLiquidGlassRegionsActiveAttribute(doc: Document | undefined, active: boolean): void {
  const rootEl = doc?.documentElement
  if (!rootEl) return
  if (active) {
    if (rootEl.dataset[NATIVE_GLASS_REGIONS_ATTR] !== 'active') {
      rootEl.dataset[NATIVE_GLASS_REGIONS_ATTR] = 'active'
    }
  } else if (rootEl.dataset[NATIVE_GLASS_REGIONS_ATTR] !== undefined) {
    delete rootEl.dataset[NATIVE_GLASS_REGIONS_ATTR]
  }
}

export function createNativeLiquidGlassRegionTracker(
  options: NativeLiquidGlassRegionTrackerOptions = {}
): NativeLiquidGlassRegionTracker {
  const doc = options.documentRef ?? (typeof document === 'undefined' ? undefined : document)
  const win = options.windowRef ?? (typeof window === 'undefined' ? undefined : window)
  const setRegionsFn = options.setRegions ?? setNativeLiquidGlassRegions
  const clearRegionsFn = options.clearRegions ?? clearNativeLiquidGlassRegions
  const viewportSettleMs =
    typeof options.viewportSettleMs === 'number' && Number.isFinite(options.viewportSettleMs)
      ? Math.max(0, options.viewportSettleMs)
      : DEFAULT_VIEWPORT_SETTLE_MS

  let disposed = false
  let suspended = Boolean(options.suspended)
  let transitioning = Boolean(options.transitioning)
  let viewportAnimating = false
  let rafId: number | null = null
  let settleTimerId: ReturnType<typeof setTimeout> | null = null
  let lastSignature = ''
  let hasActiveNativeRegions = false

  const observedResizeElements = new Set<Element>()
  const observedChromeContainers = new Set<Element>()

  const resolveRoot = (): ParentNode | null => {
    if (options.root) return options.root
    if (!doc) return null
    return doc.querySelector('.yachiyo-mobile-shell') ?? doc.body ?? doc.documentElement
  }

  const cancelPendingRaf = () => {
    if (rafId !== null && win && typeof win.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(rafId)
      rafId = null
    }
  }

  const cancelSettleTimer = () => {
    if (settleTimerId !== null) {
      clearTimeout(settleTimerId)
      settleTimerId = null
    }
  }

  const clearIfNeeded = (force = false) => {
    setNativeLiquidGlassRegionsActiveAttribute(doc, false)
    if (!force && !hasActiveNativeRegions && lastSignature === '') return
    lastSignature = ''
    hasActiveNativeRegions = false
    void Promise.resolve(clearRegionsFn()).catch(() => undefined)
  }

  let resizeObserver: ResizeObserver | undefined
  const syncResizeObservations = (elements: readonly Element[]) => {
    if (!resizeObserver) return
    const nextSet = new Set(elements)
    const rootEl = resolveRoot()
    if (rootEl instanceof Element) nextSet.add(rootEl)

    for (const existing of observedResizeElements) {
      if (!nextSet.has(existing)) {
        resizeObserver.unobserve(existing)
        observedResizeElements.delete(existing)
      }
    }
    for (const next of nextSet) {
      if (!observedResizeElements.has(next)) {
        resizeObserver.observe(next)
        observedResizeElements.add(next)
      }
    }
  }

  // Scoped MutationObservers: NEVER attach a subtree observer to document.body, .yachiyo-mobile-content,
  // .yachiyo-message-list, or .msg-content so 80 tok/s LLM streaming emits zero DOM mutation callbacks.
  let portalObserver: MutationObserver | undefined
  let shellObserver: MutationObserver | undefined
  let chromeSubtreeObserver: MutationObserver | undefined

  const syncChromeSubtreeObservers = (root: ParentNode | null) => {
    if (!chromeSubtreeObserver || !root) return
    const nextContainers = new Set<Element>()
    const headerDrawer = root.querySelector('.yachiyo-mobile-header-drawer')
    if (headerDrawer) nextContainers.add(headerDrawer)
    const bottomNav = root.querySelector('.yachiyo-bottom-nav')
    if (bottomNav) nextContainers.add(bottomNav)
    const composerDock = root.querySelector('.yachiyo-chat-composer-wrapper, .yachiyo-task-composer')
    if (composerDock) nextContainers.add(composerDock)

    let changed = nextContainers.size !== observedChromeContainers.size
    if (!changed) {
      for (const el of nextContainers) {
        if (!observedChromeContainers.has(el)) {
          changed = true
          break
        }
      }
    }
    if (!changed) return

    chromeSubtreeObserver.disconnect()
    observedChromeContainers.clear()
    for (const container of nextContainers) {
      chromeSubtreeObserver.observe(container, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: WATCHED_CHROME_ATTRIBUTES,
      })
      observedChromeContainers.add(container)
    }
  }

  const flushNow = () => {
    cancelPendingRaf()
    if (disposed) return

    if (suspended || viewportAnimating || doc?.hidden || hasBlockingLiquidGlassOverlay(doc, win)) {
      clearIfNeeded(false)
      return
    }

    const root = resolveRoot()
    syncChromeSubtreeObservers(root)

    const { regions, observedElements } = measureNativeLiquidGlassChrome({
      root,
      windowRef: win,
      transitioning,
    })
    syncResizeObservations(observedElements)

    const nextSignature = serializeNativeLiquidGlassRegions(regions)
    if (nextSignature === lastSignature) return

    if (regions.length === 0) {
      clearIfNeeded(false)
      return
    }

    lastSignature = nextSignature
    hasActiveNativeRegions = true
    setNativeLiquidGlassRegionsActiveAttribute(doc, true)
    void Promise.resolve(setRegionsFn(regions)).catch(() => undefined)
  }

  const scheduleSync = () => {
    if (disposed || viewportAnimating || rafId !== null) return
    if (win && typeof win.requestAnimationFrame === 'function') {
      rafId = win.requestAnimationFrame(() => {
        rafId = null
        flushNow()
      })
    } else {
      flushNow()
    }
  }

  // During active IME/viewport resize or scroll animations, immediately hide the native overlay so
  // WebView CSS bevels stay frame-locked without 1-3 frame bridge detachment lag, then restore once settled.
  const onViewportMotion = () => {
    if (disposed) return
    if (viewportSettleMs <= 0) {
      scheduleSync()
      return
    }
    viewportAnimating = true
    cancelPendingRaf()
    clearIfNeeded(false)
    cancelSettleTimer()
    settleTimerId = setTimeout(() => {
      settleTimerId = null
      if (disposed) return
      viewportAnimating = false
      scheduleSync()
    }, viewportSettleMs)
  }

  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      scheduleSync()
    })
  }

  if (typeof MutationObserver !== 'undefined') {
    const portalHost = doc?.body ?? doc?.documentElement
    if (portalHost) {
      portalObserver = new MutationObserver((mutations) => {
        if (mutationsMatchSelector(mutations, PORTAL_OVERLAY_SELECTOR)) {
          scheduleSync()
        }
      })
      portalObserver.observe(portalHost, {
        childList: true,
        subtree: false,
      })
    }

    const shellRoot = resolveRoot()
    if (shellRoot instanceof Element) {
      shellObserver = new MutationObserver(() => {
        scheduleSync()
      })
      shellObserver.observe(shellRoot, {
        childList: true,
        subtree: false,
        attributes: true,
        attributeFilter: WATCHED_SHELL_ATTRIBUTES,
      })
    }

    chromeSubtreeObserver = new MutationObserver((mutations) => {
      if (mutationsMatchSelector(mutations, TRACKED_CHROME_SELECTOR)) {
        scheduleSync()
      }
    })
    syncChromeSubtreeObservers(shellRoot)
  }

  const onVisibilityChange = () => {
    if (doc?.hidden) {
      cancelPendingRaf()
      cancelSettleTimer()
      viewportAnimating = false
      clearIfNeeded(false)
    } else {
      scheduleSync()
    }
  }

  win?.addEventListener('resize', onViewportMotion, { passive: true })
  win?.addEventListener('orientationchange', onViewportMotion, { passive: true })
  win?.visualViewport?.addEventListener('resize', onViewportMotion)
  win?.visualViewport?.addEventListener('scroll', onViewportMotion)
  doc?.addEventListener('visibilitychange', onVisibilityChange)

  scheduleSync()

  return {
    scheduleSync,
    flushNow,
    setSuspended(nextSuspended: boolean) {
      if (disposed || suspended === nextSuspended) return
      suspended = nextSuspended
      if (suspended) {
        cancelPendingRaf()
        clearIfNeeded(false)
      } else {
        scheduleSync()
      }
    },
    setTransitioning(nextTransitioning: boolean) {
      if (disposed || transitioning === nextTransitioning) return
      transitioning = nextTransitioning
      scheduleSync()
    },
    stop() {
      if (disposed) return
      disposed = true
      cancelPendingRaf()
      cancelSettleTimer()
      viewportAnimating = false
      resizeObserver?.disconnect()
      observedResizeElements.clear()
      portalObserver?.disconnect()
      shellObserver?.disconnect()
      chromeSubtreeObserver?.disconnect()
      observedChromeContainers.clear()
      win?.removeEventListener('resize', onViewportMotion)
      win?.removeEventListener('orientationchange', onViewportMotion)
      win?.visualViewport?.removeEventListener('resize', onViewportMotion)
      win?.visualViewport?.removeEventListener('scroll', onViewportMotion)
      doc?.removeEventListener('visibilitychange', onVisibilityChange)
      clearIfNeeded(true)
    },
  }
}
