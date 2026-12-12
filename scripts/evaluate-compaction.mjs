/** Offline synthetic evaluation. Scripted output tests plumbing/retention, never model quality. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runCustomCompaction } from "../dist/compact.js";
import { CompactionTimingRecorder } from "../dist/compaction-timing.js";
import { resolveCompactionRuntimeCompatibility } from "../dist/compatibility.js";
import {
	STRUCTURED_SUMMARY_HEADINGS,
	STRUCTURED_SUMMARY_TITLE,
	validateStructuredSummary,
} from "../dist/summary-schema.js";

const fixtures = JSON.parse(
	readFileSync(
		new URL("../test/fixtures/compaction-evaluation.json", import.meta.url),
		"utf8",
	),
);
const previousFetch = globalThis.fetch;
let networkAttempts = 0;
globalThis.fetch = () => {
	networkAttempts++;
	throw Error("Network is forbidden in this offline evaluation.");
};
function oracle(f, verbose) {
	const history = verbose
		? Array.from(
				{ length: 80 },
				(_, n) => `Historical note ${n}: ${"obsolete detail ".repeat(20)}`,
			).join("\n")
		: "Completed initial investigation.";
	const bodies = [
		f.objective,
		"Unresolved work remains.",
		f.file,
		"On an isolated feature branch.",
		f.constraint,
		history,
		f.error,
		f.error,
		f.constraint,
		f.error,
		f.next,
		`Continue: ${f.objective}`,
		`${f.error} blocks ${f.next}`,
	];
	return (
		`${STRUCTURED_SUMMARY_TITLE}\n\n` +
		STRUCTURED_SUMMARY_HEADINGS.map(
			(heading, index) => `${heading}\n${bodies[index]}`,
		).join("\n\n")
	);
}
async function evaluate(f, mode, split, scenario = "ordinary") {
	const manager = SessionManager.inMemory(process.cwd());
	const history = [
		{ role: "user", content: `Task: ${f.oldTask}`, timestamp: 1 },
		{
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "failed-check",
					name: "bash",
					arguments: { command: "git push origin repair" },
				},
			],
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "failed-check",
			toolName: "bash",
			content: [{ type: "text", text: f.error }],
			isError: true,
			timestamp: 3,
		},
	];
	if (scenario === "recovery")
		for (let n = 0; n < 6; n++)
			history.push({
				role: "assistant",
				content: [
					{
						type: "text",
						text: `Historical transcript ${n}: ${"detail ".repeat(4500)}`,
					},
				],
				timestamp: 4 + n,
			});
	for (const message of history) manager.appendMessage(message);
	const latest = {
		role: "user",
		content: `Task: ${f.objective}\nConstraint: ${f.constraint}\nInspect ${f.file}.`,
		timestamp: 20,
	};
	const latestId = manager.appendMessage(latest);
	const anchor = manager.appendMessage({
		role: "user",
		content: "Continue with the current task.",
		timestamp: 21,
	});
	const response = oracle(f, scenario !== "recovery");
	const captured = [];
	const stream = async (_model, context, options) => {
		const serialized = JSON.stringify(context);
		captured.push({
			serialized,
			explicitMaxTokens: options?.maxTokens ?? null,
		});
		if (scenario === "recovery" && captured.length === 1)
			throw Error(
				"Summarization failed: generation hit the token cap and the summary is incomplete",
			);
		return {
			result: async () => ({
				role: "assistant",
				content: [{ type: "text", text: response }],
				stopReason: "stop",
			}),
		};
	};
	const ctx = {
		model: {
			id: "offline-evaluation",
			provider: "test",
			api: "openai-completions",
			contextWindow: 200000,
			maxTokens: 8192,
		},
		sessionManager: manager,
		hasUI: false,
		hasPendingMessages: () => false,
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: true }),
			streamSimple: stream,
		},
	};
	const compatibility = resolveCompactionRuntimeCompatibility({
		event: { streamFn: stream },
	});
	const prep = {
		firstKeptEntryId: split ? anchor : latestId,
		messagesToSummarize: history,
		turnPrefixMessages: split ? [latest] : [],
		isSplitTurn: split,
		tokensBefore: 160000,
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		settings: { enabled: true, reserveTokens: 4096, keepRecentTokens: 100 },
		previousSummary: oracle({ ...f, objective: f.oldTask }, false),
	};
	const run = async (preparation) =>
		runCustomCompaction(preparation, mode, ctx, compatibility, undefined, {
			projected: manager.buildSessionProjection().messages,
			timing: new CompactionTimingRecorder(),
			enableRecovery: scenario === "recovery",
			isCurrent: () => true,
		});
	let attempt = await run(prep);
	assert(attempt.result, "Synthetic summary must complete.");
	if (scenario === "repeated") {
		const result = attempt.result;
		manager.appendCompaction(
			result.summary,
			result.firstKeptEntryId,
			result.tokensBefore,
			result.details,
			true,
			result.usage,
		);
		const status = { role: "user", content: "Tests passed.", timestamp: 30 };
		const kept = manager.appendMessage(status);
		attempt = await run({
			...prep,
			firstKeptEntryId: kept,
			messagesToSummarize: [status],
			turnPrefixMessages: [],
			isSplitTurn: false,
			previousSummary: result.summary,
		});
		assert(attempt.result, "Repeated synthetic summary must complete.");
	}
	const summary = attempt.result.summary;
	assert(
		validateStructuredSummary(summary).valid,
		"Normalized synthetic oracle must retain the canonical schema.",
	);
	const facts = [f.objective, f.constraint, f.file, f.error, f.next];
	assert(
		facts.every((fact) => summary.includes(fact)),
		"Prioritized oracle facts must survive normalization.",
	);
	assert(
		captured.some((c) =>
			c.serialized.includes(
				`${mode === "hard" ? 1800 : 3200} estimated tokens`,
			),
		),
		"Soft length policy must reach the actual SDK request.",
	);
	if (scenario !== "recovery")
		assert(
			captured.every((c) => c.explicitMaxTokens === null),
			"Pi1.7 default output policy must remain unchanged.",
		);
	const requests = captured.map(({ serialized, explicitMaxTokens }) => ({
		renderedJsonBytes: Buffer.byteLength(serialized),
		serializedCharsDiv4Estimate: Math.ceil(serialized.length / 4),
		explicitMaxTokens,
	}));
	assert(
		[f.objective, f.constraint, f.file, f.error].every((fact) =>
			captured.some((c) => c.serialized.includes(fact)),
		),
		"Each required synthetic input fact must reach an SDK request.",
	);
	if (scenario === "recovery")
		assert(
			attempt.recoveryAttempted,
			"Scripted output-cap failure must exercise recovery.",
		);
	return {
		fixture: f.id,
		mode,
		split,
		scenario,
		requests,
		observedStreamCallsAllAttempts: captured.length,
		latestAttemptTiming: attempt.timing,
		scriptedOutputChars: response.length,
		acceptedOutputChars: summary.length,
		normalizationCharsRemoved: response.length - summary.length,
		prioritizedOracleFactsRetained: facts.length,
		scriptedDelayMs: 0,
	};
}
try {
	const rows = [];
	for (const fixture of fixtures) {
		rows.push(await evaluate(fixture, "standard", false));
		rows.push(await evaluate(fixture, "hard", true));
	}
	rows.push(await evaluate(fixtures[0], "standard", false, "repeated"));
	rows.push(await evaluate(fixtures[1], "standard", false, "recovery"));
	process.stdout.write(
		JSON.stringify(
			{
				method:
					"Synthetic development fixtures, real locked Pi SDK request builders, scripted in-process replies. Observed local monotonic phases include helper rendering/dispatch/result work. Chars/4 of serialized context is only a size estimate, not billed tokens. Draft generation only; host save is not exercised except the intermediate repeated-memory fixture.",
				limits:
					"Initial soft targets 3200/1800 are not measured optima. Scripted oracle retention is a plumbing/normalization check, not evidence of model semantic quality or provider speed. Timings vary per local run.",
				providerLatencyMs: null,
				providerCost: null,
				providerCacheReuse: null,
				semanticQualityChange: null,
				networkAttempts,
				rows,
			},
			null,
			2,
		) + "\n",
	);
	assert.equal(networkAttempts, 0);
} finally {
	globalThis.fetch = previousFetch;
}
