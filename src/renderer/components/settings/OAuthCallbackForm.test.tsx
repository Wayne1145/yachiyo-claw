/** @vitest-environment jsdom */
import { MantineProvider } from '@mantine/core'
import { ApiError } from '@shared/models/errors'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AnchorHTMLAttributes, ComponentProps, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OAuthCallbackForm } from './OAuthCallbackForm'
import { Sub2ApiAccountsSection } from './Sub2ApiAccountsSection'
import { Sub2ApiBillingCard } from './Sub2ApiBillingCard'
import { Route as PlatformAccountsRoute } from '@/routes/settings/platform-accounts'

const bridge = vi.hoisted(() => ({
  launchUrl: vi.fn(),
  openLink: vi.fn(),
  writeClipboard: vi.fn(),
  request: vi.fn(),
  status: vi.fn(),
  start: vi.fn(),
  submitCallback: vi.fn(),
  cancel: vi.fn(),
  select: vi.fn(),
  signOut: vi.fn(),
  removeProfile: vi.fn(),
  getAccessToken: vi.fn(),
  listChatGptModels: vi.fn(),
  testChatGptAccountModel: vi.fn(),
  fetchSub2ApiBilling: vi.fn(),
  setProviderSettings: vi.fn(),
  providerModels: [] as { modelId: string }[],
}))

vi.mock('@capacitor/app-launcher', () => ({ AppLauncher: { openUrl: bridge.launchUrl } }))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'android', isNativePlatform: () => true },
  CapacitorHttp: { request: bridge.request },
  registerPlugin: () => ({}),
}))
vi.mock('@/platform/native/yachiyo_rust_core', () => ({
  isRustCoreAvailable: vi.fn().mockResolvedValue(false),
  yachiyoRustCoreNative: { validateUrlSsrf: vi.fn(), codexNormalizeRequest: vi.fn() },
}))
vi.mock('@/platform', () => ({ default: { openLink: bridge.openLink } }))
vi.mock('@/platform/native/yachiyo_chatgpt_account', () => ({
  chatGptAccountNative: {
    copyAuthorizationLink: bridge.writeClipboard,
    status: bridge.status,
    start: bridge.start,
    submitCallback: bridge.submitCallback,
    cancel: bridge.cancel,
    select: bridge.select,
    signOut: bridge.signOut,
    removeProfile: bridge.removeProfile,
    getAccessToken: bridge.getAccessToken,
  },
  hasChatGptAccountBridge: () => true,
}))
vi.mock('@/mobile/chatgpt-account', () => ({
  listChatGptModels: bridge.listChatGptModels,
  testChatGptAccountModel: bridge.testChatGptAccountModel,
}))
vi.mock('@/mobile/sub2api-billing', () => ({
  fetchSub2ApiBilling: bridge.fetchSub2ApiBilling,
}))
vi.mock('@/stores/settingsStore', () => ({
  settingsStore: {
    getState: () => ({
      providers: {
        'chatgpt-account': { models: bridge.providerModels },
      },
    }),
  },
  useProviderSettings: () => ({
    providerSettings: { models: bridge.providerModels },
    setProviderSettings: bridge.setProviderSettings,
  }),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      key.replace(/{{(\w+)}}/g, (_, name) => String(values?.[name] ?? '')),
    i18n: { language: 'zh-Hans' },
  }),
}))
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ to, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) => <a href={to} {...props} />,
}))
vi.mock('@/components/common/AdaptiveModal', () => {
  const AdaptiveModal = ({ opened, title, children }: { opened: boolean; title: string; children: ReactNode }) =>
    opened ? (
      <div role="dialog" aria-label={title}>
        {children}
      </div>
    ) : null
  AdaptiveModal.Actions = ({ children }: { children: ReactNode }) => <div>{children}</div>
  AdaptiveModal.CloseButton = ({ children, ...props }: { children?: ReactNode }) => (
    <button type="button" {...props}>
      {children || 'Cancel'}
    </button>
  )
  return { AdaptiveModal }
})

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
  Element.prototype.scrollIntoView = vi.fn()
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

  it('requires a callback, keeps it readable in plain text with one-tap clear, and clears it after successful submission', async () => {
    const { onSubmit } = renderForm()
    const field = screen.getByLabelText('2. 粘贴回调地址') as HTMLTextAreaElement
    const submit = screen.getByRole('button', { name: '完成登录' }) as HTMLButtonElement
    expect(field.tagName).toBe('TEXTAREA')
    expect(submit.disabled).toBe(true)
    fireEvent.change(field, { target: { value: 'https://wrong.example' } })
    fireEvent.click(screen.getByRole('button', { name: '清空' }))
    expect(field.value).toBe('')
    expect(submit.disabled).toBe(true)

    fireEvent.change(field, { target: { value: ` ${callbackUrl} ` } })
    fireEvent.click(submit)
    await waitFor(() => expect(field.value).toBe(''))
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(callbackUrl)
  })

  it('spins only the active action button when regenerating or canceling without spinning the submit button', () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    const onCancel = vi.fn()
    const onRegenerate = vi.fn()
    const { rerender } = render(
      <MantineProvider>
        <OAuthCallbackForm
          authorizationUrl={authorizationUrl}
          busy={true}
          submitting={false}
          regenerating={true}
          canceling={false}
          onSubmit={onSubmit}
          onCancel={onCancel}
          onRegenerate={onRegenerate}
        />
      </MantineProvider>
    )
    expect(screen.getByRole('button', { name: '重新生成链接' }).getAttribute('data-loading')).toBe('true')
    expect(screen.getByRole('button', { name: '完成登录' }).getAttribute('data-loading')).toBeNull()
    expect(screen.getByRole('button', { name: '取消' }).getAttribute('data-loading')).toBeNull()

    rerender(
      <MantineProvider>
        <OAuthCallbackForm
          authorizationUrl={authorizationUrl}
          busy={true}
          submitting={false}
          regenerating={false}
          canceling={true}
          onSubmit={onSubmit}
          onCancel={onCancel}
          onRegenerate={onRegenerate}
        />
      </MantineProvider>
    )
    expect(screen.getByRole('button', { name: '取消' }).getAttribute('data-loading')).toBe('true')
    expect(screen.getByRole('button', { name: '完成登录' }).getAttribute('data-loading')).toBeNull()
    expect(screen.getByRole('button', { name: '重新生成链接' }).getAttribute('data-loading')).toBeNull()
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

  it('submits the pasted callback when pressing Enter in the input', async () => {
    const { onSubmit } = renderForm()
    const field = screen.getByLabelText('2. 粘贴回调地址') as HTMLInputElement
    fireEvent.change(field, { target: { value: callbackUrl } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledExactlyOnceWith(callbackUrl))
    await waitFor(() => expect(field.value).toBe(''))
  })
})

const instance = 'https://sub2.example'
const account = { id: 17, name: 'Fixture Codex account', platform: 'openai', type: 'oauth' }
const secondAccount = { ...account, id: 89, name: 'Second Codex account' }
const reply = (data: unknown) => bridge.request.mockResolvedValueOnce({ status: 200, data: { code: 0, data } })

function connect() {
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

  it('maps Claude 409 reset conflict codes to actionable feedback', async () => {
    await connect()
    const platformInput = screen.getByRole('combobox', { name: '平台' })
    reply({ items: [{ id: 5, name: 'Claude Main', platform: 'anthropic', type: 'oauth' }], pages: 1 })
    fireEvent.click(platformInput)
    fireEvent.click(await screen.findByRole('option', { name: 'Claude' }))
    await waitFor(() => expect(bridge.request).toHaveBeenCalledTimes(2))

    reply({ five_hour: { utilization: 95 } })
    reply({ eligible: true, available_count: 1, credits: [{ redeemable: true }] })
    fireEvent.click(screen.getByRole('button', { name: '查询剩余额度' }))
    const reset = await screen.findByRole('button', { name: '使用重置卡' })
    fireEvent.click(reset)

    bridge.request.mockResolvedValueOnce({ status: 409, data: { reason: 'CLAUDE_RESET_BUSY' } })
    fireEvent.click(within(screen.getByRole('dialog', { name: '确认使用一张重置卡' })).getByRole('button', { name: '确认使用' }))
    expect(await screen.findByText('重置请求正在处理中，请稍后刷新额度核对。')).toBeTruthy()
  })

  it('connects on Enter in the admin key input and keeps submit non-spinning while regenerating', async () => {
    reply({ items: [account], pages: 1 })
    render(
      <MantineProvider>
        <Sub2ApiAccountsSection />
      </MantineProvider>
    )
    fireEvent.change(screen.getByLabelText('Sub2API 站点'), { target: { value: instance } })
    const keyField = screen.getByLabelText('Sub2API 管理员密钥')
    fireEvent.change(keyField, { target: { value: 'fixture-admin-key' } })
    fireEvent.keyDown(keyField, { key: 'Enter' })

    const start = await screen.findByRole('button', { name: '开始登录' })
    reply({ auth_url: authorizationUrl, session_id: 'fixture-session' })
    fireEvent.click(start)
    await screen.findByLabelText('2. 粘贴回调地址')

    let resolveRegenerate!: (value: unknown) => void
    bridge.request.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRegenerate = resolve
      })
    )
    fireEvent.click(screen.getByRole('button', { name: '重新生成链接' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '重新生成链接' }).getAttribute('data-loading')).toBe('true')
    )
    expect(screen.getByRole('button', { name: '完成登录并导入' }).getAttribute('data-loading')).toBeNull()

    resolveRegenerate({ status: 429, data: {} })
    expect(await screen.findByText('实例请求过于频繁，请稍后重试。')).toBeTruthy()
  })
})

describe('Sub2API billing card manual refresh', () => {
  it('does not re-fetch on subsequent apiKey edits when automatic is false and preserves display during same-key refresh', async () => {
    bridge.fetchSub2ApiBilling.mockResolvedValueOnce({
      groupName: 'Default',
      multiplier: 1,
      at: Date.now(),
    })
    const { rerender } = render(
      <MantineProvider>
        <Sub2ApiBillingCard host="https://sub2.example" apiKey="key-1" automatic={false} />
      </MantineProvider>
    )
    expect(bridge.fetchSub2ApiBilling).not.toHaveBeenCalled()

    const refresh = screen.getByRole('button', { name: '刷新账单' }) as HTMLButtonElement
    fireEvent.click(refresh)
    expect(await screen.findByText('Key 所属分组 · Default')).toBeTruthy()
    expect(bridge.fetchSub2ApiBilling).toHaveBeenCalledTimes(1)

    let resolveSecond!: (value: unknown) => void
    bridge.fetchSub2ApiBilling.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSecond = resolve
      })
    )
    fireEvent.click(refresh)
    await waitFor(() => expect(refresh.disabled).toBe(true))
    expect(screen.getByText('Key 所属分组 · Default')).toBeTruthy()
    resolveSecond({ groupName: 'Default', multiplier: 2, at: Date.now() })
    expect(await screen.findByText('有效倍率 · 2×')).toBeTruthy()
    expect(bridge.fetchSub2ApiBilling).toHaveBeenCalledTimes(2)

    rerender(
      <MantineProvider>
        <Sub2ApiBillingCard host="https://sub2.example" apiKey="key-12" automatic={false} />
      </MantineProvider>
    )
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(screen.queryByText('Key 所属分组 · Default')).toBeNull()
    expect(bridge.fetchSub2ApiBilling).toHaveBeenCalledTimes(2)
  })
})

const PlatformAccountsPage = (PlatformAccountsRoute as unknown as { options: { component: () => ReactNode } })
  .options.component

describe('ChatGPT / Codex dual-mode on-device OAuth UI', () => {
  beforeEach(() => {
    bridge.providerModels = []
    bridge.listChatGptModels.mockResolvedValue([{ modelId: 'gpt-5.4' }])
    bridge.testChatGptAccountModel.mockResolvedValue(undefined)
    bridge.start.mockResolvedValue({ authorizationUrl, authMode: 'codex', loopbackListening: true })
    bridge.submitCallback.mockResolvedValue(undefined)
    bridge.select.mockResolvedValue(undefined)
    bridge.removeProfile.mockResolvedValue({ revoked: true })
  })

  it('supports starting Codex desktop OAuth and switching to official ChatGPT OAuth', async () => {
    bridge.status
      .mockResolvedValueOnce({ profiles: [], pending: false })
      .mockResolvedValueOnce({
        profiles: [],
        pending: true,
        pendingAuthMode: 'codex',
        loopbackListening: false,
        authorizationUrl,
      })
      .mockResolvedValueOnce({
        profiles: [
          { id: 'p-codex', email: 'codex@example.com', authMode: 'codex', planType: 'plus', connected: true },
        ],
        activeProfileId: 'p-codex',
        pending: false,
      })

    render(
      <MantineProvider>
        <PlatformAccountsPage />
      </MantineProvider>
    )

    const startCodex = await screen.findByRole('button', { name: '使用 Codex 方式登录' })
    fireEvent.click(startCodex)
    await waitFor(() => expect(bridge.start).toHaveBeenCalledWith({ mode: 'codex' }))
    expect(
      await screen.findByText('本机 1455 端口已被占用，完成登录后请复制浏览器地址栏中的完整回调地址并粘贴到下方。')
    ).toBeTruthy()

    fireEvent.change(screen.getByLabelText('2. 粘贴回调地址'), { target: { value: callbackUrl } })
    fireEvent.click(screen.getByRole('button', { name: '完成登录' }))
    await waitFor(() => expect(bridge.submitCallback).toHaveBeenCalledWith({ callbackUrl }))
    await waitFor(() => expect(bridge.listChatGptModels).toHaveBeenCalledTimes(1))
    expect(await screen.findByText(/当前通道：Codex 后端（chatgpt\.com）.*套餐：plus/)).toBeTruthy()

    // Switch sign-in method to official ChatGPT OAuth while Codex account stays saved.
    fireEvent.click(screen.getByRole('combobox', { name: '登录方式' }))
    fireEvent.click(await screen.findByRole('option', { name: 'ChatGPT 官方应用授权' }))
    const addOfficial = await screen.findByRole('button', { name: '添加 ChatGPT 账号' })
    bridge.status.mockResolvedValueOnce({
      profiles: [{ id: 'p-codex', email: 'codex@example.com', authMode: 'codex', planType: 'plus', connected: true }],
      activeProfileId: 'p-codex',
      pending: true,
      pendingAuthMode: 'chatgpt',
      loopbackListening: true,
      authorizationUrl: 'https://auth.openai.com/api/accounts/authorize?state=s2',
    })
    fireEvent.click(addOfficial)
    await waitFor(() => expect(bridge.start).toHaveBeenLastCalledWith({ mode: 'chatgpt' }))
    // Starting a new login must not spuriously re-fetch the active account's model catalog.
    expect(bridge.listChatGptModels).toHaveBeenCalledTimes(1)
  })

  it('reconnects or removes disconnected profiles using their original mode and surfaces bridge error codes', async () => {
    bridge.status
      .mockResolvedValueOnce({
        profiles: [
          { id: 'p-active', email: 'active@example.com', authMode: 'codex', connected: true },
          { id: 'p-old', email: 'old@example.com', authMode: 'chatgpt', connected: false },
        ],
        activeProfileId: 'p-active',
        pending: false,
      })
      .mockResolvedValueOnce({
        profiles: [{ id: 'p-active', email: 'active@example.com', authMode: 'codex', connected: true }],
        activeProfileId: 'p-active',
        pending: false,
      })

    render(
      <MantineProvider>
        <PlatformAccountsPage />
      </MantineProvider>
    )

    const profileSelect = await screen.findByRole('combobox', { name: '当前账号' })
    fireEvent.click(profileSelect)
    fireEvent.click(await screen.findByRole('option', { name: 'old@example.com · 官方授权 · 未连接' }))

    expect(await screen.findByRole('button', { name: '重新授权' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '移除账号' }))
    expect(await screen.findByText('确定移除此账号记录吗？移除后需重新授权才能再次使用。')).toBeTruthy()
    expect(bridge.removeProfile).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(bridge.removeProfile).toHaveBeenCalledWith({ profileId: 'p-old' }))

    bridge.start.mockRejectedValueOnce(Object.assign(new Error('oauth_account_limit'), { code: 'oauth_account_limit' }))
    bridge.status.mockResolvedValueOnce({
      profiles: [{ id: 'p-active', email: 'active@example.com', authMode: 'codex', connected: true }],
      activeProfileId: 'p-active',
      pending: false,
    })
    fireEvent.click(screen.getByRole('button', { name: '添加 Codex 账号' }))
    expect(await screen.findByText('已保存的账号数量达到上限，请先移除不需要的账号。')).toBeTruthy()
  })

  it('surfaces HTTP 403 Cloudflare/permission guidance and aborts in-flight model test on unmount', async () => {
    bridge.providerModels = [{ modelId: 'gpt-5.4' }]
    bridge.status.mockResolvedValue({
      profiles: [{ id: 'p-codex', email: 'codex@example.com', authMode: 'codex', planType: 'plus', connected: true }],
      activeProfileId: 'p-codex',
      pending: false,
    })
    bridge.testChatGptAccountModel.mockRejectedValueOnce(new ApiError('chatgpt_account_request_failed', undefined, 403))

    const { unmount } = render(
      <MantineProvider>
        <PlatformAccountsPage />
      </MantineProvider>
    )

    const testButton = await screen.findByRole('button', { name: '测试模型调用' })
    await waitFor(() => expect((testButton as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(testButton)
    expect(
      await screen.findByText('请求被 OpenAI 或 Cloudflare 拒绝（HTTP 403），请检查网络代理节点或账号权限。')
    ).toBeTruthy()

    let observedSignal: AbortSignal | undefined
    bridge.testChatGptAccountModel.mockImplementationOnce((_modelId: string, signal?: AbortSignal) => {
      observedSignal = signal
      return new Promise(() => undefined)
    })
    fireEvent.click(testButton)
    await waitFor(() => expect(observedSignal).toBeDefined())
    expect(observedSignal?.aborted).toBe(false)
    expect(testButton.getAttribute('data-loading')).toBe('true')
    expect(screen.getByRole('button', { name: '刷新模型列表' }).getAttribute('data-loading')).toBeNull()

    unmount()
    expect(observedSignal?.aborted).toBe(true)
  })
})
