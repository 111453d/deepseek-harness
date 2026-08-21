/**
 * Replay-safe, model-free tool-result pruning service.
 *
 * @module @deepseek-ai/dsh-compaction-tool-result-pruner
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import type { AssistantMessage, CallId, ContentBlock, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
// Type-only: the `compaction/*` SessionEventMap merges (the shadow-price event).
import type {} from '@deepseek-ai/dsh-compaction'
// Type-only: the `ctx.tokenMeter` Context merge for the declared injection.
import type {} from '@deepseek-ai/dsh-token-meter'
// Type-only: the `agent/pre-step` event and PreStepDecision watermark.
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { SpillId } from '@deepseek-ai/dsh-spill'
import type { SpillRef } from '@deepseek-ai/dsh-spill'
// Value import: the read_spill tool registration + the `ctx.tools` Context merge.
import { defineTool } from '@deepseek-ai/dsh-tools'
import { codePointLength, DEFAULTS, PRUNE_MARKER, resolveConfig } from './config.ts'
import type {
  PrunedEntry,
  PruneResult,
  ResolvedConfig,
  ToolResultPruneConfig,
  WindowedEntry,
  WindowResult,
} from './types.ts'

export { codePointLength, DEFAULTS, PRUNE_MARKER, resolveConfig } from './config.ts'
export type {
  PrunedEntry,
  PruneResult,
  ResolvedConfig,
  ToolResultPruneConfig,
  WindowedEntry,
  WindowResult,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    toolResultPruner: ToolResultPruner
  }
}

/** Marker prefix of a windowed tool-result pointer (idempotency guard). */
export const TOOL_RESULT_POINTER_PREFIX = '(结果已转存:'

/** Marker prefix of a windowed reasoning pointer (idempotency guard). */
export const REASONING_POINTER_PREFIX = '(思考已转存:'

/** Default UTF-8 byte cap returned by one `read_spill` call. */
export const DEFAULT_READ_SPILL_LIMIT = 65536

/** Maximum UTF-8 code points of the first/last line preview inside a pointer. */
const PREVIEW_LINE_CAP = 40

interface SnapshotCandidate {
  readonly seq: number
  readonly event: SessionEvent<'tool/result'>
}

interface ReasoningCandidate {
  readonly seq: number
  readonly event: SessionEvent<'assistant/message'>
}

/** Deterministic head/middle/tail pruning for current tool-result surface nodes. */
export class ToolResultPruner extends Service {
  // The token meter prices each shadowed node for its logged shadow-price
  // event, so pruning genuinely requires the pricing capability.
  static inject = ['tokenMeter']

  static Config: z<ToolResultPruneConfig> = z.object({
    thresholdChars: z.number().step(1).min(1).default(DEFAULTS.thresholdChars),
    headChars: z.number().step(1).min(0).default(DEFAULTS.headChars),
    tailChars: z.number().step(1).min(0).default(DEFAULTS.tailChars),
    retainRecentToolRounds: z.number().step(1).min(0).default(DEFAULTS.retainRecentToolRounds),
    retainReasoningRounds: z.number().step(1).min(0).default(DEFAULTS.retainReasoningRounds),
  })

  /** Resolved and immutable character budgets. */
  readonly config: ResolvedConfig

  constructor(ctx: Context, config: ToolResultPruneConfig = {}) {
    super(ctx, 'toolResultPruner')
    this.config = resolveConfig(config)
    this._registerWindowPass()
    this._registerReadSpillTool()
  }

  /**
   * Register the every-step window pass: before each model request, tool
   * results and reasoning outside their retention windows are spilled and
   * replaced by a semantic preview + `read_spill` pointer, so the request
   * assembled after this waterfall sees the windowed surface. A failure is
   * best-effort: it logs and continues the turn.
   */
  private _registerWindowPass(): void {
    const { ctx } = this
    ctx.on('agent/pre-step', async ({ agent, signal }, next): Promise<PreStepDecision> => {
      if (!signal.aborted) {
        try {
          const result = await this.windowSession(agent.session)
          if (result.windowed.length > 0) {
            ctx.logger.info(`context window: pointerized ${result.windowed.length} surface nodes`)
          }
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`context windowing failed: ${message}; continuing the turn`)
        }
      }
      return next()
    }, { prepend: true })
  }

  /**
   * Register the `read_spill` retrieval tool in sync with the tool registry:
   * it reads a spilled artifact by the opaque id embedded in window pointers.
   * The Loader activates entries in parallel, so the `tools` service can
   * appear after this fiber; the listener is attached before the presence
   * check so no synchronous registration is missed (same ordering as the
   * `tool-subagent` provider handling), and registration is idempotent.
   */
  private _registerReadSpillTool(): void {
    const { ctx } = this
    ctx.on('internal/service', (name) => {
      if (name !== 'tools') return
      this._syncReadSpillTool()
    })
    this._syncReadSpillTool()
  }

  /** Idempotent registration: register the tool exactly once while `tools` is present. */
  private _syncReadSpillTool(): void {
    const tools = this.ctx.get('tools')
    if (tools === undefined) return
    if (tools.get('read_spill') !== undefined) return
    tools.register(defineTool({
      name: 'read_spill',
      description: '读取已转存的工具结果或思考全文',
      parameters: {
        id: { type: 'string', required: true, description: '转存指针中的不透明 id。' },
        offset: { type: 'integer', description: '起始字节偏移,默认 0。' },
        limit: { type: 'integer', description: `最大返回字节数,默认 ${DEFAULT_READ_SPILL_LIMIT}。` },
      },
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
      },
      execute: async (args) => {
        const spillStore = this.ctx.get('spillStore')
        if (spillStore === undefined) throw new Error('read_spill: no spill store backend loaded')
        const read = await spillStore.readText({
          id: SpillId(args.id),
          ...(args.offset !== undefined ? { offset: args.offset } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        })
        if (!read.truncated) return read.text
        return `${read.text}\n\n(已截断:全文 ${read.bytes} 字节。用 offset/limit 继续读取。)`
      },
    }))
  }

  /**
   * Measure text content in Unicode code points; non-text blocks cost zero.
   * @param blocks - tool-result content to measure.
   * @returns total Unicode code points across text blocks.
   */
  measureContent(blocks: readonly ContentBlock[]): number {
    let chars = 0
    for (const block of blocks) {
      if (block.type === 'text') chars += codePointLength(block.text)
    }
    return chars
  }

  /**
   * Replace an over-budget text middle while retaining rich-block order.
   * Text slicing is by Unicode code point, not UTF-16 code unit, so a retained
   * boundary cannot split a surrogate pair. Grapheme clusters may still split.
   * @param blocks - original tool-result content.
   * @returns pruned content, or `null` when the text is within budget.
   */
  pruneContent(blocks: readonly ContentBlock[]): ContentBlock[] | null {
    const totalChars = this.measureContent(blocks)
    if (totalChars <= this.config.thresholdChars) return null

    const removedStart = this.config.headChars
    const removedEnd = totalChars - this.config.tailChars
    const pruned: ContentBlock[] = []
    let consumed = 0
    let markerInserted = false

    for (const block of blocks) {
      if (block.type !== 'text') {
        pruned.push(block)
        continue
      }

      const points = Array.from(block.text)
      const blockStart = consumed
      const blockEnd = blockStart + points.length
      const headEnd = Math.min(points.length, Math.max(0, removedStart - blockStart))
      const tailStart = Math.min(points.length, Math.max(0, removedEnd - blockStart))
      const intersectsRemoved = blockStart < removedEnd && blockEnd > removedStart
      const marker = intersectsRemoved && !markerInserted ? PRUNE_MARKER : ''
      if (marker.length > 0) markerInserted = true
      const text = points.slice(0, headEnd).join('')
        + marker
        + points.slice(tailStart).join('')
      if (text.length > 0) pruned.push({ ...block, text })
      consumed = blockEnd
    }

    /* v8 ignore next -- totalChars > threshold and valid budgets guarantee a removed text span. */
    if (!markerInserted) throw new Error('tool-result prune: failed to locate the removed text span')
    const charsAfter = this.measureContent(pruned)
    /* v8 ignore next -- config validation fixes the emitted head + marker + tail budget. */
    if (charsAfter > this.config.thresholdChars || charsAfter >= totalChars) {
      throw new Error('tool-result prune: replacement must be smaller and within threshold')
    }
    return pruned
  }

  /**
   * Prune every over-budget tool result from one stable current-surface snapshot.
   * Each replacement preserves the complete event data except for `content`,
   * cites the shadowed node so replay can recover the replacement input, and is
   * immediately preceded by a `compaction/prune` shadow-price event pricing the
   * shadowed node through the injected token meter, so pure consumers can
   * subtract it without per-node state.
   * @param session - session whose current surface is rewritten.
   * @returns landed replacements and aggregate Unicode-code-point savings.
   * @throws when the session rejects a replacement; replacements committed
   * earlier in the pass remain durable.
   */
  pruneSession(session: Session): PruneResult {
    const candidates: SnapshotCandidate[] = []
    for (const seq of [...session.surface.nodes]) {
      const event = session.events[seq]
      /* v8 ignore next -- surface seqs are validated contiguous log references. */
      if (event?.type === 'tool/result') candidates.push({ seq, event })
    }

    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    for (const { seq, event } of candidates) {
      const result = event.data.message.content[0]
      const content = this.pruneContent(result.content)
      if (content === null) continue
      const charsBefore = this.measureContent(result.content)
      const charsAfter = this.measureContent(content)
      const message = freezeMessage<ToolResultMessage>({
        ...event.data.message,
        content: [{
          ...result,
          content,
        }] as [typeof result],
      })
      // Shadow-price protocol: the metering event and its replacement are
      // appended synchronously adjacent, so pure consumers subtract the
      // shadowed node's heuristic price without retaining per-node state.
      session.append('compaction/prune', {
        shadowedRange: { start: seq, end: seq },
        shadowedSeqs: [seq],
        shadowedTokenCount: this.ctx.tokenMeter.estimateMessage(event.data.message),
      })
      const replacement = session.append('tool/result', {
        ...event.data,
        message,
      }, {
        surfaceOp: { op: 'replace', start: seq, end: seq },
        sourceEventSeqs: [seq],
      })
      pruned.push({
        originalSeq: seq,
        replacementSeq: replacement.seq,
        callId: event.data.message.source.callId,
        charsBefore,
        charsAfter,
      })
      charsRemoved += charsBefore - charsAfter
    }
    return { pruned, charsRemoved }
  }

  /**
   * Land the round-window pass on one stable current-surface snapshot: every
   * tool result older than `retainRecentToolRounds` distinct tool-call steps
   * and every reasoning round older than `retainReasoningRounds` is spilled
   * through `ctx.spillStore` and replaced by a pointer carrying the opaque
   * spill id plus a semantic preview. Each replacement preserves the complete
   * event data except for `content`, cites the shadowed node, and is
   * immediately preceded by the same `compaction/prune` shadow-price event the
   * pruning pass emits. The original events remain in the durable log; only
   * the model-visible surface changes. Already-windowed nodes are skipped by
   * their pointer marker, so repeated passes are idempotent.
   * @param session - session whose current surface is rewritten.
   * @returns landed pointer replacements; empty when no spill backend is loaded.
   * @throws when the session rejects a replacement; replacements committed
   * earlier in the pass remain durable.
   */
  async windowSession(session: Session): Promise<WindowResult> {
    const spillStore = this.ctx.get('spillStore')
    if (spillStore === undefined) return { windowed: [] }
    const nodes = [...session.surface.nodes]
    const windowed: WindowedEntry[] = []

    // Tool results: keep the results of the most recent tool-call steps.
    const toolResults: SnapshotCandidate[] = []
    for (const seq of nodes) {
      const event = session.events[seq]
      /* v8 ignore next -- surface seqs are validated contiguous log references. */
      if (event?.type === 'tool/result') toolResults.push({ seq, event })
    }
    const inWindowSteps = new Set<string>()
    const seenSteps = new Set<string>()
    for (const { event } of [...toolResults].reverse()) {
      const key = `${event.data.turn}:${event.data.step}`
      if (seenSteps.has(key)) continue
      seenSteps.add(key)
      if (inWindowSteps.size < this.config.retainRecentToolRounds) inWindowSteps.add(key)
    }
    for (const { seq, event } of toolResults) {
      const key = `${event.data.turn}:${event.data.step}`
      if (inWindowSteps.has(key) || isWindowedToolResult(event)) continue
      const entry = await this.windowToolResult(session, seq, event)
      if (entry !== undefined) windowed.push(entry)
    }

    // Reasoning: the most recent retainReasoningRounds reasoning-bearing
    // assistant messages stay inline; older ones are stripped to a pointer.
    const reasoning: ReasoningCandidate[] = []
    for (const seq of nodes) {
      const event = session.events[seq]
      if (event?.type === 'assistant/message'
        && event.data.message.content.some(block => block.type === 'reasoning')) {
        reasoning.push({ seq, event })
      }
    }
    const outOfWindow = Math.max(0, reasoning.length - this.config.retainReasoningRounds)
    for (const { seq, event } of reasoning.slice(0, outOfWindow)) {
      if (isWindowedReasoning(event)) continue
      const entry = await this.windowReasoning(session, seq, event)
      if (entry !== undefined) windowed.push(entry)
    }
    return { windowed }
  }

  /** Spill one out-of-window tool result and land its pointer replacement. */
  private async windowToolResult(
    session: Session,
    seq: number,
    event: SessionEvent<'tool/result'>,
  ): Promise<WindowedEntry | undefined> {
    const result = event.data.message.content[0]
    const text = flattenPlainText(result.content)
    // Non-plain-text results cannot be spilled; keep them inline.
    if (text === undefined) return undefined
    const callId = result.toolCallId
    const toolName = this.toolNameOf(session, callId)
    const ref = await this.saveTextBestEffort(
      session, seq, toolName,
      { toolName, callId, label: 'windowed-result' },
      `${toolName}.txt`, text,
    )
    if (ref === undefined) return undefined
    const pointer = toolResultPointer(text, ref, result.isError)
    const message = freezeMessage<ToolResultMessage>({
      ...event.data.message,
      content: [{ ...result, content: [{ type: 'text', text: pointer }] }],
    })
    const replacementSeq = this.landShadowedReplacement(session, seq, event.data.message, 'tool/result', {
      ...event.data,
      message,
    })
    return { kind: 'tool-result', originalSeq: seq, replacementSeq, spillId: ref.id, bytes: ref.bytes }
  }

  /** Spill an out-of-window reasoning round and land its pointer replacement. */
  private async windowReasoning(
    session: Session,
    seq: number,
    event: SessionEvent<'assistant/message'>,
  ): Promise<WindowedEntry | undefined> {
    const message = event.data.message
    const text = message.content
      .filter((block): block is Extract<ContentBlock, { type: 'reasoning' }> => block.type === 'reasoning')
      .map(block => block.text)
      .join('\n\n')
    const ref = await this.saveTextBestEffort(
      session, seq, 'reasoning',
      { toolName: 'reasoning', label: 'reasoning' },
      'reasoning.txt',
      text,
    )
    if (ref === undefined) return undefined
    const pointer = reasoningPointer(ref, text)
    const newContent: ContentBlock[] = []
    let inserted = false
    for (const block of message.content) {
      if (block.type === 'reasoning') {
        if (!inserted) {
          newContent.push({ type: 'text', text: pointer })
          inserted = true
        }
        continue
      }
      newContent.push(block)
    }
    const newMessage = freezeMessage<AssistantMessage>({ ...message, content: newContent })
    const replacementSeq = this.landShadowedReplacement(session, seq, event.data.message, 'assistant/message', {
      turn: event.data.turn,
      step: event.data.step,
      message: newMessage,
      ...(event.data.interrupted === true ? { interrupted: true } : {}),
    })
    return { kind: 'reasoning', originalSeq: seq, replacementSeq, spillId: ref.id, bytes: ref.bytes }
  }

  /** Best-effort spill save: a storage failure keeps the inline content. */
  private async saveTextBestEffort(
    session: Session,
    seq: number,
    producer: string,
    source: { toolName: string; callId?: CallId; label: string },
    suggestedName: string,
    content: string,
  ): Promise<SpillRef | undefined> {
    const spillStore = this.ctx.get('spillStore')
    if (spillStore === undefined) return undefined
    try {
      return await spillStore.saveText({
        owner: { sessionId: session.header.id },
        source,
        suggestedName,
        content,
      })
    } catch (error: unknown) {
      this.ctx.logger.warn(`context window: spill save failed for ${producer} at seq ${seq}: ${String(error)}; keeping inline`)
      return undefined
    }
  }

  /** Append the shadow-price event and the content-only replacement; returns the replacement seq. */
  private landShadowedReplacement(
    session: Session,
    seq: number,
    originalMessage: AssistantMessage | ToolResultMessage,
    type: 'tool/result',
    data: SessionEvent<'tool/result'>['data'],
  ): number
  private landShadowedReplacement(
    session: Session,
    seq: number,
    originalMessage: AssistantMessage | ToolResultMessage,
    type: 'assistant/message',
    data: SessionEvent<'assistant/message'>['data'],
  ): number
  private landShadowedReplacement(
    session: Session,
    seq: number,
    originalMessage: AssistantMessage | ToolResultMessage,
    type: 'assistant/message' | 'tool/result',
    data: SessionEvent<'assistant/message' | 'tool/result'>['data'],
  ): number {
    session.append('compaction/prune', {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: this.ctx.tokenMeter.estimateMessage(originalMessage),
    })
    return session.append(type, data, {
      surfaceOp: { op: 'replace', start: seq, end: seq },
      sourceEventSeqs: [seq],
    }).seq
  }

  /** The issuing tool name for a call id, or `tool` when the log no longer cites it. */
  private toolNameOf(session: Session, callId: CallId): string {
    const events = session.events
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'tool/call' && event.data.callId === callId) return event.data.name
    }
    return 'tool'
  }
}

/** All-text content flattened to one UTF-8 string, or `undefined` when any block is non-text. */
function flattenPlainText(content: readonly ContentBlock[]): string | undefined {
  let text = ''
  for (const block of content) {
    if (block.type !== 'text') return undefined
    text += block.text
  }
  return text
}

/** Whether a tool-result event already carries a window pointer (idempotency guard). */
function isWindowedToolResult(event: SessionEvent<'tool/result'>): boolean {
  const content = event.data.message.content[0].content
  return content.length === 1 && content[0]?.type === 'text'
    && content[0].text.startsWith(TOOL_RESULT_POINTER_PREFIX)
}

/** Whether an assistant message already carries a reasoning pointer (idempotency guard). */
function isWindowedReasoning(event: SessionEvent<'assistant/message'>): boolean {
  return event.data.message.content.some(block => block.type === 'text'
    && block.text.startsWith(REASONING_POINTER_PREFIX))
}

/** Build the semantic pointer text for a windowed tool result. */
export function toolResultPointer(text: string, ref: SpillRef, isError: boolean | undefined): string {
  const bytes = Buffer.byteLength(text, 'utf8')
  const lines = text.length === 0 ? 0 : text.split('\n').length
  const exit = /\[exit code: (\d+)\]/.exec(text)
  const parts = [`${bytes} 字节,${lines} 行`]
  if (exit !== null) parts.push(`exit code ${exit[1]}`)
  if (isError === true || (exit !== null && exit[1] !== '0')) parts.push('错误')
  const first = clipLine(firstLineOf(text))
  const last = clipLine(lastLineOf(text))
  const linesPart = first.length > 0
    ? `。首行:${first}${last.length > 0 && last !== first ? ` 末行:${last}` : ''}`
    : ''
  return `(结果已转存:${parts.join(',')}${linesPart}。read_spill id=${ref.id} 查看全文)`
}

/**
 * Build the pointer text for a windowed reasoning round: byte size plus a
 * first-line preview so the model can judge relevance before retrieving.
 */
export function reasoningPointer(ref: SpillRef, text: string): string {
  const first = clipLine(firstLineOf(text))
  const preview = first.length > 0 ? `。首行:${first}` : ''
  return `(思考已转存:${ref.bytes} 字节${preview}。read_spill id=${ref.id} 查看全文)`
}

/** The first line of a multi-line string, or the whole string. */
function firstLineOf(text: string): string {
  const index = text.indexOf('\n')
  return index === -1 ? text : text.slice(0, index)
}

/** The last line of a multi-line string, or the whole string. */
function lastLineOf(text: string): string {
  const index = text.lastIndexOf('\n')
  return index === -1 ? text : text.slice(index + 1)
}

/** Trim a line and cap it at PREVIEW_LINE_CAP code points with an ellipsis. */
function clipLine(line: string): string {
  const trimmed = line.trim()
  if (trimmed.length === 0) return ''
  const points = Array.from(trimmed)
  return points.length <= PREVIEW_LINE_CAP ? trimmed : `${points.slice(0, PREVIEW_LINE_CAP).join('')}…`
}

export default ToolResultPruner
