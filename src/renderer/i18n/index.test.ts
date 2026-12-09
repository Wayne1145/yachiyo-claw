import { describe, expect, it } from 'vitest'
import i18n, {
  cachePreferredLanguage,
  changelog,
  ensureLocaleLoaded,
  getPreferredInitialLanguage,
  PREFERRED_LOCALE_STORAGE_KEY,
} from './index'
import { yachiyoResources } from './yachiyo-resources'

const YACHIYO_SAMPLE_KEYS = ['聊天设置', '主题外观', '通用设置', '设置', '聊天']

describe('yachiyo i18n resources (issue #6)', () => {
  it('defers all locale bundles off synchronous init and hydrates only the active single locale on demand', async () => {
    expect(i18n.hasResourceBundle('zh-Hans', 'translation')).toBe(false)
    expect(i18n.hasResourceBundle('en', 'translation')).toBe(false)
    expect(i18n.hasResourceBundle('zh-Hant', 'translation')).toBe(false)
    expect(i18n.hasResourceBundle('ja', 'translation')).toBe(false)

    // Hydrating zh-Hans must NOT eagerly pull en or zh-Hant.
    await ensureLocaleLoaded('zh-Hans')
    expect(i18n.hasResourceBundle('zh-Hans', 'translation')).toBe(true)
    expect(i18n.hasResourceBundle('en', 'translation')).toBe(false)
    expect(i18n.hasResourceBundle('zh-Hant', 'translation')).toBe(false)
    await i18n.changeLanguage('zh-Hans')
    expect(i18n.t('General Settings')).not.toBe('General Settings')
    expect(i18n.t('聊天设置')).toBe('聊天设置')

    await ensureLocaleLoaded('zh-Hant')
    expect(i18n.hasResourceBundle('zh-Hant', 'translation')).toBe(true)
    await i18n.changeLanguage('zh-Hant')
    expect(i18n.t('General Settings')).not.toBe('General Settings')

    const enChangelog = await changelog('en')
    const zhChangelog = await changelog('zh-Hans')
    expect(enChangelog.length).toBeGreaterThan(0)
    expect(zhChangelog.length).toBeGreaterThan(0)
  })

  it('keeps Chinese keys intact for zh-Hans even after English resources are loaded', async () => {
    await i18n.changeLanguage('en')
    expect(i18n.t('聊天设置')).toBe('Chat settings')

    await i18n.changeLanguage('zh-Hans')
    for (const key of YACHIYO_SAMPLE_KEYS) {
      expect(i18n.t(key)).toBe(key)
    }
  })

  it('translates Chinese keys to English for en', async () => {
    await i18n.changeLanguage('en')
    expect(i18n.t('聊天')).toBe('Chat')
    expect(i18n.t('聊天设置')).toBe('Chat settings')
    expect(i18n.t('页面加载失败')).toBe('Failed to load page')
    expect(i18n.t('正在加载…')).toBe('Loading...')
  })

  it('caches and resolves preferred initial locale safely', () => {
    const storage = new Map<string, string>()
    const originalStorage = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    })
    try {
      cachePreferredLanguage('zh-Hans')
      expect(storage.get(PREFERRED_LOCALE_STORAGE_KEY)).toBe('zh-Hans')
      expect(getPreferredInitialLanguage()).toBe('zh-Hans')

      cachePreferredLanguage('en-US')
      expect(storage.get(PREFERRED_LOCALE_STORAGE_KEY)).toBe('en')
      expect(getPreferredInitialLanguage()).toBe('en')
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalStorage,
      })
    }
  })

  // Yachiyo custom pages only ship Chinese/English resources; every other
  // language must fall back to the complete English catalog instead of
  // rendering raw Chinese keys (issue #6: language switch only changed the
  // settings menu while Yachiyo pages stayed untranslated).
  it.each(['ja', 'ko', 'ru', 'de', 'fr', 'pt-PT', 'es', 'ar', 'it-IT', 'sv', 'nb-NO'])(
    'resolves yachiyo-only keys for %s through the English fallback',
    async (language) => {
      await i18n.changeLanguage(language)
      expect(i18n.t('聊天设置')).toBe('Chat settings')
      expect(i18n.t('主题外观')).toBe('Themes')
      // Upstream chatbox translations for that language must still win.
      expect(i18n.t('General Settings')).not.toBe('General Settings')
    }
  )

  it('provides english resources for every chinese yachiyo key', () => {
    const chineseKeys = Object.keys(yachiyoResources['zh-Hans'])
    expect(chineseKeys.length).toBeGreaterThan(0)
    for (const key of chineseKeys) {
      expect(typeof yachiyoResources.en[key]).toBe('string')
    }
  })
})
