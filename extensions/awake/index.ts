import { type ChildProcess, spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { trackedJobs } from "../workspace/jobs.ts";

/** How long the Mac stays awake after a run, for a command it left in the background: that one may also be a server that never ends. */
const AFTER_MS = 10 * 60_000;
/** The Mac stays awake for a wait of `retry` that ends within this: a five-hour limit's, not a weekly one's. A lost network gets as long again to come back. */
const WAIT_MAX_MS = 6 * 60 * 60_000;

/** Jobs that do no work here: a list open for the user can wait all night, and another session keeps the Mac awake itself. */
const WAITS = ["command", "triage", "session"];
/** Whether something works on the next run by itself. */
const working = (session: string) => trackedJobs(session).some((job) => !WAITS.includes(job.kind) && job.status === "running");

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

	const releaseLater = (session: string) => {
		clearTimeout(check);
		check = setTimeout(() => {
			const waits = retryAt !== undefined && Math.abs(retryAt - Date.now()) < WAIT_MAX_MS;
			if (waits || working(session)) releaseLater(session);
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
	pi.on("agent_settled", (_event, ctx) => releaseLater(ctx.sessionManager.getSessionId()));
	pi.on("session_shutdown", release);
}
