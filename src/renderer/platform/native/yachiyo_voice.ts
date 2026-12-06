import { type PluginListenerHandle, registerPlugin } from '@capacitor/core'
import { createFeatureGatedPlugin } from './feature-gated-plugin'

export interface NativeSpeechRecognitionStatus {
  recognitionAvailable: boolean
  offlineAvailable: boolean
  systemRecognitionAvailable: boolean
  onDeviceAvailable: boolean
  serviceCount: number
  listening: boolean
}

export interface NativeSpeechRecognitionEvent {
  sessionId: number
  text: string
}

export interface NativeSpeechRecognitionStateEvent {
  sessionId: number
  active: boolean
  state: 'starting' | 'listening' | 'speech' | 'processing' | 'finished'
}

interface YachiyoVoicePlugin {
  getRecognitionStatus(): Promise<NativeSpeechRecognitionStatus>
  startListening(options?: {
    language?: string
    engine?: 'offline' | 'system'
    preferOnDevice?: boolean
  }): Promise<{ text: string }>
  stopListening(): Promise<void>
  speak(options: { text: string; language?: string; utteranceId?: string }): Promise<void>
  stopSpeaking(): Promise<void>
  addListener(
    eventName: 'speechPartialResult',
    listener: (event: NativeSpeechRecognitionEvent) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'speechRecognitionStateChanged',
    listener: (event: NativeSpeechRecognitionStateEvent) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'ttsStateChanged',
    listener: (event: { active: boolean; utteranceId?: string }) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'ttsRangeStart',
    listener: (event: { utteranceId?: string; start: number; end: number; frame?: number }) => void
  ): Promise<PluginListenerHandle>
}

export const yachiyoVoiceNative = createFeatureGatedPlugin(
  'speech',
  registerPlugin<YachiyoVoicePlugin>('YachiyoVoice'),
)
