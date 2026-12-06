import { describe, expect, it, vi } from 'vitest'
import type { ModelCatalogController, ModelCatalogSource, RemoteModel } from '@shared/models/model-catalog'
import { createHuggingFaceCatalogFetch, searchMobileModelCatalog } from './model-catalog-controller'

function model(id: string, source: ModelCatalogSource): RemoteModel {
  return { id, source } as RemoteModel
}

describe('searchMobileModelCatalog', () => {
  it('keeps a healthy platform result when the other platform fails', async () => {
    const controller = {
      search: vi.fn((source: ModelCatalogSource) =>
        source === 'huggingface'
          ? Promise.resolve([model('owner/model', source)])
          : Promise.reject(new Error('modelscope unavailable')),
      ),
    } as unknown as ModelCatalogController

    const result = await searchMobileModelCatalog(
      controller,
      ['huggingface', 'modelscope'],
      { query: 'model' },
      { timeoutMs: { huggingface: 100, modelscope: 100 } },
    )

    expect(result.models.map((item) => item.id)).toEqual(['owner/model'])
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0].source).toBe('modelscope')
  })

  it('times out one platform even when its fetch ignores AbortSignal', async () => {
    const controller = {
      search: vi.fn((source: ModelCatalogSource) =>
        source === 'huggingface'
          ? Promise.resolve([model('owner/model', source)])
          : new Promise<RemoteModel[]>(() => undefined),
      ),
    } as unknown as ModelCatalogController

    const result = await searchMobileModelCatalog(
      controller,
      ['huggingface', 'modelscope'],
      { query: 'model' },
      { timeoutMs: { huggingface: 100, modelscope: 5 } },
    )

    expect(result.models).toHaveLength(1)
    expect(result.failures[0]).toMatchObject({ source: 'modelscope' })
    expect((result.failures[0].error as Error).message).toBe('model_catalog_modelscope_timeout')
  })

  it('cancels every platform from the caller signal', async () => {
    const receivedSignals: AbortSignal[] = []
    const controller = {
      search: vi.fn((_source: ModelCatalogSource, options: { signal?: AbortSignal }) => {
        receivedSignals.push(options.signal!)
        return new Promise<RemoteModel[]>(() => undefined)
      }),
    } as unknown as ModelCatalogController
    const abort = new AbortController()
    const pending = searchMobileModelCatalog(
      controller,
      ['huggingface', 'modelscope'],
      { query: 'model' },
      { signal: abort.signal, timeoutMs: { huggingface: 1_000, modelscope: 1_000 } },
    )

    abort.abort()
    const result = await pending

    expect(receivedSignals).toHaveLength(2)
    expect(receivedSignals.every((signal) => signal.aborted)).toBe(true)
    expect(result.failures).toHaveLength(2)
  })
})

describe('createHuggingFaceCatalogFetch', () => {
  it('automatically falls back to hf-mirror.com on official network error or 5xx', async () => {
    const calls: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.startsWith('https://huggingface.co/')) {
        throw new Error('ECONNRESET')
      }
      return new Response(JSON.stringify([{ id: 'google/gemma-4-E4B-it-litert-lm' }]), { status: 200 })
    }) as unknown as typeof fetch

    const catalogFetch = createHuggingFaceCatalogFetch({
      fetchImpl,
      getMirrorEnabled: async () => false,
    })
    const response = await catalogFetch('https://huggingface.co/api/models?search=gemma')

    expect(response.status).toBe(200)
    expect(calls).toEqual([
      'https://huggingface.co/api/models?search=gemma',
      'https://hf-mirror.com/api/models?search=gemma',
    ])
  })

  it('automatically falls back from hf-mirror.com to official origin on HTTP 503', async () => {
    const calls: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.startsWith('https://hf-mirror.com/')) {
        return new Response('mirror unavailable', { status: 503 })
      }
      return new Response(JSON.stringify([]), { status: 200 })
    }) as unknown as typeof fetch

    const catalogFetch = createHuggingFaceCatalogFetch({
      fetchImpl,
      getMirrorEnabled: async () => true,
    })
    const response = await catalogFetch('https://huggingface.co/api/models?search=litertlm')

    expect(response.status).toBe(200)
    expect(calls).toEqual([
      'https://hf-mirror.com/api/models?search=litertlm',
      'https://huggingface.co/api/models?search=litertlm',
    ])
  })

  it('does not fall back when the request signal is already aborted', async () => {
    const controller = new AbortController()
    const fetchImpl = vi.fn(async () => {
      controller.abort()
      throw new DOMException('Aborted', 'AbortError')
    }) as unknown as typeof fetch

    const catalogFetch = createHuggingFaceCatalogFetch({
      fetchImpl,
      getMirrorEnabled: async () => false,
    })
    await expect(
      catalogFetch('https://huggingface.co/api/models?search=gemma', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})
