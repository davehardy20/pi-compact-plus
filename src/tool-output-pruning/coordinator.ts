import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	createCurrentSessionBranchView,
	createSessionBranchView,
	type SessionBranchEntryLike,
} from "../session-branch-view.js";
import { TOOL_PRUNE_SUMMARY_CUSTOM_TYPE } from "../types.js";
import { currentPruningMessageEntries } from "./branch-outputs.js";
import type { CaptureBatchResult } from "./capture.js";
import {
	buildPruningStatusDetail,
	manualFlushPendingBatches,
	type PruningStatusDetail,
} from "./commands.js";
import {
	captureTurnEndBatch,
	type FlushResult,
	flushPendingBatches,
	isFinalAssistantMessageForToolPrune,
	shouldFlushOnMessageEnd,
} from "./lifecycle.js";
import {
	MAX_RECONSTRUCTION_BRANCH_SCAN_ENTRIES,
	reconstructToolOutputRecordsFromBranch,
} from "./metadata.js";
import { isToolOutputPruningEnabled } from "./policy.js";
import { type ApplyPruningResult, applyToolOutputPruning } from "./pruner.js";
import { recordMatchesBranchEntry } from "./record-identity.js";
import { queryToolOutput } from "./recovery.js";
import type { ToolOutputPruningState } from "./state.js";
import type {
	QueryToolOutputParams,
	QueryToolOutputResult,
	ToolOutputPruningSettings,
	ToolOutputRecord,
} from "./types.js";

export interface ToolOutputPruningCoordinatorDependencies {
	state: ToolOutputPruningState;
	getSettings: () => ToolOutputPruningSettings;
	now?: () => number;
}

export interface TurnEndPruningEvent {
	message: AgentMessage;
	toolResults: AgentMessage[];
	turnIndex: number;
}

export interface MessageEndPruningEvent {
	message: AgentMessage;
}

export interface MessageEndPruningOptions {
	isCompacting: boolean;
}

export interface BranchProviderContext {
	sessionManager: {
		getBranch: () => readonly SessionBranchEntryLike[];
	};
}

interface AppendEntryPort {
	appendEntry: (customType: string, data?: unknown) => void;
}

function reconcileBranchRecords(
	persisted: ToolOutputRecord[],
	inMemory: ToolOutputRecord[],
	branchEntries: SessionBranchEntryLike[],
	validatedShortRefs: readonly string[],
): ToolOutputRecord[] {
	const records = [...persisted];
	const persistedIndexById = new Map(
		records.map((record, index) => [record.recordId, index]),
	);
	const recordIds = new Set(records.map((record) => record.recordId));
	const entryIds = new Set(records.map((record) => record.entryId));
	const refs = new Set(records.map((record) => record.shortRef));
	const reservedRefs = new Set(validatedShortRefs);
	for (const record of inMemory) {
		const persistedIndex = persistedIndexById.get(record.recordId);
		const matching =
			persistedIndex === undefined ? undefined : records[persistedIndex];
		if (
			persistedIndex !== undefined &&
			matching &&
			matching.entryId === record.entryId &&
			matching.toolCallId === record.toolCallId &&
			matching.toolName === record.toolName &&
			matching.shortRef === record.shortRef &&
			record.fallbackSnippets !== null
		) {
			// Only live memory keeps bounded original-output snippets. Preserve
			// that search affordance without writing snippets to durable metadata.
			records[persistedIndex] = {
				...matching,
				fallbackSnippets: record.fallbackSnippets,
			};
		}
		// Durable metadata wins on an identity collision. Legacy records have
		// no durable counterpart, but still represent valid live branch output.
		if (
			recordIds.has(record.recordId) ||
			entryIds.has(record.entryId) ||
			refs.has(record.shortRef) ||
			reservedRefs.has(record.shortRef)
		) {
			continue;
		}
		records.push(record);
		recordIds.add(record.recordId);
		entryIds.add(record.entryId);
		refs.add(record.shortRef);
	}
	// Retain the newest records if the combined index exceeds its state cap.
	const order = new Map(branchEntries.map((entry, index) => [entry.id, index]));
	return records.sort(
		(a, b) =>
			(order.get(a.entryId ?? "") ?? -1) - (order.get(b.entryId ?? "") ?? -1),
	);
}

/**
 * Event-shaped facade for Compact+ tool-output pruning orchestration.
 *
 * Keeps Pi lifecycle/command/query sequencing local to the pruning module while
 * preserving the existing helper modules and their safety contract.
 */
export class ToolOutputPruningCoordinator {
	private readonly state: ToolOutputPruningState;
	private readonly getSettings: () => ToolOutputPruningSettings;
	private readonly now: () => number;
	private readonly activeFlushes = new Set<Promise<unknown>>();

	constructor(deps: ToolOutputPruningCoordinatorDependencies) {
		this.state = deps.state;
		this.getSettings = deps.getSettings;
		this.now = deps.now ?? Date.now;
	}

	onAgentStart(): void {
		this.state.resetPending();
	}

	/** Reject an append if the resulting branch could not restore its index. */
	private guardedAppendEntry(
		ctx: BranchProviderContext,
		pi: AppendEntryPort,
		settings: ToolOutputPruningSettings,
	): AppendEntryPort {
		return {
			appendEntry: (customType, data) => {
				if (customType !== TOOL_PRUNE_SUMMARY_CUSTOM_TYPE) {
					throw new Error("unexpected pruning metadata entry type");
				}
				const entries = ctx.sessionManager.getBranch();
				if (entries.length >= MAX_RECONSTRUCTION_BRANCH_SCAN_ENTRIES) {
					throw new Error("pruning metadata branch scan limit reached");
				}
				// Simulate the append against a fresh branch: this enforces the
				// entry/byte limits, identity and duplicate rules atomically before
				// persistence. A failed flush rolls back its in-memory additions.
				const candidate = createSessionBranchView([
					...entries,
					{
						type: "custom",
						id: "compact-plus-pending-prune-summary",
						customType,
						data,
					},
				]);
				const result = reconstructToolOutputRecordsFromBranch(
					candidate,
					settings,
				);
				if (!result.ok) {
					throw new Error(`pruning metadata admission failed: ${result.error}`);
				}
				pi.appendEntry(customType, data);
			},
		};
	}

	/** Hydrate the active branch after the session state has been reset. */
	onSessionStart(ctx: BranchProviderContext): void {
		this.onSessionTree(ctx);
	}

	onTurnEnd(event: TurnEndPruningEvent): CaptureBatchResult | null {
		return captureTurnEndBatch(
			event.message,
			event.toolResults,
			event.turnIndex,
			this.now(),
			this.getSettings(),
			this.state,
		);
	}

	hasPendingFlush(): boolean {
		// A new run resets pending flags, not an already-running provider call.
		return this.activeFlushes.size > 0 || this.state.hasPending();
	}

	/** Observe existing work only; never start a flush or poll for another one. */
	waitForPendingFlush(): Promise<unknown> | undefined {
		if (this.activeFlushes.size === 0) return undefined;
		return Promise.allSettled([...this.activeFlushes]);
	}

	private trackFlush<T>(flush: Promise<T>): Promise<T> {
		this.activeFlushes.add(flush);
		const settled = () => this.activeFlushes.delete(flush);
		// Observe failures without changing the result returned to the caller.
		void flush.then(settled, settled);
		return flush;
	}

	async onMessageEnd(
		event: MessageEndPruningEvent,
		ctx: ExtensionContext,
		pi: AppendEntryPort,
		options: MessageEndPruningOptions,
	): Promise<FlushResult | null> {
		const settings = this.getSettings();
		if (
			!isFinalAssistantMessageForToolPrune(event.message) ||
			!shouldFlushOnMessageEnd(this.state, settings, options.isCompacting)
		) {
			return null;
		}

		return this.trackFlush(
			flushPendingBatches(
				this.state,
				settings,
				ctx,
				currentPruningMessageEntries(ctx as BranchProviderContext),
				this.guardedAppendEntry(ctx as BranchProviderContext, pi, settings),
				{
					getSettings: this.getSettings,
					getBranchEntries: () =>
						currentPruningMessageEntries(ctx as BranchProviderContext),
				},
			),
		);
	}

	onSessionTree(ctx: BranchProviderContext): void {
		this.state.resetPending();
		const settings = this.getSettings();
		if (!isToolOutputPruningEnabled(settings)) {
			this.state.replaceFinalizedRecords([]);
			this.state.clearReconstructionResult();
			return;
		}

		const view = createCurrentSessionBranchView(ctx);
		const branchEntries = view.messageEntries();
		const currentBranchRecords = this.state
			.finalizedSnapshot()
			.filter((record) =>
				branchEntries.some((entry) =>
					recordMatchesBranchEntry(entry, record, settings),
				),
			);
		// Shared ancestors may survive a branch switch while branch-specific
		// records exist only in durable metadata. Validate the whole active branch
		// before exposing any records; a malformed entry invalidates all of them.
		const result = reconstructToolOutputRecordsFromBranch(view, settings);
		this.state.recordReconstructionResult(result);
		const records = result.ok
			? reconcileBranchRecords(
					result.records,
					currentBranchRecords,
					branchEntries,
					result.validatedShortRefs,
				)
			: [];
		this.state.replaceFinalizedRecords(records);
		if (result.ok) {
			this.state.advanceShortRefCounterFromRecords(
				records,
				result.maxValidatedShortRefNumber,
			);
		}
	}

	/** Retain only pending captures still present after a boundary commit. */
	onBoundaryCompaction(ctx: ExtensionContext): void {
		const pending = this.state.pendingSnapshot();
		this.onSessionTree(ctx as BranchProviderContext);
		const settings = this.getSettings();
		if (!isToolOutputPruningEnabled(settings)) return;
		const entries = ctx.sessionManager
			.buildSessionProjection()
			.entries.flatMap((projected) =>
				projected.messages.map((message) => ({
					type: "message" as const,
					id: projected.sourceEntry.id,
					message,
				})),
			);
		const records = pending.pendingRecords.flatMap((record) => {
			const matches = entries.filter((entry) => {
				const raw = ctx.sessionManager.getEntry(entry.id);
				return (
					raw?.type === "message" &&
					raw.message.role === "toolResult" &&
					entry.message.role === "toolResult" &&
					isDeepStrictEqual(raw.message.content, entry.message.content) &&
					(record.entryId === null || record.entryId === entry.id) &&
					recordMatchesBranchEntry(
						entry,
						{ ...record, entryId: entry.id },
						settings,
					)
				);
			});
			return matches.length === 1
				? [{ ...record, entryId: matches[0].id }]
				: [];
		});
		for (const batch of pending.pendingBatches) {
			const retained = records.filter((record) =>
				batch.recordIds.includes(record.recordId),
			);
			if (!retained.length) continue;
			this.state.addPendingBatch(
				{ ...batch, recordIds: retained.map((record) => record.recordId) },
				retained,
			);
		}
		this.state.advanceShortRefCounterFromRecords(records);
	}

	onSessionShutdown(): void {
		this.state.reset();
	}

	transformContext(
		messages: AgentMessage[],
		ctx: BranchProviderContext,
	): ApplyPruningResult | undefined {
		const settings = this.getSettings();
		if (
			!isToolOutputPruningEnabled(settings) ||
			this.state.finalizedRecords.length === 0
		)
			return undefined;
		return applyToolOutputPruning(
			messages,
			currentPruningMessageEntries(ctx),
			this.state,
			settings,
		);
	}

	buildStatusDetail(): PruningStatusDetail {
		return buildPruningStatusDetail({
			state: this.state,
			settings: this.getSettings(),
		});
	}

	async manualFlush(
		ctx: ExtensionContext,
		pi: AppendEntryPort,
	): Promise<FlushResult & { message: string }> {
		const branchCtx = ctx as BranchProviderContext;
		const settings = this.getSettings();
		return this.trackFlush(
			manualFlushPendingBatches({
				state: this.state,
				settings,
				ctx,
				branchEntries: currentPruningMessageEntries(branchCtx),
				pi: this.guardedAppendEntry(branchCtx, pi, settings),
				freshness: {
					getSettings: this.getSettings,
					getBranchEntries: () => currentPruningMessageEntries(branchCtx),
				},
			}),
		);
	}

	query(
		params: QueryToolOutputParams,
		ctx: BranchProviderContext,
	): QueryToolOutputResult {
		const settings = this.getSettings();
		if (!isToolOutputPruningEnabled(settings)) {
			throw new Error(
				"compact_plus_query_tool_output is inactive because tool-output pruning is not enabled.",
			);
		}

		return queryToolOutput(
			params,
			this.state,
			settings,
			currentPruningMessageEntries(ctx),
		);
	}
}
