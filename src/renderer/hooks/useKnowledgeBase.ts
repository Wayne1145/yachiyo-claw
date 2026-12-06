import type { KnowledgeBase } from '@shared/types'
import { useAtomValue } from 'jotai'
import { useCallback, useMemo } from 'react'
import * as atoms from '@/stores/atoms'
import { useUIStore } from '@/stores/uiStore'

export function useKnowledgeBase({ isNewSession, sessionId }: { isNewSession: boolean; sessionId?: string }) {
  const selectedSessionId = useAtomValue(atoms.currentSessionIdAtom)
  const currentSessionId = sessionId || selectedSessionId

  const knowledgeBase = useUIStore((s) =>
    isNewSession
      ? s.newSessionState.knowledgeBase
      : currentSessionId
        ? s.sessionKnowledgeBaseMap[currentSessionId]
        : undefined,
  )
  const setNewSessionState = useUIStore((s) => s.setNewSessionState)
  const addSessionKnowledgeBase = useUIStore((s) => s.addSessionKnowledgeBase)
  const removeSessionKnowledgeBase = useUIStore((s) => s.removeSessionKnowledgeBase)

  const setKnowledgeBase = useCallback(
    (value: Pick<KnowledgeBase, 'id' | 'name'> | undefined) => {
      if (isNewSession) {
        setNewSessionState((prev) => ({ ...prev, knowledgeBase: value }))
      } else if (currentSessionId) {
        if (value === undefined) {
          removeSessionKnowledgeBase(currentSessionId)
        } else {
          addSessionKnowledgeBase(currentSessionId, value)
        }
      }
    },
    [currentSessionId, isNewSession, setNewSessionState, addSessionKnowledgeBase, removeSessionKnowledgeBase],
  )
  return useMemo(() => ({ knowledgeBase, setKnowledgeBase }), [knowledgeBase, setKnowledgeBase])
}
