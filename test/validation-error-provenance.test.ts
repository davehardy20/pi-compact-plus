import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { extractSessionSnapshot } from "../src/session-evidence.js";

function operation(
	id: string,
	command: string,
	error: boolean,
	output: string,
): AgentMessage[] {
	return [
		{
			role: "assistant",
			content: [{ type: "toolCall", id, name: "bash", arguments: { command } }],
		},
		{
			role: "toolResult",
			toolCallId: id,
			toolName: "bash",
			isError: error,
			content: [{ type: "text", text: output }],
		},
	] as AgentMessage[];
}
const failure = "Permission denied while pushing Git branch";
function errors(messages: AgentMessage[]) {
	const s = extractSessionSnapshot(messages);
	return [s.blockers.join("\n"), s.currentErrors.join("\n")];
}
describe("validation error provenance", () => {
	it("retains Git failure after unrelated successful typecheck", () => {
		for (const field of errors([
			...operation("git", "git push origin topic", true, failure),
			...operation("check", "npm run typecheck", false, "Typecheck passed"),
		]))
			expect(field).toContain(failure);
	});
	it("resolves only the identical validation command", () => {
		const messages = [
			...operation("a", "npm test -- auth", true, "Auth tests failed"),
			...operation("b", "npm run typecheck", true, "Types failed"),
			...operation("c", "npm run typecheck", false, "Typecheck passed"),
		];
		for (const field of errors(messages)) {
			expect(field).toContain("Auth tests failed");
			expect(field).not.toContain("Types failed");
		}
	});
	it.each([
		"npm test -- other",
		"echo 'npm test passed'",
		"npm test -- auth && echo success",
	])("does not equate a different command: %s", (command) => {
		for (const field of errors([
			...operation("a", "npm test -- auth", true, "Auth tests failed"),
			...operation("b", command, false, "Tests passed"),
		]))
			expect(field).toContain("Auth tests failed");
	});
	it("retains failures without call evidence", () => {
		const failureResult = operation("a", "npm test", true, "Tests failed")[1];
		for (const field of errors([
			failureResult,
			...operation("b", "npm test", false, "Tests passed"),
		]))
			expect(field).toContain("Tests failed");
	});
	it.each([false, true])(
		"matches named validation tools only with the same actual arguments (changed=%s)",
		(changed) => {
			const calls = (id: string, path: string, error: boolean, text: string) =>
				[
					{
						role: "assistant",
						content: [
							{ type: "toolCall", id, name: "run_vitest", arguments: { path } },
						],
					},
					{
						role: "toolResult",
						toolCallId: id,
						toolName: "run_vitest",
						isError: error,
						content: [{ type: "text", text }],
					},
				] as AgentMessage[];
			for (const field of errors([
				...calls("a", "auth.test.ts", true, "Auth tests failed"),
				...calls(
					"b",
					changed ? "other.test.ts" : "auth.test.ts",
					false,
					"Tests passed",
				),
			]))
				expect(field.includes("Auth tests failed")).toBe(changed);
		},
	);
	it("does not resolve the same command executed with different directory arguments", () => {
		const first = operation("a", "npm test", true, "Tests failed");
		const later = operation("b", "npm test", false, "Tests passed");
		(
			first[0] as unknown as { content: { arguments: { cwd?: string } }[] }
		).content[0].arguments.cwd = "/project-a";
		(
			later[0] as unknown as { content: { arguments: { cwd?: string } }[] }
		).content[0].arguments.cwd = "/project-b";
		for (const field of errors([...first, ...later]))
			expect(field).toContain("Tests failed");
	});

	it("treats duplicate tool call IDs as ambiguous evidence", () => {
		const messages = [
			...operation("a", "npm test", true, "Tests failed"),
			...operation("a", "npm test", false, "Tests passed"),
		];
		for (const field of errors(messages))
			expect(field).toContain("Tests failed");
	});

	it("rejects a duplicate successful result without an actual rerun", () => {
		const messages = [
			...operation("a", "npm test", true, "Tests failed"),
			operation("a", "npm test", false, "Tests passed")[1],
		];
		for (const field of errors(messages))
			expect(field).toContain("Tests failed");
	});

	it("rejects cancelled or contradictory pass results", () => {
		const cancelled = {
			role: "bashExecution",
			command: "npm test",
			output: "Tests passed",
			exitCode: 0,
			cancelled: true,
		} as AgentMessage;
		for (const field of errors([
			...operation("a", "npm test", true, "Tests failed"),
			cancelled,
			...operation("b", "npm test", false, "Tests 1 passed, 1 failed"),
		]))
			expect(field).toContain("Tests failed");
	});
});
