import { describe, expect, it, vi } from 'vitest'
import type { DownloadJob, ModelArtifact } from '@shared/models/model-catalog'
import { MemoryDownloadByteStore, ModelDownloadManager, splitDownloadRange, validateDownloadArtifact } from './model-download-manager'

const bytes = new TextEncoder().encode('0123456789abcdef')
const hashPromise = crypto.subtle.digest('SHA-256', bytes).then((digest) =>
  Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('')
)

function artifact(hash: string): ModelArtifact {
  return {
    id: 'artifact-1',
    modelId: 'org/model',
    source: 'huggingface',
    path: 'model.gguf',
    filename: 'model.gguf',
    url: 'https://cdn.example.com/model.gguf',
    downloadUrl: 'https://cdn.example.com/model.gguf',
    revision: '0123456789abcdef0123456789abcdef01234567',
    sha256: hash,
    sizeBytes: bytes.byteLength,
    format: 'gguf',
    runtime: 'llama.cpp',
    required: true,
    companion: false,
  }
}

function jobFor(item: ModelArtifact): DownloadJob {
  return {
    id: 'job-1',
    modelId: item.modelId,
    source: item.source,
    repository: 'org/model',
    revision: item.revision,
    status: 'queued',
    artifactIds: [item.id],
    artifacts: [item],
    bytesTotal: item.sizeBytes!,
    bytesDownloaded: 0,
    maxConcurrentSegments: 4,
    segments: [{ artifactId: item.id, start: 0, end: item.sizeBytes! - 1, completedBytes: 0, status: 'pending' }],
    allowUnpinnedRevision: false,
    createdAt: 1,
    updatedAt: 1,
  }
}

describe('model download manager', () => {
  it('splits ranges into at most four contiguous pieces', () => {
    expect(splitDownloadRange(10, 4)).toEqual([
      { start: 0, end: 2 },
      { start: 3, end: 5 },
      { start: 6, end: 7 },
      { start: 8, end: 9 },
    ])
  })

  it('rejects unpinned or incomplete manifests before network access', () => {
    expect(() => validateDownloadArtifact(artifact('0'.repeat(64)))).not.toThrow()
    try {
      validateDownloadArtifact({ ...artifact('0'.repeat(64)), revision: 'main' })
      throw new Error('expected validation failure')
    } catch (error) {
      expect(error).toMatchObject({ code: 'revision_unpinned' })
    }
    try {
      validateDownloadArtifact({ ...artifact('0'.repeat(64)), sha256: undefined })
      throw new Error('expected validation failure')
    } catch (error) {
      expect(error).toMatchObject({ code: 'manifest_hash_missing' })
    }
  })

  it('downloads ranged segments, resumes into a temp store, and verifies SHA-256', async () => {
    const hash = await hashPromise
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'HEAD') return new Response(null, { status: 200, headers: { 'accept-ranges': 'bytes' } })
      const range = String(init?.headers && (init.headers as Record<string, string>).Range || '')
      const match = range.match(/bytes=(\d+)-(\d+)/)
      const start = match ? Number(match[1]) : 0
      const end = match ? Number(match[2]) : bytes.length - 1
      return new Response(bytes.slice(start, end + 1), { status: 206, headers: { 'accept-ranges': 'bytes', etag: 'etag-1' } })
    })
    const store = new MemoryDownloadByteStore()
    const manager = new ModelDownloadManager({ store, fetchImpl: fetchImpl as typeof fetch, sleep: async () => undefined })
    const result = await manager.download(jobFor(artifact(hash)))
    expect(result.status).toBe('completed')
    expect(result.bytesDownloaded).toBe(bytes.length)
    expect(await store.read('job-1', 'artifact-1')).toEqual(bytes)
    expect(fetchImpl).toHaveBeenCalled()
  })

  it('falls back to a ranged GET probe when HEAD returns 403 and preserves resumed single-segment progress', async () => {
    const hash = await hashPromise
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'HEAD') return new Response(null, { status: 403 })
      const range = String((init?.headers as Record<string, string> | undefined)?.Range || '')
      if (range === 'bytes=0-0') {
        return new Response(bytes.slice(0, 1), { status: 206, headers: { 'content-range': `bytes 0-0/${bytes.length}` } })
      }
      const match = range.match(/bytes=(\d+)-(\d+)/)
      const start = match ? Number(match[1]) : 0
      const end = match ? Number(match[2]) : bytes.length - 1
      return new Response(bytes.slice(start, end + 1), { status: 206, headers: { etag: 'etag-resume' } })
    })
    const store = new MemoryDownloadByteStore()
    await store.write('job-1', 'artifact-1', 0, bytes.slice(0, 6))
    const partialJob = jobFor(artifact(hash))
    partialJob.segments = [
      { artifactId: 'artifact-1', start: 0, end: bytes.length - 1, completedBytes: 6, status: 'paused' },
    ]
    partialJob.bytesDownloaded = 6

    const manager = new ModelDownloadManager({ store, fetchImpl: fetchImpl as typeof fetch, sleep: async () => undefined })
    const result = await manager.download(partialJob)

    expect(result.status).toBe('completed')
    expect(await store.read('job-1', 'artifact-1')).toEqual(bytes)
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: expect.objectContaining({ Range: `bytes=6-${bytes.length - 1}` }) }),
    )
  })

  it('falls back cleanly to sequential download when a server ignores Range and returns HTTP 200', async () => {
    const hash = await hashPromise
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'HEAD') return new Response(null, { status: 200, headers: { 'accept-ranges': 'bytes' } })
      // Server advertises Accept-Ranges on HEAD, then ignores Range and serves full 200.
      return new Response(bytes, { status: 200, headers: { etag: 'etag-seq' } })
    })
    const store = new MemoryDownloadByteStore()
    const discardSpy = vi.spyOn(store, 'discard')
    const manager = new ModelDownloadManager({ store, fetchImpl: fetchImpl as typeof fetch, sleep: async () => undefined })

    const result = await manager.download(jobFor(artifact(hash)))

    expect(result.status).toBe('completed')
    expect(await store.read('job-1', 'artifact-1')).toEqual(bytes)
    expect(discardSpy).toHaveBeenCalledWith('job-1', 'artifact-1')
  })

  it('fails fast and discards partial bytes when Content-Range total size mismatches artifact size', async () => {
    const hash = await hashPromise
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'HEAD') return new Response(null, { status: 200, headers: { 'accept-ranges': 'bytes' } })
      const range = String((init?.headers as Record<string, string> | undefined)?.Range || '')
      const match = range.match(/bytes=(\d+)-(\d+)/)
      const start = match ? Number(match[1]) : 0
      const end = match ? Number(match[2]) : bytes.length - 1
      return new Response(bytes.slice(start, end + 1), {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/999999` },
      })
    })
    const store = new MemoryDownloadByteStore()
    const discardSpy = vi.spyOn(store, 'discard')
    const manager = new ModelDownloadManager({ store, fetchImpl: fetchImpl as typeof fetch, sleep: async () => undefined })

    await expect(manager.download(jobFor(artifact(hash)))).rejects.toMatchObject({ code: 'range_size_mismatch' })
    expect(discardSpy).toHaveBeenCalledWith('job-1', 'artifact-1')
    expect((await store.read('job-1', 'artifact-1')).byteLength).toBe(0)
  })

  it('fails fast and discards partial bytes when ETag changes during resume', async () => {
    const hash = await hashPromise
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'HEAD') return new Response(null, { status: 200, headers: { 'accept-ranges': 'bytes' } })
      return new Response(bytes.slice(6), { status: 206, headers: { etag: 'etag-v2' } })
    })
    const store = new MemoryDownloadByteStore()
    await store.write('job-1', 'artifact-1', 0, bytes.slice(0, 6))
    const resumedJob = jobFor(artifact(hash))
    resumedJob.segments = [
      { artifactId: 'artifact-1', start: 0, end: bytes.length - 1, completedBytes: 6, status: 'paused', etag: 'etag-v1' },
    ]
    resumedJob.bytesDownloaded = 6

    const manager = new ModelDownloadManager({ store, fetchImpl: fetchImpl as typeof fetch, sleep: async () => undefined })

    await expect(manager.download(resumedJob)).rejects.toMatchObject({ code: 'etag_mismatch' })
    expect((await store.read('job-1', 'artifact-1')).byteLength).toBe(0)
  })

  it('emits failed status on low_disk and checks only remaining bytes on resume', async () => {
    const hash = await hashPromise
    const progressStatuses: Array<{ status: string; code?: string }> = []
    const requestedBytes: number[] = []
    const store = new MemoryDownloadByteStore()
    const manager = new ModelDownloadManager({
      store,
      hasFreeSpace: async (required) => {
        requestedBytes.push(required)
        return false
      },
      onProgress: ({ job }) => {
        progressStatuses.push({ status: job.status, code: job.error?.code })
      },
    })
    const resumedJob = jobFor(artifact(hash))
    resumedJob.bytesDownloaded = 6

    await expect(manager.download(resumedJob)).rejects.toMatchObject({ code: 'low_disk' })
    expect(requestedBytes).toEqual([Math.ceil((bytes.length - 6) * 1.1)])
    expect(progressStatuses).toEqual([{ status: 'failed', code: 'low_disk' }])
  })
})
