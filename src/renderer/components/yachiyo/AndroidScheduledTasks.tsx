import { App } from '@capacitor/app'
import { ActionIcon, Alert, Button, Switch, Textarea, TextInput } from '@mantine/core'
import {
  IconAlertTriangle,
  IconCalendarPlus,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconClock,
  IconCopy,
  IconHistory,
  IconPencil,
  IconPlayerPlay,
  IconRefresh,
  IconRepeat,
  IconTrash,
} from '@tabler/icons-react'
import { LayoutGroup, motion, useReducedMotion } from 'framer-motion'
import { Component, type ErrorInfo, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { triggerHaptic } from '@/mobile/haptics'
import {
  createScheduledAgentTask,
  deleteScheduledAgentTask,
  executeScheduledAgentTask,
  getHeadlessBackgroundAvailability,
  installScheduledAgentTaskRunner,
  type ScheduledAgentTask,
  type ScheduledTaskRepeat,
  updateScheduledAgentTask,
  useScheduledAgentTasks,
} from '@/mobile/scheduled-agent-tasks'
import { router } from '@/router'
import { useSettingsStore } from '@/stores/settingsStore'
import { useAndroidShellLayout } from './android-landscape-layout'
import { useAndroidRetainedState } from './android-retained-state'
import { LAYOUT_GROUPS, LAYOUT_IDS, resolveMobileTransition, SPRING_SNAPPY } from './mobile-motion'
import {
  createSafeDateTimeFormatter,
  describeScheduleError,
  formatScheduleResult,
  groupHeading,
  groupScheduleAgenda,
  isInactiveSchedule,
  isValidScheduleTimestamp,
  safeTimestampToIso,
  scheduleStatusLabel,
} from './schedule-agenda'
import { useAppleRubberBand } from './useAppleRubberBand'
import './schedule-agenda.css'

type ScheduleFilterMode = 'all' | 'active' | 'inactive'

const REPEAT_OPTIONS: readonly ScheduledTaskRepeat[] = ['once', 'daily', 'weekly']
const TASKS_QUICK_ACTION_EVENT = 'yachiyo:tasks-quick-action'
const TASKS_PENDING_ACTION_KEY = `yachiyo:pending-quick-action:${TASKS_QUICK_ACTION_EVENT}`
const QUICK_ACTION_TTL_MS = 5_000

function consumePendingTasksQuickAction(): string | undefined {
  if (typeof sessionStorage === 'undefined') return undefined
  try {
    const raw = sessionStorage.getItem(TASKS_PENDING_ACTION_KEY)
    if (!raw) return undefined
    sessionStorage.removeItem(TASKS_PENDING_ACTION_KEY)
    const parsed = JSON.parse(raw) as { action?: unknown; ts?: unknown }
    if (typeof parsed.action !== 'string') return undefined
    if (typeof parsed.ts !== 'number' || !Number.isFinite(parsed.ts)) return undefined
    if (Date.now() - parsed.ts > QUICK_ACTION_TTL_MS) return undefined
    return parsed.action
  } catch {
    try {
      sessionStorage.removeItem(TASKS_PENDING_ACTION_KEY)
    } catch {
      // Ignore storage removal errors in restricted WebViews.
    }
    return undefined
  }
}

function clearPendingTasksQuickAction(): void {
  if (typeof sessionStorage === 'undefined') return
  try {
    sessionStorage.removeItem(TASKS_PENDING_ACTION_KEY)
  } catch {
    // Ignore storage removal errors in restricted WebViews.
  }
}
const DAY_SHORTCUT_OFFSETS = [
  { offset: 0, label: '今天' },
  { offset: 1, label: '明天' },
  { offset: 2, label: '后天' },
  { offset: 7, label: '7天后' },
] as const

function buildHourOptions(locale: string) {
  const isZh = locale.toLowerCase().startsWith('zh')
  return Array.from({ length: 24 }, (_, hour) => {
    const padded = String(hour).padStart(2, '0')
    return { value: padded, label: isZh ? `${padded} 时` : padded }
  })
}

function buildMinuteOptions(locale: string) {
  const isZh = locale.toLowerCase().startsWith('zh')
  return Array.from({ length: 60 }, (_, minute) => {
    const padded = String(minute).padStart(2, '0')
    return { value: padded, label: isZh ? `${padded} 分` : padded }
  })
}

function readDeepLinkedScheduleId(): string | null {
  if (typeof window === 'undefined') return null
  try {
    const fromSearch = new URLSearchParams(window.location.search).get('id')
    if (fromSearch?.trim()) return fromSearch.trim()
    const hashQuery = window.location.hash.includes('?') ? window.location.hash.split('?')[1] : ''
    if (hashQuery) {
      const fromHash = new URLSearchParams(hashQuery).get('id')
      if (fromHash?.trim()) return fromHash.trim()
    }
  } catch {
    // Ignore malformed query strings.
  }
  return null
}

function startOfLocalDayMs(timestamp: number): number {
  const date = new Date(timestamp)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

function getLocalDayOffset(targetTimestamp: number, referenceTimestamp: number): number {
  const diffDays = Math.round((startOfLocalDayMs(targetTimestamp) - startOfLocalDayMs(referenceTimestamp)) / 86_400_000)
  return Math.max(0, diffDays)
}

function buildLocalTimestamp(baseDayMs: number, hour: number, minute: number): number {
  const base = new Date(baseDayMs)
  return new Date(base.getFullYear(), base.getMonth(), base.getDate(), hour, minute, 0, 0).getTime()
}

function nextLocalMidnightDelayMs(nowMs: number): number {
  const now = new Date(nowMs)
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1).getTime()
  return Math.max(1_000, nextMidnight - nowMs)
}

const repeatLabel: Record<ScheduledTaskRepeat, string> = { once: '仅一次', daily: '每天', weekly: '每周' }

export function AndroidScheduledTaskRunner() {
  useEffect(() => installScheduledAgentTaskRunner(), [])
  return null
}

class ScheduledTasksErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[AndroidScheduledTasks] caught rendering error:', error, info.componentStack)
  }

  render() {
    if (this.state.error) {
      return (
        <ScheduledTasksErrorFallback
          error={this.state.error}
          onRetry={() => this.setState({ error: null })}
        />
      )
    }
    return this.props.children
  }
}

function ScheduledTasksErrorFallback({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <section className="schedule-error-fallback" role="alert" data-glass="card">
      <span className="schedule-error-icon" aria-hidden="true">
        <IconAlertTriangle size={24} />
      </span>
      <h2>{t('任务列表加载失败')}</h2>
      <p>{t('定时任务数据格式化或渲染出现异常，点击重试即可恢复。')}</p>
      {error.message && <code className="schedule-error-detail">{error.message}</code>}
      <Button
        className="yachiyo-primary-button"
        radius="xl"
        leftSection={<IconRefresh size={16} />}
        onClick={onRetry}
      >
        {t('重新加载')}
      </Button>
    </section>
  )
}

function ScheduleForm({
  opened,
  editingTask,
  locale,
  onClose,
  onSaved,
}: {
  opened: boolean
  editingTask?: ScheduledAgentTask | null
  locale: string
  onClose: () => void
  onSaved: (id: string) => void
}) {
  const { t } = useTranslation()
  const reducedMotion = useReducedMotion()
  const repeatLabelId = useId()
  const timeLabelId = useId()
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [runAtMs, setRunAtMs] = useState(() => Date.now() + 5 * 60_000)
  const [repeat, setRepeat] = useState<ScheduledTaskRepeat>('once')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const hourOptions = useMemo(() => buildHourOptions(locale), [locale])
  const minuteOptions = useMemo(() => buildMinuteOptions(locale), [locale])

  useEffect(() => {
    if (!opened) return
    if (editingTask) {
      setTitle(editingTask.title)
      setPrompt(editingTask.prompt)
      const nextTime =
        isValidScheduleTimestamp(editingTask.runAt) && editingTask.runAt > Date.now()
          ? editingTask.runAt
          : Date.now() + 5 * 60_000
      setRunAtMs(nextTime)
      setRepeat(editingTask.repeat)
    } else {
      setTitle('')
      setPrompt('')
      setRunAtMs(Date.now() + 5 * 60_000)
      setRepeat('once')
    }
    setError('')
  }, [editingTask, opened])

  const summaryFormatter = useMemo(
    () => createSafeDateTimeFormatter(locale, { dateStyle: 'medium', timeStyle: 'short' }),
    [locale]
  )
  const dayLabelFormatter = useMemo(
    () => createSafeDateTimeFormatter(locale, { month: 'short', day: 'numeric', weekday: 'short' }),
    [locale]
  )

  const selectedDate = new Date(isValidScheduleTimestamp(runAtMs) ? runAtMs : Date.now() + 5 * 60_000)
  const selectedHour = String(selectedDate.getHours()).padStart(2, '0')
  const selectedMinute = String(selectedDate.getMinutes()).padStart(2, '0')
  const todayStartMs = startOfLocalDayMs(Date.now())
  const selectedDayStartMs = startOfLocalDayMs(selectedDate.getTime())
  const dayOffset = getLocalDayOffset(selectedDate.getTime(), Date.now())

  const applyQuickOffsetMinutes = (minutes: number) => {
    triggerHaptic('selection')
    const target = new Date(Date.now() + minutes * 60_000)
    target.setSeconds(0, 0)
    setRunAtMs(target.getTime())
  }

  const applyQuickClock = (hour: number, minute: number, minDayOffset: number) => {
    triggerHaptic('selection')
    const now = Date.now()
    let candidate = buildLocalTimestamp(startOfLocalDayMs(now) + minDayOffset * 86_400_000, hour, minute)
    if (candidate <= now + 60_000) {
      candidate = buildLocalTimestamp(startOfLocalDayMs(now) + (minDayOffset + 1) * 86_400_000, hour, minute)
    }
    setRunAtMs(candidate)
  }

  const selectDayOffset = (offset: number) => {
    triggerHaptic('selection')
    const targetDayMs = todayStartMs + Math.max(0, offset) * 86_400_000
    let candidate = buildLocalTimestamp(targetDayMs, selectedDate.getHours(), selectedDate.getMinutes())
    if (offset === 0 && candidate <= Date.now() + 60_000) {
      const bumped = new Date(Date.now() + 5 * 60_000)
      bumped.setSeconds(0, 0)
      candidate = bumped.getTime()
    }
    setRunAtMs(candidate)
  }

  const stepDay = (delta: number) => {
    const nextOffset = Math.max(0, dayOffset + delta)
    selectDayOffset(nextOffset)
  }

  const selectHour = (value: string | null) => {
    if (!value) return
    const nextHour = Number.parseInt(value, 10)
    if (!Number.isFinite(nextHour)) return
    triggerHaptic('selection')
    setRunAtMs(buildLocalTimestamp(selectedDayStartMs, nextHour, selectedDate.getMinutes()))
  }

  const selectMinute = (value: string | null) => {
    if (!value) return
    const nextMinute = Number.parseInt(value, 10)
    if (!Number.isFinite(nextMinute)) return
    triggerHaptic('selection')
    setRunAtMs(buildLocalTimestamp(selectedDayStartMs, selectedDate.getHours(), nextMinute))
  }

  const handleSave = async () => {
    if (saving) return
    setError('')
    try {
      const trimmedPrompt = prompt.trim()
      if (!trimmedPrompt) throw new Error('task_prompt_required')
      const timestamp = runAtMs
      if (!isValidScheduleTimestamp(timestamp) || timestamp <= Date.now()) {
        throw new Error('schedule_time_in_past')
      }
      triggerHaptic('confirm')
      if (editingTask) {
        const updated = updateScheduledAgentTask(editingTask.id, {
          title: title.trim() || editingTask.title,
          prompt: trimmedPrompt,
          runAt: timestamp,
          repeat,
          enabled: true,
          status: 'scheduled',
        })
        const syncPromise =
          updated && typeof (updated as unknown as PromiseLike<unknown>).then === 'function'
            ? (updated as unknown as Promise<unknown>)
            : updated?.nativeSync
        if (syncPromise) {
          setSaving(true)
          await syncPromise
        }
        onSaved(editingTask.id)
        return
      }
      const created = createScheduledAgentTask({ title, prompt, runAt: timestamp, repeat })
      let resolvedTask = created
      if (created && typeof (created as unknown as PromiseLike<ScheduledAgentTask>).then === 'function') {
        setSaving(true)
        resolvedTask = await (created as unknown as Promise<ScheduledAgentTask>)
      } else if (created?.nativeSync) {
        setSaving(true)
        await created.nativeSync
      }
      setTitle('')
      setPrompt('')
      setRunAtMs(Date.now() + 5 * 60_000)
      setRepeat('once')
      onSaved(resolvedTask.id)
    } catch (reason) {
      triggerHaptic('reject')
      const message = reason instanceof Error ? reason.message : String(reason)
      setError(
        message === 'task_prompt_required'
          ? String(t('请输入任务指令'))
          : message === 'schedule_time_in_past'
            ? String(t('执行时间必须晚于当前时间'))
            : message
      )
    } finally {
      setSaving(false)
    }
  }

  const springTransition = resolveMobileTransition(SPRING_SNAPPY, reducedMotion)
  const formattedSummary = summaryFormatter.format(runAtMs)

  return (
    <AdaptiveModal opened={opened} onClose={onClose} title={t(editingTask ? '编辑定时任务' : '新建定时任务')} centered>
      <div className="yachiyo-scheduled-task-form">
        <TextInput
          label={t('名称')}
          placeholder={String(t('例如：每日整理通知'))}
          value={title}
          onChange={(event) => setTitle(event.currentTarget.value)}
        />
        <Textarea
          label={t('Agent 指令')}
          withAsterisk
          required
          placeholder={String(t('描述需要 Agent 完成的操作'))}
          minRows={3}
          autosize
          value={prompt}
          onChange={(event) => setPrompt(event.currentTarget.value)}
        />

        <div className="schedule-time-field" role="group" aria-labelledby={timeLabelId}>
          <div className="schedule-time-header">
            <span id={timeLabelId} className="schedule-repeat-label">
              <IconClock size={15} aria-hidden="true" />
              <span>{t('执行时间')}</span>
            </span>
            <output
              className="schedule-time-summary"
              aria-label={String(t('执行时间'))}
              data-timestamp={String(runAtMs)}
            >
              {formattedSummary}
            </output>
          </div>

          <div className="schedule-quick-presets" data-yachiyo-tab-swipe="block" role="group" aria-label={String(t('快捷时间'))}>
            <button type="button" className="schedule-quick-chip" onClick={() => applyQuickOffsetMinutes(15)}>
              {t('15 分钟后')}
            </button>
            <button type="button" className="schedule-quick-chip" onClick={() => applyQuickOffsetMinutes(60)}>
              {t('1 小时后')}
            </button>
            <button type="button" className="schedule-quick-chip" onClick={() => applyQuickClock(20, 0, 0)}>
              {t('今晚 20:00')}
            </button>
            <button type="button" className="schedule-quick-chip" onClick={() => applyQuickClock(9, 0, 1)}>
              {t('明早 09:00')}
            </button>
          </div>

          <LayoutGroup id="yachiyo-schedule-day">
            <div className="schedule-day-segment" role="radiogroup" aria-label={String(t('选择日期'))}>
              {DAY_SHORTCUT_OFFSETS.map((item) => {
                const active = dayOffset === item.offset
                return (
                  <button
                    key={item.offset}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className="schedule-repeat-option"
                    data-active={active ? 'true' : 'false'}
                    onClick={() => selectDayOffset(item.offset)}
                  >
                    {active && (
                      <motion.span
                        layoutId={reducedMotion ? undefined : 'tasks-day-pill'}
                        className="schedule-repeat-pill"
                        transition={springTransition}
                        aria-hidden="true"
                      />
                    )}
                    <span className="schedule-repeat-option-label">{t(item.label)}</span>
                  </button>
                )
              })}
            </div>
          </LayoutGroup>

          <div className="schedule-date-stepper">
            <ActionIcon
              variant="subtle"
              color="gray"
              size={44}
              radius="xl"
              disabled={dayOffset <= 0}
              aria-label={String(t('前一天'))}
              onClick={() => stepDay(-1)}
            >
              <IconChevronLeft size={18} />
            </ActionIcon>
            <span className="schedule-date-stepper-value">{dayLabelFormatter.format(selectedDayStartMs)}</span>
            <ActionIcon
              variant="subtle"
              color="gray"
              size={44}
              radius="xl"
              aria-label={String(t('后一天'))}
              onClick={() => stepDay(1)}
            >
              <IconChevronRight size={18} />
            </ActionIcon>
          </div>

          <div className="schedule-clock-selectors">
            <AdaptiveSelect
              label={t('小时')}
              value={selectedHour}
              data={hourOptions}
              allowDeselect={false}
              onChange={selectHour}
            />
            <AdaptiveSelect
              label={t('分钟')}
              value={selectedMinute}
              data={minuteOptions}
              allowDeselect={false}
              onChange={selectMinute}
            />
          </div>
        </div>

        <div className="schedule-repeat-field">
          <span id={repeatLabelId} className="schedule-repeat-label">
            <IconRepeat size={15} aria-hidden="true" />
            <span>{t('重复')}</span>
          </span>
          <LayoutGroup id="yachiyo-schedule-repeat">
            <div className="schedule-repeat-segment" role="radiogroup" aria-labelledby={repeatLabelId}>
              {REPEAT_OPTIONS.map((option) => {
                const active = repeat === option
                return (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className="schedule-repeat-option"
                    data-active={active ? 'true' : 'false'}
                    onClick={() => {
                      triggerHaptic('selection')
                      setRepeat(option)
                    }}
                  >
                    {active && (
                      <motion.span
                        layoutId={reducedMotion ? undefined : 'tasks-repeat-pill'}
                        className="schedule-repeat-pill"
                        transition={springTransition}
                        aria-hidden="true"
                      />
                    )}
                    <span className="schedule-repeat-option-label">{t(repeatLabel[option])}</span>
                  </button>
                )
              })}
            </div>
          </LayoutGroup>
        </div>
        {error && (
          <Alert role="alert" color="red">
            {error}
          </Alert>
        )}
        <AdaptiveModal.Actions>
          <Button variant="subtle" color="gray" disabled={saving} onClick={onClose}>
            {t('取消')}
          </Button>
          <Button className="yachiyo-primary-button" loading={saving} onClick={() => void handleSave()}>
            {t('保存任务')}
          </Button>
        </AdaptiveModal.Actions>
      </div>
    </AdaptiveModal>
  )
}

function ScheduleDetail({
  task,
  locale,
  onEdit,
  onRun,
  onDelete,
  busy,
}: {
  task: ScheduledAgentTask
  locale: string
  onEdit: () => void
  onRun: () => void
  onDelete: () => void
  busy: string | null
}) {
  const { t } = useTranslation()
  const [copiedError, setCopiedError] = useState(false)
  const fullDate = useMemo(
    () => createSafeDateTimeFormatter(locale, { dateStyle: 'medium', timeStyle: 'short' }),
    [locale]
  )
  const defaultChatModel = useSettingsStore((state) => state.defaultChatModel)
  const providers = useSettingsStore((state) => state.providers)
  const customProviders = useSettingsStore((state) => state.customProviders)
  const formattedResult = formatScheduleResult(task.lastResult)
  const errorDiagnosis = describeScheduleError(task.lastError)
  const headlessAvailability = useMemo(() => {
    void defaultChatModel
    void providers
    void customProviders
    return typeof getHeadlessBackgroundAvailability === 'function' ? getHeadlessBackgroundAvailability() : 'supported'
  }, [customProviders, defaultChatModel, providers])
  const showForegroundOnlyHint =
    task.nativeStatus === 'awaiting-foreground' ||
    (task.enabled && !isInactiveSchedule(task) && headlessAvailability !== 'supported')
  const hasHistory = Boolean(
    isValidScheduleTimestamp(task.lastRunAt) || task.lastSessionId || formattedResult || errorDiagnosis
  )
  const running = task.status === 'running' || task.nativeStatus === 'claimed' || busy === task.id
  const status = scheduleStatusLabel(task)
  const lastRunIso = safeTimestampToIso(task.lastRunAt)

  const copyErrorDetail = async () => {
    if (!task.lastError) return
    try {
      await navigator.clipboard?.writeText(task.lastError)
      triggerHaptic('selection')
      setCopiedError(true)
      window.setTimeout(() => setCopiedError(false), 1600)
    } catch {
      setCopiedError(false)
    }
  }

  return (
    <>
      <div className="schedule-detail-heading">
        <span className="schedule-kicker">
          <IconClock aria-hidden="true" size={16} />
          {t('任务详情')}
        </span>
        <h2>{task.title}</h2>
        <span
          className="schedule-status"
          data-tone={task.status === 'failed' ? 'error' : isInactiveSchedule(task) ? 'muted' : 'active'}
        >
          {t(status)}
        </span>
      </div>
      <section className="schedule-instruction">
        <h3>{t('Agent 指令')}</h3>
        <p>{task.prompt}</p>
      </section>
      <dl className="schedule-facts">
        <div>
          <dt>{t(isInactiveSchedule(task) ? '执行时间' : '下次执行')}</dt>
          <dd>{fullDate.format(task.runAt, String(t('未设置')))}</dd>
        </div>
        <div>
          <dt>{t('重复')}</dt>
          <dd>{t(repeatLabel[task.repeat] || repeatLabel.once)}</dd>
        </div>
        <div>
          <dt>{t('启用状态')}</dt>
          <dd>
            <Switch
              size="md"
              checked={task.enabled}
              aria-label={`${task.title} ${t('启用状态')}`}
              disabled={running}
              onChange={(event) => {
                triggerHaptic('impact-light')
                const checked = event.currentTarget.checked
                if (
                  checked &&
                  task.repeat === 'once' &&
                  (!isValidScheduleTimestamp(task.runAt) || task.runAt <= Date.now())
                ) {
                  onEdit()
                  return
                }
                updateScheduledAgentTask(task.id, {
                  enabled: checked,
                  status: checked ? 'scheduled' : task.status,
                })
              }}
            />
          </dd>
        </div>
      </dl>
      <div className="schedule-action-row">
        <div className="schedule-action-primary">
          <Button
            className="yachiyo-primary-button"
            leftSection={<IconPlayerPlay size={17} />}
            loading={busy === task.id}
            disabled={Boolean(busy) || running}
            onClick={() => {
              triggerHaptic('impact-light')
              onRun()
            }}
          >
            {t('立即运行')}
          </Button>
          <Button
            variant="light"
            leftSection={<IconPencil size={16} />}
            disabled={running}
            onClick={() => {
              triggerHaptic('selection')
              onEdit()
            }}
          >
            {t('编辑')}
          </Button>
        </div>
        <ActionIcon
          className="schedule-delete-icon"
          variant="subtle"
          color="gray"
          size={44}
          disabled={running}
          aria-label={`${t('删除')} ${task.title}`}
          title={String(t('删除'))}
          onClick={() => {
            triggerHaptic('impact-light')
            onDelete()
          }}
        >
          <IconTrash size={18} />
        </ActionIcon>
      </div>
      {showForegroundOnlyHint && (
        <aside className="schedule-headless-hint" role="note">
          <strong>{t('当前任务将在打开应用后自动运行')}</strong>
          <span>
            {headlessAvailability === 'unsupported-protocol'
              ? t('当前默认模型不是 OpenAI 兼容协议，暂不支持锁屏后台静默执行；如需后台执行请切换为 OpenAI 兼容模型。')
              : headlessAvailability === 'missing-credentials'
                ? t('当前默认模型尚未配置 API 密钥，后台静默执行不可用；配置密钥后即可自动后台运行。')
                : headlessAvailability === 'insecure-host'
                  ? t('当前默认模型接口未使用 HTTPS，后台静默执行已自动转为前台打开后运行。')
                  : t('任务已到期，正在等待前台环境就绪后继续执行。')}
          </span>
        </aside>
      )}
      {hasHistory && (
        <section className="schedule-run-history">
          <h3>
            <IconHistory size={17} aria-hidden="true" />
            {t('上次执行')}
          </h3>
          {isValidScheduleTimestamp(task.lastRunAt) && (
            <time dateTime={lastRunIso}>{fullDate.format(task.lastRunAt)}</time>
          )}
          {errorDiagnosis && (
            <div className="schedule-error-card" role="status">
              <p className="schedule-last-error">{t(errorDiagnosis.summary)}</p>
              {errorDiagnosis.hint && <p className="schedule-error-hint">{t(errorDiagnosis.hint)}</p>}
              {errorDiagnosis.rawCode && <code className="schedule-error-code">{errorDiagnosis.rawCode}</code>}
              <div className="schedule-error-actions">
                <Button
                  variant="light"
                  size="compact-sm"
                  leftSection={copiedError ? <IconCheck size={14} /> : <IconCopy size={14} />}
                  onClick={() => void copyErrorDetail()}
                >
                  {copiedError ? t('已复制') : t('复制错误详情')}
                </Button>
                <Button
                  variant="subtle"
                  size="compact-sm"
                  leftSection={<IconRefresh size={14} />}
                  disabled={Boolean(busy) || running}
                  onClick={() => {
                    triggerHaptic('impact-light')
                    onRun()
                  }}
                >
                  {t('重试')}
                </Button>
              </div>
            </div>
          )}
          {formattedResult && <p>{formattedResult}</p>}
          {task.lastSessionId && (
            <Button
              variant="subtle"
              size="compact-sm"
              onClick={() => {
                triggerHaptic('selection')
                if (task.lastSessionId) {
                  void router.navigate({ to: '/task/$taskId', params: { taskId: task.lastSessionId } })
                }
              }}
            >
              {t('查看执行对话')}
            </Button>
          )}
        </section>
      )}
    </>
  )
}

function AndroidScheduledTasksContent() {
  const { t, i18n } = useTranslation()
  const reducedMotion = useReducedMotion()
  const shellLayout = useAndroidShellLayout()
  const isWideLayout = shellLayout === 'wide'
  const locale = i18n.resolvedLanguage || i18n.language || 'en'
  const tasks = useScheduledAgentTasks()
  const [filterMode, setFilterMode] = useState<ScheduleFilterMode>('all')
  const [selectedId, setSelectedId] = useAndroidRetainedState<string | null>('scheduled-tasks:selected', null)
  const [detailSheetOpen, setDetailSheetOpen] = useState(false)
  const [opened, setOpened] = useState(false)
  const [editingTask, setEditingTask] = useState<ScheduledAgentTask | null>(null)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [runningId, setRunningId] = useState<string | null>(null)
  const [error, setError] = useState<{ id: string; text: string } | null>(null)
  const [dayClockTick, setDayClockTick] = useState(() => Date.now())
  const [deepLinkTargetId, setDeepLinkTargetId] = useState<string | null>(() => readDeepLinkedScheduleId())
  const layoutRef = useRef<HTMLDivElement>(null)
  const portraitScrollerRef = useRef<HTMLElement | null>(null)
  const detailRef = useRef<HTMLElement>(null)
  const detailBody = useRef<HTMLDivElement>(null)
  const detailBodyInnerRef = useRef<HTMLDivElement>(null)
  const agendaRef = useRef<HTMLElement>(null)
  const agendaInnerRef = useRef<HTMLDivElement>(null)
  const detailId = useId()

  // Resolve the outer portrait scroll host (.yachiyo-schedule-workspace) and bounce its inner .schedule-layout
  // instead of transforming the scroll viewport itself (avoids sticky breakage and glass seam gaps).
  useEffect(() => {
    const layoutEl = layoutRef.current
    if (!layoutEl) return
    const host = layoutEl.closest('.yachiyo-schedule-workspace')
    portraitScrollerRef.current = host instanceof HTMLElement ? host : null
  })

  useAppleRubberBand(portraitScrollerRef, layoutRef, { disabled: isWideLayout, alwaysBounce: true })
  useAppleRubberBand(agendaRef, agendaInnerRef, { alwaysBounce: isWideLayout })
  useAppleRubberBand(detailBody, detailBodyInnerRef, { alwaysBounce: true })

  // Consume deep-link query param `/tasks?id=<scheduleId>` from scheduler notifications.
  useEffect(() => {
    const syncFromLocation = () => {
      const next = readDeepLinkedScheduleId()
      if (next) setDeepLinkTargetId(next)
    }
    window.addEventListener('popstate', syncFromLocation)
    window.addEventListener('hashchange', syncFromLocation)
    return () => {
      window.removeEventListener('popstate', syncFromLocation)
      window.removeEventListener('hashchange', syncFromLocation)
    }
  }, [])

  useEffect(() => {
    if (!deepLinkTargetId) return
    const matched = tasks.find((task) => task.id === deepLinkTargetId)
    if (!matched) return
    setFilterMode('all')
    setSelectedId(matched.id)
    if (!isWideLayout) {
      setDetailSheetOpen(true)
    }
    setDeepLinkTargetId(null)
  }, [deepLinkTargetId, isWideLayout, setSelectedId, tasks])

  // Keep relative day headings ("今天 / 明天") fresh across midnight and app resume on retained tabs.
  useEffect(() => {
    const refreshDay = () => setDayClockTick(Date.now())
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refreshDay()
    }
    const midnightTimer = window.setTimeout(refreshDay, nextLocalMidnightDelayMs(dayClockTick))
    document.addEventListener('visibilitychange', onVisibility)
    let disposed = false
    let removeAppState: (() => Promise<void>) | undefined
    void App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) refreshDay()
    })
      .then((handle) => {
        if (disposed) void handle.remove()
        else removeAppState = () => handle.remove()
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      window.clearTimeout(midnightTimer)
      document.removeEventListener('visibilitychange', onVisibility)
      if (removeAppState) void removeAppState()
    }
  }, [dayClockTick])

  useEffect(() => {
    if (isWideLayout && detailSheetOpen) setDetailSheetOpen(false)
  }, [detailSheetOpen, isWideLayout])

  useEffect(() => {
    const applyQuickAction = (action: unknown) => {
      if (action !== 'create') return
      setDetailSheetOpen(false)
      setDeleteId(null)
      setEditingTask(null)
      setOpened(true)
    }

    const pending = consumePendingTasksQuickAction()
    if (pending) applyQuickAction(pending)

    const onQuickAction = (event: Event) => {
      clearPendingTasksQuickAction()
      const detail = (event as CustomEvent<{ action?: unknown }>).detail
      applyQuickAction(detail?.action)
    }
    window.addEventListener(TASKS_QUICK_ACTION_EVENT, onQuickAction)
    return () => window.removeEventListener(TASKS_QUICK_ACTION_EVENT, onQuickAction)
  }, [])

  const clock = useMemo(
    () => createSafeDateTimeFormatter(locale, { hour: '2-digit', minute: '2-digit' }),
    [locale]
  )

  // The native scheduler can pause a run while the user's schedule is still enabled.
  const enabledCount = useMemo(() => tasks.filter((task) => task.enabled).length, [tasks])
  const activeCount = useMemo(() => tasks.filter((task) => !isInactiveSchedule(task)).length, [tasks])
  const inactiveCount = tasks.length - activeCount

  const filteredTasks = useMemo(() => {
    if (filterMode === 'active') return tasks.filter((task) => !isInactiveSchedule(task))
    if (filterMode === 'inactive') return tasks.filter((task) => isInactiveSchedule(task))
    return tasks
  }, [filterMode, tasks])

  const groups = useMemo(() => groupScheduleAgenda(filteredTasks), [filteredTasks])
  const selected =
    filteredTasks.find((task) => task.id === selectedId) ??
    groups[0]?.tasks[0] ??
    tasks.find((task) => task.id === selectedId)
  const deleteTarget = tasks.find((task) => task.id === deleteId)
  const now = useMemo(() => new Date(dayClockTick), [dayClockTick])

  const selectTask = (id: string, options: { openSheetInPortrait?: boolean } = {}) => {
    setSelectedId(id)
    if (!isWideLayout) {
      if (options.openSheetInPortrait !== false) setDetailSheetOpen(true)
      return
    }
    requestAnimationFrame(() => {
      if (detailBody.current) detailBody.current.scrollTop = 0
    })
  }

  const handleRun = async (id: string) => {
    setRunningId(id)
    setError(null)
    try {
      await executeScheduledAgentTask(id, { navigateToConversation: true, consumeSchedule: false })
      setDetailSheetOpen(false)
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason)
      setError({ id, text: message === 'agent_busy' ? String(t('已有 Agent 任务正在执行')) : message })
    } finally {
      setRunningId(null)
    }
  }

  const openEditTask = (task: ScheduledAgentTask) => {
    setDetailSheetOpen(false)
    setEditingTask(task)
    setOpened(true)
  }

  const openDeleteTask = (id: string) => {
    setDetailSheetOpen(false)
    setDeleteId(id)
  }

  const filterTabs: Array<{ id: ScheduleFilterMode; label: string; count: number }> = [
    { id: 'all', label: String(t('全部')), count: tasks.length },
    { id: 'active', label: String(t('进行中')), count: activeCount },
    { id: 'inactive', label: String(t('已暂停')), count: inactiveCount },
  ]

  const springTransition = resolveMobileTransition(SPRING_SNAPPY, reducedMotion)

  return (
    <>
      <div ref={layoutRef} className="schedule-layout" data-has-tasks={Boolean(tasks.length > 0)}>
        <section className="schedule-plan" data-glass="card" aria-label={String(t('执行计划'))}>
          <header className="schedule-plan-heading">
            <div className="schedule-overview-copy">
              <h1>{t('执行计划')}</h1>
              <p className="schedule-overview-pill">
                <span className="schedule-overview-dot" data-active={enabledCount > 0 ? 'true' : 'false'} aria-hidden="true" />
                <span>{t('已启用 {{active}} / {{total}}', { active: enabledCount, total: tasks.length })}</span>
              </p>
            </div>
            {tasks.length > 0 && (
              <Button
                className="yachiyo-primary-button schedule-new-button"
                leftSection={<IconCalendarPlus size={17} />}
                onClick={() => {
                  triggerHaptic('impact-light')
                  setEditingTask(null)
                  setOpened(true)
                }}
              >
                {t('新建定时任务')}
              </Button>
            )}
          </header>

          {tasks.length > 0 && (
            <div className="schedule-filter-strip">
              <LayoutGroup id={LAYOUT_GROUPS.tasksFilters}>
                <div className="schedule-filter-bar" role="tablist" aria-label={String(t('筛选任务'))}>
                  {filterTabs.map((tab) => {
                    const active = filterMode === tab.id
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className="schedule-filter-option"
                        data-active={active ? 'true' : 'false'}
                        onClick={() => {
                          triggerHaptic('selection')
                          setFilterMode(tab.id)
                        }}
                      >
                        {active && (
                          <motion.span
                            layoutId={reducedMotion ? undefined : LAYOUT_IDS.tasksFilterPill}
                            className="schedule-filter-pill"
                            transition={springTransition}
                            aria-hidden="true"
                          />
                        )}
                        <span className="schedule-filter-label">{tab.label}</span>
                        <span className="schedule-filter-count">{tab.count}</span>
                      </button>
                    )
                  })}
                </div>
              </LayoutGroup>
            </div>
          )}

          {tasks.length > 0 ? (
            groups.length > 0 ? (
              <section ref={agendaRef} className="schedule-agenda" aria-label={String(t('定时任务列表'))}>
                <div ref={agendaInnerRef} className="schedule-agenda-inner">
                  {groups.map((group) => (
                    <section className="schedule-day" key={group.day ?? 'inactive'}>
                      <h2>{group.day === null ? t('已暂停或结束') : groupHeading(group.day, now, locale)}</h2>
                      <ul>
                        {group.tasks.map((task) => {
                          const runAtIso = safeTimestampToIso(task.runAt)
                          return (
                            <li key={task.id}>
                              <button
                                type="button"
                                className="schedule-row"
                                aria-current={selected?.id === task.id ? 'true' : undefined}
                                aria-controls={isWideLayout ? detailId : undefined}
                                onClick={() => {
                                  triggerHaptic('selection')
                                  selectTask(task.id, { openSheetInPortrait: true })
                                }}
                              >
                                <time dateTime={runAtIso}>{clock.format(task.runAt)}</time>
                                <span aria-hidden="true" className="schedule-row-dot" />
                                <span className="schedule-row-copy">
                                  <strong>{task.title}</strong>
                                  <small>
                                    {t(
                                      task.status === 'scheduled' && !isInactiveSchedule(task) && !task.needsForeground
                                        ? repeatLabel[task.repeat] || repeatLabel.once
                                        : scheduleStatusLabel(task)
                                    )}
                                  </small>
                                </span>
                                <IconChevronRight className="schedule-chevron" size={17} aria-hidden="true" />
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    </section>
                  ))}
                </div>
              </section>
            ) : (
              <div className="schedule-filter-empty">
                <p>{t('当前筛选条件下暂无任务')}</p>
                <Button variant="light" radius="xl" onClick={() => setFilterMode('all')}>
                  {t('查看全部')}
                </Button>
              </div>
            )
          ) : (
            <div className="schedule-empty">
              <span className="schedule-empty-icon" aria-hidden="true">
                <IconClock size={26} />
              </span>
              <h2>{t('暂无定时任务')}</h2>
              <p>{t('点击“新建定时任务”添加第一项计划。')}</p>
              <Button
                className="yachiyo-primary-button"
                radius="xl"
                mt="xs"
                leftSection={<IconCalendarPlus size={17} />}
                onClick={() => {
                  triggerHaptic('impact-light')
                  setEditingTask(null)
                  setOpened(true)
                }}
              >
                {t('新建定时任务')}
              </Button>
            </div>
          )}
        </section>

        {isWideLayout && selected && (
          <section
            id={detailId}
            ref={detailRef}
            className="schedule-detail"
            data-glass="card"
            aria-label={String(t('任务详情'))}
          >
            <div className="schedule-detail-body" ref={detailBody}>
              <div ref={detailBodyInnerRef} className="schedule-detail-inner">
                {error?.id === selected.id && (
                  <Alert role="alert" color="red" icon={<IconAlertTriangle size={18} />}>
                    {error.text}
                  </Alert>
                )}
                <ScheduleDetail
                  task={selected}
                  locale={locale}
                  onEdit={() => openEditTask(selected)}
                  onRun={() => void handleRun(selected.id)}
                  onDelete={() => openDeleteTask(selected.id)}
                  busy={runningId}
                />
              </div>
            </div>
          </section>
        )}
      </div>

      {!isWideLayout && (
        <AdaptiveModal
          opened={detailSheetOpen && Boolean(selected)}
          onClose={() => setDetailSheetOpen(false)}
          title={selected?.title || String(t('任务详情'))}
          className="schedule-detail-sheet"
          centered
        >
          {selected && (
            <section id={detailId} className="schedule-detail-body schedule-detail-sheet-body" aria-label={String(t('任务详情'))}>
              {error?.id === selected.id && (
                <Alert role="alert" color="red" icon={<IconAlertTriangle size={18} />}>
                  {error.text}
                </Alert>
              )}
              <ScheduleDetail
                task={selected}
                locale={locale}
                onEdit={() => openEditTask(selected)}
                onRun={() => void handleRun(selected.id)}
                onDelete={() => openDeleteTask(selected.id)}
                busy={runningId}
              />
            </section>
          )}
        </AdaptiveModal>
      )}

      {opened && (
        <ScheduleForm
          opened={opened}
          editingTask={editingTask}
          locale={locale}
          onClose={() => {
            setOpened(false)
            setEditingTask(null)
          }}
          onSaved={(id) => {
            setOpened(false)
            setEditingTask(null)
            setFilterMode('all')
            selectTask(id, { openSheetInPortrait: false })
          }}
        />
      )}

      <AdaptiveModal opened={Boolean(deleteTarget)} onClose={() => setDeleteId(null)} title={t('确认删除')} centered>
        {deleteTarget && (
          <>
            <p className="schedule-delete-prompt">{t('删除定时任务“{{name}}”？', { name: deleteTarget.title })}</p>
            <AdaptiveModal.Actions>
              <Button variant="subtle" color="gray" onClick={() => setDeleteId(null)}>
                {t('取消')}
              </Button>
              <Button
                color="red"
                onClick={() => {
                  triggerHaptic('confirm')
                  deleteScheduledAgentTask(deleteTarget.id)
                  setDeleteId(null)
                }}
              >
                {t('删除')}
              </Button>
            </AdaptiveModal.Actions>
          </>
        )}
      </AdaptiveModal>
    </>
  )
}

export function AndroidScheduledTasks() {
  return (
    <ScheduledTasksErrorBoundary>
      <AndroidScheduledTasksContent />
    </ScheduledTasksErrorBoundary>
  )
}
