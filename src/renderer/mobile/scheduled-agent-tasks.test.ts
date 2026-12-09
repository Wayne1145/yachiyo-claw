/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest'
import {
  buildHeadlessRuntimeSnapshot,
  calculateNextScheduledRunAt,
  getHeadlessBackgroundAvailability,
  getHeadlessRuntimeFingerprint,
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

  it('prefers newer native execution metadata over stale in-memory previous and clears lastError on success', () => {
    const projected = projectNativeSchedule(
      {
        id: 'recurring-task',
        schemaVersion: 1,
        title: 'Daily digest',
        prompt: 'Check news',
        runAt: 1_900_086_400_000,
        nextRunAt: 1_900_172_800_000,
        repeat: 'daily',
        enabled: true,
        exact: false,
        requiresNetwork: true,
        timezone: 'Asia/Shanghai',
        status: 'succeeded',
        currentExecutionId: 'exec-2',
        createdAt: 1_899_000_000_000,
        updatedAt: 1_900_086_420_000,
        lastResult: JSON.stringify({ sessionId: 'session-round-2', completedAt: 1_900_086_415_000 }),
        lastError: 'stale-native-error',
      },
      {
        id: 'recurring-task',
        title: 'Daily digest',
        prompt: 'Check news',
        runAt: 1_900_000_000_000,
        repeat: 'daily',
        enabled: true,
        status: 'failed',
        createdAt: 1_899_000_000_000,
        lastRunAt: 1_900_000_005_000,
        lastSessionId: 'session-round-1',
        lastError: 'network_timeout_round_1',
      }
    )
    expect(projected.lastRunAt).toBe(1_900_086_415_000)
    expect(projected.lastSessionId).toBe('session-round-2')
    expect(projected.lastError).toBeUndefined()
  })

  it('retains newer persisted manual run metadata including lastResult until superseded by a newer native run', () => {
    localStorage.setItem(
      'yachiyo-scheduled-manual-runs-v1',
      JSON.stringify({
        'manual-task': {
          lastRunAt: 1_900_050_000_000,
          lastSessionId: 'manual-session-9',
          lastResult: JSON.stringify({ sessionId: 'manual-session-9', text: 'Today manual result' }),
          status: 'succeeded',
        },
      })
    )
    const afterManual = projectNativeSchedule({
      id: 'manual-task',
      schemaVersion: 1,
      title: 'Manual test',
      prompt: 'Run now',
      runAt: 1_900_000_000_000,
      nextRunAt: 1_900_086_400_000,
      repeat: 'daily',
      enabled: true,
      exact: false,
      requiresNetwork: true,
      timezone: 'Asia/Shanghai',
      status: 'succeeded',
      currentExecutionId: '',
      createdAt: 1_899_000_000_000,
      updatedAt: 1_900_000_010_000,
      lastResult: JSON.stringify({
        sessionId: 'native-old-session',
        completedAt: 1_900_000_005_000,
        text: 'Yesterday stale output',
      }),
    })
    expect(afterManual.lastSessionId).toBe('manual-session-9')
    expect(afterManual.lastRunAt).toBe(1_900_050_000_000)
    expect(afterManual.lastResult).toContain('Today manual result')
    expect(afterManual.lastResult).not.toContain('Yesterday stale output')

    const afterNewerNative = projectNativeSchedule({
      id: 'manual-task',
      schemaVersion: 1,
      title: 'Manual test',
      prompt: 'Run now',
      runAt: 1_900_086_400_000,
      nextRunAt: 1_900_172_800_000,
      repeat: 'daily',
      enabled: true,
      exact: false,
      requiresNetwork: true,
      timezone: 'Asia/Shanghai',
      status: 'succeeded',
      currentExecutionId: '',
      createdAt: 1_899_000_000_000,
      updatedAt: 1_900_086_410_000,
      lastResult: JSON.stringify({
        sessionId: 'native-new-session',
        completedAt: 1_900_086_405_000,
        text: 'Fresh native run',
      }),
    })
    expect(afterNewerNative.lastSessionId).toBe('native-new-session')
    expect(afterNewerNative.lastRunAt).toBe(1_900_086_405_000)
    expect(afterNewerNative.lastResult).toContain('Fresh native run')
    localStorage.clear()
  })

  it('includes customProviders and defaultPrompt in the headless runtime sync fingerprint', () => {
    settingsStore.setState({
      defaultChatModel: { provider: 'custom-oa', model: 'my-model' },
      providers: { 'custom-oa': { apiKey: 'sk-custom' } },
      customProviders: [
        {
          id: 'custom-oa',
          name: 'Custom OA',
          type: 'openai',
          defaultSettings: { apiHost: 'https://a.example.com', apiPath: '/v1/chat/completions' },
        } as never,
      ],
      defaultPrompt: 'Prompt A',
    })
    const fpA = getHeadlessRuntimeFingerprint()

    settingsStore.setState({ defaultPrompt: 'Prompt B' })
    const fpB = getHeadlessRuntimeFingerprint()
    expect(fpB).not.toBe(fpA)

    settingsStore.setState({
      customProviders: [
        {
          id: 'custom-oa',
          name: 'Custom OA',
          type: 'openai',
          defaultSettings: { apiHost: 'https://b.example.com', apiPath: '/v1/chat/completions' },
        } as never,
      ],
    })
    const fpC = getHeadlessRuntimeFingerprint()
    expect(fpC).not.toBe(fpB)
  })

  it('maps orphaned running native schedules to failed so task controls unlock after process kill', () => {
    const projected = projectNativeSchedule({
      id: 'orphaned-fg',
      schemaVersion: 1,
      title: 'Orphaned task',
      prompt: 'Check status',
      runAt: 1_900_000_000_000,
      nextRunAt: 1_900_086_400_000,
      repeat: 'daily',
      enabled: true,
      exact: false,
      requiresNetwork: true,
      timezone: 'Asia/Shanghai',
      status: 'running',
      currentExecutionId: 'exec-dead',
      createdAt: 1_899_000_000_000,
      updatedAt: 1_900_000_010_000,
    })
    expect(projected.status).toBe('failed')
    expect(projected.lastError).toContain('手动继续')
  })

  it('uses native lastRunAt from recurring scheduled records to supersede stale manual run overlays', () => {
    localStorage.setItem(
      'yachiyo-scheduled-manual-runs-v1',
      JSON.stringify({
        'daily-override': {
          lastRunAt: 1_900_050_000_000,
          lastResult: JSON.stringify({ text: 'Old manual run' }),
          status: 'scheduled',
        },
      })
    )
    const projected = projectNativeSchedule({
      id: 'daily-override',
      schemaVersion: 1,
      title: 'Daily digest',
      prompt: 'Summarize',
      runAt: 1_900_172_800_000,
      nextRunAt: 1_900_172_800_000,
      repeat: 'daily',
      enabled: true,
      exact: false,
      requiresNetwork: true,
      timezone: 'Asia/Shanghai',
      status: 'scheduled',
      currentExecutionId: 'exec-next',
      createdAt: 1_899_000_000_000,
      updatedAt: 1_900_086_420_000,
      lastRunAt: 1_900_086_415_000,
      lastResult: JSON.stringify({ text: 'Fresh headless run' }),
    })
    expect(projected.lastRunAt).toBe(1_900_086_415_000)
    expect(projected.lastResult).toContain('Fresh headless run')
    localStorage.clear()
  })

  it('rejects non-443 HTTPS ports in headless availability parity with HeadlessAgentRuntime', () => {
    settingsStore.setState({
      defaultChatModel: { provider: 'custom-port', model: 'm1' },
      providers: { 'custom-port': { apiKey: 'sk-test', apiHost: 'https://api.example.com:8443/v1' } },
      customProviders: [
        {
          id: 'custom-port',
          name: 'Custom Port',
          type: 'openai',
          defaultSettings: { apiHost: 'https://api.example.com:8443/v1', apiPath: '/chat/completions' },
        } as never,
      ],
    })
    expect(getHeadlessBackgroundAvailability()).toBe('insecure-host')
    expect(buildHeadlessRuntimeSnapshot('task-port')).toBeUndefined()
  })
})
