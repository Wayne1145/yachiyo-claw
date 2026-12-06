import { useLocation } from '@tanstack/react-router'
import { useEffect } from 'react'
import { normalizeAndroidShellPathname } from '@/mobile/android-app-shell'
import { router } from '@/router'

export interface SettingsReturnLocation {
  pathname: string
  search: Record<string, unknown>
}

let lastNonSettingsLocation: SettingsReturnLocation | null = null

function isSettingsOrAboutPath(pathname: string): boolean {
  const normalized = normalizeAndroidShellPathname(pathname)
  return normalized === '/settings' || normalized.startsWith('/settings/') || normalized === '/about'
}

function sanitizeReturnSearch(search: unknown): Record<string, unknown> {
  if (!search || typeof search !== 'object') return {}
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(search as Record<string, unknown>)) {
    if (key === 'settings') continue
    next[key] = value
  }
  return next
}

export function rememberSettingsReturnLocation(pathname: string, search?: unknown): void {
  const normalized = normalizeAndroidShellPathname(pathname)
  if (isSettingsOrAboutPath(normalized)) return
  lastNonSettingsLocation = {
    pathname: normalized,
    search: sanitizeReturnSearch(search),
  }
}

export function getLastNonSettingsLocation(): SettingsReturnLocation | null {
  return lastNonSettingsLocation
}

export function resetLastNonSettingsLocation(): void {
  lastNonSettingsLocation = null
}

function parseQueryString(query: string): Record<string, unknown> {
  if (!query) return {}
  const params = new URLSearchParams(query)
  const search: Record<string, unknown> = {}
  for (const [key, value] of params.entries()) {
    if (key === 'settings') continue
    if (value === 'true') search[key] = true
    else if (value === 'false') search[key] = false
    else search[key] = value
  }
  return search
}

export function parseSettingsTarget(rawPath = ''): { pathname: string; search: Record<string, unknown> } {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed === '/') return { pathname: '/settings', search: {} }
  const withoutHash = trimmed.split('#', 1)[0] || ''
  const queryIndex = withoutHash.indexOf('?')
  const pathPart = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash
  const queryPart = queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : ''
  const search = parseQueryString(queryPart)

  let normalizedPath = pathPart.startsWith('/') ? pathPart : `/${pathPart}`
  if (normalizedPath === '/settings' || normalizedPath.startsWith('/settings/')) {
    normalizedPath = normalizeAndroidShellPathname(normalizedPath)
  } else {
    normalizedPath = normalizeAndroidShellPathname(`/settings${normalizedPath === '/' ? '' : normalizedPath}`)
  }

  // Legacy Chatbox AI provider links should land on the provider list instead of a dead-end "Provider not found" page.
  if (normalizedPath === '/settings/provider/chatbox-ai' || normalizedPath.startsWith('/settings/provider/chatbox-ai/')) {
    return { pathname: '/settings/provider', search: {} }
  }

  return { pathname: normalizedPath, search }
}

/** Keep existing settings links working while all pages use the main route tree. */
export default function SettingsModal() {
  const { pathname, search } = useLocation()
  const legacyPath = (search as { settings?: string }).settings

  useEffect(() => {
    rememberSettingsReturnLocation(pathname, search)
  }, [pathname, search])

  useEffect(() => {
    if (!legacyPath) return
    const target = /^\/settings(?:\/|\?|$)/.test(legacyPath.trim())
      ? parseSettingsTarget(legacyPath)
      : { pathname: '/settings', search: {} }
    void router.navigate({ to: target.pathname as '/settings', search: target.search as never, replace: true })
  }, [legacyPath])

  return null
}

export function navigateToSettings(path = '') {
  const currentLocation = router.state?.location
  if (currentLocation?.pathname) {
    rememberSettingsReturnLocation(currentLocation.pathname, currentLocation.search)
  }
  const target = parseSettingsTarget(path)
  void router.navigate({ to: target.pathname as '/settings', search: target.search as never })
}
