import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, write, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
	type AgentToolResult,
	type AgentToolUpdateCallback,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { type Static, Type } from "typebox";
import { editDistance } from "./distance.ts";
import { hideSecrets, revealInShell, revealSecrets } from "../guards/secrets.ts";
import { afterTurn, endTurn, type JobState, type Task, type TrackedJob, jobInfo, onCompletion, registerJob, releaseJobs, startTurn, trackedJob, trackedJobs, workerStatus } from "./jobs.ts";
import { watchNix } from "./nixwatch.ts";
import { plainGit } from "./devshell.ts";
import { freshParam } from "./ssh.ts";
import { clip } from "./subagent.ts";
import { registerWakeRenderer, sendWake } from "./wake.ts";

/** A wait with no bound of its own returns after this many seconds; the job keeps running. */
const DEFAULT_WAIT_S = 120;

/** Seconds to wait for a job: the caller's bound, else the fallback when nothing else the caller named can end the wait. */
export function waitBound(input: { wait_on?: string; wait_seconds?: number; until?: "exit"; idle_seconds?: number }, fallback = DEFAULT_WAIT_S): number | undefined {
	return input.wait_seconds ?? (input.wait_on || input.until || input.idle_seconds !== undefined ? undefined : fallback);
}
const TAIL_LINES = 30;
/** A shell command's stderr is captured separately, so a JSON payload on stdout stays parseable. */
const STDERR_MAX_BYTES = 256 * 1024;
const ERR_POLL_MS = 500;
/** A devshell that takes longer to load is worth a word: the command that waited for it may not need one. */
const SLOW_DEVSHELL_MS = 10_000;
/** A pipe write that waits off the event loop, so a full pipe never freezes the session. */
const writeFd = promisify(write);
const execRemote = promisify(execFile);
/** Writes `text` to the named pipe `path` once a reader has it open. Never creates it: a job can end and remove it first. */
async function feed(path: string, text: string) {
	const pipe = await open(path, constants.O_WRONLY);
	try {
		await pipe.writeFile(text);
	} finally {
		await pipe.close();
	}
}
const quotePath = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

/** The command under a pty, so a program that insists on a terminal (sudo) can prompt. The inner shell writes its pid, which is its session's id too. */
export function ttyCommand(command: string, platform: NodeJS.Platform = process.platform, pidFile?: string): string {
	const inner = pidFile ? `echo $$ > ${quotePath(pidFile)}; ${command}` : command;
	return platform === "darwin" ? `/usr/bin/script -q /dev/null bash -c ${quotePath(inner)}` : `script -qec ${quotePath(inner)} /dev/null`;
}
/** A pty prints `^D` for the end of the caller's stdin and turns every newline into CRLF; neither belongs in the log. */
export function ttyOutput(text: string): string {
	return text.replace(/\^D\x08\x08/g, "").replace(/\r\n/g, "\n");
}
/** Without a terminal sudo would wait for a password nobody can type, until the command's timeout. */
const SUDO_FAILS_FAST = 'sudo() { command sudo -n "$@"; }';

/**
 * The command as the shell runs it: stderr appended to its own file, so stdout alone stays parseable, under a pty when asked.
 * `stdinFile` feeds its standard input, or with `typed` its terminal, so the command still sees one; without a pty, a bare
 * `sudo` fails at once instead of waiting for a password.
 */
export function jobCommand(command: string, errFile: string, tty: boolean, pidFile?: string, stdinFile?: string, typed = false): string {
	const body = tty ? command : `${SUDO_FAILS_FAST}\n${command}`;
	const wrapped = `{ ${body}\n} 2>> ${quotePath(errFile)}`;
	if (!tty) return stdinFile ? `${wrapped} < ${quotePath(stdinFile)}` : wrapped;
	// script(1) types its own stdin into the terminal, but macOS's refuses a named pipe there.
	if (stdinFile && typed) return `${ttyCommand(wrapped, undefined, pidFile)} < <(exec cat ${quotePath(stdinFile)} 2>/dev/null)`;
	return ttyCommand(stdinFile ? `${wrapped} < ${quotePath(stdinFile)}` : wrapped, undefined, pidFile);
}
/**
 * A command for a host that records its shell's pid, so a kill can end its ssh session's process group:
 * without a pty, the remote command outlives the local ssh that started it.
 */
export function remoteJob(command: string, pidFile: string): string {
	return `echo $$ > ${pidFile}\ntrap "rm -f ${pidFile}" EXIT\n${command}`;
}
/** Ends the process group of the remote shell that `remoteJob` started. */
export function remoteKill(pidFile: string): string {
	return `[ -s ${pidFile} ] && kill -TERM -- "-$(ps -o pgid= -p "$(cat ${pidFile})" | tr -d ' ')" 2>/dev/null; rm -f ${pidFile}`;
}
const MAX_WAKES = 5;
/** pi's limit on the `output` codemode scripts get from `bash`. */
const STRUCTURED_MAX_BYTES = 1024 * 1024;

export interface Job extends JobState {
	kind: "command";
	log: string;
	exitCode?: number | null;
	/** `lost`: pi ended without stopping it. */
	status: "running" | "exited" | "killed" | "failed" | "lost";
	controller: AbortController;
	/** Bytes written to the log. */
	size: number;
	/** The byte ranges of the log that are stderr; the rest is stdout. */
	errors: [start: number, end: number][];
	/** Byte offset of the log `read` has returned up to. */
	cursor: number;
	/** When the command last printed something. */
	heard: number;
	/** The shell writes stderr here, and the log takes it from there. */
	errFile: string;
	/** It died with pi, and the agent has not been told. */
	orphaned?: boolean;
	/** A tty job's shell writes its pid here; it is the session `script`(1) made. */
	pidFile?: string;
	/** The local command that ends a host job's remote process group. */
	remoteStop?: string;
	/** `overwrite`: the line replaces the one before it, as after a carriage return. */
	listeners: Set<(line: string, overwrite: boolean) => void>;
	/** The write end of an interactive job's stdin pipe. */
	stdin?: number;
	/** The last pending write to it; each write waits for the one before, so input arrives in order. */
	written?: Promise<unknown>;
	/** Why the harness stopped it, written to the log in place of the bare abort. */
	reason?: string;
}

const cwdParam = Type.Optional(
	Type.String({
		description: "Directory to run in, such as a worktree of another repository; an absolute path, or relative to the session directory. Loads that directory's devshell.",
	}),
);

/** The pty flag, on the shell tool and the codemode `bash` tool its scripts call. */
const ttyParam = Type.Optional(
	Type.Boolean({
		description:
			"Run under a pty, so a program that checks for a terminal works (`sudo` can prompt, progress output renders). stdout and stdin are the terminal (text passed as stdin still comes from a file), with line endings normalized; stderr stays apart, and the log holds both.",
	}),
);

const sshParams = Type.Object({
	options: Type.Optional(
		Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]), {
			description: 'ssh -o options, e.g. { User: "deploy", ProxyJump: "edge", ConnectTimeout: 5 }. Defaults: BatchMode yes, ConnectTimeout 10.',
		}),
	),
	identity: Type.Optional(Type.String({ description: "Private key file (-i), for a host that is not in ~/.ssh/config." })),
	port: Type.Optional(Type.Number({ description: "Remote port (-p)." })),
	agent_forward: Type.Optional(Type.Boolean({ description: "Forward the local ssh agent (-A)." })),
	fresh: freshParam,
});

const runParams = Type.Object({
	command: Type.String({ description: "Shell command (bash). Runs inside the directory's devshell, or with host under the remote bash whatever its login shell. A <secret:N> that a result showed in place of a secret stands for its value here and in stdin." }),
	cwd: cwdParam,
	host: Type.Optional(
		Type.String({ description: "Run on this host (Host alias, user@host) over one shared ssh connection per host for the session; cwd is then the remote directory." }),
	),
	ssh: Type.Optional(sshParams),
	devshell: Type.Optional(Type.String({ description: "A named devshell of the directory's flake (nix develop .#<name>) instead of the default one; `none` runs without a devshell, for a command that needs none in a directory whose devshell is slow to load." })),
	tty: ttyParam,
	stdin: Type.Optional(Type.String({ description: "Text for the command's standard input." })),
	interactive: Type.Optional(Type.Boolean({ description: "Keep standard input open, so job write can send input while the command runs." })),
	check: Type.Optional(Type.Boolean({ description: "Fail when the command exits non-zero, or still runs when the wait ends (a script's call throws)." })),
	timeout: Type.Optional(Type.Number({ description: "Seconds before the command is killed (default: never)." })),
	wait_seconds: Type.Optional(
		Type.Number({ description: `Seconds to wait before returning a job handle while the command keeps running (default ${DEFAULT_WAIT_S}; with background, none).` }),
	),
	until: Type.Optional(Type.Literal("exit", { description: "Wait until the command ends, however long it takes, instead of wait_seconds." })),
	idle_seconds: Type.Optional(Type.Number({ description: "Return a job handle once the command has printed nothing for this many seconds: a hung build, a prompt." })),
	wait_on: Type.Optional(Type.String({ description: "Regex: return a job handle as soon as a line of stdout or stderr matches; later matching lines wake you while it runs." })),
	background: Type.Optional(Type.Boolean({ description: "Return a job handle at once; you are woken when it exits." })),
	tail: Type.Optional(
		Type.Number({ description: "Return only the last N lines of output. The full output stays in the log file named in the result; read or grep it instead of piping into tail, head, or grep." }),
	),
});
type RunParams = Static<typeof runParams>;

const jobParams = Type.Object({
	action: Type.Union([Type.Literal("status"), Type.Literal("read"), Type.Literal("wait"), Type.Literal("kill"), Type.Literal("write")], {
		description:
			"status: structured jobs (optionally by job id) and worker use. read: new output since the last read. wait: until wait_on matches, idle_seconds or wait_seconds pass, or the job ends, else 120s. kill: stop it. write: send input to an interactive command.",
	}),
	job: Type.Optional(Type.String({ description: "The job id a run handle, background subagent (its session), script, or watch named." })),
	wait_on: Type.Optional(Type.String({ description: "wait: regex to return on when a line of stdout or stderr matches." })),
	wait_seconds: Type.Optional(Type.Number({ description: "wait: return after this many seconds even if the job still runs." })),
	until: Type.Optional(Type.Literal("exit", { description: "wait: until the job ends, however long it takes." })),
	idle_seconds: Type.Optional(Type.Number({ description: "wait: return once a command has printed nothing for this many seconds." })),
	input: Type.Optional(Type.String({ description: "write: text for the command's standard input; end it with a newline to send a line." })),
	tail: Type.Optional(Type.Number({ description: "Return only the last N lines of output." })),
});
type JobParams = Static<typeof jobParams>;

/** The last `lines` lines of `output`, cut to `maxBytes` (pi's default when omitted), and whether that left anything out. */
export function lastLines(output: string, lines: number, maxBytes?: number) {
	const { content, truncated } = truncateTail(output.replace(/\n$/, ""), { maxLines: Math.max(1, Math.floor(lines)), ...(maxBytes ? { maxBytes } : {}) });
	return { content, truncated };
}

/** The known id a mistyped one is closest to: one candidate alone within a slip's distance, else the one call id sharing its head before "|". */
export function closestId(id: string, known: string[]): string | undefined {
	let best: string | undefined;
	let bestDistance = 4;
	let tied = false;
	for (const candidate of known) {
		if (candidate === id) continue;
		const distance = editDistance(id, candidate);
		if (distance < bestDistance) {
			best = candidate;
			bestDistance = distance;
			tied = false;
		} else if (distance === bestDistance) tied = true;
	}
	if (best && !tied) return best;
	// A provider's tool call id runs to ninety characters; a model that garbles its tail still copies the head.
	const head = id.includes("|") ? id.slice(0, id.indexOf("|") + 1) : undefined;
	const sharing = head ? known.filter((candidate) => candidate !== id && candidate.startsWith(head)) : [];
	return sharing.length === 1 ? sharing[0] : undefined;
}

const LOST = "Remote command outcome unknown. Check the host before retrying.";

/** A shared ssh master that broke mid-session: ssh prints this and still exits 0, so the exit code alone looks like success. */
export const brokenMux = (stderr: string) => /mux_client_request_session|read from master failed/.test(stderr);

/** Feeds the whole lines of a stream to `emit`, which learns when a line overwrites the one before it, as after a carriage return. */
export function lineReader(emit: (line: string, overwrite: boolean) => void) {
	let partial = "";
	let overwrite = false;
	const line = (text: string) => {
		// A bare carriage return redraws nothing.
		if (!(overwrite && text === "")) emit(text, overwrite);
	};
	return {
		push(text: string) {
			const parts = (partial + text).split(/(\r?\n|\r)/);
			partial = parts.pop() ?? "";
			// A carriage return that ends the chunk may be the first half of \r\n.
			if (partial === "" && parts.at(-1) === "\r") partial = `${parts.splice(-2)[0]}\r`;
			for (let i = 0; i + 1 < parts.length; i += 2) {
				line(parts[i] ?? "");
				overwrite = parts[i + 1] === "\r";
			}
		},
		end() {
			if (partial) line(partial.replace(/\r$/, ""));
			partial = "";
		},
	};
}

const shellOutputSchema = Type.Object({
	jobs: Type.Optional(Type.Array(Type.Object({
		id: Type.String(), kind: Type.String(), status: Type.String(), cwd: Type.String(),
		started: Type.Number(), ended: Type.Optional(Type.Number()), cancellable: Type.Boolean(),
		exit_code: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
	}))),
	workers: Type.Optional(Type.Object({ limit: Type.Number(), active: Type.Number(), background: Type.Number() })),
	output_kind: Type.Optional(Type.String({ description: "incremental for new output, final for the complete result" })),
	result: Type.Optional(Type.Unsafe<NonNullable<Task["value"]>>({ type: "object", description: "Structured result of a completed watch." })),
	job: Type.Optional(Type.String({ description: "The job id; job waits on, reads, writes to, or kills it." })),
	status: Type.Optional(Type.String({ description: "running, exited, killed, failed, lost (pi ended without stopping it), or for other jobs done" })),
	exit_code: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
	log: Type.Optional(Type.String({ description: "Both streams as they came, from the start on; read or grep it." })),
	output: Type.String({ description: "stdout shown (up to 1 MiB), or for action status the job summaries." }),
	stderr: Type.Optional(Type.String({ description: "stderr alone." })),
	truncated: Type.Optional(Type.Boolean({ description: "Whether output or a read's stderr leaves out an earlier part; the log holds all of it." })),
	wall_time_seconds: Type.Optional(Type.Number()),
});
type ShellResult = Static<typeof shellOutputSchema>;

const text = (value: string): AgentToolResult<undefined> & { structuredContent: ShellResult } => ({
	content: [{ type: "text", text: value }],
	details: undefined,
	structuredContent: { output: value },
});

export const duration = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`);

function tail(output: string, lines = TAIL_LINES): string {
	return output.split("\n").slice(-lines).join("\n");
}

const BAR_CELLS = 24;
const STEP = /\[(\d+)\/(\d+)\]|\b(\d+) of (\d+)\b|(\d{1,3}(?:\.\d+)?)%/;

/** A bar for a line that reports a build step or a percentage (`[3/12]`, `3 of 12`, `45%`). */
export function progressBar(line: string): string | undefined {
	const match = line.match(STEP);
	if (!match) return undefined;
	const fraction = match[5] === undefined ? Number(match[1] ?? match[3]) / Number(match[2] ?? match[4]) : Number(match[5]) / 100;
	if (!(fraction >= 0 && fraction <= 1)) return undefined;
	const filled = Math.round(fraction * BAR_CELLS);
	return `${"█".repeat(filled)}${"░".repeat(BAR_CELLS - filled)} ${Math.round(fraction * 100)}%`;
}

/** What `file` holds past byte `from`; nothing once it is gone, since a throw in the poll that reads it would end pi. */
function readFrom(file: string, from: number): Buffer {
	if (!existsSync(file)) return Buffer.alloc(0);
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.alloc(Math.max(0, fstatSync(fd).size - from));
		return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, from));
	} finally {
		closeSync(fd);
	}
}

const readLog = (job: Job) => readFrom(job.log, 0).toString("utf8");

/** What the log holds from byte `from` on, each stream alone. */
function streams(job: Job, from = 0): { output: string; stderr: string } {
	const bytes = readFrom(job.log, from);
	const output: Buffer[] = [];
	const stderr: Buffer[] = [];
	let at = 0;
	for (const range of job.errors) {
		const [start, end] = [Math.max(range[0] - from, at), range[1] - from];
		if (end <= at) continue;
		output.push(bytes.subarray(at, start));
		stderr.push(bytes.subarray(start, end));
		at = end;
	}
	output.push(bytes.subarray(at));
	return { output: Buffer.concat(output).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
}

/** A background command as a restart finds it. */
type Kept = Pick<Job, "id" | "label" | "cwd" | "started" | "ended" | "log" | "errFile" | "status" | "exitCode" | "orphaned">;

export interface ShellOptions {
	/** The session directory, or `dir` resolved against it. */
	cwd: (dir?: string) => string;
	/** The environment for commands in `cwd`, with its devshell, or the named one of its flake. */
	env: (cwd: string, devshell?: string) => Promise<NodeJS.ProcessEnv>;
	/** Why the devshell for `cwd` failed to load, if it did. */
	devshellError: (cwd: string, devshell?: string) => string | undefined;
	/** Why that devshell can lack a program, looked up when a command did not find one. */
	devshellProblem: (cwd: string, devshell?: string) => Promise<string | undefined>;
	/** The local commands that run `command` on a host over the shared connection and `stop` it there; `release` gives the session back. */
	sshCommand: (input: { host: string; command: string; stop: string; cwd?: string; tty?: boolean; stdin?: boolean; ssh?: Static<typeof sshParams> }) => Promise<{ command: string; stop: string; release: () => void }>;
}

interface StartOptions {
	label?: string;
	tty?: boolean;
	stdin?: string;
	interactive?: boolean;
	devshell?: string;
	remoteStop?: string;
	/** A command on a host: its own shell and PATH, so the local devshell is not loaded. */
	remote?: boolean;
}

export function registerShell(pi: ExtensionAPI, options: ShellOptions) {
	registerWakeRenderer(pi, "shell-job");
	const ops = createLocalBashOperations();
	let logDir = join(tmpdir(), "pi-shell");
	// Logs live beside the session file so their paths survive a restart or resume.
	pi.on("session_start", (_event, ctx) => {
		const file = ctx.sessionManager.getSessionFile();
		logDir = file ? join(dirname(file), basename(file, ".jsonl"), "logs") : join(tmpdir(), "pi-shell", ctx.sessionManager.getSessionId());
		restore(ctx.sessionManager.getSessionId());
	});
	pi.on("turn_start", (_event, ctx) => startTurn(ctx.sessionManager.getSessionId()));
	pi.on("turn_end", (_event, ctx) => endTurn(ctx.sessionManager.getSessionId()));
	let next = 1;
	const keptFile = () => join(logDir, "jobs.json");
	const save = (jobs: TrackedJob[]) => {
		const kept = jobs.flatMap((job): Kept[] => {
			if (job.kind !== "command" || !job.background) return [];
			const { id, label, cwd, started, ended, log, errFile, status, exitCode, orphaned } = job;
			return [{ id, label, cwd, started, ended, log, errFile, status, exitCode, orphaned }];
		});
		if (kept.length > 0) writeFileSync(keptFile(), JSON.stringify(kept));
	};
	/** Lists the background commands of the pi process before this one, which stopped them or left them behind. */
	const restore = (owner: string) => {
		if (!existsSync(keptFile())) return;
		for (const kept of JSON.parse(readFileSync(keptFile(), "utf8")) as Kept[]) {
			next = Math.max(next, Number(kept.id.slice("job".length)) + 1);
			const lost = kept.status === "running";
			const written = existsSync(kept.log) ? statSync(kept.log) : undefined;
			registerJob({
				...kept,
				...(lost ? { status: "lost", ended: written?.mtimeMs ?? kept.started, orphaned: true } : {}),
				owner, kind: "command", background: true, claimed: true, done: Promise.resolve(),
				controller: new AbortController(), listeners: new Set(), size: written?.size ?? 0, errors: [], cursor: 0, heard: 0,
			});
		}
	};
	pi.on("before_agent_start", (_event, ctx) => {
		const jobs = trackedJobs(ctx.sessionManager.getSessionId());
		const dead = jobs.filter((job): job is Job => job.kind === "command" && job.orphaned === true);
		if (dead.length === 0) return;
		for (const job of dead) job.orphaned = false;
		save(jobs);
		const rows = dead.map((job) => `${summary(job)}${job.status === "lost" ? `\npi ended without stopping it, so its process may still run; all of its stderr is in ${job.errFile}` : ""}`);
		return { message: { customType: "shell-job", content: hideSecrets(`These background commands ended with the last pi process:\n${rows.join("\n")}`), display: true, details: { error: true } } };
	});
	/** Directories whose devshell failure an earlier command already reported. */
	const reported = new Set<string>();
	const dirOf = (input?: string) => {
		const dir = options.cwd(input);
		if (!existsSync(dir)) throw new Error(`No directory ${dir}`);
		return dir;
	};
	/** The last `lines` lines of `output`, or pi's default tail truncation. */
	const view = (output: string, lines?: number) => (lines === undefined ? truncateTail(output).content : lastLines(output, lines).content);
	/** `output` for a script: whole up to 1 MiB, or its last `lines` lines; truncated says whether that left any of it out. */
	const forScript = (output: string, lines?: number) =>
		lines === undefined ? truncateTail(output, { maxBytes: STRUCTURED_MAX_BYTES, maxLines: Number.MAX_SAFE_INTEGER }) : lastLines(output, lines, STRUCTURED_MAX_BYTES);
	const shape = (job: Job, output: string): ShellResult => ({
		output_kind: "incremental",
		...(job.status === "running" ? { job: job.id } : {}),
		status: job.status,
		...(job.exitCode !== undefined ? { exit_code: job.exitCode } : {}),
		log: job.log,
		output,
	});
	const finished = (job: Job, lines?: number) => {
		const output = view(readLog(job), lines);
		const status = job.status === "exited" ? (job.exitCode === 0 ? "" : `\nCommand exited with code ${job.exitCode}`) : `\n[${job.status}]`;
		const body = `${output}${status}`.trim() || "(no output)";
		const { output: stdout, stderr } = streams(job);
		const shown = forScript(stdout, lines);
		const structuredContent: ShellResult = {
			...shape(job, shown.content),
			output_kind: "final",
			stderr: lines === undefined ? stderr.slice(-STDERR_MAX_BYTES) : lastLines(stderr, lines, STDERR_MAX_BYTES).content,
			truncated: shown.truncated,
			wall_time_seconds: Math.round(((job.ended ?? Date.now()) - job.started) / 100) / 10,
		};
		return {
			content: [{ type: "text" as const, text: `${body}\nlog: ${job.log}` }],
			details: undefined,
			isError: job.status !== "exited" || job.exitCode !== 0,
			structuredContent,
		};
	};

	const wake = (content: string, error = false) =>
		sendWake(pi, "shell-job", content, { error });

	const summary = (job: Job) => {
		const state = job.status === "exited" ? `exit ${job.exitCode}` : job.status;
		return `${job.id} [${state}, ${duration((job.ended ?? Date.now()) - job.started)}] ${clip(job.label, 200)}\nlog: ${job.log}`;
	};

	/** `label` stands in for `command` in summaries, for a command that is not worth reading. */
	const start = async (owner: string, command: string, cwd: string, start: StartOptions = {}): Promise<Job> => {
		const { label = command, tty = false } = start;
		mkdirSync(logDir, { recursive: true });
		const id = `job${next++}`;
		const log = join(logDir, `${process.pid}-${id}.log`);
		const shell = start.devshell ?? (plainGit(command) ? "none" : undefined);
		const asked = Date.now();
		const env = start.remote ? process.env : await options.env(cwd, shell);
		const loading = Date.now() - asked;
		const devshellError = start.remote || shell === "none" ? undefined : options.devshellError(cwd, shell);
		// stdin comes through a named pipe, so a secret in it never reaches the disk; job write feeds that of an interactive job.
		const stdinFile = start.interactive || start.stdin !== undefined ? join(logDir, `${process.pid}-${id}.in`) : undefined;
		if (stdinFile) execFileSync("mkfifo", ["-m", "600", stdinFile]);
		// Read-write, so opening the pipe does not wait for the reader.
		const stdinFd = stdinFile && start.interactive ? openSync(stdinFile, "r+") : undefined;
		// stderr goes to its own file, inside the pty too, so a command's JSON on stdout stays parseable.
		const errFile = join(logDir, `${process.pid}-${id}.err`);
		const devshell = `${cwd}#${start.devshell ?? ""}`;
		const notes = [
			...(devshellError && !reported.has(devshell) ? [`devshell failed, ran without it:\n${devshellError}`] : []),
			...(loading > SLOW_DEVSHELL_MS && !start.remote ? [`loading the devshell of ${cwd} took ${duration(loading)}; a command that needs none starts at once with devshell: "none"`] : []),
		];
		writeFileSync(errFile, notes.map((note) => `[shell] ${note}\n`).join(""));
		if (devshellError) reported.add(devshell);
		writeFileSync(log, "");
		// A tty's shell is its own session, so its pid is the only handle on the group that holds the command.
		const pidFile = tty ? join(logDir, `${process.pid}-${id}.pid`) : undefined;
		if (pidFile) writeFileSync(pidFile, "");
		const controller = new AbortController();
		const listeners: Job["listeners"] = new Set();
		const emit = (line: string, overwrite: boolean) => {
			for (const listener of listeners) listener(line, overwrite);
		};
		const stdout = lineReader(emit);
		const stderr = lineReader(emit);
		const decoder = new StringDecoder("utf8");
		let errBytes = 0;
		// stderr goes to a file, so its lines reach a wait and the live view by polling it.
		const pump = () => {
			const added = readFrom(errFile, errBytes);
			if (added.length === 0) return;
			errBytes += added.length;
			const last = job.errors.at(-1);
			if (last?.[1] === job.size) last[1] += added.length;
			else job.errors.push([job.size, job.size + added.length]);
			append(added);
			stderr.push(decoder.write(added));
		};
		const append = (data: Buffer) => {
			appendFileSync(log, data);
			job.size += data.length;
			job.heard = Date.now();
		};
		const pumping = setInterval(pump, ERR_POLL_MS);
		const nix = start.remote ? undefined : watchNix(clip(label, 60), cwd, env);
		const job: Job = { owner, kind: "command", id, label, log, kill: () => stop(job, "killed by job kill"), cwd, started: Date.now(), status: "running", controller, size: 0, errors: [], cursor: 0, heard: Date.now(), errFile, listeners, pidFile, remoteStop: start.remoteStop, done: Promise.resolve(), stdin: stdinFd };
		job.done = ops
			.exec(jobCommand(command, errFile, tty, pidFile, stdinFile, start.interactive), cwd, {
				signal: controller.signal,
				env: { ...env, PYTHONUNBUFFERED: "1", ...nix?.env },
				onData: (data) => {
					// The pty's own EOF marker and CRLF would otherwise reach the log and every parsed line.
					const text = tty ? ttyOutput(data.toString("utf8")) : data.toString("utf8");
					append(tty ? Buffer.from(text) : data);
					stdout.push(text);
				},
			})
			.then(async ({ exitCode }) => {
				// The first command's notice is easily missed, and "command not found" alone points away from the devshell.
				const problem = exitCode === 127 && !start.remote && shell !== "none" && !notes[0]?.startsWith("devshell") ? await options.devshellProblem(cwd, shell) : undefined;
				if (problem) appendFileSync(errFile, `[shell] ${problem}\n`);
				job.status = "exited";
				job.exitCode = exitCode;
			})
			.catch((error: Error) => {
				job.status = controller.signal.aborted ? "killed" : "failed";
				append(Buffer.from(`\n[shell] ${job.reason ?? error.message}\n`));
			})
			.finally(() => {
			job.ended = Date.now();
			clearInterval(pumping);
			nix?.stop();
			if (job.remoteStop && (job.exitCode === 255 || brokenMux(readFrom(errFile, 0).toString("utf8")))) {
				job.status = "failed";
				job.reason = LOST;
				if (job.exitCode === 0) job.exitCode = null;
				appendFileSync(errFile, `\n${LOST}\n`);
			}
			pump();
			stdout.end();
			stderr.end();
			if (job.stdin !== undefined) closeSync(job.stdin);
			// A command that never opened its stdin leaves the writer waiting for a reader.
			else if (stdinFile) closeSync(openSync(stdinFile, constants.O_RDONLY | constants.O_NONBLOCK));
			job.stdin = undefined;
			for (const file of [errFile, pidFile, stdinFile])
				if (file)
					try {
						unlinkSync(file);
					} catch {
						// The file is gone already.
					}
		});
		// The reader runs now, so text more than a pipe holds drains instead of blocking.
		if (stdinFd !== undefined) {
			if (start.stdin) job.written = writeFd(stdinFd, start.stdin).catch(() => undefined);
		} else if (stdinFile) feed(stdinFile, start.stdin ?? "").catch(() => undefined);
		registerJob(job);
		return job;
	};

	/** Resolves when a line matches `pattern`, after `seconds`, once nothing was printed for `idle` seconds, or when the job ends, whichever is first. */
	const waitFor = (job: Job, { pattern, seconds, idle }: { pattern?: RegExp; seconds?: number; idle?: number }, signal: AbortSignal | undefined) => {
		type Why = "match" | "time" | "idle" | "exit" | "abort";
		const { promise, resolve } = Promise.withResolvers<Why>();
		const from = Date.now();
		let timer: NodeJS.Timeout | undefined;
		let quiet: NodeJS.Timeout | undefined;
		const onLine = (line: string) => {
			if (pattern?.test(line)) finish("match");
		};
		const onAbort = () => finish("abort");
		const finish = (why: Why) => {
			job.listeners.delete(onLine);
			clearTimeout(timer);
			clearInterval(quiet);
			signal?.removeEventListener("abort", onAbort);
			resolve(why);
		};
		if (pattern) job.listeners.add(onLine);
		if (seconds !== undefined) timer = setTimeout(() => finish("time"), seconds * 1000);
		if (idle !== undefined) quiet = setInterval(() => Date.now() - Math.max(from, job.heard) >= idle * 1000 && finish("idle"), ERR_POLL_MS);
		signal?.addEventListener("abort", onAbort, { once: true });
		void job.done.then(() => finish("exit"));
		return promise;
	};

	/** Streams the job's output to `onUpdate`; returns the function that stops. */
	const follow = (job: Job, onUpdate: AgentToolUpdateCallback<undefined> | undefined) => {
		const live: string[] = [];
		const stream = (line: string, replaces: boolean) => {
			if (replaces && live.length > 0) live[live.length - 1] = line;
			else if (live.push(line) > 200) live.shift();
			const bar = progressBar(line);
			onUpdate?.({ content: [{ type: "text", text: bar ? `${live.join("\n")}\n${bar}` : live.join("\n") }], details: undefined });
		};
		job.listeners.add(stream);
		return () => job.listeners.delete(stream);
	};

	const watchLater = (job: Job, pattern: RegExp) => {
		let wakes = 0;
		const onLine = (line: string) => {
			if (!pattern.test(line) || job.status !== "running") return;
			if (++wakes >= MAX_WAKES) job.listeners.delete(onLine);
			afterTurn(job.owner, () => {
				if (job.status === "running") wake(`Job ${job.id} output matched /${pattern.source}/ (still running):\n${line}`);
			});
		};
		job.listeners.add(onLine);
		void job.done.then(() => job.listeners.delete(onLine));
	};

	const reportExit = (job: Job) => {
		job.background = true;
		save(trackedJobs(job.owner));
		// One released by a shutdown is saved there, once all have stopped.
		void job.done.then(() => trackedJob(job.owner, job.id) === job && save(trackedJobs(job.owner)));
		onCompletion(job, () => {
			if (job.status === "killed") return;
			wake(`Job finished: ${summary(job)}\nLast lines:\n${tail(readLog(job))}`, jobInfo(job).status === "failed");
		});
	};

	const progress = (job: Job, why: string, lines?: number) => {
		const fresh = streams(job, job.cursor);
		job.cursor = job.size;
		const [output, stderr] = [forScript(fresh.output, lines), forScript(fresh.stderr, lines)];
		const [shown, errors] = [view(fresh.output, lines), view(fresh.stderr, lines)];
		const whole = (seen: string, all: string) => seen.length >= all.replace(/\n$/, "").length;
		const cut = whole(shown, fresh.output) && whole(errors, fresh.stderr) ? "" : "\n[only the end of the new output; the log has all of it]";
		return {
			...text(`${why}\n${summary(job)}\n${shown}${errors ? `\n[stderr]\n${errors}` : ""}${cut}`),
			structuredContent: { ...shape(job, output.content), stderr: stderr.content, truncated: output.truncated || stderr.truncated },
		};
	};

	const regex = (source: string | undefined) => (source ? new RegExp(source.replace(/^\(\?i\)/, ""), source.startsWith("(?i)") ? "i" : "") : undefined);

	const findJob = (owner: string, id: string | undefined): TrackedJob => {
		const job = id ? trackedJob(owner, id) : undefined;
		if (!job) {
			const known = trackedJobs(owner).map((entry) => entry.id);
			const near = id ? closestId(id, known) : undefined;
			const listed = known.length > 20 ? `last 20 of ${known.length}: ${known.slice(-20).join(", ")}` : known.join(", ") || "none";
			throw new Error(`No job ${id ?? "(none given)"}; known: ${listed}${near ? `. Did you mean ${near}?` : ""}`);
		}
		return job;
	};

	/** The pid the pty's shell wrote before running its command, once it is there. */
	const ptyPid = (job: Job): number | undefined => {
		if (!job.pidFile) return undefined;
		try {
			const pid = Number(readFileSync(job.pidFile, "utf8").trim());
			return Number.isInteger(pid) && pid > 1 ? pid : undefined;
		} catch {
			return undefined;
		}
	};

	/** Ends a job and the group it runs in; a pty's shell is its own session, out of reach of the outer tree kill. */
	const stop = async (job: Job, reason: string) => {
		if (job.status !== "running") return job.done;
		job.reason ??= reason;
		const pty = ptyPid(job);
		if (pty !== undefined) {
			try {
				process.kill(-pty, "SIGKILL");
			} catch {
				// It exited between the read and the signal.
			}
		}
		if (job.remoteStop) await execRemote("bash", ["-c", job.remoteStop], { timeout: 5000 }).catch(() => undefined);
		job.controller.abort();
		if (pty === undefined && job.pidFile) {
			// `script`(1) may still be starting the pty's shell; one that writes its pid after the abort is still ours.
			await new Promise((done) => setTimeout(done, 100));
			const late = ptyPid(job);
			if (late !== undefined)
				try {
					process.kill(-late, "SIGKILL");
				} catch {
					// It exited meanwhile.
				}
		}
		await job.done;
	};

	pi.on("session_shutdown", async (_event, ctx) => {
		const owner = ctx.sessionManager.getSessionId();
		const jobs = trackedJobs(owner);
		releaseJobs(owner);
		endTurn(owner);
		await Promise.all(
			jobs.map((job) => {
				if (job.kind !== "command" || job.status !== "running") return;
				job.orphaned = job.background;
				return stop(job, "killed: the session ended");
			}),
		);
		save(jobs);
	});

	/** The exit result with stdout and stderr apart, for a script to parse. */
	const result = (job: Job, input: { command: string; tail?: number; check?: boolean }) => {
		job.claimed = true;
		const base = finished(job, input.tail);
		const { structuredContent } = base;
		if (input.check && (job.status !== "exited" || job.exitCode !== 0)) {
			const why = job.status === "exited" ? `exit ${job.exitCode}` : (job.reason ?? job.status);
			throw new Error(`${why}: ${input.command}\n${`${structuredContent.output}\n${structuredContent.stderr}`.trim().slice(-2000)}\nlog: ${job.log}`);
		}
		return base;
	};

	/** A job still running: what it printed so far and how to reach it. */
	const handle = (job: Job, why: string, lines?: number) => {
		const shown = progress(job, `${why} job wait, read, write, or kill reach it as ${job.id}.`, lines);
		return shown;
	};

	pi.registerTool({
		name: "run",
		label: "Run",
		description:
			"Run a command: builds, tests, git, gh, nix, servers, or with host a command on another machine. Locally it runs in bash inside the directory's devshell. stdout and stderr are captured apart, so JSON on stdout stays parseable; structured output keeps the last 1 MiB of stdout. timeout kills the command; a command still running after wait_seconds (default 120), a wait_on match, idle_seconds of silence, or at once with background returns a job handle and wakes you when it exits; until: \"exit\" waits for the end instead. check fails on a non-zero exit, and on a command still running when the wait ends. Every result names the log holding both streams, live while the command runs; pass tail for the end, then read the log. Scripts get { output, stderr, exit_code, status, log, truncated, wall_time_seconds, job }.",
		promptSnippet: "Run a command locally or on a host; background jobs with early return",
		exposure: "codemode",
		parameters: runParams,
		outputSchema: shellOutputSchema,
		async execute(_id, input: RunParams, signal, onUpdate, ctx) {
			if (input.host !== undefined && !input.host.trim()) throw new Error("host is empty; leave it out to run locally.");
			if (input.ssh && !input.host) throw new Error("ssh options need a host.");
			if (input.host && input.devshell && input.devshell !== "none") throw new Error("devshell applies to local commands; a host runs its own shell.");
			const command = revealInShell(input.command);
			// A run on a host records its remote pid in a file named for this job, so stop can end it there.
			const remotePid = input.host ? `/tmp/pi-run-${randomBytes(8).toString("hex")}` : undefined;
			const remote = remotePid
				? await options.sshCommand({
						host: input.host as string,
						command: remoteJob(command, remotePid),
						stop: remoteKill(remotePid),
						cwd: input.cwd,
						tty: input.tty,
						stdin: input.stdin !== undefined || input.interactive,
						ssh: input.ssh,
					})
				: undefined;
			const label = hideSecrets(input.host ? `${input.host}${input.cwd ? ` (in ${input.cwd})` : ""}: ${input.command}` : input.command);
			const job = await start(ctx.sessionManager.getSessionId(), remote?.command ?? command, input.host ? dirOf() : dirOf(input.cwd), {
				label,
				tty: input.tty,
				stdin: input.stdin && revealSecrets(input.stdin),
				interactive: input.interactive,
				devshell: input.devshell,
				remote: Boolean(input.host),
				remoteStop: remote?.stop,
			}).catch((error) => {
				remote?.release();
				throw error;
			});
			if (remote) void job.done.then(remote.release);
			if (input.timeout !== undefined) {
				const timer = setTimeout(() => void stop(job, `killed after the ${input.timeout}s timeout`), input.timeout * 1000);
				void job.done.then(() => clearTimeout(timer));
			}
			const pattern = regex(input.wait_on);
			if (input.background && !pattern && input.wait_seconds === undefined) {
				reportExit(job);
				return handle(job, "Started in the background; you are woken when it exits.", input.tail);
			}
			const seconds = input.wait_seconds ?? (input.background || input.until ? undefined : DEFAULT_WAIT_S);
			const unfollow = follow(job, onUpdate);
			const why = await waitFor(job, { pattern, seconds, idle: input.idle_seconds }, signal);
			unfollow();
			if (why === "abort") {
				await stop(job, "killed: the call was cancelled");
				return progress(job, "Cancelled.", input.tail);
			}
			if (why === "exit") return result(job, input);
			if (pattern) watchLater(job, pattern);
			reportExit(job);
			const state = why === "idle" ? `No output for ${input.idle_seconds}s; still running` : `Still running after ${seconds}s`;
			// A script that asked for the result must not go on without it.
			if (input.check && !input.background && why !== "match")
				throw new Error(`${state} as ${job.id}, so check cannot pass yet: ${clip(input.command, 200)}\nIt goes on in the background and wakes you when it exits. For a slow command pass until: "exit".\nlog: ${job.log}`);
			return handle(job, why === "match" ? "Matched; still running." : `${state}; moved to the background, and you are woken when it exits.`, input.tail);
		},
	});

	const runningJobs = (ctx: ExtensionContext) => trackedJobs(ctx.sessionManager.getSessionId()).filter((job) => job.background && job.status === "running");
	const age = (job: TrackedJob) => duration(Date.now() - job.started);
	const title = (job: TrackedJob, limit: number) => clip(job.label, limit);

	let footer: NodeJS.Timeout | undefined;
	pi.on("session_start", (_event, ctx) => {
		clearInterval(footer);
		if (!ctx.hasUI) return;
		footer = setInterval(() => {
			// The subagents have their own count in the footer.
			const [first, ...more] = runningJobs(ctx).filter((job) => job.kind !== "subagent");
			ctx.ui.setStatus("jobs", first && `background: ${title(first, 50)} ${age(first)}${more.length > 0 ? ` +${more.length}` : ""} (/jobs)`);
		}, 5000);
	});
	pi.on("session_shutdown", () => clearInterval(footer));

	pi.registerCommand("jobs", {
		description: "Show what runs in the background and what it printed last; /jobs kill <id> stops one and tells the agent",
		getArgumentCompletions: (prefix) =>
			trackedJobs().filter((job) => job.background && job.status === "running").map((job) => ({ value: `kill ${job.id}`, label: `kill ${job.id}: ${title(job, 60)}` })).filter((item) => item.value.startsWith(prefix)),
		handler: async (args, ctx) => {
			const running = runningJobs(ctx);
			const [verb, id] = args.trim().split(/\s+/);
			if (!verb) {
				const last = (job: TrackedJob) => job.kind === "command" && tail(readLog(job).trimEnd(), 1).trim();
				const rows = running.map((job) => [`${job.id} [${age(job)}] ${title(job, 160)}`, last(job) && `  ${clip(last(job) || "", 160)}`].filter(Boolean).join("\n"));
				return ctx.ui.notify(rows.join("\n") || "Nothing runs in the background.", "info");
			}
			const job = verb === "kill" ? running.find((entry) => entry.id === id) : undefined;
			if (!job?.kill) return ctx.ui.notify(verb === "kill" ? `No running job ${id ?? "(none given)"} to stop.` : "Usage: /jobs [kill <id>]", "error");
			job.claimed = true;
			await job.kill();
			wake(`The user stopped ${job.id}: ${title(job, 160)}`);
			ctx.ui.notify(`Stopped ${job.id}.`, "info");
		},
	});

	const externalSummary = (job: Task) => `${job.id} [${job.kind} ${jobInfo(job).status}, ${duration((job.ended ?? Date.now()) - job.started)}] ${job.label}`;
	const externalResult = (job: Task, note: string, incremental = false) => {
		const complete = job.status !== "running";
		const output = job.question ?? (incremental && job.read ? "" : job.result ?? "");
		if (complete) {
			job.claimed = true;
			if (incremental) job.read = true;
		}
		return {
			...text(`${note}\n${externalSummary(job)}\n${output}`),
			structuredContent: { job: job.id, status: jobInfo(job).status, output, output_kind: incremental || !complete ? "incremental" : "final", ...(complete && !incremental && job.value !== undefined ? { result: job.value } : {}) },
		};
	};

	pi.registerTool({
		name: "job",
		label: "Job",
		description:
			"Reach work that runs past its call: commands run returned as a handle, background subagents (by session), background scripts, and CI watches. status lists them, ended ones too; read returns new output; wait returns on wait_on, after wait_seconds, or at the end, else after 120s with the job still running; kill stops it; write sends input to an interactive command. status returns jobs and workers. read returns increments, wait the final result. Receiving a result suppresses its wake-up.",
		promptSnippet: "Wait on, read, write to, or kill background jobs",
		parameters: jobParams,
		outputSchema: shellOutputSchema,
		async execute(_id, input: JobParams, signal, _onUpdate, ctx) {
			const owner = ctx.sessionManager.getSessionId();
			if (input.action === "status") {
				const jobs = input.job ? [findJob(owner, input.job)] : trackedJobs(owner).filter((job) => job.kind !== "command" || job.status === "running" || job.background);
				const output = jobs.map((job) => job.kind === "command" ? summary(job) : externalSummary(job)).join("\n") || "No jobs.";
				return { ...text(output), structuredContent: { output, jobs: jobs.map(jobInfo), workers: workerStatus() } };
			}
			const job = findJob(owner, input.job);
			if (input.action === "kill") {
				if (job.status !== "running") return job.kind === "command" ? progress(job, "Already finished; nothing to kill.", input.tail) : externalResult(job, "Already finished; nothing to kill.");
				if (!job.kill) throw new Error(`${job.id} cannot be killed from here.`);
				job.claimed = true;
				await job.kill();
				if (job.kind !== "command") return externalResult(job, "Kill sent.");
				return { ...text(summary(job)), structuredContent: shape(job, "") };
			}
			if (job.kind !== "command") {
				if (input.action === "write") throw new Error(`${job.id} is a ${job.kind}, not an interactive command.`);
				if (input.action === "wait" && job.status === "running" && !job.question) {
					const timer = Promise.withResolvers<void>();
					const seconds = waitBound({ wait_seconds: input.wait_seconds, until: input.until });
					const handle = seconds === undefined ? undefined : setTimeout(timer.resolve, seconds * 1000);
					const aborted = () => timer.resolve();
					signal?.addEventListener("abort", aborted, { once: true });
					await Promise.race([job.done, timer.promise, job.attention?.promise ?? job.done]);
					clearTimeout(handle);
					signal?.removeEventListener("abort", aborted);
				}
				return externalResult(job, job.question ? "Needs an answer." : job.status === "running" ? "Still running." : "Finished.", input.action === "read");
			}
			if (input.action === "write") {
				if (job.stdin === undefined) throw new Error(`${job.id} has no open stdin; start it with run interactive: true.`);
				const fd = job.stdin;
				const text = revealInShell(input.input ?? "");
				const sent = (job.written ?? Promise.resolve()).then(() => writeFd(fd, text));
				job.written = sent.catch(() => undefined);
				await sent;
				return progress(job, "Sent.", input.tail);
			}
			if (input.action === "read") {
				if (job.status !== "running") job.claimed = true;
				return progress(job, "New output:", input.tail);
			}
			// An unbounded wait is a turn that never returns; without a selector, bound it and let the job run on.
			const seconds = waitBound(input);
			const why = await waitFor(job, { pattern: regex(input.wait_on), seconds, idle: input.idle_seconds }, signal);
			if (why === "exit") {
				job.claimed = true;
				return finished(job, input.tail);
			}
			const note = why === "time" ? `Still running after ${seconds}s; wait again or keep working.` : why === "idle" ? `No output for ${input.idle_seconds}s; still running.` : `Wait ended: ${why}.`;
			return progress(job, note, input.tail);
		},
	});

}
