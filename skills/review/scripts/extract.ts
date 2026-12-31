// Reduces pi session transcripts to one line per session: bun extract.ts <out.jsonl> [--since <ISO date | Nd>] [--exclude <text in a path>]... [--here | --project <dir>]
import { appendFileSync, closeSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Call, ModelUse, Session } from "./corpus.ts";
import { projectRoot, scopeOf, sessionDirName } from "./scope.ts";

interface Usage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number; cacheWrite?: number };
}
interface Part {
	type?: string;
	text?: string;
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
}
interface Message {
	role?: string;
	content?: string | Part[];
	provider?: string;
	model?: string;
	usage?: Usage;
	durationMs?: number;
	stopReason?: string;
	errorMessage?: string;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	nestedCalls?: { calls?: { name: string; arguments?: unknown; status?: string; durationMs?: number; error?: string }[] };
}
interface Entry {
	type?: string;
	id?: string;
	timestamp?: string;
	cwd?: string;
	message?: Message;
}

const args = process.argv.slice(2);
const out = args[0];
const usage: () => never = () => {
	console.error("usage: bun extract.ts <out.jsonl> [--since <ISO date | Nd>] [--exclude <text in a path>]... [--here | --project <dir>]");
	process.exit(2);
};
if (!out || out.startsWith("--")) usage();
const { root: scope, rest } = scopeOf(args.slice(1), usage);
const valuesOf = (flag: string) => rest.flatMap((arg, i) => (arg === flag && rest[i + 1] ? [rest[i + 1]!] : []));
const since = valuesOf("--since")[0] ?? "14d";
const days = /^(\d+)d$/.exec(since)?.[1];
const cutoff = days ? Date.now() - Number(days) * 86_400_000 : Date.parse(since);
if (Number.isNaN(cutoff)) {
	console.error(`--since takes an ISO date or a number of days such as 14d, not "${since}"`);
	process.exit(2);
}
const excluded = valuesOf("--exclude");
const root = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "sessions");

/** pi's transcripts, by the start time in their names; a scratch directory can hold those of trials. */
function transcripts(dir: string): string[] {
	const found: string[] = [];
	const walk = (d: string) => {
		let entries;
		try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			const path = join(d, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === "scratch" || entry.name === "tmp" || path.slice(dir.length).includes("/scratch") || path.slice(dir.length).includes("/tmp")) continue;
				walk(path);
			} else if (entry.isFile() && /^(\d{4}-\d\d-\d\dT[\d-]+Z_.+|session)\.jsonl$/.test(entry.name)) found.push(path);
		}
	};
	walk(dir);
	return found.sort((a, b) => a.localeCompare(b));
}

const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…[${text.length}]` : text);
const textOf = (content: Message["content"]) => (typeof content === "string" ? content : (content ?? []).map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("\n"));
const contextOf = (usage: Usage) => (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
/** A tool result slower than this may outlast the five-minute prompt cache. */
const LONG_MS = 240_000;

/** The cwd in a transcript's session header, read from its first line. */
function headerCwd(path: string): string {
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(65_536);
		const bytes = readSync(fd, buffer, 0, buffer.length, 0);
		const line = buffer.subarray(0, bytes).toString("utf8").split("\n", 1)[0] ?? "";
		try {
			const entry = JSON.parse(line) as Entry;
			return entry.type === "session" ? entry.cwd ?? "" : "";
		} catch {
			return "";
		}
	} finally {
		closeSync(fd);
	}
}

writeFileSync(out, "");
let files = 0;
/** Entries counted already: a forked session's transcript starts with a copy of its parent's. */
const counted = new Set<string>();
let copies = 0;
/** The project each session directory belongs to, from its first transcript's header. */
const projectRoots = new Map<string, string>();
for (const path of transcripts(root)) {
	if (statSync(path).mtimeMs < cutoff || excluded.some((text) => path.includes(text))) continue;
	const file = path.slice(root.length + 1);
	const project = file.split("/")[0] ?? "";
	if (scope) {
		let projectRootValue = projectRoots.get(project);
		if (projectRootValue === undefined) {
			const cwd = headerCwd(path);
			projectRootValue = cwd ? projectRoot(cwd) : "";
			projectRoots.set(project, projectRootValue);
		}
		if (projectRootValue ? projectRootValue !== scope : project !== sessionDirName(scope)) continue;
	}
	const text = readFileSync(path, "utf8");
	const lines = text.split("\n");
	const session: Session = { file, kind: file.includes("/subagents/") ? "sub" : "main", project, start: "", end: "", models: {}, users: [], replies: [], calls: [], skills: [], edited: [], errors: [], rewrites: [] };
	const byId = new Map<string, Call>();
	const inputs = new Map<Call, Record<string, unknown>>();
	/** The skill a call that worked read where pi installs skills, or the files it changed. */
	const note = (tool: string, input: Record<string, unknown>, ts: string) => {
		const skill = /^read(_text)?$/.test(tool) ? /\/\.(?:pi|pi\/agent|agents)\/skills\/([^/]+)\/SKILL\.md$/.exec(String(input.path))?.[1] : undefined;
		if (skill) session.skills.push({ ts, name: skill, by: "agent" });
		if (!/^(edit|write|replace)$/.test(tool)) return;
		const paths = typeof input.path === "string" ? [input.path] : [...String(input.input).matchAll(/^\[([^\]#]+)#[0-9A-F]{4}\]/gm)].map((match) => match[1]!);
		session.edited.push(...paths.filter((path) => !session.edited.includes(path)));
	};
	// What the cache re-write test needs of the request before this one.
	let previous = { end: 0, context: 0, model: "" };
	let after = "first";
	let longTool = "";
	let changed = "";
	for (const line of lines) {
		if (!line) continue;
		let entry: Entry;
		try {
			entry = JSON.parse(line) as Entry;
		} catch {
			continue;
		}
		const ts = entry.timestamp ?? "";
		if (entry.id && entry.type !== "session") {
			const key = `${entry.id} ${ts}`;
			if (counted.has(key)) {
				copies++;
				continue;
			}
			counted.add(key);
		}
		if (ts) {
			session.start ||= ts;
			session.end = ts;
		}
		if (entry.type === "compaction" || entry.type === "context_edit") changed = entry.type;
		const message = entry.message;
		if (entry.type !== "message" || !message) continue;
		if (message.role === "user") {
			const text = textOf(message.content);
			session.users.push({ ts, text: clip(text, 6000) });
			for (const [, name] of text.matchAll(/<skill name="([^"]+)" location=/g)) session.skills.push({ ts, name: name!, by: "user" });
			after = "user";
		} else if (message.role === "assistant") {
			const model = `${message.provider ?? "?"}/${message.model ?? "?"}`;
			const usage = message.usage ?? {};
			const use: ModelUse = (session.models[model] ??= { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, cacheWriteCost: 0 });
			use.requests++;
			use.input += usage.input ?? 0;
			use.output += usage.output ?? 0;
			use.cacheRead += usage.cacheRead ?? 0;
			use.cacheWrite += usage.cacheWrite ?? 0;
			use.cost += usage.cost?.total ?? 0;
			use.cacheWriteCost += usage.cost?.cacheWrite ?? 0;
			if (message.errorMessage) session.errors.push({ ts, model, text: clip(message.errorMessage, 400) });
			const end = Date.parse(ts);
			const gap = previous.end ? (end - (message.durationMs ?? 0) - previous.end) / 1000 : -1;
			// A re-write: almost none of the previous context was read from the cache, and most of it was written again.
			if (previous.context > 20_000 && (usage.cacheRead ?? 0) < 0.2 * previous.context && (usage.cacheWrite ?? 0) > 0.6 * previous.context) {
				const why =
					previous.model !== model ? "model switch" : changed ? changed : gap <= 300 ? `short gap after ${after}` : after === "tool" ? `tool wait over 5 min: ${longTool || "short tools, slow turn"}` : `${after} idle over 5 min`;
				session.rewrites.push({ ts, model, why, tokens: usage.cacheWrite ?? 0, cost: usage.cost?.cacheWrite ?? 0 });
			}
			previous = { end, context: contextOf(usage), model };
			changed = "";
			const parts = typeof message.content === "string" ? [] : (message.content ?? []);
			if (textOf(message.content) && !parts.some((part) => part.type === "toolCall")) session.replies.push({ ts, text: textOf(message.content) });
			for (const part of parts) {
				if (part.type !== "toolCall") continue;
				const input = part.arguments ?? {};
				const call: Call = { ts, name: part.name ?? "?", model, failed: false, completed: false, ms: 0, out: "", nested: [] };
				if (call.name === "codemode" && typeof input.code === "string") call.code = input.code;
				else call.args = clip(JSON.stringify(input), 2500);
				session.calls.push(call);
				inputs.set(call, input);
				if (part.id) byId.set(part.id, call);
			}
		} else if (message.role === "toolResult") {
			after = "tool";
			const call = byId.get(message.toolCallId ?? "");
			const ms = message.durationMs ?? 0;
			// The record keeps whole arguments; the copy in details.calls is cut at 200 characters.
			const nested = message.nestedCalls?.calls ?? [];
			const slow = nested.filter((made) => (made.durationMs ?? 0) > LONG_MS).map((made) => made.name);
			longTool = ms > LONG_MS ? (message.toolName === "codemode" ? `codemode[${slow.join(",") || "no single long call"}]` : (message.toolName ?? "?")) : "";
			if (!call) continue;
			const text = textOf(message.content);
			call.failed = message.isError === true;
			call.completed = true;
			call.hinted = /(?:^|\n)Hints:\n- /.test(text);
			call.ms = ms;
			call.out = clip(text, call.failed ? 2500 : 700);
			if (!call.failed) note(call.name, inputs.get(call) ?? {}, ts);
			for (const made of nested) if (made.status === "ok") note(made.name, (made.arguments ?? {}) as Record<string, unknown>, ts);
			call.nested = nested.map((made) => {
				const full = JSON.stringify(made.arguments ?? {});
				return { name: made.name, args: made.name === "run" ? clip(full, 30_000) : clip(full, 2500), status: made.status ?? "?", ms: Math.round(made.durationMs ?? 0), ...(made.error ? { error: clip(made.error, 800) } : {}) };
			});
		}
	}
	appendFileSync(out, `${JSON.stringify(session)}\n`);
	files++;
}
console.log(`${files} sessions, without ${copies} entries that forks copied, since ${new Date(cutoff).toISOString().slice(0, 10)} from ${root} → ${out} (${(statSync(out).size / 1e6).toFixed(1)} MB)${scope ? ` scoped to ${scope}` : ""}`);
