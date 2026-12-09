import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginGrant } from '@shared/plugins/grants'

const mocks = vi.hoisted(() => ({ stores: new Map<string, Map<string, unknown>>() }))

function getMockStore(storeName: string): Map<string, unknown> {
  let values = mocks.stores.get(storeName)
  if (!values) {
    values = new Map<string, unknown>()
    mocks.stores.set(storeName, values)
  }
  return values
}

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true } }))
vi.mock('@capacitor/filesystem', () => ({ Directory: { Data: 'DATA' }, Filesystem: {} }))
vi.mock('@/platform/native/yachiyo_secure_storage', () => ({
  encryptMobileProtectedValue: async (plaintext: string, context?: string) =>
    `secure:v2:${encodeURIComponent(context ?? '')}:${plaintext}`,
  decryptMobileProtectedValue: async (envelope: string, context?: string) => {
    const prefix = `secure:v2:${encodeURIComponent(context ?? '')}:`
    if (!envelope.startsWith(prefix)) throw new Error('context_mismatch')
    return envelope.slice(prefix.length)
  },
  isYachiyoSecureStorageEnvelope: (value: unknown) => typeof value === 'string' && value.startsWith('secure:'),
  yachiyoSecureStorageEnvelopeVersion: (value: unknown) =>
    typeof value === 'string' && value.startsWith('secure:v1:') ? 1 : 2,
}))
vi.mock('localforage', () => ({
  default: {
    createInstance: (options?: { storeName?: string }) => {
      const values = getMockStore(options?.storeName ?? 'default')
      return {
        getItem: async (key: string) => values.get(key) ?? null,
        setItem: async (key: string, value: unknown) => {
          values.set(key, value)
          return value
        },
        removeItem: async (key: string) => values.delete(key),
        keys: async () => [...values.keys()],
        iterate: async () => undefined,
      }
    },
  },
}))

import { pluginDataStore, pluginGrantStore } from './capacitor-stores'

const grant: PluginGrant = {
  schemaVersion: 1,
  pluginId: 'demo',
  capability: 'storage',
  state: 'granted',
  boundEntrySha256: 'a'.repeat(64),
  decidedAt: 1,
  expiresAt: null,
}

describe('Android plugin grant persistence', () => {
  beforeEach(() => mocks.stores.forEach((store) => store.clear()))

  it('persists only a Keystore envelope and reads the validated grant back', async () => {
    await pluginGrantStore.put(grant)
    const raw = getMockStore('plugin-grants').get('demo:storage')
    expect(raw).toBe(`secure:v2:plugin-grant%2Fv2%2Fdemo%2Fstorage:${JSON.stringify(grant)}`)
    await expect(pluginGrantStore.get('demo', 'storage')).resolves.toEqual(grant)
  })

  it('migrates a valid legacy record and fails closed for corrupt data', async () => {
    const grantStore = getMockStore('plugin-grants')
    grantStore.set('demo:storage', grant)
    await expect(pluginGrantStore.get('demo', 'storage')).resolves.toEqual(grant)
    expect(grantStore.get('demo:storage')).toBe(
      `secure:v2:plugin-grant%2Fv2%2Fdemo%2Fstorage:${JSON.stringify(grant)}`
    )
    grantStore.set('demo:storage', 'plaintext-corrupt')
    await expect(pluginGrantStore.get('demo', 'storage')).resolves.toBeNull()
    expect(grantStore.has('demo:storage')).toBe(false)
  })

  it('rejects an encrypted grant moved to another plugin or capability key', async () => {
    const grantStore = getMockStore('plugin-grants')
    await pluginGrantStore.put(grant)
    const envelope = grantStore.get('demo:storage')
    grantStore.set('other:storage', envelope)
    await expect(pluginGrantStore.get('other', 'storage')).resolves.toBeNull()
    expect(grantStore.has('other:storage')).toBe(false)
  })
})

describe('Android plugin data persistence', () => {
  beforeEach(() => mocks.stores.forEach((store) => store.clear()))

  it('encrypts plugin values and accounts quota bytes from plaintext', async () => {
    const dataStore = getMockStore('plugin-data')
    await pluginDataStore.set('plugin:demo:token', 'secret-token')
    expect(dataStore.get('plugin:demo:token')).toEqual({
      schemaVersion: 2,
      envelope: 'secure:v2:plugin-data%2Fv2%2Fplugin%253Ademo%253Atoken:secret-token',
    })
    await expect(pluginDataStore.get('plugin:demo:token')).resolves.toBe('secret-token')
    await expect(pluginDataStore.usedBytes('plugin:demo:')).resolves.toBe(
      new TextEncoder().encode('secret-token').byteLength
    )
  })

  it('migrates legacy plaintext data into a protected envelope', async () => {
    const dataStore = getMockStore('plugin-data')
    dataStore.set('plugin:demo:value', 'legacy')
    await expect(pluginDataStore.get('plugin:demo:value')).resolves.toBe('legacy')
    expect(dataStore.get('plugin:demo:value')).toEqual({
      schemaVersion: 2,
      envelope: 'secure:v2:plugin-data%2Fv2%2Fplugin%253Ademo%253Avalue:legacy',
    })
  })

  it('rejects a protected value copied to another plugin storage key', async () => {
    const dataStore = getMockStore('plugin-data')
    await pluginDataStore.set('plugin:demo:token', 'secret-token')
    dataStore.set('plugin:other:token', dataStore.get('plugin:demo:token'))

    await expect(pluginDataStore.get('plugin:other:token')).resolves.toBeNull()
    expect(dataStore.has('plugin:other:token')).toBe(false)
  })
})
