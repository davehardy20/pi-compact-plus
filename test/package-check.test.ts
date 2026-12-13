import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
const checker = fileURLToPath(
	new URL("../scripts/check-package-contents.js", import.meta.url),
);
const required = ["LICENSE", "README.md", "package.json", "src/index.ts"];
const metadata = { name: "fixture", files: required.map((path) => ({ path })) };
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
function check(value: unknown) {
	const root = mkdtempSync(join(tmpdir(), "pi-pack-metadata-"));
	roots.push(root);
	mkdirSync(join(root, "src"));
	mkdirSync(join(root, "bin"));
	for (const file of required)
		writeFileSync(
			join(root, file),
			file === "package.json"
				? JSON.stringify({ name: "fixture", type: "module" })
				: "fixture",
		);
	for (const args of [
		["init", "-q"],
		["add", "--", ...required],
	]) {
		const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
		if (result.status !== 0)
			throw Error(result.stderr || result.error?.message);
	}
	const npm = join(root, "bin", "npm");
	writeFileSync(
		npm,
		`#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify(value))});\n`,
	);
	chmodSync(npm, 0o755);
	return spawnSync(process.execPath, [checker], {
		cwd: root,
		encoding: "utf8",
		env: {
			...process.env,
			PATH: `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`,
		},
	});
}

describe("npm pack metadata compatibility", () => {
	it.each([
		{ label: "legacy array", value: [metadata] },
		{ label: "npm12 keyed object", value: { fixture: metadata } },
	])("accepts $label while enforcing actual tracked contents", ({ value }) => {
		const result = check(value);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("Package contents look sane");
	});
	it.each(
		[
			[],
			{},
			[metadata, metadata],
			{ one: metadata, two: metadata },
			null,
			{ fixture: null },
			[{ files: [null] }],
			[{ files: [{ path: "" }] }],
			[{ files: [{ path: 7 }] }],
		].map((value) => ({ value })),
	)("rejects malformed or ambiguous metadata: $value", ({ value }) => {
		expect(check(value).status).not.toBe(0);
	});
	it.each(["test/leak.ts", "untracked.txt"])(
		"retains forbidden/untracked guard for %s",
		(path) => {
			const result = check({
				fixture: { ...metadata, files: [...metadata.files, { path }] },
			});
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain(path);
		},
	);
});
