import type LocalForage from 'localforage'

let localforagePromise: Promise<typeof LocalForage> | null = null

export function getLocalforage(): Promise<typeof LocalForage> {
  if (!localforagePromise) {
    localforagePromise = import('localforage')
      .then((mod) => mod.default)
      .catch((error) => {
        localforagePromise = null
        throw error
      })
  }
  return localforagePromise
}

export function createLazyLocalforageInstance(options: LocalForageOptions): () => Promise<LocalForage> {
  let instancePromise: Promise<LocalForage> | null = null
  return () => {
    if (!instancePromise) {
      instancePromise = getLocalforage()
        .then((lf) => lf.createInstance(options))
        .catch((error) => {
          instancePromise = null
          throw error
        })
    }
    return instancePromise
  }
}
