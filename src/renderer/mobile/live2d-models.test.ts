import { describe, expect, it, vi } from 'vitest'
import {
  acquireInteractiveBackground,
  buildLive2DActionPrompt,
  clearInteractiveBackground,
  extractLive2DActions,
  getLive2DActionLabelKey,
  hideValidLive2DMarkers,
  loadInteractiveBackground,
  parseLive2DActionMarkers,
  saveInteractiveBackground,
  validateLive2DArchiveLimits,
} from './live2d-models'

describe('Live2D action protocol', () => {
  const actions = extractLive2DActions({
    FileReferences: {
      Expressions: [{ Name: 'smile', File: 'smile.exp3.json' }],
      Motions: { Wave: [{ File: 'motions/wave.motion3.json' }] },
    },
  })

  it('extracts registered expression and motion names', () => {
    expect(actions).toEqual([
      { token: 'smile', kind: 'expression', expressionName: 'smile' },
      { token: 'Wave', kind: 'motion', motionGroup: 'Wave', motionIndex: 0 },
    ])
  })

  it('hides only valid markers from the live bubble', () => {
    const text = '[smile]你好。[unknown]再见。[Wave]'
    expect(hideValidLive2DMarkers(text, actions)).toBe('你好。[unknown]再见。')
    expect(parseLive2DActionMarkers(text, actions).map((event) => event.action.token)).toEqual(['smile', 'Wave'])
  })

  it('builds a prompt from the actual model catalog', () => {
    expect(buildLive2DActionPrompt(actions)).toContain('[smile]')
    expect(buildLive2DActionPrompt(actions)).toContain('[Wave]')
  })

  it('rejects archives that exceed resource limits', () => {
    expect(() => validateLive2DArchiveLimits(257 * 1024 * 1024, 1, 1)).toThrow('L2D-IMP-002')
    expect(() => validateLive2DArchiveLimits(1, 2_001, 1)).toThrow('L2D-IMP-003')
    expect(() => validateLive2DArchiveLimits(1, 1, 1024 * 1024 * 1024 + 1)).toThrow(
      'L2D-IMP-004'
    )
  })

  it('maps built-in expression tokens to readable labels and formats custom tokens', () => {
    expect(getLive2DActionLabelKey({ token: 'zhongxin', kind: 'expression', expressionName: 'zhongxin' })).toBe('默认')
    expect(getLive2DActionLabelKey({ token: 'xiaomimi', kind: 'expression', expressionName: 'xiaomimi' })).toBe('微笑')
    expect(getLive2DActionLabelKey({ token: 'happy_wave', kind: 'motion', motionGroup: 'Tap', motionIndex: 0 })).toBe(
      'happy wave'
    )
  })

  it('keeps custom background blob URLs ref-counted so preview mounts/unmounts never revoke the live stage background', async () => {
    let seq = 0
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:bg-${++seq}`)
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    try {
      await clearInteractiveBackground()
      revokeSpy.mockClear()

      const saved = await saveInteractiveBackground(new Blob(['bg-1'], { type: 'image/png' }))
      expect(saved.url).toBe('blob:bg-1')

      // Main stage and preview instance both acquire the same cached blob URL with zero revokes.
      const mainHolder = await acquireInteractiveBackground()
      const previewHolder = await acquireInteractiveBackground()
      const directLoad = await loadInteractiveBackground()
      expect(mainHolder.url).toBe('blob:bg-1')
      expect(previewHolder.url).toBe('blob:bg-1')
      expect(directLoad).toBe('blob:bg-1')
      expect(revokeSpy).not.toHaveBeenCalled()

      // Preview unmounts -> main stage still holds a ref, so blob:bg-1 must remain valid.
      previewHolder.release()
      expect(revokeSpy).not.toHaveBeenCalled()

      // Replacing background defers revoking blob:bg-1 until mainHolder releases it.
      const replaced = await saveInteractiveBackground(new Blob(['bg-2'], { type: 'image/png' }))
      expect(replaced.url).toBe('blob:bg-2')
      expect(revokeSpy).not.toHaveBeenCalledWith('blob:bg-1')

      mainHolder.release()
      expect(revokeSpy).toHaveBeenCalledWith('blob:bg-1')

      await clearInteractiveBackground()
      expect(revokeSpy).toHaveBeenCalledWith('blob:bg-2')
    } finally {
      createSpy.mockRestore()
      revokeSpy.mockRestore()
    }
  })
})
