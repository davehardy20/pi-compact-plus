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
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
	findInstalledPiRuntime,
	resolvePiTestRuntime,
	resolveProjectPiTestRuntime,
} from "./fixtures/pi-runtime-discovery.js";

const directories: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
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

function compatibilityFixture(version = "1.5.2") {
	const installed = installation({ version });
	for (const name of ["pi-coding-agent", "pi-ai", "pi-agent-core"]) {
		const root = join(installed.root, "..", name);
		mkdirSync(join(root, "dist"), { recursive: true });
		writeFileSync(join(root, "dist/index.js"), "// Offline fixture.\n");
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				name: `@earendil-works/${name}`,
				version,
			}),
		);
	}
	return installed.root;
}

function projectResolver(root: string) {
	return (specifier: string) =>
		pathToFileURL(join(root, "..", specifier.split("/")[1], "dist/index.js"))
			.href;
}

it("keeps the locked project target unless an exact candidate is selected", () => {
	vi.stubEnv("PI_COMPACT_PLUS_TEST_SDK_VERSION", undefined);
	const root = compatibilityFixture("1.9.0");
	expect(resolveProjectPiTestRuntime(undefined, projectResolver(root))).toEqual(
		{
			version: "1.9.0",
			root,
		},
	);
});

it.each(["1.10.0", "2.0.0"])(
	"selects candidate Pi %s only when all resolved SDK packages match",
	(version) => {
		vi.stubEnv("PI_COMPACT_PLUS_TEST_SDK_VERSION", version);
		const root = compatibilityFixture(version);
		expect(
			resolveProjectPiTestRuntime(undefined, projectResolver(root)),
		).toEqual({
			version,
			root,
		});
	},
);

it.each([
	"",
	"latest",
	"^1.10.0",
	"1.10",
	"01.10.0",
	"1.10.0-rc.1",
	"1.10.0+build",
])(
	"rejects nonexact or unsupported candidate selector %j before resolving packages",
	(version) => {
		const resolver = vi.fn();
		expect(() => resolveProjectPiTestRuntime(version, resolver)).toThrow(
			/exact stable version/,
		);
		expect(resolver).not.toHaveBeenCalled();
	},
);

it("does not relabel an installed SDK when the requested candidate is absent", () => {
	const root = compatibilityFixture("1.9.0");
	expect(() =>
		resolveProjectPiTestRuntime("1.10.0", projectResolver(root)),
	).toThrow(/missing, incomplete or mismatched/);
});

it("rejects a separately resolved peer from another SDK version", () => {
	const root = compatibilityFixture("1.10.0");
	const oldRoot = compatibilityFixture("1.7.0");
	const current = projectResolver(root);
	const old = projectResolver(oldRoot);
	expect(() =>
		resolveProjectPiTestRuntime("1.10.0", (specifier) =>
			specifier.endsWith("/pi-ai") ? old(specifier) : current(specifier),
		),
	).toThrow(/missing, incomplete or mismatched/);
});

it("fails a requested project target with no resolvable SDK instead of skipping", () => {
	expect(() =>
		resolveProjectPiTestRuntime("1.10.0", () => {
			throw new Error("Package not installed");
		}),
	).toThrow(/missing, incomplete or mismatched/);
});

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
