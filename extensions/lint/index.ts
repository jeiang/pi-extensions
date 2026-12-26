import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Violation } from "agent-ste/src/host/lint.mjs";
import { sessionDir, sessionRoot } from "../workspace/cwd.ts";
import { commitMessages, configProblem, fileFaults, textFaults } from "./prose.ts";

interface Rule {
	pattern: RegExp;
	message: string;
}

const COMMENT = String.raw`(?://|#|--|/\*|^\s*\*|<!--|;)`;

export const RULES: Rule[] = [
	{
		pattern: new RegExp(
			`${COMMENT}.*\\b(previously|no longer|formerly|was (re)?(worked|written|changed|moved|renamed|replaced)|migrated from|instead of the old|now uses)\\b`,
			"i",
		),
		message: "history comment: git history explains change; state only a current constraint",
	},
	{ pattern: /\b(TODO|FIXME|XXX)\b/, message: "TODO left in the change: finish it or remove it" },
	{ pattern: /\bconsole\.log\(|\bdebugger\b|\bdbg!\(/, message: "debug output left in the change" },
];

export interface Finding {
	line: number;
	message: string;
	text: string;
}

/** Findings for added lines given as `[lineNumber, text]` pairs; a line is at most `limit` characters. */
export function lintLines(lines: Iterable<[number, string]>, limit = Number.POSITIVE_INFINITY): Finding[] {
	const findings: Finding[] = [];
	for (const [line, text] of lines) {
		for (const rule of RULES) if (rule.pattern.test(text)) findings.push({ line, message: rule.message, text: text.trim() });
		const length = [...text].length;
		if (length > limit) findings.push({ line, message: `${length} characters, over the limit of ${limit}`, text: text.trim() });
	}
	return findings;
}

/** The `max_line_length` that the nearest `.editorconfig` to set one gives `file`, or Infinity. */
export function lineLimit(file: string): number {
	for (let dir = dirname(file); ; dir = dirname(dir)) {
		const config = join(dir, ".editorconfig");
		let root = dirname(dir) === dir;
		let limit: string | undefined;
		let applies = false;
		for (const row of existsSync(config) ? readFileSync(config, "utf8").split("\n") : []) {
			const glob = /^\s*\[(.+)\]\s*$/.exec(row)?.[1];
			// A pattern without a slash matches the name in any directory below.
			if (glob) applies = glob.includes("/") ? matchesGlob(relative(dir, file), glob.replace(/^\//, "")) : matchesGlob(basename(file), glob);
			const [, key, value = ""] = /^\s*(root|max_line_length)\s*=\s*(\S+)/i.exec(row) ?? [];
			if (key?.toLowerCase() === "root") root ||= value.toLowerCase() === "true";
			else if (key && applies) limit = value;
		}
		if (limit !== undefined || root) return Number(limit) || Number.POSITIVE_INFINITY;
	}
}

/** Added lines of a pi-format diff (`+12 text`). */
export function addedLines(diff: string): [number, string][] {
	return diff.split("\n").flatMap((row): [number, string][] => {
		const match = /^\+\s*(\d+) (.*)$/.exec(row);
		return match ? [[Number(match[1]), match[2] ?? ""]] : [];
	});
}

function diffOf(details: unknown): string | undefined {
	if (details && typeof details === "object" && "diff" in details && typeof details.diff === "string") return details.diff;
	return undefined;
}

/** The files a write, replace, or edit names, as given. */
function changedPaths(toolName: string, input: Record<string, unknown>): string[] {
	if (toolName === "edit") return [...String(input.input ?? "").matchAll(/\[([^\]#\n]+)#/g)].map((match) => match[1] ?? "");
	return typeof input.path === "string" ? [input.path] : [];
}

/** The faults as a list, each message once. */
function listed(faults: Violation[]): string {
	const counts = new Map<string, number>();
	for (const { message } of faults) counts.set(message, (counts.get(message) ?? 0) + 1);
	return [...counts].slice(0, 12).map(([message, count]) => `- ${message}${count > 1 ? ` (${count}x)` : ""}`).join("\n");
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		const problem = configProblem(ctx.cwd);
		if (problem && ctx.hasUI) ctx.ui.notify(`Writing rules: ${problem}`, "warning");
	});

	/** The commit messages that were held back once. */
	const held = new Set<string>();
	pi.on("tool_call", (event, ctx) => {
		const { command, stdin, cwd = ".", host } = event.input as Record<string, unknown>;
		if (event.toolName !== "run" || host || typeof command !== "string" || !command.includes("commit")) return;
		const dir = resolve(sessionDir(ctx), String(cwd));
		const messages = commitMessages(command, typeof stdin === "string" ? stdin : undefined, dir).filter((message) => !held.has(message));
		const faults = messages.flatMap((message) => textFaults(message, dir)).filter(({ severity }) => severity === "hard");
		if (faults.length === 0) return;
		for (const message of messages) held.add(message);
		return { block: true, reason: `Nothing ran, because the commit message breaks the user's writing rules:\n${listed(faults)}\nChange what they are right about and run it again. The same message passes the second time.` };
	});

	/** The faults of the last reply, for the next run to hear of. */
	let faults: Violation[] = [];
	pi.on("agent_settled", (_event, ctx) => {
		const reply = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
		if (reply?.type !== "message" || reply.message.role !== "assistant" || reply.message.stopReason !== "stop") return;
		faults = textFaults(reply.message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n"), sessionDir(ctx));
	});
	pi.on("before_agent_start", (event) => {
		if (event.messageType !== "user" || faults.length === 0) return;
		const content = `Your last reply broke the user's writing rules:\n${listed(faults)}\nKeep to them from here on, and do not mention it.`;
		faults = [];
		return { message: { customType: "writing", content, display: false } };
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.isError || (event.toolName !== "edit" && event.toolName !== "write" && event.toolName !== "replace")) return;
		// A scratch file or one under /tmp reaches no commit, so its debug output is the point.
		const root = sessionRoot(ctx);
		const inside = (path: string) => {
			const rel = relative(root, resolve(sessionDir(ctx), path.replace(/^@/, "")));
			return !rel.startsWith("..") && !isAbsolute(rel);
		};
		const changed = changedPaths(event.toolName, event.input).filter(inside);
		if (changed.length === 0) return;
		const lines =
			event.toolName === "write"
				? typeof event.input.content === "string"
					? event.input.content.split("\n").map((text, i): [number, string] => [i + 1, text])
					: []
				: addedLines(diffOf(event.details) ?? "");
		// The diff of several files does not say which line is whose, so the widest limit holds.
		const limit = Math.max(...changed.map((path) => lineLimit(resolve(sessionDir(ctx), path.replace(/^@/, "")))));
		const texts = new Map(lines);
		const prose = changed.flatMap((path) => fileFaults(resolve(sessionDir(ctx), path.replace(/^@/, "")), root, lines).map(({ line, message }): Finding => ({ line, message, text: texts.get(line)?.trim() ?? "" })));
		const findings = [...lintLines(lines, limit), ...prose].sort((a, b) => a.line - b.line);
		if (findings.length === 0) return;
		const report = findings.map((f) => `L${f.line}: ${f.message}\n  ${f.text.slice(0, 160)}`).join("\n");
		return { content: [...event.content, { type: "text", text: `\nLint (added lines):\n${report}` }] };
	});
}
