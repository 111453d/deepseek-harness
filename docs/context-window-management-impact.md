# Context Window Management Change Impact

English | [中文](context-window-management-impact.zh.md)

> This file audits the `context-window-mgmt` branch WIP commit (round-window pointerization with read_spill retrieval) for its impact on product behavior, runtime, storage, compatibility, and maintenance, and serves as the archived basis for follow-up fixes and decisions.

## Scope

This analysis covers the following changes:

- `dsh-spill` service definition extension: new opaque `SpillId` and `readText` byte-sliced reads; `dsh-spill-local` implements session-private file storage (0700 directories, 0600 exclusive writes, random file names).
- `dsh-compaction-tool-result-pruner` adds round-window windowing: tool results keep the most recent `retainRecentToolRounds` (default 10) distinct `turn:step` rounds, reasoning keeps the most recent `retainReasoningRounds` (default 5) rounds; out-of-window content is spilled through `ctx.spillStore` and surface nodes are replaced with semantic-preview pointers.
- New `read_spill` retrieval tool reads out-of-window content by opaque id.
- The base bundle enables windowing by default (`retainRecentToolRounds: 10`, `retainReasoningRounds: 5`) for all profiles.
- About 30 tool packages compress their model-visible descriptions from full English instructions into one Chinese sentence (commit marked snapshots pending).
- Design doc [context-window-management.md](context-window-management.md) and desktop launch-flag changes (`--no-open`, artifactName without spaces).

## Impact Overview

| Impact Area | Change | Effect | Risk |
|---|---|---|---|
| Model-visible behavior | Windowing | Out-of-window tool results and reasoning become pointers; the model must call `read_spill` to retrieve | Medium |
| Product default config | base bundle | Windowing on by default without opt-in, fully exposed when the registration defect stacked on it | High |
| Tool usage correctness | Description compression | The model loses tool contracts (`str_replace` uniqueness, `todo_write` whole-list replacement, etc.) | High |
| Request assembly | Surface replacement | `deriveMessages` cache rebuilds by generation; KV cache invalidates at window boundaries | Low |
| Runtime cost | pre-step windowing | Full surface scan before every request; out-of-window nodes trigger disk writes and reverse log scans | Low |
| Storage | Spill files | 0600 files / 0700 directories / random names; no retention or cleanup policy | Low |
| Compatibility | Service contract | `SpillStore` gains abstract methods; third-party implementations must follow; event types all reused | Low |
| CI | Description and pointer text | Model-visible text snapshots not updated; snapshot gate will fail | Medium |
| Maintenance | Documentation | Design doc marked unimplemented, mismatching the implemented mechanism and config location | Medium |

## Main-visible Behavior

- Tool results: the newest 10 distinct `turn:step` tool results stay inline in full; older results become pointers. The pointer is a fixed Chinese format with byte count, line count, exit code, error marker, and first/last-line semantic preview.
- Reasoning: the newest 5 assistant messages containing reasoning blocks stay inline; older reasoning blocks become pointers while the same message's visible text and tool-call blocks remain.
- Retrieval: `read_spill` returns full content and re-enters the window as a new `tool/result` event, subject to the same window and byte rules; `dsh-spill-policy` already skips `read_spill` itself to avoid spill-retrieve-respill loops.
- Timing: windowing mutates the surface at `agent/pre-step` (prepend); `step()` calls `deriveMessages()` which projects from the surface, so the replacement applies to the current request.
- Reasoning removal means the model no longer sees its own old reasoning, which may affect self-calibration and induce repeated reasoning; needs measured evaluation.

## Runtime and Performance

- A full surface scan runs before every model request; out-of-window nodes trigger spill-file writes and `toolNameOf` reverse scans over the event log (O(log length) for long sessions).
- Windowing replacements increment `replaceGeneration`, rebuilding the `deriveMessages` projection cache fully; requests without windowing still take the incremental path.
- Storage failures (permissions, ENOSPC, backend unavailable) keep content inline with a warn log; degraded but safe.

## Storage and Security

- Spill files: 0700 session directories, 0600 exclusive writes, 48-bit random-prefix file names; default root is `~/.dsh/spill` (via `dshHomePath`, honoring `$DSH_HOME`), stable across process restarts, old pointers remain resolvable; an explicit `root` config still overrides.
- Ids are built from session hash and random prefix; `readTextFile` validates the format and resolves by prefix, not enumerable across sessions.
- No retention or cleanup policy: spill files accumulate under `~/.dsh/spill`; file content matches the durable log and adds no leak surface; the authoritative source for retrieval is the session log (`sourceEventSeqs` in `session.jsonl.zstd`), and spill files are only retrieval copies.

## Compatibility and Logging

- `SpillStore` adds the abstract `readText`, all implementations must follow (enforced at compile time); the only current implementation is `dsh-spill-local`.
- Windowing reuses existing event types (`tool/result`, `assistant/message`, `compaction/prune`); `SESSION_FORMAT_VERSION` unchanged; old logs replay.
- Each windowed node appends 2 events (`compaction/prune` + replacement) to the log, idempotent so each node happens once; the replacement event keeps `sourceEventSeqs` so full content is reconstructable from the log.

## Known Issues

- `read_spill` does not register under the base bundle: the constructor runs a one-shot `ctx.get('tools')` check while the Loader activates entries in parallel (`EntryGroup.update`'s `Promise.allSettled`); `tools` depends on `systemPrompt` and activates later than the pruner, making window pointers dead links. Fixed: listen to `internal/service` with idempotent re-registration, listener before check; unit regression and Loader composition tests added (verified failing against the defect code).
- Tool-description compression loses key semantics (uniqueness requirements, replacement semantics, state-machine rules); model misuse risk rises; no snapshot currently pins the model-visible text, and the snapshot gate will fail.
- The design doc says "not implemented" and its mechanism (projection-layer removal) and config location (dsh-agent-loop vs pruner config) do not match the implementation; maintainers get wrong guidance.

## Recommendations

- Fix `read_spill` registration (done): listen to `internal/service` and re-register idempotently when `tools` appears; two new tests (late-tools unit regression + Loader composition in base-bundle order) both verified to fail on the old implementation.
- Decide the tool-description direction: keep full-semantics Chinese translations or make a separate decision to shrink; update model-visible text snapshots accordingly.
- Sync the design doc to the implemented mechanism and config location.
- Evaluate a spill retention policy and `toolNameOf` caching; measure window-boundary KV cache hits and reasoning-removal impact to calibrate the 10/5 defaults.
