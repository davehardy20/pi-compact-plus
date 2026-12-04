import {
	createSessionBranchView,
	type SessionBranchViewContext,
} from "../session-branch-view.js";

/** Explicit context edits supersede the output a summary was written against. */
export function currentPruningMessageEntries(ctx: SessionBranchViewContext) {
	const branch = ctx.sessionManager.getBranch();
	const editedIds = new Set<string>();
	for (const entry of branch) {
		if (
			entry.type === "context_edit" &&
			"targetId" in entry &&
			typeof entry.targetId === "string"
		) {
			editedIds.add(entry.targetId);
		}
	}
	return createSessionBranchView(branch)
		.messageEntries()
		.filter((entry) => !editedIds.has(entry.id));
}
