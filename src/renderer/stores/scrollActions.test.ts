import type { Message } from '@shared/types'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/platform', () => ({
  default: { type: 'mobile' },
}))
vi.mock('./chatStore', () => ({
  getSession: vi.fn(),
}))
vi.mock('./uiStore', () => ({
  uiStore: {
    getState: () => ({ messageScrolling: null, messageListElement: null }),
  },
}))

import { findMessageRenderIndex } from './scrollActions'

function msg(id: string, role: Message['role']): Pick<Message, 'id' | 'role'> {
  return { id, role }
}

describe('findMessageRenderIndex', () => {
  it('aligns indices with MessageList hidden system messages and last-turn [user, assistant] grouping on mobile', () => {
    const messages = [
      msg('sys-1', 'system'),
      msg('u-1', 'user'),
      msg('a-1', 'assistant'),
      msg('u-2', 'user'),
      msg('a-2', 'assistant'),
    ]

    // Mobile hides system messages -> visible = [u-1, a-1, [u-2, a-2]] -> 3 Virtuoso items (0, 1, 2)
    expect(findMessageRenderIndex(messages, 'sys-1', { hideSystemMessages: true })).toBe(-1)
    expect(findMessageRenderIndex(messages, 'u-1', { hideSystemMessages: true })).toBe(0)
    expect(findMessageRenderIndex(messages, 'a-1', { hideSystemMessages: true })).toBe(1)
    expect(findMessageRenderIndex(messages, 'u-2', { hideSystemMessages: true })).toBe(2)
    expect(findMessageRenderIndex(messages, 'a-2', { hideSystemMessages: true })).toBe(2)
  })

  it('keeps system messages on desktop while still grouping the latest user+assistant turn', () => {
    const messages = [msg('sys-1', 'system'), msg('u-1', 'user'), msg('a-1', 'assistant')]

    // Desktop keeps system message -> renderItems = [sys-1, [u-1, a-1]] -> 2 Virtuoso items (0, 1)
    expect(findMessageRenderIndex(messages, 'sys-1', { hideSystemMessages: false })).toBe(0)
    expect(findMessageRenderIndex(messages, 'u-1', { hideSystemMessages: false })).toBe(1)
    expect(findMessageRenderIndex(messages, 'a-1', { hideSystemMessages: false })).toBe(1)
  })

  it('handles trailing unpaired user message and missing ids cleanly', () => {
    const messages = [msg('u-1', 'user'), msg('a-1', 'assistant'), msg('u-2', 'user')]
    expect(findMessageRenderIndex(messages, 'u-1')).toBe(0)
    expect(findMessageRenderIndex(messages, 'a-1')).toBe(1)
    expect(findMessageRenderIndex(messages, 'u-2')).toBe(2)
    expect(findMessageRenderIndex(messages, 'missing')).toBe(-1)
  })
})
