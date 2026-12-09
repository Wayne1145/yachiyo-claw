import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const brokerRustMocks = vi.hoisted(() => ({
  isNativePlatform: false,
  status: vi.fn(),
  agentEvaluateToolPolicy: vi.fn(),
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => brokerRustMocks.isNativePlatform,
  },
  registerPlugin: (name: string) => {
    if (name === 'YachiyoRustCore') {
      return {
        status: (...args: unknown[]) => brokerRustMocks.status(...args),
        agentEvaluateToolPolicy: (...args: unknown[]) => brokerRustMocks.agentEvaluateToolPolicy(...args),
      }
    }
    return {}
  },
}))

import { CORE_AGENT_PRINCIPAL } from '@shared/agent'
import { resetRustCoreStatusCache } from '@/platform/native/yachiyo_rust_core'
import {
  AgentActionAlreadyAppliedError,
  AgentActionRecoveryRequiredError,
  ANDROID_AGENT_WORKING_DIRECTORY,
  clearCachedRootCapability,
  evaluateAgentToolPolicy,
  executeAgentAction,
  executeRootShell,
  getAgentBackend,
  getAgentWorkingDirectory,
  getCachedRootCapability,
  isAgentFullAccessEnabled,
  readAgentAudit,
  setAgentFullAccessEnabled,
  setAgentBackend,
  setAgentWorkingDirectory,
  verifyAgentAction,
} from './agent-broker'
import { type AgentCheckpointStorage, AgentCheckpointStore } from './agent-checkpoints'

class MemoryCheckpointStorage implements AgentCheckpointStorage {
  private values = new Map<string, unknown>()

  getStoreValue(key: string): Promise<unknown> {
    return Promise.resolve(this.values.get(key) ?? null)
  }

  setStoreValue(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value))
    return Promise.resolve()
  }
}

describe('Android Agent Tool Broker', () => {
  beforeAll(() => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      removeItem: (key: string) => values.delete(key),
      setItem: (key: string, value: string) => values.set(key, value),
    })
  })

  beforeEach(() => {
    vi.clearAllMocks()
    brokerRustMocks.isNativePlatform = false
    resetRustCoreStatusCache()
    localStorage.clear()
    clearCachedRootCapability()
  })

  it('keeps a successful Root capability across app reload state', () => {
    localStorage.setItem('yachiyo-agent-root-capability-v1', JSON.stringify({ available: true, detail: 'KernelSU' }))
    expect(getCachedRootCapability()).toEqual({ available: true, detail: 'KernelSU' })
    expect(JSON.parse(localStorage.getItem('yachiyo:android-device:root-capability:v1') || 'null')).toEqual({
      available: true,
      detail: 'KernelSU',
    })
  })

  it('persists the explicit full access setting', () => {
    expect(isAgentFullAccessEnabled()).toBe(false)
    setAgentFullAccessEnabled(true)
    expect(isAgentFullAccessEnabled()).toBe(true)
    expect(localStorage.getItem('yachiyo:android-device:full-access:v1')).toBe('true')
  })

  it('migrates the legacy backend and writes future choices to the feature namespace', () => {
    localStorage.setItem('yachiyo-agent-backend-v1', 'shizuku')
    expect(getAgentBackend()).toBe('shizuku')
    expect(localStorage.getItem('yachiyo:android-device:backend:v1')).toBe('"shizuku"')

    setAgentBackend('accessibility')
    expect(getAgentBackend()).toBe('accessibility')
  })

  it('denies root commands while full access is disabled', async () => {
    const result = await executeRootShell('id')
    expect(result.exitCode).toBe(126)
    expect(result.stderr).toContain('未启用')
  })

  it('rejects a sandboxed feature claiming a privileged device tool and records a denial', async () => {
    const execute = vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 })
    await expect(
      executeAgentAction({
        featureId: 'sandbox',
        principal: CORE_AGENT_PRINCIPAL,
        toolId: 'device.shell.exec',
        backend: 'root',
        parameters: { command: 'id' },
        taskId: 'privilege-test',
        stepId: 'privilege-test',
        callId: 'privilege-test',
        execute,
      })
    ).rejects.toThrow('broker_tool_feature_mismatch')
    expect(execute).not.toHaveBeenCalled()
    expect(readAgentAudit({ limit: 1 })[0]).toMatchObject({
      status: 'denied',
      toolId: 'device.shell.exec',
      errorCode: 'broker_tool_feature_mismatch',
    })
  })

  it('persists a selected working directory and keeps the default as fallback', () => {
    expect(getAgentWorkingDirectory()).toBe(ANDROID_AGENT_WORKING_DIRECTORY)
    setAgentWorkingDirectory('/storage/emulated/0/Yachiyo Claw/')
    expect(getAgentWorkingDirectory()).toBe('/storage/emulated/0/Yachiyo Claw')
    expect(localStorage.getItem('yachiyo:android-device:working-directory:v1')).toBe(
      '"/storage/emulated/0/Yachiyo Claw"'
    )
  })

  it('accepts typed coding and SAF workspace identifiers', () => {
    const coding = 'coding:123e4567-e89b-42d3-a456-426614174000'
    setAgentWorkingDirectory(coding)
    expect(getAgentWorkingDirectory()).toBe(coding)
    const saf = 'content://com.android.externalstorage.documents/tree/primary%3AProject'
    setAgentWorkingDirectory(saf)
    expect(getAgentWorkingDirectory()).toBe(saf)
  })

  it('rejects non-absolute working directories', () => {
    expect(() => setAgentWorkingDirectory('relative/path')).toThrow('invalid_working_directory')
  })

  it('does not replay a side effect after its checkpoint is applied', async () => {
    const checkpointStore = new AgentCheckpointStore({ storage: new MemoryCheckpointStorage() })
    const execute = vi.fn().mockResolvedValue({ success: true })
    const request = {
      featureId: 'android-device',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'device.ui.tap' as const,
      backend: 'accessibility' as const,
      parameters: { selector: 'follow' },
      taskId: 'task-1',
      stepId: 'step-1',
      callId: 'call-1',
      deadline: Date.now() + 30_000,
      sideEffect: true,
      isSuccess: (result: { success: boolean }) => result.success,
      checkpointStore,
      execute,
    }

    await expect(executeAgentAction(request)).resolves.toEqual({ success: true })
    await expect(executeAgentAction(request)).rejects.toBeInstanceOf(AgentActionAlreadyAppliedError)
    expect(execute).toHaveBeenCalledTimes(1)
    await expect(checkpointStore.get('task-1', 'step-1', 'call-1')).resolves.toMatchObject({
      sideEffectState: 'applied',
    })
  })

  it('allows a read-only observation to be refreshed with the same call id', async () => {
    const checkpointStore = new AgentCheckpointStore({ storage: new MemoryCheckpointStorage() })
    const execute = vi.fn().mockResolvedValue({ screenSignature: 'screen-1' })
    const request = {
      featureId: 'android-device',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'device.screen.observe' as const,
      backend: 'accessibility' as const,
      parameters: { semantic: true },
      taskId: 'task-read',
      stepId: 'step-1',
      callId: 'call-read',
      deadline: Date.now() + 30_000,
      sideEffect: false,
      checkpointStore,
      execute,
    }
    await executeAgentAction(request)
    await executeAgentAction(request)
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('deduplicates selected side effects by parameter digest across new tool call ids', async () => {
    const checkpointStore = new AgentCheckpointStore({ storage: new MemoryCheckpointStorage() })
    const execute = vi.fn().mockResolvedValue({ success: true })
    const request = {
      featureId: 'android-device',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'device.app.launch' as const,
      backend: 'accessibility' as const,
      parameters: { packageName: 'com.example.app' },
      taskId: 'task-digest',
      stepId: 'step-1',
      callId: 'call-1',
      deadline: Date.now() + 30_000,
      sideEffect: true,
      dedupeByParameters: true,
      checkpointStore,
      execute,
    }

    await executeAgentAction(request)
    await expect(executeAgentAction({ ...request, stepId: 'step-2', callId: 'call-2' })).rejects.toMatchObject({
      callId: 'call-1',
    })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('never permanently deduplicates by parameters across the fallback android-agent taskId', async () => {
    const checkpointStore = new AgentCheckpointStore({ storage: new MemoryCheckpointStorage() })
    const execute = vi.fn().mockResolvedValue({ accepted: true, jobId: 'job-1' })
    const baseRequest = {
      featureId: 'sandbox',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'sandbox.command.start_background' as const,
      backend: 'sandbox' as const,
      parameters: { command: 'npm run build', workingDirectory: 'coding:proj-1' },
      taskId: 'android-agent',
      deadline: Date.now() + 30_000,
      sideEffect: true,
      dedupeByParameters: true,
      checkpointStore,
      execute,
    }

    await expect(executeAgentAction({ ...baseRequest, stepId: 'build-1', callId: 'call-1' })).resolves.toEqual({
      accepted: true,
      jobId: 'job-1',
    })
    await expect(executeAgentAction({ ...baseRequest, stepId: 'build-2', callId: 'call-2' })).resolves.toEqual({
      accepted: true,
      jobId: 'job-1',
    })
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('serializes concurrent parameter-bound calls before checking the applied checkpoint', async () => {
    const checkpointStore = new AgentCheckpointStore({ storage: new MemoryCheckpointStorage() })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const execute = vi.fn(async () => {
      await gate
      return { success: true }
    })
    const base = {
      featureId: 'android-device',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'device.app.launch' as const,
      backend: 'accessibility' as const,
      parameters: { packageName: 'com.example.concurrent' },
      taskId: 'task-concurrent',
      deadline: Date.now() + 30_000,
      sideEffect: true,
      dedupeByParameters: true,
      checkpointStore,
      execute,
    }

    const first = executeAgentAction({ ...base, stepId: 'step-1', callId: 'call-1' })
    const second = executeAgentAction({ ...base, stepId: 'step-2', callId: 'call-2' })
    await Promise.resolve()
    release()

    await expect(first).resolves.toEqual({ success: true })
    await expect(second).rejects.toMatchObject({ callId: 'call-1' })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('keeps an explicitly rejected backend action retryable as not_started', async () => {
    const checkpointStore = new AgentCheckpointStore({ storage: new MemoryCheckpointStorage() })
    const execute = vi.fn().mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({ success: true })
    const request = {
      featureId: 'android-device',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'device.ui.tap' as const,
      backend: 'accessibility' as const,
      parameters: { selector: 'follow' },
      taskId: 'task-retry',
      stepId: 'step-1',
      callId: 'call-retry',
      deadline: Date.now() + 30_000,
      sideEffect: true,
      isSuccess: (result: { success: boolean }) => result.success,
      checkpointStore,
      execute,
    }

    await expect(executeAgentAction(request)).resolves.toEqual({ success: false })
    await expect(checkpointStore.get('task-retry', 'step-1', 'call-retry')).resolves.toMatchObject({
      sideEffectState: 'not_started',
    })
    await expect(executeAgentAction(request)).resolves.toEqual({ success: true })
  })

  it('requires verification after an unknown result instead of dispatching again', async () => {
    const checkpointStore = new AgentCheckpointStore({ storage: new MemoryCheckpointStorage() })
    const execute = vi.fn().mockRejectedValue(new Error('transport_lost'))
    const request = {
      featureId: 'android-device',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'device.app.launch' as const,
      backend: 'accessibility' as const,
      parameters: { packageName: 'com.example.app' },
      taskId: 'task-2',
      stepId: 'step-1',
      callId: 'call-2',
      deadline: Date.now() + 30_000,
      sideEffect: true,
      checkpointStore,
      execute,
    }

    await expect(executeAgentAction(request)).rejects.toThrow('transport_lost')
    await expect(executeAgentAction(request)).rejects.toBeInstanceOf(AgentActionRecoveryRequiredError)
    expect(execute).toHaveBeenCalledTimes(1)
    await expect(
      verifyAgentAction({
        taskId: 'task-2',
        stepId: 'step-1',
        callId: 'call-2',
        checkpointStore,
        verify: () => true,
      })
    ).resolves.toBe(true)
    await expect(checkpointStore.get('task-2', 'step-1', 'call-2')).resolves.toMatchObject({
      sideEffectState: 'verified',
    })
  })

  it('blocks a regenerated call id when the same parameter-bound action is uncertain', async () => {
    const checkpointStore = new AgentCheckpointStore({ storage: new MemoryCheckpointStorage() })
    const execute = vi.fn().mockRejectedValue(new Error('activity_recreated'))
    const request = {
      featureId: 'sandbox',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'sandbox.command.start_background' as const,
      backend: 'sandbox' as const,
      parameters: { command: 'npm run dev' },
      taskId: 'run-1',
      stepId: 'step-1',
      callId: 'call-before-restart',
      deadline: Date.now() + 30_000,
      sideEffect: true,
      dedupeByParameters: true,
      checkpointStore,
      execute,
    }

    await expect(executeAgentAction(request)).rejects.toThrow('activity_recreated')
    await expect(
      executeAgentAction({ ...request, stepId: 'step-after-restart', callId: 'call-after-restart' })
    ).rejects.toBeInstanceOf(AgentActionRecoveryRequiredError)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('strictly serializes 3+ concurrent waiters on the same lock key even when the first fails', async () => {
    const checkpointStore = new AgentCheckpointStore({ storage: new MemoryCheckpointStorage() })
    let active = 0
    let maxActive = 0
    const order: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let releaseSecond!: () => void
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })

    const makeRequest = (label: string, gate: Promise<void> | null, shouldFail = false) => ({
      featureId: 'android-device',
      principal: CORE_AGENT_PRINCIPAL,
      toolId: 'device.screen.observe' as const,
      backend: 'accessibility' as const,
      parameters: { semantic: true },
      taskId: 'task-3way',
      stepId: 'step-shared',
      callId: 'call-shared',
      deadline: Date.now() + 30_000,
      sideEffect: false,
      checkpointStore,
      execute: async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        order.push(`${label}:start`)
        try {
          if (gate) await gate
          if (shouldFail) throw new Error(`${label}_failed`)
          order.push(`${label}:end`)
          return { label }
        } finally {
          active -= 1
        }
      },
    })

    const p1 = executeAgentAction(makeRequest('first', firstGate, true))
    const p2 = executeAgentAction(makeRequest('second', secondGate))
    const p3 = executeAgentAction(makeRequest('third', null))

    await vi.waitFor(() => expect(order).toEqual(['first:start']))
    releaseFirst()
    await expect(p1).rejects.toThrow('first_failed')

    await vi.waitFor(() => expect(order).toEqual(['first:start', 'second:start']))
    releaseSecond()
    await expect(p2).resolves.toEqual({ label: 'second' })
    await expect(p3).resolves.toEqual({ label: 'third' })

    expect(maxActive).toBe(1)
    expect(order).toEqual(['first:start', 'second:start', 'second:end', 'third:start', 'third:end'])
  })

  it('delegates tool risk/policy evaluation to Rust Core on Android native and enforces denials with audit + fallback', async () => {
    brokerRustMocks.isNativePlatform = true
    brokerRustMocks.status.mockResolvedValue({
      loaded: true,
      available: true,
      version: '0.1.0',
      abiVersion: 1,
      initialized: true,
      engines: { storage: true, net: true, agent: true, localIpc: true },
      proxyConfigured: false,
      keystoreHostAttached: true,
      deviceHostAttached: false,
      localInferenceHostAttached: false,
    })
    brokerRustMocks.agentEvaluateToolPolicy.mockResolvedValueOnce({
      allowed: false,
      requiresApproval: true,
      foregroundRequired: false,
      riskTier: 'privilegedDevice',
      reason: 'dangerous_shell_command_blocked',
      approvalKey: 'conv-1:device.shell.exec:abc',
    })

    const execute = vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 })
    await expect(
      executeAgentAction({
        featureId: 'android-device',
        principal: CORE_AGENT_PRINCIPAL,
        toolId: 'device.shell.exec',
        backend: 'root',
        parameters: { command: 'rm -rf /' },
        taskId: 'conv-1',
        stepId: 'step-1',
        callId: 'call-danger',
        useRustCore: true,
        execute,
      })
    ).rejects.toThrow('dangerous_shell_command_blocked')
    expect(execute).not.toHaveBeenCalled()
    expect(readAgentAudit({ limit: 1 })[0]).toMatchObject({
      status: 'denied',
      approvalDecision: 'deny',
      toolId: 'device.shell.exec',
      errorCode: 'dangerous_shell_command_blocked',
    })

    // Bridge error gracefully falls back to local deterministic policy evaluation
    brokerRustMocks.agentEvaluateToolPolicy.mockRejectedValueOnce(new Error('bridge_down'))
    const fallbackEval = await evaluateAgentToolPolicy({
      conversationId: 'conv-1',
      toolId: 'device.screen.observe',
      backend: 'accessibility',
      parameters: { semantic: true },
      sideEffect: false,
      useRustCore: true,
    })
    expect(fallbackEval).toMatchObject({
      allowed: true,
      riskTier: 'readOnly',
      requiresApproval: false,
      source: 'local',
    })
  })
})
