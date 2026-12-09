import { readFile } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isTrustedUbuntuPlugin } from '@shared/plugins/device-policy'
import type { PluginGrant } from '@shared/plugins/grants'
import {
  type InstalledPluginRecord,
  type PluginFileStore,
  PluginInstaller,
  type PluginRegistryStore,
} from './installer'

const mocks = vi.hoisted(() => ({
  installUbuntu: vi.fn(),
}))

vi.mock('@/platform/native/yachiyo_sandbox', () => ({
  yachiyoSandboxNative: {
    installUbuntu: mocks.installUbuntu,
  },
}))

import {
  BUNDLED_UBUNTU_PLUGIN_ID,
  ensurePreinstalledUbuntuPlugin,
  getBundledUbuntuPluginCatalogEntry,
  PREINSTALLED_UBUNTU_PLUGIN_MARKER_KEY,
} from './bundled-ubuntu-plugin'

function createMemoryFileStore(): PluginFileStore {
  const files = new Map<string, Uint8Array>()
  const norm = (value: string) => value.replace(/^\/+|\/+$/g, '')
  return {
    async writeFile(path, bytes) {
      files.set(norm(path), new Uint8Array(bytes))
    },
    async readFile(path) {
      const value = files.get(norm(path))
      if (!value) throw new Error(`missing:${path}`)
      return new Uint8Array(value)
    },
    async rename(from, to) {
      const srcPrefix = `${norm(from)}/`
      const dstPrefix = `${norm(to)}/`
      for (const key of [...files.keys()]) {
        if (key === norm(to) || key.startsWith(dstPrefix)) files.delete(key)
      }
      for (const [key, value] of [...files.entries()]) {
        if (key.startsWith(srcPrefix)) {
          files.delete(key)
          files.set(`${dstPrefix}${key.slice(srcPrefix.length)}`, value)
        }
      }
    },
    async removeDir(path) {
      const prefix = `${norm(path)}/`
      for (const key of [...files.keys()]) {
        if (key === norm(path) || key.startsWith(prefix)) files.delete(key)
      }
    },
    async exists(path) {
      const target = norm(path)
      const prefix = `${target}/`
      for (const key of files.keys()) {
        if (key === target || key.startsWith(prefix)) return true
      }
      return false
    },
    async listDirectories(path) {
      const target = norm(path)
      const prefix = target ? `${target}/` : ''
      const dirs = new Set<string>()
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        const slash = rest.indexOf('/')
        if (slash > 0) dirs.add(rest.slice(0, slash))
      }
      return [...dirs]
    },
  }
}

function createMemoryRegistry(): PluginRegistryStore & { records: Map<string, InstalledPluginRecord> } {
  const records = new Map<string, InstalledPluginRecord>()
  return {
    records,
    async get(pluginId) {
      return records.get(pluginId) ?? null
    },
    async put(record) {
      records.set(record.manifest.id, record)
    },
    async remove(pluginId) {
      records.delete(pluginId)
    },
    async list() {
      return [...records.values()]
    },
  }
}

function createMemoryGrantStore() {
  const grants = new Map<string, PluginGrant>()
  return {
    grants,
    async put(grant: PluginGrant) {
      grants.set(`${grant.pluginId}:${grant.capability}`, grant)
    },
    async removeAll(pluginId: string) {
      for (const key of [...grants.keys()]) {
        if (key.startsWith(`${pluginId}:`)) grants.delete(key)
      }
    },
  }
}

function createMemoryStorage(): Pick<Storage, 'getItem' | 'setItem'> & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem(key: string) {
      return data.get(key) ?? null
    },
    setItem(key: string, value: string) {
      data.set(key, value)
    },
  }
}

async function readRealBundledUbuntuZip(): Promise<Uint8Array> {
  const entry = getBundledUbuntuPluginCatalogEntry()
  return new Uint8Array(await readFile(`plugin-marketplace/packages/${entry.id}-${entry.version}.zip`))
}

afterEach(() => {
  mocks.installUbuntu.mockReset()
})

describe('ensurePreinstalledUbuntuPlugin', () => {
  it('installs the signed official ubuntu-runtime package via real P-256 verification without auto-downloading rootfs', async () => {
    const fileStore = createMemoryFileStore()
    const registry = createMemoryRegistry()
    const installer = new PluginInstaller(fileStore, registry)
    const grantStore = createMemoryGrantStore()
    const storage = createMemoryStorage()
    const onInstalled = vi.fn().mockResolvedValue(undefined)

    const result = await ensurePreinstalledUbuntuPlugin({
      isFeatureEnabled: () => true,
      storage,
      registry,
      installer,
      grantStore,
      readPackageBytes: readRealBundledUbuntuZip,
      getAppVersion: async () => '0.0.33',
      onInstalled,
    })

    expect(result.status).toBe('installed')
    if (result.status !== 'installed') throw new Error('expected installed')
    expect(result.record.manifest.id).toBe(BUNDLED_UBUNTU_PLUGIN_ID)
    expect(result.record.signatureVerified).toBe(true)
    expect(result.record.deviceGrantAllowed).toBe(true)
    expect(isTrustedUbuntuPlugin(result.record)).toBe(true)
    expect(registry.records.has(BUNDLED_UBUNTU_PLUGIN_ID)).toBe(true)
    expect(storage.data.get(PREINSTALLED_UBUNTU_PLUGIN_MARKER_KEY)).toBe(result.record.manifest.version)

    expect(grantStore.grants.get('ubuntu-runtime:ui')?.state).toBe('granted')
    expect(grantStore.grants.get('ubuntu-runtime:tools')?.state).toBe('granted')
    expect(grantStore.grants.get('ubuntu-runtime:linux-runtime')?.state).toBe('granted')
    expect(grantStore.grants.has('ubuntu-runtime:device')).toBe(false)
    expect(onInstalled).toHaveBeenCalledTimes(1)
    expect(mocks.installUbuntu).not.toHaveBeenCalled()
  })

  it('respects user uninstall and does not force-reinstall once the marker is set', async () => {
    const fileStore = createMemoryFileStore()
    const registry = createMemoryRegistry()
    const installer = new PluginInstaller(fileStore, registry)
    const grantStore = createMemoryGrantStore()
    const storage = createMemoryStorage()
    const readPackageBytes = vi.fn(readRealBundledUbuntuZip)

    const first = await ensurePreinstalledUbuntuPlugin({
      isFeatureEnabled: () => true,
      storage,
      registry,
      installer,
      grantStore,
      readPackageBytes,
      getAppVersion: async () => '0.0.33',
      onInstalled: async () => undefined,
    })
    expect(first.status).toBe('installed')

    // User uninstalls the plugin manually while the one-time preinstall marker remains.
    await installer.uninstall(BUNDLED_UBUNTU_PLUGIN_ID)
    await grantStore.removeAll(BUNDLED_UBUNTU_PLUGIN_ID)
    expect(registry.records.has(BUNDLED_UBUNTU_PLUGIN_ID)).toBe(false)

    const second = await ensurePreinstalledUbuntuPlugin({
      isFeatureEnabled: () => true,
      storage,
      registry,
      installer,
      grantStore,
      readPackageBytes,
      getAppVersion: async () => '0.0.33',
      onInstalled: async () => undefined,
    })
    expect(second.status).toBe('already_seeded')
    expect(registry.records.has(BUNDLED_UBUNTU_PLUGIN_ID)).toBe(false)
    expect(readPackageBytes).toHaveBeenCalledTimes(1)
    expect(mocks.installUbuntu).not.toHaveBeenCalled()
  })

  it('rejects tampered bytes through real digest/signature verification and leaves marker unset', async () => {
    const fileStore = createMemoryFileStore()
    const registry = createMemoryRegistry()
    const installer = new PluginInstaller(fileStore, registry)
    const grantStore = createMemoryGrantStore()
    const storage = createMemoryStorage()
    const realBytes = await readRealBundledUbuntuZip()
    const tampered = new Uint8Array(realBytes)
    tampered[tampered.length - 1] ^= 0xff

    await expect(
      ensurePreinstalledUbuntuPlugin({
        isFeatureEnabled: () => true,
        storage,
        registry,
        installer,
        grantStore,
        readPackageBytes: async () => tampered,
        getAppVersion: async () => '0.0.33',
        onInstalled: async () => undefined,
      })
    ).rejects.toThrow()

    expect(registry.records.size).toBe(0)
    expect(grantStore.grants.size).toBe(0)
    expect(storage.data.has(PREINSTALLED_UBUNTU_PLUGIN_MARKER_KEY)).toBe(false)
    expect(mocks.installUbuntu).not.toHaveBeenCalled()
  })

  it('skips silently when the plugins feature is disabled', async () => {
    const storage = createMemoryStorage()
    const readPackageBytes = vi.fn(readRealBundledUbuntuZip)

    const result = await ensurePreinstalledUbuntuPlugin({
      isFeatureEnabled: () => false,
      storage,
      readPackageBytes,
    })

    expect(result).toEqual({ status: 'disabled' })
    expect(readPackageBytes).not.toHaveBeenCalled()
    expect(storage.data.size).toBe(0)
  })

  it('serializes preinstall against concurrent cleanupAbandonedCode on the shared installer', async () => {
    const fileStore = createMemoryFileStore()
    const registry = createMemoryRegistry()
    const sharedInstaller = new PluginInstaller(fileStore, registry)
    const grantStore = createMemoryGrantStore()
    const storage = createMemoryStorage()

    const [, preinstallResult] = await Promise.all([
      sharedInstaller.cleanupAbandonedCode(),
      ensurePreinstalledUbuntuPlugin({
        isFeatureEnabled: () => true,
        storage,
        registry,
        installer: sharedInstaller,
        grantStore,
        readPackageBytes: readRealBundledUbuntuZip,
        getAppVersion: async () => '0.0.33',
        onInstalled: async () => undefined,
      }),
    ])

    await sharedInstaller.cleanupAbandonedCode()
    expect(preinstallResult.status).toBe('installed')
    if (preinstallResult.status !== 'installed') throw new Error('expected installed')
    const installDir = preinstallResult.record.installDir
    if (!installDir) throw new Error('expected installDir')
    expect(await fileStore.exists(installDir)).toBe(true)
    expect(await fileStore.exists(`${installDir}/main.js`)).toBe(true)
    expect(mocks.installUbuntu).not.toHaveBeenCalled()
  })
})
