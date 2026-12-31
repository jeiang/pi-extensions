// Prints a session transcript's events, for following up a lead:
//   bun transcript.ts <session id | digest | transcript path> [--from <time>] [--to <time>] [--grep <regex>] [--max <characters>]
import { globSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { maskSecrets } from "../../../extensions/guards/secrets.ts";
import { agentDir } from "../../../extensions/workspace/agent.ts";

interface Part {
	type?: string;
	text?: string;
	name?: string;
	arguments?: Record<string, unknown>;
}
interface Message {
	role?: string;
	content?: string | Part[];
	toolName?: string;
	isError?: boolean;
	nestedCalls?: { calls?: { name: string; arguments?: unknown; status?: string; error?: string }[] };
}
interface Entry {
	type?: string;
	id?: string;
	timestamp?: string;
	cwd?: string;
	message?: Message;
	customType?: string;
	content?: string;
	data?: unknown;
	summary?: string;
}

const args = process.argv.slice(2);
const usage: () => never = () => {
	console.error("usage: bun transcript.ts <session id | digest | transcript path> [--from <time>] [--to <time>] [--grep <regex>] [--max <characters>]");
	process.exit(2);
};
const time = (flag: string, value: string) => {
	const parsed = Date.parse(value);
	if (Number.isNaN(parsed)) {
		console.error(`${flag} takes a time as a digest shows it ("2026-12-30 14:08"), or an ISO timestamp, not "${value}"`);
		process.exit(2);
	}
	return parsed;
};

let session = "";
let from = Number.NEGATIVE_INFINITY;
let to = Number.POSITIVE_INFINITY;
let grep: RegExp | undefined;
let max = 40_000;
for (let i = 0; i < args.length; i++) {
	const arg = args[i]!;
	if (arg === "--from" || arg === "--to" || arg === "--grep" || arg === "--max") {
		const value = args[++i];
		if (!value) usage();
		if (arg === "--from") from = time(arg, value);
		else if (arg === "--to") to = time(arg, value);
		else if (arg === "--grep") {
			try {
				grep = new RegExp(value, "i");
			} catch (error) {
				console.error(`--grep: ${(error as Error).message}`);
				process.exit(2);
			}
		} else {
			const n = Number(value);
			if (!Number.isFinite(n) || n <= 0) usage();
			max = n;
		}
	} else if (arg.startsWith("--")) usage();
	else if (session) usage();
	else session = arg;
}
if (!session) usage();

/** The transcript of `session`: an id or its end, a subagent's included, or the path of a digest or transcript. */
function transcriptOf(value: string): string {
	if (value.endsWith(".jsonl") && isAbsolute(value)) return value;
	const id = /([0-9a-f-]{6,36})(?:\.md)?$/.exec(basename(value))?.[1]?.replace(/^.*-(?=[0-9a-f]{6}$)/, "");
	if (!id) throw new Error(`${value} is no session id and no digest. A digest's name ends with the end of its session's id.`);
	const found = [`*/*${id}*.jsonl`, `*/subagents/*/*${id}*.jsonl`].flatMap((pattern) => globSync(pattern, { cwd: join(agentDir(), "sessions") }));
	if (found.length === 1) return join(agentDir(), "sessions", found[0]!);
	throw new Error(found.length === 0 ? `No transcript of a session ${value}.` : `${value} fits several sessions: ${found.map((path) => basename(path, ".jsonl")).join(", ")}.`);
}

const clip = (text: string, limit: number) => {
	const masked = maskSecrets(text);
	return masked.length > limit ? `${masked.slice(0, limit)}…[${masked.length}]` : masked;
};
const textOf = (content: string | Part[] | undefined) => (typeof content === "string" ? content : (content ?? []).map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("\n"));
const json = (value: unknown, limit = 3000) => clip(JSON.stringify(value ?? {}), limit);
const clock = (ts: string) => {
	const at = new Date(ts);
	return `${at.toLocaleDateString("en-CA")} ${at.toLocaleTimeString("en-GB")}`;
};

/** What an entry adds to the conversation, with scripts in full and output shortened. */
function eventOf(entry: Entry): string | undefined {
	if (entry.type === "custom_message") return `message (${entry.customType ?? ""}):\n${clip(entry.content ?? "", 6000)}`;
	if (entry.type === "compaction") return `context compacted${entry.summary ? `: ${clip(entry.summary, 2000)}` : ""}`;
	if (entry.type === "custom") return `noted (${entry.customType ?? ""}): ${json(entry.data, 1000)}`;
	if (entry.type !== "message" || !entry.message) return undefined;
	const message = entry.message;
	if (message.role === "user") return `user:\n${clip(textOf(message.content), 6000)}`;
	if (message.role === "assistant") {
		const parts = typeof message.content === "string" ? [] : (message.content ?? []);
		const text = textOf(message.content).trim();
		const calls = parts.flatMap((part) =>
			part.type === "toolCall" ? [`call of ${part.name ?? "?"}:\n${typeof part.arguments?.code === "string" ? clip(part.arguments.code, 4000) : json(part.arguments, 4000)}`] : [],
		);
		return [...(text ? [`agent:\n${clip(text, 6000)}`] : []), ...calls].join("\n\n") || undefined;
	}
	if (message.role === "toolResult") {
		const nested = message.nestedCalls?.calls ?? [];
		return [
			`result of ${message.toolName ?? "?"}${message.isError ? " (failed)" : ""}:`,
			...nested.map((call) => `- ${call.name} ${json(call.arguments, 1500)} ${call.status ?? ""}${call.error ? `: ${clip(call.error, 500)}` : ""}`),
			clip(textOf(message.content), 2000),
		].join("\n");
	}
	return undefined;
}

const file = transcriptOf(session);
const lines = readFileSync(file, "utf8").split("\n");
let header: Entry | undefined;
const out: string[] = [];
let matched = 0;
let dropped = 0;
let total = 0;
for (const line of lines) {
	if (!line) continue;
	let entry: Entry;
	try {
		entry = JSON.parse(line) as Entry;
	} catch {
		continue;
	}
	if (entry.type === "session") {
		header = entry;
		continue;
	}
	const at = Date.parse(entry.timestamp ?? "");
	if (Number.isNaN(at) || at < from || at > to) continue;
	const raw = eventOf(entry);
	if (!raw) continue;
	const event = maskSecrets(`[${clock(entry.timestamp ?? "")}] ${raw}`);
	if (grep && !grep.test(event)) continue;
	matched++;
	if (total + event.length > max) {
		dropped++;
		continue;
	}
	out.push(event);
	total += event.length;
}
console.log(
	`Session ${header?.id ?? "?"}, ${file}${header?.cwd ? `, ${header.cwd}` : ""} — ${matched} event${matched === 1 ? "" : "s"}${dropped ? `, ${dropped} over --max ${max}` : ""}\n\n${out.join("\n\n")}`,
);
