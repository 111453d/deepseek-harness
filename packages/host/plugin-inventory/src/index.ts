/** Projection of the current Cordis Loader plugin entries, with runtime enable/disable. */

import { readFile } from 'node:fs/promises'
import type { Context, FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
// Typert-generated ./typert and ./remote artifacts import Zod at runtime.
import type {} from 'zod'
import z from '@deepseek-ai/schemastery'
import type {
  PluginEntryId,
  PluginFiberPhase,
  PluginInventoryEntry,
  PluginInventorySnapshot,
} from './types.ts'

export type * from './types.ts'

/** Brand an existing Loader-tree entry id at the owning boundary. */
function pluginEntryId(value: string): PluginEntryId {
  return value as PluginEntryId
}

/** Runtime mirror: FiberState is a cross-package const enum. */
const FIBER_STATE = {
  PENDING: 0 as FiberState.PENDING,
  LOADING: 1 as FiberState.LOADING,
  ACTIVE: 2 as FiberState.ACTIVE,
  FAILED: 3 as FiberState.FAILED,
  DISPOSED: 4 as FiberState.DISPOSED,
  UNLOADING: 5 as FiberState.UNLOADING,
} as const

/** Complete public projection of Cordis Fiber states. */
const FIBER_PHASE = {
  [FIBER_STATE.PENDING]: 'pending',
  [FIBER_STATE.LOADING]: 'loading',
  [FIBER_STATE.ACTIVE]: 'active',
  [FIBER_STATE.FAILED]: 'failed',
  [FIBER_STATE.DISPOSED]: null,
  [FIBER_STATE.UNLOADING]: 'unloading',
} as const satisfies Record<FiberState, PluginFiberPhase>

/**
 * One YAML line of a patch-list entry's `id:` field, or null when the line
 * does not start an entry (comment, blank, or a non-entry key).
 */
function patchEntryIdLine(line: string): string | null {
  const match = /^-\s+id:\s*([^\s#]+)/.exec(line)
  return match?.[1] ?? null
}

/** Remote-only service exposing the Loader's current non-group entry state. */
export class PluginInventoryGateway extends TypertRemoteService {
  static inject = ['loader']

  static Config: z<PluginInventoryGateway.Config> = z.object({
    /** Profile patch file the runtime toggle persists to. */
    patchPath: z.string(),
  })

  constructor(ctx: Context, public config: PluginInventoryGateway.Config) {
    super(ctx, 'pluginInventory')
  }

  /**
   * Read the Loader directly on every call. Cordis's internal plugin/status
   * events already maintain Entry.fiber and Fiber.state, so a second cache
   * would only add another lifecycle truth to keep synchronized.
   * @returns Current non-group Loader entries in Loader order.
   */
  @Remote('list')
  list(): PluginInventorySnapshot {
    const entries: PluginInventoryEntry[] = []
    for (const entry of this.ctx.loader.entries()) {
      if (entry.options.group) continue
      entries.push({
        entryId: pluginEntryId(entry.id),
        moduleName: entry.options.name,
        enabled: !entry.disabled,
        fiberPhase: entry.fiber === undefined ? null : FIBER_PHASE[entry.fiber.state],
      })
    }
    return { entries }
  }

  /**
   * Enable or disable one Loader entry. The runtime toggle applies
   * immediately through the Loader; when a profile patch path is configured
   * the same change is persisted there as a `disabled` override row, so the
   * setting survives restarts (and the profile patch watcher re-applies it
   * live). Unknown entry ids fail loudly.
   * @param entryId - the Loader entry id to toggle.
   * @param enabled - the desired enablement.
   */
  @Remote('setEnabled')
  async setEnabled(entryId: string, enabled: boolean): Promise<void> {
    const entry = [...this.ctx.loader.entries()].find(candidate => candidate.id === entryId)
    if (entry === undefined) throw new Error(`plugin inventory: no loader entry ${JSON.stringify(entryId)}`)
    // Runtime: apply through the Loader immediately.
    await entry.update({ disabled: !enabled })
    // Persistence: record the override in the profile patch layer.
    const patchPath = this.config.patchPath
    if (patchPath !== undefined) {
      await this.persistEnablement(entryId, enabled, patchPath)
    }
  }

  /**
   * Read-modify-write the profile patch document under the cross-process
   * writer lock, keeping comments and unrelated entries intact. Disabling
   * appends (or sets `disabled: true` on) the entry's override row; enabling
   * removes the entry's row entirely — an entry whose row carried other
   * overrides is a hand-written composition, and removing the whole row is
   * the only way to drop the `disabled` field the settings surface wrote.
   * @param entryId - the Loader entry id being toggled.
   * @param enabled - the persisted enablement.
   */
  private async persistEnablement(entryId: string, enabled: boolean, patchPath: string): Promise<void> {
    await withFileLock(patchPath, async () => {
      let text: string
      try {
        text = await readFile(patchPath, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        text = ''
      }
      const lines = text.split('\n')
      const entryIndex = lines.findIndex(line => patchEntryIdLine(line) === entryId)
      if (enabled) {
        // Removing the row restores the bundle default (or the user's own
        // hand-written value below the bundle layer).
        if (entryIndex >= 0) {
          // Remove the row and any following indented continuation lines.
          let end = entryIndex + 1
          while (end < lines.length && /^\s+(?!-)/.test(lines[end] ?? '') && (lines[end] ?? '').trim() !== '') end += 1
          lines.splice(entryIndex, end - entryIndex)
        }
      } else if (entryIndex < 0) {
        lines.push('', `- id: ${entryId}`, '  disabled: true')
      }
      const next = lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/, '') + '\n'
      if (next === text) return
      await writeFileAtomic(patchPath, next, { mode: 0o600, dirMode: 0o700 })
    })
  }
}

export default PluginInventoryGateway

export namespace PluginInventoryGateway {
  export interface Config {
    /** Profile patch file the runtime toggle persists to. */
    patchPath?: string
  }
}
