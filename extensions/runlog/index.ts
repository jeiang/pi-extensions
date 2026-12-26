import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { effectsOf } from "../workspace/effects.ts";
import { wakePending } from "../workspace/jobs.ts";
import { CHILD_ENV } from "../workspace/link.ts";

const ENTRY = "runlog";
/** The event that tells `goal` to go on with the run it belongs to. */
export const CONTINUED = "runlog:continued";
/** What a model has to know when it takes up a run that was stopped in the middle. */
export const TAKE_UP = `Continue from where you stopped. A tool call whose result reads "Operation aborted" never started: issue it again. One that was stopped part-way may have changed something: check before you repeat it. Background jobs end when pi closes: check the ones you still wait for.`;
/** Quitting aborts the run right before the session ends; an abort longer ago was the user's Esc. */
const QUIT_MS = 2_000;

interface Entry {
	type: string;
	customType?: string;
	data?: unknown;
	timestamp?: string;
	message?: { role?: string; content?: unknown; toolCallId?: string; stopReason?: string };
}

/** What stopped a run: pi ended in the middle of it, or while it waited for background work that would have woken it. */
type Cut = "running" | "waiting";

interface Call {
	name: string;
	input: Record<string, unknown>;
	id: string;
}

export interface Unanswered extends Call {
	/** What re-issuing the call would do, as the guards and plan mode already classify it. */
	effect: "read" | "write" | "mutate" | "opaque";
}

const isToolCall = (part: unknown): part is { type: string; id?: string; name?: string; input?: unknown; arguments?: unknown } =>
	Boolean(part && typeof part === "object" && "type" in part && (part.type === "toolCall" || part.type === "tool-call" || part.type === "tool_use"));

/** Calls whose result never landed at the end of the branch: the run stopped between the request and the result. */
export function unanswered(entries: Entry[], cwd: string): Unanswered[] {
	const open = new Map<string, Call>();
	for (const entry of entries) {
		const message = entry.type === "message" ? entry.message : undefined;
		if (!message) continue;
		// A later turn moved past a call that is still open, as pi's own replay of the transcript does.
		if (message.role === "assistant" || message.role === "user") open.clear();
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content) {
				if (!isToolCall(part) || typeof part.id !== "string") continue;
				open.set(part.id, {
					id: part.id,
					name: String(part.name ?? "?"),
					input: (part.input ?? part.arguments ?? {}) as Record<string, unknown>,
				});
			}
		} else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
			open.delete(message.toolCallId);
		}
	}
	return [...open.values()].map((call) => ({ ...call, effect: effectsOf(call.name, call.input, cwd).kind }));
}

const SAFE = "re-issue it: it changes nothing";
const CHECK = "check the file or the remote state before you re-issue it";

/** The message a resumed run opens with, or undefined when nothing was left in flight. */
export function resumeNotice(calls: Unanswered[]): string | undefined {
	if (calls.length === 0) return undefined;
	const shown = calls.slice(-3).map((call) => {
		const args = JSON.stringify(call.input).slice(0, 300);
		return `- ${call.name} ${args} (${call.effect === "read" ? SAFE : CHECK})`;
	});
	return `[resumed session] The previous run stopped before ${calls.length === 1 ? "this call" : "these calls"} returned:\n${shown.join("\n")}\nContinue from there; do not restart work whose result you can already see.`;
}

const lastTurn = (entries: Entry[]) => entries.findLastIndex((entry) => entry.type === "message" && ["user", "assistant", "toolResult"].includes(entry.message?.role ?? ""));
/** The newest thing this extension recorded since the branch's last message. */
const recorded = (entries: Entry[]) => entries.slice(lastTurn(entries) + 1).findLast((entry) => entry.type === "custom" && entry.customType === ENTRY)?.data as { cut?: Cut } | undefined;

/** How the end of pi cut the branch's last run off, or undefined when that run finished, the user stopped it, or the user has answered since. */
export function cutOff(entries: Entry[]): Cut | undefined {
	const noted = recorded(entries);
	if (noted) return noted.cut;
	const last = entries[lastTurn(entries)]?.message;
	switch (last?.role) {
		case "user":
		case "toolResult":
			return "running";
		case "assistant":
			return last.stopReason === "toolUse" || last.stopReason === "error" ? "running" : undefined;
	}
	return undefined;
}

/** The question a reopened session asks about the run that was cut off. */
export function cutQuestion(cut: Cut, calls: Unanswered[], at: Date, now = new Date()): string {
	const time = at.toLocaleString([], { ...(at.toDateString() === now.toDateString() ? {} : { weekday: "short", day: "numeric", month: "short" }), hour: "2-digit", minute: "2-digit" });
	const names = [...new Set(calls.map((call) => call.name))].join(", ");
	const doing = cut === "waiting" ? "while it waited for background work" : names ? `during ${names}` : "before it had finished";
	return `This run was cut off ${doing} (${time}). Continue it?`;
}

export default function (pi: ExtensionAPI) {
	/** How this process's last run ended, unless one is under way. */
	let settled: { at: number; aborted: boolean; waiting: boolean } | undefined;
	/** Closes the open question once a run starts without its answer, as from a prompt on the command line. */
	let dialog: AbortController | undefined;
	pi.on("agent_start", () => {
		settled = undefined;
		dialog?.abort();
	});
	pi.on("agent_settled", (event, ctx) => {
		settled = { at: Date.now(), aborted: event.aborted, waiting: wakePending(ctx.sessionManager.getSessionId()) };
		// A tool can end a run, as propose does, and its result alone reads like a run that was cut off.
		const branch = ctx.sessionManager.getBranch() as Entry[];
		if (!event.aborted && branch[lastTurn(branch)]?.message?.role === "toolResult") pi.appendEntry(ENTRY, { ended: true });
	});
	pi.on("session_shutdown", (event) => {
		if (event.reason !== "quit" || !settled) return;
		const cut: Cut | undefined = !settled.aborted ? (settled.waiting ? "waiting" : undefined) : Date.now() - settled.at < QUIT_MS ? "running" : undefined;
		if (cut) pi.appendEntry(ENTRY, { cut });
	});

	const ask = async (ctx: ExtensionContext, cut: Cut, calls: Unanswered[], at: Date) => {
		dialog = new AbortController();
		const { signal } = dialog;
		const go = (await ctx.ui.select(cutQuestion(cut, calls, at), ["Continue", "Not now"], { signal })) === "Continue";
		dialog = undefined;
		if (signal.aborted) return;
		pi.appendEntry(ENTRY, { answered: go });
		const notice = resumeNotice(calls);
		if (go) {
			pi.events.emit(CONTINUED, undefined);
			pi.sendMessage({ customType: ENTRY, content: [`The run was cut off when pi closed, and the user continues it now. ${TAKE_UP}`, notice].filter(Boolean).join("\n\n"), display: true }, { triggerTurn: true });
		} else if (notice) pi.sendMessage({ customType: ENTRY, content: notice, display: true }, {});
	};

	// The transcript already records every call and result; this reads it instead of writing a second log.
	// A reload keeps the live session; a session reopened at launch (`pi -c`, `--session`) arrives as "startup".
	pi.on("session_start", (event, ctx) => {
		settled = undefined;
		if (event.reason === "reload") return;
		const branch = ctx.sessionManager.getBranch() as Entry[];
		const calls = unanswered(branch, ctx.cwd);
		// `/pause` keeps a run the user stopped on purpose, and takes it up itself.
		const paused = (branch.findLast((entry) => entry.type === "custom" && entry.customType === "pause")?.data as { paused?: boolean } | undefined)?.paused;
		const cut = ctx.hasUI && !process.env[CHILD_ENV] && !paused && (event.reason === "startup" || event.reason === "resume") ? cutOff(branch) : undefined;
		// Not awaited: the session has to finish starting before its dialog can be answered.
		if (cut) return void ask(ctx, cut, calls, new Date(branch.at(-1)?.timestamp ?? Date.now()));
		const notice = resumeNotice(calls);
		if (!notice || recorded(branch)) return;
		pi.appendEntry(ENTRY, { calls: calls.map(({ name, id, effect }) => ({ name, id, effect })) });
		pi.sendMessage({ customType: ENTRY, content: notice, display: true }, {});
	});
}
