import { describe, expect, it, vi } from "vitest";
import type { PersistedTelemetry } from "../src/persist.js";
import { resolveCompactPlusSettings } from "../src/settings.js";
import { createTelemetryWriter } from "../src/telemetry-writer.js";
import { ToolOutputPruningCoordinator } from "../src/tool-output-pruning/coordinator.js";
import { ToolOutputPruningState } from "../src/tool-output-pruning/state.js";

const base = (): Omit<PersistedTelemetry, "version"> => ({
	lastCompaction: null,
	lastFallbackReason: null,
	lastInjectedEcho: "same echo",
	lastCompactTime: 1,
	lastCompactTokens: 2,
	lastModelKey: "offline/test",
	admissionScope: null,
});
describe("context path work", () => {
	it.each([false, true])(
		"does not inspect branches when disabled or without finalized records (enabled=%s)",
		(enabled) => {
			const settings = {
				...resolveCompactPlusSettings({}, {}),
				experimentalToolOutputPruning: enabled,
				toolOutputPruningMode: "agent-message" as const,
			};
			const state = new ToolOutputPruningState();
			if (!enabled) state.finalizedRecords = [{} as never];
			const getSettings = vi.fn(() => settings);
			const getBranch = vi.fn(() => {
				throw Error("branch must not be read");
			});
			const coordinator = new ToolOutputPruningCoordinator({
				state,
				getSettings,
			});
			expect(
				coordinator.transformContext([], {
					sessionManager: { getBranch },
				} as never),
			).toBeUndefined();
			expect(getBranch).not.toHaveBeenCalled();
			expect(getSettings).toHaveBeenCalledOnce();
		},
	);
	it("re-resolves settings and begins branch checks when pruning becomes enabled", () => {
		const settings = {
			...resolveCompactPlusSettings({}, {}),
			experimentalToolOutputPruning: false,
			toolOutputPruningMode: "agent-message" as const,
		};
		const state = new ToolOutputPruningState();
		state.finalizedRecords = [{} as never];
		const getBranch = vi.fn(() => []);
		const coordinator = new ToolOutputPruningCoordinator({
			state,
			getSettings: () => settings,
		});
		const ctx = { sessionManager: { getBranch } };
		coordinator.transformContext([], ctx);
		expect(getBranch).not.toHaveBeenCalled();
		settings.experimentalToolOutputPruning = true;
		coordinator.transformContext([], ctx);
		expect(getBranch).toHaveBeenCalledOnce();
	});

	it("deduplicates only complete acknowledged snapshots while preserving changed controls", async () => {
		const current = base();
		const save = vi.fn(async () => ({ saved: true, issue: null }));
		const writer = createTelemetryWriter({
			snapshot: () => current,
			save,
			reportIssue: vi.fn(),
		});
		await writer.persist();
		await writer.persist();
		expect(save).toHaveBeenCalledTimes(1);
		current.lastCompactTime = 3;
		await writer.persist();
		expect(save).toHaveBeenCalledTimes(2);
		current.admissionScope = {
			sessionId: "s",
			checkpointId: "c",
			modelKey: "offline/test",
		};
		await writer.persist();
		expect(save).toHaveBeenCalledTimes(3);
	});
	it("retries identical snapshots after a resolved unsuccessful save", async () => {
		const save = vi
			.fn()
			.mockResolvedValueOnce({ saved: false, issue: null })
			.mockResolvedValue({ saved: true, issue: null });
		const writer = createTelemetryWriter({
			snapshot: base,
			save,
			reportIssue: vi.fn(),
		});
		await writer.persist();
		await writer.persist();
		await writer.persist();
		expect(save).toHaveBeenCalledTimes(2);
	});
	it("captures nested snapshot values before queued writes and never exposes mutable state", async () => {
		const current = base();
		current.admissionScope = {
			sessionId: "s",
			checkpointId: "before",
			modelKey: "m",
		};
		const save = vi.fn(async (_value: Omit<PersistedTelemetry, "version">) => ({
			saved: true,
			issue: null,
		}));
		const writer = createTelemetryWriter({
			snapshot: () => current,
			save,
			reportIssue: vi.fn(),
		});
		const pending = writer.persist();
		current.admissionScope = {
			...current.admissionScope,
			checkpointId: "after",
		};
		await pending;
		expect(save.mock.calls[0][0].admissionScope?.checkpointId).toBe("before");
	});
	it("waits for queued duplicate acknowledgement and forgets it at a session boundary", async () => {
		let finish!: (result: { saved: boolean; issue: null }) => void;
		const save = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finish = resolve;
					}),
			)
			.mockResolvedValue({ saved: true, issue: null });
		const writer = createTelemetryWriter({
			snapshot: base,
			save,
			reportIssue: vi.fn(),
		});
		const a = writer.persist();
		const b = writer.persist();
		let drained = false;
		const drain = writer.drain().then(() => {
			drained = true;
		});
		await Promise.resolve();
		expect(drained).toBe(false);
		expect(save).toHaveBeenCalledTimes(1);
		finish({ saved: true, issue: null });
		await Promise.all([a, b, drain]);
		expect(save).toHaveBeenCalledTimes(1);
		writer.forgetAcknowledgement();
		await writer.persist();
		expect(save).toHaveBeenCalledTimes(2);
	});
});
