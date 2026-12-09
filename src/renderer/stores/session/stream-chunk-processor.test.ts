import type { ModelStreamPart } from '@shared/models/types'
import type { MessageReasoningPart } from '@shared/types/session'
import type { ToolSet } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import {
  createInitialState,
  finalizeReasoningDuration,
  materializeAgentTerminalReply,
  processStreamChunk,
  type StreamProcessorCallbacks,
} from './stream-chunk-processor'

const callbacks: StreamProcessorCallbacks = {
  onFileReceived: vi.fn(async () => 'mock-storage-key'),
}

function chunk(type: string, data: Record<string, unknown> = {}): ModelStreamPart<ToolSet> {
  return { type, ...data } as ModelStreamPart<ToolSet>
}

describe('createInitialState', () => {
  it('creates empty state', () => {
    const state = createInitialState()
    expect(state.contentParts).toEqual([])
    expect(state.currentTextPart).toBeUndefined()
    expect(state.currentReasoningPart).toBeUndefined()
    expect(state.usage).toBeUndefined()
    expect(state.finishReason).toBeUndefined()
  })

  it('creates state with initial parts', () => {
    const parts = [{ type: 'text' as const, text: 'hello' }]
    const state = createInitialState(parts)
    expect(state.contentParts).toHaveLength(1)
    expect(state.contentParts[0]).toEqual({ type: 'text', text: 'hello' })
  })
})

describe('finalizeReasoningDuration', () => {
  it('sets duration when startTime exists and duration is missing', () => {
    const part: MessageReasoningPart = {
      type: 'reasoning',
      text: 'thinking',
      startTime: Date.now() - 1000,
    }
    finalizeReasoningDuration(part)
    expect(part.duration).toBeGreaterThan(0)
  })

  it('does nothing when part is undefined', () => {
    expect(() => finalizeReasoningDuration(undefined)).not.toThrow()
  })

  it('does nothing when duration already set', () => {
    const part = { type: 'reasoning' as const, text: 'thinking', startTime: Date.now() - 1000, duration: 500 }
    finalizeReasoningDuration(part)
    expect(part.duration).toBe(500)
  })
})

describe('processStreamChunk', () => {
  it('handles text-delta by appending to content parts', async () => {
    const state = createInitialState()
    const result = await processStreamChunk(chunk('text-delta', { text: 'Hello' }), state, callbacks)
    expect(result.skipUpdate).toBe(false)
    expect(result.state.contentParts).toHaveLength(1)
    expect(result.state.contentParts[0]).toEqual({ type: 'text', text: 'Hello' })
  })

  it('handles consecutive text-delta by concatenating', async () => {
    const state = createInitialState()
    const r1 = await processStreamChunk(chunk('text-delta', { text: 'Hello' }), state, callbacks)
    const r2 = await processStreamChunk(chunk('text-delta', { text: ' world' }), r1.state, callbacks)
    expect(r2.state.contentParts).toHaveLength(1)
    expect(r2.state.contentParts[0]).toEqual({ type: 'text', text: 'Hello world' })
  })

  it('handles reasoning-delta', async () => {
    const state = createInitialState()
    const result = await processStreamChunk(chunk('reasoning-delta', { text: 'Thinking...' }), state, callbacks)
    expect(result.state.contentParts).toHaveLength(1)
    expect(result.state.contentParts[0]).toMatchObject({ type: 'reasoning', text: 'Thinking...' })
    expect(result.state.currentReasoningPart).toBeDefined()
  })

  it('ignores empty reasoning-delta', async () => {
    const state = createInitialState()
    const result = await processStreamChunk(chunk('reasoning-delta', { text: '   ' }), state, callbacks)
    expect(result.state.contentParts).toHaveLength(0)
  })

  it('preserves whitespace-only reasoning-delta inside an active reasoning block', async () => {
    const state = createInitialState()
    const r1 = await processStreamChunk(chunk('reasoning-delta', { text: 'Step 1' }), state, callbacks)
    const r2 = await processStreamChunk(chunk('reasoning-delta', { text: '\n\n' }), r1.state, callbacks)
    const r3 = await processStreamChunk(chunk('reasoning-delta', { text: ' ' }), r2.state, callbacks)
    const r4 = await processStreamChunk(chunk('reasoning-delta', { text: 'Step 2' }), r3.state, callbacks)
    expect(r4.state.contentParts).toHaveLength(1)
    expect(r4.state.contentParts[0]).toMatchObject({ type: 'reasoning', text: 'Step 1\n\n Step 2' })
  })

  it('handles tool-call', async () => {
    const state = createInitialState()
    const result = await processStreamChunk(
      chunk('tool-call', { toolCallId: 'tc1', toolName: 'search', args: { q: 'test' } }),
      state,
      callbacks
    )
    expect(result.state.contentParts).toHaveLength(1)
    expect(result.state.contentParts[0]).toMatchObject({
      type: 'tool-call',
      state: 'call',
      toolCallId: 'tc1',
      toolName: 'search',
    })
  })

  it('handles tool-result by updating existing tool-call', async () => {
    const state = createInitialState()
    const r1 = await processStreamChunk(
      chunk('tool-call', { toolCallId: 'tc1', toolName: 'search', args: {} }),
      state,
      callbacks
    )
    const r2 = await processStreamChunk(
      chunk('tool-result', { toolCallId: 'tc1', result: { data: 'found' } }),
      r1.state,
      callbacks
    )
    const part = r2.state.contentParts[0] as { state: string; result: unknown }
    expect(part.state).toBe('result')
    expect(part.result).toEqual({ data: 'found' })
  })

  it('handles tool-error by updating existing tool-call', async () => {
    const state = createInitialState()
    const r1 = await processStreamChunk(
      chunk('tool-call', { toolCallId: 'tc1', toolName: 'search', args: {} }),
      state,
      callbacks
    )
    const r2 = await processStreamChunk(
      chunk('tool-error', { toolCallId: 'tc1', error: new Error('failed'), input: {}, toolName: 'search' }),
      r1.state,
      callbacks
    )
    const part = r2.state.contentParts[0] as { state: string; result: { error: string } }
    expect(part.state).toBe('error')
    expect(part.result.error).toBe('failed')
  })

  it('handles file chunk by calling onFileReceived callback', async () => {
    const mockCallback = { onFileReceived: vi.fn(async () => 'stored-key') }
    const state = createInitialState()
    const result = await processStreamChunk(
      chunk('file', { file: { mediaType: 'image/png', base64: 'abc123' } }),
      state,
      mockCallback
    )
    expect(mockCallback.onFileReceived).toHaveBeenCalledWith('image/png', 'abc123')
    expect(result.state.contentParts).toHaveLength(1)
    expect(result.state.contentParts[0]).toEqual({ type: 'image', storageKey: 'stored-key' })
  })

  it('handles status chunk by returning skipUpdate=true with statusChunk', async () => {
    const state = createInitialState()
    const statusData = chunk('status', { status: 'Processing...' })
    const result = await processStreamChunk(statusData, state, callbacks)
    expect(result.skipUpdate).toBe(true)
    expect(result.statusChunk).toBe(statusData)
  })

  it('handles finish chunk with totalUsage and finishReason', async () => {
    const state = createInitialState()
    const result = await processStreamChunk(
      chunk('finish', { finishReason: 'stop', totalUsage: { promptTokens: 10, completionTokens: 20 } }),
      state,
      callbacks
    )
    expect(result.state.finishReason).toBe('stop')
    expect(result.state.usage).toEqual({ promptTokens: 10, completionTokens: 20 })
  })

  it('handles error chunk without crashing', async () => {
    const state = createInitialState()
    const result = await processStreamChunk(chunk('error'), state, callbacks)
    expect(result.skipUpdate).toBe(false)
    expect(result.state.contentParts).toHaveLength(0)
  })

  it('materializes Markdown reply text when agent_complete finishes without visible post-tool text', async () => {
    let state = createInitialState()
    state = (
      await processStreamChunk(
        chunk('tool-call', { toolCallId: 'tc-bash', toolName: 'sandbox_bash', args: { command: 'uname -a' } }),
        state,
        callbacks
      )
    ).state
    state = (
      await processStreamChunk(
        chunk('tool-result', { toolCallId: 'tc-bash', result: { stdout: 'Linux ubuntu 6.8' } }),
        state,
        callbacks
      )
    ).state
    state = (
      await processStreamChunk(
        chunk('tool-call', {
          toolCallId: 'tc-done',
          toolName: 'agent_complete',
          args: {
            summary: '本地 Ubuntu 24.04 环境正常运行。',
            evidence: ['uname -a: Linux ubuntu 6.8', '本地 Ubuntu 24.04 环境正常运行。'],
          },
        }),
        state,
        callbacks
      )
    ).state
    const finished = await processStreamChunk(
      chunk('tool-result', {
        toolCallId: 'tc-done',
        result: {
          ok: true,
          code: 'agent_completed',
          summary: '本地 Ubuntu 24.04 环境正常运行。',
          evidence: ['uname -a: Linux ubuntu 6.8', '本地 Ubuntu 24.04 环境正常运行。'],
        },
      }),
      state,
      callbacks
    )

    const textParts = finished.state.contentParts.filter((part) => part.type === 'text')
    expect(textParts).toHaveLength(1)
    expect(textParts[0]).toEqual({
      type: 'text',
      text: '本地 Ubuntu 24.04 环境正常运行。\n\n- uname -a: Linux ubuntu 6.8',
    })
    // Re-running materialization on finalize is strictly idempotent.
    expect(materializeAgentTerminalReply(finished.state.contentParts)).toBe(finished.state.contentParts)
  })

  it('does not duplicate reply text when the model already streamed Markdown before agent_complete', async () => {
    let state = createInitialState()
    state = (
      await processStreamChunk(
        chunk('tool-call', { toolCallId: 'tc-bash', toolName: 'sandbox_bash', args: { command: 'uname -a' } }),
        state,
        callbacks
      )
    ).state
    state = (
      await processStreamChunk(
        chunk('tool-result', { toolCallId: 'tc-bash', result: { stdout: 'Linux' } }),
        state,
        callbacks
      )
    ).state
    state = (
      await processStreamChunk(chunk('text-delta', { text: '已经完成 Ubuntu 环境检查，一切正常。' }), state, callbacks)
    ).state
    state = (
      await processStreamChunk(
        chunk('tool-call', {
          toolCallId: 'tc-done',
          toolName: 'agent_complete',
          args: { summary: 'Ubuntu checked', evidence: ['uname -a'] },
        }),
        state,
        callbacks
      )
    ).state
    const finished = await processStreamChunk(
      chunk('tool-result', {
        toolCallId: 'tc-done',
        result: { ok: true, code: 'agent_completed', summary: 'Ubuntu checked', evidence: ['uname -a'] },
      }),
      state,
      callbacks
    )

    const textParts = finished.state.contentParts.filter((part) => part.type === 'text')
    expect(textParts).toHaveLength(1)
    expect(textParts[0]).toEqual({ type: 'text', text: '已经完成 Ubuntu 环境检查，一切正常。' })
  })

  it('materializes final summary even if the model only streamed a pre-tool intro before running tools', async () => {
    let state = createInitialState()
    state = (await processStreamChunk(chunk('text-delta', { text: '我先帮你检查一下环境。' }), state, callbacks)).state
    state = (
      await processStreamChunk(
        chunk('tool-call', { toolCallId: 'tc-1', toolName: 'sandbox_bash', args: { command: 'lsb_release -a' } }),
        state,
        callbacks
      )
    ).state
    state = (
      await processStreamChunk(chunk('tool-result', { toolCallId: 'tc-1', result: { stdout: 'Ubuntu 24.04' } }), state, callbacks)
    ).state
    state = (
      await processStreamChunk(
        chunk('tool-call', {
          toolCallId: 'tc-blocked',
          toolName: 'agent_blocked',
          args: {
            summary: 'Ubuntu 24.04 插件尚未安装。',
            blocker_code: 'ubuntu_missing',
            evidence: ['ubuntu-runtime_status: not_installed'],
            user_action: '请先在插件中心安装 Ubuntu 运行时插件。',
          },
        }),
        state,
        callbacks
      )
    ).state
    const finished = await processStreamChunk(
      chunk('tool-result', {
        toolCallId: 'tc-blocked',
        result: {
          ok: false,
          code: 'ubuntu_missing',
          summary: 'Ubuntu 24.04 插件尚未安装。',
          evidence: ['ubuntu-runtime_status: not_installed'],
          nextHint: '请先在插件中心安装 Ubuntu 运行时插件。',
        },
      }),
      state,
      callbacks
    )

    const textParts = finished.state.contentParts.filter((part) => part.type === 'text')
    expect(textParts).toHaveLength(2)
    expect(textParts[1]).toEqual({
      type: 'text',
      text: 'Ubuntu 24.04 插件尚未安装。\n\n**需要你配合的操作**\n请先在插件中心安装 Ubuntu 运行时插件。\n\n- ubuntu-runtime_status: not_installed',
    })
  })

  it('handles reset chunk by discarding trailing text/reasoning while keeping prior tool calls', async () => {
    let state = createInitialState()
    state = (
      await processStreamChunk(
        chunk('tool-call', { toolCallId: 'tc-1', toolName: 'search', args: { q: 'docs' } }),
        state,
        callbacks
      )
    ).state
    state = (
      await processStreamChunk(chunk('tool-result', { toolCallId: 'tc-1', result: { ok: true } }), state, callbacks)
    ).state
    state = (await processStreamChunk(chunk('reasoning-delta', { text: 'stale thought' }), state, callbacks)).state
    state = (await processStreamChunk(chunk('text-delta', { text: 'partial dirty output' }), state, callbacks)).state

    const resetResult = await processStreamChunk(chunk('reset'), state, callbacks)
    expect(resetResult.skipUpdate).toBe(false)
    expect(resetResult.state.contentParts).toHaveLength(1)
    expect(resetResult.state.contentParts[0]).toMatchObject({ type: 'tool-call', toolCallId: 'tc-1', state: 'result' })
    expect(resetResult.state.currentTextPart).toBeUndefined()
    expect(resetResult.state.currentReasoningPart).toBeUndefined()
  })

  it('appends full agent_complete summary and evidence when trailing text is only a brief transition lead-in', async () => {
    let state = createInitialState()
    state = (
      await processStreamChunk(
        chunk('tool-call', { toolCallId: 'tc-1', toolName: 'sandbox_bash', args: { command: 'uname -a' } }),
        state,
        callbacks
      )
    ).state
    state = (
      await processStreamChunk(
        chunk('tool-result', { toolCallId: 'tc-1', result: { stdout: 'Linux 6.8' } }),
        state,
        callbacks
      )
    ).state
    state = (
      await processStreamChunk(chunk('text-delta', { text: '命令跑完了，下面整理结论。' }), state, callbacks)
    ).state
    state = (
      await processStreamChunk(
        chunk('tool-call', {
          toolCallId: 'tc-done',
          toolName: 'agent_complete',
          args: {
            summary: '本地 Ubuntu 24.04 环境正常运行，内核为 Linux 6.8，Node v22 与 Python 3.12 均已就绪。',
            evidence: ['uname -a: Linux 6.8'],
          },
        }),
        state,
        callbacks
      )
    ).state
    const finished = await processStreamChunk(
      chunk('tool-result', {
        toolCallId: 'tc-done',
        result: {
          ok: true,
          code: 'agent_completed',
          summary: '本地 Ubuntu 24.04 环境正常运行，内核为 Linux 6.8，Node v22 与 Python 3.12 均已就绪。',
          evidence: ['uname -a: Linux 6.8'],
        },
      }),
      state,
      callbacks
    )

    const textParts = finished.state.contentParts.filter((part) => part.type === 'text')
    expect(textParts).toHaveLength(2)
    expect(textParts[1].text).toContain('本地 Ubuntu 24.04 环境正常运行')
    expect(textParts[1].text).toContain('- uname -a: Linux 6.8')
    // Strictly idempotent on repeated materialization.
    expect(materializeAgentTerminalReply(finished.state.contentParts)).toBe(finished.state.contentParts)
  })

  it('appends missing user_action and blocker summary when agent_blocked follows a short prose hint', async () => {
    let state = createInitialState()
    state = (
      await processStreamChunk(
        chunk('tool-call', { toolCallId: 'tc-1', toolName: 'sandbox_bash', args: { command: 'ls /sdcard' } }),
        state,
        callbacks
      )
    ).state
    state = (
      await processStreamChunk(chunk('tool-result', { toolCallId: 'tc-1', result: { error: 'EACCES' } }), state, callbacks)
    ).state
    state = (await processStreamChunk(chunk('text-delta', { text: '需要你授权。' }), state, callbacks)).state
    state = (
      await processStreamChunk(
        chunk('tool-call', {
          toolCallId: 'tc-blocked',
          toolName: 'agent_blocked',
          args: {
            summary: '无法访问外部存储目录，缺少文件管理权限。',
            blocker_code: 'permission_denied',
            evidence: ['ls /sdcard: EACCES'],
            user_action: '请在系统设置中为本应用开启全部文件访问权限，然后重试。',
          },
        }),
        state,
        callbacks
      )
    ).state
    const finished = await processStreamChunk(
      chunk('tool-result', {
        toolCallId: 'tc-blocked',
        result: {
          ok: false,
          code: 'permission_denied',
          summary: '无法访问外部存储目录，缺少文件管理权限。',
          evidence: ['ls /sdcard: EACCES'],
          nextHint: '请在系统设置中为本应用开启全部文件访问权限，然后重试。',
        },
      }),
      state,
      callbacks
    )

    const textParts = finished.state.contentParts.filter((part) => part.type === 'text')
    expect(textParts).toHaveLength(2)
    expect(textParts[1].text).toContain('无法访问外部存储目录，缺少文件管理权限。')
    expect(textParts[1].text).toContain('**需要你配合的操作**')
    expect(textParts[1].text).toContain('请在系统设置中为本应用开启全部文件访问权限，然后重试。')
    expect(textParts[1].text).toContain('- ls /sdcard: EACCES')
    // Re-running materialization does not append again.
    expect(materializeAgentTerminalReply(finished.state.contentParts)).toBe(finished.state.contentParts)
  })

  it('produces new immutable part references on tool-result, tool-error, text-delta, and reasoning-delta so React.memo updates', async () => {
    // tool-call -> tool-result must replace the part object reference
    const call1 = await processStreamChunk(
      chunk('tool-call', { toolCallId: 'tc-imm-1', toolName: 'sandbox_bash', args: { command: 'ls' } }),
      createInitialState(),
      callbacks
    )
    const callPartBefore = call1.state.contentParts[0]
    const res1 = await processStreamChunk(
      chunk('tool-result', { toolCallId: 'tc-imm-1', result: { stdout: 'ok' } }),
      call1.state,
      callbacks
    )
    expect(res1.state.contentParts[0]).not.toBe(callPartBefore)
    expect(callPartBefore).toMatchObject({ state: 'call' })
    expect(res1.state.contentParts[0]).toMatchObject({ state: 'result', result: { stdout: 'ok' } })

    // tool-call -> tool-error must replace the part object reference
    const call2 = await processStreamChunk(
      chunk('tool-call', { toolCallId: 'tc-imm-2', toolName: 'sandbox_bash', args: { command: 'bad' } }),
      createInitialState(),
      callbacks
    )
    const errPartBefore = call2.state.contentParts[0]
    const errRes = await processStreamChunk(
      chunk('tool-error', { toolCallId: 'tc-imm-2', error: new Error('boom'), input: {}, toolName: 'sandbox_bash' }),
      call2.state,
      callbacks
    )
    expect(errRes.state.contentParts[0]).not.toBe(errPartBefore)
    expect(errPartBefore).toMatchObject({ state: 'call' })
    expect(errRes.state.contentParts[0]).toMatchObject({ state: 'error' })

    // consecutive reasoning-delta & reasoning -> text duration finalization must be immutable
    const r1 = await processStreamChunk(chunk('reasoning-delta', { text: 'step 1' }), createInitialState(), callbacks)
    const reasoningBefore = r1.state.contentParts[0]
    const r2 = await processStreamChunk(chunk('reasoning-delta', { text: ' step 2' }), r1.state, callbacks)
    expect(r2.state.contentParts[0]).not.toBe(reasoningBefore)
    expect(reasoningBefore).toMatchObject({ text: 'step 1' })
    const reasoningBeforeText = r2.state.contentParts[0]
    const t1 = await processStreamChunk(chunk('text-delta', { text: 'Answer' }), r2.state, callbacks)
    expect(t1.state.contentParts[0]).not.toBe(reasoningBeforeText)
    expect(t1.state.contentParts[0]).toMatchObject({ type: 'reasoning', duration: expect.any(Number) })

    // consecutive text-delta must replace the text part object reference
    const textBefore = t1.state.contentParts[1]
    const t2 = await processStreamChunk(chunk('text-delta', { text: ' complete' }), t1.state, callbacks)
    expect(t2.state.contentParts[1]).not.toBe(textBefore)
    expect(textBefore).toEqual({ type: 'text', text: 'Answer' })
    expect(t2.state.contentParts[1]).toEqual({ type: 'text', text: 'Answer complete' })
  })
})
