import { useCallback, useRef, useState } from 'react'

export const EDITOR_HISTORY_MAX_STEPS = 100
export const EDITOR_HISTORY_MAX_BYTES = 16 * 1024 * 1024
export const EDITOR_HISTORY_COALESCE_MS = 350

export interface EditorHistorySnapshot {
  value: string
  selectionStart: number
  selectionEnd: number
}

export interface EditorHistoryState {
  past: EditorHistorySnapshot[]
  present: EditorHistorySnapshot
  future: EditorHistorySnapshot[]
  lastEditAt: number
  lastEditKind: 'typing' | 'immediate' | null
}

/** Estimates UTF-16 memory footprint of a snapshot in bytes. */
export function estimateSnapshotBytes(snapshot: EditorHistorySnapshot): number {
  return snapshot.value.length * 2 + 64
}

export function estimateHistoryBytes(state: EditorHistoryState): number {
  let total = estimateSnapshotBytes(state.present)
  for (const item of state.past) total += estimateSnapshotBytes(item)
  for (const item of state.future) total += estimateSnapshotBytes(item)
  return total
}

function enforceHistoryBudget(
  past: EditorHistorySnapshot[],
  present: EditorHistorySnapshot,
  future: EditorHistorySnapshot[],
  maxBytes = EDITOR_HISTORY_MAX_BYTES
): { past: EditorHistorySnapshot[]; future: EditorHistorySnapshot[] } {
  const trimmedPast =
    past.length > EDITOR_HISTORY_MAX_STEPS ? past.slice(past.length - EDITOR_HISTORY_MAX_STEPS) : [...past]
  const trimmedFuture =
    future.length > EDITOR_HISTORY_MAX_STEPS ? future.slice(0, EDITOR_HISTORY_MAX_STEPS) : [...future]

  let totalBytes = estimateSnapshotBytes(present)
  for (const item of trimmedPast) totalBytes += estimateSnapshotBytes(item)
  for (const item of trimmedFuture) totalBytes += estimateSnapshotBytes(item)

  while (totalBytes > maxBytes && trimmedFuture.length > 0) {
    const removed = trimmedFuture.pop()
    if (removed) totalBytes -= estimateSnapshotBytes(removed)
  }
  while (totalBytes > maxBytes && trimmedPast.length > 1) {
    const removed = trimmedPast.shift()
    if (removed) totalBytes -= estimateSnapshotBytes(removed)
  }
  if (totalBytes > maxBytes && trimmedPast.length === 1 && estimateSnapshotBytes(trimmedPast[0]) > maxBytes) {
    trimmedPast.shift()
  }
  return { past: trimmedPast, future: trimmedFuture }
}

/** Defaults cursor to 0,0 so undoing an edit near the top of a large file never jumps to EOF. */
export function createEditorHistoryState(
  value = '',
  selectionStart = 0,
  selectionEnd = selectionStart
): EditorHistoryState {
  const clampedStart = Math.max(0, Math.min(selectionStart, value.length))
  const clampedEnd = Math.max(clampedStart, Math.min(selectionEnd, value.length))
  return {
    past: [],
    present: { value, selectionStart: clampedStart, selectionEnd: clampedEnd },
    future: [],
    lastEditAt: 0,
    lastEditKind: null,
  }
}

export function pushEditorHistory(
  state: EditorHistoryState,
  next: EditorHistorySnapshot,
  options?: {
    immediate?: boolean
    now?: number
    previousSelection?: { start: number; end: number }
  }
): EditorHistoryState {
  if (next.value === state.present.value) {
    if (
      next.selectionStart === state.present.selectionStart &&
      next.selectionEnd === state.present.selectionEnd
    ) {
      return state
    }
    return { ...state, present: next }
  }

  const now = options?.now ?? Date.now()
  const immediate = Boolean(options?.immediate)
  const prevSel = options?.previousSelection
  // Only coalesce rapid typing when the edit continues from the exact prior caret/selection (jumping elsewhere starts a new step).
  const isAdjacentToLastEdit =
    !prevSel ||
    (prevSel.start === state.present.selectionStart && prevSel.end === state.present.selectionEnd)
  const canCoalesce =
    !immediate &&
    state.lastEditKind === 'typing' &&
    state.past.length > 0 &&
    now - state.lastEditAt <= EDITOR_HISTORY_COALESCE_MS &&
    isAdjacentToLastEdit

  if (canCoalesce) {
    return {
      past: state.past,
      present: next,
      future: [],
      lastEditAt: now,
      lastEditKind: 'typing',
    }
  }

  const prevLen = state.present.value.length
  const snapshotToSave: EditorHistorySnapshot = options?.previousSelection
    ? {
        value: state.present.value,
        selectionStart: Math.max(0, Math.min(options.previousSelection.start, prevLen)),
        selectionEnd: Math.max(0, Math.min(options.previousSelection.end, prevLen)),
      }
    : state.present

  const bounded = enforceHistoryBudget([...state.past, snapshotToSave], next, [])

  return {
    past: bounded.past,
    present: next,
    future: bounded.future,
    lastEditAt: now,
    lastEditKind: immediate ? 'immediate' : 'typing',
  }
}

/** Updates only the live buffer during IME composition without polluting the undo stack with interim pinyin. */
export function updateCompositionBuffer(
  state: EditorHistoryState,
  next: EditorHistorySnapshot
): EditorHistoryState {
  if (
    next.value === state.present.value &&
    next.selectionStart === state.present.selectionStart &&
    next.selectionEnd === state.present.selectionEnd
  ) {
    return state
  }
  return {
    ...state,
    present: next,
  }
}

/** Commits a finished IME composition as one atomic undo step from the pre-composition snapshot. */
export function commitCompositionHistory(
  state: EditorHistoryState,
  preComposition: EditorHistorySnapshot,
  committed: EditorHistorySnapshot,
  now = Date.now()
): EditorHistoryState {
  if (committed.value === preComposition.value) {
    return {
      ...state,
      present: committed,
    }
  }
  const bounded = enforceHistoryBudget([...state.past, preComposition], committed, [])
  return {
    past: bounded.past,
    present: committed,
    future: bounded.future,
    lastEditAt: now,
    lastEditKind: 'immediate',
  }
}

/**
 * Pure helper for inserting text (e.g. from the mobile symbol bar) while an Android IME composition may still be open.
 * Settles any active composition first so the undo stack preserves strict chronological order:
 * `[..., preComposition, composedBeforeInsert]` -> present `afterInsert`.
 */
export function insertWithCompositionSettle(
  state: EditorHistoryState,
  preComposition: EditorHistorySnapshot | null,
  liveSnapshot: EditorHistorySnapshot,
  inserted: string,
  caretOffsetFromStart = inserted.length,
  now = Date.now()
): { state: EditorHistoryState; caret: number } {
  let baseState = state
  if (preComposition) {
    baseState = commitCompositionHistory(baseState, preComposition, liveSnapshot, now)
  } else if (liveSnapshot.value !== baseState.present.value) {
    baseState = pushEditorHistory(baseState, liveSnapshot, { immediate: true, now })
  }
  const current = baseState.present
  const start = Math.max(0, Math.min(liveSnapshot.selectionStart, current.value.length))
  const end = Math.max(start, Math.min(liveSnapshot.selectionEnd, current.value.length))
  const nextValue = current.value.slice(0, start) + inserted + current.value.slice(end)
  const caret = start + caretOffsetFromStart
  const updated = pushEditorHistory(
    baseState,
    { value: nextValue, selectionStart: caret, selectionEnd: caret },
    { immediate: true, now, previousSelection: { start, end } }
  )
  return { state: updated, caret }
}

export function undoEditorHistory(
  state: EditorHistoryState
): { state: EditorHistoryState; snapshot: EditorHistorySnapshot } | null {
  if (state.past.length === 0) return null
  const previous = state.past[state.past.length - 1]
  const bounded = enforceHistoryBudget(state.past.slice(0, -1), previous, [state.present, ...state.future])
  return {
    state: {
      past: bounded.past,
      present: previous,
      future: bounded.future,
      lastEditAt: 0,
      lastEditKind: null,
    },
    snapshot: previous,
  }
}

export function redoEditorHistory(
  state: EditorHistoryState
): { state: EditorHistoryState; snapshot: EditorHistorySnapshot } | null {
  if (state.future.length === 0) return null
  const [next, ...restFuture] = state.future
  const bounded = enforceHistoryBudget([...state.past, state.present], next, restFuture)
  return {
    state: {
      past: bounded.past,
      present: next,
      future: bounded.future,
      lastEditAt: 0,
      lastEditKind: null,
    },
    snapshot: next,
  }
}

function syncTextareaDomValue(el: HTMLTextAreaElement | null, value: string): void {
  if (!el || el.value === value) return
  el.value = value
}

function restoreTextareaSelection(el: HTMLTextAreaElement | null, start: number, end: number): void {
  if (!el) return
  try {
    el.setSelectionRange(start, end)
  } catch {
    // Ignore synchronous selection errors before focus settles.
  }
  requestAnimationFrame(() => {
    try {
      el.setSelectionRange(start, end)
    } catch {
      // Ignore selection restoration errors when textarea unmounts.
    }
  })
}

export function useEditorHistory(initialValue = '') {
  const [history, setHistory] = useState<EditorHistoryState>(() => createEditorHistoryState(initialValue, 0, 0))
  const historyRef = useRef(history)
  const selectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 })
  const composingRef = useRef(false)
  const preCompositionRef = useRef<EditorHistorySnapshot | null>(null)

  const commit = useCallback((nextState: EditorHistoryState) => {
    historyRef.current = nextState
    selectionRef.current = {
      start: nextState.present.selectionStart,
      end: nextState.present.selectionEnd,
    }
    setHistory(nextState)
  }, [])

  const syncSelection = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return
    const start = el.selectionStart ?? selectionRef.current.start
    const end = el.selectionEnd ?? start
    selectionRef.current = { start, end }
  }, [])

  const beginComposition = useCallback((el: HTMLTextAreaElement | null) => {
    composingRef.current = true
    const currentVal = historyRef.current.present.value
    const start = el ? (el.selectionStart ?? selectionRef.current.start) : selectionRef.current.start
    const end = el ? (el.selectionEnd ?? selectionRef.current.end) : selectionRef.current.end
    selectionRef.current = { start, end }
    preCompositionRef.current = {
      value: currentVal,
      selectionStart: Math.max(0, Math.min(start, currentVal.length)),
      selectionEnd: Math.max(0, Math.min(end, currentVal.length)),
    }
  }, [])

  const endComposition = useCallback(
    (el: HTMLTextAreaElement | null) => {
      // Ignore synthetic late `compositionend` fired after `insertAtSelection`/`undo`/`redo`/`reset` already settled IME.
      if (!composingRef.current && !preCompositionRef.current) {
        return
      }
      composingRef.current = false
      const pre = preCompositionRef.current
      preCompositionRef.current = null
      const committedValue = el ? el.value : historyRef.current.present.value
      const start = el ? (el.selectionStart ?? committedValue.length) : historyRef.current.present.selectionStart
      const end = el ? (el.selectionEnd ?? start) : historyRef.current.present.selectionEnd
      const committed: EditorHistorySnapshot = {
        value: committedValue,
        selectionStart: start,
        selectionEnd: end,
      }
      if (!pre) {
        const updated = pushEditorHistory(historyRef.current, committed, {
          immediate: true,
          previousSelection: selectionRef.current,
        })
        commit(updated)
        return
      }
      const updated = commitCompositionHistory(historyRef.current, pre, committed)
      commit(updated)
    },
    [commit]
  )

  const recordChange = useCallback(
    (
      next: EditorHistorySnapshot,
      options?: { immediate?: boolean; previousSelection?: { start: number; end: number } }
    ) => {
      if (composingRef.current) {
        // Keep interim IME composition purely in ref so React never re-writes textarea DOM during Android composing span.
        const interim = updateCompositionBuffer(historyRef.current, next)
        historyRef.current = interim
        selectionRef.current = { start: next.selectionStart, end: next.selectionEnd }
        return
      }
      const updated = pushEditorHistory(historyRef.current, next, {
        ...options,
        previousSelection: options?.previousSelection ?? selectionRef.current,
      })
      if (updated !== historyRef.current) {
        commit(updated)
      }
    },
    [commit]
  )

  const insertAtSelection = useCallback(
    (el: HTMLTextAreaElement | null, inserted: string, caretOffsetFromStart = inserted.length) => {
      const wasComposing = composingRef.current
      const preComp = wasComposing ? preCompositionRef.current : null
      if (wasComposing) {
        composingRef.current = false
        preCompositionRef.current = null
      }
      const currentValue = wasComposing && el ? el.value : historyRef.current.present.value
      // Read selection BEFORE focusing so mobile WebView blur/refocus never resets caret to 0 or EOF.
      const hasLiveSelection = Boolean(el && document.activeElement === el && typeof el.selectionStart === 'number')
      const rawStart = hasLiveSelection ? (el?.selectionStart ?? selectionRef.current.start) : selectionRef.current.start
      const rawEnd = hasLiveSelection ? (el?.selectionEnd ?? rawStart) : selectionRef.current.end
      const start = Math.max(0, Math.min(rawStart, currentValue.length))
      const end = Math.max(start, Math.min(rawEnd, currentValue.length))

      const { state: updated, caret } = insertWithCompositionSettle(
        historyRef.current,
        preComp,
        { value: currentValue, selectionStart: start, selectionEnd: end },
        inserted,
        caretOffsetFromStart
      )
      commit(updated)
      syncTextareaDomValue(el, updated.present.value)
      if (el && document.activeElement !== el) {
        el.focus()
      }
      restoreTextareaSelection(el, caret, caret)
    },
    [commit]
  )

  const undo = useCallback(
    (el: HTMLTextAreaElement | null) => {
      composingRef.current = false
      preCompositionRef.current = null
      const result = undoEditorHistory(historyRef.current)
      if (!result) return false
      if (el && document.activeElement !== el) el.focus()
      commit(result.state)
      syncTextareaDomValue(el, result.snapshot.value)
      restoreTextareaSelection(el, result.snapshot.selectionStart, result.snapshot.selectionEnd)
      return true
    },
    [commit]
  )

  const redo = useCallback(
    (el: HTMLTextAreaElement | null) => {
      composingRef.current = false
      preCompositionRef.current = null
      const result = redoEditorHistory(historyRef.current)
      if (!result) return false
      if (el && document.activeElement !== el) el.focus()
      commit(result.state)
      syncTextareaDomValue(el, result.snapshot.value)
      restoreTextareaSelection(el, result.snapshot.selectionStart, result.snapshot.selectionEnd)
      return true
    },
    [commit]
  )

  const reset = useCallback(
    (value: string, selectionStart = 0, selectionEnd = selectionStart) => {
      composingRef.current = false
      preCompositionRef.current = null
      commit(createEditorHistoryState(value, selectionStart, selectionEnd))
    },
    [commit]
  )

  return {
    value: history.present.value,
    selectionStart: history.present.selectionStart,
    selectionEnd: history.present.selectionEnd,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    syncSelection,
    beginComposition,
    endComposition,
    recordChange,
    insertAtSelection,
    undo,
    redo,
    reset,
  }
}
