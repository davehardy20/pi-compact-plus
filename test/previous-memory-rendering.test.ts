import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { runCustomCompaction } from "../src/compact.js";
import { resolveCompactionRuntimeCompatibility } from "../src/compatibility.js";
import { buildSummaryInstructions } from "../src/prompts.js";
import { VALID_STRUCTURED_SUMMARY } from "./fixtures/structured-summary.js";

const sentinel = "PRIOR_MEMORY_UNIQUE_REGRESSION_SENTINEL";
describe("previous memory in real SDK requests", () => {
	it.each([
		["standard", false],
		["standard", true],
		["hard", false],
		["hard", true],
	] as const)(
		"sends previous memory once with both source ranges (%s split=%s)",
		async (mode, split) => {
			const sessionManager = SessionManager.inMemory(process.cwd());
			const history: AgentMessage = {
				role: "user",
				content: "Actually, repair auth instead. Preserve src/auth.ts.",
				timestamp: 1,
			};
			const prefix: AgentMessage = {
				role: "user",
				content: "PREFIX_CONSTRAINT: preserve error diagnostics.",
				timestamp: 2,
			};
			sessionManager.appendMessage(history);
			const kept = sessionManager.appendMessage(prefix);
			const sent: unknown[] = [];
			const stream = vi.fn(async (_model: unknown, context: unknown) => {
				sent.push(context);
				return {
					result: async () => ({
						role: "assistant",
						content: [{ type: "text", text: VALID_STRUCTURED_SUMMARY }],
						stopReason: "stop",
					}),
				};
			});
			const ctx = {
				model: {
					id: "offline",
					provider: "test",
					api: "openai-completions",
					contextWindow: 200000,
					maxTokens: 8192,
				},
				sessionManager,
				hasUI: false,
				ui: { notify: vi.fn() },
				hasPendingMessages: () => false,
				modelRegistry: {
					getApiKeyAndHeaders: async () => ({ ok: true }),
					streamSimple: stream,
				},
			} as unknown as ExtensionContext;
			const preparation = {
				firstKeptEntryId: kept,
				messagesToSummarize: [history],
				turnPrefixMessages: split ? [prefix] : [],
				isSplitTurn: split,
				previousSummary: VALID_STRUCTURED_SUMMARY.replace(
					"Added a regression.",
					sentinel,
				),
				tokensBefore: 10000,
				fileOps: {
					read: new Set<string>(),
					written: new Set<string>(),
					edited: new Set<string>(),
				},
				settings: { enabled: true, reserveTokens: 4096, keepRecentTokens: 100 },
			};
			const before = structuredClone(preparation);
			const result = await runCustomCompaction(
				preparation,
				mode,
				ctx,
				resolveCompactionRuntimeCompatibility({ event: { streamFn: stream } }),
				undefined,
				{ projected: split ? [history, prefix] : [history] },
			);
			expect(result.result).toBeDefined();
			expect(sent).toHaveLength(1);
			const text = JSON.stringify(sent[0]);
			expect(text.split(sentinel)).toHaveLength(2);
			expect(text).toContain("repair auth instead");
			expect(text).toContain("DIRECTION-CHANGE DETECTION");
			expect(text).toContain("PER-SECTION MERGING RULES");
			if (split) {
				expect(text).toContain("PREFIX_CONSTRAINT");
				expect(text).toContain("This compaction includes a split turn");
			}
			expect(preparation).toEqual(before);
		},
	);
	it("keeps generic inline rendering as the default", () => {
		const prompt = buildSummaryInstructions(
			"standard",
			{
				objective: "Repair",
				blockers: [],
				decisions: [],
				activeFiles: [],
				dependencyChain: [],
			},
			{ previousSummary: sentinel, isSplitTurn: false, turnPrefixCount: 0 },
		);
		expect(prompt).toContain(
			`<previous-summary>\n${sentinel}\n</previous-summary>`,
		);
	});
});
