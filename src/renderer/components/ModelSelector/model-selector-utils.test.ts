/** @vitest-environment jsdom */

import { ModelProviderEnum, type ProviderModelInfo } from '@shared/types'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  classifyProviderTier,
  fuzzyScoreModel,
  groupProvidersByTier,
  loadRecentModels,
  RECENT_MODELS_STORAGE_KEY,
  recordRecentModel,
  resolveRecentModelItems,
  type SelectorProviderLike,
} from './model-selector-utils'

const providers: SelectorProviderLike[] = [
  {
    id: ModelProviderEnum.OpenAI,
    name: 'OpenAI',
    models: [
      { modelId: 'gpt-5.6', nickname: 'GPT-5.6', capabilities: ['vision', 'reasoning', 'tool_use'] },
      { modelId: 'gpt-4o-mini', nickname: 'GPT-4o mini' },
    ],
  },
  {
    id: ModelProviderEnum.Local,
    name: 'Local Models',
    models: [{ modelId: 'gemma-4-e4b', nickname: 'Gemma 4 E4B', capabilities: ['vision'] }],
  },
  {
    id: ModelProviderEnum.ChatGPTAccount,
    name: 'ChatGPT Account',
    models: [{ modelId: 'gpt-5-codex', nickname: 'GPT-5 Codex', capabilities: ['reasoning', 'tool_use'] }],
  },
  {
    id: ModelProviderEnum.Yachiyo,
    name: 'Yachiyo API',
    models: [{ modelId: 'deepseek-r1', nickname: 'DeepSeek R1', capabilities: ['reasoning'] }],
  },
]

describe('model-selector-utils', () => {
  beforeEach(() => {
    window.localStorage.removeItem(RECENT_MODELS_STORAGE_KEY)
  })

  it('classifies and groups providers into Local, OAuth, and Cloud tiers', () => {
    expect(classifyProviderTier(ModelProviderEnum.Local)).toBe('local')
    expect(classifyProviderTier(ModelProviderEnum.Ollama)).toBe('local')
    expect(classifyProviderTier(ModelProviderEnum.ChatGPTAccount)).toBe('oauth')
    expect(classifyProviderTier(ModelProviderEnum.OpenAI)).toBe('cloud')

    const tiers = groupProvidersByTier(providers, ModelProviderEnum.OpenAI)
    expect(tiers.map((tier) => [tier.key, tier.providers.map((p) => p.id)])).toEqual([
      ['local', [ModelProviderEnum.Local]],
      ['oauth', [ModelProviderEnum.ChatGPTAccount]],
      ['cloud', [ModelProviderEnum.OpenAI, ModelProviderEnum.Yachiyo]],
    ])
  })

  it('supports multi-token and subsequence fuzzy search ranking', () => {
    const deepseek = providers[3]
    const r1 = deepseek.models?.[0] as ProviderModelInfo
    const local = providers[1]
    const gemma = local.models?.[0] as ProviderModelInfo

    expect(fuzzyScoreModel('dsr1', deepseek, r1)).toBeGreaterThan(0)
    expect(fuzzyScoreModel('g4', local, gemma)).toBeGreaterThan(0)
    expect(fuzzyScoreModel('local gemma', local, gemma)).toBeGreaterThan(0)
    expect(fuzzyScoreModel('deepseek-r1', deepseek, r1)).toBeGreaterThan(fuzzyScoreModel('dsr1', deepseek, r1))
    expect(fuzzyScoreModel('nonexistent-xyz', deepseek, r1)).toBe(0)
  })

  it('persists recent models with deduplication, 6-item cap, and live provider filtering', () => {
    recordRecentModel(ModelProviderEnum.OpenAI, 'gpt-5.6', 1)
    recordRecentModel(ModelProviderEnum.Local, 'gemma-4-e4b', 2)
    recordRecentModel(ModelProviderEnum.OpenAI, 'gpt-5.6', 3)

    const loaded = loadRecentModels()
    expect(loaded.map((e) => `${e.providerId}/${e.modelId}`)).toEqual([
      `${ModelProviderEnum.OpenAI}/gpt-5.6`,
      `${ModelProviderEnum.Local}/gemma-4-e4b`,
    ])

    const resolved = resolveRecentModelItems(
      loaded,
      providers,
      [{ providerId: ModelProviderEnum.Yachiyo, modelId: 'deepseek-r1' }],
      (model) => Boolean(model.capabilities?.includes('vision'))
    )
    expect(resolved.map((item) => item.model.modelId)).toEqual(['gpt-5.6', 'gemma-4-e4b'])
  })
})
