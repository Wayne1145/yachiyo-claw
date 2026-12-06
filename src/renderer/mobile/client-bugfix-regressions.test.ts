// @vitest-environment jsdom

import type { Message } from '@shared/types'
import type { ModelDependencies } from '@shared/types/adapters'
import { describe, expect, it, vi } from 'vitest'
import { createFetchWithProxy } from '@shared/models/utils/fetch-proxy'

const mockPlatform = vi.hoisted(() => ({
  getSessionMetaStorage: vi.fn(),
  appLog: vi.fn(async () => undefined),
}))

vi.mock('@/platform', () => ({
  default: mockPlatform,
}))

vi.mock('@/adapters', () => ({
  createModelDependencies: vi.fn(),
}))

vi.mock('@/components/chat/MessageList', () => ({
  clearScrollPositionCache: vi.fn(),
}))

import { injectModelSystemPrompt } from '@/packages/model-calls/message-utils'
import { getMetaStorage } from '@/stores/chatStore'

describe('client bugfix regressions', () => {
  describe('createFetchWithProxy', () => {
    function makeDeps() {
      const apiRequest = vi.fn(async () => new Response('ok', { status: 200 }))
      const deps = {
        request: { apiRequest },
      } as unknown as ModelDependencies
      return { deps, apiRequest }
    }

    it('handles lowercase post, Headers instances, and Request inputs without coercing methods', async () => {
      const { deps, apiRequest } = makeDeps()
      const customFetch = createFetchWithProxy(false, deps)

      await customFetch('https://api.example.com/v1/messages', {
        method: 'post',
        headers: new Headers({ 'X-Custom': 'yes' }),
        body: '{"ok":true}',
      })

      expect(apiRequest).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          url: 'https://api.example.com/v1/messages',
          method: 'POST',
          headers: expect.objectContaining({ 'x-custom': 'yes' }),
          body: '{"ok":true}',
          retry: 0,
        })
      )

      const req = new Request('https://api.example.com/v1/files/123', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' },
      })
      await customFetch(req)

      expect(apiRequest).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          url: 'https://api.example.com/v1/files/123',
          method: 'DELETE',
          headers: expect.objectContaining({ authorization: 'Bearer token' }),
          retry: 0,
        })
      )
    })
  })

  describe('injectModelSystemPrompt', () => {
    it('preserves non-text parts (such as images) without duplicating placeholder text', () => {
      const messages: Message[] = [
        {
          id: 'u1',
          role: 'user',
          contentParts: [
            { type: 'image', storageKey: 'img-1' },
            { type: 'text', text: 'What is in this photo?' },
          ],
        },
      ]

      const result = injectModelSystemPrompt('gpt-4o', messages, 'You are helpful.', 'user')
      expect(result).toHaveLength(1)
      expect(result[0].contentParts).toHaveLength(2)
      const textPart = result[0].contentParts[0]
      expect(textPart.type).toBe('text')
      expect(textPart.type === 'text' ? textPart.text : '').toContain('You are helpful.')
      expect(textPart.type === 'text' ? textPart.text : '').toContain('What is in this photo?')
      expect(textPart.type === 'text' ? textPart.text : '').not.toContain('[image]')
      expect(result[0].contentParts[1]).toEqual({ type: 'image', storageKey: 'img-1' })
    })
  })

  describe('chatStore.getMetaStorage', () => {
    it('shares one concurrent initialization promise and recovers after an initialization error', async () => {
      let releaseFirst!: () => void
      const firstInit = vi.fn(
        () =>
          new Promise<void>((_, reject) => {
            releaseFirst = () => reject(new Error('idb_locked'))
          })
      )
      const secondInit = vi.fn(async () => undefined)

      mockPlatform.getSessionMetaStorage
        .mockReturnValueOnce({ initialize: firstInit })
        .mockReturnValueOnce({ initialize: secondInit })

      const p1 = getMetaStorage()
      const p2 = getMetaStorage()
      expect(mockPlatform.getSessionMetaStorage).toHaveBeenCalledTimes(1)

      releaseFirst()
      await expect(p1).rejects.toThrow('idb_locked')
      await expect(p2).rejects.toThrow('idb_locked')

      const recovered = await getMetaStorage()
      expect(recovered).toBeDefined()
      expect(secondInit).toHaveBeenCalledOnce()
    })
  })
})
