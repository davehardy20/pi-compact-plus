import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildStatusSnapshot, formatStatusLines } from "../src/commands.js";
import { readCompactionAdmissionScope } from "../src/compaction-admission.js";
import { executeCompaction } from "../src/lifecycle.js";
import { CompactionState } from "../src/state.js";

const focus = {
	objective: "Repair",
	blockers: [],
	decisions: [],
	activeFiles: [],
	dependencyChain: [],
};
function fixture() {
	const manager = SessionManager.inMemory(process.cwd());
	const kept = manager.appendMessage({
		role: "user",
		content: "Task: repair.",
		timestamp: 1,
	});
	const compact = vi.fn();
	const ctx = {
		model: { provider: "offline", id: "test" },
		sessionManager: manager,
		compact,
		hasUI: false,
		getContextUsage: () => undefined,
	} as unknown as ExtensionContext;
	const state = new CompactionState();
	executeCompaction("standard", focus, state, ctx, {} as never);
	const request = compact.mock.calls[0][0];
	const result = {
		summary: "Saved summary",
		firstKeptEntryId: kept,
		tokensBefore: 200000,
		estimatedTokensAfter: 10000,
	};
	return { state, ctx, manager, kept, request, result };
}
afterEach(() => vi.useRealTimers());
describe("completion cooldown", () => {
	it.each([1000, 180000])(
		"starts a full cooldown after a %sms successful attempt",
		(elapsed) => {
			vi.useFakeTimers();
			vi.setSystemTime(1000000);
			const f = fixture();
			f.state.lastCompaction = {
				mode: "standard",
				triggerSource: "command",
				triggerReason: "manual",
				timestamp: Date.now(),
				focusTags: [],
				previousSummaryPresent: false,
				splitTurn: false,
				usageSource: "native",
				messagesSummarizedCount: 1,
				executionPath: "custom",
				fromExtension: true,
			};
			vi.setSystemTime(Date.now() + elapsed);
			f.manager.appendCompaction(
				f.result.summary,
				f.kept,
				f.result.tokensBefore,
			);
			f.request.onComplete(f.result);
			expect(f.state.lastCompactTime).toBe(Date.now());
			expect(f.state.lastCompaction.timestamp).toBe(1000000);
			expect(f.state.isOnCooldown(120000)).toBe(true);
			vi.setSystemTime(Date.now() + 120001);
			expect(f.state.isOnCooldown(120000)).toBe(false);
		},
	);
	it("backs off failed attempts from their start without claiming success", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1000000);
		const f = fixture();
		vi.setSystemTime(1010000);
		f.request.onError(Error("failed"));
		expect(f.state.lastCompactTime).toBe(0);
		expect(f.state.lastCompaction).toBeNull();
		expect(f.state.isOnCooldown(120000)).toBe(true);
		vi.setSystemTime(1120001);
		expect(f.state.isOnCooldown(120000)).toBe(false);
	});
	it("restores only matching completed checkpoint controls", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1000000);
		const f = fixture();
		f.manager.appendCompaction(f.result.summary, f.kept, f.result.tokensBefore);
		f.request.onComplete(f.result);
		const persisted = {
			lastCompactTime: f.state.lastCompactTime,
			lastCompactTokens: f.state.lastCompactTokens,
			admissionScope: readCompactionAdmissionScope(f.ctx),
		};
		const resumed = new CompactionState();
		resumed.restoreAdmission(persisted, f.ctx);
		expect(resumed.isOnCooldown(120000)).toBe(true);
		f.manager.branch(f.kept);
		resumed.reconcileAdmission(f.ctx);
		expect(resumed.isOnCooldown(120000)).toBe(false);
	});
	it("does not let an old callback change a newer attempt's backoff", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1000000);
		const f = fixture();
		f.state.reset();
		vi.setSystemTime(1010000);
		executeCompaction("standard", focus, f.state, f.ctx, {} as never);
		f.request.onComplete(f.result);
		expect(f.state.lastCompactTime).toBe(0);
		expect(f.state.isOnCooldown(120000)).toBe(true);
	});
	it("reports retry backoff separately from a successful-compaction cooldown", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1010000);
		const status = buildStatusSnapshot({
			usage: null,
			selectedMode: null,
			isCompacting: false,
			lastCompactTime: 0,
			lastAttemptTime: 1000000,
			lastCompaction: null,
			lastVerdict: null,
			lastInjectedEcho: null,
		});
		expect(status.cooldownActive).toBe(false);
		expect(status.attemptBackoffRemainingMs).toBe(110000);
		expect(formatStatusLines(status).join("\n")).toContain(
			"Attempt backoff (session): 110s remaining",
		);
	});
});
