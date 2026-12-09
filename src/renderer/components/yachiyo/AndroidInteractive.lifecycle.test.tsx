/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  type ButtonHTMLAttributes,
  forwardRef,
  type ReactNode,
  type TextareaHTMLAttributes,
  useImperativeHandle,
} from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AndroidInteractive } from './AndroidInteractive'
import { extractCompleteSpeechSentences } from './interactive/useInteractiveSpeech'

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))

const mocks = vi.hoisted(() => ({
  getUserMedia: vi.fn(),
  recognizeAndroidSpeech: vi.fn(),
  stopAndroidSpeechRecognition: vi.fn(),
  speakText: vi.fn(),
  stopSpeaking: vi.fn(),
  createEmpty: vi.fn(),
  listLive2DModels: vi.fn(),
  deleteLive2DModel: vi.fn(),
  setSelectedLive2DModelId: vi.fn(),
  loadInteractiveBackground: vi.fn(),
  acquireInteractiveBackground: vi.fn(),
  retainInteractiveBackground: vi.fn(),
  subscribeInteractiveBackgroundChanges: vi.fn(),
  saveInteractiveBackground: vi.fn(),
  clearInteractiveBackground: vi.fn(),
  parseLive2DActionMarkers: vi.fn(),
  perform: vi.fn(),
  resetExpression: vi.fn(),
  setAudioLevel: vi.fn(),
  setTransform: vi.fn(),
  registerCameraCaptureProvider: vi.fn(),
  unregisterCameraCaptureProvider: vi.fn(),
  submitNewUserMessage: vi.fn(),
  realtimeState: {
    state: 'disconnected' as 'disconnected' | 'connecting' | 'connected',
    text: '',
    turnId: '',
    speaking: false,
    inputLevel: 0,
    outputLevel: 0,
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    sendText: vi.fn(async () => undefined),
  },
  stageOnExpressionReset: undefined as (() => void) | undefined,
  stageThrow: false,
  sessionMessages: [] as Array<{ id: string; role: string; text?: string; generating?: boolean }>,
  translate: (key: string) => key,
}))

vi.mock('@mantine/core', () => ({
  ActionIcon: ({
    children,
    color: _color,
    variant: _variant,
    ...props
  }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'color'> & { color?: string; variant?: string }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  Button: ({
    children,
    leftSection,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { leftSection?: ReactNode }) => (
    <button type="button" {...props}>
      {leftSection}
      {children}
    </button>
  ),
  FileButton: ({
    children,
    accept,
    onChange,
  }: {
    children: (props: object) => ReactNode
    accept?: string
    onChange?: (file: File | null) => void
  }) =>
    children(
      accept?.includes('image/') && onChange
        ? { onClick: () => onChange(new File(['img'], 'bg.png', { type: 'image/png' })) }
        : {}
    ),
  Loader: () => <span>loading</span>,
  SegmentedControl: ({
    data,
    onChange,
  }: {
    data: { label: string; value: string }[]
    onChange(value: string): void
  }) => (
    <div role="group" aria-label="对话模式">
      {data.map((item) => (
        <button type="button" key={item.value} onClick={() => onChange(item.value)}>
          {item.label}
        </button>
      ))}
    </div>
  ),
  Select: () => <select />,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Textarea: forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function MockTextarea(
    { autosize: _autosize, minRows: _minRows, maxRows: _maxRows, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & {
      autosize?: boolean
      minRows?: number
      maxRows?: number
    },
    ref
  ) {
    return <textarea ref={ref} {...props} />
  }),
  UnstyledButton: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}))
vi.mock('@shared/types', () => ({
  createMessage: (_role: string, text: string) => ({ text }),
  ModelProviderEnum: { Yachiyo: 'yachiyo', Local: 'local' },
}))
vi.mock('@shared/utils/message', () => ({
  getMessageText: (msg?: { text?: string }) => msg?.text || '',
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.translate }) }))
vi.mock('@/components/AdaptiveSelect', () => ({
  AdaptiveSelect: ({
    label,
    value,
    onChange,
    data,
  }: {
    label?: string
    value?: string
    onChange?: (value: string | null) => void
    data?: Array<{ value: string; label: string }>
  }) => (
    <select aria-label={label} value={value} onChange={(event) => onChange?.(event.currentTarget.value)}>
      {data?.map((item) => (
        <option key={item.value} value={item.value}>
          {item.label}
        </option>
      ))}
    </select>
  ),
}))
vi.mock('@/components/common/AdaptiveModal', () => ({
  AdaptiveModal: ({ opened, children, title }: { opened: boolean; children: ReactNode; title: ReactNode }) =>
    opened ? (
      <section role="dialog" aria-label={typeof title === 'string' ? title : '交互设置'}>
        {title}
        {children}
      </section>
    ) : null,
}))
vi.mock('@/components/ReasoningStrengthControl', () => ({ ReasoningStrengthControl: () => null }))
vi.mock('@/components/icons/ProviderImageIcon', () => ({ default: () => null }))
vi.mock('@/components/ModelSelector', () => ({ default: ({ children }: { children: ReactNode }) => children }))
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [] }) }))
vi.mock('@/mobile/agent-session-config', () => ({ saveAgentSessionConfig: vi.fn() }))
vi.mock('@/mobile/camera-tool', () => ({
  registerCameraCaptureProvider: mocks.registerCameraCaptureProvider,
  unregisterCameraCaptureProvider: mocks.unregisterCameraCaptureProvider,
}))
vi.mock('@/mobile/character-profiles', () => ({
  listCharacterProfiles: () => [],
  selectSessionCharacter: vi.fn(),
}))
vi.mock('@/mobile/conversation-bridge', () => ({
  ensureAgentTaskForChat: vi.fn(),
  ensureChatSessionForTask: vi.fn(),
}))
vi.mock('@/mobile/interactive-conversation', () => ({ applyLive2DPromptToSession: vi.fn() }))
vi.mock('@/mobile/interactive-model-selection', () => ({
  resolveInteractiveModelSelection: () => undefined,
  updateInteractiveModelSelection: vi.fn(),
}))
vi.mock('@/mobile/live2d-models', () => ({
  BUILT_IN_YACHIYO_MODEL: { id: 'built-in', name: 'Built in', source: 'model.json', actions: [], builtIn: true },
  acquireInteractiveBackground: mocks.acquireInteractiveBackground,
  clearInteractiveBackground: mocks.clearInteractiveBackground,
  completeLive2DOnboarding: vi.fn(),
  deleteLive2DModel: mocks.deleteLive2DModel,
  getInitialLive2DModelsSync: () => [
    { id: 'built-in', name: 'Built in', source: 'model.json', actions: [], builtIn: true },
  ],
  getLive2DActionLabelKey: (action: { token: string }) => action.token,
  getSelectedLive2DModelId: () => 'model-1',
  hasCompletedLive2DOnboarding: () => true,
  hideValidLive2DMarkers: (text: string) => text,
  importLive2DModel: vi.fn(),
  listLive2DModels: mocks.listLive2DModels,
  loadInteractiveBackground: mocks.loadInteractiveBackground,
  parseLive2DActionMarkers: mocks.parseLive2DActionMarkers,
  retainInteractiveBackground: mocks.retainInteractiveBackground,
  saveInteractiveBackground: mocks.saveInteractiveBackground,
  setSelectedLive2DModelId: mocks.setSelectedLive2DModelId,
  subscribeInteractiveBackgroundChanges: mocks.subscribeInteractiveBackgroundChanges,
}))
vi.mock('@/mobile/live2d-performance', () => ({
  getLive2DRenderQuality: () => 'balanced',
  setLive2DRenderQuality: vi.fn(),
}))
vi.mock('@/mobile/speech-runtime', () => ({
  getSpeechRecognitionErrorMessage: () => 'speech_error',
  recognizeAndroidSpeech: mocks.recognizeAndroidSpeech,
  speakText: mocks.speakText,
  stopAndroidSpeechRecognition: mocks.stopAndroidSpeechRecognition,
  stopSpeaking: mocks.stopSpeaking,
}))
vi.mock('@/stores/chatStore', () => ({
  useSession: () => ({ session: { id: 'session-1', name: 'Session', messages: mocks.sessionMessages, settings: {} } }),
  updateSession: vi.fn(),
}))
vi.mock('@/stores/lastUsedModelStore', () => ({ lastUsedModelStore: { getState: () => ({}) } }))
vi.mock('@/stores/session/messages', () => ({ submitNewUserMessage: mocks.submitNewUserMessage }))
vi.mock('@/stores/sessionActions', () => ({ createEmpty: mocks.createEmpty }))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: (selector: (state: object) => unknown) => selector({}) }))
vi.mock('@/stores/taskSessionActions', () => ({ submitTaskMessage: vi.fn(), cancelTaskGeneration: vi.fn() }))
vi.mock('@/stores/taskSessionStore', () => ({
  updateTaskSession: vi.fn(),
  useTaskSessionRecord: () => ({ data: undefined }),
}))
vi.mock('./AndroidConversationHistory', () => ({ AndroidConversationHistory: () => null }))
vi.mock('./AgentConfigurationPanel', () => ({
  AgentWorkspaceSelector: () => <section data-testid="agent-workspace-selector">Workspace</section>,
}))
vi.mock('./CharacterSelector', () => ({ CharacterSelector: () => null }))
vi.mock('./useInteractiveRealtime', () => ({
  useInteractiveRealtime: () => mocks.realtimeState,
}))
vi.mock('./Live2DStage', () => ({
  Live2DStage: forwardRef<
    {
      perform: (action: unknown) => Promise<void>
      resetExpression: () => Promise<void>
      setAudioLevel: (level: number | undefined) => void
      getTransform: () => { offsetX: number; offsetY: number; scale: number }
      setTransform: (next: { offsetX: number; offsetY: number; scale: number }, options?: { animate?: boolean }) => void
      resetTransform: () => void
    },
    {
      activity?: string
      mood?: string
      lowPower?: boolean
      audioLevel?: number
      activeExpressionToken?: string
      onExpressionReset?: () => void
    }
  >(({ activity = 'active', mood = 'idle', lowPower = false, audioLevel = 0, activeExpressionToken, onExpressionReset }, ref) => {
    if (mocks.stageThrow) {
      throw new Error('simulated_live2d_crash')
    }
    mocks.stageOnExpressionReset = onExpressionReset
    useImperativeHandle(ref, () => ({
      perform: (action) => {
        mocks.perform(action)
        return Promise.resolve()
      },
      resetExpression: () => {
        mocks.resetExpression()
        return Promise.resolve()
      },
      setAudioLevel: (level) => {
        mocks.setAudioLevel(level)
      },
      getTransform: () => ({ offsetX: 0, offsetY: 0, scale: 1 }),
      setTransform: mocks.setTransform,
      resetTransform: () => undefined,
    }))
    return (
      <div
        data-testid="live2d-stage"
        data-activity={activity}
        data-mood={mood}
        data-low-power={lowPower ? 'true' : 'false'}
        data-audio-level={String(audioLevel)}
        data-expression={activeExpressionToken || ''}
      />
    )
  }),
}))

function dispatchPointerEvent(
  element: Element,
  type: string,
  values: { pointerId: number; button?: number; isPrimary?: boolean; clientX?: number; clientY?: number }
) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.entries(values).forEach(([key, value]) => Object.defineProperty(event, key, { value }))
  fireEvent(element, event)
}

describe('AndroidInteractive transient resources', () => {
  it('retains the mode switch in realtime, hides typing, and offers configuration without trapping the user', async () => {
    render(<AndroidInteractive sessionId="realtime-ui" onSessionChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '实时' }))
    await screen.findByText('请先配置 Realtime API 地址、模型和密钥，才能开始实时通话。')
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByRole('button', { name: '开始通话' })).toBeTruthy()
    expect(screen.getByRole('group', { name: '对话模式' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '稍后设置' }))
    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    expect(screen.queryByText('AI 模型')).toBeNull()
    expect(screen.queryByText('推理强度')).toBeNull()
    expect(screen.getByText('配置实时通话 API')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭交互设置' }))
    fireEvent.click(screen.getByRole('button', { name: '聊天' }))
    await waitFor(() => expect(screen.getByRole('textbox')).toBeTruthy())
    expect(screen.queryByRole('button', { name: '开始通话' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    expect(screen.getByText('AI 模型')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭交互设置' }))
  })
  it('keeps secondary controls in settings and the conversation mode beside the composer', async () => {
    const { container } = render(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} />)
    expect(screen.queryByRole('button', { name: '摄像头' })).toBeNull()
    expect(container.querySelector('.yachiyo-interactive-header')?.querySelectorAll('button')).toHaveLength(3)
    expect(container.querySelector('.yachiyo-interactive-controls .yachiyo-interactive-composer-toolbar')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    expect(await screen.findByRole('dialog', { name: '交互设置' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '摄像头' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭交互设置' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps the built-in stage and header available when imported model storage fails', async () => {
    mocks.listLive2DModels.mockRejectedValueOnce(new Error('storage unavailable'))
    const { container } = render(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} />)
    await waitFor(() => expect(mocks.listLive2DModels).toHaveBeenCalled())
    expect(await screen.findByTestId('live2d-stage')).toBeTruthy()
    expect(container.querySelector('.yachiyo-interactive-header')).toBeTruthy()
    expect(container.querySelector('.yachiyo-interactive-loading')).toBeNull()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.sessionMessages = []
    mocks.stageThrow = false
    mocks.stageOnExpressionReset = undefined
    mocks.realtimeState.state = 'disconnected'
    mocks.realtimeState.text = ''
    mocks.realtimeState.turnId = ''
    mocks.realtimeState.speaking = false
    mocks.realtimeState.inputLevel = 0
    mocks.realtimeState.outputLevel = 0
    mocks.listLive2DModels.mockResolvedValue([
      { id: 'model-1', name: 'Model', source: 'model.json', actions: [], builtIn: true },
    ])
    mocks.deleteLive2DModel.mockResolvedValue(undefined)
    mocks.loadInteractiveBackground.mockResolvedValue('')
    mocks.acquireInteractiveBackground.mockResolvedValue({ url: '', release: vi.fn() })
    mocks.retainInteractiveBackground.mockImplementation(() => vi.fn())
    mocks.subscribeInteractiveBackgroundChanges.mockImplementation(() => vi.fn())
    mocks.saveInteractiveBackground.mockResolvedValue({ url: 'blob:bg-1', persisted: true })
    mocks.clearInteractiveBackground.mockResolvedValue(undefined)
    mocks.parseLive2DActionMarkers.mockReturnValue([])
    mocks.submitNewUserMessage.mockResolvedValue(undefined)
    mocks.stopAndroidSpeechRecognition.mockResolvedValue(undefined)
    mocks.speakText.mockResolvedValue(undefined)
    mocks.stopSpeaking.mockResolvedValue(undefined)
    mocks.createEmpty.mockResolvedValue({ id: 'created-session' })
    mocks.recognizeAndroidSpeech.mockImplementation(() => new Promise<string>(() => undefined))
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: mocks.getUserMedia },
    })
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      configurable: true,
      value: vi.fn().mockResolvedValue(undefined),
    })
    Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: vi.fn() })
    Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: vi.fn(() => true) })
    Object.defineProperty(HTMLElement.prototype, 'releasePointerCapture', { configurable: true, value: vi.fn() })
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  })

  it('creates a missing session only while active and ignores a stale creation result', async () => {
    let resolveCreation: ((value: { id: string }) => void) | undefined
    mocks.createEmpty.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreation = resolve
        })
    )
    const onSessionChange = vi.fn()
    const { rerender } = render(<AndroidInteractive onSessionChange={onSessionChange} activity="preview" />)

    expect(mocks.createEmpty).not.toHaveBeenCalled()
    rerender(<AndroidInteractive onSessionChange={onSessionChange} activity="active" />)
    expect(mocks.createEmpty).toHaveBeenCalledOnce()
    rerender(<AndroidInteractive onSessionChange={onSessionChange} activity="inactive" />)

    resolveCreation?.({ id: 'stale-session' })
    await Promise.resolve()
    expect(onSessionChange).not.toHaveBeenCalled()
  })

  it('releases camera, recognition, and TTS only after the page becomes inactive', async () => {
    const track = { stop: vi.fn() }
    const stream = { getTracks: () => [track] } as unknown as MediaStream
    mocks.getUserMedia.mockResolvedValue(stream)
    const { container, rerender } = render(
      <AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} activity="active" />
    )

    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    await screen.findByRole('button', { name: '摄像头' })
    fireEvent.click(screen.getByRole('button', { name: '摄像头' }))
    const video = await waitFor(() => {
      const element = container.querySelector('video')
      expect(element).not.toBeNull()
      expect(element?.srcObject).toBe(stream)
      return element as HTMLVideoElement
    })
    const microphone = screen.getByRole('button', { name: /按住说话/ })
    expect(microphone.getAttribute('data-yachiyo-tab-swipe')).toBe('block')
    dispatchPointerEvent(microphone, 'pointerdown', { pointerId: 7, button: 0, isPrimary: true })
    await waitFor(() => expect(microphone.getAttribute('data-recording')).toBe('true'))

    rerender(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} activity="preview" />)
    expect(track.stop).not.toHaveBeenCalled()
    expect(mocks.stopAndroidSpeechRecognition).not.toHaveBeenCalled()
    expect(screen.getByTestId('live2d-stage').getAttribute('data-activity')).toBe('preview')

    mocks.stopSpeaking.mockClear()
    rerender(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} activity="inactive" />)
    await waitFor(() => expect(track.stop).toHaveBeenCalledTimes(1))
    expect(video.srcObject).toBeNull()
    expect(mocks.stopAndroidSpeechRecognition).toHaveBeenCalledTimes(1)
    expect(mocks.stopSpeaking).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('live2d-stage').getAttribute('data-activity')).toBe('inactive')
  })

  it('uses element pointer capture for camera dragging and releases the stream on unmount', async () => {
    const track = { stop: vi.fn() }
    const stream = { getTracks: () => [track] } as unknown as MediaStream
    mocks.getUserMedia.mockResolvedValue(stream)
    const { container, unmount } = render(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    fireEvent.click(await screen.findByRole('button', { name: '摄像头' }))
    const preview = await waitFor(() => {
      const element = container.querySelector('.yachiyo-camera-preview')
      expect(element).not.toBeNull()
      return element as HTMLElement
    })
    expect(preview.getAttribute('data-yachiyo-tab-swipe')).toBe('block')
    expect(preview.getAttribute('data-yachiyo-bounce')).toBe('block')
    dispatchPointerEvent(preview, 'pointerdown', {
      pointerId: 11,
      button: 0,
      isPrimary: true,
      clientX: 20,
      clientY: 30,
    })
    dispatchPointerEvent(preview, 'pointermove', { pointerId: 11, clientX: 44, clientY: 38 })
    await waitFor(() => expect(preview.style.transform).toBe('translate3d(24px, 8px, 0)'))
    dispatchPointerEvent(preview, 'pointercancel', { pointerId: 11 })
    dispatchPointerEvent(preview, 'pointermove', { pointerId: 11, clientX: 80, clientY: 80 })
    expect(preview.style.transform).toBe('translate3d(24px, 8px, 0)')

    const video = container.querySelector('video') as HTMLVideoElement
    await waitFor(() => expect(video.srcObject).toBe(stream))
    unmount()
    expect(track.stop).toHaveBeenCalledTimes(1)
    expect(video.srcObject).toBeNull()
  })

  it('stops transient resources when the document is hidden and does not resume them automatically', async () => {
    const track = { stop: vi.fn() }
    const stream = { getTracks: () => [track] } as unknown as MediaStream
    mocks.getUserMedia.mockResolvedValue(stream)
    const { container } = render(
      <AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} activity="active" />
    )

    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    fireEvent.click(await screen.findByRole('button', { name: '摄像头' }))
    await waitFor(() => expect((container.querySelector('video') as HTMLVideoElement).srcObject).toBe(stream))
    const microphone = screen.getByRole('button', { name: /按住说话/ })
    dispatchPointerEvent(microphone, 'pointerdown', { pointerId: 21, button: 0, isPrimary: true })
    await waitFor(() => expect(microphone.getAttribute('data-recording')).toBe('true'))

    mocks.stopSpeaking.mockClear()
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))

    await waitFor(() => expect(track.stop).toHaveBeenCalledTimes(1))
    expect(mocks.stopAndroidSpeechRecognition).toHaveBeenCalledTimes(1)
    expect(mocks.stopSpeaking).toHaveBeenCalledTimes(1)
    expect(container.querySelector('video')).toBeNull()

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await Promise.resolve()
    expect(mocks.getUserMedia).toHaveBeenCalledTimes(1)
    expect(mocks.recognizeAndroidSpeech).toHaveBeenCalledTimes(1)
  })

  it('exits Live2D move mode on Escape (Android hardware Back) without trapping navigation', async () => {
    const { rerender } = render(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} activity="active" />)

    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    fireEvent.click(await screen.findByRole('button', { name: '调整角色位置' }))
    expect(screen.getByRole('dialog', { name: 'Live2D 移动模式' })).toBeTruthy()

    // While inactive (another tab active), Escape must not cancel the hidden tab's move mode.
    rerender(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} activity="inactive" />)
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(screen.getByRole('dialog', { name: 'Live2D 移动模式' })).toBeTruthy()

    // While active, Escape exits move mode and restores the snapshot transform.
    rerender(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} activity="active" />)
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Live2D 移动模式' })).toBeNull())
    expect(mocks.setTransform).toHaveBeenCalledWith({ offsetX: 0, offsetY: 0, scale: 1 })
  })

  it('renders custom Live2D model rows without nested buttons and guards background storage quota errors', async () => {
    mocks.listLive2DModels.mockResolvedValue([
      { id: 'model-1', name: 'Built in', source: 'model.json', actions: [], builtIn: true },
      { id: 'custom-1', name: 'Custom Model', source: 'custom.json', actions: [], builtIn: false },
    ])
    mocks.saveInteractiveBackground.mockResolvedValueOnce({ url: 'blob:session-bg', persisted: false })

    const { container } = render(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '切换形象' }))
    await screen.findByText('Custom Model')

    const rows = Array.from(container.querySelectorAll('.yachiyo-live2d-model-row'))
    expect(rows.length).toBeGreaterThanOrEqual(2)
    for (const row of rows) {
      expect(row.tagName).toBe('DIV')
      expect(row.querySelectorAll('button button')).toHaveLength(0)
    }

    // Clicking the sibling delete button opens inline confirmation inside the same picker sheet (no second stacked dialog).
    const deleteButton = screen.getByRole('button', { name: '删除 {{name}}' })
    fireEvent.click(deleteButton)
    expect(mocks.deleteLive2DModel).not.toHaveBeenCalled()
    expect(mocks.setSelectedLive2DModelId).not.toHaveBeenCalled()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)

    const confirmDialog = await screen.findByRole('alertdialog', { name: '确认删除' })
    fireEvent.click(confirmDialog.querySelectorAll('button')[1])
    await waitFor(() => expect(mocks.deleteLive2DModel).toHaveBeenCalledWith('custom-1'))
    expect(mocks.setSelectedLive2DModelId).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '更换交互背景' }))
    await screen.findByText('背景图片过大，无法持久保存，仅本次生效')
    expect(screen.getByRole('button', { name: '恢复默认背景' })).toBeTruthy()
  })

  it('keeps the stage free of persistent expression HUD and houses manual expression/motion preview inside Settings', async () => {
    mocks.listLive2DModels.mockResolvedValueOnce([
      { id: 'model-1', name: 'Plain', source: 'plain.json', actions: [], builtIn: true },
    ])
    const { unmount } = render(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} />)
    await waitFor(() => expect(mocks.listLive2DModels).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: '表情与动作' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    await screen.findByRole('dialog', { name: '交互设置' })
    expect(screen.queryByText('形象表情预览')).toBeNull()
    unmount()

    const smileAction = { token: 'xiaomimi', kind: 'expression' as const, expressionName: 'xiaomimi' }
    const waveAction = { token: 'wave', kind: 'motion' as const, motionGroup: 'Tap', motionIndex: 0 }
    mocks.listLive2DModels.mockResolvedValueOnce([
      {
        id: 'model-1',
        name: 'Yachiyo',
        source: 'yachiyo.json',
        actions: [smileAction, waveAction],
        builtIn: true,
      },
    ])
    render(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} />)
    await waitFor(() => expect(mocks.listLive2DModels).toHaveBeenCalledTimes(2))
    // Persistent floating stage HUD is gone so Yachiyo's face is never obscured.
    expect(screen.queryByRole('button', { name: '表情与动作' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    await screen.findByText('形象表情预览')
    fireEvent.click(screen.getByRole('button', { name: 'xiaomimi' }))
    expect(mocks.perform).toHaveBeenCalledWith(smileAction)
    expect(document.documentElement.getAttribute('data-yachiyo-live2d-previewing')).toBe('true')
    // Clicking the active expression chip a second time resets expression cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'xiaomimi' }))
    expect(mocks.resetExpression).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'wave' }))
    expect(mocks.perform).toHaveBeenCalledWith(waveAction)
    fireEvent.click(screen.getByRole('button', { name: '关闭交互设置' }))
    expect(document.documentElement.getAttribute('data-yachiyo-live2d-previewing')).toBeNull()
  })

  it('keeps Live2D active in lowPower mode while typing so keyboard resize never blanks the character', async () => {
    render(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} activity="active" />)
    const stage = await screen.findByTestId('live2d-stage')
    const textbox = screen.getByRole('textbox')
    expect(stage.getAttribute('data-activity')).toBe('active')
    expect(stage.getAttribute('data-low-power')).toBe('false')

    fireEvent.focus(textbox)
    expect(stage.getAttribute('data-activity')).toBe('active')
    expect(stage.getAttribute('data-low-power')).toBe('true')

    fireEvent.blur(textbox)
    expect(stage.getAttribute('data-activity')).toBe('active')
    expect(stage.getAttribute('data-low-power')).toBe('false')
  })

  it('offers 3 framing presets, live scale percentage, and center reset in Live2D move mode', async () => {
    const prevWidth = window.innerWidth
    const prevHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    try {
      render(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} />)
      fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
      fireEvent.click(await screen.findByRole('button', { name: '调整角色位置' }))

      expect(screen.getByLabelText('当前缩放比例').textContent).toBe('100%')
      expect(screen.getByRole('group', { name: '取景预设' })).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: '半身' }))
      expect(screen.getByLabelText('当前缩放比例').textContent).toBe('160%')
      expect(mocks.setTransform).toHaveBeenCalledWith({ offsetX: 0, offsetY: 0.26, scale: 1.6 }, { animate: true })

      fireEvent.click(screen.getByRole('button', { name: '特写' }))
      expect(screen.getByLabelText('当前缩放比例').textContent).toBe('235%')

      fireEvent.click(screen.getByRole('button', { name: '居中重置' }))
      expect(screen.getByLabelText('当前缩放比例').textContent).toBe('100%')
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevHeight })
    }
  })

  it('supports copy, pin, and voice replay in the subtitle response bubble', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    mocks.sessionMessages = [{ id: 'msg-1', role: 'assistant', text: '晚上好，今晚想聊点什么？', generating: false }]

    render(<AndroidInteractive sessionId="session-1" onSessionChange={vi.fn()} />)
    await screen.findByText('晚上好，今晚想聊点什么？')

    fireEvent.click(screen.getByRole('button', { name: '复制回复' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('晚上好，今晚想聊点什么？'))

    const pinButton = screen.getByRole('button', { name: '固定字幕' })
    fireEvent.click(pinButton)
    expect(screen.getByRole('button', { name: '取消固定字幕' }).getAttribute('aria-pressed')).toBe('true')

    mocks.speakText.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '重播语音' }))
    await waitFor(() => expect(mocks.speakText).toHaveBeenCalled())
  })

  it('never stops global TTS when a preview-only instance unmounts', () => {
    const { unmount } = render(
      <AndroidInteractive sessionId="session-preview" onSessionChange={vi.fn()} activity="preview" />
    )
    mocks.stopSpeaking.mockClear()
    unmount()
    expect(mocks.stopSpeaking).not.toHaveBeenCalled()
  })

  it('blurs input on submit to release lowPower (15fps) and forwards live audioLevel imperatively to Live2DStage', async () => {
    mocks.speakText.mockImplementationOnce(
      async (_text: string, callbacks?: { onStart?: () => void; onAudioLevel?: (level: number) => void; onEnd?: () => void }) => {
        callbacks?.onStart?.()
        callbacks?.onAudioLevel?.(0.74)
      }
    )
    mocks.sessionMessages = [{ id: 'msg-audio', role: 'assistant', text: '测试真口型同步。', generating: true }]
    const { rerender } = render(<AndroidInteractive sessionId="session-audio" onSessionChange={vi.fn()} activity="active" />)
    const stage = await screen.findByTestId('live2d-stage')
    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement
    const blurSpy = vi.spyOn(textbox, 'blur')

    await waitFor(() => expect(mocks.setAudioLevel).toHaveBeenCalledWith(0.74))

    mocks.sessionMessages = [{ id: 'msg-audio', role: 'assistant', text: '测试真口型同步。', generating: false }]
    rerender(<AndroidInteractive sessionId="session-audio" onSessionChange={vi.fn()} activity="active" />)

    fireEvent.focus(textbox)
    fireEvent.change(textbox, { target: { value: '你好八千代' } })
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))
    expect(blurSpy).toHaveBeenCalled()
    expect(stage.getAttribute('data-low-power')).toBe('false')
  })

  it('never auto-speaks already-completed historical replies on tab entry or session switch, while preserving manual replay', async () => {
    mocks.sessionMessages = [{ id: 'msg-old-1', role: 'assistant', text: '这是昨天的旧回复。', generating: false }]
    const { rerender } = render(<AndroidInteractive sessionId="session-old" onSessionChange={vi.fn()} activity="active" />)
    await screen.findByText('这是昨天的旧回复。')
    await Promise.resolve()
    expect(mocks.speakText).not.toHaveBeenCalled()

    // Switching to another historical session with a different completed assistant message must also stay silent.
    mocks.sessionMessages = [{ id: 'msg-old-2', role: 'assistant', text: '另一段旧历史记录。', generating: false }]
    rerender(<AndroidInteractive sessionId="session-old-2" onSessionChange={vi.fn()} activity="active" />)
    await screen.findByText('另一段旧历史记录。')
    await Promise.resolve()
    expect(mocks.speakText).not.toHaveBeenCalled()

    // Explicit manual replay button still speaks on demand.
    fireEvent.click(screen.getByRole('button', { name: '重播语音' }))
    await waitFor(() => expect(mocks.speakText).toHaveBeenCalledTimes(1))
  })

  it('hides the subtitle response card while in Live2D move mode, omits redundant static composer hint, and clamps camera PiP inside stage safe insets with edge snap', async () => {
    const track = { stop: vi.fn() }
    const stream = { getTracks: () => [track] } as unknown as MediaStream
    mocks.getUserMedia.mockResolvedValue(stream)
    mocks.sessionMessages = [{ id: 'msg-move', role: 'assistant', text: '字幕卡片应让位给移动面板。', generating: false }]
    const { container } = render(<AndroidInteractive sessionId="session-move" onSessionChange={vi.fn()} activity="active" />)
    await screen.findByText('字幕卡片应让位给移动面板。')
    expect(container.querySelector('.yachiyo-interactive-composer-hint')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    fireEvent.click(await screen.findByRole('button', { name: '调整角色位置' }))
    expect(screen.getByRole('dialog', { name: 'Live2D 移动模式' })).toBeTruthy()
    await waitFor(() => expect(screen.queryByText('字幕卡片应让位给移动面板。')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await screen.findByText('字幕卡片应让位给移动面板。')

    // Enable camera PiP and drag far past top/bottom header & dock safe insets -> clamped strictly inside safe zone and snaps to edge on release.
    const page = container.querySelector('.yachiyo-interactive-page') as HTMLElement
    page.style.setProperty('--interactive-stage-top', '92px')
    page.style.setProperty('--interactive-stage-bottom', '180px')
    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    fireEvent.click(await screen.findByRole('button', { name: '摄像头' }))
    const scene = container.querySelector('.yachiyo-interactive-scene') as HTMLElement
    const preview = await waitFor(() => {
      const el = container.querySelector('.yachiyo-camera-preview')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    Object.defineProperty(scene, 'clientWidth', { configurable: true, value: 390 })
    Object.defineProperty(scene, 'clientHeight', { configurable: true, value: 844 })
    Object.defineProperty(preview, 'offsetWidth', { configurable: true, value: 112 })
    Object.defineProperty(preview, 'offsetHeight', { configurable: true, value: 148 })
    Object.defineProperty(preview, 'offsetLeft', { configurable: true, value: 14 })
    Object.defineProperty(preview, 'offsetTop', { configurable: true, value: 102 })

    dispatchPointerEvent(preview, 'pointerdown', { pointerId: 33, button: 0, isPrimary: true, clientX: 50, clientY: 120 })
    dispatchPointerEvent(preview, 'pointermove', { pointerId: 33, clientX: 240, clientY: -2000 })
    // minY = max(8, 92) - 102 = -10 (cannot enter top header safe zone)
    await waitFor(() => expect(preview.style.transform).toBe('translate3d(190px, -10px, 0)'))
    // Release past midpoint snaps horizontally to right safe edge (maxX = 390 - 8 - 112 - 14 = 256)
    dispatchPointerEvent(preview, 'pointerup', { pointerId: 33, clientX: 240, clientY: -2000 })
    await waitFor(() => expect(preview.style.transform).toBe('translate3d(256px, -10px, 0)'))
  })

  it('parses Realtime visibleText markers with turnId dedup, forwards realtime outputLevel imperatively, and clears chip highlight on onExpressionReset', async () => {
    const smileAction = { token: 'xiaomimi', kind: 'expression' as const, expressionName: 'xiaomimi' }
    mocks.listLive2DModels.mockResolvedValue([
      { id: 'model-1', name: 'Yachiyo', source: 'yachiyo.json', actions: [smileAction], builtIn: true },
    ])
    mocks.parseLive2DActionMarkers.mockImplementation((text: string) =>
      text.includes('[xiaomimi]') ? [{ action: smileAction, index: 0, marker: '[xiaomimi]' }] : []
    )
    mocks.realtimeState.state = 'connected'
    mocks.realtimeState.speaking = true
    mocks.realtimeState.outputLevel = 0.62
    mocks.realtimeState.turnId = 'rt-turn-1'
    mocks.realtimeState.text = '[xiaomimi]欢迎回来'

    const { rerender } = render(<AndroidInteractive sessionId="session-rt" onSessionChange={vi.fn()} activity="active" />)
    await waitFor(() => expect(mocks.perform).toHaveBeenCalledWith(smileAction))
    const stage = await screen.findByTestId('live2d-stage')
    await waitFor(() => expect(mocks.setAudioLevel).toHaveBeenCalledWith(0.62))
    expect(stage.getAttribute('data-expression')).toBe('xiaomimi')

    // Re-rendering the same turn must not re-fire the same marker.
    rerender(<AndroidInteractive sessionId="session-rt" onSessionChange={vi.fn()} activity="active" />)
    expect(mocks.perform).toHaveBeenCalledTimes(1)

    // Simulating the 2.6s head-pat relax clears the active expression chip highlight inside Settings.
    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    await screen.findByText('形象表情预览')
    expect(screen.getByRole('button', { name: 'xiaomimi' }).getAttribute('aria-pressed')).toBe('true')
    mocks.stageOnExpressionReset?.()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'xiaomimi' }).getAttribute('aria-pressed')).toBe('false')
    )
  })

  it('does not replay stale assistant history messages when unmuting or hanging up Realtime', async () => {
    mocks.realtimeState.state = 'connected'
    mocks.sessionMessages = [{ id: 'msg-stale', role: 'assistant', text: '旧消息不应重播。', generating: false }]
    const { rerender } = render(<AndroidInteractive sessionId="session-unmute" onSessionChange={vi.fn()} activity="active" />)
    await screen.findByTestId('live2d-stage')
    expect(mocks.speakText).not.toHaveBeenCalled()

    // Hang up Realtime -> stale completed message must NOT suddenly start speaking.
    mocks.realtimeState.state = 'disconnected'
    rerender(<AndroidInteractive sessionId="session-unmute" onSessionChange={vi.fn()} activity="active" />)
    await Promise.resolve()
    expect(mocks.speakText).not.toHaveBeenCalled()
  })

  it('catches pointer capture errors cleanly and recovers via ErrorBoundary fallback', async () => {
    Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
      configurable: true,
      value: vi.fn(() => {
        throw new Error('pointer_capture_rejected')
      }),
    })
    const first = render(<AndroidInteractive sessionId="session-guard" onSessionChange={vi.fn()} activity="active" />)
    const microphone = screen.getByRole('button', { name: /按住说话/ })
    expect(() =>
      dispatchPointerEvent(microphone, 'pointerdown', { pointerId: 99, button: 0, isPrimary: true })
    ).not.toThrow()
    first.unmount()

    // ErrorBoundary catches stage crashes and recovers cleanly on retry.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      mocks.stageThrow = true
      const crashed = render(<AndroidInteractive sessionId="session-crash" onSessionChange={vi.fn()} activity="active" />)
      expect(crashed.getByRole('alert')).toBeTruthy()
      expect(crashed.getByText('交互舞台暂时不可用')).toBeTruthy()
      mocks.stageThrow = false
      fireEvent.click(crashed.getByRole('button', { name: '重新加载' }))
      await waitFor(() => expect(crashed.getByTestId('live2d-stage')).toBeTruthy())
    } finally {
      errSpy.mockRestore()
    }
  })

  it('re-queues delayed streamed actions during preview pause and flattens workspace settings out of conversation card', async () => {
    const smileAction = { token: 'xiaomimi', kind: 'expression' as const, expressionName: 'xiaomimi' }
    const tearAction = { token: 'leizhu', kind: 'expression' as const, expressionName: 'leizhu' }
    mocks.listLive2DModels.mockResolvedValue([
      { id: 'model-1', name: 'Yachiyo', source: 'yachiyo.json', actions: [smileAction, tearAction], builtIn: true },
    ])
    mocks.parseLive2DActionMarkers.mockReturnValue([
      { action: smileAction, index: 0, marker: '[xiaomimi]' },
      { action: tearAction, index: 12, marker: '[leizhu]' },
    ])
    mocks.sessionMessages = [{ id: 'msg-queue', role: 'assistant', text: '[xiaomimi]你好[leizhu]再见', generating: false }]

    const { rerender, unmount } = render(
      <AndroidInteractive sessionId="session-queue" onSessionChange={vi.fn()} activity="active" />
    )
    await waitFor(() => expect(mocks.perform).toHaveBeenCalledWith(smileAction))
    // Pause while the second action is waiting on its 850ms spacing timer.
    rerender(<AndroidInteractive sessionId="session-queue" onSessionChange={vi.fn()} activity="preview" />)
    await new Promise((resolve) => setTimeout(resolve, 920))
    expect(mocks.perform).toHaveBeenCalledTimes(1)

    // Resuming active must replay the re-queued second action rather than dropping it.
    rerender(<AndroidInteractive sessionId="session-queue" onSessionChange={vi.fn()} activity="active" />)
    await waitFor(() => expect(mocks.perform).toHaveBeenCalledWith(tearAction), { timeout: 2500 })
    unmount()

    // In realtime mode, Workspace selector renders as a sibling section, not nested inside 对话设置.
    mocks.realtimeState.state = 'disconnected'
    render(<AndroidInteractive sessionId="session-flat" onSessionChange={vi.fn()} activity="active" />)
    fireEvent.click(screen.getByRole('button', { name: '实时' }))
    await screen.findByRole('button', { name: '稍后设置' })
    fireEvent.click(screen.getByRole('button', { name: '稍后设置' }))
    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    const dialog = await screen.findByRole('dialog', { name: '交互设置' })
    const conversationGroup = dialog.querySelector('[aria-label="对话设置"]')
    const workspacePanel = screen.getByTestId('agent-workspace-selector')
    expect(conversationGroup).not.toBeNull()
    expect(conversationGroup?.contains(workspacePanel)).toBe(false)
  })

  it('handles Dock quick actions via both live CustomEvent and lazy-mount sessionStorage pending handoff', async () => {
    const pendingKey = 'yachiyo:pending-quick-action:yachiyo:interactive-quick-action'
    sessionStorage.clear()

    // 1) Lazy-mount pending appearance action within TTL opens model picker and clears storage.
    sessionStorage.setItem(pendingKey, JSON.stringify({ action: 'appearance', ts: Date.now() }))
    const first = render(<AndroidInteractive sessionId="session-qa-1" onSessionChange={vi.fn()} activity="active" />)
    expect(await screen.findByText('形象与背景')).toBeTruthy()
    expect(sessionStorage.getItem(pendingKey)).toBeNull()

    // 2) Live settings CustomEvent switches cleanly to Interactive Settings and clears any pending slot.
    sessionStorage.setItem(pendingKey, JSON.stringify({ action: 'settings', ts: Date.now() }))
    fireEvent(window, new CustomEvent('yachiyo:interactive-quick-action', { detail: { action: 'settings' } }))
    expect(await screen.findByRole('dialog', { name: '交互设置' })).toBeTruthy()
    expect(sessionStorage.getItem(pendingKey)).toBeNull()
    first.unmount()

    // 3) Expired pending entry (>5000ms) is cleaned up without opening any dialog.
    sessionStorage.setItem(pendingKey, JSON.stringify({ action: 'settings', ts: Date.now() - 10_000 }))
    render(<AndroidInteractive sessionId="session-qa-2" onSessionChange={vi.fn()} activity="active" />)
    await waitFor(() => expect(sessionStorage.getItem(pendingKey)).toBeNull())
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('interrupts TTS on PTT pointerdown, discards recognition on pointercancel, hides controls in move mode, and catches model delete errors', async () => {
    let resolveSpeech: ((text: string) => void) | undefined
    mocks.recognizeAndroidSpeech.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveSpeech = resolve
        })
    )
    mocks.listLive2DModels.mockResolvedValue([
      { id: 'model-1', name: 'Built in', source: 'model.json', actions: [], builtIn: true },
      { id: 'custom-err', name: 'Broken Model', source: 'broken.json', actions: [], builtIn: false },
    ])
    mocks.deleteLive2DModel.mockRejectedValueOnce(new Error('idb_delete_failed'))

    const { container } = render(<AndroidInteractive sessionId="session-ptt" onSessionChange={vi.fn()} activity="active" />)
    fireEvent.click(screen.getByRole('button', { name: '聊天' }))
    const microphone = await screen.findByRole('button', { name: /按住说话/ })
    mocks.stopSpeaking.mockClear()

    // Pressing PTT immediately interrupts any active TTS to avoid mic echo feedback.
    dispatchPointerEvent(microphone, 'pointerdown', { pointerId: 41, button: 0, isPrimary: true })
    expect(mocks.stopSpeaking).toHaveBeenCalledTimes(1)

    // Cancelling the pointer invalidates the attempt so any late ASR result is discarded without sending.
    dispatchPointerEvent(microphone, 'pointercancel', { pointerId: 41 })
    resolveSpeech?.('半截误触语音')
    await Promise.resolve()
    await Promise.resolve()
    expect(mocks.submitNewUserMessage).not.toHaveBeenCalled()

    // Entering Live2D move mode hides the bottom composer controls to maximize canvas area.
    const footer = container.querySelector('.yachiyo-interactive-controls') as HTMLElement
    expect(footer.getAttribute('data-hidden')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: '交互设置' }))
    fireEvent.click(await screen.findByRole('button', { name: '调整角色位置' }))
    expect(footer.getAttribute('data-hidden')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(footer.getAttribute('data-hidden')).toBe('false')

    // Failing model deletion is caught and surfaced cleanly without an unhandled promise rejection.
    fireEvent.click(screen.getByRole('button', { name: '切换形象' }))
    await screen.findByText('Broken Model')
    fireEvent.click(screen.getByRole('button', { name: '删除 {{name}}' }))
    const confirmDialog = await screen.findByRole('alertdialog', { name: '确认删除' })
    fireEvent.click(confirmDialog.querySelectorAll('button')[1])
    await waitFor(() => expect(mocks.deleteLive2DModel).toHaveBeenCalledWith('custom-err'))
  })

  it('keeps version numbers and decimals intact when segmenting incremental TTS sentences', () => {
    const res = extractCompleteSpeechSentences('已升级到 v0.0.34，圆周率约为 3.14。下一句还没结束')
    expect(res.sentences).toEqual(['已升级到 v0.0.34，圆周率约为 3.14。'])
    expect('已升级到 v0.0.34，圆周率约为 3.14。下一句还没结束'.slice(res.consumed)).toBe('下一句还没结束')
  })
})
