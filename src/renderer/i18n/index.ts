import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'

import { authErrorOverrides } from './auth-error-overrides'
import en from './locales/en/translation.json'
import zhHans from './locales/zh-Hans/translation.json'
import { yachiyoResources } from './yachiyo-resources'

type TranslationRecord = Record<string, string>
type TranslationModule = { default: TranslationRecord }

/**
 * Only `zh-Hans` and `en` are bundled synchronously (covering the default UI and
 * the `fallbackLng` chain with zero flash of untranslated keys). The remaining 12
 * locales are code-split into on-demand async chunks (~1.05 MB off the main entry).
 */
const LAZY_LOCALE_LOADERS = new Map<string, () => Promise<TranslationModule>>([
  ['zh-Hant', () => import('./locales/zh-Hant/translation.json')],
  ['ja', () => import('./locales/ja/translation.json')],
  ['ko', () => import('./locales/ko/translation.json')],
  ['ru', () => import('./locales/ru/translation.json')],
  ['de', () => import('./locales/de/translation.json')],
  ['fr', () => import('./locales/fr/translation.json')],
  ['pt-PT', () => import('./locales/pt-PT/translation.json')],
  ['es', () => import('./locales/es/translation.json')],
  ['ar', () => import('./locales/ar/translation.json')],
  ['it-IT', () => import('./locales/it-IT/translation.json')],
  ['sv', () => import('./locales/sv/translation.json')],
  ['nb-NO', () => import('./locales/nb-NO/translation.json')],
])

const pendingLocaleLoads = new Map<string, Promise<void>>()

i18n.use(initReactI18next).init({
  resources: {
    'zh-Hans': {
      translation: { ...zhHans, ...authErrorOverrides['zh-Hans'], ...yachiyoResources['zh-Hans'] },
    },
    en: {
      translation: { ...en, ...authErrorOverrides.en, ...yachiyoResources.en },
    },
  },

  fallbackLng: {
    default: ['en'],
    // Yachiyo 自定义页面文案只提供中英两种资源。中文 key 的值在 zh-Hans 下是原文（恒等映射），
    // 若把 zh-Hans 加入回退链会命中中文值；非中英语言必须直接回退到英文，否则这些页面
    // 在日语等语言下仍显示中文原文（issue #6：切换语言后仅设置菜单变化）。
    'zh-Hant': ['en', 'zh-Hans'],
  },

  interpolation: {
    escapeValue: false,
  },

  detection: {
    caches: [],
  },
})

function isLazyLocale(language: string): boolean {
  return LAZY_LOCALE_LOADERS.has(language)
}

export async function ensureLocaleLoaded(language?: string): Promise<void> {
  if (!language || !isLazyLocale(language) || i18n.hasResourceBundle(language, 'translation')) {
    return
  }

  let pending = pendingLocaleLoads.get(language)
  if (!pending) {
    const loader = LAZY_LOCALE_LOADERS.get(language)
    if (!loader) return
    pending = loader()
      .then((mod) => {
        const base = mod.default
        const merged: TranslationRecord =
          language === 'zh-Hant' ? { ...base, ...authErrorOverrides['zh-Hant'], ...yachiyoResources['zh-Hant'] } : base
        i18n.addResourceBundle(language, 'translation', merged, true, true)
      })
      .finally(() => {
        pendingLocaleLoads.delete(language)
      })
    pendingLocaleLoads.set(language, pending)
  }

  await pending
}

// Wrap `changeLanguage` so both startup and runtime switches (e.g. `useI18nEffect`)
// automatically hydrate lazy locales before switching, while keeping sync behavior
// for bundled/already-loaded locales (`zh-Hans`, `en`).
const originalChangeLanguage = i18n.changeLanguage.bind(i18n)
i18n.changeLanguage = ((lng?: string, callback?: Parameters<typeof i18n.changeLanguage>[1]) => {
  if (!lng || !isLazyLocale(lng) || i18n.hasResourceBundle(lng, 'translation')) {
    return originalChangeLanguage(lng, callback)
  }
  return ensureLocaleLoaded(lng).then(() => originalChangeLanguage(lng, callback))
}) as typeof i18n.changeLanguage

export default i18n

export async function changelog(language: string = i18n.language): Promise<string> {
  switch (language) {
    case 'zh-Hans':
      return (await import('./changelogs/changelog_zh_Hans')).default
    case 'zh-Hant':
      return (await import('./changelogs/changelog_zh_Hant')).default
    default:
      return (await import('./changelogs/changelog_en')).default
  }
}
