import { BaseError } from '@shared/models/errors'
import type { ModelStreamPart } from '@shared/models/types'
import type {
  Message,
  MessageContentParts,
  MessageReasoningPart,
  MessageTextPart,
  MessageToolCallPart,
} from '@shared/types'
import type { ToolSet } from 'ai'

const AGENT_TERMINAL_TOOL_NAMES = new Set(['agent_complete', 'agent_blocked'])
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/
const SHORT_TRANSITION_MAX_CHARS = 24

export function isAgentTerminalTool(toolName: string | undefined): boolean {
  return typeof toolName === 'string' && AGENT_TERMINAL_TOOL_NAMES.has(toolName)
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function readTrimmedString(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return ''
}

function readStringList(...candidates: unknown[]): string[] {
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue
    const items = candidate
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && entry !== 'live_runtime_status')
    if (items.length > 0) {
      return Array.from(new Set(items))
    }
  }
  return []
}

function extractAgentTerminalFields(part: MessageToolCallPart): {
  summary: string
  userAction: string
  evidence: string[]
} {
  const resultRecord = asPlainRecord(part.result)
  const argsRecord = asPlainRecord(part.args)
  const summary = readTrimmedString(resultRecord?.summary, argsRecord?.summary)
  const userAction =
    part.toolName === 'agent_blocked'
      ? readTrimmedString(argsRecord?.user_action, resultRecord?.nextHint)
      : ''
  const evidence = readStringList(resultRecord?.evidence, argsRecord?.evidence)
  return { summary, userAction, evidence }
}

function normalizeComparisonText(value: string): string {
  return value.toLowerCase().replace(/[\s*_`>#~\-•·:：，,。.!！?？;；()（）[\]【】"'“”‘’]/g, '')
}

function textCoversPhrase(haystack: string, needle: string): boolean {
  const normNeedle = normalizeComparisonText(needle)
  if (!normNeedle) return true
  const normHaystack = normalizeComparisonText(haystack)
  if (!normHaystack) return false
  if (normHaystack.includes(normNeedle)) return true
  if (normNeedle.length >= 24) {
    const anchor = normNeedle.slice(0, 20)
    if (normHaystack.includes(anchor)) return true
    const needleLines = needle
      .split(/\r?\n/)
      .map((line) => normalizeComparisonText(line))
      .filter((line) => line.length >= 8)
    if (needleLines.length > 0) {
      const matched = needleLines.filter((line) => normHaystack.includes(line)).length
      if (matched / needleLines.length >= 0.6) return true
    }
  }
  return false
}

/**
 * Formats a completed `agent_complete` / `agent_blocked` tool call into clean,
 * user-facing Markdown prose so a reply is never trapped inside a collapsed tool card.
 */
export function formatAgentTerminalMarkdown(part: MessageToolCallPart): string {
  if (!isAgentTerminalTool(part.toolName)) return ''
  const { summary, userAction, evidence: rawEvidence } = extractAgentTerminalFields(part)

  const normalizedSummary = summary.replace(/\s+/g, ' ')
  const filteredEvidence = rawEvidence.filter((entry) => {
    if (!normalizedSummary) return true
    const normalizedEntry = entry.replace(/\s+/g, ' ')
    return !normalizedSummary.includes(normalizedEntry)
  })

  const sections: string[] = []
  if (summary) {
    sections.push(summary)
  }

  const preferZh = CJK_CHAR_RE.test(`${summary}\n${userAction}\n${filteredEvidence.join('\n')}`)

  if (userAction && (!normalizedSummary || !normalizedSummary.includes(userAction.replace(/\s+/g, ' ')))) {
    const label = preferZh ? '**需要你配合的操作**' : '**Action needed**'
    sections.push(`${label}\n${userAction}`)
  }

  if (filteredEvidence.length > 0) {
    sections.push(filteredEvidence.map((item) => `- ${item}`).join('\n'))
  }

  return sections.join('\n\n').trim()
}

export function getTrailingVisibleTextAfterLastWorkTool(contentParts: MessageContentParts): string {
  let lastWorkToolIndex = -1
  for (let i = 0; i < contentParts.length; i++) {
    const part = contentParts[i]
    if (part.type === 'tool-call' && !isAgentTerminalTool(part.toolName)) {
      lastWorkToolIndex = i
    }
  }
  const trailing: string[] = []
  for (let i = lastWorkToolIndex + 1; i < contentParts.length; i++) {
    const part = contentParts[i]
    if (part.type === 'text' && part.text.trim().length > 0) {
      trailing.push(part.text.trim())
    }
  }
  return trailing.join('\n\n')
}

export function hasVisibleTextAfterLastWorkTool(contentParts: MessageContentParts): boolean {
  return getTrailingVisibleTextAfterLastWorkTool(contentParts).length > 0
}

/**
 * Computes any missing user-facing Markdown prose from a completed terminal tool
 * call (`agent_complete` / `agent_blocked`) that was omitted or swallowed by a
 * brief transition lead-in sentence. Returns `''` when trailing prose already
 * covers the terminal reply (guaranteeing strict idempotency).
 */
export function buildMissingAgentTerminalMarkdown(part: MessageToolCallPart, trailingText: string): string {
  if (!isAgentTerminalTool(part.toolName) || part.state !== 'result') return ''
  const trimmedTrailing = trailingText.trim()
  if (!trimmedTrailing) {
    return formatAgentTerminalMarkdown(part)
  }

  const { summary, userAction, evidence: rawEvidence } = extractAgentTerminalFields(part)
  const preferZh = CJK_CHAR_RE.test(`${trimmedTrailing}\n${summary}\n${userAction}\n${rawEvidence.join('\n')}`)

  if (part.toolName === 'agent_blocked') {
    const hasSummary = !summary || textCoversPhrase(trimmedTrailing, summary)
    const hasUserAction = !userAction || textCoversPhrase(trimmedTrailing, userAction)
    if (hasSummary && hasUserAction) {
      return ''
    }
    const sections: string[] = []
    if (!hasSummary && summary) {
      sections.push(summary)
    }
    if (!hasUserAction && userAction) {
      const coveredBySummary = !hasSummary && summary && textCoversPhrase(summary, userAction)
      if (!coveredBySummary) {
        const label = preferZh ? '**需要你配合的操作**' : '**Action needed**'
        sections.push(`${label}\n${userAction}`)
      }
    }
    const combinedCovered = `${trimmedTrailing}\n${sections.join('\n')}`
    const missingEvidence = rawEvidence.filter((entry) => !textCoversPhrase(combinedCovered, entry))
    if (missingEvidence.length > 0) {
      sections.push(missingEvidence.map((item) => `- ${item}`).join('\n'))
    }
    return sections.join('\n\n').trim()
  }

  // `agent_complete`: if the model only emitted a brief transition phrase (e.g.
  // "命令跑完了，下面整理结论。") and placed the real answer inside `summary`,
  // append the complete summary and non-duplicate evidence.
  const trailingLen = trimmedTrailing.length
  const summaryLen = summary.length
  const isShortTransitionLeadIn =
    summaryLen > 0 &&
    trailingLen < SHORT_TRANSITION_MAX_CHARS &&
    summaryLen > trailingLen &&
    (summaryLen >= trailingLen * 1.5 || summaryLen - trailingLen >= 12) &&
    !textCoversPhrase(trimmedTrailing, summary)

  if (!isShortTransitionLeadIn) {
    return ''
  }

  const sections: string[] = [summary]
  const combinedCovered = `${trimmedTrailing}\n${summary}`
  const missingEvidence = rawEvidence.filter((entry) => !textCoversPhrase(combinedCovered, entry))
  if (missingEvidence.length > 0) {
    sections.push(missingEvidence.map((item) => `- ${item}`).join('\n'))
  }
  return sections.join('\n\n').trim()
}

/**
 * Ensures an assistant message that finished via `agent_complete` / `agent_blocked`
 * always contains complete visible Markdown reply text. Idempotent: once trailing
 * prose covers the terminal reply, returns `contentParts` unchanged.
 */
export function materializeAgentTerminalReply(contentParts: MessageContentParts): MessageContentParts {
  const trailingText = getTrailingVisibleTextAfterLastWorkTool(contentParts)
  for (let i = contentParts.length - 1; i >= 0; i--) {
    const part = contentParts[i]
    if (part.type === 'tool-call' && isAgentTerminalTool(part.toolName) && part.state === 'result') {
      const markdown = buildMissingAgentTerminalMarkdown(part, trailingText)
      if (!markdown) return contentParts
      return [...contentParts, { type: 'text', text: markdown }]
    }
  }
  return contentParts
}

export interface StreamProcessorCallbacks {
  onFileReceived: (mediaType: string, base64: string) => Promise<string>
}

export interface StreamProcessorState {
  contentParts: MessageContentParts
  currentTextPart: MessageTextPart | undefined
  currentReasoningPart: MessageReasoningPart | undefined
  usage: Message['usage']
  finishReason: string | undefined
}

export function createInitialState(initialParts?: MessageContentParts): StreamProcessorState {
  return {
    contentParts: initialParts ? [...initialParts] : [],
    currentTextPart: undefined,
    currentReasoningPart: undefined,
    usage: undefined,
    finishReason: undefined,
  }
}

export function finalizeReasoningDuration(part: MessageReasoningPart | undefined): void {
  if (part?.startTime && !part.duration) {
    part.duration = Date.now() - part.startTime
  }
}

function finalizeReasoningPartImmutable(
  contentParts: MessageContentParts,
  currentReasoningPart: MessageReasoningPart | undefined
): void {
  if (!currentReasoningPart?.startTime || currentReasoningPart.duration) return
  const idx = contentParts.lastIndexOf(currentReasoningPart)
  const finalized: MessageReasoningPart = {
    ...currentReasoningPart,
    duration: Date.now() - currentReasoningPart.startTime,
  }
  if (idx !== -1) {
    contentParts[idx] = finalized
  }
}

export async function processStreamChunk(
  chunk: ModelStreamPart<ToolSet>,
  state: StreamProcessorState,
  callbacks: StreamProcessorCallbacks
): Promise<{ state: StreamProcessorState; skipUpdate: boolean; statusChunk?: ModelStreamPart<ToolSet> }> {
  const { contentParts } = state
  let { currentTextPart, currentReasoningPart, usage, finishReason } = state

  switch (chunk.type) {
    case 'text-delta': {
      finalizeReasoningPartImmutable(contentParts, currentReasoningPart)
      currentReasoningPart = undefined
      if (currentTextPart) {
        const idx = contentParts.lastIndexOf(currentTextPart)
        const nextTextPart: MessageTextPart = { ...currentTextPart, text: currentTextPart.text + chunk.text }
        if (idx !== -1) {
          contentParts[idx] = nextTextPart
        } else {
          contentParts.push(nextTextPart)
        }
        currentTextPart = nextTextPart
      } else {
        currentTextPart = { type: 'text', text: chunk.text }
        contentParts.push(currentTextPart)
      }
      break
    }
    case 'reasoning-delta': {
      // Ignore whitespace-only reasoning before a reasoning block starts so empty
      // provider reasoning chunks do not split text parts, while preserving spaces
      // and newlines inside an active reasoning block.
      if (currentReasoningPart || chunk.text.trim()) {
        currentTextPart = undefined
        if (currentReasoningPart) {
          const idx = contentParts.lastIndexOf(currentReasoningPart)
          const nextReasoningPart: MessageReasoningPart = {
            ...currentReasoningPart,
            text: currentReasoningPart.text + chunk.text,
          }
          if (idx !== -1) {
            contentParts[idx] = nextReasoningPart
          } else {
            contentParts.push(nextReasoningPart)
          }
          currentReasoningPart = nextReasoningPart
        } else {
          currentReasoningPart = {
            type: 'reasoning',
            text: chunk.text,
            startTime: Date.now(),
          }
          contentParts.push(currentReasoningPart)
        }
      }
      break
    }
    case 'tool-call': {
      finalizeReasoningPartImmutable(contentParts, currentReasoningPart)
      currentTextPart = undefined
      currentReasoningPart = undefined
      const args = 'args' in chunk ? chunk.args : chunk.input
      const toolCallPart: MessageToolCallPart = {
        type: 'tool-call',
        state: 'call',
        toolCallId: chunk.toolCallId,
        toolName: chunk.toolName,
        args,
      }
      contentParts.push(toolCallPart)
      break
    }
    case 'tool-result': {
      const existingIdx = contentParts.findIndex(
        (part) => part.type === 'tool-call' && part.toolCallId === chunk.toolCallId
      )
      if (existingIdx !== -1) {
        const existing = contentParts[existingIdx] as MessageToolCallPart
        // Replace with a fresh object reference so React.memo(ToolCallPartUI) always re-renders
        // immediately when a tool transitions from spinning `call` to `result`.
        const updatedToolCall: MessageToolCallPart = {
          ...existing,
          state: 'result',
          result: 'result' in chunk ? chunk.result : chunk.output,
        }
        contentParts[existingIdx] = updatedToolCall
        if (isAgentTerminalTool(updatedToolCall.toolName)) {
          const fallbackMarkdown = buildMissingAgentTerminalMarkdown(
            updatedToolCall,
            getTrailingVisibleTextAfterLastWorkTool(contentParts)
          )
          if (fallbackMarkdown) {
            contentParts.push({ type: 'text', text: fallbackMarkdown })
            currentTextPart = undefined
          }
        }
      }
      break
    }
    case 'reset': {
      // Discard trailing text/reasoning accumulated during an aborted/restarted step
      // while preserving completed earlier tool-call / image / info parts.
      while (contentParts.length > 0) {
        const last = contentParts[contentParts.length - 1]
        if (last.type === 'text' || last.type === 'reasoning') {
          contentParts.pop()
        } else {
          break
        }
      }
      currentTextPart = undefined
      currentReasoningPart = undefined
      break
    }
    case 'tool-error': {
      finalizeReasoningPartImmutable(contentParts, currentReasoningPart)
      currentReasoningPart = undefined
      const existingIdx = contentParts.findIndex(
        (part) => part.type === 'tool-call' && part.toolCallId === chunk.toolCallId
      )
      if (existingIdx !== -1) {
        const existing = contentParts[existingIdx] as MessageToolCallPart
        contentParts[existingIdx] = {
          ...existing,
          state: 'error',
          result: {
            error: chunk.error instanceof Error ? chunk.error.message : String(chunk.error),
            errorCode: chunk.error instanceof BaseError ? chunk.error.code : undefined,
            input: chunk.input,
            toolName: chunk.toolName,
          },
        }
      }
      break
    }
    case 'file': {
      if (chunk.file.mediaType?.startsWith('image/') && chunk.file.base64) {
        finalizeReasoningPartImmutable(contentParts, currentReasoningPart)
        const storageKey = await callbacks.onFileReceived(chunk.file.mediaType, chunk.file.base64)
        contentParts.push({ type: 'image', storageKey })
        currentTextPart = undefined
        currentReasoningPart = undefined
      }
      break
    }
    case 'status': {
      return {
        state: { contentParts, currentTextPart, currentReasoningPart, usage, finishReason },
        skipUpdate: true,
        statusChunk: chunk,
      }
    }
    case 'finish': {
      finishReason = 'finishReason' in chunk ? chunk.finishReason : finishReason
      if ('totalUsage' in chunk && chunk.totalUsage) {
        usage = chunk.totalUsage as Message['usage']
      }
      break
    }
    case 'error': {
      break
    }
    default:
      break
  }

  return {
    state: { contentParts, currentTextPart, currentReasoningPart, usage, finishReason },
    skipUpdate: false,
  }
}
