/** @vitest-environment jsdom */

import { MantineProvider } from '@mantine/core'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { ScheduledAgentTask } from '@/mobile/scheduled-agent-tasks'
import { AndroidScheduledTasks } from './AndroidScheduledTasks'
import {
  describeScheduleError,
  formatScheduleResult,
  groupHeading,
  groupScheduleAgenda,
  normalizeBcp47Locale,
  safeTimestampToIso,
  scheduleStatusLabel,
} from './schedule-agenda'

const api = vi.hoisted(() => ({
  records: [] as ScheduledAgentTask[],
  create: vi.fn(),
  update: vi.fn(),
  run: vi.fn(),
  remove: vi.fn(),
  navigate: vi.fn(),
  headlessAvailability: 'supported' as 'supported' | 'unsupported-protocol' | 'missing-credentials' | 'insecure-host',
}))
vi.mock('@/mobile/scheduled-agent-tasks', () => ({
  useScheduledAgentTasks: () => api.records,
  createScheduledAgentTask: api.create,
  deleteScheduledAgentTask: api.remove,
  updateScheduledAgentTask: api.update,
  executeScheduledAgentTask: api.run,
  getHeadlessBackgroundAvailability: () => api.headlessAvailability,
  installScheduledAgentTaskRunner: vi.fn(),
}))
vi.mock('@/router', () => ({ router: { navigate: api.navigate } }))
vi.mock('@/components/common/AdaptiveModal', () => ({
  AdaptiveModal: Object.assign(
    ({ opened, title, children }: { opened: boolean; title: string; children: ReactNode }) =>
      opened ? (
        <section role="dialog" aria-label={title}>
          {children}
        </section>
      ) : null,
    { Actions: ({ children }: { children: ReactNode }) => <>{children}</> }
  ),
}))

const start = new Date(2030, 5, 15, 9).getTime()
function record(id: string, change: Partial<ScheduledAgentTask> = {}): ScheduledAgentTask {
  return {
    id,
    title: id,
    prompt: `${id} prompt`,
    runAt: start,
    repeat: 'daily',
    enabled: true,
    status: 'scheduled',
    createdAt: start - 5000,
    ...change,
  }
}

beforeAll(() => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: false,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    }
  )
})
beforeEach(async () => {
  api.records = []
  api.headlessAvailability = 'supported'
  vi.clearAllMocks()
  await i18n.changeLanguage('en')
})
afterEach(cleanup)
const view = () => (
  <MantineProvider>
    <AndroidScheduledTasks />
  </MantineProvider>
)

describe('scheduled task agenda', () => {
  it('groups local calendar days, keeps disabled items visible, and preserves the scheduler’s input order', () => {
    const tasks = [record('later', { runAt: start + 3 * 86400000 }), record('off', { enabled: false }), record('ready')]
    expect(groupScheduleAgenda(tasks).map((group) => group.tasks.map((task) => task.id))).toEqual([
      ['ready'],
      ['later'],
      ['off'],
    ])
    expect(tasks.map((task) => task.id)).toEqual(['later', 'off', 'ready'])
    const today = new Date(2030, 5, 15)
    expect(groupHeading(today.getTime(), today, 'en')).toBe('today')
    expect(groupHeading(new Date(2030, 5, 16).getTime(), today, 'en')).toBe('tomorrow')
    expect(scheduleStatusLabel(record('a', { nativeStatus: 'awaiting-approval' }))).toBe('等待审批')
    expect(scheduleStatusLabel(record('finished', { enabled: false, status: 'completed' }))).toBe('已完成')
    expect(formatScheduleResult('{"text":42}')).toBe('{"text":42}')
    expect(formatScheduleResult('legacy text')).toBe('legacy text')
    expect(formatScheduleResult(null)).toBe('')
    expect(formatScheduleResult(123)).toBe('')
  })

  it('counts enabled switches even when the current native execution is paused', () => {
    api.records = [record('Paused run', { nativeStatus: 'paused' }), record('Disabled plan', { enabled: false })]
    render(view())
    expect(screen.getByText('Enabled: 1 of 2')).toBeTruthy()
    const list = screen.getByRole('region', { name: 'Scheduled task list' })
    fireEvent.click(within(list).getByRole('button', { name: /Paused run/ }))
    const details = screen.getByRole('region', { name: 'Task details' })
    expect((within(details).getByRole('switch') as HTMLInputElement).checked).toBe(true)
    expect(within(details).getByText(String(i18n.t('已暂停')))).toBeTruthy()
  })

  it('keeps the selected detail across tab remounts and routes manual execution, history and pause to that schedule only', async () => {
    api.records = [
      record('Alpha'),
      record('Beta', {
        runAt: start + 86400000,
        lastError: 'offline',
        lastResult: '{"text":"cached result"}',
        lastSessionId: 'run-beta',
      }),
    ]
    const first = render(view())
    fireEvent.click(screen.getByRole('button', { name: /Beta.*Daily/ }))
    const details = screen.getByRole('region', { name: 'Task details' })
    expect(within(details).getByText('Beta prompt')).toBeTruthy()
    expect(within(details).getByText('offline')).toBeTruthy()
    expect(within(details).getByText('cached result')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Beta.*Daily/ }).getAttribute('aria-current')).toBe('true')
    fireEvent.click(within(details).getByRole('switch'))
    expect(api.update).toHaveBeenCalledWith('Beta', { enabled: false, status: 'scheduled' })
    fireEvent.click(within(details).getByRole('button', { name: 'Open run conversation' }))
    expect(api.navigate).toHaveBeenCalledWith({ to: '/task/$taskId', params: { taskId: 'run-beta' } })
    api.run.mockRejectedValueOnce(new Error('agent_busy'))
    fireEvent.click(within(details).getByRole('button', { name: 'Run now' }))
    expect(api.run).toHaveBeenCalledWith('Beta', { navigateToConversation: true, consumeSchedule: false })
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('already running'))
    first.unmount()
    render(view())
    expect(within(screen.getByRole('region', { name: 'Task details' })).getByText('Beta prompt')).toBeTruthy()
  })

  it('requires explicit deletion of the named task and falls back to another record on a native refresh', () => {
    api.records = [record('Keep'), record('Remove')]
    const result = render(view())
    fireEvent.click(screen.getByRole('button', { name: /Remove.*Daily/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete Remove' }))
    let sheet = screen.getByRole('dialog')
    expect(within(sheet).getByText(/“Remove”/)).toBeTruthy()
    fireEvent.click(within(sheet).getByText('Cancel'))
    expect(api.remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Remove' }))
    sheet = screen.getByRole('dialog')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Delete' }))
    expect(api.remove).toHaveBeenCalledWith('Remove')
    api.records = [api.records[0]]
    result.rerender(view())
    expect(screen.getByRole('heading', { name: 'Keep' })).toBeTruthy()
  })

  it('creates the first real schedule from its empty state and selects the created item', () => {
    api.create.mockImplementationOnce((fields: Partial<ScheduledAgentTask>) => {
      const task = record('Created', fields)
      api.records = [task]
      return task
    })
    render(view())
    expect(screen.getByText('No scheduled tasks')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'New scheduled task' }))
    const sheet = screen.getByRole('dialog')
    fireEvent.change(within(sheet).getByLabelText('Name'), { target: { value: 'Backup' } })
    fireEvent.change(within(sheet).getByLabelText(/^Agent instruction/), { target: { value: 'Write a summary' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save task' }))
    expect(api.create).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Backup', prompt: 'Write a summary', repeat: 'once' })
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(screen.getByRole('region', { name: 'Task details' })).getByText('Write a summary')).toBeTruthy()
  })

  it('refreshes default runAt into the future without native datetime-local and supports quick time presets', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(new Date(2030, 5, 15, 10, 0).getTime())
    try {
      api.create.mockImplementation((fields: Partial<ScheduledAgentTask>) => {
        const task = record(`Created-${api.create.mock.calls.length}`, fields)
        api.records = [...api.records, task]
        return task
      })
      const { container } = render(view())

      fireEvent.click(screen.getByRole('button', { name: 'New scheduled task' }))
      let sheet = screen.getByRole('dialog')
      expect(container.querySelector('input[type="datetime-local"]')).toBeNull()
      const firstRunAt = Number(within(sheet).getByRole('status', { name: 'Run time' }).getAttribute('data-timestamp'))
      fireEvent.change(within(sheet).getByLabelText('Name'), { target: { value: 'Draft 1' } })
      fireEvent.change(within(sheet).getByLabelText(/^Agent instruction/), { target: { value: 'Run draft 1' } })
      fireEvent.click(within(sheet).getByRole('button', { name: 'Save task' }))
      expect(screen.queryByRole('dialog')).toBeNull()

      // Advance clock by 20 minutes and reopen modal -> refreshed default timestamp & quick preset support.
      nowSpy.mockReturnValue(new Date(2030, 5, 15, 10, 20).getTime())
      fireEvent.click(screen.getByRole('button', { name: 'New scheduled task' }))
      sheet = screen.getByRole('dialog')
      expect((within(sheet).getByLabelText('Name') as HTMLInputElement).value).toBe('')
      expect((within(sheet).getByLabelText(/^Agent instruction/) as HTMLTextAreaElement).value).toBe('')
      const secondRunAt = Number(within(sheet).getByRole('status', { name: 'Run time' }).getAttribute('data-timestamp'))
      expect(secondRunAt).not.toBe(firstRunAt)
      expect(secondRunAt).toBeGreaterThan(Date.now())

      fireEvent.click(within(sheet).getByRole('button', { name: String(i18n.t('15 分钟后')) }))
      const presetRunAt = Number(within(sheet).getByRole('status', { name: 'Run time' }).getAttribute('data-timestamp'))
      expect(presetRunAt).toBe(new Date(2030, 5, 15, 10, 35).getTime())
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('edits an existing scheduled task in place without deleting and recreating it', () => {
    api.records = [record('DailyCheck', { title: 'Daily check', prompt: 'Old prompt' })]
    render(view())
    const details = screen.getByRole('region', { name: 'Task details' })
    fireEvent.click(within(details).getByRole('button', { name: 'Edit' }))
    const sheet = screen.getByRole('dialog', { name: 'Edit scheduled task' })
    expect((within(sheet).getByLabelText('Name') as HTMLInputElement).value).toBe('Daily check')
    expect((within(sheet).getByLabelText(/^Agent instruction/) as HTMLTextAreaElement).value).toBe('Old prompt')
    fireEvent.change(within(sheet).getByLabelText(/^Agent instruction/), { target: { value: 'Updated prompt' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save task' }))
    expect(api.update).toHaveBeenCalledWith(
      'DailyCheck',
      expect.objectContaining({
        title: 'Daily check',
        prompt: 'Updated prompt',
        enabled: true,
        status: 'scheduled',
      })
    )
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('normalizes dirty locales and guards non-finite timestamps without throwing RangeError', async () => {
    expect(normalizeBcp47Locale('zh_CN.UTF-8')).toBe('zh-CN')
    expect(normalizeBcp47Locale('invalid@@locale!!')).toBe('en')
    expect(normalizeBcp47Locale('')).toBe('en')
    expect(safeTimestampToIso(Number.NaN)).toBeUndefined()
    expect(safeTimestampToIso(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(safeTimestampToIso(1e20)).toBeUndefined()

    const prevLang = i18n.resolvedLanguage
    Object.defineProperty(i18n, 'resolvedLanguage', { configurable: true, value: 'zh_CN.UTF-8@bad' })
    try {
      api.records = [
        record('CorruptTime', {
          title: 'Corrupt Schedule',
          runAt: Number.NaN,
          lastRunAt: Number.POSITIVE_INFINITY,
        }),
        record('ValidTask', { title: 'Valid Task' }),
      ]
      expect(() => render(view())).not.toThrow()
      const list = screen.getByRole('region', { name: 'Scheduled task list' })
      expect(within(list).getByText('Corrupt Schedule')).toBeTruthy()
      expect(within(list).getByText('Valid Task')).toBeTruthy()
      expect(groupHeading(Number.NaN, new Date(), 'bad_locale@@')).toBe('')
    } finally {
      Object.defineProperty(i18n, 'resolvedLanguage', { configurable: true, value: prevLang })
    }
  })

  it('filters tasks smoothly via the Liquid Glass segmented filter tabs', () => {
    api.records = [
      record('ActiveTask', { title: 'Active Task', enabled: true }),
      record('PausedTask', { title: 'Paused Task', enabled: false }),
    ]
    render(view())

    const tablist = screen.getByRole('tablist')
    const tabs = within(tablist).getAllByRole('tab')
    expect(tabs).toHaveLength(3)

    // Switch to Active filter -> only ActiveTask remains in list.
    fireEvent.click(tabs[1])
    const list = screen.getByRole('region', { name: 'Scheduled task list' })
    expect(within(list).getByText('Active Task')).toBeTruthy()
    expect(within(list).queryByText('Paused Task')).toBeNull()

    // Switch to Paused filter -> only PausedTask remains in list.
    fireEvent.click(tabs[2])
    expect(within(list).getByText('Paused Task')).toBeTruthy()
    expect(within(list).queryByText('Active Task')).toBeNull()

    // Switch back to All filter.
    fireEvent.click(tabs[0])
    expect(within(list).getByText('Active Task')).toBeTruthy()
    expect(within(list).getByText('Paused Task')).toBeTruthy()
  })

  it('suppresses metadata-only native result JSON, explains native error codes, and surfaces foreground-only background hints', () => {
    expect(formatScheduleResult('{"sessionId":"task-99"}')).toBe('')
    expect(formatScheduleResult('{"sessionId":"task-99","completedAt":1700000000000}')).toBe('')
    expect(formatScheduleResult('{}')).toBe('')
    const diagnosis = describeScheduleError('native_scheduler_unavailable')
    expect(diagnosis?.summary).toContain('后台调度')
    expect(diagnosis?.rawCode).toBe('native_scheduler_unavailable')

    api.headlessAvailability = 'unsupported-protocol'
    api.records = [
      record('NativeMeta', {
        title: 'Daily Sync',
        status: 'failed',
        lastSessionId: 'task-99',
        lastResult: '{"sessionId":"task-99","completedAt":1700000000000}',
        lastError: 'native_scheduler_unavailable',
      }),
    ]
    render(view())
    const details = screen.getByRole('region', { name: 'Task details' })
    expect(within(details).queryByText(/task-99/)).toBeNull()
    expect(within(details).getByText('native_scheduler_unavailable')).toBeTruthy()
    expect(within(details).getByRole('button', { name: 'Open run conversation' })).toBeTruthy()
    expect(within(details).getByRole('note')).toBeTruthy()
  })

  it('opens task details in a Bottom Sheet on portrait viewports and refreshes day headings on visibility resume', () => {
    const prevWidth = window.innerWidth
    const prevHeight = window.innerHeight
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(new Date(2030, 5, 14, 23, 55).getTime())
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    try {
      api.records = [record('PortraitTask', { title: 'Morning sync', prompt: 'Portrait prompt', runAt: start })]
      render(view())

      // Portrait must NOT stack a bottom detail card inline; tapping the row opens a Bottom Sheet dialog.
      expect(screen.queryByRole('region', { name: 'Task details' })).toBeNull()
      expect(screen.getByRole('heading', { name: 'tomorrow' })).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: /Morning sync/ }))
      const sheet = screen.getByRole('dialog', { name: 'Morning sync' })
      expect(within(sheet).getByText('Portrait prompt')).toBeTruthy()

      // Tapping Edit closes the detail sheet first so only 1 dialog is open (zero nested drawers).
      fireEvent.click(within(sheet).getByRole('button', { name: 'Edit' }))
      expect(screen.getAllByRole('dialog')).toHaveLength(1)
      expect(screen.getByRole('dialog', { name: 'Edit scheduled task' })).toBeTruthy()

      // Crossing midnight and resuming visibility refreshes "tomorrow" -> "today".
      nowSpy.mockReturnValue(new Date(2030, 5, 15, 0, 5).getTime())
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      fireEvent(document, new Event('visibilitychange'))
      expect(screen.getByRole('heading', { name: 'today' })).toBeTruthy()
    } finally {
      nowSpy.mockRestore()
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevHeight })
    }
  })

  it('handles Dock quick create action via both lazy-mount sessionStorage pending handoff and live CustomEvent', () => {
    const pendingKey = 'yachiyo:pending-quick-action:yachiyo:tasks-quick-action'
    sessionStorage.clear()

    // 1) Lazy-mount pending create opens the New scheduled task sheet immediately and clears storage.
    sessionStorage.setItem(pendingKey, JSON.stringify({ action: 'create', ts: Date.now() }))
    const first = render(view())
    expect(screen.getByRole('dialog', { name: 'New scheduled task' })).toBeTruthy()
    expect(sessionStorage.getItem(pendingKey)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()

    // 2) Live CustomEvent opens New scheduled task and clears any pending slot.
    sessionStorage.setItem(pendingKey, JSON.stringify({ action: 'create', ts: Date.now() }))
    fireEvent(window, new CustomEvent('yachiyo:tasks-quick-action', { detail: { action: 'create' } }))
    expect(screen.getByRole('dialog', { name: 'New scheduled task' })).toBeTruthy()
    expect(sessionStorage.getItem(pendingKey)).toBeNull()
    first.unmount()

    // 3) Expired pending entry (>5000ms) is discarded without opening the modal.
    sessionStorage.setItem(pendingKey, JSON.stringify({ action: 'create', ts: Date.now() - 10_000 }))
    render(view())
    expect(sessionStorage.getItem(pendingKey)).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps the create modal open and surfaces an error alert when native persistence fails', async () => {
    api.create.mockImplementationOnce((fields: Partial<ScheduledAgentTask>) => {
      const task = record('FailedSave', fields)
      const failingSync = Promise.reject(new Error('native_room_write_failed'))
      failingSync.catch(() => undefined)
      return { ...task, nativeSync: failingSync }
    })
    render(view())
    fireEvent.click(screen.getByRole('button', { name: 'New scheduled task' }))
    const sheet = screen.getByRole('dialog')
    fireEvent.change(within(sheet).getByLabelText('Name'), { target: { value: 'Failing task' } })
    fireEvent.change(within(sheet).getByLabelText(/^Agent instruction/), { target: { value: 'Run check' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save task' }))

    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toContain('native_room_write_failed'))
    expect(screen.getByRole('dialog')).toBeTruthy()
  })
})
