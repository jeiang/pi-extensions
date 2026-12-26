/// <reference path="./agent-ste.d.ts" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "agent-ste/src/host/config.mjs";
import { type Engine, fileSubject, lint, newEngine, ruleNames, type Violation } from "agent-ste/src/host/lint.mjs";
import { commandsOf, gitCall } from "../guards/commands.ts";
import { HEREDOC } from "../hints/rules.ts";

/** agent-ste's rules, less those that fire on text the user accepts. A `.ste.json` or `~/.config/ste/config.json` sets others. */
const RULES: Record<string, string> = {
	"length/sentence": "off",
	"verb/passive": "off",
	"verb/perfect": "off",
	"verb/progressive": "off",
	"style/semicolon": "off",
	"style/contraction": "off",
	"style/hedge": "hard",
	"style/marketing": "hard",
};
/** Words of agent-ste's dictionary that the user accepts. */
const ACCEPTED = /not "(requir|begin|began|therefore|sufficient|attempt)/;
/** Longer files are data. */
const MAX_FILE = 300_000;

const engines = new Map<string, Engine>();
/** The rules that hold in `dir`. */
function engineFor(dir: string): Engine {
	let rules = RULES;
	try {
		rules = { ...RULES, ...loadConfig(dir, ruleNames()).rules };
	} catch {
		// `configProblem` tells the user.
	}
	const key = JSON.stringify(rules);
	const engine = engines.get(key) ?? newEngine({ rules });
	engines.set(key, engine);
	return engine;
}

/** What is wrong with the settings that hold in `dir`, if anything. */
export function configProblem(dir: string): string | undefined {
	try {
		loadConfig(dir, ruleNames());
		return undefined;
	} catch (error) {
		return (error as Error).message;
	}
}

/** The faults of `text` under the rules that hold in `dir`. */
export const textFaults = (text: string, dir: string): Violation[] => lint(engineFor(dir), text).filter(({ message }) => !ACCEPTED.test(message));

/** The faults on the added lines, given as `[lineNumber, text]` pairs, of the prose in `file`. */
export function fileFaults(file: string, dir: string, added: [number, string][]): Violation[] {
	let content: string;
	try {
		content = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	if (content.length > MAX_FILE) return [];
	const lines = content.split("\n");
	const own = new Set(added.flatMap(([line, text]) => (lines[line - 1] === text ? [line] : [])));
	const prose = own.size > 0 && fileSubject(file, content);
	return prose ? textFaults(prose.text, dir).filter(({ line }) => own.has(line)) : [];
}

/** The messages of the commits that `command` makes from `cwd`: from `-m`, a file, a heredoc, or its standard input. */
export function commitMessages(command: string, stdin: string | undefined, cwd: string): string[] {
	// Another command's heredoc, as in `cat > notes.md <<EOF`, is no message.
	const heredocs = [...command.matchAll(HEREDOC)]
		.filter(({ index }) => /\bgit\b[^;&|\n]*\bcommit\b[^;&|\n]*$/.test(command.slice(0, index).replaceAll("\\\n", " ")))
		.map(([body]) => body.split("\n").slice(1, -1).join("\n"))
		.join("\n\n");
	const read = (dir: string, file: string) => {
		if (file === "-") return heredocs || (stdin ?? "");
		// A file that the command names twice is one it writes first, so what it holds now is not the message.
		if (!file || command.split(file).length > 2) return "";
		try {
			return readFileSync(resolve(dir, file), "utf8");
		} catch {
			return "";
		}
	};
	const messages = (commandsOf(command, cwd) ?? []).flatMap((entry) => {
		const call = gitCall(entry);
		if (call?.sub !== "commit") return [];
		const parts = call.args.flatMap((arg, i) => {
			const [, short, long, glued] = /^(?:-[a-ln-zA-EG-Z]*([mF])|--(message|file)(?==|$))=?(.*)$/s.exec(arg) ?? [];
			if (!short && !long) return [];
			const value = glued || (call.args[i + 1] ?? "");
			if (short === "F" || long === "file") return [read(call.dir ?? cwd, value)];
			// The parser leaves `"$(cat <<'EOF'` as written.
			return [/^"?\$\(cat/.test(value) ? heredocs : value];
		});
		return parts.join("\n\n").trim() || [];
	});
	// The parser lists a command with a redirection twice.
	return [...new Set(messages)];
}
