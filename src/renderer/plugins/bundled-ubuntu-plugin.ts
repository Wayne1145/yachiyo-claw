import { isPluginCapabilityImplemented, isTrustedUbuntuPlugin } from '@shared/plugins/device-policy'
import type { PluginGrant } from '@shared/plugins/grants'
import { parsePluginMarketplaceCatalog, type PluginMarketplaceEntry } from '@shared/plugins/marketplace'
import platform from '@/platform'
import marketplaceIndex from '../../../plugin-marketplace/index.json'
import bundledUbuntuZipUrl from '../../../plugin-marketplace/packages/ubuntu-runtime-1.0.1.zip?url'
import { localforagePluginRegistry, pluginGrantStore } from './capacitor-stores'
import type { InstalledPluginRecord, PluginInstaller } from './installer'
import { isPluginFeatureEnabled, pluginInstaller, usePluginStore } from './plugin-manager'

/**
 * First-launch preinstaller for the signed official `ubuntu-runtime` plugin.
 *
 * Security & UX invariants:
 * - Installs strictly through `PluginInstaller.install` (full SHA-256 + ECDSA P-256 verification
 *   against pinned official keys + archive guard + manifest + per-file SHA-256 verification).
 * - Never auto-downloads or auto-installs the Ubuntu 24.04 rootfs image (`installUbuntu()` is
 *   strictly manual user-triggered from Settings → Developer Environment or the plugin view).
 * - Persists a `localStorage` idempotency marker after a successful seed so if the user explicitly
 *   uninstalls the plugin later, subsequent launches never force-reinstall it.
 */

export const BUNDLED_UBUNTU_PLUGIN_ID = 'ubuntu-runtime'
export const PREINSTALLED_UBUNTU_PLUGIN_MARKER_KEY = 'yachiyo:preinstalled-ubuntu-plugin-v1'

export type PreinstallUbuntuPluginResult =
  | { status: 'disabled' }
  | { status: 'already_seeded'; version: string }
  | { status: 'already_installed'; record: InstalledPluginRecord }
  | { status: 'installed'; record: InstalledPluginRecord }

export interface PreinstallUbuntuPluginOptions {
  isFeatureEnabled?: () => boolean
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
  registry?: Pick<typeof localforagePluginRegistry, 'get'>
  installer?: Pick<PluginInstaller, 'install' | 'uninstall'>
  grantStore?: Pick<typeof pluginGrantStore, 'put' | 'removeAll'>
  readPackageBytes?: () => Promise<Uint8Array>
  getAppVersion?: () => Promise<string | undefined>
  onInstalled?: () => Promise<void>
}

let inFlightDefaultPreinstall: Promise<PreinstallUbuntuPluginResult> | null = null

export function getBundledUbuntuPluginCatalogEntry(): PluginMarketplaceEntry {
  const catalog = parsePluginMarketplaceCatalog(marketplaceIndex)
  const entry = catalog.plugins.find((plugin) => plugin.id === BUNDLED_UBUNTU_PLUGIN_ID)
  if (!entry) {
    throw new Error('bundled_ubuntu_plugin_catalog_entry_missing')
  }
  return entry
}

function decodeDataUrlBytes(url: string): Uint8Array | null {
  const match = /^data:[^;,]+;base64,(.+)$/i.exec(url)
  if (!match) return null
  const binary = atob(match[1])
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

async function defaultReadPackageBytes(): Promise<Uint8Array> {
  const decoded = decodeDataUrlBytes(bundledUbuntuZipUrl)
  if (decoded) return decoded
  const response = await fetch(bundledUbuntuZipUrl)
  if (!response.ok) {
    throw new Error(`bundled_ubuntu_plugin_fetch_failed_${response.status}`)
  }
  return new Uint8Array(await response.arrayBuffer())
}

function resolveDefaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage
    }
  } catch {
    // Restricted storage contexts skip marker persistence gracefully.
  }
  return null
}

function readMarker(storage: Pick<Storage, 'getItem' | 'setItem'> | null): string | null {
  if (!storage) return null
  try {
    const value = storage.getItem(PREINSTALLED_UBUNTU_PLUGIN_MARKER_KEY)
    return value && value.trim().length > 0 ? value : null
  } catch {
    return null
  }
}

function writeMarker(storage: Pick<Storage, 'getItem' | 'setItem'> | null, version: string): void {
  if (!storage) return
  try {
    storage.setItem(PREINSTALLED_UBUNTU_PLUGIN_MARKER_KEY, version)
  } catch {
    // Ignore quota or privacy-mode storage errors after install already committed.
  }
}

async function resolveDefaultAppVersion(): Promise<string | undefined> {
  try {
    const version = await platform.getVersion()
    return typeof version === 'string' && /^\d+\.\d+\.\d+/.test(version.trim()) ? version.trim() : undefined
  } catch {
    return undefined
  }
}

async function runPreinstall(options: PreinstallUbuntuPluginOptions): Promise<PreinstallUbuntuPluginResult> {
  const featureEnabled = options.isFeatureEnabled ?? isPluginFeatureEnabled
  if (!featureEnabled()) {
    return { status: 'disabled' }
  }

  const storage = options.storage !== undefined ? options.storage : resolveDefaultStorage()
  const existingMarker = readMarker(storage)
  if (existingMarker) {
    return { status: 'already_seeded', version: existingMarker }
  }

  const registry = options.registry ?? localforagePluginRegistry
  const existing = await registry.get(BUNDLED_UBUNTU_PLUGIN_ID)
  if (existing) {
    writeMarker(storage, existing.manifest.version)
    return { status: 'already_installed', record: existing }
  }

  const entry = getBundledUbuntuPluginCatalogEntry()
  const readBytes = options.readPackageBytes ?? defaultReadPackageBytes
  const installer = options.installer ?? pluginInstaller
  const grantStore = options.grantStore ?? pluginGrantStore
  const getAppVersion = options.getAppVersion ?? resolveDefaultAppVersion
  const onInstalled = options.onInstalled ?? (() => usePluginStore.getState().refresh())

  const [packageBytes, appVersion] = await Promise.all([readBytes(), getAppVersion()])

  const record = await installer.install({
    packageBytes,
    source: 'marketplace',
    expectedSha256: entry.sha256,
    signature: entry.signature,
    appVersion,
    updateSource: { kind: 'marketplace', url: entry.packageUrl },
  })

  if (record.manifest.id !== BUNDLED_UBUNTU_PLUGIN_ID || !record.signatureVerified || !isTrustedUbuntuPlugin(record)) {
    await installer.uninstall(record.manifest.id).catch(() => undefined)
    throw new Error('bundled_ubuntu_plugin_untrusted')
  }

  const now = Date.now()
  const boundSha = record.manifest.entrySha256 ?? record.packageSha256
  try {
    await grantStore.removeAll(record.manifest.id)
    for (const capability of record.manifest.capabilities) {
      // Never auto-grant privileged device control; allow only verified, implemented non-device capabilities.
      const canGrant =
        capability.name !== 'device' &&
        (capability.name !== 'linux-runtime' || isTrustedUbuntuPlugin(record)) &&
        isPluginCapabilityImplemented(capability.name)
      const grant: PluginGrant = {
        schemaVersion: 1,
        pluginId: record.manifest.id,
        capability: capability.name,
        state: canGrant ? 'granted' : 'denied',
        boundEntrySha256: boundSha,
        decidedAt: now,
        expiresAt: null,
        ...(capability.name === 'network' && capability.domains ? { domains: capability.domains } : {}),
      }
      await grantStore.put(grant)
    }
  } catch (error) {
    await installer.uninstall(record.manifest.id).catch(() => undefined)
    await grantStore.removeAll(record.manifest.id).catch(() => undefined)
    throw error
  }

  writeMarker(storage, record.manifest.version)
  await onInstalled().catch(() => undefined)
  return { status: 'installed', record }
}

/**
 * Ensures the signed official `ubuntu-runtime` plugin is preinstalled once on first launch.
 * Never triggers Ubuntu rootfs download (`installUbuntu()` remains strictly manual).
 */
export function ensurePreinstalledUbuntuPlugin(
  options?: PreinstallUbuntuPluginOptions,
): Promise<PreinstallUbuntuPluginResult> {
  if (options) {
    return runPreinstall(options)
  }
  if (!inFlightDefaultPreinstall) {
    inFlightDefaultPreinstall = runPreinstall({}).finally(() => {
      inFlightDefaultPreinstall = null
    })
  }
  return inFlightDefaultPreinstall
}
