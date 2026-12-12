import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	attemptRemainsOnBranch,
	completionMatchesCheckpoint,
} from "./compaction-admission.js";
import { buildSummaryInstructions } from "./prompts.js";
import type { CompactionState } from "./state.js";
import type { CompactionMode, CurrentFocus } from "./types.js";
import { CONTINUATION_PROMPT } from "./types.js";

/** Event-context type passed to Pi extension event handlers. Shared with
 * compaction-coordinator.ts — import from here rather than re-aliasing. */
export type ExtensionEventContext = Parameters<
	Parameters<ExtensionAPI["on"]>[1]
>[1];

/**
 * Pi invalidates extension contexts after session replacement or reload.
 * Because ctx.compact() can replace/reload the session, callbacks passed to it
 * may observe a stale ctx or stale extension api. Guard the post-compaction
 * reads so a stale-context error is skipped rather than crashing the host
 * process (observed as /pr-review reviewer child exit-code 1 crashes).
 *
 * String-coupled to Pi's stale-context guard message emitted by
 * ExtensionRunner.invalidate() / assertActive() in
 * @earendil-works/pi-coding-agent (verified against 0.83.x, 0.84.x and 0.87.1;
 * "This extension ctx is stale after session replacement or reload. ...").
 * Re-verify this substring whenever the peer dependency is bumped;
 * switch to a typed/sentinel error if Pi ever exposes one.
 */
function isStaleExtensionContextError(error: unknown): boolean {
	return (
		error instanceof Error &&
		/stale after session replacement or reload/i.test(error.message)
	);
}

/** Snapshot whether UI is available before compaction starts. */
function safeReadHasUI(ctx: ExtensionEventContext): boolean {
	try {
		return ctx.hasUI;
	} catch (error) {
		if (isStaleExtensionContextError(error)) return false;
		throw error;
	}
}

/** Read ctx.getContextUsage(); undefined when the ctx has gone stale. */
function safeGetContextUsage(
	ctx: ExtensionEventContext,
): ReturnType<ExtensionEventContext["getContextUsage"]> {
	try {
		return ctx.getContextUsage();
	} catch (error) {
		if (isStaleExtensionContextError(error)) return undefined;
		throw error;
	}
}

/** Send the continuation prompt; skip when the extension api has gone stale. */
function safeSendContinuation(pi: ExtensionAPI): void {
	try {
		pi.sendUserMessage(CONTINUATION_PROMPT, { deliverAs: "followUp" });
	} catch (error) {
		if (isStaleExtensionContextError(error)) return;
		throw error;
	}
}

/** Notify compaction failure via UI when UI is available; skip when stale. */
function safeNotifyCompactionFailure(
	ctx: ExtensionEventContext,
	hadUI: boolean,
	errorMessage: string,
): void {
	if (!hadUI) return;
	try {
		if (!ctx.hasUI) return;
		ctx.ui.notify(`Compact+ compaction failed: ${errorMessage}`, "error");
	} catch (notifyError) {
		if (isStaleExtensionContextError(notifyError)) return;
		throw notifyError;
	}
}

export interface LifecycleOptions {
	/** Whether to send the continuation prompt after successful auto-compaction. */
	sendContinuation?: boolean;
	/** Optional callback to persist state after onComplete/onError update lastCompactTokens. */
	persist?: () => void | Promise<void>;
	/** Called when the attempt settles, before the epoch guard, so a caller's per-attempt
	 * state cannot stay set when Pi never fires `session_before_compact` for it. */
	onSettled?: () => void;
}

/**
 * Unified compaction lifecycle for both manual and auto triggers.
 *
 * Handles state setup, ctx.compact() call, and onComplete/onError cleanup.
 * This replaces the 4 duplicated cleanup blocks that existed before.
 */
export function executeCompaction(
	mode: CompactionMode,
	focus: CurrentFocus,
	state: CompactionState,
	ctx: Parameters<Parameters<ExtensionAPI["on"]>[1]>[1],
	pi: ExtensionAPI,
	options?: LifecycleOptions,
): void {
	state.selectedMode = mode;
	state.isCompacting = true;
	state.lastAttemptTime = Date.now();
	state.trackAttempt(ctx);
	const attemptAnchor = state.attemptAnchor;
	const compactionEpoch = state.currentCompactionEpoch;
	// The decline stamp is attempt-scoped. The compaction epoch only moves on a
	// session transition, so a stamp left over from an earlier attempt must not
	// silence this attempt's failure notice. The coordinator re-stamps it when it
	// reports an overflow during this attempt.
	state.lastOverflowReportedEpoch = null;
	const hadUI = safeReadHasUI(ctx);
	// Only a verdict produced by this attempt can replace Pi's generic error.
	const verdictAtStart = state.lastVerdict;

	const instructions = buildSummaryInstructions(mode, focus);
	state.lastIssuedCompactionInstructions = instructions;
	const request: Parameters<typeof ctx.compact>[0] = {
		customInstructions: instructions,
		onComplete: (result) => {
			options?.onSettled?.();
			if (attemptAnchor && !attemptRemainsOnBranch(attemptAnchor, ctx))
				state.reconcileAdmission(ctx);
			if (state.currentCompactionEpoch !== compactionEpoch) return;
			settleAttempt(state, { clearPending: false, resetTokens: false });
			state.lastCompactTime = Date.now();
			const postUsage = safeGetContextUsage(ctx);
			const tokens = postUsage?.tokens;
			const estimate = result?.estimatedTokensAfter;
			// Pi reports unknown native usage just after compaction. Only a valid
			// post-compaction count may seed the regrowth guard; never retain a
			// pre-compaction baseline from a previous run.
			state.lastCompactTokens =
				typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0
					? tokens
					: typeof estimate === "number" &&
							Number.isSafeInteger(estimate) &&
							estimate > 0
						? estimate
						: 0;
			if (completionMatchesCheckpoint(ctx, attemptAnchor, result)) {
				state.bindAdmission(ctx);
				state.lastAttemptTime = 0;
			} else
				state.restoreAdmission(
					{ lastCompactTime: 0, lastCompactTokens: 0 },
					ctx,
				);
			state.attemptAnchor = null;
			options?.persist?.();
			if (options?.sendContinuation) {
				safeSendContinuation(pi);
			}
		},
		onError: (error) => {
			options?.onSettled?.();
			if (state.currentCompactionEpoch !== compactionEpoch) return;
			settleAttempt(state, { clearPending: true, resetTokens: true });
			options?.persist?.();
			// The coordinator already warned about a decline in this same attempt, so
			// a second "compaction failed" error would be duplicate and would name the
			// wrong cause. The stamp is cleared at attempt start and only re-recorded by
			// an overflow reported during it, so a stale reason cannot swallow a new
			// failure, and a steady-state repeat of the same decline still suppresses.
			if (state.lastOverflowReportedEpoch === compactionEpoch) return;
			const verdict = state.lastVerdict;
			const currentCancellation =
				verdict !== verdictAtStart && verdict?.kind === "cancelled";
			if (currentCancellation && verdict.reason === "compaction aborted")
				return;
			const failure = currentCancellation
				? verdict.freshnessFailure
				: undefined;
			const message = failure
				? `${verdict?.reason} (${failure.check}, ${failure.phase})`
				: error.message;
			safeNotifyCompactionFailure(ctx, hadUI, message);
		},
	};

	// A synchronous throw from Pi must settle the attempt exactly the way its callbacks
	// do. Otherwise state.isCompacting stays true and every later attempt is refused as
	// "already in progress", which blocks compaction for the rest of the session.
	try {
		ctx.compact(request);
	} catch (error) {
		options?.onSettled?.();
		// No epoch guard here: a synchronous throw means no callback can ever arrive for
		// this attempt, so there is no late settlement to distinguish it from.
		settleAttempt(state, { clearPending: true, resetTokens: true });
		options?.persist?.();
		throw error;
	}
}

/**
 * Clear the mutable state an in-flight compaction attempt owns. All three settlement
 * paths (Pi's onComplete, Pi's onError, and a synchronous throw from ctx.compact) must
 * do it, otherwise state.isCompacting stays true and every later attempt is refused as
 * "already in progress" for the rest of the session.
 *
 * `clearPending` is false only for a completed attempt: state.pendingCompaction is the
 * record onSessionCompact publishes as that compaction's telemetry, and the session
 * compact event follows onComplete. A failed or thrown attempt produces no such event,
 * so it clears the pending record, which also drops the issued instructions.
 */
function settleAttempt(
	state: CompactionState,
	{
		clearPending,
		resetTokens,
	}: { clearPending: boolean; resetTokens: boolean },
): void {
	state.isCompacting = false;
	state.selectedMode = null;
	state.lastTriggerAuto = false;
	state.echoInjected = false;
	if (clearPending) {
		state.clearPendingCompaction();
	} else {
		state.lastIssuedCompactionInstructions = null;
	}
	if (resetTokens) state.lastCompactTokens = 0;
}
