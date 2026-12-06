import type { KnowledgeBaseFile } from '@shared/types'
import { useCallback, useMemo, useState } from 'react'

export const useChunksPreview = () => {
  const [isOpen, setIsOpen] = useState(false)
  const [selectedFile, setSelectedFile] = useState<KnowledgeBaseFile | null>(null)

  const openPreview = useCallback((file: KnowledgeBaseFile) => {
    setSelectedFile(file)
    setIsOpen(true)
  }, [])

  const closePreview = useCallback(() => {
    setIsOpen(false)
    setSelectedFile(null)
  }, [])

  return useMemo(
    () => ({
      isOpen,
      selectedFile,
      openPreview,
      closePreview,
    }),
    [isOpen, selectedFile, openPreview, closePreview]
  )
}
