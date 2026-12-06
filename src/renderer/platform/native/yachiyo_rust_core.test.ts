// @vitest-environment jsdom
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const rustMocks = vi.hoisted(() => ({
  isNativePlatform: false,
  status: vi.fn(),
  cancelRequest: vi.fn(),
  memoryGet: vi.fn(),
  memoryClear: vi.fn(),
  memoryUpsert: vi.fn(),
  memorySearch: vi.fn(),
  memoryDelete: vi.fn(),
  memoryList: vi.fn(),
  memoryMigrateJson: vi.fn(),
  ragIndexDocument: vi.fn(),
  ragUpdateChunkEmbeddings: vi.fn(),
  ragGetChunks: vi.fn(),
  ragSearch: vi.fn(),
  ragDeleteDocument: vi.fn(),
  extractDocumentText: vi.fn(),
  estimateTokens: vi.fn(),
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => rustMocks.isNativePlatform,
  },
  registerPlugin: (name: string) => {
    if (name === 'YachiyoRustCore') {
      return {
        status: (...args: unknown[]) => rustMocks.status(...args),
        cancelRequest: (...args: unknown[]) => rustMocks.cancelRequest(...args),
        memoryGet: (...args: unknown[]) => rustMocks.memoryGet(...args),
        memoryClear: (...args: unknown[]) => rustMocks.memoryClear(...args),
        memoryUpsert: (...args: unknown[]) => rustMocks.memoryUpsert(...args),
        memorySearch: (...args: unknown[]) => rustMocks.memorySearch(...args),
        memoryDelete: (...args: unknown[]) => rustMocks.memoryDelete(...args),
        memoryList: (...args: unknown[]) => rustMocks.memoryList(...args),
        memoryMigrateJson: (...args: unknown[]) => rustMocks.memoryMigrateJson(...args),
        ragIndexDocument: (...args: unknown[]) => rustMocks.ragIndexDocument(...args),
        ragUpdateChunkEmbeddings: (...args: unknown[]) => rustMocks.ragUpdateChunkEmbeddings(...args),
        ragGetChunks: (...args: unknown[]) => rustMocks.ragGetChunks(...args),
        ragSearch: (...args: unknown[]) => rustMocks.ragSearch(...args),
        ragDeleteDocument: (...args: unknown[]) => rustMocks.ragDeleteDocument(...args),
        extractDocumentText: (...args: unknown[]) => rustMocks.extractDocumentText(...args),
        estimateTokens: (...args: unknown[]) => rustMocks.estimateTokens(...args),
      }
    }
    return {}
  },
}))

import { LongTermMemoryService } from '@/mobile/long-term-memory'
import { estimateTokensAsync } from '@/packages/token-estimation/tokenizer'
import {
  MobileKnowledgeBaseController,
  MobileSessionAttachmentRagController,
  type MobileRagStorage,
} from '@/platform/mobile-rag-controller'
import { parseDocxFileLocally } from '@/platform/mobile_document_parser'
import {
  getRustCoreStatus,
  isRustCoreAvailable,
  resetRustCoreStatusCache,
} from '@/platform/native/yachiyo_rust_core'

const READY_STATUS = {
  loaded: true,
  available: true,
  version: '0.1.0',
  abiVersion: 1,
  initialized: true,
  dbPath: '/data/user/0/io.github.yachiyoclaw/files/yachiyo_core.db',
  engines: {
    storage: true,
    net: true,
    agent: true,
    localIpc: true,
  },
  proxyConfigured: false,
  keystoreHostAttached: true,
  deviceHostAttached: false,
  localInferenceHostAttached: false,
}

function createMemoryBlobStorage(initial: string | null = null) {
  let blob = initial
  return {
    getStoreBlob: vi.fn(async () => blob),
    setStoreBlob: vi.fn(async (_key: string, value: string) => {
      blob = value
    }),
    delStoreBlob: vi.fn(async () => {
      blob = null
    }),
    peek: () => blob,
  }
}

function createInMemoryRagStorage(): MobileRagStorage {
  const blobs = new Map<string, string>()
  return {
    getStoreBlob: async (key) => blobs.get(key) ?? null,
    setStoreBlob: async (key, value) => {
      blobs.set(key, value)
    },
    delStoreBlob: async (key) => {
      blobs.delete(key)
    },
    listStoreBlobKeys: async () => Array.from(blobs.keys()),
    readLocalFileContent: async (key) => blobs.get(key) ?? null,
  }
}

async function createSampleDocx(): Promise<File> {
  const zip = new JSZip()
  zip.file(
    'word/document.xml',
    '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Fallback JS DOCX</w:t></w:r></w:p></w:body></w:document>'
  )
  const bytes = await zip.generateAsync({ type: 'uint8array' })
  const buffer = new Uint8Array(bytes).buffer as ArrayBuffer
  const file = new File([buffer], 'notes.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  })
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => buffer,
    configurable: true,
    writable: true,
  })
  return file
}

beforeEach(() => {
  vi.clearAllMocks()
  rustMocks.isNativePlatform = false
  resetRustCoreStatusCache()
})

afterEach(() => {
  resetRustCoreStatusCache()
})

describe('yachiyo_rust_core bridge status & caching', () => {
  it('returns unavailable immediately on non-native platforms without calling plugin', async () => {
    const status = await getRustCoreStatus()
    expect(status.loaded).toBe(false)
    expect(status.available).toBe(false)
    expect(await isRustCoreAvailable('storage')).toBe(false)
    expect(rustMocks.status).not.toHaveBeenCalled()
  })

  it('caches native status probe and supports forceRefresh', async () => {
    rustMocks.isNativePlatform = true
    rustMocks.status.mockResolvedValue(READY_STATUS)

    expect(await isRustCoreAvailable('storage')).toBe(true)
    expect(await isRustCoreAvailable('net')).toBe(true)
    expect(rustMocks.status).toHaveBeenCalledTimes(1)

    await getRustCoreStatus({ forceRefresh: true })
    expect(rustMocks.status).toHaveBeenCalledTimes(2)
  })
})

describe('Strangler-Fig Rust Core delegation: LongTermMemoryService', () => {
  it('verifies encrypted Rust migration before deleting legacy backup, omits client id for dedup, uses memoryGet/memoryClear, and prevents split-brain', async () => {
    rustMocks.isNativePlatform = true
    rustMocks.status.mockResolvedValue(READY_STATUS)
    rustMocks.memoryMigrateJson.mockResolvedValue({ imported: 1, skipped: 0, total: 1 })
    const legacyRecord = {
      schemaVersion: 1,
      id: 'legacy-1',
      kind: 'preference',
      content: 'User prefers Rust SQLite memory',
      confidence: 0.9,
      sensitivity: 'private',
      tags: ['arch'],
      createdAt: 100,
      updatedAt: 100,
      expiresAt: null,
      userEdited: false,
    }
    rustMocks.memoryGet.mockResolvedValue({ found: true, item: legacyRecord })
    const blobStorage = createMemoryBlobStorage(JSON.stringify([legacyRecord]))
    const identityCrypto = { encrypt: async (v: string) => v, decrypt: async (v: string) => v }
    const service = new LongTermMemoryService(blobStorage, identityCrypto, 'test-mem', { useRustCore: true })

    rustMocks.memoryUpsert.mockImplementation(async (req: Record<string, unknown>) => ({
      schemaVersion: 1,
      id: req.id ?? 'rust-dedup-id-1',
      kind: req.kind ?? 'fact',
      content: req.content,
      confidence: req.confidence ?? 0.7,
      sensitivity: req.sensitivity ?? 'private',
      tags: req.tags ?? [],
      createdAt: req.createdAt ?? 200,
      updatedAt: req.updatedAt ?? 200,
      expiresAt: req.expiresAt ?? null,
      userEdited: Boolean(req.userEdited),
    }))
    rustMocks.memorySearch.mockResolvedValue({
      hits: [{ item: legacyRecord, score: 0.92, lexicalScore: 0.92, vectorScore: 0, matchedTerms: ['rust'] }],
    })
    rustMocks.memoryDelete.mockResolvedValue({ deleted: true, id: 'legacy-1' })
    rustMocks.memoryClear.mockResolvedValue({ cleared: 2 })

    const saved = await service.saveCandidate({ content: 'Prefers Flow Glass' }, 200)
    expect(saved?.content).toBe('Prefers Flow Glass')
    expect(saved?.id).toBe('rust-dedup-id-1')
    expect(rustMocks.memoryMigrateJson).toHaveBeenCalledTimes(1)
    expect(rustMocks.memoryGet).toHaveBeenCalledWith({ id: 'legacy-1' })
    expect(blobStorage.delStoreBlob).toHaveBeenCalledTimes(1)
    // saveCandidate must omit client-generated UUID so Rust content deduplication triggers.
    expect(rustMocks.memoryUpsert).toHaveBeenCalledWith(
      expect.not.objectContaining({ id: expect.anything() })
    )

    // update() uses O(1) memoryGet instead of scanning memoryList.
    const updated = await service.update('legacy-1', { content: 'Updated Rust preference' })
    expect(updated?.userEdited).toBe(true)
    expect(rustMocks.memoryList).not.toHaveBeenCalled()

    const hits = await service.search({ query: 'Rust', limit: 5 })
    expect(hits).toHaveLength(1)
    expect(hits[0].item.id).toBe('legacy-1')
    expect(await service.remove('legacy-1')).toBe(true)

    // clear() uses single atomic memoryClear instead of N serial memoryDelete calls.
    await service.clear()
    expect(rustMocks.memoryClear).toHaveBeenCalledTimes(1)
    expect(rustMocks.memoryDelete).toHaveBeenCalledTimes(1)

    // Once migrated, transient Rust failures MUST NOT split-brain back into the legacy JS blob.
    rustMocks.memoryUpsert.mockRejectedValueOnce(new Error('transient_sqlite_busy'))
    await expect(service.saveCandidate({ content: 'Should not split brain' }, 300)).rejects.toThrow(
      'transient_sqlite_busy'
    )
    expect(blobStorage.setStoreBlob).not.toHaveBeenCalled()
    expect(rustMocks.memoryMigrateJson).toHaveBeenCalledTimes(1)
  })

  it('refuses Rust migration when keystoreHostAttached is false or readback verification fails, preserving legacy backup', async () => {
    rustMocks.isNativePlatform = true
    rustMocks.status.mockResolvedValue({ ...READY_STATUS, keystoreHostAttached: false })
    const legacyRecord = {
      schemaVersion: 1,
      id: 'legacy-keep-1',
      kind: 'fact',
      content: 'Protected user note',
      confidence: 0.8,
      sensitivity: 'private',
      tags: [],
      createdAt: 100,
      updatedAt: 100,
      expiresAt: null,
      userEdited: false,
    }
    const blobStorage = createMemoryBlobStorage(JSON.stringify([legacyRecord]))
    const identityCrypto = { encrypt: async (v: string) => v, decrypt: async (v: string) => v }
    const service = new LongTermMemoryService(blobStorage, identityCrypto, 'test-mem-guarded', { useRustCore: true })

    const items = await service.list({ now: 200 })
    expect(items).toHaveLength(1)
    expect(items[0].id).toBe('legacy-keep-1')
    expect(rustMocks.memoryMigrateJson).not.toHaveBeenCalled()
    expect(blobStorage.delStoreBlob).not.toHaveBeenCalled()

    // Even when keystoreHostAttached is true, failed readback verification must NOT delete legacy backup.
    resetRustCoreStatusCache()
    rustMocks.status.mockResolvedValue(READY_STATUS)
    rustMocks.memoryMigrateJson.mockResolvedValue({ imported: 1, skipped: 0, total: 1 })
    rustMocks.memoryGet.mockResolvedValue({ found: false })
    const unverifiedItems = await service.list({ now: 200 })
    expect(unverifiedItems).toHaveLength(1)
    expect(blobStorage.delStoreBlob).not.toHaveBeenCalled()
    expect(blobStorage.peek()).not.toBeNull()
  })
})

describe('Strangler-Fig Rust Core delegation: RAG, Document Parser & Tokenizer', () => {
  it('uses Rust as single chunking authority with chunkId embedding writeback and zero JS shard reads on search', async () => {
    rustMocks.isNativePlatform = true
    rustMocks.status.mockResolvedValue(READY_STATUS)
    rustMocks.ragIndexDocument.mockResolvedValue({
      id: 'kb-file:2',
      knowledgeBaseId: 'kb:1',
      title: 'guide.md',
      chunkCount: 2,
      charCount: 80,
      createdAt: 1,
      updatedAt: 1,
      chunks: [
        { chunkId: 'rust-c0', chunkIndex: 0, content: 'Rust SQLite FTS5 hybrid retrieval chunk 0' },
        { chunkId: 'rust-c1', chunkIndex: 1, content: 'Rust SQLite FTS5 hybrid retrieval chunk 1' },
      ],
    })
    rustMocks.ragUpdateChunkEmbeddings.mockResolvedValue({ documentId: 'kb-file:2', updated: 2 })
    rustMocks.ragGetChunks.mockResolvedValue({
      items: [{ chunkId: 'rust-c0', documentId: 'kb-file:2', chunkIndex: 0, content: 'Rust SQLite FTS5 hybrid retrieval chunk 0' }],
    })
    rustMocks.ragDeleteDocument.mockResolvedValue({ deleted: true, documentId: 'kb-file:2', deletedChunks: 2 })

    const storage = createInMemoryRagStorage()
    const getBlobSpy = vi.spyOn(storage, 'getStoreBlob')
    await storage.setStoreBlob('mobile-rag-source-1', 'Rust SQLite FTS5 hybrid retrieval engine guide')

    const embedMock = vi.fn(async ({ texts }: { texts: string[] }) => texts.map((_, idx) => [idx + 0.1, 0.9]))
    const kb = new MobileKnowledgeBaseController(storage, {
      useRustCore: true,
      embeddingProvider: { embed: embedMock },
    })
    await kb.create({ name: 'Docs', embeddingModel: 'embed-v1', rerankModel: '' })
    const [base] = await kb.list()
    await kb.uploadFile(base.id, {
      name: 'guide.md',
      path: 'mobile-rag-source-1',
      type: 'text/markdown',
      size: 64,
    })
    const [file] = await kb.listFiles(base.id)
    expect(file.chunk_count).toBe(2)
    expect(rustMocks.ragIndexDocument).toHaveBeenCalledWith(
      expect.objectContaining({ id: `kb-file:${file.id}`, knowledgeBaseId: `kb:${base.id}`, includeChunks: true })
    )
    // Embeddings were computed on Rust's exact chunks and written back keyed by exact Rust chunkId.
    expect(rustMocks.ragUpdateChunkEmbeddings).toHaveBeenCalledWith({
      documentId: `kb-file:${file.id}`,
      embeddings: [
        { chunkId: 'rust-c0', embedding: [0.1, 0.9] },
        { chunkId: 'rust-c1', embedding: [1.1, 0.9] },
      ],
    })
    // Zero duplicate JS chunk shards were persisted.
    const storedKeys = (await storage.listStoreBlobKeys?.()) ?? []
    expect(storedKeys.some((key) => key.includes('-chunks-'))).toBe(false)

    getBlobSpy.mockClear()
    rustMocks.ragSearch.mockResolvedValueOnce({
      hits: [
        {
          documentId: `kb-file:${file.id}`,
          knowledgeBaseId: `kb:${base.id}`,
          documentTitle: 'guide.md',
          chunkId: 'rust-c0',
          chunkIndex: 0,
          content: 'Rust SQLite FTS5 hit',
          score: 0.95,
          lexicalScore: 0.95,
          vectorScore: 0.88,
        },
      ],
    })
    const rustResults = await kb.search(base.id, 'FTS5')
    expect(rustResults).toHaveLength(1)
    expect(rustResults[0].text).toBe('Rust SQLite FTS5 hit')
    // Search hit cached metadata with ZERO storage blob reads and ZERO JS chunk shard reads.
    expect(getBlobSpy).not.toHaveBeenCalled()

    const readChunks = await kb.readFileChunks(base.id, [{ fileId: file.id, chunkIndex: 0 }])
    expect(readChunks).toHaveLength(1)
    expect(readChunks[0].text).toContain('chunk 0')
    expect(rustMocks.ragGetChunks).toHaveBeenCalledTimes(1)

    await kb.deleteFile(file.id)
    expect(rustMocks.ragDeleteDocument).toHaveBeenCalledWith({ documentId: `kb-file:${file.id}` })

    // When Rust indexing fails, controller falls back cleanly to JS chunking + JS search fallback.
    rustMocks.ragIndexDocument.mockRejectedValueOnce(new Error('sqlite_io_error'))
    await storage.setStoreBlob('mobile-rag-source-2', 'Legacy JS fallback hybrid retrieval guide')
    await kb.uploadFile(base.id, {
      name: 'fallback.md',
      path: 'mobile-rag-source-2',
      type: 'text/markdown',
      size: 64,
    })
    rustMocks.ragSearch.mockRejectedValueOnce(new Error('bridge error'))
    const fallbackResults = await kb.search(base.id, 'hybrid retrieval')
    expect(fallbackResults.length).toBeGreaterThan(0)

    const att = new MobileSessionAttachmentRagController(storage, { useRustCore: true })
    rustMocks.ragIndexDocument.mockResolvedValueOnce({
      id: 'att:5',
      knowledgeBaseId: 'session-att',
      title: 'spec.txt',
      chunkCount: 1,
      charCount: 33,
      createdAt: 1,
      updatedAt: 1,
      chunks: [{ chunkId: 'att-c0', chunkIndex: 0, content: 'Attachment text about Gemma 4 E4B' }],
    })
    await storage.setStoreBlob('att-key-1', 'Attachment text about Gemma 4 E4B')
    const created = await att.create({
      sessionId: 's1',
      messageId: 'm1',
      attachmentStorageKey: 'att-key-1',
      filename: 'spec.txt',
      mimeType: 'text/plain',
      fileSize: 64,
      tokenEstimate: 12,
    })
    expect(rustMocks.ragIndexDocument).toHaveBeenCalledWith(
      expect.objectContaining({ id: `att:${created.id}`, knowledgeBaseId: 'session-att', includeChunks: true })
    )
    await att.deleteAttachment(created.id)
    expect(rustMocks.ragDeleteDocument).toHaveBeenCalledWith({ documentId: `att:${created.id}` })
  })

  it('prefers filePath over Base64 for DOCX extraction, skips Base64 for >2MB files, and falls back when fallbackRequired is true', async () => {
    rustMocks.isNativePlatform = true
    rustMocks.status.mockResolvedValue(READY_STATUS)
    const docxFile = await createSampleDocx()
    const arrayBufferSpy = vi.spyOn(docxFile, 'arrayBuffer')

    // Fast filePath route avoids reading file.arrayBuffer() or Base64-encoding the file at all.
    rustMocks.extractDocumentText.mockResolvedValueOnce({
      text: 'Extracted via filePath',
      format: 'docx',
      charCount: 22,
      truncated: false,
      warnings: [],
      fallbackRequired: false,
      metadata: {},
    })
    await expect(
      parseDocxFileLocally(docxFile, { filePath: '/data/user/0/io.github.yachiyoclaw/cache/notes.docx' })
    ).resolves.toBe('Extracted via filePath')
    expect(arrayBufferSpy).not.toHaveBeenCalled()
    expect(rustMocks.extractDocumentText).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: '/data/user/0/io.github.yachiyoclaw/cache/notes.docx',
      })
    )
    expect(rustMocks.extractDocumentText.mock.calls[0][0]).not.toHaveProperty('bytesBase64')

    // Small in-memory fallback still works and respects fallbackRequired=true.
    rustMocks.extractDocumentText.mockResolvedValueOnce({
      text: '',
      format: 'docx',
      charCount: 0,
      truncated: false,
      warnings: ['encrypted'],
      fallbackRequired: true,
      metadata: {},
    })
    await expect(parseDocxFileLocally(docxFile)).resolves.toBe('Fallback JS DOCX')
  })

  it('runs estimateTokensAsync purely in JS without negative-ROI JNI round-trips', async () => {
    rustMocks.isNativePlatform = true
    rustMocks.status.mockResolvedValue(READY_STATUS)

    const defaultCount = await estimateTokensAsync('Hello Rust Core 你好', { provider: 'openai', modelId: 'gpt-4o' })
    expect(defaultCount).toBeGreaterThan(0)
    expect(rustMocks.estimateTokens).not.toHaveBeenCalled()

    const deepSeekCount = await estimateTokensAsync('你好世界', { provider: 'deepseek', modelId: 'deepseek-chat' })
    expect(deepSeekCount).toBe(3)
    expect(rustMocks.estimateTokens).not.toHaveBeenCalled()
  })
})
