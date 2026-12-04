import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CompactionCoordinator } from "./compaction-coordinator.js";
import {
	captureModelSnapshot,
	modelMatchesSnapshot,
} from "./compaction-freshness.js";
import {
	compactionVerdictFromReason,
	isCompactionVerdict,
} from "./compaction-verdict.js";
import { reorderForPositioning } from "./focus-echo/index.js";
import { loadTelemetryWithDiagnostics } from "./persist.js";
import { buildBranchInstructions } from "./prompts.js";
import { createSessionBranchView } from "./session-branch-view.js";
import { extractCurrentFocusFromBranch } from "./session-evidence.js";
import type { CompactionState } from "./state.js";
import type { ToolOutputPruningCoordinator } from "./tool-output-pruning/coordinator.js";
import { TOOL_PRUNE_SUMMARY_CUSTOM_TYPE } from "./types.js";

export interface CompactPlusEventRegistryOptions {
	state: CompactionState;
	toolOutputPruning: ToolOutputPruningCoordinator;
	compactionCoordinator: CompactionCoordinator;
	persistTelemetrySnapshot: () => Promise<void>;
	waitForTelemetryPersistence?: () => Promise<void>;
}

export function registerCompactPlusEventHandlers(
	pi: ExtensionAPI,
	{
		state,
		toolOutputPruning,
		compactionCoordinator,
		persistTelemetrySnapshot,
		waitForTelemetryPersistence,
	}: CompactPlusEventRegistryOptions,
): void {
	let candidateGeneration = 0;
	const invalidateAutoCandidate = () => {
		candidateGeneration++;
		state.pendingAutoCompactTurnIndex = null;
	};

	pi.on("session_before_switch", invalidateAutoCandidate);
	pi.on("session_before_fork", invalidateAutoCandidate);

	pi.on("session_start", async (_event, ctx) => {
		invalidateAutoCandidate();
		// Fence old compaction callbacks before the first await; a callback can
		// otherwise queue a late save during the drain/load window.
		state.invalidateCompactionCallbacks();
		await waitForTelemetryPersistence?.();
		const result = await loadTelemetryWithDiagnostics();
		state.reset();
		compactionCoordinator.resetOverflowState();
		state.recordTelemetryPersistenceIssue(result.issue);
		const persisted = result.telemetry;
		if (persisted) {
			state.lastCompactTime = persisted.lastCompactTime;
			state.lastCompactTokens = persisted.lastCompactTokens;
			state.lastCompaction = persisted.lastCompaction;
			// The persisted prose is untrusted input at a boundary: map it to a verdict, guard
			// the shape, then hand it to the coordinator, which stays the only writer. A record
			// with no reason restores no verdict, because inventing `accepted` would claim a
			// decision the telemetry never made.
			const persistedReason = persisted.lastFallbackReason;
			const restoredVerdict =
				persistedReason === null
					? null
					: compactionVerdictFromReason(persistedReason);
			if (isCompactionVerdict(restoredVerdict)) {
				compactionCoordinator.restoreVerdict(restoredVerdict);
			} else if (persistedReason !== null) {
				// A persisted reason the guard cannot describe is dropped rather than guessed at,
				// and the drop is recorded so it is visible in status output instead of silent.
				state.recordTelemetryPersistenceIssue({
					operation: "load",
					code: "invalid-schema",
					path: result.path,
					message:
						"lastFallbackReason: persisted reason did not match a verdict shape",
					timestamp: Date.now(),
				});
			}
			state.lastInjectedEcho = persisted.lastInjectedEcho;
			state.lastModelKey = persisted.lastModelKey;
		}
		toolOutputPruning.onSessionStart(ctx);
	});

	pi.on("agent_start", async (_event, _ctx) => {
		invalidateAutoCandidate();
		// Pi restarts turnIndex at zero for every run. Scope the same-turn
		// suppression to this run, not the entire session.
		state.lastCompactTurnIndex = -1;
		toolOutputPruning.onAgentStart();
	});

	const confirmBoundary = async (
		ctx: Parameters<CompactionCoordinator["confirmBoundaryCompaction"]>[0],
	) => {
		if (await compactionCoordinator.confirmBoundaryCompaction(ctx)) {
			toolOutputPruning.onBoundaryCompaction(ctx);
		}
	};

	pi.on("turn_start", async (_event, ctx) => {
		invalidateAutoCandidate();
		await confirmBoundary(ctx);
	});

	pi.on("turn_end", async (event, ctx) => {
		invalidateAutoCandidate();
		toolOutputPruning.onTurnEnd({
			message: event.message,
			toolResults: event.toolResults as AgentMessage[],
			turnIndex: event.turnIndex,
		});

		// turn_end follows tool execution, but the agent may still have another
		// turn. Only the final successful assistant turn is eligible at idle.
		state.pendingAutoCompactTurnIndex =
			event.message.role === "assistant" && event.message.stopReason === "stop"
				? event.turnIndex
				: null;
		return compactionCoordinator.maybeAutoCompactAtBoundary(event, ctx);
	});

	pi.on("message_end", async (event, ctx) => {
		if (event.message.role !== "assistant") return;

		// Flush pending tool-output batches for a completed assistant response.
		await toolOutputPruning.onMessageEnd(event, ctx, pi, {
			isCompacting: state.isCompacting,
		});
	});

	pi.on("agent_settled", async (event, ctx) => {
		await confirmBoundary(ctx);
		// Pi emits this only after the run's tools, retries, and queued messages
		// have settled. Never call ctx.compact() inside message_end/turn_end: it
		// aborts the active run and can discard or replay tool results.
		const turnIndex = state.pendingAutoCompactTurnIndex;
		state.pendingAutoCompactTurnIndex = null;
		if (turnIndex === null || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		// New SDK capability is optional at the released-host boundary. The SDK
		// owns waiting, permanent input supersession and the atomic native claim.
		const supported = event as typeof event & {
			compactWhenReady?: (
				ready: Promise<void>,
				prepare: () => ReturnType<CompactionCoordinator["prepareAutoCompact"]>,
			) => void;
		};
		if (typeof supported.compactWhenReady === "function") {
			const pending = toolOutputPruning.hasPendingFlush();
			const flush = pending
				? toolOutputPruning.waitForPendingFlush()
				: undefined;
			if (pending && !flush) return;
			const generation = candidateGeneration;
			const epoch = state.currentCompactionEpoch;
			const sessionId = ctx.sessionManager.getSessionId();
			const model = captureModelSnapshot(ctx.model);
			const branchIds = ctx.sessionManager.getBranch().map((entry) => entry.id);
			supported.compactWhenReady(
				flush ? flush.then(() => undefined) : Promise.resolve(),
				() => {
					if (
						candidateGeneration !== generation ||
						state.currentCompactionEpoch !== epoch ||
						ctx.sessionManager.getSessionId() !== sessionId ||
						ctx.signal?.aborted ||
						!modelMatchesSnapshot(model, ctx.model) ||
						!ctx.isIdle() ||
						ctx.hasPendingMessages() ||
						toolOutputPruning.hasPendingFlush()
					)
						return undefined;
					const branch = ctx.sessionManager.getBranch();
					if (
						branch.length < branchIds.length ||
						branchIds.some((id, index) => branch[index]?.id !== id) ||
						branch
							.slice(branchIds.length)
							.some(
								(entry) =>
									entry.type !== "custom" ||
									entry.customType !== TOOL_PRUNE_SUMMARY_CUSTOM_TYPE,
							)
					)
						return undefined;
					return compactionCoordinator.prepareAutoCompact(
						ctx,
						"turn_end",
						turnIndex,
					);
				},
			);
			return;
		}
		// Unsupported hosts drop overlapping candidates without retaining context.
		if (toolOutputPruning.hasPendingFlush()) return;
		await compactionCoordinator.maybeAutoCompact(ctx, "turn_end", turnIndex);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		// A manual or native compaction supersedes any queued auto candidate.
		invalidateAutoCandidate();
		await confirmBoundary(ctx);
		return compactionCoordinator.onSessionBeforeCompact(event, ctx);
	});

	pi.on("session_compact", async (event, ctx) => {
		invalidateAutoCandidate();
		await compactionCoordinator.onSessionCompact(event, ctx);
	});

	pi.on("session_before_tree", async (event, _ctx) => {
		invalidateAutoCandidate();
		const branchView = createSessionBranchView(
			event.preparation.entriesToSummarize,
		);
		const focus =
			branchView.messages().length > 0
				? extractCurrentFocusFromBranch(branchView)
				: undefined;

		return {
			customInstructions: buildBranchInstructions(focus),
			replaceInstructions: true,
		};
	});

	pi.on("session_tree", async (_event, ctx) => {
		invalidateAutoCandidate();
		toolOutputPruning.onSessionTree(ctx);
	});

	pi.on("session_shutdown", async (_event, _ctx) => {
		invalidateAutoCandidate();
		state.invalidateCompactionCallbacks();
		await waitForTelemetryPersistence?.();
		toolOutputPruning.onSessionShutdown();
	});

	pi.on("context", async (event, ctx) => {
		const pruningResult = toolOutputPruning.transformContext(
			event.messages,
			ctx,
		);
		const messagesAfterPruning = pruningResult?.messages ?? event.messages;

		const reorderResult = reorderForPositioning(
			messagesAfterPruning,
			state.echoInjected,
		);

		if (reorderResult) {
			state.lastInjectedEcho = reorderResult.echoText;
			state.echoInjected = true;
			await persistTelemetrySnapshot();
			return { messages: reorderResult.messages };
		}

		if (pruningResult) {
			return { messages: pruningResult.messages };
		}

		return undefined;
	});

	pi.on("model_select", async (event, ctx) => {
		const previousModelKey = state.lastModelKey;
		compactionCoordinator.onModelSelect(event);
		// Only a change from a known model resets model-scoped pruning state.
		// Recover the branch before the next context transform or query.
		if (previousModelKey !== null && state.lastModelKey !== previousModelKey) {
			toolOutputPruning.onSessionTree(ctx);
		}
	});
}
