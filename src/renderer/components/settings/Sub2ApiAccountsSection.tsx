import { Badge, Box, Button, Group, PasswordInput, Progress, Select, SimpleGrid, Stack, Text, TextInput } from '@mantine/core'
import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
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

type Sub2ApiAction =
  | 'connect'
  | 'switchPlatform'
  | 'begin'
  | 'refresh'
  | 'pagePrev'
  | 'pageNext'
  | 'regenerate'
  | 'finish'
  | 'quota'
  | 'reset'
  | null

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
  sub2api_account_rate_limited: '实例请求过于频繁，请稍后重试。',
  sub2api_account_upstream_unavailable: 'Sub2API 实例或上游服务暂时不可用，请稍后重试。',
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

const claudeResetErrorLabels: Record<string, string> = {
  CLAUDE_RESET_BUSY: '重置请求正在处理中，请稍后刷新额度核对。',
  IDEMPOTENCY_IN_PROGRESS: '重置请求正在处理中，请稍后刷新额度核对。',
  CLAUDE_RESET_NOT_AVAILABLE: '当前 Claude 账号暂不可使用重置卡。',
  CLAUDE_RESET_UNRESOLVED: '重置结果未确认，请先刷新额度核对。',
  CLAUDE_RESET_UPSTREAM_UNAVAILABLE: '上游暂时无法完成重置，请稍后重试。',
  IDEMPOTENCY_RETRY_BACKOFF: '重置请求过于频繁，请稍后重试。',
}

function feedbackBoxStyle(error?: boolean) {
  return error
    ? {
        padding: '10px 12px',
        borderRadius: 'var(--yachiyo-r-control, 14px)',
        border: '1px solid rgba(224, 49, 49, 0.28)',
        background: 'rgba(224, 49, 49, 0.08)',
        overflowWrap: 'anywhere' as const,
      }
    : {
        padding: '10px 12px',
        borderRadius: 'var(--yachiyo-r-control, 14px)',
        border: '1px solid rgba(18, 152, 114, 0.28)',
        background: 'rgba(18, 152, 114, 0.08)',
        overflowWrap: 'anywhere' as const,
      }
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
  const [activeAction, setActiveAction] = useState<Sub2ApiAction>(null)
  const [feedback, setFeedback] = useState<{ message: string; error?: boolean }>()
  const lock = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const busy = activeAction !== null
  const selected = accounts.find((account) => String(account.id) === accountId)
  const registeredGroup = groupId ? Number(groupId) : undefined
  const validGroup = registeredGroup === undefined || (Number.isSafeInteger(registeredGroup) && registeredGroup > 0)
  const canReset =
    (quota?.resetCards ?? 0) > 0 &&
    (selected?.platform === 'openai' || (selected?.platform === 'anthropic' && quota?.claudeResetCredits?.redeemable))

  const errorMessage = (error: unknown) =>
    (error instanceof Sub2ApiAccountError && errorLabels[error.code]) || '请求未完成，请检查实例或刷新账号状态。'

  async function run(
    kind: Exclude<Sub2ApiAction, null>,
    action: () => Promise<void>,
    onError = errorMessage
  ): Promise<boolean> {
    if (lock.current) return false
    lock.current = true
    setActiveAction(kind)
    setFeedback(undefined)
    try {
      await action()
      return true
    } catch (error) {
      if (mounted.current) setFeedback({ error: true, message: onError(error) })
      return false
    } finally {
      lock.current = false
      if (mounted.current) setActiveAction(null)
    }
  }

  async function loadAccounts(connection: Sub2ApiAccountClient, provider: Sub2ApiAccountPlatform, nextPage: number) {
    const result = await connection.list(provider, nextPage)
    if (!mounted.current) return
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
    if (busy || !origin.trim() || !adminKey.trim()) return
    void run('connect', async () => {
      const connection = createSub2ApiAccountClient(origin, adminKey)
      await loadAccounts(connection, platform, 1)
      if (!mounted.current) return
      setClient(connection)
      setAdminKey('')
    })
  }

  async function finish(callbackUrl: string) {
    if (!attempt || !client || !validGroup) throw new Error('sub2api_oauth_input_invalid')
    const completed = await run('finish', async () => {
      const account = await client.finish(attempt, callbackUrl, { name, groupId: registeredGroup })
      if (!mounted.current) return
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
      'reset',
      async () => {
        setQuota(undefined)
        if (target.platform === 'openai') {
          const result = await client.resetOpenAiQuota(target)
          if (!mounted.current) return
          setFeedback({ message: 'Codex 重置请求已完成' })
          if (result.quota) setQuota(result.quota)
        } else if (target.platform === 'anthropic') {
          const result = await client.resetClaudeQuota(target, uuid())
          if (!mounted.current) return
          setFeedback({
            message: claudeResetMessages[result.outcome],
            error: result.outcome !== 'reset',
          })
        }
      },
      (error) =>
        (error instanceof Sub2ApiAccountError && claudeResetErrorLabels[error.code]) ||
        '重置结果未确认，请先刷新额度核对。'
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
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  connect()
                }
              }}
              autoComplete="off"
              maxLength={8192}
              disabled={busy}
            />
            <Group gap="xs" wrap="wrap">
              <Button
                onClick={connect}
                loading={activeAction === 'connect'}
                disabled={(busy && activeAction !== 'connect') || !origin.trim() || !adminKey.trim()}
              >
                {t('连接实例')}
              </Button>
            </Group>
          </>
        ) : (
          <>
            <Group justify="space-between" align="center" gap="xs" wrap="wrap">
              <Group gap="xs" wrap="wrap">
                <Badge size="xs" variant="dot" color="green">
                  {t('已连接')}
                </Badge>
                <Text size="xs" c="dimmed">
                  {t('已载入 {{count}} 个账号', { count: accounts.length })}
                </Text>
              </Group>
              <Button variant="subtle" size="xs" disabled={busy} onClick={disconnect}>
                {t('断开实例')}
              </Button>
            </Group>
            <Select
              label={t('平台')}
              data={platforms}
              value={platform}
              allowDeselect={false}
              disabled={busy || !!attempt}
              onChange={(value) => {
                const next = platforms.find((option) => option.value === value)?.value
                if (!next || next === platform) return
                void run('switchPlatform', async () => {
                  await loadAccounts(client, next, 1)
                  if (mounted.current) setPlatform(next)
                })
              }}
            />
            <Group gap="xs" wrap="wrap">
              <Button
                loading={activeAction === 'begin'}
                disabled={(busy && activeAction !== 'begin') || !!attempt}
                onClick={() =>
                  void run('begin', async () => {
                    const nextAttempt = await client.begin(platform)
                    if (mounted.current) setAttempt(nextAttempt)
                  })
                }
              >
                {t('开始登录')}
              </Button>
              <Button
                variant="light"
                loading={activeAction === 'refresh'}
                disabled={(busy && activeAction !== 'refresh') || !!attempt}
                onClick={() => void run('refresh', () => loadAccounts(client, platform, page))}
              >
                {t('刷新账号列表')}
              </Button>
            </Group>
            {attempt && (
              <Stack gap="sm">
                <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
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
                </SimpleGrid>
                <Text size="sm" c="dimmed">
                  {t('完成授权会将账号加入此实例。分组留空时，实例可将它加入此平台的默认分组。')}
                </Text>
                <OAuthCallbackForm
                  key={attempt.sessionId}
                  authorizationUrl={attempt.authorizationUrl}
                  acceptsClaudeCode={attempt.platform === 'anthropic'}
                  busy={busy}
                  submitting={activeAction === 'finish'}
                  regenerating={activeAction === 'regenerate'}
                  submitDisabled={!validGroup}
                  submitLabel={String(t('完成登录并导入'))}
                  onSubmit={finish}
                  onRegenerate={() =>
                    void run('regenerate', async () => {
                      const nextAttempt = await client.begin(attempt.platform, attempt)
                      if (mounted.current) setAttempt(nextAttempt)
                    })
                  }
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
              <Group gap="xs" wrap="wrap">
                <Button
                  size="xs"
                  variant="subtle"
                  loading={activeAction === 'pagePrev'}
                  disabled={(busy && activeAction !== 'pagePrev') || page <= 1}
                  onClick={() => void run('pagePrev', () => loadAccounts(client, platform, page - 1))}
                >
                  {t('上一页')}
                </Button>
                <Text size="xs" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {page} / {pages}
                </Text>
                <Button
                  size="xs"
                  variant="subtle"
                  loading={activeAction === 'pageNext'}
                  disabled={(busy && activeAction !== 'pageNext') || page >= pages}
                  onClick={() => void run('pageNext', () => loadAccounts(client, platform, page + 1))}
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
                  loading={activeAction === 'quota'}
                  disabled={busy && activeAction !== 'quota'}
                  onClick={() =>
                    void run('quota', async () => {
                      const nextQuota = await client.quota(selected)
                      if (mounted.current) setQuota(nextQuota)
                    })
                  }
                >
                  {t('查询剩余额度')}
                </Button>
                {canReset && (
                  <Button
                    variant="light"
                    color="orange"
                    loading={activeAction === 'reset'}
                    disabled={busy && activeAction !== 'reset'}
                    onClick={() => setResetTarget(selected)}
                  >
                    {t('使用重置卡')}
                  </Button>
                )}
              </Group>
            )}
            {quota && <QuotaDetails quota={quota} />}
            <Box
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--yachiyo-r-control, 14px)',
                border: '1px solid var(--settings-line)',
                background: 'var(--settings-field)',
              }}
            >
              <Group justify="space-between" align="center" gap="xs" wrap="wrap">
                <Text size="xs" c="dimmed" style={{ flex: '1 1 180px' }}>
                  {t('在「其他 API」配置此实例的服务地址和分组 API Key，即可在聊天中使用对应模型。')}
                </Text>
                <Button component={Link} to="/settings/provider" variant="light" size="xs">
                  {t('其他 API')}
                </Button>
              </Group>
            </Box>
          </>
        )}
        {feedback && (
          <Box style={feedbackBoxStyle(feedback.error)}>
            <Text role="status" aria-live="polite" c={feedback.error ? 'red' : undefined} size="sm">
              {t(feedback.message)}
            </Text>
          </Box>
        )}
      </Stack>
      <AdaptiveModal opened={!!resetTarget} onClose={() => setResetTarget(undefined)} title={t('确认使用一张重置卡')}>
        <Stack gap="md">
          <Text size="sm">
            {t('将为 {{name}}（账号 #{{id}}）消耗一张重置卡。', { name: resetTarget?.name, id: resetTarget?.id })}
          </Text>
          <Group justify="flex-end" gap="xs" wrap="wrap">
            <Button variant="subtle" onClick={() => setResetTarget(undefined)}>
              {t('取消')}
            </Button>
            <Button color="orange" onClick={resetCard}>
              {t('确认使用')}
            </Button>
          </Group>
        </Stack>
      </AdaptiveModal>
    </SettingsSection>
  )
}

function QuotaDetails({ quota }: { quota: Sub2ApiAccountQuota }) {
  const { t, i18n } = useTranslation()
  const numbers = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 })
  const date = (ms: number) => new Date(ms).toLocaleString(i18n.language)
  const hasMetadata =
    quota.plan !== undefined ||
    quota.balance !== undefined ||
    quota.resetCards !== undefined ||
    quota.claudeResetCredits?.cooldownUntil !== undefined
  return (
    <div className="settings-account-quota" aria-label={String(t('剩余额度'))}>
      {hasMetadata && (
        <Group gap="xs" wrap="wrap">
          {quota.plan && (
            <Badge size="sm" variant="light" color="chatbox-brand" radius="md">
              {t('套餐')} · {quota.plan}
            </Badge>
          )}
          {quota.balance !== undefined && (
            <Badge size="sm" variant="light" color="chatbox-success" radius="md">
              {t('账户余额')} · {quota.balance}
            </Badge>
          )}
          {quota.resetCards !== undefined && (
            <Badge size="sm" variant="light" color={quota.resetCards > 0 ? 'orange' : 'gray'} radius="md">
              {t('可用重置卡')} · {numbers.format(quota.resetCards)}
            </Badge>
          )}
          {quota.claudeResetCredits?.cooldownUntil !== undefined && (
            <Badge size="sm" variant="outline" color="orange" radius="md">
              {t('冷却结束时间')} · {date(quota.claudeResetCredits.cooldownUntil)}
            </Badge>
          )}
        </Group>
      )}
      {quota.windows.map((window, index) => {
        const label = windowLabels[window.label] ? t(windowLabels[window.label]) : window.label
        const clampedPercent =
          window.remainingPercent === undefined ? undefined : Math.min(100, Math.max(0, window.remainingPercent))
        const progressColor =
          clampedPercent === undefined
            ? 'chatbox-brand'
            : clampedPercent <= 15
              ? 'chatbox-error'
              : clampedPercent <= 35
                ? 'chatbox-warning'
                : 'chatbox-brand'
        return (
          <div className="settings-account-window" key={`${window.label}-${index}`}>
            <Group justify="space-between" gap="xs" wrap="wrap">
              <Text size="sm" fw={600}>
                {label}
              </Text>
              {window.remainingPercent !== undefined && (
                <Text size="sm" fw={500} style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {t('剩余 {{amount}}%', { amount: numbers.format(window.remainingPercent) })}
                </Text>
              )}
              {window.remainingPercent === undefined &&
                (window.remaining !== undefined || window.limit !== undefined) && (
                  <Text size="sm" fw={500} style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {window.remaining !== undefined ? numbers.format(window.remaining) : '—'} /{' '}
                    {window.limit !== undefined ? numbers.format(window.limit) : '—'}
                  </Text>
                )}
            </Group>
            {clampedPercent !== undefined && (
              <Progress value={clampedPercent} color={progressColor} radius="xl" aria-label={String(label)} size="sm" />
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
