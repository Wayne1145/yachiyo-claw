import type { PluginSource, VerifiedPluginPackage, VerifyPluginPackageInput } from '@shared/plugins/verify'
import { create } from 'zustand'
import type { InstalledPluginRecord, PluginUpdateSource } from './installer'

export interface PendingPluginConsent {
  verified: VerifiedPluginPackage
  bytes: Uint8Array
  preservedCapabilities: string[]
  verification?: Pick<VerifyPluginPackageInput, 'expectedSha256' | 'signature'>
  updateSource?: PluginUpdateSource
  /** Native artifact retained until the user confirms or cancels installation. */
  artifactId?: string
}

export interface PluginStoreActions {
  refresh(): Promise<void>
  /** Step 1: verify a package and surface the consent sheet. Throws PluginInstallError on bad packages. */
  requestInstall(
    bytes: Uint8Array,
    source: PluginSource,
    metadata?: Pick<VerifyPluginPackageInput, 'expectedSha256' | 'signature'> & {
      updateSource?: PluginUpdateSource
      artifactId?: string
      expectedPlugin?: { id: string; version?: string }
    }
  ): Promise<void>
  /** Step 2a: user approved — install, persist granted capabilities, refresh. */
  confirmInstall(grantedCapabilities: string[]): Promise<void>
  /** Step 2b: user declined — nothing was written; drop the pending state. */
  cancelInstall(): Promise<void>
  uninstall(pluginId: string): Promise<void>
  setEnabled(pluginId: string, enabled: boolean): Promise<void>
  rollback(pluginId: string, version?: string): Promise<void>
}

export interface PluginStoreState extends PluginStoreActions {
  installed: InstalledPluginRecord[]
  /** Plugins whose host-rendered navigation contributions currently pass every runtime gate. */
  contributionPluginIds: string[]
  /** Pending consent request: verified package waiting for the user's decision. */
  pendingConsent: PendingPluginConsent | null
}

let registeredActions: PluginStoreActions | null = null
let managerLoadPromise: Promise<PluginStoreActions> | null = null

export function registerPluginStoreActions(actions: PluginStoreActions): void {
  registeredActions = actions
  usePluginStore.setState(actions)
}

async function ensurePluginStoreActions(): Promise<PluginStoreActions> {
  if (registeredActions) return registeredActions
  if (!managerLoadPromise) {
    managerLoadPromise = import('./plugin-manager')
      .then(() => {
        if (!registeredActions) {
          throw new Error('plugin_store_actions_not_registered')
        }
        return registeredActions
      })
      .catch((error) => {
        managerLoadPromise = null
        throw error
      })
  }
  return managerLoadPromise
}

/**
 * Lightweight leaf store imported by cold-start shells (`SettingsNavigation`, etc.)
 * without pulling `plugin-manager`, `blob-worker-runtime`, or `installer` into `index.js`.
 */
export const usePluginStore = create<PluginStoreState>(() => ({
  installed: [],
  contributionPluginIds: [],
  pendingConsent: null,

  async refresh() {
    const actions = await ensurePluginStoreActions()
    return actions.refresh()
  },

  async requestInstall(bytes, source, metadata) {
    const actions = await ensurePluginStoreActions()
    return actions.requestInstall(bytes, source, metadata)
  },

  async confirmInstall(grantedCapabilities) {
    const actions = await ensurePluginStoreActions()
    return actions.confirmInstall(grantedCapabilities)
  },

  async cancelInstall() {
    const actions = await ensurePluginStoreActions()
    return actions.cancelInstall()
  },

  async uninstall(pluginId) {
    const actions = await ensurePluginStoreActions()
    return actions.uninstall(pluginId)
  },

  async setEnabled(pluginId, enabled) {
    const actions = await ensurePluginStoreActions()
    return actions.setEnabled(pluginId, enabled)
  },

  async rollback(pluginId, version) {
    const actions = await ensurePluginStoreActions()
    return actions.rollback(pluginId, version)
  },
}))
