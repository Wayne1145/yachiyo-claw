import { ModelProviderEnum, type Session, type TaskSession } from '@shared/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const queryData = new Map<string, unknown>()
  const keyStr = (key: unknown) => JSON.stringify(key)

  const queryClient = {
    getQueryData: vi.fn((key: unknown) => queryData.get(keyStr(key))),
    setQueryData: vi.fn((key: unknown, value: unknown) => {
      queryData.set(keyStr(key), value)
      return value
    }),
    setQueryDefaults: vi.fn(),
    invalidateQueries: vi.fn(),
  }

  const imageGenState = {
    currentGeneratingId: null as string | null,
    currentRecordId: null as string | null,
    setCurrentGeneratingId(id: string | null) {
      imageGenState.currentGeneratingId = id
    },
    setCurrentRecordId(id: string | null) {
      imageGenState.currentRecordId = id
    },
  }

  const state = {
    platformType: 'mobile' as 'mobile' | 'web' | 'desktop',
    globalSettings: {
      language: 'en',
      provider: 'local',
      modelId: 'qwen-local',
      autoCompaction: true,
      compactionThreshold: 0.6,
      providers: {},
    } as Record<string, unknown>,
    extensionSettings: {
      webSearch: {
        provider: 'bing',
        tavilyApiKey: 'tvly-key',
        bochaApiKey: 'bocha-key',
      },
    } as {
      webSearch: {
        provider: string
        tavilyApiKey?: string
        bochaApiKey?: string
        queritApiKey?: string
        queritMaxResults?: number
        queritTimeRange?: string
      }
    },
    lastUsedModel: {
      chat: null as { provider: string; modelId: string } | null,
      task: null as { provider: string; modelId: string } | null,
    },
    queryData,
    imageGenState,
  }

  return {
    state,
    queryClient,
    createModel: vi.fn(),
    createModelDependencies: vi.fn(async () => ({
      storage: { getImage: vi.fn(async () => null) },
      request: {
        fetchWithOptions: vi.fn(),
        apiRequest: vi.fn(),
      },
    })),
    generateText: vi.fn(),
    getSession: vi.fn(),
    getSessionSettings: vi.fn(),
    updateSession: vi.fn(),
    updateSessionWithMessages: vi.fn(),
    updateTaskSession: vi.fn(),
    setCompactionUIState: vi.fn(),
    generateSummaryWithStream: vi.fn(),
    getModel: vi.fn(),
    createRecord: vi.fn(),
    updateRecord: vi.fn(),
    addGeneratedImage: vi.fn(),
    getImageGenRecordById: vi.fn(),
    capacitorHttpRequest: vi.fn(),
    ofetch: vi.fn(),
    bingSearch: vi.fn(),
    tavilySearch: vi.fn(),
    createAmazonBedrock: vi.fn((config: Record<string, unknown>) => ({
      languageModel: vi.fn((modelId: string) => ({ modelId, config })),
    })),
    createFetchWithProxy: vi.fn(() => vi.fn()),
  }
})

vi.mock('@sentry/react', () => ({ captureException: vi.fn() }))
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => false,
    getPlatform: () => 'web',
  },
  registerPlugin: vi.fn(() => ({})),
  CapacitorHttp: {
    request: mocks.capacitorHttpRequest,
  },
}))
vi.mock('ofetch', () => ({
  ofetch: mocks.ofetch,
}))
vi.mock('@ai-sdk/amazon-bedrock', () => ({
  createAmazonBedrock: mocks.createAmazonBedrock,
}))
vi.mock('@shared/models/utils/fetch-proxy', () => ({
  createFetchWithProxy: mocks.createFetchWithProxy,
}))
vi.mock('@shared/providers', () => ({
  getModel: mocks.getModel,
}))
vi.mock('@/adapters', () => ({
  createModel: mocks.createModel,
  createModelDependencies: mocks.createModelDependencies,
}))
vi.mock('@/packages/model-calls', () => ({
  generateText: mocks.generateText,
}))
vi.mock('@/packages/prompts', () => ({
  nameConversation: vi.fn((messages: unknown) => messages),
}))
vi.mock('@/i18n/locales', () => ({
  languageNameMap: { en: 'English' },
}))
vi.mock('@/stores/chatStore', () => ({
  getSession: mocks.getSession,
  getSessionSettings: mocks.getSessionSettings,
  updateSession: mocks.updateSession,
  updateSessionWithMessages: mocks.updateSessionWithMessages,
}))
vi.mock('@/stores/settingsStore', () => ({
  settingsStore: {
    getState: () => ({
      getSettings: () => mocks.state.globalSettings,
    }),
  },
}))
vi.mock('@/stores/lastUsedModelStore', () => ({
  lastUsedModelStore: {
    getState: () => mocks.state.lastUsedModel,
  },
}))
vi.mock('@/stores/queryClient', () => ({
  default: mocks.queryClient,
  queryClient: mocks.queryClient,
}))
vi.mock('@/stores/taskSessionStore', () => ({
  TASK_SESSION_QUERY_KEY: 'task-session',
  TASK_SESSION_LIST_QUERY_KEY: 'task-session-list',
  updateTaskSession: mocks.updateTaskSession,
}))
vi.mock('@/stores/atoms/compactionAtoms', () => ({
  setCompactionUIState: mocks.setCompactionUIState,
}))
vi.mock('@/packages/context-management/summary-generator', () => ({
  generateSummaryWithStream: mocks.generateSummaryWithStream,
}))
vi.mock('@/packages/model-registry', () => ({
  getProviderModelContextWindowSync: () => 128000,
}))
vi.mock('@/packages/token', () => ({
  sumCachedTokensFromMessages: () => 100_000,
}))
vi.mock('@/packages/token-estimation', () => ({
  getTokenizerType: () => 'default',
}))
vi.mock('@/platform', () => ({
  default: {
    get type() {
      return mocks.state.platformType
    },
    getConfig: async () => ({}),
    getImageGenerationStorage: () => ({
      getById: mocks.getImageGenRecordById,
    }),
  },
}))
vi.mock('@/storage', () => ({
  default: {
    setBlob: vi.fn(async () => undefined),
  },
}))
vi.mock('@/storage/StoreStorage', () => ({
  StorageKeyGenerator: {
    picture: (prefix: string) => `${prefix}:pic`,
  },
}))
vi.mock('@/utils/track', () => ({
  trackEvent: vi.fn(),
}))
vi.mock('@/stores/imageGenerationStore', () => ({
  IMAGE_GEN_QUERY_KEY: 'image-generation',
  IMAGE_GEN_LIST_QUERY_KEY: 'image-generation-list',
  imageGenerationStore: {
    getState: () => mocks.state.imageGenState,
  },
  createRecord: mocks.createRecord,
  updateRecord: mocks.updateRecord,
  addGeneratedImage: mocks.addGeneratedImage,
}))
vi.mock('@/stores/settingActions', () => ({
  getExtensionSettings: () => mocks.state.extensionSettings,
  getLanguage: () => 'en',
}))
vi.mock('@/variables', () => ({
  CHATBOX_BUILD_PLATFORM: 'android',
}))
vi.mock('@/packages/web-search/bing', () => ({
  BingSearch: class {
    supportsParseLink = false
    search = mocks.bingSearch
  },
}))
vi.mock('@/packages/web-search/bing-news', () => ({
  BingNewsSearch: class {
    supportsParseLink = false
    search = vi.fn(async () => ({ items: [] }))
  },
}))
vi.mock('@/packages/web-search/tavily', () => ({
  TavilySearch: class {
    supportsParseLink = true
    search = mocks.tavilySearch
  },
}))

import Bedrock from '@shared/providers/definitions/models/bedrock'
import { nextAgentStreamPart } from '@/mobile/agent-stream-watchdog'
import { runCompactionWithUIState } from '@/packages/context-management/compaction'
import WebSearch from '@/packages/web-search/base'
import { webSearchExecutor } from '@/packages/web-search/index'
import { cancelGeneration, createAndGenerate } from '@/stores/imageGenerationActions'
import { scheduleGenerateNameAndThreadName } from '@/stores/session/naming'
import { runTaskCompaction } from '@/stores/taskCompaction'
import { scheduleGenerateTaskName } from '@/stores/taskSessionNaming'

class TestWebSearch extends WebSearch {
  search() {
    return Promise.resolve({ items: [] })
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.state.queryData.clear()
  mocks.state.platformType = 'mobile'
  mocks.state.imageGenState.currentGeneratingId = null
  mocks.state.imageGenState.currentRecordId = null
  mocks.state.globalSettings = {
    language: 'en',
    provider: ModelProviderEnum.Local,
    modelId: 'qwen-local',
    autoCompaction: true,
    compactionThreshold: 0.6,
    providers: {},
  }
  mocks.state.extensionSettings = {
    webSearch: {
      provider: 'bing',
      tavilyApiKey: 'tvly-key',
      bochaApiKey: 'bocha-key',
    },
  }
  mocks.state.lastUsedModel = { chat: null, task: null }
})

afterEach(() => {
  vi.useRealTimers()
})

describe('nextAgentStreamPart watchdog', () => {
  it('suppresses unhandled rejection when onTimeout aborts the underlying iterator', async () => {
    vi.useFakeTimers()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      let rejectNext: ((err: Error) => void) | undefined
      const iterator: AsyncIterator<string> = {
        next: () =>
          new Promise((_, reject) => {
            rejectNext = reject
          }),
      }
      const onTimeout = vi.fn(() => {
        rejectNext?.(new Error('stream_aborted_after_timeout'))
      })

      const promise = nextAgentStreamPart(iterator, 50, onTimeout)
      const expectation = expect(promise).rejects.toThrow('agent_stream_idle_timeout')
      await vi.advanceTimersByTimeAsync(50)
      await expectation
      // Flush microtasks to verify no unhandledRejection fires for the aborted iterator.next()
      await Promise.resolve()
      await Promise.resolve()

      expect(onTimeout).toHaveBeenCalledTimes(1)
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('local-model title naming short-circuit', () => {
  it('skips LLM call in session naming when active provider is Local and no cloud threadNamingModel is set', async () => {
    vi.useFakeTimers()
    const session: Session = {
      id: 'local-sess-1',
      name: 'Untitled',
      settings: { provider: ModelProviderEnum.Local, modelId: 'qwen-local' },
      messages: [
        { id: 'u1', role: 'user', contentParts: [{ type: 'text', text: 'Summarize quarterly notes' }] },
        { id: 'a1', role: 'assistant', contentParts: [{ type: 'text', text: 'Sure!' }] },
      ],
    }
    mocks.getSession.mockResolvedValue(session)
    mocks.updateSession.mockResolvedValue(undefined)

    scheduleGenerateNameAndThreadName('local-sess-1')
    await vi.advanceTimersByTimeAsync(1100)

    expect(mocks.createModel).not.toHaveBeenCalled()
    expect(mocks.generateText).not.toHaveBeenCalled()
    expect(mocks.updateSession).toHaveBeenCalledWith(
      'local-sess-1',
      expect.objectContaining({ name: 'Summarize quarterly notes', threadName: 'Summarize quarterly notes' })
    )
  })

  it('still uses LLM for session naming when a separate cloud threadNamingModel is configured', async () => {
    vi.useFakeTimers()
    mocks.state.globalSettings.threadNamingModel = {
      provider: ModelProviderEnum.OpenAI,
      model: 'gpt-4o-mini',
    }
    const session: Session = {
      id: 'local-sess-cloud-title',
      name: 'Untitled',
      settings: { provider: ModelProviderEnum.Local, modelId: 'qwen-local' },
      messages: [{ id: 'u1', role: 'user', contentParts: [{ type: 'text', text: 'Plan Tokyo trip' }] }],
    }
    mocks.getSession.mockResolvedValue(session)
    mocks.createModel.mockResolvedValue({ id: 'mock-cloud-model' })
    mocks.generateText.mockResolvedValue({
      contentParts: [{ type: 'text', text: 'Tokyo Trip Plan' }],
    })
    mocks.updateSession.mockResolvedValue(undefined)

    scheduleGenerateNameAndThreadName('local-sess-cloud-title')
    await vi.advanceTimersByTimeAsync(1100)

    expect(mocks.createModel).toHaveBeenCalledTimes(1)
    expect(mocks.generateText).toHaveBeenCalledTimes(1)
    expect(mocks.updateSession).toHaveBeenCalledWith('local-sess-cloud-title', {
      name: 'Tokyo Trip Plan',
      threadName: 'Tokyo Trip Plan',
    })
  })

  it('skips LLM call in task session naming when active provider is Local', async () => {
    vi.useFakeTimers()
    const taskSession: TaskSession = {
      id: 'task-local-1',
      name: 'New Task',
      workingDirectory: '/workspace',
      createdAt: 1,
      updatedAt: 1,
      settings: { provider: ModelProviderEnum.Local, modelId: 'qwen-local' },
      messages: [{ id: 'u1', role: 'user', contentParts: [{ type: 'text', text: 'Audit Android manifest' }] }],
    }
    mocks.queryClient.setQueryData(['task-session', 'task-local-1'], taskSession)
    mocks.updateTaskSession.mockResolvedValue({ ...taskSession, name: 'Audit Android manifest' })

    scheduleGenerateTaskName('task-local-1')
    await vi.advanceTimersByTimeAsync(1100)

    expect(mocks.createModel).not.toHaveBeenCalled()
    expect(mocks.generateText).not.toHaveBeenCalled()
    expect(mocks.updateTaskSession).toHaveBeenCalledWith('task-local-1', { name: 'Audit Android manifest' })
    expect(mocks.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['task-session-list'] })
  })
})

describe('compaction concurrency & task compaction updater', () => {
  it('ignores concurrent runCompactionWithUIState calls without resetting UI state to idle', async () => {
    let resolveSummary: ((value: { success: boolean; summary: string }) => void) | undefined
    const session: Session = {
      id: 'sess-compact-1',
      name: 'Chat',
      settings: { provider: ModelProviderEnum.OpenAI, modelId: 'gpt-4o' },
      messages: [{ id: 'm1', role: 'user', contentParts: [{ type: 'text', text: 'hello' }] }],
    }
    mocks.getSession.mockResolvedValue(session)
    mocks.getSessionSettings.mockResolvedValue(session.settings)
    mocks.generateSummaryWithStream.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSummary = resolve
        })
    )
    mocks.updateSessionWithMessages.mockImplementation(async (_id, updater) => updater(session))

    const first = runCompactionWithUIState('sess-compact-1', { force: true })
    await vi.waitFor(() => expect(mocks.generateSummaryWithStream).toHaveBeenCalledTimes(1))

    // Second concurrent call while first is still streaming summary
    const second = await runCompactionWithUIState('sess-compact-1', { force: true })
    expect(second).toEqual({ success: true, compacted: false })

    // UI state must NOT have been wiped or reset to 'idle' by the second call
    expect(mocks.setCompactionUIState).toHaveBeenCalledTimes(1)
    expect(mocks.setCompactionUIState).toHaveBeenCalledWith('sess-compact-1', {
      status: 'running',
      error: null,
      streamingText: '',
    })

    resolveSummary?.({ success: true, summary: 'Concise summary' })
    const firstResult = await first
    expect(firstResult.success).toBe(true)
    expect(firstResult.compacted).toBe(true)
    expect(mocks.setCompactionUIState).toHaveBeenLastCalledWith('sess-compact-1', {
      status: 'idle',
      error: null,
      streamingText: '',
    })
  })

  it('runTaskCompaction uses a functional updater so concurrent messages are preserved', async () => {
    const initialTask: TaskSession = {
      id: 'task-compact-1',
      name: 'Task',
      workingDirectory: '/workspace',
      createdAt: 1,
      updatedAt: 1,
      settings: { provider: ModelProviderEnum.OpenAI, modelId: 'gpt-4o' },
      messages: [{ id: 'm1', role: 'user', contentParts: [{ type: 'text', text: 'first' }] }],
    }
    const concurrentMsg = { id: 'm2', role: 'user' as const, contentParts: [{ type: 'text' as const, text: 'arrived mid-compaction' }] }
    mocks.queryClient.setQueryData(['task-session', 'task-compact-1'], initialTask)
    mocks.generateSummaryWithStream.mockResolvedValue({ success: true, summary: 'Task summary' })
    mocks.updateTaskSession.mockImplementation(async (_id, updaterOrPartial) => {
      expect(typeof updaterOrPartial).toBe('function')
      const liveState: TaskSession = {
        ...initialTask,
        messages: [...initialTask.messages, concurrentMsg],
      }
      const patch = (updaterOrPartial as (current: TaskSession) => Partial<TaskSession>)(liveState)
      return { ...liveState, ...patch }
    })

    const result = await runTaskCompaction('task-compact-1', { force: true })
    expect(result.compacted).toBe(true)

    const updated = mocks.queryClient.getQueryData(['task-session', 'task-compact-1']) as TaskSession
    expect(updated.messages.map((m) => m.id)).toEqual(['m1', 'm2', result.summaryMessageId])
  })
})

describe('imageGenerationActions cancellation & re-entry guards', () => {
  it('prevents an aborted older run from clobbering a newer active run and marks aborted run as error', async () => {
    let rejectRun1: ((err: Error) => void) | undefined
    let resolveRun2: ((urls: string[]) => void) | undefined
    let callIndex = 0

    mocks.createRecord
      .mockResolvedValueOnce({ id: 'rec-1', status: 'pending', generatedImages: [] })
      .mockResolvedValueOnce({ id: 'rec-2', status: 'pending', generatedImages: [] })
    mocks.updateRecord.mockImplementation(async (id, patch) => ({ id, ...patch }))
    mocks.getImageGenRecordById.mockResolvedValue({ id: 'rec-2', generatedImages: ['k1'] })
    mocks.getModel.mockImplementation(() => ({
      paint: vi.fn(
        () =>
          new Promise<string[]>((resolve, reject) => {
            callIndex += 1
            if (callIndex === 1) {
              rejectRun1 = reject
            } else {
              resolveRun2 = resolve
            }
          })
      ),
    }))

    const params = {
      prompt: 'sunset',
      referenceImages: [],
      model: { provider: ModelProviderEnum.OpenAI, modelId: 'gpt-image-1' },
    }

    const id1 = await createAndGenerate(params)
    expect(id1).toBe('rec-1')
    await vi.waitFor(() => expect(rejectRun1).toBeDefined())

    // Cancel run 1 and immediately start run 2 while run 1's paint() has not settled yet
    cancelGeneration()
    expect(mocks.state.imageGenState.currentGeneratingId).toBeNull()

    const id2 = await createAndGenerate(params)
    expect(id2).toBe('rec-2')
    expect(mocks.state.imageGenState.currentGeneratingId).toBe('rec-2')
    await vi.waitFor(() => expect(resolveRun2).toBeDefined())

    // Run 1 now rejects with AbortError -> must NOT clear rec-2's currentGeneratingId
    const abortErr = new Error('Aborted')
    abortErr.name = 'AbortError'
    rejectRun1?.(abortErr)

    await vi.waitFor(() =>
      expect(mocks.updateRecord).toHaveBeenCalledWith('rec-1', {
        status: 'error',
        error: 'Generation cancelled',
      })
    )
    expect(mocks.state.imageGenState.currentGeneratingId).toBe('rec-2')

    // Finish run 2 cleanly
    resolveRun2?.(['data:image/png;base64,AAA'])
    await vi.waitFor(() => expect(mocks.state.imageGenState.currentGeneratingId).toBeNull())
  })

  it('blocks synchronous concurrent createAndGenerate calls via startingGeneration lock', async () => {
    let resolveCreate: ((record: { id: string; status: string; generatedImages: string[] }) => void) | undefined
    mocks.createRecord.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve
        })
    )
    mocks.updateRecord.mockResolvedValue({ id: 'rec-lock', status: 'done', generatedImages: [] })
    mocks.getModel.mockReturnValue({ paint: vi.fn(async () => ['data:image/png;base64,BBB']) })
    mocks.getImageGenRecordById.mockResolvedValue({ id: 'rec-lock', generatedImages: ['k'] })

    const params = {
      prompt: 'cat',
      referenceImages: [],
      model: { provider: ModelProviderEnum.OpenAI, modelId: 'gpt-image-1' },
    }

    const firstPromise = createAndGenerate(params)
    await expect(createAndGenerate(params)).rejects.toThrow('Another image is being generated')

    resolveCreate?.({ id: 'rec-lock', status: 'pending', generatedImages: [] })
    await firstPromise
    await vi.waitFor(() => expect(mocks.state.imageGenState.currentGeneratingId).toBeNull())
  })
})

describe('web-search mobile fetch & cache hygiene', () => {
  it('throws on mobile HTTP >= 400 and respects AbortSignal', async () => {
    const search = new TestWebSearch()

    const preAborted = new AbortController()
    preAborted.abort()
    await expect(search.fetch('https://example.com', { signal: preAborted.signal })).rejects.toThrow()
    expect(mocks.capacitorHttpRequest).not.toHaveBeenCalled()

    mocks.capacitorHttpRequest.mockResolvedValueOnce({ status: 502, data: 'Bad Gateway' })
    await expect(search.fetch('https://example.com', {})).rejects.toThrow('HTTP 502')

    mocks.capacitorHttpRequest.mockResolvedValueOnce({ status: 200, data: 'ok' })
    await expect(search.fetch('https://example.com', {})).resolves.toBe('ok')
  })

  it('namespaces cache by provider, re-throws AbortError, and does not cache empty results', async () => {
    // 1. Transient failure returns empty -> must NOT be pinned in cache
    mocks.bingSearch
      .mockRejectedValueOnce(new Error('transient timeout'))
      .mockResolvedValueOnce({ items: [{ title: 'Bing Hit', snippet: 'desc', link: 'https://bing.test' }] })

    const first = await webSearchExecutor({ query: 'retry-query' }, {})
    expect(first.searchResults).toEqual([])

    const second = await webSearchExecutor({ query: 'retry-query' }, {})
    expect(second.searchResults).toHaveLength(1)
    expect(second.searchResults[0].title).toBe('Bing Hit')
    expect(mocks.bingSearch).toHaveBeenCalledTimes(2)

    // 2. Switching provider uses separate cache key instead of returning Bing's cached hit
    mocks.state.extensionSettings.webSearch.provider = 'tavily'
    mocks.tavilySearch.mockResolvedValueOnce({
      items: [{ title: 'Tavily Hit', snippet: 'tv', link: 'https://tavily.test' }],
    })
    const third = await webSearchExecutor({ query: 'retry-query' }, {})
    expect(third.searchResults[0].title).toBe('Tavily Hit')

    // 3. AbortError propagates instead of silently returning []
    const controller = new AbortController()
    const abortErr = new Error('aborted')
    abortErr.name = 'AbortError'
    mocks.tavilySearch.mockRejectedValueOnce(abortErr)
    controller.abort()
    await expect(webSearchExecutor({ query: 'abort-query' }, { abortSignal: controller.signal })).rejects.toThrow(
      'aborted'
    )
  })
})

describe('Bedrock provider fetch proxy wiring', () => {
  it('passes createFetchWithProxy into createAmazonBedrock', () => {
    const fakeDeps = { storage: {}, request: {} } as never
    const proxyFetch = vi.fn()
    mocks.createFetchWithProxy.mockReturnValueOnce(proxyFetch)

    const bedrock = new Bedrock(
      {
        accessKey: 'AKIA_TEST',
        secretKey: 'SECRET_TEST',
        region: 'us-east-1',
        model: { modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0' },
      },
      fakeDeps
    )
    // Trigger protected getProvider via getChatModel
    ;(bedrock as unknown as { getChatModel: () => unknown }).getChatModel()

    expect(mocks.createFetchWithProxy).toHaveBeenCalledWith(false, fakeDeps)
    expect(mocks.createAmazonBedrock).toHaveBeenCalledWith(
      expect.objectContaining({
        region: 'us-east-1',
        accessKeyId: 'AKIA_TEST',
        secretAccessKey: 'SECRET_TEST',
        fetch: proxyFetch,
      })
    )
  })
})
