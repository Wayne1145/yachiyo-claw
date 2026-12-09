import { ActionIcon, Alert, Button, Switch, Textarea, TextInput } from '@mantine/core'
import {
  IconAlertTriangle,
  IconCalendarPlus,
  IconCheck,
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
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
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
import './schedule-agenda.css'

type ScheduleFilterMode = 'all' | 'active' | 'inactive'

const REPEAT_OPTIONS: readonly ScheduledTaskRepeat[] = ['once', 'daily', 'weekly']

function toLocalDateTimeInput(timestamp: number): string {
  const safeTs = isValidScheduleTimestamp(timestamp) ? timestamp : Date.now() + 5 * 60_000
  const date = new Date(safeTs)
  const localMs = safeTs - date.getTimezoneOffset() * 60_000
  const iso = safeTimestampToIso(localMs)
  if (iso) return iso.slice(0, 16)
  const fallback = new Date(Date.now() + 5 * 60_000)
  return new Date(fallback.getTime() - fallback.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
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
  onClose,
  onSaved,
}: {
  opened: boolean
  editingTask?: ScheduledAgentTask | null
  onClose: () => void
  onSaved: (id: string) => void
}) {
  const { t } = useTranslation()
  const reducedMotion = useReducedMotion()
  const repeatLabelId = useId()
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [runAt, setRunAt] = useState(() => toLocalDateTimeInput(Date.now() + 5 * 60_000))
  const [repeat, setRepeat] = useState<ScheduledTaskRepeat>('once')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!opened) return
    if (editingTask) {
      setTitle(editingTask.title)
      setPrompt(editingTask.prompt)
      const nextTime =
        isValidScheduleTimestamp(editingTask.runAt) && editingTask.runAt > Date.now()
          ? editingTask.runAt
          : Date.now() + 5 * 60_000
      setRunAt(toLocalDateTimeInput(nextTime))
      setRepeat(editingTask.repeat)
    } else {
      setTitle('')
      setPrompt('')
      setRunAt(toLocalDateTimeInput(Date.now() + 5 * 60_000))
      setRepeat('once')
    }
    setError('')
  }, [editingTask, opened])

  const handleSave = () => {
    setError('')
    try {
      const trimmedPrompt = prompt.trim()
      if (!trimmedPrompt) throw new Error('task_prompt_required')
      const timestamp = new Date(runAt).getTime()
      if (!isValidScheduleTimestamp(timestamp) || timestamp <= Date.now()) {
        throw new Error('schedule_time_in_past')
      }
      if (editingTask) {
        updateScheduledAgentTask(editingTask.id, {
          title: title.trim() || editingTask.title,
          prompt: trimmedPrompt,
          runAt: timestamp,
          repeat,
          enabled: true,
          status: 'scheduled',
        })
        onSaved(editingTask.id)
        return
      }
      const task = createScheduledAgentTask({ title, prompt, runAt: timestamp, repeat })
      setTitle('')
      setPrompt('')
      setRunAt(toLocalDateTimeInput(Date.now() + 5 * 60_000))
      setRepeat('once')
      onSaved(task.id)
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason)
      setError(
        message === 'task_prompt_required'
          ? String(t('请输入任务指令'))
          : message === 'schedule_time_in_past'
            ? String(t('执行时间必须晚于当前时间'))
            : message
      )
    }
  }

  const springTransition = resolveMobileTransition(SPRING_SNAPPY, reducedMotion)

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
        <TextInput
          type="datetime-local"
          label={t('执行时间')}
          leftSection={<IconClock size={17} />}
          min={toLocalDateTimeInput(Date.now() + 60_000)}
          value={runAt}
          onChange={(event) => setRunAt(event.currentTarget.value)}
        />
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
                    onClick={() => setRepeat(option)}
                  >
                    {active && (
                      <motion.span
                        layoutId="tasks-repeat-pill"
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
          <Button variant="subtle" color="gray" onClick={onClose}>
            {t('取消')}
          </Button>
          <Button className="yachiyo-primary-button" onClick={handleSave}>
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
            onClick={onRun}
          >
            {t('立即运行')}
          </Button>
          <Button
            variant="light"
            leftSection={<IconPencil size={16} />}
            disabled={running}
            onClick={onEdit}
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
          onClick={onDelete}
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
                  onClick={onRun}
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
  const locale = i18n.resolvedLanguage || i18n.language || 'en'
  const tasks = useScheduledAgentTasks()
  const [filterMode, setFilterMode] = useState<ScheduleFilterMode>('all')
  const [selectedId, setSelectedId] = useAndroidRetainedState<string | null>('scheduled-tasks:selected', null)
  const [opened, setOpened] = useState(false)
  const [editingTask, setEditingTask] = useState<ScheduledAgentTask | null>(null)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [runningId, setRunningId] = useState<string | null>(null)
  const [error, setError] = useState<{ id: string; text: string } | null>(null)
  const detailRef = useRef<HTMLElement>(null)
  const detailBody = useRef<HTMLDivElement>(null)
  const detailId = useId()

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
  const now = new Date()

  const selectTask = (id: string) => {
    setSelectedId(id)
    requestAnimationFrame(() => {
      if (detailBody.current) detailBody.current.scrollTop = 0
      if (
        getComputedStyle(detailRef.current || document.documentElement)
          .getPropertyValue('--schedule-stacked')
          .trim() === '1'
      ) {
        detailRef.current?.scrollIntoView?.({ block: 'nearest' })
      }
    })
  }

  const handleRun = async (id: string) => {
    setRunningId(id)
    setError(null)
    try {
      await executeScheduledAgentTask(id, { navigateToConversation: true, consumeSchedule: false })
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason)
      setError({ id, text: message === 'agent_busy' ? String(t('已有 Agent 任务正在执行')) : message })
    } finally {
      setRunningId(null)
    }
  }

  const filterTabs: Array<{ id: ScheduleFilterMode; label: string; count: number }> = [
    { id: 'all', label: String(t('全部')), count: tasks.length },
    { id: 'active', label: String(t('进行中')), count: activeCount },
    { id: 'inactive', label: String(t('已暂停')), count: inactiveCount },
  ]

  const springTransition = resolveMobileTransition(SPRING_SNAPPY, reducedMotion)

  return (
    <>
      <div className="schedule-layout" data-has-tasks={Boolean(tasks.length > 0)}>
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
                <div
                  className="schedule-filter-bar"
                  role="tablist"
                  aria-label={String(t('筛选任务'))}
                >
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
                        onClick={() => setFilterMode(tab.id)}
                      >
                        {active && (
                          <motion.span
                            layoutId={LAYOUT_IDS.tasksFilterPill}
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
              <section className="schedule-agenda" aria-label={String(t('定时任务列表'))}>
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
                              aria-controls={detailId}
                              onClick={() => selectTask(task.id)}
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
                  setEditingTask(null)
                  setOpened(true)
                }}
              >
                {t('新建定时任务')}
              </Button>
            </div>
          )}
        </section>

        {selected && (
          <section
            id={detailId}
            ref={detailRef}
            className="schedule-detail"
            data-glass="card"
            aria-label={String(t('任务详情'))}
          >
            <div className="schedule-detail-body" ref={detailBody}>
              {error?.id === selected.id && (
                <Alert role="alert" color="red" icon={<IconAlertTriangle size={18} />}>
                  {error.text}
                </Alert>
              )}
              <ScheduleDetail
                task={selected}
                locale={locale}
                onEdit={() => {
                  setEditingTask(selected)
                  setOpened(true)
                }}
                onRun={() => void handleRun(selected.id)}
                onDelete={() => setDeleteId(selected.id)}
                busy={runningId}
              />
            </div>
          </section>
        )}
      </div>

      {opened && (
        <ScheduleForm
          opened={opened}
          editingTask={editingTask}
          onClose={() => {
            setOpened(false)
            setEditingTask(null)
          }}
          onSaved={(id) => {
            setOpened(false)
            setEditingTask(null)
            setFilterMode('all')
            selectTask(id)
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
