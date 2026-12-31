import { execFile } from "node:child_process";
import { constants, copyFileSync, existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { appendFile, copyFile, mkdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { direnvAllowed } from "../base/devshell.ts";

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await run("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
	return stdout.trim();
}

async function tryGit(cwd: string, ...args: string[]): Promise<string | undefined> {
	try {
		return await git(cwd, ...args);
	} catch {
		return undefined;
	}
}

export interface Repo {
	/** Top level of the checkout the session started in. */
	root: string;
	/** The main checkout's root; `root` unless the session started in a linked worktree. */
	mainRoot: string;
	/** True when that checkout is a linked worktree. */
	linked: boolean;
	/** False for a repository without commits, which has nothing to branch from. */
	hasCommits: boolean;
}

export async function detectRepo(cwd: string): Promise<Repo | undefined> {
	const root = await tryGit(cwd, "rev-parse", "--show-toplevel");
	if (!root) return undefined;
	const gitDir = resolve(cwd, (await tryGit(cwd, "rev-parse", "--git-dir")) ?? ".git");
	const commonDir = resolve(cwd, (await tryGit(cwd, "rev-parse", "--git-common-dir")) ?? ".git");
	const hasCommits = (await tryGit(cwd, "rev-parse", "--verify", "-q", "HEAD")) !== undefined;
	// The first entry of `worktree list` is the main checkout; `root` is a linked one in a session opened there.
	const first = (await tryGit(cwd, "worktree", "list", "--porcelain"))?.split("\n").find((line) => line.startsWith("worktree "));
	const mainRoot = first?.slice("worktree ".length) || root;
	return { root, mainRoot, linked: gitDir !== commonDir, hasCommits };
}

export function slug(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.split("-")
			.slice(0, 5)
			.join("-")
			.slice(0, 40)
			.replace(/-+$/, "") || "work"
	);
}

/** A PR URL identifies its base repository even when gh used a different remote. */
export async function matchesOrigin(root: string, prUrl: string): Promise<boolean> {
	const origin = await tryGit(root, "remote", "get-url", "origin");
	if (!origin) return false;
	const repo = /^(?:https?:\/\/|ssh:\/\/git@|git@)([^/:]+)[:/]([^/]+\/[^/]+?)\/?$/i.exec(origin);
	const pull = /^https:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/\d+\/?$/i.exec(prUrl);
	return !!repo && !!pull && repo[1]?.toLowerCase() === pull[1]?.toLowerCase() && repo[2]?.replace(/\.git$/i, "").toLowerCase() === pull[2]?.toLowerCase();
}

export async function baseRef(root: string): Promise<string> {
	const remote = await tryGit(root, "remote");
	if (remote?.split("\n").includes("origin")) {
		await tryGit(root, "fetch", "--quiet", "origin");
		const head = await tryGit(root, "symbolic-ref", "--short", "refs/remotes/origin/HEAD");
		if (head) return head;
		for (const name of ["main", "master"]) {
			if (await tryGit(root, "rev-parse", "--verify", "-q", `refs/remotes/origin/${name}`)) return `origin/${name}`;
		}
	}
	for (const name of ["main", "master"]) {
		if (await tryGit(root, "rev-parse", "--verify", "-q", `refs/heads/${name}`)) return name;
	}
	return "HEAD";
}

async function ignoreWorktrees(root: string, path: string) {
	if ((await tryGit(root, "check-ignore", "-q", path)) !== undefined) return;
	const exclude = resolve(root, await git(root, "rev-parse", "--git-path", "info/exclude"));
	await appendFile(exclude, "\n.worktrees/\n");
}

/** A free `.worktrees/<dir>` path for a branch name, suffixed `-2`, `-3`... when taken. */
async function freePath(root: string, name: string, branchTaken: boolean): Promise<{ dir: string; path: string }> {
	let dir = slug(name);
	const taken = async (d: string) => existsSync(join(root, ".worktrees", d)) || (branchTaken && (await tryGit(root, "rev-parse", "--verify", "-q", `refs/heads/${d}`)) !== undefined);
	for (let n = 2; await taken(dir); n++) dir = `${slug(name)}-${n}`;
	return { dir, path: join(root, ".worktrees", dir) };
}

/**
 * `git worktree add` that clones the main checkout's files copy-on-write, so an unchanged file takes no space of its own.
 * git hashes every clone, then writes the files that differ from `ref` or could not be cloned.
 */
async function addWorktree(root: string, path: string, ref: string, ...options: string[]) {
	const [hook, tree = ""] = await Promise.all([tryGit(root, "hook", "list", "post-checkout"), tryGit(root, "ls-tree", "-r", "-z", ref)]);
	// git runs post-checkout only after its own checkout.
	const hooked = hook !== undefined;
	await git(root, "worktree", "add", "--quiet", ...(hooked ? [] : ["--no-checkout"]), ...options, path, ref);
	if (hooked) return;
	try {
		const files = tree.split("\0").flatMap((entry) => /^100\d+ blob \w+\t(.+)$/s.exec(entry)?.[1] ?? []);
		await Promise.all([...new Set(files.map((file) => dirname(join(path, file))))].map((dir) => mkdir(dir, { recursive: true })));
		// Without FORCE, Bun copies the bytes of small files.
		await Promise.all(files.map((file) => copyFile(join(root, file), join(path, file), constants.COPYFILE_FICLONE_FORCE).catch(() => undefined)));
		await git(path, "reset", "--quiet");
		await git(path, "reset", "--hard", "--quiet", "--no-recurse-submodules");
	} catch (error) {
		await tryGit(root, "worktree", "remove", "--force", path);
		throw error;
	}
}

/** Copies the files that the main checkout's `.worktreeinclude` names, as .gitignore patterns, and that git ignores. */
async function copyIncluded(root: string, path: string): Promise<string[]> {
	const list = join(root, ".worktreeinclude");
	if (!existsSync(list)) return [];
	const others = async (...options: string[]) => (await git(root, "ls-files", "-z", "--others", ...options)).split("\0").filter(Boolean);
	const [named, untracked] = await Promise.all([others("--ignored", `--exclude-from=${list}`), others("--exclude-standard")]);
	const files = named.filter((file) => !untracked.includes(file) && !existsSync(join(path, file)));
	await Promise.all(
		files.map(async (file) => {
			const [from, to] = [join(root, file), join(path, file)];
			await mkdir(dirname(to), { recursive: true });
			if (lstatSync(from).isSymbolicLink()) symlinkSync(readlinkSync(from), to);
			else await copyFile(from, to, constants.COPYFILE_FICLONE);
		}),
	);
	return files;
}

/** Makes a new worktree ready to work in and returns the ignored files it got from the main checkout. */
async function prepare(root: string, path: string): Promise<string[]> {
	const hooks = join(root, ".pre-commit-config.yaml");
	if (existsSync(hooks) && !existsSync(join(path, ".pre-commit-config.yaml"))) {
		if (lstatSync(hooks).isSymbolicLink()) symlinkSync(readlinkSync(hooks), join(path, ".pre-commit-config.yaml"));
		else copyFileSync(hooks, join(path, ".pre-commit-config.yaml"));
	}
	const copied = await copyIncluded(root, path);
	await allowDirenv(root, path);
	return copied;
}

export interface Worktree {
	path: string;
	branch: string;
	base: string;
	/** The commit `base` resolved to when the worktree was made, abbreviated. */
	commit: string;
	/** For a worktree just made, the ignored files it got from the main checkout. */
	copied?: string[];
}

/** Creates `.worktrees/<name>` on a new branch `<name>` from the default branch, without touching the main checkout. */
export async function createWorktree(root: string, name: string): Promise<Worktree> {
	const { dir: branch, path } = await freePath(root, name, true);
	await ignoreWorktrees(root, path);
	const base = await baseRef(root);
	await addWorktree(root, path, base, "-b", branch);
	await git(path, "branch", "--quiet", "--unset-upstream").catch(() => undefined);
	const copied = await prepare(root, path);
	const commit = await git(path, "rev-parse", "--short=12", "HEAD");
	return { path, branch, base, commit, copied };
}

interface Listed {
	path: string;
	branch?: string;
	commit?: string;
	managed: boolean;
}

export async function listWorktrees(root: string): Promise<Listed[]> {
	return (await git(root, "worktree", "list", "--porcelain")).split("\n\n").map((block) => {
		const lines = block.split("\n");
		const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length) ?? "";
		const branch = lines.find((line) => line.startsWith("branch "))?.slice("branch refs/heads/".length);
		const head = lines.find((line) => line.startsWith("HEAD "))?.slice(5, 17);
		const commit = head && !/^0+$/.test(head) ? head : undefined;
		return { path, branch, commit, managed: dirname(path) === join(root, ".worktrees") };
	});
}

/** Worktrees this extension manages: direct children of `.worktrees/`; pi-subagents nests its own one level deeper. */
export async function ownWorktrees(root: string): Promise<Listed[]> {
	return (await listWorktrees(root)).filter((w) => w.managed);
}

/** Returns the worktree of an existing local or `origin` branch, adding one under `.worktrees/` if none exists. */
export async function enterWorktree(root: string, branch: string): Promise<Worktree> {
	const existing = (await listWorktrees(root)).find((w) => w.branch === branch);
	if (existing?.path === root) throw new Error(`${branch} is checked out in the main checkout; create a new branch instead.`);
	if (existing) return { path: existing.path, branch, base: branch, commit: await git(existing.path, "rev-parse", "--short=12", "HEAD") };
	await tryGit(root, "fetch", "--quiet", "origin");
	const local = (await tryGit(root, "rev-parse", "--verify", "-q", `refs/heads/${branch}`)) !== undefined;
	if (!local && (await tryGit(root, "rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`)) === undefined)
		throw new Error(`No branch ${branch} locally or on origin.`);
	const { path } = await freePath(root, branch, false);
	await ignoreWorktrees(root, path);
	if (local) await addWorktree(root, path, branch);
	else await addWorktree(root, path, `origin/${branch}`, "--track", "-b", branch);
	const copied = await prepare(root, path);
	return { path, branch, base: local ? branch : `origin/${branch}`, commit: await git(path, "rev-parse", "--short=12", "HEAD"), copied };
}

/** Removes a worktree and keeps its branch. Returns a refusal instead when it has uncommitted changes and `force` is unset. */
export async function removeWorktree(root: string, path: string, force: boolean): Promise<string | undefined> {
	const dirty = await git(path, "status", "--porcelain");
	if (dirty && !force) return `${path} has uncommitted changes:\n${dirty}\nCommit them, or pass force to discard them.`;
	await git(root, "worktree", "remove", ...(force ? ["--force"] : []), path);
	return undefined;
}

/** True when `tip` is already in `base`, by a merge or fast-forward, or its work is there by a squash or rebase. */
async function mergedInto(root: string, base: string, tip: string): Promise<boolean> {
	if ((await tryGit(root, "merge-base", "--is-ancestor", tip, base)) !== undefined) return true;
	const fork = await tryGit(root, "merge-base", base, tip);
	if (!fork) return false;
	// A squash must produce the entire candidate tree, including hunk locations, modes and binary blobs.
	const files = (await git(root, "diff", "--name-only", "-z", "--no-renames", fork, tip)).split("\0").filter(Boolean);
	if (!files.length) return false;
	const candidates = await git(root, "--literal-pathspecs", "log", "--first-parent", "--format=%H %T", `${fork}..${base}`, "--", ...files);
	for (const row of candidates.split("\n")) {
		const [commit, tree] = row.split(" ");
		if (commit && tree && (await tryGit(root, "merge-tree", "--write-tree", `${commit}^`, tip)) === tree) return true;
	}
	return false;
}

/** The exact branch tip whose changes were verified against the base. */
export async function mergedBranch(root: string, base: string, branch: string): Promise<string | undefined> {
	const tip = await tryGit(root, "rev-parse", "--verify", `refs/heads/${branch}`);
	return tip && (await mergedInto(root, base, tip)) ? tip : undefined;
}

/** Deletes `branch`; returns false when git refuses. Call it only for work already merged. */
export async function deleteBranch(root: string, branch: string, tip: string): Promise<boolean> {
	if ((await listWorktrees(root)).some((w) => w.branch === branch)) return false;
	return (await tryGit(root, "update-ref", "-d", `refs/heads/${branch}`, tip)) !== undefined;
}

/** Whether `branch` was created in the last day and has not moved since: a session's worktree before its first commit, which looks merged. */
async function untouched(root: string, branch: string): Promise<boolean> {
	const moves = ((await tryGit(root, "reflog", "show", "--date=unix", "--format=%gd", `refs/heads/${branch}`)) ?? "").split("\n").filter(Boolean);
	return moves.length === 1 && Date.now() / 1000 - Number(/@\{(\d+)\}/.exec(moves[0] ?? "")?.[1] ?? 0) < 24 * 60 * 60;
}

/**
 * Removes clean worktrees, and their branches, whose work is merged into one of `bases`; a detached
 * worktree loses only its checkout. `before` runs just before a worktree is removed, so the caller can
 * leave it first, and `busy` names why a worktree must stay.
 */
export async function pruneWorktrees(
	root: string,
	bases: string[],
	options: { before?: (path: string) => void; busy?: (path: string) => string | undefined } = {},
): Promise<{ removed: string[]; kept: string[] }> {
	const removed: string[] = [];
	const kept: string[] = [];
	for (const w of await ownWorktrees(root)) {
		const tip = await tryGit(w.path, "rev-parse", "--verify", "HEAD");
		if (tip === undefined) continue;
		const merged = (await Promise.all(bases.map((base) => mergedInto(root, base, tip)))).some(Boolean);
		if (!merged) continue;
		if ((await tryGit(w.path, "status", "--porcelain")) !== "") continue;
		const reason = options.busy?.(w.path) ?? (w.branch && (await untouched(root, w.branch)) ? "new, no commits yet" : undefined);
		if (reason) {
			kept.push(`${w.path} (${reason})`);
			continue;
		}
		options.before?.(w.path);
		if ((await tryGit(w.path, "rev-parse", "--verify", "HEAD")) !== tip) continue;
		await git(root, "worktree", "remove", w.path);
		if (w.branch) await deleteBranch(root, w.branch, tip);
		removed.push(`${w.path} (${w.branch ?? "detached"} at ${tip.slice(0, 12)})`);
	}
	await tryGit(root, "worktree", "prune");
	return { removed, kept };
}

/** Moves uncommitted changes to `paths` from the main checkout into `worktree` through one stash entry. */
export async function carryChanges(root: string, worktree: string, paths: string[]): Promise<string> {
	const before = await tryGit(root, "rev-parse", "-q", "--verify", "refs/stash");
	await git(root, "stash", "push", "--include-untracked", "--quiet", "-m", "worktree carry", "--", ...paths);
	const stash = await tryGit(root, "rev-parse", "-q", "--verify", "refs/stash");
	if (!stash || stash === before) throw new Error(`No changes to ${paths.join(", ")} in the main checkout.`);
	try {
		if ((await git(worktree, "rev-parse", "stash@{0}")) !== stash) throw new Error("another stash was pushed meanwhile");
		await git(worktree, "stash", "pop", "--quiet", "stash@{0}");
	} catch (error) {
		throw new Error(`Removed the changes from the main checkout but could not apply them here; they are kept in stash ${stash}:\n${(error as Error).message}`);
	}
	return git(worktree, "status", "--short", "--", ...paths);
}

/** Fast-forwards the main checkout to `base` when it is on that branch; a local edit that conflicts leaves it as is. Returns the commit that branch is at. */
export async function fastForwardMain(root: string, base: string): Promise<string | undefined> {
	const name = base.replace(/^origin\//, "");
	if (base !== name && (await tryGit(root, "branch", "--show-current")) === name) await tryGit(root, "merge", "--ff-only", "--quiet", base);
	return tryGit(root, "rev-parse", "--verify", "-q", `refs/heads/${name}`);
}

/**
 * Fast-forwards local `branch` to `target` and refuses anything else. Where `branch` is checked out,
 * that checkout merges, so a local edit that conflicts stops it.
 */
export async function fastForwardBranch(root: string, branch: string, target: string): Promise<string> {
	const from = await tryGit(root, "rev-parse", "--verify", "-q", `refs/heads/${branch}`);
	const to = await tryGit(root, "rev-parse", "--verify", "-q", `${target}^{commit}`);
	if (!from) throw new Error(`No local branch ${branch}.`);
	if (!to) throw new Error(`No commit ${target}.`);
	if (from === to) return `${branch} is already at ${target} (${to.slice(0, 12)}).`;
	if ((await tryGit(root, "merge-base", "--is-ancestor", from, to)) === undefined) throw new Error(`${target} does not contain ${branch}; merge or rebase it first.`);
	const holder = (await listWorktrees(root)).find((w) => w.branch === branch);
	if (holder) await git(holder.path, "merge", "--ff-only", "--quiet", to);
	else await git(root, "update-ref", `refs/heads/${branch}`, to, from);
	return `${branch} fast-forwarded ${from.slice(0, 12)}..${to.slice(0, 12)} (${target}).`;
}

async function allowDirenv(root: string, worktree: string) {
	const main = join(root, ".envrc");
	const copy = join(worktree, ".envrc");
	if (!existsSync(main) || !existsSync(copy) || readFileSync(main, "utf8") !== readFileSync(copy, "utf8")) return;
	if (!(await direnvAllowed(root))) return;
	await run("direnv", ["allow", worktree]).catch(() => undefined);
}

/** Resolves symlinks in the directories of a path that may not exist yet, keeping its last component. */
function realDir(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		const parent = dirname(path);
		return parent === path ? path : join(realDir(parent), basename(path));
	}
}

/** The path of an absolute `path` relative to the main checkout, or undefined outside it, under `.worktrees/`, or in a nested clone. */
export function checkoutRelative(path: string, root: string): string | undefined {
	const outside = (rel: string) => rel.startsWith("..") || isAbsolute(rel);
	let rel = relative(root, path);
	// git reports the real root, so /tmp/repo on macOS arrives as /private/tmp/repo.
	if (outside(rel)) rel = relative(root, join(realDir(dirname(path)), basename(path)));
	if (outside(rel) || rel === ".worktrees" || rel.startsWith(".worktrees/")) return undefined;
	const parts = rel ? rel.split(sep) : [];
	// A nested clone has a `.git` directory; a submodule's `.git` is a file and stays part of the checkout.
	for (let i = 1; i <= parts.length; i++) {
		const git = join(root, ...parts.slice(0, i), ".git");
		if (existsSync(git) && statSync(git).isDirectory()) return undefined;
	}
	return rel;
}

/**
 * Maps a path under the main checkout to the same path in the worktree; leaves others alone.
 * A relative `.worktrees/...` path names a worktree from the main checkout, so it resolves there.
 */
export function remapPath(path: string, root: string, worktree: string): string {
	const raw = path.replace(/^@/, "");
	if (!isAbsolute(raw)) return raw === ".worktrees" || raw.startsWith(".worktrees/") ? join(root, raw) : raw;
	const rel = checkoutRelative(raw, root);
	return rel === undefined ? raw : join(worktree, rel);
}
