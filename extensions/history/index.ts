import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import type { MergedPr } from "../github/index.ts";
import { MERGED } from "../github/ops.ts";
import { commandsOf, gitCall } from "../guards/commands.ts";
import { harnessState } from "../papercuts/index.ts";
import { sessions } from "../sessions/live.ts";
import { deploys, restartsOf } from "../sessions/machines.ts";
import { sessionDir, sessionPath, sessionRoot } from "../workspace/cwd.ts";
import { trackedJob } from "../workspace/jobs.ts";
import { CHILD_ENV } from "../workspace/link.ts";
import type { Job } from "../workspace/shell.ts";
import { clip } from "../workspace/subagent.ts";
import { digestOf, masked, NOTE, type Note, save } from "./digest.ts";
import { digestFor, digests, headOf, historyDir, repositoryOf } from "./files.ts";

/** How often a long run brings its digest up to date. */
const EVERY_MS = 60_000;
/** How many finished sessions a new one is told of. */
const NAMED = 3;

const git = (dir: string, ...args: string[]) => {
	try {
		return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return "";
	}
};
const short = (path: string) => path.replace(homedir(), "~");

/** The commits in `dir` since `since`, oldest first: git's own record of what a command did, an amended commit included. */
const commitsSince = (dir: string, since: number): Note[] =>
	git(dir, "log", "--walk-reflogs", "--max-count=50", "--date=unix", "--format=%H%x09%gd%x09%gs")
		.split("\n")
		.flatMap((line) => {
			const [hash = "", at = "", did = ""] = line.split("\t");
			const [, subject] = /^(?:commit|cherry-pick|revert)\b[^:]*: (.*)$/.exec(did) ?? [];
			return subject && Number(/\{(\d+)\}/.exec(at)?.[1]) >= Math.floor(since / 1000) ? [{ kind: "Commit" as const, text: subject, hash }] : [];
		})
		.reverse();

/** Keeps a digest of the session in `history/`, which agents and the user can search and read, and tells a new session of the others in its repository. */
export default function (pi: ExtensionAPI) {
	if (process.env[CHILD_ENV]) return;
	let written = 0;
	/** The repositories a running command may commit to, and when it started. */
	const committing = new Map<string, { dirs: string[]; at: number }>();

	/** The transcript of a session that gets a digest: one the user talks to, among pi's own sessions. */
	const transcript = (ctx: ExtensionContext) => {
		const file = ctx.mode === "tui" ? ctx.sessionManager.getSessionFile() : undefined;
		return file?.startsWith(join(getAgentDir(), "sessions") + sep) ? file : undefined;
	};
	const notes = (ctx: ExtensionContext) => ctx.sessionManager.getEntries().flatMap((entry) => (entry.type === "custom" && entry.customType === NOTE ? [entry.data as Note] : []));
	const note = (ctx: ExtensionContext, made: Note) => {
		// Two commands within a second both find its commit, and ship and a watch both see a merge.
		if ((made.kind === "Commit" || made.kind === "Merge") && notes(ctx).some(({ kind, hash, url }) => kind === made.kind && hash === made.hash && url === made.url)) return;
		pi.appendEntry(NOTE, { ...made, text: masked(made.text) });
	};

	const write = (ctx: ExtensionContext) => {
		const file = transcript(ctx);
		const header = ctx.sessionManager.getHeader();
		if (!file || !header) return;
		written = Date.now();
		const { head, dirty } = harnessState();
		const harness = `${head ?? "unknown"}${dirty ? " with changes" : ""}, pi ${VERSION}`;
		if (notes(ctx).findLast(({ kind }) => kind === "Harness")?.text !== harness) note(ctx, { kind: "Harness", text: harness });
		const digest = digestOf(header, ctx.sessionManager.getEntries(), file);
		if (digest) save(digest, header.id);
	};
	pi.on("turn_end", (_event, ctx) => {
		if (Date.now() - written >= EVERY_MS) write(ctx);
	});
	pi.on("agent_settled", (_event, ctx) => write(ctx));
	pi.on("session_shutdown", (_event, ctx) => {
		if (written > 0) write(ctx);
	});

	pi.on("tool_call", (event, ctx) => {
		const { command, cwd, host } = event.input as { command?: unknown; cwd?: string; host?: string };
		if (event.toolName !== "run" || typeof command !== "string" || host || !transcript(ctx)) return;
		const dirs = commandsOf(command, cwd ? sessionPath(ctx, cwd) : sessionDir(ctx))?.flatMap((item) => {
			const call = gitCall(item);
			// What a test commits in a directory of its own is not the session's work.
			return call?.dir && ["commit", "cherry-pick", "revert"].includes(call.sub) && ![join(getAgentDir(), "sessions"), tmpdir(), "/tmp", "/private"].some((place) => call.dir!.startsWith(place)) ? [call.dir] : [];
		});
		if (dirs?.length) committing.set(event.toolCallId, { dirs: [...new Set(dirs)], at: Date.now() });
	});
	pi.on("tool_result", (event, ctx) => {
		const { command, cwd, host } = event.input as { command?: unknown; cwd?: string; host?: string };
		if (event.toolName !== "run" || typeof command !== "string" || !transcript(ctx)) return;
		const commits = committing.get(event.toolCallId);
		committing.delete(event.toolCallId);
		const deployed = deploys(command, host);
		const restarted = !deployed && restartsOf(command, host).length > 0;
		if (!commits && !deployed && !restarted) return;
		const dir = cwd && !host ? sessionPath(ctx, cwd) : sessionDir(ctx);
		const own = repositoryOf(sessionRoot(ctx));
		const done = (code: number | null | undefined) => {
			for (const at of commits?.dirs ?? []) {
				const repository = repositoryOf(at);
				for (const commit of commitsSince(at, commits!.at)) note(ctx, { ...commit, text: `${repository === own ? "" : `in ${repository}: `}${commit.text}` });
			}
			if (!deployed && !restarted) return;
			const text = `\`${clip(masked(command), 200)}\`${host ? ` on ${host}` : ""}: ${code === 0 ? "done" : `exit ${code ?? "unknown"}`}`;
			note(ctx, { kind: deployed ? "Deploy" : "Restart", text: deployed ? `${text}, at` : text, ...(deployed ? { hash: git(dir, "rev-parse", "HEAD") || undefined } : {}) });
		};
		const result = event.structuredContent as { status?: string; job?: string; exit_code?: number | null } | undefined;
		const job = result?.status === "running" && result.job ? (trackedJob(ctx.sessionManager.getSessionId(), result.job) as Job | undefined) : undefined;
		// A session that ended meanwhile notes nothing any more.
		if (job) void job.done.then(() => done(job.exitCode)).catch(() => {});
		else done(result?.exit_code);
	});
	let current: ExtensionContext | undefined;
	pi.on("session_start", (_event, ctx) => {
		current = ctx;
	});
	pi.events.on(MERGED, (data) => {
		const { title, url, merge_sha } = data as MergedPr;
		if (current && transcript(current)) note(current, { kind: "Merge", text: title, url, hash: merge_sha });
	});

	/** Who else works in this repository, and which sessions ended there last. */
	const neighbours = (ctx: ExtensionContext): string | undefined => {
		const repository = repositoryOf(sessionRoot(ctx));
		const running = sessions().filter(({ id }) => id !== ctx.sessionManager.getSessionId());
		const here = running.filter(({ cwd }) => repositoryOf(cwd) === repository).map(({ id, name, branch, state }) => {
			const digest = digestFor(id);
			return `- "${name}"${branch ? `, branch ${branch}` : ""}, ${state}${digest ? `. Digest: ${basename(digest)}` : ""}`;
		});
		const ended = digests(repository)
			.filter((path) => !running.some(({ id }) => path.endsWith(`-${id.slice(-6)}.md`)))
			.map((path) => ({ path, at: statSync(path).mtimeMs }))
			.sort((a, b) => b.at - a.at)
			.slice(0, NAMED)
			.map(({ path }) => `- ${basename(path)}: ${headOf(path).Outcome ?? "ended without a reply"}`);
		if (here.length + ended.length === 0) return undefined;
		return [
			...(here.length > 0 ? ["Working in this repository now:", ...here] : []),
			...(ended.length > 0 ? ["Finished last:", ...ended] : []),
			`The digest of every session here is in ${short(historyDir(repository))}/. Look a session up before you redo or reverse earlier work: grep there for a file, a commit's hash, or an error, and sessions.read({ session, at }) shows the scripts and output behind a line.${here.length > 0 ? " If one of those at work now is on the same problem, read its digest, leave that part to it, and say so in your report." : ""}`,
		].join("\n");
	};
	pi.on("before_agent_start", (event, ctx) => {
		if (ctx.mode !== "tui" || event.messageType !== "user" || ctx.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "user")) return;
		const content = neighbours(ctx);
		return content ? { message: { customType: NOTE, content, display: false } } : undefined;
	});
}
