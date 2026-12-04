import {
	createAssistantMessageEventStream,
	type Model,
} from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { summarizeBatch } from "../../src/tool-output-pruning/summarizer.js";
import { makeToolOutputPruningSettings } from "../fixtures/tool-output-pruning.js";

const mocks = vi.hoisted(() => ({ completeSimple: vi.fn() }));
vi.mock("@earendil-works/pi-ai", async (original) => ({
	...(await original<typeof import("@earendil-works/pi-ai")>()),
	completeSimple: mocks.completeSimple,
}));

const model = {
	id: "fixture",
	name: "fixture",
	api: "openai-completions",
	provider: "fixture",
	baseUrl: "https://original.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 128000,
	maxTokens: 4096,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} satisfies Model<"openai-completions">;
const settings = makeToolOutputPruningSettings();
const inputs = [
	{
		recordId: "r1",
		shortRef: "t1",
		toolCallId: "tc1",
		toolName: "bash",
		text: "fixture-output",
		isError: false,
		argsPreview: null,
	},
];
const response = {
	role: "assistant" as const,
	api: model.api,
	provider: model.provider,
	model: model.id,
	timestamp: 1,
	stopReason: "stop" as const,
	content: [
		{
			type: "text" as const,
			text: JSON.stringify({
				summaries: [{ recordId: "r1", ref: "t1", summary: "fixture-summary" }],
			}),
		},
	],
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
};
function fixture() {
	const controller = new AbortController();
	const getApiKeyAndHeaders = vi.fn(
		async (): ReturnType<ModelRegistry["getApiKeyAndHeaders"]> => ({
			ok: true,
			apiKey: "fixture-key",
			baseUrl: "https://resolved.invalid",
			env: { FIXTURE: "1" },
		}),
	);
	const ctx = {
		model,
		signal: controller.signal,
		hasUI: false,
		ui: { notify: vi.fn() },
		modelRegistry: { find: vi.fn(), getApiKeyAndHeaders },
	};
	return { controller, ctx, getApiKeyAndHeaders };
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.completeSimple.mockResolvedValue(response);
});

describe("pruning provider routing and cancellation", () => {
	it("retains auth endpoint and environment on the legacy route", async () => {
		const { ctx } = fixture();
		const result = await summarizeBatch(inputs, settings, ctx);
		expect(result.ok).toBe(true);
		expect(mocks.completeSimple).toHaveBeenCalledWith(
			expect.objectContaining({ baseUrl: "https://resolved.invalid" }),
			expect.any(Object),
			expect.objectContaining({ env: { FIXTURE: "1" }, apiKey: "fixture-key" }),
		);
	});

	it("uses the registry stream without resolving auth through a separate path", async () => {
		const { ctx, getApiKeyAndHeaders } = fixture();
		const streamSimple = vi.fn(() => {
			const stream = createAssistantMessageEventStream();
			stream.end(response);
			return stream;
		});
		const result = await summarizeBatch(inputs, settings, {
			...ctx,
			modelRegistry: { ...ctx.modelRegistry, streamSimple },
		});
		expect(result.ok).toBe(true);
		expect(streamSimple).toHaveBeenCalledOnce();
		expect(getApiKeyAndHeaders).not.toHaveBeenCalled();
		expect(mocks.completeSimple).not.toHaveBeenCalled();
	});

	it("does not resolve auth or dispatch when the context is already aborted", async () => {
		const { controller, ctx, getApiKeyAndHeaders } = fixture();
		controller.abort();
		const result = await summarizeBatch(inputs, settings, ctx);
		expect(result).toMatchObject({ ok: false, aborted: true });
		expect(getApiKeyAndHeaders).not.toHaveBeenCalled();
		expect(mocks.completeSimple).not.toHaveBeenCalled();
	});

	it("does not dispatch after cancellation during authentication", async () => {
		const { controller, ctx, getApiKeyAndHeaders } = fixture();
		getApiKeyAndHeaders.mockImplementation(async () => {
			controller.abort();
			return { ok: true, apiKey: "fixture" };
		});
		const result = await summarizeBatch(inputs, settings, ctx);
		expect(result).toMatchObject({ ok: false, aborted: true });
		expect(mocks.completeSimple).not.toHaveBeenCalled();
	});

	it("propagates cancellation to the registry and rejects late success", async () => {
		const { controller, ctx } = fixture();
		const stream = createAssistantMessageEventStream();
		const streamSimple = vi.fn(() => stream);
		const pending = summarizeBatch(inputs, settings, {
			...ctx,
			modelRegistry: { ...ctx.modelRegistry, streamSimple },
		});
		controller.abort();
		stream.end(response);
		const result = await pending;
		expect(streamSimple).toHaveBeenCalledWith(
			model,
			expect.any(Object),
			expect.objectContaining({
				signal: expect.objectContaining({ aborted: true }),
			}),
		);
		expect(result).toMatchObject({ ok: false, aborted: true });
	});
});
