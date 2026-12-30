import {
	type BashOperations,
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { EditStore } from "@oh-my-pi/pi-natives";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type Static, type TObject, Type } from "typebox";
import { hasPlaceholder, revealFor } from "../guards/secrets.ts";
import { sessions } from "../sessions/live.ts";
import { registerCompacted } from "./compacted.ts";
import { sessionPath, setSessionDir } from "./cwd.ts";
import { effectsOf } from "./effects.ts";
import { applyEnv, type Devshell, devshellStamp, findRoot, intact, newerNixFile, resolveDevshell, withoutDirenv } from "./devshell.ts";
import { structuredGrep } from "./grep.ts";
import { registerHandoff } from "./handoff.ts";
import { hashlineTools, sessionPatch } from "./hashline.ts";
import { registerInterrupt } from "./interrupt.ts";
import { trackedJob, trackedJobs } from "./jobs.ts";
import { readTextTool, structuredFind, structuredLs } from "./listing.ts";
import { createProject } from "./project.ts";
import { duration, lastLines, registerShell } from "./shell.ts";
import { NIX_SSHOPTS, registerSsh } from "./ssh.ts";
import { ASK_ENV, CHILD_ENV, LINK_ENV, registerChildLink } from "./link.ts";
import { trackedLike } from "./similar.ts";
import { clip, registerSubagent, summaryOf } from "./subagent.ts";
import {
	baseRef,
	carryChanges,
	checkoutRelative,
	createWorktree,
	deleteBranch,
	detectRepo,
	enterWorktree,
	fastForwardBranch,
	fastForwardMain,
	listWorktrees,
	matchesOrigin,
	mergedBranch,
	ownWorktrees,
	pruneWorktrees,
	type Repo,
	removeWorktree,
	remapPath,
	slug,
	type Worktree,
} from "./worktree.ts";

const ENTRY = "workspace-worktree";
/** How long a worktree change and the calls made beside it wait for each other. */
const TAKE_TURNS_MS = 30_000;
/** How long a project's setup command may take in a new worktree. */
const SETUP_S = 600;

/** macOS names screenshots with a narrow no-break space before AM or PM; a typed path has a plain one. */
export function withNarrowSpaces(absolute: string): string | undefined {
	if (existsSync(absolute) || !/ (AM|PM)\b/.test(absolute)) return undefined;
	const narrow = absolute.replace(/ (AM|PM)\b/g, "\u202f$1");
	return existsSync(narrow) ? narrow : undefined;
}
/** The command that prepares a new worktree of the project: `worktree.setup` in its `.pi/settings.json`. */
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

const NEEDS_WORKTREE =
	"The main checkout stays untouched. Call the worktree tool first (action create with a short kebab-case name, or enter with an existing branch); paths and git commands then resolve in that worktree.";

export default function (pi: ExtensionAPI) {
	let sessionCwd = process.cwd();
	let repo: Repo | undefined;
	// Only a repository with commits at session start requires a worktree; one made during the session does not.
	let guarded = false;
	let worktree: Worktree | undefined;
	let request = "";

	// The file tools read a relative .worktrees/<name> from the main checkout, so run's cwd does too.
	const cwd = (dir?: string) => {
		const base = worktree?.path ?? sessionCwd;
		if (!dir) return base;
		const raw = String(dir);
		const mapped = repo && worktree && /^\.worktrees(\/|$)/.test(raw) ? join(repo.root, raw) : raw;
		return resolve(base, mapped);
	};
	// Built-in tools resolve relative paths against ctx.cwd, which pi cannot change mid-session.
	const inCwd = <T extends ExtensionContext>(ctx: T, dir: string): T =>
		// An empty target: a proxy must return pi's fixed methods unbound when ctx itself is the target.
		new Proxy({} as T, {
			get(_target, key) {
				if (key === "cwd") return dir;
				const value: unknown = Reflect.get(ctx, key, ctx);
				return typeof value === "function" ? value.bind(ctx) : value;
			},
		});
	const remap = (path: unknown) => (typeof path === "string" && repo && worktree ? remapPath(path, repo.root, worktree.path) : path);
	/** Tools that only read; a mapped path falls back to the main checkout when the worktree has no such file. */
	const READ_ONLY = new Set(["read", "grep", "find", "ls", "read_text"]);
	const remapRead = (name: string, path: unknown) => {
		if (READ_ONLY.has(name) && typeof path === "string") {
			const raw = path.replace(/^@/, "");
			if (isAbsolute(raw)) return withNarrowSpaces(resolve(raw)) ?? path;
		}
		const mapped = remap(path);
		if (!READ_ONLY.has(name)) return mapped;
		const found = mapped === path || !worktree || existsSync(String(mapped)) ? mapped : path;
		return typeof found === "string" ? withNarrowSpaces(resolve(cwd(), found)) ?? found : found;
	};
	const needsWorktree = () => guarded && !worktree;
	/** The main checkout's copy of a path its worktree lacks, as for gitignored data that stays behind there. */
	const mainCopy = (absolute: string) => {
		const inside = repo && worktree && !existsSync(absolute) ? checkoutRelative(absolute, worktree.path) : undefined;
		const twin = repo && inside !== undefined ? join(repo.root, inside) : undefined;
		return twin && existsSync(twin) ? twin : undefined;
	};
	const inMainCheckout = (path: string) => Boolean(repo && checkoutRelative(resolve(sessionCwd, path.replace(/^@/, "")), repo.root) !== undefined);

	const devshells = new Map<string, { stamp: string; pending: Promise<Devshell | undefined> }>();
	const devshellErrors = new Map<string, string>();
	/** The devshells to resolve again although nothing at their root changed. */
	const outdated = new Set<string>();
	const devshellKey = (dir: string, name = "") => `${findRoot(dir) ?? dir}#${name}`;
	const devshellOf = async (dir: string, name?: string): Promise<Devshell | undefined> => {
		// A flake created or edited mid-session changes the stamp, so the next command gets its devshell.
		const stamp = devshellStamp(dir);
		const key = devshellKey(dir, name);
		const entry = devshells.get(key);
		if (entry?.stamp === stamp) {
			const known = await entry.pending;
			if (!known || intact(known.paths)) return known;
			// Garbage collection took a part of it; the first call to see that resolves it again.
			if (devshells.get(key) === entry) devshells.delete(key);
			return devshellOf(dir, name);
		}
		devshellErrors.delete(key);
		const pending = resolveDevshell(dir, name, outdated.delete(key)).catch((error: Error) => {
			devshellErrors.set(key, error.message.split("\n").filter((line) => line.trim()).slice(0, 5).join("\n"));
			devshells.delete(key);
			return undefined;
		});
		devshells.set(key, { stamp, pending });
		return pending;
	};
	const env = async (dir: string, name?: string): Promise<NodeJS.ProcessEnv> => {
		// A command a subagent runs is not the subagent: a pi it starts must not join the link or take the limits.
		const { [LINK_ENV]: _link, [ASK_ENV]: _ask, [CHILD_ENV]: _child, ...rest } = process.env;
		const own: NodeJS.ProcessEnv = { ...rest, NIX_SSHOPTS: rest.NIX_SSHOPTS ?? NIX_SSHOPTS };
		const devshell = name === "none" ? undefined : await devshellOf(dir, name);
		// The directory whose .envrc pi started under keeps what that sets; any other, and none, get the environment without it.
		const home = own.DIRENV_DIR?.replace(/^-/, "");
		if (home && name !== "none" && (dir === home || dir.startsWith(`${home}/`))) return applyEnv(own, devshell);
		const base = withoutDirenv(own);
		const launched = base.IN_NIX_SHELL && (name === "none" || findRoot(dir) !== findRoot(sessionCwd)) ? await devshellOf(sessionCwd) : undefined;
		return applyEnv(base, devshell, launched);
	};
	/** Why `dir`'s devshell lacks a program: it failed to load, or a Nix file changed since, and then the next command loads it again. */
	const devshellProblem = async (dir: string, name?: string): Promise<string | undefined> => {
		const key = devshellKey(dir, name);
		const error = devshellErrors.get(key);
		if (error) return `devshell failed, ran without it:\n${error}`;
		const devshell = await devshells.get(key)?.pending;
		const file = devshell && (await newerNixFile(devshell));
		if (!file) return undefined;
		devshells.delete(key);
		outdated.add(key);
		return `devshell is older than ${file}; the next command loads it again.`;
	};

	const switchTo = (ctx: ExtensionContext, next: Worktree | undefined) => {
		worktree = next;
		setSessionDir(ctx, next?.path, repo?.root);
		pi.appendEntry(ENTRY, next ?? { main: sessionCwd, guarded });
		if (next && ctx.hasUI) ctx.ui.notify(`Worktree ${next.path} on ${next.branch}`, "info");
	};

	/** Runs the project's setup command in a worktree just made, unless `skip` says why not. Returns what the agent has to know about it. */
	const setUp = async (root: string, made: Worktree, skip: string | false, signal?: AbortSignal): Promise<string> => {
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
	const untrusted = (ctx: ExtensionContext) => !ctx.isProjectTrusted() && "the user has not trusted this project (/trust)";

	/** Gives a write whose text shows a secret as a placeholder the value back, when the file has it already. */
	const keepSecrets = (tool: string, input: Record<string, unknown>, dir: string) => {
		const texts = ["content", "old_string", "new_string", "input"].filter((key) => typeof input[key] === "string" && hasPlaceholder(input[key]));
		if (READ_ONLY.has(tool) || texts.length === 0) return;
		const effect = effectsOf(tool, input, dir);
		const before = effect.kind === "write" ? effect.paths.map((path) => (existsSync(path) ? readFileSync(path, "utf8") : "")).join("\n") : "";
		for (const key of texts) input[key] = revealFor(String(input[key]), before);
	};

	const override = <P extends TObject, D, S>(factory: (dir: string) => ToolDefinition<P, D, S>, options: { exposure?: "codemode" | "deferred" } = {}) => {
		const template = factory(sessionCwd);
		pi.registerTool({
			...template,
			exposure: options.exposure ?? template.exposure,
			async execute(id, params, signal, onUpdate, ctx) {
				const input = { ...params };
				if ("path" in input && typeof input.path === "string") Object.assign(input, { path: remapRead(template.name, input.path) });
				if ("paths" in input && Array.isArray(input.paths)) Object.assign(input, { paths: input.paths.map(remap) });
				if ("input" in input && typeof input.input === "string") Object.assign(input, { input: sessionPatch(ctx, input.input) });
				const dir = cwd();
				keepSecrets(template.name, input, dir);
				try {
					return await factory(dir).execute(id, input, signal, onUpdate, inCwd(ctx, dir));
				} catch (error) {
					if (!READ_ONLY.has(template.name) || !("path" in input) || typeof input.path !== "string" || !(error instanceof Error)) throw error;
					// A read of a path the tree lacks is most often a guess one directory off, or data only the main checkout has.
					const near = await trackedLike(dir, input.path);
					const twin = mainCopy(resolve(dir, input.path));
					if (near.length === 0 && !twin) throw error;
					const hints = [twin && `The main checkout has it at ${twin}; relative paths resolve in the worktree.`, near.length > 0 && `Nearest tracked paths: ${near.join(", ")}`];
					throw new Error([error.message, ...hints].filter(Boolean).join("\n"), { cause: error });
				}
			},
		});
	};

	const store = new EditStore();
	const hashline = hashlineTools(store);
	override(hashline.read);
	// Not in the prompt: replace does the same and fails far less often. Scripts can call it.
	override(hashline.edit, { exposure: "deferred" });
	override(hashline.replace);
	override(hashline.write);
	override(structuredGrep);
	override(structuredFind, { exposure: "codemode" });
	override(structuredLs, { exposure: "codemode" });
	override(readTextTool, { exposure: "codemode" });

	// pi's own bash would run commands past the guards and outside the devshell; run replaces it.
	pi.registerTool({ ...createBashToolDefinition(sessionCwd), exposure: "hidden" });
	const ssh = registerSsh(pi, () => env(cwd()), (path) => cwd(path));
	registerShell(pi, { cwd, env, devshellError: (dir, name) => devshellErrors.get(devshellKey(dir, name)), devshellProblem, sshCommand: ssh.command });
	registerSubagent(pi, { cwd: () => cwd(), env });
	registerHandoff(pi, { cwd, env });
	/** Why a worktree must stay: a running job has its directory, or another session works in it. */
	const busyWith = (path: string) => {
		const inside = (dir: string) => dir === path || dir.startsWith(`${path}/`);
		const job = trackedJobs().find(({ status, cwd }) => status === "running" && inside(cwd));
		if (job) return `a running job uses ${job.cwd}`;
		const other = sessions().find(({ pid, cwd }) => pid !== process.pid && inside(cwd));
		return other && `the session "${other.name}" works in it`;
	};
	const link = process.env[LINK_ENV];
	if (link) registerChildLink(pi, link);
	registerInterrupt(pi);
	registerCompacted(pi);
	const sleeps = new Map<string, () => void>();
	pi.registerTool({
		name: "sleep",
		label: "Sleep",
		description: "Wait up to 300 seconds, for polling loops in scripts, which have no timers.",
		parameters: Type.Object({
			seconds: Type.Optional(Type.Number({ description: "Seconds to wait, at most 300." })),
			token: Type.Optional(Type.String({ description: "Internal: poll() uses this to cancel its deadline sleep." })),
			cancel: Type.Optional(Type.String({ description: "Internal: cancel the sleep with this token." })),
		}),
		exposure: "codemode",
		async execute(_id, input: { seconds?: number; token?: string; cancel?: string }, signal) {
			if (input.cancel !== undefined) {
				sleeps.get(input.cancel)?.();
				return { content: [{ type: "text", text: "Cancelled sleep" }], details: undefined };
			}
			if (typeof input.seconds !== "number") throw new Error("sleep needs seconds");
			const ms = Math.min(300, Math.max(0, input.seconds)) * 1000;
			await new Promise<void>((done) => {
				let timer: NodeJS.Timeout;
				let finished = false;
				const finish = () => {
					if (finished) return;
					finished = true;
					clearTimeout(timer);
					if (input.token !== undefined) sleeps.delete(input.token);
					signal?.removeEventListener("abort", finish);
					done();
				};
				if (input.token !== undefined) sleeps.set(input.token, finish);
				timer = setTimeout(finish, ms);
				signal?.addEventListener("abort", finish, { once: true });
			});
			if (signal?.aborted) throw new Error("Sleep interrupted");
			return { content: [{ type: "text", text: `Slept ${ms / 1000}s` }], details: undefined };
		},
	});

	pi.on("user_bash", async (event) => {
		const local = createLocalBashOperations();
		const dir = worktree?.path ?? event.cwd;
		const shellEnv = await env(dir);
		const operations: BashOperations = {
			exec: (command, _cwd, options) => local.exec(command, dir, { ...options, env: { ...options.env, ...shellEnv } }),
		};
		return { operations };
	});

	pi.on("session_start", async (_event, ctx) => {
		sessionCwd = ctx.cwd;
		repo = await detectRepo(ctx.cwd);
		guarded = Boolean(repo && !repo.linked && repo.hasCommits);
		const saved = ctx.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === ENTRY)
			.at(-1);
		const data = saved?.type === "custom" ? (saved.data as Worktree | { main?: string; guarded?: boolean } | null | undefined) : undefined;
		if (data && "main" in data && typeof data.main === "string" && existsSync(data.main)) {
			sessionCwd = data.main;
			repo = (await detectRepo(data.main)) ?? repo;
			guarded = data.guarded ?? Boolean(repo && !repo.linked && repo.hasCommits);
			worktree = undefined;
			setSessionDir(ctx, data.main);
		} else {
			worktree = data && "path" in data && existsSync(data.path) ? data : undefined;
			setSessionDir(ctx, worktree?.path, repo?.root);
			// Its first commits must not start the guard when this session is resumed.
			if (repo && !repo.hasCommits) pi.appendEntry(ENTRY, { main: sessionCwd, guarded });
		}
	});

	pi.on("before_agent_start", (event) => {
		if (event.messageType === "user" && !request) request = slug(event.prompt);
		event.systemPromptOptions.cwd = worktree?.path ?? sessionCwd;
	});

	pi.on("session_shutdown", (_event, ctx) => setSessionDir(ctx, undefined));

	const outside = (path: unknown) => typeof path === "string" && isAbsolute(path) && ![repo?.root, worktree?.path].some((root) => root && (path === root || path.startsWith(`${root}/`)));
	/** Whether a call resolves something against the session's checkout: not one on a host, in another repository, or with an absolute path outside. */
	const usesCheckout = (tool: string, input: Record<string, unknown>) => {
		if (tool === "run") return !input.host && !outside(input.cwd);
		if (tool === "github") return !input.repo && !outside(input.cwd);
		if (tool === "transfer") return !outside(input.local);
		if (tool === "nix") return !outside(input.flake);
		return ["read", "read_text", "grep", "find", "ls", "edit", "write", "replace", "lsp", "subagent"].includes(tool) && !outside(input.path);
	};
	/** The calls under way in the checkout, by id, and the worktree change that waits for them or runs. */
	const usingCheckout = new Map<string, string>();
	let changing: string | undefined;
	/** The scripts that made such a call. */
	const scriptsHere = new Set<string>();
	pi.on("tool_execution_end", ({ toolCallId }) => {
		usingCheckout.delete(toolCallId);
		if (changing === toolCallId) changing = undefined;
	});
	pi.on("tool_call", async (event, ctx) => {
		const { toolCallId, toolName, parentToolCallId } = event;
		const input: Record<string, unknown> = event.input;
		const changes = toolName === "worktree" && input.action !== "list" && !outside(input.repo);
		if (changes || usesCheckout(toolName, input)) {
			const owner = ctx.sessionManager.getSessionId();
			// Calls made side by side take effect as if one after another: later ones wait for a change, and a change for the earlier ones.
			const until = Date.now() + TAKE_TURNS_MS;
			while (changing) {
				if (Date.now() > until) return { block: true, reason: "Another worktree action is still running; call this again once it has returned." };
				await delay(50);
			}
			if (changes) {
				changing = toolCallId;
				while (usingCheckout.size > 0 && Date.now() < until) await delay(50);
				const script = input.action === "create" || input.action === "enter" ? [...scriptsHere].map((id) => trackedJob(owner, id)).find((job) => job?.status === "running") : undefined;
				const busy = script ? `background script ${script.id} (${script.label})` : [...usingCheckout.values()].join("; ");
				if (busy) {
					changing = undefined;
					return { block: true, reason: `Still working in this checkout: ${busy}. Wait for it or kill it with job, then call worktree again.` };
				}
			} else {
				const parent = parentToolCallId && trackedJob(owner, parentToolCallId);
				if (parent && parent.status === "running" && parent.cwd !== cwd())
					return { block: true, reason: "The background script's checkout changed. Restart it in the intended checkout; for a command that needs none, pass an absolute cwd outside it." };
				if (parentToolCallId) scriptsHere.add(parentToolCallId);
				usingCheckout.set(toolCallId, clip(`${toolName} ${summaryOf(input) ?? ""}`, 80));
			}
		}
		if (worktree && !existsSync(worktree.path)) switchTo(ctx, undefined);
		if (!needsWorktree()) return;
		const effect = effectsOf(event.toolName, input, cwd());
		if (effect.kind === "write" && effect.paths.some(inMainCheckout)) return { block: true, reason: NEEDS_WORKTREE };
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "github" || event.isError) return;
		const { op, cwd: dir, until } = event.input;
		const result = event.structuredContent as { pr?: { mergedAt?: string | null; url?: string }; conclusion?: string } | undefined;
		if (op !== "pr_merge" && !((op === "ship" || (op === "pr_watch" && until !== "checks")) && result?.conclusion === "merged")) return;
		if (!result?.pr?.mergedAt || !result.pr.url) return;
		const root = (await detectRepo(sessionPath(ctx, typeof dir === "string" ? dir : ".")))?.mainRoot;
		// A session opened in someone else's worktree leaves the main checkout to its owner.
		if (!root || (repo?.linked && root === repo.mainRoot) || !(await matchesOrigin(root, result.pr.url))) return;
		const base = await baseRef(root);
		const main = await fastForwardMain(root, base);
		if (!main) return;
		return { content: [...event.content, { type: "text" as const, text: `\n${base.replace(/^origin\//, "")} in ${root} is at ${main.slice(0, 12)}; worktree prune removes the merged worktree.` }], structuredContent: { ...result, main } };
	});

const worktreeParams = Type.Object({
		action: Type.Union([
			Type.Literal("create"),
			Type.Literal("enter"),
			Type.Literal("remove"),
			Type.Literal("exit"),
			Type.Literal("list"),
			Type.Literal("prune"),
			Type.Literal("carry"),
			Type.Literal("ff_main"),
		]),
		name: Type.Optional(
			Type.String({
				description: "create: short kebab-case name for the new branch and directory. enter: an existing local or origin branch. remove: the branch whose worktree to delete instead of the current one; required with repo. ff_main: the branch or commit to fast-forward the default branch to.",
			}),
		),
		paths: Type.Optional(Type.Array(Type.String(), { description: "carry: paths changed in the main checkout to move into this worktree." })),
		force: Type.Optional(Type.Boolean({ description: "remove, exit: discard uncommitted changes." })),
		repo: Type.Optional(
			Type.String({
				description:
					"Another repository's main checkout (absolute path) to run create, enter, remove, list, prune, or ff_main in. The session stays where it is; run commands in the new worktree through run's cwd.",
			}),
		),
	});
	const checkout = Type.Object({
		path: Type.String(), active: Type.Boolean(),
		branch: Type.Union([Type.String(), Type.Null()]),
		base: Type.Union([Type.String(), Type.Null()]),
		commit: Type.Union([Type.String(), Type.Null()]),
	});
	const reply = async (message?: string, root = repo?.root, made?: Worktree) => {
		const current = worktree?.path ?? repo?.root ?? cwd();
		const path = made?.path ?? (root && root !== repo?.root ? root : current);
		const entries = !made && root ? await listWorktrees(root === repo?.root ? repo.mainRoot : root) : [];
		const identity = (path: string, branch?: string, commit?: string) => ({
			path, branch: branch ?? null, commit: commit ?? null, active: path === current,
			base: made?.base ?? (path === worktree?.path ? worktree.base : null),
		});
		const target = made ?? entries.find((entry) => entry.path === path);
		const worktrees = entries.filter((entry) => entry.managed).map((w) => identity(w.path, w.branch, w.commit));
		const output = message ?? (worktrees.map((w) => `${w.active ? "* " : "  "}${w.path} ${w.branch ?? "(detached)"}`).join("\n") || "No worktrees under .worktrees/.");
		return {
			content: [{ type: "text" as const, text: output }],
			details: undefined,
			structuredContent: { output, cwd: cwd(), ...identity(path, target?.branch, target?.commit), ...(message === undefined ? { worktrees } : {}) },
		};
	};
	const startOf = (w: Worktree) => {
		const copies = [...(existsSync(join(w.path, ".pre-commit-config.yaml")) ? [".pre-commit-config.yaml"] : []), ...(w.copied ?? [])];
		const more = copies.length > 8 ? ` and ${copies.length - 8} more` : "";
		return `branch ${w.branch} (from ${w.base} at ${w.commit}${copies.length > 0 ? `, with ${copies.slice(0, 8).join(", ")}${more} of the main checkout` : ""})`;
	};
	/** The branches prune treats as merged: origin's default branch and its local copy. */
	const mergeBases = (base: string) => (base.startsWith("origin/") ? [base, base.slice("origin/".length)] : [base]);
	const pruneText = (removed: string[], kept: string[]) =>
		[...(removed.length ? [`Removed:\n${removed.join("\n")}`] : []), ...(kept.length ? [`Kept:\n${kept.join("\n")}`] : [])].join("\n") || "Nothing merged to prune.";
	/** Fast-forwards the default branch to `target`, or to origin's copy of it. */
	const fastForwardDefault = async (root: string, target: string | undefined) => {
		const base = await baseRef(root);
		const main = base.replace(/^origin\//, "");
		if (main === "HEAD") throw new Error("No default branch (main or master) to fast-forward.");
		return `${await fastForwardBranch(root, main, target ?? base)} This is local; push only when the user asked.`;
	};
	const removeNamed = async (root: string, branch: string, force: boolean) => {
		const target = (await ownWorktrees(root)).find((w) => w.branch === branch);
		if (!target) throw new Error(`No worktree of branch ${branch} under ${root}/.worktrees/.`);
		const refusal = busyWith(target.path) ?? await removeWorktree(root, target.path, force);
		if (refusal) throw new Error(refusal);
		await fastForwardMain(root, await baseRef(root));
		return reply(`Removed ${target.path}; branch ${branch} is kept.`, root);
	};
	/** Worktree actions in a repository other than the session's; the session's directory stays unchanged. */
	const inOtherRepo = async (root: string, input: Static<typeof worktreeParams>) => {
		const hint = "Run commands there with run's cwd and use absolute file paths; this session's directory is unchanged.";
		switch (input.action) {
			case "create":
			case "enter": {
				if (!input.name) throw new Error(`${input.action} needs a name.`);
				const made = input.action === "create" ? await createWorktree(root, input.name) : await enterWorktree(root, input.name);
				if (input.action === "create") await fastForwardMain(root, made.base);
				return reply(`Worktree ${made.path} on ${startOf(made)}. ${hint}${await setUp(root, made, "this session belongs to another project")}`, root, made);
			}
			case "remove": {
				if (!input.name) throw new Error("remove with repo needs the branch name of the worktree.");
				return removeNamed(root, input.name, input.force ?? false);
			}
			case "list": {
				return reply(undefined, root);
			}
			case "prune": {
				const base = await baseRef(root);
				const { removed, kept } = await pruneWorktrees(root, mergeBases(base), { busy: busyWith });
				await fastForwardMain(root, base);
				return reply(pruneText(removed, kept), root);
			}
			case "ff_main":
				return reply(await fastForwardDefault(root, input.name), root);
			case "exit":
				throw new Error("exit applies to this session's worktree; call it without repo.");
			case "carry":
				throw new Error("carry works only in this session's repository.");
		}
		throw new Error(`Unknown action ${String(input.action)}.`);
	};
	pi.registerTool({
		name: "worktree",
		label: "Worktree",
		executionMode: "sequential",
		description:
			"Control this session's git worktree under .worktrees/, or with repo, worktrees of another repository. create: a new branch from the default branch. enter: an existing branch, reusing its worktree. remove: delete the current worktree, or with name that branch's worktree, and keep its branch. exit: leave the current worktree, remove it, and return to the main checkout; a merged branch is deleted and an unmerged one kept. list. prune: delete clean worktrees whose work is merged (one without commits only after a day), the current one and a detached one included, and their branches; call it once a branch merges. carry: move uncommitted changes to paths in the main checkout (such as a file the user edited there) into the current worktree, leaving the main checkout clean. ff_main: fast-forward the default branch to name, else this worktree's branch unless origin already merged it, else origin's default branch; anything but a fast-forward is refused, and nothing is pushed. A call made beside a worktree change takes effect before or after it, in the order made. create and enter are refused while a background script works in the checkout; one that only reaches a host or an absolute cwd outside it goes on. Writes in the main checkout are blocked until create or enter. Results include path, branch, commit, base, active, session cwd and output. list also returns worktrees.",
		promptSnippet: "Create, enter, exit, remove, list, or prune .worktrees/ worktrees; carry main-checkout changes in; fast-forward main. Create one before writing",
		parameters: worktreeParams,
		outputSchema: Type.Object({ ...checkout.properties, output: Type.String(), cwd: Type.String(), worktrees: Type.Optional(Type.Array(checkout)) }),
		async execute(_id, input: Static<typeof worktreeParams>, signal, _onUpdate, ctx) {
			if (!worktree && !repo?.hasCommits) repo = await detectRepo(sessionCwd);
			if (input.repo) {
				const other = await detectRepo(resolve(cwd(), input.repo.replace(/^@/, "")));
				if (!other) throw new Error(`${input.repo} is not in a git repository.`);
				if (other.root !== repo?.root) {
					if (other.linked) throw new Error(`${other.root} is a linked worktree; pass its main checkout.`);
					if (!other.hasCommits) throw new Error(`${other.root} has no commits; work in it directly.`);
					return inOtherRepo(other.root, input);
				}
			}
			if (!repo) return reply("Not in a git repository; nothing to do.");
			if (repo.linked && input.action !== "exit" && input.action !== "list")
				return reply(`The session started in linked worktree ${repo.root}; use exit to return to ${repo.mainRoot}.`);
			if (!repo.hasCommits) return reply("The repository has no commits; work in it directly.");
			const { root } = repo;
			switch (input.action) {
				case "create":
				case "enter": {
					if (!input.name) throw new Error(`${input.action} needs a name.`);
					const next = input.action === "create" ? await createWorktree(root, input.name) : await enterWorktree(root, input.name);
					switchTo(ctx, next);
					// A repository that had no commits when the session started is guarded too, once the session works in worktrees.
					guarded = true;
					if (input.action === "create") await fastForwardMain(root, next.base);
					return reply(`Now in worktree ${next.path} on ${startOf(next)}. All paths resolve there; the main checkout stays untouched.${await setUp(root, next, untrusted(ctx), signal)}`, root, next);
				}
				case "remove": {
					if (input.name && input.name !== worktree?.branch) return removeNamed(root, input.name, input.force ?? false);
					if (!worktree) return reply("No current worktree to remove.");
					const refusal = busyWith(worktree.path) ?? await removeWorktree(root, worktree.path, input.force ?? false);
					if (refusal) throw new Error(refusal);
					const gone = worktree;
					switchTo(ctx, undefined);
					await fastForwardMain(root, await baseRef(root));
					return reply(`Removed ${gone.path}; branch ${gone.branch} is kept.${guarded ? " Create or enter a worktree before the next write." : ""}`);
				}
				case "exit": {
					const mainRoot = repo.linked ? repo.mainRoot : root;
					const path = worktree?.path ?? repo.root;
					const listed = await ownWorktrees(mainRoot);
					const target = listed.find((w) => w.path === path) ?? (worktree?.path === path ? worktree : undefined);
					if (!target) return reply("No current worktree to exit.");
					const refusal = busyWith(target.path) ?? await removeWorktree(mainRoot, target.path, input.force ?? false);
					if (refusal) throw new Error(refusal);
					sessionCwd = mainRoot;
					const previous = repo;
					repo = (await detectRepo(mainRoot)) ?? repo;
					if (previous.linked) guarded = Boolean(repo && repo.hasCommits);
					switchTo(ctx, undefined);
					// The session directory is the main checkout now, even when the session started in the worktree.
					setSessionDir(ctx, mainRoot);
					const base = await baseRef(mainRoot);
					let branch = target.branch ? `; branch ${target.branch} kept` : "";
					const tip = target.branch && (await mergedBranch(mainRoot, base, target.branch));
					if (target.branch && tip) {
						const deleted = await deleteBranch(mainRoot, target.branch, tip);
						branch = deleted ? `; branch ${target.branch} deleted (merged)` : `; branch ${target.branch} kept`;
					}
					await fastForwardMain(mainRoot, base);
					return reply(`Left ${target.path}; now in ${mainRoot}${branch}.${guarded ? " Create or enter a worktree before the next write." : ""}`);
				}
				case "list": {
					return reply();
				}
				case "prune": {
					const base = await baseRef(root);
					const { removed, kept } = await pruneWorktrees(root, mergeBases(base), {
						// Leave the worktree before git deletes the directory this session stands in.
						before: (path) => {
							if (worktree?.path === path) switchTo(ctx, undefined);
						},
						busy: busyWith,
					});
					if (worktree && !existsSync(worktree.path)) switchTo(ctx, undefined);
					await fastForwardMain(root, base);
					return reply(pruneText(removed, kept), root);
				}
				case "carry": {
					if (!worktree) throw new Error("Create or enter a worktree first.");
					if (!input.paths?.length) throw new Error("carry needs paths.");
					const status = await carryChanges(root, worktree.path, input.paths.map((p) => p.replace(/^@/, "")));
					return reply(`Moved into ${worktree.path}:\n${status}`);
				}
				case "ff_main": {
					const base = await baseRef(root);
					// A branch origin already merged cannot fast-forward main; origin's default branch holds it.
					// With repo, only the named target counts: the session's own worktree branch is another checkout.
					const merged = worktree && (await mergedBranch(root, base, worktree.branch));
					return reply(await fastForwardDefault(root, input.name ?? (input.repo || merged ? undefined : worktree?.branch)));
				}
			}
			throw new Error(`Unknown action ${String(input.action)}.`);
		},
	});

	const projectParams = Type.Object({
		name: Type.String({ description: "Directory and repository name, a plain name such as `halation`" }),
		parent: Type.Optional(Type.String({ description: "Directory to create it in; ~/Projects by default" })),
	});

	pi.registerTool({
		name: "project",
		label: "Project",
		executionMode: "sequential",
		exposure: "deferred",
		namespace: { name: "project", description: "Create a new project under ~/Projects, a git repository on main, and move this session into it." },
		description:
			"Create a new project: a directory, by default under ~/Projects, that is a git repository on main with one empty initial commit, then move this session into it. Refuses a path that already exists. A fresh repository has nothing to protect, so writes go to the checkout itself without a worktree.",
		promptSnippet: "Create a new project directory and repository, and work in it",
		parameters: projectParams,
		async execute(_id, input: Static<typeof projectParams>, _signal, _onUpdate, ctx) {
			const parent = input.parent && !input.parent.startsWith("~") ? sessionPath(ctx, input.parent) : input.parent;
			const path = await createProject(input.name, parent);
			sessionCwd = path;
			repo = await detectRepo(path);
			guarded = false;
			switchTo(ctx, undefined);
			setSessionDir(ctx, path);
			return {
				content: [
					{
						type: "text" as const,
						text: `Created ${path} on main with an initial commit; paths now resolve there. This session's evidence stays in the store of the project it started in; a session started here records into its own.`,
					},
				],
				details: undefined,
			};
		},
	});

	pi.registerCommand("worktree", {
		description: "Create the session's git worktree: /worktree <name>",
		handler: async (args, ctx) => {
			if (worktree) return ctx.ui.notify(`Already in ${worktree.path}`, "info");
			if (!repo?.hasCommits) repo = await detectRepo(sessionCwd);
			if (!repo || repo.linked || !repo.hasCommits) return ctx.ui.notify("No worktree needed here", "info");
			const made = await createWorktree(repo.root, args.trim() || request || "work");
			switchTo(ctx, made);
			const note = await setUp(repo.root, made, untrusted(ctx));
			if (note) ctx.ui.notify(note.trim(), "info");
		},
	});
}
