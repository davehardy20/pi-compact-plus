import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { assessAudit, runAudit } from "../scripts/check-dependency-audit.mjs";

const lock = { lockfileVersion: 3, packages: {} };
function recount(report) {
	const counts = {
		info: 0,
		low: 0,
		moderate: 0,
		high: 0,
		critical: 0,
		total: 0,
	};
	for (const entry of Object.values(report.vulnerabilities)) {
		counts[entry.severity]++;
		counts.total++;
	}
	report.metadata = { vulnerabilities: counts };
	return report;
}
function fixture() {
	return recount({
		auditReportVersion: 2,
		vulnerabilities: {
			base: {
				name: "base",
				severity: "moderate",
				via: [
					{
						name: "base",
						dependency: "base",
						severity: "moderate",
						url: "https://github.com/advisories/fixture",
					},
				],
				nodes: ["node_modules/base"],
			},
			parent: {
				name: "parent",
				severity: "moderate",
				via: ["base", "parent"],
				nodes: ["node_modules/parent"],
			},
		},
	});
}
const clean = () => recount({ auditReportVersion: 2, vulnerabilities: {} });
const check = (report = fixture(), locked = lock, status = 0) =>
	assessAudit(report, locked, status);

describe("dependency audit without advisory exceptions", () => {
	it("accepts moderate findings with explained cyclic propagation", () => {
		expect(check()).toMatchObject({ moderate: 2, high: 0, critical: 0 });
	});
	it.each([
		"2026-11-24T23:59:59Z",
		"2026-11-25T00:00:00Z",
		"2026-12-04T12:00:00Z",
	])(
		"accepts a clean report independently of the retired deadline: %s",
		(date) => {
			const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(date));
			try {
				expect(
					runAudit(() => ({ status: 0, stdout: JSON.stringify(clean()) })),
				).toMatchObject({ high: 0, critical: 0 });
			} finally {
				clock.mockRestore();
			}
		},
	);
	it.each(["high", "critical"])(
		"rejects %s findings, including the formerly accepted advisory",
		(severity) => {
			const report = recount({
				auditReportVersion: 2,
				vulnerabilities: {
					picomatch: {
						name: "picomatch",
						severity,
						via: [
							{
								name: "picomatch",
								dependency: "picomatch",
								severity,
								url: "https://github.com/advisories/GHSA-fc5q-39xc-vjpf",
							},
						],
						nodes: ["node_modules/picomatch"],
					},
				},
			});
			expect(() =>
				check(
					report,
					{
						...lock,
						packages: {
							"node_modules/picomatch": { version: "4.0.7", dev: true },
						},
					},
					1,
				),
			).toThrow();
		},
	);
	it("rejects a high direct advisory hidden under moderate aggregate severity", () => {
		const report = fixture();
		report.vulnerabilities.base.via[0].severity = "high";
		expect(() => check(report)).toThrow();
	});
	it.each([
		(r) => {
			r.auditReportVersion = 1;
		},
		(r) => {
			r.error = { code: "ENOAUDIT" };
		},
		(r) => {
			r.metadata.vulnerabilities.moderate--;
		},
		(r) => {
			r.vulnerabilities.parent.via = ["missing"];
		},
		(r) => {
			r.vulnerabilities.parent.via = [];
		},
		(r) => {
			r.vulnerabilities.base.nodes = [];
		},
		(r) => {
			r.vulnerabilities.base.nodes = ["../node_modules/base"];
		},
		(r) => {
			r.vulnerabilities.base.via[0].dependency = "other";
		},
		(r) => {
			r.vulnerabilities.parent.severity = "unknown";
		},
		(r) => {
			r.vulnerabilities.parent.name = "other";
		},
		(r) => {
			r.vulnerabilities.parent.via = ["parent"];
		},
	])("fails closed on malformed or unexplained reports: %s", (mutate) => {
		const report = fixture();
		mutate(report);
		expect(() => check(report)).toThrow();
	});
	it.each([1, 2, null])("rejects an unexplained npm status: %s", (status) => {
		expect(() => check(fixture(), lock, status)).toThrow();
	});
	it("requires a reviewed lockfile", () => {
		expect(() => check(fixture(), {})).toThrow();
	});
	it("uses a bounded shell-free audit including every dependency class", () => {
		const run = vi.fn(() => ({ status: 0, stdout: JSON.stringify(clean()) }));
		expect(runAudit(run)).toMatchObject({ high: 0, critical: 0 });
		expect(run).toHaveBeenCalledWith(
			"npm",
			expect.arrayContaining([
				"audit",
				"--json",
				"--audit-level=high",
				"--include=prod",
				"--include=dev",
				"--include=optional",
				"--include=peer",
			]),
			expect.objectContaining({
				shell: false,
				timeout: 120000,
				maxBuffer: 1048576,
			}),
		);
	});
	it.each([
		{ status: 1, error: new Error("private error"), stdout: "{}" },
		{ status: null, signal: "SIGTERM", stdout: "{}" },
		{ status: 1, stdout: "not JSON private response" },
		{ status: 0, stdout: "x".repeat(1048577) },
	])("does not turn audit execution failures into a pass", (result) => {
		expect(() => runAudit(() => result)).toThrow();
	});
	it("routes CI audit through the checker without ignoring errors", () => {
		const workflow = readFileSync(
			new URL("../.github/workflows/pr-checks-node.yml", import.meta.url),
			"utf8",
		);
		const step = workflow
			.split("      - name: Dependency audit if lockfile present\n")[1]
			?.split("      - name: ")[0];
		expect(step).toContain("node scripts/check-dependency-audit.mjs");
		expect(step).not.toContain("continue-on-error");
		expect(step).not.toContain("|| true");
	});
});
