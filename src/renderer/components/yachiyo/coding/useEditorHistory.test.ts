import { describe, expect, it } from 'vitest'
import {
  commitCompositionHistory,
  createEditorHistoryState,
  EDITOR_HISTORY_COALESCE_MS,
  EDITOR_HISTORY_MAX_BYTES,
  EDITOR_HISTORY_MAX_STEPS,
  estimateHistoryBytes,
  insertWithCompositionSettle,
  pushEditorHistory,
  redoEditorHistory,
  undoEditorHistory,
  updateCompositionBuffer,
} from './useEditorHistory'

describe('useEditorHistory deterministic undo/redo engine', () => {
  it('coalesces continuous typing within 350ms and splits pauses beyond 350ms', () => {
    let state = createEditorHistoryState('const a = ', 10, 10)

    state = pushEditorHistory(state, { value: 'const a = 1', selectionStart: 11, selectionEnd: 11 }, { now: 1000 })
    state = pushEditorHistory(state, { value: 'const a = 12', selectionStart: 12, selectionEnd: 12 }, { now: 1150 })
    state = pushEditorHistory(state, { value: 'const a = 123', selectionStart: 13, selectionEnd: 13 }, { now: 1300 })

    expect(state.past).toHaveLength(1)
    expect(state.present.value).toBe('const a = 123')

    // Pause longer than 350ms starts a new undo boundary
    state = pushEditorHistory(
      state,
      { value: 'const a = 123;', selectionStart: 14, selectionEnd: 14 },
      { now: 1300 + EDITOR_HISTORY_COALESCE_MS + 50 }
    )
    expect(state.past).toHaveLength(2)

    const firstUndo = undoEditorHistory(state)
    expect(firstUndo?.snapshot).toEqual({ value: 'const a = 123', selectionStart: 13, selectionEnd: 13 })
    if (!firstUndo) throw new Error('expected first undo')

    const secondUndo = undoEditorHistory(firstUndo.state)
    expect(secondUndo?.snapshot).toEqual({ value: 'const a = ', selectionStart: 10, selectionEnd: 10 })
    if (!secondUndo) throw new Error('expected second undo')
    expect(undoEditorHistory(secondUndo.state)).toBeNull()
  })

  it('records immediate symbol/enter insertions distinctly and restores exact selection on undo/redo', () => {
    let state = createEditorHistoryState('fn()', 3, 3)

    state = pushEditorHistory(
      state,
      { value: 'fn({})', selectionStart: 4, selectionEnd: 4 },
      { immediate: true, now: 100, previousSelection: { start: 3, end: 3 } }
    )
    state = pushEditorHistory(
      state,
      { value: 'fn({  })', selectionStart: 6, selectionEnd: 6 },
      { immediate: true, now: 120, previousSelection: { start: 4, end: 4 } }
    )

    expect(state.past).toHaveLength(2)

    const undone1 = undoEditorHistory(state)
    if (!undone1) throw new Error('expected undone1')
    expect(undone1.snapshot).toEqual({ value: 'fn({})', selectionStart: 4, selectionEnd: 4 })
    expect(undone1.state.future).toHaveLength(1)

    const undone2 = undoEditorHistory(undone1.state)
    if (!undone2) throw new Error('expected undone2')
    expect(undone2.snapshot).toEqual({ value: 'fn()', selectionStart: 3, selectionEnd: 3 })
    expect(undone2.state.future).toHaveLength(2)

    const redone1 = redoEditorHistory(undone2.state)
    if (!redone1) throw new Error('expected redone1')
    expect(redone1.snapshot).toEqual({ value: 'fn({})', selectionStart: 4, selectionEnd: 4 })

    const redone2 = redoEditorHistory(redone1.state)
    if (!redone2) throw new Error('expected redone2')
    expect(redone2.snapshot).toEqual({ value: 'fn({  })', selectionStart: 6, selectionEnd: 6 })
    expect(redoEditorHistory(redone2.state)).toBeNull()
  })

  it('clears the redo stack on a new edit after undo and enforces the 100-step cap', () => {
    let state = createEditorHistoryState('v0', 2, 2)
    for (let i = 1; i <= EDITOR_HISTORY_MAX_STEPS + 25; i += 1) {
      state = pushEditorHistory(
        state,
        { value: `v${i}`, selectionStart: 2, selectionEnd: 2 },
        { immediate: true, now: i * 1000 }
      )
    }

    expect(state.past).toHaveLength(EDITOR_HISTORY_MAX_STEPS)
    expect(state.past[0].value).toBe('v25')
    expect(state.present.value).toBe(`v${EDITOR_HISTORY_MAX_STEPS + 25}`)

    const undone = undoEditorHistory(state)
    if (!undone) throw new Error('expected undone')
    expect(undone.state.future).toHaveLength(1)

    const branched = pushEditorHistory(
      undone.state,
      { value: 'branch', selectionStart: 6, selectionEnd: 6 },
      { immediate: true, now: 999_999 }
    )
    expect(branched.future).toHaveLength(0)
    expect(branched.present.value).toBe('branch')
  })

  it('ignores no-op edits with identical value and selection', () => {
    const initial = createEditorHistoryState('hello', 5, 5)
    const same = pushEditorHistory(initial, { value: 'hello', selectionStart: 5, selectionEnd: 5 }, { immediate: true })
    expect(same).toBe(initial)
    expect(same.past).toHaveLength(0)
  })

  it('defaults initial selection to 0,0 and restores tracked pre-edit cursor instead of jumping to EOF', () => {
    const largeFile = `${'line\n'.repeat(200)}end`
    let state = createEditorHistoryState(largeFile)
    expect(state.present.selectionStart).toBe(0)
    expect(state.present.selectionEnd).toBe(0)

    state = pushEditorHistory(
      state,
      { value: `${largeFile.slice(0, 25)}X${largeFile.slice(25)}`, selectionStart: 26, selectionEnd: 26 },
      { now: 500, previousSelection: { start: 25, end: 25 } }
    )
    const undone = undoEditorHistory(state)
    if (!undone) throw new Error('expected undone')
    expect(undone.snapshot.selectionStart).toBe(25)
    expect(undone.snapshot.selectionEnd).toBe(25)
    expect(undone.snapshot.value).toBe(largeFile)
  })

  it('keeps interim IME pinyin out of undo stack and commits one atomic step on composition end', () => {
    let state = createEditorHistoryState('const msg = ""', 13, 13)
    const preComposition = { ...state.present }

    // Interim pinyin keystrokes update the live buffer only.
    state = updateCompositionBuffer(state, { value: 'const msg = "n"', selectionStart: 14, selectionEnd: 14 })
    state = updateCompositionBuffer(state, { value: 'const msg = "ni"', selectionStart: 15, selectionEnd: 15 })
    state = updateCompositionBuffer(state, { value: 'const msg = "nihao"', selectionStart: 18, selectionEnd: 18 })
    expect(state.past).toHaveLength(0)
    expect(state.present.value).toBe('const msg = "nihao"')

    // Composition end commits Chinese text as a single atomic undoable step.
    state = commitCompositionHistory(
      state,
      preComposition,
      { value: 'const msg = "你好"', selectionStart: 15, selectionEnd: 15 },
      2_000
    )
    expect(state.past).toHaveLength(1)
    expect(state.present.value).toBe('const msg = "你好"')

    const undone = undoEditorHistory(state)
    if (!undone) throw new Error('expected undone')
    expect(undone.snapshot).toEqual({ value: 'const msg = ""', selectionStart: 13, selectionEnd: 13 })
  })

  it('settles active IME composition chronologically before symbol-bar insertion so undo order never inverts', () => {
    const initial = createEditorHistoryState('const x = ', 10, 10)
    const preComposition = { ...initial.present }
    const composing = updateCompositionBuffer(initial, {
      value: 'const x = fn',
      selectionStart: 12,
      selectionEnd: 12,
    })

    // User taps `()` on symbol bar while Gboard still holds active composition on `fn`.
    const { state: afterInsert, caret } = insertWithCompositionSettle(
      composing,
      preComposition,
      { value: 'const x = fn', selectionStart: 12, selectionEnd: 12 },
      '()',
      1,
      5_000
    )
    expect(caret).toBe(13)
    expect(afterInsert.present.value).toBe('const x = fn()')
    expect(afterInsert.past.map((snap) => snap.value)).toEqual(['const x = ', 'const x = fn'])

    const undo1 = undoEditorHistory(afterInsert)
    if (!undo1) throw new Error('expected undo1')
    expect(undo1.snapshot.value).toBe('const x = fn')

    const undo2 = undoEditorHistory(undo1.state)
    if (!undo2) throw new Error('expected undo2')
    expect(undo2.snapshot.value).toBe('const x = ')
  })

  it('does not coalesce rapid edits within 350ms when the caret jumped to a non-adjacent position', () => {
    let state = createEditorHistoryState('alpha beta', 5, 5)
    state = pushEditorHistory(
      state,
      { value: 'alpha! beta', selectionStart: 6, selectionEnd: 6 },
      { now: 1000, previousSelection: { start: 5, end: 5 } }
    )
    // User taps at end of line (offset 11) and types within 100ms -> must create a new undo boundary.
    state = pushEditorHistory(
      state,
      { value: 'alpha! beta?', selectionStart: 12, selectionEnd: 12 },
      { now: 1100, previousSelection: { start: 11, end: 11 } }
    )
    expect(state.past).toHaveLength(2)
    expect(state.past[0].value).toBe('alpha beta')
    expect(state.past[1].value).toBe('alpha! beta')
  })

  it('evicts oldest snapshots to stay within the 16 MiB history memory budget while retaining recent undo steps', () => {
    const chunk = 'a'.repeat(2 * 1024 * 1024) // ~4 MiB UTF-16 per snapshot
    let state = createEditorHistoryState(`${chunk}0`, 0, 0)
    for (let i = 1; i <= 8; i += 1) {
      state = pushEditorHistory(
        state,
        { value: `${chunk}${i}`, selectionStart: 1, selectionEnd: 1 },
        { immediate: true, now: i * 1_000 }
      )
    }

    expect(estimateHistoryBytes(state)).toBeLessThanOrEqual(EDITOR_HISTORY_MAX_BYTES)
    expect(state.past.length).toBeGreaterThanOrEqual(1)
    expect(state.past.length).toBeLessThan(8)
    expect(state.present.value.endsWith('8')).toBe(true)

    const undone = undoEditorHistory(state)
    if (!undone) throw new Error('expected latest snapshot to remain undoable')
    expect(undone.snapshot.value.endsWith('7')).toBe(true)
    expect(estimateHistoryBytes(undone.state)).toBeLessThanOrEqual(EDITOR_HISTORY_MAX_BYTES)
  })
})
