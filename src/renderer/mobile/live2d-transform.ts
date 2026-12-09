export interface Live2DTransform {
  offsetX: number
  offsetY: number
  scale: number
}

export type Live2DFramingPresetId = 'full' | 'half' | 'closeup'
export type Live2DOrientation = 'portrait' | 'landscape'

export interface Live2DViewportBounds {
  stageWidth: number
  stageHeight: number
  modelWidth: number
  modelHeight: number
}

export const DEFAULT_LIVE2D_TRANSFORM: Live2DTransform = {
  offsetX: 0,
  offsetY: 0,
  scale: 1,
}

export const PINCH_MIN_SPAN_PX = 24

export interface Live2DGestureStageRect {
  left: number
  top: number
  width: number
  height: number
}

export interface Live2DGestureInput {
  startTransform: Live2DTransform
  startCenterX: number
  startCenterY: number
  currentCenterX: number
  currentCenterY: number
  startDistance: number
  currentDistance: number
  pinching: boolean
  stageRect: Live2DGestureStageRect
  /** When true, defer the hard [0.25, 4] scale clamp so callers can apply rubber-band resistance until release. */
  allowOvershoot?: boolean
}

/**
 * Computes focal-point anchored pan & pinch-zoom transform:
 * - Single finger (`pinching = false`): pure translation (`scaleRatio = 1`).
 * - Two fingers (`pinching = true`): clamps finger span to `PINCH_MIN_SPAN_PX` to prevent
 *   explosive close-finger zoom spikes, clamps scale to `[0.25, 4]` (or soft overshoot bounds when
 *   `allowOvershoot` is enabled for rubber-band elasticity), and anchors the exact model point
 *   under the midpoint between the two fingers so faces stay locked under fingers.
 */
export function computeLive2DGestureTransform(input: Live2DGestureInput): Live2DTransform {
  const width = Math.max(1, finiteOr(input.stageRect.width, 1))
  const height = Math.max(1, finiteOr(input.stageRect.height, 1))
  const rectLeft = finiteOr(input.stageRect.left, 0)
  const rectTop = finiteOr(input.stageRect.top, 0)

  const startFocalX = (input.startCenterX - rectLeft) / width - 0.5
  const startFocalY = (input.startCenterY - rectTop) / height - 0.5
  const currFocalX = (input.currentCenterX - rectLeft) / width - 0.5
  const currFocalY = (input.currentCenterY - rectTop) / height - 0.5

  const minScale = input.allowOvershoot ? 0.12 : 0.25
  const maxScale = input.allowOvershoot ? 8 : 4
  const baseScale = Math.min(maxScale, Math.max(minScale, finiteOr(input.startTransform.scale, 1)))
  let nextScale = baseScale
  if (input.pinching) {
    const safeStartDist = Math.max(PINCH_MIN_SPAN_PX, finiteOr(input.startDistance, PINCH_MIN_SPAN_PX))
    const safeCurrDist = Math.max(PINCH_MIN_SPAN_PX, finiteOr(input.currentDistance, PINCH_MIN_SPAN_PX))
    nextScale = Math.min(maxScale, Math.max(minScale, baseScale * (safeCurrDist / safeStartDist)))
  }
  const scaleRatio = nextScale / Math.max(0.01, baseScale)
  const startOffsetX = finiteOr(input.startTransform.offsetX, 0)
  const startOffsetY = finiteOr(input.startTransform.offsetY, 0)

  return {
    offsetX: currFocalX - scaleRatio * (startFocalX - startOffsetX),
    offsetY: currFocalY - scaleRatio * (startFocalY - startOffsetY),
    scale: nextScale,
  }
}

const PORTRAIT_PRESETS: Record<Live2DFramingPresetId, Live2DTransform> = {
  full: { offsetX: 0, offsetY: 0, scale: 1 },
  half: { offsetX: 0, offsetY: 0.26, scale: 1.6 },
  closeup: { offsetX: 0, offsetY: 0.56, scale: 2.35 },
}

const LANDSCAPE_PRESETS: Record<Live2DFramingPresetId, Live2DTransform> = {
  full: { offsetX: 0, offsetY: 0, scale: 1 },
  half: { offsetX: 0, offsetY: 0.34, scale: 1.9 },
  closeup: { offsetX: 0, offsetY: 0.68, scale: 2.65 },
}

const STORAGE_PREFIX = 'yachiyo.interactive.live2d-transform.'

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function normalizeLive2DTransform(value?: Partial<Live2DTransform> | null): Live2DTransform {
  return {
    offsetX: Math.min(1.5, Math.max(-1.5, finiteOr(value?.offsetX, 0))),
    offsetY: Math.min(1.5, Math.max(-1.5, finiteOr(value?.offsetY, 0))),
    scale: Math.min(4, Math.max(0.25, finiteOr(value?.scale, 1))),
  }
}

function computeStageOffsetLimits(
  scale: number,
  bounds?: Live2DViewportBounds
): { maxOffsetX: number; maxOffsetY: number; minOffsetY: number } {
  if (
    !bounds ||
    !(bounds.stageWidth > 0) ||
    !(bounds.stageHeight > 0) ||
    !(bounds.modelWidth > 0) ||
    !(bounds.modelHeight > 0)
  ) {
    return { maxOffsetX: 0.65, maxOffsetY: 0.85, minOffsetY: -0.75 }
  }
  const baseScale = Math.min(bounds.stageWidth / bounds.modelWidth, bounds.stageHeight / bounds.modelHeight) * 0.96
  const renderedHalfWidthRatio = (bounds.modelWidth * baseScale * scale) / (2 * bounds.stageWidth)
  const renderedHalfHeightRatio = (bounds.modelHeight * baseScale * scale) / (2 * bounds.stageHeight)
  const minVisibleStageRatio = 0.22
  const maxOffsetX = Math.max(0.26, Math.min(1.5, 0.5 + renderedHalfWidthRatio - minVisibleStageRatio))
  const maxOffsetY = Math.max(0.26, Math.min(1.5, 0.5 + renderedHalfHeightRatio - minVisibleStageRatio))
  return { maxOffsetX, maxOffsetY, minOffsetY: -maxOffsetY }
}

/**
 * Apple UIScrollView asymptotic rubber-band resistance: f(x, d) = (1 - 1 / (x * 0.55 / d + 1)) * d.
 */
export function applyAppleRubberBandValue(value: number, min: number, max: number, dimension: number): number {
  if (!Number.isFinite(value)) return Math.min(max, Math.max(min, 0))
  if (value >= min && value <= max) return value
  const safeDim = Math.max(0.05, dimension)
  if (value < min) {
    const over = min - value
    return min - (1 - 1 / ((over * 0.55) / safeDim + 1)) * safeDim
  }
  const over = value - max
  return max + (1 - 1 / ((over * 0.55) / safeDim + 1)) * safeDim
}

/**
 * Clamps offsets to keep a meaningful portion of the character visible inside the stage,
 * so users can frame freely without accidentally dragging the Live2D model off-screen.
 */
export function clampLive2DTransformToStage(
  value?: Partial<Live2DTransform> | null,
  bounds?: Live2DViewportBounds
): Live2DTransform {
  const normalized = normalizeLive2DTransform(value)
  const { maxOffsetX, maxOffsetY, minOffsetY } = computeStageOffsetLimits(normalized.scale, bounds)
  return {
    offsetX: Math.min(maxOffsetX, Math.max(-maxOffsetX, normalized.offsetX)),
    offsetY: Math.min(maxOffsetY, Math.max(minOffsetY, normalized.offsetY)),
    scale: normalized.scale,
  }
}

/**
 * Applies soft Apple rubber-band resistance when dragging or pinching beyond stage limits,
 * allowing callers to spring back to `clampLive2DTransformToStage` on pointer release.
 */
export function rubberBandLive2DTransformToStage(
  value?: Partial<Live2DTransform> | null,
  bounds?: Live2DViewportBounds
): Live2DTransform {
  const rawScale = finiteOr(value?.scale, 1)
  const dampedScale = applyAppleRubberBandValue(rawScale, 0.25, 4, 0.35)
  const { maxOffsetX, maxOffsetY, minOffsetY } = computeStageOffsetLimits(
    Math.min(4, Math.max(0.25, dampedScale)),
    bounds
  )
  return {
    offsetX: applyAppleRubberBandValue(finiteOr(value?.offsetX, 0), -maxOffsetX, maxOffsetX, 0.28),
    offsetY: applyAppleRubberBandValue(finiteOr(value?.offsetY, 0), minOffsetY, maxOffsetY, 0.28),
    scale: dampedScale,
  }
}

export function getLive2DFramingPreset(
  preset: Live2DFramingPresetId,
  options?: { landscape?: boolean }
): Live2DTransform {
  const source = options?.landscape ? LANDSCAPE_PRESETS[preset] : PORTRAIT_PRESETS[preset]
  return { ...source }
}

export function matchLive2DFramingPreset(
  transform: Live2DTransform,
  options?: { landscape?: boolean }
): Live2DFramingPresetId | undefined {
  const presets: Live2DFramingPresetId[] = ['full', 'half', 'closeup']
  return presets.find((id) => {
    const target = getLive2DFramingPreset(id, options)
    return (
      Math.abs(transform.scale - target.scale) <= 0.06 &&
      Math.abs(transform.offsetX - target.offsetX) <= 0.04 &&
      Math.abs(transform.offsetY - target.offsetY) <= 0.05
    )
  })
}

export function formatLive2DScalePercent(scale: number): string {
  const safe = finiteOr(scale, 1)
  return `${Math.round(Math.min(4, Math.max(0.25, safe)) * 100)}%`
}

function storageKey(modelId: string, orientation?: Live2DOrientation): string {
  return orientation ? `${STORAGE_PREFIX}${modelId}.${orientation}` : `${STORAGE_PREFIX}${modelId}`
}

export function loadLive2DTransform(
  modelId: string,
  fallback = DEFAULT_LIVE2D_TRANSFORM,
  orientation?: Live2DOrientation
): Live2DTransform {
  try {
    const primary = localStorage.getItem(storageKey(modelId, orientation))
    if (primary) {
      return normalizeLive2DTransform(JSON.parse(primary) as Partial<Live2DTransform>)
    }
    // Preserve pre-existing unsuffixed user framing on portrait upgrades without polluting landscape framing.
    if (orientation === 'portrait') {
      const legacy = localStorage.getItem(storageKey(modelId))
      if (legacy) {
        return normalizeLive2DTransform(JSON.parse(legacy) as Partial<Live2DTransform>)
      }
    }
    return { ...fallback }
  } catch {
    return { ...fallback }
  }
}

export function saveLive2DTransform(
  modelId: string,
  transform: Live2DTransform,
  orientation?: Live2DOrientation
): Live2DTransform {
  const normalized = normalizeLive2DTransform(transform)
  try {
    localStorage.setItem(storageKey(modelId, orientation), JSON.stringify(normalized))
  } catch {
    // WebView storage quota can be tight; still apply the normalized transform in-memory.
  }
  return normalized
}

export function clearLive2DTransform(modelId: string, orientation?: Live2DOrientation): Live2DTransform {
  try {
    localStorage.removeItem(storageKey(modelId, orientation))
    if (orientation === 'portrait') {
      localStorage.removeItem(storageKey(modelId))
    }
  } catch {
    // Ignore storage removal failures.
  }
  return { ...DEFAULT_LIVE2D_TRANSFORM }
}
