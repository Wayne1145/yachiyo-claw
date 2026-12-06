import type { SentryAdapter } from '../utils/sentry_adapter'
import type { OAuthCredentials } from '../oauth/types'

export interface ApiRequestOptions {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: RequestInit['body']
  useProxy?: boolean
  signal?: AbortSignal
  retry?: number
}

export interface StorageAdapter {
  saveImage(folder: string, dataUrl: string): Promise<string>
  getImage(storageKey: string): Promise<string>
}

export interface OAuthAdapter {
  refreshCredential(providerId: string, credential: OAuthCredentials): Promise<OAuthCredentials>
  persistCredential(providerId: string, credential: OAuthCredentials): void
  clearCredential(providerId: string): void
}

export interface RequestAdapter {
  fetchWithOptions(
    url: string,
    init?: RequestInit,
    options?: { retry?: number; parseChatboxRemoteError?: boolean }
  ): Promise<Response>
  apiRequest(options: ApiRequestOptions): Promise<Response>
}

/** Optional native/local inference boundary. Shared models never import Capacitor. */
export interface LocalInferenceMetrics {
  firstTokenMs?: number
  firstTextMs?: number
  prefillTokensPerSecond?: number
  decodeTokensPerSecond?: number
  inputTokens?: number
  outputTokens?: number
  activeBackend?: string
  fallbackReason?: string
  reusedConversation?: boolean
  speculativeDecoding?: boolean
  ipcTransport?: 'binder' | 'file'
  rustLocalIpc?: boolean
}

export interface LocalInferenceAdapter {
  isAvailable(modelId: string): Promise<boolean>
  checkAvailability?(modelId: string): Promise<{ available: boolean; reason?: string; runtime?: string }>
  stream(
    modelId: string,
    input: {
      messages: unknown[]
      tools?: unknown
      maxTokens?: number
      maxContextTokens?: number
      sessionId?: string
      enableThinking?: boolean
      ephemeral?: boolean
      signal?: AbortSignal
    }
  ): AsyncGenerator<
    | { type: 'text'; text: string }
    | { type: 'reasoning'; text: string }
    | { type: 'tool-call'; name: string; arguments: unknown; callId: string }
    | { type: 'status'; status: string }
    | { type: 'reset' }
    | ({ type: 'metrics' } & LocalInferenceMetrics)
  >
  prewarm?(modelId: string, options?: { maxContextTokens?: number }): Promise<void>
  unload?(modelId?: string): Promise<void>
  getDeviceRamBytes?(): Promise<number | undefined>
  repairToolCallOutput?(input: {
    rawOutput: string
    allowedTools?: string[]
    requestId?: string
    maxCalls?: number
  }): Promise<Array<{ name: string; arguments: Record<string, unknown>; callId: string }>>
}

export interface ModelDependencies {
  request: RequestAdapter
  storage: StorageAdapter
  sentry: SentryAdapter
  getRemoteConfig(): any
  oauth?: OAuthAdapter
  /** Official ChatGPT account transport, available only in the Android app. */
  chatGptAccount?: { fetch: typeof globalThis.fetch }
  /** Current platform type, used for OAuth auth resolution */
  platformType?: 'desktop' | 'web' | 'mobile'
  /** Native LiteRT-LM/llama.cpp adapter; absent for ordinary cloud providers. */
  localInference?: LocalInferenceAdapter
}
