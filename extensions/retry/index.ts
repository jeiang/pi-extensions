import { existsSync, readFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { join } from "node:path";
import { type AssistantMessage, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { limits, providerWindows, type UsageWindow } from "../usage/index.ts";
import { CHILD_ENV } from "../workspace/link.ts";
import { parseModelSpec } from "../workspace/overrides.ts";

const STATUS = "retry";
const CONTINUATION = "retry-continuation";
const CONTINUE = "The provider refused or dropped the previous request. Continue from where you stopped.";
/** pi-ai's error for a Mistral stream event without `choices`, which pi does not retry. */
const INVALID_EVENT = "Invalid Mistral streaming event";
const LIMIT = /usage.?limit|rate.?limit|too many requests/i;
/** Waited past a reset, so the first request lands in the new window. */
const MARGIN_MS = 60_000;
/** The first wait when neither the usage windows nor the error say when the limit resets; it doubles with each repeat, up to an hour. */
const FALLBACK_MS = 5 * 60_000;
const MAX_FALLBACK_MS = 60 * 60_000;
const TICK_MS = 30_000;
/** A wait longer than this is worth the second model's uncached read of the context. */
const OFFER_MS = 10 * 60_000;
/** How long the offer of another model stands before the first one starts by itself. */
const OFFER_SECONDS = 60;

type Level = ReturnType<ExtensionAPI["getThinkingLevel"]>;

interface Wait {
	provider: string;
	model: string;
	/** What stopped the run, for the footer. */
	why: string;
	until: number;
	/** Closes the offer of another model that is on screen. */
	dialog?: AbortController;
}

/** The model a usage limit took the session off, and when it may have it back. */
interface Home {
	provider: string;
	id: string;
	level: Level;
	until: number;
}

const isContinuation = (message: unknown) => (message as { customType?: string }).customType === CONTINUATION;

/** The latest reset among the full windows that limit `model`: the unscoped ones and those scoped to it. */
export function windowReset(windows: UsageWindow[], model: string, now: number): number | undefined {
	const resets = windows.flatMap((window) =>
		window.percent >= 100 &&
		window.resetsAt !== undefined &&
		window.resetsAt > now &&
		limits(window, model)
			? [window.resetsAt]
			: [],
	);
	return resets.length > 0 ? Math.max(...resets) : undefined;
}

/** When a request the limit in `message` refused can run again: a minute past the full windows' reset and the error's "Try again in ~N min", or past the fallback for its `failures`th failure in a row. */
export function resetAt(message: Pick<AssistantMessage, "model" | "errorMessage">, windows: UsageWindow[], now: number, failures = 1): number {
	const minutes = /try again in ~?(\d+) min/i.exec(message.errorMessage ?? "")?.[1];
	const known = Math.max(windowReset(windows, message.model, now) ?? 0, minutes === undefined ? 0 : now + Number(minutes) * 60_000);
	const fallback = Math.min(FALLBACK_MS * 2 ** (failures - 1), MAX_FALLBACK_MS);
	return Math.max(known || now + fallback, now) + MARGIN_MS;
}

const ref = ({ provider, id }: { provider: string; id: string }) => `${provider}/${id}`;

function clock(at: number): string {
	const date = new Date(at);
	const today = date.toDateString() === new Date().toDateString();
	return date.toLocaleString([], { ...(today ? {} : { weekday: "short" }), hour: "2-digit", minute: "2-digit" });
}

/** The models `retry.json` lists to go on with at a usage limit, as `provider/model[:level]`, best first. */
function readFallbacks(): string[] {
	const file = join(getAgentDir(), "retry.json");
	return existsSync(file) ? ((JSON.parse(readFileSync(file, "utf8")) as { fallback?: string[] }).fallback ?? []) : [];
}

/** Retries what pi gives up on: a Mistral stream cut by an invalid event, and a run stopped by a usage limit or by a connection or provider failure that outlasted pi's retries. */
export default function (pi: ExtensionAPI) {
	const fallbacks = readFallbacks().flatMap((spec) => parseModelSpec(spec) ?? []);
	let last: AssistantMessage | undefined;
	let wait: Wait | undefined;
	let home: Home | undefined;
	/** This extension is changing the model, not the user. */
	let switching = false;
	let timer: ReturnType<typeof setInterval> | undefined;
	/** How often in a row each model failed, and until when a limit stops it. */
	const failures = new Map<string, number>();
	const limited = new Map<string, number>();

	const show = (ctx: ExtensionContext) => {
		const away = home && ctx.modelRegistry.find(home.provider, home.id);
		ctx.ui.setStatus(STATUS, wait ? `retry at ${clock(wait.until)} (${wait.why})` : away && home ? `${away.name} back at ${clock(home.until)}` : undefined);
		// `awake` keeps the Mac awake for it.
		pi.events.emit("retry:at", wait?.until);
		clearInterval(timer);
		timer = wait || home ? setInterval(() => void tick(ctx), TICK_MS) : undefined;
	};

	const announce = (ctx: ExtensionContext, { why, until }: Wait, or = "") =>
		ctx.ui.notify(`${why}: the run continues at ${clock(until)}${or}. /retry continues now, /retry off stops waiting.`, "warning");

	const stop = (ctx: ExtensionContext) => {
		if (!wait) return;
		wait.dialog?.abort();
		wait = undefined;
		show(ctx);
	};

	/** Changes the model without ending what this extension waits for; false when nobody is signed in to it. */
	const use = async (ctx: ExtensionContext, target: { provider: string; id: string; level?: string }) => {
		const model = ctx.modelRegistry.find(target.provider, target.id);
		switching = true;
		try {
			if (!model || !(await pi.setModel(model))) return false;
			if (target.level) pi.setThinkingLevel(target.level as Level);
			return true;
		} finally {
			switching = false;
		}
	};

	const setHome = (ctx: ExtensionContext, next: Home | undefined) => {
		home = next;
		pi.appendEntry<{ home?: Home }>(STATUS, { home });
		show(ctx);
	};

	/** Gives the session back the model a limit took it off, once that limit has reset. */
	const goHome = async (ctx: ExtensionContext, now = Date.now()) => {
		if (!home || now < home.until) return;
		const reset = windowReset(providerWindows(home.provider), home.id, now);
		if (reset !== undefined) {
			home.until = reset + MARGIN_MS;
			return show(ctx);
		}
		const target = home;
		setHome(ctx, undefined);
		const name = ctx.modelRegistry.find(target.provider, target.id)?.name ?? ref(target);
		if (await use(ctx, target)) ctx.ui.notify(`Back on ${name}: its usage limit has reset.`, "info");
		else ctx.ui.notify(`${name} could not take over again: nobody is signed in to it.`, "warning");
	};

	const resume = async (ctx: ExtensionContext) => {
		stop(ctx);
		await goHome(ctx);
		pi.sendMessage({ customType: CONTINUATION, content: CONTINUE, display: false }, { triggerTurn: true });
	};

	/** The configured models that can take this session's context now. */
	const candidates = (ctx: ExtensionContext, now: number) => {
		const tokens = ctx.getContextUsage()?.tokens ?? 0;
		const available = ctx.modelRegistry.getAvailable();
		return fallbacks.flatMap((spec) => {
			const model = available.find((model) => ref(model) === ref(spec));
			const stopped = (limited.get(ref(spec)) ?? 0) > now || windowReset(providerWindows(spec.provider), spec.id, now) !== undefined;
			return model && !stopped && model.contextWindow > tokens ? [{ ...spec, name: model.name }] : [];
		});
	};

	/** Asks which model goes on with the run a limit stopped. Without an answer the first one does, so an unattended run keeps going. */
	const offer = async (ctx: ExtensionContext, current: Wait, models: ReturnType<typeof candidates>) => {
		const own = home ?? { provider: current.provider, id: current.model, level: pi.getThinkingLevel(), until: current.until };
		const name = ctx.modelRegistry.find(own.provider, own.id)?.name ?? ref(own);
		const tokens = ctx.getContextUsage()?.tokens;
		const title = `The usage limit of ${ctx.modelRegistry.getProviderDisplayName(current.provider)} stops this run until ${clock(current.until)}. Go on with another model?`;
		const detail = `Without an answer the first one starts. It reads the whole context uncached${tokens ? ` (${Math.round(tokens / 1000)}k tokens)` : ""}, and ${name} takes over again at ${clock(own.until)}.`;
		current.dialog = new AbortController();
		const asked = Date.now();
		const choice = await ctx.ui.select(`${title}\n\n${detail}`, [...models.map((model) => model.name), `Wait until ${clock(current.until)}`], { timeout: OFFER_SECONDS * 1000, signal: current.dialog.signal });
		if (wait !== current) return;
		current.dialog = undefined;
		// Esc also returns nothing; only a dialog that ran its full time went unanswered.
		const unanswered = choice === undefined && Date.now() - asked >= OFFER_SECONDS * 1000 - 500;
		const picked = unanswered ? models[0] : models.find((model) => model.name === choice);
		if (!picked) return announce(ctx, current);
		if (!(await use(ctx, picked))) return announce(ctx, current);
		setHome(ctx, own);
		ctx.ui.notify(`Going on with ${picked.name}; ${name} takes over again at ${clock(own.until)}. /retry off stays on ${picked.name}.`, "info");
		await resume(ctx);
	};

	/** Whether the provider's host resolves; without a network a retry would only fail again. */
	const online = (ctx: ExtensionContext, { provider, model }: Wait) => {
		const url = ctx.modelRegistry.find(provider, model)?.baseUrl;
		return url ? lookup(new URL(url).hostname).then(() => true, () => false) : Promise.resolve(true);
	};

	const tick = async (ctx: ExtensionContext) => {
		const current = wait;
		// A run under way changes model at the end of a turn.
		if (!current) return ctx.isIdle() ? goHome(ctx) : undefined;
		const now = Date.now();
		// The usage poll can report a full window only after the request failed.
		const reset = windowReset(providerWindows(current.provider), current.model, now);
		if (reset !== undefined && reset + MARGIN_MS > current.until) {
			current.until = reset + MARGIN_MS;
			show(ctx);
		}
		if (now < current.until || current.dialog || !ctx.isIdle()) return;
		const up = await online(ctx, current);
		// A prompt, a model change, or an earlier tick can end the wait during the lookup.
		if (wait !== current) return;
		if (up && ctx.isIdle()) await resume(ctx);
		else if (!up) ctx.ui.setStatus(STATUS, `waiting for the network (${current.provider})`);
	};

	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		last = event.message;
		// pi retries an error whose text reads as transient, as "stream was interrupted" does.
		if (last.stopReason === "error" && last.errorMessage?.startsWith(INVALID_EVENT))
			return { message: { ...last, errorMessage: `${last.errorMessage}: the stream was interrupted` } };
	});

	pi.on("agent_start", (_event, ctx) => {
		last = undefined;
		stop(ctx);
	});

	// The next request of the run then goes to the model that has its limit back.
	pi.on("turn_end", async (event, ctx) => {
		if (event.message.role === "assistant" && event.message.stopReason === "toolUse") await goHome(ctx);
	});

	// The session stays usable while it waits; a subagent fails at once so its parent decides.
	pi.on("agent_settled", (event, ctx) => {
		const failed = event.aborted || last?.stopReason !== "error" ? undefined : last;
		const atLimit = LIMIT.test(failed?.errorMessage ?? "");
		if (!failed || !(atLimit || isRetryableAssistantError(failed))) {
			if (last) failures.delete(ref({ provider: last.provider, id: last.model }));
			return;
		}
		const key = ref({ provider: failed.provider, id: failed.model });
		const count = (failures.get(key) ?? 0) + 1;
		failures.set(key, count);
		if (!ctx.hasUI || process.env[CHILD_ENV]) return;
		stop(ctx);
		const now = Date.now();
		const own = atLimit ? resetAt(failed, providerWindows(failed.provider), now, count) : now + Math.min(TICK_MS * 2 ** (count - 1), MAX_FALLBACK_MS);
		if (atLimit) limited.set(key, own);
		// The model it would go back to can be free again first.
		const until = atLimit ? Math.max(now, Math.min(own, home?.until ?? own)) : own;
		wait = { provider: failed.provider, model: failed.model, why: `${failed.provider} ${atLimit ? "usage limit" : "request failed"}`, until };
		show(ctx);
		const others = atLimit && until - now > (home ? 0 : OFFER_MS) ? candidates(ctx, now) : [];
		if (others.length > 0) return void offer(ctx, wait, others);
		announce(ctx, wait, atLimit ? "" : ", or once the network is back");
	});

	// Only the newest continuation reaches the model, so continuations that failed again do not pile up.
	pi.on("context", (event) => {
		const newest = event.messages.findLastIndex(isContinuation);
		const messages = event.messages.filter((message, index) => index === newest || !isContinuation(message));
		if (messages.length !== event.messages.length) return { messages };
	});

	pi.on("model_select", (_event, ctx) => {
		if (switching) return;
		if (home) setHome(ctx, undefined);
		if (!wait) return;
		stop(ctx);
		ctx.ui.notify("Stopped waiting: the model changed.", "info");
	});

	pi.on("session_start", async (_event, ctx) => {
		const saved = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "custom" && entry.customType === STATUS) as { data?: { home?: Home } } | undefined;
		home = saved?.data?.home;
		if (!home || !ctx.hasUI) return;
		show(ctx);
		await goHome(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		stop(ctx);
		clearInterval(timer);
	});

	pi.registerCommand("retry", {
		description: "Continue now a run that waits for a usage limit or a lost connection; /retry off stops waiting, or stays on the model that took over",
		handler: async (args, ctx) => {
			const off = args.trim() === "off";
			if (wait) {
				if (!off) return resume(ctx);
				stop(ctx);
				ctx.ui.notify("Stopped waiting: the run does not continue on its own.", "info");
			} else if (home) {
				if (!off) return goHome(ctx, home.until);
				setHome(ctx, undefined);
				ctx.ui.notify(`Staying on ${ctx.model?.name ?? "this model"}.`, "info");
			} else ctx.ui.notify("No run is waiting.", "info");
		},
	});
}
