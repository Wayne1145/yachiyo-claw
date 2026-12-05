import { Button, Group, PasswordInput, Progress, Select, Stack, Text, TextInput } from '@mantine/core'
import { Link } from '@tanstack/react-router'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { v4 as uuid } from 'uuid'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import {
  createSub2ApiAccountClient,
  Sub2ApiAccountError,
  type Sub2ApiAccount,
  type Sub2ApiAccountClient,
  type Sub2ApiAccountPlatform,
  type Sub2ApiAccountQuota,
  type Sub2ApiClaudeResetResult,
  type Sub2ApiOAuthAttempt,
} from '@/mobile/sub2api-accounts'
import { OAuthCallbackForm } from './OAuthCallbackForm'
import { SettingsSection } from './SettingsPage'

const platforms: { value: Sub2ApiAccountPlatform; label: string }[] = [
  { value: 'openai', label: 'Codex' },
  { value: 'anthropic', label: 'Claude' },
  { value: 'grok', label: 'Grok' },
  { value: 'antigravity', label: 'Gemini / Antigravity' },
]

const windowLabels: Record<string, string> = {
  '5h': '5 小时',
  '7d': '7 天',
  primary_window: '主要用量窗口',
  secondary_window: '次要用量窗口',
  five_hour: '5 小时',
  seven_day: '7 天',
  seven_day_sonnet: 'Sonnet 7 天',
  seven_day_fable: 'Fable 7 天',
  requests: '请求数',
  tokens: 'Token',
  weekly: '本周',
  monthly: '本月',
}

const errorLabels: Record<string, string> = {
  sub2api_account_invalid_origin: '请输入 Sub2API 的 HTTPS 站点地址，无需填写路径。',
  sub2api_account_invalid_admin_key: '请检查 Sub2API 管理员密钥。',
  sub2api_account_admin_access_denied: '实例拒绝了管理员请求，请检查密钥和面板权限。',
  sub2api_account_endpoint_unavailable: '该 Sub2API 实例没有提供此接口。',
  sub2api_oauth_state_mismatch: '回调不属于当前登录会话，请使用这次打开的链接。',
  sub2api_oauth_invalid_callback: '请粘贴完整回调地址或平台提供的授权码。',
  sub2api_oauth_invalid_code: '回调中没有可用的授权码。',
  sub2api_oauth_duplicate_parameter: '回调包含重复参数，请重新复制地址。',
  sub2api_oauth_denied: '你已在平台取消授权，可重新开始登录。',
  sub2api_oauth_session_expired: '登录会话已结束，请先刷新账号列表，再生成新链接。',
  sub2api_oauth_invalid_redirect: '实例返回的回调地址不受支持，请检查其 OAuth 配置。',
  sub2api_oauth_invalid_authorization_url: '实例返回的登录地址不受支持，请检查其 OAuth 配置。',
}

const claudeResetMessages: Record<Sub2ApiClaudeResetResult['outcome'], string> = {
  reset: 'Claude 重置请求已完成',
  already_used: '此重置卡已经使用，请刷新额度。',
  not_limited: 'Claude 的用量未达到可重置条件。',
  cooldown: 'Claude 重置卡正在冷却，请稍后查询。',
  ineligible: '当前 Claude 账号没有可用的重置资格。',
  unknown: 'Claude 未确认额度已重置，请刷新查看。',
}

export function Sub2ApiAccountsSection() {
  const { t } = useTranslation()
  const [origin, setOrigin] = useState('')
  const [adminKey, setAdminKey] = useState('')
  const [client, setClient] = useState<Sub2ApiAccountClient>()
  const [platform, setPlatform] = useState<Sub2ApiAccountPlatform>('openai')
  const [accounts, setAccounts] = useState<Sub2ApiAccount[]>([])
  const [page, setPage] = useState(1)
  const [pages, setPages] = useState(1)
  const [accountId, setAccountId] = useState<string | null>(null)
  const [attempt, setAttempt] = useState<Sub2ApiOAuthAttempt>()
  const [name, setName] = useState('')
  const [groupId, setGroupId] = useState('')
  const [quota, setQuota] = useState<Sub2ApiAccountQuota>()
  const [resetTarget, setResetTarget] = useState<Sub2ApiAccount>()
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ message: string; error?: boolean }>()
  const lock = useRef(false)
  const selected = accounts.find((account) => String(account.id) === accountId)
  const registeredGroup = groupId ? Number(groupId) : undefined
  const validGroup = registeredGroup === undefined || (Number.isSafeInteger(registeredGroup) && registeredGroup > 0)
  const canReset =
    (quota?.resetCards ?? 0) > 0 &&
    (selected?.platform === 'openai' || (selected?.platform === 'anthropic' && quota?.claudeResetCredits?.redeemable))

  const errorMessage = (error: unknown) =>
    (error instanceof Sub2ApiAccountError && errorLabels[error.code]) || '请求未完成，请检查实例或刷新账号状态。'

  async function run(action: () => Promise<void>, onError = errorMessage): Promise<boolean> {
    if (lock.current) return false
    lock.current = true
    setBusy(true)
    setFeedback(undefined)
    try {
      await action()
      return true
    } catch (error) {
      setFeedback({ error: true, message: onError(error) })
      return false
    } finally {
      lock.current = false
      setBusy(false)
    }
  }

  async function loadAccounts(connection: Sub2ApiAccountClient, provider: Sub2ApiAccountPlatform, nextPage: number) {
    const result = await connection.list(provider, nextPage)
    setAccounts(result.accounts)
    setPages(result.pages)
    setPage(nextPage)
    setAccountId((current) =>
      result.accounts.some((account) => String(account.id) === current)
        ? current
        : result.accounts[0]
          ? String(result.accounts[0].id)
          : null
    )
    setQuota(undefined)
  }

  function disconnect() {
    setClient(undefined)
    setAdminKey('')
    setAttempt(undefined)
    setName('')
    setGroupId('')
    setResetTarget(undefined)
    setAccounts([])
    setAccountId(null)
    setPage(1)
    setPages(1)
    setQuota(undefined)
    setFeedback(undefined)
  }

  function connect() {
    void run(async () => {
      const connection = createSub2ApiAccountClient(origin, adminKey)
      await loadAccounts(connection, platform, 1)
      setClient(connection)
      setAdminKey('')
    })
  }

  async function finish(callbackUrl: string) {
    if (!attempt || !client || !validGroup) throw new Error('sub2api_oauth_input_invalid')
    const completed = await run(async () => {
      const account = await client.finish(attempt, callbackUrl, { name, groupId: registeredGroup })
      setAttempt(undefined)
      setName('')
      setGroupId('')
      setAccounts((previous) => [account, ...previous.filter((item) => item.id !== account.id)])
      setAccountId(String(account.id))
      setQuota(undefined)
      setFeedback({ message: '已加入 Sub2API 实例' })
    })
    if (!completed) throw new Error('sub2api_oauth_finish_failed')
  }

  function resetCard() {
    const target = resetTarget
    if (!target || !client) return
    setResetTarget(undefined)
    void run(
      async () => {
        setQuota(undefined)
        if (target.platform === 'openai') {
          const result = await client.resetOpenAiQuota(target)
          setFeedback({ message: 'Codex 重置请求已完成' })
          if (result.quota) setQuota(result.quota)
        } else if (target.platform === 'anthropic') {
          const result = await client.resetClaudeQuota(target, uuid())
          setFeedback({
            message: claudeResetMessages[result.outcome],
            error: result.outcome !== 'reset',
          })
        }
      },
      () => '重置结果未确认，请先刷新额度核对。'
    )
  }

  return (
    <SettingsSection
      title={t('Sub2API 平台账号')}
      description={t('连接你管理的 Sub2API 实例，登录 Codex 等平台，查看额度和使用重置卡。')}
    >
      <Stack gap="sm">
        <TextInput
          label={t('Sub2API 站点')}
          placeholder="https://sub2api.example.com"
          type="url"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          value={origin}
          onChange={(event) => setOrigin(event.currentTarget.value)}
          readOnly={!!client}
          disabled={busy}
        />
        {!client ? (
          <>
            <PasswordInput
              label={t('Sub2API 管理员密钥')}
              description={t('使用实例的管理员 API Key。退出此页后需重新输入。')}
              value={adminKey}
              onChange={(event) => setAdminKey(event.currentTarget.value)}
              autoComplete="off"
              maxLength={8192}
              disabled={busy}
            />
            <Group>
              <Button onClick={connect} loading={busy} disabled={!origin.trim() || !adminKey.trim()}>
                {t('连接实例')}
              </Button>
            </Group>
          </>
        ) : (
          <>
            <Select
              label={t('平台')}
              data={platforms}
              value={platform}
              allowDeselect={false}
              disabled={busy || !!attempt}
              onChange={(value) => {
                const next = platforms.find((option) => option.value === value)?.value
                if (!next || next === platform) return
                void run(async () => {
                  await loadAccounts(client, next, 1)
                  setPlatform(next)
                })
              }}
            />
            <Group gap="xs" wrap="wrap">
              <Button
                disabled={busy || !!attempt}
                onClick={() => void run(async () => setAttempt(await client.begin(platform)))}
              >
                {t('开始登录')}
              </Button>
              <Button
                variant="light"
                disabled={busy || !!attempt}
                onClick={() => void run(() => loadAccounts(client, platform, page))}
              >
                {t('刷新账号列表')}
              </Button>
              <Button variant="subtle" disabled={busy} onClick={disconnect}>
                {t('断开实例')}
              </Button>
            </Group>
            {attempt && (
              <Stack gap="sm">
                <TextInput
                  label={t('账号名称（选填）')}
                  value={name}
                  onChange={(event) => setName(event.currentTarget.value)}
                  maxLength={100}
                  disabled={busy}
                />
                <TextInput
                  label={t('分组 ID（选填）')}
                  inputMode="numeric"
                  value={groupId}
                  onChange={(event) => setGroupId(event.currentTarget.value.replace(/\D/g, ''))}
                  maxLength={15}
                  error={!validGroup && t('请输入大于零的分组 ID')}
                  disabled={busy}
                />
                <Text size="sm" c="dimmed">
                  {t('完成授权会将账号加入此实例。分组留空时，实例可将它加入此平台的默认分组。')}
                </Text>
                <OAuthCallbackForm
                  key={attempt.sessionId}
                  authorizationUrl={attempt.authorizationUrl}
                  acceptsClaudeCode={attempt.platform === 'anthropic'}
                  busy={busy}
                  submitDisabled={!validGroup}
                  submitLabel={String(t('完成登录并导入'))}
                  onSubmit={finish}
                  onRegenerate={() => void run(async () => setAttempt(await client.begin(attempt.platform, attempt)))}
                  onCancel={() => {
                    setAttempt(undefined)
                    setFeedback(undefined)
                  }}
                />
              </Stack>
            )}
            {accounts.length > 0 && (
              <Select
                label={t('实例账号')}
                data={accounts.map((account) => ({
                  value: String(account.id),
                  label: `${account.name} · #${account.id}`,
                }))}
                value={accountId}
                searchable
                disabled={busy}
                onChange={(id) => {
                  setAccountId(id)
                  setQuota(undefined)
                  setFeedback(undefined)
                }}
              />
            )}
            {pages > 1 && !attempt && (
              <Group gap="xs">
                <Button
                  size="xs"
                  variant="subtle"
                  disabled={busy || page <= 1}
                  onClick={() => void run(() => loadAccounts(client, platform, page - 1))}
                >
                  {t('上一页')}
                </Button>
                <Text size="xs">
                  {page} / {pages}
                </Text>
                <Button
                  size="xs"
                  variant="subtle"
                  disabled={busy || page >= pages}
                  onClick={() => void run(() => loadAccounts(client, platform, page + 1))}
                >
                  {t('下一页')}
                </Button>
              </Group>
            )}
            {!accounts.length && !attempt && (
              <Text size="sm" c="dimmed">
                {t('此平台还没有账号，开始登录可添加。')}
              </Text>
            )}
            {selected && (
              <Group gap="xs" wrap="wrap">
                <Button
                  variant="light"
                  disabled={busy}
                  onClick={() => void run(async () => setQuota(await client.quota(selected)))}
                >
                  {t('查询剩余额度')}
                </Button>
                {canReset && (
                  <Button variant="light" color="orange" disabled={busy} onClick={() => setResetTarget(selected)}>
                    {t('使用重置卡')}
                  </Button>
                )}
              </Group>
            )}
            {quota && <QuotaDetails quota={quota} />}
            <Text size="sm" c="dimmed">
              {t('在「其他 API」配置此实例的服务地址和分组 API Key，即可在聊天中使用对应模型。')}
            </Text>
            <Group>
              <Button component={Link} to="/settings/provider" variant="subtle">
                {t('其他 API')}
              </Button>
            </Group>
          </>
        )}
        {feedback && (
          <Text role="status" c={feedback.error ? 'red' : undefined} size="sm">
            {t(feedback.message)}
          </Text>
        )}
      </Stack>
      <AdaptiveModal opened={!!resetTarget} onClose={() => setResetTarget(undefined)} title={t('确认使用一张重置卡')}>
        <Text size="sm">
          {t('将为 {{name}}（账号 #{{id}}）消耗一张重置卡。', { name: resetTarget?.name, id: resetTarget?.id })}
        </Text>
        <Group gap="xs" wrap="wrap">
          <Button variant="subtle" onClick={() => setResetTarget(undefined)}>
            {t('取消')}
          </Button>
          <Button color="orange" onClick={resetCard}>
            {t('确认使用')}
          </Button>
        </Group>
      </AdaptiveModal>
    </SettingsSection>
  )
}

function QuotaDetails({ quota }: { quota: Sub2ApiAccountQuota }) {
  const { t, i18n } = useTranslation()
  const numbers = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 })
  const date = (ms: number) => new Date(ms).toLocaleString(i18n.language)
  return (
    <div className="settings-account-quota" aria-label={String(t('剩余额度'))}>
      {quota.plan && (
        <Text size="sm">
          {t('套餐')} · {quota.plan}
        </Text>
      )}
      {quota.balance !== undefined && (
        <Text size="sm">
          {t('账户余额')} · {quota.balance}
        </Text>
      )}
      {quota.resetCards !== undefined && (
        <Text size="sm">
          {t('可用重置卡')} · {numbers.format(quota.resetCards)}
        </Text>
      )}
      {quota.claudeResetCredits?.cooldownUntil !== undefined && (
        <Text size="sm">
          {t('冷却结束时间')} · {date(quota.claudeResetCredits.cooldownUntil)}
        </Text>
      )}
      {quota.windows.map((window, index) => {
        const label = windowLabels[window.label] ? t(windowLabels[window.label]) : window.label
        return (
          <div className="settings-account-window" key={`${window.label}-${index}`}>
            <Group justify="space-between" gap="xs" wrap="wrap">
              <Text size="sm" fw={600}>
                {label}
              </Text>
              {window.remainingPercent !== undefined && (
                <Text size="sm">{t('剩余 {{amount}}%', { amount: numbers.format(window.remainingPercent) })}</Text>
              )}
              {window.remainingPercent === undefined &&
                (window.remaining !== undefined || window.limit !== undefined) && (
                  <Text size="sm">
                    {window.remaining !== undefined ? numbers.format(window.remaining) : '—'} /{' '}
                    {window.limit !== undefined ? numbers.format(window.limit) : '—'}
                  </Text>
                )}
            </Group>
            {window.remainingPercent !== undefined && (
              <Progress value={window.remainingPercent} aria-label={String(label)} size="xs" />
            )}
            {window.resetsAt !== undefined && (
              <Text size="xs" c="dimmed">
                {t('重置时间')} · {date(window.resetsAt)}
              </Text>
            )}
          </div>
        )
      })}
      {!quota.windows.length && (
        <Text size="sm" c="dimmed">
          {t('实例暂未返回用量窗口。')}
        </Text>
      )}
      {quota.fetchedAt !== undefined && (
        <Text size="xs" c="dimmed">
          {t('更新时间')} · {date(quota.fetchedAt)}
        </Text>
      )}
    </div>
  )
}
