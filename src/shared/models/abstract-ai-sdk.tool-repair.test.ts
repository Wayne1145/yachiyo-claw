import type { JSONSchema7, LanguageModelV3ToolCall } from '@ai-sdk/provider'
import { type ModelMessage, pruneMessages, tool } from 'ai'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  createAgentStepHook,
  isThinkingIncompatibleWithForcedToolChoice,
  pruneOrphanedReasoningMessages,
  repairWrappedToolCall,
} from './abstract-ai-sdk'

const tools = {
  sandbox_write: tool({
    inputSchema: z.object({ path: z.string(), content: z.string() }),
  }),
}

const baseCall: LanguageModelV3ToolCall = {
  type: 'tool-call',
  toolCallId: 'call-1',
  toolName: 'sandbox_write',
  input: '',
}

const inputSchema = async (): Promise<JSONSchema7> => ({
  type: 'object' as const,
  properties: { path: { type: 'string' as const }, content: { type: 'string' as const } },
  required: ['path', 'content'],
})

describe('repairWrappedToolCall', () => {
  it.each(['arguments', 'input'])('unwraps a single %s object', async (wrapper) => {
    const repaired = await repairWrappedToolCall({
      toolCall: { ...baseCall, input: JSON.stringify({ [wrapper]: { path: 'index.html', content: 'ok' } }) },
      tools,
      inputSchema,
      system: undefined,
      messages: [],
      error: {} as never,
    })

    expect(repaired && JSON.parse(repaired.input)).toEqual({ path: 'index.html', content: 'ok' })
  })

  it('does not guess unknown tools or malformed argument text', async () => {
    const unknown = await repairWrappedToolCall({
      toolCall: { ...baseCall, toolName: 'missing', input: '{"arguments":{}}' },
      tools,
      inputSchema,
      system: undefined,
      messages: [],
      error: {} as never,
    })
    const malformed = await repairWrappedToolCall({
      toolCall: { ...baseCall, input: '{"arguments":"not-json"}' },
      tools,
      inputSchema,
      system: undefined,
      messages: [],
      error: {} as never,
    })

    expect(unknown).toBeNull()
    expect(malformed).toBeNull()
  })
})

describe('pruneOrphanedReasoningMessages', () => {
  it('drops orphaned reasoning items left behind when pruneMessages strips older android_observe tool calls', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Open settings' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'Need to inspect screen first',
            providerOptions: { openai: { itemId: 'rs_step1', reasoningEncryptedContent: 'enc_1' } },
          },
          { type: 'tool-call', toolCallId: 'call_obs_1', toolName: 'android_observe', input: {} },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call_obs_1',
            toolName: 'android_observe',
            output: { type: 'text', value: 'screen-tree-1' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'Now observe updated screen',
            providerOptions: { openai: { itemId: 'rs_step2', reasoningEncryptedContent: 'enc_2' } },
          },
          { type: 'tool-call', toolCallId: 'call_obs_2', toolName: 'android_observe', input: {} },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call_obs_2',
            toolName: 'android_observe',
            output: { type: 'text', value: 'screen-tree-2' },
          },
        ],
      },
    ]

    const afterPrune = pruneMessages({
      messages,
      toolCalls: [{ type: 'before-last-2-messages', tools: ['android_observe'] }],
    })
    // Verify the bug condition: pruneMessages kept the orphaned rs_step1 reasoning without its tool-call.
    expect(afterPrune.some((m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.length === 1 && m.content[0].type === 'reasoning')).toBe(true)

    const cleaned = pruneOrphanedReasoningMessages(afterPrune)
    // Orphaned step-1 assistant message must be removed completely, while step-2 reasoning + tool-call stays intact.
    expect(cleaned).toHaveLength(3)
    expect(cleaned[0].role).toBe('user')
    expect(cleaned[1].role).toBe('assistant')
    expect(Array.isArray(cleaned[1].content) && cleaned[1].content.map((p) => p.type)).toEqual([
      'reasoning',
      'tool-call',
    ])
    expect(cleaned[2].role).toBe('tool')
  })

  it('strips an orphaned reasoning block followed by another reasoning block or empty text while keeping paired blocks', () => {
    const messages: ModelMessage[] = [
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'orphaned-1' },
          { type: 'reasoning', text: 'paired-2' },
          { type: 'tool-call', toolCallId: 'c1', toolName: 'android_tap', input: { x: 1, y: 2 } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'orphaned-before-empty-text' },
          { type: 'text', text: '' },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'paired-with-text' },
          { type: 'text', text: 'All set.' },
        ],
      },
    ]

    const cleaned = pruneOrphanedReasoningMessages(messages)
    expect(cleaned).toHaveLength(2)
    expect(cleaned[0].content).toEqual([
      { type: 'reasoning', text: 'paired-2' },
      { type: 'tool-call', toolCallId: 'c1', toolName: 'android_tap', input: { x: 1, y: 2 } },
    ])
    expect(cleaned[1].content).toEqual([
      { type: 'reasoning', text: 'paired-with-text' },
      { type: 'text', text: 'All set.' },
    ])
  })
})

describe('Anthropic thinking + Agent forced toolChoice compatibility', () => {
  it('detects Anthropic thinking enabled via providerOptions or OpenRouter Claude reasoning', () => {
    expect(
      isThinkingIncompatibleWithForcedToolChoice(
        { providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 4096 } } } },
        undefined,
        'claude-sonnet-4-5'
      )
    ).toBe(true)

    expect(
      isThinkingIncompatibleWithForcedToolChoice(
        { providerOptions: { anthropic: { thinking: { type: 'disabled' } } } },
        undefined,
        'claude-sonnet-4-5'
      )
    ).toBe(false)

    expect(
      isThinkingIncompatibleWithForcedToolChoice(
        undefined,
        { providerOptions: { openrouter: { reasoning: { effort: 'high' } } } },
        'anthropic/claude-sonnet-4'
      )
    ).toBe(true)

    expect(
      isThinkingIncompatibleWithForcedToolChoice(
        undefined,
        { providerOptions: { openrouter: { reasoning: { effort: 'high' } } } },
        'openai/gpt-5'
      )
    ).toBe(false)
  })

  it('downgrades Agent step toolChoice from required to auto when forced tool choice is disabled', async () => {
    const baseHook = createAgentStepHook({ agentMode: true, tools })
    const thinkingHook = createAgentStepHook({ agentMode: true, tools, disableForcedToolChoice: true })
    const stepInput = {
      stepNumber: 0,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'run check' }] }] as ModelMessage[],
    }

    const baseResult = await baseHook?.(stepInput)
    const thinkingResult = await thinkingHook?.(stepInput)

    expect(baseResult?.toolChoice).toBe('required')
    expect(thinkingResult?.toolChoice).toBe('auto')
  })
})
