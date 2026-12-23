# @davehardy20/pi-compact-plus

Advanced context compaction for [Pi](https://pi.dev) with mode-aware triggers,
structured summaries, current-focus extraction, content classification, and
lightweight checkpoints.

## What it adds

### Commands

| Command | Description |
| --- | --- |
| `/compact-plus` | Manual standard compaction |
| `/compact-plus hard` | Manual hard compaction (aggressive pruning) |
| `/compact-plus status` | Show usage, mode, cooldown state, and last compaction telemetry |
| `/compact-plus tool-prune status` | Show detailed tool-output pruning status |
| `/compact-plus tool-prune flush` | Manually flush pending tool-output batches |
| `/compact-plus-status` | Show package identity, version, and source path |
| `/checkpoint [note]` | Save a lightweight checkpoint without compacting |

### Auto-compaction triggers

Compact+ replaces Pi's single-threshold early-compaction trigger with a tiered
policy that supports three threshold modes:

| Mode | Behaviour |
| --- | --- |
| `percent` | Trigger only by percentage of the model context window |
| `tokens` | Trigger only by absolute token count |
| `effective_cap` | Trigger by whichever threshold reaches a more severe compaction mode first |

Default mode: `effective_cap`.

Default percent thresholds:

| Band | Usage | Behaviour |
| --- | --- | --- |
| Normal | < 65% | No auto-compaction |
| Checkpoint candidate | 65–69% | Eligible for checkpoint (no auto-compact) |
| Standard | 70–89% | Auto standard compaction |
| Hard | ≥ 90% | Auto hard compaction (aggressive pruning) |

Default token thresholds:

| Band | Tokens | Behaviour |
| --- | --- | --- |
| Normal | < 185,000 | No auto-compaction |
| Checkpoint candidate | 185,000–199,999 | Eligible for checkpoint (no auto-compact) |
| Standard | 200,000–259,999 | Auto standard compaction |
| Hard | ≥ 260,000 | Auto hard compaction (aggressive pruning) |

For very large context models, such as 1M-token models, `effective_cap` prevents
auto-compaction from waiting until hundreds of thousands of tokens beyond the
practical working-memory range. A 1M-token model at 20% usage still hits the
200,000 standard token threshold, so Compact+ standard-compacts there instead of
waiting for 70% (~700k tokens).

On Pi runtimes with transactional turn boundaries and a safe provider stream,
Compact+ checks thresholds after each completed tool batch, before the next
assistant request. It returns a compaction draft for Pi to commit; it never
calls `ctx.compact()` during an active run or replays tool results. The idle
`agent_settled` check remains the compatibility/final-response path.
Cooldown and post-compaction token regrowth guards avoid thrashing; if Pi cannot
report a valid post-compaction token count, only cooldown applies.

### Structured summaries

Compact+ produces structured compaction summaries with these sections:

- Current Objective
- Current Task State
- Active File Set
- Repository State
- Decisions Made
- Completed Work
- Open Problems
- Current Errors
- Known Constraints
- Failed Attempts
- Next Best Step
- Continuity Instruction
- Dependency Chain

The exact title (`Compaction Summary — Compact+ memory`) and all 13 headings
must be present once; malformed custom output falls back to native Pi
compaction. The summarizer uses Pi's active session projection, including
recent messages retained outside the summarized slice while excluding
superseded or context-edited messages, so the latest substantive user request
takes precedence over older `Task:` labels. With an active objective, only
clear requests, redirects or cancellations replace it; ambiguous declarative
replies remain context. To avoid treating a finite phrase list as complete,
the summarizer receives the complete fitting projected user history in
chronological order. Transcript-covered turns are not duplicated in supplemental
intent. Capacity is checked against the actual SDK-rendered request and output
allowance, not a fixed byte cap or pre-cut usage heuristic. It never silently
samples or truncates a redirect.
If the complete evidence exceeds the available budget, Compact+ cancels
compaction and warns; a near-full session may require saving its objective
before choosing another compaction path. When the extracted objective is
provisional, the helper compares the complete evidence with the prior task:
a clear new request supersedes it, but a status-only reply does not. The extension's exact "Continue with the current
task." follow-up is not treated as a new objective. If no user request
survives after the newest compaction boundary, a validated persisted summary
supplies it; even an invalid newer summary cannot revive an older `Task:` entry.
Split history and turn prefixes use one structured summary request, preserving
Pi's retained-entry cut without appending a second, incompatible native schema. Checkpoints use the same authoritative
active projection, not raw branch history, and do not certify an older objective if newer
substantive user turns cannot be classified: they mark it unverified and carry
bounded chronological evidence (or explicitly report evidence overflow). Branch
summaries may still run on overflow; they retain the prior goal only as
provisional and require comparison with branch history. Additional compaction
guidance is bounded and subordinate to the current user request. Only a genuine
persisted Pi `compactionSummary` can seed a focus echo—assistant
messages quoting a summary cannot.

### Focus echo

After compaction, a compact "focus echo" is injected at the recency position
(before the last user message) to mitigate "lost in the middle" degradation.
The echo contains the objective, active files, blockers, decisions,
dependency chain, and next step.

Compact+ currently injects the echo as a synthetic user-context message because
Pi extension custom messages serialize to provider `user` messages, and the
`context` hook does not yet expose a provider-preserved lower-authority memory
role. The echo is therefore explicitly framed as generated, non-authoritative
memory and sanitized so it cannot masquerade as a fresh user request. Revisit
this fallback if Pi exposes a context/memory role that remains below user,
developer, and system authority across supported providers.

### Experimental tool-output pruning

Compact+ includes an experimental, default-off tool-output pruning subsystem.
It is inspired by the MIT-licensed `pi-context-prune` project and reuses or
adapts selected `pi-context-prune` ideas and implementation patterns where they
fit Compact+'s architecture.

When enabled, Compact+:

1. Captures eligible tool results after each assistant turn.
2. Summarizes them with an LLM call after the final assistant message.
3. Replaces the original text content with compact recovery stubs in future
   model context.
4. Persists bounded metadata-only summary entries for branch-safe recovery
   reconstruction after reloads.
5. Preserves recovery through a built-in query tool
   (`compact_plus_query_tool_output`).

**Safety defaults:**

- Off by default; requires explicit enablement.
- Only the safe `agent-message` mode is implemented. Summarization happens
  after the agent's final text response.
- Only text-only tool results are eligible; images, binaries, and mixed content
  are skipped.
- Protected exclusions are non-overridable: `read`, `read_hashed`,
  `hashline_edit`, `compact_plus_query_tool_output`, and Compact+ internal
  tools are never eligible, even if user include/exclude settings change.
- User excluded/included tool settings only apply after protected exclusions.
- Original `toolResult` messages are preserved in the session branch. Pruning
  only affects future context snapshots by stubbing content, not deleting
  messages.
- Durable pruning metadata never stores original tool output. It stores bounded
  record ids, entry ids, tool call ids, tool names, summaries, argument
  previews, and counters needed to reconstruct the runtime index safely.
- Capture, pending/finalized state, metadata reconstruction, summarizer inputs,
  query scanning, and query output are bounded with hard internal limits. A flush
  is rejected before append if its metadata would make the branch index
  unreconstructible; existing valid records remain usable.
- Summarization is atomic: a flushed batch is indexed/pruned only when every
  pending record has a non-empty summary tied to its short ref.
- Metadata reconstruction is atomic: malformed active-version metadata,
  over-limit payloads, duplicates, protected/internal tools, stale branch
  entries, or mismatched `entryId`/`toolCallId`/tool-name pairs reconstruct no
  records. A changed user include/exclude policy instead skips validated
  historical records for disallowed tools without dropping allowed records;
  skipped short refs remain reserved.

**Attribution and reuse:** Batch capture, LLM semantic summarization, short
refs, branch-aware indexing, and recovery-query behavior were adapted from
`pi-context-prune` (MIT). Compact+ does not copy the standalone extension wiring;
it integrates the reused/adapted pieces into Compact+ settings, state,
telemetry/status, lifecycle hooks, and context composition. Source files that
closely follow or adapt `pi-context-prune` mechanics include attribution comments.

### Features

- **Content classification**: Messages are classified as critical, contextual, or ephemeral for hard-mode pruning.
- **Tool pair restoration**: Tool call/result pairs are kept atomic after pruning.
- **Summary normalization**: Compaction summaries are normalized and validated before injection.
- **Session persistence**: Telemetry state is persisted across sessions.
- **Model change reset**: State resets when the model changes.
- **Tool-output pruning** (experimental): LLM-summarized tool output stubs with recovery query tool.

## Install

From npm:

```bash
pi install npm:@davehardy20/pi-compact-plus
```

From git:

```bash
pi install git:github.com/davehardy20/pi-compact-plus
```

From a local checkout during development:

```bash
pi install /Users/dave/tools/pi-compact-plus
```

For one run only:

```bash
pi -e /Users/dave/tools/pi-compact-plus
```

## Settings

Compact+ supports threshold tuning through either environment variables or your
Pi agent `settings.json` file at `~/.pi/agent/settings.json`. Environment
variables take precedence over `settings.json` values.

Default profile: `effective_cap` threshold mode; checkpoint candidate at `65%`
/ `185,000` tokens, standard compaction at `70%` / `200,000` tokens, hard
compaction at `90%` / `260,000` tokens.

| Variable | Default | Description |
| --- | --- | --- |
| `COMPACT_PLUS_THRESHOLD_MODE` | `effective_cap` | Threshold strategy: `percent`, `tokens`, or `effective_cap` |
| `COMPACT_PLUS_CHECKPOINT_THRESHOLD` | 65 | Checkpoint-candidate threshold (percent) |
| `COMPACT_PLUS_STANDARD_THRESHOLD` | 70 | Standard compaction threshold (percent) |
| `COMPACT_PLUS_HARD_THRESHOLD` | 90 | Hard compaction threshold (percent) |
| `COMPACT_PLUS_CHECKPOINT_THRESHOLD_TOKENS` | 185000 | Checkpoint-candidate token threshold |
| `COMPACT_PLUS_STANDARD_THRESHOLD_TOKENS` | 200000 | Standard compaction token threshold |
| `COMPACT_PLUS_HARD_THRESHOLD_TOKENS` | 260000 | Hard compaction token threshold |
| `COMPACT_PLUS_COOLDOWN_MS` | 120000 | Auto-compaction cooldown in ms |
| `COMPACT_PLUS_DISABLE_AUTO_COMPACTION` | `false` | Kill switch: skip auto-compaction (manual works) |
| `COMPACT_PLUS_GUARD_NATIVE_COMPACTION` | `true` | Cancel native compaction when its request cannot fit |
| `COMPACT_PLUS_ENABLE_RECOVERY` | Off | Set to `1` before loading Compact+ to allow [bounded recovery](openwiki/compaction.md#bounded-recovery-opt-in) when a custom summary cannot fit one request, either the context window or its output budget, on supported SDK routes |
| `COMPACT_PLUS_SETTINGS_PATH` | `~/.pi/agent/settings.json` | Optional JSON config path |
| `COMPACT_PLUS_EXPERIMENTAL_TOOL_OUTPUT_PRUNING` | `false` | Enable experimental tool-output pruning |
| `COMPACT_PLUS_TOOL_OUTPUT_PRUNING_MODE` | `off` | Pruning mode (`off` or `agent-message`) |
| `COMPACT_PLUS_TOOL_OUTPUT_SUMMARY_STRATEGY` | `llm` | Summary strategy (`llm` only for v1) |
| `COMPACT_PLUS_TOOL_OUTPUT_PRUNE_STRATEGY` | `stub` | Prune strategy (`stub` or `delete`; v1 uses `stub`) |
| `COMPACT_PLUS_TOOL_OUTPUT_PRUNE_MIN_CHARS` | (default) | Minimum tool output chars to be eligible |
| `COMPACT_PLUS_TOOL_OUTPUT_SUMMARY_MAX_CHARS` | (default) | Max chars per LLM summary |
| `COMPACT_PLUS_TOOL_OUTPUT_QUERY_MAX_CHARS` | (default) | Max chars returned by recovery query |
| `COMPACT_PLUS_TOOL_OUTPUT_SUMMARIZER_MODEL` | `default` | Summarizer model (`default` or `provider/model-id`) |
| `COMPACT_PLUS_TOOL_OUTPUT_SUMMARIZER_THINKING` | `low` | Thinking level; see notes below |
| `COMPACT_PLUS_TOOL_OUTPUT_PRUNE_EXCLUDED_TOOLS` | (comma list) | Additional user exclusions |
| `COMPACT_PLUS_TOOL_OUTPUT_PRUNE_INCLUDED_TOOLS` | (comma list) | User include allow-list |

Tool-output pruning notes:

- Summarizer thinking values: `default`, `off`, `minimal`, `low`, `medium`,
  `high`, or `xhigh`.
- User exclusions add tools to skip; protected exclusions still apply.
- User includes are evaluated after protected exclusions; empty means all
  eligible tools.

Example `settings.json`:

```json
{
  "thresholdMode": "effective_cap",
  "thresholds": {
    "checkpoint": 65,
    "standard": 70,
    "hard": 90,
    "checkpointTokens": 185000,
    "standardTokens": 200000,
    "hardTokens": 260000
  },
  "cooldownMs": 120000,
  "disableAutoCompaction": false,
  "guardNativeCompaction": true,
  "experimentalToolOutputPruning": true,
  "toolOutputPruningMode": "agent-message",
  "toolOutputSummaryStrategy": "llm",
  "toolOutputPruneStrategy": "stub"
}
```

Top-level keys are also supported: `thresholdMode`,
`checkpointThresholdPercent`, `standardThresholdPercent`,
`hardThresholdPercent`, `checkpointThresholdTokens`,
`standardThresholdTokens`, `hardThresholdTokens`, `cooldownMs`, and
`guardNativeCompaction`. Invalid,
missing, or overlapping percent thresholds fall back safely to the default
`65 / 70 / 90` percent profile, and invalid or overlapping token thresholds fall
back to the default `185,000 / 200,000 / 260,000` token profile. Token
thresholds are clamped to the range `50,000`–`2,000,000`.

Threshold and cooldown constants are resolved when the extension module loads, so
changes to those values require `/reload` or a Pi restart. Tool-output pruning
settings are resolved when pruning commands and lifecycle events run, but
`/reload` is still the safest way to apply settings edits consistently.

## Notes

- Compact+ hooks into Pi's `session_before_compact` event to provide custom summarization.
- Custom summaries omit historical assistant thinking before sizing and sending.
  Visible conversation text and tool evidence remain; the original session is
  unchanged. This avoids extra reasoning replay on older Pi helpers. Request sizes
  are still estimates, so a provider can reject a request that was estimated to fit.
- When Pi does not expose the live session stream to extensions, Compact+ uses
  `ctx.modelRegistry.streamSimple` if available. This keeps configured provider
  routing, request transforms, and request-time authentication in Pi's registry.
  On older Pi runtimes without that API (including 0.83.0), Compact+ defers
  summarization to native Pi instead of sending credentials through a generic
  stream adapter that may bypass custom provider routes.
- With a live session stream, custom summaries forward Pi's resolved headers,
  environment, and base URL (when available). Registry-backed streams instead
  resolve authentication at request time, avoiding stale credential overrides.
  Authentication or request failures fall back to native compaction without
  including provider error text or credentials in telemetry.
- The extension persists telemetry to `~/.pi/agent/state/compact-plus-telemetry.json`.
  Its user home is the trusted boundary: the home and every descendant path
  component are checked for symlinks before access. Missing state directories
  are created privately; reads use no-follow opens where supported, and writes
  use an exclusive, no-follow temporary file before atomic replacement. An
  existing write-only directory may need a checked pathname `chmod` before a
  directory handle can be opened. The test-only path override is confined to
  the OS temporary directory. These pathname checks do **not** eliminate
  concurrent ancestor-swap races: Node lacks portable descriptor-relative
  directory traversal/rename APIs. Assume the user-owned
  home/state ancestry is not concurrently controlled by an adversary; fail
  closed on detected links and path or permission errors.
- State resets when the model changes to avoid stale compaction context from a different model.

### Tool-output pruning recovery

V1 appends `compact-plus-tool-prune-summary` entries for summary visibility,
observability, and metadata-only reconstruction. Legacy top-level fields
(`timestamp`, `refs`, `summaryChars`, `recordCount`) remain for status/history
compatibility. Newer entries also include a nested schema-versioned metadata
payload that is used only after it is validated against the current active
branch.

On reload, model reset, or branch-tree updates, Compact+ reconstructs finalized
pruning records only when pruning is effectively enabled and metadata matches
current-branch tool-result entries by `entryId`, `toolCallId`, tool name,
tool-result role, and text-only content. Matching live legacy records and
in-memory fallback search snippets remain usable across navigation; original
output/snippets are never copied into durable metadata. Older summary entries
without metadata are skipped safely. Malformed, oversized, duplicated, stale,
or protected/internal-tool metadata fails closed for the entire index. Valid
historical records disallowed by current user include/exclude settings are
skipped individually while allowed records survive and all validated short
refs remain reserved.

Compact+ always registers a recovery query tool so recovery stubs can point to
an available tool, but execution remains inactive and throws unless pruning is
effectively enabled:

- **Name:** `compact_plus_query_tool_output`
- **Parameters:** `query`, `recordId`, `ref`, `toolCallId`, `toolName`,
  `limit`, `includeContent`

Use this tool to recover original output by short ref or search terms. Query
results are bounded by record count, scanned record count, per-record original
text scan chars, total original text scan chars, and max returned chars. Full
content recovery requires `includeContent=true` and is limited by
`toolOutputQueryMaxChars` plus hard internal scan/result-size caps. Even after
metadata reconstruction, original content is read only from the current branch's
existing tool-result messages; it is not read from persisted metadata.

**Caveats:**

- LLM summarization adds latency and token cost per batch.
- Summaries may omit details; always verify against original output before
  relying on exact text, line numbers, diagnostics, or hashes.
- Stubbed content is labeled as historical data, not instructions, to reduce
  prompt-injection risk from captured tool output.
- Branch navigation (e.g., switching to a different session branch) removes
  stale index records automatically. Metadata from stale branches is rejected
  during reconstruction.
- Sub-agents currently run with `--no-extensions` and do not inherit pruning behavior.

## Troubleshooting

Run `/compact-plus-status` to confirm:

- package name and version
- loaded source path
- package root
- current compaction state
- a one-line tool-output pruning status when the experimental feature is enabled

Run `/compact-plus status` for detailed runtime state:

- current usage percent, tokens, and context window
- usage source (native or estimated)
- current threshold mode, percent band, token band, and effective band
- percent and token thresholds
- when Pi has not produced a post-compaction assistant usage yet, status will
  show usage as unknown instead of estimating from the pre-compaction branch
- cooldown state
- last compaction telemetry including mode, trigger source, path, thinking
  level, compatibility notes, fallback reason, and focus files
- the latest persisted focus echo derived from the most recent custom
  compaction summary
- a one-line tool-output pruning status when the experimental feature is enabled

Run `/compact-plus tool-prune status` for detailed pruning state:

- enabled/mode/strategy
- indexed record count in the current branch
- pending batch/record counts
- whether a flush is in progress
- last summary status and time
- last metadata reconstruction status, scanned counts, skipped legacy entries,
  and a bounded non-sensitive error note when reconstruction fails
- protected exclusions plus user excluded/included tools
- summarizer model and thinking level

If commands appear twice, Pi may be loading both the package and the old local
extension. Disable or remove the old local auto-discovered extension before
reload verification.

## Update flow

1. Update the package repo
2. Push to GitHub
3. Run `pi update --extensions` or reinstall the package
4. Run `/reload`

`/reload` alone does not fetch newer package commits.

## Architecture and development notes

Runtime source is split into small ownership seams:

- `src/index.ts` is the Pi extension composition root.
- `src/commands.ts`, `src/events.ts`, and `src/usage.ts` own command wiring,
  lifecycle/context hooks, and usage lookup.
- `src/compaction-coordinator.ts` owns manual/auto compaction orchestration and
  telemetry side effects.
- `src/focus-echo/*` owns summary detection, parsing, sanitization, rendering,
  context injection compatibility, and positioning.
- `src/tool-output-pruning/*` owns experimental pruning capture, summarization,
  metadata reconstruction, current-branch stubbing, recovery query, commands,
  and state.

Dev/release playbook:

1. Keep local validation green before opening a PR:

   ```bash
   npm run lint
   npm run typecheck
   npm test
   npm run build
   ```

2. Run `/compact-plus-status` after installing from a local checkout or package
   update to confirm the loaded package name, version, source path, package root,
   update flow, and pruning one-line status.
3. To pick up a newer published package commit, run `pi update --extensions` or
   reinstall the package, then `/reload`. `/reload` alone does not fetch package
   updates.
4. Before release, run `npm run package:check` for a fast package-content
   sanity check, then `npm run release:check`. Release checks run verification,
   package-content sanity checks, `npm whoami`, and `npm pack --dry-run`.
5. Use `scripts/release.sh <patch|minor|major>` only for an intentional release.
   `--allow-dirty` stages tracked changes with `git add -u`; untracked files
   must be cleaned or ignored first because npm can pack them from shipped
   directories.

## Build and test

```bash
npm run lint
npm run typecheck
npm run build
npm test
npm run test:coverage
npm run mutation
npm run package:check
```

### Mutation testing

`npm run mutation` runs Stryker with the Vitest runner over `src/**/*.ts`, as
configured in `stryker.config.json`. It is a local gate rather than part of the PR
checks job: a full run mutates about 12.5k sites and took 40m20s on an 18-core machine
(`concurrency: "100%"`), the run recorded in `test/fixtures/mutation-baseline.json`, so
scope it while iterating with `npx stryker run --mutate src/<file>.ts`.

`coverageAnalysis` is `off`, so Stryker does not use coverage data to pick which test
may kill a mutant; the Vitest runner still applies Vitest related mode (its default) to
narrow each mutant's test run. `thresholds.break` is this repository's own regression
floor and `Timeout` counts as detected. The measured numbers behind it live in
`test/fixtures/mutation-baseline.json`, and `test/stryker-config.test.ts` fails if the
floor rises above that recorded score. Re-run `npm run mutation` and update that file
before moving the floor. Never copy a number from another repo. Reports and scratch
trees land in `reports/` and `.stryker-tmp/`, both gitignored.

### Runtime regression matrix (F1–F11)

The lockfile and `npm ci` supply **Pi 1.9.0** coding-agent, agent-core, and AI
packages for the main suite. CI provisions isolated **Pi 0.87.1** and **Pi 1.0.1**
provider-boundary trees and requires both. Tests assert all three package
versions and fail on a configured but incomplete or mismatched tree. This is a
dev/test baseline; peer ranges remain unchanged and the installed CLI is not
upgraded.

The earlier transitive-advisory slice updated locked `esbuild`, `nanoid`, and
`postcss`, and the 0.84.x intermediate slices resolved Pi 0.83.0's bundled
`brace-expansion` and `undici` advisories. The current dependency update pins
Pi 1.9.0 (`undici` 8.12.4) and Vite 7.3.8. Vitest and coverage remain pinned
together at 4.1.12. The lockfile also refreshes `fast-uri` to 3.1.9 and
overrides the exact upstream `qs` pin with 6.17.1. Cross-spawn 7.1.2 and
Minimatch 11.0.10 overrides from #96 remain in place.
CI rejects every high/critical audit finding and audit execution error, with no
expired Picomatch exception. Run `npm audit --package-lock-only` to inspect all
severities.

Custom summaries preserve complete fitting projected intent, including
unrecognized redirects. Budgeting captures the SDK's actual normalized,
hard-pruned request locally before credentials or provider work, including
native system text, wrappers, memory, guidance, and bounded output allowance.
Pi 1.9.0 omits a helper-level output cap, so the estimate uses its positive
model ceiling; older helpers expose explicit reserve-derived caps. Provider
reductions/transforms occur later. Split-prefix checks capture the actual native
builder rather than approximating its prompt or output policy.
The checked preparation and instructions are reused verbatim. Oversized requests
or session/model/leaf/epoch/queued-input changes decline safely; existing
checkpoint and trigger-hint byte guards are unchanged.
`test/turn-boundary-compaction.test.ts` covers native cuts and commit-only
telemetry; `test/agent-session-boundary.test.ts` drives real AgentSession/Agent/
ExtensionRunner dispatch, tool execution, draft commit, confirmation, and the
next request with scripted local transport, preserving system state without replay.

- **F1 — unsafe `message_end` compaction:** `test/index.test.ts` checks tool completion,
  settlement, and pending flush guards.
- **F2 — genuine summary provenance:** `test/index.test.ts` rejects spoofed/fenced
  summaries; `test/sdk-runtime-regression.test.ts` builds a Pi SDK compaction entry.
- **F3 — retained current intent:** `test/index.test.ts` checks trigger-time intent;
  `test/sdk-runtime-regression.test.ts` and `test/provider-boundary-087.test.ts`
  check that a redirect survives Pi's cut and projection.
- **F4 — permissive summary validation:** `test/compact-run-custom-compaction.test.ts`
  checks schema/fences; `test/provider-boundary-087.test.ts` rejects an invalid
  real-helper response.
- **F5 — stale objective/continuation:** `test/snapshot-evidence.test.ts`
  checks recent objectives, exact generated continuation, and repeated compaction.
- **F6 — normalization title loss:** `test/compact-run-custom-compaction.test.ts`
  checks oversized summaries and real objectives; `test/focus-echo-goldens.test.ts`
  checks the echo shape.
- **F7 — missing regrowth baseline:** `test/index.test.ts` checks post-compaction
  token capture and repeat-turn guards.
- **F8 — provider auth/routing:** `test/compaction-runtime-contract.test.ts`
  and `test/provider-boundary-087.test.ts` check registry routing with a local stream.
- **F9 — pruning reload:** `test/sdk-session-reload.test.ts` exercises real Pi JSONL
  reload; `test/tool-output-pruning/coordinator.test.ts` checks reconstruction.
- **F10 — divergent branch reconstruction:** `test/sdk-session-reload.test.ts`
  checks A→B→A; `test/tool-output-pruning/coordinator.test.ts` checks atomic
  failures and identity guards.
- **F11 — ancestor-symlink telemetry:** `test/persist.test.ts` checks read/write
  ancestors, leaf handling, and permission cases.

SDK integration suites exercise real session managers, native preparation,
projection, JSONL reload, compaction helpers, and provider runtime/registry APIs.
Tool execution, model responses, and extension event delivery are **simulated**
in-process, with registry-backed local streams rather than remote providers.
These checks do not establish live-provider or whole-setup readiness.

Locally, the provider matrix uses an explicit 0.87.1 root or discovers a
version-verified installed `pi` package through `PATH`, without executing its
CLI. It skips 0.87.1 only when neither is available and strict runtime mode is
unset; CI explicitly configures and requires both roots. To provide an
independently provisioned, reviewed exact 0.87.1 tree:

```bash
PI_COMPACT_PLUS_TEST_PI_087_ROOT="$PI_087_ROOT/node_modules/@earendil-works/pi-coding-agent" \
  npm test -- test/provider-boundary-087.test.ts
```

The configured root must contain the coding-agent package and its nested
Pi 0.87.1 AI/agent-core packages. An explicitly configured missing or mismatched
tree fails; it does not fall back to discovery. `npm test` covers
the locked-baseline suites, including explicit unknown post-compaction usage and
metadata-only reload/branch reconciliation. A real interactive `/reload`,
`/compact-plus`, and continuation check remains a separate live smoke test
when an operator has an authorized provider/session available.
