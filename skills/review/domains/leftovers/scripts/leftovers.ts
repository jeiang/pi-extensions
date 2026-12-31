// Branches and worktrees no running session uses, and stashes, by repository: bun leftovers.ts [--clean] [--here | --project <dir>]
// --clean deletes those whose work is in the default branch and whose worktree is clean.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";
import { digests, headOf, repositoryOf } from "../../../../../extensions/history/files.ts";
import { sessions } from "../../../../../extensions/sessions/live.ts";
import { baseRef, deleteBranch, detectRepo, listWorktrees, mergedBranch, removeWorktree } from "../../../../../extensions/worktree/worktree.ts";
import { scopeOf } from "../../../scripts/scope.ts";

const usage: () => never = () => {
	console.error("usage: bun leftovers.ts [--clean] [--here | --project <dir>]");
	process.exit(2);
};
const args = process.argv.slice(2);
const clean = args.includes("--clean");
const { root: scope, rest } = scopeOf(args.filter((arg) => arg !== "--clean"), usage);
if (rest.length > 0) usage();
/** A branch that moved this lately may be in use: one without a commit of its own looks merged. */
const LATELY_MS = 24 * 60 * 60_000;

const run = promisify(execFile);
const git = async (dir: string, ...args: string[]): Promise<string[]> => {
	const { stdout } = await run("git", ["-C", dir, ...args], { maxBuffer: 64 * 1024 * 1024 }).catch(() => ({ stdout: "" }));
	return stdout.split("\n").filter(Boolean);
};

const written = digests().map((path) => ({ path, head: headOf(path), text: readFileSync(path, "utf8") }));
const live = sessions();

/** The digest of the session that made `branch` or one of its `commits`. */
const madeBy = (repository: string, branch: string, commits: string[]) => {
	const found = written.findLast(({ path, head, text }) => (basename(dirname(path)) === repository && head.Branches?.split(", ").includes(branch)) || commits.some((commit) => text.includes(commit)));
	return found ? basename(found.path) : "no digest names it";
};

async function survey(root: string): Promise<string> {
	const base = await baseRef(root);
	const repository = repositoryOf(root);
	const worktrees = (await listWorktrees(root)).filter(({ path }) => path !== root && existsSync(path));
	const busy = (branch?: string, path?: string) => live.some(({ cwd, branch: its }) => (path && `${cwd}/`.startsWith(`${path}/`)) || (branch && its === branch && repositoryOf(cwd) === repository));
	const uncommitted = async (path: string) => (await git(path, "status", "--porcelain")).length;
	const rows: string[] = [];
	const done: string[] = [];
	const [own] = await git(root, "branch", "--show-current");
	for (const line of await git(root, "for-each-ref", "--sort=committerdate", "--format=%(refname:short)%09%(committerdate:short)%09%(objectname)%09%(subject)", "refs/heads")) {
		const [branch = "", day = "", tip = "", subject = ""] = line.split("\t");
		const worktree = worktrees.find((one) => one.branch === branch);
		if (branch === own || branch === base.replace(/^origin\//, "") || busy(branch, worktree?.path)) continue;
		const commits = await git(root, "rev-list", `${base}..${tip}`);
		const moved = /\{(\d+)\}/.exec((await git(root, "reflog", "show", "--max-count=1", "--date=unix", "--format=%gd", `refs/heads/${branch}`))[0] ?? "")?.[1];
		if (Date.now() - Number(moved ?? 0) * 1000 < LATELY_MS) continue;
		const changes = worktree ? await uncommitted(worktree.path) : 0;
		if (changes === 0 && (await mergedBranch(root, base, branch))) {
			if (clean && worktree) await removeWorktree(root, worktree.path, false);
			if (!clean || (await deleteBranch(root, branch, tip))) done.push(`${branch} at ${tip.slice(0, 12)}${worktree ? " with its worktree" : ""}`);
			continue;
		}
		const place = worktree ? `, worktree ${worktree.path.replace(`${root}/`, "")}${changes > 0 ? ` with ${changes} uncommitted` : ""}` : "";
		rows.push(`- ${branch}, ${day}, ${commits.length} commit${commits.length === 1 ? "" : "s"} at ${tip.slice(0, 12)}${place}: ${subject} (${madeBy(repository, branch, commits)})`);
	}
	for (const { path, branch, commit } of worktrees) if (!branch && !busy(undefined, path)) rows.push(`- detached worktree ${path.replace(`${root}/`, "")} at ${commit}, ${await uncommitted(path)} uncommitted`);
	for (const stash of await git(root, "stash", "list", "--date=short", "--format=%gd: %gs")) rows.push(`- ${stash}`);
	if (rows.length + done.length === 0) return "";
	return [
		`\n# ${repository} (${root}), against ${base}`,
		...(done.length > 0 ? [`${clean ? "Deleted" : "In the default branch, deleted with --clean"}: ${done.join(", ")}`] : []),
		...(rows.length > 0 ? ["To sort, oldest first:", ...rows] : []),
	].join("\n");
}

const roots = new Set<string>();
const addRepo = async (dir: string | undefined) => {
	const repo = dir && existsSync(dir) ? await detectRepo(dir) : undefined;
	if (repo?.hasCommits) roots.add(repo.mainRoot);
};
if (scope) await addRepo(scope);
else for (const dir of new Set(written.flatMap(({ head }) => head.Repository?.replace(/^[^,]*, /, "") ?? []))) await addRepo(dir);
for (const text of await Promise.all([...roots].sort().map(survey))) if (text) console.log(text);
