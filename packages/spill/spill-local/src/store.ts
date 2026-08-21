/**
 * Cordis-free storage mechanics for the local spill backend: private
 * session-scoped directory selection, safe-name derivation, path-traversal
 * protection, and the exclusive owner-only write. Kept out of the service class
 * (like `dsh-bash-local`'s `run.ts`) so the filesystem behavior is unit-testable
 * without a `ctx` and without the OS temp dir.
 *
 * @module @deepseek-ai/dsh-spill-local/store
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { mkdir, open, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

let defaultRoot: string | undefined

/**
 * The default spill root: the private (0700) `spill` directory under the
 * harness home (`~/.dsh/spill`, honoring `$DSH_HOME`), created lazily.
 * Window pointers stay resolvable across process restarts: the root is
 * stable per machine, unlike a per-process tmpdir, and each session's
 * directory is derived from the durable session id. Predictable
 * world-readable paths would let other local users read spilled tool output
 * or pre-create symlinks, so the root keeps 0700 semantics.
 *
 * @returns The lazily-created persistent private spill root.
 */
export function privateRoot(): string {
  defaultRoot ??= (() => {
    const root = dshHomePath('spill')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    return root
  })()
  return defaultRoot
}

// Deliberately mirrors the JSONL path encoder, but keeps spill's empty-name
// policy (`""` -> `"~"`) local so storage backends stay decoupled.
/* jscpd:ignore-start */
/**
 * Encode an arbitrary string as one safe path segment, injectively over ALL JS
 * (UTF-16) strings. A session id / suggested name is untrusted input, so this
 * neutralizes `../`, absolute paths, NUL, and separators before any filesystem
 * use. Each code unit is kept literal (`[A-Za-z0-9._-]`, minus `~`) or escaped
 * as `~XXXX`; `~` is itself escaped, so the mapping is reversible and distinct
 * inputs never collide. The whole-segment tokens `.`/`..` are escaped so they
 * can never traverse. An empty string encodes to `~` (never an empty segment).
 * (Mirrors the JSONL persistence backend's `encodeSegment`.)
 *
 * @param raw The untrusted string to encode as one safe path segment.
 * @returns An injective, filesystem-safe single path segment.
 */
export function encodeSegment(raw: string): string {
  if (raw.length === 0) return '~'
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch
    } else {
      out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
    }
  }
  return out
}
/* jscpd:ignore-end */

/**
 * The short stable directory hash of a session id.
 * @param sessionId The owning session id to hash.
 * @returns A 12-hex-digit stable hash.
 */
export function sessionHash(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 12)
}

/**
 * The session-scoped directory: `<root>/session-<hash(sessionId)>`, a short stable hash.
 *
 * @param root The spill root directory.
 * @param sessionId The owning session id to hash into a stable directory name.
 * @returns The absolute session-scoped spill directory path.
 */
export function sessionDir(root: string, sessionId: string): string {
  return join(root, `session-${sessionHash(sessionId)}`)
}

/** Options for {@link saveTextFile} — the resolved root and the request fields the store needs. */
export interface SaveTextOptions {
  /** The spill root directory (configured or the lazy private default). */
  root: string
  /** The owning session id (scopes the directory). */
  sessionId: string
  /** Caller-suggested base name; sanitized to one safe segment before use. */
  suggestedName: string
  /** The full text to persist. */
  content: string
}

/** A written spill file. */
export interface SavedText {
  path: string
  bytes: number
  /** Opaque artifact id: `<sessionHash>-<randomHex>`, resolvable by readTextFile. */
  id: string
}

/**
 * Write `content` to a fresh file under the session-scoped directory and return
 * its path + byte length. The filename is a random hex prefix plus the
 * sanitized `suggestedName`, so it is unpredictable (defeats symlink planting in
 * a shared root) AND stays readable. The open is exclusive + owner-only
 * (`'wx', 0o600`): it fails on any existing path — symlink or not — so a
 * pre-planted target cannot redirect the write.
 *
 * @param options The resolved root and request fields required to save the file.
 * @returns The written file path and UTF-8 byte length.
 */
export async function saveTextFile(options: SaveTextOptions): Promise<SavedText> {
  const dir = sessionDir(options.root, options.sessionId)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const safeName = encodeSegment(options.suggestedName)
  const random = randomBytes(6).toString('hex')
  const path = join(dir, `${random}-${safeName}`)
  const bytes = Buffer.byteLength(options.content, 'utf8')
  const handle = await open(path, 'wx', 0o600)
  try {
    await handle.writeFile(options.content)
  } finally {
    await handle.close()
  }
  return { path, bytes, id: `${sessionHash(options.sessionId)}-${random}` }
}

/** Default maximum UTF-8 bytes returned by one `readTextFile` call. */
export const DEFAULT_READ_LIMIT = 65536

/** Options for {@link readTextFile} — the resolved root plus the requested slice. */
export interface ReadTextOptions {
  /** The spill root directory (configured or the lazy private default). */
  root: string
  /** The opaque artifact id returned by {@link saveTextFile}. */
  id: string
  /** UTF-8 byte offset to start reading at. */
  offset: number
  /** Maximum UTF-8 bytes to return. */
  limit: number
}

/** The bounded slice of one saved spill file. */
export interface ReadTextResult {
  text: string
  bytes: number
  truncated: boolean
}

/**
 * Slice a UTF-8 buffer at byte boundaries without splitting a code point: the
 * returned string never contains U+FFFD replacement characters from a
 * mid-codepoint cut.
 */
function sliceUtf8(buffer: Buffer, start: number, end: number): string {
  let from = Math.max(0, Math.min(start, buffer.length))
  let to = Math.max(from, Math.min(end, buffer.length))
  while (from < to && isContinuationByte(buffer, from)) from += 1
  while (to > from && isContinuationByte(buffer, to)) to -= 1
  return buffer.subarray(from, to).toString('utf8')
}

/** True when the byte at `index` continues a multi-byte UTF-8 code point; an out-of-range read is not a continuation. */
function isContinuationByte(buffer: Buffer, index: number): boolean {
  const byte = buffer.at(index)
  return byte !== undefined && (byte & 0xc0) === 0x80
}

/**
 * Read one saved spill artifact by its opaque id. The id encodes the session
 * directory hash and the file's random prefix, so the artifact resolves
 * without any session context.
 * @param options the root plus the id and byte slice to read.
 * @returns the requested slice, total byte length, and truncation flag.
 * @throws when the id format is unknown or no artifact matches it.
 */
export async function readTextFile(options: ReadTextOptions): Promise<{ text: string; bytes: number; truncated: boolean }> {
  const match = /^([0-9a-f]{12})-([0-9a-f]{12})$/.exec(options.id)
  if (match === null) throw new Error(`spill-local: unknown spill id "${options.id}"`)
  const dir = join(options.root, `session-${match[1]}`)
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch (error: unknown) {
    throw new Error(`spill-local: unknown spill id "${options.id}"`, { cause: error })
  }
  const name = entries.find(entry => entry.startsWith(`${match[2]}-`))
  if (name === undefined) throw new Error(`spill-local: unknown spill id "${options.id}"`)
  const buffer = await readFile(join(dir, name))
  const bytes = buffer.length
  const text = sliceUtf8(buffer, options.offset, options.offset + options.limit)
  return { text, bytes, truncated: options.offset + options.limit < bytes }
}
