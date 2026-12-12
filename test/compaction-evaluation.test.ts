import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { __test__ as compactTest } from "../src/compact.js";
import { buildSummaryInstructions } from "../src/prompts.js";
import {
	STRUCTURED_SUMMARY_HEADINGS,
	STRUCTURED_SUMMARY_TITLE,
	validateStructuredSummary,
} from "../src/summary-schema.js";

const fixtures = JSON.parse(
	readFileSync(
		new URL("./fixtures/compaction-evaluation.json", import.meta.url),
		"utf8",
	),
) as {
	id: string;
	objective: string;
	constraint: string;
	file: string;
	error: string;
	next: string;
}[];
describe("concise generation policy and synthetic retention checks", () => {
	it.each([
		["standard", 3200],
		["hard", 1800],
	] as const)(
		"uses a soft %s target without changing required schema",
		(mode, target) => {
			const prompt = buildSummaryInstructions(mode, {
				objective: "Repair",
				blockers: [],
				decisions: [],
				activeFiles: [],
				dependencyChain: [],
			});
			expect(prompt).toContain(`${target} estimated tokens`);
			expect(prompt).toContain("soft target");
			for (const heading of STRUCTURED_SUMMARY_HEADINGS)
				expect(prompt.split(heading)).toHaveLength(2);
			expect(prompt).toContain("unresolved failures");
			expect(prompt).toContain("latest task");
		},
	);
	it.each(fixtures)(
		"retains prioritized oracle facts through oversized-summary normalization: $id",
		(f) => {
			const bodies = [
				f.objective,
				"Unresolved work remains.",
				f.file,
				"On an isolated feature branch.",
				f.constraint,
				Array.from(
					{ length: 300 },
					(_, n) => `Historical detail ${n}: ${"obsolete detail ".repeat(10)}`,
				).join("\n"),
				f.error,
				f.error,
				f.constraint,
				f.error,
				f.next,
				`Continue: ${f.objective}`,
				`${f.error} blocks ${f.next}`,
			];
			const oracle =
				`${STRUCTURED_SUMMARY_TITLE}\n\n` +
				STRUCTURED_SUMMARY_HEADINGS.map((h, n) => `${h}\n${bodies[n]}`).join(
					"\n\n",
				);
			const normalized = compactTest.normalizeStructuredSummary(
				oracle,
				4000,
				3200,
			);
			expect(normalized.length).toBeLessThan(oracle.length);
			expect(validateStructuredSummary(normalized).valid).toBe(true);
			for (const fact of [f.objective, f.constraint, f.file, f.error, f.next])
				expect(normalized).toContain(fact);
		},
	);
});
