/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Message, TaskSession } from '@shared/types'
import { forwardRef, type CSSProperties, type ReactNode, useImperativeHandle } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Route } from '@/routes/task/$taskId'

const mocks = vi.hoisted(() => ({
  session: undefined as TaskSession | undefined,
  inAndroidAppShell: true,
  messageProps: vi.fn(),
  inputProps: vi.fn(),
  landingProps: vi.fn(),
  useTaskContextTokens: vi.fn((..._args: unknown[]) => ({ totalTokens: 0 })),
  attachAppleRubberBand: vi.fn((_scroller: HTMLElement, _target?: HTMLElement | null, _options?: unknown) => vi.fn()),
  setInput: vi.fn(),
  navigate: vi.fn(),
  updateTask: vi.fn(),
  submitTask: vi.fn(),
  cancelTask: vi.fn(),
  isTaskGenerating: vi.fn(() => false),
  isTaskIdGenerating: vi.fn((_id: string) => false),
  activeAgentSession: null as string | null,
  setQueryData: vi.fn(),
  setCurrentTaskId: vi.fn(),
}))

vi.mock('@mantine/core', () => {
  const Container = ({
    children,
    className,
    style,
  }: {
    children?: ReactNode
    className?: string
    style?: CSSProperties
  }) => (
    <div className={className} style={style}>
      {children}
    </div>
  )
  const ForwardedContainer = forwardRef<
    HTMLDivElement,
    { children?: ReactNode; className?: string; style?: CSSProperties }
  >(({ children, className, style }, ref) => (
    <div ref={ref} className={className} style={style}>
      {children}
    </div>
  ))
  return {
    Box: ForwardedContainer,
    Center: Container,
    Code: Container,
    Collapse: Container,
    Divider: () => null,
    Flex: Container,
    Stack: ForwardedContainer,
    Text: Container,
    Loader: () => null,
    ActionIcon: Container,
    Transition: ({
      mounted,
      children,
    }: {
      mounted: boolean
      transition?: string
      children: (styles: CSSProperties) => ReactNode
    }) => (mounted ? children({}) : null),
    Button: ({
      children,
      className,
      onClick,
      mih,
    }: {
      children?: ReactNode
      className?: string
      onClick?: () => void
      mih?: number
    }) => (
      <button type="button" className={className} data-mih={mih ? String(mih) : undefined} onClick={onClick}>
        {children}
      </button>
    ),
    ScrollArea: forwardRef<HTMLDivElement, { children: ReactNode }>(({ children }, ref) => (
      <div ref={ref}>
        <div className="mantine-ScrollArea-viewport">{children}</div>
      </div>
    )),
  }
})
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: object) => ({ ...options, useParams: () => ({ taskId: 'task-1' }) }),
  useNavigate: () => mocks.navigate,
}))
const stableQueryClient = { setQueryData: mocks.setQueryData }
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => stableQueryClient,
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/analytics/jk', () => ({ trackJkClickEvent: vi.fn() }))
vi.mock('@/components/common/AdaptiveModal', () => ({
  AdaptiveModal: Object.assign(
    ({ opened, children }: { opened: boolean; children: ReactNode }) => (opened ? <div>{children}</div> : null),
    { Actions: ({ children }: { children: ReactNode }) => <div>{children}</div> }
  ),
}))
vi.mock('@/components/common/Divider', () => ({ default: () => null }))
vi.mock('@/components/common/ScalableIcon', () => ({ ScalableIcon: () => null }))
vi.mock('@/components/chat/Message', () => ({
  default: (props: { msg: Message; readOnly?: boolean; sessionId: string }) => {
    mocks.messageProps(props)
    return <div data-testid={`message-${props.msg.id}`}>{props.msg.contentParts.length}</div>
  },
}))
vi.mock('@/components/chat/MessageAttachmentGrid', () => ({ MessageAttachmentGrid: () => null }))
vi.mock('@/components/Image', () => ({ ImageInStorage: () => null }))
vi.mock('@/components/InputBox', () => ({
  default: forwardRef<
    { setInput: (val: string) => void },
    {
      taskId?: string
      reasoningSettings?: Record<string, unknown>
      onSubmit: (payload: { constructedMessage: Message; needGenerating: boolean }) => Promise<void>
      onStopGenerating: () => void
      onReasoningStrengthChange: (strength: 'high') => Promise<void>
    }
  >((props, ref) => {
    useImperativeHandle(ref, () => ({ setInput: mocks.setInput }), [])
    mocks.inputProps(props)
    return (
      <>
        <button
          type="button"
          onClick={() =>
            void props.onSubmit({ constructedMessage: { id: 'new-user' } as Message, needGenerating: true })
          }
        >
          Send task
        </button>
        <button type="button" onClick={props.onStopGenerating}>
          Stop task
        </button>
        <button type="button" onClick={() => void props.onReasoningStrengthChange('high')}>
          Change reasoning
        </button>
      </>
    )
  }),
}))
vi.mock('@/components/InputBox/TokenCountMenu', () => ({ default: () => null }))
vi.mock('@/components/ReasoningStrengthControl', () => ({ ReasoningStrengthControl: () => null }))
vi.mock('@/components/layout/WindowControls', () => ({ default: () => null }))
vi.mock('@/components/Markdown', () => ({
  default: ({ children }: { children?: ReactNode }) => <div data-testid="task-markdown">{children}</div>,
  BlockCodeCollapsedStateProvider: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('@/components/task/DirectoryMenu', () => ({ default: () => null }))
vi.mock('@/components/yachiyo/AndroidAppShellContext', () => ({
  useInAndroidAppShell: () => mocks.inAndroidAppShell,
}))
vi.mock('@/components/yachiyo/useAppleRubberBand', () => ({
  attachAppleRubberBand: (scroller: HTMLElement, target?: HTMLElement | null, options?: unknown) =>
    mocks.attachAppleRubberBand(scroller, target, options),
}))
vi.mock('@/mobile/haptics', () => ({ triggerHaptic: vi.fn() }))
vi.mock('@/components/yachiyo/YachiyoChatLanding', () => ({
  YachiyoChatLanding: (props: {
    selectedModel?: { provider: string; modelId: string }
    isSmallScreen?: boolean
    onPickPrompt?: (prompt: string) => void
  }) => {
    mocks.landingProps(props)
    return (
      <div>
        <span>Shared chat landing</span>
        {props.onPickPrompt && (
          <button type="button" onClick={() => props.onPickPrompt?.('Starter prompt text')}>
            Pick starter
          </button>
        )}
      </div>
    )
  },
}))
vi.mock('@/mobile/agent-approval', () => ({
  getActiveAgentSession: () => mocks.activeAgentSession,
}))
vi.mock('@/mobile/agent-session-config', () => ({ getAgentSessionConfig: () => ({}) }))
vi.mock('@/hooks/useNeedRoomForWinControls', () => ({ default: () => ({ needRoomForMacWindowControls: false }) }))
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [] }) }))
vi.mock('@/hooks/useScreenChange', () => ({ useIsSmallScreen: () => true }))
vi.mock('@/hooks/useTaskContextTokens', () => ({
  useTaskContextTokens: (...args: unknown[]) => mocks.useTaskContextTokens(...args),
}))
vi.mock('@/packages/model-registry', () => ({
  useModelRegistryVersion: () => 0,
  getProviderModelContextWindowSync: () => 8192,
  getModelContextWindowSync: () => 8192,
}))
vi.mock('@/platform', () => ({ default: {} }))
vi.mock('@/stores/chatStore', () => ({
  useSession: () => ({ session: { assistantAvatarKey: 'character-avatar', picUrl: 'character.png' } }),
}))
vi.mock('@/stores/lastUsedModelStore', () => ({ lastUsedModelStore: { getState: () => ({}) } }))
vi.mock('@/stores/settingActions', () => ({ getAutoGenerateTitle: () => false }))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: (selector: (state: object) => unknown) => selector({}) }))
vi.mock('@/stores/taskSessionActions', () => ({
  submitTaskMessage: mocks.submitTask,
  cancelTaskGeneration: mocks.cancelTask,
  isTaskGenerating: () => mocks.isTaskGenerating(),
  isTaskIdGenerating: (id: string) => mocks.isTaskIdGenerating(id),
}))
vi.mock('@/stores/taskSessionNaming', () => ({ scheduleGenerateTaskName: vi.fn() }))
vi.mock('@/stores/taskSessionStore', () => ({
  TASK_SESSION_QUERY_KEY: 'tasks',
  taskSessionStore: { getState: () => ({ setCurrentTaskId: mocks.setCurrentTaskId }) },
  updateTaskSession: mocks.updateTask,
  useTaskSessionRecord: () => ({ data: mocks.session, isFetching: false }),
}))
vi.mock('@/stores/uiStore', () => ({ useUIStore: (selector: (state: object) => unknown) => selector({}) }))

const TaskRoute = (Route as unknown as { component: () => ReactNode }).component

describe('Android task conversation presentation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.inAndroidAppShell = true
    mocks.isTaskGenerating.mockReturnValue(false)
    mocks.isTaskIdGenerating.mockReturnValue(false)
    mocks.activeAgentSession = null
    mocks.session = {
      id: 'task-1',
      name: 'Test task',
      workingDirectory: '/workspace',
      linkedSessionId: 'chat-1',
      settings: { provider: 'yachiyo', modelId: 'gpt-5.6-terra', reasoningStrength: 'low' },
      messages: [
        { id: 'system', role: 'system', contentParts: [{ type: 'text', text: 'Private instructions' }] },
        { id: 'user', role: 'user', contentParts: [{ type: 'text', text: 'Create a site' }] },
        {
          id: 'assistant',
          role: 'assistant',
          contentParts: [
            { type: 'text', text: 'Working on it' },
            {
              type: 'tool-call',
              toolCallId: 'call-1',
              toolName: 'sandbox_bash',
              state: 'result',
              args: {},
              result: { exitCode: 0, stdout: 'done' },
            },
          ],
        },
      ],
    } as TaskSession
    mocks.updateTask.mockImplementation(async (_id, updates) => ({ ...mocks.session, ...updates }))
    mocks.submitTask.mockResolvedValue(undefined)
  })

  it('uses shared message rendering without leaking system instructions or chat-store actions', () => {
    const { container } = render(<TaskRoute />)
    expect(screen.queryByTestId('message-system')).toBeNull()
    expect(screen.getByTestId('message-user')).toBeTruthy()
    expect(screen.getByTestId('message-assistant')).toBeTruthy()
    const assistant = mocks.messageProps.mock.calls
      .map(([props]) => props)
      .find((props) => props.msg.id === 'assistant')
    expect(assistant.readOnly).toBe(true)
    expect(assistant.buttonGroup).toBe('copy-only')
    expect(assistant.assistantAvatarKey).toBe('character-avatar')
    expect(assistant.msg.contentParts[1].result.stdout).toBe('done')
    expect(container.querySelector('.yachiyo-task-composer-panel')).toBeNull()
    expect(container.querySelector('.yachiyo-message-list-header-clearance')).toBeTruthy()
    expect(container.querySelector('.yachiyo-task-composer')).toBeNull()
  })

  it('keeps the ordinary chat landing visible when Agent is enabled on an empty conversation without double top blank', () => {
    if (mocks.session) mocks.session.messages = []
    const { container } = render(<TaskRoute />)
    expect(screen.getByText('Shared chat landing')).toBeTruthy()
    expect(screen.queryByText('Send a message to start. Choose a working directory for file access.')).toBeNull()
    expect(container.querySelector('.yachiyo-message-list-header-clearance')).toBeNull()
    expect(container.querySelector('.yachiyo-message-list-footer-clearance')).toBeTruthy()
    expect(container.querySelector('.yachiyo-chat-session-shell')).toBeTruthy()
    expect(container.querySelector('.yachiyo-chat-composer-wrapper')).toBeTruthy()
    expect(mocks.landingProps).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedModel: { provider: 'yachiyo', modelId: 'gpt-5.6-terra' },
        isSmallScreen: true,
        onPickPrompt: expect.any(Function),
      })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Pick starter' }))
    expect(mocks.setInput).toHaveBeenCalledWith('Starter prompt text')
  })

  it('keeps InputBox props referentially stable across streaming message ticks and forwards taskId', () => {
    const { rerender } = render(<TaskRoute />)
    const firstCall = mocks.inputProps.mock.calls[0][0]
    expect(firstCall.taskId).toBe('task-1')

    if (mocks.session) {
      mocks.session = {
        ...mocks.session,
        messages: [
          ...mocks.session.messages.slice(0, 2),
          {
            ...mocks.session.messages[2],
            generating: true,
            contentParts: [{ type: 'text', text: 'Working on it... more tokens' }],
          },
        ],
      }
    }
    rerender(<TaskRoute />)
    const secondCall = mocks.inputProps.mock.calls[mocks.inputProps.mock.calls.length - 1][0]
    expect(secondCall.reasoningSettings).toBe(firstCall.reasoningSettings)
    expect(secondCall.onSubmit).toBe(firstCall.onSubmit)
    expect(secondCall.onSelectModel).toBe(firstCall.onSelectModel)
    expect(secondCall.onReasoningStrengthChange).toBe(firstCall.onReasoningStrengthChange)
    expect(secondCall.onStopGenerating).toBe(firstCall.onStopGenerating)
  })

  it('provides a 44px Retry action on failed Agent assistant messages while preserving readOnly MessageRenderer', async () => {
    if (mocks.session) {
      mocks.session.messages = [
        { id: 'system', role: 'system', contentParts: [{ type: 'text', text: 'Private' }] },
        { id: 'user-1', role: 'user', contentParts: [{ type: 'text', text: 'Build app' }] },
        { id: 'assistant-err', role: 'assistant', error: 'API Error: 500', contentParts: [] },
      ]
    }
    render(<TaskRoute />)
    const retryBtn = screen.getByRole('button', { name: 'Retry' })
    expect(retryBtn.getAttribute('data-mih')).toBe('44')
    const assistantCall = mocks.messageProps.mock.calls
      .map(([props]) => props)
      .find((props) => props.msg.id === 'assistant-err')
    expect(assistantCall.readOnly).toBe(true)
    expect(assistantCall.buttonGroup).toBe('copy-only')

    fireEvent.click(retryBtn)
    await waitFor(() =>
      expect(mocks.updateTask).toHaveBeenCalledWith('task-1', {
        messages: [expect.objectContaining({ id: 'system' })],
      })
    )
    await waitFor(() =>
      expect(mocks.submitTask).toHaveBeenCalledWith(
        'task-1',
        expect.objectContaining({
          role: 'user',
          contentParts: [{ type: 'text', text: 'Build app' }],
        }),
        expect.objectContaining({ needGenerating: true })
      )
    )
  })

  it('renders Task not found with safe-area clearance, 44px button, and home route on mobile', () => {
    mocks.session = undefined
    render(<TaskRoute />)
    expect(screen.getByText('Task not found')).toBeTruthy()
    const backBtn = screen.getByRole('button', { name: 'Back to HomePage' })
    expect(backBtn.getAttribute('data-mih')).toBe('44')
    fireEvent.click(backBtn)
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/', replace: true })
  })

  it('Round-6: skips duplicate desktop useTaskContextTokens on Android and attaches rubber-band to ScrollArea inner Stack', () => {
    render(<TaskRoute />)
    expect(mocks.useTaskContextTokens).not.toHaveBeenCalled()
    expect(mocks.attachAppleRubberBand).toHaveBeenCalledTimes(1)
    const [viewport, target] = mocks.attachAppleRubberBand.mock.calls[0]
    expect(viewport.className).toContain('mantine-ScrollArea-viewport')
    expect(target).toBeTruthy()
    expect(target).not.toBe(viewport)
    expect(target ? viewport.contains(target) : false).toBe(true)
  })

  it('Round-6: confirms before retrying a historical middle failure that would truncate subsequent turns', async () => {
    if (mocks.session) {
      mocks.session.messages = [
        { id: 'u-1', role: 'user', contentParts: [{ type: 'text', text: 'First prompt' }] },
        { id: 'a-1', role: 'assistant', error: 'API Error: 502', contentParts: [] },
        { id: 'u-2', role: 'user', contentParts: [{ type: 'text', text: 'Follow up' }] },
        { id: 'a-2', role: 'assistant', contentParts: [{ type: 'text', text: 'Later reply' }] },
      ]
    }
    render(<TaskRoute />)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    // Must open confirmation modal instead of immediately truncating subsequent messages
    expect(mocks.updateTask).not.toHaveBeenCalled()
    expect(screen.getByText('Retrying this message will remove {{count}} subsequent message(s). Continue?')).toBeTruthy()

    const retryButtons = screen.getAllByRole('button', { name: 'Retry' })
    fireEvent.click(retryButtons[retryButtons.length - 1])
    await waitFor(() => expect(mocks.updateTask).toHaveBeenCalledWith('task-1', { messages: [] }))
    await waitFor(() =>
      expect(mocks.submitTask).toHaveBeenCalledWith(
        'task-1',
        expect.objectContaining({ contentParts: [{ type: 'text', text: 'First prompt' }] }),
        expect.objectContaining({ needGenerating: true })
      )
    )
  })

  it('Round-6: desktop TaskMessageBubble hides agent_complete JSON cards and renders fallback via Markdown', () => {
    mocks.inAndroidAppShell = false
    if (mocks.session) {
      mocks.session.messages = [
        { id: 'u-1', role: 'user', contentParts: [{ type: 'text', text: 'Check files' }] },
        {
          id: 'a-visible',
          role: 'assistant',
          contentParts: [
            { type: 'text', text: 'Final prose answer' },
            {
              type: 'tool-call',
              toolCallId: 'tc-hidden',
              toolName: 'agent_complete',
              state: 'result',
              args: { summary: 'Duplicate hidden summary' },
              result: { summary: 'Duplicate hidden summary' },
            },
          ],
        },
        {
          id: 'a-fallback',
          role: 'assistant',
          contentParts: [
            {
              type: 'tool-call',
              toolCallId: 'tc-fallback',
              toolName: 'agent_blocked',
              state: 'result',
              args: { summary: 'Blocked on auth', user_action: 'Sign in first' },
              result: { summary: 'Blocked on auth' },
            },
          ],
        },
        {
          id: 'a-streaming',
          role: 'assistant',
          generating: true,
          contentParts: [
            {
              type: 'tool-call',
              toolCallId: 'tc-streaming',
              toolName: 'agent_complete',
              state: 'call',
              args: {},
            },
          ],
        },
      ]
    }
    render(<TaskRoute />)
    expect(mocks.useTaskContextTokens).toHaveBeenCalled()
    // Raw terminal tool names must never leak as visible tool cards on desktop
    expect(screen.queryByText('agent_complete')).toBeNull()
    expect(screen.queryByText('agent_blocked')).toBeNull()
    const markdownBlocks = screen.getAllByTestId('task-markdown').map((el) => el.textContent)
    expect(markdownBlocks).toContain('Final prose answer')
    expect(markdownBlocks.some((text) => text?.includes('Blocked on auth') && text?.includes('Sign in first'))).toBe(true)
    expect(markdownBlocks.some((text) => text?.includes('Duplicate hidden summary'))).toBe(false)
    expect(screen.getByText('Organizing reply...')).toBeTruthy()
  })

  it('keeps submit, cancel and reasoning changes owned by the task', async () => {
    render(<TaskRoute />)
    fireEvent.click(screen.getByRole('button', { name: 'Send task' }))
    await waitFor(() =>
      expect(mocks.submitTask).toHaveBeenCalledWith(
        'task-1',
        { id: 'new-user' },
        expect.objectContaining({ needGenerating: true })
      )
    )
    fireEvent.click(screen.getByRole('button', { name: 'Stop task' }))
    expect(mocks.cancelTask).toHaveBeenCalledWith('task-1')
    fireEvent.click(screen.getByRole('button', { name: 'Change reasoning' }))
    await waitFor(() =>
      expect(mocks.updateTask).toHaveBeenCalledWith('task-1', {
        settings: { provider: 'yachiyo', modelId: 'gpt-5.6-terra', reasoningStrength: 'high' },
      })
    )
    expect(mocks.inputProps.mock.calls[0][0].reasoningSettings.reasoningStrength).toBe('low')
  })

  it('Round-7: isolates TaskChat state across task switches and cleans stale generating state per taskId', async () => {
    // Open a middle-retry confirmation modal on task-1
    if (mocks.session) {
      mocks.session.messages = [
        { id: 'u-1', role: 'user', contentParts: [{ type: 'text', text: 'First prompt' }] },
        { id: 'a-1', role: 'assistant', error: 'API Error: 502', contentParts: [] },
        { id: 'u-2', role: 'user', contentParts: [{ type: 'text', text: 'Follow up' }] },
      ]
    }
    const { rerender } = render(<TaskRoute />)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(screen.getByText('Retrying this message will remove {{count}} subsequent message(s). Continue?')).toBeTruthy()

    // Switch to task-2 while task-1 is actively generating globally; task-2 has stale generating: true
    mocks.isTaskGenerating.mockReturnValue(true)
    mocks.isTaskIdGenerating.mockImplementation((id: string) => id === 'task-1')
    mocks.activeAgentSession = 'task-1'
    mocks.session = {
      id: 'task-2',
      name: 'Second task',
      workingDirectory: '/workspace-2',
      settings: { provider: 'yachiyo', modelId: 'gpt-5.6-terra' },
      messages: [
        { id: 'u-other', role: 'user', contentParts: [{ type: 'text', text: 'Hello task 2' }] },
        { id: 'a-stale', role: 'assistant', generating: true, contentParts: [{ type: 'text', text: 'Interrupted' }] },
      ],
    } as TaskSession

    rerender(<TaskRoute />)

    // pendingRetry modal from task-1 must NOT leak into task-2
    expect(screen.queryByText('Retrying this message will remove {{count}} subsequent message(s). Continue?')).toBeNull()
    // task-2's stale generating state must be cleaned without requiring global isTaskGenerating() to be false
    await waitFor(() => expect(mocks.cancelTask).toHaveBeenCalledWith('task-2'))
  })
})
