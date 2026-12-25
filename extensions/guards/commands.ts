import { homedir } from "node:os";
import { resolve } from "node:path";
import { analyzeBashApproval } from "@oh-my-pi/pi-natives";
import { HEREDOC, split } from "../hints/rules.ts";

/** One simple command of a command line, nested ones in substitutions, loops, and functions included. */
export interface Command {
	/** Its words without quotes; a word with an expansion stays as written. */
	argv: string[];
	/** The words as one line. */
	text: string;
	/** Whether its arguments are only printed, searched, or stored, so a command they name does not run. */
	inert: boolean;
	/** The directory it runs in, when the command line settles it. */
	dir?: string;
}

/** A `git` command, past the options before its subcommand. */
export interface GitCall {
	sub: string;
	args: string[];
	dir?: string;
	/** Points at another repository with `-C`, or runs after a `cd`. */
	elsewhere: boolean;
	/** The values of `-c`. */
	config: string[];
	/** An option or subcommand of it runs text it is given, as `-c core.editor` and `grep -O` do. */
	runsText: boolean;
}

const SEARCH = new Set(["rg", "grep", "egrep", "fgrep"]);
const PRINT = new Set(["echo", "printf", "cat", "tee", "jq", "wc", "true", ":"]);
/** Commands that neither run what an earlier one printed or wrote, nor what they are given. */
const PLAIN = new Set([...SEARCH, ...PRINT, "cd", "pwd", "ls", "mkdir", "rmdir", "rm", "cp", "mv", "touch", "chmod", "test", "[", "exit", "set", "export", "sleep", "date", "head", "tail", "sort", "uniq", "diff", "git", "gh"]);
const GH_TEXT = new Set(["pr", "issue", "release", "gist", "label", "api", "run", "search"]);
/** git's options and subcommands that run a command they are given. */
const RUNS_TEXT = /^(-O|--open-files-in-pager|-x|--exec|--extcmd|--upload-pack|--receive-pack|--tree-filter|--index-filter|--msg-filter|--env-filter|--commit-filter)/;
const RUNNERS = new Set(["submodule", "bisect", "filter-branch", "alias"]);

const words = (text: string) => text.split(/\s+/).filter(Boolean);
const unassigned = (text: string) => text.replace(/^(?:[A-Za-z_]\w*\+?=\S*\s+)+(?=\S)/, "");
/** Whether the shell reads `word` as it stands. */
const literal = (word: string) => !/[$`*?"'\\{]/.test(word);
const into = (dir: string, path: string) => resolve(dir, path.replace(/^~(?=\/|$)/, homedir()));

function gitWords(argv: string[]) {
	const dirs: string[] = [];
	const config: string[] = [];
	let elsewhere = false;
	let i = 1;
	for (; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "-C") dirs.push(argv[++i] ?? "");
		else if (arg === "-c") config.push(argv[++i] ?? "");
		else if (/^--(git-dir|work-tree|namespace|exec-path|super-prefix|config-env)$/.test(arg)) {
			elsewhere = true;
			i++;
		} else if (/^--(git-dir|work-tree|namespace|exec-path|super-prefix|config-env)=/.test(arg)) elsewhere = true;
		else if (!arg.startsWith("-")) break;
	}
	return { dirs, config, elsewhere, sub: argv[i] ?? "", args: argv.slice(i + 1) };
}

/** The commands `command` runs from `cwd`, or undefined when the shell would not parse it either. */
export function commandsOf(command: string, cwd: string): Command[] | undefined {
	const whole = analyzeBashApproval(command);
	if (!whole.valid || whole.restrictionIncomplete) return undefined;
	// The parser names every command, but only a lone one keeps its words apart.
	const known = new Map<string, string[]>();
	for (const part of split(command)) {
		const argv = analyzeBashApproval(part.text.replace(/^\s*(?:(?:if|then|else|elif|while|until|do|time|!|\{)\s+)+/, "")).single?.argv;
		if (argv) known.set(argv.join(" "), argv);
	}
	const texts = whole.restrictionSegments;
	const programs = texts.map((text) => words(unassigned(text))[0] ?? "");
	const plain = programs.every((program) => PLAIN.has(program));
	const moves = programs.some((program) => ["cd", "pushd", "popd"].includes(program)) || /\bGIT_[A-Z_]+=/.test(command);
	// Only in a chain of && does a cd surely hold for what follows it.
	const dirs = new Map<string, string | undefined>();
	let at: string | undefined = /\bGIT_[A-Z_]+=/.test(command) ? undefined : cwd;
	for (const { simple, restrictionSegments } of whole.andChain ?? []) {
		// The same command on both sides of a cd has no one directory.
		for (const text of restrictionSegments) dirs.set(text, dirs.has(text) && dirs.get(text) !== at ? undefined : at);
		const [program, target, ...rest] = simple?.argv ?? [];
		if (simple ? ["cd", "pushd", "popd"].includes(program ?? "") : restrictionSegments.some((text) => /^(cd|pushd|popd)\b/.test(text)))
			at = at !== undefined && program === "cd" && target && rest.length === 0 && target !== "-" && literal(target) ? into(at, target) : undefined;
	}
	const commands = texts.flatMap((text): Command[] => {
		const bare = unassigned(text);
		// A command with an assignment or a redirection is listed once more without it.
		const short = bare !== text ? texts.find((other) => other === bare) : texts.find((other) => other !== text && known.has(other) && text.startsWith(`${other} `) && /^\d?[<>&]/.test(text.slice(other.length + 1)));
		if (short !== undefined && !/<<<|[<>]\(/.test(text)) return [];
		const argv = known.get(text) ?? words(bare);
		const program = argv[0] ?? "";
		const git = program === "git" ? gitWords(argv) : undefined;
		const inert =
			(SEARCH.has(program) && !argv.some((arg) => /^--(pre|hostname-bin)\b/.test(arg))) ||
			(program === "gh" && GH_TEXT.has(argv[1] ?? "")) ||
			(plain && PRINT.has(program));
		return [{ argv, text, inert: inert && (plain || !/<<<|[<>]\(/.test(text)), dir: git?.elsewhere ? undefined : whole.andChain ? dirs.get(text) : moves ? undefined : cwd }];
	});
	// What a heredoc feeds to a program is text only when nothing here could run it.
	if (!plain) for (const [body] of command.matchAll(HEREDOC)) commands.push({ argv: [], text: body.slice(body.indexOf("\n") + 1), inert: false });
	return commands;
}

/** `command` as a git call, if it is one. `moved` says a `cd` stands somewhere in the command line. */
export function gitCall({ argv, dir }: Command, moved = false): GitCall | undefined {
	if (argv[0] !== "git") return undefined;
	const { dirs, config, elsewhere, sub, args } = gitWords(argv);
	const target = dir === undefined || !dirs.every(literal) ? undefined : dirs.reduce(into, dir);
	return { sub, args, dir: target, elsewhere: moved || elsewhere || dirs.length > 0, config, runsText: config.length > 0 || RUNNERS.has(sub) || args.some((arg) => RUNS_TEXT.test(arg)) };
}

/** Whether `args` hold the long option `name`, which git also takes cut short to `shortest` characters. */
const option = (args: string[], name: string, shortest: number) => args.some((arg) => arg.length >= shortest && name.startsWith(arg));

/** Whether a git call rewrites history or moves the branch away from commits. */
export function rewritesHistory({ sub, args }: GitCall): boolean {
	switch (sub) {
		case "commit":
			return amends({ sub, args });
		case "rebase":
			return true;
		case "reset":
			return option(args, "--hard", 3) || option(args, "--soft", 3) || option(args, "--keep", 3) || option(args, "--merge", 4) || (!args.includes("--") && args.some((arg) => /^(HEAD|@)[~^]/.test(arg)));
		case "push":
			return args.some((arg) => /^-[a-z]*f/.test(arg) || /^--(force|mirror)/.test(arg) || /^\+\S/.test(arg));
	}
	return false;
}

export const amends = ({ sub, args }: Pick<GitCall, "sub" | "args">): boolean => sub === "commit" && option(args, "--amend", 4);

/** Whether a git call commits with signing off, or turns it off. */
export function skipsSigning({ sub, args, config }: GitCall): boolean {
	const off = (value: string) => /^(false|no|off|0)$/i.test(value);
	if (sub === "config") return args.some((arg, i) => /^commit\.gpgsign$/i.test(arg) && off(args[i + 1] ?? ""));
	return ["commit", "merge", "cherry-pick", "revert", "am"].includes(sub) && (option(args, "--no-gpg-sign", 8) || config.some((entry) => /^commit\.gpgsign=/i.test(entry) && off(entry.slice(entry.indexOf("=") + 1))));
}

/**
 * The branch a git call switches to, unless it restores files. `create` says it is a new one; `name` alone after
 * `checkout` can also be a file, which only the repository can tell.
 */
export function switchOf({ sub, args }: GitCall): { target?: string; create: boolean; maybeFile: boolean } | undefined {
	if (sub !== "switch" && sub !== "checkout") return undefined;
	const names = args.filter((arg) => !arg.startsWith("-"));
	const create = args.some((arg) => /^(-[cCbB]|--create|--force-create|--orphan)$/.test(arg));
	const stays = args.some((arg) => /^(--detach|-t|--track)/.test(arg));
	if (sub === "checkout" && !create && (args.includes("--") || args.some((arg) => /^(-p|--patch|--ours|--theirs|--pathspec-from-file)/.test(arg)) || (names.length > 1 && !stays))) return undefined;
	return { target: names[0], create, maybeFile: sub === "checkout" && !create && !stays };
}
