import { Capacitor } from '@capacitor/core'
import { CORE_AGENT_PRINCIPAL } from '@shared/agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const addToastMock = vi.hoisted(() => vi.fn())
vi.mock('@/stores/toastActions', () => ({
  add: addToastMock,
  remove: vi.fn(),
}))

import { yachiyoDeviceAccessNative } from '@/platform/native/yachiyo_device_access'
import {
  type AgentApprovalRequest,
  cancelPendingAgentApprovals,
  cancelPendingPluginApprovals,
  onAgentApprovalLifecycle,
  onAgentApprovalRequest,
  requestAgentApproval,
  requestAgentDecision,
  resolveAgentApproval,
} from './agent-approval'
import { getAgentSessionConfig, saveAgentSessionConfig } from './agent-session-config'

describe('Agent approval queue', () => {
  beforeEach(() => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    })
    vi.stubGlobal('window', { dispatchEvent: vi.fn() })
  })

  afterEach(() => {
    cancelPendingAgentApprovals()
    addToastMock.mockClear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('shows one approval at a time', async () => {
    saveAgentSessionConfig('chat', { approvalMode: 'manual' })
    const requests: AgentApprovalRequest[] = []
    const unsubscribe = onAgentApprovalRequest((request) => requests.push(request))

    const first = requestAgentApproval({
      principal: CORE_AGENT_PRINCIPAL,
      sessionId: 'chat',
      runId: 'run-1',
      title: 'first',
      detail: '',
      risk: 'safe',
    })
    const second = requestAgentApproval({
      principal: CORE_AGENT_PRINCIPAL,
      sessionId: 'chat',
      runId: 'run-2',
      title: 'second',
      detail: '',
      risk: 'safe',
    })

    expect(requests.map((request) => request.title)).toEqual(['first'])
    resolveAgentApproval(requests[0].id, 'once')
    await expect(first).resolves.toBe(true)
    await vi.waitFor(() => expect(requests.map((request) => request.title)).toEqual(['first', 'second']))
    resolveAgentApproval(requests[1].id, 'deny')
    await expect(second).resolves.toBe(false)
    unsubscribe()
  })

  it('denies an active approval when its run is cancelled', async () => {
    saveAgentSessionConfig('chat', { approvalMode: 'manual' })
    const unsubscribe = onAgentApprovalRequest(() => undefined)
    const approval = requestAgentApproval({
      principal: CORE_AGENT_PRINCIPAL,
      sessionId: 'chat',
      runId: 'chat:assistant-message',
      title: 'tap',
      detail: '',
      risk: 'dangerous',
    })

    cancelPendingAgentApprovals('chat:assistant-message')
    await expect(approval).resolves.toBe(false)
    unsubscribe()
  })

  it('cancels approvals owned by an uninstalled plugin without cancelling other principals', async () => {
    saveAgentSessionConfig('chat', { approvalMode: 'manual' })
    const requests: AgentApprovalRequest[] = []
    const unsubscribe = onAgentApprovalRequest((request) => requests.push(request))
    const pluginApproval = requestAgentApproval({
      principal: { kind: 'plugin', pluginId: 'removed-plugin', entrySha256: 'a'.repeat(64) },
      sessionId: 'chat',
      runId: 'plugin-run',
      title: 'plugin action',
      detail: '',
      risk: 'dangerous',
    })
    const coreApproval = requestAgentApproval({
      principal: CORE_AGENT_PRINCIPAL,
      sessionId: 'chat',
      runId: 'core-run',
      title: 'core action',
      detail: '',
      risk: 'dangerous',
    })

    cancelPendingPluginApprovals('removed-plugin')
    await expect(pluginApproval).resolves.toBe(false)
    await vi.waitFor(() => expect(requests.at(-1)?.title).toBe('core action'))
    resolveAgentApproval(requests.at(-1)!.id, 'once')
    await expect(coreApproval).resolves.toBe(true)
    unsubscribe()
  })

  it('defaults to deny when the tool AbortSignal is cancelled', async () => {
    saveAgentSessionConfig('chat', { approvalMode: 'manual' })
    const controller = new AbortController()
    const unsubscribe = onAgentApprovalRequest(() => undefined)
    const approval = requestAgentApproval({
      principal: CORE_AGENT_PRINCIPAL,
      sessionId: 'chat',
      runId: 'run-abort',
      title: 'type',
      detail: '',
      risk: 'dangerous',
      signal: controller.signal,
    })

    controller.abort()
    await expect(approval).resolves.toBe(false)
    unsubscribe()
  })

  it('returns loop decisions without granting dangerous actions for the conversation', async () => {
    saveAgentSessionConfig('chat', { approvalMode: 'full', allowDangerousForConversation: false })
    const requests: AgentApprovalRequest[] = []
    const unsubscribe = onAgentApprovalRequest((request) => requests.push(request))
    const decision = requestAgentDecision({
      principal: CORE_AGENT_PRINCIPAL,
      sessionId: 'chat',
      runId: 'run-loop',
      title: 'loop',
      detail: 'same action repeated',
      risk: 'safe',
      kind: 'loop',
      alwaysAsk: true,
      rememberConversationApproval: false,
    })

    expect(requests[0]?.kind).toBe('loop')
    resolveAgentApproval(requests[0].id, 'conversation')
    await expect(decision).resolves.toBe('conversation')
    expect(getAgentSessionConfig('chat').allowDangerousForConversation).toBe(false)
    unsubscribe()
  })

  it('clears and retries one stale native approval without using the in-app fallback', async () => {
    saveAgentSessionConfig('chat', { approvalMode: 'manual' })
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
    vi.spyOn(yachiyoDeviceAccessNative, 'getPermissionStatus').mockResolvedValue({
      overlay: true,
      batteryOptimizationIgnored: true,
      notificationsGranted: true,
      autoStartSettingsAvailable: false,
      deviceManufacturer: 'generic',
      allFiles: false,
      accessibility: true,
      shizukuInstalled: true,
      shizukuRunning: true,
      shizukuGranted: true,
    })
    const nativeRequest = vi
      .spyOn(yachiyoDeviceAccessNative, 'requestOperationApproval')
      .mockRejectedValueOnce(new Error('approval_already_pending'))
      .mockResolvedValueOnce({ decision: 'once' })
    const cancelNative = vi.spyOn(yachiyoDeviceAccessNative, 'cancelOperationApproval').mockResolvedValue()
    const inAppListener = vi.fn()
    const unsubscribe = onAgentApprovalRequest(inAppListener)

    await expect(
      requestAgentApproval({
        principal: CORE_AGENT_PRINCIPAL,
        sessionId: 'chat',
        runId: 'run-native',
        title: 'tap',
        detail: '',
        risk: 'dangerous',
      })
    ).resolves.toBe(true)
    expect(cancelNative).toHaveBeenCalledOnce()
    expect(nativeRequest).toHaveBeenCalledTimes(2)
    expect(inAppListener).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('does not persist conversation approval when cancelled before native prompt resolves', async () => {
    saveAgentSessionConfig('chat-cancel', { approvalMode: 'manual', allowDangerousForConversation: false })
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
    vi.spyOn(yachiyoDeviceAccessNative, 'getPermissionStatus').mockResolvedValue({
      overlay: true,
      batteryOptimizationIgnored: true,
      notificationsGranted: true,
      autoStartSettingsAvailable: false,
      deviceManufacturer: 'generic',
      allFiles: false,
      accessibility: true,
      shizukuInstalled: true,
      shizukuRunning: true,
      shizukuGranted: true,
    })
    let resolveNative!: (value: { decision: 'conversation' }) => void
    vi.spyOn(yachiyoDeviceAccessNative, 'requestOperationApproval').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveNative = resolve
        })
    )
    vi.spyOn(yachiyoDeviceAccessNative, 'cancelOperationApproval').mockResolvedValue()

    const approval = requestAgentApproval({
      principal: CORE_AGENT_PRINCIPAL,
      sessionId: 'chat-cancel',
      runId: 'run-cancel-native',
      title: 'shell',
      detail: 'rm -rf /tmp/x',
      risk: 'dangerous',
    })

    await vi.waitFor(() => expect(resolveNative).toBeDefined())
    cancelPendingAgentApprovals('run-cancel-native')
    resolveNative({ decision: 'conversation' })

    await expect(approval).resolves.toBe(false)
    await Promise.resolve()
    expect(getAgentSessionConfig('chat-cancel').allowDangerousForConversation).toBe(false)
  })

  it('emits resolved lifecycle event even if native approval throws', async () => {
    saveAgentSessionConfig('chat-err', { approvalMode: 'manual' })
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
    vi.spyOn(yachiyoDeviceAccessNative, 'getPermissionStatus').mockRejectedValue(new Error('bridge_failed'))

    const events: Array<{ state: string; decision?: string }> = []
    const unsubscribe = onAgentApprovalLifecycle((event) => events.push(event))

    await expect(
      requestAgentApproval({
        principal: CORE_AGENT_PRINCIPAL,
        sessionId: 'chat-err',
        runId: 'run-err',
        title: 'tap',
        detail: '',
        risk: 'dangerous',
      })
    ).resolves.toBe(false)

    expect(events.map((event) => event.state)).toEqual(['requested', 'resolved'])
    expect(events[1]?.decision).toBe('deny')
    unsubscribe()
  })

  it('prefers the in-app dialog over native overlay for foreground non-device sessions and exposes runId/rememberConversationApproval', async () => {
    saveAgentSessionConfig('chat-fg', { approvalMode: 'manual', deviceControlEnabled: false })
    vi.stubGlobal('document', { visibilityState: 'visible' })
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
    const nativePerm = vi.spyOn(yachiyoDeviceAccessNative, 'getPermissionStatus')

    const requests: AgentApprovalRequest[] = []
    const unsubscribe = onAgentApprovalRequest((request) => requests.push(request))

    const approval = requestAgentApproval({
      principal: { kind: 'plugin', pluginId: 'demo-plugin', entrySha256: 'b'.repeat(64) },
      sessionId: 'chat-fg',
      runId: 'run-fg-1',
      title: 'Run plugin command',
      detail: 'echo hi',
      risk: 'dangerous',
    })

    await vi.waitFor(() => expect(requests).toHaveLength(1))
    expect(nativePerm).not.toHaveBeenCalled()
    expect(requests[0].runId).toBe('run-fg-1')
    expect(requests[0].rememberConversationApproval).toBe(false)
    resolveAgentApproval(requests[0].id, 'once')
    await expect(approval).resolves.toBe(true)
    unsubscribe()
  })

  it('notifies user with overlay permission guidance when bindingDigest lacks native overlay permission', async () => {
    saveAgentSessionConfig('chat-bind', { approvalMode: 'manual' })
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
    vi.spyOn(yachiyoDeviceAccessNative, 'getPermissionStatus').mockResolvedValue({
      overlay: false,
      batteryOptimizationIgnored: true,
      notificationsGranted: true,
      autoStartSettingsAvailable: false,
      deviceManufacturer: 'generic',
      allFiles: false,
      accessibility: true,
      shizukuInstalled: true,
      shizukuRunning: true,
      shizukuGranted: true,
    })

    await expect(
      requestAgentApproval({
        principal: CORE_AGENT_PRINCIPAL,
        sessionId: 'chat-bind',
        runId: 'run-bind-1',
        title: 'Privileged operation',
        detail: 'shell',
        risk: 'dangerous',
        bindingDigest: 'sha256-test-digest',
      })
    ).resolves.toBe(false)

    await vi.waitFor(() => expect(addToastMock).toHaveBeenCalledWith(expect.stringContaining('悬浮窗')))
  })
})
