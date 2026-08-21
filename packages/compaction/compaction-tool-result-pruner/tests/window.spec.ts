/**
 * Tests for the round-window pointerization pass: out-of-window tool results
 * and reasoning rounds are spilled and replaced by `read_spill` pointers,
 * in-window content stays inline, repeated passes are idempotent, storage
 * failures degrade best-effort, and the registered `read_spill` tool reads
 * spilled artifacts back by their opaque id.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId, createMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { SpillId, SpillLocator, SpillStore } from '@deepseek-ai/dsh-spill'
import type { ReadTextSpill, SaveTextSpill, SpillRef, SpillText } from '@deepseek-ai/dsh-spill'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import ToolResultPruner, {
  REASONING_POINTER_PREFIX,
  TOOL_RESULT_POINTER_PREFIX,
  reasoningPointer,
  toolResultPointer,
} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { ToolResultPruneConfig } from '@deepseek-ai/dsh-compaction-tool-result-pruner'

const MODEL = 'test-model'
const SIGNAL = new AbortController().signal

/** In-memory spill backend exercising the service seam without the filesystem. */
class MemorySpillStore extends SpillStore {
  readonly artifacts = new Map<string, { content: string; bytes: number }>()
  private counter = 0
  async saveText(input: SaveTextSpill): Promise<SpillRef> {
    const id = `mem-${++this.counter}`
    this.artifacts.set(id, { content: input.content, bytes: Buffer.byteLength(input.content, 'utf8') })
    return {
      id: SpillId(id),
      locator: SpillLocator(`mem://${id}`),
      bytes: Buffer.byteLength(input.content, 'utf8'),
      retrievalHint: '',
    }
  }
  async readText(input: ReadTextSpill): Promise<SpillText> {
    const artifact = this.artifacts.get(input.id)
    if (artifact === undefined) throw new Error(`unknown spill id ${input.id}`)
    const offset = input.offset ?? 0
    const limit = input.limit ?? 65536
    const points = Array.from(artifact.content)
    return {
      text: points.slice(offset, offset + limit).join(''),
      bytes: artifact.bytes,
      truncated: offset + limit < points.length,
    }
  }
}

/** Backend whose storage always fails — the pass must keep inline content. */
class FailingStore extends SpillStore {
  async saveText(_input: SaveTextSpill): Promise<SpillRef> {
    throw new Error('disk full')
  }
  async readText(_input: ReadTextSpill): Promise<SpillText> {
    throw new Error('disk full')
  }
}

async function setup(
  config: ToolResultPruneConfig = {},
  options: { tools?: boolean } = {},
): Promise<{ ctx: Context; store: MemorySpillStore }> {
  const ctx = new Context()
  void new TokenMeter(ctx)
  const store = new MemorySpillStore(ctx)
  if (options.tools === true) {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
  }
  void new ToolResultPruner(ctx, config)
  return { ctx, store }
}

/** One completed tool step whose result carries `content`; returns the result seq. */
function appendToolStep(
  session: Session,
  turn: number,
  call: string,
  content: ContentBlock[],
): number {
  const callId = CallId(call)
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    turn,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: '{}' }],
      source: { kind: 'model', provider: MODEL, model: MODEL },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn, step: 1, callId, name: 'bash', arguments: '{}' })
  const result = session.append('tool/result', {
    turn,
    step: 1,
    message: createToolResultMessage({ callId, content, isError: false }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return result.seq
}

/** One completed assistant step carrying a reasoning block; returns its seq. */
function appendReasoningStep(session: Session, turn: number, reasoning: string): number {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  const message = session.append('assistant/message', {
    turn,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [
        { type: 'reasoning', text: reasoning },
        { type: 'text', text: `visible-${turn}` },
      ],
      source: { kind: 'model', provider: MODEL, model: MODEL },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return message.seq
}

/** Model-visible text of the current tool-result surface nodes, in order. */
function toolResultTexts(session: Session): string[] {
  return [...session.surface.nodes]
    .map(seq => session.events[seq])
    .filter((event): event is Extract<NonNullable<typeof event>, { type: 'tool/result' }> => event?.type === 'tool/result')
    .map((event) => {
      const block = event.data.message.content[0].content[0]
      return block?.type === 'text' ? block.text : ''
    })
}

describe('windowSession tool-result window', () => {
  it('keeps the most recent tool-call steps inline and pointerizes older results', async () => {
    const { ctx, store } = await setup({ retainRecentToolRounds: 2 })
    const session = Session.create(SessionId('w1'))
    const seq1 = appendToolStep(session, 1, 'c1', [{ type: 'text', text: 'first result' }])
    const seq2 = appendToolStep(session, 2, 'c2', [{ type: 'text', text: 'second result' }])
    appendToolStep(session, 3, 'c3', [{ type: 'text', text: 'third result' }])
    appendToolStep(session, 4, 'c4', [{ type: 'text', text: 'fourth result' }])

    const result = await ctx.toolResultPruner.windowSession(session)
    expect(result.windowed.map(entry => entry.kind)).toEqual(['tool-result', 'tool-result'])
    expect(result.windowed.map(entry => entry.originalSeq)).toEqual([seq1, seq2])

    const texts = toolResultTexts(session)
    expect(texts[0]!.startsWith(TOOL_RESULT_POINTER_PREFIX)).toBe(true)
    expect(texts[1]!.startsWith(TOOL_RESULT_POINTER_PREFIX)).toBe(true)
    expect(texts[2]).toBe('third result')
    expect(texts[3]).toBe('fourth result')

    // The spill artifacts hold the full original text; the durable log keeps it too.
    const first = result.windowed[0]!
    expect(store.artifacts.get(first.spillId)!.content).toBe('first result')
    const original = session.events[first.originalSeq]
    expect(original?.type).toBe('tool/result')
    const originalText = (original as SessionEvent<'tool/result'>).data.message.content[0].content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map(block => block.text)
      .join('')
    expect(originalText).toBe('first result')

    // Every replacement is paired with its shadow-price event.
    const pruned = session.events.filter(event => event.type === 'compaction/prune')
    expect(pruned.map(event => event.data.shadowedSeqs)).toEqual([[seq1], [seq2]])
  })

  it('is idempotent: a second pass does not re-spill the pointers', async () => {
    const { ctx, store } = await setup({ retainRecentToolRounds: 1 })
    const session = Session.create(SessionId('w2'))
    appendToolStep(session, 1, 'c1', [{ type: 'text', text: 'old' }])
    appendToolStep(session, 2, 'c2', [{ type: 'text', text: 'new' }])
    const first = await ctx.toolResultPruner.windowSession(session)
    expect(first.windowed).toHaveLength(1)
    const again = await ctx.toolResultPruner.windowSession(session)
    expect(again.windowed).toHaveLength(0)
    expect(store.artifacts.size).toBe(1)
  })

  it('keeps everything inline without a spill backend', async () => {
    const ctx = new Context()
    void new TokenMeter(ctx)
    void new ToolResultPruner(ctx, { retainRecentToolRounds: 0 })
    const session = Session.create(SessionId('w3'))
    appendToolStep(session, 1, 'c1', [{ type: 'text', text: 'keep' }])
    const result = await ctx.toolResultPruner.windowSession(session)
    expect(result.windowed).toHaveLength(0)
    expect(toolResultTexts(session)).toEqual(['keep'])
  })

  it('keeps inline content when the spill save fails (best-effort)', async () => {
    const ctx = new Context()
    void new TokenMeter(ctx)
    void new FailingStore(ctx)
    void new ToolResultPruner(ctx, { retainRecentToolRounds: 0 })
    const session = Session.create(SessionId('w4'))
    appendToolStep(session, 1, 'c1', [{ type: 'text', text: 'keep' }])
    const result = await ctx.toolResultPruner.windowSession(session)
    expect(result.windowed).toHaveLength(0)
    expect(toolResultTexts(session)).toEqual(['keep'])
  })
})

describe('windowSession reasoning window', () => {
  it('strips reasoning older than the window to a pointer and keeps visible text', async () => {
    const { ctx } = await setup({ retainReasoningRounds: 2 })
    const session = Session.create(SessionId('w5'))
    appendReasoningStep(session, 1, 'think-1')
    appendReasoningStep(session, 2, 'think-2')
    appendReasoningStep(session, 3, 'think-3')
    appendReasoningStep(session, 4, 'think-4')
    const result = await ctx.toolResultPruner.windowSession(session)
    expect(result.windowed.map(entry => entry.kind)).toEqual(['reasoning', 'reasoning'])

    const assistants = [...session.surface.nodes]
      .map(seq => session.events[seq])
      .filter((event): event is SessionEvent<'assistant/message'> => event?.type === 'assistant/message')
    // Oldest two: reasoning replaced by a pointer, visible text preserved.
    expect(assistants[0]!.data.message.content).toEqual([
      { type: 'text', text: expect.stringContaining(REASONING_POINTER_PREFIX) as unknown as string },
      { type: 'text', text: 'visible-1' },
    ])
    expect(assistants[1]!.data.message.content).toEqual([
      { type: 'text', text: expect.stringContaining(REASONING_POINTER_PREFIX) as unknown as string },
      { type: 'text', text: 'visible-2' },
    ])
    // Newest two rounds keep their reasoning blocks inline.
    expect(assistants[2]!.data.message.content.some(block => block.type === 'reasoning')).toBe(true)
    expect(assistants[3]!.data.message.content.some(block => block.type === 'reasoning')).toBe(true)
  })

  it('runs the window pass on agent/pre-step', async () => {
    const { ctx } = await setup({ retainRecentToolRounds: 1 })
    const session = Session.create(SessionId('w6'))
    appendToolStep(session, 1, 'c1', [{ type: 'text', text: 'old result' }])
    appendToolStep(session, 2, 'c2', [{ type: 'text', text: 'new result' }])
    const agent = { id: SessionId('a1'), session } as unknown as Agent
    await agentEvents(ctx, agent).waterfall(
      'agent/pre-step',
      { messages: [], turn: 3, step: 1, signal: SIGNAL },
      () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
    )
    const texts = toolResultTexts(session)
    expect(texts[0]!.startsWith(TOOL_RESULT_POINTER_PREFIX)).toBe(true)
    expect(texts[1]).toBe('new result')
  })
})

describe('pointer text and read_spill tool', () => {
  it('composes a semantic preview with bytes, lines, exit code, error, and first/last lines', () => {
    const ref: SpillRef = { id: SpillId('mem-9'), locator: SpillLocator('mem://9'), bytes: 999, retrievalHint: '' }
    const text = 'first line\nsecond line\n[exit code: 1]'
    const pointer = toolResultPointer(text, ref, false)
    expect(pointer.startsWith(TOOL_RESULT_POINTER_PREFIX)).toBe(true)
    expect(pointer).toContain(`${Buffer.byteLength(text, 'utf8')} 字节,3 行`)
    expect(pointer).toContain('exit code 1')
    expect(pointer).toContain('错误')
    expect(pointer).toContain('首行:first line')
    expect(pointer).toContain('末行:[exit code: 1]')
    expect(pointer).toContain('read_spill id=mem-9 查看全文')
  })

  it('builds the reasoning pointer with byte count, first-line preview, and id', () => {
    const ref: SpillRef = { id: SpillId('mem-10'), locator: SpillLocator('mem://10'), bytes: 42, retrievalHint: '' }
    expect(reasoningPointer(ref, '')).toBe('(思考已转存:42 字节。read_spill id=mem-10 查看全文)')
    expect(reasoningPointer(ref, 'first line\nsecond line')).toBe('(思考已转存:42 字节。首行:first line。read_spill id=mem-10 查看全文)')
  })

  it('registers read_spill and retrieves a spilled artifact by its opaque id', async () => {
    const { ctx } = await setup({ retainRecentToolRounds: 1 }, { tools: true })
    const session = Session.create(SessionId('w7'))
    appendToolStep(session, 1, 'c1', [{ type: 'text', text: 'secret body' }])
    appendToolStep(session, 2, 'c2', [{ type: 'text', text: 'new body' }])
    const result = await ctx.toolResultPruner.windowSession(session)
    expect(result.windowed).toHaveLength(1)

    const executed = await ctx.tools.execute({
      signal: SIGNAL,
      callId: CallId('read-call'),
      name: 'read_spill',
      arguments: { id: result.windowed[0]!.spillId },
    })
    const text = executed.content.filter(block => block.type === 'text').map(block => block.text).join('')
    expect(text).toContain('secret body')
  })

  it('registers read_spill when the tools service arrives after the pruner fiber', async () => {
    const ctx = new Context()
    void new TokenMeter(ctx)
    void new ToolResultPruner(ctx)
    expect(ctx.get('tools')).toBeUndefined()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    expect(ctx.get('tools')!.get('read_spill')).toBeDefined()
  })
})
