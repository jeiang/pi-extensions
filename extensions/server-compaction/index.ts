// Server-side compaction for Anthropic and Codex: saves the provider checkpoint and replays it to the same model.
import { type Api, calculateCost, getPromptCacheTtlMs, type Message, type Model } from "@earendil-works/pi-ai";
import {
	compact,
	convertToLlm,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import {
	addUsage,
	type Checkpoint,
	collector,
	compactionRequest,
	type Details,
	formatFiles,
	nativeApi,
	readDetails,
	replay,
} from "./protocol.ts";
import { CHILD_ENV } from "../workspace/link.ts";
import { scratchDir } from "../scratch/index.ts";

/** An idle session with more context than this is compacted while its cache lives, so that coming back does not write all of it again. */
const IDLE_TOKENS = 250_000;
/** What the cache still has to live when that starts. */
const IDLE_MARGIN_MS = 5 * 60_000;

type Preparation = SessionBeforeCompactEvent["preparation"];

/** The user message pi builds from a compaction summary, as sent to providers. */
function summaryMessage(summary: string): Message {
	const [message] = convertToLlm([{ role: "compactionSummary", summary, tokensBefore: 0, timestamp: 0 }]);
	if (!message) throw new Error("pi did not convert the compaction summary");
	return message;
}

function summaryText(summary: string): string {
	const { content } = summaryMessage(summary);
	return typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** The checkpoint of the compaction now in context, if this extension wrote it. */
function latestCheckpoint(entries: SessionEntry[]): { summary: string; details: Details } | undefined {
	const entry = entries.findLast((candidate) => candidate.type === "compaction");
	if (entry?.type !== "compaction" || !entry.fromHook) return undefined;
	const details = readDetails(entry.details);
	return details && { summary: entry.summary, details };
}

/** The selected model, or the one that answered last when a virtual model such as a chain is selected. */
function compactionModel(ctx: ExtensionContext, entries: SessionEntry[]): Model<Api> | undefined {
	if (ctx.model && nativeApi(ctx.model)) return ctx.model;
	const last = entries.findLast(
		(entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason !== "error",
	);
	if (last?.type !== "message" || last.message.role !== "assistant") return undefined;
	const model = ctx.modelRegistry.find(last.message.provider, last.message.model);
	return model && nativeApi(model) ? model : undefined;
}

const FILE_LIMIT = 40;

function fileLists(preparation: Preparation, scratch: string): { readFiles: string[]; modifiedFiles: string[] } {
	const { read, edited, written } = preparation.fileOps;
	const modified = new Set([...edited, ...written]);
	const keep = (file: string) => file !== scratch && !file.startsWith(`${scratch}/`);
	return {
		readFiles: [...read].filter((file) => !modified.has(file) && keep(file)).slice(-FILE_LIMIT).sort(),
		modifiedFiles: [...modified].filter(keep).slice(-FILE_LIMIT).sort(),
	};
}

/** The session's last request as it went out, and the entry it ended with. */
interface Sent {
	payload: Record<string, unknown>;
	leaf: string | null;
	at: number;
}

/**
 * The payload of `sent` when it holds all that is to be summarized and its cache entry still lives. Sent again it is read
 * from the cache, at a tenth of the price; the messages it has past that point stay in the context as well.
 */
export function cachedPayload(sent: Sent | undefined, model: Model<Api>, branch: { id: string }[], firstKeptEntryId: string, now: number) {
	const ttl = getPromptCacheTtlMs(model, undefined);
	if (!sent || sent.payload.model !== model.id || ttl === undefined || now - sent.at >= ttl) return undefined;
	const last = branch.findIndex((entry) => entry.id === sent.leaf);
	const kept = branch.findIndex((entry) => entry.id === firstKeptEntryId);
	return last >= 0 && kept >= 0 && kept <= last + 1 ? sent.payload : undefined;
}

export default function (pi: ExtensionAPI) {
	let sent: Sent | undefined;
	async function serverCompaction(
		ctx: ExtensionContext,
		model: Model<Api>,
		preparation: Preparation,
		previous: { summary: string; details: Details } | undefined,
		customInstructions: string | undefined,
		signal: AbortSignal,
	) {
		const api = nativeApi(model);
		if (!api) throw new Error(`${model.provider}/${model.id} has no server-side compaction`);
		const active = new Set(pi.getActiveTools());
		const tools = pi
			.getAllTools()
			.filter((tool) => active.has(tool.name))
			.map(({ name, description, parameters }) => ({ name, description, parameters }));
		const messages = [
			// The earlier summary, whoever wrote it; replay swaps in its checkpoint when this extension did.
			...(preparation.previousSummary ? [summaryMessage(preparation.previousSummary)] : []),
			...convertToLlm([...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]),
		].filter((message) => message.role !== "system");
		const instructions = customInstructions
			? `Summarize the conversation so another model can continue the work. Additional focus: ${customInstructions}`
			: undefined;
		const cached = api === "anthropic-messages" ? cachedPayload(sent, model, ctx.sessionManager.getBranch(), preparation.firstKeptEntryId, Date.now()) : undefined;
		const collect = collector(api);
		const response = await ctx.modelRegistry
			.streamSimple(
				model,
				{ systemPrompt: ctx.getSystemPrompt(), messages, tools },
				{
					signal,
					cacheRetention: "none",
					onPayload: (payload) => {
						if (cached) return compactionRequest(api, cached, instructions);
						const replayed = previous && replay(payload, previous.details.checkpoint, summaryText(previous.summary));
						return compactionRequest(api, replayed ?? payload, instructions);
					},
					onProviderStreamEvent: (event) => collect.observe(event),
				},
			)
			.result();
		signal.throwIfAborted();
		const native = collect.result(model.id);
		if ("error" in native) throw new Error(response.errorMessage ? `${native.error}: ${response.errorMessage}` : native.error);

		const { readFiles, modifiedFiles } = fileLists(preparation, scratchDir(ctx.sessionManager.getSessionFile(), ctx.sessionManager.getSessionId()));
		let checkpoint: Checkpoint = native.checkpoint;
		let summary: string;
		let usage = native.usage ?? response.usage;
		calculateCost(model, usage);
		if (checkpoint.api === "anthropic-messages") {
			// File lists stay outside the signed block, which the server rejects if changed.
			const fileContext = formatFiles(readFiles, modifiedFiles);
			checkpoint = { ...checkpoint, fileContext };
			summary = `${native.summary}${fileContext}`;
		} else {
			// The Codex checkpoint is opaque; pi's text summary serves other models and precedes it on replay.
			const text = await compact(preparation, model, undefined, undefined, customInstructions, signal, undefined, (m, c, o) =>
				ctx.modelRegistry.streamSimple(m, c, o),
			);
			summary = text.summary;
			if (text.usage) usage = addUsage(usage, text.usage);
		}
		signal.throwIfAborted();
		const details: Details = { readFiles, modifiedFiles, checkpoint };
		return { summary, firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore, usage, details };
	}

	// Pi queues compaction input before the input hook. Leave submission to its queue flush.
	let stopListening: (() => void) | undefined;
	const clearListener = () => {
		stopListening?.();
		stopListening = undefined;
	};
	pi.on("session_compact", () => {
		sent = undefined;
		clearListener();
	});
	pi.on("session_compact_failed", clearListener);
	pi.on("session_shutdown", clearListener);
	pi.on("session_before_compact", async (event, ctx) => {
		if (ctx.hasUI) {
			stopListening = ctx.ui.onTerminalInput((data) => {
				if (!getKeybindings().matches(data, "app.message.followUp")) return;
				const text = ctx.ui.getEditorText().trim();
				if (text && !text.startsWith("/")) ctx.abort();
				return undefined;
			});
		}
		const { preparation, branchEntries, customInstructions, signal } = event;
		const model = compactionModel(ctx, branchEntries);
		if (!model) return;
		const previous = latestCheckpoint(branchEntries);
		// pi carries file lists forward only from its own compactions.
		for (const file of previous?.details.readFiles ?? []) preparation.fileOps.read.add(file);
		for (const file of previous?.details.modifiedFiles ?? []) preparation.fileOps.edited.add(file);
		try {
			return { compaction: await serverCompaction(ctx, model, preparation, previous, customInstructions, signal) };
		} catch (error) {
			if (signal.aborted) return;
			// pi's own summary runs next, so a provider that rejects server compaction still compacts.
			if (ctx.hasUI) ctx.ui.notify(`Server compaction failed, using pi's summary: ${(error as Error).message}`, "warning");
			return;
		}
	});

	// pi also sends summaries through this event: between runs, or without tools.
	let running = false;
	pi.on("agent_start", () => {
		running = true;
	});
	pi.on("agent_end", () => {
		running = false;
	});
	let idle: ReturnType<typeof setInterval> | undefined;
	pi.on("agent_start", () => clearInterval(idle));
	pi.on("session_shutdown", () => clearInterval(idle));
	pi.on("agent_settled", (_event, ctx) => {
		clearInterval(idle);
		const ttl = ctx.model && nativeApi(ctx.model) === "anthropic-messages" ? getPromptCacheTtlMs(ctx.model, undefined) : undefined;
		// A cache of a few minutes ends while the user still reads the answer.
		if (!ctx.hasUI || process.env[CHILD_ENV] || ttl === undefined || ttl < 4 * IDLE_MARGIN_MS) return;
		idle = setInterval(() => {
			const left = (sent?.at ?? 0) + ttl - Date.now();
			if (left > IDLE_MARGIN_MS) return;
			clearInterval(idle);
			// A Mac that slept until now finds the cache gone.
			if (left < IDLE_MARGIN_MS / 2 || sent?.payload.model !== ctx.model?.id) return;
			if (!ctx.isIdle() || ctx.hasPendingMessages() || (ctx.getContextUsage()?.tokens ?? 0) < IDLE_TOKENS) return;
			ctx.compact({ onComplete: () => ctx.ui.notify("Compacted while idle, before the prompt cache expired.", "info") });
		}, 60_000);
	});

	// A request that was refused, as for its length or a usage limit, would be refused again and has no cache entry.
	pi.on("message_end", (event) => {
		if (event.message.role === "assistant" && event.message.stopReason === "error") sent = undefined;
	});
	pi.on("before_provider_request", (event, ctx) => {
		const previous = latestCheckpoint(ctx.sessionManager.getBranch());
		const replayed = previous && replay(event.payload, previous.details.checkpoint, summaryText(previous.summary));
		const payload = (replayed ?? event.payload) as Record<string, unknown>;
		if (running && Array.isArray(payload.tools) && payload.tools.length > 0) sent = { payload, leaf: ctx.sessionManager.getLeafId(), at: Date.now() };
		return replayed;
	});
}
