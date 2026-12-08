import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HELPER_NAMES } from "../codemode/names.ts";
import { effectsOf } from "../workspace/effects.ts";
import { commandHints, type Hint } from "./rules.ts";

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
	if (/^TypeError: /.test(error) && rejected.length > 0 && /\bsettle\(/.test(code))
		return `${rejected[0]}. settle() returned that failure as the string "Error: ...", and reading a field of the string threw this TypeError: test typeof item === "string" before using an item.`;
	// "at parse (native)" is JSON.parse on a command's output, not the script's own syntax.
	if (/^SyntaxError: /.test(error) && code.includes("`") && !/\bat parse \(native\)/.test(error))
		return "If a template literal in the script holds shell or file text, a backtick or ${ inside it ends the literal or starts an interpolation: escape them as \\` and \\${, or pass the text as run()'s stdin option or read it with fs.text().";
	return undefined;
}

/** Files a skill covers, and the skill to read before editing them. */
const SKILLS: [RegExp, string][] = [
	[/\.zig$|(^|\/)build\.zig\.zon$/, "zig"],
	[/\.nix$|(^|\/)flake\.lock$/, "nixos-change-validation"],
	[/(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/, "gha-security-review"],
	[/\.(svelte|css|html|tsx|astro)$/, "modern-web-guidance"],
];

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
		// A read, a /skill: expansion, and this reminder all leave the skill's path in the transcript; system messages list every skill.
		const branch = ctx.sessionManager.getBranch();
		const since = branch.findLastIndex((entry) => entry.type === "compaction") + 1;
		const known = branch.slice(since).some((entry) => entry.type === "message" && (entry.message.role as string) !== "system" && JSON.stringify(entry.message).includes(`${name}/SKILL.md`));
		return known ? undefined : `This session edits ${path.split("/").at(-1)} without the ${name} skill: read ${skill.sourceInfo.path} before the next edit.`;
	};

	pi.on("tool_call", (event) => {
		if (event.toolName !== "codemode" || event.parentToolCallId) return;
		// A call another extension blocks never returns a result; the cap keeps those from piling up.
		if (scripts.size >= 64) scripts.delete(scripts.keys().next().value ?? "");
		scripts.set(event.toolCallId, { tools: callable(), hints: [], notes: [], slept: false, polled: false, rejected: [] });
	});

	pi.on("tool_result", (event, ctx) => {
		const script = event.parentToolCallId ? scripts.get(event.parentToolCallId) : undefined;
		// A script in the background makes calls after its result returned; nothing can carry their hints.
		if (event.parentToolCallId && !script) return;
		const hints: Hint[] = [];
		const notes: string[] = [];
		const input = event.input;
		if (event.toolName === "run" && typeof input.command === "string") {
			hints.push(...commandHints(input.command, { host: typeof input.host === "string" ? input.host : undefined, tools: script?.tools ?? callable() }));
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
			}
		}
		const block = render(hints, notes);
		if (block) return { content: [...event.content, { type: "text", text: block }] };
	});
}
