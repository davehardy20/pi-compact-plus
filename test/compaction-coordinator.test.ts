import { afterEach, describe, expect, it, vi } from "vitest";
import * as compactRunner from "../src/compact.js";
import { CompactionCoordinator } from "../src/compaction-coordinator.js";
import {
	type CompactPlusThresholdSettings,
	DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
} from "../src/settings.js";
import { CompactionState } from "../src/state.js";
import type { EffectiveUsage } from "../src/types.js";
import { VALID_STRUCTURED_SUMMARY } from "./fixtures/structured-summary.js";

const { mutateDuringBudget } = vi.hoisted(() => ({
	mutateDuringBudget: vi.fn(),
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	return {
		...actual,
		generateSummaryWithUsage: (
			...args: Parameters<typeof actual.generateSummaryWithUsage>
		) => {
			mutateDuringBudget();
			return actual.generateSummaryWithUsage(...args);
		},
	};
});

afterEach(() => {
	mutateDuringBudget.mockReset();
	vi.restoreAllMocks();
});

type ExtensionEventContext = Parameters<
	Parameters<import("@earendil-works/pi-coding-agent").ExtensionAPI["on"]>[1]
>[1];

const HIGH_USAGE: EffectiveUsage = {
	percent: 80,
	tokens: 160_000,
	contextWindow: 200_000,
	source: "native",
};

function createMockCtx(options?: {
	mode?: string;
	sessionFile?: string | undefined;
	contextWindow?: number;
}): ExtensionEventContext {
	return {
		mode: (options?.mode ?? "tui") as ExtensionEventContext["mode"],
		hasUI: true,
		ui: { notify: vi.fn() },
		compact: vi.fn(),
		isIdle: vi.fn(() => true),
		hasPendingMessages: vi.fn(() => false),
		model: {
			provider: "test",
			id: "model",
			contextWindow: options?.contextWindow ?? 200_000,
			api: "openai-completions",
			maxTokens: 4096,
		},
		getContextUsage: vi.fn(() => ({
			tokens: 160_000,
			contextWindow: 200_000,
			percent: 80,
		})),
		sessionManager: {
			getSessionFile: vi.fn(() => options?.sessionFile),
			getSessionId: vi.fn(() => "test-session"),
			getLeafId: vi.fn(() => "test-leaf"),
			getBranch: vi.fn(() => []),
			buildSessionProjection: vi.fn(() => ({ messages: [] })),
		},
	} as unknown as ExtensionEventContext;
}

function createMockPi() {
	return { sendUserMessage: vi.fn() } as never;
}

function createCoordinator(options?: {
	disableAutoCompaction?: boolean;
	state?: CompactionState;
	usage?: EffectiveUsage;
	thresholdSettings?: CompactPlusThresholdSettings;
}) {
	const state = options?.state ?? new CompactionState();
	const coordinator = new CompactionCoordinator({
		state,
		pi: createMockPi(),
		thresholdSettings: options?.thresholdSettings ?? {
			...DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
			thresholdMode: "percent",
		},
		getEffectiveUsage: () => options?.usage ?? HIGH_USAGE,
		persistTelemetrySnapshot: vi.fn(),
		disableAutoCompaction: options?.disableAutoCompaction ?? false,
	});
	return { coordinator, state };
}

function setProjectedUser(ctx: ExtensionEventContext, text: string): void {
	const manager = ctx.sessionManager as unknown as {
		buildSessionProjection: ReturnType<typeof vi.fn>;
	};
	manager.buildSessionProjection.mockReturnValue({
		messages: [{ role: "user", content: [{ type: "text", text }] }],
	});
}

describe("CompactionCoordinator.maybeAutoCompact runtime guards", () => {
	it("accepts an equivalent model refresh during budgeting", async () => {
		const { coordinator, state } = createCoordinator();
		state.selectedMode = "standard";
		const ctx = createMockCtx();
		const auth = vi.fn(async () => ({ ok: false }));
		Object.defineProperty(ctx, "modelRegistry", {
			value: { getApiKeyAndHeaders: auth, streamSimple: vi.fn() },
		});
		mutateDuringBudget.mockImplementationOnce(() => {
			ctx.model = structuredClone(ctx.model);
		});
		await coordinator.onSessionBeforeCompact(
			{
				preparation: {
					isSplitTurn: false,
					messagesToSummarize: [],
					turnPrefixMessages: [],
					settings: {
						enabled: true,
						keepRecentTokens: 100,
						reserveTokens: 4096,
					},
				},
				branchEntries: [],
			} as never,
			ctx,
		);
		// The empty stream fixture falls back natively: two custom budget
		// captures, then one native measurement. A false model cancel stops at two.
		expect(mutateDuringBudget).toHaveBeenCalledTimes(3);
		expect(coordinator.getLastVerdict()?.reason).not.toBe(
			"compaction context changed",
		);
		expect(coordinator.getLastVerdict()?.freshnessFailure).toBeUndefined();
	});

	it.each([false, true])(
		"compares model values after a paid summary (route changed=%s)",
		async (routeChanged) => {
			const { coordinator, state } = createCoordinator();
			state.selectedMode = "standard";
			const ctx = createMockCtx();
			Object.defineProperty(ctx, "modelRegistry", {
				value: { streamSimple: vi.fn() },
			});
			vi.spyOn(compactRunner, "runCustomCompaction").mockImplementationOnce(
				async () => {
					ctx.model = structuredClone(ctx.model);
					if (routeChanged && ctx.model)
						ctx.model.baseUrl = "https://changed.invalid";
					return {
						result: {
							summary: VALID_STRUCTURED_SUMMARY,
							firstKeptEntryId: "kept",
							tokensBefore: 1000,
						},
						fallbackReason: null,
					};
				},
			);
			const result = await coordinator.onSessionBeforeCompact(
				{
					preparation: {
						isSplitTurn: false,
						messagesToSummarize: [],
						turnPrefixMessages: [],
						settings: {
							enabled: true,
							keepRecentTokens: 100,
							reserveTokens: 4096,
						},
					},
					branchEntries: [],
				} as never,
				ctx,
			);
			if (routeChanged) {
				expect(result).toEqual({ cancel: true });
				expect(coordinator.getLastVerdict()).toMatchObject({
					freshnessFailure: { check: "model", phase: "after-summary" },
				});
			} else {
				expect(result?.compaction?.summary).toContain(
					"Finish the current repair.",
				);
			}
		},
	);
	it("clears boundary drafts and issued prompt ownership together", () => {
		const { state } = createCoordinator();
		state.pendingBoundaryMarker = "uncommitted boundary";
		state.lastIssuedCompactionInstructions = "issued prompt";
		state.clearPendingCompaction();
		expect(state.pendingBoundaryMarker).toBeNull();
		expect(state.lastIssuedCompactionInstructions).toBeNull();
	});

	it("skips auto-compaction in an ephemeral json child with no session file", async () => {
		const { coordinator, state } = createCoordinator();
		const ctx = createMockCtx({ mode: "json", sessionFile: undefined });

		await coordinator.maybeAutoCompact(ctx, "turn_end", 1);

		expect(ctx.compact).not.toHaveBeenCalled();
		expect(state.isCompacting).toBe(false);
	});

	it("skips auto-compaction in an ephemeral rpc child with no session file", async () => {
		const { coordinator, state } = createCoordinator();
		const ctx = createMockCtx({ mode: "rpc", sessionFile: undefined });

		await coordinator.maybeAutoCompact(ctx, "turn_end", 1);

		expect(ctx.compact).not.toHaveBeenCalled();
		expect(state.isCompacting).toBe(false);
	});

	it("skips auto-compaction in an ephemeral print-mode child with no session file", async () => {
		const { coordinator, state } = createCoordinator();
		const ctx = createMockCtx({ mode: "print", sessionFile: undefined });

		await coordinator.maybeAutoCompact(ctx, "turn_end", 1);

		expect(ctx.compact).not.toHaveBeenCalled();
		expect(state.isCompacting).toBe(false);
	});

	it("auto-compacts in json mode when a session file exists", async () => {
		const { coordinator, state } = createCoordinator();
		const ctx = createMockCtx({
			mode: "json",
			sessionFile: "/tmp/session.jsonl",
		});

		await coordinator.maybeAutoCompact(ctx, "turn_end", 1);

		expect(ctx.compact).toHaveBeenCalledOnce();
		expect(state.isCompacting).toBe(true);
	});

	it("auto-compacts in a normal tui session", async () => {
		const { coordinator, state } = createCoordinator();
		const ctx = createMockCtx({
			mode: "tui",
			sessionFile: "/tmp/session.jsonl",
		});

		await coordinator.maybeAutoCompact(ctx, "message_end");

		expect(ctx.compact).toHaveBeenCalledOnce();
		expect(state.isCompacting).toBe(true);
	});

	it("skips auto-compaction when the kill switch is enabled", async () => {
		const { coordinator, state } = createCoordinator({
			disableAutoCompaction: true,
		});
		const ctx = createMockCtx({
			mode: "tui",
			sessionFile: "/tmp/session.jsonl",
		});

		await coordinator.maybeAutoCompact(ctx, "message_end");

		expect(ctx.compact).not.toHaveBeenCalled();
		expect(state.isCompacting).toBe(false);
	});

	it("auto-compacts at 180k with complete >8 KiB user evidence on a 1M model", async () => {
		const usage: EffectiveUsage = {
			percent: 18.4,
			tokens: 183_988,
			contextWindow: 1_000_000,
			source: "native",
		};
		const { coordinator, state } = createCoordinator({
			usage,
			thresholdSettings: {
				...DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
				thresholdMode: "effective_cap",
				checkpointThresholdTokens: 150_000,
				standardThresholdTokens: 180_000,
				hardThresholdTokens: 240_000,
			},
		});
		const ctx = createMockCtx({
			mode: "tui",
			sessionFile: "/tmp/session.jsonl",
			contextWindow: 1_000_000,
		});
		const note = `Prior context ${"x".repeat(12_000)}\nI'd like to investigate login instead.`;
		setProjectedUser(ctx, note);

		await coordinator.maybeAutoCompact(ctx, "turn_end", 1);

		expect(ctx.compact).toHaveBeenCalledOnce();
		const instructions = vi.mocked(ctx.compact).mock.calls[0]?.[0]
			?.customInstructions;
		expect(instructions).not.toContain("x".repeat(12_000));
		const result = await coordinator.onSessionBeforeCompact(
			{
				preparation: {
					isSplitTurn: false,
					messagesToSummarize: [],
					turnPrefixMessages: [],
					settings: {
						enabled: true,
						keepRecentTokens: 100,
						reserveTokens: 4096,
					},
				},
				branchEntries: [],
			} as never,
			ctx,
		);
		expect(result).toBeUndefined();
		expect(state.pendingCompaction?.executionPath).toBe("native-fallback");
	});

	it("starts manual compaction near full context without rejecting duplicate user evidence before preparation", async () => {
		const { coordinator } = createCoordinator({
			usage: { ...HIGH_USAGE, tokens: 190_000, percent: 95 },
		});
		const ctx = createMockCtx({ sessionFile: "/tmp/session.jsonl" });
		setProjectedUser(ctx, `Task: repair the issue.\n${"x".repeat(12_000)}`);

		await coordinator.handleManualCommand("standard", ctx);

		expect(ctx.compact).toHaveBeenCalledOnce();
	});

	it("accepts large user evidence already included in the summary transcript", async () => {
		const { coordinator, state } = createCoordinator({
			usage: { ...HIGH_USAGE, tokens: 190_000, percent: 95 },
		});
		state.selectedMode = "standard";
		const ctx = createMockCtx({ sessionFile: "/tmp/session.jsonl" });
		const text = `Task: repair the issue.\n${"x".repeat(12_000)}`;
		setProjectedUser(ctx, text);

		const result = await coordinator.onSessionBeforeCompact(
			{
				preparation: {
					isSplitTurn: false,
					messagesToSummarize: [
						{ role: "user", content: [{ type: "text", text }] },
					],
					turnPrefixMessages: [],
					settings: {
						enabled: true,
						keepRecentTokens: 100,
						reserveTokens: 4096,
					},
				},
				branchEntries: [],
			} as never,
			ctx,
		);

		expect(result).not.toEqual({ cancel: true });
		expect(coordinator.getLastVerdict()?.reason).not.toContain(
			"additional intent evidence could not be captured",
		);
	});

	it("defers evidence budgeting until Pi supplies the actual preparation", async () => {
		const { coordinator, state } = createCoordinator();
		const ctx = createMockCtx({
			mode: "tui",
			sessionFile: "/tmp/session.jsonl",
		});
		setProjectedUser(ctx, `Task: ${"x".repeat(9_000)}`);

		await coordinator.handleManualCommand("standard", ctx);
		await coordinator.maybeAutoCompact(ctx, "turn_end", 1);

		expect(ctx.compact).toHaveBeenCalledOnce();
		expect(state.isCompacting).toBe(true);
		expect(state.selectedMode).toBe("standard");
	});

	it("caps omitted evidence instead of cancelling when it exceeds the request budget", async () => {
		const { coordinator, state } = createCoordinator();
		state.selectedMode = "standard";
		const ctx = createMockCtx({
			mode: "tui",
			sessionFile: "/tmp/session.jsonl",
			contextWindow: 64_000,
		});
		Object.defineProperty(ctx, "modelRegistry", {
			value: { streamSimple: vi.fn() },
		});
		setProjectedUser(ctx, `Task: ${"x".repeat(300_000)}`);
		const result = await coordinator.onSessionBeforeCompact(
			{
				preparation: {
					isSplitTurn: false,
					messagesToSummarize: [],
					turnPrefixMessages: [],
					settings: {
						enabled: true,
						keepRecentTokens: 100,
						reserveTokens: 4096,
					},
				},
				branchEntries: [],
			} as never,
			ctx,
		);

		// Oversized omitted evidence is capped, not a cancel: the cut itself still fits, so
		// the attempt runs and only the mocked provider route stops it.
		expect(result).toBeUndefined();
		expect(state.selectedMode).toBeNull();
		expect(state.isCompacting).toBe(false);
		expect(coordinator.getLastVerdict()?.reason).toBe(
			"compact error: provider request failed",
		);
		// The cancel warning is gone: nothing was cancelled, and the fallback notice is the
		// provider-route one rather than the evidence-capture one.
		expect(ctx.ui.notify).not.toHaveBeenCalledWith(
			expect.stringContaining(
				"could not capture its additional intent evidence",
			),
			"warning",
		);
	});

	it("explains evidence budgeting that the configuration cannot measure", async () => {
		const { coordinator, state } = createCoordinator();
		state.selectedMode = "standard";
		const ctx = createMockCtx({
			mode: "tui",
			sessionFile: "/tmp/session.jsonl",
			contextWindow: 64_000,
		});
		Object.defineProperty(ctx, "modelRegistry", {
			value: { streamSimple: vi.fn() },
		});
		setProjectedUser(ctx, "Task: repair login.");
		const result = await coordinator.onSessionBeforeCompact(
			{
				preparation: {
					isSplitTurn: false,
					messagesToSummarize: [],
					turnPrefixMessages: [],
					settings: {
						enabled: true,
						keepRecentTokens: 100,
						reserveTokens: 0,
					},
				},
				branchEntries: [],
			} as never,
			ctx,
		);

		// The budget is unusable, so nothing was measured and the warning says the evidence
		// could not be captured rather than claiming it was too large.
		expect(result).toEqual({ cancel: true });
		expect(coordinator.getLastVerdict()?.reason).toBe(
			"additional intent evidence could not be captured within the summary request budget",
		);
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining(
				"could not capture its additional intent evidence",
			),
			"warning",
		);
	});

	// The other route to the same diagnostic, a capture that never resolved, is pinned at
	// the measurement level in test/summarization-request-budget.test.ts.

	it.each([
		"queue",
		"session",
		"leaf",
		"model",
		"model capacity",
		"epoch",
		"pruning flush",
	])("cancels %s changes during budgeting before auth", async (kind) => {
		const { coordinator, state } = createCoordinator();
		state.selectedMode = "standard";
		const ctx = createMockCtx({ sessionFile: "/tmp/session.jsonl" });
		const auth = vi.fn();
		const stream = vi.fn();
		Object.defineProperty(ctx, "modelRegistry", {
			value: { getApiKeyAndHeaders: auth, streamSimple: stream },
		});
		mutateDuringBudget.mockImplementationOnce(() => {
			switch (kind) {
				case "queue":
					vi.spyOn(ctx, "hasPendingMessages").mockReturnValue(true);
					break;
				case "session":
					vi.spyOn(ctx.sessionManager, "getSessionId").mockReturnValue(
						"replacement",
					);
					break;
				case "leaf":
					vi.spyOn(ctx.sessionManager, "getLeafId").mockReturnValue("new-leaf");
					break;
				case "model":
					if (!ctx.model) throw new Error("Missing fixture model");
					ctx.model = { ...ctx.model, id: "replacement" };
					break;
				case "model capacity":
					if (!ctx.model) throw new Error("Missing fixture model");
					ctx.model.maxTokens = 1024;
					break;
				case "epoch":
					state.invalidateCompactionCallbacks();
					state.selectedMode = "hard";
					break;
				case "pruning flush":
					state.toolOutputPruning.isFlushing = true;
					break;
			}
		});
		const result = await coordinator.onSessionBeforeCompact(
			{
				preparation: {
					isSplitTurn: false,
					messagesToSummarize: [],
					turnPrefixMessages: [],
					settings: {
						enabled: true,
						keepRecentTokens: 100,
						reserveTokens: 4096,
					},
				},
				branchEntries: [],
			} as never,
			ctx,
		);
		expect(result).toEqual({ cancel: true });
		expect(mutateDuringBudget).toHaveBeenCalledTimes(2);
		expect(auth).not.toHaveBeenCalled();
		expect(stream).not.toHaveBeenCalled();
		expect(state.lastCompaction).toBeNull();
		expect(state.selectedMode).toBe(kind === "epoch" ? "hard" : null);
		if (kind !== "epoch") {
			const check = {
				queue: "pending-input",
				session: "session",
				leaf: "branch",
				model: "model",
				"model capacity": "model",
				"pruning flush": "pruning-flush",
			}[kind];
			expect(coordinator.getLastVerdict()).toMatchObject({
				freshnessFailure: { check, phase: "before-dispatch" },
			});
		}
	});

	it("waits for idle before manual compaction can interrupt an active run", async () => {
		const { coordinator } = createCoordinator();
		const ctx = createMockCtx({ sessionFile: "/tmp/session.jsonl" });
		let release = () => {};
		const idle = new Promise<void>((resolve) => {
			release = resolve;
		});
		Object.defineProperty(ctx, "waitForIdle", { value: () => idle });
		const command = coordinator.handleManualCommand("standard", ctx);
		expect(ctx.compact).not.toHaveBeenCalled();
		release();
		await command;
		expect(ctx.compact).toHaveBeenCalledOnce();
	});

	it("allows native compatibility fallback even when omitted evidence is oversized", async () => {
		const { coordinator, state } = createCoordinator();
		state.selectedMode = "standard";
		const ctx = createMockCtx({ sessionFile: "/tmp/session.jsonl" });
		setProjectedUser(ctx, "x".repeat(300_000));
		const result = await coordinator.onSessionBeforeCompact(
			{
				preparation: {
					isSplitTurn: false,
					messagesToSummarize: [],
					turnPrefixMessages: [],
					settings: {
						enabled: true,
						keepRecentTokens: 100,
						reserveTokens: 4096,
					},
				},
				branchEntries: [],
			} as never,
			ctx,
		);
		expect(result).toBeUndefined();
		expect(state.pendingCompaction?.executionPath).toBe("native-fallback");
	});

	it("still allows manual compaction in an ephemeral json child", async () => {
		const { coordinator } = createCoordinator();
		const ctx = createMockCtx({ mode: "json", sessionFile: undefined });

		await coordinator.handleManualCommand("standard", ctx);

		expect(ctx.compact).toHaveBeenCalledOnce();
	});
});

it("defers state changes until the SDK admits the prepared automatic attempt", () => {
	const { coordinator, state } = createCoordinator();
	const ctx = createMockCtx({ sessionFile: "/tmp/session.jsonl" });
	setProjectedUser(ctx, "Task: finish the repair.");
	const request = coordinator.prepareAutoCompact(ctx, "turn_end", 2);
	expect(request).toBeDefined();
	expect(state.isCompacting).toBe(false);
	expect(state.lastCompactTurnIndex).toBe(-1);
	expect(state.lastCompactTime).toBe(0);
	expect(state.lastIssuedCompactionInstructions).toBeNull();
	expect(ctx.compact).not.toHaveBeenCalled();
	expect(ctx.ui.notify).not.toHaveBeenCalled();
	request?.onStart();
	expect(state.isCompacting).toBe(true);
	expect(state.selectedMode).toBe("standard");
	expect(state.lastCompactTurnIndex).toBe(2);
	expect(state.lastIssuedCompactionInstructions).toBe(
		request?.customInstructions,
	);
	expect(request?.continueWith).toBe("Continue with the current task.");
	request?.onError?.(new Error("fixture failure"));
	expect(state.isCompacting).toBe(false);
	expect(state.lastIssuedCompactionInstructions).toBeNull();
});
