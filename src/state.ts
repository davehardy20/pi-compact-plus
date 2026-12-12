import {
	type AdmissionContext,
	admissionScopeMatches,
	attemptRemainsOnBranch,
	type CompactionAdmissionScope,
	type CompactionAttemptAnchor,
	readAttemptAnchor,
	readCompactionAdmissionScope,
} from "./compaction-admission.js";
import type { CompactionTiming } from "./compaction-timing.js";
import type { CompactionVerdict } from "./compaction-verdict.js";
import { ToolOutputPruningState } from "./tool-output-pruning/state.js";
import type {
	CompactionMode,
	CompactionTelemetry,
	TelemetryPersistenceIssue,
} from "./types.js";

/**
 * Encapsulates all mutable state for Compact+.
 * Replaces scattered module-level `let` variables with a single instance.
 */
export class CompactionState {
	selectedMode: CompactionMode | null = null;
	lastCompactTime = 0;
	/** Session-only retry backoff, separate from successful completion. */
	lastAttemptTime = 0;
	isCompacting = false;
	lastTriggerAuto = false;
	lastCompactTokens = 0;
	admissionScope: CompactionAdmissionScope | null = null;
	attemptAnchor: CompactionAttemptAnchor | null = null;
	lastModelKey: string | null = null;
	lastCompactTurnIndex = -1;
	/** Latest completed assistant turn awaiting the safe agent_settled boundary. */
	pendingAutoCompactTurnIndex: number | null = null;
	lastCompaction: CompactionTelemetry | null = null;
	lastAttemptTiming: CompactionTiming | null = null;
	/** In-memory payload binding for observation only, never permission to save. */
	pendingTiming: {
		marker: string;
		sessionId: string;
		summary: string;
		firstKeptEntryId: string;
		tokensBefore: number | null;
		usage: unknown;
		details: unknown;
	} | null = null;
	pendingCompaction: CompactionTelemetry | null = null;
	/** Awaiting Pi's transactional commit, not yet a successful compaction. */
	pendingBoundaryMarker: string | null = null;
	/** SDK recovery draft: only its matching persisted checkpoint can report success. */
	pendingRecovery: {
		marker: string;
		sessionId: string;
		telemetry: CompactionTelemetry;
	} | null = null;
	/** Typed outcome of the most recent compaction decision made in this session. */
	lastVerdict: CompactionVerdict | null = null;
	/** Epoch of the attempt whose decline was already reported to the user. */
	lastOverflowReportedEpoch: number | null = null;
	/** Exact lifecycle-issued prompt; transient ownership, never telemetry. */
	lastIssuedCompactionInstructions: string | null = null;
	lastInjectedEcho: string | null = null;
	telemetryPersistenceIssues: TelemetryPersistenceIssue[] = [];
	/** Session-only diagnostic: no exception text or payload is retained. */
	summarizationKeyFailures = 0;
	private compactionEpoch = 0;
	echoInjected = false;
	toolOutputPruning = new ToolOutputPruningState();

	/** Reject callbacks from compactions started before a session transition. */
	invalidateCompactionCallbacks(): void {
		this.compactionEpoch++;
		this.attemptAnchor = null;
		this.pendingRecovery = null;
		this.lastAttemptTiming = null;
		this.pendingTiming = null;
		this.lastIssuedCompactionInstructions = null;
	}

	get currentCompactionEpoch(): number {
		return this.compactionEpoch;
	}

	/** Reset all state to initial values. */
	reset(): void {
		this.invalidateCompactionCallbacks();
		this.selectedMode = null;
		this.lastCompactTime = 0;
		this.lastAttemptTime = 0;
		this.isCompacting = false;
		this.lastTriggerAuto = false;
		this.lastCompactTokens = 0;
		this.admissionScope = null;
		this.lastModelKey = null;
		this.lastCompactTurnIndex = -1;
		this.pendingAutoCompactTurnIndex = null;
		this.lastCompaction = null;
		this.pendingCompaction = null;
		this.pendingBoundaryMarker = null;
		this.lastVerdict = null;
		this.lastOverflowReportedEpoch = null;
		this.lastInjectedEcho = null;
		this.telemetryPersistenceIssues = [];
		this.summarizationKeyFailures = 0;
		this.echoInjected = false;
		this.toolOutputPruning.reset();
	}

	/**
	 * Reset state when the model changes.
	 * @returns true if the model key changed (state was reset or initialized).
	 */
	resetOnModelChange(key: string): boolean {
		if (key === this.lastModelKey) {
			return false;
		}
		if (this.lastModelKey !== null) {
			this.invalidateCompactionCallbacks();
			this.isCompacting = false;
			// True model change: reset model-scoped state
			this.lastCompactTime = 0;
			this.lastAttemptTime = 0;
			this.selectedMode = null;
			this.lastTriggerAuto = false;
			this.lastCompactTokens = 0;
			this.admissionScope = null;
			this.lastCompactTurnIndex = -1;
			this.pendingAutoCompactTurnIndex = null;
			this.lastCompaction = null;
			this.pendingCompaction = null;
			this.pendingBoundaryMarker = null;
			this.lastVerdict = null;
			this.lastIssuedCompactionInstructions = null;
			this.lastInjectedEcho = null;
			this.echoInjected = false;
			this.toolOutputPruning.reset();
		}
		this.lastModelKey = key;
		return true;
	}

	recordTelemetryPersistenceIssue(
		issue: TelemetryPersistenceIssue | null,
	): void {
		if (!issue) return;
		this.telemetryPersistenceIssues = [
			issue,
			...this.telemetryPersistenceIssues,
		].slice(0, 5);
	}

	restoreAdmission(
		data: {
			lastCompactTime: number;
			lastCompactTokens: number;
			admissionScope?: CompactionAdmissionScope | null;
		},
		ctx: AdmissionContext,
	): void {
		this.clearAdmission();
		if (
			data.admissionScope &&
			admissionScopeMatches(data.admissionScope, ctx)
		) {
			this.admissionScope = data.admissionScope;
			this.lastCompactTime = data.lastCompactTime;
			this.lastCompactTokens = data.lastCompactTokens;
		}
	}

	/** Completion estimates may seed guards only for an actual active checkpoint. */
	bindAdmission(ctx: AdmissionContext): void {
		const scope = readCompactionAdmissionScope(ctx);
		if (scope) this.admissionScope = scope;
		else this.clearAdmission();
	}

	trackAttempt(ctx: AdmissionContext): void {
		this.attemptAnchor = readAttemptAnchor(ctx);
	}

	reconcileAdmission(ctx: AdmissionContext): void {
		if (
			(this.admissionScope &&
				!admissionScopeMatches(this.admissionScope, ctx)) ||
			(this.attemptAnchor && !attemptRemainsOnBranch(this.attemptAnchor, ctx))
		) {
			this.clearAdmission();
			// A completion callback from the old branch cannot restore its baseline.
			this.invalidateCompactionCallbacks();
			this.isCompacting = false;
			this.selectedMode = null;
			this.lastTriggerAuto = false;
			this.pendingAutoCompactTurnIndex = null;
			this.clearPendingCompaction();
		}
	}

	private clearAdmission(): void {
		this.admissionScope = null;
		this.lastCompactTime = 0;
		this.lastAttemptTime = 0;
		this.lastCompactTokens = 0;
		this.lastCompactTurnIndex = -1;
	}

	clearPendingCompaction(): void {
		this.rejectPendingTiming();
		this.pendingCompaction = null;
		this.pendingBoundaryMarker = null;
		this.pendingRecovery = null;
		this.lastIssuedCompactionInstructions = null;
	}

	/** A failed or discarded draft is not evidence that its generation was saved. */
	rejectPendingTiming(): void {
		if (this.lastAttemptTiming?.commit === "pending") {
			this.lastAttemptTiming = Object.freeze({
				...this.lastAttemptTiming,
				commit: "unconfirmed",
			});
		}
		this.pendingTiming = null;
	}

	// ── Guard helpers ────────────────────────────────────────────────

	/** Check if we're still in the cooldown window since last compaction. */
	isOnCooldown(cooldownMs: number): boolean {
		const now = Date.now();
		return (
			(this.lastCompactTime > 0 && now - this.lastCompactTime < cooldownMs) ||
			(this.lastAttemptTime > 0 && now - this.lastAttemptTime < cooldownMs)
		);
	}

	/** Check if token usage hasn't grown enough since last compaction. */
	isRegrowthBelowThreshold(
		currentTokens: number,
		regrowthTokens: number,
	): boolean {
		return (
			this.lastCompactTokens > 0 &&
			currentTokens - this.lastCompactTokens < regrowthTokens
		);
	}

	/** Check if the given turn index matches the last compaction turn. */
	isSameTurn(turnIndex?: number): boolean {
		return turnIndex !== undefined && turnIndex === this.lastCompactTurnIndex;
	}
}
