import type JSZip from 'jszip'
import { createLazyLocalforageInstance } from '@/storage/lazy-localforage'
import { createLive2DError, normalizeLive2DError } from './live2d-errors'
import { detectLive2DMocVersion } from './live2d-performance'

export type Live2DActionKind = 'expression' | 'motion'

export interface Live2DAction {
  token: string
  kind: Live2DActionKind
  expressionName?: string
  motionGroup?: string
  motionIndex?: number
}

export interface Live2DModelDescriptor {
  id: string
  name: string
  source: string
  avatar?: string
  builtIn: boolean
  actions: Live2DAction[]
  /** IndexedDB storage key for imported ZIP models so fresh blob URLs can be minted per load. */
  blobKey?: string
  /** Moc runtime version detected at import time; lets the stage check core compatibility without fetching. */
  mocVersion?: number
}

interface StoredLive2DModel {
  id: string
  name: string
  blobKey: string
  actions: Live2DAction[]
  importedAt: number
  mocVersion?: number
}

interface Model3Json {
  FileReferences?: {
    Moc?: string
    Textures?: string[]
    Physics?: string
    DisplayInfo?: string
    Expressions?: Array<{ Name?: string; File?: string }>
    Motions?: Record<string, Array<{ File?: string }>>
  }
}

const REGISTRY_KEY = 'yachiyo.live2d.models.v1'
const SELECTED_KEY = 'yachiyo.live2d.selected.v1'
const ONBOARDING_KEY = 'yachiyo.live2d.onboarded.v1'
const LEGACY_BACKGROUND_KEY = 'yachiyo.interactive.background'
const BACKGROUND_BLOB_KEY = 'interactive:background:v1'
export const STORED_LIVE2D_PROTOCOL = 'stored-live2d://'
const getModelStorage = createLazyLocalforageInstance({ name: 'yachiyo-claw', storeName: 'live2d-models' })
const getBackgroundStorage = createLazyLocalforageInstance({ name: 'yachiyo-claw', storeName: 'live2d-backgrounds' })
const BACKGROUND_CHANGED_EVENT = 'yachiyo-interactive-background-changed'

interface BackgroundCacheEntry {
  url: string
  isBlob: boolean
  refCount: number
  superseded: boolean
}

let currentBackgroundEntry: BackgroundCacheEntry | undefined
let backgroundCacheVersion = 0
let pendingBackgroundLoad: Promise<BackgroundCacheEntry | undefined> | undefined
const backgroundEntriesByUrl = new Map<string, BackgroundCacheEntry>()

const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024
const MAX_ARCHIVE_FILES = 2_000
const MAX_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024

export function validateLive2DArchiveLimits(fileSize: number, fileCount: number, uncompressedBytes: number): void {
  if (fileSize > MAX_ARCHIVE_BYTES) {
    throw createLive2DError('L2D-IMP-002', { technicalDetail: `archiveBytes=${fileSize}` })
  }
  if (fileCount > MAX_ARCHIVE_FILES) {
    throw createLive2DError('L2D-IMP-003', { technicalDetail: `fileCount=${fileCount}` })
  }
  if (uncompressedBytes > MAX_UNCOMPRESSED_BYTES) {
    throw createLive2DError('L2D-IMP-004', { technicalDetail: `uncompressedBytes=${uncompressedBytes}` })
  }
}

export const BUILT_IN_LIVE2D_MODEL_ID = 'yachiyo-built-in'

export const BUILT_IN_EXPRESSION_LABELS: Record<string, string> = {
  zhongxin: '默认',
  xiaomimi: '微笑',
  mimiyan: '眯眼',
  leizhu: '含泪',
  yanlei: '落泪',
}

export function getLive2DActionLabelKey(action: Live2DAction): string {
  const mapped = BUILT_IN_EXPRESSION_LABELS[action.token.toLocaleLowerCase()]
  if (mapped) return mapped
  return action.token.replace(/[_-]+/g, ' ').trim() || action.token
}

export const BUILT_IN_YACHIYO_MODEL: Live2DModelDescriptor = {
  id: BUILT_IN_LIVE2D_MODEL_ID,
  name: '月见八千代',
  source: '/live2d/yachiyo/model.model3.json',
  avatar: '/live2d/yachiyo/avatar.png',
  builtIn: true,
  actions: [
    { token: 'zhongxin', kind: 'expression', expressionName: 'zhongxin' },
    { token: 'leizhu', kind: 'expression', expressionName: 'leizhu' },
    { token: 'mimiyan', kind: 'expression', expressionName: 'mimiyan' },
    { token: 'xiaomimi', kind: 'expression', expressionName: 'xiaomimi' },
    { token: 'yanlei', kind: 'expression', expressionName: 'yanlei' },
  ],
}

function readStoredRegistry(): StoredLive2DModel[] {
  try {
    const value = JSON.parse(localStorage.getItem(REGISTRY_KEY) || '[]')
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

function writeStoredRegistry(models: StoredLive2DModel[]) {
  localStorage.setItem(REGISTRY_KEY, JSON.stringify(models))
  window.dispatchEvent(new Event('yachiyo-live2d-models-changed'))
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

function withoutExtension(path: string): string {
  return basename(path).replace(/\.(motion3|exp3)\.json$/i, '')
}

export function extractLive2DActions(settings: Model3Json): Live2DAction[] {
  const refs = settings.FileReferences
  const actions: Live2DAction[] = []
  const usedTokens = new Set<string>()

  for (const expression of refs?.Expressions || []) {
    const name = expression.Name?.trim() || (expression.File ? withoutExtension(expression.File) : '')
    if (!name || usedTokens.has(name)) continue
    usedTokens.add(name)
    actions.push({ token: name, kind: 'expression', expressionName: name })
  }

  for (const [group, motions] of Object.entries(refs?.Motions || {})) {
    motions.forEach((motion, index) => {
      const fileName = motion.File ? withoutExtension(motion.File) : ''
      const candidates = motions.length === 1 ? [group, fileName] : [fileName, `${group}_${index + 1}`]
      const token = candidates.find((candidate) => candidate && !usedTokens.has(candidate))
      if (!token) return
      usedTokens.add(token)
      actions.push({ token, kind: 'motion', motionGroup: group, motionIndex: index })
    })
  }

  return actions
}

export function parseLive2DActionMarkers(text: string, actions: Live2DAction[]) {
  const actionMap = new Map(actions.map((action) => [action.token.toLocaleLowerCase(), action]))
  const events: Array<{ action: Live2DAction; index: number; marker: string }> = []
  const markerPattern = /\[([^\]\r\n]{1,80})\]/g
  let match = markerPattern.exec(text)

  while (match) {
    const action = actionMap.get(match[1].trim().toLocaleLowerCase())
    if (action) events.push({ action, index: match.index, marker: match[0] })
    match = markerPattern.exec(text)
  }

  return events
}

export function hideValidLive2DMarkers(text: string, actions: Live2DAction[]): string {
  const valid = new Set(actions.map((action) => action.token.toLocaleLowerCase()))
  return text.replace(/\[([^\]\r\n]{1,80})\]/g, (marker, token: string) =>
    valid.has(token.trim().toLocaleLowerCase()) ? '' : marker
  )
}

export function buildLive2DActionPrompt(actions: Live2DAction[]): string {
  if (!actions.length) return ''
  const expressions = actions.filter((action) => action.kind === 'expression').map((action) => `[${action.token}]`)
  const motions = actions.filter((action) => action.kind === 'motion').map((action) => `[${action.token}]`)
  return [
    '你可以在回复中插入 Live2D 动作标记。标记会按朗读顺序执行，但仍会保留在聊天记录中。',
    expressions.length ? `可用表情：${expressions.join('、')}` : '',
    motions.length ? `可用动作：${motions.join('、')}` : '',
    '只使用上面列出的标记；可在一段回复中多次切换。',
  ]
    .filter(Boolean)
    .join('\n')
}

export async function loadLive2DModelBlob(
  descriptor: Pick<Live2DModelDescriptor, 'id' | 'blobKey'>
): Promise<Blob | null> {
  const key = descriptor.blobKey || `model:${descriptor.id}`
  const modelStorage = await getModelStorage()
  const blob = await modelStorage.getItem<Blob>(key)
  return blob instanceof Blob ? blob : null
}

export function getInitialLive2DModelsSync(): Live2DModelDescriptor[] {
  const storedModels = readStoredRegistry()
  const available: Live2DModelDescriptor[] = [BUILT_IN_YACHIYO_MODEL]
  for (const stored of storedModels) {
    if (!stored?.id || !stored?.blobKey) continue
    available.push({
      id: stored.id,
      name: stored.name,
      source: `${STORED_LIVE2D_PROTOCOL}${stored.id}`,
      blobKey: stored.blobKey,
      builtIn: false,
      actions: Array.isArray(stored.actions) ? stored.actions : [],
      mocVersion: stored.mocVersion,
    })
  }
  return available
}

export async function listLive2DModels(): Promise<Live2DModelDescriptor[]> {
  const storedModels = readStoredRegistry()
  const imported = storedModels.length
    ? await (async () => {
        const modelStorage = await getModelStorage()
        // Check key presence via IndexedDB keys() to avoid loading multi-hundred-MB ZIP Blobs on cold start.
        if (typeof modelStorage.keys === 'function') {
          const existingKeys = new Set(await modelStorage.keys())
          return storedModels.map((stored) =>
            existingKeys.has(stored.blobKey)
              ? ({
                  id: stored.id,
                  name: stored.name,
                  source: `${STORED_LIVE2D_PROTOCOL}${stored.id}`,
                  blobKey: stored.blobKey,
                  builtIn: false,
                  actions: stored.actions,
                  mocVersion: stored.mocVersion,
                } as Live2DModelDescriptor)
              : null
          )
        }
        return Promise.all(
          storedModels.map(async (stored) => {
            const blob = await modelStorage.getItem<Blob>(stored.blobKey)
            if (!blob) return null
            return {
              id: stored.id,
              name: stored.name,
              source: `${STORED_LIVE2D_PROTOCOL}${stored.id}`,
              blobKey: stored.blobKey,
              builtIn: false,
              actions: stored.actions,
              mocVersion: stored.mocVersion,
            } as Live2DModelDescriptor
          })
        )
      })()
    : []
  const available: Live2DModelDescriptor[] = [BUILT_IN_YACHIYO_MODEL]
  for (const model of imported) {
    if (model) available.push(model)
  }
  return available
}

function findModelSettingsPath(paths: string[]): string | undefined {
  return paths.find(
    (path) =>
      !path.toLocaleLowerCase().endsWith('items_pinned_to_model.json') &&
      path.toLocaleLowerCase().endsWith('.model3.json')
  )
}

function normalizeArchivePath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '')
  const segments = normalized.split('/')
  if (
    normalized.startsWith('/') ||
    /^[a-z]:\//i.test(normalized) ||
    segments.some((segment) => segment === '..')
  ) {
    throw createLive2DError('L2D-CFG-003', { resource: path, technicalDetail: `unsafePath=${path}` })
  }
  return segments.filter((segment) => segment && segment !== '.').join('/')
}

function resolveModelReference(settingsPath: string, reference: string): string {
  const base = settingsPath.split('/').slice(0, -1)
  return normalizeArchivePath([...base, reference].join('/'))
}

function validateModelReferences(settingsPath: string, settings: Model3Json, paths: string[]): void {
  const refs = settings.FileReferences
  if (!refs?.Moc || !Array.isArray(refs.Textures) || refs.Textures.length === 0) {
    throw createLive2DError('L2D-CFG-002', { resource: settingsPath, technicalDetail: 'Missing Moc or Textures' })
  }
  const normalizedPaths = new Map<string, string>()
  for (const path of paths) {
    const normalized = normalizeArchivePath(path)
    const comparisonKey = normalized.toLocaleLowerCase()
    if (normalizedPaths.has(comparisonKey)) {
      throw createLive2DError('L2D-CFG-003', {
        resource: path,
        technicalDetail: `Conflicting paths: ${normalizedPaths.get(comparisonKey)} and ${path}`,
      })
    }
    normalizedPaths.set(comparisonKey, normalized)
  }

  const referenced = [
    refs.Moc,
    ...refs.Textures,
    refs.Physics,
    refs.DisplayInfo,
    ...(refs.Expressions || []).map((expression) => expression.File),
    ...Object.values(refs.Motions || {}).flatMap((motions) => motions.map((motion) => motion.File)),
  ].filter((path): path is string => Boolean(path))

  for (const reference of referenced) {
    const resolved = resolveModelReference(settingsPath, reference)
    if (!normalizedPaths.has(resolved.toLocaleLowerCase())) {
      throw createLive2DError('L2D-CFG-004', {
        resource: resolved,
        technicalDetail: `Missing referenced asset: ${resolved}`,
      })
    }
  }
}

export async function importLive2DModel(file: File): Promise<Live2DModelDescriptor> {
  validateLive2DArchiveLimits(file.size, 0, 0)
  let zip: JSZip
  try {
    const { default: JSZipModule } = await import('jszip')
    zip = await JSZipModule.loadAsync(file)
  } catch (reason) {
    throw createLive2DError('L2D-IMP-001', { technicalDetail: normalizeLive2DError(reason, { phase: 'import' }).technicalDetail })
  }
  const paths = Object.keys(zip.files).filter((path) => !zip.files[path].dir)
  const uncompressedBytes = paths.reduce((total, path) => {
    const entry = zip.files[path] as JSZip.JSZipObject & { _data?: { uncompressedSize?: number } }
    return total + Math.max(0, entry._data?.uncompressedSize ?? 0)
  }, 0)
  validateLive2DArchiveLimits(file.size, paths.length, uncompressedBytes)
  const settingsPath = findModelSettingsPath(paths)
  if (!settingsPath) throw createLive2DError('L2D-CFG-001')

  const settingsText = await zip.file(settingsPath)?.async('text')
  if (!settingsText) throw createLive2DError('L2D-CFG-002', { resource: settingsPath })
  let settings: Model3Json
  try {
    settings = JSON.parse(settingsText) as Model3Json
  } catch (reason) {
    throw createLive2DError('L2D-CFG-002', {
      resource: settingsPath,
      technicalDetail: normalizeLive2DError(reason, { phase: 'settings' }).technicalDetail,
    })
  }
  validateModelReferences(normalizeArchivePath(settingsPath), settings, paths)
  const actions = extractLive2DActions(settings)

  // Detect the moc runtime version at import time: zip:// sources cannot be
  // probed via fetch later, and an early check gives a precise error instead of
  // the Cubism Core's generic "Unknown error".
  const mocReference = settings.FileReferences?.Moc as string
  const mocPath = resolveModelReference(normalizeArchivePath(settingsPath), mocReference)
  const mocTargetKey = mocPath.toLocaleLowerCase()
  const matchedArchivePath = paths.find((path) => normalizeArchivePath(path).toLocaleLowerCase() === mocTargetKey)
  const mocEntry = zip.file(matchedArchivePath || mocPath)
  let mocVersion: number | undefined
  if (mocEntry) {
    const detected = detectLive2DMocVersion(await mocEntry.async('arraybuffer'))
    if (detected === 'unknown') {
      throw createLive2DError('L2D-MOC-001', {
        resource: mocPath,
        technicalDetail: 'Moc3 header magic missing or version byte out of range',
      })
    }
    mocVersion = detected
  }

  const id = `live2d-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const name = file.name.replace(/\.zip$/i, '') || '导入模型'
  const blobKey = `model:${id}`
  // Slice reuses the underlying File handle instead of copying up to 256MB into RAM via arrayBuffer().
  const blob = file.slice(0, file.size, 'application/zip')

  const modelStorage = await getModelStorage()
  try {
    await modelStorage.setItem(blobKey, blob)
  } catch (reason) {
    throw createLive2DError('L2D-STORE-001', {
      technicalDetail: normalizeLive2DError(reason, { phase: 'storage' }).technicalDetail,
    })
  }
  const stored: StoredLive2DModel = { id, name, blobKey, actions, importedAt: Date.now(), mocVersion }
  try {
    writeStoredRegistry([...readStoredRegistry(), stored])
  } catch (reason) {
    await modelStorage.removeItem(blobKey).catch(() => undefined)
    throw createLive2DError('L2D-STORE-001', {
      technicalDetail: normalizeLive2DError(reason, { phase: 'storage' }).technicalDetail,
    })
  }
  return { id, name, source: `${STORED_LIVE2D_PROTOCOL}${id}`, blobKey, builtIn: false, actions, mocVersion }
}

export async function deleteLive2DModel(id: string): Promise<void> {
  if (id === BUILT_IN_LIVE2D_MODEL_ID) return
  const models = readStoredRegistry()
  const target = models.find((model) => model.id === id)
  if (target) {
    const modelStorage = await getModelStorage()
    await modelStorage.removeItem(target.blobKey)
  }
  writeStoredRegistry(models.filter((model) => model.id !== id))
  if (getSelectedLive2DModelId() === id) setSelectedLive2DModelId(BUILT_IN_LIVE2D_MODEL_ID)
}

function notifyBackgroundChanged(url: string): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  try {
    window.dispatchEvent(new CustomEvent(BACKGROUND_CHANGED_EVENT, { detail: { url } }))
  } catch {
    window.dispatchEvent(new Event(BACKGROUND_CHANGED_EVENT))
  }
}

function revokeBackgroundEntryIfUnused(entry: BackgroundCacheEntry | undefined): void {
  if (!entry || !entry.superseded || entry.refCount > 0) return
  backgroundEntriesByUrl.delete(entry.url)
  if (entry.isBlob) {
    try {
      URL.revokeObjectURL(entry.url)
    } catch {
      // Safe no-op if the WebView already released this object URL.
    }
  }
}

function setCurrentBackgroundEntry(nextUrl?: string): BackgroundCacheEntry | undefined {
  const normalized = nextUrl || ''
  if (currentBackgroundEntry && currentBackgroundEntry.url === normalized) {
    return currentBackgroundEntry
  }
  const previous = currentBackgroundEntry
  currentBackgroundEntry = undefined
  if (previous) {
    previous.superseded = true
    revokeBackgroundEntryIfUnused(previous)
  }
  if (!normalized) return undefined
  const entry: BackgroundCacheEntry = {
    url: normalized,
    isBlob: normalized.startsWith('blob:'),
    refCount: 0,
    superseded: false,
  }
  currentBackgroundEntry = entry
  backgroundEntriesByUrl.set(normalized, entry)
  return entry
}

async function resolveInteractiveBackgroundEntry(): Promise<BackgroundCacheEntry | undefined> {
  if (currentBackgroundEntry) return currentBackgroundEntry
  if (pendingBackgroundLoad) return pendingBackgroundLoad

  const loadVersion = backgroundCacheVersion
  const pending = (async (): Promise<BackgroundCacheEntry | undefined> => {
    try {
      const backgroundStorage = await getBackgroundStorage()
      const stored = await backgroundStorage.getItem<Blob | string>(BACKGROUND_BLOB_KEY)
      if (loadVersion !== backgroundCacheVersion) return currentBackgroundEntry
      if (stored instanceof Blob) {
        return setCurrentBackgroundEntry(URL.createObjectURL(stored))
      }
      if (typeof stored === 'string' && stored) {
        return setCurrentBackgroundEntry(stored)
      }
    } catch {
      // Fall through to legacy localStorage check if IndexedDB is temporarily unavailable.
    }

    try {
      const legacy = localStorage.getItem(LEGACY_BACKGROUND_KEY) || ''
      if (loadVersion !== backgroundCacheVersion) return currentBackgroundEntry
      if (legacy) {
        // Migrate oversized base64 background out of 5MB localStorage into IndexedDB.
        void getBackgroundStorage()
          .then((backgroundStorage) => backgroundStorage.setItem(BACKGROUND_BLOB_KEY, legacy))
          .then(() => {
            try {
              localStorage.removeItem(LEGACY_BACKGROUND_KEY)
            } catch {
              // Ignore cleanup failure
            }
          })
          .catch(() => undefined)
        return setCurrentBackgroundEntry(legacy)
      }
    } catch {
      // Ignore storage access errors
    }
    return undefined
  })()

  pendingBackgroundLoad = pending
  try {
    return await pending
  } finally {
    if (pendingBackgroundLoad === pending) pendingBackgroundLoad = undefined
  }
}

export function retainInteractiveBackground(url: string): () => void {
  const entry = url ? backgroundEntriesByUrl.get(url) : undefined
  if (!entry) return () => undefined
  entry.refCount += 1
  let released = false
  return () => {
    if (released) return
    released = true
    entry.refCount = Math.max(0, entry.refCount - 1)
    revokeBackgroundEntryIfUnused(entry)
  }
}

export async function acquireInteractiveBackground(): Promise<{ url: string; release: () => void }> {
  const entry = await resolveInteractiveBackgroundEntry()
  if (!entry) return { url: '', release: () => undefined }
  return { url: entry.url, release: retainInteractiveBackground(entry.url) }
}

export function subscribeInteractiveBackgroundChanges(listener: (url: string) => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => undefined
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ url?: string }>).detail
    const url = typeof detail?.url === 'string' ? detail.url : currentBackgroundEntry?.url || ''
    listener(url)
  }
  window.addEventListener(BACKGROUND_CHANGED_EVENT, handler)
  return () => window.removeEventListener(BACKGROUND_CHANGED_EVENT, handler)
}

export async function loadInteractiveBackground(): Promise<string> {
  const entry = await resolveInteractiveBackgroundEntry()
  return entry?.url || ''
}

export async function saveInteractiveBackground(file: Blob): Promise<{ url: string; persisted: boolean }> {
  backgroundCacheVersion += 1
  pendingBackgroundLoad = undefined
  const objectUrl = URL.createObjectURL(file)
  const entry = setCurrentBackgroundEntry(objectUrl)
  const resolvedUrl = entry?.url || objectUrl
  notifyBackgroundChanged(resolvedUrl)
  try {
    const backgroundStorage = await getBackgroundStorage()
    await backgroundStorage.setItem(BACKGROUND_BLOB_KEY, file)
    try {
      localStorage.removeItem(LEGACY_BACKGROUND_KEY)
    } catch {
      // Ignore legacy cleanup errors
    }
    return { url: resolvedUrl, persisted: true }
  } catch {
    return { url: resolvedUrl, persisted: false }
  }
}

export async function clearInteractiveBackground(): Promise<void> {
  backgroundCacheVersion += 1
  pendingBackgroundLoad = undefined
  setCurrentBackgroundEntry(undefined)
  notifyBackgroundChanged('')
  try {
    const backgroundStorage = await getBackgroundStorage()
    await backgroundStorage.removeItem(BACKGROUND_BLOB_KEY)
  } catch {
    // Ignore storage removal errors
  }
  try {
    localStorage.removeItem(LEGACY_BACKGROUND_KEY)
  } catch {
    // Ignore storage removal errors
  }
}

export function getSelectedLive2DModelId(): string {
  return localStorage.getItem(SELECTED_KEY) || BUILT_IN_LIVE2D_MODEL_ID
}

export function setSelectedLive2DModelId(id: string) {
  localStorage.setItem(SELECTED_KEY, id)
}

export function hasCompletedLive2DOnboarding(): boolean {
  return localStorage.getItem(ONBOARDING_KEY) === 'true'
}

export function completeLive2DOnboarding() {
  localStorage.setItem(ONBOARDING_KEY, 'true')
}
