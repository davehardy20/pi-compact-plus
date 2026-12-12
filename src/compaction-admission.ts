import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { modelKey } from "./policy.js";

/** Provenance for guard baselines, separate from globally restored history. */
export interface CompactionAdmissionScope {
	readonly sessionId: string;
	readonly checkpointId: string;
	readonly modelKey: string;
}

export type AdmissionContext = Pick<
	ExtensionContext,
	"model" | "sessionManager"
>;

/** Only the active branch's newest committed checkpoint can anchor a guard. */
export function readCompactionAdmissionScope(
	ctx: AdmissionContext,
): CompactionAdmissionScope | null {
	try {
		const branch = ctx.sessionManager.getBranch();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			// An edit may omit a checkpoint or change retained task/token evidence.
			if (entry.type === "context_edit") return null;
			if (entry.type !== "compaction") continue;
			const sessionId = ctx.sessionManager.getSessionId();
			const key = modelKey(ctx.model);
			return sessionId && entry.id && key
				? Object.freeze({ sessionId, checkpointId: entry.id, modelKey: key })
				: null;
		}
	} catch {
		// A stale or unavailable view cannot establish control-state provenance.
	}
	return null;
}

export function admissionScopeMatches(
	scope: CompactionAdmissionScope | null | undefined,
	ctx: AdmissionContext,
): boolean {
	const current = scope ? readCompactionAdmissionScope(ctx) : null;
	return (
		!!scope &&
		!!current &&
		scope.sessionId === current.sessionId &&
		scope.checkpointId === current.checkpointId &&
		scope.modelKey === current.modelKey
	);
}

export interface CompactionAttemptAnchor {
	readonly sessionId: string;
	readonly modelKey: string;
	readonly leafId: string;
}

export function readAttemptAnchor(
	ctx: AdmissionContext,
): CompactionAttemptAnchor | null {
	try {
		const branch = ctx.sessionManager.getBranch();
		const sessionId = ctx.sessionManager.getSessionId();
		const key = modelKey(ctx.model);
		const leafId = branch.at(-1)?.id;
		return sessionId && key && leafId
			? { sessionId, modelKey: key, leafId }
			: null;
	} catch {
		return null;
	}
}

export function attemptRemainsOnBranch(
	anchor: CompactionAttemptAnchor,
	ctx: AdmissionContext,
): boolean {
	try {
		if (
			anchor.sessionId !== ctx.sessionManager.getSessionId() ||
			anchor.modelKey !== modelKey(ctx.model)
		)
			return false;
		const branch = ctx.sessionManager.getBranch();
		const index = branch.findIndex((entry) => entry.id === anchor.leafId);
		return (
			index >= 0 &&
			!branch.slice(index + 1).some((entry) => entry.type === "context_edit")
		);
	} catch {
		return false;
	}
}

/** Callback results are host-owned, but only their actual saved checkpoint anchors controls. */
export function completionMatchesCheckpoint(
	ctx: AdmissionContext,
	anchor: CompactionAttemptAnchor | null,
	result:
		| { summary: string; firstKeptEntryId: string; tokensBefore: number }
		| undefined,
): boolean {
	if (!anchor || !result || !attemptRemainsOnBranch(anchor, ctx)) return false;
	try {
		const branch = ctx.sessionManager.getBranch();
		const checkpoint = [...branch]
			.reverse()
			.find((entry) => entry.type === "compaction");
		return (
			!!checkpoint &&
			checkpoint.type === "compaction" &&
			checkpoint.id !== anchor.leafId &&
			branch.findIndex((entry) => entry.id === checkpoint.id) >
				branch.findIndex((entry) => entry.id === anchor.leafId) &&
			checkpoint.summary === result.summary &&
			checkpoint.firstKeptEntryId === result.firstKeptEntryId &&
			checkpoint.tokensBefore === result.tokensBefore
		);
	} catch {
		return false;
	}
}
