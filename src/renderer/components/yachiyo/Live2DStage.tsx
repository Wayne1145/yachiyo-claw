import { Application } from '@pixi/app'
import { ShaderSystem } from '@pixi/core'
import { extensions } from '@pixi/extensions'
import { Ticker, TickerPlugin } from '@pixi/ticker'
import { install as installUnsafeEval } from '@pixi/unsafe-eval'
import type { TFunction } from 'i18next'
import JSZip from 'jszip'
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { triggerHaptic } from '@/mobile/haptics'
import { getCubismCoreSupport } from '@/mobile/live2d-core-info'
import {
  createLive2DError,
  type Live2DErrorPhase,
  type Live2DUserError,
  normalizeLive2DError,
  YachiyoLive2DError,
} from '@/mobile/live2d-errors'
import {
  type Live2DAction,
  type Live2DModelDescriptor,
  loadLive2DModelBlob,
  STORED_LIVE2D_PROTOCOL,
} from '@/mobile/live2d-models'
import {
  describeLive2DMocFormat,
  getLive2DMaxFps,
  getLive2DResolution,
  type Live2DRenderQuality,
  probeLive2DMocFormat,
  resolveLive2DAssetUrl,
} from '@/mobile/live2d-performance'
import {
  clampLive2DTransformToStage,
  computeLive2DGestureTransform,
  DEFAULT_LIVE2D_TRANSFORM,
  type Live2DGestureStageRect,
  type Live2DTransform,
  type Live2DViewportBounds,
  normalizeLive2DTransform,
  rubberBandLive2DTransformToStage,
} from '@/mobile/live2d-transform'
import { CHATBOX_BUILD_PLATFORM } from '@/variables'
import type { AndroidTabPageActivity } from './android-tab-page-activity'
import { Live2DErrorPanel } from './Live2DErrorPanel'

type Cubism4Module = typeof import('pixi-live2d-display/cubism4')
type ModelInstance = Awaited<ReturnType<Cubism4Module['Live2DModel']['from']>>

export type Live2DCompanionMood = 'idle' | 'listening' | 'thinking' | 'speaking'
export type Live2DTapZone = 'head' | 'body'

export interface Live2DTapReaction {
  zone: Live2DTapZone
  x: number
  y: number
  action?: Live2DAction
}

export interface Live2DStageHandle {
  perform: (action: Live2DAction, options?: { allowPreview?: boolean }) => Promise<void>
  resetExpression: (options?: { allowPreview?: boolean }) => Promise<void>
  setAudioLevel: (level: number | undefined) => void
  getTransform: () => Live2DTransform
  setTransform: (transform: Live2DTransform, options?: { animate?: boolean }) => void
  resetTransform: (options?: { animate?: boolean }) => void
}

export interface Live2DStageProps {
  model: Live2DModelDescriptor
  speaking?: boolean
  mood?: Live2DCompanionMood
  audioLevel?: number
  activeExpressionToken?: string
  muted?: boolean
  lowPower?: boolean
  quality?: Live2DRenderQuality
  activity?: AndroidTabPageActivity
  transform?: Live2DTransform
  editMode?: boolean
  onReady?: () => void
  onRenderInfo?: (info: { width: number; height: number; scale: number }) => void
  onTransformChange?: (transform: Live2DTransform) => void
  onLiveScaleChange?: (scale: number) => void
  onTapReaction?: (reaction: Live2DTapReaction) => void
  onExpressionReset?: () => void
  onFallbackToBuiltIn?: () => void
}

interface CoreModelParameterApi {
  setParameterValueById?: (id: string, value: number, weight?: number) => void
  addParameterValueById?: (id: string, value: number, weight?: number) => void
}

interface InternalModelExtended {
  originalWidth?: number
  originalHeight?: number
  coreModel?: CoreModelParameterApi
  lipSyncIds?: string[]
  motionManager?: {
    lipSyncIds?: string[]
    isFinished?: () => boolean
    expressionManager?: { resetExpression?: () => void }
  }
  focusController?: { focus?: (x: number, y: number, instant?: boolean) => void }
  updateFocus?: () => void
  on?: (event: string, listener: () => void) => void
  off?: (event: string, listener: () => void) => void
}

interface TapRippleState {
  id: number
  x: number
  y: number
  zone: Live2DTapZone
}

interface QueuedLive2DAction {
  action: Live2DAction
  priority: 'normal' | 'force'
}

const CUBISM_CORE_PATH = '/live2d/core/live2dcubismcore.min.js'
const CUBISM_CORE_TIMEOUT_MS = 15_000
const MAX_CONSECUTIVE_CONTEXT_RECOVERIES = 3
const CONTEXT_RECOVERY_BACKOFF_MS = [260, 750, 1600] as const
const CONTEXT_HEALTHY_RESET_MS = 5_000
const LOW_POWER_MAX_FPS = 15
const PREVIEW_WINDOW_MAX_FPS = 30
const PREVIEW_EXPRESSION_WINDOW_MS = 1_500
const PREVIEW_MOTION_FALLBACK_WINDOW_MS = 2_000
const PREVIEW_MOTION_MAX_WINDOW_MS = 8_000
const PREVIEW_MOTION_MIN_RUN_MS = 250
const MAX_PENDING_ACTIONS = 4
const TAP_COOLDOWN_MS = 650
const TAP_EXPRESSION_RELAX_MS = 2_600
const TAP_RIPPLE_DURATION_MS = 540

const NEUTRAL_EXPRESSION_PATTERN = /^(zhongxin|neutral|default|normal|reset|默认|默認|正常|普通|通常)$/i
const NEGATIVE_EXPRESSION_PATTERN =
  /yanlei|leizhu|tear|cry|sad|angry|mad|upset|shock|scare|disgust|annoy|哭|泪|淚|泣|怒|生气|生氣|悲|嫌|黑脸|黑臉|吓|嚇/i
const CHEERFUL_EXPRESSION_PATTERN =
  /xiaomimi|mimiyan|smile|happy|joy|laugh|wink|blush|shy|love|glad|笑|开心|開心|高兴|高興|害羞|脸红|臉紅|眨眼|嬉|喜|照れ|笑顔/i

let runtimePromise: Promise<Cubism4Module> | undefined
let pixiRegistered = false
let unsafeEvalInstalled = false
let remoteTextureMiddlewareInstalled = false
let cachedWebGLLimits: WebGLLimits | undefined
const zipPathIndexCache = new WeakMap<JSZip, Map<string, string>>()
const TEXTURE_DECODE_CONCURRENCY = 2

function ensurePixiUnsafeEval() {
  if (unsafeEvalInstalled) return
  // Live2D shaders are compiled by Pixi. This official adapter keeps that
  // path working in WebView environments where `new Function` is blocked.
  installUnsafeEval({ ShaderSystem })
  unsafeEvalInstalled = true
}

function hasCubismCore(): boolean {
  return Boolean((window as Window & { Live2DCubismCore?: unknown }).Live2DCubismCore)
}

function isDocumentVisible(): boolean {
  return !document.hidden && document.visibilityState !== 'hidden'
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

function replaceCanvas(host: HTMLDivElement, canvas?: HTMLCanvasElement) {
  // Element.replaceChildren is unavailable in Android 11's stock WebView 83.
  // This dedicated host contains only Pixi nodes, never React status UI.
  host.textContent = ''
  if (canvas) host.appendChild(canvas)
}

function normalizeZipPath(path: string): string {
  const parts = path.replace(/\\/g, '/').replace(/^\.\//, '').split('/')
  const stack: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') {
      stack.pop()
      continue
    }
    stack.push(part)
  }
  return stack.join('/')
}

function getZipPathIndex(zip: JSZip): Map<string, string> {
  const existing = zipPathIndexCache.get(zip)
  if (existing) return existing
  const index = new Map<string, string>()
  for (const rawPath of Object.keys(zip.files)) {
    if (zip.files[rawPath]?.dir) continue
    const normalized = normalizeZipPath(rawPath)
    if (!normalized) continue
    index.set(normalized.toLocaleLowerCase(), rawPath)
  }
  zipPathIndexCache.set(zip, index)
  return index
}

function resolveZipEntry(zip: JSZip, requestedPath: string): JSZip.JSZipObject | null {
  const direct = zip.file(requestedPath)
  if (direct) return direct
  const normalized = normalizeZipPath(requestedPath)
  const normalizedDirect = zip.file(normalized)
  if (normalizedDirect) return normalizedDirect
  const matchedKey = getZipPathIndex(zip).get(normalized.toLocaleLowerCase())
  return matchedKey ? zip.file(matchedKey) : null
}

function resolveRelativeZipPath(settingsPath: string, refPath: string): string {
  const dirParts = normalizeZipPath(settingsPath).split('/').slice(0, -1)
  return normalizeZipPath([...dirParts, refPath].join('/'))
}

async function mapWithConcurrencyLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  const workerCount = Math.max(1, Math.min(limit, items.length))
  let nextIndex = 0
  const runWorker = async () => {
    while (true) {
      const current = nextIndex
      nextIndex += 1
      if (current >= items.length) return
      results[current] = await worker(items[current], current)
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  return results
}

async function downscaleOversizedTextureBlob(
  blob: Blob,
  name: string,
  maxTextureSize: number
): Promise<Blob | null> {
  if (
    !(maxTextureSize > 0) ||
    !/\.(png|webp|jpe?g)(?:[?#].*)?$/i.test(name) ||
    typeof createImageBitmap !== 'function' ||
    typeof document === 'undefined'
  ) {
    return null
  }
  try {
    const bitmap = await createImageBitmap(blob)
    try {
      const largest = Math.max(bitmap.width, bitmap.height)
      if (largest <= maxTextureSize) return null
      const scale = maxTextureSize / largest
      const width = Math.max(1, Math.floor(bitmap.width * scale))
      const height = Math.max(1, Math.floor(bitmap.height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      ctx.imageSmoothingEnabled = true
      if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(bitmap, 0, 0, width, height)
      const mime = /\.jpe?g(?:[?#].*)?$/i.test(name) ? 'image/jpeg' : 'image/png'
      return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, 0.92))
    } finally {
      bitmap.close?.()
    }
  } catch {
    return null
  }
}

async function downscaleOversizedTextureFile(file: File, maxTextureSize: number): Promise<File> {
  const resizedBlob = await downscaleOversizedTextureBlob(file, file.name, maxTextureSize)
  if (!resizedBlob) return file
  const mime = /\.jpe?g$/i.test(file.name) ? 'image/jpeg' : 'image/png'
  return new File([resizedBlob], file.name, { type: mime })
}

type FactoryMiddlewareContext = {
  live2dModel?: { once?: (event: string, listener: () => void) => void }
  settings?: {
    textures?: string[]
    resolveURL: (url: string) => string
  }
}

type FactoryMiddleware = (context: FactoryMiddlewareContext, next: (err?: unknown) => Promise<void>) => Promise<void>

const downscaleRemoteTexturesMiddleware: FactoryMiddleware = async (context, next) => {
  const maxTextureSize = cachedWebGLLimits?.maxTextureSize ?? 0
  const settings = context.settings
  // Dynamically downscale any built-in/remote texture exceeding WebGL MAX_TEXTURE_SIZE (e.g. 4K on 2048 GPUs or 8K on 4096 GPUs).
  if (
    !(maxTextureSize > 0) ||
    !settings ||
    !Array.isArray(settings.textures) ||
    settings.textures.length === 0 ||
    typeof fetch !== 'function' ||
    typeof createImageBitmap !== 'function'
  ) {
    return next()
  }

  const overrides = new Map<string, string>()
  const createdUrls: string[] = []
  const revokeCreated = () => {
    for (const url of createdUrls.splice(0, createdUrls.length)) {
      try {
        URL.revokeObjectURL(url)
      } catch {
        // Safe no-op if already released.
      }
    }
  }

  const originalResolveUrl = settings.resolveURL.bind(settings)
  await mapWithConcurrencyLimit(settings.textures, TEXTURE_DECODE_CONCURRENCY, async (texturePath) => {
    const resolved = originalResolveUrl(texturePath)
    if (!resolved || resolved.startsWith('blob:') || resolved.startsWith('data:')) return
    try {
      const response = await fetch(resolved)
      if (!response.ok) return
      const blob = await response.blob()
      const resized = await downscaleOversizedTextureBlob(blob, texturePath, maxTextureSize)
      if (!resized) return
      const resizedUrl = URL.createObjectURL(resized)
      createdUrls.push(resizedUrl)
      overrides.set(texturePath, resizedUrl)
      overrides.set(resolved, resizedUrl)
    } catch {
      // Fall back to the original asset URL when downscaling is unavailable.
    }
  })

  if (overrides.size > 0) {
    settings.resolveURL = (url: string) => overrides.get(url) ?? overrides.get(originalResolveUrl(url)) ?? originalResolveUrl(url)
    context.live2dModel?.once?.('destroy', revokeCreated)
  }

  try {
    await next()
  } catch (error) {
    revokeCreated()
    throw error
  }
}

async function loadCubismCore(): Promise<void> {
  if (hasCubismCore()) return

  const staleScripts = document.head.querySelectorAll('script[data-yachiyo-live2d-core="true"]')
  for (let i = 0; i < staleScripts.length; i += 1) {
    staleScripts[i].remove()
  }

  const script = document.createElement('script')
  script.async = true
  script.dataset.yachiyoLive2dCore = 'true'
  script.src = resolveLive2DAssetUrl(CUBISM_CORE_PATH)

  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(
        createLive2DError('L2D-CORE-001', {
          resource: CUBISM_CORE_PATH,
          technicalDetail: 'Timed out loading Cubism Core script',
        })
      )
    }, CUBISM_CORE_TIMEOUT_MS)

    const cleanup = () => {
      window.clearTimeout(timer)
      script.onload = null
      script.onerror = null
    }

    script.onload = () => {
      cleanup()
      if (hasCubismCore()) resolve()
      else reject(createLive2DError('L2D-CORE-002'))
    }
    script.onerror = () => {
      cleanup()
      reject(createLive2DError('L2D-CORE-001', { resource: CUBISM_CORE_PATH }))
    }
    document.head.appendChild(script)
  }).catch((reason) => {
    script.remove()
    throw reason
  })
}

async function ensureCubismRuntime(t: TFunction): Promise<Cubism4Module> {
  if (runtimePromise) return runtimePromise
  const pending = (async () => {
    await loadCubismCore()
    const runtime = await import('pixi-live2d-display/cubism4')
    runtime.ZipLoader.zipReader = (data: Blob) => JSZip.loadAsync(data)
    runtime.ZipLoader.getFilePaths = async (zip: JSZip) => {
      const pathIndex = getZipPathIndex(zip)
      const paths: string[] = []
      const seen = new Set<string>()
      const pushUnique = (path: string) => {
        if (!path || seen.has(path)) return
        seen.add(path)
        paths.push(path)
      }

      for (const rawPath of Object.keys(zip.files)) {
        if (zip.files[rawPath]?.dir) continue
        const normalized = normalizeZipPath(rawPath)
        if (!normalized || normalized.toLocaleLowerCase().endsWith('items_pinned_to_model.json')) continue
        pushUnique(normalized)
      }

      // ZipLoader.createSettings/unzip perform case-sensitive path checks; expose canonical aliases
      // for case-mismatched Windows-packed archives and resolve them case-insensitively in getFiles/readText.
      const settingsPath = paths.find((path) => path.toLocaleLowerCase().endsWith('.model3.json'))
      if (settingsPath) {
        const canonicalSettingsPath = settingsPath.endsWith('.model3.json')
          ? settingsPath
          : `${settingsPath.slice(0, -'.model3.json'.length)}.model3.json`
        pushUnique(canonicalSettingsPath)
        const settingsEntry = resolveZipEntry(zip, settingsPath)
        if (settingsEntry) {
          try {
            const parsed = JSON.parse(await settingsEntry.async('text')) as {
              FileReferences?: {
                Moc?: string
                Textures?: string[]
                Physics?: string
                DisplayInfo?: string
                Pose?: string
                UserData?: string
                Expressions?: Array<{ File?: string }>
                Motions?: Record<string, Array<{ File?: string; Sound?: string }>>
              }
            }
            const refs = parsed.FileReferences
            const referenced = [
              refs?.Moc,
              ...(refs?.Textures || []),
              refs?.Physics,
              refs?.DisplayInfo,
              refs?.Pose,
              refs?.UserData,
              ...(refs?.Expressions || []).map((item) => item.File),
              ...Object.values(refs?.Motions || {}).flatMap((list) => list.flatMap((item) => [item.File, item.Sound])),
            ].filter((item): item is string => Boolean(item))

            for (const ref of referenced) {
              const resolved = resolveRelativeZipPath(canonicalSettingsPath, ref)
              if (pathIndex.has(resolved.toLocaleLowerCase())) {
                pushUnique(resolved)
              }
            }
          } catch {
            // Invalid settings JSON is surfaced later by Cubism settings parsing.
          }
        }
      }
      return paths
    }
    runtime.ZipLoader.getFiles = (zip: JSZip, paths: string[]) => {
      const maxTextureSize = cachedWebGLLimits?.maxTextureSize ?? 0
      return mapWithConcurrencyLimit(paths, TEXTURE_DECODE_CONCURRENCY, async (path) => {
        const entry = resolveZipEntry(zip, path)
        if (!entry) throw new Error(String(t('Live2D ZIP 文件不存在：{{path}}', { path })))
        const file = new File([await entry.async('blob')], path.split('/').pop() || path)
        return maxTextureSize > 0 ? downscaleOversizedTextureFile(file, maxTextureSize) : file
      })
    }
    runtime.ZipLoader.readText = async (zip: JSZip, path: string) =>
      (await resolveZipEntry(zip, path)?.async('text')) || ''
    if (!remoteTextureMiddlewareInstalled) {
      let factory: { live2DModelMiddlewares?: unknown[]; setupEssentials?: unknown } | undefined
      try {
        factory = (
          runtime as unknown as {
            Live2DFactory?: { live2DModelMiddlewares?: unknown[]; setupEssentials?: unknown }
          }
        ).Live2DFactory
      } catch {
        factory = undefined
      }
      if (Array.isArray(factory?.live2DModelMiddlewares)) {
        const middlewares = factory.live2DModelMiddlewares
        if (!middlewares.includes(downscaleRemoteTexturesMiddleware)) {
          const essentialsIndex = factory.setupEssentials ? middlewares.indexOf(factory.setupEssentials) : -1
          if (essentialsIndex >= 0) {
            middlewares.splice(essentialsIndex, 0, downscaleRemoteTexturesMiddleware)
          } else {
            middlewares.push(downscaleRemoteTexturesMiddleware)
          }
        }
        remoteTextureMiddlewareInstalled = true
      }
    }
    if (!pixiRegistered) {
      extensions.add(TickerPlugin)
      runtime.Live2DModel.registerTicker(Ticker)
      pixiRegistered = true
    }
    return runtime
  })()
  runtimePromise = pending

  try {
    return await pending
  } catch (reason) {
    // Do not permanently cache transient WebView or Cubism load failures.
    if (runtimePromise === pending) runtimePromise = undefined
    throw reason
  }
}

type WebGLLimits = {
  maxRenderbufferSize: number
  maxTextureSize: number
}

function getWebGLLimits(): WebGLLimits {
  if (cachedWebGLLimits) return cachedWebGLLimits
  try {
    const canvas = document.createElement('canvas')
    const context =
      canvas.getContext('webgl2', { alpha: false, antialias: false }) ||
      canvas.getContext('webgl', { alpha: false, antialias: false })
    if (!context) throw createLive2DError('L2D-WEBGL-001')

    let maxRenderbufferSize: unknown
    let maxTextureSize: unknown
    try {
      maxRenderbufferSize = context.getParameter(context.MAX_RENDERBUFFER_SIZE)
      maxTextureSize =
        typeof context.MAX_TEXTURE_SIZE === 'number' ? context.getParameter(context.MAX_TEXTURE_SIZE) : undefined
    } catch {
      // Fall back to safe defaults if WebGL driver throws during capability query.
    } finally {
      try {
        context.getExtension('WEBGL_lose_context')?.loseContext()
      } catch {
        // Ignore teardown errors on lost contexts.
      }
    }
    cachedWebGLLimits = {
      maxRenderbufferSize:
        typeof maxRenderbufferSize === 'number' && maxRenderbufferSize > 0 ? maxRenderbufferSize : 4096,
      maxTextureSize: typeof maxTextureSize === 'number' && maxTextureSize > 0 ? maxTextureSize : 4096,
    }
    return cachedWebGLLimits
  } catch (reason) {
    if (reason instanceof YachiyoLive2DError) throw reason
    throw createLive2DError('L2D-WEBGL-001', {
      technicalDetail: reason instanceof Error ? reason.message : String(reason),
    })
  }
}

function isAndroidRuntime(): boolean {
  return (
    CHATBOX_BUILD_PLATFORM === 'android' || (typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent))
  )
}

function getQualityCandidates(quality: Live2DRenderQuality): Live2DRenderQuality[] {
  const candidates: Live2DRenderQuality[] =
    quality === 'native' || quality === 'supersample'
      ? [quality, 'high', 'balanced', 'performance']
      : quality === 'high'
        ? [quality, 'balanced', 'performance']
        : quality === 'balanced'
          ? [quality, 'performance']
          : [quality]
  return [...new Set(candidates)]
}

function getNaturalModelSize(model: ModelInstance): { width: number; height: number } {
  return {
    width: Math.max(1, model.width / Math.max(model.scale.x, 0.0001)),
    height: Math.max(1, model.height / Math.max(model.scale.y, 0.0001)),
  }
}

function fitModel(
  model: ModelInstance,
  width: number,
  height: number,
  transform: Live2DTransform,
  cachedNaturalSize?: { width: number; height: number }
) {
  const natural = cachedNaturalSize ?? getNaturalModelSize(model)
  const scale = Math.min(width / natural.width, height / natural.height) * 0.96 * transform.scale
  model.anchor.set(0.5, 0.5)
  model.scale.set(scale)
  model.position.set(width / 2 + transform.offsetX * width, height / 2 + transform.offsetY * height)
}

export function computeNextMouthOpen(
  nowMs: number,
  speaking: boolean,
  audioLevel: number | undefined,
  currentMouth: number,
  deltaMS = 16.67
): number {
  const stepScale = Math.max(0.25, Math.min(4, (Number.isFinite(deltaMS) && deltaMS > 0 ? deltaMS : 16.67) / 16.67))
  if (!speaking) {
    const decayed = currentMouth * Math.pow(0.72, stepScale)
    return decayed < 0.01 ? 0 : decayed
  }
  const tSec = nowMs / 1000
  const syllablePrimary = 0.5 + 0.5 * Math.sin(tSec * 12.6)
  // Distinguish real RMS streams (number, including <= 0.015 pauses) from sources with no RMS (undefined).
  if (typeof audioLevel === 'number' && Number.isFinite(audioLevel)) {
    const clampedAudio = Math.min(1, Math.max(0, audioLevel))
    if (clampedAudio <= 0.015) {
      const decayed = currentMouth * Math.pow(0.62, stepScale)
      return decayed < 0.01 ? 0 : decayed
    }
    const target = Math.min(1, 0.08 + clampedAudio * 0.88 + syllablePrimary * 0.04)
    const alpha60 = target > currentMouth ? 0.52 : 0.34
    const smoothing = 1 - Math.pow(1 - alpha60, stepScale)
    return currentMouth + (target - currentMouth) * smoothing
  }
  const syllableSecondary = 0.5 + 0.5 * Math.sin(tSec * 5.4 + 1.15)
  const cadenceGate = 0.32 + 0.68 * Math.max(0, Math.sin(tSec * 2.15 + 0.35))
  const synthetic = 0.14 + (syllablePrimary * 0.58 + syllableSecondary * 0.42) * cadenceGate * 0.76
  const syntheticSmoothing = 1 - Math.pow(1 - 0.38, stepScale)
  return currentMouth + (Math.min(0.95, synthetic) - currentMouth) * syntheticSmoothing
}

function findNeutralExpression(actions: Live2DAction[]): Live2DAction | undefined {
  return actions.find((action) => action.kind === 'expression' && NEUTRAL_EXPRESSION_PATTERN.test(action.token))
}

function pickTapAction(actions: Live2DAction[], zone: Live2DTapZone, cycleIndex: number): Live2DAction | undefined {
  if (!actions.length) return undefined
  const motions = actions.filter((action) => action.kind === 'motion')
  const expressions = actions.filter((action) => action.kind === 'expression')
  const nonNegativeExpressions = expressions.filter((action) => !NEGATIVE_EXPRESSION_PATTERN.test(action.token))
  const expressiveFriendly = nonNegativeExpressions.filter((action) => !NEUTRAL_EXPRESSION_PATTERN.test(action.token))

  if (zone === 'head') {
    const headMotion = motions.find((action) => /head|pat|hair|happy|joy|tap|摸头|头/i.test(action.token))
    if (headMotion) return headMotion
    const cheerful = nonNegativeExpressions.filter((action) => CHEERFUL_EXPRESSION_PATTERN.test(action.token))
    if (cheerful.length > 0) return cheerful[cycleIndex % cheerful.length]
    if (expressiveFriendly.length > 0) return expressiveFriendly[cycleIndex % expressiveFriendly.length]
  } else {
    const bodyMotion = motions.find((action) => /body|tap|wave|greet|idle|戳|挥手/i.test(action.token))
    if (bodyMotion) return bodyMotion
    if (expressiveFriendly.length > 0) return expressiveFriendly[cycleIndex % expressiveFriendly.length]
    if (nonNegativeExpressions.length > 0) return nonNegativeExpressions[cycleIndex % nonNegativeExpressions.length]
  }

  return motions[cycleIndex % motions.length] || nonNegativeExpressions[cycleIndex % nonNegativeExpressions.length]
}

function pickMoodMotion(actions: Live2DAction[], mood: Live2DCompanionMood): Live2DAction | undefined {
  const motions = actions.filter((action) => action.kind === 'motion')
  if (!motions.length) return undefined
  if (mood === 'thinking') {
    return motions.find((action) => /think|ponder|wait|idle|思考/i.test(action.token))
  }
  if (mood === 'speaking') {
    return motions.find((action) => /speak|talk|chat|explain|说话/i.test(action.token))
  }
  return undefined
}

function resolveLipSyncParameterIds(internalModel?: InternalModelExtended): string[] {
  const fromManager = internalModel?.motionManager?.lipSyncIds
  if (Array.isArray(fromManager) && fromManager.length > 0) return fromManager
  const fromInternal = internalModel?.lipSyncIds
  if (Array.isArray(fromInternal) && fromInternal.length > 0) return fromInternal
  return ['ParamMouthOpenY']
}

function resetModelExpressionInstance(instance: ModelInstance, actions: Live2DAction[]): Promise<void> {
  const neutralName = findNeutralExpression(actions)?.expressionName
  if (neutralName) {
    return Promise.resolve(instance.expression(neutralName)).then(() => undefined)
  }
  const exprManager = (instance.internalModel as unknown as InternalModelExtended | undefined)?.motionManager
    ?.expressionManager
  exprManager?.resetExpression?.()
  return Promise.resolve()
}

function assertTextureLimits(
  instance: ModelInstance,
  maxTextureSize: number,
  resource: string
): void {
  const textures = (
    instance as unknown as {
      textures?: Array<{ baseTexture?: { realWidth?: number; realHeight?: number } }>
    }
  ).textures
  if (!Array.isArray(textures)) return
  for (const texture of textures) {
    const width = texture?.baseTexture?.realWidth ?? 0
    const height = texture?.baseTexture?.realHeight ?? 0
    if (width > maxTextureSize || height > maxTextureSize) {
      throw createLive2DError('L2D-TEX-002', {
        resource,
        technicalDetail: `Texture ${width}x${height} exceeds WebGL MAX_TEXTURE_SIZE ${maxTextureSize}`,
      })
    }
  }
}

function destroyPixiApplication(
  app: Application,
  options?: { children?: boolean; texture?: boolean; baseTexture?: boolean }
): void {
  let gl: WebGLRenderingContext | null = null
  try {
    const renderer = app.renderer as unknown as { gl?: WebGLRenderingContext | null } | undefined
    if (renderer?.gl) {
      gl = renderer.gl
    } else if (typeof app.view?.getContext === 'function') {
      gl = (app.view.getContext('webgl2') || app.view.getContext('webgl')) as WebGLRenderingContext | null
    }
  } catch {
    gl = null
  }
  try {
    app.destroy(true, options)
  } catch {
    // WebGL may already be lost while the WebView is being torn down.
  } finally {
    try {
      gl?.getExtension?.('WEBGL_lose_context')?.loseContext?.()
    } catch {
      // Ignore if context is already lost or extension is unavailable.
    }
  }
}

export const Live2DStage = forwardRef<Live2DStageHandle, Live2DStageProps>(function Live2DStage(
  {
    model: descriptor,
    speaking = false,
    mood,
    audioLevel,
    activeExpressionToken,
    muted = false,
    lowPower = false,
    quality = 'high',
    activity = 'active',
    transform,
    editMode = false,
    onReady,
    onRenderInfo,
    onTransformChange,
    onLiveScaleChange,
    onTapReaction,
    onExpressionReset,
    onFallbackToBuiltIn,
  },
  ref
) {
  const { t } = useTranslation()
  // Pixi owns this node's children. Keep React-rendered status UI outside it so
  // renderer teardown cannot remove a node that React still expects to own.
  const stageRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const appRef = useRef<Application>()
  const modelRef = useRef<ModelInstance>()
  const naturalSizeRef = useRef<{ width: number; height: number } | undefined>(undefined)
  const descriptorRef = useRef(descriptor)
  const activityRef = useRef(activity)
  const editModeRef = useRef(editMode)
  const lowPowerRef = useRef(lowPower)
  const baseMaxFpsRef = useRef(60)
  const onReadyRef = useRef(onReady)
  const onRenderInfoRef = useRef(onRenderInfo)
  const onTransformChangeRef = useRef(onTransformChange)
  const onLiveScaleChangeRef = useRef(onLiveScaleChange)
  const onTapReactionRef = useRef(onTapReaction)
  const onExpressionResetRef = useRef(onExpressionReset)
  const onFallbackToBuiltInRef = useRef(onFallbackToBuiltIn)
  const hasRetainedInstanceRef = useRef(false)
  const effectiveSpeaking = speaking && !muted && activity === 'active'
  const effectiveMood: Live2DCompanionMood = effectiveSpeaking ? 'speaking' : mood || 'idle'
  const speakingRef = useRef(effectiveSpeaking)
  const moodRef = useRef<Live2DCompanionMood>(effectiveMood)
  const audioLevelRef = useRef(audioLevel)
  const prevAudioLevelPropRef = useRef(audioLevel)
  const activeExpressionTokenRef = useRef<string | undefined>(activeExpressionToken)
  const prevActiveExpressionPropRef = useRef<string | undefined>(activeExpressionToken)
  const contextRecoveryCountRef = useRef(0)
  const contextLossCountedRef = useRef(false)
  const recoveryModeRef = useRef(false)
  const pendingContextRestoreRef = useRef(false)
  const activeElapsedMsRef = useRef(0)
  const lastDeltaMsRef = useRef(16.67)
  const tickerPausedRef = useRef(false)
  const pendingActionsRef = useRef<QueuedLive2DAction[]>([])
  const recoveryIdentityRef = useRef({ source: descriptor.source, quality })
  const transformRef = useRef(normalizeLive2DTransform(transform ?? DEFAULT_LIVE2D_TRANSFORM))
  const displayTransformRef = useRef<Live2DTransform>({ ...transformRef.current })
  const animatingTransformRef = useRef(false)
  const viewportRef = useRef({ width: 1, height: 1 })
  const pointersRef = useRef(new Map<number, { x: number; y: number }>())
  const gestureRafRef = useRef<number | undefined>(undefined)
  const gesturePendingTransformRef = useRef<Live2DTransform | undefined>(undefined)
  const previewWindowTimerRef = useRef<number | undefined>(undefined)
  const previewWindowActiveRef = useRef(false)
  const previewKindRef = useRef<'expression' | 'motion'>('expression')
  const previewStartedAtRef = useRef(0)
  const crossedNeutralScaleRef = useRef(false)
  const rawGestureTransformRef = useRef<Live2DTransform | undefined>(undefined)
  const gestureVelocityRef = useRef<
    { vx: number; vy: number; lastX: number; lastY: number; lastT: number } | undefined
  >(undefined)
  const gestureRef = useRef<{
    transform: Live2DTransform
    centerX: number
    centerY: number
    distance: number
    pinching: boolean
    stageRect: Live2DGestureStageRect
  }>()
  const tapCandidateRef = useRef<{ pointerId: number; x: number; y: number; time: number; moved: boolean }>()
  const lastTapTimeRef = useRef(0)
  const tapCycleRef = useRef(0)
  const tapExpressionGenRef = useRef(0)
  const tapRelaxTimerRef = useRef<number>()
  const tapImpulseRef = useRef<{ x: number; y: number; tilt: number; expiresAt: number }>({
    x: 0,
    y: 0,
    tilt: 0,
    expiresAt: 0,
  })
  const ambientGazeRef = useRef<{ x: number; y: number; nextAt: number }>({ x: 0, y: 0, nextAt: 0 })
  const mouthOpenRef = useRef(0)
  const mouthWasActiveRef = useRef(false)
  const lastMoodMotionRef = useRef<Live2DCompanionMood>('idle')
  const rippleIdRef = useRef(0)
  const rippleTimerRef = useRef<number>()

  const [retryKey, setRetryKey] = useState(0)
  const [error, setError] = useState<Live2DUserError>()
  const [ready, setReady] = useState(false)
  const [tapRipple, setTapRipple] = useState<TapRippleState>()

  descriptorRef.current = descriptor
  activityRef.current = activity
  editModeRef.current = editMode
  lowPowerRef.current = lowPower
  onReadyRef.current = onReady
  onRenderInfoRef.current = onRenderInfo
  onTransformChangeRef.current = onTransformChange
  onLiveScaleChangeRef.current = onLiveScaleChange
  onTapReactionRef.current = onTapReaction
  onExpressionResetRef.current = onExpressionReset
  onFallbackToBuiltInRef.current = onFallbackToBuiltIn
  if (activity === 'inactive') hasRetainedInstanceRef.current = false
  speakingRef.current = effectiveSpeaking
  moodRef.current = effectiveMood
  if (prevAudioLevelPropRef.current !== audioLevel) {
    prevAudioLevelPropRef.current = audioLevel
    audioLevelRef.current = audioLevel
  }
  if (prevActiveExpressionPropRef.current !== activeExpressionToken) {
    prevActiveExpressionPropRef.current = activeExpressionToken
    activeExpressionTokenRef.current = activeExpressionToken
  }

  if (recoveryIdentityRef.current.source !== descriptor.source || recoveryIdentityRef.current.quality !== quality) {
    recoveryIdentityRef.current = { source: descriptor.source, quality }
    recoveryModeRef.current = false
    contextRecoveryCountRef.current = 0
    contextLossCountedRef.current = false
    pendingContextRestoreRef.current = false
    pendingActionsRef.current = []
    activeExpressionTokenRef.current = activeExpressionToken
  }

  const getStageBounds = useCallback((): Live2DViewportBounds | undefined => {
    const instance = modelRef.current
    if (!instance) return undefined
    const natural = naturalSizeRef.current ?? getNaturalModelSize(instance)
    return {
      stageWidth: viewportRef.current.width,
      stageHeight: viewportRef.current.height,
      modelWidth: natural.width,
      modelHeight: natural.height,
    }
  }, [])

  const cancelPendingGestureFrame = useCallback(() => {
    if (gestureRafRef.current !== undefined) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(gestureRafRef.current)
      }
      gestureRafRef.current = undefined
    }
    gesturePendingTransformRef.current = undefined
  }, [])

  const flushGestureFrame = useCallback(() => {
    if (gestureRafRef.current !== undefined) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(gestureRafRef.current)
      }
      gestureRafRef.current = undefined
    }
    const pending = gesturePendingTransformRef.current
    gesturePendingTransformRef.current = undefined
    if (!pending) return
    const instance = modelRef.current
    if (instance) {
      fitModel(instance, viewportRef.current.width, viewportRef.current.height, pending, naturalSizeRef.current)
    }
    onLiveScaleChangeRef.current?.(pending.scale)
  }, [])

  const scheduleGestureFrame = useCallback(
    (next: Live2DTransform) => {
      gesturePendingTransformRef.current = next
      if (gestureRafRef.current !== undefined) return
      if (typeof requestAnimationFrame === 'function') {
        gestureRafRef.current = requestAnimationFrame(() => {
          gestureRafRef.current = undefined
          const pending = gesturePendingTransformRef.current
          gesturePendingTransformRef.current = undefined
          if (!pending) return
          const instance = modelRef.current
          if (instance) {
            fitModel(instance, viewportRef.current.width, viewportRef.current.height, pending, naturalSizeRef.current)
          }
          onLiveScaleChangeRef.current?.(pending.scale)
        })
      } else {
        flushGestureFrame()
      }
    },
    [flushGestureFrame]
  )

  const applyTransform = useCallback(
    (
      next: Live2DTransform,
      options?: { clampToStage?: boolean; animate?: boolean; notify?: boolean }
    ) => {
      const normalized = options?.clampToStage
        ? clampLive2DTransformToStage(next, getStageBounds())
        : normalizeLive2DTransform(next)
      transformRef.current = normalized
      const instance = modelRef.current
      const shouldAnimate = Boolean(
        options?.animate &&
          instance &&
          activityRef.current === 'active' &&
          isDocumentVisible() &&
          !prefersReducedMotion()
      )
      if (shouldAnimate) {
        animatingTransformRef.current = true
      } else {
        animatingTransformRef.current = false
        displayTransformRef.current = { ...normalized }
        if (instance) {
          fitModel(instance, viewportRef.current.width, viewportRef.current.height, normalized, naturalSizeRef.current)
        }
      }
      onLiveScaleChangeRef.current?.(normalized.scale)
      if (options?.notify) {
        onTransformChangeRef.current?.({ ...normalized })
      }
    },
    [getStageBounds]
  )

  const stopPreviewAnimationWindow = useCallback(() => {
    if (previewWindowTimerRef.current !== undefined) {
      window.clearTimeout(previewWindowTimerRef.current)
      previewWindowTimerRef.current = undefined
    }
    if (!previewWindowActiveRef.current) return
    previewWindowActiveRef.current = false
    const ticker = appRef.current?.ticker
    if (!ticker) return
    if ('maxFPS' in ticker) {
      ticker.maxFPS = lowPowerRef.current ? Math.min(LOW_POWER_MAX_FPS, baseMaxFpsRef.current) : baseMaxFpsRef.current
    }
    if (activityRef.current !== 'active' || !isDocumentVisible()) {
      tickerPausedRef.current = true
      ticker.stop()
    }
  }, [])

  const startPreviewAnimationWindow = useCallback(
    (instance: ModelInstance, durationMs: number, kind: 'expression' | 'motion' = 'expression') => {
      const app = appRef.current
      if (activityRef.current !== 'preview' || !isDocumentVisible() || !app) return
      if (previewWindowTimerRef.current !== undefined) {
        window.clearTimeout(previewWindowTimerRef.current)
        previewWindowTimerRef.current = undefined
      }
      // Paint frame 0 immediately, then run a bounded 30fps preview window so expressions fade in
      // and motions finish naturally (stopped early once motionManager.isFinished() returns true).
      try {
        if (typeof instance.update === 'function') instance.update(16.67)
        if (typeof app.render === 'function') app.render()
      } catch {
        // Guard transient WebGL errors during preview paint.
      }
      previewWindowActiveRef.current = true
      previewKindRef.current = kind
      previewStartedAtRef.current = performance.now()
      tickerPausedRef.current = true
      if ('maxFPS' in app.ticker) {
        app.ticker.maxFPS = Math.min(PREVIEW_WINDOW_MAX_FPS, baseMaxFpsRef.current)
      }
      app.ticker.start()
      previewWindowTimerRef.current = window.setTimeout(() => {
        previewWindowTimerRef.current = undefined
        stopPreviewAnimationWindow()
      }, durationMs)
    },
    [stopPreviewAnimationWindow]
  )

  const performAction = useCallback(
    async (action: Live2DAction, priority: 'normal' | 'force' = 'force', allowPreview = false) => {
      const instance = modelRef.current
      const isVisible = isDocumentVisible()
      const canPreviewAction =
        allowPreview &&
        activityRef.current === 'preview' &&
        isVisible &&
        ((action.kind === 'expression' && Boolean(action.expressionName)) ||
          (action.kind === 'motion' && Boolean(action.motionGroup)))
      if ((activityRef.current !== 'active' && !canPreviewAction) || !isVisible || !instance) {
        if (priority === 'force') {
          const queue = pendingActionsRef.current
          if (action.kind === 'expression') {
            const filtered = queue.filter((item) => item.action.kind !== 'expression')
            filtered.push({ action, priority })
            pendingActionsRef.current = filtered.slice(-MAX_PENDING_ACTIONS)
          } else {
            queue.push({ action, priority })
            if (queue.length > MAX_PENDING_ACTIONS) queue.splice(0, queue.length - MAX_PENDING_ACTIONS)
          }
        }
        return
      }
      if (action.kind === 'expression' && action.expressionName) {
        tapExpressionGenRef.current += 1
        if (tapRelaxTimerRef.current !== undefined) {
          window.clearTimeout(tapRelaxTimerRef.current)
          tapRelaxTimerRef.current = undefined
        }
        activeExpressionTokenRef.current = action.token || action.expressionName
        await instance.expression(action.expressionName)
        if (canPreviewAction) startPreviewAnimationWindow(instance, PREVIEW_EXPRESSION_WINDOW_MS, 'expression')
      } else if (action.kind === 'motion' && action.motionGroup) {
        const runtime = await ensureCubismRuntime(t)
        const level =
          priority === 'normal'
            ? runtime.MotionPriority.NORMAL ?? runtime.MotionPriority.FORCE
            : runtime.MotionPriority.FORCE
        await instance.motion(action.motionGroup, action.motionIndex ?? 0, level)
        if (canPreviewAction) {
          const internalModel = instance.internalModel as unknown as InternalModelExtended | undefined
          const tracksMotionFinish = typeof internalModel?.motionManager?.isFinished === 'function'
          startPreviewAnimationWindow(
            instance,
            tracksMotionFinish ? PREVIEW_MOTION_MAX_WINDOW_MS : PREVIEW_MOTION_FALLBACK_WINDOW_MS,
            'motion'
          )
        }
      }
    },
    [startPreviewAnimationWindow, t]
  )

  const flushPendingActions = useCallback(() => {
    if (activityRef.current !== 'active' || !isDocumentVisible() || !modelRef.current) return
    const queued = pendingActionsRef.current.splice(0, pendingActionsRef.current.length)
    for (const item of queued) {
      void performAction(item.action, item.priority).catch(() => undefined)
    }
  }, [performAction])

  const resetExpression = useCallback(
    async (options?: { allowPreview?: boolean }) => {
      const isVisible = isDocumentVisible()
      const allowPreview = Boolean(options?.allowPreview && activityRef.current === 'preview')
      if ((activityRef.current !== 'active' && !allowPreview) || !isVisible) return
      const instance = modelRef.current
      if (!instance) return
      tapExpressionGenRef.current += 1
      if (tapRelaxTimerRef.current !== undefined) {
        window.clearTimeout(tapRelaxTimerRef.current)
        tapRelaxTimerRef.current = undefined
      }
      activeExpressionTokenRef.current = undefined
      await resetModelExpressionInstance(instance, descriptorRef.current.actions)
      if (allowPreview) startPreviewAnimationWindow(instance, PREVIEW_EXPRESSION_WINDOW_MS)
    },
    [startPreviewAnimationWindow]
  )

  useImperativeHandle(ref, () => ({
    perform: (action, options) => performAction(action, 'force', Boolean(options?.allowPreview)),
    resetExpression,
    setAudioLevel: (level) => {
      audioLevelRef.current = level
    },
    getTransform: () => ({ ...transformRef.current }),
    setTransform: (next, options) => applyTransform(next, { animate: options?.animate }),
    resetTransform: (options) => applyTransform(DEFAULT_LIVE2D_TRANSFORM, { animate: options?.animate }),
  }))

  useEffect(() => {
    // Never overwrite live gesture transform with stale parent props mid-drag/pinch.
    if (pointersRef.current.size > 0) return
    applyTransform(transform ?? DEFAULT_LIVE2D_TRANSFORM)
  }, [applyTransform, transform])

  useEffect(() => {
    const ticker = appRef.current?.ticker
    if (!ticker || !('maxFPS' in ticker)) return
    ticker.maxFPS = lowPower ? Math.min(LOW_POWER_MAX_FPS, baseMaxFpsRef.current) : baseMaxFpsRef.current
  }, [lowPower])

  useEffect(() => {
    const view = appRef.current?.view
    if (view) {
      view.style.touchAction = editMode ? 'none' : ''
    }
    if (!editMode) {
      cancelPendingGestureFrame()
      pointersRef.current.clear()
      gestureRef.current = undefined
      return
    }
    tapCandidateRef.current = undefined
    const stage = stageRef.current
    if (!stage) return
    // Non-passive touch listeners block Android WebView native pinch-zoom/scroll takeover (pointercancel)
    // without interfering with PointerEvents delivery.
    const preventNativeTouch = (event: TouchEvent) => {
      if (event.target instanceof Element && event.target.closest('.yachiyo-live2d-error-panel')) return
      if (event.cancelable) event.preventDefault()
    }
    stage.addEventListener('touchstart', preventNativeTouch, { passive: false })
    stage.addEventListener('touchmove', preventNativeTouch, { passive: false })
    return () => {
      stage.removeEventListener('touchstart', preventNativeTouch)
      stage.removeEventListener('touchmove', preventNativeTouch)
    }
  }, [cancelPendingGestureFrame, editMode])

  useEffect(() => {
    if (!ready || activity !== 'active' || !isDocumentVisible()) return
    if (lastMoodMotionRef.current === effectiveMood) return
    lastMoodMotionRef.current = effectiveMood
    const moodMotion = pickMoodMotion(descriptorRef.current.actions, effectiveMood)
    if (moodMotion) {
      void performAction(moodMotion, 'normal').catch(() => undefined)
    }
  }, [activity, effectiveMood, performAction, ready])

  useEffect(
    () => () => {
      cancelPendingGestureFrame()
      stopPreviewAnimationWindow()
      if (tapRelaxTimerRef.current !== undefined) window.clearTimeout(tapRelaxTimerRef.current)
      if (rippleTimerRef.current !== undefined) window.clearTimeout(rippleTimerRef.current)
    },
    [cancelPendingGestureFrame, stopPreviewAnimationWindow]
  )

  const beginGesture = useCallback((preserveRaw = false) => {
    const points = [...pointersRef.current.values()]
    if (points.length === 0) {
      gestureRef.current = undefined
      rawGestureTransformRef.current = undefined
      gestureVelocityRef.current = undefined
      return
    }
    // Capture the live visual transform so grabbing mid-preset ease never teleports to the end target.
    if (animatingTransformRef.current) {
      transformRef.current = { ...displayTransformRef.current }
      animatingTransformRef.current = false
      rawGestureTransformRef.current = undefined
    }
    const first = points[0]
    const second = points[1] ?? first
    const pinching = points.length >= 2
    const rect = stageRef.current?.getBoundingClientRect()
    const stageRect: Live2DGestureStageRect = {
      left: rect?.left ?? 0,
      top: rect?.top ?? 0,
      width: rect && rect.width > 0 ? rect.width : Math.max(1, viewportRef.current.width),
      height: rect && rect.height > 0 ? rect.height : Math.max(1, viewportRef.current.height),
    }
    // When handing off 2-finger <-> 1-finger mid-gesture, anchor on the undamped raw transform
    // so rubber-band resistance is never stacked twice causing a visible snap.
    const anchorTransform =
      preserveRaw && rawGestureTransformRef.current
        ? { ...rawGestureTransformRef.current }
        : { ...transformRef.current }
    rawGestureTransformRef.current = { ...anchorTransform }
    gestureVelocityRef.current = pinching
      ? undefined
      : { vx: 0, vy: 0, lastX: first.x, lastY: first.y, lastT: performance.now() }
    crossedNeutralScaleRef.current = Math.abs(anchorTransform.scale - 1) <= 0.03
    gestureRef.current = {
      transform: anchorTransform,
      centerX: (first.x + second.x) / 2,
      centerY: (first.y + second.y) / 2,
      distance: pinching ? Math.hypot(second.x - first.x, second.y - first.y) : 0,
      pinching,
      stageRect,
    }
  }, [])

  const triggerTapAt = useCallback(
    (localX: number, localY: number) => {
      const instance = modelRef.current
      const stageWidth = Math.max(1, viewportRef.current.width)
      const stageHeight = Math.max(1, viewportRef.current.height)
      if (!instance || !ready || activityRef.current !== 'active') return

      const now = performance.now()
      const virtualNow = activeElapsedMsRef.current
      const focusX = Math.max(-1, Math.min(1, ((localX / stageWidth) - 0.5) * 2))
      const focusY = Math.max(-1, Math.min(1, (0.5 - (localY / stageHeight)) * 2))

      let zone: Live2DTapZone | undefined
      try {
        const hitAreas = typeof instance.hitTest === 'function' ? instance.hitTest(localX, localY) : []
        if (hitAreas.length > 0) {
          zone = hitAreas.some((area) => /head|face|hair|头|臉|脸/i.test(area)) ? 'head' : 'body'
        }
      } catch {
        // Some models omit hit areas; fall back to rendered bounds below.
      }

      if (!zone) {
        let hitBounds: { x: number; y: number; width: number; height: number } | undefined
        try {
          if (typeof instance.getBounds === 'function') {
            const b = instance.getBounds()
            if (b && b.width > 10 && b.height > 10) hitBounds = b
          }
        } catch {
          // Minimal mocks may not implement Pixi getBounds.
        }
        if (hitBounds) {
          // Inset vertical transparent canvas margin so head-pat zone stays aligned even when zoomed.
          const topMargin = hitBounds.height * 0.06
          const visibleTop = Math.max(0, hitBounds.y + topMargin)
          const visibleHeight = Math.max(1, hitBounds.height - topMargin * 2)
          const insideX = localX >= hitBounds.x - 18 && localX <= hitBounds.x + hitBounds.width + 18
          const insideY = localY >= hitBounds.y - 18 && localY <= hitBounds.y + hitBounds.height + 18
          if (insideX && insideY) {
            const relativeY = (localY - visibleTop) / visibleHeight
            zone = relativeY <= 0.36 ? 'head' : 'body'
          }
        } else {
          zone = localY <= stageHeight * 0.44 ? 'head' : 'body'
        }
      }

      if (!zone) {
        // Gentle gaze glance when tapping empty space around the character.
        tapImpulseRef.current = { x: focusX * 0.75, y: focusY * 0.75, tilt: 0, expiresAt: virtualNow + 1200 }
        return
      }

      if (now - lastTapTimeRef.current < TAP_COOLDOWN_MS) return
      lastTapTimeRef.current = now
      triggerHaptic('impact-light')

      tapImpulseRef.current = {
        x: focusX * 0.6,
        y: zone === 'head' ? Math.min(0.8, focusY + 0.35) : focusY * 0.5,
        tilt: zone === 'head' ? (focusX >= 0 ? -9 : 9) : focusX >= 0 ? 5 : -5,
        expiresAt: virtualNow + 760,
      }

      const nextRippleId = ++rippleIdRef.current
      setTapRipple({ id: nextRippleId, x: localX, y: localY, zone })
      if (rippleTimerRef.current !== undefined) window.clearTimeout(rippleTimerRef.current)
      rippleTimerRef.current = window.setTimeout(() => {
        setTapRipple((current) => (current?.id === nextRippleId ? undefined : current))
      }, TAP_RIPPLE_DURATION_MS)

      const action = pickTapAction(descriptorRef.current.actions, zone, tapCycleRef.current++)
      if (action) {
        const gen = ++tapExpressionGenRef.current
        if (action.kind === 'expression' && action.expressionName) {
          activeExpressionTokenRef.current = action.token || action.expressionName
          void instance.expression(action.expressionName).catch(() => undefined)
          if (tapRelaxTimerRef.current !== undefined) window.clearTimeout(tapRelaxTimerRef.current)
          tapRelaxTimerRef.current = window.setTimeout(() => {
            if (tapExpressionGenRef.current === gen && activityRef.current === 'active' && modelRef.current === instance) {
              activeExpressionTokenRef.current = undefined
              void resetModelExpressionInstance(instance, descriptorRef.current.actions).catch(() => undefined)
              onExpressionResetRef.current?.()
            }
          }, TAP_EXPRESSION_RELAX_MS)
        } else if (action.kind === 'motion') {
          void performAction(action, 'normal').catch(() => undefined)
        }
      }

      onTapReactionRef.current?.({ zone, x: localX, y: localY, action })
    },
    [performAction, ready]
  )

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (activityRef.current !== 'active') return
      if (editMode) {
        event.preventDefault()
        // Clear stale ghost pointers if a fresh primary touch begins with leftover entries.
        if (event.isPrimary && pointersRef.current.size > 0 && !pointersRef.current.has(event.pointerId)) {
          pointersRef.current.clear()
        }
        // Only track up to 2 active fingers for 1-finger pan / 2-finger focal pinch.
        if (pointersRef.current.size >= 2 && !pointersRef.current.has(event.pointerId)) {
          return
        }
        const hadExistingPointers = pointersRef.current.size > 0
        pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
        try {
          event.currentTarget.setPointerCapture(event.pointerId)
        } catch {
          // Synthetic events or rapid pointer cancels can reject setPointerCapture.
        }
        beginGesture(hadExistingPointers)
        return
      }
      if (event.isPrimary === false || event.button !== 0 || !ready || error) return
      tapCandidateRef.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        time: performance.now(),
        moved: false,
      }
    },
    [beginGesture, editMode, error, ready]
  )

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (editMode) {
        if (!pointersRef.current.has(event.pointerId)) return
        event.preventDefault()
        pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
        const gesture = gestureRef.current
        const points = [...pointersRef.current.values()]
        if (!gesture || points.length === 0) return
        const first = points[0]
        const second = points[1] ?? first
        const pinching = points.length >= 2 && gesture.pinching
        const centerX = (first.x + second.x) / 2
        const centerY = (first.y + second.y) / 2
        const currentDistance = pinching ? Math.hypot(second.x - first.x, second.y - first.y) : 0

        const rawTransform = computeLive2DGestureTransform({
          startTransform: gesture.transform,
          startCenterX: gesture.centerX,
          startCenterY: gesture.centerY,
          currentCenterX: centerX,
          currentCenterY: centerY,
          startDistance: gesture.distance,
          currentDistance,
          pinching,
          stageRect: gesture.stageRect,
          allowOvershoot: true,
        })
        rawGestureTransformRef.current = rawTransform
        if (!pinching && gestureVelocityRef.current) {
          const now = performance.now()
          const dtSec = (now - gestureVelocityRef.current.lastT) / 1000
          if (dtSec >= 0.004 && dtSec <= 0.12) {
            const instVx = (centerX - gestureVelocityRef.current.lastX) / Math.max(1, gesture.stageRect.width) / dtSec
            const instVy = (centerY - gestureVelocityRef.current.lastY) / Math.max(1, gesture.stageRect.height) / dtSec
            gestureVelocityRef.current.vx = gestureVelocityRef.current.vx * 0.45 + instVx * 0.55
            gestureVelocityRef.current.vy = gestureVelocityRef.current.vy * 0.45 + instVy * 0.55
          }
          gestureVelocityRef.current.lastX = centerX
          gestureVelocityRef.current.lastY = centerY
          gestureVelocityRef.current.lastT = now
        }
        const damped = rubberBandLive2DTransformToStage(rawTransform, getStageBounds())
        if (pinching) {
          const nearNeutral = Math.abs(damped.scale - 1) <= 0.03
          if (nearNeutral && !crossedNeutralScaleRef.current) {
            crossedNeutralScaleRef.current = true
            triggerHaptic('selection')
          } else if (!nearNeutral) {
            crossedNeutralScaleRef.current = false
          }
        }
        transformRef.current = damped
        animatingTransformRef.current = false
        displayTransformRef.current = { ...damped }
        // Zero React state updates during 120Hz gestures; coalesce Pixi fitModel into <=1 rAF/frame.
        scheduleGestureFrame(damped)
        return
      }
      const candidate = tapCandidateRef.current
      if (candidate && candidate.pointerId === event.pointerId) {
        if (Math.hypot(event.clientX - candidate.x, event.clientY - candidate.y) > 10) {
          candidate.moved = true
        }
      }
    },
    [editMode, getStageBounds, scheduleGestureFrame]
  )

  const finishPointer = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (pointersRef.current.has(event.pointerId)) {
        flushGestureFrame()
        pointersRef.current.delete(event.pointerId)
        if (event.type !== 'lostpointercapture') {
          try {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId)
            }
          } catch {
            // Safe no-op when pointer capture was already released.
          }
        }
        if (pointersRef.current.size > 0) {
          beginGesture(true)
        } else {
          const velocity = gestureVelocityRef.current
          gestureRef.current = undefined
          rawGestureTransformRef.current = undefined
          gestureVelocityRef.current = undefined
          const current = transformRef.current
          const stageBounds = getStageBounds()
          const clampedCurrent = clampLive2DTransformToStage(current, stageBounds)
          const overscrolled =
            Math.abs(clampedCurrent.offsetX - current.offsetX) > 0.002 ||
            Math.abs(clampedCurrent.offsetY - current.offsetY) > 0.002 ||
            Math.abs(clampedCurrent.scale - current.scale) > 0.005

          // Apply smooth release fling momentum when ending a quick single-finger drag inside bounds.
          let target = clampedCurrent
          let shouldAnimate = overscrolled
          if (
            !overscrolled &&
            event.type === 'pointerup' &&
            velocity &&
            performance.now() - velocity.lastT <= 90
          ) {
            const speed = Math.hypot(velocity.vx, velocity.vy)
            if (speed > 0.15) {
              const clampedVx = Math.max(-3.5, Math.min(3.5, velocity.vx))
              const clampedVy = Math.max(-3.5, Math.min(3.5, velocity.vy))
              const projected = clampLive2DTransformToStage(
                {
                  offsetX: current.offsetX + clampedVx * 0.16,
                  offsetY: current.offsetY + clampedVy * 0.16,
                  scale: current.scale,
                },
                stageBounds
              )
              if (
                Math.abs(projected.offsetX - current.offsetX) > 0.003 ||
                Math.abs(projected.offsetY - current.offsetY) > 0.003
              ) {
                target = projected
                shouldAnimate = true
              }
            }
          }

          if (shouldAnimate) {
            applyTransform(target, { animate: true, notify: true })
          } else {
            transformRef.current = target
            displayTransformRef.current = { ...target }
            onLiveScaleChangeRef.current?.(target.scale)
            onTransformChangeRef.current?.({ ...target })
          }
        }
      }
      const candidate = tapCandidateRef.current
      if (candidate && candidate.pointerId === event.pointerId) {
        tapCandidateRef.current = undefined
        if (
          event.type === 'pointerup' &&
          !editMode &&
          !candidate.moved &&
          performance.now() - candidate.time < 450
        ) {
          const rect = stageRef.current?.getBoundingClientRect()
          if (rect) {
            triggerTapAt(event.clientX - rect.left, event.clientY - rect.top)
          }
        }
      }
    },
    [applyTransform, beginGesture, editMode, flushGestureFrame, getStageBounds, triggerTapAt]
  )

  useEffect(() => {
    const syncTicker = () => {
      const shouldRun = activity === 'active' && isDocumentVisible()
      if (shouldRun && pendingContextRestoreRef.current) {
        pendingContextRestoreRef.current = false
        setRetryKey((value) => value + 1)
        return
      }
      const ticker = appRef.current?.ticker
      if (!ticker) return
      if (shouldRun) {
        stopPreviewAnimationWindow()
        ticker.start()
        flushPendingActions()
      } else {
        stopPreviewAnimationWindow()
        tickerPausedRef.current = true
        ticker.stop()
      }
    }
    const onPageHide = () => {
      stopPreviewAnimationWindow()
      tickerPausedRef.current = true
      appRef.current?.ticker.stop()
    }

    syncTicker()
    document.addEventListener('visibilitychange', syncTicker)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', syncTicker)
    return () => {
      document.removeEventListener('visibilitychange', syncTicker)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', syncTicker)
    }
  }, [activity, flushPendingActions, stopPreviewAnimationWindow])

  const renderEnabled = activity === 'active' || (activity === 'preview' && hasRetainedInstanceRef.current)

  // biome-ignore lint/correctness/useExhaustiveDependencies: retryKey triggers clean recovery after WebGL context loss or manual retry.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    if (!renderEnabled) {
      setReady(false)
      setError(undefined)
      replaceCanvas(host)
      return
    }
    let disposed = false
    let observer: ResizeObserver | undefined
    let rendererCleanup: (() => void) | undefined

    const disposeResources = () => {
      stopPreviewAnimationWindow()
      const app = appRef.current
      const instance = modelRef.current
      appRef.current = undefined
      modelRef.current = undefined
      naturalSizeRef.current = undefined
      if (app) {
        destroyPixiApplication(app, { children: true, texture: true, baseTexture: true })
      } else {
        try {
          instance?.destroy({ children: true, texture: true, baseTexture: true })
        } catch {
          // The model may have failed before its internal renderer was created.
        }
      }
    }

    const initialize = async () => {
      setError(undefined)
      setReady(false)
      ensurePixiUnsafeEval()
      const runtime = await ensureCubismRuntime(t)
      if (disposed) return

      const coreSupport = getCubismCoreSupport()
      if (
        descriptor.mocVersion &&
        coreSupport.latestMocVersion &&
        descriptor.mocVersion > coreSupport.latestMocVersion
      ) {
        throw createLive2DError('L2D-MOC-003', {
          resource: descriptor.builtIn ? descriptor.source : descriptor.name,
          technicalDetail: `${describeLive2DMocFormat(descriptor.mocVersion)} model; runtime supports up to ${describeLive2DMocFormat(coreSupport.latestMocVersion)}`,
        })
      }

      const limits = getWebGLLimits()
      const android = isAndroidRuntime()
      const reducedMotion = prefersReducedMotion()
      const width = Math.max(1, host.clientWidth)
      const height = Math.max(1, host.clientHeight)
      viewportRef.current = { width, height }

      // Read stored ZIP once per mount so every quality-fallback attempt mints a fresh blob URL
      // (pixi-live2d-display's ZipLoader revokes source blob URLs on internalModel destroy).
      const isStoredZip = Boolean(descriptor.blobKey || descriptor.source.startsWith(STORED_LIVE2D_PROTOCOL))
      let storedZipBlob: Blob | undefined
      if (isStoredZip) {
        const blob = await loadLive2DModelBlob({ id: descriptor.id, blobKey: descriptor.blobKey })
        if (disposed) return
        if (!blob) {
          throw createLive2DError('L2D-ASSET-001', {
            resource: descriptor.name,
            technicalDetail: 'Stored Live2D ZIP blob is missing from IndexedDB',
          })
        }
        storedZipBlob = blob
      }

      const requestedQuality: Live2DRenderQuality = recoveryModeRef.current ? 'performance' : quality
      let lastFailure: { reason: unknown; phase: Live2DErrorPhase } | undefined

      for (const candidate of getQualityCandidates(requestedQuality)) {
        if (disposed) return
        let app: Application | undefined
        let instance: ModelInstance | undefined
        let instanceAdded = false
        let attemptCleanup: (() => void) | undefined
        let attemptBlobUrl: string | undefined
        let phase: Live2DErrorPhase = 'render'

        const revokeAttemptBlob = () => {
          if (!attemptBlobUrl) return
          try {
            URL.revokeObjectURL(attemptBlobUrl)
          } catch {
            // Safe no-op if ZipLoader already revoked it on internalModel destroy.
          }
          attemptBlobUrl = undefined
        }

        try {
          const resolution = getLive2DResolution(candidate, window.devicePixelRatio, {
            width,
            height,
            maxRenderbufferSize: limits.maxRenderbufferSize,
            isAndroid: android,
          })
          app = new Application({
            width,
            height,
            backgroundAlpha: 0,
            // Antialiasing is disproportionately expensive in Android WebView.
            antialias: candidate === 'high' && !android,
            autoDensity: true,
            resolution,
          })
          const maxFps =
            typeof getLive2DMaxFps === 'function'
              ? getLive2DMaxFps(candidate, { isAndroid: android, reducedMotion })
              : 60
          baseMaxFpsRef.current = maxFps
          if ('maxFPS' in app.ticker) {
            app.ticker.maxFPS = lowPowerRef.current ? Math.min(LOW_POWER_MAX_FPS, maxFps) : maxFps
          }
          app.view.style.width = '100%'
          app.view.style.height = '100%'
          app.view.style.display = 'block'
          app.view.style.touchAction = editModeRef.current ? 'none' : ''
          replaceCanvas(host, app.view)
          appRef.current = app
          if (activityRef.current !== 'active' || !isDocumentVisible()) app.ticker.stop()

          let recoveryTimer: number | undefined
          let healthyTimer: number | undefined
          const detachLiveHooks: Array<() => void> = []

          const onContextLost = (event: Event) => {
            event.preventDefault()
            if (disposed) return
            tickerPausedRef.current = true
            app?.ticker.stop()
            if (healthyTimer !== undefined) {
              window.clearTimeout(healthyTimer)
              healthyTimer = undefined
            }
            if (contextRecoveryCountRef.current >= MAX_CONSECUTIVE_CONTEXT_RECOVERIES) {
              contextLossCountedRef.current = false
              setReady(false)
              setError(createLive2DError('L2D-CTX-001').diagnostic)
              return
            }
            const attemptIdx = contextRecoveryCountRef.current
            contextRecoveryCountRef.current += 1
            contextLossCountedRef.current = true
            recoveryModeRef.current = true
            const delayMs =
              CONTEXT_RECOVERY_BACKOFF_MS[Math.min(attemptIdx, CONTEXT_RECOVERY_BACKOFF_MS.length - 1)]
            if (activityRef.current === 'active' && isDocumentVisible()) {
              if (recoveryTimer !== undefined) window.clearTimeout(recoveryTimer)
              recoveryTimer = window.setTimeout(() => {
                if (!disposed) setRetryKey((value) => value + 1)
              }, delayMs)
            } else {
              pendingContextRestoreRef.current = true
            }
          }

          const onContextRestored = () => {
            if (disposed) return
            if (recoveryTimer !== undefined) {
              window.clearTimeout(recoveryTimer)
              recoveryTimer = undefined
            }
            pendingContextRestoreRef.current = false
            if (!contextLossCountedRef.current) {
              if (contextRecoveryCountRef.current >= MAX_CONSECUTIVE_CONTEXT_RECOVERIES) {
                setReady(false)
                setError(createLive2DError('L2D-CTX-001').diagnostic)
                return
              }
              contextRecoveryCountRef.current += 1
              recoveryModeRef.current = true
            }
            contextLossCountedRef.current = false
            if (contextRecoveryCountRef.current > MAX_CONSECUTIVE_CONTEXT_RECOVERIES) {
              setReady(false)
              setError(createLive2DError('L2D-CTX-001').diagnostic)
              return
            }
            // Rebuild Pixi + Live2D cleanly so Cubism4 textures & clipping masks re-bind reliably.
            setRetryKey((value) => value + 1)
          }

          app.view.addEventListener('webglcontextlost', onContextLost)
          app.view.addEventListener('webglcontextrestored', onContextRestored)
          attemptCleanup = () => {
            for (const detach of detachLiveHooks) detach()
            app?.view.removeEventListener('webglcontextlost', onContextLost)
            app?.view.removeEventListener('webglcontextrestored', onContextRestored)
            if (recoveryTimer !== undefined) window.clearTimeout(recoveryTimer)
            if (healthyTimer !== undefined) window.clearTimeout(healthyTimer)
            revokeAttemptBlob()
          }
          rendererCleanup = attemptCleanup

          phase = 'settings'
          let loadSource: string
          if (storedZipBlob) {
            attemptBlobUrl = URL.createObjectURL(storedZipBlob)
            loadSource = `zip://${attemptBlobUrl}`
          } else {
            loadSource = resolveLive2DAssetUrl(descriptor.source)
          }
          // autoUpdate: false keeps Live2D strictly tied to app.ticker so pausing stops 100% of CPU/GPU work.
          const loadedInstance = await runtime.Live2DModel.from(loadSource, {
            autoInteract: false,
            autoUpdate: false,
          })
          phase = 'render'
          instance = loadedInstance
          if (disposed) {
            loadedInstance.destroy({ children: true, texture: true, baseTexture: true })
            revokeAttemptBlob()
            if (appRef.current === app) {
              appRef.current = undefined
              destroyPixiApplication(app)
            }
            return
          }

          assertTextureLimits(
            loadedInstance,
            limits.maxTextureSize,
            descriptor.builtIn ? descriptor.source : descriptor.name
          )

          modelRef.current = loadedInstance
          app.stage.addChild(loadedInstance)
          instanceAdded = true
          const internalModel = loadedInstance.internalModel as unknown as InternalModelExtended | undefined
          const origW = internalModel?.originalWidth
          const origH = internalModel?.originalHeight
          naturalSizeRef.current =
            typeof origW === 'number' &&
            Number.isFinite(origW) &&
            origW > 0 &&
            typeof origH === 'number' &&
            Number.isFinite(origH) &&
            origH > 0
              ? { width: origW, height: origH }
              : getNaturalModelSize(loadedInstance)
          displayTransformRef.current = { ...transformRef.current }
          animatingTransformRef.current = false
          fitModel(loadedInstance, width, height, displayTransformRef.current, naturalSizeRef.current)
          if (activityRef.current === 'active') hasRetainedInstanceRef.current = true

          onRenderInfoRef.current?.({
            width: Math.round(width * resolution),
            height: Math.round(height * resolution),
            scale: resolution,
          })

          const core = internalModel?.coreModel
          const lipSyncIds = resolveLipSyncParameterIds(internalModel)

          const applyPrePhysicsTilt = () => {
            if (!core || reducedMotion) return
            const nowMs = activeElapsedMsRef.current
            const tSec = nowMs / 1000
            const currentMood = moodRef.current
            let tiltDeg = 0
            if (currentMood === 'thinking') {
              tiltDeg = Math.sin(tSec * 1.15) * 3.0 + 3.8
            } else if (currentMood === 'listening') {
              tiltDeg = 2.4 + Math.sin(tSec * 1.4) * 1.2
            } else if (currentMood === 'speaking') {
              tiltDeg = Math.sin(tSec * 2.4) * 2.2
            }

            const impulse = tapImpulseRef.current
            if (impulse.expiresAt > nowMs) {
              const remain = (impulse.expiresAt - nowMs) / 760
              const spring = Math.sin(remain * Math.PI) * remain
              tiltDeg += impulse.tilt * spring
            }

            if (Math.abs(tiltDeg) > 0.01) {
              core.addParameterValueById?.('ParamAngleZ', tiltDeg)
            }
          }

          const applyLipSyncParameters = () => {
            if (!core) return
            const isSpeaking = speakingRef.current
            const currentMouth = computeNextMouthOpen(
              activeElapsedMsRef.current,
              isSpeaking,
              audioLevelRef.current,
              mouthOpenRef.current,
              lastDeltaMsRef.current
            )
            mouthOpenRef.current = currentMouth

            // Never overwrite ParamMouthOpenY with 0 when idle so open-mouth expressions/motions stay intact.
            if (isSpeaking || currentMouth > 0.005) {
              mouthWasActiveRef.current = true
              for (const id of lipSyncIds) {
                core.setParameterValueById?.(id, currentMouth)
              }
              const suppressSmileBias = Boolean(
                activeExpressionTokenRef.current && NEGATIVE_EXPRESSION_PATTERN.test(activeExpressionTokenRef.current)
              )
              if (isSpeaking && currentMouth > 0.08 && !suppressSmileBias) {
                core.addParameterValueById?.('ParamMouthForm', 0.22)
              }
            } else if (mouthWasActiveRef.current) {
              mouthWasActiveRef.current = false
              for (const id of lipSyncIds) {
                core.setParameterValueById?.(id, 0)
              }
            }
          }

          // Wrap updateFocus() (runs after saveParameters() and before physics.evaluate())
          // so ParamAngleZ head-tilt drives real hair/ribbon physics with zero accumulation drift.
          const hasUpdateFocus = typeof internalModel?.updateFocus === 'function'
          const origUpdateFocus = hasUpdateFocus ? internalModel.updateFocus : undefined
          if (internalModel && origUpdateFocus) {
            internalModel.updateFocus = function wrappedUpdateFocus() {
              origUpdateFocus.call(this)
              applyPrePhysicsTilt()
            }
          }

          const hasBeforeUpdateEvent = typeof internalModel?.on === 'function'
          if (hasBeforeUpdateEvent && internalModel?.on) {
            internalModel.on('beforeModelUpdate', applyLipSyncParameters)
          }

          detachLiveHooks.push(() => {
            if (internalModel && origUpdateFocus) {
              internalModel.updateFocus = origUpdateFocus
            }
            if (hasBeforeUpdateEvent) {
              internalModel?.off?.('beforeModelUpdate', applyLipSyncParameters)
            }
          })

          app.ticker.add(() => {
            try {
              const resumed = tickerPausedRef.current
              if (resumed) {
                tickerPausedRef.current = false
              }
              const rawDelta = resumed ? 16.67 : app?.ticker.deltaMS || 16.67
              const deltaMS = Math.min(Math.max(1, rawDelta), 100)
              lastDeltaMsRef.current = deltaMS
              activeElapsedMsRef.current += deltaMS

              // Smoothly ease framing presets without mutating the committed target transform.
              if (animatingTransformRef.current) {
                const target = transformRef.current
                const display = displayTransformRef.current
                const alpha = 1 - Math.exp(-deltaMS / 62)
                display.offsetX += (target.offsetX - display.offsetX) * alpha
                display.offsetY += (target.offsetY - display.offsetY) * alpha
                display.scale += (target.scale - display.scale) * alpha
                const settled =
                  Math.abs(target.offsetX - display.offsetX) < 0.001 &&
                  Math.abs(target.offsetY - display.offsetY) < 0.001 &&
                  Math.abs(target.scale - display.scale) < 0.002
                if (settled) {
                  displayTransformRef.current = { ...target }
                  animatingTransformRef.current = false
                }
                fitModel(
                  loadedInstance,
                  viewportRef.current.width,
                  viewportRef.current.height,
                  displayTransformRef.current,
                  naturalSizeRef.current
                )
              }

              // Drive subtle focus gaze into Cubism focusController so eyes, head, and hair physics respond naturally.
              const focusCtrl = internalModel?.focusController
              if (!reducedMotion && typeof focusCtrl?.focus === 'function') {
                const nowMs = activeElapsedMsRef.current
                const tSec = nowMs / 1000
                const impulse = tapImpulseRef.current
                if (impulse.expiresAt > nowMs) {
                  focusCtrl.focus(impulse.x, impulse.y)
                } else {
                  const currentMood = moodRef.current
                  if (currentMood === 'thinking') {
                    focusCtrl.focus(0.24 * Math.sin(tSec * 0.85) + 0.12, 0.22 + 0.06 * Math.sin(tSec * 1.3))
                  } else if (currentMood === 'listening') {
                    focusCtrl.focus(0.04 * Math.sin(tSec * 0.9), 0.12)
                  } else if (currentMood === 'speaking') {
                    focusCtrl.focus(0.08 * Math.sin(tSec * 1.55), 0.06 + 0.07 * Math.sin(tSec * 3.1))
                  } else {
                    if (nowMs >= ambientGazeRef.current.nextAt) {
                      ambientGazeRef.current = {
                        x: Math.sin(tSec * 1.73) * 0.16,
                        y: Math.cos(tSec * 1.29) * 0.11,
                        nextAt: nowMs + 3600 + (Math.floor(nowMs) % 1900),
                      }
                    }
                    focusCtrl.focus(ambientGazeRef.current.x, ambientGazeRef.current.y)
                  }
                }
              }

              if (typeof loadedInstance.update === 'function') {
                loadedInstance.update(deltaMS)
              }
              if (!hasUpdateFocus) {
                applyPrePhysicsTilt()
              }
              if (!hasBeforeUpdateEvent) {
                applyLipSyncParameters()
              }
              if (
                previewWindowActiveRef.current &&
                previewKindRef.current === 'motion' &&
                performance.now() - previewStartedAtRef.current >= PREVIEW_MOTION_MIN_RUN_MS &&
                internalModel?.motionManager?.isFinished?.()
              ) {
                stopPreviewAnimationWindow()
              }
            } catch {
              // Guard transient WebGL/Cubism errors during rapid context loss or teardown.
            }
          })

          if (activityRef.current === 'active' && isDocumentVisible()) app.ticker.start()
          else {
            tickerPausedRef.current = true
            app.ticker.stop()
            // Paint one initial frame when rebuilt behind a transparent sheet (e.g. changing Display Quality in preview).
            if (activityRef.current === 'preview' && isDocumentVisible()) {
              try {
                if (typeof loadedInstance.update === 'function') loadedInstance.update(16.67)
                if (typeof app.render === 'function') app.render()
              } catch {
                // Guard transient WebGL errors during preview paint.
              }
            }
          }

          if (typeof ResizeObserver !== 'undefined') {
            observer = new ResizeObserver(() => {
              const nextWidth = Math.max(1, host.clientWidth)
              const nextHeight = Math.max(1, host.clientHeight)
              viewportRef.current = { width: nextWidth, height: nextHeight }
              if (gestureRef.current) {
                const liveRect = stageRef.current?.getBoundingClientRect()
                gestureRef.current.stageRect = {
                  left: liveRect?.left ?? 0,
                  top: liveRect?.top ?? 0,
                  width: liveRect && liveRect.width > 0 ? liveRect.width : nextWidth,
                  height: liveRect && liveRect.height > 0 ? liveRect.height : nextHeight,
                }
              }
              if (app) {
                try {
                  app.renderer.resolution = getLive2DResolution(candidate, window.devicePixelRatio, {
                    width: nextWidth,
                    height: nextHeight,
                    maxRenderbufferSize: limits.maxRenderbufferSize,
                    isAndroid: android,
                  })
                  app.renderer.resize(nextWidth, nextHeight)
                  onRenderInfoRef.current?.({
                    width: Math.round(nextWidth * app.renderer.resolution),
                    height: Math.round(nextHeight * app.renderer.resolution),
                    scale: app.renderer.resolution,
                  })
                } catch {
                  // Ignore resize errors when WebGL context is lost or transitioning.
                }
              }
              // Clamp framing against the resized viewport (e.g. IME open) without mutating saved framing.
              const clampedDisplay = clampLive2DTransformToStage(
                animatingTransformRef.current ? displayTransformRef.current : transformRef.current,
                getStageBounds()
              )
              displayTransformRef.current = clampedDisplay
              try {
                fitModel(loadedInstance, nextWidth, nextHeight, clampedDisplay, naturalSizeRef.current)
              } catch {
                // Ignore if model is already tearing down.
              }
              // Always redraw after resize so clearing the WebGL backbuffer (e.g. IME or preview) never leaves a blank canvas.
              if (app && typeof app.render === 'function') {
                try {
                  app.render()
                } catch {
                  // Ignore if WebGL context is momentarily lost during resize.
                }
              }
            })
            observer.observe(host)
          }

          healthyTimer = window.setTimeout(() => {
            if (!disposed) {
              contextRecoveryCountRef.current = 0
              contextLossCountedRef.current = false
            }
          }, CONTEXT_HEALTHY_RESET_MS)
          setReady(true)
          flushPendingActions()
          onReadyRef.current?.()
          return
        } catch (reason) {
          lastFailure = { reason, phase }
          attemptCleanup?.()
          if (rendererCleanup === attemptCleanup) rendererCleanup = undefined
          revokeAttemptBlob()
          observer?.disconnect()
          observer = undefined
          if (disposed) {
            if (instance && !instanceAdded) {
              try {
                instance.destroy({ children: true, texture: true, baseTexture: true })
              } catch {
                // The owning effect already disposed the partial renderer.
              }
            }
            return
          }
          if (modelRef.current === instance) modelRef.current = undefined
          if (appRef.current === app) appRef.current = undefined
          if (instance && !instanceAdded) {
            try {
              instance.destroy({ children: true, texture: true, baseTexture: true })
            } catch {
              // Ignore partial model cleanup and continue with a lower quality.
            }
          }
          if (app) {
            destroyPixiApplication(app, { children: instanceAdded, texture: true, baseTexture: true })
          }
          if (reason instanceof YachiyoLive2DError && reason.diagnostic.code === 'L2D-TEX-002') {
            break
          }
        }
      }

      // Only after a failed load: tell a model exported by a newer Cubism
      // editor apart from a damaged file, using the Core's own format limit.
      if (
        lastFailure?.phase === 'settings' &&
        !(lastFailure.reason instanceof YachiyoLive2DError) &&
        (descriptor.builtIn || /^https?:|^file:|^capacitor:/i.test(descriptor.source))
      ) {
        const format = await probeLive2DMocFormat(resolveLive2DAssetUrl(descriptor.source)).catch(() => undefined)
        const latest = getCubismCoreSupport().latestMocVersion
        if (format && latest && format > latest) {
          throw createLive2DError('L2D-MOC-003', {
            resource: descriptor.builtIn ? descriptor.source : descriptor.name,
            technicalDetail: `${describeLive2DMocFormat(format)} model; runtime supports up to ${describeLive2DMocFormat(latest)}`,
          })
        }
      }

      const diagnostic = normalizeLive2DError(lastFailure?.reason, {
        phase: lastFailure?.phase || 'render',
        resource: descriptor.builtIn ? descriptor.source : descriptor.name,
      })
      throw new YachiyoLive2DError(diagnostic)
    }

    void initialize().catch((reason) => {
      if (!disposed) {
        setReady(false)
        setError(normalizeLive2DError(reason, { phase: 'render' }))
      }
    })

    return () => {
      disposed = true
      rendererCleanup?.()
      observer?.disconnect()
      disposeResources()
      replaceCanvas(host)
    }
  }, [
    descriptor.blobKey,
    descriptor.builtIn,
    descriptor.id,
    descriptor.mocVersion,
    descriptor.name,
    descriptor.source,
    flushPendingActions,
    quality,
    renderEnabled,
    retryKey,
    t,
  ])

  const handleManualRetry = useCallback(() => {
    contextRecoveryCountRef.current = 0
    contextLossCountedRef.current = false
    recoveryModeRef.current = false
    pendingContextRestoreRef.current = false
    setRetryKey((value) => value + 1)
  }, [])

  return (
    <div
      ref={stageRef}
      className="yachiyo-live2d-stage"
      style={editMode ? { touchAction: 'none' } : undefined}
      data-yachiyo-bounce="block"
      data-yachiyo-tab-swipe={editMode ? 'block' : undefined}
      data-activity={activity}
      data-ready={renderEnabled && ready && !error ? 'true' : 'false'}
      data-error={error ? 'true' : 'false'}
      data-speaking={effectiveSpeaking ? 'true' : 'false'}
      data-mood={effectiveMood}
      data-editing={editMode ? 'true' : 'false'}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishPointer}
      onPointerCancel={finishPointer}
      onLostPointerCapture={finishPointer}
    >
      <div
        ref={hostRef}
        className="yachiyo-live2d-canvas-host"
        style={editMode ? { touchAction: 'none' } : undefined}
        aria-hidden="true"
      />
      {editMode && <div className="yachiyo-live2d-framing-guides" aria-hidden="true" />}
      {tapRipple && (
        <span
          key={tapRipple.id}
          className="yachiyo-live2d-tap-ripple"
          data-zone={tapRipple.zone}
          style={{ left: `${tapRipple.x}px`, top: `${tapRipple.y}px` }}
          aria-hidden="true"
        />
      )}
      {error && (
        <Live2DErrorPanel
          error={error}
          onRetry={handleManualRetry}
          onFallbackToBuiltIn={!descriptor.builtIn ? () => onFallbackToBuiltInRef.current?.() : undefined}
        />
      )}
    </div>
  )
})
