import { useQuery } from '@tanstack/react-query'
import * as chatStore from '@/stores/chatStore'
import { getSessionQueryOptions, QueryKeys } from '@/stores/chatStore'

export function useSession(sessionId: string | undefined) {
  const effectiveSessionId = sessionId && sessionId !== 'new' ? sessionId : null
  return useQuery({
    ...getSessionQueryOptions(effectiveSessionId ?? ''),
    enabled: !!effectiveSessionId,
  })
}

export function useSessionSettings(sessionId: string | undefined) {
  const effectiveSessionId = sessionId && sessionId !== 'new' ? sessionId : null
  return useQuery({
    queryKey: QueryKeys.ChatSessionSettings(effectiveSessionId ?? ''),
    queryFn: () => {
      if (!effectiveSessionId) return null
      return chatStore.getSessionSettings(effectiveSessionId)
    },
    enabled: !!effectiveSessionId,
    networkMode: 'always',
  })
}
