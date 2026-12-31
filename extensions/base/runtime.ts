import { readFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
	type BashOperations,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
	stripFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { checkoutRelative, detectRepo, remapPath, slug, type Repo, type Worktree } from "../worktree/worktree.ts";
import { NIX_SSHOPTS } from "../exec/ssh.ts";
import { duration, lastLines } from "./text.ts";
import { setSessionDir } from "./cwd.ts";
import { applyEnv, type Devshell, devshellStamp, findRoot, intact, newerNixFile, resolveDevshell, withoutDirenv } from "./devshell.ts";
import { CHILD_ENV, LINK_ENV } from "./link.ts";

export const ENTRY = "workspace-worktree";
/** How long a worktree change and the calls made beside it wait for each other. */
export const TAKE_TURNS_MS = 30_000;
/** How long a project's setup command may take in a new worktree. */
const SETUP_S = 600;

interface RuntimeState {
	sessionCwd: string;
	repo: Repo | undefined;
	guarded: boolean;
	worktree: Worktree | undefined;
	request: string;
	ponytailWarned: boolean;
	devshells: Map<string, { stamp: string; pending: Promise<Devshell | undefined> }>;
	devshellErrors: Map<string, string>;
	/** The devshells to resolve again although nothing at their root changed. */
	outdated: Set<string>;
}

// pi loads each extension separately, so module-level state would not be shared between them.
const KEY = Symbol.for("pi-extensions.base.runtime.v1");
const store = globalThis as typeof globalThis & { [KEY]?: RuntimeState };
const state = (store[KEY] ??= {
	sessionCwd: process.cwd(),
	repo: undefined,
	guarded: false,
	worktree: undefined,
	request: "",
	ponytailWarned: false,
	devshells: new Map(),
	devshellErrors: new Map(),
	outdated: new Set(),
});

export const getRepo = () => state.repo;
export const setRepo = (next: Repo | undefined) => {
	state.repo = next;
};
export const getWorktree = () => state.worktree;
export const getSessionCwd = () => state.sessionCwd;
export const setSessionCwd = (next: string) => {
	state.sessionCwd = next;
};
export const getGuarded = () => state.guarded;
export const setGuarded = (next: boolean) => {
	state.guarded = next;
};
export const currentRequest = () => state.request;

/** macOS names screenshots with a narrow no-break space before AM or PM; a typed path has a plain one. */
export function withNarrowSpaces(absolute: string): string | undefined {
	if (existsSync(absolute) || !/ (AM|PM)\b/.test(absolute)) return undefined;
	const narrow = absolute.replace(/ (AM|PM)\b/g, "\u202f$1");
	return existsSync(narrow) ? narrow : undefined;
}

// The file tools read a relative .worktrees/<name> from the main checkout, so run's cwd does too.
export const cwd = (dir?: string) => {
	const base = state.worktree?.path ?? state.sessionCwd;
	if (!dir) return base;
	const raw = String(dir);
	const mapped = state.repo && state.worktree && /^\.worktrees(\/|$)/.test(raw) ? join(state.repo.root, raw) : raw;
	return resolve(base, mapped);
};
// Built-in tools resolve relative paths against ctx.cwd, which pi cannot change mid-session.
export const inCwd = <T extends ExtensionContext>(ctx: T, dir: string): T =>
	// An empty target: a proxy must return pi's fixed methods unbound when ctx itself is the target.
	new Proxy({} as T, {
		get(_target, key) {
			if (key === "cwd") return dir;
			const value: unknown = Reflect.get(ctx, key, ctx);
			return typeof value === "function" ? value.bind(ctx) : value;
		},
	});
export const remap = (path: unknown) => (typeof path === "string" && state.repo && state.worktree ? remapPath(path, state.repo.root, state.worktree.path) : path);
const READ_ONLY = new Set(["read", "grep", "find", "ls", "read_text"]);
export const remapRead = (name: string, path: unknown) => {
	if (READ_ONLY.has(name) && typeof path === "string") {
		const raw = path.replace(/^@/, "");
		if (isAbsolute(raw)) return withNarrowSpaces(resolve(raw)) ?? path;
	}
	const mapped = remap(path);
	if (!READ_ONLY.has(name)) return mapped;
	const found = mapped === path || !state.worktree || existsSync(String(mapped)) ? mapped : path;
	return typeof found === "string" ? withNarrowSpaces(resolve(cwd(), found)) ?? found : found;
};
export const needsWorktree = () => state.guarded && !state.worktree;
/** The main checkout's copy of a path its worktree lacks, as for gitignored data that stays behind there. */
export const mainCopy = (absolute: string) => {
	const inside = state.repo && state.worktree && !existsSync(absolute) ? checkoutRelative(absolute, state.worktree.path) : undefined;
	const twin = state.repo && inside !== undefined ? join(state.repo.root, inside) : undefined;
	return twin && existsSync(twin) ? twin : undefined;
};
export const inMainCheckout = (path: string) => Boolean(state.repo && checkoutRelative(resolve(state.sessionCwd, path.replace(/^@/, "")), state.repo.root) !== undefined);

export const devshellKey = (dir: string, name = "") => `${findRoot(dir) ?? dir}#${name}`;
const devshellOf = async (dir: string, name?: string): Promise<Devshell | undefined> => {
	// A flake created or edited mid-session changes the stamp, so the next command gets its devshell.
	const stamp = devshellStamp(dir);
	const key = devshellKey(dir, name);
	const entry = state.devshells.get(key);
	if (entry?.stamp === stamp) {
		const known = await entry.pending;
		if (!known || intact(known.paths)) return known;
		// Garbage collection took a part of it; the first call to see that resolves it again.
		if (state.devshells.get(key) === entry) state.devshells.delete(key);
		return devshellOf(dir, name);
	}
	state.devshellErrors.delete(key);
	const pending = resolveDevshell(dir, name, state.outdated.delete(key)).catch((error: Error) => {
		state.devshellErrors.set(key, error.message.split("\n").filter((line) => line.trim()).slice(0, 5).join("\n"));
		state.devshells.delete(key);
		return undefined;
	});
	state.devshells.set(key, { stamp, pending });
	return pending;
};
export const env = async (dir: string, name?: string): Promise<NodeJS.ProcessEnv> => {
	// A command a subagent runs is not the subagent: a pi it starts must not join the link or take the limits.
	const { [LINK_ENV]: _link, [CHILD_ENV]: _child, ...rest } = process.env;
	const own: NodeJS.ProcessEnv = { ...rest, NIX_SSHOPTS: rest.NIX_SSHOPTS ?? NIX_SSHOPTS };
	const devshell = name === "none" ? undefined : await devshellOf(dir, name);
	// The directory whose .envrc pi started under keeps what that sets; any other, and none, get the environment without it.
	const home = own.DIRENV_DIR?.replace(/^-/, "");
	if (home && name !== "none" && (dir === home || dir.startsWith(`${home}/`))) return applyEnv(own, devshell);
	const base = withoutDirenv(own);
	const launched = base.IN_NIX_SHELL && (name === "none" || findRoot(dir) !== findRoot(state.sessionCwd)) ? await devshellOf(state.sessionCwd) : undefined;
	return applyEnv(base, devshell, launched);
};
/** Why `dir`'s devshell lacks a program: it failed to load, or a Nix file changed since, and then the next command loads it again. */
export const devshellProblem = async (dir: string, name?: string): Promise<string | undefined> => {
	const key = devshellKey(dir, name);
	const error = state.devshellErrors.get(key);
	if (error) return `devshell failed, ran without it:\n${error}`;
	const devshell = await state.devshells.get(key)?.pending;
	const file = devshell && (await newerNixFile(devshell));
	if (!file) return undefined;
	state.devshells.delete(key);
	state.outdated.add(key);
	return `devshell is older than ${file}; the next command loads it again.`;
};
export const devshellError = (dir: string, name?: string) => state.devshellErrors.get(devshellKey(dir, name));

export const switchTo = (pi: ExtensionAPI, ctx: ExtensionContext, next: Worktree | undefined) => {
	state.worktree = next;
	setSessionDir(ctx, next?.path, state.repo?.root);
	pi.appendEntry(ENTRY, next ?? { main: state.sessionCwd, guarded: state.guarded });
	if (next && ctx.hasUI) ctx.ui.notify(`Worktree ${next.path} on ${next.branch}`, "info");
};

/** Runs the project's setup command in a worktree just made, unless `skip` says why not. Returns what the agent has to know about it. */
export const setUp = async (root: string, made: Worktree, skip: string | false, signal?: AbortSignal): Promise<string> => {
	const command = made.copied && setupCommand(root);
	if (!command) return "";
	if (skip) return ` The project's setup command, \`${command}\`, did not run: ${skip}.`;
	const started = Date.now();
	let output = "";
	const failure = await createLocalBashOperations()
		.exec(command, made.path, { env: await env(made.path), signal, timeout: SETUP_S, onData: (data) => (output += data.toString()) })
		.then(({ exitCode }) => (exitCode === 0 ? undefined : `exit ${exitCode}`), (error: Error) => error.message);
	return failure ? ` The project's setup command, \`${command}\`, failed (${failure}):\n${lastLines(output, 20).content}` : ` The project's setup command, \`${command}\`, ran in ${duration(Date.now() - started)}.`;
};
/** Setup runs code of the repository, so only a project the user trusts gets it. */
export const untrusted = (ctx: ExtensionContext) => !ctx.isProjectTrusted() && "the user has not trusted this project (/trust)";

function setupCommand(root: string): string | undefined {
	const file = join(root, ".pi", "settings.json");
	try {
		const { worktree } = JSON.parse(readFileSync(file, "utf8")) as { worktree?: { setup?: unknown } };
		return typeof worktree?.setup === "string" ? worktree.setup.trim() || undefined : undefined;
	} catch {
		// pi reports a settings file it cannot read.
		return undefined;
	}
}

export function registerRuntime(pi: ExtensionAPI) {
	pi.on("user_bash", async (event) => {
		const local = createLocalBashOperations();
		const dir = state.worktree?.path ?? event.cwd;
		const shellEnv = await env(dir);
		const operations: BashOperations = {
			exec: (command, _cwd, options) => local.exec(command, dir, { ...options, env: { ...options.env, ...shellEnv } }),
		};
		return { operations };
	});

	pi.on("session_start", async (_event, ctx) => {
		state.sessionCwd = ctx.cwd;
		state.repo = await detectRepo(ctx.cwd);
		state.guarded = Boolean(state.repo && !state.repo.linked && state.repo.hasCommits);
		state.ponytailWarned = false;
		const saved = ctx.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === ENTRY)
			.at(-1);
		const data = saved?.type === "custom" ? (saved.data as Worktree | { main?: string; guarded?: boolean } | null | undefined) : undefined;
		if (data && "main" in data && typeof data.main === "string" && existsSync(data.main)) {
			state.sessionCwd = data.main;
			state.repo = (await detectRepo(data.main)) ?? state.repo;
			state.guarded = data.guarded ?? Boolean(state.repo && !state.repo.linked && state.repo.hasCommits);
			state.worktree = undefined;
			setSessionDir(ctx, data.main);
		} else {
			state.worktree = data && "path" in data && existsSync(data.path) ? data : undefined;
			setSessionDir(ctx, state.worktree?.path, state.repo?.root);
			// Its first commits must not start the guard when this session is resumed.
			if (state.repo && !state.repo.hasCommits) pi.appendEntry(ENTRY, { main: state.sessionCwd, guarded: state.guarded });
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType === "user" && !state.request) state.request = slug(event.prompt);
		event.systemPromptOptions.cwd = state.worktree?.path ?? state.sessionCwd;
		if (!state.repo) return;
		const skill = event.systemPromptOptions.skills?.find((candidate) => candidate.name === "ponytail");
		let body: string | undefined;
		if (skill) {
			try {
				body = stripFrontmatter(readFileSync(skill.filePath, "utf8")).trim();
			} catch {
				body = undefined;
			}
		}
		if (body) event.systemPromptOptions.sections = { ...event.systemPromptOptions.sections, ponytail: body };
		else if (!state.ponytailWarned && ctx.hasUI) {
			state.ponytailWarned = true;
			ctx.ui.notify("The ponytail skill is missing; codebase rules were not injected.", "warning");
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		setSessionDir(ctx, undefined);
		state.ponytailWarned = false;
	});
}
