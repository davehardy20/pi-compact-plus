# Testing & Release

> Test structure, commands, CI workflow, release flow, package checks, and common failure modes.

## Test framework

- **Vitest** (`vitest run` for CI, `vitest` for watch mode).
- **Environment:** Node (`vitest.config.ts`).
- **Mock strategy:** most suites mock Pi core packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`) via `vi.mock`. The `@earendil-works/pi-ai` mock exposes `completeSimple` and `streamSimple` for summarizer/compatibility tests. Several suites run against the real Pi SDK, and `test/provider-boundary-087.test.ts` uses `vi.mock` only as a forwarding bridge to the isolated real Pi 0.87.1 helper — see "Real-SDK integration suites" below.

## Test commands

```bash
npm test                                    # vitest run (all tests)
npm run test:watch                          # vitest (watch mode)
npm run test:coverage                       # v8 JSON coverage → coverage/
npx vitest run test/index.test.ts           # Main integration suite (~139 tests)
npx vitest run test/tool-output-pruning/    # All pruning tests
npx vitest run test/focus-echo              # All focus-echo tests (by pattern)
```

## Mutation testing

- `npm run mutation` runs Stryker (`@stryker-mutator/core` + `@stryker-mutator/vitest-runner`, both pinned) over `src/**/*.ts` using `stryker.config.json`.
- It is a local gate, not part of `pr-checks-node.yml`: a full run mutates ~12.5k sites in 40m20s on an 18-core machine (`concurrency: "100%"`), the run recorded in `test/fixtures/mutation-baseline.json`. Scope it while iterating with `npx stryker run --mutate src/<file>.ts`.
- `thresholds.break` (62) is this repository's own floor and `Timeout` counts as detected. The measured baseline it was derived from is tracked in `test/fixtures/mutation-baseline.json`; re-measure and update that file before moving the floor.
- `reports/mutation/mutation.json` is the machine-readable report (the `html` reporter embeds no JSON). Stryker's own default reporter paths are used, so no `htmlReporter`/`jsonReporter` override is needed. Reports and scratch trees land in `reports/` and `.stryker-tmp/`, both gitignored, and `vitest.config.ts` excludes `.stryker-tmp` so sandbox copies never run as test suites.
- `test/stryker-config.test.ts` validates the config against the installed Stryker schemas at every nesting level, which catches renamed keys such as `breakAt` (Stryker 10 uses `thresholds.break`), and fails if the floor rises above the recorded baseline.

## Test file map

| File | Tests | Coverage area |
|---|---|---|
| `test/index.test.ts` | ~139 | Policy, settings, compaction, focus-echo, usage, public API surface |
| `test/persist.test.ts` | — | Telemetry persistence, trust-root/symlink/ancestor checks, schema versioning |
| `test/sdk-runtime-regression.test.ts` | — | Real locked Pi 1.9.0 SDK: cut point, routed stream summary, projection, usage, echo, continuation (see below) |
| `test/agent-session-boundary.test.ts` | — | Real native tool-turn transactions, projected system state and commit order |
| `test/sdk-session-reload.test.ts` | — | Real Pi JSONL session reload: A→B→A branch reconciliation, metadata-only durability, recovery (see below) |
| `test/provider-boundary-087.test.ts` | — | Real Pi 0.87.1 runtime/registry/session preparation via `PI_COMPACT_PLUS_TEST_PI_087_ROOT`; skips locally when unset |
| `test/lifecycle.test.ts` | — | `executeCompaction` lifecycle (onComplete/onError) |
| `test/classify-extract.test.ts` | — | Content classification, density scoring |
| `test/snapshot-evidence.test.ts` | — | Session evidence extraction (objective, blockers, files) |
| `test/session-branch-view.test.ts` | — | Branch view projection, entry filtering |
| `test/pi-messages.test.ts` | — | Message role/content-block helpers |
| `test/package-metadata.test.ts` | — | Package metadata resolution |
| `test/extension-status.test.ts` | — | `/compact-plus-status` command output |
| `test/release.test.ts` | — | Release script validation (temp git repos) |
| `test/focus-echo-goldens.test.ts` | 10 | End-to-end parse/render goldens |
| `test/focus-echo-normalizer-characterization.test.ts` | 2 | Field-level normalization, caps/dedupe |
| `test/focus-echo-normalization-rules.test.ts` | 2 | Rule taxonomy, per-field helpers |
| `test/focus-echo-draft.test.ts` | — | Draft extraction from summary sections |
| `test/tool-output-pruning/*.test.ts` | 15 files | Full pruning subsystem |

### Real-SDK integration suites

The following suites exercise the **real** Pi SDK:

The project runtime defaults to the locked **1.9.0** SDK. To qualify a different
candidate, first prepare a disposable source/dependency copy with that exact SDK
family already resolved, then run:

```bash
PI_COMPACT_PLUS_TEST_SDK_VERSION=1.10.0 npm test
```

`PI_COMPACT_PLUS_TEST_SDK_VERSION` accepts an exact stable version, including a
future candidate. The runtime fixture verifies the resolved coding-agent,
agent-core and AI package identities, versions and entry points before executing
the contracts. Missing, mixed, mismatched, prerelease or nonexact targets fail;
the selector never installs a runtime, discovers the active global Pi, edits
fixtures, changes the development pins or grants production SDK admission. Merely
setting it in a checkout that still resolves 1.9.0 cannot qualify 1.10.0.
Future versions exercise the same behavioral assertions and can fail them.

The suites below use the selected project runtime wherever they say locked
1.9.0. Historical 0.87.1, 1.0.1 and 1.5.2 fixtures remain independent. Their
optional local skips do not mean those versions were tested; CI still requires
them through `PI_COMPACT_PLUS_TEST_REQUIRE_RUNTIMES=1`. The shared compatibility
checker should report these historical skips separately from candidate results.

- `test/sdk-runtime-regression.test.ts` — Pi **1.9.0** (versions asserted for all three packages), resolved from the lockfile via `import.meta.resolve`, no `vi.mock`. Builds a real in-memory `SessionManager` branch from synthetically appended tool messages, drives `prepareCompaction` (asserting the cut point keeps a redirect user message), routes a local stream into Pi's real compaction helper, then exercises Pi-owned `appendCompaction` + context projection, post-compaction usage (`getEffectiveUsage` must not resurrect stale estimates), focus echo, and a manually appended continuation turn. In that projection fixture, the model stream and extension event delivery are simulated. A separate recovery fixture uses a real `AgentSession.compact()` and the Compact+ coordinator, then reopens the temporary JSONL session. The fixture resolves rotating fake credentials and configured headers through Pi's real `ModelRuntime` and in-memory credential store. It scripts the provider transport for both the manual SDK registry route and the directly supplied session stream, and opts in through the coordinator using resolved settings. The registry fixture also covers a provider rejecting a locally fitting request: recovery sends smaller requests when opted in and skips same-cut native replay either way. A valid reducer produces exactly one checkpoint and writes success telemetry only after Pi saves it. An invalid reducer, abort (including after the draft is ready), or changed leaf leaves the file unchanged without a native replay or telemetry write. A replacement draft with identical summary text cannot report success for the original draft. After a late abort, an ordinary custom retry commits and reports its own success without reusing the discarded recovery marker. Omitting the draft clear leaves the retry's checkpoint intact but suppresses its post-commit telemetry. Neither fixture calls a live provider, and this coverage does not enable production recovery.
- `test/agent-session-boundary.test.ts` — isolated Pi **0.87.1** / **1.0.1** plus locked **1.9.0**. Drives real `AgentSession`, agent and extension-runner dispatch with scripted offline transport. Verifies finalized tool output, authoritative projected system content/sections, native checkpoint commit before Compact+ confirmation, and the next model request without system replay. CI requires both historical runtime roots through `PI_COMPACT_PLUS_TEST_REQUIRE_RUNTIMES=1`; configured incomplete or mismatched trees fail. `test/turn-boundary-compaction.test.ts` separately covers extension policy, retained IDs and commit-only telemetry.
- `test/sdk-session-reload.test.ts` — Pi **1.9.0**, resolved from the lockfile, no `vi.mock`. Creates a real on-disk JSONL session via `SessionManager.create`, persists a tool-prune summary custom entry, reopens with `SessionManager.open`, and verifies metadata-only reconstruction (`fallbackSnippets` null; the original output is absent from the durable pruning metadata entry while remaining in Pi's JSONL tool-result message), recovery-query content bounds, and A→B→A branch reconciliation with short-ref continuity.
- `test/provider-boundary-087.test.ts` — isolated Pi **0.87.1** / **1.0.1** plus locked **1.9.0**. Old runtimes use `PI_COMPACT_PLUS_TEST_PI_087_ROOT` / `PI_COMPACT_PLUS_TEST_PI_101_ROOT` (CI requires both; optional locally). Its `vi.mock` only forwards to each real helper; the session manager and model registry are also real. Real requests pin the legacy reserve fractions and current model-default allowance, including SDK-specific prefix guidance. Configured incomplete or mismatched runtimes fail rather than skip. Uses a registry-backed local stream; never a remote provider.

- `test/pruning-flush-runtime.test.ts` — locked Pi **1.9.0** and an isolated **1.5.2** compatibility fixture (`PI_COMPACT_PLUS_TEST_PI_152_ROOT`; required in CI, optional locally). Real offline tool turns prove delayed/failed final-message pruning finishes before settlement and still allows normal compaction. Overlapping manual flushes drop the old candidate, including when a second manual request is a no-op or a new run resets flags. Earlier/later settled input and a blocked input hook must not compact the old candidate while input is hidden; a newer run settling after pruning completes remains eligible. Checks one tool-result entry, expected persisted compaction counts, and zero network calls without loading user telemetry. `test/events-pruning-flush.test.ts` covers duplicate settlement, lifecycle transitions, equivalent model refresh, no retained readiness waiter, and eligibility of a genuinely newer final turn. Pre-parking prototype snapshots remain local under `agent/state/pl-0a8e/rejected-retry/`; these are historical failing evidence, not active recovery behavior or evidence of an SDK-owned recovery handoff.

The README's **"Runtime regression matrix (F1–F11)"** section is the canonical map from each regression class (F1 unsafe compaction, F2 summary provenance, … F11 ancestor-symlink telemetry) to the test files covering it.

### Test fixtures

| File | Purpose |
|---|---|
| `test/fixtures/extension.ts` | `createMockCtx` and `createMockPi` helpers |
| `test/fixtures/focus-echo-goldens.ts` | Golden input/expected output pairs for focus-echo |
| `test/fixtures/tool-output-pruning.ts` | Mock tool results and branch entries for pruning tests |

### Test conventions

- `index.test.ts` uses `beforeEach(() => __test__.resetState())` to reset the singleton `CompactionState` between tests.
- Settings path is overridden to `/tmp/compact-plus-test-missing-settings.json` in `index.test.ts` to avoid reading real user settings.
- The `__test__` export in `src/index.ts` provides getters for internal state inspection.

## Build

```bash
npm run build          # tsc -p tsconfig.build.json → dist/
npm run typecheck      # tsc --noEmit (no output)
```

**TypeScript config:**
- `tsconfig.json`: target ES2022, module NodeNext, strict mode, includes `src/` and `test/`.
- `tsconfig.build.json`: builds to `dist/`, excludes tests.

**Biome:** `npm run lint` runs `biome check src test scripts openwiki/.last-update.json` using `biome.json`. The OpenWiki update sidecar is included so regenerated metadata must retain Biome formatting. Formatting and lint checks are required in CI; run them before opening a PR.

## CI workflow (`.github/workflows/pr-checks-node.yml`)

**Trigger:** Pull requests and manual dispatch.

**Steps:**
1. Checkout (Node 22, npm cache).
2. Detect repository capabilities (package.json, lockfile, scripts).
3. Install: `npm ci --no-audit` — installs exactly the committed `package-lock.json`; `npm ci` fails closed on manifest/lockfile drift.
4. Lockfile consistency check: `npm ci --dry-run --package-lock-only` — fails if lockfile is out of sync.
5. Lint: `npm run lint` — required because this repository defines the lint script and Biome configuration.
6. Typecheck: `npm run typecheck` (if `typecheck` script or `tsconfig.json` exists).
7. Test: `npm test` (if `test` script or Vitest config exists).
8. Pi host compatibility (if tests exist): installs isolated Pi **0.87.1** and **1.0.1** runtimes plus **1.5.2** into `$RUNNER_TEMP/pi-087`, `$RUNNER_TEMP/pi-101` and `$RUNNER_TEMP/pi-152` (`npm install --prefix`, `--ignore-scripts`, no audit/fund). Runs `npx --no-install vitest run test/provider-boundary-087.test.ts test/agent-session-boundary.test.ts test/pruning-flush-runtime.test.ts test/model-refresh-runtime.test.ts` with all three runtime-root variables and `PI_COMPACT_PLUS_TEST_REQUIRE_RUNTIMES=1`. Missing, incomplete or mismatched configured runtimes fail; locally the old-runtime cases skip when their root variables are unset. The 1.5.2 fixture uses `PI_COMPACT_PLUS_TEST_PI_152_ROOT` and validates the coding-agent, AI and agent-core package versions and entry points before running; a configured incomplete or mismatched fixture fails instead of skipping.
9. Build: `npm run build` (if `build` script exists).
10. Audit: `node scripts/check-dependency-audit.mjs` (if lockfile exists; failures block CI). It runs `npm audit --json --audit-level=high --package-lock-only` including production, development, optional and peer dependencies. The expired Picomatch exception has been removed: every high/critical finding, malformed report and audit execution error blocks CI. A clean report is independent of the calendar. The locked development tree uses Cross-spawn 7.1.2, Minimatch 11.0.10 and qs 6.17.1 overrides to replace exact upstream pins, plus ws 8.23.1; Pi is pinned to 1.9.0. Overrides in this checkout do not upgrade a user's separate Pi host installation. Moderate findings remain visible in the audit output.
11. Secret scan: `gitleaks/gitleaks-action@v2` (`continue-on-error`).

**Required status check name:** `Typecheck and test` (or `CI / Typecheck and test`).

**Concurrency:** Cancels in-progress runs for the same PR/branch.

## Verification (`scripts/verify.sh`)

Full local verification before opening a PR:

```bash
npm run lint && npm run verify && node scripts/check-dependency-audit.mjs
```

`verify` runs the following checks; lint and dependency audit are separate commands above:
1. `npm run typecheck`
2. `npm test`
3. `npm run build`
4. `node scripts/live-custom-path-check.mjs`
5. `node scripts/check-package-contents.js`

## Package content check (`scripts/check-package-contents.js`)

Fast sanity check that `npm pack` would include the right files (only `src/`, `README.md`, `LICENSE`, `package.json` per `package.json:files`).

## Release flow

### Pre-release checks (`scripts/release-check.sh`)

```bash
npm run release:check                        # Strict: requires clean working tree
npm run release:check -- --allow-dirty       # Allow tracked uncommitted changes
npm run release:check -- --dry-run           # Don't make changes, just validate
```

Checks:
1. Git branch is determined.
2. Working tree is clean (or `--allow-dirty` for tracked changes).
3. **Untracked files always fail** — they can be accidentally packed by npm.
4. Runs `scripts/verify.sh`.
5. `npm whoami` — must be logged in.
6. `npm pack --dry-run` — shows what would be published.

### Release (`scripts/release.sh`)

```bash
npm run release:patch       # 0.2.0 → 0.2.1
npm run release:minor       # 0.2.0 → 0.3.0
npm run release:major       # 0.2.0 → 1.0.0
npm run release:publish-current  # Publish current version without bump
```

The script:
1. Runs `release-check.sh`.
2. Bumps version in `package.json` and `package-lock.json`.
3. Commits version bump.
4. Tags release.
5. Publishes to npm.

`--allow-dirty` stages tracked changes with `git add -u`; untracked files must be cleaned or ignored first.

### Post-install verification

After installing from a local checkout or package update, run `/compact-plus-status` to confirm:
- Package name and version
- Loaded source path
- Package root
- Current compaction state
- Tool-output pruning one-line status

## Common failure modes

| Failure | Cause | Fix |
|---|---|---|
| Lockfile out of sync | `package.json` changed without `npm install` | Run `npm install` and commit updated `package-lock.json` |
| Commands appear twice | Old local extension + new package both loaded | Remove old local auto-discovered extension; check `/compact-plus-status` for loaded path |
| `streamSimple` unavailable | Peer dep `@earendil-works/pi-ai` missing or wrong version | Install correct peer dep version |
| Release fails on untracked files | Working tree has untracked files | Clean or `.gitignore` untracked files |
| Test flakiness in `release.test.ts` | Temp git repo operations under parallelism | Re-run; this is known intermittent, not an assertion failure |
| Biome check fails | Formatting/linting issues | Run `npx biome check --write src test scripts` |
| Custom summary fails, native fallback | Runtime missing streamFn and streamSimple | Check `compatibilityReason` in telemetry; ensure Pi runtime supports stream-aware compaction |

## Dev/release playbook (from README)

1. Keep local validation green: `npm run lint && npm run verify && node scripts/check-dependency-audit.mjs`.
2. Run `/compact-plus-status` after installing from a local checkout or package update.
3. To pick up a newer published package commit: `pi update --extensions` or reinstall, then `/reload`. `/reload` alone does not fetch package updates.
4. Before release: `npm run package:check` then `npm run release:check`.
5. Use `scripts/release.sh <patch|minor|major>` only for an intentional release.

## Safe-edit guidance

- **Always run the full test suite** before opening a PR: `npm test`.
- **Run typecheck** even if tests pass: `npm run typecheck`.
- **Check lockfile sync** if you changed `package.json`: `npm install` and commit the lockfile.
- **Run lint** before opening a PR: `npm run lint` is already a required CI step.
- **Test fixtures are load-bearing.** Focus-echo goldens and characterization tests lock in pre-refactor behavior. Changing source that affects their output requires updating fixtures with documented rationale.

## Offline efficiency evaluation

After `npm run build`, run `node scripts/evaluate-compaction.mjs` (optional stdout
redirection to a chosen report file). No provider credentials or user telemetry are
read. The script installs a rejecting fetch guard and supplies an in-process stream.
Eight varied synthetic cases exercise current SDK request construction, soft targets,
normalization, repeated memory and recovery. It fails on missing prioritized facts,
invalid canonical summaries, lost input evidence or unexpected network attempts.
Recorded timings vary locally; scripted output is not a semantic-model benchmark.
`test/compaction-evaluation.test.ts` pins soft policy/schema and oversized normalization
retention independently of built dist. Existing transport-cap, recovery and historical
SDK suites remain required; the evaluation does not replace those gates.
