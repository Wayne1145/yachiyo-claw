import { describe, expect, it, vi } from 'vitest'
import {
  HuggingFaceModelCatalogAdapter,
  ModelCatalogController,
  ModelCatalogError,
  type ModelCatalogFetch,
  ModelCompatibilityEngine,
  ModelScopeModelCatalogAdapter,
  type RemoteModel,
} from './model-catalog'

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function createFetch(responses: Array<Response | ((url: string, init?: RequestInit) => Response)>): ModelCatalogFetch {
  let index = 0
  return vi.fn((input, init) => {
    const response = responses[Math.min(index++, responses.length - 1)]
    return Promise.resolve(typeof response === 'function' ? response(String(input), init) : response)
  }) as unknown as ModelCatalogFetch
}

describe('HuggingFaceModelCatalogAdapter', () => {
  it('normalizes official model metadata and pinned file hashes', async () => {
    const fetch = createFetch([
      jsonResponse([
        {
          id: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF',
          sha: '0123456789abcdef0123456789abcdef01234567',
          gated: false,
          tags: ['gguf', 'license:apache-2.0', 'text-generation'],
          pipeline_tag: 'text-generation',
          config: { architectures: ['Qwen2ForCausalLM'] },
          cardData: { license: 'apache-2.0', summary: 'Small local model' },
          siblings: [
            {
              rfilename: 'qwen2.5-1.5b-instruct-q4_k_m.gguf',
              size: 900_000_000,
              lfs: { oid: 'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd' },
            },
            { rfilename: 'README.md' },
          ],
        },
      ]),
    ])
    const adapter = new HuggingFaceModelCatalogAdapter({ fetch, baseUrl: 'https://hf.test' })

    const [model] = await adapter.search({ query: 'Qwen', limit: 1 })

    expect(model).toMatchObject({
      id: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF',
      source: 'huggingface',
      revision: '0123456789abcdef0123456789abcdef01234567',
      revisionPinned: true,
      license: 'apache-2.0',
      architecture: ['Qwen2ForCausalLM'],
    })
    expect(model.formats).toContain('gguf')
    expect(model.runtimeCandidates).toEqual(['llama.cpp'])
    expect(model.artifacts[0]).toMatchObject({
      format: 'gguf',
      runtime: 'llama.cpp',
      sizeBytes: 900_000_000,
      sha256: 'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd',
      url: 'https://hf.test/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/0123456789abcdef0123456789abcdef01234567/qwen2.5-1.5b-instruct-q4_k_m.gguf?download=true',
    })
    expect(fetch).toHaveBeenCalledWith(
      'https://hf.test/api/models?search=Qwen&limit=1&full=true&config=true',
      expect.objectContaining({ method: 'GET' }),
    )
  })

  it('uses the official tree endpoint for artifact metadata', async () => {
    const fetch = createFetch([
      jsonResponse([
        {
          type: 'directory',
          path: 'assets',
          oid: '1111111111111111111111111111111111111111',
        },
        {
          type: 'file',
          path: 'gemma-4-E4B-it.litertlm',
          oid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          size: 135,
          lfs: {
            oid: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
            size: 3_930_000_000,
          },
        },
      ]),
    ])
    const adapter = new HuggingFaceModelCatalogAdapter({ fetch, baseUrl: 'https://hf.test' })

    const artifacts = await adapter.listArtifacts('owner/model', '0123456789abcdef0123456789abcdef01234567')

    expect(artifacts).toHaveLength(1)
    expect(artifacts[0]).toMatchObject({
      format: 'litertlm',
      runtime: 'litert-lm',
      sizeBytes: 3_930_000_000,
      sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    })
    expect(fetch).toHaveBeenCalledWith(
      'https://hf.test/api/models/owner/model/tree/0123456789abcdef0123456789abcdef01234567?recursive=true&expand=true',
      expect.objectContaining({ method: 'GET' }),
    )
  })

  it('maps TFLite text embedder artifacts to the MediaPipe runtime', async () => {
    const fetch = createFetch([
      jsonResponse([
        {
          type: 'file',
          path: 'model.tflite',
          size: 1234,
          lfs: { oid: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' },
        },
      ]),
    ])
    const adapter = new HuggingFaceModelCatalogAdapter({ fetch, baseUrl: 'https://hf.test' })

    const artifacts = await adapter.listArtifacts('owner/embedder', '0123456789abcdef0123456789abcdef01234567')

    expect(artifacts[0]).toMatchObject({ format: 'tflite', runtime: 'mediapipe-text', required: true })
  })

  it('rejects malformed upstream entries instead of guessing an id', async () => {
    const adapter = new HuggingFaceModelCatalogAdapter({
      fetch: createFetch([jsonResponse([{ sha: '0123456789abcdef0123456789abcdef01234567' }])]),
    })

    await expect(adapter.search()).rejects.toMatchObject({ code: 'schema' })
  })
})

describe('ModelScopeModelCatalogAdapter', () => {
  it('normalizes the Code/Data detail envelope and ModelInfos files', async () => {
    const fetch = createFetch([
      jsonResponse({
        Code: 200,
        Success: true,
        Data: {
          Path: 'Qwen',
          Name: 'Qwen2.5-1.5B-Instruct',
          Revision: 'master',
          Description: 'ModelScope model',
          Architectures: ['Qwen2ForCausalLM'],
          License: 'apache-2.0',
          Downloads: 42,
          ModelInfos: {
            gguf: {
              files: [
                {
                  name: 'qwen-q4.gguf',
                  size: 1_000_000,
                  sha256: 'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd',
                },
              ],
            },
          },
        },
      }),
    ])
    const adapter = new ModelScopeModelCatalogAdapter({ fetch, baseUrl: 'https://ms.test' })

    const model = await adapter.getModel('Qwen/Qwen2.5-1.5B-Instruct')

    expect(model).toMatchObject({
      id: 'Qwen/Qwen2.5-1.5B-Instruct',
      source: 'modelscope',
      revision: 'master',
      revisionPinned: true,
      architecture: ['Qwen2ForCausalLM'],
      license: 'apache-2.0',
    })
    expect(model.artifacts[0]).toMatchObject({
      format: 'gguf',
      runtime: 'llama.cpp',
      sha256: 'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd',
      url: 'https://ms.test/api/v1/models/Qwen/Qwen2.5-1.5B-Instruct/repo?Revision=master&FilePath=qwen-q4.gguf',
    })
  })

  it('normalizes grouped GGUF quantization files from the current detail API', async () => {
    const fetch = createFetch([
      jsonResponse({
        Code: 200,
        Success: true,
        Data: {
          Path: 'Qwen',
          Name: 'Qwen2.5-7B-Instruct-GGUF',
          Revision: 'master',
          StorageSize: 105_754_450_421,
          ModelInfos: {
            gguf: {
              gguf_file_list: [
                {
                  quantized: 'Q4_K_M',
                  file_info: [
                    {
                      name: 'qwen2.5-7b-instruct-q4_k_m.gguf',
                      size: 4_683_073_536,
                      sha256: 'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd',
                    },
                  ],
                },
              ],
            },
          },
        },
      }),
    ])
    const adapter = new ModelScopeModelCatalogAdapter({ fetch, baseUrl: 'https://ms.test' })

    const model = await adapter.getModel('Qwen/Qwen2.5-7B-Instruct-GGUF')

    expect(model.storageSizeBytes).toBe(105_754_450_421)
    expect(model.artifacts).toHaveLength(1)
    expect(model.artifacts[0]).toMatchObject({
      filename: 'qwen2.5-7b-instruct-q4_k_m.gguf',
      format: 'gguf',
      runtime: 'llama.cpp',
      sizeBytes: 4_683_073_536,
      sha256: 'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd',
    })
  })

  it('accepts a normalized search result envelope', async () => {
    const fetch = createFetch([
      jsonResponse({
        Code: 200,
        Data: { Model: { Models: [{ Path: 'owner', Name: 'model', Revision: 'master' }], TotalCount: 1 } },
      }),
    ])
    const adapter = new ModelScopeModelCatalogAdapter({ fetch, baseUrl: 'https://ms.test' })

    const models = await adapter.search('owner', { limit: 5 })

    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({ id: 'owner/model', source: 'modelscope', revision: 'master' })
    expect(fetch).toHaveBeenCalledWith(
      'https://ms.test/api/v1/dolphin/models',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          PageNumber: 1,
          PageSize: 5,
          SortBy: 'Default',
          Target: '',
          IsAigc: false,
          Name: 'owner',
          Criterion: [],
          SingleCriterion: [],
          IsStar: false,
        }),
      }),
    )
  })

  it('falls back to ModelScope repo files when ModelInfos omits LiteRT-LM artifacts', async () => {
    const fetch = createFetch([
      jsonResponse({
        Code: 200,
        Success: true,
        Data: {
          Path: 'google',
          Name: 'gemma-4-E4B-it-litert-lm',
          Revision: 'master',
          ModelInfos: {},
        },
      }),
      jsonResponse({
        Code: 200,
        Success: true,
        Data: {
          Files: [
            { Name: 'subdir', Path: 'subdir', Type: 'tree' },
            {
              Name: 'gemma-4-E4B-it.litertlm',
              Path: 'gemma-4-E4B-it.litertlm',
              Type: 'blob',
              Size: 3_930_000_000,
              Sha256: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
            },
          ],
        },
      }),
    ])
    const adapter = new ModelScopeModelCatalogAdapter({ fetch, baseUrl: 'https://ms.test' })

    const model = await adapter.getModel('google/gemma-4-E4B-it-litert-lm')

    expect(model.revisionPinned).toBe(true)
    expect(model.formats).toContain('litertlm')
    expect(model.runtimeCandidates).toContain('litert-lm')
    expect(model.artifacts).toHaveLength(1)
    expect(model.artifacts[0]).toMatchObject({
      filename: 'gemma-4-E4B-it.litertlm',
      format: 'litertlm',
      runtime: 'litert-lm',
      sizeBytes: 3_930_000_000,
      sha256: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    })
  })
})

function createCompatibilityModel(overrides: Partial<RemoteModel> = {}): RemoteModel {
  const artifact = {
    id: 'artifact',
    modelId: 'owner/model',
    source: 'huggingface' as const,
    path: 'model-q4.gguf',
    filename: 'model-q4.gguf',
    url: 'https://hf.test/model-q4.gguf',
    downloadUrl: 'https://hf.test/model-q4.gguf',
    revision: '0123456789abcdef0123456789abcdef01234567',
    sha256: 'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd',
    hash: 'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd',
    sizeBytes: 1_000_000_000,
    size: 1_000_000_000,
    format: 'gguf' as const,
    runtime: 'llama.cpp' as const,
    required: true,
    companion: false,
  }
  return {
    id: 'owner/model',
    modelId: 'owner/model',
    source: 'huggingface',
    repository: 'owner/model',
    name: 'model',
    revision: '0123456789abcdef0123456789abcdef01234567',
    revisionPinned: true,
    gated: false,
    architecture: ['LlamaForCausalLM'],
    tags: ['gguf'],
    formats: ['gguf'],
    runtimeCandidates: ['llama.cpp'],
    artifacts: [artifact],
    ...overrides,
  }
}

describe('ModelCompatibilityEngine', () => {
  it('reports a supported model when API, ABI, runtime, RAM and storage fit', () => {
    const model = createCompatibilityModel()
    const report = new ModelCompatibilityEngine().check(model, {
      androidApi: 34,
      abi: 'arm64-v8a',
      availableRamBytes: 2_000_000_000,
      availableStorageBytes: 2_000_000_000,
      supportedRuntimes: ['llama.cpp'],
      supportedFormats: ['gguf'],
    })

    expect(report.status).toBe('supported')
    expect(report.runtime).toBe('llama.cpp')
    expect(report.checks).toEqual({
      androidApi: 'pass',
      abi: 'pass',
      ram: 'pass',
      storage: 'pass',
      format: 'pass',
      runtime: 'pass',
    })
  })

  it('reports hard incompatibilities with stable issue codes', () => {
    const model = createCompatibilityModel({ minimumAndroidApi: 33, supportedAbis: ['arm64-v8a'] })
    const report = new ModelCompatibilityEngine().check(model, {
      androidApi: 30,
      abi: 'x86',
      availableRamBytes: 100,
      availableStorageBytes: 100,
      supportedRuntimes: ['litert-lm'],
    })

    expect(report.status).toBe('unsupported')
    expect(report.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        'android_api_too_low',
        'abi_not_supported',
        'runtime_unavailable',
        'insufficient_ram',
        'insufficient_storage',
      ]),
    )
  })

  it('uses total RAM for hard support and treats current free RAM as a warning', () => {
    const base = createCompatibilityModel()
    const model = createCompatibilityModel({
      artifacts: [{ ...base.artifacts[0], sizeBytes: 4_000_000_000 }],
      storageSizeBytes: 4_000_000_000,
    })
    const report = new ModelCompatibilityEngine().check(model, {
      androidApi: 35,
      abi: 'arm64-v8a',
      ramBytes: 12_000_000_000,
      availableRamBytes: 3_000_000_000,
      availableStorageBytes: 10_000_000_000,
      supportedRuntimes: ['llama.cpp'],
      supportedFormats: ['gguf'],
    })

    expect(report.status).toBe('warning')
    expect(report.checks.ram).toBe('pass')
    expect(report.issues.map((issue) => issue.message)).toContain(
      'Current free RAM is low; Android may close background apps while loading this model',
    )
  })

  it('rejects .task artifacts for litert-lm because bundled LiteRT-LM supports .litertlm only', () => {
    const base = createCompatibilityModel()
    const model = createCompatibilityModel({
      formats: ['task'],
      runtimeCandidates: ['litert-lm'],
      artifacts: [{ ...base.artifacts[0], format: 'task', runtime: 'litert-lm', filename: 'model.task', path: 'model.task' }],
    })
    const report = new ModelCompatibilityEngine().check(model, {
      androidApi: 35,
      abi: 'arm64-v8a',
      ramBytes: 12_000_000_000,
      availableRamBytes: 8_000_000_000,
      availableStorageBytes: 10_000_000_000,
      supportedRuntimes: ['litert-lm'],
    })

    expect(report.status).toBe('unsupported')
    expect(report.checks.format).toBe('fail')
  })
})

describe('ModelCatalogController', () => {
  it('queues a hash-verified job and exposes native-friendly lifecycle transitions', async () => {
    const model = createCompatibilityModel()
    const enqueue = vi.fn()
    const controller = new ModelCatalogController({
      sink: { enqueue, pause: vi.fn(), resume: vi.fn(), cancel: vi.fn() },
      createId: () => 'job-1',
      now: () => 100,
    })

    const job = await controller.createDownloadJob({ model, maxConcurrentSegments: 8 })
    expect(job).toMatchObject({ id: 'job-1', status: 'queued', bytesTotal: 1_000_000_000, maxConcurrentSegments: 4 })
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1', status: 'queued' }))
    expect((await controller.pauseDownload('job-1')).status).toBe('paused')
    expect((await controller.resumeDownload('job-1')).status).toBe('downloading')
    expect((await controller.cancelDownload('job-1')).status).toBe('cancelled')
  })

  it('selects primary Q4 GGUF shards without downloading mmproj or alternate weights', async () => {
    const base = createCompatibilityModel()
    const makeArtifact = (id: string, sizeBytes: number) => ({
      ...base.artifacts[0],
      id,
      path: id,
      filename: id,
      sizeBytes,
      size: sizeBytes,
    })
    const model = createCompatibilityModel({
      artifacts: [
        makeArtifact('model-Q8_0.gguf', 4_000),
        makeArtifact('model-Q4_K_M-00001-of-00002.gguf', 1_500),
        makeArtifact('model-Q4_K_M-00002-of-00002.gguf', 1_500),
        makeArtifact('mmproj-model-f16.gguf', 500),
      ],
    })
    const controller = new ModelCatalogController({ createId: () => 'job-gguf' })

    const job = await controller.createDownloadJob({ model, runtime: 'llama.cpp' })

    expect(job.artifacts.map((artifact) => artifact.filename)).toEqual([
      'model-Q4_K_M-00001-of-00002.gguf',
      'model-Q4_K_M-00002-of-00002.gguf',
    ])
  })

  it('pairs an exact-SoC NPU LiteRT variant with its generic fallback', async () => {
    const base = createCompatibilityModel().artifacts[0]
    const generic = {
      ...base,
      id: 'generic',
      path: 'gemma-generic.litertlm',
      filename: 'gemma-generic.litertlm',
      format: 'litertlm' as const,
      runtime: 'litert-lm' as const,
      backendTargets: ['cpu', 'gpu'] as Array<'cpu' | 'gpu'>,
    }
    const npu = {
      ...generic,
      id: 'sm8650',
      path: 'gemma-sm8650.litertlm',
      filename: 'gemma-sm8650.litertlm',
      backendTargets: ['npu'] as Array<'npu'>,
      socModels: ['SM8650'],
      vendorRuntime: { vendor: 'qualcomm' as const },
    }
    const model = createCompatibilityModel({
      formats: ['litertlm'],
      runtimeCandidates: ['litert-lm'],
      artifacts: [generic, npu],
    })
    const controller = new ModelCatalogController({ createId: () => 'job-npu' })

    const job = await controller.createDownloadJob({
      model,
      runtime: 'litert-lm',
      device: {
        soc: 'Qualcomm SM8650',
        npu: 'Qualcomm SM8650',
        supportedRuntimes: ['litert-lm'],
        supportedFormats: ['litertlm'],
        ramBytes: 8_000_000_000,
        availableStorageBytes: 8_000_000_000,
      },
    })

    expect(job.artifacts.map((artifact) => artifact.id)).toEqual(['generic', 'sm8650'])
    expect(job.artifacts.find((artifact) => artifact.id === 'sm8650')?.fallbackArtifactId).toBe('generic')
  })

  it('does not select a partial SoC-name NPU variant', async () => {
    const base = createCompatibilityModel().artifacts[0]
    const generic = {
      ...base,
      id: 'generic',
      path: 'gemma-generic.litertlm',
      filename: 'gemma-generic.litertlm',
      format: 'litertlm' as const,
      runtime: 'litert-lm' as const,
      backendTargets: ['cpu', 'gpu'] as Array<'cpu' | 'gpu'>,
    }
    const npu = { ...generic, id: 'sm8650', backendTargets: ['npu'] as Array<'npu'>, socModels: ['SM8650'] }
    const model = createCompatibilityModel({
      formats: ['litertlm'],
      runtimeCandidates: ['litert-lm'],
      artifacts: [generic, npu],
    })
    const controller = new ModelCatalogController({ createId: () => 'job-generic' })

    const job = await controller.createDownloadJob({
      model,
      runtime: 'litert-lm',
      device: { soc: 'Qualcomm SM86500', npu: 'present', supportedRuntimes: ['litert-lm'], supportedFormats: ['litertlm'] },
    })

    expect(job.artifacts.map((artifact) => artifact.id)).toEqual(['generic'])
  })

  it('matches Qualcomm SoC bin suffixes like SM8650-AB and SM8750P for NPU selection', async () => {
    const base = createCompatibilityModel().artifacts[0]
    const generic = {
      ...base,
      id: 'generic',
      path: 'gemma-generic.litertlm',
      filename: 'gemma-generic.litertlm',
      format: 'litertlm' as const,
      runtime: 'litert-lm' as const,
      backendTargets: ['cpu', 'gpu'] as Array<'cpu' | 'gpu'>,
    }
    const sm8650 = {
      ...generic,
      id: 'sm8650',
      path: 'gemma-sm8650.litertlm',
      filename: 'gemma-sm8650.litertlm',
      backendTargets: ['npu'] as Array<'npu'>,
      socModels: ['SM8650'],
      vendorRuntime: { vendor: 'qualcomm' as const },
    }
    const sm8750 = {
      ...generic,
      id: 'sm8750',
      path: 'gemma-sm8750.litertlm',
      filename: 'gemma-sm8750.litertlm',
      backendTargets: ['npu'] as Array<'npu'>,
      socModels: ['SM8750'],
      vendorRuntime: { vendor: 'qualcomm' as const },
    }
    const model = createCompatibilityModel({
      formats: ['litertlm'],
      runtimeCandidates: ['litert-lm'],
      artifacts: [generic, sm8650, sm8750],
    })
    const controller = new ModelCatalogController({ createId: () => 'job-suffix' })

    const xiaomi14 = await controller.createDownloadJob({
      model,
      runtime: 'litert-lm',
      device: { soc: 'Qualcomm SM8650-AB', npu: 'present', supportedRuntimes: ['litert-lm'], supportedFormats: ['litertlm'] },
    })
    expect(xiaomi14.artifacts.map((artifact) => artifact.id)).toEqual(['generic', 'sm8650'])

    const xiaomi15 = await controller.createDownloadJob({
      model,
      runtime: 'litert-lm',
      device: { soc: 'Qualcomm SM8750P', npu: 'present', supportedRuntimes: ['litert-lm'], supportedFormats: ['litertlm'] },
    })
    expect(xiaomi15.artifacts.map((artifact) => artifact.id)).toEqual(['generic', 'sm8750'])
  })

  it('does not queue an unpinned or incomplete artifact by default', async () => {
    const model = createCompatibilityModel({ revisionPinned: false })
    const controller = new ModelCatalogController({ createId: () => 'job-1' })

    await expect(controller.createDownloadJob({ model })).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(
      controller.createDownloadJob({
        model: createCompatibilityModel({ artifacts: [{ ...model.artifacts[0], sha256: undefined, hash: undefined }] }),
      }),
    ).rejects.toBeInstanceOf(ModelCatalogError)
  })

  it('expands flagship marketing SoC aliases to canonical silicon IDs for NPU artifact matching', async () => {
    const sha = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    const fetch = createFetch([
      jsonResponse([
        { type: 'file', path: 'gemma-4-E4B-snapdragon_8_gen_3-npu.litertlm', lfs: { oid: sha, size: 3_000_000_000 } },
        { type: 'file', path: 'gemma-4-E4B-snapdragon_8_elite-npu.litertlm', lfs: { oid: sha, size: 3_000_000_000 } },
        { type: 'file', path: 'gemma-4-E4B-8_elite_gen_5-npu.litertlm', lfs: { oid: sha, size: 3_000_000_000 } },
        { type: 'file', path: 'gemma-4-E4B-dimensity_9400-npu.litertlm', lfs: { oid: sha, size: 3_000_000_000 } },
        { type: 'file', path: 'gemma-4-E4B-dimensity_9500-npu.litertlm', lfs: { oid: sha, size: 3_000_000_000 } },
      ]),
    ])
    const adapter = new HuggingFaceModelCatalogAdapter({ fetch, baseUrl: 'https://hf.test' })
    const artifacts = await adapter.listArtifacts('google/gemma-4-E4B-it-litert-lm', '0123456789abcdef0123456789abcdef01234567')

    expect(artifacts[0].socModels).toContain('sm8650')
    expect(artifacts[0].vendorRuntime).toEqual({ vendor: 'qualcomm' })
    expect(artifacts[1].socModels).toContain('sm8750')
    expect(artifacts[2].socModels).toContain('sm8850')
    expect(artifacts[3].socModels).toContain('mt6991')
    expect(artifacts[3].vendorRuntime).toEqual({ vendor: 'mediatek' })
    expect(artifacts[4].socModels).toContain('mt6993')
  })

  it('rolls back download jobs and preserves state when native sink operations throw', async () => {
    const model = createCompatibilityModel()
    const failingEnqueue = new ModelCatalogController({
      sink: {
        enqueue: vi.fn(async () => {
          throw new Error('workmanager_enqueue_failed')
        }),
      },
      createId: () => 'job-rollback',
    })

    await expect(failingEnqueue.createDownloadJob({ model })).rejects.toThrow('workmanager_enqueue_failed')
    expect(await failingEnqueue.listDownloadJobs()).toHaveLength(0)

    const failingPause = new ModelCatalogController({
      sink: {
        enqueue: vi.fn(async () => undefined),
        pause: vi.fn(async () => {
          throw new Error('native_pause_failed')
        }),
      },
      createId: () => 'job-keep-state',
    })
    await failingPause.createDownloadJob({ model })
    await expect(failingPause.pauseDownload('job-keep-state')).rejects.toThrow('native_pause_failed')
    expect((await failingPause.listDownloadJobs())[0]?.status).toBe('queued')
  })
})
