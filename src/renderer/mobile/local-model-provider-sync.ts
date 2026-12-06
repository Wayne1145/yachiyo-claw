import { Capacitor } from '@capacitor/core'
import type { DownloadJob } from '@shared/models/model-catalog'
import { providerCapabilitiesForLocalRuntime, resolveLocalRuntimeCapabilities } from '@shared/models/local-capabilities'
import { ModelProviderEnum, type ProviderModelInfo } from '@shared/types'
import {
  listNativeModelJobs,
  prewarmNativeModel,
  yachiyoModelManagerNative,
} from '@/platform/native/yachiyo_model_manager'
import { persistSettingsPatch, settingsStore } from '@/stores/settingsStore'

export function inferLocalModelContextTokens(names: ReadonlyArray<string | undefined>): number | undefined {
  for (const value of names) {
    if (!value) continue
    const match = value.match(/ekv(\d{3,5})/i)
    if (match) {
      const parsed = Number.parseInt(match[1], 10)
      if (Number.isFinite(parsed) && parsed >= 512) return Math.min(parsed, 8192)
    }
  }
  return undefined
}

export function inferContextWindowForJob(
  job: Pick<DownloadJob, 'modelId' | 'repository' | 'artifacts'>,
): number | undefined {
  return inferLocalModelContextTokens([
    job.modelId,
    job.repository,
    ...job.artifacts.map((artifact) => artifact.filename || artifact.path),
  ])
}

function modelForJob(job: DownloadJob): ProviderModelInfo {
  const runtimeCapabilities =
    job.runtimeCapabilities ||
    resolveLocalRuntimeCapabilities(
      { capabilities: [], tags: [job.repository, job.modelId] },
      job.artifacts,
    )
  const contextWindow = inferContextWindowForJob(job)
  return {
    modelId: job.modelId,
    nickname: job.repository.split('/').at(-1) || job.repository,
    type: job.artifacts.some((artifact) => artifact.format === 'tflite') ? 'embedding' : 'chat',
    capabilities: providerCapabilitiesForLocalRuntime(runtimeCapabilities),
    ...(contextWindow ? { contextWindow } : {}),
  }
}

/** Migrates previously downloaded models into the provider registry without changing user aliases. */
export function reconcileInstalledLocalModels(
  current: ProviderModelInfo[],
  jobs: DownloadJob[],
): ProviderModelInfo[] {
  const completedByModelId = new Map<string, DownloadJob>()
  for (const job of jobs) {
    // Native jobs are newest-first. Keep one provider entry even when an older
    // app version downloaded several quantizations under the same model ID.
    if (job.status === 'completed' && !completedByModelId.has(job.modelId)) {
      completedByModelId.set(job.modelId, job)
    }
  }
  const completed = [...completedByModelId.values()]
  const seenCurrent = new Set<string>()
  const reconciled = current
    .filter((model) => {
      if (!completedByModelId.has(model.modelId) || seenCurrent.has(model.modelId)) return false
      seenCurrent.add(model.modelId)
      return true
    })
    .map((model) => {
      const job = completedByModelId.get(model.modelId)
      if (!job) return model
      const inferred = modelForJob(job)
      const capabilitiesChanged = JSON.stringify(model.capabilities || []) !== JSON.stringify(inferred.capabilities)
      const contextWindow = model.contextWindow ?? inferred.contextWindow
      if (!capabilitiesChanged && contextWindow === model.contextWindow) return model
      return {
        ...model,
        capabilities: inferred.capabilities,
        ...(contextWindow ? { contextWindow } : {}),
      }
    })
  const additions = completed
    .filter((job) => !current.some((model) => model.modelId === job.modelId))
    .map(modelForJob)
  return [...reconciled, ...additions]
}

/**
 * Triggers a deduplicated, non-blocking background prewarm when the user's active default
 * chat model is an installed local chat model, cutting cold-start TTFT on the first turn.
 */
export function prewarmDefaultLocalModelIfNeeded(jobs: DownloadJob[]): void {
  if (!Capacitor.isNativePlatform()) return
  const defaultChat = settingsStore.getState().defaultChatModel
  if (defaultChat?.provider !== ModelProviderEnum.Local || !defaultChat.model) return
  const matching = jobs.find(
    (job) =>
      job.status === 'completed' &&
      job.modelId === defaultChat.model &&
      !job.artifacts.every((artifact) => artifact.format === 'tflite'),
  )
  if (!matching) return
  void prewarmNativeModel(matching.modelId, { maxContextTokens: inferContextWindowForJob(matching) })
}

let nativeCompletionSyncBound = false

function ensureNativeModelCompletionSyncBound(): void {
  if (nativeCompletionSyncBound || !Capacitor.isNativePlatform()) return
  if (typeof yachiyoModelManagerNative?.addListener !== 'function') return
  nativeCompletionSyncBound = true
  void yachiyoModelManagerNative
    .addListener('progress', (event) => {
      if (event.status === 'completed') {
        void syncInstalledLocalModelsIntoSettings().catch(() => undefined)
      }
    })
    .catch(() => {
      nativeCompletionSyncBound = false
    })
}

let syncChain: Promise<unknown> = Promise.resolve()

/** Runs at Android shell startup so old downloads are usable before opening the model center. */
export function syncInstalledLocalModelsIntoSettings(nativeJobs?: DownloadJob[]): Promise<boolean> {
  if (!nativeJobs) ensureNativeModelCompletionSyncBound()
  const run = syncChain.then(() => runSyncInstalledLocalModelsIntoSettings(nativeJobs))
  syncChain = run.catch(() => undefined)
  return run
}

async function runSyncInstalledLocalModelsIntoSettings(nativeJobs?: DownloadJob[]): Promise<boolean> {
  const jobs = nativeJobs || (await listNativeModelJobs()).jobs
  const settings = settingsStore.getState()
  const providers = settings.providers || {}
  const localProvider = providers[ModelProviderEnum.Local] || {}
  const current = localProvider.models || []
  const next = reconcileInstalledLocalModels(current, jobs)
  const defaultRemoved =
    settings.defaultChatModel?.provider === ModelProviderEnum.Local &&
    !next.some((model) => model.modelId === settings.defaultChatModel?.model)
  const availableIds = new Set(next.map((model) => model.modelId))
  const referenceWasRemoved = (reference?: { provider: string; model: string }) =>
    reference?.provider === ModelProviderEnum.Local && !availableIds.has(reference.model)
  const nextFavorites = settings.favoritedModels?.filter(
    (favorite) => favorite.provider !== ModelProviderEnum.Local || availableIds.has(favorite.model),
  )
  const favoritesChanged = JSON.stringify(nextFavorites) !== JSON.stringify(settings.favoritedModels)
  const threadNamingRemoved = referenceWasRemoved(settings.threadNamingModel)
  const searchModelRemoved = referenceWasRemoved(settings.searchTermConstructionModel)
  const ocrModelRemoved = referenceWasRemoved(settings.ocrModel)
  const changed =
    JSON.stringify(next) !== JSON.stringify(current) ||
    defaultRemoved ||
    favoritesChanged ||
    threadNamingRemoved ||
    searchModelRemoved ||
    ocrModelRemoved
  if (changed) {
    await persistSettingsPatch({
      providers: {
        ...providers,
        [ModelProviderEnum.Local]: { ...localProvider, models: next },
      },
      ...(defaultRemoved ? { defaultChatModel: undefined } : {}),
      ...(favoritesChanged ? { favoritedModels: nextFavorites } : {}),
      ...(threadNamingRemoved ? { threadNamingModel: undefined } : {}),
      ...(searchModelRemoved ? { searchTermConstructionModel: undefined } : {}),
      ...(ocrModelRemoved ? { ocrModel: undefined } : {}),
    })
  }
  if (!nativeJobs && !defaultRemoved) {
    // Only prewarm during startup sync (when called without explicit jobs from polling UI).
    prewarmDefaultLocalModelIfNeeded(jobs)
  }
  return changed
}
