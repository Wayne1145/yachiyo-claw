import { lazy, Suspense, useEffect, useState } from 'react'
import { useUIStore } from '@/stores/uiStore'

const LazySearchDialogContent = lazy(() => import('./SearchDialogContent'))

export default function SearchDialog() {
  const open = useUIStore((s) => s.openSearchDialog)
  const [mounted, setMounted] = useState(open)

  useEffect(() => {
    if (open) setMounted(true)
  }, [open])

  if (!mounted) {
    return null
  }

  return (
    <Suspense fallback={null}>
      <LazySearchDialogContent />
    </Suspense>
  )
}
