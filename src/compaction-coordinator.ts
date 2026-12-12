import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	BoundaryResult,
	CompactionResult,
	ExtensionAPI,
	ExtensionCommandContext,
	SessionBeforeCompactEvent,
	SessionCompactEvent,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { estimateTokens } from "@earendil-works/pi-coding-agent";

import { prepareBoundaryCompaction } from "./boundary-preparation.js";
import { runCustomCompaction } from "./compact.js";
import {
	captureModelSnapshot,
	type FreshnessFailure,
	modelMatchesSnapshot,
} from "./compaction-freshness.js";
import { extractTriggerFocus } from "./compaction-intent.js";
import {
	CompactionTimingRecorder,
	nativeCompactionTiming,
} from "./compaction-timing.js";
import {
	type CompactionVerdict,
	type CompactionVerdictEvidence,
	type CompactionVerdictKind,
	compactionVerdict,
	compactionVerdictKindForReason,
	snapshotCompactionVerdict,
} from "./compaction-verdict.js";
import {
	type CompactionExecutionPath,
	resolveCompactionRuntimeCompatibility,
} from "./compatibility.js";
import { buildPersistedFocusEcho } from "./focus-echo/index.js";
import { type ExtensionEventContext, executeCompaction } from "./lifecycle.js";
import { getModeFromEffectiveUsage, modelKey } from "./policy.js";
import { currentProjectedMessages } from "./session-projection.js";
import type { CompactPlusThresholdSettings } from "./settings.js";
import type { CompactionState } from "./state.js";
import {
	NATIVE_FALLBACK_UNMEASURED_REASON,
	SUMMARIZATION_CONTEXT_OVERFLOW_REASON,
	SUMMARIZATION_EVIDENCE_TRIMMED_REASON,
	SUMMARIZATION_INTENT_EVIDENCE_REASON,
	SUMMARIZATION_OUTPUT_CAP_REASON,
	SUMMARIZATION_SUSPECT_ESTIMATE_REASON,
} from "./summarization-overflow.js";
import { measureSummaryRequestTokens } from "./summarization-request-budget.js";
import {
	type CompactionMode,
	type CompactionTelemetry,
	type EffectiveUsage,
	REGROWTH_TOKENS,
	type TriggerSource,
} from "./types.js";

const INTENT_OVERFLOW_WARNING =
	"Compact+ could not capture its additional intent evidence; compaction cancelled rather than sending an unmeasured summary request. Save the current objective before attempting a different compaction path.";

const SUMMARIZATION_OVERFLOW_WARNING =
	"Compact+ cancelled compaction: the summarization request itself cannot fit the model context window. Native Pi compaction was skipped because it would send the same oversized transcript.";

const SUMMARIZATION_OUTPUT_CAP_WARNING =
	"Compact+ cancelled compaction: the summary reached its output token limit before it was complete. Native Pi compaction was skipped to avoid repeating the failed attempt.";

const NATIVE_SUMMARIZATION_OVERFLOW_WARNING =
	"Compact+ cancelled native Pi compaction: the summarization request cannot fit the model context window. Save the current objective, then start a fresh session or reduce the retained context.";

const BOUNDARY_SUMMARY_UNAVAILABLE_WARNING =
	"Compact+ turn-boundary summary unavailable; session unchanged. Native Pi compaction remains available.";
const EVIDENCE_TRIMMED_WARNING =
	"Compact+ trimmed additional intent evidence so the summary request could fit.";

type ManualCompactionMode = Extract<CompactionMode, "standard" | "hard">;
type AutoTriggerSource = Extract<TriggerSource, "turn_end" | "message_end">;
type ModelSelectEventLike = {
	model: { provider: string; id: string } | undefined;
};
type SessionBeforeCompactResultLike = {
	cancel?: boolean;
	compaction?: CompactionResult;
};
/** Verdict for one measured cut. `key` is null when the guard stopped before it needed
 * to build one. `partial` marks an incomplete payload walk or SDK capture: the key can
 * dedupe notices, but the verdict must not be reused. Internal only: never logged or
 * persisted. */
type OverflowVerdict = {
	reason: string | null;
	key: string | null;
	partial: boolean;
	/** Largest captured allowance, or the safe fast-path ceiling; null when unknown. */
	outputAllowance: number | null;
};

/** Cap on container nodes walked per tool-call payload, so a pathological tool call
 * bounds value reads; object key enumeration still scales with key count. String lengths are O(1), so sibling payload is
 * always counted until this node cap is reached. Reaching the cap is reported: a partial
 * walk is not a complete key and must not be cached as one. */
const STRUCTURAL_NODE_BUDGET = 10_000;
/** Cap on nesting depth per tool-call payload. Deep nesting is bounded by the stack
 * before it is bounded by the node budget, so depth is capped separately and reported
 * the same way: deeper than this the payload is unmeasurable, not measured as smaller.
 * @internal Exported so regression fixtures pin the actual traversal cutoff. */
export const STRUCTURAL_DEPTH_BUDGET = 512;
/**
 * How far under the model window provider-reported usage must sit before an
 * over-window estimate stops being sufficient authority to decline compaction. Named
 * and bounded so the rule is auditable rather than an ad-hoc percentage.
 */
const SUSPECT_ESTIMATE_HEADROOM_TOKENS = 16_384;
/**
 * Session entry types another Pi extension may append after a compaction draft was
 * captured without contradicting that draft.
 *
 * A `custom` entry never reaches model context. A `custom_message`, `label`,
 * `session_info`, `usage`, model or thinking-level entry is appended at the leaf, so it
 * falls inside the range the resulting compaction keeps: it survives the compaction and
 * the summary simply does not mention it. Background extensions append exactly these
 * while a summary request is in flight — post-turn lint results, PR review status,
 * mulch primes, extension state — so an exact leaf comparison discarded a finished,
 * already-paid-for summary on almost every automatic trigger.
 *
 * A new conversation message, a second compaction, a branch summary or a context edit
 * still moves the ground the summary was written against, and any entry type this build
 * does not know fails closed.
 */
const NON_INVALIDATING_APPEND_TYPES: ReadonlySet<string> = new Set([
	"custom",
	"custom_message",
	"label",
	"session_info",
	"usage",
	"model_change",
	"thinking_level_change",
]);
const DIGEST_WINDOW = 256;
const DIGEST_MULTIPLIER = 31;

type StructuralWalk = { left: number; exhausted: boolean };

/** Length proxy for a non-text payload. Only node traversal is bounded, so growing an
 * object with more keys or an array with more items always changes the key while the
 * budget lasts. */
function structuralChars(
	value: unknown,
	walk: StructuralWalk,
	depth = 0,
): number {
	if (walk.exhausted) return 0;
	if (depth >= STRUCTURAL_DEPTH_BUDGET) {
		// Recursing to the JS stack limit would throw out of an event handler instead
		// of reporting an unmeasurable payload, so depth stops first and the caller
		// must not reuse the partial total.
		walk.exhausted = true;
		return 0;
	}
	if (walk.left <= 0) {
		// Growth past this point is invisible to the key, so the caller must not treat
		// the partial total as a verdict it may reuse.
		walk.exhausted = true;
		return 0;
	}
	walk.left -= 1;
	if (typeof value === "string") return value.length;
	if (typeof value === "number" || typeof value === "boolean") return 8;
	if (Array.isArray(value)) {
		let total = 2;
		for (let index = 0; index < value.length; index++) {
			if (walk.exhausted || walk.left <= 0) {
				walk.exhausted = true;
				break;
			}
			total += structuralChars(value[index], walk, depth + 1);
		}
		return total;
	}
	if (value && typeof value === "object") {
		let total = 2;
		for (const key of Object.keys(value)) {
			if (walk.exhausted || walk.left <= 0) {
				walk.exhausted = true;
				break;
			}
			total +=
				key.length +
				structuralChars(
					(value as Record<string, unknown>)[key],
					walk,
					depth + 1,
				);
		}
		return total;
	}
	return 1;
}

/**
 * Content discriminator for guidance text. Fully covered up to three windows of
 * DIGEST_WINDOW characters (~768 in total: head, centred middle, tail). Beyond that it
 * is a discriminator, not a guarantee: a difference outside all three windows can still
 * share a key.
 *
 * @internal Exported for tests only; production callers reach it through
 * {@link CompactionCoordinator.summarizationCutKey}.
 */
export function guidanceDigest(text: string): number {
	const middle = Math.max(0, Math.floor(text.length / 2) - DIGEST_WINDOW / 2);
	const tail = Math.max(0, text.length - DIGEST_WINDOW);
	let digest = 0;
	for (const start of [0, middle, tail]) {
		const end = Math.min(text.length, start + DIGEST_WINDOW);
		for (let index = start; index < end; index++) {
			digest = (digest * DIGEST_MULTIPLIER + text.charCodeAt(index)) | 0;
		}
	}
	return digest;
}

export interface CompactionCoordinatorOptions {
	state: CompactionState;
	pi: ExtensionAPI;
	thresholdSettings: CompactPlusThresholdSettings;
	getEffectiveUsage: (ctx: ExtensionEventContext) => EffectiveUsage | null;
	persistTelemetrySnapshot: () => void | Promise<void>;
	/** Kill switch: skip all auto-compaction (manual /compact-plus still works). */
	disableAutoCompaction?: boolean;
	/** Allow bounded recovery on the SDK compaction hook, not the turn boundary. */
	enableCompactionRecovery?: boolean;
	monotonicNow?: () => number;
}

export class CompactionCoordinator {
	private readonly state: CompactionState;
	private readonly pi: ExtensionAPI;
	private readonly thresholdSettings: CompactPlusThresholdSettings;
	private readonly getEffectiveUsage: (
		ctx: ExtensionEventContext,
	) => EffectiveUsage | null;
	private readonly persistTelemetrySnapshot: () => void | Promise<void>;
	private readonly disableAutoCompaction: boolean;
	private readonly enableCompactionRecovery: boolean;
	/** Measured verdict for the last cut. Written only by the measurement. */
	private overflowVerdict: OverflowVerdict | null = null;
	/** Cut already warned about, so an oversized session is warned once. */
	private overflowNoticeKey: string | null = null;
	/** True only for the attempt a manual command started, which explains itself. */
	private manualAttemptInFlight = false;
	/** Epoch that bypass belongs to, so it cannot outlive a session transition. */
	private manualAttemptEpoch = -1;
	private timingAttempt = 0;
	private readonly monotonicNow: () => number;

	constructor({
		state,
		pi,
		thresholdSettings,
		getEffectiveUsage,
		persistTelemetrySnapshot,
		disableAutoCompaction = false,
		enableCompactionRecovery = false,
		monotonicNow = () => performance.now(),
	}: CompactionCoordinatorOptions) {
		this.state = state;
		this.pi = pi;
		this.thresholdSettings = thresholdSettings;
		this.getEffectiveUsage = getEffectiveUsage;
		this.persistTelemetrySnapshot = persistTelemetrySnapshot;
		this.disableAutoCompaction = disableAutoCompaction;
		this.enableCompactionRecovery = enableCompactionRecovery;
		this.monotonicNow = monotonicNow;
	}

	/** Guard state is session-scoped, so it resets with the session. */
	resetOverflowState(): void {
		this.overflowVerdict = null;
		this.overflowNoticeKey = null;
		this.manualAttemptInFlight = false;
		this.manualAttemptEpoch = -1;
		this.timingAttempt++;
	}

	/**
	 * Rebuild the session verdict from a reason restored from telemetry at `session_start`.
	 * The persisted reason is the only decision Compact+ keeps across a restart, so the
	 * restored verdict is classified from it and `getLastVerdict()` cannot disagree with the
	 * reason the status output shows. No reason means no recorded decision: the verdict stays
	 * null rather than claiming one.
	 *
	 * The kind is the mapper's, not the live decision's. Two reasons reach Compact+ on more than
	 * one path: the context-overflow reason (guard decline, cancelled attempt, or a deferral that
	 * still reports the overflow) and the output-cap reason (cancelled attempt, or a deferral after
	 * the provider confirmed the failure). For those, this restore reports the mapper's kind, which
	 * is one of the live kinds but not necessarily the one that decision had, because the path is
	 * not persisted. Persisting the kind would need a telemetry schema change, which this slice
	 * deliberately does not make. The mapper docstring in src/compaction-verdict.ts names the same
	 * set.
	 *
	 * A restore also cannot see what happened after the persisted decision. When Compact+ defers
	 * and Pi then settles a compaction, the live session's newest verdict is `accepted` while the
	 * persisted prose restores as `deferred`. That is a limit of what telemetry keeps, not a
	 * mapping gap.
	 *
	 * The caller owns the persistence boundary: it maps the persisted prose to a verdict and
	 * guards it before handing it here, so this method records a decision rather than parsing
	 * untrusted input.
	 */
	restoreVerdict(verdict: Readonly<CompactionVerdict> | null): void {
		if (!verdict) return;
		this.recordVerdict(verdict.kind, verdict.reason, {
			evidenceTrimmedTurns: verdict.evidenceTrimmedTurns,
			usageTokens: verdict.usageTokens,
		});
	}

	/**
	 * The single writer of the session verdict. It is the only place a compaction decision is
	 * recorded, and no production reader consumes prose any more: the persisted telemetry prose
	 * and the status fallback line are both derived from the recorded verdict.
	 */
	private recordVerdict(
		kind: CompactionVerdictKind,
		reason: string | null,
		evidence?: CompactionVerdictEvidence,
	): CompactionVerdict {
		const verdict = compactionVerdict(kind, reason, evidence);
		this.state.lastVerdict = verdict;
		return verdict;
	}

	/** Record a decision whose kind follows from the reason Compact+ wrote. */
	private recordVerdictFromReason(
		reason: string | null,
		evidence?: CompactionVerdictEvidence,
	): CompactionVerdict {
		return this.recordVerdict(
			compactionVerdictKindForReason(reason),
			reason,
			evidence,
		);
	}

	/**
	 * True while the branch is still the one a draft was captured against. The captured leaf
	 * must still sit on the path from the root to the current leaf, and every entry appended
	 * after it must be a type that cannot contradict the draft. An entry the build does not
	 * know, a branch switch that drops the captured leaf, a second compaction, a branch
	 * summary or a context edit all still mean the draft is stale.
	 */
	private branchStillExtends(
		ctx: ExtensionEventContext,
		capturedLeaf: string | null,
	): boolean {
		if (ctx.sessionManager.getLeafId() === capturedLeaf) return true;
		if (capturedLeaf === null) return false;
		const branch = ctx.sessionManager.getBranch();
		const capturedIndex = branch.findIndex(
			(entry) => entry.id === capturedLeaf,
		);
		if (capturedIndex === -1) return false;
		return branch
			.slice(capturedIndex + 1)
			.every((entry) => NON_INVALIDATING_APPEND_TYPES.has(entry.type));
	}

	/** An aborted attempt carries usage only when the caller had a measurement in scope. */
	private cancelAbortedCompaction(usageTokens?: number): { cancel: true } {
		this.state.selectedMode = null;
		this.state.isCompacting = false;
		this.state.lastTriggerAuto = false;
		this.state.clearPendingCompaction();
		this.recordVerdict("cancelled", "compaction aborted", { usageTokens });
		return { cancel: true };
	}

	/** Caller guidance Pi will really append, normalized once for the fast path, the
	 * measurement, the verdict key, and the custom-path ownership strip. Non-string and empty
	 * guidance normalize to "", which callers treat as no guidance at all. */
	private callerGuidance(event: SessionBeforeCompactEvent): string {
		return typeof event.customInstructions === "string"
			? event.customInstructions
			: "";
	}

	/**
	 * Measure each request Pi would send and return the stable overflow reason plus the
	 * key it was measured under, or null values when the guard stopped before measuring.
	 * Pure: no state or UI effects, so each call site owns its consequences. The verdict
	 * is cached per unchanged cut so a permanently oversized session is not re-serialized
	 * every attempt.
	 */
	private async detectSummarizationRequestOverflow(
		event: SessionBeforeCompactEvent,
		ctx: ExtensionEventContext,
		strict?: { isCurrent: () => boolean },
	): Promise<OverflowVerdict> {
		const model = ctx.model;
		const preparation = event.preparation;
		const reserve = preparation?.settings?.reserveTokens;
		if (
			!model ||
			(!strict && this.thresholdSettings.guardNativeCompaction === false) ||
			!Number.isSafeInteger(reserve) ||
			(reserve as number) <= 0
		) {
			return {
				reason: strict ? NATIVE_FALLBACK_UNMEASURED_REASON : null,
				key: null,
				partial: Boolean(strict),
				outputAllowance: null,
			};
		}
		// Before capture, only a positive model ceiling bounds the SDK's output.
		// Keep the existing reserve as padding for rendering, in addition to that
		// ceiling. Unknown ceilings and additive caller guidance require measurement.
		const guidance = this.callerGuidance(event);
		const usage = this.getEffectiveUsage(ctx);
		if (
			!strict &&
			guidance.length === 0 &&
			Number.isSafeInteger(model.contextWindow) &&
			model.contextWindow > 0 &&
			Number.isSafeInteger(model.maxTokens) &&
			model.maxTokens > 0 &&
			Number.isSafeInteger(usage?.tokens) &&
			(usage?.tokens ?? 0) > 0 &&
			(usage?.tokens ?? 0) + (reserve as number) + model.maxTokens <=
				model.contextWindow
		) {
			return {
				reason: null,
				key: null,
				partial: false,
				outputAllowance: model.maxTokens,
			};
		}
		const cut = strict ? undefined : this.summarizationCutKey(event, ctx);
		// No key means the payload could not be traversed at all. The cut is still measured,
		// but it is treated as partial: never cached, never reused, and the traversal failure
		// itself never escapes the event handler.
		const key = cut?.key ?? null;
		let partial = strict ? false : (cut?.partial ?? true);
		// Neither an incomplete payload walk nor an incomplete SDK capture below
		// can carry a reusable verdict. Keep the structural key stable for notice dedupe.
		if (
			!strict &&
			!partial &&
			!this.overflowVerdict?.partial &&
			this.overflowVerdict?.key === key
		) {
			return { ...this.overflowVerdict, key, partial: false };
		}
		// Capture each actual SDK builder, including its version-specific guidance
		// and output allowance. Never substitute a history template for a prefix.
		const requests: {
			messages: AgentMessage[];
			wrapper: boolean;
		}[] = [];
		const history = preparation.messagesToSummarize ?? [];
		const prefix = preparation.turnPrefixMessages ?? [];
		const hasSplitPrefix = preparation.isSplitTurn && prefix.length > 0;
		if (history.length > 0 || (strict && !hasSplitPrefix)) {
			requests.push({ messages: history, wrapper: true });
		}
		if (hasSplitPrefix) {
			requests.push({
				messages: prefix,
				wrapper: false,
			});
		}
		const customInstructions = guidance || undefined;
		const signal = event.signal ?? ctx.signal;
		let reason: string | null = null;
		let outputAllowance: number | null = requests.length > 0 ? 0 : null;
		for (const request of requests) {
			const measurement = await measureSummaryRequestTokens({
				messages: request.messages,
				model,
				reserveTokens: reserve,
				turnPrefix: !request.wrapper,
				customInstructions,
				previousSummary: request.wrapper
					? preparation.previousSummary
					: undefined,
				signal,
			});
			// Stop before measuring a second split request if this attempt expired.
			if (strict && !strict.isCurrent()) {
				return {
					key,
					reason: NATIVE_FALLBACK_UNMEASURED_REASON,
					partial: true,
					outputAllowance: null,
				};
			}
			// Missing evidence cannot authorize post-custom fallback or a headroom override.
			if (!measurement) {
				outputAllowance = null;
				partial = true;
			} else if (outputAllowance !== null) {
				outputAllowance = Math.max(
					outputAllowance,
					measurement.reservedOutputTokens,
				);
			}
			if (measurement && measurement.totalTokens > model.contextWindow) {
				reason = SUMMARIZATION_CONTEXT_OVERFLOW_REASON;
				// Capture the other split request too: a smaller first allowance must
				// never excuse a second request with a larger output commitment.
			}
		}
		if (strict) {
			if (partial) reason ??= NATIVE_FALLBACK_UNMEASURED_REASON;
		} else {
			this.overflowVerdict = { key, reason, partial, outputAllowance };
		}
		return { reason, key, partial, outputAllowance };
	}

	/** Content discriminator: message counts alone let an in-place shrink reuse a
	 * stale verdict. Cheap character totals only; never logged or persisted. */
	private cutContentChars(
		preparation: SessionBeforeCompactEvent["preparation"],
	): { chars: number; exhausted: boolean } {
		let chars = 0;
		let exhausted = false;
		for (const list of [
			preparation?.messagesToSummarize ?? [],
			preparation?.turnPrefixMessages ?? [],
		]) {
			for (const message of list) {
				const content = (message as { content?: unknown }).content;
				if (typeof content === "string") {
					chars += content.length;
					continue;
				}
				if (!Array.isArray(content)) continue;
				for (const part of content) {
					// Tool arguments and image data are payload too: ignoring them let a grown
					// tool call reuse a stale verdict. Only the container walk is bounded.
					const partLike = part as {
						type?: unknown;
						name?: unknown;
						text?: unknown;
						arguments?: unknown;
						data?: unknown;
						mimeType?: unknown;
					};
					chars += 1;
					if (typeof partLike.type === "string") chars += partLike.type.length;
					if (typeof partLike.name === "string") chars += partLike.name.length;
					if (typeof partLike.mimeType === "string") {
						chars += partLike.mimeType.length;
					}
					if (typeof partLike.text === "string") chars += partLike.text.length;
					if (typeof partLike.data === "string") chars += partLike.data.length;
					if (partLike.arguments !== undefined) {
						const walk: StructuralWalk = {
							left: STRUCTURAL_NODE_BUDGET,
							exhausted: false,
						};
						chars += structuralChars(partLike.arguments, walk);
						exhausted ||= walk.exhausted;
					}
				}
			}
		}
		return { chars, exhausted };
	}

	/** Returns null when the cut cannot be keyed at all, so a traversal failure fails
	 * open (measure this cut again) instead of throwing out of an event handler. */
	private summarizationCutKey(
		event: SessionBeforeCompactEvent,
		ctx: ExtensionEventContext,
	): { key: string; partial: boolean } | null {
		try {
			return this.buildSummarizationCutKey(event, ctx);
		} catch {
			// Key building walks caller-shaped payload. A getter that throws, or a
			// prototype that makes Object.keys fail, must not turn a guard pass into
			// an unhandled error in a Pi event handler. Retain only a bounded count,
			// not caller-controlled exception text, and keep measuring without a key.
			this.state.summarizationKeyFailures = Math.min(
				Number.MAX_SAFE_INTEGER,
				this.state.summarizationKeyFailures + 1,
			);
			return null;
		}
	}

	private buildSummarizationCutKey(
		event: SessionBeforeCompactEvent,
		ctx: ExtensionEventContext,
	): { key: string; partial: boolean } {
		const preparation = event.preparation;
		const instructions = this.callerGuidance(event);
		const content = this.cutContentChars(preparation);
		// A walk that ran out of budget (or depth) saw only part of the payload. The key
		// stays stable so the notice dedupe still recognizes the cut, and `partial` is what
		// stops a partial total from ever carrying or matching a verdict.
		const contentKey = content.exhausted ? "partial" : content.chars;
		// Length alone would treat two guidance strings of the same size as the same
		// cut. Internal key: never logged or persisted.
		const key = [
			ctx.sessionManager.getSessionId(),
			ctx.sessionManager.getLeafId(),
			modelKey(ctx.model),
			Number.isSafeInteger(ctx.model?.contextWindow)
				? ctx.model?.contextWindow
				: "unknown",
			Number.isSafeInteger(ctx.model?.maxTokens)
				? ctx.model?.maxTokens
				: "unknown",
			preparation?.settings?.reserveTokens ?? 0,
			preparation?.messagesToSummarize?.length ?? 0,
			preparation?.turnPrefixMessages?.length ?? 0,
			contentKey,
			preparation?.isSplitTurn ? "split" : "single",
			instructions.length,
			instructions.slice(0, 32),
			instructions.slice(-32),
			guidanceDigest(instructions),
		].join(":");
		return { key, partial: content.exhausted };
	}

	/**
	 * Provider-anchored usage (exact for the last reported request, chars/4-estimated for
	 * anything newer) is the best available reading of the live session, and an ungated cut
	 * is a subset of it. The guard's payload estimate and the trailing part of that reading
	 * run the same chars/4 estimator over the same messages, while the anchored part of the
	 * reading is provider-exact, so a usage figure that still sits comfortably under the
	 * window means the payload estimate is the inflated side: an estimate above the window is
	 * not sufficient authority to decline compaction. Compact+'s own issued prompt is the
	 * payload under examination, so it is not guidance here; only a prompt someone else
	 * supplied makes the comparison incomparable, because those tokens are additive to
	 * reported usage. Fails closed when usage is unknown, non-native, non-positive, or near
	 * the window.
	 */
	private estimateDiscrepancy(
		event: SessionBeforeCompactEvent,
		ctx: ExtensionEventContext,
		reserve: number,
		issuedInstructions: string | null,
		outputAllowance: number | null,
	): boolean {
		// Compact+'s own issued prompt is the payload under examination, so it is not
		// guidance Pi will additionally send. Any other prompt is additive to reported
		// usage and makes the comparison meaningless.
		if (
			event.customInstructions !== issuedInstructions &&
			this.callerGuidance(event).length > 0
		)
			return false;
		const model = ctx.model;
		if (!model || !Number.isSafeInteger(model.contextWindow)) return false;
		if (!Number.isSafeInteger(reserve) || reserve <= 0) return false;
		if (
			outputAllowance === null ||
			!Number.isSafeInteger(outputAllowance) ||
			outputAllowance < 0
		)
			return false;
		const usage = this.getEffectiveUsage(ctx);
		if (usage?.source !== "native") return false;
		const tokens = usage.tokens;
		if (typeof tokens !== "number" || !Number.isSafeInteger(tokens))
			return false;
		if (tokens <= 0) return false;
		// On the deferral path Pi appends Compact+'s own prompt verbatim, so the prompt is
		// part of what must fit. Omitting it would let a large prompt defer a genuinely
		// oversized request.
		const promptTokens = issuedInstructions
			? estimateTokens({
					role: "user",
					content: issuedInstructions,
					timestamp: 0,
				})
			: 0;
		// Provider usage can contradict the transcript estimate, not the SDK's
		// output commitment. Retain the old reserve floor for legacy capped SDKs.
		return (
			tokens +
				Math.max(reserve, outputAllowance) +
				promptTokens +
				SUSPECT_ESTIMATE_HEADROOM_TOKENS <
			model.contextWindow
		);
	}

	/**
	 * Warn at most once for an unchanged cut, and record the decision the report belongs to.
	 * `kind` is the caller's own decision: `null` means the caller writes the verdict itself (the
	 * cancel paths call `cancelCustom` right after), so exactly one verdict is written per
	 * decision instead of a transient kind that the decision never had.
	 */
	private reportSummarizationOverflow(options: {
		event: SessionBeforeCompactEvent;
		ctx: ExtensionEventContext;
		reason: string;
		warning: string;
		manualAttempt: boolean;
		measuredKey: string | null;
		kind: CompactionVerdictKind | null;
	}): void {
		const { event, ctx, reason, warning, manualAttempt, measuredKey, kind } =
			options;
		if (kind !== null) {
			this.recordVerdict(kind, reason, {
				usageTokens: this.getEffectiveUsage(ctx)?.tokens ?? undefined,
			});
		}
		this.state.lastOverflowReportedEpoch = this.state.currentCompactionEpoch;
		if (!ctx.hasUI) return;
		const key =
			measuredKey ?? this.summarizationCutKey(event, ctx)?.key ?? null;
		// A manual command always explains itself. Only automatic repeats of an unchanged
		// cut are deduped. A cut with no key has nothing to compare against, so it must not
		// match the "no notice recorded yet" state and lose its first warning.
		if (!manualAttempt && key !== null && this.overflowNoticeKey === key)
			return;
		// Only a keyed cut may take over the notice slot: an unkeyed cut already bypasses the
		// dedupe, and overwriting the slot with "no key" would let a later keyed cut warn a
		// second time for something already explained.
		if (key !== null) this.overflowNoticeKey = key;
		ctx.ui.notify(warning, "warning");
	}

	private async guardNativeSummarizationRequest(
		event: SessionBeforeCompactEvent,
		ctx: ExtensionEventContext,
		manualAttempt: boolean,
	): Promise<SessionBeforeCompactResultLike | undefined> {
		const { reason, key, outputAllowance } =
			await this.detectSummarizationRequestOverflow(event, ctx);
		if (!reason) return undefined;
		// The measured reason is always a request estimate here: an exhausted output budget
		// is a provider response failure and never reaches this guard. Comfortable provider
		// usage on a cut Pi sends without foreign guidance outranks the estimate, so Pi
		// compacts and the discrepancy is recorded instead of a decline.
		if (
			this.estimateDiscrepancy(
				event,
				ctx,
				event.preparation?.settings?.reserveTokens ?? 0,
				this.state.lastIssuedCompactionInstructions,
				outputAllowance,
			)
		) {
			this.recordVerdictFromReason(SUMMARIZATION_SUSPECT_ESTIMATE_REASON, {
				usageTokens: this.getEffectiveUsage(ctx)?.tokens ?? undefined,
			});
			return undefined;
		}
		this.reportSummarizationOverflow({
			event,
			ctx,
			reason,
			warning: NATIVE_SUMMARIZATION_OVERFLOW_WARNING,
			manualAttempt,
			measuredKey: key,
			kind: "declined",
		});
		return { cancel: true };
	}

	/**
	 * The typed outcome of the most recent compaction decision made in this session, on any
	 * path: Compact+'s own guard, a boundary attempt, or Pi's compaction that Compact+ settled.
	 * Null until this session records one. A session restored from telemetry restores a
	 * persisted reason as a verdict; a persisted session that recorded no reason starts with no
	 * verdict, because inventing `accepted` would claim a decision the telemetry never made.
	 *
	 * It can also be older than the newest compaction: a Pi-native compaction Compact+ did not
	 * settle records nothing, so the previous verdict stays in place. A consumer that needs the
	 * outcome of a specific compaction reads it after that compaction settles, not simply after
	 * an entry point returns.
	 *
	 * Returned as a frozen copy: the accessor is a snapshot, and a consumer cannot write through
	 * it into session state.
	 */
	getLastVerdict(): Readonly<CompactionVerdict> | null {
		const verdict = this.state.lastVerdict;
		return verdict ? snapshotCompactionVerdict(verdict) : null;
	}

	async handleManualCommand(
		mode: ManualCompactionMode,
		ctx: ExtensionEventContext,
	): Promise<void> {
		if (this.state.isCompacting) {
			ctx.ui.notify("📦 A compaction is already in progress.", "warning");
			return;
		}

		const epoch = this.state.currentCompactionEpoch;
		const commandContext = ctx as ExtensionEventContext &
			Partial<Pick<ExtensionCommandContext, "waitForIdle">>;
		await commandContext.waitForIdle?.();
		if (this.state.currentCompactionEpoch !== epoch) return;
		if (this.state.isCompacting) return;
		if (typeof ctx.isIdle !== "function" || !ctx.isIdle()) {
			if (ctx.hasUI) {
				ctx.ui.notify(
					"Compact+ is waiting for an idle session; retry after the current run.",
					"warning",
				);
			}
			return;
		}
		this.state.lastTriggerAuto = false;

		const cmdFocus = extractTriggerFocus(currentProjectedMessages(ctx));

		ctx.ui.notify(`📦 Compact+ ${mode} compaction triggered manually.`, "info");

		this.manualAttemptInFlight = true;
		const attemptEpoch = this.state.currentCompactionEpoch;
		this.manualAttemptEpoch = attemptEpoch;
		try {
			executeCompaction(mode, cmdFocus, this.state, ctx, this.pi, {
				persist: this.persistTelemetrySnapshot,
				// The bypass belongs to this attempt only, and only an attempt from this
				// attempt's epoch may clear it: a late settle from an earlier epoch must not
				// suppress a newer attempt's decline warning.
				onSettled: () => {
					if (this.manualAttemptEpoch === attemptEpoch) {
						this.manualAttemptInFlight = false;
					}
				},
			});
		} catch (error) {
			if (this.manualAttemptEpoch === attemptEpoch) {
				this.manualAttemptInFlight = false;
			}
			throw error;
		}
	}

	/**
	 * Ephemeral headless children (e.g. the /pr-review reviewer child runs as
	 * `pi --mode json -p --no-session`, which can report mode "json",
	 * "print", or "rpc") gain nothing from auto-compaction: there is no
	 * long-lived conversation to preserve, and compacting can replace the
	 * session mid-review. Manual commands are still allowed.
	 */
	private isEphemeralHeadlessChild(ctx: ExtensionEventContext): boolean {
		const headless =
			ctx.mode === "json" || ctx.mode === "print" || ctx.mode === "rpc";
		return headless && !ctx.sessionManager.getSessionFile();
	}

	async maybeAutoCompact(
		ctx: ExtensionEventContext,
		triggerSource: AutoTriggerSource,
		turnIndex?: number,
	): Promise<void> {
		if (this.disableAutoCompaction) return;
		if (this.isEphemeralHeadlessChild(ctx)) return;
		this.state.reconcileAdmission(ctx);

		const usage = this.getEffectiveUsage(ctx);
		const model = ctx.model;
		if (!usage || !model) return;

		// Token-aware thresholds mean a single usage metric can be enough: percent
		// mode needs percent, tokens mode needs tokens, and effective_cap can
		// trigger from either band. Only bail when no metric is available at all;
		// the selected-mode check below handles mode/metric mismatches.
		if (usage.percent === null && usage.tokens === null) return;

		const mode = getModeFromEffectiveUsage(usage, this.thresholdSettings);
		if (!mode || mode === "checkpoint") return;

		const now = Date.now();
		if (this.state.isOnCooldown(this.thresholdSettings.cooldownMs)) return;

		// Regrowth can only be measured against a token count; without one, rely
		// on the cooldown guard alone rather than blocking compaction.
		if (
			usage.tokens !== null &&
			this.state.isRegrowthBelowThreshold(usage.tokens, REGROWTH_TOKENS)
		) {
			return;
		}

		if (this.state.isCompacting) return;

		// Prevent competing with an in-flight tool-output pruning flush.
		if (this.state.toolOutputPruning.isFlushing) return;

		// Prevent double-triggering within the same turn.
		if (this.state.isSameTurn(turnIndex)) return;

		const autoFocus = extractTriggerFocus(currentProjectedMessages(ctx));

		this.state.selectedMode = mode;
		this.state.isCompacting = true;
		this.state.lastAttemptTime = now;
		this.state.lastTriggerAuto = true;
		if (turnIndex !== undefined) {
			this.state.lastCompactTurnIndex = turnIndex;
		}

		const percentText =
			usage.percent === null ? "unknown" : `${usage.percent.toFixed(0)}%`;
		const tokensText =
			usage.tokens === null ? "unknown" : usage.tokens.toLocaleString();

		ctx.ui.notify(
			`📦 Compact+ auto-compaction triggered at ${percentText} (${tokensText} / ${model.contextWindow.toLocaleString()} tokens) — mode: ${mode}, thresholdMode: ${this.thresholdSettings.thresholdMode} (${triggerSource})`,
			"info",
		);

		executeCompaction(mode, autoFocus, this.state, ctx, this.pi, {
			sendContinuation: true,
			persist: this.persistTelemetrySnapshot,
		});
	}

	/** Pi 0.87's post-tool transaction; never abort an active run via ctx.compact. */
	async maybeAutoCompactAtBoundary(
		event: TurnEndEvent,
		ctx: ExtensionEventContext,
	): Promise<BoundaryResult | undefined> {
		this.state.reconcileAdmission(ctx);
		if (
			!event.context ||
			event.outcome !== "completed" ||
			event.message.role !== "assistant" ||
			event.message.stopReason !== "toolUse" ||
			this.disableAutoCompaction ||
			this.isEphemeralHeadlessChild(ctx) ||
			this.state.isCompacting ||
			this.state.pendingBoundaryMarker ||
			this.state.toolOutputPruning.isFlushing ||
			this.state.isSameTurn(event.turnIndex) ||
			this.state.isOnCooldown(this.thresholdSettings.cooldownMs)
		) {
			return undefined;
		}
		const usage = this.getEffectiveUsage(ctx);
		if (!usage || !ctx.model) return undefined;
		const mode = getModeFromEffectiveUsage(usage, this.thresholdSettings);
		if (!mode || mode === "checkpoint") return undefined;
		if (
			usage.tokens !== null &&
			this.state.isRegrowthBelowThreshold(usage.tokens, REGROWTH_TOKENS)
		) {
			return undefined;
		}
		const compatibility = resolveCompactionRuntimeCompatibility({
			event,
			modelRegistry: ctx.modelRegistry as { streamSimple?: unknown },
		});
		if (compatibility.executionPath !== "custom") return undefined;
		const epoch = this.state.currentCompactionEpoch;
		const leaf = ctx.sessionManager.getLeafId();
		const sessionId = ctx.sessionManager.getSessionId();
		const selectedModel = modelKey(ctx.model);
		this.state.selectedMode = mode;
		this.state.isCompacting = true;
		this.state.lastTriggerAuto = true;
		try {
			const preparation = prepareBoundaryCompaction(
				event,
				ctx,
				usage.tokens ?? 0,
			);
			if (!preparation) return undefined;
			this.state.lastAttemptTime = Date.now();
			this.state.trackAttempt(ctx);
			const attempt = await this.onSessionBeforeCompact(
				{
					type: "session_before_compact",
					preparation,
					branchEntries: ctx.sessionManager.getBranch(),
					reason: "threshold",
					willRetry: false,
					signal: ctx.signal ?? new AbortController().signal,
				} as SessionBeforeCompactEvent,
				ctx,
				false,
				{
					projected: event.context.contextMessages,
					isCurrent: () => event.context?.pendingMessages.length === 0,
				},
			);
			if (this.state.currentCompactionEpoch !== epoch) return undefined;
			if (
				!attempt?.compaction ||
				ctx.signal?.aborted ||
				ctx.sessionManager.getSessionId() !== sessionId ||
				modelKey(ctx.model) !== selectedModel ||
				!this.branchStillExtends(ctx, leaf)
			) {
				this.state.clearPendingCompaction();
				return undefined;
			}
			const marker = randomUUID();
			this.state.pendingBoundaryMarker = marker;
			this.state.lastCompactTurnIndex = event.turnIndex;
			const result: BoundaryResult = {
				entries: [
					{
						type: "compaction",
						summary: attempt.compaction.summary,
						firstKeptEntryId: attempt.compaction.firstKeptEntryId,
						usage: attempt.compaction.usage,
						details: {
							...(attempt.compaction.details as object),
							compactPlusBoundary: marker,
						},
					},
				],
			};
			const timing = this.state.pendingTiming;
			if (timing && result.entries?.[0]?.type === "compaction") {
				// The native boundary writer owns tokensBefore; it is not a draft field.
				try {
					timing.tokensBefore = null;
					timing.details = structuredClone(result.entries[0].details);
				} catch {
					this.state.rejectPendingTiming();
				}
			}
			return result;
		} catch {
			if (this.state.currentCompactionEpoch === epoch) {
				this.state.clearPendingCompaction();
				this.recordVerdictFromReason(
					"safe turn-boundary compaction unavailable",
					{ usageTokens: usage.tokens ?? undefined },
				);
			}
			return undefined;
		} finally {
			if (this.state.currentCompactionEpoch === epoch) {
				this.state.selectedMode = null;
				this.state.isCompacting = false;
				this.state.lastTriggerAuto = false;
			}
		}
	}

	private notifyEvidenceTrimmed(
		ctx: ExtensionEventContext,
		turns: number | undefined,
	): void {
		if (ctx.hasUI) {
			ctx.ui.notify(
				typeof turns === "number"
					? `${EVIDENCE_TRIMMED_WARNING} Dropped ${turns} retained ${turns === 1 ? "turn" : "turns"}.`
					: EVIDENCE_TRIMMED_WARNING,
				"warning",
			);
		}
	}

	/** Draft generation is not success: reconcile only after Pi commits it. */
	async confirmBoundaryCompaction(
		ctx: ExtensionEventContext,
	): Promise<boolean> {
		const marker = this.state.pendingBoundaryMarker;
		if (!marker) return false;
		const epoch = this.state.currentCompactionEpoch;
		const entry = [...ctx.sessionManager.getBranch()]
			.reverse()
			.find((candidate) => candidate.type === "compaction");
		if (
			entry?.type !== "compaction" ||
			(entry.details as { compactPlusBoundary?: unknown } | undefined)
				?.compactPlusBoundary !== marker
		) {
			this.state.clearPendingCompaction();
			return false;
		}
		const trimmedTurns =
			this.state.pendingCompaction?.intentEvidenceTrimmedTurns;
		this.state.lastCompactTokens = 0;
		this.state.pendingBoundaryMarker = null;
		await this.onSessionCompact(
			{
				type: "session_compact",
				compactionEntry: entry,
				fromExtension: true,
				reason: "threshold",
				willRetry: false,
			},
			ctx,
		);
		if (this.state.currentCompactionEpoch !== epoch) return false;
		if (trimmedTurns !== undefined)
			this.notifyEvidenceTrimmed(ctx, trimmedTurns);
		if (ctx.hasUI) {
			ctx.ui.notify(
				"📦 Compact+ auto-compacted safely between tool turns.",
				"info",
			);
		}
		return true;
	}

	async onSessionBeforeCompact(
		event: SessionBeforeCompactEvent,
		ctx: ExtensionEventContext,
		nativeFallbackAvailable = true,
		boundary?: { projected: AgentMessage[]; isCurrent: () => boolean },
	): Promise<SessionBeforeCompactResultLike | undefined> {
		const timingAttempt = ++this.timingAttempt;
		this.state.lastAttemptTiming = null;
		this.state.pendingTiming = null;
		// A new SDK hook supersedes any recovery draft Pi did not confirm.
		this.state.pendingRecovery = null;
		// Only the attempt a manual command started bypasses the notice dedupe, and only
		// for the epoch that attempt belongs to: a bypass left set by an attempt Pi never
		// settled expires here rather than leaking into a later session's automatic runs.
		const manualAttempt =
			this.manualAttemptInFlight &&
			this.manualAttemptEpoch === this.state.currentCompactionEpoch;
		this.manualAttemptInFlight = false;
		const mode = this.state.selectedMode;

		if (!mode) {
			this.state.lastAttemptTiming = nativeCompactionTiming();
			return await this.guardNativeSummarizationRequest(
				event,
				ctx,
				manualAttempt,
			);
		}

		const epoch = this.state.currentCompactionEpoch;
		// Only text this lifecycle issued is ours to remove, and it is removed as a prefix
		// rather than as a whole string: a modified echo still starts with our prompt, and
		// forwarding that whole prompt as caller guidance would spend the guidance allowance on
		// our own boilerplate and truncate whatever the caller appended after it. Guidance we do
		// not own — prepended, whitespace-modified, or merely similar — stays intact, which means
		// a whitespace-modified echo is treated as caller-owned and may still be truncated by the
		// bound.
		const issuedPrompt = this.state.lastIssuedCompactionInstructions;
		const guidance = this.callerGuidance(event) || undefined;
		const customInstructions =
			issuedPrompt !== null && guidance?.startsWith(issuedPrompt)
				? guidance.slice(issuedPrompt.length).trim() || undefined
				: guidance;
		this.state.lastIssuedCompactionInstructions = null;
		if (event.signal?.aborted || ctx.signal?.aborted) {
			return this.cancelAbortedCompaction();
		}

		// Pi omits retained messages from preparation.messagesToSummarize.
		// The active projection includes them while honoring context edits and
		// prior compactions. An empty projection is authoritative: never revive
		// edited-away requests from raw branch entries or preparation messages.
		const usage = this.getEffectiveUsage(ctx);
		const compatibility = resolveCompactionRuntimeCompatibility({
			event,
			modelRegistry: ctx.modelRegistry as { streamSimple?: unknown },
		});
		const projected = boundary?.projected ?? currentProjectedMessages(ctx);
		const focus = extractTriggerFocus(projected);
		const triggerSource: TriggerSource = this.state.lastTriggerAuto
			? event.preparation.isSplitTurn
				? "message_end"
				: "turn_end"
			: "command";
		const triggerReason = this.state.lastTriggerAuto
			? `auto at ${this.thresholdSettings.thresholdMode} threshold`
			: `manual /compact-plus ${mode}`;
		const previousSummaryPresent = Boolean(event.preparation.previousSummary);

		const telemetryBase: CompactionTelemetry = {
			mode: mode === "standard" || mode === "hard" ? mode : "standard",
			triggerSource,
			triggerReason,
			timestamp: Date.now(),
			focusTags: focus.activeFiles.map((f) => f.split("/").pop() ?? f),
			previousSummaryPresent,
			splitTurn: event.preparation.isSplitTurn,
			usageSource: usage?.source ?? "unknown",
			messagesSummarizedCount: event.preparation.messagesToSummarize.length,
			usagePercentAtTrigger: usage?.percent ?? undefined,
			usageTokensAtTrigger: usage?.tokens ?? undefined,
			executionPath: compatibility.executionPath,
			fromExtension: compatibility.executionPath === "custom",
			thinkingLevel: compatibility.thinkingLevel ?? null,
			compatibilityReason: compatibility.reason,
		};

		if (compatibility.executionPath === "native-fallback") {
			this.state.lastAttemptTiming = nativeCompactionTiming();
			// Deferring is still sending the same payload. Measure before recording why, so the
			// headroom case needs no second write: the persisted telemetry already carries the
			// reason the deferral settled on.
			const deferred = await this.detectSummarizationRequestOverflow(
				event,
				ctx,
			);
			// The measurement awaits, so re-check the epoch before writing: a superseded
			// attempt must not clobber the telemetry of the attempt that replaced it.
			if (this.state.currentCompactionEpoch !== epoch) return { cancel: true };
			// Bounded provider usage headroom outranks the estimate here too: a runtime that
			// resolves to native fallback must not reproduce the failure this change exists to
			// fix.
			const headroomDefers =
				Boolean(deferred.reason) &&
				this.estimateDiscrepancy(
					event,
					ctx,
					event.preparation?.settings?.reserveTokens ?? 0,
					issuedPrompt,
					deferred.outputAllowance,
				);
			// Resolve the reason this decision settles on before anything is written, so the
			// pending record, the verdict and the persisted telemetry all carry one answer
			// instead of a provisional reason that a later report overwrites.
			const overflowReason = headroomDefers ? null : deferred.reason;
			const decisionReason = headroomDefers
				? SUMMARIZATION_SUSPECT_ESTIMATE_REASON
				: (deferred.reason ?? compatibility.reason);
			this.state.pendingCompaction = {
				...telemetryBase,
				executionPath: "native-fallback",
				fromExtension: false,
				fallbackReason: decisionReason ?? undefined,
			};
			this.recordVerdict("deferred", decisionReason, {
				usageTokens: telemetryBase.usageTokensAtTrigger,
			});
			await this.persistTelemetrySnapshot();
			if (this.state.currentCompactionEpoch !== epoch) return { cancel: true };

			if (ctx.hasUI) {
				ctx.ui.notify(
					"Compact+ is deferring to native Pi compaction to preserve stream-aware routing.",
					"warning",
				);
			}

			if (overflowReason) {
				// The verdict for this decision is already recorded with the reason it settled
				// on, so the report only warns: `kind: null` keeps it from writing a second one.
				this.reportSummarizationOverflow({
					event,
					ctx,
					reason: overflowReason,
					warning: NATIVE_SUMMARIZATION_OVERFLOW_WARNING,
					manualAttempt,
					measuredKey: deferred.key,
					kind: null,
				});
				return { cancel: true };
			}
			// Pi is about to compact on its own on a `ctx.compact()` path; the turn-boundary
			// caller treats the same deferral as no compaction this turn. Either way release
			// Compact+'s attempt state, or a deferred attempt blocks later automatic triggers.
			this.state.selectedMode = null;
			this.state.isCompacting = false;
			this.state.lastTriggerAuto = false;
			return undefined;
		}

		const sessionId = ctx.sessionManager.getSessionId();
		const leaf = ctx.sessionManager.getLeafId();
		const modelSnapshot = captureModelSnapshot(ctx.model);
		const { enabled, reserveTokens, keepRecentTokens } =
			event.preparation.settings ?? {};
		const pruning = this.state.toolOutputPruning;
		const flushGeneration = pruning.currentFlushGeneration;
		let freshnessFailure: FreshnessFailure | undefined;
		const stillFresh = (afterSummary: boolean): boolean => {
			let check: FreshnessFailure["check"] | undefined;
			try {
				const settings = event.preparation.settings;
				if (this.state.currentCompactionEpoch !== epoch) check = "epoch";
				else if (ctx.sessionManager.getSessionId() !== sessionId)
					check = "session";
				else if (!this.branchStillExtends(ctx, leaf)) check = "branch";
				else if (!modelMatchesSnapshot(modelSnapshot, ctx.model))
					check = "model";
				else if (
					settings?.enabled !== enabled ||
					settings?.reserveTokens !== reserveTokens ||
					settings?.keepRecentTokens !== keepRecentTokens
				)
					check = "settings";
				else if (!afterSummary && ctx.hasPendingMessages())
					check = "pending-input";
				else if (pruning.isFlushing) check = "pruning-flush";
				else if (pruning.currentFlushGeneration !== flushGeneration)
					check = "pruning-generation";
				else if (!afterSummary && !(boundary?.isCurrent() ?? true))
					check = "boundary";
			} catch {
				check = "context-unavailable";
			}
			if (check)
				freshnessFailure ??= {
					check,
					phase: afterSummary ? "after-summary" : "before-dispatch",
				};
			return !check;
		};
		// Strict before the request is dispatched: declining there is free, and the caller
		// can trigger again once the input is delivered.
		const isCurrent = (): boolean => stillFresh(false);
		// Relaxed once the provider call has returned and the summary is paid for: Pi
		// delivers queued input after the retained cut either way, so only a structural
		// change (branch lineage, session, model, settings, pruning, epoch) may discard it.
		const postSummaryIsCurrent = (): boolean => stillFresh(true);
		const cancelCustom = (reason: string): { cancel: true } => {
			this.state.selectedMode = null;
			this.state.isCompacting = false;
			this.state.lastTriggerAuto = false;
			this.state.clearPendingCompaction();
			this.recordVerdict("cancelled", reason, {
				usageTokens: telemetryBase.usageTokensAtTrigger,
				freshnessFailure,
			});
			return { cancel: true };
		};
		// The lifecycle clears the issued prompt when the attempt settles, so the echo
		// identity is captured with the SDK echo above.
		const attempt = await runCustomCompaction(
			event.preparation,
			mode,
			ctx,
			compatibility,
			event.signal,
			{
				timing: new CompactionTimingRecorder(this.monotonicNow),
				projected,
				customInstructions,
				isCurrent,
				postSummaryIsCurrent,
				...(this.enableCompactionRecovery &&
					!boundary && { enableRecovery: true }),
			},
		);
		if (this.state.currentCompactionEpoch !== epoch) return { cancel: true };
		if (this.timingAttempt === timingAttempt)
			this.state.lastAttemptTiming = attempt.timing ?? null;
		if (event.signal?.aborted || ctx.signal?.aborted) {
			return this.cancelAbortedCompaction(telemetryBase.usageTokensAtTrigger);
		}
		// Keep the first failing phase, including an inner model check that ran
		// before the coordinator callback could observe it.
		freshnessFailure ??= attempt.freshnessFailure;
		if (!postSummaryIsCurrent())
			return cancelCustom("compaction context changed");
		// Failed recovery must never fall through to native replay, even if
		// the runner did not set the generic cancellation flag.
		if (attempt.recoveryAttempted && !attempt.result) {
			return cancelCustom(
				attempt.fallbackReason ?? "custom compaction cancelled",
			);
		}
		if (
			!boundary &&
			attempt.fallbackReason === SUMMARIZATION_EVIDENCE_TRIMMED_REASON
		) {
			this.notifyEvidenceTrimmed(ctx, attempt.evidenceTrimmedTurns);
		}
		if (attempt.cancel) {
			const overflow =
				attempt.fallbackReason === SUMMARIZATION_INTENT_EVIDENCE_REASON;
			if (overflow && ctx.hasUI)
				ctx.ui.notify(INTENT_OVERFLOW_WARNING, "warning");
			return cancelCustom(
				overflow
					? SUMMARIZATION_INTENT_EVIDENCE_REASON
					: (attempt.fallbackReason ?? "custom compaction cancelled"),
			);
		}

		if (attempt.result) {
			const timingMarker =
				attempt.timing && this.timingAttempt === timingAttempt
					? randomUUID()
					: null;
			const telemetry = {
				...telemetryBase,
				classifiedCounts: attempt.classifiedCounts,
				fallbackReason: attempt.fallbackReason ?? undefined,
				intentEvidenceTrimmedTurns: attempt.evidenceTrimmedTurns,
			};
			const recoveryMarker =
				!boundary && attempt.recoveryAttempted ? randomUUID() : null;
			if (recoveryMarker) {
				this.state.pendingRecovery = {
					marker: recoveryMarker,
					sessionId,
					telemetry,
				};
			} else {
				this.state.pendingCompaction = telemetry;
			}
			// Pi can discard both boundary and SDK recovery drafts after the hook.
			if (!boundary && !recoveryMarker) {
				this.recordVerdictFromReason(attempt.fallbackReason ?? null, {
					evidenceTrimmedTurns: attempt.evidenceTrimmedTurns,
					usageTokens: telemetryBase.usageTokensAtTrigger,
				});
				await this.persistTelemetrySnapshot();
				if (this.state.currentCompactionEpoch !== epoch)
					return { cancel: true };
				if (event.signal?.aborted || ctx.signal?.aborted) {
					return this.cancelAbortedCompaction(
						telemetryBase.usageTokensAtTrigger,
					);
				}
				if (!postSummaryIsCurrent())
					return cancelCustom("compaction context changed");
			}

			const response = {
				compaction: {
					...attempt.result,
					details: {
						...(typeof attempt.result.details === "object" &&
						attempt.result.details !== null
							? attempt.result.details
							: {}),
						mode,
						triggerReason,
						auto: this.state.lastTriggerAuto,
						timestamp: telemetryBase.timestamp,
						focusTags: telemetryBase.focusTags,
						executionPath: telemetryBase.executionPath,
						thinkingLevel: telemetryBase.thinkingLevel,
						compatibilityReason: telemetryBase.compatibilityReason,
						...(recoveryMarker ? { compactPlusRecovery: recoveryMarker } : {}),
						...(timingMarker ? { compactPlusTiming: timingMarker } : {}),
					},
				},
			};
			if (timingMarker) {
				try {
					const payload = structuredClone(response.compaction);
					this.state.pendingTiming = {
						marker: timingMarker,
						sessionId,
						summary: payload.summary,
						firstKeptEntryId: payload.firstKeptEntryId,
						tokensBefore: payload.tokensBefore,
						usage: payload.usage,
						details: payload.details,
					};
				} catch {
					// Observation failure cannot reject an otherwise valid compaction.
					this.state.rejectPendingTiming();
				}
			}
			return response;
		}

		const deferralReason =
			attempt.fallbackReason ?? "custom summarization unavailable";
		// An estimate cannot override a rejection of the same transcript. Pi's
		// two nonempty split-turn requests are different and still need preflight.
		if (
			attempt.providerConfirmed &&
			deferralReason === SUMMARIZATION_CONTEXT_OVERFLOW_REASON &&
			!(
				event.preparation.isSplitTurn &&
				event.preparation.messagesToSummarize.length > 0 &&
				event.preparation.turnPrefixMessages.length > 0
			)
		) {
			this.reportSummarizationOverflow({
				event,
				ctx,
				reason: deferralReason,
				warning: SUMMARIZATION_OVERFLOW_WARNING,
				manualAttempt,
				measuredKey: null,
				kind: null,
			});
			return cancelCustom(deferralReason);
		}
		if (
			deferralReason === SUMMARIZATION_OUTPUT_CAP_REASON &&
			this.thresholdSettings.guardNativeCompaction !== false
		) {
			this.reportSummarizationOverflow({
				event,
				ctx,
				reason: deferralReason,
				warning: SUMMARIZATION_OUTPUT_CAP_WARNING,
				manualAttempt,
				measuredKey: null,
				kind: null,
			});
			return cancelCustom(deferralReason);
		}
		if (nativeFallbackAvailable) {
			// Measure the actual native requests before recording a deferral. The
			// optional native guard, usage estimates and its cache cannot authorize replay.
			const fallback = await this.detectSummarizationRequestOverflow(
				event,
				ctx,
				{
					isCurrent: () =>
						!event.signal?.aborted && !ctx.signal?.aborted && isCurrent(),
				},
			);
			if (this.state.currentCompactionEpoch !== epoch) return { cancel: true };
			if (event.signal?.aborted || ctx.signal?.aborted) {
				return this.cancelAbortedCompaction(telemetryBase.usageTokensAtTrigger);
			}
			if (!isCurrent()) return cancelCustom("compaction context changed");
			if (fallback.reason) {
				this.reportSummarizationOverflow({
					event,
					ctx,
					reason: fallback.reason,
					warning:
						fallback.reason === NATIVE_FALLBACK_UNMEASURED_REASON
							? "Compact+ could not measure the native fallback request. Session unchanged."
							: SUMMARIZATION_OVERFLOW_WARNING,
					manualAttempt,
					measuredKey: fallback.key,
					kind: null,
				});
				return cancelCustom(fallback.reason);
			}
		}
		this.recordVerdict("deferred", deferralReason, {
			usageTokens: telemetryBase.usageTokensAtTrigger,
		});
		if (!nativeFallbackAvailable) {
			// Pi has no native handoff for this turn. Keep the in-memory decision,
			// but do not stage or persist telemetry for a fallback that cannot run.
			if (ctx.hasUI)
				ctx.ui.notify(BOUNDARY_SUMMARY_UNAVAILABLE_WARNING, "warning");
			return undefined;
		}
		this.state.pendingCompaction = {
			...telemetryBase,
			executionPath: "native-fallback",
			fromExtension: false,
			fallbackReason: deferralReason,
			compatibilityReason: telemetryBase.compatibilityReason ?? deferralReason,
		};
		// Release Compact+'s attempt state on handoff, so a deferred attempt doesn't
		// block later automatic triggers.
		await this.persistTelemetrySnapshot();
		if (this.state.currentCompactionEpoch !== epoch) return { cancel: true };
		if (event.signal?.aborted || ctx.signal?.aborted) {
			return this.cancelAbortedCompaction(telemetryBase.usageTokensAtTrigger);
		}
		if (!isCurrent()) return cancelCustom("compaction context changed");
		this.state.selectedMode = null;
		this.state.isCompacting = false;
		this.state.lastTriggerAuto = false;

		if (ctx.hasUI) {
			ctx.ui.notify(
				"Compact+ custom summarization unavailable; falling back to default compaction.",
				"warning",
			);
		}

		return undefined;
	}

	async onSessionCompact(
		event: SessionCompactEvent,
		ctx: ExtensionEventContext,
	): Promise<void> {
		const observed = this.state.pendingTiming;
		if (observed && this.state.lastAttemptTiming?.commit === "pending") {
			let confirmed = false;
			try {
				const latest = [...ctx.sessionManager.getBranch()]
					.reverse()
					.find((candidate) => candidate.type === "compaction");
				confirmed =
					event.fromExtension &&
					ctx.sessionManager.getSessionId() === observed.sessionId &&
					latest?.type === "compaction" &&
					latest.summary === observed.summary &&
					latest.firstKeptEntryId === observed.firstKeptEntryId &&
					(observed.tokensBefore === null
						? Number.isSafeInteger(latest.tokensBefore) &&
							latest.tokensBefore >= 0
						: latest.tokensBefore === observed.tokensBefore) &&
					isDeepStrictEqual(latest.usage, observed.usage) &&
					isDeepStrictEqual(latest.details, observed.details) &&
					(latest.details as { compactPlusTiming?: unknown } | undefined)
						?.compactPlusTiming === observed.marker;
			} catch {
				// Diagnostic failure never changes whether Pi saved the entry.
			}
			this.state.lastAttemptTiming = Object.freeze({
				...this.state.lastAttemptTiming,
				commit: confirmed ? "confirmed" : "unconfirmed",
			});
		}
		let pending = this.state.pendingCompaction;
		let entry = event.compactionEntry;
		const recovery = this.state.pendingRecovery;
		if (recovery) {
			if (
				!event.fromExtension ||
				ctx.sessionManager.getSessionId() !== recovery.sessionId
			)
				return;
			// Pi's event can point to an older entry with identical summary text.
			// Match the marker on the newest committed checkpoint on the branch.
			const latest = [...ctx.sessionManager.getBranch()]
				.reverse()
				.find((candidate) => candidate.type === "compaction");
			if (
				latest?.type !== "compaction" ||
				(latest.details as { compactPlusRecovery?: unknown } | undefined)
					?.compactPlusRecovery !== recovery.marker
			)
				return;
			entry = latest;
			pending = recovery.telemetry;
		}
		if (!pending) return;

		const details =
			typeof entry.details === "object" && entry.details !== null
				? (entry.details as Record<string, unknown>)
				: {};
		if (!recovery && typeof details.compactPlusRecovery === "string") return;
		const executionPath: CompactionExecutionPath = event.fromExtension
			? pending.executionPath
			: "native-fallback";
		const fallbackReason =
			typeof details.fallbackReason === "string"
				? details.fallbackReason
				: pending.fallbackReason;

		this.state.lastCompaction = {
			...pending,
			mode: details.mode === "hard" ? "hard" : pending.mode,
			triggerReason:
				typeof details.triggerReason === "string"
					? details.triggerReason
					: pending.triggerReason,
			timestamp: parseTelemetryTimestamp(details.timestamp ?? entry.timestamp),
			focusTags: coerceStringArray(details.focusTags) ?? pending.focusTags,
			executionPath,
			fromExtension: event.fromExtension,
			fallbackReason,
			thinkingLevel:
				typeof details.thinkingLevel === "string"
					? details.thinkingLevel
					: (pending.thinkingLevel ?? null),
			compatibilityReason:
				typeof details.compatibilityReason === "string"
					? details.compatibilityReason
					: (pending.compatibilityReason ?? null),
		};
		// Pi committed a compaction entry, so the session's outcome is a compaction that
		// happened. Classifying this from the reason alone would flip a deferral recorded
		// earlier in the same attempt into a contradictory kind; the reason stays as prose.
		const trimmedTurns = pending.intentEvidenceTrimmedTurns;
		this.recordVerdict(
			trimmedTurns === undefined ? "accepted" : "trimmed",
			fallbackReason ?? null,
			{
				evidenceTrimmedTurns: trimmedTurns,
				usageTokens: pending.usageTokensAtTrigger,
			},
		);
		this.state.lastCompactTime = Date.now();
		this.state.lastAttemptTime = 0;
		this.state.attemptAnchor = null;
		this.state.lastInjectedEcho =
			executionPath === "custom" && typeof entry.summary === "string"
				? buildPersistedFocusEcho(entry.summary)
				: null;
		this.state.echoInjected = false;
		this.state.clearPendingCompaction();
		const postUsage = ctx.getContextUsage();
		this.state.lastCompactTokens =
			typeof details.compactPlusBoundary !== "string" &&
			typeof postUsage?.tokens === "number" &&
			Number.isSafeInteger(postUsage.tokens) &&
			postUsage.tokens > 0
				? postUsage.tokens
				: 0;
		this.state.bindAdmission(ctx);
		await this.persistTelemetrySnapshot();
	}

	onModelSelect(event: ModelSelectEventLike): void {
		const key = modelKey(event.model);
		if (key) this.state.resetOnModelChange(key);
	}
}

function parseTelemetryTimestamp(value: unknown): number {
	if (typeof value === "number" && Number.isFinite(value)) {
		return value;
	}
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) {
			return parsed;
		}
	}
	return Date.now();
}

function coerceStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const strings = value.filter(
		(item): item is string => typeof item === "string",
	);
	return strings.length > 0 ? strings : undefined;
}
