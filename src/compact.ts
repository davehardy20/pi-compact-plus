import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	CompactionResult,
	ExtensionContext,
	ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import { compact } from "@earendil-works/pi-coding-agent";
import { classifyMessages } from "./classify.js";
import {
	captureModelSnapshot,
	type FreshnessFailure,
	modelMatchesSnapshot,
} from "./compaction-freshness.js";
import { prepareBudgetedCompactionFocus } from "./compaction-intent.js";
import { captureCompactionRecovery } from "./compaction-recovery.js";
import type {
	CompactionTiming,
	CompactionTimingRecorder,
} from "./compaction-timing.js";
import type { CompactionRuntimeCompatibility } from "./compatibility.js";
import {
	getAssistantIdBearingToolCallBlocks,
	getToolCallId,
} from "./pi-messages.js";
import { buildSummaryInstructions } from "./prompts.js";
import {
	classifySummarizationFailure,
	SUMMARIZATION_CONTEXT_OVERFLOW_REASON,
	SUMMARIZATION_EVIDENCE_TRIMMED_REASON,
	SUMMARIZATION_INTENT_EVIDENCE_REASON,
	SUMMARIZATION_OUTPUT_CAP_REASON,
	summarizationFailureReason,
} from "./summarization-overflow.js";
import {
	CRITICAL_HEADINGS,
	FENCED_EXAMPLE_OMISSION,
	isSubstantiveCriticalLine,
	MAX_VALID_SUMMARY_TOKENS,
	parseSummaryFenceMarker,
	STRUCTURED_SUMMARY_HEADINGS,
	STRUCTURED_SUMMARY_TITLE,
	SUMMARY_CHARS_PER_TOKEN,
	validateStructuredSummary,
} from "./summary-schema.js";
import type { CompactionMode, CurrentFocus } from "./types.js";

export interface CompactionAttemptResult {
	timing?: CompactionTiming;
	result: CompactionResult | undefined;
	fallbackReason: string | null;
	/** Decline stale or oversized custom work; never fall back using this cut. */
	cancel?: true;
	freshnessFailure?: FreshnessFailure;
	/**
	 * The summarization request itself could not fit the model context window.
	 * Retrying the same cut through any other path would fail identically.
	 */
	requestOverflow?: true;
	/**
	 * The provider itself rejected the summarization request, so the overflow is proven
	 * rather than estimated. Re-sending this cut through any path fails identically.
	 */
	providerConfirmed?: true;
	/** Retained turns dropped from the front so the request could fit. A trimmed attempt is
	 * a compaction that succeeded with a smaller payload, so the count is named in the UI
	 * notice rather than reported only as a reason string. */
	evidenceTrimmedTurns?: number;
	/** Recovery results are complete checkpoints; partials must never escape. */
	recoveryAttempted?: true;
	recoveryRequests?: number;
	classifiedCounts?: {
		critical: number;
		contextual: number;
		ephemeral: number;
	};
}

function classifyCounts(classified: {
	critical: AgentMessage[];
	contextual: AgentMessage[];
	ephemeral: AgentMessage[];
}): { critical: number; contextual: number; ephemeral: number } {
	return {
		critical: classified.critical.length,
		contextual: classified.contextual.length,
		ephemeral: classified.ephemeral.length,
	};
}

interface ValidationResult {
	valid: boolean;
	reason?: string;
}

const TARGET_NORMALIZED_SUMMARY_TOKENS = 3200;
const MAX_PREVIOUS_SUMMARY_TOKENS = 1600;
const TARGET_PREVIOUS_SUMMARY_TOKENS = 1200;
const MAX_SUMMARY_LINE_CHARS = 240;
const CRITICAL_HEADING_SET = new Set<string>(CRITICAL_HEADINGS);
const SECTION_BODY_LINE_LIMITS = new Map<string, number>(
	STRUCTURED_SUMMARY_HEADINGS.map(
		(heading, index) =>
			[heading, [4, 8, 14, 8, 10, 12, 10, 8, 8, 8, 4, 6, 8][index]] as const,
	),
);

function estimateSummaryTokens(text: string): number {
	return text.length / SUMMARY_CHARS_PER_TOKEN;
}

function truncateLine(line: string, maxChars = MAX_SUMMARY_LINE_CHARS): string {
	if (line.length <= maxChars) return line;
	return `${line.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function truncateAtBoundary(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text.trimEnd();
	const slice = text.slice(0, maxChars);
	const newlineIdx = slice.lastIndexOf("\n");
	if (newlineIdx > maxChars * 0.6) {
		return `${slice.slice(0, newlineIdx).trimEnd()}\n…`;
	}
	return `${slice.trimEnd()}…`;
}

interface SummarySection {
	heading: string;
	body: string[];
}

/** Oversized structured summaries drop fenced examples atomically, not mid-fence. */
function omitFencedExamples(lines: string[]): string[] {
	const retained: string[] = [];
	let fence: "`" | "~" | undefined;
	let fenceLength = 0;
	let currentHeading: string | undefined;
	for (const line of lines) {
		if (!fence && /^##\s+/.test(line)) currentHeading = line.trimEnd();
		const marker = parseSummaryFenceMarker(line);
		if (marker && !fence) {
			fence = marker.kind;
			fenceLength = marker.length;
			// Never spend a critical section's line budget on a placeholder.
			if (!currentHeading || !CRITICAL_HEADING_SET.has(currentHeading)) {
				retained.push(FENCED_EXAMPLE_OMISSION);
			}
			continue;
		}
		if (
			marker &&
			fence === marker.kind &&
			marker.length >= fenceLength &&
			marker.canClose
		) {
			fence = undefined;
			continue;
		}
		if (!fence) retained.push(line);
	}
	return retained;
}

function renderSummarySectionBody(
	section: SummarySection,
	multiplier: number,
): string[] {
	const bodyLimit = Math.max(
		2,
		Math.floor(
			(SECTION_BODY_LINE_LIMITS.get(section.heading) ?? 6) * multiplier,
		),
	);
	const critical = CRITICAL_HEADING_SET.has(section.heading);
	const isNonSubstantiveCritical = (line: string): boolean =>
		critical && line.trim().length > 0 && !isSubstantiveCriticalLine(line);
	const realLineCount = section.body.filter(
		(line) =>
			line.trim().length > 0 &&
			line.trim() !== FENCED_EXAMPLE_OMISSION &&
			!isNonSubstantiveCritical(line),
	).length;
	// Decorative blanks and an informational marker never displace real lines.
	let blankSlots = Math.max(0, bodyLimit - realLineCount);
	const body: string[] = [];
	let realLinesIncluded = 0;
	let pendingBlank = false;
	let markerIncluded = false;

	for (const rawLine of section.body) {
		if (isNonSubstantiveCritical(rawLine)) continue;
		const isMarker = rawLine.trim() === FENCED_EXAMPLE_OMISSION;
		if (isMarker) {
			if (markerIncluded) continue;
			markerIncluded = true;
			pendingBlank = false;
			body.push(FENCED_EXAMPLE_OMISSION);
			continue;
		}
		const line = truncateLine(rawLine.trimEnd());
		if (line.length === 0) {
			pendingBlank = body.length > 0 && body.at(-1) !== FENCED_EXAMPLE_OMISSION;
			continue;
		}
		if (realLinesIncluded >= bodyLimit) break;
		if (pendingBlank && blankSlots > 0) {
			body.push("");
			blankSlots--;
		}
		pendingBlank = false;
		body.push(line);
		realLinesIncluded++;
	}

	return body;
}

function renderSummarySection(
	section: SummarySection,
	multiplier: number,
): string {
	return [
		section.heading,
		...renderSummarySectionBody(section, multiplier),
	].join("\n");
}

function normalizeStructuredSummary(
	summary: string,
	maxTokens: number,
	targetTokens: number,
): string {
	if (estimateSummaryTokens(summary) <= maxTokens) {
		return summary.trimEnd();
	}

	const normalized = summary.replace(/\r/g, "").trim();
	const title = normalized.startsWith(`${STRUCTURED_SUMMARY_TITLE}\n`)
		? `${STRUCTURED_SUMMARY_TITLE}\n\n`
		: "";
	const lines = title
		? omitFencedExamples(normalized.split("\n"))
		: normalized.split("\n");
	const sections: SummarySection[] = [];
	let current: SummarySection | null = null;

	for (const line of lines) {
		if (/^##\s+/.test(line)) {
			current = { heading: line.trimEnd(), body: [] };
			sections.push(current);
			continue;
		}
		if (!current) continue;
		current.body.push(line);
	}

	if (sections.length === 0) {
		return truncateAtBoundary(
			normalized,
			targetTokens * SUMMARY_CHARS_PER_TOKEN,
		);
	}

	const rebuild = (multiplier: number): string =>
		title +
		sections
			.map((section) => renderSummarySection(section, multiplier))
			.join("\n\n");

	for (const multiplier of [1, 0.75, 0.5, 0.35]) {
		const candidate = rebuild(multiplier);
		if (estimateSummaryTokens(candidate) <= targetTokens) {
			return candidate;
		}
	}

	const minimal = rebuild(0.25);
	return title
		? minimal
		: truncateAtBoundary(minimal, targetTokens * SUMMARY_CHARS_PER_TOKEN);
}

function normalizePreviousSummary(
	previousSummary?: string,
): string | undefined {
	if (!previousSummary) return previousSummary;
	return normalizeStructuredSummary(
		previousSummary,
		MAX_PREVIOUS_SUMMARY_TOKENS,
		TARGET_PREVIOUS_SUMMARY_TOKENS,
	);
}

/** Older Pi helpers serialize thinking that providers may omit from live context.
 * Remove it only from summary copies, before both budget measurement and sending.
 * Visible text and tool evidence stay intact; session messages are never mutated. */
function omitAssistantThinking(messages: AgentMessage[] = []): AgentMessage[] {
	return messages.map((message) => {
		if (
			message.role !== "assistant" ||
			!message.content.some((block) => block.type === "thinking")
		) {
			return message;
		}
		return {
			...message,
			content: message.content.filter((block) => block.type !== "thinking"),
		};
	});
}

export function normalizeCompactionPreparation(
	preparation: Parameters<typeof compact>[0],
): Parameters<typeof compact>[0] {
	return {
		...preparation,
		messagesToSummarize: omitAssistantThinking(preparation.messagesToSummarize),
		turnPrefixMessages: omitAssistantThinking(preparation.turnPrefixMessages),
		previousSummary: normalizePreviousSummary(preparation.previousSummary),
	};
}

function normalizeCompactionResult(result: CompactionResult): CompactionResult {
	const summary = result.summary ?? "";
	const normalizedSummary = normalizeStructuredSummary(
		summary,
		MAX_VALID_SUMMARY_TOKENS,
		TARGET_NORMALIZED_SUMMARY_TOKENS,
	);
	if (normalizedSummary === summary) return result;
	return {
		...result,
		summary: normalizedSummary,
	};
}

/** Enforce the same full schema before and after lossy normalization. */
function validateCompactionResult(result: CompactionResult): ValidationResult {
	const summary = result.summary ?? "";
	if (summary.length === 0) {
		return { valid: false, reason: "summary is empty" };
	}
	const structure = validateStructuredSummary(summary);
	if (!structure.valid) return structure;
	const estimatedTokens = estimateSummaryTokens(summary);
	if (estimatedTokens > MAX_VALID_SUMMARY_TOKENS) {
		return {
			valid: false,
			reason: `summary too large (~${Math.round(estimatedTokens)} tokens)`,
		};
	}
	return { valid: true };
}

type ToolPairIndex = {
	callById: Map<string, AgentMessage>;
	resultById: Map<string, AgentMessage>;
};

function indexToolPairs(original: AgentMessage[]): ToolPairIndex {
	const callById = new Map<string, AgentMessage>();
	const resultById = new Map<string, AgentMessage>();

	for (const message of original) {
		for (const block of getAssistantIdBearingToolCallBlocks(message)) {
			callById.set(block.id, message);
		}
		if (message.role !== "toolResult") continue;

		const id = getToolCallId(message);
		if (id) resultById.set(id, message);
	}

	return { callById, resultById };
}

function findToolPairCounterparts(
	message: AgentMessage,
	index: ToolPairIndex,
): AgentMessage[] {
	const counterparts: AgentMessage[] = [];

	for (const block of getAssistantIdBearingToolCallBlocks(message)) {
		const result = index.resultById.get(block.id);
		if (result) counterparts.push(result);
	}

	if (message.role === "toolResult") {
		const id = getToolCallId(message);
		const call = id ? index.callById.get(id) : undefined;
		if (call) counterparts.push(call);
	}

	return counterparts;
}

/**
 * Ensure tool call/result pairs remain atomic after pruning.
 * If a toolResult is kept but its matching assistant toolCall was pruned
 * (or vice versa), restore the missing message from the original list.
 */
function restoreToolPairs(
	pruned: AgentMessage[],
	original: AgentMessage[],
): AgentMessage[] {
	const index = indexToolPairs(original);
	const restored = new Set<AgentMessage>(pruned);

	for (const message of pruned) {
		for (const counterpart of findToolPairCounterparts(message, index)) {
			restored.add(counterpart);
		}
	}

	// Preserve original order
	return original.filter((message) => restored.has(message));
}

export const __test__ = { normalizeStructuredSummary, restoreToolPairs };

type CompactionPreparation = Parameters<typeof compact>[0];

interface PreparedCompactionContext {
	preparation: CompactionPreparation;
	focusSource: AgentMessage[];
	customInstructions: string;
}

interface CompactionIntent {
	timing?: CompactionTimingRecorder;
	focus?: CurrentFocus;
	projected?: AgentMessage[];
	customInstructions?: string;
	/** Rechecked after every await before auth, provider work, or acceptance. */
	isCurrent?: () => boolean;
	/**
	 * Relaxed recheck for after the summary request has returned. Queued input is
	 * delivered past the retained cut regardless, so it must not discard a draft the
	 * provider has already summarised. Falls back to isCurrent when absent.
	 */
	postSummaryIsCurrent?: () => boolean;
	/** Internal opt-in; requires lifecycle freshness supplied by the caller. */
	enableRecovery?: true;
}

function getCompactionFocusSource(
	preparation: CompactionPreparation,
): AgentMessage[] {
	return preparation.isSplitTurn
		? [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]
		: preparation.messagesToSummarize;
}

function retainHardModeMessages(
	messages: AgentMessage[],
	mode: CompactionMode,
): AgentMessage[] {
	const classified = classifyMessages(messages, mode);
	return restoreToolPairs(
		[...classified.critical, ...classified.contextual],
		messages,
	);
}

function retainHardModePrefix(
	preparation: CompactionPreparation,
	mode: CompactionMode,
): AgentMessage[] {
	const original = preparation.turnPrefixMessages;
	if (!preparation.isSplitTurn || original.length === 0) return original;

	const pruned = retainHardModeMessages(original, mode);
	// The prefix may contain the only useful clue about the interrupted turn.
	return pruned.length > 0 ? pruned : original;
}

function applyHardModePruning(
	preparation: CompactionPreparation,
	mode: CompactionMode,
): CompactionPreparation {
	if (mode !== "hard") return preparation;
	return {
		...preparation,
		messagesToSummarize: retainHardModeMessages(
			preparation.messagesToSummarize,
			mode,
		),
		turnPrefixMessages: retainHardModePrefix(preparation, mode),
	};
}

export function prepareCompactionIntent(
	preparation: CompactionPreparation,
	mode: CompactionMode,
): CompactionPreparation {
	return applyHardModePruning(
		normalizeCompactionPreparation(preparation),
		mode,
	);
}

function createCompactArguments(args: {
	preparation: CompactionPreparation;
	instructions: string;
	model: unknown;
	auth: {
		apiKey?: string;
		headers?: Record<string, string | null>;
		baseUrl?: string;
		env?: Record<string, string>;
	};
	compatibility: CompactionRuntimeCompatibility;
	signal?: AbortSignal;
}): unknown[] {
	const compactArgs: unknown[] = [
		args.preparation,
		args.auth.baseUrl
			? { ...(args.model as object), baseUrl: args.auth.baseUrl }
			: args.model,
		args.auth.apiKey,
		args.auth.headers
			? Object.fromEntries(
					Object.entries(args.auth.headers).filter(
						(entry): entry is [string, string] => typeof entry[1] === "string",
					),
				)
			: undefined,
		args.instructions,
		args.signal,
	];

	if (args.compatibility.helperSupportsThinkingLevel) {
		compactArgs.push(args.compatibility.thinkingLevel ?? undefined);
	}
	if (args.compatibility.helperSupportsStreamFn) {
		compactArgs.push(args.compatibility.streamFn);
		compactArgs.push(args.auth.env);
	}
	return compactArgs;
}

function getCompactionClassifiedCounts(
	prepared: PreparedCompactionContext,
	mode: CompactionMode,
): NonNullable<CompactionAttemptResult["classifiedCounts"]> {
	const messages =
		mode === "hard"
			? prepared.preparation.messagesToSummarize
			: prepared.focusSource;
	return classifyCounts(classifyMessages(messages, mode));
}

function finalizeCompactionAttempt(
	result: CompactionResult | undefined,
	classifiedCounts?: CompactionAttemptResult["classifiedCounts"],
	evidenceNote?: string | null,
	trimmedTurns?: number,
): CompactionAttemptResult {
	const counts = classifiedCounts ? { classifiedCounts } : {};
	if (!result) {
		return {
			result: undefined,
			fallbackReason: "compact returned undefined",
			...counts,
		};
	}

	const initialValidation = result.summary
		? validateStructuredSummary(result.summary)
		: { valid: false as const, reason: "summary is empty" };
	if (!initialValidation.valid) {
		return {
			result: undefined,
			fallbackReason: `compaction summary invalid: ${initialValidation.reason}`,
			...counts,
		};
	}
	const normalizedResult = normalizeCompactionResult(result);
	const validation = validateCompactionResult(normalizedResult);
	if (!validation.valid) {
		return {
			result: undefined,
			fallbackReason: `compaction summary invalid: ${validation.reason}`,
			...counts,
		};
	}
	return {
		result: normalizedResult,
		fallbackReason: evidenceNote ?? null,
		...counts,
		...(trimmedTurns === undefined
			? {}
			: { evidenceTrimmedTurns: trimmedTurns }),
	};
}

function authUnavailableResult(): CompactionAttemptResult {
	return { result: undefined, fallbackReason: "auth unavailable" };
}

function selectCompactionSignal(
	signal: AbortSignal | undefined,
	contextSignal: AbortSignal | undefined,
): AbortSignal | undefined {
	if (signal && contextSignal && signal !== contextSignal) {
		return AbortSignal.any([signal, contextSignal]);
	}
	return signal ?? contextSignal;
}

function compactErrorResult(): CompactionAttemptResult {
	return {
		result: undefined,
		fallbackReason: "compact error: provider request failed",
	};
}

function classifyRequestError(error: unknown): CompactionAttemptResult {
	const reason = summarizationFailureReason(
		classifySummarizationFailure(error),
	);
	return reason
		? {
				result: undefined,
				fallbackReason: reason,
				requestOverflow: true,
				providerConfirmed: true,
			}
		: compactErrorResult();
}

export async function runCustomCompaction(
	preparation: CompactionPreparation,
	mode: CompactionMode,
	ctx: ExtensionContext,
	compatibility: CompactionRuntimeCompatibility,
	signal?: AbortSignal,
	intent?: CompactionIntent,
): Promise<CompactionAttemptResult> {
	const result = await executeCustomCompaction(
		preparation,
		mode,
		ctx,
		compatibility,
		signal,
		intent,
	);
	if (!intent?.timing) return result;
	const generation = result.result
		? "draft-ready"
		: result.fallbackReason === "compaction aborted" || result.cancel
			? "cancelled"
			: result.requestOverflow
				? "declined"
				: "failed";
	return { ...result, timing: intent.timing.finish(generation) };
}

async function executeCustomCompaction(
	preparation: CompactionPreparation,
	mode: CompactionMode,
	ctx: ExtensionContext,
	compatibility: CompactionRuntimeCompatibility,
	signal?: AbortSignal,
	intent?: CompactionIntent,
): Promise<CompactionAttemptResult> {
	const requestSignal = selectCompactionSignal(signal, ctx.signal);
	const timing = intent?.timing;
	const originalStream = compatibility.streamFn;
	const measuredCompatibility =
		timing && originalStream
			? {
					...compatibility,
					streamFn: (
						...args: Parameters<NonNullable<typeof compatibility.streamFn>>
					) => {
						timing.streamCalls++;
						return originalStream(...args);
					},
				}
			: compatibility;
	try {
		const model = ctx.model;
		if (!model) {
			return { result: undefined, fallbackReason: "model unavailable" };
		}

		const modelSnapshot = captureModelSnapshot(model);
		let freshnessFailure: FreshnessFailure | undefined;
		const fresh = (afterSummary: boolean): boolean => {
			let check: FreshnessFailure["check"] | undefined;
			try {
				const checkContext = afterSummary
					? (intent?.postSummaryIsCurrent ?? intent?.isCurrent)
					: intent?.isCurrent;
				if (!modelMatchesSnapshot(modelSnapshot, ctx.model)) check = "model";
				else if (checkContext && !checkContext()) check = "context";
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
		const isCurrent = (): boolean => fresh(false);
		const cancelled = (
			afterSummary = false,
		): CompactionAttemptResult | undefined => {
			if (requestSignal?.aborted) {
				return { result: undefined, fallbackReason: "compaction aborted" };
			}
			if (!fresh(afterSummary)) {
				return {
					result: undefined,
					fallbackReason: "compaction context changed",
					cancel: true,
					freshnessFailure,
				};
			}
			return undefined;
		};
		const beforeBudget = cancelled();
		if (beforeBudget) return beforeBudget;
		const thinkingLevel = compatibility.helperSupportsThinkingLevel
			? (compatibility.thinkingLevel ?? undefined)
			: undefined;
		const compactRunner = compact as unknown as (
			...args: unknown[]
		) => Promise<CompactionResult | undefined>;
		const dispatch = async (
			payload: CompactionPreparation,
			instructions: string,
		): Promise<CompactionAttemptResult> => {
			const beforeAuth = cancelled();
			if (beforeAuth) return beforeAuth;
			const registry = ctx.modelRegistry as ModelRegistry;
			// Registry streams resolve auth at request time. Don't override it.
			const auth: Awaited<ReturnType<ModelRegistry["getApiKeyAndHeaders"]>> =
				compatibility.streamRoute === "registry"
					? { ok: true }
					: timing
						? await timing.measure("auth", () =>
								registry.getApiKeyAndHeaders(model),
							)
						: await registry.getApiKeyAndHeaders(model);
			const afterAuth = cancelled();
			if (afterAuth) return afterAuth;
			if (!auth.ok) return authUnavailableResult();
			const compactArgs = createCompactArguments({
				preparation: payload,
				instructions,
				model,
				auth,
				compatibility: measuredCompatibility,
				signal: requestSignal,
			});
			const beforeProvider = cancelled();
			if (beforeProvider) return beforeProvider;
			try {
				if (timing) timing.helperCalls++;
				const result = timing
					? await timing.measure("summary", () => compactRunner(...compactArgs))
					: await compactRunner(...compactArgs);
				return cancelled(true) ?? { result, fallbackReason: null };
			} catch (error) {
				return cancelled(true) ?? classifyRequestError(error);
			}
		};
		const finalize = (...args: Parameters<typeof finalizeCompactionAttempt>) =>
			timing
				? timing.measureSync("validation", () =>
						finalizeCompactionAttempt(...args),
					)
				: finalizeCompactionAttempt(...args);
		const capturedRecovery =
			intent?.enableRecovery === true &&
			intent.isCurrent &&
			compatibility.executionPath === "custom" &&
			compatibility.helperSupportsStreamFn &&
			compatibility.streamFn &&
			compatibility.streamRoute
				? captureCompactionRecovery({
						timing,
						preparation,
						projected: intent.projected,
						customInstructions: intent.customInstructions,
						model,
						mode,
						thinkingLevel,
						signal: requestSignal,
						isCurrent,
						postExecuteIsCurrent: () => fresh(true),
						execute: async (payload, instructions) => {
							const attempt = await dispatch(payload, instructions);
							return (
								cancelled(true) ??
								(attempt.fallbackReason !== null
									? attempt
									: finalize(attempt.result))
							);
						},
					})
				: undefined;
		const recovery = capturedRecovery
			? async (rejectedTokens?: number) => {
					const attempt = await capturedRecovery(rejectedTokens);
					return freshnessFailure ? { ...attempt, freshnessFailure } : attempt;
				}
			: undefined;
		const prepare = async () => {
			const actualPreparation = prepareCompactionIntent(preparation, mode);
			const focusSource = getCompactionFocusSource(preparation);
			const budgeted = await prepareBudgetedCompactionFocus(
				intent?.projected ?? focusSource,
				actualPreparation,
				{
					model,
					signal: requestSignal,
					thinkingLevel,
					onMeasurement: timing
						? () => {
								timing.budgetCaptures++;
							}
						: undefined,
					renderInstructions: (focus) =>
						buildSummaryInstructions(
							mode,
							intent?.focus
								? {
										...intent.focus,
										intentEvidence: focus.intentEvidence
											? {
													...focus.intentEvidence,
													priorObjective: intent.focus.objective,
												}
											: undefined,
									}
								: focus,
							{
								previousSummary: actualPreparation.previousSummary,
								previousSummaryRendering: "sdk",
								customInstructions: intent?.customInstructions,
								isSplitTurn: actualPreparation.isSplitTurn,
								turnPrefixCount:
									actualPreparation.turnPrefixMessages?.length ?? 0,
							},
						),
				},
			);
			return { actualPreparation, focusSource, budgeted };
		};
		const { focusSource, budgeted } = timing
			? await timing.measure("preparation", prepare)
			: await prepare();
		const afterBudget = cancelled();
		if (afterBudget) return afterBudget;
		if (budgeted.transcriptOverflow) {
			if (recovery) return recovery();
			// The cut itself cannot fit Compact+'s merged request. Report it as a
			// request overflow so the coordinator judges it against the payload Pi
			// sends, not against intent evidence that was never added.
			return {
				result: undefined,
				fallbackReason: SUMMARIZATION_CONTEXT_OVERFLOW_REASON,
				requestOverflow: true,
			};
		}
		if (
			budgeted.focus.intentEvidence?.overflow ||
			!budgeted.renderedInstructions
		) {
			return {
				result: undefined,
				fallbackReason: SUMMARIZATION_INTENT_EVIDENCE_REASON,
				cancel: true,
			};
		}
		// This is the exact captured payload. No second prune/normalize/render.
		const prepared: PreparedCompactionContext = {
			preparation: budgeted.preparation,
			focusSource,
			customInstructions: budgeted.renderedInstructions,
		};
		const attempt = await dispatch(
			prepared.preparation,
			prepared.customInstructions,
		);
		const afterDispatch = cancelled(true);
		if (afterDispatch) return afterDispatch;
		// Both provider-confirmed failures mean the same thing for recovery: this
		// exact request cannot produce a usable summary, so it must be split. A
		// context overflow rejected its input. An output-cap failure accepted the
		// input and then ran out of output tokens, so the rejected size is not the
		// constraint there; it is only a measured upper bound used to force at
		// least one split, because re-sending the whole cut would exhaust the same
		// output budget again.
		if (
			recovery &&
			attempt.providerConfirmed &&
			budgeted.measuredTotalTokens !== undefined &&
			(attempt.fallbackReason === SUMMARIZATION_CONTEXT_OVERFLOW_REASON ||
				attempt.fallbackReason === SUMMARIZATION_OUTPUT_CAP_REASON)
		) {
			return recovery(budgeted.measuredTotalTokens);
		}
		if (attempt.fallbackReason !== null) return attempt;
		return finalize(
			attempt.result,
			getCompactionClassifiedCounts(prepared, mode),
			budgeted.evidenceTrimmed !== undefined
				? SUMMARIZATION_EVIDENCE_TRIMMED_REASON
				: null,
			budgeted.evidenceTrimmed,
		);
	} catch {
		if (requestSignal?.aborted) {
			return { result: undefined, fallbackReason: "compaction aborted" };
		}
		// Errors outside the provider dispatch cannot confirm provider overflow.
		return compactErrorResult();
	}
}
