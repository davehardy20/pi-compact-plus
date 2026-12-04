import {
	createAssistantMessageEventStream,
	InMemoryCredentialStore,
	type Model,
} from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { summarizeBatch } from "../../src/tool-output-pruning/summarizer.js";
import { makeToolOutputPruningSettings } from "../fixtures/tool-output-pruning.js";

it("uses the real Pi provider's resolved endpoint, headers and environment", async () => {
	const runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const registry = new ModelRegistry(runtime);
	const model = {
		id: "fixture",
		name: "fixture",
		api: "openai-completions",
		provider: "pruning-route-fixture",
		baseUrl: "https://original.invalid",
		reasoning: false,
		input: ["text"],
		contextWindow: 128000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} satisfies Model<"openai-completions">;
	let dispatched = 0;
	registry.registerProvider({
		id: model.provider,
		name: "Offline pruning route",
		auth: {
			apiKey: {
				name: "fixture",
				resolve: async () => ({
					auth: {
						apiKey: "fixture-key",
						baseUrl: "https://resolved.invalid",
						headers: { "x-fixture": "1" },
					},
					env: { FIXTURE: "1" },
				}),
			},
		},
		getModels: () => [model],
		stream: () => {
			throw new Error("Unexpected raw provider route");
		},
		streamSimple: (requestModel, _context, options) => {
			dispatched++;
			expect(requestModel.baseUrl).toBe("https://resolved.invalid");
			expect(options).toMatchObject({
				apiKey: "fixture-key",
				headers: { "x-fixture": "1" },
				env: { FIXTURE: "1" },
			});
			const stream = createAssistantMessageEventStream();
			stream.end({
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: 1,
				stopReason: "stop",
				content: [
					{
						type: "text",
						text: JSON.stringify({
							summaries: [
								{ recordId: "r1", ref: "t1", summary: "fixture-summary" },
							],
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
			});
			return stream;
		},
	});
	const result = await summarizeBatch(
		[
			{
				recordId: "r1",
				shortRef: "t1",
				toolCallId: "tc1",
				toolName: "bash",
				text: "fixture-output",
				isError: false,
				argsPreview: null,
			},
		],
		makeToolOutputPruningSettings(),
		{ model, modelRegistry: registry, hasUI: false, ui: { notify: () => {} } },
	);
	expect(result.ok).toBe(true);
	expect(dispatched).toBe(1);
});
