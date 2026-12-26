import { mkdir, open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import {
	createReadToolDefinition,
	createWriteToolDefinition,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionContext,
	type ExtensionToolContext,
	type ReadToolDetails,
	renderDiff,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
	EditSession,
	type EditStore,
	type EditWriteRequest,
	editDescription,
	hashlineFormatHeader,
	hashlineFormatNumberedLines,
	summarizeCode,
} from "@oh-my-pi/pi-natives";
import { symbolLines } from "../lsp/bridge.ts";
import { sessionPath } from "./cwd.ts";
import { parsedArrays } from "./arguments.ts";
import { withFileLocks } from "./mutation.ts";
import { type Static, Type } from "typebox";

const IMAGE = /^\.(png|jpe?g|gif|webp|bmp|svg)$/i;
/** Text a reader wants as it stands. */
export const PROSE = /^\.(mdx?|txt|jsonl?|jsonc|ya?ml|toml|lock|html?|css|csv|xml|diff|patch|log)$/i;
/** A whole read of a longer code file answers with its outline. */
export const OUTLINE_CHARS = 16_000;
/** An outline opens bodies, outermost first, until it has this many rows. */
const OUTLINE_ROWS = 150;
// pi exports no name for the write tool's schema.
type WriteTool = ReturnType<typeof createWriteToolDefinition>;

const readParams = Type.Object({
	path: Type.String({ description: "File path, relative to the working directory or absolute." }),
	offset: Type.Optional(Type.Number({ description: "First line to show (1-based); negative counts from the end (-50 shows the last 50 lines)." })),
	limit: Type.Optional(Type.Number({ description: "Number of lines to show." })),
	ranges: Type.Optional(
		Type.Array(Type.Object({ start: Type.Number(), end: Type.Number() }), {
			description: "Several 1-based inclusive line ranges of the file in one read, instead of offset/limit.",
		}),
	),
	symbol: Type.Optional(Type.String({ description: "A declaration's lines instead of offset/limit, found by the language server: foo, Class.method, or foo#2." })),
	outline: Type.Optional(Type.Boolean({ description: "Only the declarations with their line numbers, bodies left out." })),
});

const editParams = Type.Object({
	input: Type.String({ description: "Hashline patch, as described above." }),
});

const displayPath = (absolute: string, cwd: string) => {
	const rel = relative(cwd, absolute);
	return rel.startsWith("..") || isAbsolute(rel) ? absolute : rel;
};

/** Inclusive 1-based windows to show: `ranges` sorted and merged, else one window from `offset`/`limit`. */
function windows(input: Static<typeof readParams>, total: number): [number, number][] {
	if (input.ranges?.length) {
		const sorted = input.ranges
			.map(({ start, end }) => [Math.max(1, Math.floor(start)), Math.min(total, Math.floor(end))] as [number, number])
			.filter(([start, end]) => start <= end)
			.sort((a, b) => a[0] - b[0]);
		const merged: [number, number][] = [];
		for (const range of sorted) {
			const last = merged.at(-1);
			if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
			else merged.push(range);
		}
		if (merged.length === 0) throw new Error(`No range falls inside the file (${total} lines)`);
		return merged;
	}
	const offset = Math.floor(input.offset ?? 1);
	const start = offset < 0 ? Math.max(1, total + offset + 1) : Math.max(1, offset);
	if (start > total && total > 0) throw new Error(`offset ${start} is past the end of the file (${total} lines)`);
	const wanted = input.limit === undefined ? total : Math.max(1, Math.floor(input.limit));
	return [[start, Math.min(total, start + wanted - 1)]];
}

const lineCount = (text: string) => (text.endsWith("\n") ? text.slice(0, -1).split("\n").length : text.split("\n").length);

/** `seen` lines of `before` that `after` keeps unchanged above or below the part an edit changed, at their numbers in `after`. */
export function carriedLines(before: string, after: string, seen: number[]): number[] {
	const a = before.split("\n");
	const b = after.split("\n");
	let head = 0;
	while (head < a.length && head < b.length && a[head] === b[head]) head++;
	let tail = 0;
	while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
	return seen.flatMap((line) => (line <= head ? [line] : line > a.length - tail ? [line + b.length - a.length] : []));
}

/** A path without the worktree it sits in: `<root>/.worktrees/<name>/src/a.ts` and `<root>/src/a.ts` are copies of one file. */
const checkoutFree = (absolute: string) => absolute.replace(/\/\.worktrees\/[^/]+(?=\/)/, "");

/** The paths read under each worktree-free path, so lines one checkout showed count in another holding the same content. */
type Copies = Map<string, Set<string>>;
const remember = (copies: Copies, absolute: string) => {
	const key = checkoutFree(absolute);
	const known = copies.get(key) ?? new Set<string>();
	copies.set(key, known.add(absolute));
};

/**
 * Text for the model: whole-file snapshot tag in the header, `N:` numbered rows of the requested windows, `…` between them.
 * A whole-file read whose content is unchanged since this session's last whole-file read returns the header and a digest instead;
 * the earlier rows are still recorded as seen, so an edit anchored on the tag stays valid.
 */
export async function hashlineRead(
	store: EditStore,
	cwd: string,
	input: Static<typeof readParams>,
	fullReads?: Map<string, string>,
	copies?: Copies,
): Promise<string> {
	const absolute = resolve(cwd, input.path.replace(/^@/, ""));
	const text = (await readFile(absolute, "utf8")).replace(/\r\n?/g, "\n");
	const tag = store.recordSnapshot(absolute, text);
	if (copies) remember(copies, absolute);
	const whole = !input.ranges?.length && input.offset === undefined && input.limit === undefined;
	if (whole && fullReads?.get(absolute) === tag) {
		return `${hashlineFormatHeader(displayPath(absolute, cwd), tag)}\nunchanged since this session's last full read (${lineCount(text)} lines). Edit against this tag, or pass offset/limit to see part of it again.`;
	}
	if (whole) fullReads?.set(absolute, tag);
	const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
	const parts: string[] = [];
	let shownLines = 0;
	let bytes = 0;
	let cut: string | undefined;
	for (const [start, end] of windows(input, lines.length)) {
		const shown: string[] = [];
		for (let i = start - 1; i < end; i++) {
			const line = lines[i] ?? "";
			bytes += Buffer.byteLength(line) + 1;
			if (shownLines >= DEFAULT_MAX_LINES || (bytes > DEFAULT_MAX_BYTES && shownLines > 0)) {
				cut = `\n\n[Showing up to line ${start + shown.length - 1} of ${lines.length}. Use offset=${start + shown.length} to continue]`;
				break;
			}
			shown.push(line);
			shownLines++;
		}
		if (shown.length > 0) {
			const body = hashlineFormatNumberedLines(shown.join("\n"), start);
			store.recordSeenLinesFromBody(absolute, tag, body);
			parts.push(body);
		}
		if (cut) break;
	}
	return `${hashlineFormatHeader(displayPath(absolute, cwd), tag)}\n${parts.join("\n…\n")}${cut ?? ""}`;
}

/**
 * The declarations of a code file as numbered rows, with the line ranges of the bodies left out, from its grammar or else
 * its language server; undefined when neither knows the language, or when `text` is short or has nothing to
 * leave out and no outline was asked for.
 */
async function outlineOf(store: EditStore, cwd: string, absolute: string, asked: boolean, ctx: ExtensionToolContext, signal?: AbortSignal): Promise<string | undefined> {
	const text = (await readFile(absolute, "utf8")).replace(/\r\n?/g, "\n");
	if (!asked && (text.length <= OUTLINE_CHARS || PROSE.test(extname(absolute)))) return undefined;
	const tag = store.recordSnapshot(absolute, text);
	const summary = summarizeCode({ code: text, path: absolute, unfoldUntilLines: OUTLINE_ROWS });
	if (summary.parsed && !summary.elided && !asked) return undefined;
	let rows: string | undefined;
	if (summary.parsed) {
		rows = summary.segments.map((part) => (part.text === undefined ? `${part.startLine}-${part.endLine}: …` : hashlineFormatNumberedLines(part.text, part.startLine))).join("\n");
		store.recordSeenLinesFromBody(absolute, tag, rows);
	} else {
		const { result, isError } = await ctx.executeTool("lsp", { op: "symbols", path: absolute }, { signal }).catch(() => ({ result: { content: [] }, isError: true }));
		const symbols = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		if (!isError && symbols !== "No symbols.") rows = symbols;
	}
	const all = summary.parsed && !summary.elided;
	return rows && `${hashlineFormatHeader(displayPath(absolute, cwd), tag)}\n${rows}${all ? "" : `\n\n[Outline of ${lineCount(text)} lines, bodies left out. Read the ones you need with ranges or symbol; offset: 1 reads all of it.]`}`;
}

async function writeRequest(request: EditWriteRequest): Promise<{ written: string }> {
	if (request.op === "delete") {
		await unlink(request.path);
		return { written: "" };
	}
	const target = request.op === "move" && request.moveTo ? request.moveTo : request.path;
	const content = request.content ?? "";
	await mkdir(dirname(target), { recursive: true });
	if (request.op === "move" && request.moveTo) {
		const mode = (await stat(request.path)).mode & 0o777;
		const file = await open(target, "wx", mode);
		try {
			try {
				await file.writeFile(content);
				await file.chmod(mode);
			} finally {
				await file.close();
			}
			await unlink(request.path);
		} catch (error) {
			await unlink(target).catch(() => undefined);
			throw error;
		}
	} else await writeFile(target, content);
	return { written: content };
}

const replaceParams = Type.Object({
	path: Type.String({ description: "File path, relative to the working directory or absolute." }),
	old_string: Type.String({ description: "Exact text to replace, whitespace included; it must occur once unless replace_all." }),
	new_string: Type.String({ description: "Replacement text." }),
	replace_all: Type.Optional(Type.Boolean({ description: "Replace every occurrence instead of requiring exactly one." })),
});

/** Only headers and move directives name files; a body row may itself contain a header. */
function mapPatchPaths(patch: string, map: (path: string) => string): string {
	return patch.replace(/^[ \t]*(?:\[([^\r\n]+)#([\da-fA-F]+)\]|MV[ \t]+(?:"([^"\r\n]+)"|([^\r\n]+?)))[ \t]*$/gm,
		(_row, source, tag, quoted, bare) => {
			const path = (source ?? quoted ?? bare).replace(/^@/, "");
			const mapped = map(path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : path);
			return source ? `[${mapped}#${tag}]` : `MV "${mapped}"`;
		});
}

export function sessionPatch(ctx: ExtensionContext, patch: string): string {
	return mapPatchPaths(patch, (path) => sessionPath(ctx, path));
}

export function patchTargets(cwd: string, mode: "hashline" | "replace", input: Record<string, unknown>): string[] {
	if (mode === "replace") return [String(input.path ?? "")].filter(Boolean).map((path) => resolve(cwd, path.replace(/^@/, "")));
	const paths: string[] = [];
	mapPatchPaths(String(input.input ?? ""), (path) => {
		paths.push(resolve(cwd, path));
		return path;
	});
	return paths;
}
/** Runs one native edit session; matching is always exact. */
async function applyEditNow(store: EditStore, cwd: string, mode: "hashline" | "replace", input: Record<string, unknown>, targets: string[]) {
	const session = new EditSession(store, {
		cwd,
		mode,
		allowFuzzy: false,
		fuzzyThreshold: 0.95,
		enforceSeenLines: true,
		maxColumns: 0,
		blockAutoGenerated: true,
		planActive: false,
		urlSchemes: [],
		urlAliasSchemes: [],
		planWritableRoots: [],
		homeDir: homedir(),
		rawInput: false,
	});
	try {
		session.setArgsJson(JSON.stringify(input));
		session.finish();
		const outcome = await session.apply({ lspFlush: false }, (error, request) => {
			if (error) throw error;
			if (!targets.includes(request.path) || (request.moveTo && !targets.includes(request.moveTo))) throw new Error("Edit target was not checked. Use a file header or MV directive on its own line.");
			return writeRequest(request);
		});
		const first = outcome.files[0];
		return {
			content: [{ type: "text" as const, text: outcome.text }],
			details: {
				// The native engine separates line numbers with "|"; pi's diff renderer expects a space.
				diff: outcome.files.map((file) => file.diff.replace(/^([ +-]\s*\d+)\|/gm, "$1 ")).join("\n"),
				firstChangedLine: first?.firstChangedLine,
			},
			isError: outcome.isError,
		};
	} finally {
		session.close();
	}
}
type EditDetails = { diff: string; firstChangedLine?: number };

/** A patch's `[path#TAG]` headers, resolved against `cwd`. */
const patchHeaders = (cwd: string, patch: string) =>
	[...patch.matchAll(/^\[([^\r\n]+)#([0-9A-Fa-f]{4})\]$/gm)].map((match) => ({ absolute: resolve(cwd, (match[1] ?? "").replace(/^@/, "")), tag: (match[2] ?? "").toUpperCase() }));

/**
 * Lines another checkout showed of the same content count for this one: the model saw them, only under another path.
 * Returns each header's text and seen lines, for `carrySeen` once the edit lands.
 */
async function lendSeen(store: EditStore, copies: Copies, cwd: string, patch: string) {
	const headers = patchHeaders(cwd, patch);
	for (const { absolute, tag } of headers) {
		const others = [...(copies.get(checkoutFree(absolute)) ?? [])].filter((path) => path !== absolute && store.seenLines(path, tag)?.length);
		if (others.length === 0) continue;
		// A file not yet read in this checkout gets its snapshot from disk, when that is the tagged content.
		if (store.byHashText(absolute, tag) === null) {
			const text = await readFile(absolute, "utf8").then((raw) => raw.replace(/\r\n?/g, "\n"), () => undefined);
			if (text === undefined || store.recordSnapshot(absolute, text) !== tag) continue;
		}
		remember(copies, absolute);
		const text = store.byHashText(absolute, tag);
		for (const other of others) if (store.byHashText(other, tag) === text) store.recordSeenLines(absolute, tag, store.seenLines(other, tag) ?? []);
	}
	return headers.map(({ absolute, tag }) => ({ absolute, text: store.byHashText(absolute, tag), seen: store.seenLines(absolute, tag) ?? [] }));
}

/** The engine keeps only the seen lines an edit leaves in place; those it shifts up or down stay seen at their new numbers. */
function carrySeen(store: EditStore, before: { absolute: string; text: string | null; seen: number[] }) {
	const tag = store.headHash(before.absolute);
	const after = store.headText(before.absolute);
	if (!tag || after === null || before.text === null || before.seen.length === 0) return;
	const lines = carriedLines(before.text, after, before.seen);
	if (lines.length > 0) store.recordSeenLines(before.absolute, tag, lines);
}

/** The header a fresh read would give the model, for an edit that failed because the file moved under it. */
async function freshHeaders(store: EditStore, cwd: string, paths: string[]): Promise<string> {
	const headers: string[] = [];
	for (const absolute of paths) {
		let text: string;
		try {
			text = (await readFile(absolute, "utf8")).replace(/\r\n?/g, "\n");
		} catch {
			continue;
		}
		headers.push(`${hashlineFormatHeader(displayPath(absolute, cwd), store.recordSnapshot(absolute, text))} (${lineCount(text)} lines)`);
	}
	return headers.length > 0 ? `Now: ${headers.join(", ")}. Reissue the patch with that tag.` : "";
}

/** Serialized on the files it names, so two calls on one file cannot interleave their read and write. */
async function applyEdit(
	store: EditStore,
	cwd: string,
	mode: "hashline" | "replace",
	input: Record<string, unknown>,
	recover?: () => Promise<string>,
	copies: Copies = new Map(),
) {
	const work = async () => {
		const headers = mode === "hashline" ? await lendSeen(store, copies, cwd, String(input.input ?? "")) : [];
		try {
			const result = await applyEditNow(store, cwd, mode, input, targets);
			if (!result.isError) for (const header of headers) carrySeen(store, header);
			return result;
		} catch (error) {
			// The turn the model would spend re-reading is the one this saves; the tag in the message is already recorded.
			const hint = recover ? await recover().catch(() => "") : "";
			throw hint ? new Error(`${(error as Error).message}\n${hint}`) : error;
		}
	};
	const targets = patchTargets(cwd, mode, input);
	return targets.length > 0 ? withFileLocks(targets, work) : work();
}

export function hashlineTools(store: EditStore) {
	const description = editDescription("hashline");
	/** The tag of each file's last whole-file read, so a repeat read can answer with a digest. */
	const fullReads = new Map<string, string>();
	const copies: Copies = new Map();
	return {
		read: (cwd: string): ToolDefinition<typeof readParams, ReadToolDetails | undefined> => {
			const builtin = createReadToolDefinition(cwd);
			return {
				...builtin,
				parameters: readParams,
				prepareArguments: parsedArrays<Static<typeof readParams>>("ranges"),
				description: `${builtin.description}\n\nText files come back as a \`[path#TAG]\` header and \`N:\` numbered rows. A whole-file re-read of a file that has not changed answers with the header and a digest instead of the rows. A whole read of a code file over ${OUTLINE_CHARS / 1000},000 characters answers with its outline: the declarations, and the line ranges of the bodies left out.`,
				async execute(id, input, signal, onUpdate, ctx: ExtensionToolContext) {
					const absolute = resolve(cwd, input.path.replace(/^@/, ""));
					const info = await stat(absolute);
					if (IMAGE.test(extname(absolute)) || info.isDirectory()) return builtin.execute(id, input, signal, onUpdate, ctx);
					const whole = input.symbol === undefined && !input.ranges?.length && input.offset === undefined && input.limit === undefined;
					const outline = input.outline || whole ? await outlineOf(store, cwd, absolute, input.outline === true, ctx, signal) : undefined;
					if (outline) return { content: [{ type: "text", text: outline }], details: undefined };
					if (input.outline) throw new Error(`No outline of ${input.path}: no grammar or language server knows it. Read it whole or in ranges.`);
					const lines = input.symbol ? await symbolLines(ctx, absolute, input.symbol) : undefined;
					const request = lines ? { path: input.path, ranges: [lines] } : input;
					return { content: [{ type: "text", text: await hashlineRead(store, cwd, request, fullReads, copies) }], details: undefined };
				},
			};
		},
		edit: (cwd: string): ToolDefinition<typeof editParams, EditDetails> => ({
			name: "edit",
			label: "Edit",
			description,
			promptSnippet: "Edit files with hashline patches anchored on read tags",
			parameters: editParams,
			execute: (_id, input) => applyEdit(store, cwd, "hashline", input, () => freshHeaders(store, cwd, patchTargets(cwd, "hashline", input)), copies),
			renderCall(args, theme) {
				const header = /\[([^\]#]+)#/.exec(args.input ?? "")?.[1] ?? "";
				return new Text(`${theme.fg("toolTitle", theme.bold("edit"))} ${theme.fg("accent", header)}`, 0, 0);
			},
			renderResult(result, _options, theme) {
				const diff = result.details?.diff;
				const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
				return new Text(diff ? renderDiff(diff) : theme.fg("muted", text), 0, 0);
			},
		}),
		replace: (cwd: string): ToolDefinition<typeof replaceParams, EditDetails> => ({
			name: "replace",
			label: "Replace",
			description:
				"Replace exact text in one file, without line numbers. old_string must match exactly once (whitespace included) unless replace_all; read the file first. Use instead of sed -i or a python heredoc for a text replacement.",
			promptSnippet: "Replace exact text in a file (instead of sed -i)",
			parameters: replaceParams,
			execute: (_id, input) => applyEdit(store, cwd, "replace", input, () => freshHeaders(store, cwd, patchTargets(cwd, "replace", input))),
			renderCall(args, theme) {
				return new Text(`${theme.fg("toolTitle", theme.bold("replace"))} ${theme.fg("accent", args.path ?? "")}`, 0, 0);
			},
			renderResult(result, _options, theme) {
				const diff = result.details?.diff;
				const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
				return new Text(diff ? renderDiff(diff) : theme.fg("muted", text), 0, 0);
			},
		}),
		write: (cwd: string): WriteTool => {
			const builtin = createWriteToolDefinition(cwd);
			return {
				...builtin,
				async execute(id, input, signal, onUpdate, ctx) {
					const result = await builtin.execute(id, input, signal, onUpdate, ctx);
					const absolute = resolve(cwd, input.path.replace(/^@/, ""));
					const tag = store.recordSnapshot(absolute, input.content.replace(/\r\n?/g, "\n"), []);
					result.content.push({ type: "text", text: hashlineFormatHeader(displayPath(absolute, cwd), tag) });
					return result;
				},
			};
		},
	};
}
