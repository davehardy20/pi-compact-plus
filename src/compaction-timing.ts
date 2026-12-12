/** Session-local observations of custom summary generation, separate from saving. */
export type CompactionTimingPhase =
	| "preparation"
	| "auth"
	| "summary"
	| "validation";

export interface CompactionTiming {
	readonly path: "custom" | "native";
	readonly generation:
		| "draft-ready"
		| "failed"
		| "cancelled"
		| "declined"
		| "unobserved";
	readonly commit: "pending" | "confirmed" | "unconfirmed" | "unobserved";
	readonly totalMs: number | null;
	readonly phases: Readonly<Record<CompactionTimingPhase, number | null>>;
	/** Invocations of compact(), including recovery; not physical network requests. */
	readonly helperCalls: number | null;
	/** Calls observed at the injected SDK stream boundary; not provider-wire requests. */
	readonly streamCalls: number | null;
	readonly budgetCaptures: number | null;
}

/** One recorder belongs to one generation attempt and never retains request data. */
export class CompactionTimingRecorder {
	private readonly started: number;
	private readonly phases: Record<CompactionTimingPhase, number | null> = {
		preparation: null,
		auth: null,
		summary: null,
		validation: null,
	};
	helperCalls = 0;
	streamCalls = 0;
	budgetCaptures = 0;

	constructor(private readonly now: () => number = () => performance.now()) {
		this.started = now();
	}

	async measure<T>(
		phase: CompactionTimingPhase,
		run: () => Promise<T>,
	): Promise<T> {
		const end = this.start(phase);
		try {
			return await run();
		} finally {
			end();
		}
	}

	measureSync<T>(phase: CompactionTimingPhase, run: () => T): T {
		const end = this.start(phase);
		try {
			return run();
		} finally {
			end();
		}
	}

	private start(phase: CompactionTimingPhase): () => void {
		const started = this.now();
		return () => {
			this.phases[phase] =
				(this.phases[phase] ?? 0) + Math.max(0, this.now() - started);
		};
	}

	finish(generation: CompactionTiming["generation"]): CompactionTiming {
		return Object.freeze({
			path: "custom",
			generation,
			commit: generation === "draft-ready" ? "pending" : "unconfirmed",
			totalMs: Math.max(0, this.now() - this.started),
			phases: Object.freeze({ ...this.phases }),
			helperCalls: this.helperCalls,
			streamCalls: this.streamCalls,
			budgetCaptures: this.budgetCaptures,
		});
	}
}

/** Native execution happens after the hook and cannot be timed at this boundary. */
export function nativeCompactionTiming(): CompactionTiming {
	return Object.freeze({
		path: "native",
		generation: "unobserved",
		commit: "unobserved",
		totalMs: null,
		phases: Object.freeze({
			preparation: null,
			auth: null,
			summary: null,
			validation: null,
		}),
		helperCalls: null,
		streamCalls: null,
		budgetCaptures: null,
	});
}
