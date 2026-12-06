import { describe, expect, it } from 'vitest'
import {
  buildLive2DActionPrompt,
  extractLive2DActions,
  getLive2DActionLabelKey,
  hideValidLive2DMarkers,
  parseLive2DActionMarkers,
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
})
