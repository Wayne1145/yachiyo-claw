/**
 * @vitest-environment jsdom
 */
import { createMessage, type Session } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { mergeTaskMessagesIntoChat } from './conversation-sync'

describe('mobile conversation sync', () => {
  it('preserves the chat persona while replacing shared conversation messages', () => {
    const persona = createMessage('system', 'chat persona')
    const stale = createMessage('user', 'stale message')
    const currentUser = createMessage('user', 'current question')
    const currentAssistant = createMessage('assistant', 'current answer')
    const chat = { id: 'chat', name: 'Chat', messages: [persona, stale] } as Session

    expect(mergeTaskMessagesIntoChat(chat, [currentUser, currentAssistant])).toEqual([
      persona,
      currentUser,
      currentAssistant,
    ])
  })

  it('does not import an agent system prompt into chat mode', () => {
    const persona = createMessage('system', 'chat persona')
    const agentPrompt = createMessage('system', 'agent tools')
    const answer = createMessage('assistant', 'done')
    const chat = { id: 'chat', name: 'Chat', messages: [persona] } as Session

    expect(mergeTaskMessagesIntoChat(chat, [agentPrompt, answer])).toEqual([persona, answer])
  })

  it('clears transient streaming state and materializes legacy agent_complete prose when syncing to chat', () => {
    const persona = createMessage('system', 'chat persona')
    const legacyAgentMsg = {
      id: 'a-legacy',
      role: 'assistant' as const,
      generating: true,
      status: [{ type: 'sending_file' as const }],
      contentParts: [
        {
          type: 'tool-call' as const,
          state: 'call' as const,
          toolCallId: 'tc-pending',
          toolName: 'sandbox_bash',
          args: { command: 'ls' },
        },
        {
          type: 'tool-call' as const,
          state: 'result' as const,
          toolCallId: 'tc-done',
          toolName: 'agent_complete',
          args: { summary: 'Ubuntu 24.04 检查完毕。', evidence: ['uname -a: Linux'] },
          result: { ok: true, code: 'agent_completed', summary: 'Ubuntu 24.04 检查完毕。', evidence: ['uname -a: Linux'] },
        },
      ],
    }
    const chat = { id: 'chat', name: 'Chat', messages: [persona] } as Session

    const merged = mergeTaskMessagesIntoChat(chat, [legacyAgentMsg])
    expect(merged).toHaveLength(2)
    expect(merged[1].generating).toBe(false)
    expect(merged[1].status).toEqual([])
    expect(merged[1].contentParts[0]).toMatchObject({ type: 'tool-call', state: 'error' })
    expect(merged[1].contentParts[2]).toEqual({
      type: 'text',
      text: 'Ubuntu 24.04 检查完毕。\n\n- uname -a: Linux',
    })
  })
})
