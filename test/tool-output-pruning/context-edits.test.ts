import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { ToolOutputPruningCoordinator } from "../../src/tool-output-pruning/coordinator.js";
import { ToolOutputPruningState } from "../../src/tool-output-pruning/state.js";
import {
	makeToolOutputPruningSettings,
	makeToolOutputRecord,
	makeToolResult,
} from "../fixtures/tool-output-pruning.js";

function fixture() {
	const sessionManager = SessionManager.inMemory(process.cwd());
	const original = makeToolResult({ text: "obsolete-output".repeat(300) });
	if (original.role !== "toolResult")
		throw new Error("Expected tool-result fixture");
	const entryId = sessionManager.appendMessage(original);
	const state = new ToolOutputPruningState();
	state.addFinalizedRecord(
		makeToolOutputRecord({ entryId, summary: "obsolete-summary" }),
	);
	const coordinator = new ToolOutputPruningCoordinator({
		state,
		getSettings: makeToolOutputPruningSettings,
	});
	return {
		sessionManager,
		original,
		entryId,
		state,
		coordinator,
		ctx: { sessionManager },
	};
}

describe("pruning context edits", () => {
	it("preserves corrected SDK projection content", () => {
		const { sessionManager, entryId, coordinator, ctx } = fixture();
		sessionManager.appendContextEdit(entryId, { content: "corrected-output" });
		const messages = sessionManager.buildSessionProjection().messages;
		const result = coordinator.transformContext(messages, ctx);
		expect(result).toBeUndefined();
		expect(messages[0]).toMatchObject({
			content: [{ text: "corrected-output" }],
		});
	});

	it.each([null, { content: "corrected-output" }])(
		"does not recover superseded summaries or original text after an edit: %j",
		(replacement) => {
			const { sessionManager, entryId, coordinator, ctx } = fixture();
			sessionManager.appendContextEdit(entryId, replacement);
			const result = coordinator.query(
				{ ref: "t1", includeContent: true },
				ctx,
			);
			expect(result.matches).toEqual([]);
		},
	);

	it("continues pruning unedited SDK messages", () => {
		const { sessionManager, coordinator, ctx } = fixture();
		const result = coordinator.transformContext(
			sessionManager.buildSessionProjection().messages,
			ctx,
		);
		expect(result?.prunedCount).toBe(1);
	});

	it("continues pruning unchanged copies from the context pipeline", () => {
		const { original, coordinator, ctx } = fixture();
		const result = coordinator.transformContext(
			[structuredClone(original)],
			ctx,
		);
		expect(result?.prunedCount).toBe(1);
	});

	it("does not overwrite an earlier extension's content transform", () => {
		const { original, coordinator, ctx } = fixture();
		const edited = {
			...original,
			content: [{ type: "text" as const, text: "corrected-output" }],
		};
		const result = coordinator.transformContext([edited], ctx);
		expect(result).toBeUndefined();
	});
});
