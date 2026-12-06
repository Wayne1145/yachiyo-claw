import { create } from 'zustand'
import { parseThemeManifest, resolveThemeVariables, ThemeManifestError, type ThemeManifest } from '@shared/themes/theme'
import { MOON_PAPER_THEME_ID, moonPaperTheme } from '@/themes/moon-paper'
import { uiStore } from './uiStore'

/**
 * Third-party theme store (renderer side).
 *
 * Installed themes are re-validated on load so a tampered persisted store can never inject an unsafe
 * value. Applying a theme only calls `setProperty` on the whitelisted `--chatbox-*` variables Mantine
 * already reads, and clears them on switch/removal — no code runs, no stylesheet is injected.
 */

const STORAGE_INSTALLED = 'yachiyo:themes:installed:v1'
const STORAGE_ACTIVE = 'yachiyo:themes:active:v1'
/** Old explicit selections of Flow Glass and the implicit default share one identity. */
export const BUILT_IN_LIQUID_GLASS_THEME_ID = 'yachiyo-liquid-glass'

export const BUILT_IN_LIQUID_GLASS_THEME: ThemeManifest = parseThemeManifest({
  schemaVersion: 1,
  id: BUILT_IN_LIQUID_GLASS_THEME_ID,
  name: 'Yachiyo Flow Glass',
  version: '2.0.0',
  author: { name: 'NewDreamStudio' },
  mode: 'both',
  tokens: {
    'tint-primary': '#17181b',
    'tint-secondary': '#4f555c',
    'tint-tertiary': '#747b84',
    'tint-brand': '#007aff',
    'border-primary': '#dfe3e8',
    'border-secondary': '#ebedf0',
    'border-brand': '#007aff',
    'background-primary': '#ffffff',
    'background-primary-hover': '#f8f9fb',
    'background-secondary': 'rgba(246, 247, 249, 0.78)',
    'background-secondary-hover': 'rgba(238, 240, 244, 0.86)',
    'background-tertiary': 'rgba(232, 235, 240, 0.68)',
    'background-tertiary-hover': 'rgba(225, 229, 235, 0.78)',
    'background-brand-primary': '#007aff',
    'background-brand-primary-hover': '#006ee6',
    'background-brand-secondary': 'rgba(0, 122, 255, 0.12)',
    'background-brand-secondary-hover': 'rgba(0, 122, 255, 0.2)',
  },
})

const BUILT_IN_FLOW_GLASS_LIGHT_VARIABLES: Record<string, string> = {
  '--chatbox-tint-primary': '#161f29',
  '--chatbox-tint-secondary': '#485666',
  '--chatbox-tint-tertiary': '#687786',
  '--chatbox-tint-brand': '#007aff',
  '--chatbox-border-primary': 'rgba(20, 32, 48, 0.1)',
  '--chatbox-border-secondary': 'rgba(20, 32, 48, 0.06)',
  '--chatbox-border-brand': '#007aff',
  '--chatbox-background-primary': '#ffffff',
  '--chatbox-background-primary-hover': '#f5f8fc',
  '--chatbox-background-secondary': 'rgba(247, 250, 254, 0.84)',
  '--chatbox-background-secondary-hover': 'rgba(238, 244, 252, 0.9)',
  '--chatbox-background-tertiary': 'rgba(232, 239, 248, 0.78)',
  '--chatbox-background-tertiary-hover': 'rgba(222, 233, 246, 0.88)',
  '--chatbox-background-brand-primary': '#007aff',
  '--chatbox-background-brand-primary-hover': '#006ee6',
  '--chatbox-background-brand-secondary': 'rgba(0, 122, 255, 0.12)',
  '--chatbox-background-brand-secondary-hover': 'rgba(0, 122, 255, 0.2)',
}

const BUILT_IN_FLOW_GLASS_DARK_VARIABLES: Record<string, string> = {
  '--chatbox-tint-primary': '#f3f6fa',
  '--chatbox-tint-secondary': '#b4bec9',
  '--chatbox-tint-tertiary': '#8a96a3',
  '--chatbox-tint-brand': '#0a84ff',
  '--chatbox-border-primary': 'rgba(232, 240, 250, 0.11)',
  '--chatbox-border-secondary': 'rgba(232, 240, 250, 0.07)',
  '--chatbox-border-brand': '#0a84ff',
  '--chatbox-background-primary': '#181d24',
  '--chatbox-background-primary-hover': '#202630',
  '--chatbox-background-secondary': 'rgba(28, 33, 41, 0.82)',
  '--chatbox-background-secondary-hover': 'rgba(38, 44, 54, 0.88)',
  '--chatbox-background-tertiary': 'rgba(42, 49, 60, 0.8)',
  '--chatbox-background-tertiary-hover': 'rgba(52, 60, 72, 0.88)',
  '--chatbox-background-brand-primary': '#0a84ff',
  '--chatbox-background-brand-primary-hover': '#409cff',
  '--chatbox-background-brand-secondary': 'rgba(10, 132, 255, 0.16)',
  '--chatbox-background-brand-secondary-hover': 'rgba(10, 132, 255, 0.24)',
}

export type ActiveAppearanceMaterial = 'flow-glass' | 'moon-paper'

export function resolveThemeColorMeta(appearance: ActiveAppearanceMaterial, scheme: 'light' | 'dark'): string {
  if (appearance === 'moon-paper') return scheme === 'dark' ? '#1d201e' : '#f7f5f0'
  return scheme === 'dark' ? '#0a0f18' : '#ecf1f8'
}

export function resolveSystemBarNavigationColor(appearance: ActiveAppearanceMaterial, scheme: 'light' | 'dark'): string {
  if (appearance === 'moon-paper') return scheme === 'dark' ? '#1D201EF2' : '#F7F5F0F2'
  return scheme === 'dark' ? '#0A0F18F2' : '#ECF1F8F2'
}

function syncThemeColorMeta(appearance: ActiveAppearanceMaterial, scheme: 'light' | 'dark'): void {
  if (typeof document === 'undefined') return
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', resolveThemeColorMeta(appearance, scheme))
}

function isBuiltInThemeId(id: string): boolean {
  return id === BUILT_IN_LIQUID_GLASS_THEME_ID || id === MOON_PAPER_THEME_ID
}

function loadInstalled(): ThemeManifest[] {
  try {
    const raw = localStorage.getItem(STORAGE_INSTALLED)
    if (!raw) return []
    const list = JSON.parse(raw)
    if (!Array.isArray(list)) return []
    const valid: ThemeManifest[] = []
    for (const item of list) {
      try {
        const theme = parseThemeManifest(item)
        if (!isBuiltInThemeId(theme.id)) valid.push(theme)
      } catch {
        // Drop anything that no longer validates rather than trusting persisted bytes.
      }
    }
    return valid
  } catch {
    return []
  }
}

/** Validate against the installed list before applying a persisted material or palette. */
export function loadActiveThemeId(installed: readonly ThemeManifest[]): string | null {
  try {
    const stored = localStorage.getItem(STORAGE_ACTIVE) || null
    if (stored === MOON_PAPER_THEME_ID || installed.some((item) => item.id === stored)) return stored
    if (stored) localStorage.removeItem(STORAGE_ACTIVE)
    return null
  } catch {
    return null
  }
}

function persistInstalled(list: ThemeManifest[]): void {
  try {
    localStorage.setItem(STORAGE_INSTALLED, JSON.stringify(list))
  } catch {
    // Best-effort persistence; an in-memory theme still applies for this session.
  }
}

function persistActive(id: string | null): void {
  try {
    if (id) localStorage.setItem(STORAGE_ACTIVE, id)
    else localStorage.removeItem(STORAGE_ACTIVE)
  } catch {
    // Ignored; see persistInstalled.
  }
}

let appliedVariables = new Set<string>()
function applyVariables(variables: Record<string, string>): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  for (const name of appliedVariables) if (!(name in variables)) root.style.removeProperty(name)
  for (const [name, value] of Object.entries(variables)) root.style.setProperty(name, value)
  appliedVariables = new Set(Object.keys(variables))
}

interface ThemeStoreState {
  installed: ThemeManifest[]
  activeThemeId: string | null
  previewingTheme: ThemeManifest | null
  /** Parses + validates JSON, installs (replacing any same-id theme). Throws on an invalid theme. */
  install(json: unknown): ThemeManifest
  remove(id: string): void
  setActive(id: string | null): void
  preview(json: unknown): ThemeManifest
  clearPreview(): void
}

const initialInstalled = loadInstalled()
const initialActiveThemeId = loadActiveThemeId(initialInstalled)

export const useThemeStore = create<ThemeStoreState>((set, get) => ({
  installed: initialInstalled,
  activeThemeId: initialActiveThemeId,
  previewingTheme: null,
  install(json) {
    const theme = parseThemeManifest(json)
    if (isBuiltInThemeId(theme.id))
      throw new ThemeManifestError('Invalid theme: this id is reserved for a built-in theme.')
    const installed = [...get().installed.filter((existing) => existing.id !== theme.id), theme]
    persistInstalled(installed)
    set({ installed })
    if (get().activeThemeId === theme.id) applyActiveTheme()
    return theme
  },
  remove(id) {
    if (isBuiltInThemeId(id)) return
    const installed = get().installed.filter((existing) => existing.id !== id)
    persistInstalled(installed)
    const activeThemeId = get().activeThemeId === id ? null : get().activeThemeId
    persistActive(activeThemeId)
    const previewingTheme = get().previewingTheme?.id === id ? null : get().previewingTheme
    set({ installed, activeThemeId, previewingTheme })
    applyActiveTheme()
  },
  setActive(id) {
    // The built-in flow-glass theme is the `null` default; its legacy id is accepted as an alias.
    const nextId = id === BUILT_IN_LIQUID_GLASS_THEME_ID ? null : id
    if (nextId && nextId !== MOON_PAPER_THEME_ID && !get().installed.some((existing) => existing.id === nextId)) return
    persistActive(nextId)
    set({ activeThemeId: nextId, previewingTheme: null })
    applyActiveTheme()
  },
  preview(json) {
    const theme = parseThemeManifest(json)
    if (isBuiltInThemeId(theme.id)) throw new ThemeManifestError('Invalid theme: this id is reserved for a built-in theme.')
    set({ previewingTheme: theme })
    applyActiveTheme()
    return theme
  },
  clearPreview() {
    if (!get().previewingTheme) return
    set({ previewingTheme: null })
    applyActiveTheme()
  },
}))

function currentScheme(): 'light' | 'dark' {
  return uiStore.getState().realTheme === 'dark' ? 'dark' : 'light'
}

function hexWithAlpha(color: string, alpha: number): string | undefined {
  const normalized = color.trim()
  const short = /^#([\da-f])([\da-f])([\da-f])$/i.exec(normalized)
  const full = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(normalized)
  const channels = short
    ? short.slice(1).map((channel) => Number.parseInt(`${channel}${channel}`, 16))
    : full
      ? full.slice(1).map((channel) => Number.parseInt(channel, 16))
      : undefined
  return channels ? `rgba(${channels.join(', ')}, ${alpha})` : undefined
}

function resolveAndroidThemeVariables(theme: ThemeManifest): Record<string, string> {
  const variables = resolveThemeVariables(theme, currentScheme())
  const brand = variables['--chatbox-tint-brand']
  if (!brand) return variables

  // tint-brand is the convenient minimum theme token. Keep Mantine controls and shell accents in
  // the same family unless the author supplied more specific brand tokens.
  variables['--chatbox-border-brand'] ??= brand
  variables['--chatbox-background-brand-primary'] ??= brand
  variables['--chatbox-background-brand-primary-hover'] ??= brand
  const secondary = hexWithAlpha(brand, 0.14)
  const secondaryHover = hexWithAlpha(brand, 0.22)
  if (secondary) variables['--chatbox-background-brand-secondary'] ??= secondary
  if (secondaryHover) variables['--chatbox-background-brand-secondary-hover'] ??= secondaryHover
  return variables
}

/**
 * Imported palettes retain the Flow Glass base that their public colour contract was designed for.
 * Previewing one temporarily changes the material and clearPreview restores the selected built-in.
 */
export function applyActiveTheme(): void {
  const { activeThemeId, installed, previewingTheme } = useThemeStore.getState()
  const installedTheme = activeThemeId ? installed.find((existing) => existing.id === activeThemeId) : undefined
  const selectedTheme = previewingTheme ?? installedTheme
  const scheme = currentScheme()
  const moonPaper = activeThemeId === MOON_PAPER_THEME_ID && !previewingTheme
  const appearance: ActiveAppearanceMaterial = moonPaper ? 'moon-paper' : 'flow-glass'
  if (typeof document !== 'undefined') document.documentElement.dataset.yachiyoAppearance = appearance
  syncThemeColorMeta(appearance, scheme)
  if (moonPaper) {
    applyVariables(resolveThemeVariables(moonPaperTheme, scheme))
    return
  }
  const themeSupportsScheme = selectedTheme?.mode === 'both' || selectedTheme?.mode === scheme
  const selectedVariables =
    selectedTheme && !isBuiltInThemeId(selectedTheme.id) && themeSupportsScheme
      ? resolveAndroidThemeVariables(selectedTheme)
      : {}
  applyVariables({
    ...(scheme === 'dark' ? BUILT_IN_FLOW_GLASS_DARK_VARIABLES : BUILT_IN_FLOW_GLASS_LIGHT_VARIABLES),
    ...selectedVariables,
  })
}

let initialized = false
/** Idempotent startup hook: apply the active theme and re-apply whenever the light/dark scheme flips. */
export function initThemeApplication(): void {
  if (initialized) return
  initialized = true
  applyActiveTheme()
  let lastScheme = currentScheme()
  uiStore.subscribe((state) => {
    const scheme = state.realTheme === 'dark' ? 'dark' : 'light'
    if (scheme !== lastScheme) {
      lastScheme = scheme
      applyActiveTheme()
    }
  })
}
