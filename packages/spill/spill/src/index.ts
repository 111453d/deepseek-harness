/**
 * Service Definition for the spill storage capability seam (`ctx.spillStore`): an abstract service defining WHAT a
 * spill backend does — persist a tool's oversized text and return a model-facing
 * locator plus retrieval guidance — without saying HOW. Implementations
 * subclass {@link SpillStore} and register as the `spillStore` service;
 * `@deepseek-ai/dsh-spill-local` (host filesystem) is the first.
 *
 * The Service Definition is deliberately narrow: `saveText` persists and
 * `readText` reads back by opaque id. It owns NO retention policy (that is
 * `@deepseek-ai/dsh-output-retention`), NO tool-result replacement (that is
 * `@deepseek-ai/dsh-spill-policy`), and NO search API. The backend supplies the
 * locator, opaque id, and retrieval hint appropriate for its storage substrate.
 *
 * @module @deepseek-ai/dsh-spill
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { ReadTextSpill, SaveTextSpill, SpillRef, SpillText } from './types.ts'

export { SpillId, SpillLocator } from './types.ts'
export type { ReadTextSpill, SaveTextSpill, SpillOwner, SpillRef, SpillSource, SpillText } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    spillStore: SpillStore
  }
}

/**
 * Abstract spill storage service. Subclass, implement {@link saveText}, and load
 * the subclass as a plugin — it registers as `ctx.spillStore` (one
 * implementation per context; loading a second throws, cordis' standard
 * duplicate-service behavior).
 *
 * Semantics every implementation must honor:
 * - {@link saveText} persists the FULL `content` verbatim and returns an opaque
 *   locator, exact byte length, and model-facing retrieval guidance.
 * - Storage is scoped by the request's {@link SaveTextSpill.owner} session; the
 *   backend chooses a private (not world-readable) location and a collision-free
 *   name derived from — never equal to — the caller's `suggestedName`.
 * - `saveText` REJECTS on a real storage failure (permissions, ENOSPC, backend
 *   unavailable); the caller decides how to degrade (the spill policy treats a
 *   rejection as best-effort and keeps the inline result).
 */
export abstract class SpillStore extends Service {
  constructor(ctx: Context) {
    super(ctx, 'spillStore')
  }

  /**
   * Persist `input.content` to a session-scoped spill artifact.
   * @param input - the owner, caller-supplied source fields, suggested name, and full text to save.
   * @returns the saved artifact's {@link SpillRef}; rejects on a storage failure.
   */
  abstract saveText(input: SaveTextSpill): Promise<SpillRef>

  /**
   * Read a bounded slice of a previously saved artifact by its opaque id.
   * @param input - the artifact id plus optional UTF-8 byte offset and limit.
   * @returns the requested slice plus the artifact's total byte length; rejects
   * when the id is unknown or the backend cannot read the artifact.
   */
  abstract readText(input: ReadTextSpill): Promise<SpillText>
}

export default SpillStore
