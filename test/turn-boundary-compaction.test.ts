import {
	type AssistantMessage,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import {
	type CompactionEntryDraft,
	type ExtensionContext,
	SessionManager,
	SettingsManager,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";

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

import * as compact from "../src/compact.js";
import { CompactionCoordinator } from "../src/compaction-coordinator.js";
import { resolveCompactionRuntimeCompatibility } from "../src/compatibility.js";
import { registerCompactPlusEventHandlers } from "../src/events.js";
import {
	DEFAULT_COMPACT_PLUS_SETTINGS,
	DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
} from "../src/settings.js";
import { CompactionState } from "../src/state.js";
import { ToolOutputPruningCoordinator } from "../src/tool-output-pruning/coordinator.js";
import { createMockPi } from "./fixtures/extension.js";
import { VALID_STRUCTURED_SUMMARY } from "./fixtures/structured-summary.js";

function assistant(id: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "bash", arguments: {} }],
		stopReason: "toolUse",
		provider: "test",
		model: "test",
		api: "openai-completions",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1,
	};
}

function fixture(enablePruning = false, enableCompactionRecovery = false) {
	vi.spyOn(SettingsManager, "create").mockReturnValue(
		SettingsManager.inMemory({
			compaction: {
				enabled: true,
				keepRecentTokens: 100,
				reserveTokens: 4096,
			},
		}),
	);
	const session = SessionManager.inMemory();
	session.appendMessage({
		role: "user",
		content: "Task: repair login.",
		timestamp: 1,
	});
	session.appendMessage({
		...assistant("old-call"),
		content: [
			{
				type: "toolCall",
				id: "old-call",
				name: "write",
				arguments: { path: "old.ts", content: "historical change" },
			},
		],
	});
	session.appendMessage({
		role: "toolResult",
		toolCallId: "old-call",
		toolName: "write",
		content: [{ type: "text", text: "historical output ".repeat(1000) }],
		isError: false,
		timestamp: 2,
	});
	const message = assistant("latest-call");
	const messageEntryId = session.appendMessage(message);
	const result = {
		role: "toolResult" as const,
		toolCallId: "latest-call",
		toolName: "bash",
		content: [
			{
				type: "text" as const,
				text: "Latest result".repeat(enablePruning ? 100 : 1),
			},
		],
		isError: false,
		timestamp: 3,
	};
	const resultId = session.appendMessage(result);
	const stream = vi.fn(() => {
		const response = createAssistantMessageEventStream();
		response.end({
			...assistant("summary"),
			content: [{ type: "text", text: VALID_STRUCTURED_SUMMARY }],
			stopReason: "stop",
		});
		return response;
	});
	const ctx = {
		cwd: "/tmp/compact-plus-boundary-test",
		mode: "tui",
		hasUI: true,
		model: {
			id: "test",
			provider: "test",
			api: "openai-completions",
			contextWindow: 200_000,
			maxTokens: 4096,
		},
		modelRegistry: { streamSimple: stream },
		sessionManager: session,
		compact: vi.fn(),
		getContextUsage: vi.fn(() => ({ tokens: 160_000, percent: 80 })),
		ui: { notify: vi.fn() },
		signal: new AbortController().signal,
		isIdle: () => false,
		hasPendingMessages: () => false,
	} as unknown as ExtensionContext;
	const pi = createMockPi();
	const state = new CompactionState();
	const persist = vi.fn();
	const coordinator = new CompactionCoordinator({
		state,
		pi: pi as never,
		thresholdSettings: DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
		getEffectiveUsage: () => ({
			percent: 80,
			tokens: 160_000,
			contextWindow: 200_000,
			source: "native",
		}),
		persistTelemetrySnapshot: persist,
		enableCompactionRecovery,
	});
	const pruning = new ToolOutputPruningCoordinator({
		state: state.toolOutputPruning,
		getSettings: () => ({
			...DEFAULT_COMPACT_PLUS_SETTINGS,
			experimentalToolOutputPruning: enablePruning,
			toolOutputPruningMode: "agent-message",
			toolOutputPruneMinChars: 100,
			toolOutputPruneExcludedTools: [
				...DEFAULT_COMPACT_PLUS_SETTINGS.toolOutputPruneExcludedTools,
			],
			toolOutputPruneIncludedTools: [],
		}),
	});
	registerCompactPlusEventHandlers(pi as never, {
		state,
		compactionCoordinator: coordinator,
		toolOutputPruning: pruning,
		persistTelemetrySnapshot: async () => {
			persist();
		},
	});
	const projection = session.buildSessionProjection();
	const event = {
		type: "turn_end",
		turnIndex: 1,
		message,
		toolResults: [result],
		messageEntryId,
		toolResultEntryIds: [resultId],
		entries: [],
		continue: false,
		outcome: "completed",
		context: {
			contextEntries: projection.entries,
			contextMessages: projection.messages,
			pendingMessages: [],
			canContinue: true,
			llmMessages: [],
		},
	} as TurnEndEvent;
	return { ctx, pi, state, session, stream, event, persist };
}

afterEach(() => {
	mutateDuringBudget.mockReset();
	vi.restoreAllMocks();
});

it.each([
	"event queue",
	"context queue",
	"session",
	"leaf",
	"model",
	"model capacity",
	"epoch",
	"pruning flush",
	"completed pruning flush",
])("defers %s during budgeting", async (kind) => {
	const f = fixture();
	if (kind === "completed pruning flush") {
		f.state.toolOutputPruning.addPendingBatch(
			{ batchId: "pending", turnIndex: 0, timestamp: 1, recordIds: [] },
			[],
		);
	}
	mutateDuringBudget.mockImplementationOnce(() => {
		switch (kind) {
			case "event queue":
				f.event.context?.pendingMessages.push({
					role: "user",
					content: "Use the new objective instead.",
					timestamp: 4,
				});
				break;
			case "context queue":
				vi.spyOn(f.ctx, "hasPendingMessages").mockReturnValue(true);
				break;
			case "session":
				f.ctx.sessionManager = SessionManager.inMemory();
				break;
			case "leaf":
				f.session.appendMessage({
					role: "user",
					content: "A new retained instruction.",
					timestamp: 4,
				});
				break;
			case "model":
				if (!f.ctx.model) throw new Error("Missing fixture model");
				f.ctx.model = { ...f.ctx.model, id: "replacement" };
				break;
			case "model capacity":
				if (!f.ctx.model) throw new Error("Missing fixture model");
				f.ctx.model.maxTokens = 1024;
				break;
			case "epoch":
				f.state.invalidateCompactionCallbacks();
				f.state.pendingBoundaryMarker = "replacement marker";
				break;
			case "pruning flush":
				f.state.toolOutputPruning.isFlushing = true;
				break;
			case "completed pruning flush":
				if (!f.state.toolOutputPruning.beginFlush()) {
					throw new Error("Fixture flush did not start");
				}
				// A failed flush can settle without appending anything to the branch.
				f.state.toolOutputPruning.resetPending();
				f.state.toolOutputPruning.endFlush();
				break;
		}
	});
	const result = await f.pi.events.get("turn_end")?.[0]?.(f.event, f.ctx);
	expect(result).toBeUndefined();
	expect(mutateDuringBudget).toHaveBeenCalledTimes(2);
	expect(f.stream).not.toHaveBeenCalled();
	expect(f.ctx.compact).not.toHaveBeenCalled();
	expect(f.pi.sendUserMessage).not.toHaveBeenCalled();
	expect(f.state.lastCompaction).toBeNull();
	expect(f.persist).not.toHaveBeenCalled();
	expect(f.state.pendingBoundaryMarker).toBe(
		kind === "epoch" ? "replacement marker" : null,
	);
});

it("checks thresholds between tool turns without aborting or replaying the active run", async () => {
	const { ctx, pi, state, session, stream, event, persist } = fixture();
	const handler = pi.events.get("turn_end")?.[0];
	type Draft = {
		type: string;
		summary: string;
		firstKeptEntryId: string;
		details: unknown;
	};
	const raw = await handler?.(event, ctx);
	const boundary = raw as { entries?: Draft[] } | undefined;
	expect(boundary?.entries).toHaveLength(1);
	expect(ctx.compact).not.toHaveBeenCalled();
	expect(stream).toHaveBeenCalledOnce();
	expect(state.lastCompaction).toBeNull();
	expect(state.lastVerdict).toBeNull();
	expect(persist).not.toHaveBeenCalled();
	const draft = boundary?.entries?.[0];
	if (!draft) throw new Error("missing boundary compaction");
	expect(draft.details).toMatchObject({ modifiedFiles: ["old.ts"] });
	session.appendCompaction(
		draft.summary,
		draft.firstKeptEntryId,
		160_000,
		draft.details,
		true,
	);
	await pi.events.get("turn_start")?.[0]?.(
		{ type: "turn_start", turnIndex: 2, timestamp: 4 },
		ctx,
	);
	expect(state.lastCompaction?.executionPath).toBe("custom");
	expect(state.lastVerdict?.kind).toBe("accepted");
	await pi.events.get("turn_start")?.[0]?.(
		{ type: "turn_start", turnIndex: 3, timestamp: 5 },
		ctx,
	);
	expect(persist).toHaveBeenCalledOnce();
	const kept = session.buildSessionProjection().messages;
	expect(
		kept.some((m) => m.role === "toolResult" && m.toolCallId === "latest-call"),
	).toBe(true);
	expect(
		kept.some(
			(m) =>
				m.role === "assistant" &&
				m.content.some((b) => b.type === "toolCall" && b.id === "latest-call"),
		),
	).toBe(true);
	expect(pi.sendUserMessage).not.toHaveBeenCalled();
	expect(state.lastCompactTokens).toBe(0);
});

async function runBoundary(f: ReturnType<typeof fixture>) {
	return f.pi.events.get("turn_end")?.[0]?.(f.event, f.ctx);
}

it.each(["unchanged", "details", "usage", "negative-tokens", "rejected"])(
	"observes actual boundary saves separately from generation (%s)",
	async (kind) => {
		const f = fixture();
		const result = (await runBoundary(f)) as {
			entries: CompactionEntryDraft[];
		};
		const draft = result.entries[0];
		expect(f.state.lastAttemptTiming).toMatchObject({
			generation: "draft-ready",
			commit: "pending",
		});
		if (kind !== "rejected") {
			const details =
				kind === "details"
					? { ...(draft.details as object), changedByLaterHook: true }
					: draft.details;
			const usage =
				kind === "usage"
					? { ...assistant("fixture").usage, input: 999 }
					: draft.usage;
			// Pi computes this field at the native writer, not from the draft.
			f.session.appendCompaction(
				draft.summary,
				draft.firstKeptEntryId,
				kind === "negative-tokens" ? -1 : 160_123,
				details,
				true,
				usage,
			);
		}
		await f.pi.events.get("turn_start")?.[0]?.(
			{ type: "turn_start", turnIndex: 2, timestamp: 4 },
			f.ctx,
		);
		expect(f.state.lastAttemptTiming?.commit).toBe(
			kind === "unchanged" ? "confirmed" : "unconfirmed",
		);
	},
);

/** The manual/SDK compaction hook, as Pi hands it a threshold trigger. */
async function runCustomHook(f: ReturnType<typeof fixture>) {
	const projection = f.session.buildSessionProjection();
	return f.pi.events.get("session_before_compact")?.[0]?.(
		{
			type: "session_before_compact",
			preparation: {
				isSplitTurn: true,
				messagesToSummarize: projection.messages.slice(0, 3),
				turnPrefixMessages: projection.messages.slice(3),
				firstKeptEntryId: f.event.messageEntryId,
				tokensBefore: 160_000,
				fileOps: {
					read: new Set<string>(),
					written: new Set<string>(),
					edited: new Set<string>(),
				},
				settings: {
					enabled: true,
					keepRecentTokens: 100,
					reserveTokens: 4096,
				},
			},
			branchEntries: f.session.getBranch(),
			reason: "threshold",
			willRetry: false,
			signal: new AbortController().signal,
		},
		f.ctx,
	);
}

it("keeps recovery off for the turn boundary even with the SDK hook opted in", async () => {
	const run = vi.spyOn(compact, "runCustomCompaction");
	const f = fixture(false, true);
	expect(await runBoundary(f)).toBeDefined();
	expect(run).toHaveBeenCalledOnce();
	expect(run.mock.calls[0]?.[5]?.enableRecovery).toBeUndefined();
	expect(f.stream).toHaveBeenCalledOnce();
});

it("does not count an uncommitted draft as compaction or start a cooldown", async () => {
	const f = fixture();
	expect(await runBoundary(f)).toBeDefined();
	await f.pi.events.get("turn_start")?.[0]?.(
		{ type: "turn_start", turnIndex: 2, timestamp: 4 },
		f.ctx,
	);
	expect(f.state.pendingBoundaryMarker).toBeNull();
	expect(f.state.pendingCompaction).toBeNull();
	expect(f.state.lastCompactTime).toBe(0);
	expect(f.state.lastCompaction).toBeNull();
	expect(f.state.lastVerdict).toBeNull();
	expect(f.persist).not.toHaveBeenCalled();
});

it("defers when queued user input is not in the summarized projection", async () => {
	const f = fixture();
	f.event.context.pendingMessages.push({
		role: "user",
		content: "A different objective instead.",
		timestamp: 4,
	});
	expect(await runBoundary(f)).toBeUndefined();
	expect(f.stream).not.toHaveBeenCalled();
	expect(f.ctx.compact).not.toHaveBeenCalled();
});

it("cancels before streaming when the parent run is aborted", async () => {
	const f = fixture();
	const abort = new AbortController();
	abort.abort();
	Object.defineProperty(f.ctx, "signal", { value: abort.signal });
	expect(await runBoundary(f)).toBeUndefined();
	expect(f.stream).not.toHaveBeenCalled();
	expect(f.state.isCompacting).toBe(false);
	expect(f.state.pendingBoundaryMarker).toBeNull();
});

it("declines a result when the authoritative branch changes during the summary", async () => {
	const f = fixture();
	f.stream.mockImplementation(() => {
		f.session.appendMessage({
			role: "user",
			content: "A different objective instead.",
			timestamp: 4,
		});
		const stream = createAssistantMessageEventStream();
		stream.end({
			...assistant("summary"),
			content: [{ type: "text", text: VALID_STRUCTURED_SUMMARY }],
			stopReason: "stop",
		});
		return stream;
	});
	expect(await runBoundary(f)).toBeUndefined();
	expect(f.state.pendingBoundaryMarker).toBeNull();
	expect(f.state.lastCompactTime).toBe(0);
});

/**
 * Background extensions append session entries whenever their own work settles: the
 * post-turn linter posts a `custom_message`, PR review status posts a `custom_message`,
 * and other extensions persist state as `custom` entries. Those appends land inside the
 * summarization window on almost every automatic trigger, so an exact leaf comparison
 * discarded a finished, already-paid-for summary.
 */
function summaryStream(f: ReturnType<typeof fixture>, append: () => void) {
	f.stream.mockImplementation(() => {
		append();
		const stream = createAssistantMessageEventStream();
		stream.end({
			...assistant("summary"),
			content: [{ type: "text", text: VALID_STRUCTURED_SUMMARY }],
			stopReason: "stop",
		});
		return stream;
	});
}

it.each([
	[
		"a background lint result as a custom_message entry",
		(f: ReturnType<typeof fixture>) =>
			f.session.appendCustomMessageEntry(
				"post-turn-linter",
				"Post-turn lint check completed: findings.",
				true,
			),
	],
	[
		"extension state as a custom entry",
		(f: ReturnType<typeof fixture>) =>
			f.session.appendCustomEntry("codemode-store", { key: "value" }),
	],
	[
		"a label entry",
		(f: ReturnType<typeof fixture>) => {
			const target = f.session.getBranch()[0]?.id;
			if (!target) throw new Error("fixture branch is empty");
			f.session.appendLabelChange(target, "reviewed");
		},
	],
	[
		"a session_info entry",
		(f: ReturnType<typeof fixture>) => f.session.appendSessionInfo("triage"),
	],
	[
		"a usage entry that never reaches context",
		(f: ReturnType<typeof fixture>) =>
			f.session.appendUsage("helper", "test", "test", {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			}),
	],
	[
		"a thinking_level_change entry",
		(f: ReturnType<typeof fixture>) =>
			f.session.appendThinkingLevelChange("minimal"),
	],
	[
		"a model_change entry",
		(f: ReturnType<typeof fixture>) =>
			f.session.appendModelChange("test", "replacement"),
	],
])(
	"keeps the boundary draft when another extension appends %s during the summary",
	async (_label, append) => {
		const f = fixture();
		summaryStream(f, () => append(f));
		const boundary = await runBoundary(f);
		expect(boundary).toBeDefined();
		expect(f.state.pendingBoundaryMarker).not.toBeNull();
		expect(f.state.lastVerdict).toBeNull();
	},
);

/**
 * An entry type this build has never seen fails closed: the tolerated set is an
 * allow-list, so a future Pi entry type is treated as contradicting the draft until
 * Compact+ learns what it does.
 */
it("declines a result for an entry type this build does not know", async () => {
	const f = fixture();
	const known = f.session.getBranch();
	const capturedLeaf = known[known.length - 1]?.id;
	if (!capturedLeaf) throw new Error("fixture branch is empty");
	const futureEntry = {
		type: "future_entry_type",
		id: "future-entry",
		parentId: capturedLeaf,
		timestamp: "1970-01-01T00:00:00.000Z",
	} as unknown as (typeof known)[number];
	summaryStream(f, () => {
		vi.spyOn(f.ctx.sessionManager, "getBranch").mockReturnValue([
			...known,
			futureEntry,
		]);
		vi.spyOn(f.ctx.sessionManager, "getLeafId").mockReturnValue(futureEntry.id);
	});
	expect(await runBoundary(f)).toBeUndefined();
	expect(f.state.lastVerdict?.reason).toBe("compaction context changed");
	expect(f.state.pendingBoundaryMarker).toBeNull();
});

/**
 * A post-turn linter reads the compaction entry's details to learn which files the
 * summarised turns touched, so the boundary marker has to ride alongside those file
 * names rather than replace them.
 */
it("keeps the summarised file names in the boundary entry next to the boundary marker", async () => {
	const f = fixture();
	const boundary = (await runBoundary(f)) as
		| { entries: CompactionEntryDraft[] }
		| undefined;
	const draft = boundary?.entries?.[0];
	if (!draft) throw new Error("missing boundary draft");
	const details = draft.details as Record<string, unknown>;
	expect(details.modifiedFiles).toEqual(["old.ts"]);
	expect(typeof details.compactPlusBoundary).toBe("string");
	expect(details.compactPlusBoundary).toBe(f.state.pendingBoundaryMarker);
});

it("keeps an entry appended during the summary inside the compacted context", async () => {
	const f = fixture();
	summaryStream(f, () => {
		f.session.appendCustomMessageEntry(
			"post-turn-linter",
			"Post-turn lint check completed: findings.",
			true,
		);
	});
	const raw = await runBoundary(f);
	const draft = (raw as { entries?: CompactionEntryDraft[] })?.entries?.[0];
	if (!draft) throw new Error("missing boundary compaction draft");
	f.session.appendCompaction(
		draft.summary,
		draft.firstKeptEntryId,
		160_000,
		draft.details,
		true,
	);
	const kept = f.session.buildSessionProjection().messages;
	const keptText = kept
		.map((message) =>
			String(JSON.stringify((message as { content?: unknown }).content)),
		)
		.join("\n");
	expect(keptText).toContain("Post-turn lint check completed");
});

it("declines a result when a context edit changes summarized content during the summary", async () => {
	const f = fixture();
	const target = f.session.getBranch()[0]?.id;
	if (!target) throw new Error("fixture branch is empty");
	summaryStream(f, () => {
		f.session.appendContextEdit(target, {
			content: "Task: repair checkout instead.",
		});
	});
	expect(await runBoundary(f)).toBeUndefined();
	expect(f.state.pendingBoundaryMarker).toBeNull();
});

it("returns a custom compaction when another extension appends during the summary", async () => {
	const f = fixture();
	f.state.selectedMode = "standard";
	summaryStream(f, () => {
		f.session.appendCustomMessageEntry(
			"pr-review-status",
			"PR #398 review is still running.",
			false,
		);
	});
	const result = await runCustomHook(f);
	const summary = (result as { compaction?: { summary?: string } })?.compaction
		?.summary;
	expect(summary).toContain("## Current Objective");
	expect(f.state.lastVerdict?.kind).toBe("accepted");
});

/**
 * Queued user input is cheap to decline before the request is paid for and expensive to
 * throw away afterwards: Pi delivers the queued message after the compaction either way,
 * and it sits past the retained cut, so the summary stays correct without it.
 */
it("keeps a boundary summary that finished after the user queued new input", async () => {
	const f = fixture();
	summaryStream(f, () => {
		f.event.context?.pendingMessages.push({
			role: "user",
			content: "Use the new objective instead.",
			timestamp: 4,
		});
		vi.spyOn(f.ctx, "hasPendingMessages").mockReturnValue(true);
	});
	const raw = await runBoundary(f);
	const draft = (raw as { entries?: CompactionEntryDraft[] })?.entries?.[0];
	expect(draft?.summary).toContain("## Current Objective");
	expect(f.state.pendingBoundaryMarker).not.toBeNull();
	expect(f.ctx.compact).not.toHaveBeenCalled();
});

it("keeps a custom summary that finished after the user queued new input", async () => {
	const f = fixture();
	f.state.selectedMode = "standard";
	summaryStream(f, () => {
		vi.spyOn(f.ctx, "hasPendingMessages").mockReturnValue(true);
	});
	const result = await runCustomHook(f);
	const summary = (result as { compaction?: { summary?: string } })?.compaction
		?.summary;
	expect(summary).toContain("## Current Objective");
	expect(f.state.lastVerdict?.kind).toBe("accepted");
});

it("leaves the context unchanged when structured summary validation fails", async () => {
	const f = fixture();
	const before = f.session.buildSessionProjection().messages;
	f.stream.mockImplementation(() => {
		const stream = createAssistantMessageEventStream();
		stream.end({
			...assistant("summary"),
			content: [{ type: "text", text: "## Original Request\nA native prefix" }],
			stopReason: "stop",
		});
		return stream;
	});
	expect(await runBoundary(f)).toBeUndefined();
	expect(f.state.lastCompaction).toBeNull();
	expect(f.state.lastCompactTime).toBe(0);
	expect(f.session.buildSessionProjection().messages).toEqual(before);
	expect(f.ctx.compact).not.toHaveBeenCalled();
	expect(f.stream).toHaveBeenCalledOnce();
	expect(f.state.lastVerdict?.kind).toBe("deferred");
	expect(f.state.pendingCompaction).toBeNull();
	expect(f.persist).not.toHaveBeenCalled();
});

it("uses one structured request for a real Pi split-turn helper", async () => {
	const f = fixture();
	const source = f.session.buildSessionProjection().messages;
	const preparation = {
		messagesToSummarize: source.slice(0, 3),
		turnPrefixMessages: source.slice(3),
		isSplitTurn: true,
		firstKeptEntryId: f.event.messageEntryId,
		tokensBefore: 160_000,
		fileOps: {
			read: new Set<string>(),
			written: new Set<string>(),
			edited: new Set<string>(),
		},
		settings: { enabled: true, keepRecentTokens: 100, reserveTokens: 4096 },
	};
	const compatibility = resolveCompactionRuntimeCompatibility({
		event: {},
		modelRegistry: f.ctx.modelRegistry,
	});
	const attempt = await compact.runCustomCompaction(
		preparation,
		"standard",
		f.ctx,
		compatibility,
	);
	expect(attempt.fallbackReason).toBeNull();
	expect(attempt.result?.summary).toContain("## Current Objective");
	expect(attempt.result?.firstKeptEntryId).toBe(f.event.messageEntryId);
	expect(f.stream).toHaveBeenCalledOnce();
});

it("rejects stale completion without touching replacement-session state", async () => {
	const f = fixture();
	f.stream.mockImplementation(() => {
		f.state.reset();
		f.state.lastVerdict = { kind: "deferred", reason: "replacement session" };
		f.state.pendingBoundaryMarker = "replacement marker";
		const stream = createAssistantMessageEventStream();
		stream.end({
			...assistant("summary"),
			content: [{ type: "text", text: VALID_STRUCTURED_SUMMARY }],
			stopReason: "stop",
		});
		return stream;
	});
	expect(await runBoundary(f)).toBeUndefined();
	expect(f.state.pendingBoundaryMarker).toBe("replacement marker");
	expect(f.state.lastVerdict?.reason).toBe("replacement session");
});

it("compacts again after a system-bearing prior compaction", async () => {
	const f = fixture();
	f.session.appendMessage({
		role: "system",
		content: "System instructions",
		timestamp: 4,
	});
	f.session.appendCompaction(
		VALID_STRUCTURED_SUMMARY,
		f.event.messageEntryId,
		160_000,
		{ readFiles: ["prior.ts"], modifiedFiles: ["earlier.ts"] },
		false,
	);
	const message = assistant("next-call");
	const id = f.session.appendMessage(message);
	const result = {
		role: "toolResult" as const,
		toolCallId: "next-call",
		toolName: "bash",
		content: [{ type: "text" as const, text: "next output".repeat(100) }],
		isError: false,
		timestamp: 5,
	};
	const resultId = f.session.appendMessage(result);
	const projection = f.session.buildSessionProjection();
	expect(
		projection.entries.some(
			(entry) =>
				entry.sourceEntry.type === "compaction" && entry.messages.length === 2,
		),
	).toBe(true);
	f.event = {
		...f.event,
		message,
		messageEntryId: id,
		toolResults: [result],
		toolResultEntryIds: [resultId],
		turnIndex: 2,
		context: {
			...f.event.context,
			contextEntries: projection.entries,
			contextMessages: projection.messages,
		},
	};
	const boundary = (await runBoundary(f)) as
		| { entries: CompactionEntryDraft[] }
		| undefined;
	expect(boundary?.entries[0].details).toMatchObject({
		readFiles: ["prior.ts"],
		modifiedFiles: ["earlier.ts"],
	});
	expect(f.stream).toHaveBeenCalledOnce();
});

it("reconciles pending pruning captures against the committed projection", async () => {
	const f = fixture(true);
	const boundary = (await runBoundary(f)) as
		| { entries: CompactionEntryDraft[] }
		| undefined;
	const draft = boundary?.entries[0];
	expect(draft).toBeDefined();
	expect(f.state.toolOutputPruning.hasPending()).toBe(true);
	if (!draft) throw new Error("missing boundary draft");
	f.state.toolOutputPruning.addPendingBatch(
		{
			batchId: "historical",
			turnIndex: 0,
			timestamp: 0,
			recordIds: ["historical"],
		},
		[
			{
				...f.state.toolOutputPruning.pendingRecords[0],
				recordId: "historical",
				toolCallId: "old-call",
				shortRef: "t2",
			},
		],
	);
	f.session.appendCompaction(
		draft.summary,
		draft.firstKeptEntryId,
		160_000,
		draft.details,
		true,
	);
	await f.pi.events.get("turn_start")?.[0]?.({ type: "turn_start" }, f.ctx);
	expect(f.state.toolOutputPruning.pendingRecords).toEqual([
		expect.objectContaining({
			toolCallId: "latest-call",
			entryId: f.event.toolResultEntryIds[0],
		}),
	]);
	expect(f.state.toolOutputPruning.pendingBatches[0]?.recordIds).toEqual([
		f.state.toolOutputPruning.pendingRecords[0].recordId,
	]);
});

it("drops pending originals when a context edit replaces retained tool output", async () => {
	const f = fixture(true);
	const boundary = (await runBoundary(f)) as
		| { entries: CompactionEntryDraft[] }
		| undefined;
	const draft = boundary?.entries[0];
	if (!draft) throw new Error("missing boundary draft");
	expect(
		f.state.toolOutputPruning.pendingRecords[0]?.fallbackSnippets,
	).toContain("Latest result");
	f.session.appendCompaction(
		draft.summary,
		draft.firstKeptEntryId,
		160_000,
		draft.details,
		true,
	);
	f.session.appendContextEdit(f.event.toolResultEntryIds[0], {
		content: [{ type: "text", text: "Replacement output".repeat(100) }],
	});
	await f.pi.events.get("turn_start")?.[0]?.({ type: "turn_start" }, f.ctx);
	expect(f.state.toolOutputPruning.pendingRecords).toEqual([]);
	expect(f.state.toolOutputPruning.hasPending()).toBe(false);
});

it("does not race a tool-output pruning flush", async () => {
	const f = fixture();
	f.state.toolOutputPruning.isFlushing = true;
	expect(await runBoundary(f)).toBeUndefined();
	expect(f.stream).not.toHaveBeenCalled();
});

it("starts the boundary success cooldown at save observation rather than draft generation", async () => {
	vi.useFakeTimers();
	try {
		vi.setSystemTime(1000000);
		const f = fixture();
		const raw = (await f.pi.events.get("turn_end")?.[0]?.(f.event, f.ctx)) as {
			entries?: {
				summary: string;
				firstKeptEntryId: string;
				details: unknown;
			}[];
		};
		const draft = raw.entries?.[0];
		if (!draft) throw Error("missing boundary draft");
		vi.setSystemTime(1180000);
		f.session.appendCompaction(
			draft.summary,
			draft.firstKeptEntryId,
			160000,
			draft.details,
			true,
		);
		await f.pi.events.get("turn_start")?.[0]?.(
			{ type: "turn_start", turnIndex: 2, timestamp: 4 },
			f.ctx,
		);
		expect(f.state.lastCompaction?.timestamp).toBe(1000000);
		expect(f.state.lastCompactTime).toBe(1180000);
		expect(f.state.lastAttemptTime).toBe(0);
		expect(f.state.isOnCooldown(120000)).toBe(true);
	} finally {
		vi.useRealTimers();
	}
});
