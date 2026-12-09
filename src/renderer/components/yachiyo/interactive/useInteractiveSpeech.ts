import { type MutableRefObject, type PointerEvent, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { hideValidLive2DMarkers, type Live2DModelDescriptor } from '@/mobile/live2d-models'
import {
  getSpeechRecognitionErrorMessage,
  recognizeAndroidSpeech,
  speakText,
  stopAndroidSpeechRecognition,
  stopSpeaking,
} from '@/mobile/speech-runtime'
import type { AndroidTabPageActivity } from '../android-tab-page-activity'

export function safeSetPointerCapture(target: Element, pointerId: number): void {
  try {
    target.setPointerCapture?.(pointerId)
  } catch {
    // Synthetic or already-cancelled pointer events can reject capture in Android WebView.
  }
}

const NON_SENTENCE_ABBREV_PATTERN = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|dr|mr|mrs|ms|prof|sr|jr|st|no|fig|vol|v\d+(?:\.\d+)*)$/i

/**
 * Extracts complete sentences for incremental TTS without splitting version numbers (`v0.0.33`),
 * decimals (`3.14`), domain names, or common English abbreviations.
 */
export function extractCompleteSpeechSentences(pending: string): { sentences: string[]; consumed: number } {
  const sentences: string[] = []
  let start = 0
  let consumed = 0
  const len = pending.length

  for (let i = 0; i < len; i += 1) {
    const ch = pending[i]
    let isBoundary = false
    if (ch === '\n' || ch === '\u3002' || ch === '\uff01' || ch === '\uff1f' || ch === '!' || ch === '?') {
      isBoundary = true
    } else if (ch === '.') {
      const prev = i > 0 ? pending[i - 1] : ''
      const next = i + 1 < len ? pending[i + 1] : ''
      const betweenDigits = /\d/.test(prev) && /\d/.test(next)
      const betweenIdentifierChars = /[A-Za-z0-9_-]/.test(prev) && /[A-Za-z0-9_-]/.test(next)
      const followedBySentenceGap = next === '' || /[\s"'”’)\]}。\n]/.test(next)
      const beforeDot = pending.slice(start, i)
      if (!betweenDigits && !betweenIdentifierChars && followedBySentenceGap && !NON_SENTENCE_ABBREV_PATTERN.test(beforeDot)) {
        isBoundary = true
      }
    }

    if (!isBoundary) continue
    // Include consecutive closing punctuation (e.g. `?!`, `...`, `。”`).
    let end = i + 1
    while (end < len && /[.!?\u3002\uff01\uff1f"'”’)\]]/.test(pending[end])) {
      end += 1
    }
    const segment = pending.slice(start, end).trim()
    if (segment) sentences.push(segment)
    consumed = end
    start = end
    i = end - 1
  }

  return { sentences, consumed }
}

export function safeReleasePointerCapture(target: Element, pointerId: number): void {
  try {
    if (target.hasPointerCapture?.(pointerId)) {
      target.releasePointerCapture?.(pointerId)
    }
  } catch {
    // Safe no-op when pointer capture was already lost.
  }
}

export interface UseInteractiveSpeechOptions {
  activity: AndroidTabPageActivity
  activityRef: MutableRefObject<AndroidTabPageActivity>
  wasEverActiveRef: MutableRefObject<boolean>
  latestAssistantId?: string
  latestText: string
  bubbleText: string
  generating: boolean
  muted: boolean
  realtimeState: 'disconnected' | 'connecting' | 'connected'
  selectedModel?: Live2DModelDescriptor
  onUnmute: () => void
  onAudioLevel: (level: number | undefined) => void
  onSubmitVoice: (text: string) => Promise<void>
  onNotice: (message: string | undefined) => void
}

/**
 * Manages sentence-streamed TTS, history-cursor fast-forwarding (never auto-speaking old completed
 * replies on tab entry or session switch), explicit replay, and hold-to-speak PTT ASR.
 */
export function useInteractiveSpeech({
  activity,
  activityRef,
  wasEverActiveRef,
  latestAssistantId,
  latestText,
  bubbleText,
  generating,
  muted,
  realtimeState,
  selectedModel,
  onUnmute,
  onAudioLevel,
  onSubmitVoice,
  onNotice,
}: UseInteractiveSpeechOptions) {
  const { t } = useTranslation()
  const [ttsSpeaking, setTtsSpeaking] = useState(false)
  const [recording, setRecording] = useState(false)
  const [voiceTranscript, setVoiceTranscript] = useState('')

  const spokenRef = useRef<{ id?: string; length: number }>({ length: 0 })
  const speechQueueRef = useRef<Promise<void>>(Promise.resolve())
  const speechGenerationRef = useRef(0)
  const voiceRecognitionAttemptRef = useRef(0)
  const interactiveRecognitionActiveRef = useRef(false)

  const stopSpeechAndRecognition = useCallback(() => {
    speechGenerationRef.current += 1
    speechQueueRef.current = Promise.resolve()
    setTtsSpeaking(false)
    onAudioLevel(undefined)
    if (wasEverActiveRef.current) {
      void stopSpeaking()
    }

    voiceRecognitionAttemptRef.current += 1
    if (interactiveRecognitionActiveRef.current) {
      interactiveRecognitionActiveRef.current = false
      setRecording(false)
      setVoiceTranscript('')
      void stopAndroidSpeechRecognition()
    }
  }, [onAudioLevel, wasEverActiveRef])

  useEffect(() => {
    if (!latestAssistantId || latestAssistantId.startsWith('rt-')) {
      return
    }
    const rawVisible = selectedModel ? hideValidLive2DMarkers(latestText, selectedModel.actions) : latestText
    // Hold back any incomplete streaming `[marker` suffix so partial tags are never spoken or mis-indexed once closed.
    const visible = generating ? rawVisible.replace(/\[[^\]\r\n]{0,80}$/, '') : rawVisible
    // Sync spoken cursor while muted or in Realtime so unmuting/hanging up never replays stale history messages.
    if (muted || realtimeState !== 'disconnected') {
      if (!generating) {
        spokenRef.current = { id: latestAssistantId, length: visible.length }
      }
      return
    }
    if (activity !== 'active') {
      return
    }
    if (spokenRef.current.id !== latestAssistantId) {
      // Never auto-read an already-completed historical reply when entering Interactive or switching sessions.
      if (!generating) {
        spokenRef.current = { id: latestAssistantId, length: visible.length }
        return
      }
      spokenRef.current = { id: latestAssistantId, length: 0 }
      speechGenerationRef.current += 1
      setTtsSpeaking(false)
      onAudioLevel(undefined)
      speechQueueRef.current = stopSpeaking().catch(() => undefined)
    }

    if (spokenRef.current.length > visible.length) {
      spokenRef.current.length = visible.length
    }

    const pending = visible.slice(spokenRef.current.length)
    const queueSpeech = (segment: string) => {
      const generation = speechGenerationRef.current
      speechQueueRef.current = speechQueueRef.current
        .then(async () => {
          if (generation !== speechGenerationRef.current || muted || activityRef.current !== 'active') return
          await speakText(segment, {
            onStart: () => {
              if (generation === speechGenerationRef.current) setTtsSpeaking(true)
            },
            onAudioLevel: (level) => {
              if (generation === speechGenerationRef.current) onAudioLevel(level)
            },
            onEnd: () => {
              if (generation === speechGenerationRef.current) {
                setTtsSpeaking(false)
                onAudioLevel(undefined)
              }
            },
          })
        })
        .catch(() => {
          if (generation === speechGenerationRef.current) {
            setTtsSpeaking(false)
            onAudioLevel(undefined)
          }
        })
    }

    const { sentences, consumed } = extractCompleteSpeechSentences(pending)
    for (const segment of sentences) {
      queueSpeech(segment)
    }
    spokenRef.current.length += consumed
    if (!generating && visible.length > spokenRef.current.length) {
      const tail = visible.slice(spokenRef.current.length).trim()
      spokenRef.current.length = visible.length
      if (tail) queueSpeech(tail)
    }
  }, [activity, activityRef, generating, latestAssistantId, latestText, muted, onAudioLevel, realtimeState, selectedModel])

  useEffect(() => {
    if (!muted) return
    speechGenerationRef.current += 1
    speechQueueRef.current = Promise.resolve()
    setTtsSpeaking(false)
    onAudioLevel(undefined)
    if (wasEverActiveRef.current) void stopSpeaking()
  }, [muted, onAudioLevel, wasEverActiveRef])

  useEffect(() => {
    if (!voiceTranscript || recording) return
    const timeout = window.setTimeout(() => setVoiceTranscript(''), 3000)
    return () => window.clearTimeout(timeout)
  }, [recording, voiceTranscript])

  useEffect(
    () => () => {
      speechGenerationRef.current += 1
      // Preview-only instances never own TTS and must not interrupt the main stage's active playback.
      if (wasEverActiveRef.current) {
        void stopSpeaking()
      }
      voiceRecognitionAttemptRef.current += 1
      if (interactiveRecognitionActiveRef.current) {
        interactiveRecognitionActiveRef.current = false
        void stopAndroidSpeechRecognition()
      }
    },
    [wasEverActiveRef]
  )

  const replayBubbleSpeech = useCallback(() => {
    if (!bubbleText || realtimeState !== 'disconnected') return
    if (ttsSpeaking) {
      speechGenerationRef.current += 1
      speechQueueRef.current = Promise.resolve()
      setTtsSpeaking(false)
      onAudioLevel(undefined)
      void stopSpeaking()
      return
    }
    if (muted) onUnmute()
    const generation = ++speechGenerationRef.current
    speechQueueRef.current = stopSpeaking()
      .catch(() => undefined)
      .then(async () => {
        if (generation !== speechGenerationRef.current || activityRef.current !== 'active') return
        await speakText(bubbleText, {
          onStart: () => {
            if (generation === speechGenerationRef.current) setTtsSpeaking(true)
          },
          onAudioLevel: (level) => {
            if (generation === speechGenerationRef.current) onAudioLevel(level)
          },
          onEnd: () => {
            if (generation === speechGenerationRef.current) {
              setTtsSpeaking(false)
              onAudioLevel(undefined)
            }
          },
        })
      })
      .catch(() => {
        if (generation === speechGenerationRef.current) {
          setTtsSpeaking(false)
          onAudioLevel(undefined)
        }
      })
  }, [activityRef, bubbleText, muted, onAudioLevel, onUnmute, realtimeState, ttsSpeaking])

  const handleMicPointerDown = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      if (realtimeState !== 'disconnected') return
      if (activityRef.current !== 'active' || interactiveRecognitionActiveRef.current) return
      // Immediately interrupt active TTS playback so the microphone never picks up speaker echo.
      speechGenerationRef.current += 1
      speechQueueRef.current = Promise.resolve()
      setTtsSpeaking(false)
      onAudioLevel(undefined)
      if (wasEverActiveRef.current) {
        void stopSpeaking()
      }
      safeSetPointerCapture(event.currentTarget, event.pointerId)
      const attempt = ++voiceRecognitionAttemptRef.current
      interactiveRecognitionActiveRef.current = true
      setRecording(true)
      setVoiceTranscript('')
      void recognizeAndroidSpeech({
        onPartial: (text) => {
          if (voiceRecognitionAttemptRef.current === attempt) setVoiceTranscript(text)
        },
      })
        .then((text) => {
          if (voiceRecognitionAttemptRef.current !== attempt || !text) return
          setVoiceTranscript(text)
          void onSubmitVoice(text)
        })
        .catch((error) => {
          if (voiceRecognitionAttemptRef.current !== attempt) return
          const message = getSpeechRecognitionErrorMessage(error)
          const httpFailure = message.match(/^语音识别 API 请求失败（HTTP (.+)）。$/)
          onNotice(
            String(
              httpFailure
                ? t('语音识别 API 请求失败（HTTP {{status}}）。', { status: httpFailure[1] })
                : t(message)
            )
          )
        })
        .finally(() => {
          if (voiceRecognitionAttemptRef.current === attempt) {
            interactiveRecognitionActiveRef.current = false
            setRecording(false)
          }
        })
    },
    [activityRef, onAudioLevel, onNotice, onSubmitVoice, realtimeState, t, wasEverActiveRef]
  )

  const handleMicPointerUp = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      if (realtimeState !== 'disconnected') return
      setRecording(false)
      void stopAndroidSpeechRecognition()
      safeReleasePointerCapture(event.currentTarget, event.pointerId)
    },
    [realtimeState]
  )

  const handleMicPointerCancel = useCallback(() => {
    if (realtimeState !== 'disconnected') return
    // Invalidate the active attempt so cancelled gestures (e.g. edge back / slide out) never send half-spoken fragments.
    voiceRecognitionAttemptRef.current += 1
    interactiveRecognitionActiveRef.current = false
    setRecording(false)
    setVoiceTranscript('')
    void stopAndroidSpeechRecognition()
  }, [realtimeState])

  return {
    ttsSpeaking,
    recording,
    voiceTranscript,
    stopSpeechAndRecognition,
    replayBubbleSpeech,
    handleMicPointerDown,
    handleMicPointerUp,
    handleMicPointerCancel,
  }
}
