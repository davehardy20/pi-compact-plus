# Compact+ inspection completion evidence

Plan `pl-0685`; parent Seed `pi-compact-plus-3ddf`. Original inspection baseline
`69a47c20`. Dave authorized all F1–F7 and D1–D4, independent plan/code review and
ordinary protected PR merges. Continuous compaction and the parked SDK work stayed
outside this scope. No dependency version, installed profile, settings, release or
live provider changes were made.

## Delivery refs

Every final implementation HEAD received independent read-only approval and passed
local gates before protected squash merge. GitHub CI and unresolved-thread state
were freshly observed for the exact landing HEAD; no force push, admin merge or
protection bypass was used.

| Slice | PR | Reviewed HEAD | Squash merge |
| --- | --- | --- | --- |
| S1 · timing and F4 | [#100](https://github.com/davehardy20/pi-compact-plus/pull/100) | `60ebe9696b42ed5077286f6b1c6c034e1fa24022` | `e0e6c51d066cf6895951ea9b6bb7fa48a85fb959` |
| S2 · F1 session/checkpoint guards | [#101](https://github.com/davehardy20/pi-compact-plus/pull/101) | `31fc381bfa4eec81f727a46da724d91d98df5267` | `4b1c3f51c2a3de1d43c5954b92cb154ad62ca7c0` |
| S3 · F2 failure provenance | [#102](https://github.com/davehardy20/pi-compact-plus/pull/102) | `740e596a2e4fb45c51a8a8f1b4ed5485d847de60` | `af311e3281499a64c2bc098d30fd5fb4d04c2d4b` |
| S4 · F3 bounded value traversal | [#103](https://github.com/davehardy20/pi-compact-plus/pull/103) | `a9e513690a621b8b3f3513491d8e0340aed69e74` | `897c067735df56fe3c674f0f7dc54fb5b78083fe` |
| S5 · F6/F7 context overhead | [#104](https://github.com/davehardy20/pi-compact-plus/pull/104) | `dd9385ad32b66090e5fcd376d3baf2d943738c1f` | `8b6a0528d10b2b2303f9bbe3b1c4d6654d43a5de` |
| S6 · F5 prior-memory duplication | [#105](https://github.com/davehardy20/pi-compact-plus/pull/105) | `5f4476ef4027d4e3885a68bcbfd771778ee6943f` | `a8598f4fba8bea3177129a70753aadaa51412aea` |
| S7 · D1 completion cooldown | [#106](https://github.com/davehardy20/pi-compact-plus/pull/106) | `904018ad87c1e5cf20661854583f7fa8eea15466` | `77216ebbe1b87bb65fb1a67f51af12cc4a149657` |
| S8 · D2 bounded atomic chunks | [#107](https://github.com/davehardy20/pi-compact-plus/pull/107) | `42d63578991fa2beae54fe3f1b8e2a763b72041a` | `2005edaf09ed401b75192058bf92efe4a287cef3` |
| S9 · D3/D4 soft targets/evaluation | [#108](https://github.com/davehardy20/pi-compact-plus/pull/108) | `f5d33967f189a9684e15f2ac94cf818965ed196c` | `51775b61c2f00571bdc8eb2b3538890afd1c0447` |

## Acceptance map

| Item | Result | Principal evidence |
| --- | --- | --- |
| F1 | Persisted guards require matching session/model/newest active checkpoint; legacy/malformed scopes restore history without controls. Rewinds/edits clear stale controls and fence callbacks, including initially unbound attempts. | `compaction-admission.ts`, `state.ts`, `events.ts`, `lifecycle.ts`; `compaction-admission.test.ts` |
| F2 | A passing validation resolves only an identical recorded operation, with full arguments and unique call/result pairing. Unrelated or ambiguous failures remain. | `session-evidence.ts`; `validation-error-provenance.test.ts`, projection/snapshot suites |
| F3 | Node/depth exhaustion stops sibling element/property reads; partial keys stay non-cacheable. | `compaction-coordinator.ts`; `structural-work-budget.test.ts`, overflow suite |
| F4 | Prior-summary telemetry reads `preparation.previousSummary`. | coordinator and timing/telemetry regressions |
| F5 | Verified custom requests render prior memory once through Pi, keeping continuity rules and unified split ranges. Generic rendering remains inline by default. | `prompts.ts`, `compact.ts`; real SDK `previous-memory-rendering.test.ts`, historical helper CI |
| F6 | Disabled pruning or an empty finalized index avoids branch reads, with per-event settings resolution preserved. | pruning coordinator; `context-overhead.test.ts`, pruning coordinator suite |
| F7 | Fresh contexts retain echo injection; identical complete telemetry snapshots skip disk writes only after `saved:true`. Failed writes retry; session drains forget acknowledgements. | `telemetry-writer.ts`, composition root; writer/work-count/context integration tests |
| D1 | Success cooldown begins at observed save/completion. Historical trigger time and session-only attempt-start backoff are distinct. | state/lifecycle/coordinator/status; `completion-cooldown.test.ts`, real boundary tests |
| D2 | A complete plan precedes any dispatch: <=4 sequential logical calls, <=32 records/call, <=100 total, bounded source and output allowances, full rendered-context estimated fit. Revalidation surrounds chunks and final single publication. | `request-plan.ts`, pruning lifecycle/provider wiring; `pruning-chunk-plan.test.ts`, ownership/runtime/reload suites |
| D3 | Initial soft targets are 3200 estimated tokens standard / 1800 hard; latest task, constraints, exact files, unresolved failures and next step take priority. Transport caps and 13-section acceptance/normalization remain. | prompt policy and `compaction-evaluation.test.ts` |
| D4 | Session-local monotonic generation phases and observed call counts plus an offline synthetic request/normalization evaluation are available. Provider/model quality gains remain unmeasured. | timing module/status tests; `scripts/evaluate-compaction.mjs`, synthetic fixtures and tracked evaluation reports |

## Verification

All seven required local commands passed on final implementation HEAD `f5d33967`:
`npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, offline custom-path
check, package-content check and dependency audit. The suite reports **1490 passed**
across 80 files, with 11 optional historical-runtime cases skipped locally. Required
GitHub CI installs and exercises the historical fixtures; those required jobs must
pass before each PR lands. No skip rule or check requirement was weakened.

Independent reviews used a separate read-only session throughout. S1 was also
reviewed by a separate code reviewer. Reviews corrected full-payload timing/save
observation, initially unbound stale callbacks, final-turn candidate ordering, and
ambiguous validation identities. The GitHub PR101 thread was fixed with a real
turn_end→agent_settled regression, replied to with evidence and resolved. Subsequent
final reviewed HEADs had no outstanding actionable finding at landing.

Durable local logs, red regressions, exact-head review reports and fresh watcher/
landing JSON are under ignored `agent/state/pl-0685/s1` through `s9` (S2 also has
revision/final validation directories). The tracked initial probe intentionally
asserts old defects and is historical, not a current acceptance test.

## Measurement interpretation

- `agent/evaluations/2026-12-12-memory-payloads.json` measures the isolated memory
  rendering change with the same synthetic input and real locked SDK builders:
  665 rendered JSON bytes removed in each ordinary/split standard/hard case.
  It is not a net size comparison of all later prompt-policy changes.
- `agent/evaluations/2026-12-12-efficiency.json` records 8 varied synthetic cases,
  12 observed stream calls and zero network attempts. Each accepted scripted
  oracle retains all 5 prioritized facts; oversized scripted summaries show
  explicit normalization loss. Repeated memory uses an actual intermediate
  checkpoint, and a scripted output-cap failure exercises bounded recovery.
- Timings cover local generation phases and SDK helper work, not pure network
  latency or total host save wait. Draft-ready and observed saved payload are
  separate states. Missing auth/native/transport measurements stay unavailable.
- Soft targets are initial policy choices. Scripted fact retention verifies input
  plumbing and normalization, not semantic behavior of a live model. Provider
  latency, cache reuse, cost and semantic improvement remain explicitly unknown.

## Practical limits retained

Object-key name enumeration still scales with object width even though value reads
stop at the work budget. Failure extraction deliberately retains uncertainty when
operation identity is absent. Experimental pruning remains default-off; it may
refuse tiny/unknown model ceilings or durable metadata capacity, and logical call
bounds do not count hidden SDK/provider retries. Its concise 256-character target
is bounded by the stored-summary upper limit, not a promise to fill that limit.
All summaries precede indexing/publication, but an ambiguous host append error
cannot promise filesystem rollback.

## Final audit

Independent read-only final audit **approved** merged production
`51775b61c2f00571bdc8eb2b3538890afd1c0447` and this closeout evidence. The separate
code-review session verified production equivalence with reviewed `f5d33967`,
per-slice code/review/gate/merged-PR records and the offline evaluation (zero network
attempts). No actionable defect or remaining in-scope item was found. Detailed
local audit: `agent/state/pl-0685/s10/final-audit.md`.

All F1–F7 and D1–D4 implementation is merged. This final documentation slice records
the completed audit; user-visible provider performance/quality effects remain
unmeasured as described above.
