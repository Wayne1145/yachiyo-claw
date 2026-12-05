/** @vitest-environment jsdom */
import { MantineProvider } from '@mantine/core'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AnchorHTMLAttributes, ComponentProps, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OAuthCallbackForm } from './OAuthCallbackForm'
import { Sub2ApiAccountsSection } from './Sub2ApiAccountsSection'

const bridge = vi.hoisted(() => ({
  launchUrl: vi.fn(),
  openLink: vi.fn(),
  writeClipboard: vi.fn(),
  request: vi.fn(),
}))

vi.mock('@capacitor/app-launcher', () => ({ AppLauncher: { openUrl: bridge.launchUrl } }))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'android', isNativePlatform: () => true },
  CapacitorHttp: { request: bridge.request },
}))
vi.mock('@/platform', () => ({ default: { openLink: bridge.openLink } }))
vi.mock('@/platform/native/yachiyo_chatgpt_account', () => ({
  chatGptAccountNative: { copyAuthorizationLink: bridge.writeClipboard },
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      key.replace(/{{(\w+)}}/g, (_, name) => String(values?.[name] ?? '')),
    i18n: { language: 'zh-Hans' },
  }),
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) => <a href={to} {...props} />,
}))
vi.mock('@/components/common/AdaptiveModal', () => ({
  AdaptiveModal: ({ opened, title, children }: { opened: boolean; title: string; children: ReactNode }) =>
    opened ? (
      <div role="dialog" aria-label={title}>
        {children}
      </div>
    ) : null,
}))

const redirectUri = 'http://localhost:1455/auth/callback'
const authorizationUrl = `https://auth.openai.com/oauth/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=fixture-state`
const callbackUrl = `${redirectUri}?code=fixture-code&state=fixture-state`

beforeEach(() => {
  vi.resetAllMocks()
  bridge.launchUrl.mockResolvedValue({ completed: true })
  bridge.writeClipboard.mockResolvedValue(undefined)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }))
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function renderForm(overrides: Partial<ComponentProps<typeof OAuthCallbackForm>> = {}) {
  const onSubmit = vi.fn().mockResolvedValue(undefined)
  const onCancel = vi.fn()
  render(
    <MantineProvider>
      <OAuthCallbackForm
        authorizationUrl={authorizationUrl}
        busy={false}
        onSubmit={onSubmit}
        onCancel={onCancel}
        {...overrides}
      />
    </MantineProvider>
  )
  return { onSubmit, onCancel }
}

describe('OAuth callback form', () => {
  it('copies the generated login link and opens it in Android’s system browser', async () => {
    renderForm()

    const field = screen.getByLabelText('1. 打开登录链接') as HTMLInputElement
    expect(field.value).toBe(authorizationUrl)
    expect(field.readOnly).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '复制登录链接' }))
    expect(await screen.findByText('已复制登录链接')).toBeTruthy()
    expect(bridge.writeClipboard).toHaveBeenCalledExactlyOnceWith({ url: authorizationUrl })

    fireEvent.click(screen.getByRole('button', { name: '在系统浏览器打开' }))
    expect(bridge.launchUrl).toHaveBeenCalledExactlyOnceWith({ url: authorizationUrl })
    expect(bridge.openLink).not.toHaveBeenCalled()
  })

  it('requires a callback, keeps it masked, and clears it after successful submission', async () => {
    const { onSubmit } = renderForm()
    const field = screen.getByLabelText('2. 粘贴回调地址') as HTMLInputElement
    const submit = screen.getByRole('button', { name: '完成登录' }) as HTMLButtonElement
    expect(field.type).toBe('password')
    expect(submit.disabled).toBe(true)
    fireEvent.change(field, { target: { value: ` ${callbackUrl} ` } })
    fireEvent.click(submit)
    await waitFor(() => expect(field.value).toBe(''))
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(callbackUrl)
  })

  it('accepts the Claude code form and lets the user cancel without submitting it', () => {
    const { onCancel, onSubmit } = renderForm({ acceptsClaudeCode: true })
    fireEvent.change(screen.getByLabelText('2. 粘贴回调地址或授权码'), {
      target: { value: 'fixture-code#fixture-state' },
    })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancel).toHaveBeenCalledOnce()
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

const instance = 'https://sub2.example'
const account = { id: 17, name: 'Fixture Codex account', platform: 'openai', type: 'oauth' }
const secondAccount = { ...account, id: 89, name: 'Second Codex account' }
const reply = (data: unknown) => bridge.request.mockResolvedValueOnce({ status: 200, data: { code: 0, data } })

async function connect() {
  reply({ items: [account, secondAccount], pages: 1 })
  render(
    <MantineProvider>
      <Sub2ApiAccountsSection />
    </MantineProvider>
  )
  fireEvent.change(screen.getByLabelText('Sub2API 站点'), { target: { value: instance } })
  fireEvent.change(screen.getByLabelText('Sub2API 管理员密钥'), { target: { value: 'fixture-admin-key' } })
  fireEvent.click(screen.getByRole('button', { name: '连接实例' }))
  return screen.findByRole('button', { name: '开始登录' })
}

describe('Sub2API account settings', () => {
  it('regenerates the link, clears the old callback, and preserves account fields', async () => {
    const start = await connect()
    reply({ auth_url: authorizationUrl, session_id: 'fixture-session' })
    fireEvent.click(start)
    const oldCallback = await screen.findByLabelText('2. 粘贴回调地址')
    fireEvent.change(oldCallback, { target: { value: callbackUrl } })
    fireEvent.change(screen.getByLabelText('账号名称（选填）'), { target: { value: 'Imported Codex' } })
    fireEvent.change(screen.getByLabelText('分组 ID（选填）'), { target: { value: '7' } })

    const newUrl = authorizationUrl.replace('fixture-state', 'renewed-state')
    reply({ auth_url: newUrl, session_id: 'renewed-session' })
    fireEvent.click(screen.getByRole('button', { name: '重新生成链接' }))
    await waitFor(() => expect((screen.getByLabelText('1. 打开登录链接') as HTMLInputElement).value).toBe(newUrl))
    const callback = screen.getByLabelText('2. 粘贴回调地址') as HTMLInputElement
    expect(callback.value).toBe('')
    expect((screen.getByLabelText('账号名称（选填）') as HTMLInputElement).value).toBe('Imported Codex')
    expect((screen.getByLabelText('分组 ID（选填）') as HTMLInputElement).value).toBe('7')
    expect(bridge.launchUrl).not.toHaveBeenCalled()
    expect(bridge.openLink).not.toHaveBeenCalled()
    expect(bridge.request).toHaveBeenCalledTimes(3)

    const finish = screen.getByRole('button', { name: '完成登录并导入' })
    fireEvent.change(callback, { target: { value: callbackUrl } })
    fireEvent.click(finish)
    expect(await screen.findByText('回调不属于当前登录会话，请使用这次打开的链接。')).toBeTruthy()
    expect(bridge.request).toHaveBeenCalledTimes(3)

    reply({ ...account, id: 32 })
    fireEvent.change(callback, { target: { value: callbackUrl.replace('fixture-state', 'renewed-state') } })
    fireEvent.click(finish)
    expect(await screen.findByText('已加入 Sub2API 实例')).toBeTruthy()
    expect(bridge.request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: 'Imported Codex',
          group_ids: [7],
          state: 'renewed-state',
          session_id: 'renewed-session',
        }),
      })
    )
  })

  it('keeps a mismatched state local and submits the matching callback once', async () => {
    const start = await connect()
    reply({ auth_url: authorizationUrl, session_id: 'fixture-session' })
    fireEvent.click(start)

    const field = await screen.findByLabelText('2. 粘贴回调地址')
    const finish = screen.getByRole('button', { name: '完成登录并导入' })
    fireEvent.change(field, { target: { value: callbackUrl.replace('fixture-state', 'different-state') } })
    fireEvent.click(finish)
    expect(await screen.findByText('回调不属于当前登录会话，请使用这次打开的链接。')).toBeTruthy()
    expect(bridge.request).toHaveBeenCalledTimes(2)

    reply({ ...account, id: 32 })
    fireEvent.change(field, { target: { value: callbackUrl } })
    fireEvent.click(finish)
    expect(await screen.findByText('已加入 Sub2API 实例')).toBeTruthy()
    expect(bridge.request).toHaveBeenCalledTimes(3)
    expect(bridge.request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        url: `${instance}/api/v1/admin/openai/create-from-oauth`,
        method: 'POST',
        data: expect.objectContaining({ code: 'fixture-code', state: 'fixture-state', session_id: 'fixture-session' }),
      })
    )
  })

  it('consumes a reset card only after confirming the displayed account', async () => {
    await connect()
    reply({ rate_limit_reset_credits: { available_count: 1 } })
    fireEvent.click(screen.getByRole('button', { name: '查询剩余额度' }))
    const reset = await screen.findByRole('button', { name: '使用重置卡' })
    fireEvent.click(reset)

    const dialog = screen.getByRole('dialog', { name: '确认使用一张重置卡' })
    expect(within(dialog).getByText('将为 Fixture Codex account（账号 #17）消耗一张重置卡。')).toBeTruthy()
    expect(bridge.request).toHaveBeenCalledTimes(2)
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(bridge.request).toHaveBeenCalledTimes(2)

    reply({ windows_reset: 1, quota: { rate_limit_reset_credits: { available_count: 0 } } })
    fireEvent.click(reset)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认使用' }))
    await waitFor(() => expect(bridge.request).toHaveBeenCalledTimes(3))
    expect(bridge.request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        url: `${instance}/api/v1/admin/openai/accounts/17/reset-quota`,
        method: 'POST',
      })
    )
    expect(await screen.findByText('可用重置卡 · 0')).toBeTruthy()
  })
})
