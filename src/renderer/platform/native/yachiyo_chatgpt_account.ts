import { Capacitor, registerPlugin } from '@capacitor/core'

export interface ChatGptAccountProfile {
  id: string
  email?: string
  connected: boolean
}

export interface ChatGptAccountStatus {
  profiles: ChatGptAccountProfile[]
  activeProfileId?: string
  pending: boolean
  authorizationUrl?: string
  error?: string
  errorStage?: 'exchange' | 'identity' | 'store'
}

export const chatGptAccountNative = registerPlugin<{
  status(): Promise<ChatGptAccountStatus>
  start(options: { profileId?: string; replacesAuthorizationUrl?: string }): Promise<{ authorizationUrl: string }>
  submitCallback(options: { callbackUrl: string }): Promise<void>
  copyAuthorizationLink(options: { url: string }): Promise<void>
  cancel(): Promise<void>
  select(options: { profileId: string }): Promise<void>
  signOut(options: { profileId: string }): Promise<{ revoked: boolean }>
  getAccessToken(): Promise<{ accessToken: string }>
}>('YachiyoChatGptAccount')

export const hasChatGptAccountBridge = () =>
  Capacitor.isNativePlatform() &&
  Capacitor.getPlatform() === 'android' &&
  Capacitor.isPluginAvailable('YachiyoChatGptAccount')
