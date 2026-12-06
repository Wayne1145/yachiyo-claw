import { ModelProviderEnum, ModelProviderType, type Settings } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { settingsStore } from '@/stores/settingsStore'
import {
  createYachiyoApiSettingsPatch,
  hasConfiguredModelProvider,
  isAllowedAndroidShellPath,
  normalizeAndroidShellPathname,
  resolveAndroidShellBackAction,
  resolveAndroidShellParentPath,
  resolveAndroidShellTab,
  resolveAndroidShellWorkspaceView,
  resolveSettingsBackTarget,
  shouldUseAndroidAppShell,
  YACHIYO_API_BASE_URL,
  YACHIYO_API_PROVIDER_ID,
} from './android-app-shell'

const emptySettings = (): Pick<Settings, 'customProviders' | 'defaultChatModel' | 'licenseKey' | 'providers'> => ({
  customProviders: [],
  defaultChatModel: undefined,
  licenseKey: '',
  providers: {},
})

describe('Android app shell state', () => {
  it('enables the dedicated shell for Android builds and their web previews', () => {
    expect(shouldUseAndroidAppShell('mobile', 'android')).toBe(true)
    expect(shouldUseAndroidAppShell('web', 'android')).toBe(true)
    expect(shouldUseAndroidAppShell('web', 'web')).toBe(false)
    expect(shouldUseAndroidAppShell('mobile', 'ios')).toBe(false)
    expect(shouldUseAndroidAppShell('desktop', 'android')).toBe(false)
  })

  it('maps settings and Android agent task routes', () => {
    expect(isAllowedAndroidShellPath('/settings/usage')).toBe(true)
    expect(isAllowedAndroidShellPath('/settings/realtime')).toBe(true)
    expect(resolveAndroidShellTab('/')).toBe('chat')
    expect(resolveAndroidShellTab('/session/123')).toBe('chat')
    expect(resolveAndroidShellTab('/settings/provider')).toBe('settings')
    expect(resolveAndroidShellTab('/about')).toBe('settings')
    expect(resolveAndroidShellTab('/tasks')).toBe('tasks')
    expect(resolveAndroidShellTab('/interactive')).toBe('interactive')
    expect(resolveAndroidShellTab('/', 'tasks')).toBe('tasks')
    expect(resolveAndroidShellTab('/settings', 'tasks')).toBe('tasks')
    expect(resolveAndroidShellTab('/task')).toBe('chat')
    expect(resolveAndroidShellTab('/task/agent-1')).toBe('chat')
    expect(isAllowedAndroidShellPath('/')).toBe(true)
    expect(isAllowedAndroidShellPath('/session/123')).toBe(true)
    expect(isAllowedAndroidShellPath('/settings/provider')).toBe(true)
    expect(isAllowedAndroidShellPath('/task')).toBe(true)
    expect(isAllowedAndroidShellPath('/task/agent-1')).toBe(true)
    expect(isAllowedAndroidShellPath('/tasks')).toBe(true)
    expect(isAllowedAndroidShellPath('/interactive')).toBe(true)
    expect(isAllowedAndroidShellPath('/plugin/weather')).toBe(true)
    expect(isAllowedAndroidShellPath('/copilots/featured')).toBe(false)
    expect(isAllowedAndroidShellPath('/image-creator')).toBe(false)
  })

  it('removes a disabled feature tab and its owned route together', () => {
    const previous = settingsStore.getState().featureOverrides
    try {
      settingsStore.setState({ featureOverrides: { ...previous, interactive: false } })
      expect(resolveAndroidShellTab('/interactive')).toBe('chat')
      expect(isAllowedAndroidShellPath('/interactive')).toBe(false)
    } finally {
      settingsStore.setState({ featureOverrides: previous })
    }
  })

  it('rejects plugin routes when the global plugin feature is disabled', () => {
    const previous = settingsStore.getState().featureOverrides
    try {
      settingsStore.setState({ featureOverrides: { ...previous, plugins: false } })
      expect(isAllowedAndroidShellPath('/plugin/weather')).toBe(false)
      expect(isAllowedAndroidShellPath('/plugin/weather/settings')).toBe(false)
    } finally {
      settingsStore.setState({ featureOverrides: previous })
    }
  })

  it('handles Android back gestures without consulting stale browser history', () => {
    expect(resolveAndroidShellBackAction('/settings/provider')).toBe('settings')
    expect(resolveAndroidShellBackAction('/about')).toBe('settings')
    expect(resolveAndroidShellBackAction('/settings')).toBe('chat')
    expect(resolveAndroidShellBackAction('/tasks')).toBe('chat')
    expect(resolveAndroidShellBackAction('/interactive')).toBe('chat')
    expect(resolveAndroidShellBackAction('/plugin/weather')).toBe('chat')
    expect(resolveAndroidShellBackAction('/')).toBe('minimize')
    expect(resolveAndroidShellBackAction('/session/chat-1')).toBe('minimize')
    expect(resolveAndroidShellBackAction('/task/agent-1')).toBe('minimize')
  })

  it('resolves the current tab hierarchy before leaving the tab', () => {
    expect(resolveAndroidShellParentPath('/settings/provider/yachiyo')).toBe('/settings')
    expect(resolveAndroidShellParentPath('/settings/provider/yachiyo/')).toBe('/settings')
    expect(resolveAndroidShellParentPath('/settings/provider/openai')).toBe('/settings/provider')
    expect(resolveAndroidShellParentPath('/settings/provider/openai/advanced')).toBe('/settings/provider')
    expect(resolveAndroidShellParentPath('/settings/provider')).toBe('/settings')
    expect(resolveAndroidShellParentPath('/settings/themes')).toBe('/settings')
    expect(resolveAndroidShellParentPath('/plugin/weather/details')).toBe('/plugin/weather')
    expect(resolveAndroidShellParentPath('/plugin/weather')).toBe('/settings/plugins')
    expect(resolveAndroidShellParentPath('/about')).toBe('/settings')
    expect(resolveAndroidShellParentPath('/settings')).toBeUndefined()
    expect(resolveAndroidShellParentPath('/settings/')).toBeUndefined()
    expect(resolveAndroidShellParentPath('/session/chat-1')).toBeUndefined()
  })

  it('normalizes trailing slashes and resolves non-looping settings back targets across screen layouts', () => {
    expect(normalizeAndroidShellPathname('/settings/')).toBe('/settings')
    expect(normalizeAndroidShellPathname('/settings/general/?foo=1')).toBe('/settings/general')
    expect(resolveAndroidShellWorkspaceView('/settings/')).toBe('settings')
    expect(resolveAndroidShellBackAction('/settings/')).toBe('chat')
    expect(isAllowedAndroidShellPath('/settings/')).toBe(true)

    expect(resolveSettingsBackTarget('/settings/', { isSmallScreen: false, inAndroidAppShell: false })).toBeUndefined()
    expect(
      resolveSettingsBackTarget('/settings/provider/openai', { isSmallScreen: true, inAndroidAppShell: false })
    ).toBe('/settings/provider')
    expect(
      resolveSettingsBackTarget('/settings/provider/openai', { isSmallScreen: false, inAndroidAppShell: false })
    ).toBe('/settings')
    expect(
      resolveSettingsBackTarget('/settings/provider/yachiyo', { isSmallScreen: true, inAndroidAppShell: true })
    ).toBe('/settings')
  })

  it('renders an explicitly selected task workspace above settings routes', () => {
    expect(resolveAndroidShellWorkspaceView('/settings')).toBe('settings')
    expect(resolveAndroidShellWorkspaceView('/about')).toBe('about')
    expect(resolveAndroidShellWorkspaceView('/settings', 'tasks')).toBe('tasks')
    expect(resolveAndroidShellWorkspaceView('/settings/provider', 'tasks')).toBe('tasks')
    expect(resolveAndroidShellWorkspaceView('/about', 'tasks')).toBe('tasks')
  })

  it('recognizes usable remote credentials and keyless local providers', () => {
    expect(hasConfiguredModelProvider(emptySettings())).toBe(false)
    expect(
      hasConfiguredModelProvider({
        customProviders: [],
        licenseKey: '',
        providers: { openai: { apiKey: 'sk-test' } },
      })
    ).toBe(true)
    expect(
      hasConfiguredModelProvider({
        customProviders: [],
        licenseKey: '',
        providers: { ollama: { models: [{ modelId: 'local-model' }] } },
      })
    ).toBe(true)
    expect(
      hasConfiguredModelProvider({
        customProviders: [],
        licenseKey: '',
        providers: { [ModelProviderEnum.Local]: { models: [{ modelId: 'offline-model' }] } },
      })
    ).toBe(true)
    expect(
      hasConfiguredModelProvider({
        customProviders: [],
        licenseKey: '',
        providers: { [ModelProviderEnum.ChatGPTAccount]: { models: [{ modelId: 'gpt-5-codex' }] } },
      })
    ).toBe(true)
    expect(
      hasConfiguredModelProvider({
        customProviders: [
          { id: 'custom-provider-empty', name: 'Empty', type: ModelProviderType.OpenAI, isCustom: true },
        ],
        licenseKey: '',
        providers: { 'custom-provider-empty': { apiKey: 'sk-test' } },
      })
    ).toBe(false)
  })
})

describe('Yachiyo API onboarding configuration', () => {
  it('configures the built-in Chat Completions provider while preserving existing settings', () => {
    const settings = emptySettings()
    settings.providers = { openai: { apiKey: 'existing-key' } }

    const models = [{ modelId: 'gpt-upstream-current', type: 'chat' as const }]
    const patch = createYachiyoApiSettingsPatch(settings, '  sk-yachiyo-test  ', models)
    const yachiyo = patch.providers?.[YACHIYO_API_PROVIDER_ID]

    expect(patch.providers?.openai?.apiKey).toBe('existing-key')
    expect(patch.customProviders).toBeUndefined()
    expect(yachiyo).toMatchObject({
      apiKey: 'sk-yachiyo-test',
      apiHost: YACHIYO_API_BASE_URL,
      apiPath: '/chat/completions',
      models,
    })
    expect(yachiyo?.models?.[0]?.capabilities).toEqual(['vision', 'tool_use', 'reasoning'])
    expect(patch.defaultChatModel).toEqual({
      provider: ModelProviderEnum.Yachiyo,
      model: 'gpt-upstream-current',
    })
  })

  it('updates the built-in provider without dropping its existing settings', () => {
    const first = createYachiyoApiSettingsPatch(emptySettings(), 'first-key')
    const second = createYachiyoApiSettingsPatch(
      {
        customProviders: [],
        defaultChatModel: first.defaultChatModel,
        licenseKey: '',
        providers: {
          ...first.providers,
          [ModelProviderEnum.Yachiyo]: {
            ...first.providers?.[ModelProviderEnum.Yachiyo],
            useProxy: true,
          },
        },
      },
      'second-key'
    )

    expect(second.providers?.[YACHIYO_API_PROVIDER_ID]?.apiKey).toBe('second-key')
    expect(second.providers?.[YACHIYO_API_PROVIDER_ID]?.useProxy).toBe(true)
  })

  it('adds full chat capabilities to dynamically discovered Yachiyo GPT models', () => {
    const patch = createYachiyoApiSettingsPatch(emptySettings(), 'test-key', [
      { modelId: 'gpt-5.6-mini', type: 'chat', capabilities: ['web_search'] },
    ])

    expect(patch.providers?.[YACHIYO_API_PROVIDER_ID]?.models).toEqual([
      expect.objectContaining({
        modelId: 'gpt-5.6-mini',
        capabilities: ['web_search', 'vision', 'tool_use', 'reasoning'],
      }),
    ])
  })

  it('rejects an empty key without mutating settings', () => {
    expect(() => createYachiyoApiSettingsPatch(emptySettings(), '   ')).toThrow('api_key_required')
  })

  it('saves a key without requiring any model or network validation', () => {
    const patch = createYachiyoApiSettingsPatch(emptySettings(), 'new-key')
    expect(patch.providers?.yachiyo?.apiKey).toBe('new-key')
    expect(patch.providers?.yachiyo?.models).toBeUndefined()
    expect(patch.defaultChatModel?.model).toBe('')
  })

  it('replaces retired selections with a current chat model, not an embedding model', () => {
    const settings = { ...emptySettings(), defaultChatModel: { provider: ModelProviderEnum.Yachiyo, model: 'gpt-5.6' } }
    const patch = createYachiyoApiSettingsPatch(settings, 'new-key', [
      { modelId: 'text-embedding-current', type: 'chat' },
      { modelId: 'available-chat', type: 'chat' },
    ])
    expect(patch.defaultChatModel?.model).toBe('available-chat')
  })

  it('preserves an available selection and transport while replacing the remote list', () => {
    const settings = {
      ...emptySettings(),
      defaultChatModel: { provider: ModelProviderEnum.Yachiyo, model: 'chosen' },
      providers: {
        yachiyo: { models: [{ modelId: 'chosen', apiStyle: 'openai-responses' as const }, { modelId: 'retired' }] },
      },
    }
    const patch = createYachiyoApiSettingsPatch(settings, 'new-key', [{ modelId: 'another' }, { modelId: 'chosen' }])
    expect(patch.defaultChatModel?.model).toBe('chosen')
    expect(patch.providers?.yachiyo?.models?.map((model) => model.modelId)).toEqual(['another', 'chosen'])
    expect(patch.providers?.yachiyo?.models?.[1].apiStyle).toBe('openai-responses')
  })
})
