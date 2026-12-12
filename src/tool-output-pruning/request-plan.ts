import type { SummarizerInput } from "./summarizer.js";
import {
	MAX_PENDING_RECORDS,
	MAX_SUMMARIZER_INPUTS_PER_BATCH,
} from "./types.js";

export const MAX_SUMMARIZER_CALLS = 4;
export const MAX_SUMMARIZER_TOTAL_RECORDS = MAX_PENDING_RECORDS;
export const MAX_SUMMARIZER_SOURCE_CHARS = 8000;
export const MAX_SUMMARIZER_TOTAL_SOURCE_CHARS = 800000;
export const MAX_SUMMARIZER_OUTPUT_TOKENS = 16384;
export const MAX_SUMMARIZER_TOTAL_OUTPUT_TOKENS = 65536;
/** Initial concise target, bounded by the storage upper limit; not a quality guarantee. */
export const CONCISE_SUMMARY_TARGET_CHARS = 256;
const OUTPUT_ENVELOPE_TOKENS = 32;
const OUTPUT_RECORD_PADDING_TOKENS = 32;
const INPUT_WRAPPER_PADDING_TOKENS = 128;
const TRUNCATION_MARKER = "\n…[truncated]";
const RECORDS_PER_CALL = MAX_SUMMARIZER_INPUTS_PER_BATCH;

export interface PlannedSummaryRequest {
	inputs: SummarizerInput[];
	promptText: string;
	maxTokens: number;
	estimatedInputTokens: number;
	sourceChars: number;
}

/** Complete finite preflight before dispatch. Character estimates are not tokenizer guarantees. */
export function planSummaryRequests(
	inputs: SummarizerInput[],
	options: {
		model: { contextWindow: number; maxTokens: number };
		maxSummaryChars: number;
		systemPrompt: string;
		render: (
			inputs: SummarizerInput[],
			sourceLimit: number,
			targetChars: number,
		) => string;
	},
): PlannedSummaryRequest[] | null {
	const { model, maxSummaryChars } = options;
	if (
		!Number.isSafeInteger(model.contextWindow) ||
		model.contextWindow <= 0 ||
		!Number.isSafeInteger(model.maxTokens) ||
		model.maxTokens <= 0 ||
		!Number.isSafeInteger(maxSummaryChars) ||
		maxSummaryChars <= 0 ||
		maxSummaryChars > 10000 ||
		inputs.length > MAX_SUMMARIZER_TOTAL_RECORDS
	)
		return null;
	const ids = new Set<string>(),
		refs = new Set<string>(),
		calls = new Set<string>();
	for (const input of inputs) {
		if (
			!input.recordId ||
			input.recordId.length > 512 ||
			!input.shortRef ||
			input.shortRef.length > 32 ||
			!input.toolCallId ||
			input.toolCallId.length > 512 ||
			!input.toolName ||
			input.toolName.length > 128 ||
			ids.has(input.recordId) ||
			refs.has(input.shortRef) ||
			calls.has(input.toolCallId) ||
			typeof input.text !== "string" ||
			(input.argsPreview?.length ?? 0) > 200
		)
			return null;
		ids.add(input.recordId);
		refs.add(input.shortRef);
		calls.add(input.toolCallId);
	}
	const sourceLimit = Math.min(
		MAX_SUMMARIZER_SOURCE_CHARS,
		Math.max(500, maxSummaryChars * 2),
	);
	const target = Math.min(CONCISE_SUMMARY_TARGET_CHARS, maxSummaryChars);
	const bounded = inputs.map((input) => ({
		...input,
		text:
			input.text.length > sourceLimit
				? `${input.text.slice(0, sourceLimit - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`
				: input.text,
	}));
	if (
		bounded.reduce((sum, input) => sum + input.text.length, 0) >
		MAX_SUMMARIZER_TOTAL_SOURCE_CHARS
	)
		return null;
	const plan: PlannedSummaryRequest[] = [];
	let offset = 0,
		totalOutput = 0;
	while (offset < bounded.length) {
		if (plan.length >= MAX_SUMMARIZER_CALLS) return null;
		let chosen: PlannedSummaryRequest | undefined;
		for (
			let count = Math.min(RECORDS_PER_CALL, bounded.length - offset);
			count > 0;
			count--
		) {
			const chunk = bounded.slice(offset, offset + count);
			const maxTokens =
				OUTPUT_ENVELOPE_TOKENS +
				chunk.reduce(
					(sum, input) =>
						sum +
						Math.ceil(
							(JSON.stringify({
								recordId: input.recordId,
								ref: input.shortRef,
								summary: "",
							}).length +
								target) /
								4,
						) +
						OUTPUT_RECORD_PADDING_TOKENS,
					0,
				);
			if (maxTokens > Math.min(model.maxTokens, MAX_SUMMARIZER_OUTPUT_TOKENS))
				continue;
			const promptText = options.render(chunk, sourceLimit, target);
			const serialized = JSON.stringify({
				systemPrompt: options.systemPrompt,
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: promptText }],
						timestamp: 0,
					},
				],
			});
			const estimatedInputTokens =
				Math.ceil(serialized.length / 4) + INPUT_WRAPPER_PADDING_TOKENS;
			if (estimatedInputTokens + maxTokens > model.contextWindow) continue;
			chosen = {
				inputs: chunk,
				promptText,
				maxTokens,
				estimatedInputTokens,
				sourceChars: chunk.reduce((sum, input) => sum + input.text.length, 0),
			};
			break;
		}
		if (!chosen) return null;
		totalOutput += chosen.maxTokens;
		if (totalOutput > MAX_SUMMARIZER_TOTAL_OUTPUT_TOKENS) return null;
		plan.push(chosen);
		offset += chosen.inputs.length;
	}
	return plan;
}
