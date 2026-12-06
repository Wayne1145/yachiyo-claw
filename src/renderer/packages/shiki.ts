import {
  createHighlighterCore,
  type HighlighterCore,
  type LanguageRegistration,
  type ThemeRegistration,
} from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'

export type ShikiTheme = 'one-dark-pro' | 'one-light'

type LangModule = { default: LanguageRegistration | LanguageRegistration[] }
type ThemeModule = { default: ThemeRegistration }

/**
 * 35 high-frequency languages lazily code-split on demand.
 * Replacing the full 235-language + 65-theme + Oniguruma WASM bundle cuts
 * ~6.6 MB and ~265 JS chunks from the Android APK.
 */
const LANGUAGE_LOADERS = {
  javascript: () => import('shiki/langs/javascript.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  bash: () => import('shiki/langs/bash.mjs'),
  shellscript: () => import('shiki/langs/shellscript.mjs'),
  powershell: () => import('shiki/langs/powershell.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  docker: () => import('shiki/langs/docker.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  regexp: () => import('shiki/langs/regexp.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  dart: () => import('shiki/langs/dart.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  lua: () => import('shiki/langs/lua.mjs'),
  groovy: () => import('shiki/langs/groovy.mjs'),
} as const satisfies Record<string, () => Promise<LangModule>>

type SupportedLanguage = keyof typeof LANGUAGE_LOADERS

export const SUPPORTED_SHIKI_LANGUAGES = Object.keys(LANGUAGE_LOADERS) as readonly SupportedLanguage[]

const LANGUAGE_ALIASES: Readonly<Record<string, SupportedLanguage>> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  jsonc: 'json',
  json5: 'json',
  jsonl: 'json',
  htm: 'html',
  xhtml: 'html',
  sass: 'scss',
  svg: 'xml',
  plist: 'xml',
  md: 'markdown',
  mdx: 'markdown',
  yml: 'yaml',
  sh: 'bash',
  zsh: 'bash',
  shell: 'shellscript',
  console: 'shellscript',
  ps: 'powershell',
  ps1: 'powershell',
  pwsh: 'powershell',
  py: 'python',
  rs: 'rust',
  kt: 'kotlin',
  kts: 'kotlin',
  h: 'c',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  cs: 'csharp',
  'c#': 'csharp',
  golang: 'go',
  mysql: 'sql',
  postgresql: 'sql',
  postgres: 'sql',
  sqlite: 'sql',
  dockerfile: 'docker',
  patch: 'diff',
  properties: 'ini',
  conf: 'ini',
  cfg: 'ini',
  dotenv: 'ini',
  env: 'ini',
  regex: 'regexp',
  gql: 'graphql',
  rb: 'ruby',
  gradle: 'groovy',
}

const PLAINTEXT_ALIASES = new Set(['', 'text', 'plaintext', 'txt', 'plain'])

const CACHE_MAX_SIZE = 50
const htmlCache = new Map<string, string>()

let instance: HighlighterCore | null = null
let initPromise: Promise<HighlighterCore | null> | null = null
let jsEngineUnsupported: boolean | null = null
const pendingLangs = new Map<string, Promise<void>>()

function supportsRegExpIndices(): boolean {
  if (jsEngineUnsupported !== null) return !jsEngineUnsupported
  try {
    // `@shikijs/engine-javascript` relies on RegExp `/d` (`hasIndices`, Chrome 90+).
    // Older Android 11 WebViews (Chrome 83–89) gracefully degrade to escaped plaintext.
    // biome-ignore lint/complexity/useRegexLiterals: runtime probe for RegExp /d flag avoids a parse-time SyntaxError on Chrome 83-89
    new RegExp('a', 'd')
    jsEngineUnsupported = false
    return true
  } catch {
    jsEngineUnsupported = true
    return false
  }
}

function escapeHtml(code: string): string {
  return code
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function renderPlaintextFallbackHtml(code: string, theme: ShikiTheme): string {
  return `<pre class="shiki ${theme}" tabindex="0"><code>${escapeHtml(code)}</code></pre>`
}

function normalizeLanguage(language: string): SupportedLanguage | 'plaintext' {
  const key = (language || '').trim().toLowerCase()
  if (PLAINTEXT_ALIASES.has(key)) return 'plaintext'
  if (key in LANGUAGE_LOADERS) return key as SupportedLanguage
  if (key in LANGUAGE_ALIASES) return LANGUAGE_ALIASES[key]
  return 'plaintext'
}

function cacheKey(code: string, language: string, theme: string): string {
  return `${theme}\0${language}\0${code}`
}

function cacheGet(code: string, language: string, theme: string): string | undefined {
  const key = cacheKey(code, language, theme)
  const cached = htmlCache.get(key)
  if (cached !== undefined) {
    htmlCache.delete(key)
    htmlCache.set(key, cached)
  }
  return cached
}

function cacheSet(code: string, language: string, theme: string, html: string): void {
  const key = cacheKey(code, language, theme)
  htmlCache.delete(key)
  htmlCache.set(key, html)
  if (htmlCache.size > CACHE_MAX_SIZE) {
    const oldest = htmlCache.keys().next().value
    if (oldest !== undefined) htmlCache.delete(oldest)
  }
}

function init(): Promise<HighlighterCore | null> {
  if (instance) return Promise.resolve(instance)
  if (!supportsRegExpIndices()) return Promise.resolve(null)
  if (!initPromise) {
    initPromise = Promise.all([
      import('shiki/themes/one-dark-pro.mjs') as Promise<ThemeModule>,
      import('shiki/themes/one-light.mjs') as Promise<ThemeModule>,
    ])
      .then(([oneDarkPro, oneLight]) =>
        createHighlighterCore({
          themes: [oneDarkPro.default, oneLight.default],
          langs: [],
          engine: createJavaScriptRegexEngine({ forgiving: true, target: 'auto' }),
        })
      )
      .then((h) => {
        instance = h
        return h
      })
      .catch(() => {
        initPromise = null
        return null
      })
  }
  return initPromise
}

function isLangLoaded(h: HighlighterCore, lang: SupportedLanguage): boolean {
  return h.getLoadedLanguages().includes(lang)
}

function resolveLangSync(h: HighlighterCore, language: string): string | null {
  const normalized = normalizeLanguage(language)
  if (normalized === 'plaintext') return 'plaintext'
  if (isLangLoaded(h, normalized)) return normalized
  return null
}

async function ensureLang(h: HighlighterCore, language: string): Promise<string> {
  const normalized = normalizeLanguage(language)
  if (normalized === 'plaintext') return 'plaintext'
  if (isLangLoaded(h, normalized)) return normalized

  if (!pendingLangs.has(normalized)) {
    const loader = LANGUAGE_LOADERS[normalized]
    pendingLangs.set(
      normalized,
      loader()
        .then((mod) => h.loadLanguage(mod.default))
        .catch(() => undefined)
        .finally(() => {
          pendingLangs.delete(normalized)
        })
    )
  }
  await pendingLangs.get(normalized)

  return isLangLoaded(h, normalized) ? normalized : 'plaintext'
}

export async function highlight(code: string, language: string, theme: ShikiTheme): Promise<string> {
  const cached = cacheGet(code, language, theme)
  if (cached !== undefined) return cached

  const h = await init()
  if (!h) {
    const fallback = renderPlaintextFallbackHtml(code, theme)
    cacheSet(code, language, theme, fallback)
    return fallback
  }

  const lang = await ensureLang(h, language)
  try {
    const html = h.codeToHtml(code, { lang, theme })
    cacheSet(code, language, theme, html)
    return html
  } catch {
    const fallback =
      lang !== 'plaintext' ? h.codeToHtml(code, { lang: 'plaintext', theme }) : renderPlaintextFallbackHtml(code, theme)
    cacheSet(code, language, theme, fallback)
    return fallback
  }
}

export function highlightSync(code: string, language: string, theme: ShikiTheme): string | null {
  const cached = cacheGet(code, language, theme)
  if (cached !== undefined) return cached

  if (!instance) return null
  const lang = resolveLangSync(instance, language)
  if (!lang) return null
  try {
    const html = instance.codeToHtml(code, { lang, theme })
    cacheSet(code, language, theme, html)
    return html
  } catch {
    return null
  }
}
