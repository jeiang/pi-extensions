import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { createGrepToolDefinition, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

const line = Type.Object({ path: Type.String(), line: Type.Number(), text: Type.String(), match: Type.Boolean() });
const outputSchema = Type.Object({
	lines: Type.Array(line, { description: "Matches and, with context, the lines around them, in output order." }),
	files: Type.Array(Type.String(), { description: "Files with at least one match." }),
	notice: Type.Optional(Type.String({ description: "Why results were cut, if they were." })),
});
type Output = Static<typeof outputSchema>;

/**
 * Parses pi's grep text: `path:N: text` for matches, `path-N- text` for context, then an optional `[notice]`.
 * The separator found first wins, so a colon inside a context line's text is not read as a match.
 */
export function parseGrep(text: string): Output {
	if (text === "No matches found") return { lines: [], files: [] };
	const notice = /\n\n\[([^\n]*)\]$/.exec(text);
	const body = notice ? text.slice(0, notice.index) : text;
	const lines: Output["lines"] = [];
	for (const row of body.split("\n")) {
		const match = /:(\d+): /.exec(row);
		const context = /-(\d+)- /.exec(row);
		const hit = match && (!context || match.index <= context.index) ? match : context;
		if (!hit?.[1]) continue;
		lines.push({ path: row.slice(0, hit.index), line: Number(hit[1]), text: row.slice(hit.index + hit[0].length), match: hit === match });
	}
	const files = [...new Set(lines.filter((l) => l.match).map((l) => l.path))];
	return { lines, files, ...(notice?.[1] ? { notice: notice[1] } : {}) };
}

const exec = promisify(execFile);
const DEFAULT_LIMIT = 100;

interface GrepInput {
	pattern: string;
	path?: string;
	glob?: string;
	ignoreCase?: boolean;
	literal?: boolean;
	context?: number;
	limit?: number;
	multiline?: boolean;
}

/** ripgrep from pi's tools directory, where the builtin grep installs it, else from PATH. */
const rgPath = () => {
	const local = join(getAgentDir(), "bin", "rg");
	return existsSync(local) ? local : "rg";
};

/** At most this many lines of ripgrep's stderr; a search over unreadable directories prints one per directory. */
const ERROR_LINES = 20;

function errorText(text: string): string {
	const rows = text.trim().split("\n");
	return rows.length > ERROR_LINES ? `${rows.slice(0, ERROR_LINES).join("\n")}\n[${rows.length - ERROR_LINES} more error lines; narrow path or glob]` : rows.join("\n");
}

/** Matches a ripgrep glob against a path; a glob without a slash also matches the basename. */
const globMatcher = (glob: string) => {
	const pattern = glob.replace(/^(?:\.\/)+/, "");
	return (path: string) => matchesGlob(path, pattern) || (!pattern.includes("/") && matchesGlob(basename(path), pattern));
};

/**
 * A search with ripgrep, in the builtin's text format (`path:N: text`, `path-N- text`),
 * paths relative to the searched directory. The builtin has no multiline or positive-glob filtering.
 */
async function ownGrep(target: string, input: GrepInput, signal: AbortSignal | undefined, multiline: boolean, excludeGit: boolean, globForRg: string | undefined, filter: ((path: string) => boolean) | undefined): Promise<string> {
	const isDirectory = statSync(target).isDirectory();
	// Separators no path or line holds, so a path with `-12-` or `:3:` in it parses.
	const args = ["--no-config", "--line-number", "--no-heading", "--with-filename", "--color=never", "--hidden"];
	if (multiline) args.push("--multiline", "--multiline-dotall");
	args.push("--field-match-separator", "\x1e", "--field-context-separator", "\x1f");
	if (input.ignoreCase) args.push("--ignore-case");
	if (input.literal) args.push("--fixed-strings");
	if (globForRg) args.push("--glob", globForRg.replace(/^(!?)(?:\.\/)+/, "$1"));
	if (excludeGit) args.push("--glob", "!.git");
	if (input.context) args.push("--context", String(input.context));
	args.push("--", input.pattern, isDirectory ? "." : basename(target));
	const out = await exec(rgPath(), args, { cwd: isDirectory ? target : dirname(target), maxBuffer: 64 * 1024 * 1024, signal }).then(
		(r) => r.stdout,
		(error: Error & { code?: number; stdout?: string; stderr?: string }) => {
			if (error.code === 1) return "";
			throw new Error((error.stderr || error.message).trim());
		},
	);
	const limit = input.limit ?? DEFAULT_LIMIT;
	const rows: string[] = [];
	let matches = 0;
	let bytes = 0;
	let capped = false;
	let linesTruncated = false;
	for (const row of out.split("\n")) {
		const match = /^([^\x1e\x1f]*)\x1e(\d+)\x1e(.*)$/.exec(row);
		const context = match ? undefined : /^([^\x1e\x1f]*)\x1f(\d+)\x1f(.*)$/.exec(row);
		const hit = match ?? context;
		if (!hit) continue;
		const path = hit[1]?.replace(/^\.\//, "") ?? "";
		if (filter && !filter(path)) continue;
		if (match && ++matches > limit) break;
		let text = hit[3]?.replace(/\r$/, "") ?? "";
		if (text.length > 500) {
			text = `${text.slice(0, 500)}... [truncated]`;
			linesTruncated = true;
		}
		const line = `${path}${match ? ":" : "-"}${hit[2]}${match ? ": " : "- "}${text}`;
		const size = Buffer.byteLength(line, "utf8");
		if (!capped && bytes + size + (rows.length > 0 ? 1 : 0) <= 50 * 1024) {
			rows.push(line);
			bytes += size + (rows.length > 1 ? 1 : 0);
		} else capped = true;
	}
	if (rows.length === 0) return matches > 0 ? "[50.0KB limit reached]" : "No matches found";
	const notices: string[] = [];
	if (matches > limit) notices.push(`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`);
	if (capped) notices.push("50.0KB limit reached");
	if (linesTruncated) notices.push("Some lines truncated to 500 chars. Use read tool to see full lines");
	return `${rows.join("\n")}${notices.length > 0 ? `\n\n[${notices.join(". ")}]` : ""}`;
}

/** pi's grep, plus `structuredContent` whose paths resolve against the working directory, and a multiline mode. */
export function structuredGrep(dir: string): ReturnType<typeof createGrepToolDefinition> {
	const builtin = createGrepToolDefinition(dir);
	const parameters = Type.Object({
		...builtin.parameters.properties,
		multiline: Type.Optional(Type.Boolean({ description: "Let the pattern span lines: \\n matches a newline and . matches it too (default: false)" })),
	});
	return {
		...builtin,
		parameters: parameters as unknown as typeof builtin.parameters,
		description: `${builtin.description} Use instead of grep or rg in a shell. Scripts get { lines: [{ path, line, text, match }], files, notice? }.`,
		outputSchema,
		async execute(id, input, signal, onUpdate, ctx) {
			const target = resolve(dir, typeof input.path === "string" ? input.path.replace(/^@/, "") : ".");
			const insideGit = /(^|\/)\.git(\/|$)/.test(target);
			const glob = typeof input.glob === "string" && input.glob ? input.glob : undefined;
			const positive = glob && !glob.startsWith("!") ? glob : undefined;
			const excludeGit = !insideGit;
			const options = { ...(input as GrepInput), glob: positive ? undefined : glob };
			if (options.multiline && !existsSync(target)) throw new Error(`Path not found: ${target}`);
			const own = Boolean(options.multiline || glob);
			const result = await (own
				? ownGrep(target, options, signal, Boolean(options.multiline), excludeGit, positive ? undefined : glob, positive ? globMatcher(positive) : undefined).then((text) => ({ content: [{ type: "text" as const, text }], details: undefined }))
				: builtin.execute(id, { ...input, glob: excludeGit ? "!.git" : undefined }, signal, onUpdate, ctx)
			).catch((error: Error) => {
				throw new Error(errorText(error.message));
			});
			const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
			const base = statSync(target, { throwIfNoEntry: false })?.isDirectory() ? target : dirname(target);
			const parsed = parseGrep(text);
			const shown = (path: string) => {
				const absolute = join(base, path);
				const rel = relative(dir, absolute);
				return rel.startsWith("..") || isAbsolute(rel) ? absolute : rel;
			};
			const structured: Output = {
				...parsed,
				lines: parsed.lines.map((l) => ({ ...l, path: shown(l.path) })),
				files: parsed.files.map(shown),
			};
			return { ...result, structuredContent: structured };
		},
	};
}
