import { useEffect } from 'react'
import { settingsStore } from '@/stores/settingsStore'
import platform from '../platform'

export function useSystemLanguageWhenInit() {
  useEffect(() => {
    if (settingsStore.persist.hasHydrated() && settingsStore.getState().languageInited) {
      return
    }

    let cancelled = false
    // 通过定时器延迟启动，防止处理状态底层存储的异步加载前错误的初始数据
    const timer = setTimeout(() => {
      void (async () => {
        if (cancelled || settingsStore.getState().languageInited) {
          return
        }
        let locale = await platform.getLocale()
        if (cancelled) {
          return
        }

        // 网页版暂时不自动更改简体中文，防止网址封禁
        if (platform.type === 'web') {
          if (locale === 'zh-Hans') {
            locale = 'en'
          }
        }

        settingsStore.setState({
          language: locale,
          languageInited: true,
        })
      })()
    }, 2000)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [])
}
