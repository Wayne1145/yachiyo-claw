import { beforeEach, describe, expect, it, vi } from 'vitest'

const listeners = vi.hoisted(() => new Map<string, (event: never) => void>())
const native = vi.hoisted(() => ({
  getRecognitionStatus: vi.fn(),
  getOfflineAsrStatus: vi.fn(),
  installOfflineAsrModel: vi.fn(),
  startListening: vi.fn(),
  stopListening: vi.fn(),
  speak: vi.fn(),
  stopSpeaking: vi.fn(),
  addListener: vi.fn((eventName: string, listener: (event: never) => void) => {
    listeners.set(eventName, listener)
    return Promise.resolve({
      remove: vi.fn(() => {
        listeners.delete(eventName)
        return Promise.resolve()
      }),
    })
  }),
}))

vi.mock('@capacitor/core', () => ({ registerPlugin: vi.fn(() => native) }))
vi.mock('./speech-settings', () => ({
  getSpeechSettings: vi.fn(() => ({
    asrProvider: 'yachiyo-offline',
    language: 'zh-CN',
  })),
  parseSpeechHeaders: vi.fn(() => ({})),
  resolveSpeechEndpoint: vi.fn(),
}))
vi.mock('./speech-credentials', () => ({ getSpeechCredentials: vi.fn() }))

import { getSpeechCredentials } from './speech-credentials'
import {
  getAndroidOfflineAsrStatus,
  getSpeechRecognitionErrorMessage,
  installAndroidOfflineAsrModel,
  REMOTE_ASR_FETCH_TIMEOUT_MS,
  REMOTE_SPEECH_MAX_RECORD_MS,
  recognizeAndroidSpeech,
  speakText,
  stopAndroidSpeechRecognition,
} from './speech-runtime'
import { getSpeechSettings, resolveSpeechEndpoint } from './speech-settings'

describe('Android speech runtime', () => {
  beforeEach(() => {
    listeners.clear()
    vi.clearAllMocks()
    native.stopListening.mockResolvedValue(undefined)
  })

  it('reports a missing bundled model before recording', async () => {
    native.getRecognitionStatus.mockResolvedValue({
      recognitionAvailable: false,
      offlineAvailable: false,
      systemRecognitionAvailable: false,
      onDeviceAvailable: false,
      serviceCount: 0,
      listening: false,
    })

    await expect(recognizeAndroidSpeech()).rejects.toThrow('应用内置语音模型不完整')
    expect(native.startListening).not.toHaveBeenCalled()
  })

  it('forwards partial hypotheses and prefers an available on-device recognizer', async () => {
    native.getRecognitionStatus.mockResolvedValue({
      recognitionAvailable: true,
      offlineAvailable: true,
      systemRecognitionAvailable: false,
      onDeviceAvailable: true,
      serviceCount: 1,
      listening: false,
    })
    native.startListening.mockImplementation(() => {
      listeners.get('speechPartialResult')?.({ text: '八千' } as never)
      listeners.get('speechPartialResult')?.({ text: '八千代' } as never)
      return Promise.resolve({ text: '八千代你好' })
    })
    const partials: string[] = []

    await expect(recognizeAndroidSpeech({ onPartial: (text) => partials.push(text) })).resolves.toBe('八千代你好')
    expect(partials).toEqual(['八千', '八千代'])
    expect(native.startListening).toHaveBeenCalledWith({
      language: 'zh-CN',
      engine: 'offline',
      preferOnDevice: true,
    })
    expect(listeners.size).toBe(0)
  })

  it('remembers an early stop while the Android service status is still loading', async () => {
    let resolveStatus!: (status: unknown) => void
    native.getRecognitionStatus.mockReturnValue(
      new Promise((resolve) => {
        resolveStatus = resolve
      })
    )
    native.startListening.mockResolvedValue({ text: '' })

    const recognition = recognizeAndroidSpeech()
    await stopAndroidSpeechRecognition()
    resolveStatus({
      recognitionAvailable: true,
      offlineAvailable: true,
      systemRecognitionAvailable: false,
      onDeviceAvailable: false,
      serviceCount: 0,
      listening: false,
    })

    await expect(recognition).resolves.toBe('')
    expect(native.stopListening).toHaveBeenCalledTimes(2)
  })

  it('maps Android error codes to actionable text', () => {
    expect(
      getSpeechRecognitionErrorMessage({ code: 'speech_client_error', message: 'speech_recognition_error_5' })
    ).toBe('语音识别被系统中断，请重试。')
    expect(getSpeechRecognitionErrorMessage(new Error('speech_asr_http_401'))).toBe(
      '语音识别 API 请求失败（HTTP 401）。'
    )
  })

  it('releases MediaStream tracks when MediaRecorder construction fails', async () => {
    const trackStop = vi.fn()
    const fakeStream = { getTracks: () => [{ stop: trackStop }] }
    const originalNavigator = globalThis.navigator
    const originalMediaRecorder = globalThis.MediaRecorder

    vi.mocked(getSpeechSettings).mockReturnValue({
      asrProvider: 'openai-compatible',
      language: 'zh-CN',
      asrBaseUrl: 'https://api.example.com/v1',
      asrModel: 'whisper-1',
      asrHeaders: '',
    } as never)
    vi.mocked(getSpeechCredentials).mockResolvedValue({ asrApiKey: 'sk-test', asrHeaders: '' } as never)

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => fakeStream),
      },
    })
    const FailingMediaRecorder = vi.fn(() => {
      throw new Error('unsupported_mime')
    }) as unknown as typeof MediaRecorder
    FailingMediaRecorder.isTypeSupported = vi.fn(() => false)
    vi.stubGlobal('MediaRecorder', FailingMediaRecorder)

    try {
      await expect(recognizeAndroidSpeech()).rejects.toThrow('unsupported_mime')
      expect(trackStop).toHaveBeenCalledOnce()
    } finally {
      vi.stubGlobal('navigator', originalNavigator)
      vi.stubGlobal('MediaRecorder', originalMediaRecorder)
      vi.mocked(getSpeechSettings).mockReturnValue({
        asrProvider: 'yachiyo-offline',
        language: 'zh-CN',
      } as never)
    }
  })

  it('reads structured on-demand offline ASR status and falls back when native method rejects', async () => {
    native.getOfflineAsrStatus.mockResolvedValueOnce({
      available: false,
      source: 'missing',
      directory: '/data/user/0/io.github.yachiyoclaw/files/asr',
      missingFiles: ['encoder-epoch-99-avg-1.int8.onnx', 'tokens.txt'],
    })

    await expect(getAndroidOfflineAsrStatus()).resolves.toEqual({
      available: false,
      source: 'missing',
      directory: '/data/user/0/io.github.yachiyoclaw/files/asr',
      missingFiles: ['encoder-epoch-99-avg-1.int8.onnx', 'tokens.txt'],
    })

    native.getOfflineAsrStatus.mockRejectedValueOnce(new Error('UNIMPLEMENTED'))
    native.getRecognitionStatus.mockResolvedValueOnce({
      recognitionAvailable: true,
      offlineAvailable: true,
      offlineSource: 'downloaded',
      offlineDirectory: '/data/user/0/io.github.yachiyoclaw/files/asr',
      offlineMissingFiles: [],
      systemRecognitionAvailable: false,
      onDeviceAvailable: false,
      serviceCount: 0,
      listening: false,
    })

    await expect(getAndroidOfflineAsrStatus()).resolves.toEqual({
      available: true,
      source: 'downloaded',
      directory: '/data/user/0/io.github.yachiyoclaw/files/asr',
      missingFiles: [],
    })
  })

  it('installs on-demand offline ASR models and maps native install error codes', async () => {
    native.installOfflineAsrModel.mockResolvedValueOnce({
      available: true,
      source: 'downloaded',
      directory: '/data/user/0/io.github.yachiyoclaw/files/asr',
      missingFiles: [],
    })

    await expect(installAndroidOfflineAsrModel('  /data/user/0/io.github.yachiyoclaw/cache/asr  ')).resolves.toEqual({
      available: true,
      source: 'downloaded',
      directory: '/data/user/0/io.github.yachiyoclaw/files/asr',
      missingFiles: [],
    })
    expect(native.installOfflineAsrModel).toHaveBeenCalledWith({
      sourceDir: '/data/user/0/io.github.yachiyoclaw/cache/asr',
    })

    await expect(installAndroidOfflineAsrModel('   ')).rejects.toThrow('离线语音模型目录路径无效。')

    native.installOfflineAsrModel.mockRejectedValueOnce({
      code: 'offline_asr_install_missing_files',
      message: 'missing',
    })
    await expect(installAndroidOfflineAsrModel('/data/user/0/io.github.yachiyoclaw/cache/broken')).rejects.toThrow(
      '离线语音模型文件不完整'
    )
  })

  it('passes language and utteranceId to Android system TTS, ignores foreign utterance events, and emits cadence levels on ttsRangeStart', async () => {
    vi.mocked(getSpeechSettings).mockReturnValue({
      asrProvider: 'yachiyo-offline',
      ttsProvider: 'android-system',
      language: 'en-US',
    } as never)
    const onStart = vi.fn()
    const onEnd = vi.fn()
    const onAudioLevel = vi.fn()
    native.speak.mockImplementationOnce(async ({ utteranceId }: { utteranceId: string }) => {
      // Foreign utterance finish must be ignored.
      listeners.get('ttsStateChanged')?.({ active: true, utteranceId } as never)
      listeners.get('ttsStateChanged')?.({ active: false, utteranceId: 'stale-previous-id' } as never)
      expect(onEnd).not.toHaveBeenCalled()
      listeners.get('ttsRangeStart')?.({ utteranceId, start: 0, end: 5, frame: 0 } as never)
      listeners.get('ttsStateChanged')?.({ active: false, utteranceId } as never)
    })

    await speakText('Hello world', { onStart, onEnd, onAudioLevel })
    expect(native.speak).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello world', language: 'en-US', utteranceId: expect.any(String) })
    )
    expect(onStart).toHaveBeenCalledTimes(1)
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(onAudioLevel).toHaveBeenCalledWith(expect.any(Number))
    expect(onAudioLevel.mock.calls.some(([v]) => v > 0.3)).toBe(true)
  })

  it('decays Android TTS range lip-sync level back to 0 during speech pauses', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(getSpeechSettings).mockReturnValue({
        asrProvider: 'yachiyo-offline',
        ttsProvider: 'android-system',
        language: 'zh-CN',
      } as never)
      const levels: number[] = []
      let resolveSpeak!: () => void
      native.speak.mockImplementationOnce(
        ({ utteranceId }: { utteranceId: string }) =>
          new Promise<void>((resolve) => {
            resolveSpeak = () => {
              listeners.get('ttsStateChanged')?.({ active: false, utteranceId } as never)
              resolve()
            }
            listeners.get('ttsStateChanged')?.({ active: true, utteranceId } as never)
            listeners.get('ttsRangeStart')?.({ utteranceId, start: 0, end: 4, frame: 0 } as never)
          })
      )

      const speakPromise = speakText('你好世界', { onAudioLevel: (level) => levels.push(level) })
      await vi.advanceTimersByTimeAsync(170)
      expect(levels.some((v) => v > 0.3)).toBe(true)
      expect(levels.at(-1)).toBe(0)
      resolveSpeak()
      await speakPromise
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses a 60s remote recording ceiling, aborts hung remote ASR fetch after 30s timeout, and emits lifecycle states', async () => {
    expect(REMOTE_SPEECH_MAX_RECORD_MS).toBe(60_000)
    expect(REMOTE_ASR_FETCH_TIMEOUT_MS).toBe(30_000)

    vi.useFakeTimers()
    const originalNavigator = globalThis.navigator
    const originalMediaRecorder = globalThis.MediaRecorder
    const originalFetch = globalThis.fetch
    const trackStop = vi.fn()
    let activeRecorder: {
      state: string
      mimeType: string
      ondataavailable?: (e: { data: Blob }) => void
      onstop?: () => void
      start: ReturnType<typeof vi.fn>
      stop: () => void
    } | null = null

    class FakeMediaRecorder {
      static isTypeSupported = vi.fn(() => true)
      state = 'inactive'
      mimeType = 'audio/webm'
      ondataavailable?: (e: { data: Blob }) => void
      onstop?: () => void
      start = vi.fn(() => {
        this.state = 'recording'
        activeRecorder = this
      })
      stop = () => {
        if (this.state === 'inactive') return
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob(['audio-bytes'], { type: 'audio/webm' }) })
        this.onstop?.()
      }
    }

    vi.mocked(getSpeechSettings).mockReturnValue({
      asrProvider: 'openai-compatible',
      language: 'zh-CN',
      asrBaseUrl: 'https://api.example.com/v1',
      asrModel: 'whisper-1',
      asrHeaders: '',
    } as never)
    vi.mocked(getSpeechCredentials).mockResolvedValue({ asrApiKey: 'sk-test', asrHeaders: '' } as never)
    vi.mocked(resolveSpeechEndpoint).mockReturnValue('https://api.example.com/v1/audio/transcriptions')

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: trackStop }] })),
      },
    })
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder as unknown as typeof MediaRecorder)
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          })
        })
      })
    )

    try {
      const states: string[] = []
      const recognition = recognizeAndroidSpeech({ onStateChange: (s) => states.push(s) })
      // Attach rejection handler immediately so advancing fake timers never triggers an unhandled rejection warning.
      const settled = recognition.catch((err) => err as Error)
      await Promise.resolve()
      await Promise.resolve()
      expect(states).toEqual(['starting', 'listening'])

      // Stop recording to move into remote ASR upload ('processing')
      activeRecorder!.stop()
      await Promise.resolve()
      await Promise.resolve()
      expect(states).toEqual(['starting', 'listening', 'processing'])

      // Advance past REMOTE_ASR_FETCH_TIMEOUT_MS -> times out cleanly with actionable message
      await vi.advanceTimersByTimeAsync(REMOTE_ASR_FETCH_TIMEOUT_MS + 50)
      const err = await settled
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toBe('语音识别网络连接超时。')
      expect(states).toEqual(['starting', 'listening', 'processing', 'finished'])

      // Now verify user stop during 'processing' cancels the hung fetch cleanly and returns ''
      const stopStates: string[] = []
      const secondRun = recognizeAndroidSpeech({ onStateChange: (s) => stopStates.push(s) })
      await Promise.resolve()
      await Promise.resolve()
      activeRecorder!.stop()
      await Promise.resolve()
      await Promise.resolve()
      expect(stopStates).toEqual(['starting', 'listening', 'processing'])
      await stopAndroidSpeechRecognition()
      await expect(secondRun).resolves.toBe('')
      expect(stopStates.at(-1)).toBe('finished')
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('navigator', originalNavigator)
      vi.stubGlobal('MediaRecorder', originalMediaRecorder)
      vi.stubGlobal('fetch', originalFetch)
      vi.mocked(getSpeechSettings).mockReturnValue({
        asrProvider: 'yachiyo-offline',
        language: 'zh-CN',
      } as never)
    }
  })

  it('suspends shared AudioContext when the document transitions to hidden', async () => {
    const originalWindow = globalThis.window
    const originalDocument = globalThis.document
    const originalFetch = globalThis.fetch
    const originalAudio = globalThis.Audio
    const originalRaf = globalThis.requestAnimationFrame
    const originalCancelRaf = globalThis.cancelAnimationFrame
    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL

    const suspendMock = vi.fn().mockResolvedValue(undefined)
    const visibilityHandlers: Array<() => void> = []
    const fakeDocument = {
      visibilityState: 'visible',
      addEventListener: vi.fn((event: string, handler: () => void) => {
        if (event === 'visibilitychange') visibilityHandlers.push(handler)
      }),
    }
    class FakeAudioContext {
      state = 'running'
      suspend = suspendMock
      resume = vi.fn().mockResolvedValue(undefined)
      decodeAudioData = vi.fn(async () => ({
        sampleRate: 25,
        getChannelData: () => new Float32Array([0.1, 0.2]),
      }))
    }
    class FakeAudio {
      onplaying: (() => void) | null = null
      onended: (() => void) | null = null
      onerror: (() => void) | null = null
      currentTime = 0
      pause = vi.fn()
      removeAttribute = vi.fn()
      load = vi.fn()
      play = vi.fn(async () => {
        this.onplaying?.()
        this.onended?.()
      })
    }

    vi.mocked(getSpeechSettings).mockReturnValue({
      asrProvider: 'yachiyo-offline',
      ttsProvider: 'openai-compatible',
      ttsBaseUrl: 'https://api.example.com/v1',
      ttsModel: 'tts-1',
      voice: 'alloy',
      ttsHeaders: '',
      language: 'zh-CN',
    } as never)
    vi.mocked(getSpeechCredentials).mockResolvedValue({ ttsApiKey: 'sk-test', ttsHeaders: '' } as never)
    vi.mocked(resolveSpeechEndpoint).mockReturnValue('https://api.example.com/v1/audio/speech')

    vi.stubGlobal('window', { AudioContext: FakeAudioContext })
    vi.stubGlobal('document', fakeDocument)
    vi.stubGlobal('Audio', FakeAudio)
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    URL.createObjectURL = vi.fn(() => 'blob:test')
    URL.revokeObjectURL = vi.fn()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }))
    )

    try {
      await speakText('测试音频挂起', { onAudioLevel: vi.fn() })
      expect(visibilityHandlers.length).toBeGreaterThan(0)
      fakeDocument.visibilityState = 'hidden'
      for (const handler of visibilityHandlers) handler()
      expect(suspendMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.stubGlobal('window', originalWindow)
      vi.stubGlobal('document', originalDocument)
      vi.stubGlobal('fetch', originalFetch)
      vi.stubGlobal('Audio', originalAudio)
      vi.stubGlobal('requestAnimationFrame', originalRaf)
      vi.stubGlobal('cancelAnimationFrame', originalCancelRaf)
      URL.createObjectURL = originalCreateObjectURL
      URL.revokeObjectURL = originalRevokeObjectURL
      vi.mocked(getSpeechSettings).mockReturnValue({
        asrProvider: 'yachiyo-offline',
        language: 'zh-CN',
      } as never)
    }
  })
})
