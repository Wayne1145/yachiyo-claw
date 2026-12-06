import type { ModelArtifact, RemoteModel } from '@shared/models/model-catalog'
import { describe, expect, it } from 'vitest'
import {
  buildSelectedLocalModel,
  listRunnableLocalModelArtifacts,
  localModelRuntimeForArtifact,
  preferredRunnableLocalModelDownloadBytes,
  resolveLocalModelArtifactGroup,
} from './local-model-artifacts'

function artifact(filename: string, sizeBytes = 1024): ModelArtifact {
  return {
    id: filename,
    modelId: 'model',
    source: 'huggingface',
    path: filename,
    filename,
    url: `https://example.test/${filename}`,
    downloadUrl: `https://example.test/${filename}`,
    revision: 'a'.repeat(40),
    sha256: 'b'.repeat(64),
    sizeBytes,
    format: filename.endsWith('.gguf') ? 'gguf' : 'litertlm',
    runtime: filename.endsWith('.gguf') ? 'llama.cpp' : 'litert-lm',
    required: true,
    companion: false,
  }
}

describe('local model artifact selection', () => {
  it('offers primary GGUF weights while excluding mmproj and later shards', () => {
    const result = listRunnableLocalModelArtifacts(
      [
        artifact('model-Q8_0.gguf', 5000),
        artifact('model-Q4_K_M.gguf', 3000),
        artifact('mmproj-model-f16.gguf', 200),
        artifact('split-Q4_K_M-00001-of-00002.gguf', 2000),
        artifact('split-Q4_K_M-00002-of-00002.gguf', 2000),
      ],
      10_000
    )

    expect(result.map((item) => item.filename)).toEqual([
      'split-Q4_K_M-00001-of-00002.gguf',
      'model-Q4_K_M.gguf',
      'model-Q8_0.gguf',
    ])
  })

  it('resolves a complete GGUF shard group and rejects incomplete groups', () => {
    const first = artifact('gemma-Q4_K_M-00001-of-00002.gguf', 2000)
    const second = artifact('gemma-Q4_K_M-00002-of-00002.gguf', 2000)
    expect(resolveLocalModelArtifactGroup(first, [first, second], 5000)).toEqual([first, second])
    expect(resolveLocalModelArtifactGroup(first, [first], 5000)).toEqual([])
    expect(listRunnableLocalModelArtifacts([first], 5000)).toEqual([])
    expect(listRunnableLocalModelArtifacts([first, second], 3000)).toEqual([])
  })

  it('maps GGUF downloads to llama.cpp', () => {
    expect(localModelRuntimeForArtifact(artifact('model.gguf'))).toBe('llama.cpp')
  })

  it('reports the exact preferred downloadable file or shard-group size', () => {
    const first = artifact('gemma-Q4_K_M-00001-of-00002.gguf', 2_000)
    const second = artifact('gemma-Q4_K_M-00002-of-00002.gguf', 3_000)
    const larger = artifact('gemma-Q8_0.gguf', 12_000)

    expect(preferredRunnableLocalModelDownloadBytes([larger, first, second], 20_000)).toBe(5_000)
    expect(preferredRunnableLocalModelDownloadBytes([first], 20_000)).toBeUndefined()
  })

  it('assesses only the selected quantization or complete shard group', () => {
    const first = artifact('gemma-Q4_K_M-00001-of-00002.gguf', 2_000)
    const second = artifact('gemma-Q4_K_M-00002-of-00002.gguf', 3_000)
    const model = {
      id: 'model',
      modelId: 'model',
      name: 'model',
      displayName: 'Model',
      source: 'huggingface',
      repository: 'owner/model',
      revision: 'a'.repeat(40),
      revisionPinned: true,
      gated: false,
      artifacts: [first, second, artifact('model-Q8_0.gguf', 20_000)],
      formats: ['gguf'],
      runtimeCandidates: ['llama.cpp'],
      architecture: [],
      tags: [],
      storageSizeBytes: 25_000,
    } as RemoteModel

    const selected = buildSelectedLocalModel(model, [first, second])
    expect(selected.artifacts.map((item) => item.id)).toEqual([first.id, second.id])
    expect(selected.storageSizeBytes).toBe(5_000)
    expect(selected.estimatedRamBytes).toBe(Math.ceil(5_000 * 1.35))
    expect(selected.requiredStorageBytes).toBe(Math.ceil(5_000 * 1.1))
  })

  it('excludes web-only LiteRT-LM bundles and mismatched-SoC NPU variants while pairing matched NPU with generic fallback', () => {
    const generic = {
      ...artifact('gemma-4-E4B-it.litertlm', 3_900),
      backendTargets: ['cpu', 'gpu'] as Array<'cpu' | 'gpu'>,
    }
    const webOnly = artifact('gemma-4-E4B-it-web.litertlm', 3_200)
    const sd8Gen3Npu = {
      ...artifact('gemma-4-E4B-it-sm8650.litertlm', 3_800),
      backendTargets: ['npu'] as Array<'npu'>,
      socModels: ['sm8650'],
    }
    const mediatekNpu = {
      ...artifact('gemma-4-E4B-it-mt6991.litertlm', 3_500),
      backendTargets: ['npu'] as Array<'npu'>,
      socModels: ['mt6991'],
    }
    const all = [webOnly, mediatekNpu, generic, sd8Gen3Npu]

    // On Snapdragon 8 Gen 3 with NPU dispatch (including Qualcomm bin suffix SM8650-AB),
    // prefer sm8650 NPU, exclude mt6991 & web-only, and pair generic fallback.
    const sd8Gen3 = { soc: 'Qualcomm SM8650-AB', npu: 'Qualcomm SM8650-AB' }
    const forSd8Gen3 = listRunnableLocalModelArtifacts(all, 20_000, sd8Gen3)
    expect(forSd8Gen3.map((item) => item.filename)).toEqual([
      'gemma-4-E4B-it-sm8650.litertlm',
      'gemma-4-E4B-it.litertlm',
    ])
    const npuGroup = resolveLocalModelArtifactGroup(forSd8Gen3[0], all, 20_000, sd8Gen3)
    expect(npuGroup.map((item) => item.filename)).toEqual([
      'gemma-4-E4B-it-sm8650.litertlm',
      'gemma-4-E4B-it.litertlm',
    ])
    expect(npuGroup[0].fallbackArtifactId).toBe(generic.id)

    // On Snapdragon 8 Elite (SM8750P), reject SM8650 and SM86500-style partial digit mismatches.
    const sd8EliteNpu = {
      ...artifact('gemma-4-E4B-it-sm8750.litertlm', 3_750),
      backendTargets: ['npu'] as Array<'npu'>,
      socModels: ['sm8750'],
    }
    const forSd8Elite = listRunnableLocalModelArtifacts([...all, sd8EliteNpu], 20_000, {
      soc: 'Qualcomm SM8750P',
      npu: 'Qualcomm SM8750P',
    })
    expect(forSd8Elite.map((item) => item.filename)).toEqual([
      'gemma-4-E4B-it-sm8750.litertlm',
      'gemma-4-E4B-it.litertlm',
    ])
    const partialDigitDevice = { soc: 'Qualcomm SM86500', npu: 'present' }
    expect(listRunnableLocalModelArtifacts(all, 20_000, partialDigitDevice).map((item) => item.filename)).toEqual([
      'gemma-4-E4B-it.litertlm',
    ])

    // Without NPU dispatch, only the generic Android CPU/GPU bundle is selected (never web-only or wrong-SoC NPU).
    const genericPhone = { soc: 'Qualcomm SM8650', npu: '' }
    expect(listRunnableLocalModelArtifacts(all, 20_000, genericPhone).map((item) => item.filename)).toEqual([
      'gemma-4-E4B-it.litertlm',
    ])
  })
})
