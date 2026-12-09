/**
 * @vitest-environment jsdom
 */
import { MantineProvider } from '@mantine/core'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { yachiyoInteractiveEnglish } from '@/i18n/yachiyo-resources-interactive'
import platform from '@/platform'
import { YachiyoApiOnboarding } from './YachiyoApiOnboarding'

beforeAll(() => {
  const simplifiedChinese = Object.fromEntries(Object.keys(yachiyoInteractiveEnglish).map((key) => [key, key]))
  i18n.addResourceBundle('en', 'translation', yachiyoInteractiveEnglish, true, true)
  i18n.addResourceBundle('zh-Hans', 'translation', simplifiedChinese, true, true)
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
})

afterEach(cleanup)

function renderOnboarding(onSubmit = vi.fn(), onOpenProviders = vi.fn()) {
  render(
    <MantineProvider>
      <YachiyoApiOnboarding onSubmit={onSubmit} onOpenProviders={onOpenProviders} />
    </MantineProvider>
  )
  return { onSubmit, onOpenProviders }
}

describe('YachiyoApiOnboarding', () => {
  it('shows Yachiyo defaults without legacy Chatbox branding', () => {
    renderOnboarding()

    expect(screen.getByRole('heading', { name: '连接 Yachiyo API' })).toBeTruthy()
    expect(screen.getByText('api.yachiyo8000.cn/v1')).toBeTruthy()
    expect(screen.getByText('保存后自动获取模型列表')).toBeTruthy()
    expect(screen.queryByText('gpt-5.6')).toBeNull()
    expect(screen.queryByText(/Chatbox/i)).toBeNull()
    expect(screen.getByLabelText(/API (?:Key|密钥)/).getAttribute('type')).toBe('password')
  })

  it('validates and submits the key without placing it in visible text', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    renderOnboarding(onSubmit)

    fireEvent.click(screen.getByRole('button', { name: '保存并开始' }))
    expect(screen.getByText('请输入 API Key')).toBeTruthy()

    const input = screen.getByLabelText(/API (?:Key|密钥)/)
    fireEvent.change(input, { target: { value: 'sk-private-test' } })
    fireEvent.click(screen.getByRole('button', { name: '保存并开始' }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('sk-private-test'))
    expect(screen.queryByText('sk-private-test')).toBeNull()
    expect((input as HTMLInputElement).value).toBe('')
  })

  it.each([[new Error('settings_persist_failed'), 'API Key 安全保存失败，请重试']])(
    'keeps the key editable after a recoverable validation failure',
    async (failure, message) => {
      const onSubmit = vi.fn().mockRejectedValue(failure)
      renderOnboarding(onSubmit)
      const input = screen.getByLabelText(/API (?:Key|密钥)/)

      fireEvent.change(input, { target: { value: 'sk-retry-me' } })
      fireEvent.click(screen.getByRole('button', { name: '保存并开始' }))

      expect(await screen.findByText(message)).toBeTruthy()
      expect((input as HTMLInputElement).value).toBe('sk-retry-me')
    }
  )

  it('opens the existing provider settings for other APIs', () => {
    const onOpenProviders = vi.fn()
    renderOnboarding(vi.fn(), onOpenProviders)

    fireEvent.click(screen.getByRole('button', { name: '使用其他 API 服务' }))
    expect(onOpenProviders).toHaveBeenCalledOnce()
  })

  it('opens the fixed registration URL and preserves the unsaved key', () => {
    const openLink = vi.spyOn(platform, 'openLink').mockResolvedValue(undefined)
    const { onSubmit } = renderOnboarding()
    const input = screen.getByLabelText(/API (?:Key|密钥)/) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'sk-keep-this' } })
    fireEvent.click(screen.getByRole('button', { name: '注册账号领取免费额度' }))
    expect(openLink).toHaveBeenCalledWith('https://api.yachiyo8000.cn/register')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(input.value).toBe('sk-keep-this')
    openLink.mockRestore()
  })

  it('updates the complete onboarding surface when English is selected', async () => {
    renderOnboarding()

    await act(async () => {
      await i18n.changeLanguage('en')
    })

    expect(screen.getByRole('heading', { name: 'Connect to Yachiyo API' })).toBeTruthy()
    expect(screen.getByLabelText('Default connection details')).toBeTruthy()
    expect(screen.getByText('Service')).toBeTruthy()
    expect(screen.getByText('Model')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save and continue' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Sign up for free credits' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Use another API service' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }))
    expect(screen.getByText('Enter an API Key')).toBeTruthy()
  })

  it('keeps the PasswordInput visibility toggle at least 44x44px for touch accessibility', () => {
    renderOnboarding()
    const toggle = document.querySelector('.mantine-PasswordInput-visibilityToggle') as HTMLButtonElement | null
    expect(toggle).not.toBeNull()
    expect(toggle?.style.width).toBe('44px')
    expect(toggle?.style.height).toBe('44px')
    expect(toggle?.style.minWidth).toBe('44px')
    expect(toggle?.style.minHeight).toBe('44px')
  })

  it('uses platform-appropriate local storage copy instead of claiming Android Keystore on desktop/web', () => {
    const originalType = platform.type
    try {
      ;(platform as { type: string }).type = 'desktop'
      renderOnboarding()
      expect(screen.getByText('密钥仅保存在当前设备本地，不会上传至第三方服务器。')).toBeTruthy()
      expect(screen.queryByText(/Android Keystore/)).toBeNull()
    } finally {
      cleanup()
      ;(platform as { type: string }).type = originalType
    }

    try {
      ;(platform as { type: string }).type = 'mobile'
      renderOnboarding()
      expect(screen.getByText('密钥由 Android Keystore 加密，仅保存在此设备。')).toBeTruthy()
    } finally {
      ;(platform as { type: string }).type = originalType
    }
  })
})
