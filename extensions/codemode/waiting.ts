import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatDuration } from "../turn-time/index.ts";
import { trackedJob, type Task, workerStatus } from "../workspace/jobs.ts";
import { CHILD_ENV } from "../workspace/link.ts";
import { clip, summaryOf } from "../workspace/subagent.ts";

/** A script that only waited this long hands the turn back, as run does with a command. */
const HAND_BACK_MS = 120_000;
/** A call that runs longer than this is work, not a check between two sleeps; a shorter one stays out of the footer. */
const WORK_MS = 10_000;
const TICK_MS = 5_000;

interface Call {
	started: number;
	label: string;
	waits: boolean;
}

/** One running script: the calls it is in, and since when it has only waited. */
export interface Script {
	started: number;
	calls: Map<string, Call>;
	/** The last call that did something: what a loop that now sleeps is checking. */
	last?: string;
	waitingSince?: number;
	/** Its job once it runs in the background; the label follows what the script does. */
	job?: Task;
}

/** What a nested call waits on or does; undefined for the sleep that carries a poll's deadline and for its cancellation. */
function callOf(name: string, args: Record<string, unknown>, owner: string): Omit<Call, "started"> | undefined {
	if (name === "sleep") return args.seconds && !args.token ? { label: `sleep ${args.seconds}s`, waits: true } : undefined;
	if (name === "job" && args.action === "wait") {
		const about = trackedJob(owner, String(args.job))?.label;
		return { label: clip(`${args.job}${about ? `: ${about}` : ""}`, 80), waits: true };
	}
	if (name === "run" && args.until === "exit") return { label: clip(`run ${args.command}`, 80), waits: true };
	if (name === "github" && /^ship$|_watch$/.test(String(args.op)) && !args.background) return { label: `${args.op} ${args.pr ?? args.run ?? args.ref ?? "this branch"}`, waits: true };
	if (name === "subagent" && !args.action && !args.background) return { label: `subagent ${args.agent ?? "briefs"}`, waits: true };
	return { label: clip(`${name} ${summaryOf(args) ?? ""}`, 80), waits: false };
}

/** What `script` is in now, a wait before work, with what a sleeping loop checks. */
export function doing(script: Script): string {
	const calls = [...script.calls.values()];
	const now = calls.find((call) => call.waits && !call.label.startsWith("sleep ")) ?? calls.find((call) => call.waits) ?? calls.at(-1);
	if (!now) return script.last ?? "starting";
	return now.label.startsWith("sleep ") && script.last ? `${now.label} between checks of ${script.last}` : now.label;
}

/** Follows the calls of running scripts. */
export function trackScripts(pi: ExtensionAPI) {
	const scripts = new Map<string, Script>();
	const timers = new Set<NodeJS.Timeout>();
	// ctx throws once its session is replaced, and a script can take a moment to stop.
	pi.on("session_shutdown", () => {
		for (const timer of timers) clearInterval(timer);
	});
	pi.on("tool_execution_start", (event, ctx) => {
		const script = scripts.get(event.parentToolCallId ?? "");
		const call = script && callOf(event.toolName, (event.args ?? {}) as Record<string, unknown>, ctx.sessionManager.getSessionId());
		if (!script || !call) return;
		script.calls.set(event.toolCallId, { ...call, started: Date.now() });
		if (!call.waits) script.last = call.label;
		if (script.job) script.job.label = `script: ${doing(script)}`;
	});
	pi.on("tool_execution_end", (event) => void scripts.get(event.parentToolCallId ?? "")?.calls.delete(event.toolCallId));

	return {
		/** Tracks script `id` until `work` settles. */
		track(id: string, work: Promise<unknown>): Script {
			const script: Script = { started: Date.now(), calls: new Map() };
			scripts.set(id, script);
			const done = () => void scripts.delete(id);
			void work.then(done, done);
			return script;
		},
		/** Shows in the footer what a foreground `script` waits on, and calls `handBack`, if given, once it has only waited for two minutes. Returns the function that stops. */
		watch(id: string, script: Script, ctx: ExtensionContext, handBack?: () => void): () => void {
			if (!ctx.hasUI) return () => undefined;
			const status = (text: string | undefined) => ctx.ui.setStatus(`script:${id}`, text);
			const timer = setInterval(() => {
				const now = Date.now();
				const calls = [...script.calls.values()];
				const work = calls.find((call) => !call.waits && now - call.started > WORK_MS);
				const wait = calls.find((call) => call.waits);
				if (work) script.waitingSince = undefined;
				else if (wait) script.waitingSince ??= wait.started;
				const waited = script.waitingSince === undefined ? 0 : now - script.waitingSince;
				if (work) status(`running ${formatDuration(now - work.started)}: ${work.label}`);
				else if (waited > WORK_MS) status(`waiting ${formatDuration(waited)} on ${doing(script)}`);
				else status(undefined);
				// A child's answer is its last message, so it keeps its turn; a full pool keeps a worker for the foreground.
				const { background, limit } = workerStatus();
				if (wait && waited >= HAND_BACK_MS && !process.env[CHILD_ENV] && background < limit - 1) handBack?.();
			}, TICK_MS);
			timers.add(timer);
			return () => {
				clearInterval(timer);
				timers.delete(timer);
				status(undefined);
			};
		},
	};
}
