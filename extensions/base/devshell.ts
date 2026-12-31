import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";
import { split } from "../hints/rules.ts";

const run = promisify(execFile);

export type Env = Record<string, string | undefined>;

export interface Devshell {
	root: string;
	kind: "devenv" | "flake" | "shell.nix";
	/** Variables to set; `undefined` unsets. */
	env: Env;
	/** The store paths those variables name. */
	paths: string[];
	/** When it was resolved, in milliseconds. */
	loaded: number;
}

// Variables `nix develop` does not take from the shell derivation, and the shell's own bookkeeping.
const IGNORED = new Set([
	"_",
	"BASHOPTS",
	"HOME",
	"NIX_BUILD_TOP",
	"NIX_ENFORCE_PURITY",
	"NIX_LOG_FD",
	"NIX_REMOTE",
	"OLDPWD",
	"PPID",
	"PWD",
	"SHELL",
	"SHELLOPTS",
	"SHLVL",
	"SSL_CERT_FILE",
	"TEMP",
	"TEMPDIR",
	"TERM",
	"TMP",
	"TMPDIR",
	"TZ",
	"UID",
]);
// .envrc is no marker: nix-direnv's manual reload never builds the cache a fresh worktree lacks.
const MARKERS = ["devenv.nix", "flake.nix", "shell.nix"];
const INPUTS = [...MARKERS, "devenv.yaml", "devenv.lock", "flake.lock"];

export function findRoot(cwd: string): string | undefined {
	const home = homedir();
	for (let dir = cwd; ; dir = dirname(dir)) {
		if (MARKERS.some((marker) => existsSync(join(dir, marker)))) return dir;
		if (dir === home || dir === dirname(dir)) return undefined;
	}
}

/** Changes when the governing devshell root or any of its input files changes. */
export function devshellStamp(cwd: string): string {
	const root = findRoot(cwd);
	if (!root) return "";
	return [root, ...INPUTS.map((file) => (existsSync(join(root, file)) ? statSync(join(root, file)).mtimeMs : 0))].join(":");
}

const cacheDir = () => join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "pi-devshell", "v2");
/** A checkout's devshell stays safe from garbage collection this long after its last use. */
const KEEP_ROOT_MS = 30 * 24 * 60 * 60_000;

function fingerprint(root: string, files: string[]): string {
	const hash = createHash("sha256").update(root);
	for (const file of files) {
		const path = join(root, file);
		if (!existsSync(path)) continue;
		hash.update(file).update(String(statSync(path).mtimeMs)).update(readFileSync(path));
	}
	return hash.digest("hex").slice(0, 32);
}

const STORE_PATH = /\/nix\/store\/[0-9a-z]{32}-[\w.+?=-]+/g;

/** The store paths `env` names, without any that never existed here. */
export const storePaths = (env: Env): string[] =>
	[...new Set(Object.values(env).flatMap((value) => value?.match(STORE_PATH) ?? []))].filter((path) => existsSync(path));

/** Whether garbage collection left all of it: a command in a devshell that lost a path fails as "command not found", or without its SDK. */
export const intact = (paths: string[]): boolean => paths.every((path) => existsSync(path));

/** The directory whose profile roots the devshell `name` of `root`; its mark names the checkout and carries the last use. */
function rootDir(root: string, name = ""): string {
	const dir = join(cacheDir(), "roots", createHash("sha256").update(`${root}#${name}`).digest("hex").slice(0, 32));
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(join(dir, "checkout"), root);
	return dir;
}

/** Leaves one generation in `dir`, and removes the roots of checkouts that are gone or long unused, so old devshells can be collected. */
function dropOldRoots(dir: string) {
	const profile = join(dir, "profile");
	const current = existsSync(profile) ? basename(readlinkSync(profile)) : undefined;
	for (const file of readdirSync(dir)) if (/^profile-\d+-link$/.test(file) && file !== current) rmSync(join(dir, file));
	const roots = dirname(dir);
	for (const entry of readdirSync(roots)) {
		const mark = join(roots, entry, "checkout");
		if (!existsSync(mark) || !existsSync(readFileSync(mark, "utf8")) || Date.now() - statSync(mark).mtimeMs > KEEP_ROOT_MS) rmSync(join(roots, entry), { recursive: true, force: true });
	}
}

/** The cached environment for `key`, or what `load` resolves with the profile that keeps it; `fresh` resolves it anyway. */
async function cached(key: string, root: string, name: string | undefined, fresh: boolean, load: (profile: string) => Promise<Env>): Promise<Pick<Devshell, "env" | "paths" | "loaded">> {
	const dir = rootDir(root, name);
	const file = join(cacheDir(), `${key}.json`);
	try {
		const entry = JSON.parse(readFileSync(file, "utf8")) as { env: Env; paths: string[] };
		if (!fresh && intact(entry.paths)) return { ...entry, loaded: statSync(file).mtimeMs };
	} catch {
		// A missing or unreadable entry is a miss.
	}
	const loaded = Date.now();
	const env = await load(join(dir, "profile"));
	const paths = storePaths(env);
	dropOldRoots(dir);
	// A devshell's exports can carry credentials, and an entry written before this keeps its old mode.
	writeFileSync(file, JSON.stringify({ env, paths }), { mode: 0o600 });
	chmodSync(file, 0o600);
	return { env, paths, loaded };
}

interface DevEnvJson {
	variables: Record<string, { type: string; value: unknown }>;
}

function fromDevEnv(json: string): Env {
	const parsed = JSON.parse(json) as DevEnvJson;
	const env: Env = {};
	for (const [name, variable] of Object.entries(parsed.variables)) {
		if (variable.type === "exported" && typeof variable.value === "string" && !IGNORED.has(name)) env[name] = variable.value;
	}
	return env;
}

/** The environment `nix develop --command` left, after the devshell's shellHook ran. */
export function fromNulEnv(text: string): Env {
	const env: Env = {};
	for (const entry of text.split("\0")) {
		const separator = entry.indexOf("=");
		if (separator <= 0) continue;
		const name = entry.slice(0, separator);
		if (IGNORED.has(name) || name.startsWith("BASH_FUNC_")) continue;
		env[name] = entry.slice(separator + 1);
	}
	return env;
}

interface DirenvStatus {
	state?: { foundRC?: { allowed?: unknown } | null };
}

/** Whether direnv allows the `.envrc` that governs `dir` (`direnv status --json`, allowed 0). */
export async function direnvAllowed(dir: string): Promise<boolean> {
	try {
		const { stdout } = await run("direnv", ["status", "--json"], { cwd: dir });
		// direnv's own JSON output; a missing field just means "not allowed".
		const status: DirenvStatus = JSON.parse(stdout);
		return status.state?.foundRC?.allowed === 0;
	} catch {
		return false;
	}
}

/**
 * `nix develop --ignore-environment` gives a shellHook only the devshell's PATH, so git-hooks.nix unlinked a stale
 * .pre-commit-config.yaml and then failed to run nix-store to link the new one; nix's own directory stays on PATH.
 */
function captureEnv(): { keep: string[]; env: NodeJS.ProcessEnv } {
	const nix = (process.env.PATH ?? "").split(":").find((dir) => dir && existsSync(join(dir, "nix-store")));
	return nix ? { keep: ["--keep-env-var", "PATH"], env: { ...process.env, PATH: nix } } : { keep: [], env: process.env };
}

/** The devshell governing `cwd`; `name` picks a named devshell of its flake (`nix develop .#<name>`), and `fresh` passes the cache by. */
export async function resolveDevshell(cwd: string, name?: string, fresh = false): Promise<Devshell | undefined> {
	const root = findRoot(cwd);
	if (!root) {
		if (name) throw new Error(`No flake governs ${cwd}, so it has no devshell ${name}.`);
		return undefined;
	}
	const has = (file: string) => existsSync(join(root, file));
	// print-dev-env leaves the environment as it was before shellHook; nix develop runs the hook.
	const develop = (...installable: string[]) => async (profile: string) => {
		const { keep, env } = captureEnv();
		const { stdout } = await run("nix", ["develop", ...installable, "--profile", profile, "--ignore-environment", ...keep, "--command", "env", "-0"], { cwd: root, env, maxBuffer: 64 * 1024 * 1024 });
		return fromNulEnv(stdout);
	};
	if (name) {
		if (!has("flake.nix")) throw new Error(`${root} has no flake.nix, so it has no devshell ${name}.`);
		return { root, kind: "flake", ...(await cached(`flake-${name}-${fingerprint(root, ["flake.nix", "flake.lock"])}`, root, name, fresh, develop(`.#${name}`))) };
	}
	if (has("devenv.nix")) {
		// devenv roots its shell itself.
		const load = async () => fromDevEnv((await run("devenv", ["print-dev-env", "--json"], { cwd: root, maxBuffer: 64 * 1024 * 1024 })).stdout);
		return { root, kind: "devenv", ...(await cached(`devenv-${fingerprint(root, ["devenv.nix", "devenv.yaml", "devenv.lock"])}`, root, name, fresh, load)) };
	}
	if (has("flake.nix")) return { root, kind: "flake", ...(await cached(`flake-${fingerprint(root, ["flake.nix", "flake.lock"])}`, root, name, fresh, develop())) };
	return { root, kind: "shell.nix", ...(await cached(`shellnix-${fingerprint(root, ["shell.nix"])}`, root, name, fresh, develop("-f", join(root, "shell.nix")))) };
}

/** A tracked Nix file that changed after `devshell` was resolved; its cache key covers only the files at the root. */
export async function newerNixFile({ root, loaded }: Devshell): Promise<string | undefined> {
	const { stdout } = await run("git", ["ls-files", "-z", "--", "*.nix"], { cwd: root, maxBuffer: 16 * 1024 * 1024 }).catch(() => ({ stdout: "" }));
	return stdout.split("\0").find((file) => file && existsSync(join(root, file)) && statSync(join(root, file)).mtimeMs > loaded);
}

/** git commands that run no hook, which could need a program from the devshell. */
const GIT_READS = new Set(["blame", "branch", "cat-file", "describe", "diff", "for-each-ref", "grep", "log", "ls-files", "ls-remote", "ls-tree", "merge-base", "name-rev", "reflog", "remote", "rev-list", "rev-parse", "shortlog", "show", "show-ref", "status", "symbolic-ref", "tag"]);

/** Whether `command` is nothing but such git calls, which run the same without a devshell. */
export function plainGit(command: string): boolean {
	if (/\$\(|`|[<>]\(/.test(command)) return false;
	const parts = split(command).filter((part) => part.prog !== "cd");
	return (
		parts.length > 0 &&
		parts.every(({ prog, args, wrappers }) => {
			const at = args.findIndex((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-C");
			return prog === "git" && wrappers.length === 0 && GIT_READS.has(args[at] ?? "") && !args.slice(0, at).includes("-c");
		})
	);
}

/** `path` without the entries that `added` has and `before` lacks. */
const withoutEntries = (path = "", added = "", before = "") => {
	const kept = new Set(before.split(":"));
	const gone = new Set(added.split(":").filter((entry) => !kept.has(entry)));
	return path.split(":").filter((entry) => !gone.has(entry)).join(":");
};

/** The environment without what direnv loaded into the shell pi was started from; direnv keeps the way back in DIRENV_DIFF. */
export function withoutDirenv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	if (!env.DIRENV_DIFF) return env;
	let diff: { p?: Env; n?: Env };
	try {
		diff = JSON.parse(inflateSync(Buffer.from(env.DIRENV_DIFF, "base64url")).toString("utf8"));
	} catch {
		// Another direnv's format: the environment stays whole.
		return env;
	}
	const { DIRENV_DIFF: _diff, ...out } = env;
	const before = diff.p ?? {};
	const after = diff.n ?? {};
	for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (name === "PATH") out.PATH = withoutEntries(out.PATH, after.PATH, before.PATH);
		else if (out[name] !== after[name]) continue;
		else if (before[name] === undefined) delete out[name];
		else out[name] = before[name];
	}
	return out;
}

/**
 * Applies a devshell to a process environment; the devshell's PATH goes in front of the inherited one.
 * `launched` is the devshell pi itself was started in: what the environment still holds from it is dropped, unless it is the one applied.
 */
export function applyEnv(base: NodeJS.ProcessEnv, devshell: Devshell | undefined, launched?: Devshell): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	if (launched && launched.root !== devshell?.root) {
		for (const [name, value] of Object.entries(launched.env)) if (name !== "PATH" && env[name] === value) delete env[name];
		env.PATH = withoutEntries(env.PATH, launched.env.PATH);
	}
	if (!devshell) return env;
	for (const [name, value] of Object.entries(devshell.env)) {
		if (name === "PATH") env.PATH = env.PATH ? `${value}:${env.PATH}` : value;
		else if (value === undefined || value === null) delete env[name];
		else env[name] = value;
	}
	return env;
}
