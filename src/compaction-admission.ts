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
