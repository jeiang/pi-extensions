import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { gitSummary, openSteps, todoFile } from "../plan/todo.ts";
import { scratchDir } from "../scratch/index.ts";
import { digestFor } from "../history/files.ts";
import { heldBy } from "../sessions/claims.ts";
import { sessionOf } from "../sessions/live.ts";
import { sessionDir, sessionRoot } from "../base/cwd.ts";
import { trackedJobs } from "../base/jobs.ts";
import { duration } from "../base/text.ts";
import { clip } from "../base/text.ts";

/** How many scratch files the message names, the newest first. */
const NAMED_FILES = 12;

/** What the harness knows about the session's work and a summary can leave out; undefined when there is nothing. */
function remaining(ctx: ExtensionContext): string | undefined {
	const session = ctx.sessionManager;
	const [id, file] = [session.getSessionId(), session.getSessionFile()];
	const parts: string[] = [];
	const dir = sessionDir(ctx);
	if (dir !== sessionRoot(ctx)) {
		const [branch, ...changes] = gitSummary(dir).split("\n");
		parts.push(`You work in the worktree ${dir}, on ${branch}${changes.length > 0 ? ` with ${changes.length} uncommitted change${changes.length === 1 ? "" : "s"}` : ""}.`);
	}
	const jobs = trackedJobs(id).filter((job) => job.background && (job.status === "running" || job.status === "lost"));
	if (jobs.length > 0) {
		const running = jobs.filter((job) => job.status === "running");
		const lost = jobs.filter((job) => job.status === "lost");
		if (running.length > 0)
			parts.push(`Running in the background; you are woken when one ends:\n${running.map((job) => `- ${job.id} (${job.kind}, ${duration(Date.now() - job.started)}) ${clip(job.label, 160)}`).join("\n")}`);
		if (lost.length > 0)
			parts.push(`Lost when the previous pi process ended; they are not running and need checking by hand:\n${lost.map((job) => `- ${job.id} (${job.kind}) ${clip(job.label, 160)}`).join("\n")}`);
	}
	const held = [...heldBy(id).map(({ name }) => name), ...Object.keys(sessionOf(id)?.holds ?? {}).map((machine) => `use:${machine}`)];
	if (held.length > 0) parts.push(`This session holds ${held.join(", ")}; sessions({ op: "release", claim: ${JSON.stringify(held[0])}, result: "…" }) ends that with the result.`);
	const open = openSteps(todoFile(session.getBranch(), file, id));
	if (open) parts.push(open);
	const scratch = scratchDir(file, id);
	const notes = existsSync(scratch)
		? readdirSync(scratch)
				.map((name) => ({ name, at: statSync(join(scratch, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
				.sort((a, b) => b.at - a.at)
		: [];
	if (notes.length > 0) parts.push(`In SCRATCH (${scratch}), newest first: ${notes.slice(0, NAMED_FILES).map(({ name }) => name).join(", ")}${notes.length > NAMED_FILES ? `, and ${notes.length - NAMED_FILES} more` : ""}.`);
	const digest = digestFor(id);
	if (digest) parts.push(`This session's digest, with every message of the user, their picks, your replies, and your commits: ${digest}`);
	return parts.length > 0 ? `[after the compaction] What holds now, whatever the summary says:\n\n${parts.join("\n\n")}` : undefined;
}

/** Puts running jobs, the worktree, open steps, and scratch files back in front of the model once a compaction replaced the conversation. */
export function registerCompacted(pi: ExtensionAPI) {
	/** From a run's start to its last response; pi also compacts before and after that. */
	let running = false;
	pi.on("agent_start", () => {
		running = true;
	});
	pi.on("agent_end", () => {
		running = false;
	});
	pi.on("session_compact", (event, ctx) => {
		const content = remaining(ctx);
		// Queued, it goes out with the next request; behind a finished run it would start another.
		if (content) pi.sendMessage({ customType: "compacted", content, display: true }, running || event.willRetry ? {} : { triggerTurn: false });
	});
}
