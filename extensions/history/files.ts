import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { agentDir } from "../workspace/agent.ts";

export const historyDir = (...path: string[]) => join(agentDir(), "history", ...path);

/** The name of the repository `dir` is in, which for a linked worktree is that of its main checkout; without one, the directory's own. */
export function repositoryOf(dir: string): string {
	for (let at = dir; at !== dirname(at); at = dirname(at)) {
		const git = join(at, ".git");
		const found = statSync(git, { throwIfNoEntry: false });
		if (found) return basename((found.isFile() && /^gitdir: (.*)\/\.git\/worktrees\//.exec(readFileSync(git, "utf8"))?.[1]) || at);
	}
	return basename(dir) || "root";
}

/** Every digest, or those of one repository, by path. */
export function digests(repository?: string): string[] {
	const list = (dir: string) => {
		try {
			return readdirSync(dir);
		} catch {
			// No session has written one yet.
			return [];
		}
	};
	return (repository === undefined ? list(historyDir()) : [repository]).flatMap((name) => list(historyDir(name)).filter((file) => file.endsWith(".md")).map((file) => historyDir(name, file)));
}

/** The digest of the session `id`, which its name ends with. */
export const digestFor = (id: string): string | undefined => digests().find((path) => path.endsWith(`-${id.slice(-6)}.md`));

/** A digest's first lines, `- Key: value` each, which other code reads back. */
export interface Head {
	Repository: string;
	When: string;
	Outcome?: string;
	"Cost at list price"?: string;
	Harness?: string;
	Branches?: string;
	Continues?: string;
	Session: string;
	Transcript: string;
}

/** The costs in a digest's first lines, by day and model. */
export const costsIn = (head: Partial<Head>): { day: string; model: string; cost: number }[] =>
	(head["Cost at list price"] ?? "").split("; ").flatMap((part) => {
		const [, day = "", models = ""] = /^(\S+) (.*)$/.exec(part) ?? [];
		return [...models.matchAll(/([^\s,]+) \$([\d.]+)/g)].map(([, model = "", cost]) => ({ day, model, cost: Number(cost) }));
	});

/** What a digest says about its session in its first lines. */
export function headOf(path: string): Partial<Head> & { title: string } {
	const [title = "", , ...rest] = readFileSync(path, "utf8").split("\n", 12);
	return { title: title.replace(/^# /, ""), ...Object.fromEntries(rest.flatMap((line) => { const [, key, value] = /^- ([^:]+): (.*)$/.exec(line) ?? []; return key ? [[key, value]] : []; })) };
}
