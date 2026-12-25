import { lookup } from "node:dns/promises";
import { type AssistantMessage, isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { limits, providerWindows, type UsageWindow } from "../usage/index.ts";
import { CHILD_ENV } from "../workspace/link.ts";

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

interface Wait {
	provider: string;
	model: string;
	/** What stopped the run, for the footer. */
	why: string;
	until: number;
	timer: ReturnType<typeof setInterval>;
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

function clock(at: number): string {
	const date = new Date(at);
	const today = date.toDateString() === new Date().toDateString();
	return date.toLocaleString([], { ...(today ? {} : { weekday: "short" }), hour: "2-digit", minute: "2-digit" });
}

/** Retries what pi gives up on: a Mistral stream cut by an invalid event, and a run stopped by a usage limit or by a connection or provider failure that outlasted pi's retries. */
export default function (pi: ExtensionAPI) {
	let last: AssistantMessage | undefined;
	let wait: Wait | undefined;
	let failures = 0;

	const show = (ctx: ExtensionContext, current: Wait) => {
		ctx.ui.setStatus(STATUS, `retry at ${clock(current.until)} (${current.why})`);
		// `awake` keeps the Mac awake for it.
		pi.events.emit("retry:at", current.until);
	};

	const stop = (ctx: ExtensionContext) => {
		if (!wait) return;
		clearInterval(wait.timer);
		wait = undefined;
		ctx.ui.setStatus(STATUS, undefined);
		pi.events.emit("retry:at", undefined);
	};

	const resume = (ctx: ExtensionContext) => {
		stop(ctx);
		pi.sendMessage({ customType: CONTINUATION, content: CONTINUE, display: false }, { triggerTurn: true });
	};

	/** Whether the provider's host resolves; without a network a retry would only fail again. */
	const online = (ctx: ExtensionContext, { provider, model }: Wait) => {
		const url = ctx.modelRegistry.find(provider, model)?.baseUrl;
		return url ? lookup(new URL(url).hostname).then(() => true, () => false) : Promise.resolve(true);
	};

	const tick = async (ctx: ExtensionContext) => {
		const current = wait;
		if (!current) return;
		const now = Date.now();
		// The usage poll can report a full window only after the request failed.
		const reset = windowReset(providerWindows(current.provider), current.model, now);
		if (reset !== undefined && reset + MARGIN_MS > current.until) {
			current.until = reset + MARGIN_MS;
			show(ctx, current);
		}
		if (now < current.until || !ctx.isIdle()) return;
		const up = await online(ctx, current);
		// A prompt, a model change, or an earlier tick can end the wait during the lookup.
		if (wait !== current) return;
		if (up && ctx.isIdle()) resume(ctx);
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

	// The session stays usable while it waits; a subagent fails at once so its parent decides.
	pi.on("agent_settled", (event, ctx) => {
		const failed = event.aborted || last?.stopReason !== "error" ? undefined : last;
		const limited = LIMIT.test(failed?.errorMessage ?? "");
		if (!failed || !(limited || isRetryableAssistantError(failed))) {
			failures = 0;
			return;
		}
		failures++;
		if (!ctx.hasUI || process.env[CHILD_ENV]) return;
		stop(ctx);
		const now = Date.now();
		const until = limited ? resetAt(failed, providerWindows(failed.provider), now, failures) : now + Math.min(TICK_MS * 2 ** (failures - 1), MAX_FALLBACK_MS);
		const why = `${failed.provider} ${limited ? "usage limit" : "request failed"}`;
		wait = { provider: failed.provider, model: failed.model, why, until, timer: setInterval(() => void tick(ctx), TICK_MS) };
		show(ctx, wait);
		ctx.ui.notify(`${why}: the run continues at ${clock(until)}${limited ? "" : ", or once the network is back"}. /retry continues now, /retry off stops waiting.`, "warning");
	});

	// Only the newest continuation reaches the model, so continuations that failed again do not pile up.
	pi.on("context", (event) => {
		const newest = event.messages.findLastIndex(isContinuation);
		const messages = event.messages.filter((message, index) => index === newest || !isContinuation(message));
		if (messages.length !== event.messages.length) return { messages };
	});

	pi.on("model_select", (_event, ctx) => {
		if (!wait) return;
		stop(ctx);
		ctx.ui.notify("Stopped waiting: the model changed.", "info");
	});

	pi.on("session_shutdown", (_event, ctx) => stop(ctx));

	pi.registerCommand("retry", {
		description: "Continue now a run that waits for a usage limit or a lost connection; /retry off stops waiting",
		handler: async (args, ctx) => {
			if (!wait) {
				ctx.ui.notify("No run is waiting.", "info");
				return;
			}
			if (args.trim() !== "off") return resume(ctx);
			stop(ctx);
			ctx.ui.notify("Stopped waiting: the run does not continue on its own.", "info");
		},
	});
}
