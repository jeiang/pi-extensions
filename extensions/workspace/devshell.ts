import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export type Env = Record<string, string | undefined>;

export interface Devshell {
	root: string;
	kind: "devenv" | "flake" | "shell.nix";
	/** Variables to set; `undefined` unsets. */
	env: Env;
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

const cacheDir = () => join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "pi-devshell");

function fingerprint(root: string, files: string[]): string {
	const hash = createHash("sha256").update(root);
	for (const file of files) {
		const path = join(root, file);
		if (!existsSync(path)) continue;
		hash.update(file).update(String(statSync(path).mtimeMs)).update(readFileSync(path));
	}
	return hash.digest("hex").slice(0, 32);
}

/**
 * A cache entry written before `nix-collect-garbage` names store paths that are gone, and every command in it
 * then fails as "command not found", so such an entry is a miss to resolve again.
 */
export function cacheUsable(env: Env): boolean {
	return (env.PATH ?? "")
		.split(":")
		.filter((entry) => entry.startsWith("/nix/store/"))
		.every((entry) => existsSync(entry));
}

async function cached(key: string, load: () => Promise<Env>): Promise<Env> {
	const file = join(cacheDir(), `${key}.json`);
	try {
		const env = JSON.parse(readFileSync(file, "utf8")) as Env;
		if (cacheUsable(env)) return env;
	} catch {
		// A missing or unreadable entry is a miss.
	}
	const env = await load();
	// A devshell's exports can carry credentials, and an entry written before this keeps its old mode.
	mkdirSync(cacheDir(), { recursive: true, mode: 0o700 });
	writeFileSync(file, JSON.stringify(env), { mode: 0o600 });
	chmodSync(file, 0o600);
	return env;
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

/** The devshell governing `cwd`; `name` picks a named devshell of its flake (`nix develop .#<name>`). */
export async function resolveDevshell(cwd: string, name?: string): Promise<Devshell | undefined> {
	const root = findRoot(cwd);
	if (!root) {
		if (name) throw new Error(`No flake governs ${cwd}, so it has no devshell ${name}.`);
		return undefined;
	}
	const has = (file: string) => existsSync(join(root, file));
	if (name) {
		if (!has("flake.nix")) throw new Error(`${root} has no flake.nix, so it has no devshell ${name}.`);
		const key = fingerprint(root, ["flake.nix", "flake.lock"]);
		const env = await cached(`flake-develop-${name}-${key}`, async () => {
			const { keep, env } = captureEnv();
			const { stdout } = await run("nix", ["develop", `.#${name}`, "--ignore-environment", ...keep, "--command", "env", "-0"], { cwd: root, env, maxBuffer: 64 * 1024 * 1024 });
			return fromNulEnv(stdout);
		});
		return { root, kind: "flake", env };
	}
	if (has("devenv.nix")) {
		const key = fingerprint(root, ["devenv.nix", "devenv.yaml", "devenv.lock"]);
		const env = await cached(`devenv-${key}`, async () => {
			const { stdout } = await run("devenv", ["print-dev-env", "--json"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
			return fromDevEnv(stdout);
		});
		return { root, kind: "devenv", env };
	}
	if (has("flake.nix")) {
		const key = fingerprint(root, ["flake.nix", "flake.lock"]);
		// print-dev-env leaves the environment as it was before shellHook; nix develop runs the hook.
		const env = await cached(`flake-develop-${key}`, async () => {
			const { keep, env } = captureEnv();
			const { stdout } = await run("nix", ["develop", "--ignore-environment", ...keep, "--command", "env", "-0"], { cwd: root, env, maxBuffer: 64 * 1024 * 1024 });
			return fromNulEnv(stdout);
		});
		return { root, kind: "flake", env };
	}
	if (has("shell.nix")) {
		const key = fingerprint(root, ["shell.nix"]);
		const env = await cached(`shellnix-develop-${key}`, async () => {
			const { keep, env } = captureEnv();
			const { stdout } = await run("nix", ["develop", "--ignore-environment", ...keep, "-f", join(root, "shell.nix"), "--command", "env", "-0"], {
				cwd: root,
				env,
				maxBuffer: 64 * 1024 * 1024,
			});
			return fromNulEnv(stdout);
		});
		return { root, kind: "shell.nix", env };
	}
	return undefined;
}

/**
 * Applies a devshell to a process environment; the devshell's PATH goes in front of the inherited one.
 * `launched` is the devshell pi itself was started in: what the environment still holds from it is dropped for another devshell, whose shellHook may unset it.
 */
export function applyEnv(base: NodeJS.ProcessEnv, devshell: Devshell | undefined, launched?: Devshell): NodeJS.ProcessEnv {
	if (!devshell) return base;
	const env: NodeJS.ProcessEnv = { ...base };
	if (launched && launched.root !== devshell.root) {
		for (const [name, value] of Object.entries(launched.env)) if (name !== "PATH" && env[name] === value) delete env[name];
	}
	for (const [name, value] of Object.entries(devshell.env)) {
		if (value === undefined || value === null) delete env[name];
		else env[name] = value;
	}
	if (devshell.env.PATH && base.PATH) env.PATH = `${devshell.env.PATH}:${base.PATH}`;
	return env;
}
