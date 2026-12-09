import { Capacitor, registerPlugin } from '@capacitor/core'
import type { MemoryKind, MemorySensitivity } from '@shared/memory'

export interface RustEngineReadiness {
  storage: boolean
  net: boolean
  agent: boolean
  localIpc: boolean
}

export interface RustStorageStats {
  dbPath: string
  memoryCount: number
  ragDocumentCount: number
  ragChunkCount: number
  schemaVersion: number
}

export interface RustCoreStatus {
  loaded: boolean
  available: boolean
  version: string
  abiVersion: number
  initialized: boolean
  dbPath?: string
  engines: RustEngineReadiness
  proxyConfigured: boolean
  keystoreHostAttached: boolean
  deviceHostAttached: boolean
  localInferenceHostAttached: boolean
  storageStats?: RustStorageStats
  error?: string
}

export interface RustMemoryRecord {
  schemaVersion: number
  id: string
  kind: MemoryKind
  content: string
  sourceSessionId?: string
  sourceMessageId?: string
  confidence: number
  sensitivity: MemorySensitivity
  tags: string[]
  createdAt: number
  updatedAt: number
  expiresAt?: number | null
  userEdited: boolean
  embedding?: number[]
  category?: string
  importance?: number
}

export interface RustMemoryUpsertRequest {
  id?: string
  kind?: MemoryKind
  content: string
  sourceSessionId?: string
  sourceMessageId?: string
  confidence?: number
  sensitivity?: MemorySensitivity
  tags?: string[]
  createdAt?: number
  updatedAt?: number
  expiresAt?: number | null
  userEdited?: boolean
  embedding?: number[]
  category?: string
  importance?: number
  now?: number
}

export interface RustMemorySearchQuery {
  query: string
  limit?: number
  includeSensitive?: boolean
  kinds?: MemoryKind[]
  tags?: string[]
  category?: string
  minConfidence?: number
  minImportance?: number
  now?: number
  embedding?: number[]
}

export interface RustMemorySearchHit {
  item: RustMemoryRecord
  score: number
  lexicalScore: number
  vectorScore: number
  matchedTerms: string[]
}

export interface RustMemoryListRequest {
  limit?: number
  offset?: number
  includeSensitive?: boolean
  kinds?: MemoryKind[]
  tags?: string[]
  category?: string
  now?: number
}

export interface RustMemoryDeleteResult {
  deleted: boolean
  id: string
}

export interface RustMemoryGetRequest {
  id: string
}

export interface RustMemoryGetResult {
  found: boolean
  item?: RustMemoryRecord
}

export interface RustMemoryClearResult {
  cleared: number
}

export interface RustCancelRequestResult {
  cancelled: boolean
  requestId: string
}

export interface RustMemoryMigrateRequest {
  recordsJson: string
  replaceExisting?: boolean
}

export interface RustMemoryMigrateResult {
  imported: number
  skipped: number
  total: number
}

export interface RustRagDocumentInput {
  id?: string
  knowledgeBaseId: string
  title: string
  sourcePath?: string
  mimeType?: string
  content: string
  chunkSize?: number
  chunkOverlap?: number
  embeddings?: number[][]
  metadata?: Record<string, unknown>
  includeChunks?: boolean
}

export interface RustRagIndexedChunk {
  chunkId: string
  chunkIndex: number
  content: string
  charCount?: number
}

export interface RustRagDocumentSummary {
  id: string
  knowledgeBaseId: string
  title: string
  chunkCount: number
  charCount: number
  createdAt: number
  updatedAt: number
  chunks?: RustRagIndexedChunk[]
}

export interface RustRagChunkEmbeddingEntry {
  chunkId: string
  embedding: number[]
}

export interface RustRagUpdateChunkEmbeddingsRequest {
  documentId: string
  embeddings: RustRagChunkEmbeddingEntry[]
}

export interface RustRagUpdateChunkEmbeddingsResult {
  documentId: string
  updated: number
}

export interface RustRagChunkSelector {
  documentId: string
  chunkIndex: number
}

export interface RustRagGetChunksRequest {
  knowledgeBaseId?: string
  selectors: RustRagChunkSelector[]
}

export interface RustRagStoredChunk {
  chunkId: string
  documentId: string
  documentTitle?: string
  chunkIndex: number
  content: string
}

export interface RustRagSearchQuery {
  knowledgeBaseId?: string
  query: string
  limit?: number
  embedding?: number[]
  minScore?: number
}

export interface RustRagSearchHit {
  documentId: string
  knowledgeBaseId: string
  documentTitle: string
  chunkId: string
  chunkIndex: number
  content: string
  score: number
  lexicalScore: number
  vectorScore: number
  metadata?: Record<string, unknown>
}

export interface RustRagDeleteDocumentResult {
  deleted: boolean
  documentId: string
  deletedChunks: number
}

export interface RustDocumentExtractRequest {
  fileName: string
  mimeType?: string
  bytesBase64?: string
  filePath?: string
  maxChars?: number
}

export interface RustDocumentExtractResult {
  text: string
  format: string
  charCount: number
  truncated: boolean
  warnings: string[]
  fallbackRequired: boolean
  metadata: Record<string, unknown>
}

export interface RustTokenEstimateRequest {
  text: string
  model?: string
}

export interface RustTokenEstimateResult {
  tokens: number
  chars: number
  cjkChars: number
  asciiWords: number
  model?: string
}

export interface RustSsrfPolicy {
  allowLocalhost?: boolean
  allowPrivateLan?: boolean
  allowHttp?: boolean
  allowedHosts?: string[]
}

export interface RustSsrfCheckRequest {
  url: string
  policy?: RustSsrfPolicy
}

export interface RustSsrfCheckResult {
  allowed: boolean
  normalizedUrl?: string
  host?: string
  reason?: string
  code?: string
}

export type RustOAuthMode = 'chatgpt' | 'codex'

export interface RustOAuthPrepareRequest {
  mode?: RustOAuthMode
  port?: number
  hostId?: string
  issuedClientId?: string
  requestConsent?: boolean
}

export interface RustOAuthPreparedAttempt {
  mode: RustOAuthMode
  authorizeUrl: string
  redirectUri: string
  state: string
  nonce?: string
  verifier: string
  challenge: string
  issuedClientId?: string
  tokenEndpoint: string
}

export interface RustOAuthParseCallbackRequest {
  mode?: RustOAuthMode
  input: string
  expectedRedirectUri: string
  expectedState: string
  pasted?: boolean
}

export interface RustOAuthParsedCallback {
  code?: string
  state?: string
  clientId?: string
  denied: boolean
  error?: string
  errorDescription?: string
}

export interface RustOAuthRefreshRequest {
  mode?: RustOAuthMode
  refreshToken: string
  clientId?: string
  failedAccessToken?: string
  proxyUrl?: string
}

export interface RustOAuthTokenSet {
  accessToken: string
  refreshToken?: string
  idToken?: string
  tokenType: string
  expiresAtMs?: number
  scope?: string
  accountId?: string
  planType?: string
  email?: string
}

export interface RustCodexNormalizeRequest {
  body: Record<string, unknown>
  accessToken?: string
  accountId?: string
  sessionId?: string
  conversationId?: string
  defaultInstructions?: string
}

export interface RustCodexNormalizedRequest {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
  strippedFields: string[]
  fallbackModels: string[]
}

export interface RustHttpRequestSpec {
  requestId?: string
  method?: string
  url: string
  headers?: Record<string, string>
  body?: string
  bodyBase64?: string
  timeoutMs?: number
  proxyUrl?: string
  ssrfPolicy?: RustSsrfPolicy
  maxResponseBytes?: number
  followRedirects?: boolean
}

export interface RustHttpResponseData {
  status: number
  url: string
  headers: Record<string, string>
  body: string
  bodyBase64?: string
  isBinary: boolean
  elapsedMs: number
}

export type RustToolRiskTier = 'readOnly' | 'workspaceWrite' | 'externalNetwork' | 'privilegedDevice'

export interface RustToolPolicyEvalRequest {
  conversationId: string
  toolName: string
  arguments?: Record<string, unknown>
  riskTier?: RustToolRiskTier
  headless?: boolean
  internalToolsEnabled?: boolean
}

export interface RustToolPolicyEvalResult {
  allowed: boolean
  requiresApproval: boolean
  foregroundRequired: boolean
  riskTier: RustToolRiskTier
  reason?: string
  approvalKey: string
}

export interface RustMcpServerConfig {
  url: string
  headers?: Record<string, string>
  timeoutMs?: number
  proxyUrl?: string
  ssrfPolicy?: RustSsrfPolicy
  sessionId?: string
}

export interface RustMcpListToolsRequest {
  requestId?: string
  server: RustMcpServerConfig
}

export interface RustMcpToolInfo {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface RustMcpListToolsResult {
  sessionId?: string
  tools: RustMcpToolInfo[]
}

export interface RustMcpCallToolRequest {
  requestId?: string
  server: RustMcpServerConfig
  toolName: string
  arguments?: Record<string, unknown>
}

export interface RustMcpCallToolResult {
  sessionId?: string
  isError: boolean
  content: unknown
  text: string
}

export type RustProviderKind =
  | 'openaiChat'
  | 'openaiResponses'
  | 'codexResponses'
  | 'anthropic'
  | 'gemini'
  | 'local'

export interface RustHeadlessRunRequest {
  executionId: string
  conversationId?: string
  workspaceDir?: string
  prompt: string
  systemPrompt?: string
  provider?: RustProviderKind
  apiHost?: string
  apiKey?: string
  model: string
  headers?: Record<string, string>
  proxyUrl?: string
  reasoningStrength?: string
  internalTools?: boolean
  memoryEnabled?: boolean
  memoryDbPath?: string
  mcpServers?: RustMcpServerConfig[]
  ssrfPolicy?: RustSsrfPolicy
}

export interface RustHeadlessRunResult {
  text: string
  steps: number
  toolCallsExecuted: number
  messages: Array<{
    role: string
    content: string
    name?: string
    toolCallId?: string
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
  }>
  stopReason: string
  usage: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
  }
}

export interface RustLocalChatMessage {
  role: string
  content: string
  name?: string
  toolCallId?: string
}

export interface RustLocalToolSpec {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface RustLocalPromptStabilizeRequest {
  messages: RustLocalChatMessage[]
  tools?: RustLocalToolSpec[]
  modelFamily?: string
  maxSystemChars?: number
  maxContextChars?: number
  maxTools?: number
  suppressThinking?: boolean
}

export interface RustLocalPromptStabilizeResult {
  messages: RustLocalChatMessage[]
  systemPrompt: string
  turn1Hash: string
  toolsSignature: string
  pinnedToolNames: string[]
  extractedMemoryContext?: string
  trimmedMessageCount: number
  estimatedTokens: number
}

export interface RustLocalToolRepairRequest {
  rawOutput: string
  allowedTools?: string[]
  requestId?: string
  maxCalls?: number
}

export type RustLocalParsedEvent =
  | { type: 'text'; text: string }
  | { type: 'toolCall'; callId: string; name: string; arguments: Record<string, unknown>; repaired: boolean }

export interface RustLocalToolRepairResult {
  events: RustLocalParsedEvent[]
  repairedCount: number
  droppedCount: number
  safePrefixLen: number
}

export interface YachiyoRustCorePlugin {
  status(): Promise<RustCoreStatus>
  setProxy(options?: { proxyUrl?: string | null }): Promise<{ proxyConfigured?: boolean; proxyUrl?: string | null }>
  cancelRequest(request: { requestId: string }): Promise<RustCancelRequestResult>
  memoryGet(request: RustMemoryGetRequest): Promise<RustMemoryGetResult>
  memoryClear(): Promise<RustMemoryClearResult>
  memoryUpsert(request: RustMemoryUpsertRequest): Promise<RustMemoryRecord>
  memorySearch(query: RustMemorySearchQuery): Promise<{ hits: RustMemorySearchHit[] }>
  memoryDelete(request: { id: string }): Promise<RustMemoryDeleteResult>
  memoryList(request?: RustMemoryListRequest): Promise<{ items: RustMemoryRecord[] }>
  memoryMigrateJson(request: RustMemoryMigrateRequest): Promise<RustMemoryMigrateResult>
  ragIndexDocument(input: RustRagDocumentInput): Promise<RustRagDocumentSummary>
  ragUpdateChunkEmbeddings(request: RustRagUpdateChunkEmbeddingsRequest): Promise<RustRagUpdateChunkEmbeddingsResult>
  ragGetChunks(request: RustRagGetChunksRequest): Promise<{ items: RustRagStoredChunk[] }>
  ragSearch(query: RustRagSearchQuery): Promise<{ hits: RustRagSearchHit[] }>
  ragDeleteDocument(request: { documentId: string }): Promise<RustRagDeleteDocumentResult>
  extractDocumentText(request: RustDocumentExtractRequest): Promise<RustDocumentExtractResult>
  estimateTokens(request: RustTokenEstimateRequest): Promise<RustTokenEstimateResult>
  validateUrlSsrf(request: RustSsrfCheckRequest): Promise<RustSsrfCheckResult>
  oauthPrepareCodex(request?: RustOAuthPrepareRequest): Promise<RustOAuthPreparedAttempt>
  oauthParseCallback(request: RustOAuthParseCallbackRequest): Promise<RustOAuthParsedCallback>
  oauthRefresh(request: RustOAuthRefreshRequest): Promise<RustOAuthTokenSet>
  codexNormalizeRequest(request: RustCodexNormalizeRequest): Promise<RustCodexNormalizedRequest>
  httpRequest(request: RustHttpRequestSpec): Promise<RustHttpResponseData>
  agentEvaluateToolPolicy(request: RustToolPolicyEvalRequest): Promise<RustToolPolicyEvalResult>
  agentRunHeadless(request: RustHeadlessRunRequest): Promise<RustHeadlessRunResult>
  mcpListTools(request: RustMcpListToolsRequest): Promise<RustMcpListToolsResult>
  mcpCallTool(request: RustMcpCallToolRequest): Promise<RustMcpCallToolResult>
  localStabilizePrompt(request: RustLocalPromptStabilizeRequest): Promise<RustLocalPromptStabilizeResult>
  localRepairToolCalls(request: RustLocalToolRepairRequest): Promise<RustLocalToolRepairResult>
}

export const yachiyoRustCoreNative = registerPlugin<YachiyoRustCorePlugin>('YachiyoRustCore')

export const UNAVAILABLE_RUST_CORE_STATUS: RustCoreStatus = {
  loaded: false,
  available: false,
  version: '',
  abiVersion: 0,
  initialized: false,
  engines: {
    storage: false,
    net: false,
    agent: false,
    localIpc: false,
  },
  proxyConfigured: false,
  keystoreHostAttached: false,
  deviceHostAttached: false,
  localInferenceHostAttached: false,
}

/**
 * Unready status states (plugin still warming up, Direct Boot locked keystore, or transient
 * bridge error) are cached for at most 3 s so the UI self-heals automatically once unlocked
 * without spamming JNI on rapid back-to-back probes.
 */
export const UNREADY_RUST_CORE_STATUS_TTL_MS = 3_000

let cachedStatus: RustCoreStatus | null = null
let cachedStatusExpiresAt: number | null = null
let pendingStatusPromise: Promise<RustCoreStatus> | null = null

function isFullyReadyStatus(status: RustCoreStatus): boolean {
  return status.loaded && status.available && status.initialized && status.keystoreHostAttached
}

function normalizeRustCoreStatus(raw: Partial<RustCoreStatus> | null | undefined): RustCoreStatus {
  if (!raw || typeof raw !== 'object') return UNAVAILABLE_RUST_CORE_STATUS
  const loaded = raw.loaded === true
  const available = raw.available === true && loaded
  const engines = raw.engines
  return {
    loaded,
    available,
    version: typeof raw.version === 'string' ? raw.version : '',
    abiVersion: typeof raw.abiVersion === 'number' ? raw.abiVersion : 0,
    initialized: raw.initialized === true && available,
    dbPath: typeof raw.dbPath === 'string' ? raw.dbPath : undefined,
    engines: {
      storage: Boolean(engines?.storage && available),
      net: Boolean(engines?.net && available),
      agent: Boolean(engines?.agent && available),
      localIpc: Boolean(engines?.localIpc && available),
    },
    proxyConfigured: raw.proxyConfigured === true,
    keystoreHostAttached: raw.keystoreHostAttached === true,
    deviceHostAttached: raw.deviceHostAttached === true,
    localInferenceHostAttached: raw.localInferenceHostAttached === true,
    storageStats: raw.storageStats,
    error: typeof raw.error === 'string' ? raw.error : undefined,
  }
}

export function resetRustCoreStatusCache(): void {
  cachedStatus = null
  cachedStatusExpiresAt = null
  pendingStatusPromise = null
}

export async function getRustCoreStatus(options: { forceRefresh?: boolean } = {}): Promise<RustCoreStatus> {
  if (!Capacitor.isNativePlatform()) {
    return UNAVAILABLE_RUST_CORE_STATUS
  }
  if (!options.forceRefresh && cachedStatus) {
    if (cachedStatusExpiresAt === null || Date.now() < cachedStatusExpiresAt) {
      return cachedStatus
    }
  }
  if (!options.forceRefresh && pendingStatusPromise) {
    return pendingStatusPromise
  }
  let probe: Promise<RustCoreStatus> | null = null
  probe = (async () => {
    try {
      const raw = await yachiyoRustCoreNative.status()
      const normalized = normalizeRustCoreStatus(raw)
      cachedStatus = normalized
      cachedStatusExpiresAt = isFullyReadyStatus(normalized)
        ? null
        : Date.now() + UNREADY_RUST_CORE_STATUS_TTL_MS
      return normalized
    } catch {
      cachedStatus = UNAVAILABLE_RUST_CORE_STATUS
      cachedStatusExpiresAt = Date.now() + UNREADY_RUST_CORE_STATUS_TTL_MS
      return UNAVAILABLE_RUST_CORE_STATUS
    } finally {
      if (pendingStatusPromise === probe) {
        pendingStatusPromise = null
      }
    }
  })()
  pendingStatusPromise = probe
  return probe
}

export async function isRustCoreAvailable(engine?: keyof RustEngineReadiness): Promise<boolean> {
  const status = await getRustCoreStatus()
  if (!status.loaded || !status.available || !status.initialized) return false
  return engine ? status.engines[engine] === true : true
}
