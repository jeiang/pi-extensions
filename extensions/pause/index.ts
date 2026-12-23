import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { wakePending } from "../workspace/jobs.ts";

const ENTRY = "pause";
const RESUMED = `The session was paused, the run was stopped meanwhile, and the user has now resumed it. Continue from where you stopped. A tool call whose result reads "Operation aborted" never started: issue it again. One that was stopped part-way may have changed something: check before you repeat it. Background jobs end when pi closes: check the ones you still wait for.`;

interface Pause {
	paused: boolean;
	/** A background job was due to wake the session. */
	waiting?: boolean;
}

/**
 * `/pause` holds the run at its next step until `/pause` again. The reply or tool call under way finishes; nothing is aborted.
 * The session records the pause, so the second `/pause` also takes up a run that Esc or quitting pi stopped meanwhile.
 */
export default function (pi: ExtensionAPI) {
	let paused = false;
	/** Lets the held step go on; unset while no step is held. */
	let release: (() => void) | undefined;

	const hold = async (ctx: ExtensionContext) => {
		const { signal } = ctx;
		if (!paused || signal?.aborted) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		const go = () => resolve();
		release = go;
		// Esc, quitting, and a session switch abort the run and wait for it to end.
		signal?.addEventListener("abort", go, { once: true });
		ctx.ui.setWorkingVisible(false);
		await promise;
		signal?.removeEventListener("abort", go);
		release = undefined;
	};

	const show = (ctx: ExtensionContext) =>
		ctx.ui.setWidget(ENTRY, (_tui, theme) => ({
			invalidate() {},
			render(width) {
				const state = release || ctx.isIdle() ? "Paused" : "Pausing: the running step finishes first";
				return [truncateToWidth(` ${theme.fg("warning", state)} ${theme.fg("muted", "· /pause resumes")}`, width)];
			},
		}));

	/** The `/pause` the branch is under, and whether a run since then ended without its final reply; undefined when it is not paused. */
	const recorded = (ctx: ExtensionContext) => {
		const branch = ctx.sessionManager.getBranch();
		const at = branch.findLastIndex((entry) => entry.type === "custom" && entry.customType === ENTRY);
		const entry = branch[at];
		const pause = entry?.type === "custom" ? (entry.data as Pause) : undefined;
		if (!pause?.paused) return undefined;
		const messages = branch.slice(at + 1).flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
		const last = messages.findLast(({ role }) => role === "user" || role === "assistant" || role === "toolResult");
		return { waiting: pause.waiting, cutShort: last !== undefined && !(last.role === "assistant" && last.stopReason === "stop") };
	};

	// Compaction and queued messages follow turn_end, so both wait for the resume too.
	pi.on("turn_end", (_event, ctx) => hold(ctx));
	pi.on("context", (_event, ctx) => hold(ctx));
	// The calls a running script makes go on: its deadline would pass while one is held.
	pi.on("tool_call", (event, ctx) => (event.parentToolCallId ? undefined : hold(ctx)));
	// pi compacts a full context even as a stopped run ends, and quitting would wait for that.
	pi.on("session_before_compact", (_event, ctx) => (paused && ctx.signal?.aborted ? { cancel: true } : undefined));

	pi.on("session_start", (_event, ctx) => {
		// Nobody could resume a `pi -p` run, so it ignores the pause of the session it continues.
		paused = ctx.hasUI && recorded(ctx) !== undefined;
		if (paused) show(ctx);
	});

	pi.registerCommand("pause", {
		description: "Hold the run at its next step, or let it go on; the pause outlasts Esc and quitting pi",
		handler: async (_args, ctx) => {
			paused = !paused;
			const jobs = wakePending(ctx.sessionManager.getSessionId());
			if (paused) {
				pi.appendEntry<Pause>(ENTRY, { paused, waiting: jobs });
				show(ctx);
				return;
			}
			const pause = recorded(ctx);
			// A job that still runs wakes the session by itself; one that ended with pi never does.
			const stopped = ctx.isIdle() && (pause?.cutShort || (pause?.waiting && !jobs));
			pi.appendEntry<Pause>(ENTRY, { paused });
			ctx.ui.setWidget(ENTRY, undefined);
			ctx.ui.setWorkingVisible(true);
			release?.();
			if (stopped) pi.sendMessage({ customType: ENTRY, content: RESUMED, display: false }, { triggerTurn: true });
		},
	});
}
