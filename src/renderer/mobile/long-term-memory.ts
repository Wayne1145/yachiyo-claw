import { v4 as uuidv4 } from 'uuid'
import { Capacitor } from '@capacitor/core'
import { encryptMobileProtectedValue, decryptMobileProtectedValue } from '@/platform/native/yachiyo_secure_storage'
import { readNativeMemoryBlob, removeNativeMemoryBlob, writeNativeMemoryBlob } from '@/platform/native/yachiyo_memory'
import {
  getRustCoreStatus,
  yachiyoRustCoreNative,
  type RustMemoryRecord,
} from '@/platform/native/yachiyo_rust_core'
import platform from '@/platform'
import {
  MemoryItemSchema,
  MemoryQuerySchema,
  type MemoryItem,
  type MemoryKind,
  type MemoryQueryInput,
  type MemorySearchResult,
  type MemorySensitivity,
} from '@shared/memory'

const STORAGE_KEY = 'yachiyo-long-term-memory-v1'
const SECRET_PATTERNS = [
  /(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|passwd|secret)\s*[:=]/i,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\b\d{6,8}\b/,
]

export interface MemoryBlobStorage {
  getStoreBlob(key: string): Promise<string | null>
  setStoreBlob(key: string, value: string): Promise<void>
  delStoreBlob(key: string): Promise<void>
}

export interface MemoryCrypto {
  encrypt(value: string): Promise<string>
  decrypt(value: string): Promise<string>
}

export interface MemoryCandidate {
  content: string
  kind?: MemoryKind
  confidence?: number
  sensitivity?: MemorySensitivity
  tags?: string[]
  sourceSessionId?: string
  sourceMessageId?: string
  expiresAt?: number | null
}

class NativeMemoryBlobStorage implements MemoryBlobStorage {
  private readonly nativeKey: string

  constructor(private readonly fallback: MemoryBlobStorage, storageKey: string) {
    const suffix = storageKey.replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 96)
    this.nativeKey = `memory:${suffix}`
  }

  async getStoreBlob(_key: string): Promise<string | null> {
    const native = await readNativeMemoryBlob(this.nativeKey)
    if (native.found && typeof native.value === 'string') return native.value
    // One-time migration of the encrypted WebView blob. Native storage remains
    // the only write target after this read succeeds.
    const legacy = await this.fallback.getStoreBlob(_key)
    if (legacy) {
      await writeNativeMemoryBlob(this.nativeKey, legacy)
      await this.fallback.delStoreBlob(_key)
    }
    return legacy
  }

  async setStoreBlob(_key: string, value: string): Promise<void> {
    await writeNativeMemoryBlob(this.nativeKey, value)
  }

  async delStoreBlob(key: string): Promise<void> {
    await removeNativeMemoryBlob(this.nativeKey)
    await this.fallback.delStoreBlob(key)
  }
}

const CJK_RUN_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu

function normalizeTerms(value: string): string[] {
  const terms = new Set<string>()
  for (const raw of value.toLocaleLowerCase().split(/[^\p{L}\p{N}_-]+/u)) {
    const term = raw.trim()
    if (term.length < 2) continue
    terms.add(term)
    for (const match of term.matchAll(CJK_RUN_PATTERN)) {
      const run = match[0]
      if (run.length < 2) continue
      for (let index = 0; index < run.length - 1; index += 1) {
        terms.add(run.slice(index, index + 2))
      }
    }
  }
  return Array.from(terms)
}

function cosineSimilarity(left: number[], right: number[]): number {
  if (left.length === 0 || left.length !== right.length) return 0
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index]
    leftNorm += left[index] * left[index]
    rightNorm += right[index] * right[index]
  }
  if (leftNorm === 0 || rightNorm === 0) return 0
  return dot / Math.sqrt(leftNorm * rightNorm)
}

function containsSecret(value: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(value))
}

function parseRecords(value: string | null): MemoryItem[] {
  if (!value) return []
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map((item) => MemoryItemSchema.safeParse(item))
      .filter((result): result is { success: true; data: MemoryItem } => result.success)
      .map((result) => result.data)
  } catch {
    return []
  }
}

function toMemoryItem(raw: RustMemoryRecord): MemoryItem | null {
  const parsed = MemoryItemSchema.safeParse({
    ...raw,
    schemaVersion: raw.schemaVersion ?? 1,
    expiresAt: raw.expiresAt ?? null,
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    userEdited: Boolean(raw.userEdited),
  })
  return parsed.success ? parsed.data : null
}

const RUST_MEMORY_LIST_PAGE_SIZE = 1000
const RUST_MEMORY_LIST_MAX_PAGES = 50

function parseLegacyRecordsStrict(value: string | null): { valid: boolean; records: MemoryItem[] } {
  if (value === null) return { valid: false, records: [] }
  const trimmed = value.trim()
  if (!trimmed) return { valid: false, records: [] }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!Array.isArray(parsed)) return { valid: false, records: [] }
    const records = parsed
      .map((item) => MemoryItemSchema.safeParse(item))
      .filter((result): result is { success: true; data: MemoryItem } => result.success)
      .map((result) => result.data)
    return { valid: true, records }
  } catch {
    return { valid: false, records: [] }
  }
}

/**
 * Local-first memory store. Android callers prefer the unified Keystore-encrypted Rust Core
 * SQLite+FTS5+vector engine (with verified one-time lossless migration from encrypted legacy blobs),
 * falling back seamlessly to the Keystore-backed encrypted blob adapter ONLY when Rust encrypted
 * storage is unavailable. Once migrated, writes never split-brain back into the legacy blob store.
 */
export class LongTermMemoryService {
  private mutationQueue: Promise<void> = Promise.resolve()
  private readonly useRustCore: boolean
  private rustMigrationDone = false
  private rustMigrationPromise: Promise<boolean> | null = null

  constructor(
    private readonly storage: MemoryBlobStorage,
    private readonly crypto: MemoryCrypto,
    private readonly storageKey = STORAGE_KEY,
    options: { useRustCore?: boolean } = {}
  ) {
    this.useRustCore = options.useRustCore === true
  }

  private async isEncryptedRustStorageReady(): Promise<boolean> {
    if (!this.useRustCore) return false
    const status = await getRustCoreStatus()
    return (
      status.loaded &&
      status.available &&
      status.initialized &&
      status.engines.storage === true &&
      status.keystoreHostAttached === true
    )
  }

  private async ensureRustCoreReady(): Promise<boolean> {
    if (!(await this.isEncryptedRustStorageReady())) return false
    if (this.rustMigrationDone) return true
    if (this.rustMigrationPromise) return this.rustMigrationPromise
    let migration: Promise<boolean> | null = null
    migration = (async () => {
      try {
        const legacyEnvelope = await this.storage.getStoreBlob(this.storageKey)
        if (legacyEnvelope) {
          // Never delete the encrypted legacy Keystore backup if decrypt fails or produces malformed JSON.
          const decrypted = await this.crypto.decrypt(legacyEnvelope).catch(() => null)
          const parsed = parseLegacyRecordsStrict(decrypted)
          if (!parsed.valid) {
            return false
          }
          if (parsed.records.length > 0) {
            const migrated = await yachiyoRustCoreNative.memoryMigrateJson({
              recordsJson: JSON.stringify(parsed.records),
              replaceExisting: false,
            })
            if (
              !migrated ||
              typeof migrated.imported !== 'number' ||
              typeof migrated.skipped !== 'number' ||
              migrated.imported + migrated.skipped < parsed.records.length
            ) {
              return false
            }
            // Verify encrypted readback from Rust storage before removing the legacy Keystore backup.
            const probe = parsed.records[0]
            if (typeof yachiyoRustCoreNative.memoryGet === 'function') {
              const verification = await yachiyoRustCoreNative.memoryGet({ id: probe.id })
              if (!verification?.found || verification.item?.content !== probe.content) {
                return false
              }
            }
          }
          await this.storage.delStoreBlob(this.storageKey).catch(() => undefined)
        }
        this.rustMigrationDone = true
        return true
      } catch {
        return false
      } finally {
        if (this.rustMigrationPromise === migration) {
          this.rustMigrationPromise = null
        }
      }
    })()
    this.rustMigrationPromise = migration
    return migration
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(operation, operation)
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async read(): Promise<MemoryItem[]> {
    const envelope = await this.storage.getStoreBlob(this.storageKey)
    if (!envelope) return []
    try {
      return parseRecords(await this.crypto.decrypt(envelope))
    } catch {
      return []
    }
  }

  private async write(records: MemoryItem[]): Promise<void> {
    if (records.length === 0) {
      await this.storage.delStoreBlob(this.storageKey)
      return
    }
    const payload = JSON.stringify(records.map((record) => MemoryItemSchema.parse(record)))
    await this.storage.setStoreBlob(this.storageKey, await this.crypto.encrypt(payload))
  }

  async list(options: { includeSensitive?: boolean; now?: number } = {}): Promise<MemoryItem[]> {
    const now = options.now ?? Date.now()
    if (await this.ensureRustCoreReady()) {
      try {
        const collected: MemoryItem[] = []
        for (let page = 0; page < RUST_MEMORY_LIST_MAX_PAGES; page += 1) {
          const response = await yachiyoRustCoreNative.memoryList({
            limit: RUST_MEMORY_LIST_PAGE_SIZE,
            offset: page * RUST_MEMORY_LIST_PAGE_SIZE,
            includeSensitive: options.includeSensitive === true,
            now,
          })
          const batch = Array.isArray(response?.items) ? response.items : []
          for (const raw of batch) {
            const parsed = toMemoryItem(raw)
            if (
              parsed &&
              (options.includeSensitive || parsed.sensitivity !== 'sensitive') &&
              (parsed.expiresAt === null || parsed.expiresAt > now)
            ) {
              collected.push(parsed)
            }
          }
          if (batch.length < RUST_MEMORY_LIST_PAGE_SIZE) {
            break
          }
        }
        return collected
      } catch (error) {
        if (this.rustMigrationDone) throw error
      }
    }
    const records = await this.read()
    return records.filter(
      (record) =>
        (options.includeSensitive || record.sensitivity !== 'sensitive') &&
        (record.expiresAt === null || record.expiresAt > now)
    )
  }

  async saveCandidate(candidate: MemoryCandidate, now = Date.now()): Promise<MemoryItem | null> {
    const content = candidate.content.trim()
    if (!content || content.length > 8_000 || containsSecret(content)) return null
    const sensitivity = candidate.sensitivity ?? 'private'
    if (sensitivity === 'sensitive') return null
    const kind = candidate.kind ?? 'fact'
    const confidence = Math.min(1, Math.max(0, candidate.confidence ?? 0.7))
    const tags = Array.from(new Set((candidate.tags ?? []).map((tag) => tag.trim()).filter(Boolean))).slice(0, 32)
    const expiresAt = candidate.expiresAt ?? null
    return this.enqueue(async () => {
      if (await this.ensureRustCoreReady()) {
        try {
          // Intentionally omit `id` so Rust Core deduplicates by normalized content hash instead of
          // inserting a duplicate row under a fresh client-generated UUID.
          const saved = await yachiyoRustCoreNative.memoryUpsert({
            kind,
            content,
            sourceSessionId: candidate.sourceSessionId,
            sourceMessageId: candidate.sourceMessageId,
            confidence,
            sensitivity,
            tags,
            createdAt: now,
            updatedAt: now,
            expiresAt,
            userEdited: false,
            now,
          })
          const parsed = toMemoryItem(saved)
          if (parsed) return parsed
          throw new Error('memory_rust_upsert_invalid_response')
        } catch (error) {
          // Never write back to the stale legacy JS blob after encrypted Rust migration completed.
          if (this.rustMigrationDone) throw error
        }
      }
      const record: MemoryItem = {
        schemaVersion: 1,
        id: uuidv4(),
        kind,
        content,
        sourceSessionId: candidate.sourceSessionId,
        sourceMessageId: candidate.sourceMessageId,
        confidence,
        sensitivity,
        tags,
        createdAt: now,
        updatedAt: now,
        expiresAt,
        userEdited: false,
      }
      const records = await this.read()
      const duplicate = records.find((item) => item.content.toLocaleLowerCase() === content.toLocaleLowerCase())
      if (duplicate) return duplicate
      records.push(record)
      await this.write(records)
      return record
    })
  }

  async update(id: string, patch: Partial<Pick<MemoryItem, 'content' | 'kind' | 'tags' | 'expiresAt'>>): Promise<MemoryItem | null> {
    return this.enqueue(async () => {
      if (await this.ensureRustCoreReady()) {
        try {
          const lookup = await yachiyoRustCoreNative.memoryGet({ id })
          const existing = lookup?.found && lookup.item ? toMemoryItem(lookup.item) : null
          if (!existing) return null
          const nextContent = patch.content?.trim() ?? existing.content
          if (!nextContent || containsSecret(nextContent)) throw new Error('memory_content_rejected')
          const nextTags = patch.tags
            ? Array.from(new Set(patch.tags.map((tag) => tag.trim()).filter(Boolean))).slice(0, 32)
            : existing.tags
          const updatedAt = Date.now()
          const saved = await yachiyoRustCoreNative.memoryUpsert({
            id: existing.id,
            kind: patch.kind ?? existing.kind,
            content: nextContent,
            sourceSessionId: existing.sourceSessionId,
            sourceMessageId: existing.sourceMessageId,
            confidence: existing.confidence,
            sensitivity: existing.sensitivity,
            tags: nextTags,
            createdAt: existing.createdAt,
            updatedAt,
            expiresAt: patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt,
            userEdited: true,
            now: updatedAt,
          })
          const parsed = toMemoryItem(saved)
          if (parsed) return parsed
          throw new Error('memory_rust_update_invalid_response')
        } catch (error) {
          if (error instanceof Error && error.message === 'memory_content_rejected') throw error
          if (this.rustMigrationDone) throw error
        }
      }
      const records = await this.read()
      const index = records.findIndex((item) => item.id === id)
      if (index < 0) return null
      const nextContent = patch.content?.trim() ?? records[index].content
      if (!nextContent || containsSecret(nextContent)) throw new Error('memory_content_rejected')
      const updated: MemoryItem = {
        ...records[index],
        ...patch,
        content: nextContent,
        tags: patch.tags ? Array.from(new Set(patch.tags.map((tag) => tag.trim()).filter(Boolean))).slice(0, 32) : records[index].tags,
        updatedAt: Date.now(),
        userEdited: true,
      }
      records[index] = MemoryItemSchema.parse(updated)
      await this.write(records)
      return records[index]
    })
  }

  async remove(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      if (await this.ensureRustCoreReady()) {
        try {
          const result = await yachiyoRustCoreNative.memoryDelete({ id })
          return Boolean(result?.deleted)
        } catch (error) {
          if (this.rustMigrationDone) throw error
        }
      }
      const records = await this.read()
      const next = records.filter((item) => item.id !== id)
      if (next.length === records.length) return false
      await this.write(next)
      return true
    })
  }

  async clear(): Promise<void> {
    await this.enqueue(async () => {
      if (await this.ensureRustCoreReady()) {
        await yachiyoRustCoreNative.memoryClear()
      }
      await this.storage.delStoreBlob(this.storageKey)
    })
  }

  async search(input: MemoryQueryInput): Promise<MemorySearchResult[]> {
    const query = MemoryQuerySchema.parse(input)
    if (await this.ensureRustCoreReady()) {
      try {
        const response = await yachiyoRustCoreNative.memorySearch({
          query: query.query,
          limit: query.limit,
          includeSensitive: query.includeSensitive,
          now: query.now ?? Date.now(),
          embedding: query.embedding,
        })
        const hits = Array.isArray(response?.hits) ? response.hits : []
        return hits
          .map((hit) => {
            const item = toMemoryItem(hit.item)
            if (!item) return null
            return {
              item,
              matchedTerms: Array.isArray(hit.matchedTerms) ? hit.matchedTerms : [],
              score: Math.min(1, Math.max(0, Number(hit.score) || 0)),
            } satisfies MemorySearchResult
          })
          .filter((entry): entry is MemorySearchResult => entry !== null)
      } catch (error) {
        if (this.rustMigrationDone) throw error
      }
    }
    const queryTerms = normalizeTerms(query.query)
    const records = await this.list({ includeSensitive: query.includeSensitive, now: query.now })
    return records
      .map((item) => {
        const contentTerms = new Set(normalizeTerms(item.content))
        const matchedTerms = queryTerms.filter((term) => contentTerms.has(term))
        const lexicalScore = queryTerms.length ? matchedTerms.length / queryTerms.length : 0
        const vectorScore = query.embedding && item.embedding ? Math.max(0, cosineSimilarity(query.embedding, item.embedding)) : 0
        return { item, matchedTerms, score: Math.min(1, lexicalScore * 0.7 + vectorScore * 0.3) }
      })
      .filter((result) => result.score > 0)
      .sort((left, right) => right.score - left.score || right.item.updatedAt - left.item.updatedAt)
      .slice(0, query.limit)
  }
}

let cachedDefaultMemoryService: { key: string; service: LongTermMemoryService } | null = null

export function createDefaultLongTermMemoryService(): LongTermMemoryService {
  const storageKey = STORAGE_KEY
  const isNative = platform.type === 'mobile' && Capacitor.isNativePlatform()
  const cacheKey = `${platform.type}:${isNative ? 'native' : 'web'}:${storageKey}`
  if (cachedDefaultMemoryService?.key === cacheKey) {
    return cachedDefaultMemoryService.service
  }
  const storage: MemoryBlobStorage = isNative ? new NativeMemoryBlobStorage(platform, storageKey) : platform
  const crypto: MemoryCrypto = {
    encrypt: async (value) => (platform.type === 'mobile' ? encryptMobileProtectedValue(value) : value),
    decrypt: async (value) => (platform.type === 'mobile' ? decryptMobileProtectedValue(value) : value),
  }
  const service = new LongTermMemoryService(storage, crypto, storageKey, { useRustCore: isNative })
  cachedDefaultMemoryService = { key: cacheKey, service }
  return service
}

export { containsSecret as isSensitiveMemoryContent }
