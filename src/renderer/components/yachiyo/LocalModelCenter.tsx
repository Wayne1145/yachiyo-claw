import { Capacitor } from '@capacitor/core'
import {
  ActionIcon,
  Badge,
  Button,
  Group,
  Loader,
  Progress,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core'
import type {
  CompatibilityReport,
  DeviceCompatibilityProfile,
  DownloadJob,
  ModelCatalogSource,
  RemoteModel,
} from '@shared/models/model-catalog'
import { ModelProviderEnum } from '@shared/types'
import {
  IconArrowLeft,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCpu,
  IconDatabase,
  IconDownload,
  IconPlayerPause,
  IconPlayerPlay,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconX,
} from '@tabler/icons-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  inferContextWindowForJob,
  inferLocalModelContextTokens,
  syncInstalledLocalModelsIntoSettings,
} from '@/mobile/local-model-provider-sync'
import {
  buildSelectedLocalModel,
  listRunnableLocalModelArtifacts,
  localModelRuntimeForArtifact,
  preferredRunnableLocalModelDownloadBytes,
  resolveLocalModelArtifactGroup,
} from '@/mobile/local-model-artifacts'
import { createMobileModelCatalogController, searchMobileModelCatalog } from '@/mobile/model-catalog-controller'
import {
  clearLastLocalInferenceMetrics,
  deleteNativeModel,
  getLastLocalInferenceMetrics,
  getNativeModelAccelerationSettings,
  getNativeModelDeviceProfile,
  getNativeModelRuntimeState,
  loadNativeModel,
  listNativeModelJobs,
  type NativeAccelerationBackend,
  type NativeAccelerationProfile,
  type NativeAccelerationRuntime,
  type NativeAccelerationSettings,
  type NativeModelLoadProgressEvent,
  optimizeNativeModel,
  prewarmNativeModel,
  setNativeModelAccelerationSettings,
  subscribeNativeModelLoadProgress,
  yachiyoModelManagerNative,
} from '@/platform/native/yachiyo_model_manager'
import { persistSettingsPatch, useSettingsStore } from '@/stores/settingsStore'
import { router } from '@/router'
import { yachiyoDownloadsNative } from '@/platform/native/yachiyo_downloads'
import { getRustCoreStatus, type RustCoreStatus } from '@/platform/native/yachiyo_rust_core'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { useSettingsConfirmation } from '@/components/settings/useSettingsConfirmation'
import { useAndroidDirtyGuard } from './android-dirty-guard'
import { useInAndroidAppShell } from './AndroidAppShellContext'
import { formatModelBytes } from './format-model-bytes'
import './local-model-center.css'

type SourceFilter = 'all' | ModelCatalogSource
type ModelCenterView = 'community' | 'installed'
type ModelHealth = { status: 'supported' | 'warning' | 'unsupported' | 'unknown'; reason?: string }
type ModelRuntimeState = {
  loaded: boolean
  loading: boolean
  stage?: string
  percent: number
  indeterminate?: boolean
  runtime?: string
  eager?: boolean
  modelBytes?: number
  residentBytes?: number
  loadDurationMs?: number
  acceleration?: NativeAccelerationRuntime
  error?: string
}
type Translate = (key: string, options?: Record<string, unknown>) => string
const controller = createMobileModelCatalogController()
const MAX_MODEL_BYTES = 15 * 1024 ** 3
const MAX_HYDRATED_MODEL_ROWS = 12
const QUICK_SEARCH_PRESETS = [
  { labelKey: 'Gemma 4', query: 'gemma-4-E4B-it-litert-lm', translate: false },
  { labelKey: 'Qwen', query: 'Qwen', translate: false },
  { labelKey: 'Llama', query: 'Llama', translate: false },
  { labelKey: '编程', query: 'coder', translate: true },
  { labelKey: '轻快', query: '1.5B', translate: true },
] as const

function inferArtifactQuantization(filename: string): string | undefined {
  return filename.match(/(?:^|[-_.])(I?Q\d(?:_[A-Z0-9]+)?|INT[48]|FP16|BF16)(?:[-_.]|$)/i)?.[1]?.toUpperCase()
}

const ACTIVE_JOB_STATUS_PRIORITY: Record<DownloadJob['status'], number> = {
  completed: 0,
  downloading: 1,
  queued: 2,
  paused: 3,
  failed: 4,
  cancelled: 5,
}

function selectActiveJobForModel(jobs: DownloadJob[], modelId: string): DownloadJob | undefined {
  return [...jobs]
    .filter((job) => job.modelId === modelId && job.status !== 'cancelled')
    .sort(
      (left, right) =>
        ACTIVE_JOB_STATUS_PRIORITY[left.status] - ACTIVE_JOB_STATUS_PRIORITY[right.status] ||
        right.updatedAt - left.updatedAt,
    )[0]
}

function inferInstalledRuntime(job: DownloadJob, t: Translate): string {
  const declared = job.artifacts.find((item) => item.runtime)?.runtime
  if (declared) return declared
  if (job.artifacts.some((item) => item.format === 'litertlm')) return 'litert-lm'
  if (job.artifacts.some((item) => item.format === 'gguf')) return 'llama.cpp'
  if (job.artifacts.some((item) => item.format === 'tflite')) return 'mediapipe-text'
  return t('未识别')
}

function inferInstalledQuantization(job: DownloadJob): string | undefined {
  return job.artifacts
    .map(
      (item) =>
        item.filename.match(/(?:^|[-_.])(I?Q\d(?:_[A-Z0-9]+)?|INT[48]|FP16|BF16)(?:[-_.]|$)/i)?.[1],
    )
    .find(Boolean)
}

function jobsSnapshotSignature(jobs: DownloadJob[]): string {
  return jobs
    .map((job) => `${job.id}:${job.status}:${job.bytesDownloaded}:${job.bytesTotal}:${job.updatedAt}:${job.error?.code || ''}`)
    .join('|')
}

function formatBytes(t: Translate, value?: number): string {
  return formatModelBytes(value, t('未知'))
}

function formatParameters(t: Translate, value?: number): string {
  if (!value) return t('未知')
  return value >= 1_000_000_000 ? `${(value / 1_000_000_000).toFixed(1)}B` : `${Math.round(value / 1_000_000)}M`
}

function sourceLabel(t: Translate, source: ModelCatalogSource): string {
  return source === 'huggingface' ? 'Hugging Face' : t('魔搭社区')
}

function reportLabel(t: Translate, report?: CompatibilityReport) {
  if (report?.status === 'supported') return { label: t('预计可流畅运行'), color: 'green' }
  if (report?.status === 'warning') return { label: t('预计可以运行'), color: 'yellow' }
  if (report?.status === 'unsupported') return { label: t('当前设备不建议运行'), color: 'red' }
  return { label: t('等待设备评估'), color: 'gray' }
}

function runtimeStageLabel(t: Translate, stage?: string): string {
  if (stage === 'starting') return t('正在启动独立推理进程')
  if (stage === 'loading') return t('正在将模型加载到内存')
  if (stage === 'generating') return t('模型正在生成')
  if (stage === 'embedding') return t('正在初始化嵌入模型')
  if (stage === 'benchmarking') return t('正在筛选候选并完整复测最快配置')
  if (stage === 'ready') return t('模型已加载到内存')
  return t('正在准备本地推理运行时')
}

function backendLabel(t: Translate, backend?: string): string {
  if (!backend) return t('未验证')
  if (backend.toLowerCase().includes('npu')) return 'NPU'
  if (backend.toLowerCase().includes('gpu') || backend.toLowerCase().includes('vulkan')) return 'GPU'
  if (backend.toLowerCase().includes('cpu')) return 'CPU'
  if (backend === 'auto') return t('自动')
  return backend
}

function backendKindOf(backend?: string): 'npu' | 'gpu' | 'cpu' | 'unknown' {
  const value = (backend || '').toLowerCase()
  if (value.includes('npu')) return 'npu'
  if (value.includes('gpu') || value.includes('vulkan')) return 'gpu'
  if (value.includes('cpu')) return 'cpu'
  return 'unknown'
}

function thermalKindOf(status?: number): 'normal' | 'elevated' | 'severe' | 'unknown' {
  if (status === undefined || !Number.isFinite(status)) return 'unknown'
  if (status >= 4) return 'severe'
  if (status >= 3) return 'elevated'
  return 'normal'
}

function formatRate(value?: number): string {
  return value && Number.isFinite(value) ? `${value.toFixed(1)} tok/s` : '--'
}

function thermalLabel(t: Translate, status?: number): string {
  if (status === undefined) return t('未知')
  if (status >= 5) return t('临界')
  if (status >= 4) return t('严重')
  if (status >= 3) return t('较高')
  return t('正常')
}

function formatFallbackReason(t: Translate, reason: string): string {
  const normalized = reason.trim().toLowerCase()
  if (normalized.includes('thermal')) {
    return t('设备温控触发，已临时回退至安全后端（{{reason}}）', { reason })
  }
  if (normalized.includes('npu')) {
    return t('NPU 后端暂不可用，已自动切换其他加速后端（{{reason}}）', { reason })
  }
  if (normalized.includes('gpu') || normalized.includes('vulkan') || normalized.includes('opencl')) {
    return t('GPU 加速初始化失败，已自动回退到 CPU（{{reason}}）', { reason })
  }
  if (normalized.includes('oom') || normalized.includes('memory')) {
    return t('显存或内存不足，已回退至低占用后端（{{reason}}）', { reason })
  }
  if (normalized.includes('crash') || normalized.includes('killed') || normalized.includes('process')) {
    return t('上次加速推理异常中断，已切换安全后端（{{reason}}）', { reason })
  }
  if (normalized.includes('unavailable')) {
    return t('所选加速后端当前不可用，已自动回退（{{reason}}）', { reason })
  }
  return reason
}

export function LocalModelCenter() {
  const { t: i18nT } = useTranslation()
  const t = i18nT as Translate
  const { confirm, confirmation } = useSettingsConfirmation()
  const inAndroidAppShell = useInAndroidAppShell()
  const [view, setView] = useState<ModelCenterView>('community')
  const [query, setQuery] = useState('')
  const [source, setSource] = useState<SourceFilter>('all')
  const [models, setModels] = useState<RemoteModel[]>([])
  const [downloadBytesByModel, setDownloadBytesByModel] = useState<Record<string, number | null>>({})
  const [selected, setSelected] = useState<RemoteModel>()
  const [detail, setDetail] = useState<RemoteModel>()
  const [profile, setProfile] = useState<DeviceCompatibilityProfile>()
  const [rustCoreStatus, setRustCoreStatus] = useState<RustCoreStatus>()
  const [jobs, setJobs] = useState<DownloadJob[]>([])
  const [loading, setLoading] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [error, setError] = useState('')
  const [queueError, setQueueError] = useState('')
  const [pendingActionByJobId, setPendingActionByJobId] = useState<
    Record<string, 'pause' | 'resume' | 'cancel' | 'delete' | 'load' | 'unload'>
  >({})
  const [healthByModelId, setHealthByModelId] = useState<Record<string, ModelHealth>>({})
  const [runtimeByModelId, setRuntimeByModelId] = useState<Record<string, ModelRuntimeState>>({})
  const [expandedPerfByModelId, setExpandedPerfByModelId] = useState<Record<string, boolean>>({})
  const [expandedDiagByModelId, setExpandedDiagByModelId] = useState<Record<string, boolean>>({})
  const [artifactSheetOpened, setArtifactSheetOpened] = useState(false)
  const [detailTechOpened, setDetailTechOpened] = useState(false)
  const [accelerationSettingsByModelId, setAccelerationSettingsByModelId] = useState<
    Record<string, NativeAccelerationSettings>
  >({})
  const [accelerationProfileByModelId, setAccelerationProfileByModelId] = useState<
    Record<string, NativeAccelerationProfile>
  >({})
  const [optimizingModelId, setOptimizingModelId] = useState<string>()
  const [enqueuingDownload, setEnqueuingDownload] = useState(false)
  const [networkWarning, setNetworkWarning] = useState<{ wifiOnly: boolean; connected: boolean }>()
  const [selectedArtifactId, setSelectedArtifactId] = useState<string>()
  const mountedRef = useRef(true)
  const enqueuingDownloadRef = useRef(false)
  const searchAbortRef = useRef<AbortController>()
  const refreshRunIdRef = useRef(0)
  const detailRequestIdRef = useRef(0)
  const detailAbortRef = useRef<AbortController>()
  const lastJobsSignatureRef = useRef('')
  const profileRef = useRef(profile)
  profileRef.current = profile
  const accelerationSettingsRef = useRef(accelerationSettingsByModelId)
  accelerationSettingsRef.current = accelerationSettingsByModelId
  const runtimeByModelIdRef = useRef(runtimeByModelId)
  runtimeByModelIdRef.current = runtimeByModelId
  const defaultChatModel = useSettingsStore((state) => state.defaultChatModel)

  const modelSizeKey = useCallback((model: RemoteModel) => `${model.source}:${model.id}`, [])

  const hydrateDownloadSizes = useCallback(
    async (found: RemoteModel[], signal: AbortSignal) => {
      const device = profileRef.current
      const initial = Object.fromEntries(
        found.flatMap((model) => {
          const bytes = preferredRunnableLocalModelDownloadBytes(model.artifacts, MAX_MODEL_BYTES, device)
          return bytes ? [[modelSizeKey(model), bytes] as const] : []
        })
      )
      setDownloadBytesByModel(initial)

      const candidates = found.slice(0, MAX_HYDRATED_MODEL_ROWS)
      let cursor = 0
      const workers = Array.from({ length: Math.min(4, candidates.length) }, async () => {
        while (!signal.aborted) {
          const index = cursor++
          const model = candidates[index]
          if (!model) return
          const key = modelSizeKey(model)
          if (initial[key] !== undefined) continue
          try {
            const complete = await controller.getModel(model.source, model.repository, {
              revision: model.revision,
              includeArtifacts: true,
              signal,
            })
            if (signal.aborted) return
            const bytes =
              preferredRunnableLocalModelDownloadBytes(complete.artifacts, MAX_MODEL_BYTES, profileRef.current) ?? null
            setDownloadBytesByModel((current) => ({ ...current, [key]: bytes }))
          } catch {
            if (!signal.aborted) setDownloadBytesByModel((current) => ({ ...current, [key]: null }))
          }
        }
      })
      await Promise.all(workers)
    },
    [modelSizeKey]
  )

  const refreshSingleRuntimeState = useCallback(async (modelId: string) => {
    if (!Capacitor.isNativePlatform()) return
    try {
      const runtime = await getNativeModelRuntimeState(modelId)
      setRuntimeByModelId((current) => ({
        ...current,
        [modelId]: {
          loaded: runtime.loaded,
          loading: false,
          stage: runtime.loaded ? 'ready' : 'idle',
          percent: runtime.loaded ? 100 : 0,
          indeterminate: false,
          runtime: runtime.runtime,
          eager: runtime.eager,
          modelBytes: runtime.modelBytes,
          residentBytes: runtime.residentBytes,
          loadDurationMs: runtime.loadDurationMs,
          acceleration: runtime.acceleration,
        },
      }))
    } catch {
      // Non-fatal: keep existing runtime snapshot when a background status refresh fails.
    }
  }, [])

  const refreshJobs = useCallback(async () => {
    if (!Capacitor.isNativePlatform()) return
    const runId = ++refreshRunIdRef.current
    try {
      const nextJobs = (await listNativeModelJobs()).jobs
      if (runId !== refreshRunIdRef.current) return
      const signature = jobsSnapshotSignature(nextJobs)
      if (signature !== lastJobsSignatureRef.current) {
        lastJobsSignatureRef.current = signature
        await syncInstalledLocalModelsIntoSettings(nextJobs)
        setJobs(nextJobs)
      }
    } catch (cause) {
      if (runId === refreshRunIdRef.current) {
        setQueueError(cause instanceof Error ? cause.message : t('无法刷新下载队列'))
      }
    }
  }, [t])

  const runJobAction = useCallback(
    async (
      jobId: string,
      actionType: 'pause' | 'resume' | 'cancel' | 'delete' | 'load' | 'unload',
      action: () => Promise<unknown>,
    ) => {
      setPendingActionByJobId((current) => ({ ...current, [jobId]: actionType }))
      setQueueError('')
      try {
        await action()
        await refreshJobs()
      } catch (cause) {
        if (mountedRef.current) setQueueError(cause instanceof Error ? cause.message : t('下载操作失败'))
      } finally {
        if (mountedRef.current) {
          setPendingActionByJobId((current) => {
            const next = { ...current }
            delete next[jobId]
            return next
          })
        }
      }
    },
    [refreshJobs, t]
  )

  const switchView = useCallback(
    (nextView: ModelCenterView) => {
      setView(nextView)
      setQueueError('')
      if (nextView === 'installed') {
        void refreshJobs()
        if (Capacitor.isNativePlatform() && (!rustCoreStatus || (rustCoreStatus.loaded && !rustCoreStatus.initialized))) {
          void getRustCoreStatus({ forceRefresh: Boolean(rustCoreStatus?.loaded && !rustCoreStatus.initialized) })
            .then((nextStatus) => {
              if (mountedRef.current) setRustCoreStatus(nextStatus)
            })
            .catch(() => undefined)
        }
      }
    },
    [refreshJobs, rustCoreStatus]
  )

  const hasActiveDownloads = jobs.some((job) => job.status === 'queued' || job.status === 'downloading')

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return
    void getNativeModelDeviceProfile()
      .then((nextProfile) => {
        if (mountedRef.current) setProfile(nextProfile)
      })
      .catch(() => undefined)
    void getRustCoreStatus()
      .then((nextStatus) => {
        if (mountedRef.current) setRustCoreStatus(nextStatus)
      })
      .catch(() => undefined)
    void refreshJobs()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void refreshJobs()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [refreshJobs])

  useEffect(() => {
    if (!Capacitor.isNativePlatform() || !hasActiveDownloads) return
    const timer = window.setInterval(() => void refreshJobs(), 1500)
    return () => window.clearInterval(timer)
  }, [hasActiveDownloads, refreshJobs])

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return
    // The subscription resolves asynchronously; track disposal so a listener registered after
    // unmount is removed instead of leaking.
    let disposed = false
    let handle: { remove: () => Promise<void> } | undefined
    void subscribeNativeModelLoadProgress((event: NativeModelLoadProgressEvent) => {
      setRuntimeByModelId((current) => {
        const previous = current[event.modelId]
        const loading = event.stage !== 'ready' && event.stage !== 'idle'
        const loaded = event.stage === 'ready' ? true : event.stage === 'idle' ? false : previous?.loaded === true
        return {
          ...current,
          [event.modelId]: {
            ...(previous || { loaded: false, loading: true, percent: 0 }),
            loading,
            loaded,
            stage: event.stage,
            percent: event.stage === 'benchmarking' ? 0 : Math.max(0, Math.min(100, event.percent)),
            indeterminate: loading && (event.indeterminate === true || event.stage === 'benchmarking'),
            error: undefined,
          },
        }
      })
      if (event.stage === 'ready') {
        void refreshSingleRuntimeState(event.modelId)
      }
    }).then((listener) => {
      if (disposed) void listener.remove()
      else handle = listener
    })
    return () => {
      disposed = true
      void handle?.remove()
    }
  }, [refreshSingleRuntimeState])

  const search = useCallback(
    async (selectedSource: SourceFilter = source, queryOverride?: string) => {
      searchAbortRef.current?.abort()
      const searchAbort = new AbortController()
      searchAbortRef.current = searchAbort
      const effectiveQuery = (queryOverride ?? query).trim()
      setLoading(true)
      setError('')
      setModels([])
      setDownloadBytesByModel({})
      try {
        const sources: ModelCatalogSource[] =
          selectedSource === 'all' ? ['huggingface', 'modelscope'] : [selectedSource]
        const result = await searchMobileModelCatalog(
          controller,
          sources,
          { query: effectiveQuery || 'gguf', limit: 20 },
          { signal: searchAbort.signal }
        )
        if (searchAbort.signal.aborted) return
        const found = result.models
        const sorted = found.sort((left, right) => (right.downloads || 0) - (left.downloads || 0))
        setModels(sorted)
        void hydrateDownloadSizes(sorted, searchAbort.signal)
        if (!found.length)
          setError(
            result.failures.length === sources.length
              ? sources.length === 1
                ? t('{{source}} 当前无法访问，请稍后重试。', { source: sourceLabel(t, sources[0]) })
                : t('两个模型平台当前都无法访问，请稍后重试。')
              : t('没有找到匹配模型。')
          )
      } catch (cause) {
        if (searchAbort.signal.aborted) return
        setError(cause instanceof Error ? cause.message : t('模型搜索失败'))
      } finally {
        if (searchAbortRef.current === searchAbort) setLoading(false)
      }
    },
    [hydrateDownloadSizes, query, source, t]
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      searchAbortRef.current?.abort()
      detailAbortRef.current?.abort()
    }
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount-only trigger; re-runs are user-driven
  useEffect(() => {
    void search()
  }, [])

  const openDetail = async (model: RemoteModel) => {
    detailAbortRef.current?.abort()
    const detailAbort = new AbortController()
    detailAbortRef.current = detailAbort
    const requestId = ++detailRequestIdRef.current
    setSelected(model)
    setDetail(undefined)
    setArtifactSheetOpened(false)
    setDetailTechOpened(false)
    setDetailLoading(true)
    setError('')
    try {
      const complete = await controller.getModel(model.source, model.repository, {
        revision: model.revision,
        includeArtifacts: true,
        signal: detailAbort.signal,
      })
      if (requestId !== detailRequestIdRef.current || detailAbort.signal.aborted) return
      setDetail(complete)
      setSelectedArtifactId(undefined)
    } catch (cause) {
      if (requestId !== detailRequestIdRef.current || detailAbort.signal.aborted) return
      setError(cause instanceof Error ? cause.message : t('模型详情加载失败'))
    } finally {
      if (requestId === detailRequestIdRef.current) setDetailLoading(false)
    }
  }

  const closeDetail = useCallback(() => {
    detailAbortRef.current?.abort()
    detailRequestIdRef.current += 1
    setSelected(undefined)
    setDetail(undefined)
    setSelectedArtifactId(undefined)
    setArtifactSheetOpened(false)
    setDetailTechOpened(false)
    setNetworkWarning(undefined)
    setDetailLoading(false)
    setError('')
  }, [])

  useEffect(() => {
    if (!selected && !detail) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (artifactSheetOpened) {
        event.preventDefault()
        setArtifactSheetOpened(false)
        return
      }
      if (!networkWarning) {
        event.preventDefault()
        closeDetail()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [artifactSheetOpened, closeDetail, detail, networkWarning, selected])

  const activeModel = detail || selected

  useAndroidDirtyGuard(
    activeModel ? 'local-model-detail' : undefined,
    activeModel
      ? {
          isDirty: () => true,
          reasons: ['back'],
          confirmLeave: () => {
            if (artifactSheetOpened) {
              setArtifactSheetOpened(false)
              return false
            }
            if (networkWarning) {
              setNetworkWarning(undefined)
              return false
            }
            closeDetail()
            return false
          },
        }
      : null
  )
  const activeJob = useMemo(
    () => (activeModel ? selectActiveJobForModel(jobs, activeModel.id) : undefined),
    [activeModel, jobs]
  )
  const runnableArtifacts = useMemo(
    () => listRunnableLocalModelArtifacts(detail?.artifacts || [], MAX_MODEL_BYTES, profile),
    [detail, profile]
  )
  const artifact = useMemo(
    () => runnableArtifacts.find((item) => item.id === selectedArtifactId) || runnableArtifacts[0],
    [runnableArtifacts, selectedArtifactId]
  )
  const artifactGroup = useMemo(
    () => (artifact && detail ? resolveLocalModelArtifactGroup(artifact, detail.artifacts, MAX_MODEL_BYTES, profile) : []),
    [artifact, detail, profile]
  )
  const artifactGroupBytes = artifactGroup.reduce((total, item) => total + (item.sizeBytes || 0), 0)
  const selectedLocalModel = useMemo(
    () => (detail && artifactGroup.length > 0 ? buildSelectedLocalModel(detail, artifactGroup) : undefined),
    [artifactGroup, detail]
  )
  const report = useMemo(
    () => (selectedLocalModel && profile ? controller.checkCompatibility(selectedLocalModel, profile) : undefined),
    [profile, selectedLocalModel]
  )
  const activeDownloadCount = jobs.filter((job) => job.status === 'queued' || job.status === 'downloading').length
  const installedJobs = useMemo(() => {
    const latestByModel = new Map<string, DownloadJob>()
    for (const job of jobs) {
      if (job.status !== 'completed') continue
      const existing = latestByModel.get(job.modelId)
      if (!existing || existing.updatedAt < job.updatedAt) latestByModel.set(job.modelId, job)
    }
    return [...latestByModel.values()].sort((left, right) => right.updatedAt - left.updatedAt)
  }, [jobs])
  const installedModelIdsKey = useMemo(
    () => installedJobs.map((job) => job.modelId).join('\0'),
    [installedJobs]
  )
  const installedJobsRef = useRef(installedJobs)
  installedJobsRef.current = installedJobs

  useEffect(() => {
    // Re-run whenever the installed model ID set changes (including when jobs finish loading
    // asynchronously after switching to the installed tab) or when the user switches views.
    if (!Capacitor.isNativePlatform() || view !== 'installed' || !installedModelIdsKey) return
    const installedSnapshot = installedJobsRef.current
    if (installedSnapshot.length === 0) return
    let active = true
    void Promise.all(
      installedSnapshot.map(async (job) => {
        try {
          const [health, runtime, accelerationSettings] = await Promise.all([
            yachiyoModelManagerNative.healthCheck({ modelId: job.modelId }),
            getNativeModelRuntimeState(job.modelId),
            getNativeModelAccelerationSettings(job.modelId),
          ])
          return { modelId: job.modelId, health, runtime, accelerationSettings }
        } catch (cause) {
          return {
            modelId: job.modelId,
            health: {
              status: 'unknown',
              reason: cause instanceof Error ? cause.message : t('运行时检查失败'),
            } satisfies ModelHealth,
            runtime: { loaded: false },
            accelerationSettings: { mode: 'auto', requestedBackend: 'auto' } satisfies NativeAccelerationSettings,
          }
        }
      })
    ).then((entries) => {
      if (!active) return
      setHealthByModelId(Object.fromEntries(entries.map(({ modelId, health }) => [modelId, health])))
      setAccelerationSettingsByModelId(
        Object.fromEntries(entries.map(({ modelId, accelerationSettings }) => [modelId, accelerationSettings]))
      )
      setRuntimeByModelId((current) => ({
        ...current,
        ...Object.fromEntries(
          entries.map(({ modelId, runtime }) => {
            const existing = current[modelId]
            const keepLoading = Boolean(existing?.loading)
            return [
              modelId,
              {
                loaded: runtime.loaded,
                loading: keepLoading,
                stage: keepLoading ? existing?.stage : runtime.loaded ? 'ready' : 'idle',
                percent: keepLoading ? (existing?.percent ?? 0) : runtime.loaded ? 100 : 0,
                indeterminate: keepLoading ? existing?.indeterminate : false,
                runtime: 'runtime' in runtime ? runtime.runtime : existing?.runtime,
                eager: 'eager' in runtime ? runtime.eager : existing?.eager,
                modelBytes: 'modelBytes' in runtime ? runtime.modelBytes : existing?.modelBytes,
                residentBytes: 'residentBytes' in runtime ? runtime.residentBytes : existing?.residentBytes,
                loadDurationMs: 'loadDurationMs' in runtime ? runtime.loadDurationMs : existing?.loadDurationMs,
                acceleration: 'acceleration' in runtime ? runtime.acceleration : existing?.acceleration,
                error: keepLoading ? existing?.error : undefined,
              },
            ]
          })
        ),
      }))
    })
    return () => {
      active = false
    }
  }, [installedModelIdsKey, t, view])

  const enqueueDownload = async () => {
    if (enqueuingDownloadRef.current || !selectedLocalModel || !profile || !artifact || artifactGroup.length === 0) return
    enqueuingDownloadRef.current = true
    setEnqueuingDownload(true)
    setError('')
    try {
      await controller.createDownloadJob({
        model: selectedLocalModel,
        device: profile,
        runtime: localModelRuntimeForArtifact(artifact),
        artifactIds: artifactGroup.map((item) => item.id),
        allowIncompatible: false,
      })
      await refreshJobs()
      if (mountedRef.current) void router.navigate({ to: '/settings/downloads' })
    } catch (cause) {
      if (mountedRef.current) setError(cause instanceof Error ? cause.message : t('无法创建下载任务'))
    } finally {
      enqueuingDownloadRef.current = false
      if (mountedRef.current) setEnqueuingDownload(false)
    }
  }

  const startDownload = async () => {
    if (enqueuingDownloadRef.current) return
    if (!Capacitor.isNativePlatform()) {
      await enqueueDownload()
      return
    }
    try {
      const [settings, network] = await Promise.all([
        yachiyoDownloadsNative.getSettings(),
        yachiyoDownloadsNative.networkStatus(),
      ])
      if (!mountedRef.current) return
      if (!network.wifi) {
        setNetworkWarning({ wifiOnly: settings.wifiOnly, connected: network.connected })
        return
      }
    } catch {
      // A failed status probe must not silently block a user-initiated download.
    }
    await enqueueDownload()
  }

  const setAsDefault = async () => {
    if (!activeModel) return
    await persistSettingsPatch({ defaultChatModel: { provider: ModelProviderEnum.Local, model: activeModel.id } })
    if (Capacitor.isNativePlatform()) {
      const maxContextTokens = activeJob
        ? inferContextWindowForJob(activeJob)
        : inferLocalModelContextTokens([
            activeModel.id,
            activeModel.repository,
            ...artifactGroup.map((item) => item.filename || item.path),
          ])
      void prewarmNativeModel(activeModel.id, { maxContextTokens })
    }
  }

  const removeDownloadedModel = async (modelId: string) => {
    await deleteNativeModel(modelId)
    setRuntimeByModelId((current) => {
      const next = { ...current }
      delete next[modelId]
      return next
    })
    setHealthByModelId((current) => {
      const next = { ...current }
      delete next[modelId]
      return next
    })
    setAccelerationSettingsByModelId((current) => {
      const next = { ...current }
      delete next[modelId]
      return next
    })
    setAccelerationProfileByModelId((current) => {
      const next = { ...current }
      delete next[modelId]
      return next
    })
    await refreshJobs()
  }

  const loadIntoMemory = async (modelId: string) => {
    // Keep other models' state intact until the load succeeds: the runtime only hosts one model,
    // and a failed attempt must not make a still-resident model look unloaded.
    setRuntimeByModelId((current) => ({
      ...current,
      [modelId]: {
        ...(current[modelId] || { loaded: false }),
        loading: true,
        stage: 'starting',
        percent: 0,
        indeterminate: false,
        error: undefined,
      },
    }))
    try {
      const matchingJob = installedJobsRef.current.find((item) => item.modelId === modelId)
      const maxContextTokens = matchingJob ? inferContextWindowForJob(matchingJob) : undefined
      const result = await loadNativeModel(modelId, { maxContextTokens })
      setRuntimeByModelId((current) => ({
        ...Object.fromEntries(
          Object.entries(current).map(([id, state]) => [id, id === modelId ? state : { ...state, loaded: false }]),
        ),
        [modelId]: {
          loaded: result.loaded,
          loading: false,
          stage: result.loaded ? 'ready' : 'idle',
          percent: result.loaded ? 100 : 0,
          indeterminate: false,
          runtime: result.runtime,
          eager: result.eager,
          modelBytes: result.modelBytes,
          residentBytes: result.residentBytes,
          loadDurationMs: result.loadDurationMs,
          acceleration: result.acceleration,
        },
      }))
    } catch (cause) {
      // The row renders its own error; rethrowing would duplicate it in the shared queue banner.
      setRuntimeByModelId((current) => ({
        ...current,
        [modelId]: {
          ...(current[modelId] || { loaded: false }),
          loading: false,
          stage: 'idle',
          percent: 0,
          indeterminate: false,
          error: cause instanceof Error ? cause.message : t('模型加载失败'),
        },
      }))
    }
  }

  const unloadRuntime = async () => {
    await yachiyoModelManagerNative.unload()
    if (!mountedRef.current) return
    setRuntimeByModelId((current) =>
      Object.fromEntries(
        Object.entries(current).map(([id, state]) => [
          id,
          { ...state, loaded: false, loading: false, stage: 'idle', percent: 0, indeterminate: false, error: undefined },
        ])
      )
    )
  }

  const removeModel = async () => {
    if (activeModel) await removeDownloadedModel(activeModel.id)
  }

  const setInstalledAsDefault = async (modelId: string) => {
    await persistSettingsPatch({ defaultChatModel: { provider: ModelProviderEnum.Local, model: modelId } })
    if (Capacitor.isNativePlatform()) {
      const matchingJob = installedJobsRef.current.find((item) => item.modelId === modelId)
      const maxContextTokens = matchingJob ? inferContextWindowForJob(matchingJob) : undefined
      void prewarmNativeModel(modelId, { maxContextTokens })
    }
  }

  const updateAccelerationSettings = async (modelId: string, patch: Partial<NativeAccelerationSettings>) => {
    const current = accelerationSettingsRef.current[modelId] || { mode: 'auto', requestedBackend: 'auto' }
    const nextSettings: NativeAccelerationSettings = { ...current, ...patch }
    accelerationSettingsRef.current = { ...accelerationSettingsRef.current, [modelId]: nextSettings }
    setAccelerationSettingsByModelId((values) => ({ ...values, [modelId]: nextSettings }))
    setQueueError('')
    try {
      const saved = await setNativeModelAccelerationSettings(modelId, nextSettings)
      accelerationSettingsRef.current = { ...accelerationSettingsRef.current, [modelId]: saved }
      setAccelerationSettingsByModelId((values) => ({ ...values, [modelId]: saved }))
      setAccelerationProfileByModelId((values) => {
        const next = { ...values }
        delete next[modelId]
        return next
      })
      clearLastLocalInferenceMetrics(modelId)
      // If this model is already resident on the old backend, unload it so the newly selected
      // backend takes effect immediately on the next load or chat turn.
      const wasLoaded = runtimeByModelIdRef.current[modelId]?.loaded === true
      if (wasLoaded) {
        await yachiyoModelManagerNative.unload({ modelId }).catch(() => undefined)
      }
      setRuntimeByModelId((values) => {
        const prev = values[modelId]
        if (!prev) return values
        return {
          ...values,
          [modelId]: {
            ...prev,
            loaded: false,
            eager: false,
            stage: 'idle',
            percent: 0,
            acceleration: undefined,
          },
        }
      })
    } catch (cause) {
      accelerationSettingsRef.current = { ...accelerationSettingsRef.current, [modelId]: current }
      setAccelerationSettingsByModelId((values) => ({ ...values, [modelId]: current }))
      setQueueError(cause instanceof Error ? cause.message : t('无法保存加速设置'))
    }
  }

  const optimizeInstalledModel = async (modelId: string) => {
    setQueueError('')
    setOptimizingModelId(modelId)
    setRuntimeByModelId((values) => ({
      ...values,
      [modelId]: {
        ...(values[modelId] || { loaded: false }),
        loading: true,
        stage: 'benchmarking',
        percent: 0,
        indeterminate: true,
      },
    }))
    try {
      const optimizedProfile = await optimizeNativeModel(modelId)
      clearLastLocalInferenceMetrics(modelId)
      if (!mountedRef.current) return
      setAccelerationProfileByModelId((values) => ({ ...values, [modelId]: optimizedProfile }))
      await refreshSingleRuntimeState(modelId)
    } catch (cause) {
      if (!mountedRef.current) return
      const rawMessage = cause instanceof Error ? cause.message : ''
      const message =
        rawMessage === 'local_acceleration_thermal_pause'
          ? t('设备温度较高，校准已暂停，请冷却后重试。')
          : rawMessage || t('模型优化失败')
      setQueueError(message)
      setRuntimeByModelId((values) => ({
        ...values,
        [modelId]: {
          ...(values[modelId] || { loaded: false }),
          loading: false,
          stage: 'idle',
          percent: 0,
          indeterminate: false,
          error: message,
        },
      }))
    } finally {
      if (mountedRef.current) setOptimizingModelId(undefined)
    }
  }

  if (view === 'installed') {
    return (
      <main className="settings-surface local-model-center local-model-installed">
        <header className="local-model-heading">
          <div className="local-model-heading-copy">
            {!inAndroidAppShell && <Text className="local-model-eyebrow">ON-DEVICE MODELS</Text>}
            <Title order={1} className={inAndroidAppShell ? 'sr-only' : undefined}>
              {t('已安装模型')}
            </Title>
            <Text size="sm" c="dimmed">
              {t('管理已下载到应用私有目录的模型和运行时。')}
            </Text>
          </div>
          <ActionIcon
            className="local-model-queue-trigger"
            size={44}
            radius="xl"
            variant="default"
            aria-label={t('打开下载队列')}
            onClick={() => void router.navigate({ to: '/settings/downloads' })}
          >
            <IconDownload size={20} />
            {activeDownloadCount > 0 && (
              <span className="local-model-queue-count">{activeDownloadCount > 9 ? '9+' : activeDownloadCount}</span>
            )}
          </ActionIcon>
        </header>
        <SegmentedControl
          fullWidth
          radius="xl"
          size="md"
          value={view}
          onChange={(value) => switchView(value as ModelCenterView)}
          data={[
            { label: t('模型社区'), value: 'community' },
            { label: t('已安装 ({{count}})', { count: installedJobs.length }), value: 'installed' },
          ]}
        />
        {queueError && (
          <Text c="red" size="sm" role="alert">
            {queueError}
          </Text>
        )}
        {installedJobs.length === 0 ? (
          <section className="local-model-queue-empty">
            <span className="local-model-empty-icon" aria-hidden="true">
              <IconDatabase size={26} />
            </span>
            <Text fw={700}>{t('还没有已安装模型')}</Text>
            <Text size="sm" c="dimmed">
              {t('从模型社区选择 GGUF、LiteRT-LM 或嵌入模型并完成下载。')}
            </Text>
            <Button radius="xl" size="md" color="chatbox-brand" onClick={() => setView('community')}>
              {t('浏览模型社区')}
            </Button>
          </section>
        ) : (
          <div className="local-model-installed-list">
            {installedJobs.map((job) => {
              const health = healthByModelId[job.modelId]
              const format = job.artifacts
                .map((item) => item.format)
                .filter((item, index, all) => all.indexOf(item) === index)
              const runtime = inferInstalledRuntime(job, t)
              const quantization = inferInstalledQuantization(job)
              const isDefault =
                defaultChatModel?.provider === ModelProviderEnum.Local && defaultChatModel.model === job.modelId
              const pendingAction = pendingActionByJobId[job.id]
              const pending = Boolean(pendingAction)
              const runtimeState = runtimeByModelId[job.modelId]
              const accelerationSettings = accelerationSettingsByModelId[job.modelId] || {
                mode: 'auto' as const,
                requestedBackend: 'auto' as const,
              }
              const accelerationProfile = accelerationProfileByModelId[job.modelId]
              const liveMetrics = getLastLocalInferenceMetrics(job.modelId)
              const acceleration = runtimeState?.acceleration
              const availableBackends = [
                ...new Set(
                  (accelerationProfile?.benchmarks || [])
                    .filter((item) => !item.failureReason && item.backend)
                    .map((item) => String(item.backend)),
                ),
              ]
              const activeBackendValue =
                liveMetrics?.activeBackend || acceleration?.activeBackend || accelerationProfile?.selectedBackend
              const backendKind = backendKindOf(activeBackendValue)
              const firstTokenMs =
                liveMetrics?.firstTextMs ||
                liveMetrics?.firstTokenMs ||
                acceleration?.firstTextMs ||
                acceleration?.firstTokenMs ||
                accelerationProfile?.selected.firstTokenMs
              const prefillRate =
                liveMetrics?.prefillTokensPerSecond ||
                acceleration?.prefillTokensPerSecond ||
                accelerationProfile?.selected.prefillTokensPerSecond
              const decodeRate =
                liveMetrics?.decodeTokensPerSecond ||
                acceleration?.decodeTokensPerSecond ||
                accelerationProfile?.selected.decodeTokensPerSecond
              const fallbackReason = liveMetrics?.fallbackReason || acceleration?.fallbackReason
              const reusedConversation =
                typeof liveMetrics?.reusedConversation === 'boolean'
                  ? liveMetrics.reusedConversation
                  : acceleration?.reusedConversation
              const speculativeDecoding =
                typeof liveMetrics?.speculativeDecoding === 'boolean'
                  ? liveMetrics.speculativeDecoding
                  : acceleration?.speculativeDecoding
              const ipcTransport = liveMetrics?.ipcTransport || acceleration?.ipcTransport
              const rustCoreLoaded = Boolean(rustCoreStatus?.loaded)
              const rustLocalIpcActive = Boolean(
                liveMetrics?.rustLocalIpc || (rustCoreLoaded && rustCoreStatus?.engines?.localIpc),
              )
              const showRustCoreBadge = rustCoreLoaded || rustLocalIpcActive
              const rustCoreSummary = rustCoreLoaded
                ? [
                    rustCoreStatus?.version ? `v${rustCoreStatus.version}` : '',
                    rustCoreStatus?.abiVersion ? `ABI v${rustCoreStatus.abiVersion}` : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : ''
              const isUnexpectedCpuFallback =
                backendKind === 'cpu' &&
                accelerationSettings.requestedBackend !== 'cpu' &&
                runtime !== 'mediapipe-text' &&
                Boolean(fallbackReason || runtimeState?.loaded || liveMetrics)
              const offloadedLayersValue =
                runtime === 'litert-lm'
                  ? '--'
                  : (acceleration?.offloadedLayers ??
                    acceleration?.gpuLayers ??
                    accelerationProfile?.selected.offloadedLayers ??
                    accelerationProfile?.selected.gpuLayers ??
                    0)
              const thermalValue = acceleration?.thermalStatus ?? accelerationProfile?.thermalStatus
              const fullyPreloaded = Boolean(runtimeState?.loaded && runtimeState.eager)
              const isBenchmarking = optimizingModelId === job.modelId || runtimeState?.stage === 'benchmarking'
              const isLoadingModel = Boolean(runtimeState?.loading && !isBenchmarking)
              const supportsDefaultSelection = !job.artifacts.some((item) => item.format === 'tflite')
              const loadLabel = String(
                fullyPreloaded
                  ? t('已完整预加载')
                  : isLoadingModel
                    ? t('加载中')
                    : runtimeState?.loaded
                      ? t('转为完整预加载')
                      : t('加载到内存')
              )
              const loadDisabled =
                pending || fullyPreloaded || isBenchmarking || isLoadingModel || health?.status === 'unsupported'
              const perfExpanded = Boolean(expandedPerfByModelId[job.modelId])
              const diagExpanded = Boolean(expandedDiagByModelId[job.modelId])
              const hasDiagInfo = Boolean(
                reusedConversation !== undefined ||
                  speculativeDecoding === true ||
                  ipcTransport ||
                  showRustCoreBadge ||
                  availableBackends.length > 0 ||
                  acceleration?.modelVariant ||
                  accelerationProfile?.modelVariant ||
                  acceleration?.gpuDevice
              )

              return (
                <section key={job.modelId} className="local-model-installed-row">
                  <div className="local-model-installed-heading">
                    <div>
                      <Text fw={700} className="local-model-installed-name">
                        {job.repository.split('/').at(-1) || job.repository}
                      </Text>
                      <Text size="xs" c="dimmed" className="local-model-installed-repository">
                        {formatBytes(t, job.bytesTotal)} · {runtimeState?.loaded ? t('已加载') : t('未加载')}
                      </Text>
                    </div>
                    <Group gap={6} wrap="wrap">
                      {isDefault && (
                        <Badge color="chatbox-brand" variant="light" radius="xl">
                          {t('默认')}
                        </Badge>
                      )}
                      <Badge
                        radius="xl"
                        color={
                          health?.status === 'supported'
                            ? 'green'
                            : health?.status === 'warning'
                              ? 'yellow'
                              : health?.status === 'unsupported'
                                ? 'red'
                                : 'gray'
                        }
                        variant="light"
                      >
                        {health?.status === 'supported'
                          ? t('可运行')
                          : health?.status === 'warning'
                            ? t('可运行，有警告')
                            : health?.status === 'unsupported'
                              ? t('不可运行')
                              : Capacitor.isNativePlatform()
                                ? t('正在检查')
                                : t('未验证')}
                      </Badge>
                    </Group>
                  </div>
                  {health?.reason && (
                    <Text size="xs" c={health.status === 'unsupported' ? 'red' : 'dimmed'} style={{ overflowWrap: 'anywhere' }}>
                      {health.reason}
                    </Text>
                  )}
                  {(runtimeState?.loading || runtimeState?.error) && (
                    <div className="local-model-runtime-progress">
                      <Group justify="space-between" gap="sm" wrap="nowrap">
                        <Text size="xs" fw={650} c={runtimeState.error ? 'red' : undefined} style={{ overflowWrap: 'anywhere' }}>
                          {runtimeState.error || runtimeStageLabel(t, runtimeState.stage)}
                        </Text>
                        {!runtimeState.error && !runtimeState.indeterminate && (
                          <Text size="xs" c="dimmed">
                            {runtimeState.percent}%
                          </Text>
                        )}
                      </Group>
                      {!runtimeState.error && (
                        <Progress
                          value={runtimeState.indeterminate ? 100 : runtimeState.percent}
                          animated={runtimeState.indeterminate || runtimeState.percent < 100}
                          striped={runtimeState.indeterminate}
                          radius="xl"
                          color="chatbox-brand"
                        />
                      )}
                    </div>
                  )}
                  {!job.artifacts.every((item) => item.format === 'tflite') &&
                    (fallbackReason || isUnexpectedCpuFallback) && (
                      <div className="local-model-fallback-notice">
                        <Text size="xs" className="local-model-fallback-text">
                          {fallbackReason
                            ? `${t('回退原因')}: ${formatFallbackReason(t, fallbackReason)}`
                            : t('当前回退在 CPU 运行，推理速度会明显下降。')}
                        </Text>
                        {isUnexpectedCpuFallback && (
                          <div className="local-model-fallback-actions">
                            {accelerationSettings.requestedBackend !== 'gpu' && (
                              <Button
                                radius="xl"
                                variant="light"
                                color="chatbox-brand"
                                disabled={optimizingModelId === job.modelId || runtimeState?.loading}
                                onClick={() =>
                                  void updateAccelerationSettings(job.modelId, { requestedBackend: 'gpu' })
                                }
                              >
                                {t('切换 GPU 尝试')}
                              </Button>
                            )}
                            {accelerationSettings.requestedBackend !== 'auto' && (
                              <Button
                                radius="xl"
                                variant="default"
                                disabled={optimizingModelId === job.modelId || runtimeState?.loading}
                                onClick={() =>
                                  void updateAccelerationSettings(job.modelId, { requestedBackend: 'auto' })
                                }
                              >
                                {t('恢复自动择优')}
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  <div className="local-model-installed-actions-row">
                    {supportsDefaultSelection && (
                      <Button
                        radius="xl"
                        color="chatbox-brand"
                        variant={isDefault ? 'light' : 'filled'}
                        disabled={isDefault || health?.status === 'unsupported'}
                        onClick={() => void setInstalledAsDefault(job.modelId)}
                      >
                        {isDefault ? t('当前默认') : t('设为默认')}
                      </Button>
                    )}
                    <Button
                      radius="xl"
                      color={fullyPreloaded ? 'green' : 'chatbox-brand'}
                      variant={fullyPreloaded ? 'light' : supportsDefaultSelection && !isDefault ? 'default' : 'filled'}
                      leftSection={!fullyPreloaded ? <IconPlayerPlay size={16} /> : <IconCheck size={16} />}
                      disabled={loadDisabled}
                      onClick={() => void runJobAction(job.id, 'load', () => loadIntoMemory(job.modelId))}
                    >
                      {loadLabel}
                    </Button>
                    {runtimeState?.loaded && (
                      <Button
                        radius="xl"
                        variant="default"
                        loading={pendingAction === 'unload'}
                        disabled={pending || isBenchmarking}
                        onClick={() => void runJobAction(job.id, 'unload', unloadRuntime)}
                      >
                        {t('卸载内存')}
                      </Button>
                    )}
                    <ActionIcon
                      className="local-model-delete-trigger"
                      size={44}
                      radius="xl"
                      variant="subtle"
                      color="red"
                      aria-label={t('删除 {{repository}}', { repository: job.repository })}
                      loading={pendingAction === 'delete'}
                      disabled={pending || isBenchmarking}
                      onClick={() => {
                        void (async () => {
                          const approved = await confirm(
                            String(t('确定删除本地模型“{{name}}”吗？删除后需重新下载。', { name: job.repository })),
                          )
                          if (!approved || !mountedRef.current) return
                          await runJobAction(job.id, 'delete', () => removeDownloadedModel(job.modelId))
                        })()
                      }}
                    >
                      <IconTrash size={18} />
                    </ActionIcon>
                  </div>
                  {!job.artifacts.every((item) => item.format === 'tflite') && (
                    <div
                      className="local-model-acceleration-disclosure"
                      data-expanded={perfExpanded ? 'true' : 'false'}
                    >
                      <button
                        type="button"
                        className="local-model-acceleration-toggle"
                        aria-expanded={perfExpanded}
                        onClick={() =>
                          setExpandedPerfByModelId((current) => ({
                            ...current,
                            [job.modelId]: !current[job.modelId],
                          }))
                        }
                      >
                        <span className="local-model-acceleration-toggle-label">{t('性能详情与高级覆盖')}</span>
                        <span className="local-model-acceleration-toggle-meta">
                          {activeBackendValue && (
                            <strong className="local-model-backend-value" data-backend={backendKind}>
                              {backendLabel(t, activeBackendValue)}
                            </strong>
                          )}
                          {decodeRate ? <span>{formatRate(decodeRate)}</span> : null}
                          <IconChevronDown
                            size={16}
                            aria-hidden="true"
                            className="local-model-acceleration-chevron"
                          />
                        </span>
                      </button>
                      {perfExpanded && (
                        <div className="local-model-acceleration">
                          <div className="local-model-installed-meta">
                            <span>{format.join(' + ') || t('未知格式')}</span>
                            <span>{runtime}</span>
                            {quantization && <span>{quantization}</span>}
                          </div>
                          {runtimeState?.loaded && (
                            <Text size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>
                              {runtimeState.eager ? t('完整预加载') : t('按需映射')} ·{' '}
                              {t('模型 {{size}}', { size: formatBytes(t, runtimeState.modelBytes) })} ·{' '}
                              {t('推理进程内存 {{size}}', { size: formatBytes(t, runtimeState.residentBytes) })} ·{' '}
                              {t('耗时 {{seconds}} 秒', {
                                seconds: ((runtimeState.loadDurationMs || 0) / 1000).toFixed(1),
                              })}
                            </Text>
                          )}
                          <div className="local-model-acceleration-controls">
                            <SegmentedControl
                              fullWidth
                              radius="xl"
                              size="sm"
                              value={accelerationSettings.mode}
                              disabled={optimizingModelId === job.modelId}
                              onChange={(mode) =>
                                void updateAccelerationSettings(job.modelId, {
                                  mode: mode as NativeAccelerationSettings['mode'],
                                })
                              }
                              data={[
                                { label: t('自动'), value: 'auto' },
                                { label: t('深度校准'), value: 'extreme' },
                              ]}
                            />
                            <AdaptiveSelect
                              size="sm"
                              radius="md"
                              aria-label={t('后端覆盖')}
                              allowDeselect={false}
                              value={accelerationSettings.requestedBackend}
                              disabled={optimizingModelId === job.modelId}
                              onChange={(requestedBackend) =>
                                void updateAccelerationSettings(job.modelId, {
                                  requestedBackend: (requestedBackend || 'auto') as NativeAccelerationBackend,
                                })
                              }
                              data={[
                                { label: t('自动择优'), value: 'auto' },
                                { label: 'CPU', value: 'cpu' },
                                { label: 'GPU', value: 'gpu' },
                                { label: 'NPU', value: 'npu' },
                              ]}
                            />
                            <Button
                              radius="xl"
                              variant="default"
                              leftSection={<IconRefresh size={16} />}
                              loading={optimizingModelId === job.modelId}
                              disabled={Boolean(optimizingModelId) || runtimeState?.loading}
                              onClick={() => void optimizeInstalledModel(job.modelId)}
                            >
                              {t('重新优化')}
                            </Button>
                          </div>
                          <dl className="local-model-acceleration-metrics">
                            <div>
                              <dt>
                                {acceleration?.activeBackend || liveMetrics?.activeBackend
                                  ? t('实际后端')
                                  : t('校准后端')}
                              </dt>
                              <dd>
                                <strong className="local-model-backend-value" data-backend={backendKind}>
                                  {backendLabel(t, activeBackendValue)}
                                </strong>
                              </dd>
                            </div>
                            <div>
                              <dt>TTFT</dt>
                              <dd>
                                <strong>{firstTokenMs ? `${firstTokenMs.toFixed(0)} ms` : '--'}</strong>
                              </dd>
                            </div>
                            <div>
                              <dt>Prefill</dt>
                              <dd>
                                <strong>{formatRate(prefillRate)}</strong>
                              </dd>
                            </div>
                            <div>
                              <dt>Decode</dt>
                              <dd>
                                <strong>{formatRate(decodeRate)}</strong>
                              </dd>
                            </div>
                            <div>
                              <dt>{t('卸载层数')}</dt>
                              <dd>
                                <strong>{offloadedLayersValue}</strong>
                              </dd>
                            </div>
                            <div>
                              <dt>{t('CPU 线程')}</dt>
                              <dd>
                                <strong>
                                  {acceleration?.cpuThreads || accelerationProfile?.selected.cpuThreads || '--'}
                                </strong>
                              </dd>
                            </div>
                            <div>
                              <dt>{t('运行内存')}</dt>
                              <dd>
                                <strong>
                                  {formatBytes(
                                    t,
                                    acceleration?.residentBytes || accelerationProfile?.selected.residentBytes,
                                  )}
                                </strong>
                              </dd>
                            </div>
                            <div>
                              <dt>{t('温控')}</dt>
                              <dd>
                                <strong data-thermal={thermalKindOf(thermalValue)}>
                                  {thermalLabel(t, thermalValue)}
                                </strong>
                              </dd>
                            </div>
                          </dl>
                          {hasDiagInfo && (
                            <div
                              className="local-model-diag-disclosure"
                              data-expanded={diagExpanded ? 'true' : 'false'}
                            >
                              <button
                                type="button"
                                className="local-model-diag-toggle"
                                aria-expanded={diagExpanded}
                                onClick={() =>
                                  setExpandedDiagByModelId((current) => ({
                                    ...current,
                                    [job.modelId]: !current[job.modelId],
                                  }))
                                }
                              >
                                <span>{diagExpanded ? t('收起底层诊断信息') : t('查看底层诊断信息')}</span>
                                <IconChevronDown
                                  size={15}
                                  aria-hidden="true"
                                  className="local-model-diag-chevron"
                                />
                              </button>
                              {diagExpanded && (
                                <div className="local-model-diag-body">
                                  {(reusedConversation !== undefined ||
                                    speculativeDecoding === true ||
                                    ipcTransport ||
                                    showRustCoreBadge) && (
                                    <div className="local-model-runtime-badges">
                                      {reusedConversation !== undefined && (
                                        <Badge
                                          size="xs"
                                          radius="xl"
                                          variant="light"
                                          color={reusedConversation ? 'chatbox-success' : 'chatbox-gray'}
                                        >
                                          {reusedConversation ? t('KV 缓存已命中') : t('KV 缓存冷启动')}
                                        </Badge>
                                      )}
                                      {speculativeDecoding === true && (
                                        <Badge size="xs" radius="xl" variant="light" color="chatbox-brand">
                                          {t('MTP 投机解码')}
                                        </Badge>
                                      )}
                                      {ipcTransport && (
                                        <Badge
                                          size="xs"
                                          radius="xl"
                                          variant="light"
                                          color={ipcTransport === 'binder' ? 'chatbox-brand' : 'chatbox-gray'}
                                        >
                                          {ipcTransport === 'binder' ? t('Binder 直推流') : t('文件流兼容模式')}
                                        </Badge>
                                      )}
                                      {showRustCoreBadge && (
                                        <Badge
                                          size="xs"
                                          radius="xl"
                                          variant="light"
                                          color="chatbox-brand"
                                          data-rust-core={rustLocalIpcActive ? 'local-ipc' : 'loaded'}
                                        >
                                          {t('Rust 本地内核')}
                                          {rustCoreSummary ? ` ${rustCoreSummary}` : ''}
                                        </Badge>
                                      )}
                                    </div>
                                  )}
                                  {availableBackends.length > 0 && (
                                    <div className="local-model-available-backends">
                                      <small>{t('可用后端')}</small>
                                      <span>
                                        {availableBackends.map((backend) => (
                                          <strong key={backend} data-backend={backendKindOf(backend)}>
                                            {backendLabel(t, backend)}
                                          </strong>
                                        ))}
                                      </span>
                                    </div>
                                  )}
                                  {(acceleration?.modelVariant || accelerationProfile?.modelVariant) && (
                                    <Text size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>
                                      {t('模型变体')}: {acceleration?.modelVariant || accelerationProfile?.modelVariant}
                                    </Text>
                                  )}
                                  {acceleration?.gpuDevice && (
                                    <Text size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>
                                      GPU: {acceleration.gpuDevice}
                                      {acceleration.gpuMemoryBytes
                                        ? ` · ${t('可用显存')} ${formatBytes(t, acceleration.gpuMemoryBytes)}`
                                        : ''}
                                    </Text>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )
            })}
          </div>
        )}
        {confirmation}
      </main>
    )
  }

  if (activeModel) {
    const compatibility = reportLabel(t, report)
    const progress = activeJob?.bytesTotal ? (activeJob.bytesDownloaded / activeJob.bytesTotal) * 100 : 0
    const isActiveModelDefault =
      defaultChatModel?.provider === ModelProviderEnum.Local && defaultChatModel.model === activeModel.id
    const isActiveModelEmbedding = artifact
      ? artifact.format === 'tflite'
      : Boolean(activeJob?.artifacts.length && activeJob.artifacts.every((item) => item.format === 'tflite'))
    const activeJobPendingAction = activeJob ? pendingActionByJobId[activeJob.id] : undefined
    const activeJobPending = Boolean(activeJobPendingAction)
    const selectedQuant = artifact ? inferArtifactQuantization(artifact.filename) : undefined
    return (
      <>
        <main className="settings-surface local-model-center local-model-detail">
          <div className="local-model-detail-header">
            {!inAndroidAppShell && (
              <ActionIcon
                variant="subtle"
                color="gray"
                size={44}
                radius="xl"
                aria-label={t('返回模型列表')}
                onClick={closeDetail}
              >
                <IconArrowLeft size={21} />
              </ActionIcon>
            )}
            <div className="local-model-detail-title">
              <Title order={2}>{activeModel.displayName || activeModel.name}</Title>
              <Text c="dimmed" size="sm">
                {activeModel.repository}
              </Text>
            </div>
          </div>
          {detailLoading ? (
            <div className="local-model-loading-state" role="status" aria-live="polite">
              <Loader color="chatbox-brand" size="md" />
              <Text size="sm" c="dimmed">
                {t('正在加载模型详情')}
              </Text>
            </div>
          ) : !detail && error ? (
            <section className="local-model-detail-error" role="alert">
              <Text c="red" size="sm">
                {error}
              </Text>
              {selected && (
                <Button
                  radius="xl"
                  variant="default"
                  leftSection={<IconRefresh size={16} />}
                  onClick={() => void openDetail(selected)}
                >
                  {t('重试')}
                </Button>
              )}
            </section>
          ) : (
            <Stack gap="md">
              <section className="local-model-summary-grid">
                <div>
                  <small>{t('参数量')}</small>
                  <strong>{formatParameters(t, activeModel.parameterCount)}</strong>
                </div>
                <div>
                  <small>{t('模型文件')}</small>
                  <strong>
                    {formatBytes(t, artifactGroupBytes || artifact?.sizeBytes || activeModel.storageSizeBytes)}
                  </strong>
                </div>
                <div>
                  <small>{t('上下文')}</small>
                  <strong>
                    {activeModel.contextLength ? `${activeModel.contextLength.toLocaleString()} tokens` : t('未知')}
                  </strong>
                </div>
                <div>
                  <small>{t('格式')}</small>
                  <strong>{activeModel.formats.join(', ') || t('未知')}</strong>
                </div>
              </section>
              <section className="local-model-compatibility" data-status={report?.status || 'unknown'}>
                <Group justify="space-between" align="flex-start" wrap="wrap" gap="xs">
                  <div style={{ minWidth: 0, flex: '1 1 160px' }}>
                    <Text fw={700}>{t('设备运行评估')}</Text>
                    <Text size="sm" c="dimmed" style={{ overflowWrap: 'anywhere' }}>
                      {profile?.soc || profile?.cpu || t('正在读取设备信息')}
                    </Text>
                  </div>
                  <Badge color={compatibility.color} variant="light" radius="xl">
                    {compatibility.label}
                  </Badge>
                </Group>
                <div className="local-model-device-metrics">
                  <span>
                    <IconCpu size={16} aria-hidden="true" />
                    <span>
                      {t('RAM {{available}} 可用 / {{total}} 总计', {
                        available: formatBytes(t, profile?.availableRamBytes),
                        total: formatBytes(t, profile?.ramBytes),
                      })}
                    </span>
                  </span>
                  <span>
                    <IconDatabase size={16} aria-hidden="true" />
                    <span>
                      {t('可用存储 {{storage}}', { storage: formatBytes(t, profile?.availableStorageBytes) })}
                    </span>
                  </span>
                </div>
                {report?.issues.map((issue, index) => (
                  <Text
                    key={`${issue.code}-${index}`}
                    size="sm"
                    className={issue.severity === 'error' ? 'local-model-issue-error' : 'local-model-issue-warning'}
                  >
                    {issue.message}
                  </Text>
                ))}
              </section>
              {activeJob && ['queued', 'downloading', 'paused', 'failed'].includes(activeJob.status) && (
                <section className="local-model-download-state">
                  <Group justify="space-between" wrap="nowrap">
                    <Text fw={650}>
                      {activeJob.status === 'paused'
                        ? t('已暂停')
                        : activeJob.status === 'failed'
                          ? t('下载失败')
                          : t('正在下载')}
                    </Text>
                    <Text size="sm" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {progress.toFixed(1)}%
                    </Text>
                  </Group>
                  <Progress
                    value={progress}
                    color={activeJob.status === 'failed' ? 'red' : activeJob.status === 'paused' ? 'yellow' : 'chatbox-brand'}
                    radius="xl"
                    animated={activeJob.status === 'downloading'}
                  />
                  <Text size="xs" c="dimmed" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {formatBytes(t, activeJob.bytesDownloaded)} / {formatBytes(t, activeJob.bytesTotal)}
                  </Text>
                  {activeJob.status === 'failed' && activeJob.error?.message && (
                    <Text size="xs" c="red" style={{ overflowWrap: 'anywhere' }}>
                      {activeJob.error.message}
                    </Text>
                  )}
                  <div className="local-model-detail-actions-row">
                    {activeJob.status === 'downloading' || activeJob.status === 'queued' ? (
                      <Button
                        radius="xl"
                        variant="default"
                        leftSection={<IconPlayerPause size={17} />}
                        loading={activeJobPendingAction === 'pause'}
                        disabled={activeJobPending}
                        onClick={() =>
                          void runJobAction(activeJob.id, 'pause', () =>
                            yachiyoModelManagerNative.pause({ jobId: activeJob.id }),
                          )
                        }
                      >
                        {t('暂停')}
                      </Button>
                    ) : (
                      <Button
                        radius="xl"
                        variant="default"
                        leftSection={<IconPlayerPlay size={17} />}
                        loading={activeJobPendingAction === 'resume'}
                        disabled={activeJobPending}
                        onClick={() =>
                          void runJobAction(activeJob.id, 'resume', () =>
                            yachiyoModelManagerNative.resume({ jobId: activeJob.id }),
                          )
                        }
                      >
                        {t('继续')}
                      </Button>
                    )}
                    <Button
                      radius="xl"
                      variant="subtle"
                      color="red"
                      leftSection={<IconX size={17} />}
                      loading={activeJobPendingAction === 'cancel'}
                      disabled={activeJobPending}
                      onClick={() => {
                        void (async () => {
                          const approved = await confirm(
                            String(
                              t('确定要取消“{{title}}”的下载吗？', {
                                title: activeModel.name || activeModel.repository,
                              }),
                            ),
                          )
                          if (!approved || !mountedRef.current) return
                          await runJobAction(activeJob.id, 'cancel', () =>
                            yachiyoModelManagerNative.cancel({ jobId: activeJob.id }),
                          )
                        })()
                      }}
                    >
                      {t('取消下载')}
                    </Button>
                  </div>
                </section>
              )}
              {activeJob?.status === 'completed' ? (
                <div className="local-model-detail-actions-row">
                  {!isActiveModelEmbedding && (
                    <Button
                      className="local-model-detail-primary-cta"
                      radius="xl"
                      size="md"
                      color="chatbox-brand"
                      variant={isActiveModelDefault ? 'light' : 'filled'}
                      leftSection={<IconCheck size={18} />}
                      disabled={isActiveModelDefault}
                      onClick={() => void setAsDefault()}
                    >
                      {isActiveModelDefault ? t('当前默认') : t('设为聊天模型')}
                    </Button>
                  )}
                  <ActionIcon
                    size={44}
                    radius="xl"
                    variant="subtle"
                    color="red"
                    aria-label={t('删除')}
                    loading={activeJobPendingAction === 'delete'}
                    disabled={activeJobPending}
                    onClick={() => {
                      void (async () => {
                        const approved = await confirm(
                          String(
                            t('确定删除本地模型“{{name}}”吗？删除后需重新下载。', {
                              name: activeModel.name || activeModel.repository,
                            }),
                          ),
                        )
                        if (!approved || !mountedRef.current) return
                        await runJobAction(activeJob.id, 'delete', removeModel)
                      })()
                    }}
                  >
                    <IconTrash size={18} />
                  </ActionIcon>
                </div>
              ) : !activeJob ? (
                <Stack gap="xs">
                  {activeModel.gated && (
                    <Text className="local-model-issue-warning" size="xs" role="status">
                      {t(
                        '该模型仓库受访问权限保护（Gated），匿名下载可能返回 HTTP 401/403；建议优先选用公开镜像或社区开放量化版本。',
                      )}
                    </Text>
                  )}
                  <Button
                    radius="xl"
                    color="chatbox-brand"
                    size="md"
                    fullWidth
                    leftSection={<IconDownload size={19} />}
                    loading={enqueuingDownload}
                    disabled={
                      enqueuingDownload ||
                      !artifact ||
                      artifactGroup.length === 0 ||
                      report?.status === 'unsupported'
                    }
                    onClick={() => void startDownload()}
                  >
                    {artifact
                      ? t('下载到应用目录 · {{size}}', {
                          size: formatBytes(t, artifactGroupBytes || artifact.sizeBytes),
                        })
                      : t('没有可验证的 GGUF / LiteRT-LM / TFLite 文件')}
                  </Button>
                </Stack>
              ) : null}
              {runnableArtifacts.length > 0 && artifact && (
                <section className="local-model-version-section">
                  <button
                    type="button"
                    className="local-model-version-trigger"
                    aria-label={t('选择模型文件与量化')}
                    onClick={() => setArtifactSheetOpened(true)}
                  >
                    <span className="local-model-version-trigger-copy">
                      <span className="local-model-version-trigger-top">
                        <strong>{selectedQuant || artifact.format.toUpperCase()}</strong>
                        <span className="local-model-version-size">
                          {formatBytes(t, artifactGroupBytes || artifact.sizeBytes)}
                        </span>
                        {runnableArtifacts[0]?.id === artifact.id && (
                          <Badge size="xs" radius="xl" variant="light" color="chatbox-brand">
                            {t('推荐')}
                          </Badge>
                        )}
                      </span>
                      <small>{artifact.filename}</small>
                    </span>
                    <span className="local-model-version-trigger-action">
                      <span>{t('切换模型版本')}</span>
                      <IconChevronRight size={16} aria-hidden="true" />
                    </span>
                  </button>
                  <Text size="xs" c="dimmed">
                    {artifact.format === 'litertlm'
                      ? t('LiteRT-LM 会优先使用 GPU / NPU 加速，不可用时自动回退到 CPU。')
                      : t('GGUF 会使用 llama.cpp 在本机运行；分片模型会下载完整分片组。')}
                  </Text>
                </section>
              )}
              <div
                className="local-model-tech-disclosure"
                data-expanded={detailTechOpened ? 'true' : 'false'}
              >
                <button
                  type="button"
                  className="local-model-acceleration-toggle"
                  aria-expanded={detailTechOpened}
                  onClick={() => setDetailTechOpened((value) => !value)}
                >
                  <span className="local-model-acceleration-toggle-label">{t('模型技术信息')}</span>
                  <span className="local-model-acceleration-toggle-meta">
                    <span>{sourceLabel(t, activeModel.source)}</span>
                    <IconChevronDown size={16} aria-hidden="true" className="local-model-acceleration-chevron" />
                  </span>
                </button>
                {detailTechOpened && (
                  <section className="local-model-metadata">
                    <div>
                      <span>{t('来源')}</span>
                      <strong>{sourceLabel(t, activeModel.source)}</strong>
                    </div>
                    <div>
                      <span>{t('架构')}</span>
                      <strong>{activeModel.architecture.join(', ') || t('未声明')}</strong>
                    </div>
                    <div>
                      <span>{t('量化')}</span>
                      <strong>{activeModel.quantization || t('模型包内定义')}</strong>
                    </div>
                    <div>
                      <span>{t('许可证')}</span>
                      <strong>{activeModel.license || t('请查看模型卡')}</strong>
                    </div>
                    <div>
                      <span>{t('固定版本')}</span>
                      <strong>{activeModel.revision.slice(0, 12)}</strong>
                    </div>
                    {rustCoreStatus?.loaded && (
                      <div>
                        <span>{t('Rust 本地内核')}</span>
                        <strong>{rustCoreStatus.version ? `v${rustCoreStatus.version}` : t('Rust 本地内核已启用')}</strong>
                      </div>
                    )}
                  </section>
                )}
              </div>
              {(error || queueError) && (
                <Text c="red" size="sm" role="alert">
                  {error || queueError}
                </Text>
              )}
            </Stack>
          )}
        </main>
        <AdaptiveModal
          opened={artifactSheetOpened}
          onClose={() => setArtifactSheetOpened(false)}
          title={t('选择模型文件与量化')}
          centered
        >
          <div className="local-model-version-list">
            {runnableArtifacts.map((item, index) => {
              const quant = inferArtifactQuantization(item.filename)
              const active = artifact?.id === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  className="local-model-version-option"
                  data-selected={active ? 'true' : undefined}
                  onClick={() => {
                    setSelectedArtifactId(item.id)
                    setArtifactSheetOpened(false)
                  }}
                >
                  <span className="local-model-version-option-copy">
                    <span className="local-model-version-option-top">
                      <strong>{quant || item.format.toUpperCase()}</strong>
                      <span className="local-model-version-size">{formatBytes(t, item.sizeBytes)}</span>
                      {index === 0 && (
                        <Badge size="xs" radius="xl" variant="light" color="chatbox-brand">
                          {t('推荐')}
                        </Badge>
                      )}
                    </span>
                    <small>{item.filename}</small>
                  </span>
                  {active && <IconCheck size={18} aria-hidden="true" className="local-model-version-check" />}
                </button>
              )
            })}
          </div>
        </AdaptiveModal>
        <AdaptiveModal
          opened={Boolean(networkWarning)}
          onClose={() => setNetworkWarning(undefined)}
          title={t('当前未连接 Wi-Fi')}
          centered
          size="sm"
        >
          <Stack gap="md">
            <Text size="sm">
              {networkWarning?.wifiOnly
                ? t('已启用“仅在 Wi-Fi 下下载”。任务可以加入队列，并会在连接 Wi-Fi 后自动开始。')
                : networkWarning?.connected
                  ? t('当前网络不是 Wi-Fi，下载模型可能消耗大量移动数据。')
                  : t('当前没有可用网络，任务会先加入队列并等待网络恢复。')}
            </Text>
            <Text size="sm" c="dimmed">
              {t('本次下载大小：{{size}}', { size: formatBytes(t, artifactGroupBytes || artifact?.sizeBytes) })}
            </Text>
            <AdaptiveModal.Actions>
              <AdaptiveModal.CloseButton onClick={() => setNetworkWarning(undefined)} />
              <Button
                radius="xl"
                disabled={enqueuingDownload}
                onClick={() => {
                  setNetworkWarning(undefined)
                  void enqueueDownload()
                }}
              >
                {networkWarning?.wifiOnly ? t('加入等待队列') : t('继续下载')}
              </Button>
            </AdaptiveModal.Actions>
          </Stack>
        </AdaptiveModal>
        {confirmation}
      </>
    )
  }

  return (
    <main className="settings-surface local-model-center">
      <header className="local-model-heading">
        <div className="local-model-heading-copy">
          {!inAndroidAppShell && <Text className="local-model-eyebrow">ON-DEVICE MODELS</Text>}
          <Title order={1} className={inAndroidAppShell ? 'sr-only' : undefined}>
            {t('发现本地模型')}
          </Title>
          <Text size="sm" c="dimmed">
            {t('搜索可在 Android 设备上离线运行的模型。')}
          </Text>
        </div>
        <ActionIcon
          className="local-model-queue-trigger"
          size={44}
          radius="xl"
          variant="default"
          aria-label={t('打开下载队列')}
          onClick={() => void router.navigate({ to: '/settings/downloads' })}
        >
          <IconDownload size={20} />
          {activeDownloadCount > 0 && (
            <span className="local-model-queue-count">{activeDownloadCount > 9 ? '9+' : activeDownloadCount}</span>
          )}
        </ActionIcon>
      </header>
      <SegmentedControl
        fullWidth
        radius="xl"
        size="md"
        value={view}
        onChange={(value) => switchView(value as ModelCenterView)}
        data={[
          { label: t('模型社区'), value: 'community' },
          { label: t('已安装 ({{count}})', { count: installedJobs.length }), value: 'installed' },
        ]}
      />
      <div className="local-model-searchbar">
        <TextInput
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void search()
          }}
          leftSection={<IconSearch size={19} />}
          placeholder={t('搜索模型，例如 Gemma 4、Qwen 3.5')}
          radius="xl"
          size="md"
        />
        <Button radius="xl" color="chatbox-brand" onClick={() => void search()} disabled={loading}>
          {t('搜索')}
        </Button>
      </div>
      <div
        className="local-model-filter-strip"
        role="group"
        aria-label={t('模型来源与快捷筛选')}
        data-yachiyo-tab-swipe="block"
      >
        {(
          [
            { value: 'all' as const, label: t('全部') },
            { value: 'huggingface' as const, label: 'Hugging Face' },
            { value: 'modelscope' as const, label: t('魔搭') },
          ] as const
        ).map((item) => (
          <button
            key={item.value}
            type="button"
            className="local-model-filter-chip"
            data-active={source === item.value ? 'true' : undefined}
            aria-pressed={source === item.value}
            onClick={() => {
              setSource(item.value)
              void search(item.value)
            }}
          >
            {item.label}
          </button>
        ))}
        <span className="local-model-filter-divider" aria-hidden="true" />
        {QUICK_SEARCH_PRESETS.map((preset) => {
          const active = query.trim().toLowerCase() === preset.query.toLowerCase()
          return (
            <button
              key={preset.query}
              type="button"
              className="local-model-filter-chip"
              data-active={active ? 'true' : undefined}
              aria-pressed={active}
              onClick={() => {
                setQuery(preset.query)
                void search(source, preset.query)
              }}
            >
              {preset.translate ? t(preset.labelKey) : preset.labelKey}
            </button>
          )
        })}
      </div>
      {error && models.length > 0 && (
        <Text c="red" size="sm" role="alert">
          {error}
        </Text>
      )}
      <div className="local-model-results" aria-busy={loading}>
        {models.map((model) => {
          const installed = jobs.some((job) => job.modelId === model.id && job.status === 'completed')
          const downloadableBytes = downloadBytesByModel[modelSizeKey(model)]
          return (
            <button
              key={`${model.source}:${model.id}`}
              type="button"
              className="local-model-row"
              onClick={() => void openDetail(model)}
            >
              <span className="local-model-source-mark" data-source={model.source}>
                {model.source === 'huggingface' ? 'HF' : t('魔搭')}
              </span>
              <span className="local-model-row-copy">
                <strong>{model.displayName || model.name}</strong>
                <small>{model.repository}</small>
                <span className="local-model-row-tags">
                  {Boolean(model.parameterCount) && (
                    <Badge size="xs" radius="xl" variant="light" color="gray">
                      {formatParameters(t, model.parameterCount)}
                    </Badge>
                  )}
                  {model.formats.slice(0, 2).map((format) => (
                    <Badge
                      key={format}
                      size="xs"
                      radius="xl"
                      variant="light"
                      color={format === 'litertlm' ? 'chatbox-brand' : 'gray'}
                    >
                      {format}
                    </Badge>
                  ))}
                  {installed && (
                    <Badge size="xs" radius="xl" variant="light" color="green">
                      {t('已下载')}
                    </Badge>
                  )}
                </span>
              </span>
              <span className="local-model-row-meta">
                <strong>
                  {downloadableBytes === undefined ? (
                    <span className="local-model-size-pending">--</span>
                  ) : downloadableBytes === null ? (
                    t('暂时无法获取')
                  ) : (
                    formatBytes(t, downloadableBytes)
                  )}
                </strong>
                <small>
                  {model.downloads
                    ? t('{{count}} 次下载', { count: model.downloads.toLocaleString() })
                    : sourceLabel(t, model.source)}
                </small>
              </span>
            </button>
          )
        })}
        {loading && (
          <div className="local-model-loading-state" role="status" aria-live="polite">
            <Loader color="chatbox-brand" size="md" />
            <Text size="sm" c="dimmed">
              {t('正在搜索模型')}
            </Text>
          </div>
        )}
        {!loading && models.length === 0 && (
          <div className="local-model-loading-state" role={error && error !== t('没有找到匹配模型。') ? 'alert' : 'status'}>
            <IconSearch size={28} />
            <Text size="sm" c={error && error !== t('没有找到匹配模型。') ? 'red' : 'dimmed'}>
              {error || t('没有找到匹配模型。')}
            </Text>
            {error && error !== t('没有找到匹配模型。') && (
              <Button
                radius="xl"
                variant="default"
                leftSection={<IconRefresh size={16} />}
                onClick={() => void search()}
              >
                {t('重试')}
              </Button>
            )}
          </div>
        )}
      </div>
      {confirmation}
    </main>
  )
}
