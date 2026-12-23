import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { DocumentSymbol, Location, Position, SymbolInformation } from "vscode-languageserver-protocol";
import { type Static, Type } from "typebox";
import type { LspClient } from "./client.ts";
import type { Route } from "./config.ts";
import { reports, renderFinding, type Service } from "./diagnostics.ts";
import { instances } from "./pool.ts";
import { displayPath, type FlatSymbol, findSymbol, flattenSymbols, kindName, lines, toColumn, toServerCharacter } from "./text.ts";

const exec = promisify(execFile);
const MAX_RESULTS = 100;
const MAX_DIAGNOSTIC_FILES = 50;
const WARM_FILES = 20;
/** function, method, constructor, variable, constant: their children are locals. */
const LEAF_KINDS = new Set([12, 6, 9, 13, 14]);

export const lspParams = Type.Object({
	op: Type.Union([Type.Literal("references"), Type.Literal("symbols"), Type.Literal("diagnostics")], {
		description: "references: every use of the symbol at a position, its declaration included. symbols: a file's outline. diagnostics: errors and warnings in files or directories.",
	}),
	path: Type.Optional(Type.String({ description: "File, relative to the working directory or absolute." })),
	line: Type.Optional(Type.Number({ description: "1-based line." })),
	character: Type.Optional(Type.Number({ description: "1-based column in characters; or give symbol instead." })),
	symbol: Type.Optional(
		Type.String({
			description: "A name instead of a column: with line, its occurrence on that line (foo, or foo#2 for the second); without line, the declaration in the file (foo, Class.method, foo#2).",
		}),
	),
	paths: Type.Optional(Type.Array(Type.String(), { description: "diagnostics: files or directories; default path, else the working directory." })),
	severity: Type.Optional(Type.Union([Type.Literal("error"), Type.Literal("warning"), Type.Literal("info"), Type.Literal("hint")], { description: "diagnostics: lowest severity shown; default warning." })),
});
export type LspParams = Static<typeof lspParams>;

export const lspOutput = Type.Object({
	text: Type.String({ description: "The result as the direct tool shows it." }),
});
export type LspOutput = Static<typeof lspOutput>;

type Located = { route: Route; client: LspClient; path: string; uri: string; text: string };

/** The first server for the file whose capabilities pass `supports`, synced with the file on disk. */
async function open(service: Service, path: string, supports: (client: LspClient) => unknown, what: string, routes = service.routes(path)): Promise<Located> {
	if (routes.length === 0)
		throw new Error(
			`No language server covers ${displayPath(path, service.cwd)}: none is configured for its language, or the file lies outside every project root a server runs in, as a standard library does. Grep for the declaration and read those lines instead.`,
		);
	const errors: string[] = [];
	for (const route of routes) {
		try {
			const client = await service.client(route);
			if (!supports(client)) {
				errors.push(`${route.server.id} has no ${what}`);
				continue;
			}
			const doc = await client.sync(path, route.languageId);
			return { route, client, path, uri: doc.uri, text: doc.text };
		} catch (error) {
			errors.push((error as Error).message.split("\n")[0] ?? "");
		}
	}
	throw new Error(`No server can answer ${what} for ${displayPath(path, service.cwd)}: ${errors.join("; ")}`);
}

/** Opens a file for its outline, which needs only its text: a library file outside every root goes to this project's server. */
function openOutline(service: Service, path: string): Promise<Located> {
	const own = service.routes(path);
	return open(service, path, (client) => client.capabilities.documentSymbolProvider, "document symbols", own.length ? own : service.routes(join(service.cwd, basename(path))));
}

async function symbolsOf(at: Located) {
	const result = await at.client.request<(DocumentSymbol | SymbolInformation)[] | null>("textDocument/documentSymbol", { textDocument: { uri: at.uri } });
	return flattenSymbols(result ?? []);
}

/** The server position the input names: line and character, line and symbol, or a symbol alone. */
async function position(at: Located, input: LspParams): Promise<Position> {
	if (input.line === undefined) {
		if (!input.symbol) throw new Error("Give line with character or symbol, or a symbol alone.");
		if (!at.client.capabilities.documentSymbolProvider) throw new Error(`${at.route.server.id} cannot list symbols; give line and character.`);
		return findSymbol(await symbolsOf(at), input.symbol).selection.start;
	}
	const line = Math.floor(input.line) - 1;
	const text = lines(at.text)[line];
	if (text === undefined) throw new Error(`Line ${input.line} is past the end of ${displayPath(at.path, "")} (${lines(at.text).length} lines).`);
	let column: number;
	if (input.symbol) {
		const [, name = input.symbol, nth = "1"] = /^(.*?)(?:#(\d+))?$/.exec(input.symbol) ?? [];
		const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const found = [...text.matchAll(new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, "gu"))][Number(nth) - 1];
		if (found?.index === undefined) throw new Error(`${name} does not occur ${nth === "1" ? "" : `${nth} times `}on line ${input.line}: ${text.trim()}`);
		column = [...text.slice(0, found.index)].length;
	} else column = Math.max(0, Math.floor(input.character ?? 1) - 1);
	return { line, character: toServerCharacter(text, column, at.client.encoding) };
}

/** `path:line:col  source line` for each location, reading each file once. */
async function renderLocations(locations: Location[], client: LspClient, cwd: string): Promise<string> {
	const texts = new Map<string, string[] | undefined>();
	const rows: string[] = [];
	for (const { uri, range } of locations.slice(0, MAX_RESULTS)) {
		if (!uri.startsWith("file:")) {
			rows.push(`${uri}:${range.start.line + 1}`);
			continue;
		}
		const path = fileURLToPath(uri);
		if (!texts.has(path)) texts.set(path, await readFile(path, "utf8").then(lines, () => undefined));
		const line = texts.get(path)?.[range.start.line] ?? "";
		rows.push(`${displayPath(path, cwd)}:${range.start.line + 1}:${toColumn(line, range.start.character, client.encoding) + 1}  ${line.trim()}`);
	}
	if (locations.length > MAX_RESULTS) rows.push(`… ${locations.length - MAX_RESULTS} more`);
	return rows.join("\n");
}

/**
 * Opens one file in each project directory under the root, once per server instance, so a server
 * that loads projects lazily (a monorepo's tsconfigs) knows the whole workspace before a search.
 */
function warmUp(at: Located): Promise<void> {
	const instance = [...instances.values()].find((i) => i.client === at.client);
	if (!instance) return Promise.resolve();
	instance.warmed ??= (async () => {
		const { server, root, languageId } = at.route;
		const markers = server.rootMarkers;
		if (markers.length === 0) return;
		const files = await exec("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).then(
			(r) => r.stdout.split("\n").filter(Boolean),
			() => [] as string[],
		);
		const projects = new Set(files.filter((f) => markers.some((m) => f === m || f.endsWith(`/${m}`))).map((f) => f.slice(0, Math.max(0, f.lastIndexOf("/")))));
		const language = server.languages.find((l) => l.languageId === languageId);
		const picks: string[] = [];
		for (const dir of projects) {
			const file = files.find((f) => (dir ? f.startsWith(`${dir}/`) : true) && language?.extensions.some((ext) => f.endsWith(ext)));
			if (file) picks.push(join(root, file));
			if (picks.length >= WARM_FILES) break;
		}
		await Promise.all(picks.map((file) => at.client.sync(file, languageId).catch(() => undefined)));
	})();
	return instance.warmed;
}

/** Source files under a directory that some server covers. */
async function filesUnder(service: Service, dir: string): Promise<string[]> {
	const listed = await exec("git", ["ls-files", "-co", "--exclude-standard"], { cwd: dir, maxBuffer: 64 * 1024 * 1024 }).then(
		(r) => r.stdout.split("\n").filter(Boolean).map((f) => join(dir, f)),
		async () =>
			(await readdir(dir, { recursive: true, withFileTypes: true }))
				.filter((e) => e.isFile() && !relative(dir, e.parentPath).split("/").includes(".git"))
				.map((e) => join(e.parentPath, e.name)),
	);
	return listed.filter((file) => service.routes(file).length > 0);
}

const SEVERITIES = { error: 1, warning: 2, info: 3, hint: 4 } as const;

async function diagnosticsOp(service: Service, targets: string[], severity: number): Promise<string> {
	const files: string[] = [];
	for (const target of targets) {
		const info = await stat(target).catch(() => undefined);
		if (!info) throw new Error(`${displayPath(target, service.cwd)} does not exist.`);
		if (info.isDirectory()) files.push(...(await filesUnder(service, target)));
		else files.push(target);
	}
	if (files.length === 0) return "No files here that a configured language server covers.";
	const checked = [...new Set(files)].slice(0, MAX_DIAGNOSTIC_FILES);
	const byFile = await reports(service, checked);
	const rows: string[] = [];
	const notes: string[] = [];
	let clean = 0;
	for (const report of byFile.values()) {
		const shown = report.findings.filter((f) => (f.diagnostic.severity ?? 1) <= severity);
		for (const finding of shown.sort((a, b) => a.diagnostic.range.start.line - b.diagnostic.range.start.line)) rows.push(renderFinding(finding, report, service.cwd));
		for (const outcome of report.outcomes)
			if (outcome.status !== "fresh") notes.push(`${displayPath(report.path, service.cwd)}: ${outcome.server} ${outcome.status === "timeout" ? "timed out" : `unavailable (${outcome.detail})`}`);
		if (report.outcomes.length === 0) notes.push(`${displayPath(report.path, service.cwd)}: no language server covers it`);
		else if (shown.length === 0 && report.outcomes.every((o) => o.status === "fresh")) clean++;
	}
	const more = files.length > checked.length ? ` Checked the first ${checked.length} of ${files.length} files; name fewer paths for the rest.` : "";
	return [`${rows.length} finding(s) in ${checked.length} file(s); ${clean} clean.${more}`, ...rows, ...notes].join("\n");
}

/** What each server is doing, for /lsp. */
export function statusText(service: Service): string {
	const rows = [...instances.values()].map((i) => {
		const client = i.client;
		const state = client?.alive ? "running" : i.starting ? "starting" : i.lastError ? `failed: ${i.lastError.split("\n")[0]}` : "stopped";
		const caps = client
			? Object.keys(client.capabilities)
					.filter((key) => key.endsWith("Provider") && (client.capabilities as Record<string, unknown>)[key])
					.map((key) => key.replace(/Provider$/, ""))
					.join(", ")
			: "";
		return [`${i.def.id} at ${i.root}: ${state}${client?.serverName ? ` (${client.serverName}, ${client.encoding})` : ""}`, ...(client ? [`  open documents: ${client.openPaths().length}`, `  capabilities: ${caps}`] : [])].join("\n");
	});
	const configured = [...service.settings.servers.values()].map((s) => `${s.id} (${s.languages.flatMap((l) => [...l.extensions, ...l.fileNames]).join(" ")})`);
	return [
		rows.length ? rows.join("\n") : "No server running; one starts on the first file of its language.",
		`Configured: ${configured.join(", ") || "none (settings.json lsp.servers)"}`,
		...(service.settings.warnings.length ? [`Settings warnings:\n- ${service.settings.warnings.join("\n- ")}`] : []),
	].join("\n");
}

/** 1-based inclusive lines of a declaration found by name, for read({ path, symbol }). */
export async function symbolLines(service: Service, path: string, symbol: string): Promise<{ start: number; end: number }> {
	const at = await openOutline(service, path);
	const found = findSymbol(await symbolsOf(at), symbol);
	return { start: found.range.start.line + 1, end: found.range.end.line + 1 };
}

export async function runLsp(service: Service, input: LspParams, resolvePath: (path: string) => string): Promise<LspOutput> {
	const path = input.path ? resolvePath(input.path) : undefined;
	const need = () => {
		if (!path) throw new Error(`${input.op} needs path.`);
		return path;
	};
	switch (input.op) {
		case "references": {
			const at = await open(service, need(), (client) => client.capabilities.referencesProvider, "references");
			const pos = await position(at, input);
			await warmUp(at);
			const found = await at.client.request<Location[] | null>("textDocument/references", { textDocument: { uri: at.uri }, position: pos, context: { includeDeclaration: true } });
			return { text: found?.length ? await renderLocations(found, at.client, service.cwd) : "No references found." };
		}
		case "symbols": {
			const at = await openOutline(service, need());
			// Locals inside functions and the fields of object literals are noise in an outline.
			const symbols: FlatSymbol[] = [];
			let hideBelow = Number.POSITIVE_INFINITY;
			for (const s of await symbolsOf(at)) {
				if (s.depth > hideBelow) continue;
				// A capitalized Zig function returns a type, and its children are that type's members.
				const type = at.route.languageId === "zig" && /^[A-Z]/.test(s.name);
				hideBelow = LEAF_KINDS.has(s.kind) && !type ? s.depth : Number.POSITIVE_INFINITY;
				symbols.push(s);
			}
			return {
				text: symbols.length
					? symbols.map((s) => `${"  ".repeat(s.depth)}${s.range.start.line + 1}-${s.range.end.line + 1} ${kindName(s.kind)} ${s.name}`).join("\n")
					: "No symbols.",
			};
		}
		case "diagnostics": {
			const targets = (input.paths?.length ? input.paths.map(resolvePath) : [path ?? service.cwd]).filter(Boolean);
			const severity = input.severity ? SEVERITIES[input.severity] : service.settings.includeHintDiagnostics ? 4 : 2;
			return { text: await diagnosticsOp(service, targets, severity) };
		}
	}
	throw new Error(`Unknown op ${String(input.op)}.`);
}
