import { Capacitor } from '@capacitor/core'
import {
  ActionIcon,
  Badge,
  Button,
  Group,
  Loader,
  Progress,
  SegmentedControl,
  Select,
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
import { type DownloadSample, updateDownloadEstimate } from '@/mobile/model-download-metrics'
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
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { AdaptiveActionCluster, type AdaptiveActionDescriptor } from './AdaptiveActionCluster'
import { useInAndroidAppShell } from './AndroidAppShellContext'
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
const QUICK_SEARCH_PRESETS = [
  { label: 'Gemma 4 E4B', query: 'gemma-4-E4B-it-litert-lm' },
  { label: 'LiteRT-LM', query: 'litertlm' },
  { label: 'GGUF', query: 'gguf' },
  { label: 'Qwen', query: 'Qwen' },
] as const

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
  if (value === undefined || !Number.isFinite(value)) return t('未知')
  if (value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const exponent = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1)
  return `${(value / 1024 ** exponent).toFixed(exponent >= 3 ? 1 : 0)} ${units[exponent]}`
}

function formatDuration(t: Translate, value?: number): string {
  if (value === undefined || !Number.isFinite(value) || value < 0) return t('正在估算')
  const seconds = Math.ceil(value)
  if (seconds < 60) return t('{{seconds}} 秒', { seconds })
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) return t('{{minutes}} 分钟', { minutes })
  const hours = Math.floor(minutes / 60)
  return t('{{hours}} 小时 {{minutes}} 分钟', { hours, minutes: minutes % 60 })
}

function downloadStatusLabel(t: Translate, status: DownloadJob['status']): string {
  if (status === 'queued') return t('等待下载')
  if (status === 'downloading') return t('正在下载')
  if (status === 'paused') return t('已暂停')
  if (status === 'completed') return t('已完成')
  if (status === 'failed') return t('下载失败')
  return t('已取消')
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
  const inAndroidAppShell = useInAndroidAppShell()
  const [view, setView] = useState<ModelCenterView>('community')
  const [query, setQuery] = useState('gguf')
  const [source, setSource] = useState<SourceFilter>('all')
  const [models, setModels] = useState<RemoteModel[]>([])
  const [downloadBytesByModel, setDownloadBytesByModel] = useState<Record<string, number | null>>({})
  const [selected, setSelected] = useState<RemoteModel>()
  const [detail, setDetail] = useState<RemoteModel>()
  const [profile, setProfile] = useState<DeviceCompatibilityProfile>()
  const [rustCoreStatus, setRustCoreStatus] = useState<RustCoreStatus>()
  const [jobs, setJobs] = useState<DownloadJob[]>([])
  const [downloadQueueOpened, setDownloadQueueOpened] = useState(false)
  const [downloadMetrics, setDownloadMetrics] = useState<
    Record<string, { bytesPerSecond: number; remainingSeconds?: number }>
  >({})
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
  const downloadSamplesRef = useRef<Record<string, DownloadSample>>({})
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

      let cursor = 0
      const workers = Array.from({ length: Math.min(4, found.length) }, async () => {
        while (!signal.aborted) {
          const index = cursor++
          const model = found[index]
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
      const hasDownloading = nextJobs.some((job) => job.status === 'downloading')
      const capturedAt = Date.now()
      const nextMetrics: Record<string, { bytesPerSecond: number; remainingSeconds?: number }> = {}
      const nextSamples: Record<string, DownloadSample> = {}
      for (const job of nextJobs) {
        const estimate = updateDownloadEstimate(job, downloadSamplesRef.current[job.id], capturedAt)
        nextSamples[job.id] = estimate.sample
        nextMetrics[job.id] = {
          bytesPerSecond: estimate.bytesPerSecond,
          remainingSeconds: estimate.remainingSeconds,
        }
      }
      downloadSamplesRef.current = nextSamples
      if (signature !== lastJobsSignatureRef.current) {
        lastJobsSignatureRef.current = signature
        await syncInstalledLocalModelsIntoSettings(nextJobs)
        setDownloadMetrics(nextMetrics)
        setJobs(nextJobs)
      } else if (hasDownloading) {
        setDownloadMetrics(nextMetrics)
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
          { query: effectiveQuery || 'litertlm', limit: 30 },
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
    setDetailLoading(false)
    setError('')
  }, [])

  useEffect(() => {
    if (!selected && !detail) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !networkWarning) {
        event.preventDefault()
        closeDetail()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [closeDetail, detail, networkWarning, selected])

  const activeModel = detail || selected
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
  const downloadJobs = useMemo(() => {
    const statusOrder: Record<DownloadJob['status'], number> = {
      downloading: 0,
      queued: 1,
      paused: 2,
      failed: 3,
      completed: 4,
      cancelled: 5,
    }
    return [...jobs].sort(
      (left, right) => statusOrder[left.status] - statusOrder[right.status] || right.updatedAt - left.updatedAt
    )
  }, [jobs])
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
          entries.map(({ modelId, runtime }) => [
            modelId,
            {
              loaded: runtime.loaded,
              loading: false,
              stage: runtime.loaded ? 'ready' : 'idle',
              percent: runtime.loaded ? 100 : 0,
              runtime: 'runtime' in runtime ? runtime.runtime : undefined,
              eager: 'eager' in runtime ? runtime.eager : undefined,
              modelBytes: 'modelBytes' in runtime ? runtime.modelBytes : undefined,
              residentBytes: 'residentBytes' in runtime ? runtime.residentBytes : undefined,
              loadDurationMs: 'loadDurationMs' in runtime ? runtime.loadDurationMs : undefined,
              acceleration: 'acceleration' in runtime ? runtime.acceleration : undefined,
            },
          ])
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
      const message = rawMessage === 'local_acceleration_thermal_pause'
        ? t('设备温度较高，校准已暂停；冷却后重试（local_acceleration_thermal_pause）')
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

  if (view === 'installed' && !downloadQueueOpened) {
    return (
      <main className="settings-surface local-model-center local-model-installed">
        <header className="local-model-heading settings-page-heading">
          <div>
            {!inAndroidAppShell && <Text className="local-model-eyebrow">ON-DEVICE MODELS</Text>}
            <Title order={1}>{t('已安装模型')}</Title>
            <Text c="dimmed">{t('管理已下载到应用私有目录的模型和运行时。')}</Text>
          </div>
          <ActionIcon
            className="local-model-queue-trigger"
            size={inAndroidAppShell ? 44 : 42}
            radius="xl"
            variant="default"
            aria-label={t('打开下载队列')}
            onClick={() => void router.navigate({ to: '/settings/downloads' })}
          >
            <IconDownload size={21} />
            {activeDownloadCount > 0 && (
              <span className="local-model-queue-count">{activeDownloadCount > 9 ? '9+' : activeDownloadCount}</span>
            )}
          </ActionIcon>
        </header>
        <SegmentedControl
          fullWidth
          radius="xl"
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
            <IconDatabase size={34} />
            <Text fw={700}>{t('还没有已安装模型')}</Text>
            <Text size="sm" c="dimmed">
              {t('从模型社区选择 GGUF、LiteRT-LM 或嵌入模型并完成下载。')}
            </Text>
            <Button radius="xl" color="chatbox-brand" onClick={() => setView('community')}>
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
              // Successful calibration runs prove which backends actually work on this device.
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
              const rustCoreBadgeTitle = rustCoreLoaded
                ? [
                    rustCoreStatus?.version ? `Rust Core v${rustCoreStatus.version}` : 'Rust Core',
                    rustCoreStatus?.abiVersion ? `ABI v${rustCoreStatus.abiVersion}` : '',
                    rustLocalIpcActive ? 'local-ipc' : 'loaded',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : rustLocalIpcActive
                  ? 'Rust Core · local-ipc'
                  : undefined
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
              const installedActions: AdaptiveActionDescriptor[] = [
                ...(supportsDefaultSelection
                  ? [
                      {
                        id: 'default',
                        label: String(isDefault ? t('当前默认') : t('设为默认')),
                        icon: IconCheck,
                        priority: 60,
                        collapseStrategy: 'overflow' as const,
                        disabled: isDefault || health?.status === 'unsupported',
                        renderControl: () => (
                          <Button
                            radius="xl"
                            color="chatbox-brand"
                            variant={isDefault ? 'light' : 'filled'}
                            disabled={isDefault || health?.status === 'unsupported'}
                            onClick={() => void setInstalledAsDefault(job.modelId)}
                          >
                            {isDefault ? t('当前默认') : t('设为默认')}
                          </Button>
                        ),
                        menuAction: {
                          disabled: isDefault || health?.status === 'unsupported',
                          onSelect: () => void setInstalledAsDefault(job.modelId),
                        },
                      },
                    ]
                  : []),
                {
                  id: 'load',
                  label: loadLabel,
                  icon: fullyPreloaded ? IconCheck : IconPlayerPlay,
                  priority: 100,
                  collapseStrategy: 'keep',
                  disabled: loadDisabled,
                  renderControl: () => (
                    <Button
                      radius="xl"
                      color={fullyPreloaded ? 'green' : 'chatbox-brand'}
                      variant={fullyPreloaded ? 'light' : 'filled'}
                      leftSection={!fullyPreloaded ? <IconPlayerPlay size={15} /> : <IconCheck size={15} />}
                      disabled={loadDisabled}
                      onClick={() => void runJobAction(job.id, 'load', () => loadIntoMemory(job.modelId))}
                    >
                      {loadLabel}
                    </Button>
                  ),
                },
                {
                  id: 'unload',
                  label: String(t('卸载内存')),
                  icon: IconX,
                  priority: fullyPreloaded ? 90 : 40,
                  collapseStrategy: 'overflow',
                  disabled: pending || isBenchmarking || !runtimeState?.loaded,
                  renderControl: () => (
                    <Button
                      radius="xl"
                      variant="default"
                      loading={pendingAction === 'unload'}
                      disabled={pending || isBenchmarking || !runtimeState?.loaded}
                      onClick={() => void runJobAction(job.id, 'unload', unloadRuntime)}
                    >
                      {t('卸载内存')}
                    </Button>
                  ),
                  menuAction: {
                    disabled: pending || isBenchmarking || !runtimeState?.loaded,
                    onSelect: () => void runJobAction(job.id, 'unload', unloadRuntime),
                  },
                },
                {
                  id: 'delete',
                  label: String(t('删除')),
                  icon: IconTrash,
                  priority: 10,
                  collapseStrategy: 'overflow',
                  disabled: pending || isBenchmarking,
                  renderControl: () => (
                    <ActionIcon
                      size={44}
                      variant="subtle"
                      color="red"
                      aria-label={t('删除 {{repository}}', { repository: job.repository })}
                      loading={pendingAction === 'delete'}
                      disabled={pending || isBenchmarking}
                      onClick={() => void runJobAction(job.id, 'delete', () => removeDownloadedModel(job.modelId))}
                    >
                      <IconTrash size={17} />
                    </ActionIcon>
                  ),
                  menuAction: {
                    disabled: pending || isBenchmarking,
                    onSelect: () => void runJobAction(job.id, 'delete', () => removeDownloadedModel(job.modelId)),
                  },
                },
              ]
              return (
                <section key={job.modelId} className="local-model-installed-row">
                  <div className="local-model-installed-heading">
                    <div>
                      <Text fw={750} className="local-model-installed-name">
                        {job.repository.split('/').at(-1) || job.repository}
                      </Text>
                      <Text size="xs" c="dimmed" className="local-model-installed-repository">
                        {job.repository}
                      </Text>
                    </div>
                    <Group gap={6} wrap="wrap">
                      {isDefault && (
                        <Badge color="chatbox-brand" variant="light">
                          {t('默认')}
                        </Badge>
                      )}
                      <Badge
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
                  <div className="local-model-installed-meta">
                    <span>{format.join(' + ') || t('未知格式')}</span>
                    <span>{runtime}</span>
                    <span>{quantization || t('量化信息未声明')}</span>
                    <span>{formatBytes(t, job.bytesTotal)}</span>
                  </div>
                  {health?.reason && (
                    <Text size="xs" c={health.status === 'unsupported' ? 'red' : 'dimmed'}>
                      {health.reason}
                    </Text>
                  )}
                  {!job.artifacts.every((item) => item.format === 'tflite') && (
                    <>
                      {(fallbackReason || isUnexpectedCpuFallback) && (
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
                                  size="compact-xs"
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
                                  size="compact-xs"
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
                      <div
                        className="local-model-acceleration-disclosure"
                        data-expanded={expandedPerfByModelId[job.modelId] ? 'true' : 'false'}
                      >
                        <button
                          type="button"
                          className="local-model-acceleration-toggle"
                          aria-expanded={Boolean(expandedPerfByModelId[job.modelId])}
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
                        {expandedPerfByModelId[job.modelId] && (
                          <div className="local-model-acceleration">
                            <div className="local-model-acceleration-controls">
                              <SegmentedControl
                                size="xs"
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
                              <Select
                                size="xs"
                                aria-label={t('后端覆盖')}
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
                                size="compact-sm"
                                variant="default"
                                leftSection={<IconRefresh size={15} />}
                                loading={optimizingModelId === job.modelId}
                                disabled={Boolean(optimizingModelId) || runtimeState?.loading}
                                onClick={() => void optimizeInstalledModel(job.modelId)}
                              >
                                {t('重新优化')}
                              </Button>
                            </div>
                            <div className="local-model-acceleration-metrics">
                              <span>
                                <small>
                                  {acceleration?.activeBackend || liveMetrics?.activeBackend
                                    ? t('实际后端')
                                    : t('校准后端')}
                                </small>
                                <strong className="local-model-backend-value" data-backend={backendKind}>
                                  {backendLabel(t, activeBackendValue)}
                                </strong>
                              </span>
                              <span>
                                <small>TTFT</small>
                                <strong>{firstTokenMs ? `${firstTokenMs.toFixed(0)} ms` : '--'}</strong>
                              </span>
                              <span>
                                <small>Prefill</small>
                                <strong>{formatRate(prefillRate)}</strong>
                              </span>
                              <span>
                                <small>Decode</small>
                                <strong>{formatRate(decodeRate)}</strong>
                              </span>
                              <span>
                                <small>{t('卸载层数')}</small>
                                <strong>{offloadedLayersValue}</strong>
                              </span>
                              <span>
                                <small>{t('CPU 线程')}</small>
                                <strong>
                                  {acceleration?.cpuThreads || accelerationProfile?.selected.cpuThreads || '--'}
                                </strong>
                              </span>
                              <span>
                                <small>{t('运行内存')}</small>
                                <strong>
                                  {formatBytes(
                                    t,
                                    acceleration?.residentBytes || accelerationProfile?.selected.residentBytes,
                                  )}
                                </strong>
                              </span>
                              <span>
                                <small>{t('温控')}</small>
                                <strong data-thermal={thermalKindOf(thermalValue)}>
                                  {thermalLabel(t, thermalValue)}
                                </strong>
                              </span>
                            </div>
                            {(reusedConversation !== undefined ||
                              speculativeDecoding === true ||
                              ipcTransport ||
                              showRustCoreBadge) && (
                              <div className="local-model-runtime-badges">
                                {reusedConversation !== undefined && (
                                  <Badge
                                    size="xs"
                                    variant="light"
                                    color={reusedConversation ? 'chatbox-success' : 'chatbox-gray'}
                                  >
                                    {reusedConversation ? t('KV 缓存已命中') : t('KV 缓存冷启动')}
                                  </Badge>
                                )}
                                {speculativeDecoding === true && (
                                  <Badge size="xs" variant="light" color="chatbox-brand">
                                    {t('MTP 投机解码')}
                                  </Badge>
                                )}
                                {ipcTransport && (
                                  <Badge
                                    size="xs"
                                    variant="light"
                                    color={ipcTransport === 'binder' ? 'chatbox-brand' : 'chatbox-gray'}
                                  >
                                    {ipcTransport === 'binder' ? t('Binder 直推流') : t('文件流兼容模式')}
                                  </Badge>
                                )}
                                {showRustCoreBadge && (
                                  <Badge
                                    size="xs"
                                    variant="light"
                                    color="chatbox-brand"
                                    title={rustCoreBadgeTitle}
                                    data-rust-core={rustLocalIpcActive ? 'local-ipc' : 'loaded'}
                                  >
                                    {t('Rust 本地内核')}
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
                              <Text size="xs" c="dimmed">
                                {t('模型变体')}: {acceleration?.modelVariant || accelerationProfile?.modelVariant}
                              </Text>
                            )}
                            {acceleration?.gpuDevice && (
                              <Text size="xs" c="dimmed">
                                GPU: {acceleration.gpuDevice}
                                {acceleration.gpuMemoryBytes
                                  ? ` · ${t('可用显存')} ${formatBytes(t, acceleration.gpuMemoryBytes)}`
                                  : ''}
                              </Text>
                            )}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                  {(runtimeState?.loading || runtimeState?.error) && (
                    <div className="local-model-runtime-progress">
                      <Group justify="space-between" gap="sm" wrap="nowrap">
                        <Text size="xs" fw={650} c={runtimeState.error ? 'red' : undefined}>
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
                  {runtimeState?.loaded && (
                    <Text size="xs" c="dimmed">
                      {runtimeState.eager ? t('完整预加载') : t('按需映射')} ·{' '}
                      {t('模型 {{size}}', {
                        size: formatBytes(t, runtimeState.modelBytes),
                      })}{' '}
                      · {t('推理进程内存 {{size}}', { size: formatBytes(t, runtimeState.residentBytes) })} ·{' '}
                      {t('耗时 {{seconds}} 秒', { seconds: ((runtimeState.loadDurationMs || 0) / 1000).toFixed(1) })}
                    </Text>
                  )}
                  {inAndroidAppShell ? (
                    <AdaptiveActionCluster
                      className="local-model-installed-actions"
                      ariaLabel={`${job.repository} ${String(t('模型操作'))}`}
                      actions={installedActions}
                    />
                  ) : (
                    <Group gap="xs" justify="flex-end">
                      {supportsDefaultSelection && (
                        <Button
                          size="compact-sm"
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
                        size="compact-sm"
                        radius="xl"
                        color={fullyPreloaded ? 'green' : 'chatbox-brand'}
                        variant={fullyPreloaded ? 'light' : 'filled'}
                        leftSection={!fullyPreloaded ? <IconPlayerPlay size={15} /> : <IconCheck size={15} />}
                        disabled={loadDisabled}
                        onClick={() => void runJobAction(job.id, 'load', () => loadIntoMemory(job.modelId))}
                      >
                        {loadLabel}
                      </Button>
                      <Button
                        size="compact-sm"
                        radius="xl"
                        variant="default"
                        loading={pendingAction === 'unload'}
                        disabled={pending || isBenchmarking || !runtimeState?.loaded}
                        onClick={() => void runJobAction(job.id, 'unload', unloadRuntime)}
                      >
                        {t('卸载内存')}
                      </Button>
                      <ActionIcon
                        size={inAndroidAppShell ? 44 : 30}
                        variant="subtle"
                        color="red"
                        aria-label={t('删除 {{repository}}', { repository: job.repository })}
                        loading={pendingAction === 'delete'}
                        disabled={pending || isBenchmarking}
                        onClick={() => void runJobAction(job.id, 'delete', () => removeDownloadedModel(job.modelId))}
                      >
                        <IconTrash size={17} />
                      </ActionIcon>
                    </Group>
                  )}
                </section>
              )
            })}
          </div>
        )}
      </main>
    )
  }

  if (downloadQueueOpened) {
    return (
      <main className="settings-surface local-model-center local-model-download-queue">
        <header className="local-model-queue-heading settings-page-heading">
          <Group gap="sm" wrap="nowrap">
            <ActionIcon
              variant="subtle"
              color="gray"
              size={inAndroidAppShell ? 44 : 38}
              aria-label={t('返回本地模型')}
              onClick={() => setDownloadQueueOpened(false)}
            >
              <IconArrowLeft size={22} />
            </ActionIcon>
            <div>
              <Title order={2}>{t('下载队列')}</Title>
              <Text c="dimmed" size="sm">
                {t('退出此页面后下载仍会在后台继续')}
              </Text>
            </div>
          </Group>
          <Badge color={activeDownloadCount ? 'chatbox-brand' : 'gray'} variant="light" radius="xl">
            {activeDownloadCount ? t('{{count}} 个正在下载', { count: activeDownloadCount }) : t('当前无下载')}
          </Badge>
        </header>

        {queueError && (
          <Text c="red" size="sm" role="alert">
            {queueError}
          </Text>
        )}

        {downloadJobs.length === 0 ? (
          <section className="local-model-queue-empty">
            <IconDownload size={34} />
            <Text fw={700}>{t('还没有下载任务')}</Text>
            <Text size="sm" c="dimmed">
              {t('在模型详情中选择兼容文件开始下载。')}
            </Text>
          </section>
        ) : (
          <div className="local-model-queue-list" aria-live="polite">
            {downloadJobs.map((job) => {
              const progress = job.bytesTotal > 0 ? (job.bytesDownloaded / job.bytesTotal) * 100 : 0
              const metric = downloadMetrics[job.id]
              const canPause = job.status === 'queued' || job.status === 'downloading'
              const canResume = job.status === 'paused' || job.status === 'failed'
              const canCancel = canPause || canResume
              const pendingAction = pendingActionByJobId[job.id]
              const pending = Boolean(pendingAction)
              const primaryQueueAction = canPause
                ? {
                    id: 'pause' as const,
                    label: String(t('暂停')),
                    icon: IconPlayerPause,
                    run: () => void runJobAction(job.id, 'pause', () => yachiyoModelManagerNative.pause({ jobId: job.id })),
                  }
                : canResume
                  ? {
                      id: 'resume' as const,
                      label: String(t('继续')),
                      icon: IconPlayerPlay,
                      run: () =>
                        void runJobAction(job.id, 'resume', () => yachiyoModelManagerNative.resume({ jobId: job.id })),
                    }
                  : undefined
              const secondaryQueueAction = canCancel
                ? {
                    id: 'cancel' as const,
                    label: String(t('取消下载')),
                    icon: IconX,
                    run: () => void runJobAction(job.id, 'cancel', () => yachiyoModelManagerNative.cancel({ jobId: job.id })),
                  }
                : job.status === 'completed'
                  ? {
                      id: 'delete' as const,
                      label: String(t('删除本地模型')),
                      icon: IconTrash,
                      run: () => void runJobAction(job.id, 'delete', () => removeDownloadedModel(job.modelId)),
                    }
                  : undefined
              const queueActions: AdaptiveActionDescriptor[] = [
                ...(primaryQueueAction
                  ? [
                      {
                        id: primaryQueueAction.id,
                        label: primaryQueueAction.label,
                        icon: primaryQueueAction.icon,
                        priority: 100,
                        collapseStrategy: 'keep' as const,
                        disabled: pending,
                        renderControl: () => (
                          <Button
                            variant="default"
                            leftSection={<primaryQueueAction.icon size={16} />}
                            loading={pendingAction === primaryQueueAction.id}
                            disabled={pending}
                            onClick={primaryQueueAction.run}
                          >
                            {primaryQueueAction.label}
                          </Button>
                        ),
                      },
                    ]
                  : []),
                ...(secondaryQueueAction
                  ? [
                      {
                        id: secondaryQueueAction.id,
                        label: secondaryQueueAction.label,
                        icon: secondaryQueueAction.icon,
                        priority: 10,
                        collapseStrategy: 'overflow' as const,
                        disabled: pending,
                        renderControl: () => (
                          <ActionIcon
                            size={44}
                            variant="subtle"
                            color="red"
                            aria-label={secondaryQueueAction.label}
                            loading={pendingAction === secondaryQueueAction.id}
                            disabled={pending}
                            onClick={secondaryQueueAction.run}
                          >
                            <secondaryQueueAction.icon size={17} />
                          </ActionIcon>
                        ),
                        menuAction: {
                          onSelect: secondaryQueueAction.run,
                          disabled: pending,
                        },
                      },
                    ]
                  : []),
              ]
              return (
                <section key={job.id} className="local-model-queue-row" data-status={job.status}>
                  <div className="local-model-queue-row-heading">
                    <div>
                      <strong>{job.repository.split('/').at(-1) || job.repository}</strong>
                      <small>{job.artifacts[0]?.filename || job.repository}</small>
                    </div>
                    <Badge
                      color={
                        job.status === 'failed'
                          ? 'red'
                          : job.status === 'completed'
                            ? 'green'
                            : job.status === 'paused'
                              ? 'yellow'
                              : job.status === 'cancelled'
                                ? 'gray'
                                : 'chatbox-brand'
                      }
                      variant="light"
                      radius="xl"
                    >
                      {downloadStatusLabel(t, job.status)}
                    </Badge>
                  </div>
                  <Progress
                    value={progress}
                    color={job.status === 'failed' ? 'red' : job.status === 'completed' ? 'green' : 'chatbox-brand'}
                    radius="xl"
                    animated={job.status === 'downloading'}
                  />
                  <div className="local-model-queue-stats">
                    <span>
                      {formatBytes(t, job.bytesDownloaded)} / {formatBytes(t, job.bytesTotal)}
                    </span>
                    {job.status === 'downloading' && (
                      <span>
                        {metric?.bytesPerSecond ? `${formatBytes(t, metric.bytesPerSecond)}/s` : t('正在连接')} ·{' '}
                        {formatDuration(t, metric?.remainingSeconds)}
                      </span>
                    )}
                    <strong>{progress.toFixed(1)}%</strong>
                  </div>
                  {job.error?.message && job.status === 'failed' && (
                    <Text size="xs" c="red">
                      {job.error.message}
                    </Text>
                  )}
                  {inAndroidAppShell ? (
                    <AdaptiveActionCluster
                      className="local-model-queue-actions"
                      ariaLabel={`${job.repository} ${String(t('下载操作'))}`}
                      actions={queueActions}
                    />
                  ) : (
                    <Group gap="xs" justify="flex-end">
                      {canPause && (
                        <Button
                          size="compact-sm"
                          variant="default"
                          leftSection={<IconPlayerPause size={16} />}
                          loading={pendingAction === 'pause'}
                          disabled={pending}
                          onClick={() =>
                            void runJobAction(job.id, 'pause', () => yachiyoModelManagerNative.pause({ jobId: job.id }))
                          }
                        >
                          {t('暂停')}
                        </Button>
                      )}
                      {canResume && (
                        <Button
                          size="compact-sm"
                          variant="default"
                          leftSection={<IconPlayerPlay size={16} />}
                          loading={pendingAction === 'resume'}
                          disabled={pending}
                          onClick={() =>
                            void runJobAction(job.id, 'resume', () => yachiyoModelManagerNative.resume({ jobId: job.id }))
                          }
                        >
                          {t('继续')}
                        </Button>
                      )}
                      {canCancel && (
                        <ActionIcon
                          size={30}
                          variant="subtle"
                          color="red"
                          aria-label={t('取消下载')}
                          loading={pendingAction === 'cancel'}
                          disabled={pending}
                          onClick={() =>
                            void runJobAction(job.id, 'cancel', () => yachiyoModelManagerNative.cancel({ jobId: job.id }))
                          }
                        >
                          <IconX size={17} />
                        </ActionIcon>
                      )}
                      {job.status === 'completed' && (
                        <ActionIcon
                          size={30}
                          variant="subtle"
                          color="red"
                          aria-label={t('删除本地模型')}
                          loading={pendingAction === 'delete'}
                          disabled={pending}
                          onClick={() => void runJobAction(job.id, 'delete', () => removeDownloadedModel(job.modelId))}
                        >
                          <IconTrash size={17} />
                        </ActionIcon>
                      )}
                    </Group>
                  )}
                </section>
              )
            })}
          </div>
        )}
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
    const completedModelActions: AdaptiveActionDescriptor[] = activeJob
      ? [
          ...(!isActiveModelEmbedding
            ? [
                {
                  id: 'set-default',
                  label: String(isActiveModelDefault ? t('当前默认') : t('设为聊天模型')),
                  icon: IconCheck,
                  priority: 100,
                  collapseStrategy: 'keep' as const,
                  disabled: isActiveModelDefault,
                  renderControl: () => (
                    <Button
                      color="chatbox-brand"
                      variant={isActiveModelDefault ? 'light' : 'filled'}
                      leftSection={<IconCheck size={18} />}
                      disabled={isActiveModelDefault}
                      onClick={() => void setAsDefault()}
                    >
                      {isActiveModelDefault ? t('当前默认') : t('设为聊天模型')}
                    </Button>
                  ),
                },
              ]
            : []),
          {
            id: 'delete',
            label: String(t('删除')),
            icon: IconTrash,
            priority: 10,
            collapseStrategy: 'overflow' as const,
            disabled: activeJobPending,
            renderControl: () => (
              <ActionIcon
                size={44}
                variant="subtle"
                color="red"
                aria-label={t('删除')}
                loading={activeJobPendingAction === 'delete'}
                disabled={activeJobPending}
                onClick={() => void runJobAction(activeJob.id, 'delete', removeModel)}
              >
                <IconTrash size={18} />
              </ActionIcon>
            ),
            menuAction: {
              onSelect: () => void runJobAction(activeJob.id, 'delete', removeModel),
              disabled: activeJobPending,
            },
          },
        ]
      : []
    return (
      <main className="settings-surface local-model-center local-model-detail">
        <Group gap="sm" wrap="nowrap" className="local-model-detail-header">
          <ActionIcon
            variant="subtle"
            color="gray"
            size={inAndroidAppShell ? 44 : 38}
            aria-label={t('返回模型列表')}
            onClick={closeDetail}
          >
            <IconArrowLeft size={22} />
          </ActionIcon>
          <div className="local-model-detail-title">
            <Title order={2}>{activeModel.displayName || activeModel.name}</Title>
            <Text c="dimmed" size="sm">
              {activeModel.repository}
            </Text>
          </div>
        </Group>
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
                size="compact-sm"
                radius="xl"
                variant="default"
                leftSection={<IconRefresh size={15} />}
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
            {runnableArtifacts.length > 0 && (
              <Select
                label={t('模型文件与量化')}
                description={
                  artifact?.format === 'litertlm'
                    ? t('LiteRT-LM 会优先使用 GPU / NPU 加速，不可用时自动回退到 CPU。')
                    : t('GGUF 会使用 llama.cpp 在本机运行；分片模型会下载完整分片组。')
                }
                value={artifact?.id || null}
                allowDeselect={false}
                searchable
                data={runnableArtifacts.map((item) => ({
                  value: item.id,
                  label: `${item.filename} · ${formatBytes(t, item.sizeBytes)}`,
                }))}
                onChange={(value) => setSelectedArtifactId(value || undefined)}
              />
            )}
            <section className="local-model-compatibility" data-status={report?.status || 'unknown'}>
              <Group justify="space-between" align="flex-start" wrap="wrap" gap="xs">
                <div>
                  <Text fw={700}>{t('设备运行评估')}</Text>
                  <Text size="sm" c="dimmed">
                    {profile?.soc || profile?.cpu || t('正在读取设备信息')}
                  </Text>
                </div>
                <Badge color={compatibility.color} variant="light" radius="xl">
                  {compatibility.label}
                </Badge>
              </Group>
              <div className="local-model-device-metrics">
                <span>
                  <IconCpu size={17} />{' '}
                  {t('RAM {{available}} 可用 / {{total}} 总计', {
                    available: formatBytes(t, profile?.availableRamBytes),
                    total: formatBytes(t, profile?.ramBytes),
                  })}
                </span>
                <span>
                  <IconDatabase size={17} />{' '}
                  {t('可用存储 {{storage}}', { storage: formatBytes(t, profile?.availableStorageBytes) })}
                </span>
                {rustCoreStatus?.loaded && (
                  <span>
                    <IconCpu size={17} /> {t('Rust 本地内核已启用')}
                    {rustCoreStatus.version ? ` v${rustCoreStatus.version}` : ''}
                  </span>
                )}
              </div>
              {report?.issues.map((issue, index) => (
                <Text key={`${issue.code}-${index}`} size="sm" c={issue.severity === 'error' ? 'red' : 'yellow.8'}>
                  {issue.message}
                </Text>
              ))}
            </section>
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
            </section>
            {activeJob && ['queued', 'downloading', 'paused', 'failed'].includes(activeJob.status) && (
              <section className="local-model-download-state">
                <Group justify="space-between">
                  <Text fw={600}>
                    {activeJob.status === 'paused'
                      ? t('已暂停')
                      : activeJob.status === 'failed'
                        ? t('下载失败')
                        : t('正在下载')}
                  </Text>
                  <Text size="sm">{progress.toFixed(1)}%</Text>
                </Group>
                <Progress
                  value={progress}
                  color="chatbox-brand"
                  radius="xl"
                  animated={activeJob.status === 'downloading'}
                />
                <Text size="xs" c="dimmed">
                  {formatBytes(t, activeJob.bytesDownloaded)} / {formatBytes(t, activeJob.bytesTotal)}
                </Text>
                {activeJob.status === 'failed' && activeJob.error?.message && (
                  <Text size="xs" c="red">
                    {activeJob.error.message}
                  </Text>
                )}
                <Group gap="xs" wrap="wrap">
                  {activeJob.status === 'downloading' || activeJob.status === 'queued' ? (
                    <Button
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
                    variant="subtle"
                    color="red"
                    leftSection={<IconX size={17} />}
                    loading={activeJobPendingAction === 'cancel'}
                    disabled={activeJobPending}
                    onClick={() =>
                      void runJobAction(activeJob.id, 'cancel', () =>
                        yachiyoModelManagerNative.cancel({ jobId: activeJob.id }),
                      )
                    }
                  >
                    {t('取消下载')}
                  </Button>
                </Group>
              </section>
            )}
            {activeJob?.status === 'completed' ? (
              inAndroidAppShell ? (
                <AdaptiveActionCluster
                  className="local-model-detail-actions"
                  ariaLabel={`${activeModel.displayName || activeModel.name} ${String(t('模型操作'))}`}
                  actions={completedModelActions}
                />
              ) : (
                <Group grow>
                  {!isActiveModelEmbedding && (
                    <Button
                      radius="xl"
                      color="chatbox-brand"
                      variant={isActiveModelDefault ? 'light' : 'filled'}
                      leftSection={<IconCheck size={18} />}
                      disabled={isActiveModelDefault}
                      onClick={() => void setAsDefault()}
                    >
                      {isActiveModelDefault ? t('当前默认') : t('设为聊天模型')}
                    </Button>
                  )}
                  <Button
                    radius="xl"
                    variant="default"
                    color="red"
                    leftSection={<IconTrash size={18} />}
                    loading={activeJobPendingAction === 'delete'}
                    disabled={activeJobPending}
                    onClick={() => void runJobAction(activeJob.id, 'delete', removeModel)}
                  >
                    {t('删除')}
                  </Button>
                </Group>
              )
            ) : !activeJob ? (
              <Stack gap="xs">
                {activeModel.gated && (
                  <Text c="orange" size="xs" role="status">
                    {t('该模型仓库受访问权限保护（Gated），匿名下载可能返回 HTTP 401/403；建议优先选用公开镜像或社区开放量化版本。')}
                  </Text>
                )}
                <Button
                  radius="xl"
                  color="chatbox-brand"
                  size="md"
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
                    ? t('下载到应用目录 · {{size}}', { size: formatBytes(t, artifactGroupBytes || artifact.sizeBytes) })
                    : t('没有可验证的 GGUF / LiteRT-LM / TFLite 文件')}
                </Button>
              </Stack>
            ) : null}
            {(error || queueError) && (
              <Text c="red" size="sm" role="alert">
                {error || queueError}
              </Text>
            )}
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
          </Stack>
        )}
      </main>
    )
  }

  return (
    <main className="settings-surface local-model-center">
      <header className="local-model-heading settings-page-heading">
        <div>
          {!inAndroidAppShell && <Text className="local-model-eyebrow">ON-DEVICE MODELS</Text>}
          <Title order={1}>{t('发现本地模型')}</Title>
          <Text c="dimmed">{t('搜索可在 Android 设备上离线运行的模型。')}</Text>
        </div>
        <ActionIcon
          className="local-model-queue-trigger"
          size={inAndroidAppShell ? 44 : 42}
          radius="xl"
          variant="default"
          aria-label={t('打开下载队列')}
          onClick={() => void router.navigate({ to: '/settings/downloads' })}
        >
          <IconDownload size={21} />
          {activeDownloadCount > 0 && (
            <span className="local-model-queue-count">{activeDownloadCount > 9 ? '9+' : activeDownloadCount}</span>
          )}
        </ActionIcon>
      </header>
      <SegmentedControl
        fullWidth
        radius="xl"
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
      <div className="local-model-quick-filters">
        {QUICK_SEARCH_PRESETS.map((preset) => (
          <Button
            key={preset.query}
            size="compact-sm"
            radius="xl"
            variant={query.trim().toLowerCase() === preset.query.toLowerCase() ? 'filled' : 'light'}
            color={query.trim().toLowerCase() === preset.query.toLowerCase() ? 'chatbox-brand' : 'gray'}
            onClick={() => {
              setQuery(preset.query)
              void search(source, preset.query)
            }}
          >
            {preset.label}
          </Button>
        ))}
      </div>
      <SegmentedControl
        fullWidth
        radius="xl"
        value={source}
        onChange={(value) => {
          const nextSource = value as SourceFilter
          setSource(nextSource)
          void search(nextSource)
        }}
        data={[
          { label: t('全部'), value: 'all' },
          { label: 'Hugging Face', value: 'huggingface' },
          { label: t('魔搭社区'), value: 'modelscope' },
        ]}
      />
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
                  <Badge size="xs" variant="light" color="gray">
                    {formatParameters(t, model.parameterCount)}
                  </Badge>
                  {model.formats.slice(0, 2).map((format) => (
                    <Badge
                      key={format}
                      size="xs"
                      variant="light"
                      color={format === 'litertlm' ? 'chatbox-brand' : 'gray'}
                    >
                      {format}
                    </Badge>
                  ))}
                  {installed && (
                    <Badge size="xs" variant="light" color="green">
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
                size="compact-sm"
                radius="xl"
                variant="default"
                leftSection={<IconRefresh size={15} />}
                onClick={() => void search()}
              >
                {t('重试')}
              </Button>
            )}
          </div>
        )}
      </div>
    </main>
  )
}
