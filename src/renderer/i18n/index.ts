import type { Language } from '@shared/types'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'

import { authErrorOverrides } from './auth-error-overrides'
import { parseLocale } from './parser'

type TranslationRecord = Record<string, string>
type TranslationModule = { default: TranslationRecord }

export const PREFERRED_LOCALE_STORAGE_KEY = 'yachiyo:locale'

/**
 * Every locale (including `zh-Hans`, `en`, and `zh-Hant`) is code-split into an
 * on-demand chunk so cold start never synchronously parses ~336 KiB of multi-locale
 * translation tables on the critical entry path. Startup prefetches only the active
 * single locale in parallel with SQLite settings hydration.
 */
const LOCALE_LOADERS = new Map<string, () => Promise<TranslationModule>>([
  ['zh-Hans', () => import('./locales/zh-Hans/translation.json')],
  ['en', () => import('./locales/en/translation.json')],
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

const hydratedLocales = new Set<string>()
const pendingLocaleLoads = new Map<string, Promise<void>>()

function normalizeLocaleKey(language?: string): Language | null {
  if (!language) return null
  if (LOCALE_LOADERS.has(language)) return language as Language
  return parseLocale(language)
}

export function getPreferredInitialLanguage(): Language {
  try {
    if (typeof localStorage !== 'undefined') {
      const cached = localStorage.getItem(PREFERRED_LOCALE_STORAGE_KEY)
      if (cached && LOCALE_LOADERS.has(cached)) {
        return cached as Language
      }
    }
  } catch {
    // Storage may be unavailable during WebView recovery.
  }
  if (typeof navigator !== 'undefined' && navigator.language) {
    return parseLocale(navigator.language)
  }
  return 'zh-Hans'
}

export function cachePreferredLanguage(language?: string): void {
  const normalized = normalizeLocaleKey(language)
  if (!normalized) return
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PREFERRED_LOCALE_STORAGE_KEY, normalized)
    }
  } catch {
    // Ignore storage quota/access failures.
  }
}

function getRequiredFallbacks(language: Language): Language[] {
  if (language === 'zh-Hans' || language === 'en') {
    return []
  }
  if (language === 'zh-Hant') {
    return ['en', 'zh-Hans']
  }
  // Yachiyo custom pages only ship Chinese/English resources; every other language
  // falls back to the complete English catalog instead of raw Chinese keys (issue #6).
  return ['en']
}

function isLocaleHydrated(language: Language): boolean {
  if (!hydratedLocales.has(language)) return false
  return getRequiredFallbacks(language).every((fallback) => hydratedLocales.has(fallback))
}

i18n.use(initReactI18next).init({
  resources: {},

  fallbackLng: {
    default: ['en'],
    // Simplified Chinese keys are authored directly in zh-Hans and zh-Hans/translation.json
    // covers all upstream English keys, so zh-Hans must not fall back to en (avoiding loading
    // the ~218 KiB English yachiyo-resources bundle or regressing Chinese keys to English).
    'zh-Hans': [],
    'zh-Hant': ['en', 'zh-Hans'],
  },

  interpolation: {
    escapeValue: false,
  },

  detection: {
    caches: [],
  },
})

async function loadSingleLocaleBundle(language: Language): Promise<void> {
  if (hydratedLocales.has(language)) {
    return
  }

  let pending = pendingLocaleLoads.get(language)
  if (!pending) {
    const loader = LOCALE_LOADERS.get(language)
    if (!loader) return
    pending = (async () => {
      if (language === 'zh-Hans') {
        const mod = await loader()
        const merged: TranslationRecord = { ...mod.default, ...authErrorOverrides['zh-Hans'] }
        i18n.addResourceBundle('zh-Hans', 'translation', merged, true, true)
      } else if (language === 'en') {
        const [mod, { yachiyoResources }] = await Promise.all([loader(), import('./yachiyo-resources')])
        const merged: TranslationRecord = { ...mod.default, ...authErrorOverrides.en, ...yachiyoResources.en }
        i18n.addResourceBundle('en', 'translation', merged, true, true)
      } else if (language === 'zh-Hant') {
        const [mod, { yachiyoResources }] = await Promise.all([loader(), import('./yachiyo-resources')])
        const merged: TranslationRecord = {
          ...mod.default,
          ...authErrorOverrides['zh-Hant'],
          ...yachiyoResources['zh-Hant'],
        }
        i18n.addResourceBundle('zh-Hant', 'translation', merged, true, true)
      } else {
        const mod = await loader()
        i18n.addResourceBundle(language, 'translation', mod.default, true, true)
      }
      hydratedLocales.add(language)
    })().finally(() => {
      pendingLocaleLoads.delete(language)
    })
    pendingLocaleLoads.set(language, pending)
  }

  await pending
}

export async function ensureLocaleLoaded(language?: string): Promise<void> {
  const normalized = normalizeLocaleKey(language)
  if (!normalized || isLocaleHydrated(normalized)) {
    return
  }
  const fallbacks = getRequiredFallbacks(normalized)
  await Promise.all([
    loadSingleLocaleBundle(normalized),
    ...fallbacks.map((fallback) => loadSingleLocaleBundle(fallback)),
  ])
}

// Wrap `changeLanguage` so both startup and runtime switches (e.g. `useI18nEffect`)
// hydrate the target locale (and any required fallback) before switching, while keeping
// sync behavior for already-hydrated locales.
const originalChangeLanguage = i18n.changeLanguage.bind(i18n)
i18n.changeLanguage = ((lng?: string, callback?: Parameters<typeof i18n.changeLanguage>[1]) => {
  if (lng) {
    cachePreferredLanguage(lng)
  }
  const normalized = normalizeLocaleKey(lng)
  if (!normalized || isLocaleHydrated(normalized)) {
    return originalChangeLanguage(lng, callback)
  }
  return ensureLocaleLoaded(normalized).then(() => originalChangeLanguage(lng, callback))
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
