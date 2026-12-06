import { lazy, Suspense } from 'react'
import { useUIStore } from '@/stores/uiStore'

const LazyPictureDialogContent = lazy(() => import('./PictureDialogContent'))

export default function PictureDialog() {
  const pictureShow = useUIStore((s) => s.pictureShow)
  if (!pictureShow) {
    return null
  }
  if (!pictureShow.picture.url && !pictureShow.picture.storageKey) {
    return null
  }
  return (
    <Suspense fallback={null}>
      <LazyPictureDialogContent
        picture={pictureShow.picture}
        onSave={pictureShow.onSave}
        extraButtons={pictureShow.extraButtons}
      />
    </Suspense>
  )
}
