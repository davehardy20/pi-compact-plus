import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPendingBatches } from "../../src/tool-output-pruning/lifecycle.js";
import { ToolOutputPruningState } from "../../src/tool-output-pruning/state.js";
import type { SummarizeBatchResult } from "../../src/tool-output-pruning/summarizer.js";
import {
	makePendingBatch,
	makeToolOutputPruningSettings,
	makeToolOutputRecord,
	makeToolResult,
} from "../fixtures/tool-output-pruning.js";

const mocks = vi.hoisted(() => ({ summarizeBatch: vi.fn() }));
vi.mock(
	"../../src/tool-output-pruning/summarizer.js",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../src/tool-output-pruning/summarizer.js")
		>()),
		...mocks,
	}),
);
const settings = makeToolOutputPruningSettings();
const ctx = {
	model: {
		id: "offline",
		provider: "test",
		api: "openai-completions",
		contextWindow: 128000,
		maxTokens: 4096,
	} as never,
	hasUI: false,
	ui: { notify: vi.fn() },
	modelRegistry: { find: vi.fn(), getApiKeyAndHeaders: vi.fn() },
	signal: new AbortController().signal,
};

function fixture() {
	const state = new ToolOutputPruningState();
	const record = makeToolOutputRecord();
	state.addPendingBatch(makePendingBatch(), [record]);
	const entries = [
		{
			type: "message",
			id: "e1",
			message: makeToolResult({ text: "original-output" }),
		},
	];
	const pi = { appendEntry: vi.fn() };
	return { state, entries, pi };
}

function deferred<T>() {
	let reject: (reason: Error) => void = () => {
		throw new Error("uninitialized deferred");
	};
	let settle: (value: T) => void = () => {
		throw new Error("uninitialized deferred");
	};
	const promise = new Promise<T>((resolve, fail) => {
		settle = resolve;
		reject = fail;
	});
	return { promise, resolve: settle, reject };
}

beforeEach(() => {
	vi.resetAllMocks();
});

describe("pruning flush ownership", () => {
	it.each(["success", "failure", "exception"] as const)(
		"preserves newer state when a superseded flush settles with %s",
		async (outcome) => {
			const { state, entries, pi } = fixture();
			const gate = deferred<SummarizeBatchResult>();
			mocks.summarizeBatch.mockReturnValueOnce(gate.promise);
			const oldFlush = flushPendingBatches(state, settings, ctx, entries, pi);
			state.resetPending();
			const fresh = makeToolOutputRecord({ recordId: "fresh", shortRef: "t2" });
			state.addPendingBatch(
				makePendingBatch({ batchId: "fresh", recordIds: [fresh.recordId] }),
				[fresh],
			);
			const finalized = makeToolOutputRecord({
				recordId: "new-finalized",
				entryId: "new-entry",
				summary: "fresh-summary",
			});
			state.replaceFinalizedRecords([finalized]);
			state.beginFlush();
			if (outcome === "exception") {
				gate.reject(new Error("fixture failure"));
			} else
				gate.resolve(
					outcome === "failure"
						? { ok: false, aborted: false, error: "fixture failure" }
						: {
								ok: true,
								summaries: new Map([["r1", "old-summary"]]),
								totalChars: 11,
							},
				);
			await oldFlush;
			expect(state.pendingSnapshot().pendingRecords).toEqual([fresh]);
			expect(state.finalizedSnapshot()).toEqual([finalized]);
			expect(state.isFlushing).toBe(true);
			expect(pi.appendEntry).not.toHaveBeenCalled();
		},
	);

	it("retains captures added while the same flush is in flight", async () => {
		const { state, entries, pi } = fixture();
		const gate = deferred<SummarizeBatchResult>();
		mocks.summarizeBatch.mockReturnValueOnce(gate.promise);
		const pending = flushPendingBatches(state, settings, ctx, entries, pi);
		const fresh = makeToolOutputRecord({
			recordId: "fresh",
			toolCallId: "next-call",
			shortRef: "t2",
		});
		state.addPendingBatch(
			makePendingBatch({ batchId: "next-batch", recordIds: [fresh.recordId] }),
			[fresh],
		);
		gate.resolve({
			ok: true,
			summaries: new Map([["r1", "old-summary"]]),
			totalChars: 11,
		});
		const result = await pending;
		expect(result.ok).toBe(true);
		expect(state.pendingSnapshot().pendingRecords).toEqual([fresh]);
		expect(state.isFlushing).toBe(false);
	});

	it("aborts the owned request on a reset", async () => {
		const { state, entries, pi } = fixture();
		const gate = deferred<SummarizeBatchResult>();
		mocks.summarizeBatch.mockImplementationOnce(
			(_inputs, _settings, _ctx, options: { signal: AbortSignal }) => {
				expect(options.signal.aborted).toBe(false);
				options.signal.addEventListener(
					"abort",
					() => gate.resolve({ ok: false, aborted: true, error: "aborted" }),
					{ once: true },
				);
				return gate.promise;
			},
		);
		const pending = flushPendingBatches(state, settings, ctx, entries, pi);
		state.reset();
		await expect(pending).resolves.toMatchObject({ ok: false });
		expect(pi.appendEntry).not.toHaveBeenCalled();
	});

	it("forwards context cancellation to summarization", async () => {
		const { state, entries, pi } = fixture();
		mocks.summarizeBatch.mockResolvedValue({
			ok: false,
			aborted: true,
			error: "aborted",
		});
		await flushPendingBatches(state, settings, ctx, entries, pi);
		expect(mocks.summarizeBatch).toHaveBeenCalledWith(
			expect.any(Array),
			settings,
			ctx,
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
	});
});
