/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { AnchorHTMLAttributes } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IconPuzzle } from '@tabler/icons-react'

const state = vi.hoisted(() => ({ enabled: true, allowPlugin: true, pathname: '/settings' }))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, replace: _replace, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string; replace?: boolean }) => (
    <a href={to} {...props} />
  ),
  useRouterState: ({ select }: { select: (value: unknown) => unknown }) =>
    select({ location: { pathname: state.pathname } }),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params
        ? Object.entries(params).reduce((acc, [name, val]) => acc.replace(`{{${name}}}`, String(val)), key)
        : key,
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}))
vi.mock('@/components/yachiyo/AndroidAppShellContext', () => ({ useInAndroidAppShell: () => true }))
vi.mock('@/features/builtin-features', () => ({ registerBuiltinFeatures: vi.fn() }))
vi.mock('@/features/builtin-feature-ui', () => ({ registerBuiltinFeatureUi: vi.fn() }))
vi.mock('@/features/feature-runtime', () => ({
  getEnabledFeatureIds: () => new Set(state.enabled ? ['plugins', 'speech'] : []),
  resolveRendererFeaturePlatform: () => 'android',
}))
vi.mock('@/features/ui-registry', () => ({
  getSettingsEntries: (group: string, { enabledFeatureIds }: { enabledFeatureIds: Set<string> }) =>
    group === 'app' && enabledFeatureIds.has('speech')
      ? [{ route: '/settings/speech', label: '语音服务', detail: 'ASR TTS', icon: IconPuzzle, order: 100 }]
      : [],
}))
vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: (select: (value: unknown) => unknown) => select({ featureOverrides: { speech: state.enabled } }),
}))
vi.mock('@/plugins/plugin-store', () => ({
  usePluginStore: (select: (value: unknown) => unknown) =>
    select({
      installed: [
        {
          manifest: {
            id: 'demo',
            contributions: {
              settingsEntries: [
                { route: '/plugin/demo', label: 'Demo plugin', detail: 'Plugin preferences', group: 'app', order: 500 },
              ],
            },
          },
        },
      ],
      contributionPluginIds: state.allowPlugin ? ['demo'] : [],
    }),
}))

import { SettingsNavigation } from './SettingsNavigation'
import { resolveSettingsEntrySummary } from './settings-catalog'
import { useUpdateStore } from '@/stores/updateStore'

afterEach(cleanup)
beforeEach(() => {
  state.enabled = true
  state.allowPlugin = true
  state.pathname = '/settings'
  useUpdateStore.setState({
    status: 'idle',
    version: null,
    progress: 0,
    paused: false,
    dismissedVersion: null,
    dialogOpen: false,
  })
})

describe('settings navigation', () => {
  it('searches descriptions and keywords and restores all entries when cleared', () => {
    render(<SettingsNavigation />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '备份' } })
    expect(screen.getByRole('link', { name: /通用设置/ }).getAttribute('href')).toBe('/settings/general')
    expect(screen.queryByRole('link', { name: /主题外观/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }))
    expect(screen.getByRole('link', { name: /主题外观/ })).toBeTruthy()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzzz-no-match' } })
    expect(screen.getByRole('status').textContent).toContain('没有找到相关设置')
    cleanup()
    render(<SettingsNavigation />)
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('zzzz-no-match')
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }))
  })

  it('preserves feature gates and only shows approved plugin contributions', () => {
    state.enabled = false
    render(<SettingsNavigation />)
    expect(screen.queryByRole('link', { name: /语音服务/ })).toBeNull()
    expect(screen.queryByRole('link', { name: /Demo plugin/ })).toBeNull()
    cleanup()
    state.enabled = true
    state.allowPlugin = false
    render(<SettingsNavigation />)
    expect(screen.getByRole('link', { name: /语音服务/ })).toBeTruthy()
    expect(screen.queryByRole('link', { name: /Demo plugin/ })).toBeNull()
  })

  it('keeps plugin routes and the dedicated Yachiyo destination navigable', () => {
    state.pathname = '/settings/provider/yachiyo'
    render(<SettingsNavigation compact />)
    expect(screen.getByRole('link', { name: 'Yachiyo API' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('link', { name: '其他 API' }).getAttribute('aria-current')).toBeNull()
    expect(screen.getByRole('link', { name: 'Demo plugin' }).getAttribute('href')).toBe('/plugin/demo')
  })

  it('unifies Themes with /settings in wide split-pane mode and highlights normalized paths', () => {
    state.pathname = '/settings/'
    render(<SettingsNavigation compact widePane selectedRoute="/settings/themes" />)
    const themesLink = screen.getByRole('link', { name: '主题外观' })
    expect(themesLink.getAttribute('href')).toBe('/settings')
    expect(themesLink.getAttribute('aria-current')).toBe('page')
  })

  it('clears search on Escape and resolves live Settings Home summaries cleanly', () => {
    render(<SettingsNavigation />)
    const searchbox = screen.getByRole('searchbox') as HTMLInputElement
    fireEvent.change(searchbox, { target: { value: '备份' } })
    expect(searchbox.value).toBe('备份')
    fireEvent.keyDown(searchbox, { key: 'Escape' })
    expect(searchbox.value).toBe('')

    const identity = (key: string) => key
    expect(
      resolveSettingsEntrySummary(
        '/settings/themes',
        { activeThemeId: null, liquidGlassHardwareTier: 'HARDWARE_AGSL' },
        identity
      )
    ).toEqual({ text: 'Yachiyo 流光玻璃', tone: 'default' })
    expect(
      resolveSettingsEntrySummary(
        '/settings/themes',
        { activeThemeId: 'yachiyo-moon-paper', liquidGlassHardwareTier: 'HARDWARE_AGSL' },
        identity
      )
    ).toEqual({ text: '月白流云', tone: 'default' })
    expect(
      resolveSettingsEntrySummary(
        '/settings/provider',
        { providers: { openai: { apiKey: 'sk-1' }, yachiyo: { apiKey: 'sk-y' } } },
        identity
      )
    ).toEqual({ text: '1 已配置', tone: 'positive' })
    expect(
      resolveSettingsEntrySummary(
        '/settings/default-models',
        {
          providers: { openai: { models: [{ modelId: 'gpt-5', nickname: 'GPT-5' }] } },
          defaultChatModel: { provider: 'openai', model: 'gpt-5' },
        },
        identity
      )
    ).toEqual({ text: 'GPT-5', tone: 'accent' })
    expect(
      resolveSettingsEntrySummary(
        '/settings/mcp',
        { mcp: { enabledBuiltinServers: ['time'], servers: [{ enabled: true }, { enabled: false }] } },
        identity
      )
    ).toEqual({ text: '2 可用', tone: 'positive' })
    expect(
      resolveSettingsEntrySummary('/settings/skills', { skills: { enabledSkillNames: ['a', 'b', 'c'] } }, identity)
    ).toEqual({ text: '3 可用', tone: 'positive' })
    expect(resolveSettingsEntrySummary('/settings/user-memory', { hasSharedUserMemory: true }, identity)).toEqual({
      text: '已配置',
      tone: 'positive',
    })
    expect(
      resolveSettingsEntrySummary('/about', { updateStatus: 'available', updateVersion: '0.0.33' }, identity)
    ).toEqual({
      text: '发现新版本 v0.0.33',
      tone: 'positive',
    })
    expect(
      resolveSettingsEntrySummary('/about', { updateStatus: 'downloading', updateProgress: 68 }, identity)
    ).toEqual({
      text: '下载中 68%',
      tone: 'accent',
    })
    expect(resolveSettingsEntrySummary('/about', { updateStatus: 'downloaded' }, identity)).toEqual({
      text: '待安装',
      tone: 'positive',
    })
    expect(resolveSettingsEntrySummary('/about', { updateStatus: 'idle', appVersion: '0.0.32' }, identity)).toEqual({
      text: 'v0.0.32',
      tone: 'default',
    })
  })

  it('surfaces a live Apple-style Software Update banner at the top of Settings Home and reopens the dialog on tap', () => {
    useUpdateStore.setState({
      status: 'available',
      version: '0.0.33',
      dismissedVersion: '0.0.33',
      dialogOpen: false,
    })
    render(<SettingsNavigation />)
    const banner = screen.getByTestId('settings-update-banner')
    expect(banner.textContent).toContain('0.0.33')
    fireEvent.click(banner)
    expect(useUpdateStore.getState().dialogOpen).toBe(true)
    expect(useUpdateStore.getState().dismissedVersion).toBeNull()

    // Searching hides the top banner and finds Software Update & About by auto-update keywords.
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '自动更新' } })
    expect(screen.queryByTestId('settings-update-banner')).toBeNull()
    expect(screen.getByRole('link', { name: /软件更新与关于/ }).getAttribute('href')).toBe('/about')
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }))
  })

  it('surfaces an error update banner on Settings Home and reopens update dialog on tap (#639 P1-3)', () => {
    useUpdateStore.setState({
      status: 'error',
      version: '0.0.34',
      error: '当前下载线路长时间无数据响应',
      dismissedVersion: '0.0.34',
      dialogOpen: false,
    })
    render(<SettingsNavigation />)
    const banner = screen.getByTestId('settings-update-banner')
    expect(banner.getAttribute('data-status')).toBe('error')
    expect(banner.getAttribute('data-tone')).toBe('warning')
    expect(banner.textContent).toContain('软件更新遇到问题')
    expect(banner.textContent).toContain('重试')

    fireEvent.click(banner)
    expect(useUpdateStore.getState().dialogOpen).toBe(true)
    expect(useUpdateStore.getState().dismissedVersion).toBeNull()
  })
})
