import { Button, Group, Select, Text } from '@mantine/core'
import { createFileRoute, Link } from '@tanstack/react-router'
import { ApiError } from '@shared/models/errors'
import { ModelProviderEnum } from '@shared/types'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { OAuthCallbackForm } from '@/components/settings/OAuthCallbackForm'
import { Sub2ApiAccountsSection } from '@/components/settings/Sub2ApiAccountsSection'
import { listChatGptModels, testChatGptAccountModel } from '@/mobile/chatgpt-account'
import {
  chatGptAccountNative,
  type ChatGptAccountStatus,
  hasChatGptAccountBridge,
} from '@/platform/native/yachiyo_chatgpt_account'
import { settingsStore, useProviderSettings } from '@/stores/settingsStore'

export const Route = createFileRoute('/settings/platform-accounts')({ component: PlatformAccountsPage })

const chatGptOAuthErrors: Record<string, string> = {
  oauth_login_timeout: '授权已过期，请重新开始登录。',
  oauth_login_not_pending: '登录会话已结束，请重新生成登录链接。',
  oauth_access_denied: '平台拒绝了授权，可重新开始登录。',
  oauth_chatgpt_plan_permission_required: '当前授权没有开通 ChatGPT 模型访问权限。',
  oauth_callback_state_mismatch: '这个回调来自另一次登录，请使用当前的授权链接。',
  oauth_callback_address_mismatch: '回调地址与本次授权不匹配，请复制浏览器地址栏中的完整地址。',
  oauth_callback_client_mismatch: '此回调不属于 Yachiyo Claw 的授权。导入 Codex 请使用上方的 Sub2API。',
  oauth_invalid_callback: '无法解析回调，请复制浏览器地址栏中的完整地址。',
  oauth_invalid_grant: 'OpenAI 拒绝了授权码。请生成新链接并完成一次新的授权。',
  oauth_unsupported_region: 'OpenAI 返回地区限制，本次授权无法完成。',
  oauth_upstream_forbidden: 'OpenAI 拒绝了 App 的授权请求（HTTP 403）。',
  oauth_rate_limited: 'OpenAI 限制了授权请求频率，请稍后重新授权。',
  oauth_upstream_unavailable: 'OpenAI 授权服务暂时无法完成请求，请稍后重新授权。',
  oauth_unverified_account: 'App 无法验证 OpenAI 返回的账号身份，请重新授权。',
  oauth_storage_error: '账号授权已完成，但 App 无法保存凭据。',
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
      return 'ChatGPT 套餐的第三方应用额度已用完。'
    case 'chatgpt_account_test_timeout':
      return '等待模型响应超时，请重试。'
    case 'oauth_account_reconnect_required':
      return '账号授权已失效，请重新授权。'
    default:
      if (error instanceof ApiError && error.statusCode === 401) return '账号授权已失效，请重新授权。'
      return fallback
  }
}

function PlatformAccountsPage() {
  const { t } = useTranslation()
  return (
    <SettingsPage title={t('平台账号')} description={t('在同一处管理平台登录与 API 接入。')}>
      <Sub2ApiAccountsSection />
      <ChatGptSection />
      <SettingsSection title="Claude" description={t('Claude 的 API 接入使用 Anthropic API Key。')}>
        <Button component={Link} to="/settings/provider/claude" variant="light">
          {t('配置 Claude API')}
        </Button>
      </SettingsSection>
      <SettingsSection title="Grok" description={t('Grok 的公开 API 接入使用 xAI API Key。')}>
        <Button component={Link} to="/settings/provider/xAI" variant="light">
          {t('配置 xAI API')}
        </Button>
      </SettingsSection>
    </SettingsPage>
  )
}

function ChatGptSection() {
  const { t } = useTranslation()
  const supported = hasChatGptAccountBridge()
  const { providerSettings, setProviderSettings } = useProviderSettings(ModelProviderEnum.ChatGPTAccount)
  const updateProvider = useRef(setProviderSettings)
  updateProvider.current = setProviderSettings
  const [status, setStatus] = useState<ChatGptAccountStatus>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ key: string; error?: boolean }>()
  const [testModel, setTestModel] = useState<string | null>(null)
  const [reconnectProfile, setReconnectProfile] = useState<string>()
  const [catalogRevision, setCatalogRevision] = useState(0)
  const selection = status?.activeProfileId
  const connected = status?.profiles.some((profile) => profile.id === selection && profile.connected)
  const models = providerSettings?.models ?? []
  const modelId = (models.some((model) => model.modelId === testModel) && testModel) || models[0]?.modelId

  useEffect(() => {
    if (!supported) return
    let disposed = false
    let reading = false
    const refresh = async () => {
      if (reading || document.visibilityState === 'hidden') return
      reading = true
      try {
        const next = await chatGptAccountNative.status()
        if (!disposed) setStatus(next)
      } catch {
        if (!disposed) setMessage({ key: '无法读取账号状态', error: true })
      } finally {
        reading = false
      }
    }
    void refresh()
    document.addEventListener('visibilitychange', refresh)
    const timer = window.setInterval(refresh, 1600)
    return () => {
      disposed = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [supported])

  useEffect(() => {
    if (!supported || connected === undefined) return
    if (!connected) {
      if (settingsStore.getState().providers?.[ModelProviderEnum.ChatGPTAccount]?.models?.length) {
        updateProvider.current({ models: [] })
      }
      return
    }
    let disposed = false
    void listChatGptModels().then(
      (available) => {
        if (!disposed) updateProvider.current({ models: available })
      },
      (error: unknown) => {
        if (!disposed) {
          setMessage({ key: accountModelError(error, '已登录，但无法读取此账号的模型列表'), error: true })
        }
      }
    )
    return () => {
      disposed = true
    }
  }, [supported, connected, selection, catalogRevision])

  async function action(run: () => Promise<void>) {
    setBusy(true)
    setMessage(undefined)
    try {
      await run()
      setStatus(await chatGptAccountNative.status())
    } catch {
      setMessage({ key: '账号操作未完成，请重试', error: true })
    } finally {
      setBusy(false)
    }
  }

  async function testConnection() {
    if (!modelId) return
    setBusy(true)
    setMessage(undefined)
    try {
      await testChatGptAccountModel(modelId)
      setMessage({ key: '模型调用已通过' })
    } catch (error) {
      setMessage({ key: accountModelError(error, '模型调用未通过，请检查 ChatGPT 账户授权与额度'), error: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingsSection
      title={t('ChatGPT 本机授权')}
      description={t('授权页会显示连接 Yachiyo Claw。导入 Codex 账号请使用上方的 Sub2API。')}
    >
      {!supported ? (
        <Text size="sm" c="dimmed">
          {t('ChatGPT 账号登录需要 Android 客户端。')}
        </Text>
      ) : (
        <>
          {!!status?.profiles.length && (
            <Select
              label={t('当前账号')}
              data={status.profiles.map((profile) => ({
                value: profile.id,
                label: `${profile.email || t('ChatGPT 账号')}${profile.connected ? '' : ` · ${t('未连接')}`}`,
              }))}
              value={reconnectProfile ?? selection ?? null}
              disabled={busy || status.pending}
              onChange={(id) => {
                if (!id) return
                if (status.profiles.some((profile) => profile.id === id && !profile.connected)) {
                  setReconnectProfile(id)
                  return
                }
                setReconnectProfile(undefined)
                if (id === selection) return
                void action(async () => {
                  await chatGptAccountNative.select({ profileId: id })
                  setProviderSettings({ models: [] })
                })
              }}
            />
          )}
          <Group gap="xs">
            <Button
              disabled={!status || busy || status.pending}
              onClick={() =>
                void action(async () => {
                  await chatGptAccountNative.start({
                    profileId: reconnectProfile ?? (connected ? undefined : selection),
                  })
                  setReconnectProfile(undefined)
                })
              }
            >
              {connected && !reconnectProfile ? t('添加 ChatGPT 账号') : t('授权 Yachiyo Claw')}
            </Button>
            {connected && selection && (
              <Button
                variant="light"
                disabled={busy || status?.pending}
                onClick={() =>
                  void action(async () => {
                    const result = await chatGptAccountNative.signOut({ profileId: selection })
                    setProviderSettings({ models: [] })
                    if (!result.revoked) setMessage({ key: '已退出本机，平台撤销状态未确认', error: true })
                  })
                }
              >
                {t('退出账号')}
              </Button>
            )}
          </Group>
          {status?.pending && status.authorizationUrl && (
            <OAuthCallbackForm
              key={status.authorizationUrl}
              authorizationUrl={status.authorizationUrl}
              busy={busy}
              onCancel={() => void action(() => chatGptAccountNative.cancel())}
              onRegenerate={() => {
                void action(async () => {
                  await chatGptAccountNative.start({ replacesAuthorizationUrl: status.authorizationUrl })
                })
              }}
              onSubmit={async (callbackUrl) => {
                setBusy(true)
                setMessage(undefined)
                try {
                  await chatGptAccountNative.submitCallback({ callbackUrl })
                  setStatus(await chatGptAccountNative.status())
                  setCatalogRevision((revision) => revision + 1)
                } catch (error) {
                  const next = await chatGptAccountNative.status().catch(() => undefined)
                  if (next) setStatus(next)
                  const bridgeCode =
                    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
                      ? error.code
                      : undefined
                  setMessage({
                    key: accountAuthorizationError(bridgeCode ?? next?.error, next?.errorStage),
                    error: true,
                  })
                  throw new Error('oauth_callback_rejected')
                } finally {
                  setBusy(false)
                }
              }}
            />
          )}
          {status?.error && !message && (
            <Text size="sm" c="red" role="status">
              {t(accountAuthorizationError(status.error, status.errorStage))}
            </Text>
          )}
          {connected && (
            <>
              {models.length > 0 && (
                <Select
                  label={t('测试模型')}
                  data={models.map((model) => model.modelId)}
                  value={modelId}
                  onChange={setTestModel}
                  disabled={busy}
                />
              )}
              <Group gap="xs">
                <Button
                  variant="light"
                  disabled={busy}
                  onClick={() => {
                    setMessage(undefined)
                    setCatalogRevision((n) => n + 1)
                  }}
                >
                  {t('刷新模型列表')}
                </Button>
                <Button variant="default" disabled={busy || !modelId} onClick={() => void testConnection()}>
                  {t('测试模型调用')}
                </Button>
              </Group>
            </>
          )}
          {message && (
            <Text size="sm" c={message.error ? 'red' : undefined} role="status">
              {t(message.key)}
            </Text>
          )}
        </>
      )}
      <Button component={Link} to="/settings/provider/openai" variant="subtle">
        {t('配置 OpenAI API')}
      </Button>
    </SettingsSection>
  )
}
