import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type Static, Type } from "typebox";
import { sessionPath, setSessionDir } from "../base/cwd.ts";
import { effectsOf } from "../base/effects.ts";
import { trackedJob, trackedJobs } from "../base/jobs.ts";
import {
	cwd,
	currentRequest,
	inMainCheckout,
	needsWorktree,
	getGuarded,
	getRepo,
	getSessionCwd,
	getWorktree,
	setGuarded,
	setRepo,
	setSessionCwd,
	setUp,
	switchTo,
	TAKE_TURNS_MS,
	untrusted,
} from "../base/runtime.ts";
import { clip, summaryOf } from "../base/text.ts";
import { sessions } from "../sessions/live.ts";
import { registerCompacted } from "./compacted.ts";
import {
	baseRef,
	carryChanges,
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
	removeWorktree,
	slug,
	type Repo,
	type Worktree,
} from "./worktree.ts";

const NEEDS_WORKTREE =
	"The main checkout stays untouched. Call the worktree tool first (action create with a short kebab-case name, or enter with an existing branch); paths and git commands then resolve in that worktree.";

export default function (pi: ExtensionAPI) {
	let repo: Repo | undefined = getRepo();
	let worktree: Worktree | undefined = getWorktree();
	let guarded = getGuarded();
	let sessionCwd = getSessionCwd();
	const refresh = () => {
		repo = getRepo();
		worktree = getWorktree();
		guarded = getGuarded();
		sessionCwd = getSessionCwd();
	};
	const switchToLocal = (ctx: ExtensionContext, next: Worktree | undefined) => {
		worktree = next;
		switchTo(pi, ctx, next);
	};
	const busyWith = (path: string) => {
		const inside = (dir: string) => dir === path || dir.startsWith(`${path}/`);
		const job = trackedJobs().find(({ status, cwd }) => status === "running" && inside(cwd));
		if (job) return `a running job uses ${job.cwd}`;
		const other = sessions().find(({ pid, cwd }) => pid !== process.pid && inside(cwd));
		return other && `the session "${other.name}" works in it`;
	};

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
		refresh();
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
		if (worktree && !existsSync(worktree.path)) switchToLocal(ctx, undefined);
		if (!needsWorktree()) return;
		const effect = effectsOf(event.toolName, input, cwd());
		if (effect.kind === "write" && effect.paths.some(inMainCheckout)) return { block: true, reason: NEEDS_WORKTREE };
	});

	pi.on("tool_result", async (event, ctx) => {
		refresh();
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
			refresh();
			if (!worktree && !repo?.hasCommits) setRepo((repo = await detectRepo(sessionCwd)));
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
					switchToLocal(ctx, next);
					// A repository that had no commits when the session started is guarded too, once the session works in worktrees.
					setGuarded((guarded = true));
					if (input.action === "create") await fastForwardMain(root, next.base);
					return reply(`Now in worktree ${next.path} on ${startOf(next)}. All paths resolve there; the main checkout stays untouched.${await setUp(root, next, untrusted(ctx), signal)}`, root, next);
				}
				case "remove": {
					if (input.name && input.name !== worktree?.branch) return removeNamed(root, input.name, input.force ?? false);
					if (!worktree) return reply("No current worktree to remove.");
					const refusal = busyWith(worktree.path) ?? await removeWorktree(root, worktree.path, input.force ?? false);
					if (refusal) throw new Error(refusal);
					const gone = worktree;
					switchToLocal(ctx, undefined);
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
					setSessionCwd((sessionCwd = mainRoot));
					const previous = repo;
					setRepo((repo = (await detectRepo(mainRoot)) ?? repo));
					if (previous.linked) setGuarded((guarded = Boolean(repo && repo.hasCommits)));
					switchToLocal(ctx, undefined);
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
							if (worktree?.path === path) switchToLocal(ctx, undefined);
						},
						busy: busyWith,
					});
					if (worktree && !existsSync(worktree.path)) switchToLocal(ctx, undefined);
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

	pi.registerCommand("worktree", {
		description: "Create the session's git worktree: /worktree <name>",
		handler: async (args, ctx) => {
			refresh();
			if (worktree) return ctx.ui.notify(`Already in ${worktree.path}`, "info");
			if (!repo?.hasCommits) setRepo((repo = (await detectRepo(sessionCwd)) ?? repo));
			if (!repo || repo.linked || !repo.hasCommits) return ctx.ui.notify("No worktree needed here", "info");
			const made = await createWorktree(repo.root, args.trim() || currentRequest() || "work");
			switchToLocal(ctx, made);
			const note = await setUp(repo.root, made, untrusted(ctx));
			if (note) ctx.ui.notify(note.trim(), "info");
		},
	});
	registerCompacted(pi);
}
