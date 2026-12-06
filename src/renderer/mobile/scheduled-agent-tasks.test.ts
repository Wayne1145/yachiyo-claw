/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest'
import {
  buildHeadlessRuntimeSnapshot,
  calculateNextScheduledRunAt,
  getHeadlessBackgroundAvailability,
  projectNativeSchedule,
  recoverInterruptedScheduledTasks,
} from './scheduled-agent-tasks'
import { settingsStore } from '@/stores/settingsStore'

describe('scheduled agent tasks', () => {
  it('advances daily schedules beyond missed runs', () => {
    const day = 24 * 60 * 60 * 1000
    expect(calculateNextScheduledRunAt('daily', 1_000, 1_000 + day * 3)).toBe(1_000 + day * 4)
  })

  it('advances weekly schedules and leaves one-time schedules unchanged', () => {
    const week = 7 * 24 * 60 * 60 * 1000
    expect(calculateNextScheduledRunAt('weekly', 5_000, 5_000 + week)).toBe(5_000 + week * 2)
    expect(calculateNextScheduledRunAt('once', 5_000, 50_000)).toBe(5_000)
  })

  it('recovers a task left running after process termination', () => {
    const [task] = recoverInterruptedScheduledTasks([
      {
        id: 'task-1',
        title: 'demo',
        prompt: 'run',
        runAt: 1,
        repeat: 'daily',
        enabled: true,
        status: 'running',
        createdAt: 1,
      },
    ])
    expect(task.status).toBe('failed')
    expect(task.enabled).toBe(true)
    expect(task.lastError).toContain('重新执行')
  })

  it('captures an OpenAI-compatible default model without exposing it in schedule metadata', () => {
    settingsStore.setState({
      defaultChatModel: { provider: 'yachiyo', model: 'gpt-5.6' },
      providers: { yachiyo: { apiKey: 'sk-headless-test' } },
      defaultPrompt: 'Soul prompt',
      reasoningStrength: 'high',
    })
    expect(buildHeadlessRuntimeSnapshot('task/id')).toMatchObject({
      protocol: 'openai-chat-completions',
      apiHost: 'https://api.yachiyo8000.cn/v1/chat/completions',
      apiKey: 'sk-headless-test',
      model: 'gpt-5.6',
      reasoningStrength: 'high',
      workspaceId: 'schedule:task_id',
    })
    expect(buildHeadlessRuntimeSnapshot('task/id')?.systemPrompt).toContain('<agent_soul>')
  })

  it('normalizes default OpenAI host to include /v1/chat/completions for headless runs', () => {
    settingsStore.setState({
      defaultChatModel: { provider: 'openai', model: 'gpt-4o-mini' },
      providers: { openai: { apiKey: 'sk-openai-test' } },
      defaultPrompt: 'Soul prompt',
    })
    expect(buildHeadlessRuntimeSnapshot('task-openai')).toMatchObject({
      protocol: 'openai-chat-completions',
      apiHost: 'https://api.openai.com/v1/chat/completions',
      apiKey: 'sk-openai-test',
      model: 'gpt-4o-mini',
    })
  })

  it('falls back to foreground execution when no API key can be encrypted into the task', () => {
    settingsStore.setState({
      defaultChatModel: { provider: 'yachiyo', model: 'gpt-5.6' },
      providers: { yachiyo: { apiKey: '' } },
    })
    expect(buildHeadlessRuntimeSnapshot('task')).toBeUndefined()
    expect(getHeadlessBackgroundAvailability()).toBe('missing-credentials')
  })

  it('recovers lastSessionId and lastRunAt from persisted native lastResult JSON after cold restart', () => {
    const projected = projectNativeSchedule({
      id: 'cold-restart-task',
      schemaVersion: 1,
      title: 'Morning brief',
      prompt: 'Summarize notifications',
      runAt: 1_900_000_000_000,
      nextRunAt: 1_900_086_400_000,
      repeat: 'daily',
      enabled: true,
      exact: false,
      requiresNetwork: true,
      timezone: 'Asia/Shanghai',
      status: 'succeeded',
      currentExecutionId: 'exec-1',
      createdAt: 1_899_000_000_000,
      updatedAt: 1_900_000_010_000,
      lastResult: JSON.stringify({ sessionId: 'task-session-42', completedAt: 1_900_000_005_000 }),
    })
    expect(projected.lastSessionId).toBe('task-session-42')
    expect(projected.lastRunAt).toBe(1_900_000_005_000)
  })
})
