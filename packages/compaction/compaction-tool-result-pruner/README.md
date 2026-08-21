# @deepseek-ai/dsh-compaction-tool-result-pruner

English | [中文](README.zh.md)

The replay-safe model-free pruning service (`ctx.toolResultPruner`). It rewrites over-budget `tool/result` surface nodes to a bounded head, a fixed omission marker, and a bounded tail while retaining the full original event in the append-only session log, and rounds out-of-window tool results and reasoning blocks into retrievable spill pointers (`read_spill`) under the `dsh-spill` seam.

This is a concrete companion to [`dsh-compaction-basic`](../compaction-basic/README.md), not a compaction backend or model-facing tool. Compact-basic reads it through optional `ctx.get('toolResultPruner')`, so either package remains independently composable.

## Service API

`pruneSession(session)` scans one stable snapshot of the current surface. Every over-budget tool result is replaced by one newly appended `tool/result` carrying `{ surfaceOp: { op: 'replace', start: originalSeq, end: originalSeq }, sourceEventSeqs: [originalSeq] }`. The replacement spreads the complete original data and changes only `content`, preserving `turn`, `step`, `callId`, error fields, `meta`, and later data additions. The original event remains available for persistence, replay, and exact-log inspection.

The method throws synchronously when the session rejects a replacement. Replacements committed earlier in the pass remain durable.

`measureContent(blocks)` counts Unicode code points in `text` blocks. `pruneContent(blocks)` returns the bounded replacement or `null` when content is already within the threshold. Non-text blocks are retained at their original relative positions; text slicing never splits a UTF-16 surrogate pair, though it can split a multi-code-point grapheme cluster.

Every emitted result has exactly the configured head budget, fixed marker, and tail budget in text code points, is no larger than `thresholdChars`, and is strictly smaller than the triggering input. A second pass therefore emits no replacement.

`windowSession(session)` runs at `agent/pre-step` (prepend) and rounds the surface by rounds instead of bytes: tool results keep the newest `retainRecentToolRounds` distinct `turn:step` rounds inline, reasoning blocks keep the newest `retainReasoningRounds` rounds, and anything older is spilled through `ctx.get('spillStore')` and replaced by a pointer. The replacement keeps the same message shape as pruning (one appended event, `sourceEventSeqs` preserved, idempotent). The `read_spill` retrieval tool registers when the `tools` service appears (listener on `internal/service` before a presence check, registration idempotent); without `tools`, windowing still works and pointers are simply not resolvable. Pointer text carries byte count, first-line preview for reasoning, first/last-line preview for tool results, and the opaque spill id. The original events remain in the durable log, so spill files are retrieval copies, not the source of truth.

## Config

Unrecognized keys fail at plugin construction. Resolved config is detached and deeply immutable.

| Key | Required | Meaning |
|---|---|---|
| `thresholdChars` | no (default `8192`) | Prune when combined text exceeds this many Unicode code points. |
| `headChars` | no (default `4096`) | Leading Unicode code points retained. |
| `tailChars` | no (default `1024`) | Trailing Unicode code points retained. |
| `retainRecentToolRounds` | no (default `10`) | Newest distinct `turn:step` tool-result rounds kept inline; older rounds spill to pointers. |
| `retainReasoningRounds` | no (default `5`) | Newest assistant messages containing reasoning kept inline; older reasoning blocks spill to pointers. |

All values are integers; the threshold is positive and head/tail are non-negative. `headChars + marker + tailChars` must fit within `thresholdChars`, so a valid configuration can prune every over-budget result without growth or repeated rewriting.

## Usage

```ts
import type { Context } from '@deepseek-ai/cordis'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'

export function apply(ctx: Context): void {
  ctx.plugin(ToolResultPruner)
}
```

## Model Experience

### Pruned tool result

#### What the model sees

Once a compaction trigger qualifies, future requests see the retained head, `\n\n[... tool result middle pruned ...]\n\n`, and retained tail in place of the removed text. Rich blocks keep their order. The model does not see a second copy of the original.

#### Token effect

Each rewritten tool result has at most `thresholdChars` text code points. Pruning itself makes no model call; compaction-basic skips summarization when the remeasured request falls below pressure, otherwise the summarizer reads the pruned surface.

### Windowed pointer

Out-of-window tool results and reasoning blocks become pointer text carrying byte count, a preview, and the opaque spill id; the model calls `read_spill` on the id to retrieve the full content, which re-enters the window as a new `tool/result` event subject to the same rounds and byte rules.

#### KV Cache effect

Replacing an earlier result invalidates reuse from the first changed token. The pruned prefix is eligible for reuse while its route, envelope, and preceding history remain identical; a windowing pass that does not change the surface keeps the cache intact.

## Known Limitations and Deferred Work

- **Character budgets are not token budgets** — provider token density varies, so `ctx.tokenMeter` remains the authority for deciding whether pruning relieved request pressure.
- **Pruning is syntactic** — it retains the beginning and end without interpreting which middle lines are semantically important.
- **Grapheme clusters can split** — code-point slicing protects surrogate pairs but does not perform locale-aware grapheme segmentation.
