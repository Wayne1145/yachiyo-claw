import { ModelProviderEnum, type ProviderModelInfo } from '@shared/types'

export const RECENT_MODELS_STORAGE_KEY = 'yachiyo.modelSelector.recent'
const MAX_RECENT_MODELS = 6

export interface RecentModelEntry {
  providerId: string
  modelId: string
  usedAt: number
}

export interface SelectorProviderLike {
  id: string
  name: string
  isCustom?: boolean
  models?: ProviderModelInfo[]
}

export type ProviderTierKey = 'local' | 'oauth' | 'cloud'

export interface ProviderTierGroup<T extends SelectorProviderLike> {
  key: ProviderTierKey
  labelKey: '本机运行' | '账号授权' | '云端模型'
  providers: T[]
}

const LOCAL_PROVIDER_IDS = new Set<string>([
  ModelProviderEnum.Local,
  ModelProviderEnum.Ollama,
  ModelProviderEnum.LMStudio,
])

const OAUTH_PROVIDER_IDS = new Set<string>([
  ModelProviderEnum.ChatGPTAccount,
  ModelProviderEnum.QwenPortal,
])

const TIER_LABELS: Record<ProviderTierKey, ProviderTierGroup<SelectorProviderLike>['labelKey']> = {
  local: '本机运行',
  oauth: '账号授权',
  cloud: '云端模型',
}

const TIER_ORDER: readonly ProviderTierKey[] = ['local', 'oauth', 'cloud']

export function classifyProviderTier(providerId: string): ProviderTierKey {
  if (LOCAL_PROVIDER_IDS.has(providerId)) return 'local'
  if (OAUTH_PROVIDER_IDS.has(providerId)) return 'oauth'
  return 'cloud'
}

export function groupProvidersByTier<T extends SelectorProviderLike>(
  providers: readonly T[],
  selectedProviderId?: string
): ProviderTierGroup<T>[] {
  const buckets: Record<ProviderTierKey, T[]> = {
    local: [],
    oauth: [],
    cloud: [],
  }

  for (const provider of providers) {
    if (!provider.models?.length) continue
    buckets[classifyProviderTier(provider.id)].push(provider)
  }

  for (const key of TIER_ORDER) {
    buckets[key].sort((left, right) => {
      if (left.id === selectedProviderId) return -1
      if (right.id === selectedProviderId) return 1
      if (key === 'cloud') {
        if (left.id === ModelProviderEnum.Yachiyo) return -1
        if (right.id === ModelProviderEnum.Yachiyo) return 1
      }
      return 0
    })
  }

  return TIER_ORDER.filter((key) => buckets[key].length > 0).map((key) => ({
    key,
    labelKey: TIER_LABELS[key],
    providers: buckets[key],
  }))
}

function subsequenceScore(needle: string, haystack: string): number {
  if (!needle || !haystack) return 0
  let ni = 0
  let firstIdx = -1
  let lastIdx = -1
  let consecutiveBonus = 0
  let prevMatch = -2

  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) {
      if (firstIdx === -1) firstIdx = hi
      lastIdx = hi
      if (hi === prevMatch + 1) consecutiveBonus += 4
      if (hi === 0 || haystack[hi - 1] === '-' || haystack[hi - 1] === '_' || haystack[hi - 1] === '/' || haystack[hi - 1] === ' ') {
        consecutiveBonus += 3
      }
      prevMatch = hi
      ni += 1
    }
  }

  if (ni !== needle.length) return 0
  const span = Math.max(1, lastIdx - firstIdx + 1)
  const compactness = Math.round((needle.length / span) * 20)
  return 20 + compactness + consecutiveBonus
}

function scoreSingleToken(token: string, fields: readonly string[]): number {
  let best = 0
  for (let idx = 0; idx < fields.length; idx += 1) {
    const field = fields[idx]
    if (!field) continue
    // Prioritize modelId & nickname (indices 0, 1) slightly over provider metadata (2, 3)
    const fieldBonus = idx < 2 ? 12 : 0
    if (field === token) {
      best = Math.max(best, 140 + fieldBonus)
    } else if (field.startsWith(token)) {
      best = Math.max(best, 110 + fieldBonus)
    } else if (field.includes(token)) {
      best = Math.max(best, 75 + fieldBonus)
    } else {
      const sub = subsequenceScore(token, field)
      if (sub > 0) best = Math.max(best, sub + fieldBonus)
    }
  }
  return best
}

export function fuzzyScoreModel(
  rawQuery: string,
  provider: Pick<SelectorProviderLike, 'id' | 'name'>,
  model: Pick<ProviderModelInfo, 'modelId' | 'nickname'>
): number {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return 1

  const fields = [
    (model.modelId || '').toLowerCase(),
    (model.nickname || '').toLowerCase(),
    provider.name.toLowerCase(),
    provider.id.toLowerCase(),
  ]

  const tokens = query.split(/\s+/).filter(Boolean)
  let total = 0
  for (const token of tokens) {
    const tokenScore = scoreSingleToken(token, fields)
    if (tokenScore === 0) return 0
    total += tokenScore
  }
  return total
}

export function loadRecentModels(): RecentModelEntry[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return []
    const raw = window.localStorage.getItem(RECENT_MODELS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (item): item is RecentModelEntry =>
          Boolean(item) &&
          typeof item.providerId === 'string' &&
          typeof item.modelId === 'string' &&
          item.providerId.length > 0 &&
          item.modelId.length > 0
      )
      .slice(0, MAX_RECENT_MODELS)
  } catch {
    return []
  }
}

export function recordRecentModel(providerId: string, modelId: string, now = Date.now()): RecentModelEntry[] {
  if (!providerId || !modelId) return loadRecentModels()
  const existing = loadRecentModels().filter(
    (entry) => !(entry.providerId === providerId && entry.modelId === modelId)
  )
  const next: RecentModelEntry[] = [{ providerId, modelId, usedAt: now }, ...existing].slice(0, MAX_RECENT_MODELS)
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(RECENT_MODELS_STORAGE_KEY, JSON.stringify(next))
    }
  } catch {
    // Ignore storage quota / private mode failures cleanly
  }
  return next
}

export function resolveRecentModelItems<T extends SelectorProviderLike>(
  recentEntries: readonly RecentModelEntry[],
  providers: readonly T[],
  fallbackEntries: readonly { providerId: string; modelId: string }[] = [],
  modelFilter?: (model: ProviderModelInfo, providerId?: string) => boolean
): Array<{ provider: T; model: ProviderModelInfo }> {
  const seen = new Set<string>()
  const combined = [...recentEntries, ...fallbackEntries]
  const resolved: Array<{ provider: T; model: ProviderModelInfo }> = []

  for (const entry of combined) {
    const key = `${entry.providerId}/${entry.modelId}`
    if (seen.has(key)) continue
    const provider = providers.find((item) => item.id === entry.providerId)
    const model = provider?.models?.find((item) => item.modelId === entry.modelId)
    if (!provider || !model) continue
    if (modelFilter && !modelFilter(model, provider.id)) continue
    seen.add(key)
    resolved.push({ provider, model })
    if (resolved.length >= MAX_RECENT_MODELS) break
  }

  return resolved
}
