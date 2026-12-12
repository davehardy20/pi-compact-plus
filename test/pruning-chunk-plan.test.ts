import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { resolveCompactPlusSettings } from "../src/settings.js";
import { ToolOutputPruningCoordinator } from "../src/tool-output-pruning/coordinator.js";
import { planSummaryRequests } from "../src/tool-output-pruning/request-plan.js";
import { ToolOutputPruningState } from "../src/tool-output-pruning/state.js";
import {
	buildSummarizerPrompt,
	SUMMARIZER_SYSTEM_PROMPT,
} from "../src/tool-output-pruning/summarizer.js";

function fixture(count: number, maxTokens = 16384) {
	const state = new ToolOutputPruningState();
	const manager = SessionManager.inMemory(process.cwd());
	const controller = new AbortController();
	const settings = {
		...resolveCompactPlusSettings({}, {}),
		experimentalToolOutputPruning: true,
		toolOutputPruningMode: "agent-message" as const,
		toolOutputPruneMinChars: 100,
	};
	const control = {
		afterChunk: (_count: number) => {},
		failChunk: 0,
		malformedChunk: 0,
		duplicateChunk: 0,
		verbose: false,
	};
	const requests: { count: number; maxTokens: number; promptChars: number }[] =
		[];
	const stream = vi.fn(async (_model, context, options) => {
		const prompt = context.messages[0].content[0].text as string;
		const pairs = [
			...prompt.matchAll(/--- Tool (\S+) \| recordId=(\S+) \|/g),
		].map((m) => ({
			recordId: m[2],
			ref: m[1],
			summary: control.verbose
				? "x".repeat(4000)
				: `Concise result for ${m[1]}.`,
		}));
		if (requests.length + 1 === control.duplicateChunk) pairs.push(pairs[0]);
		requests.push({
			count: pairs.length,
			maxTokens: options.maxTokens,
			promptChars: prompt.length,
		});
		control.afterChunk(requests.length);
		return {
			result: async () => ({
				role: "assistant",
				stopReason: requests.length === control.failChunk ? "error" : "stop",
				content: [
					{
						type: "text",
						text: JSON.stringify({
							summaries:
								requests.length === control.malformedChunk
									? pairs.slice(1)
									: pairs,
						}),
					},
				],
			}),
		};
	});
	const ctx = {
		model: {
			id: "offline",
			provider: "test",
			api: "openai-completions",
			contextWindow: 200000,
			maxTokens,
		},
		sessionManager: manager,
		modelRegistry: {
			find: () => undefined,
			streamSimple: stream,
			getApiKeyAndHeaders: async () => ({ ok: true }),
		},
		hasUI: false,
		ui: { notify: vi.fn() },
		signal: controller.signal,
	} as unknown as ExtensionContext;
	const coordinator = new ToolOutputPruningCoordinator({
		state,
		getSettings: () => settings,
	});
	const entryIds: string[] = [];
	for (let start = 0; start < count; start += 50) {
		const size = Math.min(50, count - start);
		const message = {
			role: "assistant",
			stopReason: "toolUse",
			content: Array.from({ length: size }, (_, n) => ({
				type: "toolCall",
				id: `call${start + n}`,
				name: "bash",
				arguments: { command: `command${start + n}` },
			})),
			timestamp: 1,
		} as unknown as AgentMessage;
		manager.appendMessage(message as never);
		const toolResults = Array.from(
			{ length: size },
			(_, n) =>
				({
					role: "toolResult",
					toolCallId: `call${start + n}`,
					toolName: "bash",
					content: [
						{
							type: "text",
							text: `Output${start + n}: ${"result ".repeat(200)}`,
						},
					],
					isError: false,
					timestamp: 2,
				}) as AgentMessage,
		);
		for (const result of toolResults)
			entryIds.push(manager.appendMessage(result as never));
		coordinator.onTurnEnd({ message, toolResults, turnIndex: start / 50 });
	}
	const appendEntry = vi.fn((type: string, data: unknown) => {
		manager.appendCustomEntry(type, data);
	});
	return {
		state,
		manager,
		ctx,
		coordinator,
		requests,
		stream,
		control,
		settings,
		entryIds,
		controller,
		appendEntry,
		flush: () => coordinator.manualFlush(ctx, { appendEntry }),
	};
}
describe("bounded atomic pruning chunks", () => {
	it.each([33, 50, 100])(
		"flushes %s records through bounded calls and one durable publication",
		async (count) => {
			const f = fixture(count);
			const fetch = vi.spyOn(globalThis, "fetch");
			try {
				expect((await f.flush()).ok).toBe(true);
				expect(f.requests.length).toBe(Math.ceil(count / 32));
				expect(
					f.requests.every((r) => r.count <= 32 && r.maxTokens <= 16384),
				).toBe(true);
				expect(
					f.requests.reduce((sum, r) => sum + r.maxTokens, 0),
				).toBeLessThanOrEqual(65536);
				expect(f.state.finalizedRecords).toHaveLength(count);
				expect(f.appendEntry).toHaveBeenCalledOnce();
				expect(fetch).not.toHaveBeenCalled();
				const restored = new ToolOutputPruningState();
				new ToolOutputPruningCoordinator({
					state: restored,
					getSettings: () => f.settings,
				}).onSessionStart(f.ctx);
				expect(restored.finalizedRecords).toHaveLength(count);
			} finally {
				fetch.mockRestore();
			}
		},
	);
	it.each([
		"second-failure",
		"missing-ref",
		"duplicate-ref",
		"model-change",
		"settings-change",
		"context-edit",
		"abort",
		"reset",
	])("publishes none after %s", async (kind) => {
		const f = fixture(50);
		if (kind === "second-failure") f.control.failChunk = 2;
		if (kind === "missing-ref") f.control.malformedChunk = 2;
		if (kind === "duplicate-ref") f.control.duplicateChunk = 2;
		f.control.afterChunk = (n) => {
			if (n !== 1) return;
			expect(f.state.finalizedRecords).toHaveLength(0);
			expect(f.appendEntry).not.toHaveBeenCalled();
			if (kind === "model-change" && f.ctx.model)
				f.ctx.model = { ...f.ctx.model, id: "changed" };
			if (kind === "settings-change") f.settings.toolOutputSummaryMaxChars++;
			if (kind === "context-edit")
				f.manager.appendContextEdit(f.entryIds[0], {
					content: "Different output",
				});
			if (kind === "abort") f.controller.abort();
			if (kind === "reset") f.state.reset();
		};
		expect((await f.flush()).ok).toBe(false);
		expect(f.state.finalizedRecords).toHaveLength(0);
		expect(f.appendEntry).not.toHaveBeenCalled();
		expect(f.requests).toHaveLength(
			kind === "second-failure" ||
				kind === "missing-ref" ||
				kind === "duplicate-ref"
				? 2
				: 1,
		);
	});
	it("declines the complete plan before any request when model output is too small", async () => {
		const f = fixture(100, 64);
		expect((await f.flush()).ok).toBe(false);
		expect(f.stream).not.toHaveBeenCalled();
		expect(f.appendEntry).not.toHaveBeenCalled();
	});
	it("admits 100 concise summaries within a 4096-token model output ceiling", async () => {
		const f = fixture(100, 4096);
		expect((await f.flush()).ok).toBe(true);
		expect(f.requests.length).toBeLessThanOrEqual(4);
		expect(f.requests.every((r) => r.maxTokens <= 4096)).toBe(true);
	});
	it("preflights later chunks before dispatch when the complete plan needs too many calls", async () => {
		const f = fixture(100, 500);
		expect((await f.flush()).ok).toBe(false);
		expect(f.stream).not.toHaveBeenCalled();
	});
	it("rolls back the in-memory index when complete metadata exceeds durable capacity", async () => {
		const f = fixture(100);
		f.settings.toolOutputSummaryMaxChars = 4000;
		f.control.verbose = true;
		expect((await f.flush()).ok).toBe(false);
		expect(f.state.finalizedRecords).toHaveLength(0);
		expect(f.appendEntry).not.toHaveBeenCalled();
	});
	it("bounds source/output totals and estimates the full rendered request", () => {
		const inputs = Array.from({ length: 100 }, (_, i) => ({
			recordId: `r${i}`,
			shortRef: `t${i + 1}`,
			toolCallId: `call${i}`,
			toolName: "bash",
			text: "x".repeat(10000),
			isError: false,
			argsPreview: null,
		}));
		const plan = planSummaryRequests(inputs, {
			model: { contextWindow: 200000, maxTokens: 16384 },
			maxSummaryChars: 10000,
			systemPrompt: SUMMARIZER_SYSTEM_PROMPT,
			render: buildSummarizerPrompt,
		});
		expect(plan).not.toBeNull();
		expect(plan?.length).toBe(4);
		expect(
			plan?.flatMap((p) => p.inputs).every((i) => i.text.length <= 8000),
		).toBe(true);
		expect(
			plan?.reduce((sum, p) => sum + p.sourceChars, 0),
		).toBeLessThanOrEqual(800000);
		expect(plan?.reduce((sum, p) => sum + p.maxTokens, 0)).toBeLessThanOrEqual(
			65536,
		);
		expect(
			plan?.every(
				(p) =>
					p.estimatedInputTokens + p.maxTokens <= 200000 &&
					p.promptText.includes("…[truncated]"),
			),
		).toBe(true);
		expect(
			planSummaryRequests(inputs, {
				model: { contextWindow: 2000, maxTokens: 16384 },
				maxSummaryChars: 10000,
				systemPrompt: SUMMARIZER_SYSTEM_PROMPT,
				render: buildSummarizerPrompt,
			}),
		).toBeNull();
	});
});
