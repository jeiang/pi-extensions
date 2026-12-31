import type { Usage } from "@earendil-works/pi-ai";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { Job as Command } from "../exec/shell.ts";

export interface JobState {
	owner: string;
	id: string;
	label: string;
	cwd: string;
	started: number;
	ended?: number;
	done: Promise<void>;
	kill?: () => void | Promise<void>;
	/** A result delivered by the job tool must not also wake the session. */
	claimed?: boolean;
	/** The call that started it has returned, so the job ends with a wake-up. */
	background?: boolean;
}

export interface Task extends JobState {
	kind: "script" | "subagent" | "github watch" | "handoff" | "triage" | "session";
	status: "running" | "done" | "failed" | "killed" | "lost";
	question?: string;
	attention?: PromiseWithResolvers<void>;
	result?: string;
	value?: AgentToolResult<unknown>["structuredContent"];
	usage?: Usage;
	read?: boolean;
}

export type TrackedJob = Command | Task;

// pi loads extensions separately, but the sandbox worker pool is process-wide.
const KEY = Symbol.for("pi-extensions.workspace.jobs.v3");
interface Pool {
	jobs: Map<string, TrackedJob>;
	active: number;
	/** The sessions in the middle of a turn, each with the wake-ups held for its end. */
	turns: Map<string, (() => void)[]>;
}
const store = globalThis as typeof globalThis & { [KEY]?: Pool };
const pool = (store[KEY] ??= { jobs: new Map(), active: 0, turns: new Map() });
export const trackedJob = (owner: string, id: string) => pool.jobs.get(`${owner}:${id}`);
export const trackedJobs = (owner?: string) => [...pool.jobs.values()].filter((job) => owner === undefined || job.owner === owner);

/** Whether a script, child, or watch still runs that wakes the session at its end; a command may be a server that never ends. */
export const wakePending = (owner: string) => trackedJobs(owner).some((job) => job.kind !== "command" && job.status === "running");

export function workerStatus() {
	const max = Number(process.env.PI_CODEMODE_MAX_WORKERS);
	const limit = Number.isInteger(max) && max > 0 ? max : 2;
	const background = trackedJobs().filter((job) => job.kind === "script" && job.status === "running").length;
	return { limit, active: pool.active, background };
}

export function runScript<T>(background: boolean, start: () => Promise<T>): Promise<T> {
	const usage = workerStatus();
	if (background && usage.background >= usage.limit - 1)
		throw new Error("Background script capacity reached; one worker is reserved for foreground work. Use job.status or start a GitHub watch with background: true.");
	pool.active++;
	try {
		return start().finally(() => pool.active--);
	} catch (error) {
		pool.active--;
		throw error;
	}
}

export function registerJob(job: TrackedJob) {
	const key = `${job.owner}:${job.id}`;
	pool.jobs.set(key, job);
	void job.done.then(() => {
		if (pool.jobs.get(key) !== job) return;
		job.ended ??= Date.now();
		// Evict by completion, not launch: a long watch may outlive hundreds of short jobs.
		pool.jobs.delete(key);
		pool.jobs.set(key, job);
		const finished = trackedJobs(job.owner).filter((j) => j.ended !== undefined);
		for (const old of finished.slice(0, -100)) pool.jobs.delete(`${old.owner}:${old.id}`);
	});
}

export function releaseJobs(owner: string) {
	for (const job of trackedJobs(owner)) {
		job.claimed = true;
		void job.done.then(() => {
			if (trackedJob(owner, job.id) === job) pool.jobs.delete(`${owner}:${job.id}`);
		});
	}
}

export function jobInfo(job: TrackedJob) {
	const { id, kind, cwd, started, ended } = job;
	const status = job.kind === "command" && job.status === "exited" ? (job.exitCode === 0 ? "done" : "failed")
		: job.kind === "subagent" && job.question ? "asking" : job.status;
	return {
		id, kind, cwd, started, ended, status,
		cancellable: job.status === "running" && !!job.kill,
		...(job.kind === "command" ? { exit_code: job.exitCode } : {}),
	};
}

/** A task publishes one final reply. Commands additionally stream output and accept input. */
export function trackJob(owner: string, id: string, kind: Task["kind"], label: string, cwd: string, work: Promise<{ text: string; failed?: boolean; value?: Task["value"]; usage?: Usage }>, kill?: () => void): Task {
	const job: Task = { owner, id, kind, label, cwd, started: Date.now(), status: "running", done: Promise.resolve(), background: true };
	if (kind === "subagent") job.attention = Promise.withResolvers<void>();
	let stopped = false;
	if (kill) job.kill = () => {
		// A kill that throws refused, and the job goes on.
		kill();
		stopped = true;
	};
	job.done = work.then(
		(value) => {
			job.status = stopped ? "killed" : value.failed ? "failed" : "done";
			job.result = value.text;
			job.value = value.value;
			job.usage = value.usage;
		},
		(error: Error) => {
			job.status = stopped ? "killed" : "failed";
			job.result = error.message;
		},
	).finally(() => {
		job.question = undefined;
		job.ended = Date.now();
	});
	registerJob(job);
	return job;
}

export function startTurn(owner: string) {
	if (!pool.turns.has(owner)) pool.turns.set(owner, []);
}

/** Sends the wake-ups held for the end of `owner`'s turn. */
export function endTurn(owner: string) {
	const held = pool.turns.get(owner);
	pool.turns.delete(owner);
	for (const send of held ?? []) send();
}

/** Runs `send` once the turn under way ends: pi delivers a message no earlier, and until then a call of that turn may return the job's result itself. */
export function afterTurn(owner: string, send: () => void) {
	const held = pool.turns.get(owner);
	if (held) held.push(send);
	else send();
}

/** Give a concurrent wait time to claim the result before sending a wake-up. */
export function onCompletion(job: TrackedJob, notify: () => void) {
	const announce = () => {
		if (!job.claimed) notify();
	};
	void job.done.then(() => setTimeout(() => afterTurn(job.owner, announce), 200));
}
