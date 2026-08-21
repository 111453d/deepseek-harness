import type { CallId } from '@deepseek-ai/dsh-llm'
import type { SpillId } from '@deepseek-ai/dsh-spill'

/** Character-budget and round-window policy for tool-result pruning and context windowing. */
export interface ToolResultPruneConfig {
  /** Prune when total text exceeds this many Unicode code points. Defaults to `8192`. */
  thresholdChars?: number
  /** Maximum leading Unicode code points retained. Defaults to `4096`. */
  headChars?: number
  /** Maximum trailing Unicode code points retained. Defaults to `1024`. */
  tailChars?: number
  /**
   * Number of most-recent tool-call steps (distinct `turn:step` pairs from the
   * surface tail) whose tool results stay inline. Older results are spilled and
   * replaced by a semantic preview + `read_spill` pointer. Defaults to `10`.
   */
  retainRecentToolRounds?: number
  /**
   * Number of most-recent reasoning rounds (assistant messages carrying
   * reasoning blocks, counted from the surface tail) kept inline. Older
   * reasoning is spilled and replaced by a `read_spill` pointer. Defaults to
   * `5`.
   */
  retainReasoningRounds?: number
}

/** Validated, detached, deeply immutable pruning configuration. */
export interface ResolvedConfig {
  readonly thresholdChars: number
  readonly headChars: number
  readonly tailChars: number
  readonly retainRecentToolRounds: number
  readonly retainReasoningRounds: number
}

/** One landed window pointerization: the shadowed node and its spill artifact. */
export interface WindowedEntry {
  readonly kind: 'tool-result' | 'reasoning'
  /** Full-fidelity surface node shadowed by the pointer replacement. */
  readonly originalSeq: number
  /** Newly appended pointer replacement event. */
  readonly replacementSeq: number
  /** Opaque spill id embedded in the pointer text. */
  readonly spillId: SpillId
  /** UTF-8 byte length of the spilled text. */
  readonly bytes: number
}

/** Aggregate outcome of one windowing pass. */
export interface WindowResult {
  /** Pointer replacements landed in surface order. */
  readonly windowed: readonly WindowedEntry[]
}

/** Cited source event and size accounting for one landed surface replacement. */
export interface PrunedEntry {
  /** Full-fidelity tool-result event shadowed by the replacement. */
  readonly originalSeq: number
  /** Newly appended pruned tool-result event. */
  readonly replacementSeq: number
  /** Tool call shared by the original and replacement. */
  readonly callId: CallId
  /** Original text size in Unicode code points. */
  readonly charsBefore: number
  /** Replacement text size in Unicode code points. */
  readonly charsAfter: number
}

/** Aggregate outcome of one stable-surface pruning pass. */
export interface PruneResult {
  /** Replacements in the snapshotted surface order. */
  readonly pruned: readonly PrunedEntry[]
  /** Total Unicode code points removed across replacements. */
  readonly charsRemoved: number
}
