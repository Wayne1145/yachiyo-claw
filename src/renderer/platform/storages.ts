import { CapacitorSQLite, SQLiteConnection, type SQLiteDBConnection } from '@capacitor-community/sqlite'
import { StorageKey } from '@/storage'
import { createLazyLocalforageInstance } from '@/storage/lazy-localforage'
import platform from '.'
import type { Storage } from './interfaces'
import {
  decryptMobileSettings,
  encryptMobileSettings,
  hasYachiyoSecureStoragePrefix,
  isYachiyoSecureStorageEnvelope,
} from './native/yachiyo_secure_storage'

const PROTECTED_MOBILE_SETTINGS_ERROR_MESSAGE = 'Unable to read protected mobile settings.'

/**
 * Signals that only the encrypted mobile settings row is unreadable. The error deliberately
 * carries no cause so native Keystore details and protected values cannot escape this boundary.
 */
export class ProtectedMobileSettingsError extends Error {
  constructor() {
    super(PROTECTED_MOBILE_SETTINGS_ERROR_MESSAGE)
    this.name = 'ProtectedMobileSettingsError'
  }
}

export function isProtectedMobileSettingsError(error: unknown): error is ProtectedMobileSettingsError {
  return error instanceof ProtectedMobileSettingsError
}

export class LocalStorage implements Storage {
  // 使用LocalStorage存储的最后一个版本是ConfigVersion=6，当时只有这些key
  validStorageKeys: string[] = [
    StorageKey.ConfigVersion,
    StorageKey.Configs,
    StorageKey.Settings,
    StorageKey.MyCopilots,
    StorageKey.ChatSessions,
  ]

  public getStorageType(): string {
    return 'LOCAL_STORAGE'
  }

  public async setStoreValue(key: string, value: any) {
    // 为什么序列化成 JSON？
    // 因为 IndexedDB 作为底层驱动时，可以直接存储对象，但是如果对象中包含函数或引用，将会直接报错
    localStorage.setItem(key, JSON.stringify(value))
  }
  public async getStoreValue(key: string) {
    const json = localStorage.getItem(key)
    return json ? JSON.parse(json) : null
  }
  public async delStoreValue(key: string) {
    return localStorage.removeItem(key)
  }
  public async getAllStoreValues(): Promise<{ [key: string]: any }> {
    const ret: { [key: string]: any } = {}

    // 仅返回有效的key
    for (const key of this.validStorageKeys) {
      const val = localStorage.getItem(key)
      if (val) {
        try {
          ret[key] = JSON.parse(val)
        } catch (error) {
          console.error(`Failed to parse stored value for key "${key}":`, error)
        }
      }
    }

    return ret
  }
  public async getAllStoreKeys(): Promise<string[]> {
    // 仅返回有效的key
    return Object.keys(localStorage).filter((k) => this.validStorageKeys.includes(k))
  }
  public async setAllStoreValues(data: { [key: string]: any }): Promise<void> {
    for (const [key, value] of Object.entries(data)) {
      await this.setStoreValue(key, value)
    }
  }
}

class SQLiteStorage {
  private sqlite: SQLiteConnection
  private database!: SQLiteDBConnection
  private initializePromise: Promise<void> | null = null

  constructor() {
    this.sqlite = new SQLiteConnection(CapacitorSQLite)
  }

  // 创建并打开数据库
  private async initialize(): Promise<void> {
    try {
      // reload的时候会报connection already open错误，所以先等待关闭再重新创建连接
      try {
        await this.sqlite.closeConnection('chatbox.db', false)
      } catch {
        // Connection may not exist on cold start; safe to ignore.
      }
      this.database = await this.sqlite.createConnection('chatbox.db', false, 'no-encryption', 1, false)

      // 创建表
      const createTable = `
                CREATE TABLE IF NOT EXISTS key_value (
                    key TEXT PRIMARY KEY NOT NULL,
                    value TEXT
                );
            `
      await this.database.open()
      await this.database.execute(createTable)
    } catch (error) {
      this.initializePromise = null
      console.error('Failed to initialize database', error)
      throw error
    }
  }

  // 确保数据库初始化完成
  private async ensureInitialized(): Promise<void> {
    if (!this.initializePromise) {
      this.initializePromise = this.initialize()
    }
    await this.initializePromise
  }

  // 插入或更新数据
  async setItem(key: string, value: string): Promise<void> {
    await this.ensureInitialized()

    try {
      const query = `
          INSERT OR REPLACE INTO key_value (key, value)
          VALUES (?, ?);
        `
      await this.database.run(query, [key, value])
    } catch (error) {
      console.error('Failed to set value', error)
      throw error
    }
  }

  // 获取值
  async getItem(key: string): Promise<string | null> {
    await this.ensureInitialized()

    try {
      const query = `
          SELECT value FROM key_value
          WHERE key = ?;
        `
      const result = await this.database.query(query, [key])
      return result.values?.[0]?.value || null
    } catch (error) {
      console.error('Failed to get value', error)
      throw error
    }
  }

  // 删除值
  async removeItem(key: string): Promise<void> {
    await this.ensureInitialized()

    try {
      const query = `
          DELETE FROM key_value
          WHERE key = ?;
        `
      await this.database.run(query, [key])
    } catch (error) {
      console.error('Failed to delete value', error)
      throw error
    }
  }

  // 获取所有键值对
  async getAllItems(): Promise<{ [key: string]: any }> {
    await this.ensureInitialized()

    try {
      const query = `
            SELECT * FROM key_value;
          `
      const result = await this.database.query(query)
      // 将结果转换为 { [key: string]: value } 格式
      const keyValueObject: { [key: string]: any } = {}
      if (result.values && result.values.length > 0) {
        result.values.forEach((row) => {
          keyValueObject[row.key] = row.value
        })
      }
      return keyValueObject
    } catch (error) {
      console.error('Failed to get all values', error)
      throw error
    }
  }

  // 获取所有键
  async getAllKeys(): Promise<string[]> {
    await this.ensureInitialized()

    try {
      const query = `
            SELECT key FROM key_value;
          `
      const result = await this.database.query(query)
      // 提取所有key
      const keys: string[] = []
      if (result.values && result.values.length > 0) {
        result.values.forEach((row) => {
          keys.push(row.key)
        })
      }
      return keys
    } catch (error) {
      console.error('Failed to get all keys', error)
      throw error
    }
  }

  // 关闭数据库
  async closeDatabase(): Promise<void> {
    await this.ensureInitialized()

    if (this.database) {
      await this.database.close()
    }
  }
}

export class MobileSQLiteStorage implements Storage {
  public getStorageType(): string {
    return 'MOBILE_SQLITE'
  }
  private sqliteStorage = new SQLiteStorage()

  public async setStoreValue(key: string, value: any) {
    if (key === StorageKey.Settings) {
      let serializedValue: string | undefined
      try {
        serializedValue = JSON.stringify(value)
      } catch {
        throw new Error('Unable to serialize protected mobile settings.')
      }
      if (typeof serializedValue !== 'string') {
        throw new Error('Unable to serialize protected mobile settings.')
      }
      await this.sqliteStorage.setItem(key, await encryptMobileSettings(serializedValue))
      return
    }
    await this.sqliteStorage.setItem(key, JSON.stringify(value))
  }
  public async getStoreValue(key: string) {
    const storedValue = await this.sqliteStorage.getItem(key)
    if (!storedValue) return null
    return this.deserializeStoredValue(key, storedValue)
  }
  public async delStoreValue(key: string) {
    await this.sqliteStorage.removeItem(key)
  }
  public async getAllStoreValues(): Promise<{ [key: string]: any }> {
    const items = await this.sqliteStorage.getAllItems()
    for (const key in items) {
      if (items[key] && typeof items[key] === 'string') {
        try {
          items[key] = await this.deserializeStoredValue(key, items[key])
        } catch (error) {
          if (key === StorageKey.Settings) {
            throw error
          }
          console.error(`Failed to parse stored value for key "${key}":`, error)
        }
      }
    }
    return items
  }
  public async getAllStoreKeys(): Promise<string[]> {
    return this.sqliteStorage.getAllKeys()
  }
  public async setAllStoreValues(data: { [key: string]: any }): Promise<void> {
    for (const [key, value] of Object.entries(data)) {
      await this.setStoreValue(key, value)
    }
  }

  private async deserializeStoredValue(key: string, storedValue: string): Promise<any> {
    if (key !== StorageKey.Settings) {
      return JSON.parse(storedValue)
    }

    if (hasYachiyoSecureStoragePrefix(storedValue)) {
      if (!isYachiyoSecureStorageEnvelope(storedValue)) {
        throw new ProtectedMobileSettingsError()
      }
      try {
        return this.parseProtectedSettings(await decryptMobileSettings(storedValue))
      } catch {
        throw new ProtectedMobileSettingsError()
      }
    }

    // Parse before replacing the row so corrupt legacy data is never mistaken for a successful migration.
    const legacyValue = this.parseProtectedSettings(storedValue)
    try {
      const encryptedValue = await encryptMobileSettings(storedValue)
      await this.sqliteStorage.setItem(StorageKey.Settings, encryptedValue)
      return legacyValue
    } catch {
      throw new ProtectedMobileSettingsError()
    }
  }

  private parseProtectedSettings(serializedValue: string): any {
    try {
      const parsedValue: unknown = JSON.parse(serializedValue)
      if (!parsedValue || typeof parsedValue !== 'object' || Array.isArray(parsedValue)) {
        throw new Error('Invalid settings shape')
      }
      return parsedValue
    } catch {
      throw new ProtectedMobileSettingsError()
    }
  }
}

export class IndexedDBStorage implements Storage {
  private getStore = createLazyLocalforageInstance({ name: 'chatboxstore' })

  public getStorageType(): string {
    return 'INDEXEDDB'
  }

  public async setStoreValue(key: string, value: any) {
    // 为什么序列化成 JSON？
    // 因为 IndexedDB 作为底层驱动时，可以直接存储对象，但是如果对象中包含函数或引用，将会直接报错
    try {
      const store = await this.getStore()
      await store.setItem(key, JSON.stringify(value))
    } catch (error) {
      throw new Error(`Failed to store value for key "${key}": ${(error as Error).message}`)
    }
  }
  public async getStoreValue(key: string) {
    const store = await this.getStore()
    const json = await store.getItem<string>(key)
    if (!json) return null
    try {
      return JSON.parse(json)
    } catch (error) {
      console.error(`Failed to parse stored value for key "${key}":`, error)
      return null
    }
  }
  public async delStoreValue(key: string) {
    const store = await this.getStore()
    return await store.removeItem(key)
  }
  public async getAllStoreValues(): Promise<{ [key: string]: any }> {
    const ret: { [key: string]: any } = {}
    const store = await this.getStore()
    await store.iterate((json, key) => {
      if (typeof json === 'string') {
        try {
          ret[key] = JSON.parse(json)
        } catch (error) {
          console.error(`Failed to parse value for key "${key}":`, error)
          ret[key] = null
        }
      } else {
        ret[key] = null
      }
    })
    return ret
  }
  public async getAllStoreKeys(): Promise<string[]> {
    const store = await this.getStore()
    return store.keys()
  }
  public async setAllStoreValues(data: { [key: string]: any }): Promise<void> {
    for (const [key, value] of Object.entries(data)) {
      await this.setStoreValue(key, value)
    }
  }
}

export function getOldVersionStorages(): Storage[] {
  if (platform.type === 'mobile') {
    const storages: Storage[] = [new IndexedDBStorage(), new LocalStorage()]
    // Avoid constructing a duplicate MobileSQLiteStorage when the live platform already owns 'chatbox.db',
    // otherwise its init sequence closes the active CapacitorSQLite connection during fresh-install migration.
    if (platform.getStorageType() !== 'MOBILE_SQLITE') {
      storages.splice(1, 0, new MobileSQLiteStorage())
    }
    return storages
  }
  return [new LocalStorage()]
}
