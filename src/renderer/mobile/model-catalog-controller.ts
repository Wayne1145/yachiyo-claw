import {
  HuggingFaceModelCatalogAdapter,
  ModelCatalogController,
  ModelScopeModelCatalogAdapter,
  type ModelCatalogControllerOptions,
  type ModelCatalogSource,
  type ModelSearchOptions,
  type RemoteModel,
} from '@shared/models/model-catalog'
import { createNativeModelDownloadSink } from '@/platform/native/yachiyo_model_manager'
import { yachiyoDownloadsNative } from '@/platform/native/yachiyo_downloads'
import { fetchWithProxy } from '@/utils/request'

const HUGGING_FACE_ORIGIN = 'https://huggingface.co'
const HUGGING_FACE_MIRROR_ORIGIN = 'https://hf-mirror.com'

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException ? error.name === 'AbortError' : error instanceof Error && error.name === 'AbortError'
}

function isRetryableMirrorStatus(status: number): boolean {
  return status === 403 || status === 429 || status >= 500
}

function swapHuggingFaceOrigin(url: string, targetOrigin: string): string {
  if (url.startsWith(`${HUGGING_FACE_ORIGIN}/`)) {
    return targetOrigin + url.slice(HUGGING_FACE_ORIGIN.length)
  }
  if (url.startsWith(`${HUGGING_FACE_MIRROR_ORIGIN}/`)) {
    return targetOrigin + url.slice(HUGGING_FACE_MIRROR_ORIGIN.length)
  }
  return url
}

export interface HuggingFaceCatalogFetchOptions {
  fetchImpl?: typeof fetch
  getMirrorEnabled?: () => Promise<boolean>
}

/**
 * Fetches Hugging Face catalog metadata with automatic official <-> hf-mirror.com
 * fallback on network failure or 403/429/5xx responses (never retrying aborted requests).
 */
export function createHuggingFaceCatalogFetch(options: HuggingFaceCatalogFetchOptions = {}): typeof fetch {
  const fetchImpl = options.fetchImpl || fetchWithProxy
  const getMirrorEnabled =
    options.getMirrorEnabled ||
    (async () => {
      const settings = await yachiyoDownloadsNative.getSettings()
      return Boolean(settings.huggingFaceMirror)
    })

  return async function fetchHuggingFaceCatalog(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const rawUrl = input.toString()
    const isHuggingFaceUrl =
      rawUrl.startsWith(`${HUGGING_FACE_ORIGIN}/`) || rawUrl.startsWith(`${HUGGING_FACE_MIRROR_ORIGIN}/`)
    if (!isHuggingFaceUrl) return fetchImpl(rawUrl, init)

    let mirrorPreferred = false
    try {
      mirrorPreferred = await getMirrorEnabled()
    } catch {
      // The official origin remains the deterministic primary when native settings are unavailable.
    }

    const primaryOrigin = mirrorPreferred ? HUGGING_FACE_MIRROR_ORIGIN : HUGGING_FACE_ORIGIN
    const fallbackOrigin = mirrorPreferred ? HUGGING_FACE_ORIGIN : HUGGING_FACE_MIRROR_ORIGIN
    const primaryUrl = swapHuggingFaceOrigin(rawUrl, primaryOrigin)
    const fallbackUrl = swapHuggingFaceOrigin(rawUrl, fallbackOrigin)

    try {
      const primaryResponse = await fetchImpl(primaryUrl, init)
      if (primaryResponse.ok || !isRetryableMirrorStatus(primaryResponse.status) || init?.signal?.aborted) {
        return primaryResponse
      }
      try {
        const fallbackResponse = await fetchImpl(fallbackUrl, init)
        void primaryResponse.body?.cancel?.().catch?.(() => undefined)
        return fallbackResponse
      } catch (fallbackError) {
        if (init?.signal?.aborted || isAbortError(fallbackError)) throw fallbackError
        return primaryResponse
      }
    } catch (primaryError) {
      if (init?.signal?.aborted || isAbortError(primaryError)) throw primaryError
      return fetchImpl(fallbackUrl, init)
    }
  }
}

const fetchHuggingFaceCatalog = createHuggingFaceCatalogFetch()

export const MOBILE_MODEL_SEARCH_TIMEOUT_MS: Record<ModelCatalogSource, number> = {
  huggingface: 12_000,
  modelscope: 10_000,
}

export interface MobileModelSearchResult {
  models: RemoteModel[]
  failures: Array<{ source: ModelCatalogSource; error: unknown }>
}

interface MobileModelSearchConfig {
  signal?: AbortSignal
  timeoutMs?: Partial<Record<ModelCatalogSource, number>>
}

async function searchSourceWithDeadline(
  controller: ModelCatalogController,
  source: ModelCatalogSource,
  options: ModelSearchOptions,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<RemoteModel[]> {
  const child = new AbortController()
  let rejectCancellation: ((reason: Error) => void) | undefined
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject
  })
  const abortFromParent = () => {
    child.abort()
    rejectCancellation?.(new Error(`model_catalog_${source}_cancelled`))
  }
  if (parentSignal?.aborted) abortFromParent()
  else parentSignal?.addEventListener('abort', abortFromParent, { once: true })
  const timer = setTimeout(() => {
    child.abort()
    rejectCancellation?.(new Error(`model_catalog_${source}_timeout`))
  }, Math.max(1, timeoutMs))
  try {
    // Bound custom/native fetch implementations even if they ignore AbortSignal,
    // and prevent unhandled rejections if the detached search rejects after timeout/cancel.
    const searchPromise = controller.search(source, { ...options, signal: child.signal })
    void searchPromise.catch(() => undefined)
    return await Promise.race([searchPromise, cancellation])
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', abortFromParent)
  }
}

export async function searchMobileModelCatalog(
  controller: ModelCatalogController,
  sources: ModelCatalogSource[],
  options: ModelSearchOptions,
  config: MobileModelSearchConfig = {},
): Promise<MobileModelSearchResult> {
  const settled = await Promise.all(
    sources.map(async (source) => {
      try {
        const models = await searchSourceWithDeadline(
          controller,
          source,
          options,
          config.timeoutMs?.[source] ?? MOBILE_MODEL_SEARCH_TIMEOUT_MS[source],
          config.signal,
        )
        return { source, models, error: undefined }
      } catch (error) {
        return { source, models: [] as RemoteModel[], error }
      }
    }),
  )
  return {
    models: settled.flatMap((result) => result.models),
    failures: settled
      .filter((result) => result.error !== undefined)
      .map((result) => ({ source: result.source, error: result.error })),
  }
}

/**
 * Mobile catalog facade: metadata stays in the shared adapters while lifecycle
 * commands are handed to the native WorkManager bridge by identifier only.
 */
export function createMobileModelCatalogController(options: ModelCatalogControllerOptions = {}): ModelCatalogController {
  return new ModelCatalogController({
    ...options,
    adapters: {
      huggingface: new HuggingFaceModelCatalogAdapter({ fetch: fetchHuggingFaceCatalog }),
      modelscope: new ModelScopeModelCatalogAdapter({ fetch: fetchWithProxy }),
      ...options.adapters,
    },
    sink: options.sink || createNativeModelDownloadSink(),
  })
}
