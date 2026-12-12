# Compact+ inspection — 2026-12-12

Baseline: `69a47c20` on `master`, initially clean. Inspection only: no runtime,
test, dependency, settings, SDK, installed-extension or release changes. This
report and its probe describe that historical baseline. The subsequent fixes and
merged verification are recorded in [completion.md](completion.md). Continuous compaction and the previously deferred SDK handoff remain parked.

## Assessment

Keep improving Compact+ on stock Pi. Its current implementation already handles
many difficult cases: routed/authenticated summaries, projection-based intent,
paired tools, queued input, equivalent model refreshes, bounded recovery,
post-commit boundary confirmation and atomic telemetry replacement. A broad
rewrite would discard useful regression coverage.

The inspection found reproducible correctness/diagnostic problems and avoidable
work. It did not establish a live-provider speed bottleneck or a summary-quality
improvement. The best initial instrumentation change can remain session-local,
without changing requests, persistent schemas or Pi.

## Scope and validation

Reviewed the composition root, event and compaction lifecycle, coordinator,
summary preparation/budgeting/recovery, summary schema and normalization,
session-evidence extraction, compatibility routing, settings, persistence,
focus-echo pipeline, pruning capture/index/flush/recovery/metadata, and relevant
tests, CI and release scripts. This was a focused source and behavior inspection,
not a claim that every test or normalization rule received an independent audit.

Validation at this unchanged baseline:

- Lint, root typecheck and emitting build passed earlier in the same assessment.
- Coverage run: 71 files passed; 1,393 tests passed, 11 skipped. Source statement
  coverage was 4,234 / 4,483, or 94.4%. This is execution coverage, not semantic
  summary-quality evidence or a fresh mutation score.
- Skips are optional older Pi runtime fixtures: 0.87.1, 1.0.1 and 1.5.2. The
  locked Pi 1.7.0 cases ran. No fixture installation was performed.
- `node scripts/check-dependency-audit.mjs`: zero reported advisories at every
  severity, no exceptions. This checks the lockfile against the registry at the
  time of the command; it does not update installed Pi.
- `node scripts/live-custom-path-check.mjs`: 12 offline assertions passed. Despite
  the script name, this is not a live-provider trial.
- `node scripts/check-package-contents.js`: passed, 73 package files.
- The accompanying probe passed against the built baseline. It blocks `fetch`,
  uses synthetic messages/in-memory state, and makes no real model requests or
  user-telemetry writes. Most checks use isolated extension collaborators; the
  custom prompt checks use the actual locked SDK helper. Its cross-session
  check supplies the restored state directly rather than opening a user's file.

Reproduce the additional evidence from the repository root:

```sh
npm run build
node agent/inspections/2026-12-12/probe.mjs
```

Recorded output: [evidence.json](evidence.json). These probes assert current
problematic behavior for review; eventual regression tests must assert the
desired behavior instead.

**Historical baseline notice:** implementation under plan `pl-0685` now follows
this inspection. The probe asserts defects at `69a47c20` and is expected to fail
on repaired code. Use a baseline checkout to reproduce that historical output;
use `test/` for current acceptance checks. See the execution progress document
in `agent/plans/2026-12-12-progress.md` for delivery state.

## Confirmed issues

### F1 — P2: Global telemetry can import another session's regrowth guard

`src/events.ts:53` restores `lastCompactTime`, `lastCompactTokens` and model state
from one global telemetry file. `src/telemetry-validation.ts` carries no session
or branch identity. `src/state.ts` preserves that baseline when the same model
is selected; `isRegrowthBelowThreshold` treats a negative difference as insufficient
growth. The restored history is therefore also active control state for an
unrelated session using that model.

Synthetic reproduction: a restored 210,000-token baseline suppresses automatic
compaction at 205,000 tokens even when the current usage is above its configured
band and the cooldown has expired. Clearing only that baseline permits the same
attempt. This is a real admission effect, not just a stale status display; it
does not prove an occurrence in Dave's sessions or disable Pi's separate native
overflow handling.

Suggested fix: separate global historical diagnostics from session/branch-scoped
admission state. Restore the regrowth baseline only with matching session and
checkpoint provenance; otherwise reset it. Preserve same-session restart support,
which earlier fixes intentionally added. Test A→B switches, same-model sessions,
resume and branch rewind. If persistence changes, follow its schema rules.

### F2 — P2: Unrelated validation success erases outstanding errors

`src/session-evidence.ts:251` asks only whether *any* later validation passed.
Both `extractBlockers` (`:509`) and `extractCurrentErrors` (`:814`) then omit the
earlier tool error, without relating the success to the failed operation.

Reproduction: a `git push` permission failure is present in blockers/current
errors. A later successful `run_typecheck` removes it from both lists. The push
has not been retried or repaired. This can misstate checkpoints and current-focus
evidence; the raw session transcript remains intact.

Suggested fix: retire an error only with evidence of its own resolution. If the
tool/command relationship is unknown, retain the failure provisionally. Test
unrelated validations and failures alongside a successful rerun of the same
validation; do not replace one broad lexical rule with another.

### F3 — P2: The structural traversal budget does not bound sibling reads

`src/compaction-coordinator.ts:168` continues its array loop after
`walk.exhausted`; the recursive function returns zero but the iterator still
reads every remaining element. The object path (`:175`) also eagerly allocates
`Object.entries(value)` and reads all property values before the budget can stop
that work.

Reproduction: a 20,000-element arguments array causes 20,000 observed element
reads despite the 10,000-node budget. The verdict is correctly marked partial,
so this probe does **not** demonstrate unsafe verdict reuse. It demonstrates
that the documented work bound does not hold, allowing unnecessary synchronous
work on large payloads.

Suggested fix: stop sibling iteration when exhausted and avoid eager value
enumeration. Define the bound precisely: key enumeration itself may still have
cost. Keep partial keys non-cacheable and preserve warning deduplication. Test
actual read counts, not only the resulting `partial` flag.

### F4 — P3: Prior-summary telemetry examines the wrong source

`src/compaction-coordinator.ts:1132` detects prior memory by searching assistant
prose for `Compaction Summary`. The SDK supplies genuine prior memory separately
as `preparation.previousSummary`.

Reproduction: the actual helper receives and merges a previous summary, but
`pendingCompaction.previousSummaryPresent` is false. Conversely, assistant prose
containing those words can produce a false positive. `/compact-plus status`
uses this field for its `Prior summary: merged` line.

Suggested fix: derive presence from the preparation field. Cover genuine memory,
no memory and a quoted assistant example. This is a small diagnostic correction
that can accompany timing work.

## Confirmed avoidable work

### F5 — P2 improvement: Previous-summary text is sent twice

`src/prompts.ts:131` embeds the previous summary in custom instructions.
`src/compact.ts:775` supplies that summary to the instruction builder and keeps
it in preparation. Pi 1.7.0's `generateSummaryWithUsage` separately embeds
`previousSummary` in its transcript (`dist/core/compaction/compaction.js:530`).

The actual custom-helper probe observes the unique prior-memory sentinel twice
in one request, for both ordinary and split inputs. This proves duplicate input,
not provider latency or cost savings from removing it.

**Split-turn conclusion:** Compact+'s custom path deliberately concatenates
history and prefix, clears `turnPrefixMessages`, and sets `isSplitTurn: false`
in `src/compaction-intent.ts:97`. Both source slices are therefore present in
one custom history request, which already contains the SDK's prior memory.
The duplicate is not required to supply memory to a separate custom prefix
request. The original split metadata/guidance still matters.

Pi-native split fallback remains different: it may send separate history and
prefix requests, with version-specific guidance behavior. Do not globally remove
memory from the generic prompt builder. Prefer a renderer option scoped to the
verified custom-history path: retain continuity rules and the SDK memory field,
omit only the redundant embedded copy. Keep legacy/native/tree/recovery contracts
covered independently. Dropping all previous-summary handling would be incorrect.

### F6 — P2 improvement: Disabled pruning still scans every raw branch

`src/tool-output-pruning/coordinator.ts:344` evaluates
`currentPruningMessageEntries(ctx)` before `applyToolOutputPruning` can reject
disabled settings. That helper scans context edits and constructs a branch view
with copied arrays, a Set and Map. The default configuration disables pruning.

Reproduction: three context transforms with pruning off perform three branch
reads. This establishes avoidable work, not its share of user-visible latency.
Settings resolution also performs synchronous filesystem checks/reads at these
events; live pruning-settings reload is intentional and should be preserved.

Suggested fix: resolve settings, then return before branch work when disabled;
also assess the no-finalized-records case. Keep settings reload semantics rather
than adding an unbounded or stale cache. Test zero branch reads on disabled
contexts and preserve the enabled edit/identity checks.

### F7 — P2 improvement: Identical focus echoes cause awaited disk writes

`src/events.ts:200` awaits persistence whenever an echo is inserted. Context
transforms operate on fresh arrays, so legitimate reinjection happens on later
requests even when the summary and echo text are unchanged.

Reproduction: two fresh requests from identical memory produce the same echo
and two persistence calls. `src/persist.ts` makes each call a real path-check,
temporary-file, permission and rename sequence on the normal route. Injection
must still happen for each context; persistence need not repeat unchanged state.

Suggested fix: suppress redundant telemetry writes while preserving injection,
session reset behavior, changed echoes and the serialized writer's drain
guarantees. Avoid merely fire-and-forgetting required writes. No claim that disk
I/O dominates provider time follows from this probe.

## Design limitations and further improvements

### D1 — Cooldown currently includes time spent generating the summary

`telemetryBase.timestamp` is captured at attempt start, carried in draft details,
then assigned to `lastCompactTime` after save (`compaction-coordinator.ts:1581`).
`lifecycle.ts:126` also prefers that timestamp.

With a synthetic 180-second summary and 120-second cooldown, the guard is already
expired immediately after success. This is confirmed behavior; changing it is
a policy choice because existing tests pin the use of the telemetry timestamp.
If cooldown should prevent back-to-back completed compactions, separate start,
completion and historical-display timestamps rather than silently changing the
meaning of the existing field.

### D2 — Pruning capture and flush capacities disagree

Capture allows 50 records and pending state allows 100, but one summarizer input
set allows only 32 (`src/tool-output-pruning/types.ts`). Flush is all-or-none.
The probe captures 33 valid outputs and `buildSummarizerInputs` rejects the set.
The flush failure then clears captured pending work. Long tool sequences can
therefore miss pruning precisely when the volume is high.

This is an existing explicit safety limit, not a partial-write corruption. Keep
the limit; later reconcile admission with it or design bounded batches with
clear success/rollback semantics. Experimental pruning is default-off, so this
has lower priority than normal-compaction improvements.

### D3 — Generation has no Compact+ output target

Pi 1.7.0 omits explicit `maxTokens` and uses model policy. The probe confirms
omission. Compact+ bounds accepted summaries after generation (4,000 estimated
tokens, targeting 3,200 during normalization); previous memory is reduced
further before reuse. The prompt has 13 sections and historical accumulation
rules but no explicit overall length target.

A useful experiment is a concise generation target that preserves the schema
and required facts, before considering a lower hard output cap. A hard cap can
cause truncation and more recovery requests, making compaction slower. Post-hoc
line clipping can also remove important details; evaluate retained constraints,
latest redirects, exact file references and unresolved failures, not just length.
No speedup or quality gain is established yet.

### D4 — Summary quality and actual wait time remain unmeasured

The tests provide strong structural/lifecycle coverage, but no representative
provider timing breakdown or measured semantic benefit from prompt changes.
`CompactionTelemetry` stores neither durations nor dispatch counts. Recovery
returns a logical request count, but the coordinator does not expose it; physical
SDK retries are a separate quantity and must not be silently equated with it.

## Suggested first implementation slice

Add **session-local timing for the latest compaction attempt**, shown by
`/compact-plus status`. Keep request text, routing, thresholds and persistence
schemas unchanged in this slice. Suggested observations:

- monotonic total custom-attempt duration;
- local preparation/budget duration, including repeated captures;
- explicit auth-resolution duration where observable;
- SDK summary-helper duration, which includes rendering/dispatch/result work
  and must not be labelled pure provider or network latency;
- local validation/normalization duration;
- outcome/path and observed request counts with precise definitions.

Record failures, cancellation and recovery as well as success. Report missing
native/transport timings as unavailable, never zero. Keep queued input and stale
epoch semantics unchanged; use scripted deferred requests and a controllable
monotonic clock for meaningful regression checks. F4 is a small adjacent fix.

Suggested order after that slice:

1. Fix F1/F2/F3 in separate focused changes with regressions.
2. Remove disabled-pruning branch work and redundant echo persistence (F6/F7).
3. Remove only the verified custom-path duplicate (F5), with ordinary/split,
   repeated-compaction, redirect, legacy-fallback and recovery coverage.
4. Use measured attempts to choose output/prompt tuning. Leave optional pruning
   redesign and idle scheduling for later.

No provider trial, SDK work, installed-profile change or publication is required
to implement and test those initial extension-only slices.
