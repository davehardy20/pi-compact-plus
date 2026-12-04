import { expect, it, vi } from "vitest";
import { CompactionCoordinator } from "../src/compaction-coordinator.js";
import { registerCompactPlusEventHandlers } from "../src/events.js";
import {
	DEFAULT_COMPACT_PLUS_SETTINGS,
	DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
} from "../src/settings.js";
import { CompactionState } from "../src/state.js";
import { ToolOutputPruningCoordinator } from "../src/tool-output-pruning/coordinator.js";
import { TOOL_PRUNE_SUMMARY_CUSTOM_TYPE } from "../src/types.js";
import { createMockCtx, createMockPi } from "./fixtures/extension.js";

vi.mock("../src/persist.js", () => ({
	loadTelemetryWithDiagnostics: async () => ({
		telemetry: null,
		issue: null,
		path: "/fixture/telemetry.json",
	}),
}));

function fixture() {
	const pi = createMockPi();
	const ctx = createMockCtx({ contextWindow: 100_000 });
	const state = new CompactionState();
	state.lastModelKey = "test/test-model";
	Object.assign(ctx.model ?? {}, { compat: { nested: { enabled: true } } });
	const pruning = new ToolOutputPruningCoordinator({
		state: state.toolOutputPruning,
		getSettings: () => ({
			...DEFAULT_COMPACT_PLUS_SETTINGS,
			toolOutputPruneExcludedTools: [],
			toolOutputPruneIncludedTools: [],
		}),
	});
	const coordinator = new CompactionCoordinator({
		state,
		pi: pi as never,
		thresholdSettings: DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
		getEffectiveUsage: () => null,
		persistTelemetrySnapshot: vi.fn(),
	});
	const attempt = vi.spyOn(coordinator, "maybeAutoCompact");
	vi.spyOn(coordinator, "onSessionBeforeCompact").mockResolvedValue(undefined);
	vi.spyOn(coordinator, "onSessionCompact").mockResolvedValue(undefined);
	registerCompactPlusEventHandlers(pi as never, {
		state,
		toolOutputPruning: pruning,
		compactionCoordinator: coordinator,
		persistTelemetrySnapshot: vi.fn(),
	});
	const event = async (name: string, payload = {}) => {
		const handler = pi.events.get(name)?.[0];
		if (!handler) throw new Error(`Missing fixture handler: ${name}`);
		await handler(payload, ctx);
	};
	let release!: () => void;
	const flush = new Promise<void>((resolve) => {
		release = resolve;
	});
	const waiting = vi
		.spyOn(pruning, "waitForPendingFlush")
		.mockReturnValue(flush);
	const pending = vi.spyOn(pruning, "hasPendingFlush").mockReturnValue(true);
	const finalTurn = () =>
		event("turn_end", {
			turnIndex: 3,
			message: { role: "assistant", content: [], stopReason: "stop" },
			toolResults: [],
		});
	const start = async () => {
		await finalTurn();
		const settled = event("agent_settled");
		await settled;
		expect(attempt).not.toHaveBeenCalled();
		return { settled };
	};
	const finish = async () => {
		pending.mockReturnValue(false);
		release();
		await flush;
		await new Promise<void>((resolve) => setImmediate(resolve));
		await new Promise<void>((resolve) => setImmediate(resolve));
	};
	return {
		ctx,
		coordinator,
		state,
		pruning,
		pending,
		waiting,
		attempt,
		event,
		finish,
		start,
		finalTurn,
	};
}

it("drops an overlapping candidate without retry; a later final turn remains eligible", async () => {
	const f = fixture();
	const { settled } = await f.start();
	await f.event("agent_settled");
	f.ctx.sessionManager.getBranch.mockReturnValue([
		{
			type: "custom",
			id: "prune-summary",
			customType: TOOL_PRUNE_SUMMARY_CUSTOM_TYPE,
		},
	] as never);
	await f.finish();
	await settled;
	expect(f.attempt).not.toHaveBeenCalled();
	await f.event("agent_settled");
	expect(f.attempt).not.toHaveBeenCalled();
	// A new final turn, not completion of the old flush, authorizes a new candidate.
	f.waiting.mockReturnValue(undefined);
	await f.finalTurn();
	await f.event("agent_settled");
	expect(f.attempt).toHaveBeenCalledTimes(1);
	expect(f.attempt).toHaveBeenCalledWith(f.ctx, "turn_end", 3);
});

const transitions = [
	"agent_start",
	"turn_start",
	"session_start",
	"session_before_switch",
	"session_before_fork",
	"session_before_tree",
	"session_shutdown",
	"session_tree",
	"session_before_compact",
	"session_compact",
	"model_select",
] as const;

it.each(transitions)(
	"invalidates an eligible candidate before settlement on %s",
	async (transition) => {
		const f = fixture();
		f.pending.mockReturnValue(false);
		await f.finalTurn();
		expect(f.state.pendingAutoCompactTurnIndex).toBe(3);
		if (transition === "session_before_tree") {
			await f.event(transition, { preparation: { entriesToSummarize: [] } });
		} else if (transition === "model_select") {
			await f.event(transition, { model: { provider: "other", id: "model" } });
		} else {
			await f.event(transition);
		}
		expect(f.state.pendingAutoCompactTurnIndex).toBeNull();
		await f.event("agent_settled");
		expect(f.attempt).not.toHaveBeenCalled();
		// The invalidated candidate cannot be revived by duplicate settlement.
		await f.event("agent_settled");
		expect(f.attempt).not.toHaveBeenCalled();
	},
);

it("clears a manual-compaction candidate before awaiting boundary confirmation", async () => {
	const f = fixture();
	let release!: () => void;
	const boundary = new Promise<boolean>((resolve) => {
		release = () => resolve(false);
	});
	vi.spyOn(f.coordinator, "confirmBoundaryCompaction").mockReturnValue(
		boundary,
	);
	await f.finalTurn();
	const compaction = f.event("session_before_compact");
	try {
		expect(f.state.pendingAutoCompactTurnIndex).toBeNull();
	} finally {
		release();
		await compaction;
	}
});

it("allows a new run with the same turn index after dropping an overlap", async () => {
	const f = fixture();
	await f.start();
	await f.event("agent_start");
	await f.finalTurn();
	await f.finish();
	expect(f.state.pendingAutoCompactTurnIndex).toBe(3);
	await f.event("agent_settled");
	expect(f.attempt).toHaveBeenCalledExactlyOnceWith(f.ctx, "turn_end", 3);
});

it("preserves an eligible candidate across an equivalent model refresh", async () => {
	const f = fixture();
	f.pending.mockReturnValue(false);
	await f.finalTurn();
	await f.event("model_select", {
		model: { ...f.ctx.model, name: "Refreshed label" },
	});
	expect(f.state.pendingAutoCompactTurnIndex).toBe(3);
	await f.event("agent_settled");
	expect(f.attempt).toHaveBeenCalledExactlyOnceWith(f.ctx, "turn_end", 3);
});

it("does not revive a dropped candidate after an equivalent model refresh", async () => {
	const f = fixture();
	const { settled } = await f.start();
	Object.assign(f.ctx, {
		model: { ...f.ctx.model, name: "Refreshed label", cost: { input: 99 } },
	});
	await f.finish();
	await settled;
	expect(f.attempt).not.toHaveBeenCalled();
});

it("does not retain a readiness waiter when pruning never finishes", async () => {
	const f = fixture();
	try {
		await f.start();
		expect(f.waiting).not.toHaveBeenCalled();
		expect(f.state.pendingAutoCompactTurnIndex).toBeNull();
	} finally {
		await f.finish();
	}
});

// The SDK decides when to invoke this callback; Compact+ never awaits readiness here.
it("registers existing readiness and prepares without calling the aborting API", async () => {
	const f = fixture();
	let prepare:
		| (() => ReturnType<CompactionCoordinator["prepareAutoCompact"]>)
		| undefined;
	let readiness: Promise<void> | undefined;
	const start = vi.fn();
	const request = {
		customInstructions: "summarize",
		onStart: start,
		continueWith: "Continue with the current task.",
	};
	const policy = vi
		.spyOn(f.coordinator, "prepareAutoCompact")
		.mockReturnValue(request);
	await f.finalTurn();
	await f.event("agent_settled", {
		compactWhenReady: (ready: Promise<void>, callback: typeof prepare) => {
			readiness = ready;
			prepare = callback;
		},
	});
	expect(readiness).toBeDefined();
	expect(policy).not.toHaveBeenCalled();
	expect(start).not.toHaveBeenCalled();
	await f.finish();
	await readiness;
	expect(prepare?.()).toBe(request);
	expect(policy).toHaveBeenCalledExactlyOnceWith(f.ctx, "turn_end", 3);
	expect(start).not.toHaveBeenCalled();
	expect(f.ctx.compact).not.toHaveBeenCalled();
});

it.each([
	"turn_start",
	"session_before_switch",
	"session_before_fork",
	"session_tree",
	"session_before_compact",
	"session_shutdown",
])("declines an SDK-owned callback invalidated by %s", async (transition) => {
	const f = fixture();
	let prepare:
		| (() => ReturnType<CompactionCoordinator["prepareAutoCompact"]>)
		| undefined;
	const policy = vi.spyOn(f.coordinator, "prepareAutoCompact");
	await f.finalTurn();
	await f.event("agent_settled", {
		compactWhenReady: (_ready: Promise<void>, callback: typeof prepare) => {
			prepare = callback;
		},
	});
	await f.event(transition);
	await f.finish();
	expect(prepare?.()).toBeUndefined();
	expect(policy).not.toHaveBeenCalled();
});
