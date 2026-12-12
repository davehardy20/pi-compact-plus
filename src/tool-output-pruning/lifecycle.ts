import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	getAssistantToolCallBlocks,
	isAssistantMessage,
} from "../pi-messages.js";
import { TOOL_PRUNE_SUMMARY_CUSTOM_TYPE } from "../types.js";
import { type CaptureBatchResult, captureBatch } from "./capture.js";
import { type IndexedBatch, indexToolResultsFromBranch } from "./indexer.js";
import { buildToolPruneSummaryData } from "./metadata.js";
import { isToolOutputPruningEnabled } from "./policy.js";
import {
	extractToolResultText,
	recordMatchesBranchEntry,
	type ToolOutputBranchEntry,
} from "./record-identity.js";
import { planSummaryRequests } from "./request-plan.js";
import type { ToolOutputPruningState } from "./state.js";
import {
	buildSummarizerPrompt,
	resolveSummarizerModel,
	SUMMARIZER_SYSTEM_PROMPT,
	type SummarizerContext,
	summarizeBatch,
} from "./summarizer.js";
import type { ToolOutputPruningSettings, ToolOutputRecord } from "./types.js";
import { MAX_PENDING_RECORDS } from "./types.js";

export interface FlushFreshness {
	getSettings?: () => ToolOutputPruningSettings;
	getBranchEntries?: () => ToolOutputBranchEntry[];
}

export interface FlushResult {
	ok: boolean;
	indexedCount: number;
	prunedCount: number;
	error?: string;
}

/**
 * Determine whether a message_end event should trigger a flush of pending batches.
 *
 * Requirements:
 * - Pruning must be effectively enabled.
 * - No auto-compaction may be in progress.
 * - No flush may already be in progress.
 * - There must be pending batches to flush.
 */
export function shouldFlushOnMessageEnd(
	state: ToolOutputPruningState,
	settings: ToolOutputPruningSettings,
	isCompacting: boolean,
): boolean {
	return state.canFlush(isToolOutputPruningEnabled(settings), isCompacting);
}

/**
 * Check that an assistant message is a final text response, not a tool-use,
 * error, or aborted message. V1 intentionally flushes only from this safe
 * agent-message boundary and does not perform late agent_end summarization.
 */
export function isFinalAssistantMessageForToolPrune(
	message: AgentMessage,
): boolean {
	if (!isAssistantMessage(message)) return false;

	const stopReason = (message as { stopReason?: string }).stopReason;
	if (
		stopReason === "toolUse" ||
		stopReason === "tool_use" ||
		stopReason === "error" ||
		stopReason === "aborted"
	) {
		return false;
	}

	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return true;
	return getAssistantToolCallBlocks(message).length === 0;
}

/**
 * Build summarizer inputs from pending records and the current branch.
 *
 * Looks up each pending record's original tool result text from the branch
 * by toolCallId. Returns `null` if any record is no longer in the branch or
 * if the total exceeds the pending-record limit, ensuring atomic all-record
 * summarization: either every pending record is summarized or none are.
 */
export function buildSummarizerInputs(
	pendingRecords: ToolOutputRecord[],
	branchEntries: ToolOutputBranchEntry[],
	settings: ToolOutputPruningSettings,
): import("./summarizer.js").SummarizerInput[] | null {
	const inputs: import("./summarizer.js").SummarizerInput[] = [];

	for (const record of pendingRecords) {
		const matches = branchEntries.filter((entry) =>
			recordMatchesBranchEntry(
				entry,
				{ ...record, entryId: entry.id },
				settings,
			),
		);
		if (matches.length !== 1) {
			return null;
		}

		const text = extractToolResultText(matches[0].message);
		inputs.push({
			recordId: record.recordId,
			shortRef: record.shortRef,
			toolCallId: record.toolCallId,
			toolName: record.toolName,
			text,
			isError: record.isError,
			argsPreview: record.argsPreview,
		});
	}

	if (inputs.length > MAX_PENDING_RECORDS) {
		return null;
	}
	return inputs;
}

/**
 * Atomically flush pending batches: summarize, index, and append session entries.
 *
 * If summarization fails or aborts, pending batches are cleared but records
 * are not finalized and no pruning occurs. On success, indexed batches are
 * reconciled with the branch and a summary entry is appended.
 */
export async function flushPendingBatches(
	state: ToolOutputPruningState,
	settings: ToolOutputPruningSettings,
	ctx: SummarizerContext,
	branchEntries: ToolOutputBranchEntry[],
	pi: { appendEntry: (customType: string, data?: unknown) => void },
	freshness: FlushFreshness = {},
): Promise<FlushResult> {
	if (!isToolOutputPruningEnabled(settings)) {
		return { ok: false, indexedCount: 0, prunedCount: 0, error: "not enabled" };
	}

	if (!state.beginFlush()) {
		return { ok: true, indexedCount: 0, prunedCount: 0 };
	}

	// Snapshot the full finalized array because indexing may trim/replace it before
	// a later appendEntry side effect fails. Length-only rollback can keep failed
	// records while dropping older finalized records.
	const generation = state.currentFlushGeneration;
	const pending = state.pendingSnapshot();
	const signal = ctx.signal
		? AbortSignal.any([ctx.signal, state.currentFlushSignal])
		: state.currentFlushSignal;
	const clearCaptured = () => {
		for (const batch of pending.pendingBatches)
			state.removePendingBatch(batch.batchId);
	};
	const superseded = (): FlushResult => ({
		ok: false,
		indexedCount: 0,
		prunedCount: 0,
		error: "flush superseded",
	});
	const finalizedRecordsBefore = state.finalizedSnapshot();
	let failurePhase = "summarization setup";

	try {
		const inputs = buildSummarizerInputs(
			pending.pendingRecords,
			branchEntries,
			settings,
		);

		if (inputs === null) {
			// Atomicity violation: not all pending records are resolvable or within limits
			state.recordSummaryError();
			clearCaptured();
			return {
				ok: false,
				indexedCount: 0,
				prunedCount: 0,
				error:
					"Not all pending records could be resolved for atomic summarization",
			};
		}

		const model = resolveSummarizerModel(settings, ctx).model;
		const settingsSnapshot = JSON.stringify(settings);
		const modelSnapshot = JSON.stringify(model);
		const plan = model
			? planSummaryRequests(inputs, {
					model,
					maxSummaryChars: settings.toolOutputSummaryMaxChars,
					systemPrompt: SUMMARIZER_SYSTEM_PROMPT,
					render: buildSummarizerPrompt,
				})
			: null;
		if (!plan) {
			state.recordSummaryError();
			clearCaptured();
			return {
				ok: false,
				indexedCount: 0,
				prunedCount: 0,
				error: "Complete pruning request plan cannot fit the bounded budget",
			};
		}
		let currentEntries = branchEntries;
		const isFresh = () => {
			if (
				!state.isCurrentFlush(generation) ||
				signal.aborted ||
				JSON.stringify(freshness.getSettings?.() ?? settings) !==
					settingsSnapshot ||
				JSON.stringify(resolveSummarizerModel(settings, ctx).model) !==
					modelSnapshot
			)
				return false;
			currentEntries = freshness.getBranchEntries?.() ?? branchEntries;
			const current = buildSummarizerInputs(
				pending.pendingRecords,
				currentEntries,
				settings,
			);
			return (
				!!current &&
				current.length === inputs.length &&
				current.every((input, index) => {
					const prior = inputs[index];
					return (
						input.recordId === prior.recordId &&
						input.shortRef === prior.shortRef &&
						input.toolCallId === prior.toolCallId &&
						input.toolName === prior.toolName &&
						input.text === prior.text &&
						input.isError === prior.isError &&
						input.argsPreview === prior.argsPreview
					);
				})
			);
		};
		const result = { summaries: new Map<string, string>(), totalChars: 0 };
		for (const chunk of plan) {
			if (!isFresh()) {
				if (!state.isCurrentFlush(generation)) return superseded();
				clearCaptured();
				return {
					ok: false,
					indexedCount: 0,
					prunedCount: 0,
					error: "Pruning inputs changed or summarization aborted",
				};
			}
			const summarized = await summarizeBatch(chunk.inputs, settings, ctx, {
				signal,
			});
			if (!state.isCurrentFlush(generation)) return superseded();
			if (!summarized.ok || !isFresh()) {
				state.recordSummaryError();
				clearCaptured();
				return {
					ok: false,
					indexedCount: 0,
					prunedCount: 0,
					error: summarized.ok
						? "Pruning inputs changed or summarization aborted"
						: summarized.error,
				};
			}
			for (const [id, summary] of summarized.summaries)
				result.summaries.set(id, summary);
			result.totalChars += summarized.totalChars;
		}
		if (
			!isFresh() ||
			result.summaries.size !== inputs.length ||
			inputs.some((input) => !result.summaries.get(input.recordId)?.trim())
		) {
			clearCaptured();
			return {
				ok: false,
				indexedCount: 0,
				prunedCount: 0,
				error: "Pruning inputs changed before publication",
			};
		}

		// Keep unexpected setup failures distinct from indexing/write failures,
		// without echoing exception text from the model registry or filesystem.
		failurePhase = "pruning metadata persistence";
		// Build indexed batches from pending state
		const indexedBatches: IndexedBatch[] = pending.pendingBatches
			.map((batch) => {
				const records = pending.pendingRecords.filter((r) =>
					batch.recordIds.includes(r.recordId),
				);
				const summaries = new Map<string, string>();
				for (const record of records) {
					const summary = result.summaries.get(record.recordId);
					if (summary !== undefined) {
						summaries.set(record.recordId, summary);
					}
				}
				return { batch, records, summaries };
			})
			.filter((ib) => ib.records.length > 0);

		const indexedRecordIds = new Set(
			indexedBatches.flatMap((indexed) =>
				indexed.records.map((record) => record.recordId),
			),
		);
		indexToolResultsFromBranch(currentEntries, indexedBatches, state, settings);
		const finalizedRecords = state.finalizedSnapshot();
		const finalizedRecordsForMetadata = finalizedRecords.filter((record) =>
			indexedRecordIds.has(record.recordId),
		);

		// Append a compact summary entry for observability/recovery. The legacy
		// top-level fields are preserved for status/history compatibility; bounded
		// metadata is included separately for branch-safe reconstruction.
		pi.appendEntry(
			TOOL_PRUNE_SUMMARY_CUSTOM_TYPE,
			buildToolPruneSummaryData({
				allRecords: finalizedRecords,
				metadataRecords: finalizedRecordsForMetadata,
				settings,
				summaryChars: result.totalChars,
				timestamp: Date.now(),
			}),
		);

		state.recordSummarySuccess();
		clearCaptured();

		return {
			ok: true,
			indexedCount: finalizedRecords.length,
			prunedCount: 0,
		};
	} catch {
		if (!state.isCurrentFlush(generation)) return superseded();
		// Roll back any partially finalized records to preserve atomicity.
		state.replaceFinalizedRecords(finalizedRecordsBefore);
		state.recordSummaryError();
		clearCaptured();
		return {
			ok: false,
			indexedCount: 0,
			prunedCount: 0,
			error: `flush error: ${failurePhase} failed`,
		};
	} finally {
		state.endFlush(generation);
	}
}

/**
 * Capture a batch of tool results from a turn_end event into pending state.
 *
 * Returns the capture result so callers can observe what was captured.
 */
export function captureTurnEndBatch(
	assistantMessage: AgentMessage,
	toolResults: AgentMessage[],
	turnIndex: number,
	timestamp: number,
	settings: ToolOutputPruningSettings,
	state: ToolOutputPruningState,
): CaptureBatchResult | null {
	if (!isToolOutputPruningEnabled(settings)) return null;

	const result = captureBatch(
		assistantMessage,
		toolResults,
		turnIndex,
		timestamp,
		settings,
		state,
	);

	if (result) {
		state.addPendingBatch(result.batch, result.records);
	}

	return result;
}
