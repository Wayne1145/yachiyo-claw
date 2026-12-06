import { getModel } from '@shared/models'
import type { ModelInterface } from '@shared/models/types'
import { OAuthIpcChannels, type OAuthCredentials, toOAuthSettingsProviderId } from '@shared/oauth'
import { createAfetch } from '@shared/request/request'
import type { SessionSettings } from '@shared/types'
import type { ApiRequestOptions, ModelDependencies } from '@shared/types/adapters'
import { getOS } from '@/packages/navigator'
import platform from '@/platform'
import storage from '@/storage'
import { StorageKeyGenerator } from '@/storage/StoreStorage'
import * as settingActions from '@/stores/settingActions'
import { settingsStore } from '@/stores/settingsStore'
import { apiRequest } from '@/utils/request'
import { RendererSentryAdapter } from './sentry'
import { NativeLocalInferenceAdapter } from '@/platform/native/yachiyo_model_manager'
import { fetchChatGptAccount } from '@/mobile/chatgpt-account'
import { hasChatGptAccountBridge } from '@/platform/native/yachiyo_chatgpt_account'

export async function createModelDependencies(): Promise<ModelDependencies> {
  // 获取平台信息
  const platformInfo = {
    type: platform.type,
    platform: await platform.getPlatform(),
    os: getOS(),
    version: (await platform.getVersion()) || 'unknown',
  }

  const afetch = createAfetch(platformInfo)

  return {
    storage: {
      async saveImage(folder: string, dataUrl: string): Promise<string> {
        const storageKey = StorageKeyGenerator.picture(folder)
        await storage.setBlob(storageKey, dataUrl)
        return storageKey
      },
      async getImage(keyOrUrl: string): Promise<string> {
        // If it's a URL, return as-is
        if (keyOrUrl.startsWith('http://') || keyOrUrl.startsWith('https://')) {
          return keyOrUrl
        }
        // Otherwise read from local storage
        const blob = await storage.getBlob(keyOrUrl)
        if (!blob) return ''
        return blob.startsWith('data:') ? blob : `data:image/png;base64,${blob}`
      },
    },
    request: {
      fetchWithOptions: async (
        url: string,
        init?: RequestInit,
        options?: { retry?: number; parseChatboxRemoteError?: boolean }
      ): Promise<Response> => {
        // 支持自定义选项的 fetch
        return afetch(url, init, options || {})
      },
      async apiRequest(options: ApiRequestOptions): Promise<Response> {
        const method = (options.method || 'GET').toUpperCase()
        if (method === 'POST') {
          return apiRequest.post(options.url, options.headers || {}, options.body, {
            signal: options.signal,
            retry: options.retry,
            useProxy: options.useProxy,
          })
        }
        if (method === 'GET') {
          return apiRequest.get(options.url, options.headers || {}, {
            signal: options.signal,
            retry: options.retry,
            useProxy: options.useProxy,
          })
        }
        return apiRequest.request(options.url, {
          method,
          headers: options.headers || {},
          body: options.body,
          signal: options.signal,
          retry: options.retry,
          useProxy: options.useProxy,
        })
      },
    },
    sentry: new RendererSentryAdapter(),
    getRemoteConfig: settingActions.getRemoteConfig,
    // Provider OAuth ran in the Electron main process; there is no refresh path without it.
    oauth: undefined,
    chatGptAccount: hasChatGptAccountBridge() ? { fetch: fetchChatGptAccount } : undefined,
    platformType: platform.type,
    localInference: platform.type === 'mobile' ? new NativeLocalInferenceAdapter() : undefined,
  }
}

export async function createModel(
  settings: SessionSettings,
  dependencies?: ModelDependencies
): Promise<ModelInterface> {
  const globalSettings = settingsStore.getState().getSettings()
  const configs = await platform.getConfig()
  const modelDependencies = dependencies ?? (await createModelDependencies())
  return getModel(settings, globalSettings, configs, modelDependencies)
}
