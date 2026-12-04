import type {
	Api,
	Context,
	Model,
	ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type {
	ExtensionContext,
	ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import type { SummarizeBatchFailure } from "./summarizer.js";

export interface SummarizerContext {
	readonly model: ExtensionContext["model"];
	readonly signal?: AbortSignal;
	readonly hasUI: boolean;
	readonly ui: Pick<ExtensionContext["ui"], "notify">;
	readonly modelRegistry: Pick<ModelRegistry, "find" | "getApiKeyAndHeaders"> &
		Partial<Pick<ModelRegistry, "streamSimple">>;
}

interface CompleteSimpleResponse {
	readonly stopReason?: string;
	readonly content: Array<{ type: string; text?: string }>;
	readonly usage?: { input: number; output: number; totalTokens: number };
}

type CompleteSimpleFn = (
	model: Model<Api>,
	context: Context,
	options: ModelsSimpleStreamOptions,
) => Promise<CompleteSimpleResponse>;
let cachedCompleteSimple: CompleteSimpleFn | undefined;

async function loadCompleteSimple(): Promise<CompleteSimpleFn | undefined> {
	if (cachedCompleteSimple) return cachedCompleteSimple;
	const rootSpecifier: string = "@earendil-works/pi-ai";
	const root: { completeSimple?: CompleteSimpleFn } = await import(
		rootSpecifier
	);
	const compat: { completeSimple?: CompleteSimpleFn } = root.completeSimple
		? root
		: await import("@earendil-works/pi-ai/compat");
	cachedCompleteSimple = compat.completeSimple;
	return cachedCompleteSimple;
}

export function summarizationExceptionFailure(
	error: unknown,
	phase: "auth lookup" | "provider request",
	signal?: AbortSignal,
): SummarizeBatchFailure {
	const aborted =
		signal?.aborted === true ||
		(error instanceof Error && error.name === "AbortError");
	return {
		ok: false,
		error: aborted ? "Summarization aborted" : `Summarization ${phase} failed`,
		aborted,
	};
}

/** The registry owns request-time auth, endpoint overrides and provider transforms. */
export async function completePruningSummary(
	ctx: SummarizerContext,
	request: {
		readonly model: Model<Api>;
		readonly context: Context;
		readonly options: ModelsSimpleStreamOptions;
	},
): Promise<
	| { readonly ok: true; readonly response: CompleteSimpleResponse }
	| SummarizeBatchFailure
> {
	const { model, context, options } = request;
	const signal = options.signal;
	if (signal?.aborted)
		return summarizationExceptionFailure(undefined, "provider request", signal);
	const registry = ctx.modelRegistry;
	if (typeof registry.streamSimple === "function") {
		try {
			const stream = await registry.streamSimple(model, context, options);
			const response = await stream.result();
			if (signal?.aborted)
				return summarizationExceptionFailure(
					undefined,
					"provider request",
					signal,
				);
			return { ok: true, response };
		} catch (error) {
			return summarizationExceptionFailure(error, "provider request", signal);
		}
	}

	// Legacy hosts expose auth resolution without a provider-aware stream route.
	let auth: Awaited<ReturnType<ModelRegistry["getApiKeyAndHeaders"]>>;
	try {
		auth = await registry.getApiKeyAndHeaders(model);
	} catch (error) {
		return summarizationExceptionFailure(error, "auth lookup", signal);
	}
	if (signal?.aborted)
		return summarizationExceptionFailure(undefined, "auth lookup", signal);
	if (!auth.ok)
		return {
			ok: false,
			error: "Auth unavailable for summarizer model",
			aborted: false,
		};
	try {
		const completeSimple = await loadCompleteSimple();
		if (signal?.aborted)
			return summarizationExceptionFailure(
				undefined,
				"provider request",
				signal,
			);
		if (!completeSimple)
			return {
				ok: false,
				error: "Pi AI completeSimple API is unavailable",
				aborted: false,
			};
		const response = await completeSimple(
			auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model,
			context,
			{
				...options,
				apiKey: auth.apiKey,
				headers: auth.headers,
				env: auth.env,
			},
		);
		if (signal?.aborted)
			return summarizationExceptionFailure(
				undefined,
				"provider request",
				signal,
			);
		return { ok: true, response };
	} catch (error) {
		return summarizationExceptionFailure(error, "provider request", signal);
	}
}
