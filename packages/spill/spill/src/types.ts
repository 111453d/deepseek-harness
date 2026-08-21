/**
 * Vocabulary for the spill storage Service Definition. Types only — the abstract service
 * lives in `./index.ts`, implementations in sibling packages
 * (`@deepseek-ai/dsh-spill-local` first).
 *
 * @module @deepseek-ai/dsh-spill/types
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { CallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'

/**
 * Opaque model-facing handle for one spilled artifact. A local backend may use a
 * filesystem path; a remote or database backend may use a URI or key. Consumers
 * render it with {@link SpillRef.retrievalHint}, but do not parse it.
 */
export type SpillLocator = Branded<'SpillLocator'>

/**
 * Brand a string as a {@link SpillLocator}.
 *
 * @param locator The backend-produced locator string to brand.
 * @returns The branded spill locator.
 */
export function SpillLocator(locator: string): SpillLocator {
  return locator as SpillLocator
}

/**
 * Opaque stable identifier for one spilled artifact, resolvable through
 * {@link SpillStore.readText}. A backend produces its own id; consumers render
 * it verbatim inside pointers and never parse it.
 */
export type SpillId = Branded<'SpillId'>

/**
 * Brand a string as a {@link SpillId}.
 *
 * @param id The backend-produced id string to brand.
 * @returns The branded spill id.
 */
export function SpillId(id: string): SpillId {
  return id as SpillId
}

/**
 * Save-time storage namespace for a spilled artifact. The session id lets a
 * backend group storage under the producing session, but the returned
 * {@link SpillLocator} is the model-facing handle. Forked sessions inherit
 * locators already present in the seeded log; those artifacts are not copied or
 * re-owned, and spills produced after the fork use the child session id.
 */
export interface SpillOwner {
  sessionId: SessionId
}

/**
 * Tool and call that produced one spilled artifact — recorded by the backend for a readable
 * filename and inspection. Not interpreted for access control; purely
 * descriptive.
 */
export interface SpillSource {
  /** The tool whose result was spilled (e.g. `web_fetch`), or a synthetic producer name (e.g. `reasoning`). */
  toolName: string
  /** The model-issued call id the result belongs to; absent for non-tool producers. */
  callId?: CallId
  /** A short human label for the artifact (e.g. `result`). */
  label: string
}

/** One request to persist text to a spill artifact. */
export interface SaveTextSpill {
  owner: SpillOwner
  source: SpillSource
  /**
   * A caller-suggested base name (e.g. `web_fetch.txt`). The backend sanitizes
   * it to a single safe path segment before use — it is a hint, never a path.
   */
  suggestedName: string
  /** The full text to persist (UTF-8). */
  content: string
}

/** A saved spill artifact: its opaque id, locator, byte length, and backend-specific retrieval guidance. */
export interface SpillRef {
  /** Opaque id resolvable through {@link SpillStore.readText}; the pointer handed to the model. */
  id: SpillId
  locator: SpillLocator
  bytes: number
  retrievalHint: string
}

/** One request to read back a spilled artifact by its opaque id. */
export interface ReadTextSpill {
  /** The artifact id returned by a previous {@link SpillStore.saveText}. */
  id: SpillId
  /** UTF-8 byte offset to start reading at. Defaults to `0`. */
  offset?: number
  /** Maximum UTF-8 bytes to return. Defaults to the backend's cap. */
  limit?: number
}

/** The bounded result of one {@link SpillStore.readText} call. */
export interface SpillText {
  /** The requested slice, decoded as UTF-8 without splitting a code point. */
  text: string
  /** Total UTF-8 byte length of the whole artifact. */
  bytes: number
  /** True when the returned slice did not cover the whole artifact. */
  truncated: boolean
}
