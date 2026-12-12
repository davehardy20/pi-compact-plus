import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const workflow = readFileSync(
	new URL("../.github/workflows/pr-checks-node.yml", import.meta.url),
	"utf8",
);
// The workflow uses Bash on ubuntu-latest; Windows lacks /bin/bash and symlink privileges.
const unixBashIt = it.skipIf(process.platform === "win32");

describe("PR Node workflow checks", () => {
	it("installs reproducibly from the committed lockfile", () => {
		const installStep = workflow
			.split("\n      - name: Install dependencies\n")[1]
			?.split("\n      - name: ")[0];
		expect(installStep).toBeDefined();
		expect(installStep).toContain("npm ci --no-audit");
		expect(installStep).not.toContain("--package-lock=false");
	});

	it.each([
		{ hasConfig: true, hasScript: false, expectedLint: "true" },
		{ hasConfig: false, hasScript: true, expectedLint: "true" },
		{ hasConfig: false, hasScript: false, expectedLint: "false" },
	])(
		"detects lint capability from script or Biome config: %j",
		({ hasConfig, hasScript, expectedLint }) => {
			const script = workflow.match(
				/node <<'NODE'\n([\s\S]*?)\n {10}NODE/,
			)?.[1];
			expect(script).toBeDefined();
			const root = mkdtempSync(join(tmpdir(), "pi-cp-ci-lint-"));
			try {
				writeFileSync(
					join(root, "package.json"),
					JSON.stringify({
						scripts: hasScript ? { lint: "biome check ." } : {},
					}),
				);
				if (hasConfig) writeFileSync(join(root, "biome.json"), "{}");
				const output = join(root, "github-output");
				execFileSync(process.execPath, ["-e", script ?? ""], {
					cwd: root,
					env: { GITHUB_OUTPUT: output },
				});
				const detected = readFileSync(output, "utf8");
				expect(detected).toContain(`has_lint=${expectedLint}`);
				expect(detected).toContain(`has_lint_script=${hasScript}`);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	unixBashIt("executes config-only lint with local Biome", () => {
		const lintStep = workflow
			.split("\n      - name: Lint if present\n")[1]
			?.split("\n      - name: ")[0];
		expect(lintStep).toContain("steps.detect.outputs.has_lint_script");
		expect(lintStep).toContain(
			"./node_modules/.bin/biome check src test scripts",
		);
		const script = lintStep
			?.split("        run: |\n")[1]
			?.replace(/^ {10}/gm, "")
			.replace(/\$\{\{ steps\.detect\.outputs\.has_lint_script \}\}/, "false");
		expect(script).toBeDefined();
		expect(script).not.toMatch(/\$\{\{/);
		const root = mkdtempSync(join(tmpdir(), "pi-cp-ci-fallback-"));
		try {
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({ scripts: {} }),
			);
			writeFileSync(join(root, "biome.json"), "{}");
			for (const dir of ["src", "test", "scripts"]) {
				mkdirSync(join(root, dir));
				writeFileSync(
					join(root, dir, "probe.ts"),
					"export const probe = true;\n",
				);
			}
			const binaryDir = join(root, "node_modules/.bin");
			mkdirSync(binaryDir, { recursive: true });
			const execute = () =>
				execFileSync("/bin/bash", ["-c", script ?? ""], {
					cwd: root,
					env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
				});
			expect(execute).toThrow();
			symlinkSync(
				realpathSync(new URL("../node_modules/.bin/biome", import.meta.url)),
				join(binaryDir, "biome"),
			);
			expect(execute).not.toThrow();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("pins the local lint command and Biome package", () => {
		const manifest = JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		);
		const lock = JSON.parse(
			readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"),
		);
		const biome = JSON.parse(
			readFileSync(new URL("../biome.json", import.meta.url), "utf8"),
		);
		expect(biome.$schema).toBe(
			"./node_modules/@biomejs/biome/configuration_schema.json",
		);
		expect(manifest.scripts.lint).toBe(
			"biome check src test scripts openwiki/.last-update.json",
		);
		expect(manifest.devDependencies["@biomejs/biome"]).toBe("2.6.10");
		expect(lock.packages["node_modules/@biomejs/biome"].version).toBe("2.6.10");
	});

	it("runs the audit policy without ignoring failures", () => {
		const auditStep = workflow
			.split("\n      - name: Dependency audit if lockfile present\n")[1]
			?.split("\n      - name: ")[0];
		expect(auditStep).toContain("node scripts/check-dependency-audit.mjs");
		expect(auditStep).not.toContain("continue-on-error");
	});

	it("runs native host transactions in the strict post-install boundary step", () => {
		const step = workflow
			.split("\n      - name: Pi host compatibility boundary\n")[1]
			?.split("\n      - name: ")[0];
		expect(step).toContain("PI_COMPACT_PLUS_TEST_PI_087_ROOT:");
		expect(step).toContain("PI_COMPACT_PLUS_TEST_PI_101_ROOT:");
		expect(step).toContain('PI_COMPACT_PLUS_TEST_REQUIRE_RUNTIMES: "1"');
		expect(step).toContain("test/provider-boundary-087.test.ts");
		expect(step).toContain("test/agent-session-boundary.test.ts");
		expect(step).toContain("PI_COMPACT_PLUS_TEST_PI_152_ROOT:");
		expect(step).toContain("test/pruning-flush-runtime.test.ts");
		expect(step).toContain("test/model-refresh-runtime.test.ts");
		for (const pkg of ["pi-coding-agent", "pi-ai", "pi-agent-core"]) {
			expect(workflow).toContain(`@earendil-works/${pkg}@1.5.2`);
		}
	});

	it("requires real provider boundaries for installed and candidate Pi hosts", () => {
		expect(workflow).toContain("name: Pi host compatibility boundary");
		expect(workflow).toContain("@earendil-works/pi-coding-agent@0.87.1");
		expect(workflow).toContain("PI_COMPACT_PLUS_TEST_PI_101_ROOT:");
		expect(workflow).toContain('PI_COMPACT_PLUS_TEST_REQUIRE_RUNTIMES: "1"');
		for (const pkg of ["pi-coding-agent", "pi-ai", "pi-agent-core"]) {
			expect(workflow).toContain(`@earendil-works/${pkg}@1.0.1`);
		}
		expect(workflow).toContain("PI_COMPACT_PLUS_TEST_PI_087_ROOT:");
		expect(workflow).toContain("vitest run test/provider-boundary-087.test.ts");
	});
});
