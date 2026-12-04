import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import {
	type Model,
	registerApiProvider,
	unregisterApiProviders,
} from "@earendil-works/pi-ai/compat";
import * as projectSdk from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { CompactionCoordinator } from "../src/compaction-coordinator.js";
import { registerCompactPlusEventHandlers } from "../src/events.js";
import {
	DEFAULT_COMPACT_PLUS_SETTINGS,
	DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
} from "../src/settings.js";
import { CompactionState } from "../src/state.js";
import { ToolOutputPruningCoordinator } from "../src/tool-output-pruning/coordinator.js";
import { SUMMARIZER_SYSTEM_PROMPT } from "../src/tool-output-pruning/summarizer.js";
import { getEffectiveUsage } from "../src/usage.js";
import { resolvePiTestRuntime } from "./fixtures/pi-runtime-discovery.js";
import { VALID_STRUCTURED_SUMMARY } from "./fixtures/structured-summary.js";

const installedRoot = resolvePiTestRuntime("1.5.2", {
	root: process.env.PI_COMPACT_PLUS_TEST_PI_152_ROOT,
	required: process.env.PI_COMPACT_PLUS_TEST_REQUIRE_RUNTIMES === "1",
});
const API = "compact-plus-flush-fixture";
const PROVIDER = "offline-flush-fixture";
const cases = [
	"delayed final-message flush",
	"failed final-message flush",
	"overlapping manual flush",
	"manual flush with new input",
	"manual flush with late settled input",
	"manual flush with blocked input hook",
] as const;

const handoffRoot = process.env.PI_COMPACT_PLUS_TEST_HANDOFF_ROOT;
const runtimeCandidatesIncludingSdkHandoff = [
	"project 1.7.0",
	"compatibility 1.5.2",
	...(handoffRoot ? ["SDK handoff candidate"] : []),
];
for (const scenario of cases) {
	it.for(runtimeCandidatesIncludingSdkHandoff)(
		`%s SDK: ${scenario}`,
		async (version, test) => {
			if (version === "compatibility 1.5.2" && !installedRoot) {
				test.skip();
				return;
			}
			const sdk: typeof projectSdk =
				version === "project 1.7.0"
					? projectSdk
					: await import(
							pathToFileURL(
								join(
									version === "SDK handoff candidate"
										? (handoffRoot ?? "")
										: (installedRoot ?? ""),
									"dist/index.js",
								),
							).href
						);
			const root = mkdtempSync(join(tmpdir(), "compact-plus-flush-"));
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockRejectedValue(new Error("Unexpected network request"));
			const gate = deferred();
			const admissionGate = deferred();
			const summaryGate = deferred();
			const supportedHandoff = version === "SDK handoff candidate";
			const lateSettlement =
				scenario === "manual flush with late settled input";
			const blockedInput = scenario === "manual flush with blocked input hook";
			const heldAdmission = lateSettlement || blockedInput;
			const state = new CompactionState();
			const pruning = new ToolOutputPruningCoordinator({
				state: state.toolOutputPruning,
				getSettings: () => ({
					...DEFAULT_COMPACT_PLUS_SETTINGS,
					experimentalToolOutputPruning: true,
					toolOutputPruningMode: "agent-message",
					toolOutputPruneExcludedTools: [],
					toolOutputPruneIncludedTools: [],
				}),
			});
			const order: string[] = [];
			const delivered: string[] = [];
			const manual =
				scenario.startsWith("manual") || scenario.startsWith("overlapping");
			let host: projectSdk.AgentSession | undefined;
			let run: Promise<void> | undefined;
			let followup: Promise<void> | undefined;
			let manualFlush: ReturnType<typeof pruning.manualFlush> | undefined;
			try {
				writeFileSync(
					join(root, "tool-output.txt"),
					"Fixture tool output. ".repeat(250),
				);
				const model: Model<typeof API> = {
					id: "offline-model",
					name: "Offline flush fixture",
					provider: PROVIDER,
					api: API,
					baseUrl: "https://example.invalid",
					reasoning: false,
					input: ["text"],
					contextWindow: 65_536,
					maxTokens: 4096,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				};
				const runtime = await sdk.ModelRuntime.create({
					modelsPath: null,
					credentials: new InMemoryCredentialStore(),
					refreshOnCreate: false,
					allowModelNetwork: false,
				});
				let replies = 0;
				const agentStream = vi.fn((_model: unknown, context: Context) => {
					const stream = createAssistantMessageEventStream();
					const summary = (
						context.systemPrompt ?? getCurrentSystemPrompt(context.messages)
					).startsWith("You are a context summarization assistant.");
					if (!summary) {
						replies++;
						delivered.push(JSON.stringify(context.messages.at(-1)?.content));
					}
					const message = reply(
						summary ? VALID_STRUCTURED_SUMMARY : "Finished the fixture.",
					);
					if (!summary && replies === 1) {
						message.stopReason = "toolUse";
						message.content = [
							{
								type: "toolCall",
								id: "fixture-call",
								name: "offline_output",
								arguments: { path: "tool-output.txt" },
							},
						];
					}
					if (summary && heldAdmission) {
						void summaryGate.promise.then(() => stream.end(message));
					} else {
						stream.end(message);
					}
					return stream;
				});
				runtime.registerProvider(PROVIDER, {
					api: API,
					baseUrl: model.baseUrl,
					models: [model],
					streamSimple: (requestModel, context) =>
						getCurrentSystemPrompt(context.messages) ===
						SUMMARIZER_SYSTEM_PROMPT
							? pruningStream()
							: agentStream(requestModel, context),
				});
				await runtime.setRuntimeApiKey(PROVIDER, "synthetic-offline-test-only");
				const pruningStream = vi.fn(() => {
					const stream = createAssistantMessageEventStream();
					order.push("pruning:start");
					const records =
						state.toolOutputPruning.pendingSnapshot().pendingRecords;
					void gate.promise.then(() => {
						order.push("pruning:end");
						const result = reply(
							JSON.stringify({
								summaries: records.map((record) => ({
									recordId: record.recordId,
									ref: record.shortRef,
									summary: "Fixture output retained for recovery.",
								})),
							}),
						);
						if (scenario === "failed final-message flush") {
							result.stopReason = "error";
							result.errorMessage = "Offline fixture failure";
						}
						stream.end(result);
					});
					return stream;
				});
				registerApiProvider(
					{ api: API, stream: pruningStream, streamSimple: pruningStream },
					API,
				);
				const settings = sdk.SettingsManager.inMemory({
					compaction: {
						enabled: false,
						reserveTokens: 4096,
						keepRecentTokens: 100,
					},
					cacheWarming: "off",
				});
				const manager = sdk.SessionManager.inMemory(root);
				for (const text of [
					"Earlier task. ".repeat(1000),
					"Keep the follow-up. ".repeat(150),
				]) {
					manager.appendMessage({
						role: "user",
						content: text,
						timestamp: Date.now(),
					});
					manager.appendMessage(reply("Acknowledged."));
				}
				let finalMessageSeen = false;
				const extension: projectSdk.ExtensionFactory = (pi) => {
					const coordinator = new CompactionCoordinator({
						state,
						pi,
						thresholdSettings: DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
						// Exercise settled compaction, not the separate post-tool transaction.
						getEffectiveUsage: (ctx) =>
							finalMessageSeen ? getEffectiveUsage(ctx) : null,
						persistTelemetrySnapshot: vi.fn(),
					});
					pi.on("message_end", (event) => {
						if (
							event.message.role === "assistant" &&
							event.message.stopReason === "stop"
						) {
							finalMessageSeen = true;
							order.push("final:message_end");
						}
					});
					pi.on("agent_settled", () => {
						order.push("agent_settled");
						if (scenario === "manual flush with new input" && !followup) {
							// Submit during actual SDK settlement, where Pi defers it
							// outside the queues visible to hasPendingMessages().
							followup = host?.prompt(
								"New input supersedes waiting compaction.",
							);
						}
					});
					pi.on("input", async (event) => {
						if (blockedInput && event.text.includes("New input supersedes")) {
							order.push("admission:blocked");
							await admissionGate.promise;
						}
						return { action: "continue" };
					});
					// Keep real event handlers, but skip persisted telemetry loading:
					// this fixture owns fresh state and must not read Dave's state file.
					const eventPi = new Proxy(pi, {
						get(target, key) {
							if (key !== "on") return Reflect.get(target, key);
							return (name: string, handler: unknown) => {
								if (name !== "session_start") {
									return Reflect.apply(target.on, target, [name, handler]);
								}
							};
						},
					});
					registerCompactPlusEventHandlers(eventPi, {
						state,
						toolOutputPruning: pruning,
						compactionCoordinator: coordinator,
						persistTelemetrySnapshot: vi.fn(),
					});
					pi.on("agent_settled", async () => {
						if (lateSettlement && !followup) {
							followup = host?.prompt(
								"New input supersedes waiting compaction.",
							);
							order.push("admission:blocked");
							await admissionGate.promise;
						}
					});
					pi.on("turn_end", (event, ctx) => {
						const stopReason =
							event.message.role === "assistant"
								? event.message.stopReason
								: undefined;
						order.push(
							stopReason === "stop" ? "final:turn_end" : "tool:turn_end",
						);
						if (manual && stopReason === "toolUse") {
							// Same command path as /compact-plus tool-prune flush, left
							// running while the final assistant response completes.
							manualFlush = pruning.manualFlush(ctx, pi);
							// A second no-op request must not hide the real active flush.
							return pruning.manualFlush(ctx, pi).then((result) => {
								expect(result.error).toBe("already flushing");
							});
						}
					});
					pi.on("session_before_compact", () => {
						order.push("compact:start");
					});
					pi.on("session_compact", () => {
						order.push("compact:commit");
					});
				};
				const loader = new sdk.DefaultResourceLoader({
					cwd: root,
					agentDir: root,
					settingsManager: settings,
					noExtensions: true,
					noSkills: true,
					noThemes: true,
					noPromptTemplates: true,
					noContextFiles: true,
					systemPrompt: "Offline fixture",
					extensionFactories: [extension],
				});
				await loader.reload();
				({ session: host } = await sdk.createAgentSession({
					cwd: root,
					agentDir: root,
					model: runtime.getModel(PROVIDER, model.id),
					modelRuntime: runtime,
					resourceLoader: loader,
					settingsManager: settings,
					sessionManager: manager,
					tools: ["offline_output"],
					customTools: [
						{ ...sdk.createReadTool(root), name: "offline_output" },
					],
				}));
				const errors: unknown[] = [];
				await host.bindExtensions({
					mode: "tui",
					onError: (e) => errors.push(e),
				});
				run = host.prompt(
					"Read tool-output.txt with offline_output, then finish.",
				);
				await vi.waitFor(() => expect(pruningStream).toHaveBeenCalledTimes(1));
				// Drain the event-loop microtasks. A non-awaited message_end would
				// now reach final turn_end/agent_settled while the gate stays closed.
				await new Promise<void>((resolve) => setImmediate(resolve));
				if (scenario !== "manual flush with new input") {
					expect(state.toolOutputPruning.isFlushing).toBe(true);
					expect(pruning.hasPendingFlush()).toBe(true);
				}
				// A new run resets the public flags but does not end the provider
				// operation; both guards must still report that active work.
				expect(pruning.hasPendingFlush()).toBe(true);
				expect(pruning.waitForPendingFlush()).toBeDefined();
				expect(order).not.toContain("compact:start");
				if (manual) {
					expect(order).toContain("agent_settled");
					expect(state.pendingAutoCompactTurnIndex).toBeNull();
				} else {
					expect(order).not.toContain("final:turn_end");
					expect(order).not.toContain("agent_settled");
				}
				if (scenario === "manual flush with new input") {
					expect(followup).toBeDefined();
					await vi.waitFor(() => {
						expect(
							delivered.some((text) => text.includes("New input supersedes")),
						).toBe(true);
					});
					await followup;
					expect(order).not.toContain("compact:start");
				}
				if (heldAdmission) {
					if (blockedInput) {
						await run;
						followup = host.prompt("New input supersedes waiting compaction.");
						void followup.catch(() => {});
					}
					await vi.waitFor(() => expect(order).toContain("admission:blocked"));
					gate.resolve();
					await manualFlush;
					await new Promise<void>((resolve) => setImmediate(resolve));
					await new Promise<void>((resolve) => setImmediate(resolve));
					expect(order).not.toContain("compact:start");
					admissionGate.resolve();
					summaryGate.resolve();
					await followup;
				}
				gate.resolve();
				await run;
				await manualFlush;
				if (manual) {
					// Unsupported SDKs drop overlaps. A supporting SDK admits an
					// unsuperseded candidate only after pruning and all settlement handlers.
					await new Promise<void>((resolve) => setImmediate(resolve));
					await new Promise<void>((resolve) => setImmediate(resolve));
					expect(order.indexOf("agent_settled")).toBeLessThan(
						order.indexOf("pruning:end"),
					);
					if (heldAdmission) {
						await vi.waitFor(() => expect(order).toContain("compact:commit"));
						expect(order.indexOf("pruning:end")).toBeLessThan(
							order.indexOf("compact:start"),
						);
					} else if (supportedHandoff) {
						await vi.waitFor(() => expect(order).toContain("compact:commit"));
						expect(order.indexOf("pruning:end")).toBeLessThan(
							order.indexOf("compact:start"),
						);
					} else {
						expect(order).not.toContain("compact:start");
					}
					if (followup) {
						expect(
							delivered.some((text) => text.includes("New input supersedes")),
						).toBe(true);
					}
				} else {
					await vi.waitFor(() => expect(order).toContain("compact:commit"));
					expect(order.indexOf("pruning:end")).toBeLessThan(
						order.indexOf("final:turn_end"),
					);
					expect(order.indexOf("final:turn_end")).toBeLessThan(
						order.indexOf("agent_settled"),
					);
					expect(order.indexOf("agent_settled")).toBeLessThan(
						order.indexOf("compact:start"),
					);
				}
				const expectedCompactions =
					!manual || heldAdmission || supportedHandoff ? 1 : 0;
				expect(order.filter((e) => e === "compact:start")).toHaveLength(
					expectedCompactions,
				);
				expect(
					manager.getEntries().filter((e) => e.type === "compaction"),
				).toHaveLength(expectedCompactions);
				expect(pruningStream).toHaveBeenCalledTimes(1);
				if (scenario === "manual flush with new input") {
					await expect(manualFlush).resolves.toMatchObject({
						ok: false,
						error: "flush superseded",
					});
					expect(state.toolOutputPruning.lastSummaryStatus).toBeNull();
					expect(
						manager.getEntries().filter((e) => e.type === "custom"),
					).toEqual([]);
				} else {
					expect(state.toolOutputPruning.lastSummaryStatus).toBe(
						scenario === "failed final-message flush" ? "error" : "ok",
					);
				}
				expect(pruning.hasPendingFlush()).toBe(false);
				expect(
					manager
						.getEntries()
						.filter(
							(e) => e.type === "message" && e.message.role === "toolResult",
						),
				).toHaveLength(1);
				expect(errors).toEqual([]);
				expect(fetchSpy).not.toHaveBeenCalled();
			} finally {
				gate.resolve();
				admissionGate.resolve();
				summaryGate.resolve();
				await run?.catch(() => {});
				await followup?.catch(() => {});
				await manualFlush?.catch(() => {});
				host?.dispose();
				unregisterApiProviders(API);
				fetchSpy.mockRestore();
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: API,
		provider: PROVIDER,
		model: "offline-model",
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 50_000,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 50_001,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}
