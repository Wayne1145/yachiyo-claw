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

/**
 * Formats a completed `agent_complete` / `agent_blocked` tool call into clean,
 * user-facing Markdown prose so a reply is never trapped inside a collapsed tool card.
 */
export function formatAgentTerminalMarkdown(part: MessageToolCallPart): string {
  if (!isAgentTerminalTool(part.toolName)) return ''
  const resultRecord = asPlainRecord(part.result)
  const argsRecord = asPlainRecord(part.args)

  const summary = readTrimmedString(resultRecord?.summary, argsRecord?.summary)
  const userAction =
    part.toolName === 'agent_blocked'
      ? readTrimmedString(argsRecord?.user_action, resultRecord?.nextHint)
      : ''
  const rawEvidence = readStringList(resultRecord?.evidence, argsRecord?.evidence)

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

export function hasVisibleTextAfterLastWorkTool(contentParts: MessageContentParts): boolean {
  let lastWorkToolIndex = -1
  for (let i = 0; i < contentParts.length; i++) {
    const part = contentParts[i]
    if (part.type === 'tool-call' && !isAgentTerminalTool(part.toolName)) {
      lastWorkToolIndex = i
    }
  }
  for (let i = lastWorkToolIndex + 1; i < contentParts.length; i++) {
    const part = contentParts[i]
    if (part.type === 'text' && part.text.trim().length > 0) {
      return true
    }
  }
  return false
}

/**
 * Ensures an assistant message that finished via `agent_complete` / `agent_blocked`
 * always contains visible Markdown reply text. Idempotent: if visible prose already
 * exists after the last non-terminal tool call, returns `contentParts` unchanged.
 */
export function materializeAgentTerminalReply(contentParts: MessageContentParts): MessageContentParts {
  if (hasVisibleTextAfterLastWorkTool(contentParts)) {
    return contentParts
  }
  for (let i = contentParts.length - 1; i >= 0; i--) {
    const part = contentParts[i]
    if (part.type === 'tool-call' && isAgentTerminalTool(part.toolName) && part.state === 'result') {
      const markdown = formatAgentTerminalMarkdown(part)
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

export async function processStreamChunk(
  chunk: ModelStreamPart<ToolSet>,
  state: StreamProcessorState,
  callbacks: StreamProcessorCallbacks
): Promise<{ state: StreamProcessorState; skipUpdate: boolean; statusChunk?: ModelStreamPart<ToolSet> }> {
  const { contentParts } = state
  let { currentTextPart, currentReasoningPart, usage, finishReason } = state

  switch (chunk.type) {
    case 'text-delta': {
      finalizeReasoningDuration(currentReasoningPart)
      currentReasoningPart = undefined
      if (currentTextPart) {
        currentTextPart.text += chunk.text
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
          currentReasoningPart.text += chunk.text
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
      finalizeReasoningDuration(currentReasoningPart)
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
      const existing = contentParts.find((part) => part.type === 'tool-call' && part.toolCallId === chunk.toolCallId) as
        | MessageToolCallPart
        | undefined
      if (existing) {
        existing.state = 'result'
        existing.result = 'result' in chunk ? chunk.result : chunk.output
        if (isAgentTerminalTool(existing.toolName) && !hasVisibleTextAfterLastWorkTool(contentParts)) {
          const fallbackMarkdown = formatAgentTerminalMarkdown(existing)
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
      finalizeReasoningDuration(currentReasoningPart)
      const existing = contentParts.find((part) => part.type === 'tool-call' && part.toolCallId === chunk.toolCallId) as
        | MessageToolCallPart
        | undefined
      if (existing) {
        existing.state = 'error'
        existing.result = {
          error: chunk.error instanceof Error ? chunk.error.message : String(chunk.error),
          errorCode: chunk.error instanceof BaseError ? chunk.error.code : undefined,
          input: chunk.input,
          toolName: chunk.toolName,
        }
      }
      break
    }
    case 'file': {
      if (chunk.file.mediaType?.startsWith('image/') && chunk.file.base64) {
        finalizeReasoningDuration(currentReasoningPart)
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
