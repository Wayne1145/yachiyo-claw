import { beforeEach, describe, expect, it } from 'vitest'
import type { ProviderModelInfo } from '../types'
import {
  enrichModelFromRegistry,
  getLoadedRegistrySync,
  loadSnapshotRegistry,
  resetModelRegistryStateForTest,
  setRuntimeRegistry,
} from './enrich'

describe('shared model-registry lazy enrichment', () => {
  beforeEach(() => {
    resetModelRegistryStateForTest()
  })

  it('returns the model safely before snapshot or runtime registry is loaded', () => {
    expect(getLoadedRegistrySync()).toBeNull()
    const base: ProviderModelInfo = { modelId: 'gpt-4o', capabilities: ['vision'], contextWindow: 128_000 }
    expect(enrichModelFromRegistry(base, 'openai')).toBe(base)
  })

  it('loads the build snapshot lazily on demand and enriches known models', async () => {
    const snapshot = await loadSnapshotRegistry()
    expect(Object.keys(snapshot).length).toBeGreaterThan(0)
    expect(getLoadedRegistrySync()).toBe(snapshot)

    const enriched = enrichModelFromRegistry<ProviderModelInfo>({ modelId: 'gpt-4o' }, 'openai')
    expect(enriched.contextWindow).toBeGreaterThan(0)
  })

  it('prefers injected runtime registry over the lazy build snapshot', async () => {
    await loadSnapshotRegistry()
    setRuntimeRegistry({
      openai: {
        'gpt-4o': {
          modelId: 'gpt-4o',
          name: 'Runtime GPT-4o',
          type: 'chat',
          capabilities: ['vision', 'tool_use'],
          contextWindow: 512_000,
          maxOutput: 64_000,
        },
      },
    })

    const enriched = enrichModelFromRegistry<ProviderModelInfo>({ modelId: 'gpt-4o' }, 'openai')
    expect(enriched).toMatchObject({
      modelId: 'gpt-4o',
      nickname: 'Runtime GPT-4o',
      contextWindow: 512_000,
      maxOutput: 64_000,
    })
  })
})
