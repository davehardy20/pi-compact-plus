import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { readCompactionAdmissionScope } from "../src/compaction-admission.js";
import { CompactionCoordinator } from "../src/compaction-coordinator.js";
import { registerCompactPlusEventHandlers } from "../src/events.js";
import { executeCompaction } from "../src/lifecycle.js";
import {
	loadTelemetryWithDiagnostics,
	saveTelemetryWithDiagnostics,
} from "../src/persist.js";
import { DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS } from "../src/settings.js";
import { CompactionState } from "../src/state.js";

function fixture() {
	const manager = SessionManager.inMemory(process.cwd());
	const user = manager.appendMessage({
		role: "user",
		content: "Task: finish the repair.",
		timestamp: 1,
	});
	const retained = manager.appendMessage({
		role: "user",
		content: "Retained instruction.",
		timestamp: 2,
	});
	const checkpoint = manager.appendCompaction(
		"Prior checkpoint.",
		retained,
		250_000,
	);
	const ctx = {
		mode: "tui",
		model: { provider: "test", id: "model", contextWindow: 300_000 },
		sessionManager: manager,
		compact: vi.fn(),
		hasUI: false,
		ui: { notify: vi.fn() },
		getContextUsage: () => ({ tokens: 205_000, percent: 75 }),
		isIdle: () => true,
		hasPendingMessages: () => false,
	} as unknown as ExtensionContext;
	const state = new CompactionState();
	const coordinator = new CompactionCoordinator({
		state,
		pi: {} as never,
		thresholdSettings: DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
		getEffectiveUsage: () => ({
			tokens: 205_000,
			percent: 75,
			contextWindow: 300_000,
			source: "native",
		}),
		persistTelemetrySnapshot: async () => {},
	});
	return { manager, user, retained, checkpoint, ctx, state, coordinator };
}

describe("session-scoped compaction admission", () => {
	it("does not import another same-model session's suppression baseline", async () => {
		const old = fixture();
		const current = fixture();
		current.state.restoreAdmission(
			{
				lastCompactTime: 1,
				lastCompactTokens: 210_000,
				admissionScope: readCompactionAdmissionScope(old.ctx),
			},
			current.ctx,
		);
		await current.coordinator.maybeAutoCompact(current.ctx, "turn_end", 0);
		expect(current.ctx.compact).toHaveBeenCalledOnce();
	});

	it("restores matching checkpoint guards and preserves descendant custom appends", () => {
		const f = fixture();
		const admissionScope = readCompactionAdmissionScope(f.ctx);
		f.manager.appendCustomEntry("background-state", { ready: true });
		f.state.restoreAdmission(
			{ lastCompactTime: 123, lastCompactTokens: 210_000, admissionScope },
			f.ctx,
		);
		expect(f.state.lastCompactTokens).toBe(210_000);
		expect(f.state.lastCompactTime).toBe(123);
		f.state.reconcileAdmission(f.ctx);
		expect(f.state.admissionScope).toEqual(admissionScope);
	});

	it.each([
		"legacy",
		"foreign-model",
		"rewind",
		"checkpoint-omission",
		"retained-edit",
	])("drops unverifiable restored guards: %s", (kind) => {
		const f = fixture();
		const admissionScope = readCompactionAdmissionScope(f.ctx);
		if (kind === "foreign-model" && f.ctx.model)
			f.ctx.model = { ...f.ctx.model, id: "other" };
		if (kind === "rewind") f.manager.branch(f.retained);
		if (kind === "checkpoint-omission")
			vi.spyOn(f.manager, "getBranch").mockReturnValue(
				f.manager.getBranch().filter((e) => e.id !== f.checkpoint),
			);
		if (kind === "retained-edit")
			f.manager.appendContextEdit(f.retained, {
				content: "Different retained task.",
			});
		f.state.restoreAdmission(
			{
				lastCompactTime: 123,
				lastCompactTokens: 210_000,
				admissionScope: kind === "legacy" ? undefined : admissionScope,
			},
			f.ctx,
		);
		expect(f.state.lastCompactTokens).toBe(0);
		expect(f.state.lastCompactTime).toBe(0);
		expect(f.state.admissionScope).toBeNull();
	});

	it("invalidates cooldown and same-turn suppression on an in-process tree rewind", async () => {
		const f = fixture();
		f.state.restoreAdmission(
			{
				lastCompactTime: Date.now(),
				lastCompactTokens: 210_000,
				admissionScope: readCompactionAdmissionScope(f.ctx),
			},
			f.ctx,
		);
		f.state.lastCompactTurnIndex = 0;
		f.state.isCompacting = true;
		f.state.selectedMode = "standard";
		const epoch = f.state.currentCompactionEpoch;
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		registerCompactPlusEventHandlers(
			{
				on: (event: string, handler: (...args: unknown[]) => unknown) => {
					handlers.set(event, handler);
				},
			} as never,
			{
				state: f.state,
				compactionCoordinator: f.coordinator,
				toolOutputPruning: { onSessionTree: vi.fn() } as never,
				persistTelemetrySnapshot: async () => {},
			},
		);
		f.manager.branch(f.retained);
		await handlers.get("session_tree")?.({}, f.ctx);
		expect(f.state.currentCompactionEpoch).toBeGreaterThan(epoch);
		expect(f.state.lastCompactTurnIndex).toBe(-1);
		expect(f.state.isCompacting).toBe(false);
		expect(f.state.selectedMode).toBeNull();
		await f.coordinator.maybeAutoCompact(f.ctx, "turn_end", 0);
		expect(f.ctx.compact).toHaveBeenCalledOnce();
	});

	it("rechecks context edits before automatic admission without a tree event", async () => {
		const f = fixture();
		f.state.restoreAdmission(
			{
				lastCompactTime: Date.now(),
				lastCompactTokens: 210_000,
				admissionScope: readCompactionAdmissionScope(f.ctx),
			},
			f.ctx,
		);
		f.manager.appendContextEdit(f.retained, null);
		await f.coordinator.maybeAutoCompact(f.ctx, "turn_end", 0);
		expect(f.ctx.compact).toHaveBeenCalledOnce();
	});

	it("rejects an old completion after rewind and allows the next attempt", () => {
		const f = fixture();
		f.state.restoreAdmission(
			{
				lastCompactTime: 123,
				lastCompactTokens: 210_000,
				admissionScope: readCompactionAdmissionScope(f.ctx),
			},
			f.ctx,
		);
		executeCompaction(
			"standard",
			{
				objective: "repair",
				blockers: [],
				decisions: [],
				activeFiles: [],
				dependencyChain: [],
			},
			f.state,
			f.ctx,
			{ sendUserMessage: vi.fn() } as never,
		);
		const complete = vi.mocked(f.ctx.compact).mock.calls[0][0]?.onComplete;
		f.manager.branch(f.retained);
		f.state.reconcileAdmission(f.ctx);
		complete?.({ estimatedTokensAfter: 99_000 } as never);
		expect(f.state.lastCompactTokens).toBe(0);
		expect(f.state.isCompacting).toBe(false);
	});
	it.each(["fresh", "legacy"])(
		"fences an unbound %s attempt even when the new branch has a checkpoint",
		(kind) => {
			const f = fixture();
			if (kind === "legacy")
				f.state.restoreAdmission(
					{ lastCompactTime: 123, lastCompactTokens: 210000 },
					f.ctx,
				);
			executeCompaction(
				"standard",
				{
					objective: "repair",
					blockers: [],
					decisions: [],
					activeFiles: [],
					dependencyChain: [],
				},
				f.state,
				f.ctx,
				{} as never,
			);
			const complete = vi.mocked(f.ctx.compact).mock.calls[0][0]?.onComplete;
			const epoch = f.state.currentCompactionEpoch;
			f.manager.branch(f.user);
			const other = f.manager.appendMessage({
				role: "user",
				content: "Different task",
				timestamp: 3,
			});
			f.manager.appendCompaction("Other summary", other, 200000);
			f.state.reconcileAdmission(f.ctx);
			expect(f.state.currentCompactionEpoch).toBeGreaterThan(epoch);
			complete?.({ estimatedTokensAfter: 99000 } as never);
			expect(f.state.lastCompactTokens).toBe(0);
			expect(f.state.admissionScope).toBeNull();
			expect(f.state.isCompacting).toBe(false);
		},
	);
	it.each(["missing", "mismatched", "saved"])(
		"binds callback estimates only to a matching new saved checkpoint: %s",
		(kind) => {
			const f = fixture();
			executeCompaction(
				"standard",
				{
					objective: "repair",
					blockers: [],
					decisions: [],
					activeFiles: [],
					dependencyChain: [],
				},
				f.state,
				f.ctx,
				{} as never,
			);
			const result = {
				summary: "New summary",
				firstKeptEntryId: f.retained,
				tokensBefore: 205000,
				estimatedTokensAfter: 99000,
			};
			if (kind !== "missing")
				f.manager.appendCompaction(
					kind === "saved" ? result.summary : "Different",
					f.retained,
					205000,
				);
			vi.mocked(f.ctx.compact).mock.calls[0][0]?.onComplete?.(result);
			expect(f.state.lastCompactTokens).toBe(kind === "saved" ? 205000 : 0);
			expect(f.state.admissionScope?.checkpointId ?? null).toBe(
				kind === "saved" ? f.manager.getLeafId() : null,
			);
		},
	);

	it("discards malformed scope without discarding historical diagnostics", async () => {
		const dir = mkdtempSync(join(tmpdir(), "compact-scope-"));
		try {
			const result = await saveTelemetryWithDiagnostics(
				{
					lastCompaction: null,
					lastFallbackReason: "history",
					lastInjectedEcho: "echo",
					lastCompactTime: 1,
					lastCompactTokens: 2,
					lastModelKey: null,
					admissionScope: { sessionId: "", checkpointId: "x", modelKey: "x" },
				},
				{ filePath: join(dir, "state.json") },
			);
			expect(result.saved).toBe(true);
			const loaded = await loadTelemetryWithDiagnostics({
				filePath: join(dir, "state.json"),
			});
			expect(loaded.telemetry?.admissionScope).toBeNull();
			expect(loaded.telemetry?.lastInjectedEcho).toBe("echo");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves the current final-turn candidate when reconciliation clears stale guards", async () => {
		const f = fixture();
		f.state.restoreAdmission(
			{
				lastCompactTime: Date.now(),
				lastCompactTokens: 210000,
				admissionScope: readCompactionAdmissionScope(f.ctx),
			},
			f.ctx,
		);
		f.manager.appendContextEdit(f.retained, { content: "Updated instruction" });
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		registerCompactPlusEventHandlers(
			{
				on: (event: string, handler: (...args: unknown[]) => unknown) => {
					handlers.set(event, handler);
				},
			} as never,
			{
				state: f.state,
				compactionCoordinator: f.coordinator,
				toolOutputPruning: {
					onTurnEnd: vi.fn(),
					hasPendingFlush: () => false,
				} as never,
				persistTelemetrySnapshot: async () => {},
			},
		);
		await handlers.get("turn_end")?.(
			{
				message: { role: "assistant", stopReason: "stop", content: [] },
				toolResults: [],
				turnIndex: 0,
			},
			f.ctx,
		);
		expect(f.state.pendingAutoCompactTurnIndex).toBe(0);
		await handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.ctx.compact).toHaveBeenCalledOnce();
	});

	it("round-trips scope with historical diagnostics through isolated persistence", async () => {
		const f = fixture();
		const dir = mkdtempSync(join(tmpdir(), "compact-admission-"));
		try {
			const filePath = join(dir, "telemetry.json");
			const admissionScope = readCompactionAdmissionScope(f.ctx);
			await saveTelemetryWithDiagnostics(
				{
					lastCompaction: null,
					lastFallbackReason: "historical reason",
					lastInjectedEcho: "historical echo",
					lastCompactTime: 123,
					lastCompactTokens: 210_000,
					lastModelKey: "test/model",
					admissionScope,
				},
				{ filePath },
			);
			const loaded = await loadTelemetryWithDiagnostics({ filePath });
			expect(loaded.issue).toBeNull();
			expect(loaded.telemetry?.admissionScope).toEqual(admissionScope);
			expect(loaded.telemetry?.lastInjectedEcho).toBe("historical echo");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
