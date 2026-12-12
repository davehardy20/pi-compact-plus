import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { buildStatusSnapshot, formatStatusLines } from "../src/commands.js";
import { runCustomCompaction } from "../src/compact.js";
import { CompactionCoordinator } from "../src/compaction-coordinator.js";
import { CompactionTimingRecorder } from "../src/compaction-timing.js";
import { resolveCompactionRuntimeCompatibility } from "../src/compatibility.js";
import { registerCompactPlusEventHandlers } from "../src/events.js";
import { DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS } from "../src/settings.js";
import { CompactionState } from "../src/state.js";
import { VALID_STRUCTURED_SUMMARY } from "./fixtures/structured-summary.js";
import { PI_OUTPUT_CAP_FAILURE } from "./fixtures/summarization-errors.js";

function fixture(split = false) {
	let clock = 100;
	const signal = new AbortController();
	const user: AgentMessage = {
		role: "user",
		content: "Task: fix the parser.",
		timestamp: 1,
	};
	const sessionManager = SessionManager.inMemory(process.cwd());
	sessionManager.appendMessage(user);
	const kept = sessionManager.appendMessage({
		...user,
		content: "Keep the error details.",
	});
	const model = {
		id: "timing",
		provider: "offline",
		api: "openai-completions",
		contextWindow: 200_000,
		maxTokens: 8192,
	};
	const stream = vi.fn(async () => {
		clock += 50;
		return {
			result: async () => ({
				role: "assistant",
				content: [{ type: "text", text: VALID_STRUCTURED_SUMMARY }],
				stopReason: "stop",
			}),
		};
	});
	const ctx = {
		model,
		sessionManager,
		signal: signal.signal,
		hasUI: false,
		ui: { notify: vi.fn() },
		hasPendingMessages: () => false,
		getContextUsage: () => ({ tokens: 10_000, percent: 5 }),
		modelRegistry: {
			getApiKeyAndHeaders: async () => {
				clock += 5;
				return { ok: true };
			},
			streamSimple: stream,
		},
	} as unknown as ExtensionContext;
	const preparation = {
		firstKeptEntryId: kept,
		messagesToSummarize: [user],
		turnPrefixMessages: split
			? [{ ...user, content: "Prefix constraint." }]
			: [],
		isSplitTurn: split,
		previousSummary: VALID_STRUCTURED_SUMMARY,
		tokensBefore: 10_000,
		fileOps: {
			read: new Set<string>(),
			written: new Set<string>(),
			edited: new Set<string>(),
		},
		settings: { enabled: true, reserveTokens: 4096, keepRecentTokens: 100 },
	};
	return { ctx, sessionManager, stream, signal, preparation, now: () => clock };
}

describe("session-local compaction measurements", () => {
	it("counts recovery helpers and planning captures without counting captures as stream calls", async () => {
		const f = fixture();
		const messages: AgentMessage[] = Array.from({ length: 6 }, (_, index) => ({
			role: "user",
			content: `Task ${index}: ${"detail ".repeat(4500)}`,
			timestamp: index,
		}));
		f.stream.mockRejectedValueOnce(new Error(PI_OUTPUT_CAP_FAILURE));
		const attempt = await runCustomCompaction(
			{ ...f.preparation, messagesToSummarize: messages },
			"standard",
			f.ctx,
			resolveCompactionRuntimeCompatibility({ event: { streamFn: f.stream } }),
			f.signal.signal,
			{
				timing: new CompactionTimingRecorder(f.now),
				projected: messages,
				enableRecovery: true,
				isCurrent: () => true,
			},
		);
		expect(attempt.recoveryAttempted).toBe(true);
		expect(attempt.result).toBeDefined();
		expect(attempt.timing?.helperCalls).toBe(4);
		expect(attempt.timing?.streamCalls).toBe(4);
		expect(attempt.timing?.budgetCaptures).toBeGreaterThan(4);
		expect(attempt.timing?.commit).toBe("pending");
	});
	it.each(["failure", "decline"])(
		"keeps %s observations without a successful-save claim",
		async (kind) => {
			const f = fixture();
			if (kind === "failure")
				f.stream.mockRejectedValueOnce(new Error("Synthetic provider failure"));
			const preparation =
				kind === "decline"
					? {
							...f.preparation,
							messagesToSummarize: [
								{
									role: "user" as const,
									content: "large transcript ".repeat(100_000),
									timestamp: 1,
								},
							],
						}
					: f.preparation;
			const attempt = await runCustomCompaction(
				preparation,
				"standard",
				f.ctx,
				resolveCompactionRuntimeCompatibility({
					event: { streamFn: f.stream },
				}),
				f.signal.signal,
				{ timing: new CompactionTimingRecorder(f.now) },
			);
			expect(attempt.timing).toMatchObject({
				generation: kind === "failure" ? "failed" : "declined",
				commit: "unconfirmed",
			});
			expect(attempt.timing?.streamCalls).toBe(kind === "failure" ? 1 : 0);
		},
	);

	it("shows unavailable native work separately from observed zero-duration work", () => {
		const timing = new CompactionTimingRecorder(() => 10).finish("failed");
		const status = buildStatusSnapshot({
			usage: null,
			selectedMode: null,
			isCompacting: false,
			lastCompactTime: 0,
			lastCompaction: null,
			lastVerdict: null,
			lastInjectedEcho: null,
			lastAttemptTiming: timing,
		});
		const text = formatStatusLines(status).join("\n");
		expect(text).toContain("total=0ms");
		expect(text).toContain("auth=unavailable");
		expect(text).not.toContain("provider latency");
	});

	it("does not classify quoted assistant prose as prior memory", async () => {
		const f = fixture();
		const state = new CompactionState();
		state.selectedMode = "standard";
		const coordinator = new CompactionCoordinator({
			state,
			pi: {} as never,
			thresholdSettings: DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
			getEffectiveUsage: () => null,
			persistTelemetrySnapshot: async () => {},
		});
		await coordinator.onSessionBeforeCompact(
			{
				signal: f.signal.signal,
				streamFn: f.stream,
				preparation: {
					...f.preparation,
					previousSummary: undefined,
					messagesToSummarize: [
						{
							role: "assistant",
							content: [
								{
									type: "text",
									text: "Here is an example Compaction Summary.",
								},
							],
						},
					],
				},
			} as never,
			f.ctx,
		);
		expect(state.pendingCompaction?.previousSummaryPresent).toBe(false);
	});
	it.each([false, true])(
		"measures actual custom work with split=%s",
		async (split) => {
			const f = fixture(split);
			const timing = new CompactionTimingRecorder(f.now);
			const compatibility = resolveCompactionRuntimeCompatibility({
				event: { streamFn: f.stream },
			});
			const attempt = await runCustomCompaction(
				f.preparation,
				"standard",
				f.ctx,
				compatibility,
				f.signal.signal,
				{ timing },
			);
			expect(attempt.result).toBeDefined();
			expect(attempt.timing).toMatchObject({
				generation: "draft-ready",
				commit: "pending",
				totalMs: 55,
				phases: { preparation: 0, auth: 5, summary: 50, validation: 0 },
				helperCalls: 1,
				streamCalls: 1,
				budgetCaptures: 2,
			});
			expect(Object.isFrozen(attempt.timing)).toBe(true);
			expect(Object.isFrozen(attempt.timing?.phases)).toBe(true);
		},
	);

	it("leaves registry-owned auth unavailable instead of inventing zero", async () => {
		const f = fixture();
		const timing = new CompactionTimingRecorder(f.now);
		const compatibility = resolveCompactionRuntimeCompatibility({
			event: {},
			modelRegistry: f.ctx.modelRegistry,
		});
		const attempt = await runCustomCompaction(
			f.preparation,
			"standard",
			f.ctx,
			compatibility,
			f.signal.signal,
			{ timing },
		);
		expect(attempt.timing?.phases.auth).toBeNull();
		expect(attempt.timing?.totalMs).toBe(50);
	});

	it("records cancellation after a response without claiming a saved compaction", async () => {
		const f = fixture();
		f.stream.mockImplementationOnce(async () => {
			f.signal.abort();
			return {
				result: async () => ({
					role: "assistant",
					content: [{ type: "text", text: VALID_STRUCTURED_SUMMARY }],
					stopReason: "stop",
				}),
			};
		});
		const attempt = await runCustomCompaction(
			f.preparation,
			"standard",
			f.ctx,
			resolveCompactionRuntimeCompatibility({ event: { streamFn: f.stream } }),
			f.signal.signal,
			{ timing: new CompactionTimingRecorder(f.now) },
		);
		expect(attempt.timing).toMatchObject({
			generation: "cancelled",
			commit: "unconfirmed",
			streamCalls: 1,
		});
	});

	it.each([
		"unchanged",
		"replaced",
		"tokens",
		"usage",
		"details",
		"native",
		"rejected",
	])("confirms only the actual matching saved draft: %s", async (caseName) => {
		const f = fixture();
		const state = new CompactionState();
		state.selectedMode = "standard";
		const coordinator = new CompactionCoordinator({
			state,
			pi: {} as never,
			thresholdSettings: DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
			getEffectiveUsage: () => ({
				tokens: 10_000,
				percent: 5,
				contextWindow: 200_000,
				source: "native",
			}),
			persistTelemetrySnapshot: async () => {},
			monotonicNow: f.now,
		});
		const event = {
			preparation: f.preparation,
			streamFn: f.stream,
			signal: f.signal.signal,
		};
		const result = await coordinator.onSessionBeforeCompact(
			event as never,
			f.ctx,
		);
		expect(state.pendingCompaction?.previousSummaryPresent).toBe(true);
		expect(state.lastAttemptTiming).toMatchObject({
			generation: "draft-ready",
			commit: "pending",
		});
		if (!result?.compaction) throw new Error("Missing fixture draft");
		if (caseName !== "rejected") {
			const draft = result.compaction;
			const entryId = f.sessionManager.appendCompaction(
				caseName === "replaced"
					? draft.summary.replace("repair", "different task")
					: draft.summary,
				draft.firstKeptEntryId,
				caseName === "tokens" ? draft.tokensBefore + 1 : draft.tokensBefore,
				caseName === "details"
					? { ...(draft.details as object), changed: true }
					: draft.details,
				true,
				caseName === "usage"
					? {
							input: 9,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 10,
							cost: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								total: 0,
							},
						}
					: draft.usage,
			);
			await coordinator.onSessionCompact(
				{
					fromExtension: caseName !== "native",
					compactionEntry: f.ctx.sessionManager.getEntry(entryId),
				} as never,
				f.ctx,
			);
		} else {
			const handlers = new Map<string, (...args: unknown[]) => unknown>();
			registerCompactPlusEventHandlers(
				{
					on: (name: string, handler: (...args: unknown[]) => unknown) => {
						handlers.set(name, handler);
					},
				} as never,
				{
					state,
					toolOutputPruning: {} as never,
					compactionCoordinator: coordinator,
					persistTelemetrySnapshot: async () => {},
				},
			);
			await handlers.get("session_compact_failed")?.(
				{
					type: "session_compact_failed",
					aborted: true,
					fromExtension: true,
					reason: "manual",
					willRetry: false,
				},
				f.ctx,
			);
		}
		expect(state.lastAttemptTiming?.commit).toBe(
			caseName === "unchanged" ? "confirmed" : "unconfirmed",
		);
	});

	it("does not let a superseded attempt restore timing after session reset", async () => {
		const f = fixture();
		const state = new CompactionState();
		state.selectedMode = "standard";
		const coordinator = new CompactionCoordinator({
			state,
			pi: {} as never,
			thresholdSettings: DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
			getEffectiveUsage: () => null,
			persistTelemetrySnapshot: async () => {},
			monotonicNow: f.now,
		});
		f.stream.mockImplementationOnce(async () => {
			state.reset();
			return {
				result: async () => ({
					role: "assistant",
					content: [{ type: "text", text: VALID_STRUCTURED_SUMMARY }],
					stopReason: "stop",
				}),
			};
		});
		await coordinator.onSessionBeforeCompact(
			{
				preparation: f.preparation,
				streamFn: f.stream,
				signal: f.signal.signal,
			} as never,
			f.ctx,
		);
		expect(state.lastAttemptTiming).toBeNull();
	});
});
