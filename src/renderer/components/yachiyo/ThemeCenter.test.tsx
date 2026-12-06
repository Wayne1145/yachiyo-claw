/** @vitest-environment jsdom */

import { MantineProvider } from '@mantine/core'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { applyActiveTheme, useThemeStore } from '@/stores/themeStore'
import { setNativeLiquidGlassCapabilities } from '@/themes/liquid-glass-quality'
import { MOON_PAPER_THEME_ID } from '@/themes/moon-paper'
import { ThemeCenter } from './ThemeCenter'

vi.mock('@/router', () => ({ router: { navigate: vi.fn() } }))

const validTheme = JSON.stringify({
  schemaVersion: 1,
  id: 'sakura-test',
  name: '樱色测试',
  version: '1.0.0',
  mode: 'light',
  tokens: { 'tint-brand': '#bd5f81' },
})

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
})

beforeEach(async () => {
  await i18n.changeLanguage('zh-Hans')
  localStorage.clear()
  setNativeLiquidGlassCapabilities(undefined)
  useThemeStore.setState({ installed: [], activeThemeId: null, previewingTheme: null })
  applyActiveTheme()
})

function renderCenter() {
  return render(
    <MantineProvider>
      <ThemeCenter />
    </MantineProvider>
  )
}

describe('ThemeCenter', () => {
  it('offers the built-in flow-glass theme as the non-removable default', () => {
    useThemeStore.getState().install(JSON.parse(validTheme))
    useThemeStore.getState().setActive('sakura-test')
    renderCenter()

    expect(screen.getByText('Yachiyo 流光玻璃')).toBeTruthy()
    expect(screen.queryByText('Yachiyo 浅粉')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Yachiyo 流光玻璃' }))

    expect(useThemeStore.getState().activeThemeId).toBeNull()
    expect(document.documentElement.dataset.yachiyoAppearance).toBe('flow-glass')
    expect(document.documentElement.style.getPropertyValue('--chatbox-tint-brand')).toBe('#007aff')
    expect(useThemeStore.getState().installed).toHaveLength(1)
  })

  it('shows exactly two selectable presets and remembers Moonlit Paper after leaving the picker', () => {
    const { unmount, container } = renderCenter()
    expect(container.querySelectorAll('button.yachiyo-theme-preset')).toHaveLength(2)
    const moon = screen.getByRole('button', { name: '月白流云' })
    fireEvent.click(moon)
    expect(moon.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'Yachiyo 流光玻璃' }).getAttribute('aria-pressed')).toBe('false')
    unmount()
    expect(document.documentElement.dataset.yachiyoAppearance).toBe('moon-paper')
    expect(localStorage.getItem('yachiyo:themes:active:v1')).toBe(MOON_PAPER_THEME_ID)
  })

  it('previews safely without persisting, then installs and activates explicitly', () => {
    renderCenter()
    fireEvent.change(screen.getByLabelText('主题 JSON'), { target: { value: validTheme } })
    fireEvent.click(screen.getByRole('button', { name: '预览' }))

    expect(screen.getByRole('status').textContent).toContain('樱色测试')
    expect(localStorage.getItem('yachiyo:themes:active:v1')).toBeNull()
    expect(document.documentElement.style.getPropertyValue('--chatbox-tint-brand')).toBe('#bd5f81')

    fireEvent.click(screen.getByRole('button', { name: '安装并使用' }))
    expect(useThemeStore.getState().activeThemeId).toBe('sakura-test')
    expect(localStorage.getItem('yachiyo:themes:active:v1')).toBe('sakura-test')
    expect(screen.getByText('樱色测试')).toBeTruthy()
  })

  it('rejects executable CSS values before previewing', () => {
    renderCenter()
    fireEvent.change(screen.getByLabelText('主题 JSON'), {
      target: { value: validTheme.replace('#bd5f81', 'url(https://example.invalid/x)') },
    })
    fireEvent.click(screen.getByRole('button', { name: '预览' }))

    expect(screen.getByRole('alert').textContent).toBe('主题包含无效或不安全的颜色值')
    expect(useThemeStore.getState().previewingTheme).toBeNull()
  })

  it('uses an in-app confirmation dialog with Chinese actions when deleting a theme', async () => {
    renderCenter()
    fireEvent.change(screen.getByLabelText('主题 JSON'), { target: { value: validTheme } })
    fireEvent.click(screen.getByRole('button', { name: '安装并使用' }))

    fireEvent.click(screen.getByRole('button', { name: '删除主题 樱色测试' }))
    expect(await screen.findByRole('dialog', { name: '删除主题' })).toBeTruthy()
    expect(screen.getByText('确定删除主题“樱色测试”？此操作无法撤销。')).toBeTruthy()
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }))

    await waitFor(() => expect(useThemeStore.getState().installed).toHaveLength(0))
  })

  it('exposes live Liquid Glass quality switching only while Flow Glass is active', () => {
    renderCenter()
    const fullButton = screen.getByRole('button', { name: '极致折射' })
    const reducedButton = screen.getByRole('button', { name: '省电轻量' })

    fireEvent.click(reducedButton)
    expect(reducedButton.getAttribute('aria-pressed')).toBe('true')
    expect(document.documentElement.dataset.yachiyoLiquidGlassQualityPreference).toBe('reduced')
    expect(document.documentElement.dataset.yachiyoLiquidGlassQuality).toBe('reduced')
    expect(document.querySelector('.yachiyo-glass-live-stage')?.getAttribute('data-quality')).toBe('reduced')

    fireEvent.click(fullButton)
    expect(fullButton.getAttribute('aria-pressed')).toBe('true')
    expect(document.documentElement.dataset.yachiyoLiquidGlassQualityPreference).toBe('full')
    expect(document.querySelector('.yachiyo-glass-live-stage')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '月白流云' }))
    expect(screen.queryByRole('button', { name: '极致折射' })).toBeNull()
    expect(document.querySelector('.yachiyo-glass-live-stage')).toBeNull()
  })

  it('hides the Liquid Glass rendering card when previewing a third-party theme and avoids exposing raw hardware jargon', async () => {
    vi.stubGlobal('CSS', { supports: () => true })
    setNativeLiquidGlassCapabilities({
      tier: 'HARDWARE_AGSL',
      supportsAgsl: true,
      supportsRenderEffect: true,
      supportsCrossWindowBlur: true,
      apiLevel: 35,
      recommendedQuality: 'full',
      powerSaveMode: false,
      reducedMotion: false,
      thermalThrottled: false,
      shaderVersion: 'agsl-specular-rim-v2',
    })
    renderCenter()

    expect(document.querySelector('.yachiyo-glass-hardware-badge')).toBeNull()
    expect(screen.queryByText(/AGSL|HWUI/)).toBeNull()
    expect(screen.getByText('已启用曲面边缘折射与立体高光，适合高刷新率旗舰设备。')).toBeTruthy()
    expect(document.querySelector('.yachiyo-glass-live-stage')?.getAttribute('data-quality')).toBe('full')
    expect(document.querySelector('.yachiyo-preset-sample[data-glass-quality="full"]')).toBeTruthy()

    // Previewing a third-party theme hides the Flow Glass rendering card until preview ends.
    fireEvent.change(screen.getByLabelText('主题 JSON'), { target: { value: validTheme } })
    fireEvent.click(screen.getByRole('button', { name: '预览' }))
    expect(document.querySelector('.yachiyo-glass-live-stage')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '结束' }))
    await waitFor(() => expect(document.querySelector('.yachiyo-glass-live-stage')).toBeTruthy())

    setNativeLiquidGlassCapabilities(undefined)
    vi.unstubAllGlobals()
  })
})
