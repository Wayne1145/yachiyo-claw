import type { ModelMetadata, ModelRegistryData, ProviderModelRegistry } from './types'

/**
 * Runtime registry data injected by the renderer layer (blob cache or fresh models.dev fetch).
 */
let runtimeRegistry: ModelRegistryData | null = null

/**
 * Lazily loaded build-time snapshot (~189 KB), kept off the initial paint bundle.
 */
let snapshotRegistry: ModelRegistryData | null = null
let snapshotLoadPromise: Promise<ModelRegistryData> | null = null
let idlePreloadScheduled = false

/**
 * Set the runtime registry data source.
 * Called by the renderer layer after fetching fresh data from models.dev.
 * This allows the shared-layer enrichment to use the freshest available data.
 */
export function setRuntimeRegistry(registry: ModelRegistryData): void {
  runtimeRegistry = registry
}

/**
 * Dynamically load the build-time snapshot chunk on demand.
 * Deduplicates concurrent callers and resets the promise on failure so retries succeed.
 */
export function loadSnapshotRegistry(): Promise<ModelRegistryData> {
  if (snapshotRegistry) return Promise.resolve(snapshotRegistry)
  if (!snapshotLoadPromise) {
    snapshotLoadPromise = import('./snapshot.generated')
      .then((module) => {
        snapshotRegistry = module.MODELS_DEV_SNAPSHOT
        return snapshotRegistry
      })
      .catch((error) => {
        snapshotLoadPromise = null
        throw error
      })
  }
  return snapshotLoadPromise
}

/**
 * Warm up the build-time snapshot during browser idle time if no runtime registry is loaded yet.
 */
export function scheduleSnapshotPreload(): void {
  if (runtimeRegistry || snapshotRegistry || snapshotLoadPromise || idlePreloadScheduled) return
  if (typeof window === 'undefined' || typeof window.requestIdleCallback !== 'function') return
  idlePreloadScheduled = true
  window.requestIdleCallback(
    () => {
      idlePreloadScheduled = false
      if (!runtimeRegistry && !snapshotRegistry) {
        void loadSnapshotRegistry().catch(() => undefined)
      }
    },
    { timeout: 2500 }
  )
}

/**
 * Return whichever registry is already in memory (runtime registry → loaded snapshot → empty fallback).
 */
export function getLoadedRegistrySync(): ModelRegistryData | null {
  return runtimeRegistry ?? snapshotRegistry
}

/**
 * Get the best available registry data synchronously.
 * Priority: runtime registry (injected by renderer) → lazily loaded build-time snapshot → null.
 */
function getRegistry(): ModelRegistryData | null {
  if (runtimeRegistry) return runtimeRegistry
  if (snapshotRegistry) return snapshotRegistry
  scheduleSnapshotPreload()
  return null
}

/**
 * Reset in-memory registry caches (test helper).
 */
export function resetModelRegistryStateForTest(): void {
  runtimeRegistry = null
  snapshotRegistry = null
  snapshotLoadPromise = null
  idlePreloadScheduled = false
}

/**
 * Find a model in the registry by exact match or prefix match.
 * Prefix matching handles cases like fine-tuned model IDs (e.g., "gpt-4o:ft-xxx").
 */
export function findModelInRegistry(modelId: string, registry: ProviderModelRegistry): ModelMetadata | undefined {
  const normalized = modelId.toLowerCase()

  // Exact match (case-insensitive)
  for (const [key, meta] of Object.entries(registry)) {
    if (key.toLowerCase() === normalized) {
      return meta
    }
  }

  // Prefix match: find the longest registry key that is a prefix of modelId
  // Requires a boundary character (-, :, .) after the prefix to avoid
  // e.g. "gpt-4" matching "gpt-4o"
  let bestMatch: ModelMetadata | undefined
  let bestLength = 0
  for (const [key, meta] of Object.entries(registry)) {
    const keyLower = key.toLowerCase()
    if (normalized.startsWith(keyLower) && key.length > bestLength) {
      const nextChar = normalized[keyLower.length]
      if (nextChar === undefined || nextChar === '-' || nextChar === ':' || nextChar === '.') {
        bestMatch = meta
        bestLength = key.length
      }
    }
  }

  return bestMatch
}

/**
 * Enrich a single ProviderModelInfo with metadata from the registry.
 * Used by getModelConfig() to ensure model instances have correct capabilities.
 *
 * Enrichment strategy:
 * - capabilities, contextWindow, maxOutput: registry data OVERWRITES existing values
 *   (these are factual data, registry is more authoritative and up-to-date)
 * - nickname: only filled when missing (user may have customized it)
 * - type: only filled when missing
 */
export function enrichModelFromRegistry<T extends { modelId: string; [key: string]: unknown }>(
  model: T,
  chatboxProviderId: string
): T {
  const registry = getRegistry()
  if (!registry) return model

  const providerRegistry = registry[chatboxProviderId]
  if (!providerRegistry) return model

  const meta = findModelInRegistry(model.modelId, providerRegistry)
  if (!meta) return model

  return {
    ...model,
    capabilities: meta.capabilities.length > 0 ? meta.capabilities : model.capabilities,
    contextWindow: meta.contextWindow > 0 ? meta.contextWindow : model.contextWindow,
    maxOutput: meta.maxOutput > 0 ? meta.maxOutput : model.maxOutput,
    nickname: model.nickname || meta.name,
    type: model.type || meta.type,
  }
}
