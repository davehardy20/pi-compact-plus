import {
	closeSync,
	constants,
	fstatSync,
	openSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const LIMIT = 65_536;

function manifest(path: string): {
	name?: string;
	version?: string;
	bin?: { pi?: string };
} {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > LIMIT) {
			throw new Error("Invalid manifest");
		}
		const buffer = Buffer.alloc(LIMIT + 1);
		const size = readSync(fd, buffer, 0, buffer.length, 0);
		if (size > LIMIT) throw new Error("Invalid manifest");
		return JSON.parse(buffer.subarray(0, size).toString("utf8"));
	} finally {
		closeSync(fd);
	}
}

/** Read-only optional compatibility fixture discovery; never execute the CLI. */
export function findInstalledPiRuntime(
	version: string,
	searchPath = process.env.PATH,
): string | undefined {
	if (!searchPath || searchPath.length > LIMIT) return undefined;
	const directories = searchPath.split(delimiter);
	if (directories.length > 128) return undefined;
	for (const directory of directories) {
		if (!isAbsolute(directory) || directory.split(/[\\/]/).includes("..")) {
			continue;
		}
		let cli: string;
		try {
			cli = realpathSync(join(directory, "pi"));
		} catch {
			continue;
		}
		let root = dirname(cli);
		for (let depth = 0; depth < 8; depth++) {
			try {
				const pkg = manifest(join(root, "package.json"));
				const bin = pkg?.bin?.pi;
				if (
					pkg?.name === "@earendil-works/pi-coding-agent" &&
					pkg.version === version &&
					typeof bin === "string" &&
					!isAbsolute(bin) &&
					!bin.split(/[\\/]/).includes("..") &&
					!relative(root, cli).startsWith("..") &&
					realpathSync(join(root, bin)) === cli
				) {
					return root;
				}
			} catch {
				// Missing/malformed manifests are not SDK evidence.
			}
			const parent = dirname(root);
			if (parent === root) break;
			root = parent;
		}
	}
	return undefined;
}

/** Explicit fixtures fail closed; optional PATH discovery is only a local convenience. */
export function resolvePiTestRuntime(
	version: string,
	options: { root?: string; required?: boolean; searchPath?: string } = {},
): string | undefined {
	const root =
		options.root ?? findInstalledPiRuntime(version, options.searchPath);
	if (root === undefined) {
		if (options.required)
			throw new Error(`Required Pi ${version} runtime is missing`);
		return undefined;
	}
	try {
		for (const name of ["pi-coding-agent", "pi-ai", "pi-agent-core"]) {
			const packageRoot =
				name === "pi-coding-agent" ? root : join(dirname(root), name);
			const pkg = manifest(join(packageRoot, "package.json"));
			if (
				pkg.name !== `@earendil-works/${name}` ||
				pkg.version !== version ||
				!statSync(join(packageRoot, "dist/index.js")).isFile()
			) {
				throw new Error("Runtime package mismatch");
			}
		}
		return realpathSync(root);
	} catch {
		throw new Error(`Pi ${version} test runtime is incomplete or mismatched`);
	}
}

/** Select the project SDK already resolved by tests; never install or relabel it. */
export function resolveProjectPiTestRuntime(
	version = process.env.PI_COMPACT_PLUS_TEST_SDK_VERSION ?? "1.9.0",
	resolvePackage: (specifier: string) => string = (specifier) =>
		import.meta.resolve(specifier),
): { version: string; root: string } {
	if (
		version.length > 64 ||
		!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
	) {
		throw new Error(
			"Project Pi test SDK target must be an exact stable version",
		);
	}
	let root = "";
	for (const name of ["pi-coding-agent", "pi-agent-core", "pi-ai"]) {
		const specifier = `@earendil-works/${name}`;
		try {
			const entry = fileURLToPath(resolvePackage(specifier));
			const packageRoot = dirname(dirname(entry));
			const pkg = manifest(join(packageRoot, "package.json"));
			if (
				pkg.name !== specifier ||
				pkg.version !== version ||
				!statSync(entry).isFile()
			) {
				throw new Error("Project SDK package mismatch");
			}
			if (name === "pi-coding-agent") root = realpathSync(packageRoot);
		} catch {
			throw new Error(
				`Project Pi ${version} test runtime is missing, incomplete or mismatched (${specifier})`,
			);
		}
	}
	return { version, root };
}
