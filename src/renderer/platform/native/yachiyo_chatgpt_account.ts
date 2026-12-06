import { Capacitor, registerPlugin } from '@capacitor/core'

export type ChatGptAuthMode = 'chatgpt' | 'codex'

export interface ChatGptAccountProfile {
  id: string
  email?: string
  authMode?: ChatGptAuthMode
  accountId?: string
  planType?: string
  connected: boolean
  planPermissionRequired?: boolean
}

export interface ChatGptAccountStatus {
  profiles: ChatGptAccountProfile[]
  activeProfileId?: string
  pending: boolean
  pendingAuthMode?: ChatGptAuthMode
  loopbackListening?: boolean
  authorizationUrl?: string
  error?: string
  errorStage?: 'exchange' | 'identity' | 'store'
}

export interface ChatGptAccessTokenResult {
  accessToken: string
  authMode?: ChatGptAuthMode
  accountId?: string
}

export const chatGptAccountNative = registerPlugin<{
  status(): Promise<ChatGptAccountStatus>
  start(options?: {
    mode?: ChatGptAuthMode
    profileId?: string
    replacesAuthorizationUrl?: string
  }): Promise<{ authorizationUrl: string; authMode?: ChatGptAuthMode; loopbackListening?: boolean }>
  submitCallback(options: { callbackUrl: string }): Promise<void>
  copyAuthorizationLink(options: { url: string }): Promise<void>
  cancel(): Promise<void>
  select(options: { profileId: string }): Promise<void>
  signOut(options: { profileId: string }): Promise<{ revoked: boolean }>
  removeProfile(options: { profileId: string }): Promise<{ revoked: boolean }>
  getAccessToken(options?: { forceRefresh?: boolean; staleAccessToken?: string }): Promise<ChatGptAccessTokenResult>
}>('YachiyoChatGptAccount')

export const hasChatGptAccountBridge = () =>
  Capacitor.isNativePlatform() &&
  Capacitor.getPlatform() === 'android' &&
  Capacitor.isPluginAvailable('YachiyoChatGptAccount')
