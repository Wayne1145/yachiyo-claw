import { Capacitor, type PluginListenerHandle } from '@capacitor/core'
import type { LiquidGlassQuality } from '@shared/types/settings'
import {
  clearNativeLiquidGlassRegions,
  MAX_NATIVE_LIQUID_GLASS_REGIONS,
  type NativeLiquidGlassCapabilities,
  type NativeLiquidGlassRegion,
  type NativeLiquidGlassRegionsResult,
  type NativeLiquidGlassRole,
  type NativeLiquidGlassShape,
  type NativeLiquidGlassStateEvent,
  onNativeLiquidGlassStateChanged,
  setNativeLiquidGlassRegions,
} from '@/platform/native/yachiyo_liquid_glass'

export const YACHIYO_RUBBERBAND_STATE_EVENT = 'yachiyo:rubberband-state'

export interface YachiyoRubberBandStateDetail {
  bouncing: boolean
}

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
  /** Delay (ms) before restoring native rims after viewport/IME resize settles. Default: 300ms. */
  viewportSettleMs?: number
  /** Delay (ms) before restoring scroll-coupled focus card rims after page scroll settles. Default: 140ms. */
  scrollSettleMs?: number
  setRegions?: (regions: readonly NativeLiquidGlassRegion[]) => Promise<unknown>
  clearRegions?: () => Promise<unknown>
  onStateChanged?: (listener: (event: NativeLiquidGlassStateEvent) => void) => Promise<PluginListenerHandle>
}

export interface NativeLiquidGlassRegionTracker {
  scheduleSync: () => void
  flushNow: () => void
  setSuspended: (suspended: boolean) => void
  setTransitioning: (transitioning: boolean) => void
  setScrollBouncing: (bouncing: boolean) => void
  stop: () => void
}

const NATIVE_GLASS_REGIONS_ATTR = 'yachiyoNativeGlassRegions'
const RUBBERBAND_CONTAINER_ATTR = 'data-yachiyo-rubberband-container'
const DEFAULT_VIEWPORT_SETTLE_MS = 300
const DEFAULT_SCROLL_SETTLE_MS = 140
const MAX_UNSCALED_VIEWPORT_SCALE = 1.01
const VIEWPORT_MOTION_EPSILON_PX = 1.0
const VIEWPORT_SCALE_EPSILON = 0.01
const CONTENT_SCROLL_EPSILON_PX = 1.0
const MAX_SCROLL_COUPLED_FOCUS_REGIONS = 6
const MIN_FOCUS_CARD_SIZE_PX = 24

const BLOCKING_OVERLAY_SELECTOR = [
  '[data-yachiyo-pager-gesture-lock="true"]',
  '[data-menu-dropdown]',
  '[data-rmiz-modal-overlay]',
  '[data-vaul-drawer]',
  '.yachiyo-adaptive-overlay',
  '.yachiyo-mobile-model-sheet',
  '.mantine-Menu-dropdown',
  '.mantine-Popover-dropdown',
  '.mantine-Combobox-dropdown',
  '.mantine-Modal-root',
  '.mantine-Modal-overlay',
  '.mantine-Drawer-root',
  '.mantine-Drawer-overlay',
  '[role="dialog"]',
  '[role="listbox"]',
  '[role="menu"]',
].join(',')

const PORTAL_OVERLAY_SELECTOR = [
  '[data-yachiyo-glass-surface="popover"]',
  '[data-vaul-drawer]',
  '[data-menu-dropdown]',
  '[data-rmiz-modal-overlay]',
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

const WATCHED_PORTAL_ATTRIBUTES = ['hidden', 'inert', 'aria-hidden', 'data-hidden', 'data-state', 'data-open', 'style', 'class']
const IGNORED_PORTAL_HOST_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'NOSCRIPT', 'META', 'TEMPLATE'])

const TRACKED_CHROME_SELECTOR = [
  '[data-yachiyo-glass-surface]',
  '[data-glass="chrome"]',
  '.yachiyo-bottom-nav-grid',
  '.yachiyo-mobile-header-drawer',
  '.yachiyo-mobile-conversation-tools',
  '.yachiyo-agent-disclosure',
  '.yachiyo-agent-header-controls',
  '.yachiyo-mobile-header .mantine-ActionIcon-root',
  '.yachiyo-interactive-header',
  '.yachiyo-interactive-header .mantine-ActionIcon-root',
  '.yachiyo-interactive-header .yachiyo-interactive-title',
  '.yachiyo-interactive-header .yachiyo-character-selector',
  '.yachiyo-interactive-header .yachiyo-interactive-llm-selector',
  '.yachiyo-interactive-header .yachiyo-interactive-mode-control',
  '.yachiyo-interactive-controls',
  '.yachiyo-interactive-mode-control',
  '.yachiyo-interactive-model-shortcut',
  '.yachiyo-interactive-round-button',
  '.yachiyo-interactive-keyboard-input',
  '.yachiyo-realtime-console',
  '.yachiyo-live2d-action-hud',
  '.yachiyo-live2d-action-toggle',
  '.yachiyo-live2d-action-tray',
  '.yachiyo-live2d-move-panel',
  '.yachiyo-live-transcript',
  '.yachiyo-interactive-notice',
  '.yachiyo-chat-composer-surface',
  '.mobile-input-box',
  '.yachiyo-task-composer-panel',
  '.yachiyo-scroll-to-bottom',
  '.yachiyo-scroll-jump-pill',
  '.coding-fallback-header',
  '.coding-workspace-segmented',
  '.coding-sub-segmented',
  '.coding-symbol-bar',
  '.coding-preview-toolbar',
  '.coding-composer-shell',
  '.coding-stream-status',
  '.yachiyo-shared-standard-chrome',
].join(',')

const CHROME_SUBTREE_CONTAINER_SELECTOR = [
  '.yachiyo-mobile-header-drawer',
  '.yachiyo-bottom-nav',
  '.yachiyo-chat-composer-wrapper',
  '.yachiyo-task-composer',
  '.yachiyo-interactive-controls',
  '.yachiyo-live2d-action-hud',
  '.coding-fallback-header',
  '.coding-workspace-tabbar-wrap',
  '.coding-symbol-bar',
  '.coding-preview-toolbar',
  '.coding-composer-shell',
].join(',')

const STATIONARY_CHROME_ANCESTOR_SELECTOR = [
  '.yachiyo-bottom-nav',
  '.yachiyo-mobile-header-drawer',
  '.yachiyo-chat-composer-wrapper',
  '.yachiyo-task-composer',
  '.yachiyo-interactive-controls',
  '.yachiyo-live2d-action-hud',
  '.yachiyo-live2d-move-panel',
  '.yachiyo-scroll-to-bottom',
  '.yachiyo-scroll-jump-pill',
  '.coding-symbol-bar',
  '.coding-composer-shell',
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
  'data-open',
  'data-expanded',
  'data-state',
  'data-phase',
  'data-glass',
  'data-yachiyo-glass-surface',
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

interface RectBox {
  left: number
  top: number
  right: number
  bottom: number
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

interface MeasureFrameCache {
  readonly canReadStyle: boolean
  getStyle: (element: Element) => CSSStyleDeclaration | undefined
  getRect: (element: Element) => DOMRect
  hasHiddenOrInertAncestor: (element: Element) => boolean
  isInScrollableFlow: (element: Element) => boolean
}

function isSelfHiddenOrInert(element: Element): boolean {
  if (
    element.hasAttribute('hidden') ||
    element.getAttribute('aria-hidden') === 'true' ||
    element.hasAttribute('inert') ||
    element.hasAttribute('data-hidden') ||
    element.getAttribute('data-state') === 'closed' ||
    element.classList.contains('yachiyo-main-tab-page-target')
  ) {
    return true
  }
  if ((element as HTMLElement).inert === true) return true
  if (
    element.classList.contains('yachiyo-shared-standard-chrome') &&
    element.getAttribute('data-active') === 'false'
  ) {
    return true
  }
  if (element instanceof HTMLElement && element.style.opacity !== '') {
    const inlineOpacity = Number.parseFloat(element.style.opacity)
    if (Number.isFinite(inlineOpacity) && inlineOpacity < 0.95) return true
  }
  return false
}

function createMeasureFrameCache(windowRef: Window | undefined): MeasureFrameCache {
  const canReadStyle = Boolean(windowRef && typeof windowRef.getComputedStyle === 'function')
  const styleCache = new Map<Element, CSSStyleDeclaration | undefined>()
  const rectCache = new Map<Element, DOMRect>()
  const hiddenAncestorCache = new Map<Element, boolean>()
  const scrollableFlowCache = new Map<Element, boolean>()

  const getStyle = (element: Element): CSSStyleDeclaration | undefined => {
    if (!canReadStyle || !windowRef) return undefined
    if (styleCache.has(element)) return styleCache.get(element)
    const computed = windowRef.getComputedStyle(element)
    styleCache.set(element, computed)
    return computed
  }

  const getRect = (element: Element): DOMRect => {
    const cached = rectCache.get(element)
    if (cached) return cached
    const rect = element.getBoundingClientRect()
    rectCache.set(element, rect)
    return rect
  }

  const hasHiddenOrInertAncestor = (element: Element): boolean => {
    const chain: Element[] = []
    let current: Element | null = element
    let result = false
    while (current) {
      const cached = hiddenAncestorCache.get(current)
      if (cached !== undefined) {
        result = cached
        break
      }
      if (isSelfHiddenOrInert(current)) {
        hiddenAncestorCache.set(current, true)
        result = true
        break
      }
      chain.push(current)
      current = current.parentElement
    }
    for (const node of chain) {
      hiddenAncestorCache.set(node, result)
    }
    return result
  }

  const isInScrollableFlow = (element: Element): boolean => {
    const cached = scrollableFlowCache.get(element)
    if (cached !== undefined) return cached
    let result = false
    if (!element.closest(STATIONARY_CHROME_ANCESTOR_SELECTOR)) {
      const ownStyle = canReadStyle ? getStyle(element) : undefined
      if (!ownStyle || ownStyle.position !== 'fixed') {
        let ancestor = element.parentElement
        while (ancestor && !ancestor.classList.contains('yachiyo-mobile-shell')) {
          // Any container participating in Apple-style GPU translate3d rubber-banding (including
          // short `alwaysBounceVertical` pages where scrollHeight <= clientHeight) moves its
          // descendants during bounce and must treat them as scroll-coupled.
          if (
            ancestor.hasAttribute(RUBBERBAND_CONTAINER_ATTR) &&
            ancestor.getAttribute(RUBBERBAND_CONTAINER_ATTR) !== 'false'
          ) {
            result = true
            break
          }
          const style = canReadStyle ? getStyle(ancestor) : undefined
          if (style?.position === 'fixed') break
          if (style) {
            const scrollableY = style.overflowY === 'auto' || style.overflowY === 'scroll'
            const scrollableX = style.overflowX === 'auto' || style.overflowX === 'scroll'
            if (
              (scrollableY && ancestor.scrollHeight > ancestor.clientHeight + 1) ||
              (scrollableX && ancestor.scrollWidth > ancestor.clientWidth + 1)
            ) {
              result = true
              break
            }
          }
          ancestor = ancestor.parentElement
        }
      }
    }
    scrollableFlowCache.set(element, result)
    return result
  }

  return {
    canReadStyle,
    getStyle,
    getRect,
    hasHiddenOrInertAncestor,
    isInScrollableFlow,
  }
}

function hasPaintedGlassSurface(element: Element, frameCache: MeasureFrameCache): boolean {
  const style = frameCache.getStyle(element)
  if (!style) return false
  const parsedRadius = parseComputedCornerRadiusPx(style)
  if (parsedRadius !== undefined && parsedRadius > 0) return true
  if (!isTransparentColor(style.backgroundColor)) return true
  if (style.backgroundImage && style.backgroundImage !== 'none') return true
  const backdrop =
    style.getPropertyValue('backdrop-filter') || style.getPropertyValue('-webkit-backdrop-filter')
  return Boolean(backdrop && backdrop !== 'none')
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
  frameCache: MeasureFrameCache,
  viewport: VisualViewportMetrics,
  minDimensionPx = 2
): VisibleElementMeasurement | null {
  if (!element.isConnected) return null
  if (frameCache.hasHiddenOrInertAncestor(element)) return null

  const style = frameCache.getStyle(element)
  if (style) {
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return null
    }
    if (style.opacity !== '') {
      const opacity = Number.parseFloat(style.opacity)
      if (Number.isFinite(opacity) && opacity < 0.95) return null
    }
  }

  const rect = frameCache.getRect(element)
  if (
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width < minDimensionPx ||
    rect.height < minDimensionPx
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

/**
 * Full-width edge-to-edge fixed frosted top bars (border-radius <= 2px, flush to top/left/right)
 * are rendered cleanly by the WebView's full-bleed header glass; never wrap them in a floating pill rim.
 */
function isFullWidthFlushTopBar(
  measured: VisibleElementMeasurement,
  viewport: VisualViewportMetrics
): boolean {
  if (viewport.width <= 0) return false
  const parsedRadius = parseComputedCornerRadiusPx(measured.style)
  const isFlushWidth = measured.left <= 2 && measured.width >= viewport.width - 4
  const isFlushTop = measured.top <= 2
  const hasRoundedCorners = parsedRadius !== undefined && parsedRadius > 2
  return isFlushWidth && isFlushTop && !hasRoundedCorners
}

function isOversizedViewportContainer(
  measured: VisibleElementMeasurement,
  viewport: VisualViewportMetrics
): boolean {
  if (viewport.width <= 0 || viewport.height <= 0) return false
  return measured.width >= viewport.width * 0.95 && measured.height >= viewport.height * 0.86
}

function rectsOverlap(a: RectBox, b: RectBox, margin = 0): boolean {
  return (
    a.left < b.right + margin &&
    a.right > b.left - margin &&
    a.top < b.bottom + margin &&
    a.bottom > b.top - margin
  )
}

function isInsideClippedViewport(
  element: Element,
  measured: VisibleElementMeasurement,
  viewport: VisualViewportMetrics,
  frameCache: MeasureFrameCache
): boolean {
  const right = measured.left + measured.width
  const bottom = measured.top + measured.height
  if (viewport.width > 0 && viewport.height > 0) {
    if (measured.left < -1 || measured.top < -1 || right > viewport.width + 1 || bottom > viewport.height + 1) {
      return false
    }
  }

  if (!frameCache.canReadStyle) return true

  let ancestor = element.parentElement
  while (ancestor && ancestor !== element.ownerDocument?.documentElement) {
    const ancestorStyle = frameCache.getStyle(ancestor)
    if (ancestorStyle) {
      const clipsX =
        ancestorStyle.overflowX === 'hidden' ||
        ancestorStyle.overflowX === 'clip' ||
        ancestorStyle.overflowX === 'auto' ||
        ancestorStyle.overflowX === 'scroll'
      const clipsY =
        ancestorStyle.overflowY === 'hidden' ||
        ancestorStyle.overflowY === 'clip' ||
        ancestorStyle.overflowY === 'auto' ||
        ancestorStyle.overflowY === 'scroll'
      if (clipsX || clipsY) {
        const aRect = frameCache.getRect(ancestor)
        if (aRect.width > 0 && aRect.height > 0) {
          const aLeft = aRect.left - viewport.offsetLeft
          const aTop = aRect.top - viewport.offsetTop
          const aRight = aLeft + aRect.width
          const aBottom = aTop + aRect.height
          if (clipsX && (measured.left < aLeft - 1 || right > aRight + 1)) return false
          if (clipsY && (measured.top < aTop - 1 || bottom > aBottom + 1)) return false
        }
      }
    }
    ancestor = ancestor.parentElement
  }
  return true
}

function parseDeclarativeRole(raw: string | null): NativeLiquidGlassRole | null {
  if (raw === null) return null
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'false' || normalized === 'none' || normalized === 'off') return null
  switch (normalized) {
    case 'nav':
      return 'nav'
    case 'header':
    case 'chrome':
      return 'header'
    case 'composer':
      return 'composer'
    case 'control':
      return 'control'
    case 'popover':
      return 'popover'
    case 'sheet':
      return 'sheet'
    case 'card':
      return 'card'
    default:
      return 'control'
  }
}

function parseDeclarativeShape(
  raw: string | null,
  role: NativeLiquidGlassRole
): NativeLiquidGlassShape {
  const normalized = raw?.trim().toLowerCase()
  if (normalized === 'capsule' || normalized === 'circle' || normalized === 'rounded-rect') {
    return normalized
  }
  if (role === 'nav' || role === 'header' || role === 'composer') return 'capsule'
  if (role === 'card' || role === 'sheet' || role === 'popover') return 'rounded-rect'
  return 'capsule'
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

function isNativeGlassManagedPopover(element: Element): boolean {
  return (
    element.getAttribute('role') === 'menu' &&
    element.getAttribute('data-yachiyo-glass-surface')?.trim().toLowerCase() === 'popover' &&
    element.getAttribute('data-yachiyo-glass-priority')?.trim() === '1'
  )
}

function isBlockingOverlayVisible(element: Element, frameCache: MeasureFrameCache): boolean {
  if (!element.isConnected) return false
  if (element.closest('[hidden], [aria-hidden="true"], [data-hidden], [data-state="closed"]')) return false
  if (frameCache.canReadStyle) {
    const style = frameCache.getStyle(element)
    if (style) {
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
        return false
      }
      if (style.opacity !== '') {
        const opacity = Number.parseFloat(style.opacity)
        if (Number.isFinite(opacity) && opacity <= 0.01) return false
      }
    }
  }
  const rect = frameCache.getRect(element)
  return Number.isFinite(rect.width) && Number.isFinite(rect.height) && rect.width > 0 && rect.height > 0
}

export function hasBlockingLiquidGlassOverlay(root?: ParentNode | null, windowRef?: Window): boolean {
  const queryRoot = root ?? (typeof document === 'undefined' ? undefined : document)
  if (!queryRoot) return false
  const effectiveWindow = windowRef ?? (typeof window === 'undefined' ? undefined : window)
  const frameCache = createMeasureFrameCache(effectiveWindow)
  const candidates = Array.from(queryRoot.querySelectorAll(BLOCKING_OVERLAY_SELECTOR))
  for (const element of candidates) {
    // Allow native-AGSL-managed priority-1 Dock popover menus to stay visible and receive
    // pixel-accurate POPOVER optical rims rather than clearing the native overlay layer.
    if (isNativeGlassManagedPopover(element)) continue
    if (isBlockingOverlayVisible(element, frameCache)) return true
  }
  return false
}

export interface MeasuredLiquidGlassChrome {
  regions: NativeLiquidGlassRegion[]
  stationaryRegions: NativeLiquidGlassRegion[]
  observedElements: Element[]
  hasScrollCoupledRegions: boolean
}

export function measureNativeLiquidGlassChrome(options?: {
  root?: ParentNode | null
  windowRef?: Window
  transitioning?: boolean
  scrolling?: boolean
}): MeasuredLiquidGlassChrome {
  const root = options?.root ?? (typeof document === 'undefined' ? undefined : document)
  const windowRef = options?.windowRef ?? (typeof window === 'undefined' ? undefined : window)
  const transitioning = Boolean(options?.transitioning)
  const scrolling = Boolean(options?.scrolling)
  if (!root) return { regions: [], stationaryRegions: [], observedElements: [], hasScrollCoupledRegions: false }

  const viewport = readVisualViewportMetrics(windowRef)
  // Suspend native unscaled overlay while the user is pinch-zoomed so rims never decouple.
  if (viewport.scale > MAX_UNSCALED_VIEWPORT_SCALE) {
    return { regions: [], stationaryRegions: [], observedElements: [], hasScrollCoupledRegions: false }
  }

  const frameCache = createMeasureFrameCache(windowRef)
  const regions: NativeLiquidGlassRegion[] = []
  const stationaryRegions: NativeLiquidGlassRegion[] = []
  const observedElements: Element[] = []
  const seenElements = new Set<Element>()
  const acceptedElements: Element[] = []
  const usedIds = new Set<string>()
  const stationaryExclusionRects: RectBox[] = []
  let scrollCoupledCount = 0

  const trackElement = (element: Element | null | undefined) => {
    if (!element || seenElements.has(element)) return
    seenElements.add(element)
    observedElements.push(element)
  }

  const recordStationaryExclusion = (element: Element | null | undefined) => {
    if (!element) return
    const measured = isElementVisibleInViewport(element, frameCache, viewport)
    if (!measured) return
    stationaryExclusionRects.push({
      left: measured.left,
      top: measured.top,
      right: measured.left + measured.width,
      bottom: measured.top + measured.height,
    })
  }

  const hasAcceptedHierarchyOverlap = (element: Element): boolean => {
    for (const accepted of acceptedElements) {
      if (accepted === element || accepted.contains(element) || element.contains(accepted)) {
        return true
      }
    }
    return false
  }

  const pushRegion = (
    element: Element,
    id: string,
    role: NativeLiquidGlassRole,
    defaultShape: NativeLiquidGlassShape,
    fallbackCornerRadiusPx?: number,
    optionsArg?: {
      scrollCoupled?: boolean
      recordAsStationaryChrome?: boolean
      rejectFullWidthTopBar?: boolean
      minDimensionPx?: number
    }
  ): boolean => {
    trackElement(element)
    if (regions.length >= MAX_NATIVE_LIQUID_GLASS_REGIONS || usedIds.has(id)) return false
    if (hasAcceptedHierarchyOverlap(element)) return false

    const autoScrollCoupled =
      optionsArg?.scrollCoupled ?? frameCache.isInScrollableFlow(element)
    if (autoScrollCoupled) {
      if (scrolling || scrollCoupledCount >= MAX_SCROLL_COUPLED_FOCUS_REGIONS) return false
    }

    const minDim = optionsArg?.minDimensionPx ?? (role === 'card' ? MIN_FOCUS_CARD_SIZE_PX : 2)
    const measured = isElementVisibleInViewport(element, frameCache, viewport, minDim)
    if (!measured) return false
    if (isOversizedViewportContainer(measured, viewport)) return false
    if (optionsArg?.rejectFullWidthTopBar && isFullWidthFlushTopBar(measured, viewport)) {
      return false
    }

    if (autoScrollCoupled) {
      if (!isInsideClippedViewport(element, measured, viewport, frameCache)) return false
      const box: RectBox = {
        left: measured.left,
        top: measured.top,
        right: measured.left + measured.width,
        bottom: measured.top + measured.height,
      }
      for (const chromeBox of stationaryExclusionRects) {
        if (rectsOverlap(box, chromeBox, 2)) return false
      }
    }

    const { shape, cornerRadius } = resolveRegionGeometry(measured, defaultShape, fallbackCornerRadiusPx)
    usedIds.add(id)
    acceptedElements.push(element)
    if (autoScrollCoupled) {
      scrollCoupledCount += 1
    } else if (optionsArg?.recordAsStationaryChrome) {
      stationaryExclusionRects.push({
        left: measured.left,
        top: measured.top,
        right: measured.left + measured.width,
        bottom: measured.top + measured.height,
      })
    }

    const region: NativeLiquidGlassRegion = {
      id,
      x: quantizeHalfPx(measured.left),
      y: quantizeHalfPx(measured.top),
      width: quantizeHalfPx(measured.width),
      height: quantizeHalfPx(measured.height),
      cornerRadius,
      shape,
      role,
    }
    regions.push(region)
    if (!autoScrollCoupled) {
      stationaryRegions.push(region)
    }
    return true
  }

  // 1. Floating bottom navigation capsule (or landscape vertical rail) stays stationary during tab swipes.
  const navGrid = root.querySelector('.yachiyo-bottom-nav-grid')
  if (navGrid) {
    pushRegion(navGrid, 'nav', 'nav', 'capsule', undefined, {
      scrollCoupled: false,
      recordAsStationaryChrome: true,
    })
  }

  // During an active horizontal pager drag/settle, omit moving page-interior and cross-fading header regions
  // so native AGSL rims never lag behind GPU-translated tab content.
  if (transitioning) {
    return { regions, stationaryRegions, observedElements, hasScrollCoupledRegions: false }
  }

  // 2. Floating header glass capsules inside .yachiyo-mobile-header-drawer.
  // Non-interactive full-width fixed frosted top bars are rendered by WebView CSS directly;
  // native AGSL rims track the real floating pills/orbs inside the header (and fallback only when
  // the drawer itself is explicitly styled as a floating rounded glass capsule).
  const headerDrawer = root.querySelector('.yachiyo-mobile-header-drawer')
  if (headerDrawer) {
    trackElement(headerDrawer)
    recordStationaryExclusion(headerDrawer)
  }
  const headerScope: ParentNode = headerDrawer ?? root

  let measuredInnerHeaderSurface = false

  const headerTools = headerScope.querySelector('.yachiyo-mobile-conversation-tools')
  if (
    headerTools &&
    pushRegion(headerTools, 'header-tools', 'header', 'capsule', undefined, {
      scrollCoupled: false,
      recordAsStationaryChrome: true,
    })
  ) {
    measuredInnerHeaderSurface = true
  }

  const agentDisclosure = headerScope.querySelector('.yachiyo-agent-disclosure')
  if (
    agentDisclosure &&
    pushRegion(agentDisclosure, 'header-agent', 'header', 'rounded-rect', 22, {
      scrollCoupled: false,
      recordAsStationaryChrome: true,
    })
  ) {
    measuredInnerHeaderSurface = true
  }

  const standaloneHeaderButtons = Array.from(
    headerScope.querySelectorAll('.yachiyo-mobile-header .mantine-ActionIcon-root')
  )
  let headerActionIndex = 0
  for (const button of standaloneHeaderButtons) {
    if (button.closest('.yachiyo-mobile-conversation-tools, .yachiyo-agent-disclosure')) continue
    if (
      pushRegion(button, `header-action-${headerActionIndex}`, 'control', 'circle', undefined, {
        scrollCoupled: false,
        recordAsStationaryChrome: true,
      })
    ) {
      headerActionIndex += 1
      measuredInnerHeaderSurface = true
    }
  }

  const interactiveHeaderControls = Array.from(
    headerScope.querySelectorAll(
      [
        '.yachiyo-interactive-header .mantine-ActionIcon-root',
        '.yachiyo-interactive-header .yachiyo-interactive-title',
        '.yachiyo-interactive-header .yachiyo-character-selector',
        '.yachiyo-interactive-header .yachiyo-interactive-llm-selector',
        '.yachiyo-interactive-header .yachiyo-interactive-mode-control',
      ].join(',')
    )
  )
  let interactiveControlIndex = 0
  for (const control of interactiveHeaderControls) {
    const isCircle =
      control.classList.contains('mantine-ActionIcon-root') ||
      control.getAttribute('data-compact') === 'true'
    const role: NativeLiquidGlassRole = isCircle ? 'control' : 'header'
    const shape: NativeLiquidGlassShape = isCircle ? 'circle' : 'capsule'
    if (
      pushRegion(control, `header-interactive-${interactiveControlIndex}`, role, shape, undefined, {
        scrollCoupled: false,
        recordAsStationaryChrome: true,
      })
    ) {
      interactiveControlIndex += 1
      measuredInnerHeaderSurface = true
    }
  }

  if (headerDrawer && !measuredInnerHeaderSurface && hasPaintedGlassSurface(headerDrawer, frameCache)) {
    pushRegion(headerDrawer, 'header', 'header', 'capsule', undefined, {
      scrollCoupled: false,
      recordAsStationaryChrome: true,
      rejectFullWidthTopBar: true,
    })
  }

  // 3. Floating Chat / Agent composer glass capsule.
  const taskComposerPanel = root.querySelector('.yachiyo-task-composer-panel')
  let measuredComposer = false
  if (
    taskComposerPanel &&
    pushRegion(taskComposerPanel, 'composer', 'composer', 'rounded-rect', 28, {
      scrollCoupled: false,
      recordAsStationaryChrome: true,
    })
  ) {
    measuredComposer = true
  }

  if (!measuredComposer) {
    const chatComposers = Array.from(root.querySelectorAll('.yachiyo-chat-composer-surface, .mobile-input-box'))
    for (const composer of chatComposers) {
      if (composer.closest('.yachiyo-task-composer-panel')) continue
      if (
        pushRegion(composer, 'composer', 'composer', 'capsule', 28, {
          scrollCoupled: false,
          recordAsStationaryChrome: true,
        })
      ) {
        break
      }
    }
  }

  // 4. Declarative clean-room floating controls ([data-yachiyo-glass-surface] & semantic [data-glass="chrome"]).
  // Per iOS 26 HIG, content cards (`[data-glass="card"]`) render via CSS translucent surfaces only and
  // never receive a native AGSL specular rim overlay (eliminating harsh white boxes & scroll pop-in).
  const ownerDoc = root instanceof Document ? root : root.ownerDocument
  const declarativeSet = new Set<Element>(
    Array.from(root.querySelectorAll('[data-yachiyo-glass-surface], [data-glass="chrome"]'))
  )
  // Also discover portaled native-glass popovers mounted directly under document.body
  // (e.g. Dock long-press quick-action menu) when `root` is scoped to `.yachiyo-mobile-shell`.
  if (ownerDoc?.body && ownerDoc.body !== root) {
    for (const portalEl of Array.from(
      ownerDoc.body.querySelectorAll('[data-yachiyo-glass-surface="popover"]')
    )) {
      if (!portalEl.closest('.yachiyo-mobile-shell')) {
        declarativeSet.add(portalEl)
      }
    }
  }
  const declarativeNodes = Array.from(declarativeSet)
  const pushDeclarativeTier = (targetPriority: 1 | 2 | 3) => {
    let idx = 0
    for (const node of declarativeNodes) {
      const explicitSurface = node.getAttribute('data-yachiyo-glass-surface')
      const semanticGlass = node.getAttribute('data-glass')
      const role =
        explicitSurface !== null
          ? parseDeclarativeRole(explicitSurface)
          : semanticGlass === 'chrome'
            ? node.tagName.toLowerCase() === 'header' || node.closest('.yachiyo-mobile-header-drawer')
              ? 'header'
              : 'control'
            : null
      if (!role) continue
      const rawPriority = Number.parseInt(node.getAttribute('data-yachiyo-glass-priority') ?? '', 10)
      const resolvedPriority: 1 | 2 | 3 =
        rawPriority === 1 || rawPriority === 2 || rawPriority === 3
          ? rawPriority
          : explicitSurface !== null && (role === 'nav' || role === 'header' || role === 'composer')
            ? 1
            : role === 'card'
              ? 3
              : 2
      if (resolvedPriority !== targetPriority) continue
      const shape = parseDeclarativeShape(node.getAttribute('data-yachiyo-glass-shape'), role)
      const scrollAttr = node.getAttribute('data-yachiyo-glass-scroll')?.trim().toLowerCase()
      const scrollCoupled =
        scrollAttr === 'stationary'
          ? false
          : scrollAttr === 'scrollable'
            ? true
            : role === 'card'
              ? true
              : role === 'popover'
                ? false
                : undefined
      const customId = node.getAttribute('data-yachiyo-glass-id')?.trim()
      const id = customId || `glass-p${targetPriority}-${role}-${idx}`
      if (
        pushRegion(node, id, role, shape, role === 'card' ? 20 : 22, {
          scrollCoupled,
          recordAsStationaryChrome: targetPriority === 1 && scrollCoupled === false,
          rejectFullWidthTopBar: role === 'header' || semanticGlass === 'chrome',
        })
      ) {
        idx += 1
      }
    }
  }

  pushDeclarativeTier(1)

  // 5. Priority 2 — Page-specific floating HUD controls, voice/composer bars & workspace toolbars.

  // 5a. Chat floating HUD orbs & standalone agent controls.
  const scrollToBottom = root.querySelector('.yachiyo-scroll-to-bottom')
  if (scrollToBottom) {
    pushRegion(scrollToBottom, 'chat-scroll-bottom', 'control', 'circle', undefined, {
      scrollCoupled: false,
      recordAsStationaryChrome: true,
    })
  }

  const scrollJumpPill = root.querySelector('.yachiyo-scroll-jump-pill')
  if (scrollJumpPill) {
    pushRegion(scrollJumpPill, 'chat-scroll-jump', 'control', 'capsule', undefined, {
      scrollCoupled: false,
      recordAsStationaryChrome: true,
    })
  }

  const standaloneAgentControls = root.querySelector('.yachiyo-agent-header-controls')
  if (standaloneAgentControls && !standaloneAgentControls.closest('.yachiyo-agent-disclosure')) {
    pushRegion(standaloneAgentControls, 'chat-agent-controls', 'control', 'rounded-rect', 18, {
      scrollCoupled: false,
      recordAsStationaryChrome: true,
    })
  }

  // 5b. Interactive page floating voice/composer dock & Live2D HUD controls.
  const interactiveControlsRoot = root.querySelector('.yachiyo-interactive-controls')
  if (interactiveControlsRoot) {
    trackElement(interactiveControlsRoot)
    recordStationaryExclusion(interactiveControlsRoot)

    const interactiveMode = interactiveControlsRoot.querySelector('.yachiyo-interactive-mode-control')
    if (interactiveMode) {
      pushRegion(interactiveMode, 'interactive-mode', 'control', 'capsule', undefined, {
        scrollCoupled: false,
      })
    }

    const interactiveModelShortcut = interactiveControlsRoot.querySelector('.yachiyo-interactive-model-shortcut')
    if (interactiveModelShortcut) {
      pushRegion(interactiveModelShortcut, 'interactive-model', 'control', 'capsule', undefined, {
        scrollCoupled: false,
      })
    }

    const realtimeConsole = interactiveControlsRoot.querySelector('.yachiyo-realtime-console')
    if (realtimeConsole) {
      pushRegion(realtimeConsole, 'interactive-realtime', 'composer', 'rounded-rect', 24, {
        scrollCoupled: false,
      })
    } else {
      const interactiveKeyboardInput =
        interactiveControlsRoot.querySelector('.yachiyo-interactive-keyboard-input .mantine-Textarea-input') ??
        interactiveControlsRoot.querySelector('.yachiyo-interactive-keyboard-input')
      if (interactiveKeyboardInput) {
        pushRegion(interactiveKeyboardInput, 'interactive-input', 'composer', 'capsule', 24, {
          scrollCoupled: false,
        })
      }

      const interactiveRoundButtons = Array.from(
        interactiveControlsRoot.querySelectorAll('.yachiyo-interactive-round-button')
      )
      let roundIdx = 0
      for (const btn of interactiveRoundButtons) {
        if (
          pushRegion(btn, `interactive-btn-${roundIdx}`, 'control', 'circle', undefined, {
            scrollCoupled: false,
          })
        ) {
          roundIdx += 1
        }
      }
    }
  }

  const live2dActionToggle = root.querySelector('.yachiyo-live2d-action-toggle')
  if (live2dActionToggle) {
    pushRegion(live2dActionToggle, 'interactive-action-toggle', 'control', 'capsule', undefined, {
      scrollCoupled: false,
      recordAsStationaryChrome: true,
    })
  }

  const live2dActionTray = root.querySelector('.yachiyo-live2d-action-hud[data-open="true"] .yachiyo-live2d-action-tray')
  if (live2dActionTray) {
    pushRegion(live2dActionTray, 'interactive-action-tray', 'popover', 'rounded-rect', 20, {
      scrollCoupled: false,
      recordAsStationaryChrome: true,
    })
  }

  const live2dMovePanel = root.querySelector('.yachiyo-live2d-move-panel')
  if (live2dMovePanel) {
    pushRegion(live2dMovePanel, 'interactive-move-panel', 'sheet', 'rounded-rect', 24, {
      scrollCoupled: false,
      recordAsStationaryChrome: true,
    })
  }

  const liveTranscript = root.querySelector('.yachiyo-live-transcript')
  if (liveTranscript) {
    pushRegion(liveTranscript, 'interactive-transcript', 'popover', 'capsule', undefined, {
      scrollCoupled: false,
    })
  }

  const interactiveNotice = root.querySelector('.yachiyo-interactive-notice')
  if (interactiveNotice) {
    pushRegion(interactiveNotice, 'interactive-notice', 'popover', 'capsule', undefined, {
      scrollCoupled: false,
    })
  }

  // 5c. Develop page floating workspace controls, segmented switchers, symbol bar & composer shell.
  const codingFallbackHeader = root.querySelector('.coding-fallback-header')
  if (codingFallbackHeader) {
    pushRegion(codingFallbackHeader, 'coding-header', 'header', 'rounded-rect', 18, {
      rejectFullWidthTopBar: true,
    })
  }

  const codingWorkspaceSegmented = root.querySelector('.coding-workspace-segmented')
  if (codingWorkspaceSegmented) {
    pushRegion(codingWorkspaceSegmented, 'coding-workspace-segmented', 'control', 'capsule', 18)
  }

  const codingSubSegmented = root.querySelector('.coding-sub-segmented')
  if (codingSubSegmented) {
    pushRegion(codingSubSegmented, 'coding-sub-segmented', 'control', 'capsule', 16)
  }

  const codingSymbolBar = root.querySelector('.coding-symbol-bar')
  if (codingSymbolBar) {
    pushRegion(codingSymbolBar, 'coding-symbol-bar', 'control', 'capsule', 18, {
      scrollCoupled: false,
      recordAsStationaryChrome: true,
    })
  }

  const codingPreviewToolbar = root.querySelector('.coding-preview-toolbar')
  if (codingPreviewToolbar) {
    pushRegion(codingPreviewToolbar, 'coding-preview-toolbar', 'header', 'rounded-rect', 16)
  }

  const codingComposerShell = root.querySelector('.coding-composer-shell')
  if (codingComposerShell) {
    pushRegion(codingComposerShell, 'coding-composer', 'composer', 'rounded-rect', 22, {
      scrollCoupled: false,
      recordAsStationaryChrome: true,
    })
  }

  const codingStreamStatus = root.querySelector('.coding-stream-status')
  if (codingStreamStatus) {
    pushRegion(codingStreamStatus, 'coding-stream-status', 'control', 'capsule')
  }

  // 5d. Tasks page segmented filter capsule (solid theme primary CTA buttons excluded from glass rims).
  const taskFilter = root.querySelector('.yachiyo-schedule-workspace .mantine-SegmentedControl-root')
  if (taskFilter) {
    pushRegion(taskFilter, 'tasks-filter', 'control', 'capsule')
  }

  pushDeclarativeTier(2)

  // 6. Priority 3 — At-rest scroll-coupled interactive control pills only (no content cards).
  // Automatically omitted during active scroll and strictly clipped away from stationary top/bottom chrome.
  if (!scrolling) {
    // 6a. Chat welcome prompt & model status pills (content cards like .yachiyo-onboarding-panel stay CSS-only).
    const landingStatus = root.querySelector('.yachiyo-chat-landing .yachiyo-model-status')
    if (landingStatus) {
      pushRegion(landingStatus, 'chat-landing-status', 'control', 'capsule', undefined, {
        scrollCoupled: true,
      })
    }

    const welcomePrompts = Array.from(root.querySelectorAll('.yachiyo-welcome-prompt-pill'))
    let welcomePromptIdx = 0
    for (const pill of welcomePrompts) {
      if (welcomePromptIdx >= 4 || scrollCoupledCount >= MAX_SCROLL_COUPLED_FOCUS_REGIONS) break
      if (
        pushRegion(pill, `chat-welcome-pill-${welcomePromptIdx}`, 'control', 'capsule', undefined, {
          scrollCoupled: true,
        })
      ) {
        welcomePromptIdx += 1
      }
    }

    // 6b. Settings interactive search & segmented glass-quality capsules (content cards stay CSS-only).
    const settingsSearch = root.querySelector('.settings-search')
    if (settingsSearch) {
      pushRegion(settingsSearch, 'settings-search', 'composer', 'capsule', 22, {
        scrollCoupled: true,
      })
    }

    const glassQualityOptions = root.querySelector('.yachiyo-glass-quality-options')
    if (glassQualityOptions) {
      pushRegion(glassQualityOptions, 'settings-glass-quality', 'control', 'capsule', undefined, {
        scrollCoupled: true,
      })
    }

    // 6c. Develop landing glass secondary CTA (solid FABs, content cards & horizontal scroll filters excluded).
    const codingHomeActions = Array.from(root.querySelectorAll('.coding-home-action-secondary'))
    let codingActionIdx = 0
    for (const action of codingHomeActions) {
      if (codingActionIdx >= 2 || scrollCoupledCount >= MAX_SCROLL_COUPLED_FOCUS_REGIONS) break
      if (
        pushRegion(action, `coding-home-action-${codingActionIdx}`, 'control', 'rounded-rect', 16, {
          scrollCoupled: true,
        })
      ) {
        codingActionIdx += 1
      }
    }

    pushDeclarativeTier(3)
  }

  return {
    regions,
    stationaryRegions,
    observedElements,
    hasScrollCoupledRegions: scrollCoupledCount > 0,
  }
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

function mutationsMatchPortalOverlay(mutations: readonly MutationRecord[]): boolean {
  for (const mutation of mutations) {
    if (mutation.type === 'attributes') {
      if (mutation.target instanceof Element) {
        if (
          mutation.target.matches(PORTAL_OVERLAY_SELECTOR) ||
          mutation.target.closest(PORTAL_OVERLAY_SELECTOR) !== null ||
          (mutation.target.childElementCount > 0 && mutation.target.querySelector(PORTAL_OVERLAY_SELECTOR) !== null)
        ) {
          return true
        }
      }
      continue
    }
    if (mutation.type === 'childList') {
      for (const added of Array.from(mutation.addedNodes)) {
        if (nodeMatchesSelectorTree(added, PORTAL_OVERLAY_SELECTOR)) return true
      }
      for (const removed of Array.from(mutation.removedNodes)) {
        if (nodeMatchesSelectorTree(removed, PORTAL_OVERLAY_SELECTOR)) return true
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
  const onStateChangedFn = options.onStateChanged ?? onNativeLiquidGlassStateChanged
  const viewportSettleMs =
    typeof options.viewportSettleMs === 'number' && Number.isFinite(options.viewportSettleMs)
      ? Math.max(0, options.viewportSettleMs)
      : DEFAULT_VIEWPORT_SETTLE_MS
  const scrollSettleMs =
    typeof options.scrollSettleMs === 'number' && Number.isFinite(options.scrollSettleMs)
      ? Math.max(0, options.scrollSettleMs)
      : DEFAULT_SCROLL_SETTLE_MS

  let disposed = false
  let suspended = Boolean(options.suspended)
  let transitioning = Boolean(options.transitioning)
  let viewportAnimating = false
  let contentScrolling = false
  let scrollBouncing = false
  let nativeDegraded = false
  let rafId: number | null = null
  let settleTimerId: ReturnType<typeof setTimeout> | null = null
  let scrollSettleTimerId: ReturnType<typeof setTimeout> | null = null
  let lastSignature = ''
  let hasActiveNativeRegions = false
  let hasScrollCoupledRegions = false
  let hasMeasuredSnapshot = false
  let lastStationaryRegions: NativeLiquidGlassRegion[] = []
  let bridgeEpoch = 0
  let lastViewport = readVisualViewportMetrics(win)
  let stateListenerHandle: PluginListenerHandle | undefined

  const observedResizeElements = new Set<Element>()
  const observedChromeContainers = new Set<Element>()
  const observedPortalContainers = new Set<Element>()
  const lastScrollPositions = new WeakMap<EventTarget, { top: number; left: number }>()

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

  const cancelScrollSettleTimer = () => {
    if (scrollSettleTimerId !== null) {
      clearTimeout(scrollSettleTimerId)
      scrollSettleTimerId = null
    }
  }

  // Wait for clearRegions() to settle on Android UI thread before removing the DOM active
  // attribute so CSS bevel rims never overlap the native AGSL overlay for 1-2 frames.
  const clearIfNeeded = (force = false) => {
    if (!force && !hasActiveNativeRegions && lastSignature === '') {
      setNativeLiquidGlassRegionsActiveAttribute(doc, false)
      return
    }
    const epoch = ++bridgeEpoch
    lastSignature = ''
    hasActiveNativeRegions = false
    hasScrollCoupledRegions = false
    hasMeasuredSnapshot = false
    lastStationaryRegions = []
    void Promise.resolve(clearRegionsFn())
      .catch(() => undefined)
      .finally(() => {
        if (epoch === bridgeEpoch) {
          setNativeLiquidGlassRegionsActiveAttribute(doc, false)
        }
      })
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

  // Scoped MutationObservers: NEVER attach a subtree observer to document.body, #root,
  // .yachiyo-mobile-shell, .yachiyo-message-list, or .msg-content so 80 tok/s LLM streaming emits
  // zero DOM mutation callbacks, while Mantine/Vaul fixed portal containers under document.body ARE
  // observed with subtree: true so modals/menus/drawers always dismiss native AGSL rims promptly.
  let portalObserver: MutationObserver | undefined
  let portalContainerObserver: MutationObserver | undefined
  let shellObserver: MutationObserver | undefined
  let chromeSubtreeObserver: MutationObserver | undefined

  const syncPortalContainerObservers = (portalHost: Element | null | undefined, appRoot: ParentNode | null) => {
    if (!portalContainerObserver || !portalHost) return
    const nextContainers = new Set<Element>()
    for (const child of Array.from(portalHost.children)) {
      if (IGNORED_PORTAL_HOST_TAGS.has(child.tagName)) continue
      if (child.id === 'root') continue
      if (appRoot instanceof Node && (child === appRoot || child.contains(appRoot))) continue
      nextContainers.add(child)
    }

    let changed = nextContainers.size !== observedPortalContainers.size
    if (!changed) {
      for (const el of nextContainers) {
        if (!observedPortalContainers.has(el)) {
          changed = true
          break
        }
      }
    }
    if (!changed) return

    portalContainerObserver.disconnect()
    observedPortalContainers.clear()
    for (const container of nextContainers) {
      portalContainerObserver.observe(container, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: WATCHED_PORTAL_ATTRIBUTES,
      })
      observedPortalContainers.add(container)
    }
  }

  const syncChromeSubtreeObservers = (root: ParentNode | null) => {
    if (!chromeSubtreeObserver || !root) return
    const nextContainers = new Set<Element>(Array.from(root.querySelectorAll(CHROME_SUBTREE_CONTAINER_SELECTOR)))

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

  const commitRegions = (regions: NativeLiquidGlassRegion[], nextHasScrollCoupled: boolean) => {
    const nextSignature = serializeNativeLiquidGlassRegions(regions)
    if (nextSignature === lastSignature) return

    if (regions.length === 0) {
      clearIfNeeded(false)
      return
    }

    const epoch = ++bridgeEpoch
    lastSignature = nextSignature
    hasActiveNativeRegions = true
    hasScrollCoupledRegions = nextHasScrollCoupled
    void Promise.resolve(setRegionsFn(regions))
      .then((rawResult) => {
        if (epoch !== bridgeEpoch || disposed || nativeDegraded) return
        if (rawResult && typeof rawResult === 'object') {
          const outcome = rawResult as Partial<NativeLiquidGlassRegionsResult>
          if (outcome.applied === false || outcome.activeTier === 'SURFACE_FALLBACK') {
            hasActiveNativeRegions = false
            hasScrollCoupledRegions = false
            lastSignature = ''
            if (outcome.activeTier === 'SURFACE_FALLBACK') {
              nativeDegraded = true
              hasMeasuredSnapshot = false
              lastStationaryRegions = []
              cancelPendingRaf()
            }
            setNativeLiquidGlassRegionsActiveAttribute(doc, false)
            return
          }
        }
        setNativeLiquidGlassRegionsActiveAttribute(doc, true)
      })
      .catch(() => {
        if (epoch !== bridgeEpoch) return
        hasActiveNativeRegions = false
        hasScrollCoupledRegions = false
        lastSignature = ''
        setNativeLiquidGlassRegionsActiveAttribute(doc, false)
      })
  }

  const flushNow = () => {
    cancelPendingRaf()
    if (disposed) return

    if (nativeDegraded) {
      setNativeLiquidGlassRegionsActiveAttribute(doc, false)
      return
    }

    if (suspended || viewportAnimating || doc?.hidden || hasBlockingLiquidGlassOverlay(doc, win)) {
      clearIfNeeded(false)
      return
    }

    lastViewport = readVisualViewportMetrics(win)
    const root = resolveRoot()
    syncChromeSubtreeObservers(root)

    const {
      regions,
      stationaryRegions,
      observedElements,
      hasScrollCoupledRegions: nextHasScrollCoupled,
    } = measureNativeLiquidGlassChrome({
      root,
      windowRef: win,
      transitioning,
      scrolling: contentScrolling || scrollBouncing,
    })
    syncResizeObservations(observedElements)
    lastStationaryRegions = stationaryRegions
    hasMeasuredSnapshot = true
    commitRegions(regions, nextHasScrollCoupled)
  }

  const scheduleSync = () => {
    if (disposed || viewportAnimating || nativeDegraded || rafId !== null) return
    if (win && typeof win.requestAnimationFrame === 'function') {
      rafId = win.requestAnimationFrame(() => {
        rafId = null
        flushNow()
      })
    } else {
      flushNow()
    }
  }

  const triggerViewportHideUntilSettled = () => {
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
      lastViewport = readVisualViewportMetrics(win)
      scheduleSync()
    }, viewportSettleMs)
  }

  // Filter out sub-pixel visualViewport scroll jitter (< 1px) so micro-scroll noise never flickers native rims.
  const onVisualViewportScroll = () => {
    if (disposed) return
    const next = readVisualViewportMetrics(win)
    const dx = Math.abs(next.offsetLeft - lastViewport.offsetLeft)
    const dy = Math.abs(next.offsetTop - lastViewport.offsetTop)
    const ds = Math.abs(next.scale - lastViewport.scale)
    if (dx < VIEWPORT_MOTION_EPSILON_PX && dy < VIEWPORT_MOTION_EPSILON_PX && ds < VIEWPORT_SCALE_EPSILON) {
      return
    }
    lastViewport = next
    triggerViewportHideUntilSettled()
  }

  const onViewportResize = () => {
    if (disposed) return
    const next = readVisualViewportMetrics(win)
    const dw = Math.abs(next.width - lastViewport.width)
    const dh = Math.abs(next.height - lastViewport.height)
    const dx = Math.abs(next.offsetLeft - lastViewport.offsetLeft)
    const dy = Math.abs(next.offsetTop - lastViewport.offsetTop)
    const ds = Math.abs(next.scale - lastViewport.scale)
    const hasSubPixelNoiseOnly =
      (dw > 0 || dh > 0 || dx > 0 || dy > 0) &&
      dw < VIEWPORT_MOTION_EPSILON_PX &&
      dh < VIEWPORT_MOTION_EPSILON_PX &&
      dx < VIEWPORT_MOTION_EPSILON_PX &&
      dy < VIEWPORT_MOTION_EPSILON_PX &&
      ds < VIEWPORT_SCALE_EPSILON
    if (hasSubPixelNoiseOnly) return
    lastViewport = next
    triggerViewportHideUntilSettled()
  }

  const onOrientationChange = () => {
    if (disposed) return
    lastViewport = readVisualViewportMetrics(win)
    triggerViewportHideUntilSettled()
  }

  // When a page with scroll-coupled focus cards scrolls meaningfully (>= 1px), immediately drop only the
  // scroll-coupled cards while keeping stationary nav/header/composer locked at 120Hz, then restore on settle.
  const onContentScroll = (event: Event) => {
    if (disposed || viewportAnimating || nativeDegraded) return
    const target = event.target
    if (target instanceof Element) {
      const prev = lastScrollPositions.get(target) ?? { top: 0, left: 0 }
      const top = target.scrollTop
      const left = target.scrollLeft
      if (
        Math.abs(top - prev.top) < CONTENT_SCROLL_EPSILON_PX &&
        Math.abs(left - prev.left) < CONTENT_SCROLL_EPSILON_PX
      ) {
        return
      }
      lastScrollPositions.set(target, { top, left })
    }

    if (!hasScrollCoupledRegions && !contentScrolling && !scrollBouncing) return

    if (!contentScrolling) {
      contentScrolling = true
      // Push cached stationary snapshot immediately with zero DOM queries / zero sync reflow on scroll frame 0.
      if (hasMeasuredSnapshot && hasActiveNativeRegions && !suspended && !doc?.hidden) {
        cancelPendingRaf()
        commitRegions(lastStationaryRegions, false)
      } else {
        scheduleSync()
      }
    }
    cancelScrollSettleTimer()
    if (scrollSettleMs <= 0) {
      contentScrolling = false
      if (!scrollBouncing) scheduleSync()
      return
    }
    scrollSettleTimerId = setTimeout(() => {
      scrollSettleTimerId = null
      if (disposed) return
      contentScrolling = false
      if (!scrollBouncing) scheduleSync()
    }, scrollSettleMs)
  }

  // Synchronize with Apple-style GPU translate3d rubber-band overscroll:
  // drop only scroll-coupled page regions immediately (NEVER suspend or clearRegions, keeping
  // stationary top/bottom Dock rims locked without flicker), then restore on spring settle.
  const setScrollBouncing = (nextBouncing: boolean) => {
    if (disposed || scrollBouncing === nextBouncing) return
    scrollBouncing = nextBouncing
    cancelScrollSettleTimer()
    if (scrollBouncing) {
      if (!viewportAnimating && !nativeDegraded && !suspended && !doc?.hidden) {
        // Push cached stationary snapshot immediately with zero DOM queries / zero sync reflow on bounce frame 0.
        if (hasMeasuredSnapshot && hasActiveNativeRegions) {
          cancelPendingRaf()
          commitRegions(lastStationaryRegions, false)
        } else {
          scheduleSync()
        }
      }
      return
    }
    contentScrolling = false
    if (!viewportAnimating && !nativeDegraded && !suspended) {
      scheduleSync()
    }
  }

  const onRubberBandState = (event: Event) => {
    if (disposed) return
    const detail = (event as CustomEvent<{ bouncing?: unknown }>).detail
    if (!detail || typeof detail.bouncing !== 'boolean') return
    setScrollBouncing(detail.bouncing)
  }

  // Native thermal / power-saver downgrade hides the Android overlay immediately on the OS side;
  // clear `data-yachiyo-native-glass-regions` synchronously so CSS rims never stay suppressed.
  // Note: `data-yachiyo-liquid-glass-thermal` is owned exclusively by `liquid-glass-quality.ts`
  // so tracker mount/unmount cycles (`stop()`) never race or erase the global fallback attribute.
  const handleNativeStateChanged = (event: NativeLiquidGlassStateEvent) => {
    if (disposed) return
    const isDegraded =
      event.degraded ||
      event.thermalThrottled ||
      event.powerSaveMode ||
      event.effectiveQuality === 'reduced' ||
      event.activeTier === 'SURFACE_FALLBACK'

    if (isDegraded) {
      nativeDegraded = true
      bridgeEpoch += 1
      cancelPendingRaf()
      lastSignature = ''
      hasActiveNativeRegions = false
      hasScrollCoupledRegions = false
      hasMeasuredSnapshot = false
      lastStationaryRegions = []
      setNativeLiquidGlassRegionsActiveAttribute(doc, false)
      return
    }

    if (nativeDegraded) {
      nativeDegraded = false
      lastSignature = ''
      scheduleSync()
    }
  }

  void Promise.resolve(onStateChangedFn(handleNativeStateChanged))
    .then((handle) => {
      if (disposed) {
        void handle.remove().catch(() => undefined)
      } else {
        stateListenerHandle = handle
      }
    })
    .catch(() => undefined)

  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      scheduleSync()
    })
  }

  if (typeof MutationObserver !== 'undefined') {
    const shellRoot = resolveRoot()
    const portalHost = doc?.body ?? doc?.documentElement
    if (portalHost) {
      portalContainerObserver = new MutationObserver((mutations) => {
        if (mutationsMatchPortalOverlay(mutations)) {
          scheduleSync()
        }
      })
      portalObserver = new MutationObserver((mutations) => {
        syncPortalContainerObservers(portalHost, resolveRoot())
        if (mutationsMatchPortalOverlay(mutations)) {
          scheduleSync()
        }
      })
      portalObserver.observe(portalHost, {
        childList: true,
        subtree: false,
      })
      syncPortalContainerObservers(portalHost, shellRoot)
    }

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
      cancelScrollSettleTimer()
      viewportAnimating = false
      contentScrolling = false
      scrollBouncing = false
      clearIfNeeded(false)
    } else {
      scheduleSync()
    }
  }

  const scrollListenRoot = resolveRoot()
  if (scrollListenRoot && typeof scrollListenRoot.addEventListener === 'function') {
    scrollListenRoot.addEventListener('scroll', onContentScroll, { capture: true, passive: true })
  }

  win?.addEventListener('resize', onViewportResize, { passive: true })
  win?.addEventListener('orientationchange', onOrientationChange, { passive: true })
  win?.addEventListener(YACHIYO_RUBBERBAND_STATE_EVENT, onRubberBandState as EventListener)
  win?.visualViewport?.addEventListener('resize', onViewportResize)
  win?.visualViewport?.addEventListener('scroll', onVisualViewportScroll)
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
    setScrollBouncing,
    stop() {
      if (disposed) return
      disposed = true
      cancelPendingRaf()
      cancelSettleTimer()
      cancelScrollSettleTimer()
      viewportAnimating = false
      contentScrolling = false
      scrollBouncing = false
      nativeDegraded = false
      resizeObserver?.disconnect()
      observedResizeElements.clear()
      portalObserver?.disconnect()
      portalContainerObserver?.disconnect()
      observedPortalContainers.clear()
      shellObserver?.disconnect()
      chromeSubtreeObserver?.disconnect()
      observedChromeContainers.clear()
      if (scrollListenRoot && typeof scrollListenRoot.removeEventListener === 'function') {
        scrollListenRoot.removeEventListener('scroll', onContentScroll, { capture: true })
      }
      win?.removeEventListener('resize', onViewportResize)
      win?.removeEventListener('orientationchange', onOrientationChange)
      win?.removeEventListener(YACHIYO_RUBBERBAND_STATE_EVENT, onRubberBandState as EventListener)
      win?.visualViewport?.removeEventListener('resize', onViewportResize)
      win?.visualViewport?.removeEventListener('scroll', onVisualViewportScroll)
      doc?.removeEventListener('visibilitychange', onVisibilityChange)
      if (stateListenerHandle) {
        void stateListenerHandle.remove().catch(() => undefined)
        stateListenerHandle = undefined
      }
      clearIfNeeded(true)
    },
  }
}
