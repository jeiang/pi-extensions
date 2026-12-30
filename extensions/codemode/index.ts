import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { createCodemodeExtension, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { readableArgs, readableJson } from "../workspace/readable.ts";
import { inBackground, registerInterrupt, untilInterrupt } from "../workspace/interrupt.ts";
import { scratchDir, tmpDir } from "../scratch/index.ts";
import { sessionDir } from "../workspace/cwd.ts";
import { onCompletion, registerJob, runScript, trackJob, trackedJobs, workerStatus, type Task } from "../workspace/jobs.ts";
import { HELPER_NAMES } from "./names.ts";
import { doing, type Script, trackScripts } from "./waiting.ts";
import { registerWakeRenderer, sendWake } from "../workspace/wake.ts";

/** A script with no `timeout_ms` gets this deadline; the runner kills it, so a stuck script cannot hold a worker. */
const DEFAULT_TIMEOUT_MS = 15 * 60_000;
/** The deadline of a script that waits or runs in the background: past pr_watch's hour, so the wait's own timeout returns its result before the script dies. */
const WAIT_TIMEOUT_MS = 65 * 60_000;
/** pi's default of two workers lets background scripts that wait on long jobs starve the foreground. */
const WORKERS = "5";
/** A call that waits on CI, a job, or a child. */
const WAITS = /\b(pr_watch|run_watch)\b|\bgithub\.ship\b|\bop:\s*["']ship["']|\.wait\(|["']wait["']|\btools\.subagent\b|\buntil:\s*["']exit["']/;

/**
 * Helpers every script gets. One line each, so the script's own line numbers do not move.
 * `SPILL` is the session's spill directory, `SCRATCH` its scratch directory and `TMP` its temp directory, filled in per call.
 */
function prelude(spill: string, scratch: string, tmp: string): string {
	return [
		`const SPILL = ${JSON.stringify(spill)}; const SCRATCH = ${JSON.stringify(scratch)}; const TMP = ${JSON.stringify(tmp)};`,
		"const parse = (text) => { const s = String(text ?? ''); const at = Math.min(...[s.indexOf('{'), s.indexOf('[')].filter((n) => n >= 0)); if (at < 0) throw new Error(`no JSON in: ${s.slice(0, 200)}`); return JSON.parse(s.slice(at)); };",
		"const handle = (r) => { r.json = () => parse(r.output); r.jsonErr = () => parse(r.stderr); r.lines = () => lines(r.output); if (r.job && r.status === 'running') { r.wait = (o = {}) => tools.job({ action: 'wait', job: r.job, ...o }).then(handle); r.read = (o = {}) => tools.job({ action: 'read', job: r.job, ...o }); r.write = (input) => tools.job({ action: 'write', job: r.job, input }); r.kill = () => tools.job({ action: 'kill', job: r.job }); } return r; };",
		"const run = (command, o = {}) => { const p = tools.run({ command, ...o }).then(handle); p.json = () => p.then((r) => r.json()); p.jsonErr = () => p.then((r) => r.jsonErr()); p.text = () => p.then((r) => r.output); p.lines = () => p.then((r) => r.lines()); return p; };",
		"const settle = async (list) => (await Promise.allSettled(list)).map((x) => { if (x.status === 'fulfilled') return x.value; const error = String(x.reason?.message ?? x.reason); return Object.assign(Object.create({ output: '', stderr: error, text: '', lines: [], exit_code: null }), { ok: false, error }); });",
		"const sleep = (seconds) => tools.sleep({ seconds });",
		"const poll = async (fn, { every = 15, timeout = 600 } = {}) => { const end = Date.now() + timeout * 1000; const expired = new Error(`poll timed out after ${timeout}s`); const token = `poll:${Date.now()}:${Math.random().toString(36).slice(2)}`; let stopped = false; const deadline = (async () => { while (!stopped && Date.now() < end) await tools.sleep({ seconds: Math.min(300, Math.ceil((end - Date.now()) / 1000)), token }); return expired; })(); try { for (;;) { const v = await Promise.race([fn(), deadline]); if (v === expired) throw expired; if (v) return v; if (Date.now() + every * 1000 > end) throw expired; await sleep(every); } } finally { stopped = true; await tools.sleep({ cancel: token }).catch(() => {}); await deadline.catch(() => {}); } };",
		"const mapLimit = async (items, n, fn) => { const out = new Array(items.length); let next = 0; await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } })); return out; };",
		"const fs = { text: async (path) => (tools.read_text ? (await tools.read_text({ path })).text : String(await tools.read({ path }))), rows: async (path, from = 1, count = 200) => String(await tools.read({ path, ranges: [{ start: from, end: from + count - 1 }] })), write: \"write\" in tools ? async (path, content) => await tools.write({ path, content }) : async () => { throw new Error(\"This child is read-only: fs.write is unavailable.\"); }, outline: async (path) => String(await tools.read({ path, outline: true })), glob: async (pattern) => (await tools.find({ pattern })).paths, ls: async (path = '.') => { const r = await tools.ls({ path }); if (r && r.notice) throw new Error(\"fs.ls(\" + path + \") was cut: \" + r.notice + \". List a narrower directory or use tools.find({ path, pattern: '*' }).paths.\"); return r.entries; } };",
		"const lines = (text) => String(text).replace(/\\n$/, '').split('\\n');",
		"const page = (text, from = 1, count = 200) => { const rows = lines(text); const start = Math.max(0, from - 1); const shown = rows.slice(start, start + count).join('\\n'); return rows.length > start + count ? `${shown}\\n[${rows.length - start - count} more lines]` : shown; };",
		"const count = (items, key = (x) => x) => { const m = new Map(); for (const x of items) { const k = key(x); m.set(k, (m.get(k) ?? 0) + 1); } return [...m].sort((a, b) => b[1] - a[1]); };",
		"const unique = (items) => [...new Set(items)];",
		"const sum = (items, key = (x) => x) => items.reduce((a, x) => a + Number(key(x) ?? 0), 0);",
		"const median = (items) => { const s = [...items].map(Number).sort((a, b) => a - b); return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : NaN; };",
		"const p95 = (items) => { const s = [...items].map(Number).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] : NaN; };",
		"const put = ((next) => async (key, value) => {",
		"if (value === undefined) return store(key, undefined);",
		"const text = JSON.stringify(value); if (text === undefined) throw new TypeError('put expects a JSON value');",
		"if (text.length <= 65536) { try { store(key, value); return key; } catch (error) { if (!SPILL || !String(error?.message).startsWith('store is full')) throw error; } }",
		"if (!SPILL) throw new Error(`${key} is ${text.length} characters and this session is unsaved, so put() has nowhere to spill it. Keep it under 65536 characters or save the session.`);",
		"if (!('write' in tools)) throw new Error(`${key} is ${text.length} characters and this child is read-only, so put() cannot spill it to a file. Keep it in variables or return only what you need.`);",
		"const path = `${SPILL}/" + randomUUID() + "-${next++}.json`; await tools.write({ path, content: text });",
		"try { store(key, { spill: path }); } catch (error) { if (!String(error?.message).startsWith('store is full')) throw error; throw new Error('No room for the spill reference. The store holds at most 1048576 characters of JSON in all keys (262144 per value). Free keys with await put(key, undefined), then retry.'); }",
		"return path; })(0);",
		"const get = async (key) => { const v = load(key); return v && typeof v === 'object' && SPILL && typeof v.spill === 'string' && v.spill.startsWith(SPILL + '/') && Object.keys(v).length === 1 ? JSON.parse(await fs.text(v.spill)) : v; };",
	].join(" ");
}

/** The helper docs; `callable` names the tools this session can reach, so the guideline names only those. */
function helpers(callable: string[]): string {
	const covered = ["github", "nix"].filter((name) => callable.includes(name));
	return `Helpers defined in every script:
- run(cmd, opts) → { output, stderr, exit_code, status, log, truncated, wall_time_seconds }, even on nonzero exit. check: true rejects on failure, and when the command still runs at the end of the wait. Chain .json(), .jsonErr(), .text() or .lines(). Options include cwd, host, timeout (seconds), tail and stdin. tools.run takes { command, ...opts }.
- A command still running after wait_seconds (default 120), on a wait_on match, after idle_seconds without output, or at once with background: true returns a handle { job, status: "running", output }; until: "exit" waits for the end however long it takes. handle.wait({ wait_on, wait_seconds, idle_seconds, until }), read(), write(text) (start it with interactive: true), kill(). tools.job reaches the same jobs, background subagents, and scripts; you are woken when one exits. tools.transfer copies files to or from a host.
- fs, each awaited: text(path) → raw file text; rows(path, from = 1, count = 200) → numbered window; outline(path) → a code file's declarations with their line numbers, bodies left out: start there with a long file, then rows() for the parts you need;${callable.includes("write") ? " write(path, content);" : ""} glob(pattern); ls(path) → names; throws if the listing was cut (use find or a narrower directory).
- Text: lines(text) · page(text, from, count) · count(items, key?) → sorted [value, n] · unique · sum · median · p95.
- Fresh scope each script. Use await put(key, value) / await get(key) for JSON across scripts. ${callable.includes("write") ? "Large values spill automatically in saved sessions." : "Large values over 64 KiB cannot spill in this read-only child; keep them in variables."} Failed scripts commit nothing to this store. await put(key, undefined) deletes a key. The store holds at most 1048576 characters of JSON in all keys (262144 per value).${callable.includes("write") ? "\n- SCRATCH: the path of this session's own directory, for notes that must outlive the context: facts from a large codebase, decisions, work for a later agent. Keep generated artifacts, downloads, builds, and bulk data out of it; put those in TMP, this session's temp directory. Both lie outside the working tree, so nothing there reaches a commit; SCRATCH is deleted a week after the session's last use, TMP a day." : ""}
- tools.<tool>.<op>(args) calls a tool that takes an op or action: tools.github.pr_view({ pr: "12" }) is tools.github({ op: "pr_view", pr: "12" }).
- settle(promises) → successful values unchanged; rejected calls become {ok:false, error}, whose output, text, and lines read as empty and stderr as the error. Check exit_code or status for operational failures. mapLimit(items, n, fn). sleep(s). poll(fn, { every = 15, timeout = 600 }).
- The sandbox declares ${HELPER_NAMES.slice(0, -1).join(", ")}, and ${HELPER_NAMES.at(-1)}: never declare a variable with one of those names, or a destructuring like [data, tools] fails with "tools is not initialized".
A script with no \`timeout_ms\` is killed at ${DEFAULT_TIMEOUT_MS / 60_000} minutes, or at ${WAIT_TIMEOUT_MS / 60_000} when it runs in the background or calls github.ship, pr_watch, run_watch, a job wait, a run until exit, or a subagent; set another on the first line with \`// @options: {"timeout_ms": N}\`. A deadline counts wall-clock time, including waiting for a worker and Mac sleep; Wall time counts active time.
A line \`// @background\` at the top, before or after the options, runs the whole script in the background: the call returns at once and you are woken with its output. A script without its own \`timeout_ms\` that has only waited for 30 seconds (sleep, job waits, a run until exit, CI watches, a subagent) moves there by itself. One of ${workerStatus().limit} workers is reserved for foreground work; excess background scripts are refused. For CI use the watch’s background: true instead.

The script is the program; a command runs one external program:
- One program per run(). Independent commands go in separate calls under settle(), so each keeps its own exit code and output and one failure does not hide the rest.
- Filter, count, sort, and join in JS, not with \`;\` chains or pipes into head, tail, grep, sort, awk, or jq. For a --json command, reach for run(cmd).json().
- Keep intermediate results in variables, or in put()/get() across scripts.
${covered.length ? `- Declared tools work here too. Use ${covered.map((name) => `tools.${name}`).join(" and ")} instead of the ${covered.map((name) => (name === "github" ? "gh" : name)).join(" and ")} commands they cover.\n` : ""}- Return only what you need to see.`;
}

const GUIDELINE =
	"Run commands through codemode and write the work as a JS program: one external program per run(), independent commands in parallel with settle(), output filtered and joined in JS instead of pipes, `;` chains, or /tmp files.";

interface Schema {
	properties?: Record<string, { const?: unknown; enum?: unknown[]; anyOf?: { const?: unknown }[] }>;
}

/**
 * One line that gives each tool taking an `op` or `action` a method per value, so a script writes
 * tools.github.pr_view(args) for tools.github({ op: "pr_view", ...args }).
 */
export function opMethods(list: { name: string; parameters?: unknown }[]): string {
	const identifier = /^[A-Za-z_$][\w$]*$/;
	return list
		.flatMap(({ name, parameters }) => {
			const properties = (parameters as Schema | undefined)?.properties ?? {};
			const key = ["op", "action"].find((candidate) => candidate in properties);
			if (!key) return [];
			const field = properties[key];
			const values = [...(field?.enum ?? []), ...(field?.anyOf ?? []).map((option) => option.const)].filter((v): v is string => typeof v === "string" && identifier.test(v));
			const id = name.replace(/[^\w$]/g, "_");
			if (values.length === 0 || !identifier.test(id)) return [];
			const methods = values.map((value) => `tools.${id}.${value} = (a = {}) => tools.${id}({ ...a, ${key}: ${JSON.stringify(value)} });`).join(" ");
			return [`if ("${id}" in tools) { ${methods} }`];
		})
		.join(" ");
}

const optionsLine = (code: string) => /^[ \t]*\/\/ @options:[^\n]*/.exec(code)?.[0] ?? "";

/**
 * The script without the blank lines some models put above it, which hide its options from pi, and without its
 * `// @background` line, which may stand before or after the options. `removed` counts the lines taken off.
 */
export function scriptHead(source: string): { code: string; background: boolean; removed: number } {
	const trimmed = source.replace(/^(?:[ \t\r]*\n)+/, "");
	const code = trimmed.replace(/^([ \t]*\/\/ @options:[^\n]*\n)?[ \t]*\/\/ @background[^\n]*(?:\n|$)/, "$1");
	return { code, background: code !== trimmed, removed: source.split("\n").length - code.split("\n").length };
}

/** The script with one options line carrying the default deadline, and the prelude around it. */
export function withPrelude(code: string, spill = "", methods = "", scratch = "", tmp = "", background = false): string {
	const line = optionsLine(code);
	const body = code.slice(line.length).replace(/^\n/, "");
	const fields = optionsFields(line);
	const options = fields && !("timeout_ms" in fields) ? `// @options: ${JSON.stringify({ ...fields, timeout_ms: background || WAITS.test(body) ? WAIT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS })}` : line;
	return `${options ? `${options}\n` : ""}${prelude(spill, scratch, tmp)} ${methods} {${body}\n}`;
}

/** `text` with a failed script's line numbers as the model wrote them: `scriptHead` takes lines off the top, and `withPrelude` puts its own options line above a script without one. */
const ownLines = (text: string, code: string, removed: number) => text.replace(/\bcodemode\.js:(\d+)/g, (_all, line) => `codemode.js:${Math.max(1, Number(line) + removed - (optionsLine(code) ? 0 : 1))}`);

/** `text` with pi's list of the calls a failed script made as one count per call and outcome: a script can make thousands. */
export const countCalls = (text: string) =>
	text.replace(/^(Tool calls made before the failure \(they are not undone\): )(.+)$/m, (_all, head: string, list: string) => {
		const counts = new Map<string, number>();
		for (const call of list.split(", ")) counts.set(call, (counts.get(call) ?? 0) + 1);
		return head + [...counts].map(([call, count]) => (count > 1 ? `${count} × ${call}` : call)).join(", ");
	});

/** The fields of an options line, or undefined when it is absent or not the object pi parses; pi reports that error itself. */
function optionsFields(line: string): Record<string, unknown> | undefined {
	if (!line) return {};
	try {
		const value: unknown = JSON.parse(line.slice(line.indexOf(":") + 1).trim());
		return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/** A base64 image part in a script's result: the model cannot use it as text, and it costs the whole context window. */
const IMAGE_DATA = /("type"\s*:\s*"image"[^{}]*?"data"\s*:\s*")[A-Za-z0-9+/=]{512,}(")/g;
export const elideImages = (text: string) => text.replace(IMAGE_DATA, "$1[image data omitted: call image(block) with the block to show it]$2");

/** The session's spill directory for values too big for the transcript, or "" when the session is unsaved. */
function spillDir(ctx: { sessionManager: { getSessionFile(): string | undefined } }): string {
	const file = ctx.sessionManager.getSessionFile();
	return file ? `${file.replace(/\.jsonl$/, "")}/spill` : "";
}

interface KeptScript {
	id: string;
	label: string;
	cwd: string;
	started: number;
}

const keptScriptsFile = (file: string | undefined) => (file ? `${file.replace(/\.jsonl$/, "")}/logs/background-scripts.json` : undefined);

function readKeptScripts(file: string | undefined): KeptScript[] {
	if (!file) return [];
	try {
		return JSON.parse(readFileSync(file, "utf8")) as KeptScript[];
	} catch {
		return [];
	}
}

function writeKeptScripts(file: string | undefined, kept: KeptScript[]) {
	if (!file) return;
	try {
		if (kept.length === 0 && !existsSync(file)) return;
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(kept));
	} catch {
		// Losing the marker only loses the notice after a restart.
	}
}

/** Script output with each JSON item, between the `==> text N/M <==` headers, shown as a tree. */
export function readableOutput(text: string): string {
	return text
		.split(/(?=^==> text \d+\/\d+ <==$|^<console_output>$)/m)
		.map((part) => {
			const head = /^==> text \d+\/\d+ <==\n/.exec(part)?.[0] ?? "";
			const body = part.slice(head.length).trimEnd();
			const shown = readableJson(body);
			return shown === undefined ? part : `${head}${shown}${part.slice(head.length + body.length)}`;
		})
		.join("");
}

/** Captures the built-in codemode tool and re-registers it with the helpers and a guideline about writing programs. */
export default function (pi: ExtensionAPI) {
	// pi reads it on every call, so an explicit setting still wins.
	process.env.PI_CODEMODE_MAX_WORKERS ??= WORKERS;
	let builtin: ToolDefinition | undefined;
	const capture = new Proxy(pi, {
		get(target, key) {
			if (key === "registerTool") return (definition: ToolDefinition) => (builtin = definition);
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	createCodemodeExtension()(capture);
	if (!builtin) throw new Error("codemode: the built-in extension registered no tool; check it against this wrapper after a pi update.");
	const original = builtin;
	const scripts = trackScripts(pi);
	const description = original.description.replace("`store(key, value)`/`load(key)` across calls, ", "");
	pi.registerTool({
		...original,
		promptGuidelines: [GUIDELINE],
		prepareLoadout: original.prepareLoadout
			? (loadout) => {
					// A codemode tool activated by name, as a subagent's --tools list does, stays callable and is listed in the codemode section, not declared.
					// Where the model has only scripts, neither is a deferred tool that is active because pi's defaults name it.
					const only = pi.getSettings().codemode?.mode === "only";
					const scriptOnly = loadout.declared.map((tool) => tool.name).filter((name) => loadout.getExposure(name) === "codemode" || (only && loadout.getExposure(name) === "deferred"));
					const result = original.prepareLoadout?.(loadout);
					return {
						...result,
						descriptions: { ...result?.descriptions, [original.name]: `${description}\n\n${helpers(loadout.callable.map((tool) => tool.name))}` },
						hiddenDeclarations: [...new Set([...(result?.hiddenDeclarations ?? []), ...scriptOnly])],
					};
				}
			: undefined,
		renderResult: original.renderResult
			? (result, options, theme, context) => {
					// Nested errors keep the command's ANSI codes, which reset the tool row's background.
					const details = result.details as { calls?: { args: string; error?: string }[] } | undefined;
					const calls = details?.calls?.map((call) => ({ ...call, args: readableArgs(call.args), ...(call.error ? { error: stripVTControlCharacters(call.error) } : {}) }));
					const content = result.content.map((part) => (part.type === "text" ? { ...part, text: readableOutput(part.text) } : part));
					return original.renderResult!({ ...result, content, ...(calls ? { details: { ...details, calls } } : {}) }, options, theme, context);
				}
			: undefined,
		execute: async (id, params: { code: string }, signal, onUpdate, ctx) => {
			const owner = ctx.sessionManager.getSessionId();
			const { code, background, removed } = scriptHead(params.code);
			const beforeJobs = new Set(trackedJobs(owner).filter((job) => job.status === "running").map((job) => job.id));
			const noteLeft = (result: Awaited<ReturnType<typeof original.execute>>) => {
				if (!result.isError) return result;
				const left = trackedJobs(owner).filter((job) => job.id !== id && job.status === "running" && !beforeJobs.has(job.id));
				if (left.length === 0) return result;
				const names = left.map((job) => `${job.id} (${job.label})`).join(", ");
				return { ...result, content: [...result.content, { type: "text" as const, text: `Still running after this failed script: ${names}. Use job.status or tools.job({ action: "kill", job: "${left[0]!.id}" }) to stop them.` }] };
			};
			// A script that returns a read image part would inline its base64 into the result; the note keeps the tokens for the work.
			const shown = (result: Awaited<ReturnType<typeof original.execute>>) => result.content.map((part) => (part.type === "text" ? { ...part, text: elideImages(result.isError ? countCalls(ownLines(part.text, code, removed)) : part.text) } : part));
			const outputOf = (result: Awaited<ReturnType<typeof original.execute>>) => shown(result).map((part) => (part.type === "text" ? part.text : "")).join("");
			const cwd = sessionDir(ctx);
			const report = (running: ReturnType<typeof original.execute>, script: Script, kill: () => void) => {
				const job = trackJob(owner, id, "script", `script: ${doing(script)}`, cwd, running.then((result) => ({ text: outputOf(result), failed: Boolean(result.isError) })), kill);
				job.started = script.started;
				script.job = job;
				const marker = keptScriptsFile(ctx.sessionManager.getSessionFile());
				if (marker) {
					writeKeptScripts(marker, [...readKeptScripts(marker).filter((entry) => entry.id !== id), { id, label: job.label, cwd, started: job.started }]);
					void job.done.then(() => {
						if (!shutdown.signal.aborted) writeKeptScripts(marker, readKeptScripts(marker).filter((entry) => entry.id !== id));
					});
				}
				onCompletion(job, () => {
					if (!shutdown.signal.aborted) sendWake(pi, "codemode-background", `Background script ${id} ${job.status === "done" ? "finished" : "failed"}:\n${job.result}`, { error: job.status !== "done" });
				});
			};
			const spill = spillDir(ctx);
			const methods = opMethods(pi.getAllTools());
			const scratch = scratchDir(ctx.sessionManager.getSessionFile(), owner);
			const tmp = tmpDir(ctx.sessionManager.getSessionFile(), owner);
			if (/\bSCRATCH\b/.test(code)) mkdirSync(scratch, { recursive: true });
			if (/\bTMP\b/.test(code)) mkdirSync(tmp, { recursive: true });
			if (!background) {
				const interrupted = new AbortController();
				// A script moved to the background outlives its tool call, so only session shutdown or a job kill cancels it then.
				let script: Script | undefined;
				let unwatch: (() => void) | undefined;
				let waited: string | undefined;
				const outcome = await untilInterrupt(id, signal, (own, attached, detach) => {
					const running = runScript(false, async () => noteLeft(await original.execute(id, { code: withPrelude(code, spill, methods, scratch, tmp) }, AbortSignal.any([own, interrupted.signal, shutdown.signal]), (update) => {
						if (attached()) onUpdate?.(update);
					}, ctx)));
					const tracked = scripts.track(id, running);
					script = tracked;
					// A script that sets its own deadline means to wait that long.
					const deadline = "timeout_ms" in (optionsFields(optionsLine(code)) ?? {});
					unwatch = scripts.watch(id, tracked, ctx, deadline ? undefined : () => {
						waited = doing(tracked);
						detach();
					});
					return running;
				}).finally(() => unwatch?.());
				if ("value" in outcome) return { ...outcome.value, content: shown(outcome.value) };
				report(outcome.background, script!, () => interrupted.abort());
				const why = waited
					? `Script ${id} has only waited for 30 seconds, now on ${waited}. It moved to the background and carries on; you are woken with its result. Do work that does not depend on it, or say what you are waiting for and end your turn. Do not poll it or start it again.`
					: `The user interrupted; script ${id} moved to the background and you are woken with its result.`;
				return { content: [{ type: "text", text: why }], details: undefined, structuredContent: { job: id, status: "running" } };
			}
			// A background script outlives its tool call, so only session shutdown or a job kill cancels it.
			const own = new AbortController();
			const script = runScript(true, async () => noteLeft(await original.execute(id, { code: withPrelude(code, spill, methods, scratch, tmp, true) }, AbortSignal.any([own.signal, shutdown.signal]), undefined, ctx)));
			inBackground(id, script);
			report(script, scripts.track(id, script), () => own.abort());
			return { content: [{ type: "text", text: `Started script ${id} in the background; you are woken with its result, or job waits on it as ${id}.` }], details: undefined, structuredContent: { job: id, status: "running" } };
		},
	});
	const shutdown = new AbortController();
	pi.on("session_shutdown", () => shutdown.abort());
	pi.on("session_start", (_event, ctx) => {
		const owner = ctx.sessionManager.getSessionId();
		const file = keptScriptsFile(ctx.sessionManager.getSessionFile());
		if (!file || !existsSync(file)) return;
		const kept = readKeptScripts(file);
		writeKeptScripts(file, []);
		for (const record of kept) {
			if (trackedJobs(owner).some((job) => job.id === record.id)) continue;
			const job: Task = { owner, id: record.id, kind: "script", label: record.label, cwd: record.cwd, started: record.started, ended: Date.now(), status: "lost", done: Promise.resolve(), background: true, claimed: true, result: "Lost when the previous pi process ended." };
			registerJob(job);
		}
	});
	// Anthropic's OAuth path shows past calls as Claude Code names (read as Read) but maps a reply back only onto declared tools, and "only" mode declares no direct tool.
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		const active = pi.getActiveTools();
		let renamed = false;
		const content = event.message.content.map((part) => {
			if (part.type !== "toolCall" || active.includes(part.name)) return part;
			const matches = active.filter((name) => name.toLowerCase() === part.name.toLowerCase());
			if (matches.length !== 1) return part;
			renamed = true;
			return { ...part, name: matches[0]! };
		});
		if (renamed) return { message: { ...event.message, content } };
	});
	registerInterrupt(pi);
	registerWakeRenderer(pi, "codemode-background", readableOutput);
}
