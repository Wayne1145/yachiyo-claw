import { Badge, Button, Group, Stack, Text } from '@mantine/core'
import { ApiError } from '@shared/models/errors'
import { ModelProviderEnum } from '@shared/types'
import { IconChevronDown } from '@tabler/icons-react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { OAuthCallbackForm } from '@/components/settings/OAuthCallbackForm'
import { SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { Sub2ApiAccountsSection } from '@/components/settings/Sub2ApiAccountsSection'
import { useSettingsConfirmation } from '@/components/settings/useSettingsConfirmation'
import { listChatGptModels, testChatGptAccountModel } from '@/mobile/chatgpt-account'
import {
  type ChatGptAccountProfile,
  type ChatGptAccountStatus,
  type ChatGptAuthMode,
  chatGptAccountNative,
  hasChatGptAccountBridge,
} from '@/platform/native/yachiyo_chatgpt_account'
import { settingsStore, useProviderSettings } from '@/stores/settingsStore'

export const Route = createFileRoute('/settings/platform-accounts')({ component: PlatformAccountsPage })

type ChatGptAction = 'start' | 'signOut' | 'remove' | 'select' | 'submit' | 'regenerate' | 'cancel' | 'test' | null

const apiKeyLinks = [
  {
    name: 'OpenAI',
    description: '使用 OpenAI API Key 独立接入官方或兼容接口。',
    to: '/settings/provider/openai',
    action: '配置 OpenAI API',
  },
  {
    name: 'Claude',
    description: 'Claude 的 API 接入使用 Anthropic API Key。',
    to: '/settings/provider/claude',
    action: '配置 Claude API',
  },
  {
    name: 'Gemini',
    description: 'Gemini 的 API 接入使用 Google Gemini API Key。',
    to: '/settings/provider/gemini',
    action: '配置 Gemini API',
  },
  {
    name: 'Grok',
    description: 'Grok 的公开 API 接入使用 xAI API Key。',
    to: '/settings/provider/xAI',
    action: '配置 xAI API',
  },
] as const

const chatGptOAuthErrors: Record<string, string> = {
  oauth_login_timeout: '授权已过期，请重新开始登录。',
  oauth_login_not_pending: '登录会话已结束，请重新生成登录链接。',
  oauth_access_denied: '平台拒绝了授权，可重新开始登录。',
  oauth_chatgpt_plan_permission_required: '当前授权没有开通 ChatGPT 模型访问权限。',
  oauth_callback_state_mismatch: '这个回调来自另一次登录，请使用当前的授权链接。',
  oauth_callback_address_mismatch: '回调地址与本次授权不匹配，请复制浏览器地址栏中的完整地址。',
  oauth_callback_client_mismatch: '回调所属的客户端与当前登录方式不匹配，请确认是否选对了登录方式。',
  oauth_callback_unavailable: '本机回调监听不可用，请重试或粘贴完整回调地址。',
  oauth_invalid_callback: '无法解析回调，请复制浏览器地址栏中的完整地址。',
  oauth_invalid_grant: 'OpenAI 拒绝了授权码。请生成新链接并完成一次新的授权。',
  oauth_invalid_client: 'OpenAI 拒绝了当前客户端标识，请重试或切换登录方式。',
  oauth_invalid_token_response: 'OpenAI 返回的令牌格式无效，请重新授权。',
  oauth_invalid_refresh_token: '登录凭据已失效或在其他设备刷新冲突，请重新授权。',
  oauth_refresh_token_expired: '登录凭据已过期，请重新授权。',
  oauth_refresh_token_invalidated: '登录凭据已被撤销或失效，请重新授权。',
  oauth_refresh_token_reused: '登录凭据发生刷新冲突，请重新授权。',
  oauth_invalid_auth_mode: '不支持的登录方式，请重新选择。',
  oauth_mode_mismatch: '重新授权必须使用该账号原有的登录方式。',
  oauth_account_limit: '已保存的账号数量达到上限，请先移除不需要的账号。',
  oauth_account_missing: '找不到要重新授权的账号，请刷新状态后重试。',
  oauth_account_mismatch: '登录的 OpenAI 账号与待重新授权的账号不一致。',
  oauth_account_reconnect_required: '账号授权已失效，请重新授权。',
  oauth_unsupported_region: 'OpenAI 返回地区限制，本次授权无法完成。',
  oauth_upstream_forbidden: 'OpenAI 拒绝了 App 的授权请求（HTTP 403）。',
  oauth_rate_limited: 'OpenAI 限制了授权请求频率，请稍后重新授权。',
  oauth_upstream_unavailable: 'OpenAI 授权服务暂时无法完成请求，请稍后重新授权。',
  oauth_unverified_account: 'App 无法验证 OpenAI 返回的账号身份，请重新授权。',
  oauth_storage_error: '账号授权已完成，但 App 无法保存凭据。',
  oauth_operation_failed: '账号操作未完成，请重试。',
}

function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true
  return error instanceof Error && error.name === 'AbortError'
}

function extractBridgeErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && error.code) {
    return error.code
  }
  if (error instanceof Error && error.message.startsWith('oauth_')) {
    return error.message
  }
  return undefined
}

function accountAuthorizationError(code?: string, stage?: ChatGptAccountStatus['errorStage']) {
  if (code === 'oauth_network_error') {
    return stage === 'identity'
      ? '授权码已兑换，但 App 无法连接 OpenAI 验证账号。请检查设备网络后重新授权。'
      : '回调已验证，但 App 无法连接 OpenAI 兑换授权码。请检查设备网络后重新授权。'
  }
  return (code && chatGptOAuthErrors[code]) || '账号授权未完成，请重试'
}

function accountModelError(error: unknown, fallback: string) {
  if (!(error instanceof Error)) return fallback
  const code = error.message.replace(/^API Error: /, '')
  switch (code) {
    case 'subscription_sharing_user_not_eligible':
    case 'chatpass_v2_scope_not_authorized':
      return '当前账号或工作区未授权第三方应用使用 ChatGPT 套餐。'
    case 'subscription_sharing_usage_limit_exceeded':
    case 'usage_limit_reached':
    case 'insufficient_quota':
    case 'billing_hard_limit_reached':
      return 'ChatGPT 套餐额度已用完，请等待额度重置或切换账号。'
    case 'rate_limit_exceeded':
      return '请求过于频繁，请稍后重试。'
    case 'model_not_found':
    case 'unsupported_model':
      return '当前账号或套餐不支持所选模型，请刷新模型列表或更换模型。'
    case 'context_length_exceeded':
    case 'context_window_exceeded':
      return '请求内容超出当前模型上下文上限。'
    case 'server_error':
    case 'overloaded':
      return 'OpenAI 服务暂时繁忙，请稍后重试。'
    case 'account_deactivated':
      return '该 OpenAI 账号已被停用，请更换其他账号。'
    case 'chatgpt_account_test_timeout':
      return '等待模型响应超时，请重试。'
    case 'oauth_network_error':
      return '无法连接 OpenAI 服务，请检查设备网络或代理设置后重试。'
    case 'oauth_account_reconnect_required':
    case 'token_expired':
    case 'invalid_api_key':
    case 'authentication_error':
      return '账号授权已失效，请重新授权。'
    case 'permission_error':
      return '当前账号没有访问此模型的权限。'
    default:
      if (error instanceof ApiError) {
        if (error.statusCode === 401) return '账号授权已失效，请重新授权。'
        if (error.statusCode === 403) return '请求被 OpenAI 或 Cloudflare 拒绝（HTTP 403），请检查网络代理节点或账号权限。'
        if (error.statusCode === 429) return '请求过于频繁，请稍后重试。'
        if (error.statusCode !== undefined && error.statusCode >= 500) return 'OpenAI 服务暂时繁忙，请稍后重试。'
      }
      return fallback
  }
}

function formatProfileLabel(profile: ChatGptAccountProfile, t: (key: string) => string): string {
  const modeLabel = profile.authMode === 'codex' ? 'Codex' : t('官方授权')
  const planSuffix = profile.planType ? ` (${profile.planType})` : ''
  const base = `${profile.email || t('ChatGPT 账号')} · ${modeLabel}${planSuffix}`
  return profile.connected ? base : `${base} · ${t('未连接')}`
}

function PlatformAccountsPage() {
  const { t } = useTranslation()
  return (
    <SettingsPage title={t('平台账号')} description={t('在同一处管理平台登录与 API 接入。')}>
      <ChatGptSection />
      <Sub2ApiAccountsSection />
      <SettingsSection title={t('API Key 接入')} description={t('直接使用各平台官方或兼容 API Key 配置模型服务。')}>
        <Stack gap="xs">
          {apiKeyLinks.map((provider) => (
            <div key={provider.to} className="settings-subcard">
              <Group justify="space-between" align="center" gap="sm" wrap="wrap">
                <Stack gap={2} style={{ minWidth: 0, flex: '1 1 180px' }}>
                  <Text size="sm" fw={600}>
                    {provider.name}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {t(provider.description)}
                  </Text>
                </Stack>
                <Button component={Link} to={provider.to} variant="light" size="xs">
                  {t(provider.action)}
                </Button>
              </Group>
            </div>
          ))}
        </Stack>
      </SettingsSection>
    </SettingsPage>
  )
}

function ChatGptSection() {
  const { t } = useTranslation()
  const { confirm, confirmation } = useSettingsConfirmation()
  const supported = hasChatGptAccountBridge()
  const { providerSettings, setProviderSettings } = useProviderSettings(ModelProviderEnum.ChatGPTAccount)
  const updateProvider = useRef(setProviderSettings)
  updateProvider.current = setProviderSettings
  const [status, setStatus] = useState<ChatGptAccountStatus>()
  const [loginMode, setLoginMode] = useState<ChatGptAuthMode>('codex')
  const [activeAction, setActiveAction] = useState<ChatGptAction>(null)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [message, setMessage] = useState<{ key: string; error?: boolean }>()
  const [testModel, setTestModel] = useState<string | null>(null)
  const [reconnectProfile, setReconnectProfile] = useState<string>()
  const [catalogRevision, setCatalogRevision] = useState(0)

  const busy = activeAction !== null
  const selection = status?.activeProfileId
  const activeProfile = status?.profiles.find((profile) => profile.id === selection)
  const connected = activeProfile?.connected
  const activeAuthMode = activeProfile?.authMode ?? 'chatgpt'
  const reconnectTarget = status?.profiles.find((profile) => profile.id === reconnectProfile && !profile.connected)
  const effectiveMode: ChatGptAuthMode = reconnectTarget?.authMode ?? loginMode
  const isPending = !!status?.pending
  const pendingMode: ChatGptAuthMode = status?.pendingAuthMode ?? effectiveMode
  const models = providerSettings?.models ?? []
  const modelId = (models.some((model) => model.modelId === testModel) && testModel) || models[0]?.modelId

  const mountedRef = useRef(true)
  const actionLockRef = useRef(false)
  const testAbortRef = useRef<AbortController | null>(null)
  const modelsAbortRef = useRef<AbortController | null>(null)
  const statusReadingRef = useRef(false)
  const wasPendingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      testAbortRef.current?.abort()
      testAbortRef.current = null
      modelsAbortRef.current?.abort()
      modelsAbortRef.current = null
    }
  }, [])

  const applyStatusRef = useRef((next: ChatGptAccountStatus) => {
    const completedPending = wasPendingRef.current && !next.pending
    wasPendingRef.current = next.pending
    setStatus(next)
    if (completedPending) {
      if (next.error) {
        setMessage(undefined)
      } else if (next.profiles.some((profile) => profile.id === next.activeProfileId && profile.connected)) {
        setMessage({ key: '账号授权已完成' })
        setCatalogRevision((revision) => revision + 1)
      }
    }
  })

  useEffect(() => {
    if (!supported) return
    let disposed = false
    const refresh = async () => {
      if (statusReadingRef.current || document.visibilityState === 'hidden') return
      statusReadingRef.current = true
      try {
        const next = await chatGptAccountNative.status()
        if (!disposed) applyStatusRef.current(next)
      } catch {
        if (!disposed) setMessage({ key: '无法读取账号状态', error: true })
      } finally {
        statusReadingRef.current = false
      }
    }
    void refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [supported])

  useEffect(() => {
    if (!supported || !isPending) return
    let disposed = false
    const poll = async () => {
      if (statusReadingRef.current || document.visibilityState === 'hidden') return
      statusReadingRef.current = true
      try {
        const next = await chatGptAccountNative.status()
        if (!disposed) applyStatusRef.current(next)
      } catch {
        if (!disposed) setMessage({ key: '无法读取账号状态', error: true })
      } finally {
        statusReadingRef.current = false
      }
    }
    const timer = window.setInterval(() => void poll(), 1600)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [supported, isPending])

  const catalogTrigger = `${selection ?? ''}:${activeAuthMode}:${catalogRevision}`

  useEffect(() => {
    if (!supported || connected === undefined || !catalogTrigger) return
    modelsAbortRef.current?.abort()
    if (!connected) {
      modelsAbortRef.current = null
      setModelsLoading(false)
      setTestModel(null)
      if (settingsStore.getState().providers?.[ModelProviderEnum.ChatGPTAccount]?.models?.length) {
        updateProvider.current({ models: [] })
      }
      return
    }
    const controller = new AbortController()
    modelsAbortRef.current = controller
    setModelsLoading(true)
    void listChatGptModels()
      .then(
        (available) => {
          if (!controller.signal.aborted && mountedRef.current) {
            updateProvider.current({ models: available })
            setMessage((prev) =>
              prev?.error && prev.key === '已登录，但无法读取此账号的模型列表' ? undefined : prev
            )
          }
        },
        (error: unknown) => {
          if (!controller.signal.aborted && mountedRef.current && !isAbortError(error)) {
            setMessage({ key: accountModelError(error, '已登录，但无法读取此账号的模型列表'), error: true })
          }
        }
      )
      .finally(() => {
        if (!controller.signal.aborted && mountedRef.current) setModelsLoading(false)
      })
    return () => {
      controller.abort()
    }
  }, [supported, connected, catalogTrigger])

  async function action(kind: Exclude<ChatGptAction, null>, run: () => Promise<void>) {
    if (actionLockRef.current) return
    actionLockRef.current = true
    setActiveAction(kind)
    setMessage(undefined)
    try {
      await run()
      const next = await chatGptAccountNative.status()
      if (!mountedRef.current) return
      wasPendingRef.current = next.pending
      setStatus(next)
    } catch (error) {
      const next = await chatGptAccountNative.status().catch(() => undefined)
      if (!mountedRef.current) return
      if (next) {
        wasPendingRef.current = next.pending
        setStatus(next)
      }
      const bridgeCode = extractBridgeErrorCode(error)
      setMessage({
        key: bridgeCode
          ? accountAuthorizationError(bridgeCode, next?.errorStage)
          : '账号操作未完成，请重试',
        error: true,
      })
    } finally {
      actionLockRef.current = false
      if (mountedRef.current) setActiveAction(null)
    }
  }

  async function submitOAuthCallback(callbackUrl: string) {
    if (actionLockRef.current) throw new Error('oauth_action_busy')
    actionLockRef.current = true
    setActiveAction('submit')
    setMessage(undefined)
    try {
      await chatGptAccountNative.submitCallback({ callbackUrl })
      const next = await chatGptAccountNative.status()
      if (!mountedRef.current) return
      wasPendingRef.current = next.pending
      setStatus(next)
      setMessage({ key: '账号授权已完成' })
      setCatalogRevision((revision) => revision + 1)
    } catch (error) {
      const next = await chatGptAccountNative.status().catch(() => undefined)
      if (mountedRef.current) {
        if (next) {
          wasPendingRef.current = next.pending
          setStatus(next)
        }
        const bridgeCode = extractBridgeErrorCode(error)
        setMessage({
          key: accountAuthorizationError(bridgeCode ?? next?.error, next?.errorStage),
          error: true,
        })
      }
      throw new Error('oauth_callback_rejected')
    } finally {
      actionLockRef.current = false
      if (mountedRef.current) setActiveAction(null)
    }
  }

  async function testConnection() {
    if (!modelId || actionLockRef.current || modelsLoading) return
    actionLockRef.current = true
    testAbortRef.current?.abort()
    const controller = new AbortController()
    testAbortRef.current = controller
    setActiveAction('test')
    setMessage(undefined)
    try {
      await testChatGptAccountModel(modelId, controller.signal)
      if (mountedRef.current && !controller.signal.aborted) {
        setMessage({ key: '模型调用已通过' })
      }
    } catch (error) {
      if (mountedRef.current && !controller.signal.aborted && !isAbortError(error)) {
        setMessage({ key: accountModelError(error, '模型调用未通过，请检查 ChatGPT 账户授权与额度'), error: true })
      }
    } finally {
      if (testAbortRef.current === controller) testAbortRef.current = null
      actionLockRef.current = false
      if (mountedRef.current) setActiveAction(null)
    }
  }

  const startButtonLabel = reconnectTarget
    ? t('重新授权')
    : effectiveMode === 'codex'
      ? connected
        ? t('添加 Codex 账号')
        : t('使用 Codex 方式登录')
      : connected
        ? t('添加 ChatGPT 账号')
        : t('授权 Yachiyo Claw')

  const pendingHint =
    pendingMode === 'codex'
      ? status?.loopbackListening === false
        ? String(t('本机 1455 端口已被占用，完成登录后请复制浏览器地址栏中的完整回调地址并粘贴到下方。'))
        : String(
            t('正在监听 localhost:1455，本机浏览器完成授权后会自动回传；若在其他设备登录或未自动跳转，请粘贴完整回调地址。')
          )
      : undefined

  return (
    <SettingsSection
      title={t('ChatGPT / Codex 本机登录')}
      description={t('支持两种本机 OAuth 登录方式：Codex 桌面端模拟登录（类似 Sub2API 方案）与官方应用授权，可同时保存并随时切换。')}
    >
      {!supported ? (
        <Text size="sm" c="dimmed">
          {t('ChatGPT 账号登录需要 Android 客户端。')}
        </Text>
      ) : (
        <Stack gap="sm">
          <AdaptiveSelect
            label={t('登录方式')}
            data={[
              { value: 'codex', label: String(t('Codex 桌面端登录（推荐）')) },
              { value: 'chatgpt', label: String(t('ChatGPT 官方应用授权')) },
            ]}
            value={effectiveMode}
            allowDeselect={false}
            disabled={busy || isPending || !!reconnectTarget}
            onChange={(value) => {
              if (value === 'codex' || value === 'chatgpt') setLoginMode(value)
            }}
          />
          <details className="settings-inline-disclosure">
            <summary>
              <span>{t('登录方式说明')}</span>
              <IconChevronDown size={16} className="settings-inline-disclosure-chevron" aria-hidden="true" />
            </summary>
            <div className="settings-inline-disclosure-body">
              <div className="settings-subcard">
                <Stack gap={6}>
                  <Group gap="xs" wrap="wrap">
                    <Badge
                      size="xs"
                      variant="light"
                      color={effectiveMode === 'codex' ? 'chatbox-brand' : 'chatbox-success'}
                    >
                      {effectiveMode === 'codex' ? t('localhost:1455 自动回传 + 手动粘贴') : t('OpenAI 官方公共客户端')}
                    </Badge>
                  </Group>
                  <Text size="xs" c="dimmed">
                    {t(
                      effectiveMode === 'codex'
                        ? '模拟 Codex 桌面/CLI 客户端（与 Sub2API 相同的 OAuth 方案），直接调用 ChatGPT 订阅额度；支持本机 localhost:1455 自动回传或手动粘贴回调地址。'
                        : '通过 OpenAI 官方第三方公共客户端（Yachiyo Claw）授权，需账号或工作区开通第三方应用权限。'
                    )}
                  </Text>
                </Stack>
              </div>
            </div>
          </details>
          {!!status?.profiles.length && (
            <AdaptiveSelect
              label={t('当前账号')}
              placeholder={String(t('选择已保存的账号'))}
              data={status.profiles.map((profile) => ({
                value: profile.id,
                label: formatProfileLabel(profile, t),
              }))}
              value={reconnectTarget?.id ?? selection ?? null}
              disabled={busy || isPending}
              onChange={(id) => {
                if (!id) return
                const target = status.profiles.find((profile) => profile.id === id)
                if (!target) return
                if (!target.connected) {
                  setReconnectProfile(id)
                  return
                }
                setReconnectProfile(undefined)
                if (id === selection) return
                testAbortRef.current?.abort()
                setTestModel(null)
                void action('select', async () => {
                  await chatGptAccountNative.select({ profileId: id })
                })
              }}
            />
          )}
          <Group gap="xs" wrap="wrap">
            <Button
              loading={activeAction === 'start'}
              disabled={!status || (busy && activeAction !== 'start') || isPending}
              onClick={() =>
                void action('start', async () => {
                  if (reconnectTarget) {
                    await chatGptAccountNative.start({
                      profileId: reconnectTarget.id,
                      mode: reconnectTarget.authMode ?? 'chatgpt',
                    })
                    setReconnectProfile(undefined)
                    return
                  }
                  await chatGptAccountNative.start({ mode: loginMode })
                })
              }
            >
              {startButtonLabel}
            </Button>
            {connected && selection && (
              <Button
                variant="light"
                loading={activeAction === 'signOut'}
                disabled={(busy && activeAction !== 'signOut') || isPending}
                onClick={() => {
                  void (async () => {
                    const approved = await confirm(
                      String(t('确定退出当前账号吗？退出后将清除本机登录会话，可随时重新授权。'))
                    )
                    if (!approved || !mountedRef.current) return
                    testAbortRef.current?.abort()
                    setTestModel(null)
                    await action('signOut', async () => {
                      const result = await chatGptAccountNative.signOut({ profileId: selection })
                      setProviderSettings({ models: [] })
                      if (!result.revoked) setMessage({ key: '已退出本机，平台撤销状态未确认', error: true })
                    })
                  })()
                }}
              >
                {t('退出账号')}
              </Button>
            )}
            {reconnectTarget && (
              <Button
                variant="subtle"
                color="red"
                loading={activeAction === 'remove'}
                disabled={(busy && activeAction !== 'remove') || isPending}
                onClick={() => {
                  void (async () => {
                    const approved = await confirm(
                      String(t('确定移除此账号记录吗？移除后需重新授权才能再次使用。'))
                    )
                    if (!approved || !mountedRef.current) return
                    await action('remove', async () => {
                      await chatGptAccountNative.removeProfile({ profileId: reconnectTarget.id })
                      setReconnectProfile(undefined)
                    })
                  })()
                }}
              >
                {t('移除账号')}
              </Button>
            )}
          </Group>
          {isPending && status?.authorizationUrl && (
            <OAuthCallbackForm
              key={status.authorizationUrl}
              authorizationUrl={status.authorizationUrl}
              hint={pendingHint}
              hintTone={pendingMode === 'codex' && status?.loopbackListening === false ? 'warning' : 'info'}
              placeholder={pendingMode === 'codex' ? 'http://localhost:1455/auth/callback?…' : 'http://127.0.0.1/…'}
              busy={busy}
              submitting={activeAction === 'submit'}
              regenerating={activeAction === 'regenerate'}
              canceling={activeAction === 'cancel'}
              onCancel={() => void action('cancel', () => chatGptAccountNative.cancel())}
              onRegenerate={() => {
                void action('regenerate', async () => {
                  await chatGptAccountNative.start({
                    mode: pendingMode,
                    replacesAuthorizationUrl: status.authorizationUrl,
                  })
                })
              }}
              onSubmit={submitOAuthCallback}
            />
          )}
          {reconnectTarget?.planPermissionRequired && (
            <div className="settings-callout" data-tone="warning">
              <Text size="xs" role="status">
                {t('当前授权没有开通 ChatGPT 模型访问权限。')}
              </Text>
            </div>
          )}
          {status?.error && !message && (
            <div className="settings-callout" data-tone="error">
              <Text size="sm" role="status">
                {t(accountAuthorizationError(status.error, status.errorStage))}
              </Text>
            </div>
          )}
          {connected && activeProfile && (
            <div className="settings-subcard">
              <Stack gap="xs">
                <Group justify="space-between" align="center" gap="xs" wrap="wrap">
                  <Text size="sm" fw={600} style={{ overflowWrap: 'anywhere' }}>
                    {activeProfile.email || t('ChatGPT 账号')}
                  </Text>
                  <Group gap={6} wrap="wrap">
                    <Badge size="xs" variant="dot" color="chatbox-success">
                      {t('已连接')}
                    </Badge>
                    <Badge
                      size="xs"
                      variant="light"
                      color={activeProfile.authMode === 'codex' ? 'chatbox-brand' : 'chatbox-success'}
                    >
                      {activeProfile.authMode === 'codex' ? 'Codex' : t('官方授权')}
                    </Badge>
                    {activeProfile.planType && (
                      <Badge size="xs" variant="outline" color="gray">
                        {activeProfile.planType}
                      </Badge>
                    )}
                  </Group>
                </Group>
                <Text size="xs" c="dimmed">
                  {activeProfile.authMode === 'codex'
                    ? t('当前通道：Codex 后端（chatgpt.com）')
                    : t('当前通道：OpenAI 官方应用接口（api.openai.com）')}
                  {activeProfile.planType ? ` · ${t('套餐')}：${activeProfile.planType}` : ''}
                  {models.length > 0 ? ` · ${t('可用模型 {{count}} 个', { count: models.length })}` : ''}
                </Text>
                {models.length > 0 && (
                  <AdaptiveSelect
                    label={t('测试模型')}
                    data={models.map((model) => model.modelId)}
                    value={modelId}
                    onChange={setTestModel}
                    disabled={busy || modelsLoading}
                  />
                )}
                <Group gap="xs" wrap="wrap">
                  <Button
                    variant="light"
                    loading={modelsLoading && !busy}
                    disabled={busy || modelsLoading}
                    onClick={() => {
                      setMessage(undefined)
                      setCatalogRevision((n) => n + 1)
                    }}
                  >
                    {t('刷新模型列表')}
                  </Button>
                  <Button
                    variant="default"
                    loading={activeAction === 'test'}
                    disabled={(busy && activeAction !== 'test') || modelsLoading || !modelId}
                    onClick={() => void testConnection()}
                  >
                    {t('测试模型调用')}
                  </Button>
                </Group>
              </Stack>
            </div>
          )}
          {message && (
            <div className="settings-callout" data-tone={message.error ? 'error' : 'success'}>
              <Text size="sm" role="status" aria-live="polite">
                {t(message.key)}
              </Text>
            </div>
          )}
        </Stack>
      )}
      {confirmation}
    </SettingsSection>
  )
}
