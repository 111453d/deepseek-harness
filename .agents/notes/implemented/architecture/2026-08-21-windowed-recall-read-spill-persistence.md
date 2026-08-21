# Agent Note: Windowed recall — late tool registration and the persistent spill root

Status: implemented

English | [中文](2026-08-21-windowed-recall-read-spill-persistence.zh.md)

## Problem

The round-window pruner replaces out-of-window tool results and reasoning blocks with pointer text and spills the originals to the `dsh-spill` store; the `read_spill` retrieval tool must be registered for those pointers to be reachable. Two defects broke the chain in the shipped configuration:

- The Loader activates entries in parallel (`EntryGroup.update` runs `Promise.allSettled` over the entries, regardless of declaration order), so the `tools` service — whose activation waits on `systemPrompt` — can appear after the pruner fiber. The pruner constructor ran a one-shot `ctx.get('tools')` presence check and registered `read_spill` only if the service was already there; the check missed the common case, and every window pointer became a dead link while spill files were still written.
- The default spill root was a per-process private tmpdir (`/tmp/dsh-spill-<random>` via `mkdtemp`), so every process restart created a fresh root and invalidated every pointer written by earlier processes, even though the originals remain in the durable session log.

## Decision

Registration follows the service lifecycle instead of a one-shot check. `ToolResultPruner` attaches a `ctx.on('internal/service', …)` listener before the presence check (the same ordering as the `tool-subagent` provider handling), filters on `name === 'tools'`, and registers through an idempotent sync step: `ctx.get('tools')` returns early while absent, `tools.get('read_spill')` returns early when already registered, and `tools.register(defineTool(…))` is the only mutation. Listener and sync share one code path, so a service that arrives before the listener is attached and one that arrives after both converge on a single registration; the listener dies with the fiber, and the tool is removed with the `tools` layer effect on disposal.

The default spill root is persistent and per-machine: `dshHomePath('spill')` — `~/.dsh/spill` by default, honoring `$DSH_HOME`, created lazily with mode `0700`. Session subdirectories keep their existing `0600` files and 48-bit random prefixes, so the cross-session isolation properties are unchanged. An explicit `root` config still overrides the default. Window pointers therefore stay resolvable across process restarts; `read_spill` on an older id fails only when a previous process wrote its spill under the old tmpdir scheme.

Reasoning pointers carry a first-line preview (`。首行:…`) in addition to the byte count and id, matching the tool-result pointer's preview so the model can judge relevance before retrieving.

## Alternatives considered

**Add `tools` to `static inject`.** Rejected: it turns the optional registration into a hard dependency — a composition without `tools` would keep the whole pruner fiber waiting (fiber.await never resolves) instead of windowing as before, and the loader-composition test that loads only token-meter and pruner would hang. The pruner's windowing is independent of the tool registry; only the pointer resolution needs it.

**Register in a `setImmediate` or after `loader.await()`.** Rejected: the pruner does not own the loader lifecycle, timers are not disposer-managed effects, and the race persists whenever the service is registered between the timer and the check.

**Read the spill back from the session log instead of the file store.** Rejected for this change: the durable log is the source of truth and `sourceEventSeqs` the reconstruction path, but the file store keeps reads O(1) and the tool simple; log-backed reads remain a later generalization. The related [recallable-compaction proposal](../../proposed/feature/2026-07-06-recallable-compaction.md) is a different mechanism (index stubs + `history_read` over the log) and remains independent.

## Consequences

The base bundle's default configuration (windowed tool results and reasoning) now has a resolvable pointer chain: registration is race-free, and the spill root survives restarts. Spill files accumulate in `~/.dsh/spill` with no retention policy yet; session directories are derived from the durable session id, so the same id space stays valid across restarts. Files remain 0600 in a 0700 root, readable only by the owner. The two new tests — the late-tools unit regression and the loader-composition case running the real base-bundle declaration order — both fail against the previous one-shot code and pass after.
