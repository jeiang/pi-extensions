import { globSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { getAgentDir, parseSessionEntries, type SessionEntry, type SessionHeader } from "@earendil-works/pi-coding-agent";
import { type Content, NOTE, ownWords, textOf } from "./digest.ts";

/** How much one read returns, and how much of a single output. */
const MAX_TEXT = 40_000;
const MAX_OUTPUT = 4000;

/** The transcript of `session`: an id or its end, a subagent's included, or the path of a digest or a transcript. */
function transcriptOf(session: string): string {
	if (session.endsWith(".jsonl") && isAbsolute(session)) return session;
	const id = /([0-9a-f-]{6,36})(?:\.md)?$/.exec(basename(session))?.[1]?.replace(/^.*-(?=[0-9a-f]{6}$)/, "");
	if (!id) throw new Error(`${session} is no session id and no digest. A digest's name ends with the end of its session's id.`);
	const found = [`*/*${id}*.jsonl`, `*/subagents/*/*${id}*.jsonl`].flatMap((pattern) => globSync(pattern, { cwd: join(getAgentDir(), "sessions") }));
	if (found.length === 1) return join(getAgentDir(), "sessions", found[0]!);
	throw new Error(found.length === 0 ? `No transcript of a session ${session}.` : `${session} fits several sessions: ${found.map((path) => basename(path, ".jsonl")).join(", ")}.`);
}

const cut = (text: string) => (text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT - 1000)}\n[… ${text.length - MAX_OUTPUT} more characters …]\n${text.slice(-1000)}` : text);
const json = (value: unknown) => cut(JSON.stringify(value));

/** What an entry adds to the conversation, scripts in full and output shortened. */
function shown(entry: SessionEntry): string | undefined {
	if (entry.type === "compaction") return "context compacted";
	if (entry.type === "custom" && entry.customType === NOTE) return `noted: ${json(entry.data)}`;
	if (entry.type === "custom_message") return `message (${entry.customType}):\n${cut(textOf(entry.content))}`;
	if (entry.type !== "message") return undefined;
	const { message } = entry;
	if (message.role === "user") return `user:\n${ownWords(textOf(message.content as Content))}`;
	if (message.role === "toolResult") {
		const calls = (message as { nestedCalls?: { calls: { name: string; status: string; arguments?: unknown; error?: string }[] } }).nestedCalls?.calls ?? [];
		return [`result of ${message.toolName}${message.isError ? " (failed)" : ""}:`, ...calls.map(({ name, status, arguments: input, error }) => `- ${name} ${json(input ?? {})} ${status}${error ? `: ${cut(error)}` : ""}`), cut(textOf(message.content as Content))].join("\n");
	}
	if (message.role !== "assistant") return undefined;
	const calls = message.content.flatMap((part) => (part.type === "toolCall" ? [`call of ${part.name}:\n${typeof part.arguments.code === "string" ? part.arguments.code : json(part.arguments)}`] : []));
	const text = textOf(message.content);
	return [...(text ? [`agent:\n${text}`] : []), ...calls].join("\n\n") || undefined;
}

const clock = (at: Date) => `${at.toLocaleDateString("en-CA")} ${at.toLocaleTimeString("en-GB")}`;

/** The transcript of `session` from `at` on, a local time as a digest gives it; from the start without one. */
export function readSession(session: string, at?: string): string {
	const file = transcriptOf(session);
	const [header, ...entries] = parseSessionEntries(readFileSync(file, "utf8")) as [SessionHeader, ...SessionEntry[]];
	const [, day, time] = /^(?:(\d{4}-\d\d-\d\d)[ T])?(\d\d:\d\d(?::\d\d)?)$/.exec(at?.trim() ?? "") ?? [];
	if (at && !time) throw new Error(`at is "${at}"; give a time as in the digest, such as "14:02" or "2026-12-25 14:02".`);
	const parts = entries.flatMap((entry) => {
		const text = shown(entry);
		return text ? [{ at: clock(new Date(entry.timestamp)), text, turn: entry.type === "message" && entry.message.role !== "toolResult" }] : [];
	});
	// A time alone means the first day that has it.
	const since = !time ? "" : day ? `${day} ${time}` : (parts.find((part) => part.at.slice(11).startsWith(time))?.at ?? `${parts[0]?.at.slice(0, 10)} ${time}`);
	let from = parts.findIndex((part) => part.at >= since);
	if (from < 0) throw new Error(`Nothing at ${at}. The session goes from ${parts[0]?.at} to ${parts.at(-1)?.at}.`);
	// What a script did is dated while it ran, after the call.
	while (from > 0 && !parts[from]!.turn) from--;
	const out: string[] = [];
	let length = 0;
	for (const part of parts.slice(from)) {
		if (length > 0 && length + part.text.length > MAX_TEXT) {
			out.push(`[goes on at ${part.at}]`);
			break;
		}
		length += part.text.length;
		out.push(`[${part.at}] ${part.text}`);
	}
	return `Session ${header.id}, ${file}\n\n${out.join("\n\n")}`;
}
