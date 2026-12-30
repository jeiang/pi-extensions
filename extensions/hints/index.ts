import { extname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HELPER_NAMES } from "../codemode/names.ts";
import { effectsOf } from "../workspace/effects.ts";
import { OUTLINE_CHARS, PROSE } from "../workspace/hashline.ts";
import { commandHints, type Hint, type Rule, SKILLS } from "./rules.ts";

/** Results that carry a rule's advice before it stops: a model that ignored it three times is not moved by the next. */
const SHOWINGS = 3;

/** Models that hints on their shell habits do not change: they earn as many after the first as before it. */
const UNMOVED = new Set(["claude-opus-5-6"]);

/** What the models that earn a hint on every third command are told up front: the habits behind most of those hints. */
const HABITS = `In a script, write these instead of the shell habit:
- One program per run(), never \`a && b\` or \`a; b\`: \`await settle([run("a"), run("b")])\`, or one await after the other with { check: true }.
- Files with fs.text(path), fs.rows(path, from, count), tools.grep({ pattern, path, glob }), fs.glob(pattern), and fs.ls(path), not with cat, sed -n, head, grep, rg, find, or ls.
- No pipes into head, tail, grep, sort, or wc: run(cmd, { tail: 40 }) returns the end, and (await run(cmd)).lines() is an array to filter in JS.
- run(cmd, { cwd }) instead of \`cd dir && cmd\`. stderr comes back apart as r.stderr, so no \`2>&1\`.`;

/** Globals of Node and the web that the script sandbox does not have. */
const ABSENT = new Set(["process", "require", "module", "exports", "__dirname", "__filename", "Buffer", "fetch", "URL", "URLSearchParams", "TextDecoder", "TextEncoder", "setTimeout", "setInterval", "setImmediate", "atob", "btoa", "crypto", "performance", "structuredClone", "AbortController", "Bun"]);

/**
 * Why a script failed, when its error alone does not say: `error` is the text after "Script error:", `rejected`
 * the calls that rejected before it, and `tools` the tools a script can call.
 */
export function failureHint(error: string, code: string, rejected: string[], tools: ReadonlySet<string>): string | undefined {
	const [, name = "", state = ""] = /^ReferenceError: '?([\w$]+)'? is not (defined|initialized)/.exec(error) ?? [];
	if (state === "initialized" && HELPER_NAMES.includes(name)) return `The script declares its own \`${name}\`, which hides the sandbox's \`${name}\`: rename the variable.`;
	if (state === "defined") {
		if (tools.has(name)) return `\`${name}\` is a tool, not a global: call tools.${name}({ ... }).`;
		if (ABSENT.has(name)) return `The sandbox has no Node or Web APIs, so \`${name}\` does not exist: run() runs programs, tools.* reach files and the network, sleep() waits.`;
		// A name the script declares itself is its own bug, which the error already names.
		if (!new RegExp(`\\b(const|let|var|function|class)\\b[^;=\\n]*\\b${name.replace(/\$/g, "\\$")}\\b`).test(code))
			return `Each script starts with a fresh scope, so \`${name}\` from an earlier script is gone: compute it again, or carry it with await put(key, value) and await get(key).`;
		return undefined;
	}
	if (/^InternalError: out of memory/.test(error))
		return 'The sandbox holds 256 MiB for all a script keeps, and a parsed copy counts too. Filter files of tens of MB outside it, with rg or run("bun -", { stdin: program }), or read them in ranges.';
	if (/^TypeError: /.test(error) && rejected.length > 0 && /\bsettle\(/.test(code))
		return `${rejected[0]}. settle() returns {ok:false, error} for a rejection. Check item?.ok === false before using its fields.`;
	// "at parse (native)" is JSON.parse on a command's output, not the script's own syntax.
	if (/^SyntaxError: /.test(error) && code.includes("`") && !/\bat parse \(native\)/.test(error))
		return "If a template literal in the script holds shell or file text, a backtick or ${ inside it ends the literal or starts an interpolation: escape them as \\` and \\${, or pass the text as run()'s stdin option or read it with fs.text().";
	return undefined;
}

/** Only fixed guidance enters the transcript, never the URL's credentials or query. */
export function retrievalHint(input: Record<string, unknown>, result: string, failed: boolean, tools: ReadonlySet<string>, interactive: boolean): string | undefined {
	if (input.auth) return;
	const js = /(?:requires?|enable|turn on|needs?) (?:you to enable )?javascript|javascript (?:is )?(?:disabled|required)/i.test(result.slice(0, 800));
	if (!failed && !js && !/^Extraction failed:/m.test(result)) return;
	const urls = Array.isArray(input.urls) ? input.urls : [input.url];
	for (const raw of urls) {
		if (typeof raw !== "string" || !URL.canParse(raw)) continue;
		const url = new URL(raw);
		if (!/^https?:$/.test(url.protocol)) continue;
		if (url.hostname === "developer.apple.com" && url.pathname.startsWith("/documentation/"))
			return 'For public Apple documentation, use fetch_content in mode: "raw" on https://developer.apple.com/tutorials/data/documentation/<topic>.json (the same documentation path, lowercase, without query or fragment).';
		if (tools.has("github") && (url.hostname === "raw.githubusercontent.com" || (url.hostname === "github.com" && /^\/[^/]+\/[^/]+\/(blob|raw)\//.test(url.pathname))))
			return "For GitHub source use tools.github.repo_file({ repo, ref, path }) instead of extracting the page.";
	}
	if (js && interactive && tools.has("browser")) return 'This page needs JavaScript. Use tools.browser({ op: "open", url }) and a fresh snapshot.';
	if (input.mode !== "raw" && /extract|no (?:readable )?(?:text|content)|empty (?:page|body)|readability/i.test(result))
		return 'Try fetch_content({ url, mode: "raw" }) for the response body before using a paid extractor.';
	return undefined;
}

/** What to do about a program the shell did not find; undefined when that is not why the command failed. */
export function missingProgram(exitCode: unknown, stderr: string, host: boolean): string | undefined {
	// run() has named the devshell as the cause already.
	const name = exitCode === 127 && !/^\[shell\] devshell /m.test(stderr) ? /([\w.+-]+): command not found/.exec(stderr)?.[1] : undefined;
	return name && `\`${name}\` is not on ${host ? "that host's PATH" : "this directory's PATH"}: \`nix shell nixpkgs#${name} -c ${name} …\` runs it (tools.nix.search finds a package named otherwise)${host ? "" : "; a program the repository keeps using belongs in its devshell"}.`;
}

/** What one script did, kept until its result returns. */
interface Script {
	tools: ReadonlySet<string>;
	hints: Hint[];
	/** Reminders and whole-script advice, one line each. */
	notes: string[];
	slept: boolean;
	polled: boolean;
	/** Calls that rejected, as "tools.name failed: message". */
	rejected: string[];
	/** Long code files the script read whole. */
	whole: { path: string; text: string }[];
}

const text = (content: { type: string; text?: string }[]) => content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("\n");

/** One line per distinct hint, with a count when several commands earned it. */
export function render(hints: Hint[], notes: string[] = []): string {
	const counts = new Map<string, number>();
	for (const hint of hints) counts.set(hint.text, (counts.get(hint.text) ?? 0) + 1);
	const lines = [...[...counts].map(([line, count]) => (count > 1 ? `${count} commands: ${line}` : line)), ...new Set(notes)];
	return lines.length > 0 ? `\nHints:\n${lines.map((line) => `- ${line}`).join("\n")}` : "";
}

/** Advice on wasteful tool use, appended to the result of the call that earned it. */
export default function (pi: ExtensionAPI) {
	const scripts = new Map<string, Script>();
	const reminded = new Set<string>();
	const shown = new Map<Rule | "outline", number>();
	// Compaction drops the results that carried the advice.
	pi.on("session_compact", () => shown.clear());

	/** The tools a script can call: every codemode tool, and the direct ones that are active. */
	const callable = (): ReadonlySet<string> => {
		const active = new Set(pi.getActiveTools());
		return new Set(
			pi
				.getAllTools()
				.filter((tool) => tool.exposure === "codemode" || tool.exposure === "deferred" || (tool.exposure === "direct" && active.has(tool.name)))
				.map((tool) => tool.name),
		);
	};

	/** The reminder for the first edit of a file whose skill this session has not read. */
	const reminder = (path: string, ctx: ExtensionContext): string | undefined => {
		const name = SKILLS.find(([pattern]) => pattern.test(path))?.[1];
		if (!name || reminded.has(name)) return undefined;
		const skill = pi.getCommands().find((command) => command.source === "skill" && command.name === `skill:${name}`);
		if (!skill) return undefined;
		reminded.add(name);
		// A listing shows the skill's path too, so look for its frontmatter, its /skill: block, or this reminder; system messages list every skill.
		const seen = new RegExp(`---\\\\+n(2:)?name: \\W*${name}\\b|<skill name=\\W*${name}\\b|without the ${name} skill`);
		const branch = ctx.sessionManager.getBranch();
		const since = branch.findLastIndex((entry) => entry.type === "compaction") + 1;
		const known = branch.slice(since).some((entry) => entry.type === "message" && (entry.message.role as string) !== "system" && seen.test(JSON.stringify(entry.message)));
		return known ? undefined : `This session edits ${path.split("/").at(-1)} without the ${name} skill: read ${skill.sourceInfo.path} before the next edit.`;
	};

	pi.on("before_agent_start", (event, ctx) => {
		const { sections } = event.systemPromptOptions;
		if (/^deepseek-/.test(ctx.model?.id ?? "") && pi.getActiveTools().includes("codemode")) sections.habits = HABITS;
		else delete sections.habits;
	});

	pi.on("tool_call", (event) => {
		if (event.toolName !== "codemode" || event.parentToolCallId) return;
		// A call another extension blocks never returns a result; the cap keeps those from piling up.
		if (scripts.size >= 64) scripts.delete(scripts.keys().next().value ?? "");
		scripts.set(event.toolCallId, { tools: callable(), hints: [], notes: [], slept: false, polled: false, rejected: [], whole: [] });
	});

	pi.on("tool_result", (event, ctx) => {
		const script = event.parentToolCallId ? scripts.get(event.parentToolCallId) : undefined;
		// A script in the background makes calls after its result returned; nothing can carry their hints.
		if (event.parentToolCallId && !script) return;
		const hints: Hint[] = [];
		const notes: string[] = [];
		const input = event.input;
		if (event.toolName === "fetch_content") {
			const tools = script?.tools ?? callable();
			const data = event.structuredContent;
			const urls = data && typeof data === "object" && "urls" in data ? data.urls : undefined;
			if (Array.isArray(urls)) {
				for (const page of urls) {
					if (!page || typeof page !== "object" || !("url" in page)) continue;
					const error = "error" in page && typeof page.error === "string" ? page.error : "";
					const body = "content" in page && typeof page.content === "string" ? page.content : "";
					const hint = retrievalHint({ ...input, urls: [page.url] }, error || body, !!error, tools, ctx.mode === "tui");
					if (hint && !notes.includes(hint)) notes.push(hint);
				}
			} else {
				const hint = retrievalHint(input, text(event.content), event.isError, tools, ctx.mode === "tui");
				if (hint) notes.push(hint);
			}
		}
		if (event.isError && (event.toolName === "edit" || event.toolName === "replace")) {
			const error = text(event.content).split("\n", 1)[0] ?? "";
			if (event.toolName === "edit") notes.push("tools.replace({ path, old_string, new_string }) changes one exact passage without tags or line numbers.");
			else if (/found \d+ occurrences|multiple matches|ambiguous match|more than once/i.test(error)) notes.push("Include unique surrounding text in old_string, or pass replace_all: true.");
		}

		if (event.toolName === "run" && typeof input.command === "string") {
			if (!UNMOVED.has(ctx.model?.id ?? "")) hints.push(...commandHints(input.command, { host: typeof input.host === "string" ? input.host : undefined, devshell: typeof input.devshell === "string" ? input.devshell : undefined, tools: script?.tools ?? callable() }));
			const result = (event.structuredContent ?? {}) as { exit_code?: number | null; stderr?: string };
			const why = text(event.content);
			const missing = missingProgram(result.exit_code ?? Number(/^exit (\d+):/.exec(why)?.[1]), result.stderr ?? why, Boolean(input.host));
			if (missing) notes.push(missing);
			if (script && /\bgh\s+(pr\s+(view|checks)|run\s+(list|view))\b/.test(input.command)) script.polled = true;
		}
		if (!event.isError) {
			const effect = effectsOf(event.toolName, input, ctx.cwd);
			const paths = effect.kind === "write" ? [...effect.paths, ...(typeof input.glob === "string" ? [input.glob] : [])] : [];
			for (const path of paths) {
				const note = reminder(path, ctx);
				if (note) notes.push(note);
			}
		}
		if (script) {
			script.hints.push(...hints);
			script.notes.push(...notes);
			if (event.toolName === "sleep") script.slept = true;
			const read = event.toolName === "read_text" ? (event.structuredContent as { text?: string } | undefined)?.text : undefined;
			if (read && read.length > OUTLINE_CHARS && typeof input.path === "string" && !PROSE.test(extname(input.path))) script.whole.push({ path: input.path, text: read });
			if (event.toolName === "github" && (input.op === "pr_view" || input.op === "run_list")) script.polled = true;
			// A call that returns an object resolves with it on failure too; one that returns text rejects.
			if (event.isError && event.structuredContent === undefined) script.rejected.push(`tools.${event.toolName} failed: ${text(event.content).trim().split("\n")[0]?.slice(0, 200) ?? ""}`);
			return;
		}
		if (event.toolName === "codemode") {
			const own = scripts.get(event.toolCallId);
			scripts.delete(event.toolCallId);
			if (own) {
				hints.push(...own.hints);
				notes.push(...own.notes);
				if (own.slept && own.polled && own.tools.has("github"))
					notes.push('This script polls GitHub between sleeps: tools.github.pr_watch({ pr, until: "checks" }) waits for a pull request\'s checks or its merge, and run_watch({ run }) for a run. Both fail fast and need no loop.');
				const error = /Script error:\n([\s\S]*?)(\n\n|$)/.exec(text(event.content))?.[1];
				const why = error && typeof input.code === "string" ? failureHint(error, input.code, own.rejected, own.tools) : undefined;
				if (why) notes.push(why);
				const said = text(event.content);
				// A line from further in tells a file that was printed from one the script only searched; pi cuts long output in the middle.
				const printed = own.whole.find(({ text }) => said.length > OUTLINE_CHARS && said.includes(text.slice(Math.min(text.length / 4, 8000)).split("\n").find((line) => line.trim().length > 20) ?? text));
				if (printed && (shown.get("outline") ?? 0) < SHOWINGS) {
					shown.set("outline", (shown.get("outline") ?? 0) + 1);
					notes.push(`This script returned a whole code file of ${Math.round(printed.text.length / 1000)}k characters: fs.outline("${printed.path}") shows its declarations with line numbers, and fs.rows(path, from, count) the parts you need.`);
				}
				const silent = !error && typeof input.code === "string" && /\bsettle\(/.test(input.code) ? own.rejected.filter((line) => !said.includes(line.slice(line.indexOf(" failed: ") + 9).slice(0, 60))) : [];
				if (silent.length > 0) notes.push(`${silent.slice(0, 3).join("; ")}${silent.length > 3 ? `; and ${silent.length - 3} more` : ""}. settle() turned this into { ok: false, error }, which reads as empty output.`);
			}
		}
		const fresh = hints.filter((hint) => (shown.get(hint.rule) ?? 0) < SHOWINGS);
		for (const rule of new Set(fresh.map((hint) => hint.rule))) shown.set(rule, (shown.get(rule) ?? 0) + 1);
		const block = render(fresh, notes);
		if (block) return { content: [...event.content, { type: "text", text: block }] };
	});
}
