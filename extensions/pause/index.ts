import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

/** `/pause` holds the run at its next step until `/pause` again. The reply or tool call under way finishes; nothing is aborted. */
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

	// Compaction and queued messages follow turn_end, so both wait for the resume too.
	pi.on("turn_end", (_event, ctx) => hold(ctx));
	pi.on("context", (_event, ctx) => hold(ctx));
	// The calls a running script makes go on: its deadline would pass while one is held.
	pi.on("tool_call", (event, ctx) => (event.parentToolCallId ? undefined : hold(ctx)));

	pi.registerCommand("pause", {
		description: "Hold the run at its next step, or let a held run go on; nothing is aborted",
		handler: async (_args, ctx) => {
			paused = !paused;
			if (!paused) {
				release?.();
				ctx.ui.setWidget("pause", undefined);
				ctx.ui.setWorkingVisible(true);
				return;
			}
			ctx.ui.setWidget("pause", (_tui, theme) => ({
				invalidate() {},
				render(width) {
					const idle = ctx.isIdle();
					const state = release || idle ? "Paused" : "Pausing: the running step finishes first";
					const keys = `· /pause resumes${idle ? "" : ", Esc stops the run"}`;
					return [truncateToWidth(` ${theme.fg("warning", state)} ${theme.fg("muted", keys)}`, width)];
				},
			}));
		},
	});
}
