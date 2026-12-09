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
  const pictureKey = pictureShow.picture.storageKey || pictureShow.picture.url
  return (
    <Suspense fallback={null}>
      <LazyPictureDialogContent
        key={pictureKey}
        picture={pictureShow.picture}
        onSave={pictureShow.onSave}
        extraButtons={pictureShow.extraButtons}
      />
    </Suspense>
  )
}
