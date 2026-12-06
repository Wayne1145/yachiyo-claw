import {
  clampLiveIslandShortText,
  dismissNativeLiveIsland,
  isNativeAndroidLiveIslandSupported,
  type LiveIslandScene,
  type NativeLiveIslandUpsertOptions,
  setNativeLiveIslandBackgroundOnly,
  setNativeLiveIslandEnabled,
  upsertNativeLiveIsland,
} from '@/platform/native/yachiyo_live_island'

export const LIVE_ISLAND_ENABLED_STORAGE_KEY = 'yachiyo.liveIsland.enabled'
export const LIVE_ISLAND_BACKGROUND_ONLY_STORAGE_KEY = 'yachiyo.liveIsland.backgroundOnly'
export const LIVE_ISLAND_UPDATE_INTERVAL_MS = 800
export const LIVE_ISLAND_FINISH_DISMISS_DELAY_MS = 2_200

export interface LiveIslandActivityStartOptions {
  id: string
  scene: LiveIslandScene
  title: string
  subtitle?: string
  shortText?: string
  progress?: number
  indeterminate?: boolean
  accentColor?: string
  expandOnFirstShow?: boolean
  showChronometer?: boolean
  sessionId?: string
}

export interface LiveIslandActivityUpdateOptions {
  id: string
  scene: LiveIslandScene
  title: string
  subtitle?: string
  shortText?: string
  progress?: number
  indeterminate?: boolean
  accentColor?: string
  showChronometer?: boolean
  sessionId?: string
}

export interface LiveIslandActivityFinishOptions {
  id: string
  scene?: LiveIslandScene
  title?: string
  subtitle?: string
  shortText?: string
  progress?: number
  accentColor?: string
  sessionId?: string
  /** Set 0 to dismiss immediately without showing a brief completion capsule. */
  dismissDelayMs?: number
}

interface ActivityThrottleState {
  lastSentAt: number
  throttleTimer: ReturnType<typeof setTimeout> | null
  dismissTimer: ReturnType<typeof setTimeout> | null
  pendingPayload: NativeLiveIslandUpsertOptions | null
}

const activityStates = new Map<string, ActivityThrottleState>()

function readStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null
  } catch {
    return null
  }
}

function isDocumentHidden(): boolean {
  try {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden'
  } catch {
    return false
  }
}

function getOrCreateState(id: string): ActivityThrottleState {
  let state = activityStates.get(id)
  if (!state) {
    state = {
      lastSentAt: 0,
      throttleTimer: null,
      dismissTimer: null,
      pendingPayload: null,
    }
    activityStates.set(id, state)
  }
  return state
}

function clearTimersForState(state: ActivityThrottleState): void {
  if (state.throttleTimer !== null) {
    clearTimeout(state.throttleTimer)
    state.throttleTimer = null
  }
  if (state.dismissTimer !== null) {
    clearTimeout(state.dismissTimer)
    state.dismissTimer = null
  }
  state.pendingPayload = null
}

/**
 * Returns whether Live Island notifications are enabled.
 * Defaults to `true` on native Android and `false` on non-Android platforms unless explicitly stored.
 */
export function isLiveIslandEnabled(): boolean {
  const storage = readStorage()
  if (storage) {
    try {
      const raw = storage.getItem(LIVE_ISLAND_ENABLED_STORAGE_KEY)
      if (raw === 'true') return true
      if (raw === 'false') return false
    } catch {
      // Fall back to platform default when storage access fails.
    }
  }
  return isNativeAndroidLiveIslandSupported()
}

export async function setLiveIslandEnabled(enabled: boolean): Promise<boolean> {
  const normalized = Boolean(enabled)
  const storage = readStorage()
  if (storage) {
    try {
      storage.setItem(LIVE_ISLAND_ENABLED_STORAGE_KEY, normalized ? 'true' : 'false')
    } catch {
      // Ignore quota/storage errors.
    }
  }
  await setNativeLiveIslandEnabled(normalized).catch(() => ({ enabled: normalized }))
  if (!normalized) {
    await dismissActivity().catch(() => undefined)
  }
  return normalized
}

/**
 * Returns whether chat Live Island notifications are gated to background-only (`true` by default)
 * so foreground chat never spams status-bar notifications while the user is actively reading.
 */
export function getLiveIslandBackgroundOnly(): boolean {
  const storage = readStorage()
  if (storage) {
    try {
      const raw = storage.getItem(LIVE_ISLAND_BACKGROUND_ONLY_STORAGE_KEY)
      if (raw === 'true') return true
      if (raw === 'false') return false
    } catch {
      // Default to true to prevent foreground notification spam.
    }
  }
  return true
}

export async function setLiveIslandBackgroundOnly(backgroundOnly: boolean): Promise<boolean> {
  const normalized = Boolean(backgroundOnly)
  const storage = readStorage()
  if (storage) {
    try {
      storage.setItem(LIVE_ISLAND_BACKGROUND_ONLY_STORAGE_KEY, normalized ? 'true' : 'false')
    } catch {
      // Ignore quota/storage errors.
    }
  }
  await setNativeLiveIslandBackgroundOnly(normalized).catch(() => ({ backgroundOnly: normalized }))
  if (normalized && !isDocumentHidden()) {
    // Dismiss any foreground chat islands immediately when switching to background-only.
    for (const id of Array.from(activityStates.keys())) {
      if (id.startsWith('chat:')) {
        await dismissActivity(id).catch(() => undefined)
      }
    }
  }
  return normalized
}

export function shouldEmitChatLiveIsland(backgroundOnly = getLiveIslandBackgroundOnly()): boolean {
  if (!backgroundOnly) return true
  return isDocumentHidden()
}

export async function startActivity(options: LiveIslandActivityStartOptions): Promise<void> {
  if (!isNativeAndroidLiveIslandSupported() || !isLiveIslandEnabled()) return
  const id = options.id.trim() || 'active'
  const state = getOrCreateState(id)
  clearTimersForState(state)
  state.lastSentAt = Date.now()
  await upsertNativeLiveIsland({
    id,
    scene: options.scene,
    title: options.title,
    subtitle: options.subtitle,
    shortText: options.shortText,
    progress: options.progress,
    indeterminate: options.indeterminate,
    accentColor: options.accentColor,
    ongoing: true,
    expandOnFirstShow: options.expandOnFirstShow ?? false,
    showChronometer: options.showChronometer,
    sessionId: options.sessionId,
  }).catch(() => undefined)
}

export async function updateActivity(options: LiveIslandActivityUpdateOptions): Promise<void> {
  if (!isNativeAndroidLiveIslandSupported() || !isLiveIslandEnabled()) return
  const id = options.id.trim() || 'active'
  const state = getOrCreateState(id)
  if (state.dismissTimer !== null) {
    clearTimeout(state.dismissTimer)
    state.dismissTimer = null
  }

  const payload: NativeLiveIslandUpsertOptions = {
    id,
    scene: options.scene,
    title: options.title,
    subtitle: options.subtitle,
    shortText: options.shortText,
    progress: options.progress,
    indeterminate: options.indeterminate,
    accentColor: options.accentColor,
    ongoing: true,
    expandOnFirstShow: false,
    showChronometer: options.showChronometer,
    sessionId: options.sessionId,
  }

  const now = Date.now()
  const elapsed = now - state.lastSentAt
  if (elapsed >= LIVE_ISLAND_UPDATE_INTERVAL_MS) {
    if (state.throttleTimer !== null) {
      clearTimeout(state.throttleTimer)
      state.throttleTimer = null
    }
    state.pendingPayload = null
    state.lastSentAt = now
    await upsertNativeLiveIsland(payload).catch(() => undefined)
    return
  }

  // Coalesce rapid updates (e.g. 30-80 tok/s streaming) into a single trailing delivery.
  state.pendingPayload = payload
  if (state.throttleTimer === null) {
    const waitMs = Math.max(1, LIVE_ISLAND_UPDATE_INTERVAL_MS - elapsed)
    state.throttleTimer = setTimeout(() => {
      state.throttleTimer = null
      const queued = state.pendingPayload
      state.pendingPayload = null
      if (!queued || !isNativeAndroidLiveIslandSupported() || !isLiveIslandEnabled()) return
      state.lastSentAt = Date.now()
      void upsertNativeLiveIsland(queued).catch(() => undefined)
    }, waitMs)
  }
}

export async function finishActivity(options: LiveIslandActivityFinishOptions): Promise<void> {
  const id = options.id.trim() || 'active'
  const state = activityStates.get(id)
  if (state) {
    clearTimersForState(state)
  }
  if (!isNativeAndroidLiveIslandSupported()) {
    activityStates.delete(id)
    return
  }

  const dismissDelayMs = options.dismissDelayMs ?? LIVE_ISLAND_FINISH_DISMISS_DELAY_MS
  if (!isLiveIslandEnabled() || dismissDelayMs <= 0 || !options.title) {
    activityStates.delete(id)
    await dismissNativeLiveIsland({ id }).catch(() => undefined)
    return
  }

  const nextState = getOrCreateState(id)
  nextState.lastSentAt = Date.now()
  await upsertNativeLiveIsland({
    id,
    scene: options.scene ?? 'chat',
    title: options.title,
    subtitle: options.subtitle,
    shortText: options.shortText ?? '完成',
    progress: options.progress ?? 100,
    indeterminate: false,
    accentColor: options.accentColor ?? '#10B981',
    ongoing: false,
    expandOnFirstShow: false,
    sessionId: options.sessionId,
  }).catch(() => undefined)

  nextState.dismissTimer = setTimeout(() => {
    nextState.dismissTimer = null
    activityStates.delete(id)
    void dismissNativeLiveIsland({ id }).catch(() => undefined)
  }, dismissDelayMs)
}

export async function dismissActivity(id?: string): Promise<void> {
  const trimmed = id?.trim()
  if (trimmed) {
    const state = activityStates.get(trimmed)
    if (state) {
      clearTimersForState(state)
      activityStates.delete(trimmed)
    }
    if (isNativeAndroidLiveIslandSupported()) {
      await dismissNativeLiveIsland({ id: trimmed }).catch(() => undefined)
    }
    return
  }

  for (const state of activityStates.values()) {
    clearTimersForState(state)
  }
  activityStates.clear()
  if (isNativeAndroidLiveIslandSupported()) {
    await dismissNativeLiveIsland().catch(() => undefined)
  }
}

export function formatLiveIslandRatePill(tokensPerSecond: number): string {
  if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return '生成中'
  const rounded = tokensPerSecond >= 10 ? Math.round(tokensPerSecond).toString() : tokensPerSecond.toFixed(1)
  return clampLiveIslandShortText(`${rounded}t/s`)
}

export interface ChatLiveIslandTracker {
  start(): void
  onChunk(params: {
    approxChars: number
    reasoning?: boolean
    toolName?: string
    elapsedMs: number
  }): void
  finish(params?: { aborted?: boolean; failed?: boolean }): void
}

/**
 * Lightweight, strictly non-blocking Live Island tracker for AI chat generation.
 * Respects `backgroundOnly` (default `true`): stays completely silent while the user is actively
 * viewing the app, activates immediately if the user backgrounds the app mid-generation, and
 * auto-dismisses when returning to the foreground.
 */
export function createChatLiveIslandTracker(params: {
  sessionId: string
  modelLabel?: string
}): ChatLiveIslandTracker {
  const sessionId = params.sessionId.trim()
  const id = `chat:${sessionId}`
  const model = (params.modelLabel ?? '').trim().slice(0, 28) || 'Yachiyo AI'
  let started = false
  let finished = false
  let posted = false
  let latestSnapshot: LiveIslandActivityStartOptions = {
    id,
    scene: 'chat',
    title: `${model} 正在回复`,
    subtitle: '准备连接模型…',
    shortText: '生成中',
    indeterminate: true,
    expandOnFirstShow: false,
    sessionId,
  }

  const detachVisibilityListener = () => {
    try {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    } catch {
      // Ignore environments without document listeners.
    }
  }

  const onVisibilityChange = () => {
    if (finished || !started || !isNativeAndroidLiveIslandSupported() || !isLiveIslandEnabled()) return
    if (!getLiveIslandBackgroundOnly()) return
    if (isDocumentHidden()) {
      posted = true
      void startActivity(latestSnapshot).catch(() => undefined)
    } else if (posted) {
      posted = false
      void dismissActivity(id).catch(() => undefined)
    }
  }

  return {
    start() {
      if (finished || !isNativeAndroidLiveIslandSupported() || !isLiveIslandEnabled()) return
      started = true
      try {
        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', onVisibilityChange)
        }
      } catch {
        // Ignore environments without document listeners.
      }
      if (!shouldEmitChatLiveIsland()) return
      posted = true
      void startActivity(latestSnapshot).catch(() => undefined)
    },

    onChunk({ approxChars, reasoning, toolName, elapsedMs }) {
      if (finished || !started || !isNativeAndroidLiveIslandSupported() || !isLiveIslandEnabled()) return
      const estimatedTokens = Math.max(1, Math.round(approxChars / 3))
      const elapsedSec = Math.max(0.25, elapsedMs / 1000)
      const tokPerSec = estimatedTokens / elapsedSec
      const rateLabel = `${tokPerSec >= 10 ? Math.round(tokPerSec) : tokPerSec.toFixed(1)} tok/s`
      const shortText = toolName
        ? '工具中'
        : reasoning
          ? '思考中'
          : approxChars >= 12
            ? formatLiveIslandRatePill(tokPerSec)
            : '生成中'
      const subtitle = toolName
        ? `调用工具：${toolName.slice(0, 24)}`
        : reasoning
          ? `${model} · 深度思考中`
          : approxChars >= 12
            ? `${model} · ${rateLabel}`
            : `${model} · 正在输出…`

      latestSnapshot = {
        id,
        scene: 'chat',
        title: reasoning ? `${model} 正在思考` : `${model} 正在回复`,
        subtitle,
        shortText,
        indeterminate: true,
        expandOnFirstShow: false,
        sessionId,
      }

      if (!shouldEmitChatLiveIsland()) {
        if (posted) {
          posted = false
          void dismissActivity(id).catch(() => undefined)
        }
        return
      }

      if (!posted) {
        posted = true
        void startActivity(latestSnapshot).catch(() => undefined)
        return
      }

      void updateActivity(latestSnapshot).catch(() => undefined)
    },

    finish(outcome) {
      if (finished) return
      finished = true
      detachVisibilityListener()
      if (!started) return
      if (!posted) return
      posted = false
      if (outcome?.aborted || outcome?.failed || !shouldEmitChatLiveIsland()) {
        void dismissActivity(id).catch(() => undefined)
        return
      }
      void finishActivity({
        id,
        scene: 'chat',
        title: `${model} 回复完成`,
        subtitle: '点击回到对话查看完整内容',
        shortText: '已完成',
        progress: 100,
        sessionId,
        dismissDelayMs: LIVE_ISLAND_FINISH_DISMISS_DELAY_MS,
      }).catch(() => undefined)
    },
  }
}

export function resetLiveIslandControllerForTests(): void {
  for (const state of activityStates.values()) {
    clearTimersForState(state)
  }
  activityStates.clear()
}
