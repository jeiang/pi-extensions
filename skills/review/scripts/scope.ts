// Scope for the review scripts: every project, or the project of one directory.
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The main checkout of the repository `dir` is in, or `dir` itself when it is in none. */
export function projectRoot(dir: string): string {
	const start = resolve(dir);
	for (let at = start; ; at = dirname(at)) {
		const git = join(at, ".git");
		const found = statSync(git, { throwIfNoEntry: false });
		if (found) {
			if (!found.isFile()) return at;
			const match = /^gitdir: (.+?)\/\.git\/worktrees\//.exec(readFileSync(git, "utf8"));
			return match ? resolve(at, match[1]!) : at;
		}
		if (dirname(at) === at) return start;
	}
}

/** The directory name pi gives a session started in `dir`. */
export const sessionDirName = (dir: string) => `--${resolve(dir).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;

export interface Scope {
	/** The main checkout or folder a scoped review covers; undefined covers every project. */
	root?: string;
	/** The arguments that were not scope flags. */
	rest: string[];
}

/** `--here` limits to the project of the current directory, `--project <dir>` to another's; `--all` or none covers every project. */
export function scopeOf(args: string[], usage: () => never): Scope {
	let root: string | undefined;
	const rest: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--here") root = projectRoot(process.cwd());
		else if (arg === "--all") root = undefined;
		else if (arg === "--project" || arg.startsWith("--project=")) {
			const dir = arg === "--project" ? args[++i] : arg.slice("--project=".length);
			if (!dir || dir.startsWith("--")) usage();
			root = projectRoot(dir);
		} else rest.push(arg);
	}
	return { root, rest };
}

/** Whether `dir` belongs to the scope. */
export const inScope = (root: string | undefined, dir: string) => root === undefined || projectRoot(dir) === root;
