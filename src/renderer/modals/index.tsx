import NiceModal, { type NiceModalHocProps } from '@ebay/nice-modal-react'
import { type ComponentType, createElement, lazy, Suspense } from 'react'

export function registerLazyModal<P extends NiceModalHocProps>(
  id: string,
  loader: () => Promise<{ default: ComponentType<P> }>
) {
  const LazyModal = lazy(loader) as unknown as ComponentType<object>
  function LazyRegisteredModal(props: P) {
    return createElement(Suspense, { fallback: null }, createElement(LazyModal, props as object))
  }
  NiceModal.register(id, LazyRegisteredModal)
}

registerLazyModal('welcome', () => import('./Welcome'))
registerLazyModal('file-parse-error', () => import('./FileParseError'))
registerLazyModal('content-viewer', () => import('./ContentViewer'))
registerLazyModal('session-settings', () => import('./SessionSettings'))
registerLazyModal('artifact-preview', () => import('./ArtifactPreview'))
registerLazyModal('clear-session-list', () => import('./ClearSessionList'))
registerLazyModal('export-chat', () => import('./ExportChat'))
registerLazyModal('message-edit', () => import('./MessageEdit'))
registerLazyModal('json-viewer', () => import('./JsonViewer'))
registerLazyModal('attach-link', () => import('./AttachLink'))
registerLazyModal('model-edit', () => import('./ModelEdit'))
registerLazyModal('thread-name-edit', () => import('./ThreadNameEdit'))
