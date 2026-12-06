import { useCallback, useRef, useState } from 'react'

export const EDITOR_HISTORY_MAX_STEPS = 100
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

export function createEditorHistoryState(
  value = '',
  selectionStart = value.length,
  selectionEnd = selectionStart
): EditorHistoryState {
  return {
    past: [],
    present: { value, selectionStart, selectionEnd },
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
  const canCoalesce =
    !immediate &&
    state.lastEditKind === 'typing' &&
    state.past.length > 0 &&
    now - state.lastEditAt <= EDITOR_HISTORY_COALESCE_MS

  if (canCoalesce) {
    return {
      past: state.past,
      present: next,
      future: [],
      lastEditAt: now,
      lastEditKind: 'typing',
    }
  }

  const snapshotToSave: EditorHistorySnapshot = options?.previousSelection
    ? {
        value: state.present.value,
        selectionStart: options.previousSelection.start,
        selectionEnd: options.previousSelection.end,
      }
    : state.present

  const nextPast =
    state.past.length >= EDITOR_HISTORY_MAX_STEPS
      ? [...state.past.slice(state.past.length - EDITOR_HISTORY_MAX_STEPS + 1), snapshotToSave]
      : [...state.past, snapshotToSave]

  return {
    past: nextPast,
    present: next,
    future: [],
    lastEditAt: now,
    lastEditKind: immediate ? 'immediate' : 'typing',
  }
}

export function undoEditorHistory(
  state: EditorHistoryState
): { state: EditorHistoryState; snapshot: EditorHistorySnapshot } | null {
  if (state.past.length === 0) return null
  const previous = state.past[state.past.length - 1]
  const nextPast = state.past.slice(0, -1)
  const nextFuture = [state.present, ...state.future].slice(0, EDITOR_HISTORY_MAX_STEPS)
  return {
    state: {
      past: nextPast,
      present: previous,
      future: nextFuture,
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
  const nextPast = [...state.past, state.present].slice(-EDITOR_HISTORY_MAX_STEPS)
  return {
    state: {
      past: nextPast,
      present: next,
      future: restFuture,
      lastEditAt: 0,
      lastEditKind: null,
    },
    snapshot: next,
  }
}

function restoreTextareaSelection(el: HTMLTextAreaElement | null, start: number, end: number): void {
  if (!el) return
  requestAnimationFrame(() => {
    try {
      el.setSelectionRange(start, end)
    } catch {
      // Ignore selection restoration errors when textarea unmounts.
    }
  })
}

export function useEditorHistory(initialValue = '') {
  const [history, setHistory] = useState<EditorHistoryState>(() => createEditorHistoryState(initialValue))
  const historyRef = useRef(history)
  historyRef.current = history

  const commit = useCallback((nextState: EditorHistoryState) => {
    historyRef.current = nextState
    setHistory(nextState)
  }, [])

  const recordChange = useCallback(
    (
      next: EditorHistorySnapshot,
      options?: { immediate?: boolean; previousSelection?: { start: number; end: number } }
    ) => {
      const updated = pushEditorHistory(historyRef.current, next, options)
      if (updated !== historyRef.current) {
        commit(updated)
      }
    },
    [commit]
  )

  const insertAtSelection = useCallback(
    (el: HTMLTextAreaElement | null, inserted: string, caretOffsetFromStart = inserted.length) => {
      const current = historyRef.current.present
      if (el && document.activeElement !== el) {
        el.focus()
      }
      const start = el ? (el.selectionStart ?? current.value.length) : current.value.length
      const end = el ? (el.selectionEnd ?? current.value.length) : current.value.length
      const nextValue = current.value.slice(0, start) + inserted + current.value.slice(end)
      const caret = start + caretOffsetFromStart
      const updated = pushEditorHistory(
        historyRef.current,
        { value: nextValue, selectionStart: caret, selectionEnd: caret },
        { immediate: true, previousSelection: { start, end } }
      )
      commit(updated)
      restoreTextareaSelection(el, caret, caret)
    },
    [commit]
  )

  const undo = useCallback(
    (el: HTMLTextAreaElement | null) => {
      const result = undoEditorHistory(historyRef.current)
      if (!result) return false
      if (el && document.activeElement !== el) el.focus()
      commit(result.state)
      restoreTextareaSelection(el, result.snapshot.selectionStart, result.snapshot.selectionEnd)
      return true
    },
    [commit]
  )

  const redo = useCallback(
    (el: HTMLTextAreaElement | null) => {
      const result = redoEditorHistory(historyRef.current)
      if (!result) return false
      if (el && document.activeElement !== el) el.focus()
      commit(result.state)
      restoreTextareaSelection(el, result.snapshot.selectionStart, result.snapshot.selectionEnd)
      return true
    },
    [commit]
  )

  const reset = useCallback(
    (value: string, selectionStart = value.length, selectionEnd = selectionStart) => {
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
    recordChange,
    insertAtSelection,
    undo,
    redo,
    reset,
  }
}
