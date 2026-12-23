import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sessionDir, sessionRoot } from "../workspace/cwd.ts";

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

export default function (pi: ExtensionAPI) {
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
		const findings = lintLines(lines, limit);
		if (findings.length === 0) return;
		const report = findings.map((f) => `L${f.line}: ${f.message}\n  ${f.text.slice(0, 160)}`).join("\n");
		return { content: [...event.content, { type: "text", text: `\nLint (added lines):\n${report}` }] };
	});
}
