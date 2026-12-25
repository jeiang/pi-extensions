import { type ChildProcess, spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wakePending } from "../workspace/jobs.ts";

/** How long a run keeps the Mac awake after its end: within it `retry` first tries a lost connection again, and a command in the background wakes the session. */
const AFTER_MS = 10 * 60_000;
/** `retry` keeps the Mac awake for a five-hour limit, not a weekly one, and as long again for a network that does not come back. */
const WAIT_MAX_MS = 6 * 60 * 60_000;

/** Keeps a Mac from going to sleep by itself while a run goes on, or work that will start the next one. The screen still sleeps. */
export default function (pi: ExtensionAPI) {
	if (process.platform !== "darwin") return;
	let caffeinate: ChildProcess | undefined;
	let check: NodeJS.Timeout | undefined;
	let retryAt: number | undefined;

	pi.events.on("retry:at", (at) => {
		retryAt = at as number | undefined;
	});

	const release = () => {
		clearTimeout(check);
		caffeinate?.kill();
		caffeinate = undefined;
	};

	const releaseLater = (ctx: ExtensionContext) => {
		clearTimeout(check);
		check = setTimeout(() => {
			const waits = retryAt !== undefined && Math.abs(retryAt - Date.now()) < WAIT_MAX_MS;
			if (waits || wakePending(ctx.sessionManager.getSessionId())) releaseLater(ctx);
			else release();
		}, AFTER_MS);
		check.unref();
	};

	pi.on("agent_start", (_event, ctx) => {
		clearTimeout(check);
		if (caffeinate) return;
		// `-w`: it ends with pi, even one that crashes.
		const child = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
		child.unref();
		child.on("error", (error) => ctx.ui.notify(`The Mac may sleep during this run: ${error.message}`, "warning"));
		child.on("exit", () => {
			if (caffeinate === child) caffeinate = undefined;
		});
		caffeinate = child;
	});
	pi.on("agent_settled", (_event, ctx) => releaseLater(ctx));
	pi.on("session_shutdown", release);
}
