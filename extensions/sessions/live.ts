import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { basename, join } from "node:path";
import { agentDir } from "../workspace/agent.ts";

/** What a running session tells the others about itself. */
export interface Live {
	id: string;
	pid: number;
	/** When this was written. */
	at: number;
	name: string;
	cwd: string;
	/** `waiting`: no run goes on, and a job of its own will start the next one. */
	state: "working" | "waiting" | "idle";
	/** Since when it is in that state. */
	since: number;
	/** How its last reply starts. */
	last?: string;
	/** Its transcript. */
	file?: string;
	/** The branch checked out in `cwd`. */
	branch?: string;
	/** When it last ran something on a machine, and what. */
	uses?: Record<string, { at: number; command: string }>;
	/** The machines it keeps from being restarted, and why. */
	holds?: Record<string, { at: number; why: string }>;
	/** The sessions it asked something, whose answer wakes it. */
	asked?: string[];
	/** The restarts it waits to decide on again. */
	waits?: { machines: string[]; command: string }[];
}

/** What one session leaves for another: a message, a change for the claim it holds, or the result of a claim it waits for. */
export interface Mail {
	kind: "message" | "change" | "result";
	from: Pick<Live, "id" | "name" | "cwd">;
	claim?: string;
	text: string;
	/** With a result, what its reader wanted done under the claim. */
	change?: string;
}

export const liveDir = (...path: string[]) => join(agentDir(), "live", ...path);
const inboxOf = (id: string) => liveDir("sessions", id, "inbox");
const cardOf = (id: string) => liveDir("sessions", id, "session.json");

/** The JSON in `file`; undefined when it is not there. */
export function readJson<T>(file: string): T | undefined {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** Writes `file` in one step, so another session reads all of it or nothing. Its directory must exist. */
export function writeJson(file: string, value: unknown) {
	const draft = `${file}.${randomUUID()}`;
	writeFileSync(draft, JSON.stringify(value), { mode: 0o600 });
	renameSync(draft, file);
}

export const jsonFiles = (dir: string): string[] => {
	try {
		return readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
	} catch {
		return [];
	}
};

/** Whether the process that wrote this still runs. After a restart of the machine another one can have its number. */
export function alive({ pid, at }: { pid: number; at: number }): boolean {
	if (at < Date.now() - uptime() * 1000) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export function announce(session: Live) {
	mkdirSync(inboxOf(session.id), { recursive: true, mode: 0o700 });
	writeJson(cardOf(session.id), session);
}

export const leave = (id: string) => rmSync(liveDir("sessions", id), { recursive: true, force: true });

export const sessionOf = (id: string): Live | undefined => {
	const session = readJson<Live>(cardOf(id));
	return session && alive(session) ? session : undefined;
};

/** The sessions that run now. One that died without leaving is cleared away. */
export function sessions(): Live[] {
	let ids: string[] = [];
	try {
		ids = readdirSync(liveDir("sessions"));
	} catch {
		// None has started yet.
	}
	return ids.flatMap((id) => {
		const session = readJson<Live>(cardOf(id));
		if (session && !alive(session)) leave(id);
		return session && alive(session) ? [session] : [];
	});
}

/** Running pi processes without a live card, as from a pi that predates live cards or failed to announce. */
export function strayPiProcesses(): { pid: number; cwd?: string }[] {
	let listing = "";
	try {
		listing = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" });
	} catch {
		return [];
	}
	const known = new Set(sessions().map((session) => session.pid));
	const stray: { pid: number; cwd?: string }[] = [];
	for (const row of listing.split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(row);
		if (!match) continue;
		const pid = Number(match[1]);
		const parent = Number(match[2]);
		const command = match[3]!;
		const args = command.split(/\s+/);
		const exe = args[0] ?? "";
		const options = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);
		const subagent = options.includes("-ne") && (options.includes("--tools") || options.includes("--exclude-tools"));
		if (pid === process.pid || known.has(pid) || known.has(parent) || subagent || basename(exe) !== "pi") continue;
		let cwd: string | undefined;
		try {
			if (process.platform === "linux") cwd = readlinkSync(`/proc/${pid}/cwd`);
			else {
				const found = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8", timeout: 1500 });
				cwd = found.split("\n").find((line) => line.startsWith("n"))?.slice(1);
			}
		} catch {
			// The cwd is optional; the pid still names the process.
		}
		stray.push({ pid, ...(cwd ? { cwd } : {}) });
	}
	return stray;
}

export function post(to: string, mail: Mail) {
	writeJson(join(inboxOf(to), `${Date.now()}-${randomUUID()}.json`), mail);
}

/** Takes the mail out of the inbox of `id`, oldest first. */
export function collect(id: string): Mail[] {
	return jsonFiles(inboxOf(id)).flatMap((name) => {
		const file = join(inboxOf(id), name);
		const mail = readJson<Mail>(file);
		rmSync(file, { force: true });
		return mail ? [mail] : [];
	});
}
