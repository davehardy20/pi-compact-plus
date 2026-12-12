import { describe, expect, it, vi } from "vitest";
import {
	CompactionCoordinator,
	STRUCTURAL_DEPTH_BUDGET,
} from "../src/compaction-coordinator.js";
import { DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS } from "../src/settings.js";
import { CompactionState } from "../src/state.js";

function inspect(payload: unknown) {
	const state = new CompactionState();
	const coordinator = new CompactionCoordinator({
		state,
		pi: {} as never,
		thresholdSettings: DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,
		getEffectiveUsage: () => null,
		persistTelemetrySnapshot: vi.fn(),
	});
	const ctx = {
		model: { provider: "offline", id: "test" },
		sessionManager: { getSessionId: () => "s", getLeafId: () => "l" },
	};
	const event = {
		preparation: {
			messagesToSummarize: [
				{
					role: "assistant",
					content: [{ type: "toolCall", name: "bash", arguments: payload }],
				},
			],
			turnPrefixMessages: [],
			isSplitTurn: false,
		},
	};
	const key = (
		coordinator as unknown as {
			summarizationCutKey: (
				event: unknown,
				ctx: unknown,
			) => { partial: boolean } | null;
		}
	).summarizationCutKey(event, ctx);
	return { key, state };
}
describe("structural payload work budget", () => {
	it("stops wide object value reads at the node budget", () => {
		let reads = 0;
		const payload = Object.fromEntries(
			Array.from({ length: 20000 }, (_, n) => [String(n), n]),
		);
		for (const key of Object.keys(payload))
			Object.defineProperty(payload, key, {
				enumerable: true,
				get: () => {
					reads++;
					return 1;
				},
			});
		expect(inspect(payload).key?.partial).toBe(true);
		expect(reads).toBeLessThanOrEqual(10000);
	});
	it("stops wide array element reads before fetching remaining siblings", () => {
		let reads = 0;
		const payload = new Proxy(Array(20000).fill(1), {
			get(target, key, receiver) {
				if (/^\d+$/.test(String(key))) reads++;
				return Reflect.get(target, key, receiver);
			},
		});
		expect(inspect(payload).key?.partial).toBe(true);
		expect(reads).toBeLessThanOrEqual(10000);
	});
	it("does not read a throwing sibling after depth exhaustion", () => {
		let nested: unknown = "leaf";
		for (let n = 0; n < STRUCTURAL_DEPTH_BUDGET; n++) nested = { nested };
		let reads = 0;
		const payload = {
			nested,
			get later() {
				reads++;
				throw Error("must not read this sibling");
			},
		};
		const result = inspect(payload);
		expect(result.key?.partial).toBe(true);
		expect(result.state.summarizationKeyFailures).toBe(0);
		expect(reads).toBe(0);
	});
	it("still reports encountered throwing properties without retaining exception text", () => {
		const result = inspect({
			get first() {
				throw Error("private payload");
			},
		});
		expect(result.key).toBeNull();
		expect(result.state.summarizationKeyFailures).toBe(1);
	});
});
