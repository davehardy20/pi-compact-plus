import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	findInstalledPiRuntime,
	resolvePiTestRuntime,
} from "./fixtures/pi-runtime-discovery.js";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function installation(overrides: Record<string, unknown> = {}) {
	const directory = mkdtempSync(join(tmpdir(), "compact-pi-runtime-"));
	directories.push(directory);
	const root = join(directory, "node_modules/@earendil-works/pi-coding-agent");
	const bin = join(directory, "bin");
	mkdirSync(join(root, "dist/bundle"), { recursive: true });
	mkdirSync(bin);
	writeFileSync(
		join(root, "dist/bundle/cli.js"),
		"// Fixture; never executed.\n",
	);
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({
			name: "@earendil-works/pi-coding-agent",
			version: "0.87.1",
			bin: { pi: "dist/bundle/cli.js" },
			...overrides,
		}),
	);
	symlinkSync(join(root, "dist/bundle/cli.js"), join(bin, "pi"));
	return { root: realpathSync(root), bin };
}

it("discovers a version-verified installed CLI without executing it", () => {
	const installed = installation();
	expect(findInstalledPiRuntime("0.87.1", installed.bin)).toBe(installed.root);
});

it.each([
	{ name: "unrelated-package" },
	{ version: "1.0.1" },
	{ bin: { pi: "../outside.js" } },
	{ bin: { pi: "/outside.js" } },
	{ bin: { pi: "dist/not-the-cli.js" } },
])("rejects mismatched package identity/version/bin: %j", (overrides) => {
	const installed = installation(overrides);
	expect(findInstalledPiRuntime("0.87.1", installed.bin)).toBeUndefined();
});

it("ignores relative, traversing, and missing PATH entries", () => {
	expect(findInstalledPiRuntime("0.87.1", "./bin")).toBeUndefined();
	const installed = installation();
	expect(
		findInstalledPiRuntime("0.87.1", `${installed.bin}/../bin`),
	).toBeUndefined();
	expect(findInstalledPiRuntime("0.87.1", "")).toBeUndefined();
});

it("continues past an unrelated CLI to a matching runtime", () => {
	const unrelated = installation({ name: "unrelated-package" });
	const installed = installation();
	expect(
		findInstalledPiRuntime(
			"0.87.1",
			[unrelated.bin, installed.bin].join(delimiter),
		),
	).toBe(installed.root);
});

it("rejects a symlinked package manifest", () => {
	const installed = installation();
	const path = join(installed.root, "package.json");
	rmSync(path);
	symlinkSync(join(installed.root, "dist/bundle/cli.js"), path);
	expect(findInstalledPiRuntime("0.87.1", installed.bin)).toBeUndefined();
});

it("rejects oversized discovery inputs/manifests", () => {
	expect(findInstalledPiRuntime("0.87.1", "x".repeat(65_537))).toBeUndefined();
	expect(
		findInstalledPiRuntime("0.87.1", Array(129).fill("/bin").join(delimiter)),
	).toBeUndefined();
	const installed = installation();
	writeFileSync(join(installed.root, "package.json"), " ".repeat(65_537));
	expect(findInstalledPiRuntime("0.87.1", installed.bin)).toBeUndefined();
});

function compatibilityFixture() {
	const installed = installation({ version: "1.5.2" });
	for (const name of ["pi-coding-agent", "pi-ai", "pi-agent-core"]) {
		const root = join(installed.root, "..", name);
		mkdirSync(join(root, "dist"), { recursive: true });
		writeFileSync(join(root, "dist/index.js"), "// Offline fixture.\n");
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				name: `@earendil-works/${name}`,
				version: "1.5.2",
			}),
		);
	}
	return installed.root;
}

it("accepts a complete explicit compatibility fixture without PATH discovery", () => {
	const root = compatibilityFixture();
	expect(resolvePiTestRuntime("1.5.2", { root, searchPath: "" })).toBe(root);
});

it("skips only absent optional fixtures and rejects absent required fixtures", () => {
	expect(resolvePiTestRuntime("1.5.2", { searchPath: "" })).toBeUndefined();
	expect(() =>
		resolvePiTestRuntime("1.5.2", { searchPath: "", required: true }),
	).toThrow("Required Pi 1.5.2 runtime is missing");
});

it.each([
	"missing package",
	"wrong version",
	"wrong identity",
	"missing entry point",
])(
	"rejects an explicitly configured runtime with %s instead of skipping",
	(problem) => {
		const root = compatibilityFixture();
		const peer = join(root, "../pi-ai");
		if (problem === "missing package") rmSync(join(peer, "package.json"));
		else if (problem === "missing entry point")
			rmSync(join(peer, "dist/index.js"));
		else
			writeFileSync(
				join(peer, "package.json"),
				JSON.stringify({
					name:
						problem === "wrong identity"
							? "unrelated"
							: "@earendil-works/pi-ai",
					version: problem === "wrong version" ? "1.7.0" : "1.5.2",
				}),
			);
		expect(() =>
			resolvePiTestRuntime("1.5.2", { root, searchPath: "" }),
		).toThrow("Pi 1.5.2 test runtime is incomplete or mismatched");
	},
);
