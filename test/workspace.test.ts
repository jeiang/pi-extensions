import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { fromNulEnv, intact, storePaths } from "../extensions/workspace/devshell.ts";
import codemode from "../extensions/codemode/index.ts";
import workspace from "../extensions/workspace/index.ts";
import { HANDOFF_SCRIPT, handoffProblem } from "../extensions/workspace/handoff.ts";
import { releaseJobs, trackedJob, trackJob } from "../extensions/workspace/jobs.ts";
import { launchScript, writeLaunch } from "../extensions/workspace/pane.ts";
import { brokenMux, closestId, jobCommand, lastLines, progressBar, ttyCommand, ttyOutput, waitBound } from "../extensions/workspace/shell.ts";
import { childArgs, loadAgents, registerSubagent, sessionDigest, sessionExists, sessionTail } from "../extensions/workspace/subagent.ts";
import { carryChanges, createWorktree, fastForwardBranch, pruneWorktrees, remapPath, removeWorktree } from "../extensions/workspace/worktree.ts";
import { type Call, createTestSession, type Reply, scriptedProviders } from "./harness.ts";

test("a long watch stays readable when it finishes after a full history of short jobs", async () => {
	const owner = "retention";
	const watch = Promise.withResolvers<{ text: string }>();
	const late = trackJob(owner, "late", "github watch", "watch", ".", watch.promise);
	for (let i = 0; i < 100; i++) {
		await trackJob(owner, String(i), "script", "script", ".", Promise.resolve({ text: "ok" })).done;
	}
	watch.resolve({ text: "finished" });
	await late.done;
	assert.equal(trackedJob(owner, "late"), late);
	assert.equal(trackedJob(owner, "0"), undefined);
	releaseJobs(owner);
});

function repo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ws-repo-")));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("config", "commit.gpgsign", "false");
	writeFileSync(join(dir, "README"), "hi\n");
	git("add", "README");
	git("commit", "-q", "-m", "init");
	return dir;
}

async function session(cwd: string, replies: Reply[]) {
	const calls: Call[] = [];
	const { session } = await createTestSession({
		extensions: [scriptedProviders((_m, _c, i) => replies[i] ?? { text: "done" }, calls), workspace],
		model: ["p1", "m"],
		cwd,
		// run is codemode-only; activating it declares it, as for a subagent that lists it.
		settings: { defaultTools: ["+run"] },
	});
	return { session, calls };
}

const toolResults = (s: Awaited<ReturnType<typeof session>>["session"]) =>
	s.messages.flatMap((m) => (m.role === "toolResult" ? [m.content.map((c) => (c.type === "text" ? c.text : "")).join("")] : []));

test("a repository with no commits at session start is guarded once a worktree was used", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ws-fresh-")));
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
	writeFileSync(join(dir, "README"), "hi\n");
	const { session: s } = await session(dir, [
		{ tool: "write", args: { path: "early.txt", content: "allowed\n" } },
		{ tool: "run", args: { command: "git add -A && git -c user.email=t@example.com -c user.name=t -c commit.gpgsign=false commit -qm init" } },
		{ tool: "worktree", args: { action: "create", name: "feature" } },
		{ tool: "worktree", args: { action: "exit" } },
		{ tool: "write", args: { path: "late.txt", content: "blocked\n" } },
	]);
	await s.prompt("start the project");
	s.dispose();
	assert.equal(readFileSync(join(dir, "early.txt"), "utf8"), "allowed\n");
	assert.match(toolResults(s).at(-1) ?? "", /worktree tool first/);
	assert.equal(existsSync(join(dir, "late.txt")), false);
});

test("writes to the main checkout are blocked until a worktree exists, then land in it", async () => {
	const dir = repo();
	const { session: s } = await session(dir, [
		{ tool: "write", args: { path: "a.txt", content: "early\n" } },
		{ tool: "worktree", args: { action: "create", name: "add-a" } },
		{ tool: "write", args: { path: "a.txt", content: "new\n" } },
		{ tool: "write", args: { path: join(dir, "b.txt"), content: "abs\n" } },
	]);
	await s.prompt("Add the a file");
	s.dispose();
	const worktree = join(dir, ".worktrees", "add-a");
	assert.match(toolResults(s)[0] ?? "", /worktree tool first/);
	assert.equal(readFileSync(join(worktree, "a.txt"), "utf8"), "new\n");
	assert.equal(readFileSync(join(worktree, "b.txt"), "utf8"), "abs\n");
	assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }), "");
	assert.equal(execFileSync("git", ["branch", "--show-current"], { cwd: worktree, encoding: "utf8" }).trim(), "add-a");
});

test("a project's setup command runs in a new worktree only when the user trusts the project", async () => {
	for (const trusted of [false, true]) {
		const dir = repo();
		mkdirSync(join(dir, ".pi"));
		writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ worktree: { setup: "touch prepared" } }));
		const { session: s } = await session(dir, [{ tool: "worktree", args: { action: "create", name: "feature" } }]);
		s.settingsManager.setProjectTrusted(trusted);
		await s.prompt("start");
		s.dispose();
		assert.equal(existsSync(join(dir, ".worktrees", "feature", "prepared")), trusted);
	}
});

test("a repository made during the session gets worktrees but no write block", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ws-new-")));
	const init = "git init -q -b main && git -c user.email=t@example.com -c user.name=t -c commit.gpgsign=false commit -q --allow-empty -m init";
	const { session: s } = await session(dir, [
		{ tool: "run", args: { command: init } },
		{ tool: "write", args: { path: "a.txt", content: "a\n" } },
		{ tool: "worktree", args: { action: "create", name: "proto" } },
		{ tool: "write", args: { path: "b.txt", content: "b\n" } },
	]);
	await s.prompt("go");
	s.dispose();
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "a\n");
	assert.match(toolResults(s)[2] ?? "", /Now in worktree .*proto/);
	assert.equal(readFileSync(join(dir, ".worktrees", "proto", "b.txt"), "utf8"), "b\n");
});

test("a nested clone in the main checkout is neither blocked nor remapped; a submodule is", async () => {
	const dir = repo();
	mkdirSync(join(dir, "mod"));
	writeFileSync(join(dir, "mod", ".git"), "gitdir: ../.git/modules/mod\n");
	const { session: s } = await session(dir, [
		{ tool: "write", args: { path: "mod/c.txt", content: "c\n" } },
		{ tool: "run", args: { command: "git init -q nested" } },
		{ tool: "write", args: { path: "nested/a.txt", content: "a\n" } },
		{ tool: "worktree", args: { action: "create", name: "wt" } },
		{ tool: "write", args: { path: join(dir, "nested", "b.txt"), content: "b\n" } },
	]);
	await s.prompt("go");
	s.dispose();
	assert.equal(readFileSync(join(dir, "nested", "a.txt"), "utf8"), "a\n");
	assert.equal(readFileSync(join(dir, "nested", "b.txt"), "utf8"), "b\n");
	assert.match(toolResults(s)[0] ?? "", /worktree tool first/);
});

test("a new worktree holds the commit's files whatever the main checkout holds, and its edits stay out of main", async () => {
	const dir = repo();
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
	const files = ["same", "edited", "gone", "replaced"];
	for (const file of files) writeFileSync(join(dir, file), "base\n");
	git(dir, "add", "-A");
	git(dir, "commit", "-qm", "files");
	// Same size and time: only the content tells this edit from the commit.
	const { atime, mtime } = statSync(join(dir, "edited"));
	writeFileSync(join(dir, "edited"), "main\n");
	utimesSync(join(dir, "edited"), atime, mtime);
	rmSync(join(dir, "gone"));
	rmSync(join(dir, "replaced"));
	mkdirSync(join(dir, "replaced"));
	writeFileSync(join(dir, "replaced", "untracked"), "main\n");
	const wt = await createWorktree(dir, "clean");
	assert.deepEqual(files.map((file) => readFileSync(join(wt.path, file), "utf8")), files.map(() => "base\n"));
	assert.equal(git(wt.path, "status", "--porcelain"), "");
	writeFileSync(join(wt.path, "same"), "worktree\n");
	assert.equal(readFileSync(join(dir, "same"), "utf8"), "base\n");
});

test("carry moves edited and new files out of the main checkout into the worktree", async () => {
	const dir = repo();
	const wt = await createWorktree(dir, "carry");
	writeFileSync(join(dir, "README"), "edited\n");
	writeFileSync(join(dir, "new.txt"), "new\n");
	writeFileSync(join(dir, "other.txt"), "stays\n");
	await carryChanges(dir, wt.path, ["README", "new.txt"]);
	assert.equal(readFileSync(join(wt.path, "README"), "utf8"), "edited\n");
	assert.equal(readFileSync(join(wt.path, "new.txt"), "utf8"), "new\n");
	assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }), "?? other.txt\n");
	assert.equal(execFileSync("git", ["stash", "list"], { cwd: dir, encoding: "utf8" }), "");
});

test("carry keeps the changes in the stash when they cannot apply in the worktree", async () => {
	const dir = repo();
	const wt = await createWorktree(dir, "carry");
	writeFileSync(join(wt.path, "new.txt"), "worktree\n");
	writeFileSync(join(dir, "new.txt"), "main\n");
	await assert.rejects(carryChanges(dir, wt.path, ["new.txt"]), /kept in stash/);
	assert.match(execFileSync("git", ["stash", "show", "--include-untracked", "-p"], { cwd: dir, encoding: "utf8" }), /\+main/);
});

test("carry with no changes leaves an existing stash alone", async () => {
	const dir = repo();
	const wt = await createWorktree(dir, "carry");
	writeFileSync(join(dir, "README"), "user stash\n");
	execFileSync("git", ["stash", "push", "-q"], { cwd: dir });
	await assert.rejects(carryChanges(dir, wt.path, ["README"]), /No changes/);
	assert.equal(readFileSync(join(wt.path, "README"), "utf8"), "hi\n");
	assert.match(execFileSync("git", ["stash", "show", "-p"], { cwd: dir, encoding: "utf8" }), /\+user stash/);
});

test("a session removes its worktree, is blocked again, and enters or creates another", async () => {
	const dir = repo();
	const { session: s } = await session(dir, [
		{ tool: "worktree", args: { action: "create", name: "first" } },
		{ tool: "write", args: { path: "a.txt", content: "a\n" } },
		{ tool: "run", args: { command: "git add a.txt && git commit -qm a" } },
		{ tool: "worktree", args: { action: "remove" } },
		{ tool: "write", args: { path: "b.txt", content: "b\n" } },
		{ tool: "worktree", args: { action: "enter", name: "first" } },
		{ tool: "worktree", args: { action: "remove" } },
		{ tool: "worktree", args: { action: "create", name: "second" } },
		{ tool: "write", args: { path: "c.txt", content: "c\n" } },
	]);
	await s.prompt("go");
	s.dispose();
	const results = toolResults(s);
	assert.match(results[4] ?? "", /worktree tool first/);
	assert.match(results[5] ?? "", /Now in worktree .*first/);
	assert.equal(existsSync(join(dir, ".worktrees", "first")), false);
	assert.equal(readFileSync(join(dir, ".worktrees", "second", "c.txt"), "utf8"), "c\n");
	assert.equal(execFileSync("git", ["show", "first:a.txt"], { cwd: dir, encoding: "utf8" }), "a\n");
	assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }), "");
});

test("ff_main fast-forwards main in the main checkout or by ref, and refuses a diverged branch", async () => {
	const dir = repo();
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
	const feat = await createWorktree(dir, "feat");
	writeFileSync(join(feat.path, "README"), "feat\n");
	git(feat.path, "commit", "-qam", "feat");
	assert.match(await fastForwardBranch(dir, "main", "feat"), /fast-forwarded/);
	assert.equal(readFileSync(join(dir, "README"), "utf8"), "feat\n");
	git(dir, "branch", "side", "main~1");
	await fastForwardBranch(dir, "side", "main");
	assert.equal(git(dir, "rev-parse", "side"), git(dir, "rev-parse", "main"));
	writeFileSync(join(dir, "other"), "x\n");
	git(dir, "add", "other");
	git(dir, "commit", "-qm", "main moves");
	writeFileSync(join(feat.path, "README"), "feat 2\n");
	git(feat.path, "commit", "-qam", "feat 2");
	const before = git(dir, "rev-parse", "main");
	await assert.rejects(fastForwardBranch(dir, "main", "feat"), /does not contain main/);
	assert.equal(git(dir, "rev-parse", "main"), before);
});

test("remove with a name deletes that branch's worktree and leaves the session's own", async () => {
	const dir = repo();
	const { session: s } = await session(dir, [
		{ tool: "worktree", args: { action: "create", name: "other" } },
		{ tool: "worktree", args: { action: "create", name: "current" } },
		{ tool: "worktree", args: { action: "remove", name: "other" } },
		{ tool: "write", args: { path: "a.txt", content: "a\n" } },
	]);
	await s.prompt("go");
	s.dispose();
	assert.equal(existsSync(join(dir, ".worktrees", "other")), false);
	assert.equal(readFileSync(join(dir, ".worktrees", "current", "a.txt"), "utf8"), "a\n");
});

test("remove refuses a worktree with uncommitted changes and keeps the branch", async () => {
	const dir = repo();
	const wt = await createWorktree(dir, "rm");
	writeFileSync(join(wt.path, "README"), "dirty\n");
	assert.match((await removeWorktree(dir, wt.path, false)) ?? "", /uncommitted/);
	assert.equal(existsSync(wt.path), true);
	execFileSync("git", ["commit", "-qam", "work"], { cwd: wt.path });
	assert.equal(await removeWorktree(dir, wt.path, false), undefined);
	assert.equal(existsSync(wt.path), false);
	execFileSync("git", ["rev-parse", "--verify", "refs/heads/rm"], { cwd: dir });
});

test("prune removes merged, squash-merged, fast-forwarded, abandoned, and detached worktrees only, never new, unmerged, extended, dirty, or nested ones", async () => {
	const dir = repo();
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
	const commit = (cwd: string, file: string) => {
		writeFileSync(join(cwd, file), `${file}\n`);
		git(cwd, "add", file);
		git(cwd, "commit", "-qm", file);
	};
	const merged = await createWorktree(dir, "merged");
	const dirty = await createWorktree(dir, "dirty");
	const unmerged = await createWorktree(dir, "unmerged");
	const unused = await createWorktree(dir, "unused");
	const squashed = await createWorktree(dir, "squashed");
	const extended = await createWorktree(dir, "extended");
	const trimmed = await createWorktree(dir, "trimmed");
	commit(merged.path, "m");
	commit(dirty.path, "d");
	commit(unmerged.path, "u");
	writeFileSync(join(dirty.path, "d"), "changed\n");
	const nested = join(dir, ".worktrees", "project", "child");
	git(dir, "worktree", "add", "-q", "-b", "pi-subagents/child", nested, "main");
	commit(nested, "n");
	git(dir, "merge", "-q", "--no-ff", "-m", "merge", "merged", "dirty", "pi-subagents/child");
	commit(squashed.path, "s1");
	commit(squashed.path, "s2");
	commit(extended.path, "e1");
	commit(trimmed.path, "t1");
	commit(trimmed.path, "t2");
	for (const branch of ["squashed", "extended", "trimmed"]) {
		git(dir, "merge", "-q", "--squash", branch);
		git(dir, "commit", "-qm", `squash ${branch}`);
	}
	commit(extended.path, "e2");
	// Undoing part of the branch after its squash merge leaves a merge into main unchanged.
	git(trimmed.path, "rm", "-q", "t2");
	git(trimmed.path, "commit", "-qm", "drop t2");
	// A later edit on main to a squashed file makes a merge of the branch into main's tip conflict.
	writeFileSync(join(dir, "s1"), "edited\n");
	git(dir, "commit", "-qam", "edit s1");
	// A branch fast-forwarded into main sits exactly on main's tip; that is still merged work.
	const fastForwarded = await createWorktree(dir, "fast-forwarded");
	commit(fastForwarded.path, "ff");
	git(dir, "merge", "-q", "--ff-only", "fast-forwarded");
	// Another session may have just created this one; only an old branch without commits is abandoned.
	const fresh = await createWorktree(dir, "fresh");
	const reflog = join(dir, ".git/logs/refs/heads/unused");
	writeFileSync(reflog, readFileSync(reflog, "utf8").replace(/> \d+ /, "> 1000000000 "));
	const detached = join(dir, ".worktrees", "detached");
	git(dir, "worktree", "add", "-q", "--detach", detached, "main");
	const tip = (branch: string) => git(dir, "rev-parse", "--short=12", branch).trim();
	const detachedTip = git(detached, "rev-parse", "--short=12", "HEAD").trim();
	const tips = { merged: tip("merged"), squashed: tip("squashed"), unused: tip("unused"), fastForwarded: tip("fast-forwarded") };
	const { removed } = await pruneWorktrees(dir, ["main"]);
	assert.deepEqual(
		removed.sort(),
		[
			`${merged.path} (merged at ${tips.merged})`,
			`${squashed.path} (squashed at ${tips.squashed})`,
			`${unused.path} (unused at ${tips.unused})`,
			`${fastForwarded.path} (fast-forwarded at ${tips.fastForwarded})`,
			`${detached} (detached at ${detachedTip})`,
		].sort(),
	);
	for (const kept of [fresh.path, dirty.path, unmerged.path, extended.path, trimmed.path, nested]) assert.equal(existsSync(kept), true);
	assert.equal(git(dir, "branch", "--list", "merged", "squashed", "unused", "fast-forwarded"), "");
});

test("prune spots a squash merge after main changed the branch's file, and keeps a branch whose change differs", async () => {
	const dir = repo();
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
	const write = (cwd: string, text: string, message: string) => {
		writeFileSync(join(cwd, "shared"), text);
		git(cwd, "add", "shared");
		git(cwd, "commit", "-qm", message);
	};
	write(dir, "a\nb\nc\nd\ne\n", "shared");
	const squashed = await createWorktree(dir, "squashed");
	const differs = await createWorktree(dir, "differs");
	write(squashed.path, "a\nb\nc\nd\nE\n", "edit e");
	write(differs.path, "a\nb\nc\nD\nE\n", "edit d and e");
	write(dir, "A\nb\nc\nd\ne\n", "edit a on main");
	git(dir, "merge", "-q", "--squash", "squashed");
	git(dir, "commit", "-qm", "squash squashed");
	const tip = git(dir, "rev-parse", "--short=12", "squashed").trim();
	assert.deepEqual((await pruneWorktrees(dir, ["main"])).removed, [`${squashed.path} (squashed at ${tip})`]);
	assert.equal(existsSync(differs.path), true);
});

test("prune retains changes to a different section, binary payload, or advancing branch", async () => {
	const dir = repo();
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	const save = (cwd: string, file: string, content: string) => {
		writeFileSync(join(cwd, file), content);
		git(cwd, "add", file);
		git(cwd, "commit", "-qm", file);
	};
	save(dir, "flags", "first\nno\nsecond\nno\n");
	save(dir, "data", "\0initial");
	const section = await createWorktree(dir, "section");
	const binary = await createWorktree(dir, "binary");
	const advancing = await createWorktree(dir, "advancing");
	save(section.path, "flags", "first\nyes\nsecond\nno\n");
	save(binary.path, "data", "\0branch");
	save(dir, "flags", "first\nno\nsecond\nyes\n");
	save(dir, "data", "\0main");
	save(advancing.path, "early", "merged");
	git(dir, "merge", "-q", "--no-ff", "-m", "merge", "advancing");
	await pruneWorktrees(dir, ["main"], {
		before: (path) => {
			if (path === advancing.path) save(path, "unique", "late");
		},
	});
	for (const wt of [section, binary, advancing]) assert.ok(existsSync(wt.path), wt.branch);
	assert.equal(git(dir, "show", "advancing:unique"), "late");
});

test("prune accepts work merged into either base, and keeps a worktree a running job uses", async () => {
	const dir = repo();
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
	const merged = await createWorktree(dir, "merged-two-bases");
	writeFileSync(join(merged.path, "m"), "m\n");
	git(merged.path, "add", "m");
	git(merged.path, "commit", "-qm", "m");
	git(dir, "merge", "-q", "--no-ff", "-m", "merge", "merged-two-bases");
	// origin/main does not exist here, so only the local default branch has the work.
	const kept = await pruneWorktrees(dir, ["origin/main", "main"], { busy: (path) => (path === merged.path ? "a running job uses it" : undefined) });
	assert.deepEqual(kept.removed, []);
	assert.deepEqual(kept.kept, [`${merged.path} (a running job uses it)`]);
	assert.equal(existsSync(merged.path), true);
	const gone = await pruneWorktrees(dir, ["origin/main", "main"]);
	assert.equal(gone.removed.length, 1);
	assert.equal(existsSync(merged.path), false);
});

test("a move maps both absolute paths without rewriting patch body text", async () => {
	const dir = repo();
	const body = `[${dir}/literal#FACE]`;
	const { session: s } = await createTestSession({
		cwd: dir, model: ["p1", "m"],
		extensions: [scriptedProviders((_m, ctx, i): Reply => {
			if (i === 0) return { tool: "worktree", args: { action: "create", name: "move" } };
			if (i === 1) return { tool: "read", args: { path: "README" } };
			const last = ctx.messages.at(-1);
			if (i !== 2 || last?.role !== "toolResult" || last.content[0]?.type !== "text") return { text: "done" };
			const tag = last.content[0].text.match(/#(\w+)\]/)?.[1];
			return { tool: "edit", args: { input: `[${dir}/README#${tag}]\nPUT 1.=1:\n+${body}\nMV "${dir}/moved file"\n` } };
		}, []), workspace],
	});
	await s.prompt("move");
	s.dispose();
	assert.equal(existsSync(join(dir, "moved file")), false);
	assert.equal(readFileSync(join(dir, ".worktrees/move/moved file"), "utf8"), body + "\n");
	assert.equal(existsSync(join(dir, ".worktrees/move/README")), false);
	assert.equal(readFileSync(join(dir, "README"), "utf8"), "hi\n");
});

test("only a confirmed merge in the checkout's repository fast-forwards main", async () => {
	const dir = repo();
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
	const initial = git("rev-parse", "HEAD");
	const ahead = git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "merged");
	git("remote", "add", "origin", "https://github.com/owner/project.git");
	git("config", "protocol.https.allow", "never");
	git("update-ref", "refs/remotes/origin/main", ahead);
	const seen: string[] = [];
	const ops = ["pr_view", "pr_watch", "pr_merge"];
	const { session: s } = await createTestSession({
		cwd: dir,
		model: ["p1", "m"],
		extensions: [
			scriptedProviders((_m, _c, i) => {
				seen.push(git("rev-parse", "HEAD"));
				return ops[i] ? { tool: "github", args: { op: ops[i]! } } : { text: "done" };
			}, []),
			workspace,
			(pi) => pi.registerTool({
				name: "github", label: "GitHub", description: "Local fixture",
				parameters: Type.Object({ op: Type.String() }),
				async execute(_id, { op }) {
					const repo = op === "pr_watch" ? "other" : "project";
					const pr = { state: "MERGED", mergedAt: "now", url: `https://github.com/owner/${repo}/pull/1` };
					return { content: [], details: undefined, structuredContent: { op, pr, conclusion: "merged" } };
				},
			}),
		],
	});
	await s.prompt("merge");
	s.dispose();
	assert.deepEqual(seen, [initial, initial, initial, ahead]);
});

test("worktree results distinguish this session from operations on another repository", async () => {
	const dir = repo();
	const other = repo();
	const code = `const here = await tools.worktree.create({name:"feature"});
const away = await tools.worktree.create({name:"side",repo:${JSON.stringify(other)}});
const list = await tools.worktree.list();
return [here.active, here.branch, here.path === here.cwd, !!here.commit, here.base,
 away.active, away.branch, away.cwd === here.path, away.path !== here.path,
 list.path === here.path, list.worktrees[0].active, list.output.includes("feature")];`;
	const { session } = await createTestSession({
		cwd: dir, model: ["p1", "m"], settings: { defaultTools: ["+codemode"] },
		extensions: [scriptedProviders((_m, _c, i) => i ? { text: "done" } : { tool: "codemode", args: { code } }, []), workspace, codemode],
	});
	await session.prompt("checkout");
	session.dispose();
	assert.match(toolResults(session)[0] ?? "", /\[true,"feature",true,true,"main",false,"side",true,true,true,true,true\]/);
});

test("worktree changes order sibling and nested writes", async () => {
	const dir = repo();
	const calls: Reply[] = [
		{ tool: "worktree", args: { action: "create", name: "first" } },
		{ tool: "worktree", args: { action: "create", name: "second" } },
		{ tool: "codemode", args: { code: 'return await settle([tools.write({path:"early",content:"x"}), tools.worktree.create({name:"third"}), tools.write({path:"nested",content:"x"})])' } },
	];
	const { session: s } = await createTestSession({
		cwd: dir,
		model: ["p1", "m"],
		settings: { defaultTools: ["+codemode"] },
		extensions: [
			scriptedProviders((_m, _c, i) => calls[i] ?? { text: "done" }, []),
			workspace,
			codemode,
			(pi) => pi.on("message_end", ({ message }) => {
				if (message.role !== "assistant" || message.content[0]?.type !== "toolCall" || message.content[0].arguments.name !== "second") return;
				const sibling = { type: "toolCall" as const, id: "paired", name: "write", arguments: { path: "relative", content: "ok" } };
				return { message: { ...message, content: [...message.content, sibling] } };
			}),
		],
	});
	await s.prompt("change checkout");
	s.dispose();
	assert.equal(existsSync(join(dir, ".worktrees/first/relative")), false);
	assert.equal(readFileSync(join(dir, ".worktrees/second/relative"), "utf8"), "ok");
	assert.equal(readFileSync(join(dir, ".worktrees/second/early"), "utf8"), "x");
	assert.equal(existsSync(join(dir, ".worktrees/second/nested")), false);
	assert.equal(readFileSync(join(dir, ".worktrees/third/nested"), "utf8"), "x");
});

test("a failed child keeps its partial answer and tells the caller whether it can resume", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-child-"));
	mkdirSync(join(dir, "agents"));
	writeFileSync(join(dir, "agents", "probe.md"), "---\nname: probe\n---\nInspect the fixture.");
	writeFileSync(join(dir, "subagent.json"), '{"panes":false}');
	writeFileSync(join(dir, "pi"), `#!/bin/sh
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"partial findings"}],"stopReason":"toolUse"}}'
echo '{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"unavailable"}}'
exit 1
`, { mode: 0o755 });
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const code = `const child = await tools.subagent({ agent:"probe", task:"inspect" });
const info = await tools.subagent.status({session:child.session});
const sent = await tools.subagent.send({session:child.session,message:"continue"});
return [child.status, child.resumable, info.status, info.partial, sent.status, sent.resumable];`;
		const { session } = await createTestSession({
			cwd: dir, model: ["p1", "m"], settings: { defaultTools: ["+codemode"] },
			extensions: [
				scriptedProviders((_m, _c, i) => i ? { text: "done" } : { tool: "codemode", args: { code } }, []),
				(pi) => registerSubagent(pi, { cwd: () => dir, env: async () => ({ PATH: dir }) }),
				codemode,
			],
		});
		await session.prompt("inspect");
		session.dispose();
		assert.match(toolResults(session)[0] ?? "", /\["failed",false,"failed","partial findings","failed",false\]/);
	} finally {
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = old;
	}
});

test("a rate-limited child retries on the next available model", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-child-"));
	mkdirSync(join(dir, "agents"));
	writeFileSync(join(dir, "agents", "probe.md"), "---\nname: probe\nmodel: p1/m\n---\nInspect the fixture.");
	writeFileSync(join(dir, "subagent.json"), '{"panes":false}');
	writeFileSync(join(dir, "pi"), `#!/bin/sh
case " $* " in
  *" p2/m "*) echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"fallback answer"}],"stopReason":"stop"}}'; exit 0;;
esac
echo '{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"429 rate_limit_error"}}'
exit 1
`, { mode: 0o755 });
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const code = `const child = await tools.subagent({ agent:"probe", task:"inspect" }); return [child.status, child.answer];`;
		const { session } = await createTestSession({
			cwd: dir, model: ["p1", "m"], settings: { defaultTools: ["+codemode"] },
			extensions: [
				scriptedProviders((_m, _c, i) => i ? { text: "done" } : { tool: "codemode", args: { code } }, []),
				(pi) => registerSubagent(pi, { cwd: () => dir, env: async () => ({ PATH: dir }) }),
				codemode,
			],
		});
		await session.prompt("inspect");
		session.dispose();
		assert.match(toolResults(session)[0] ?? "", /\["done","fallback answer"\]/);
	} finally {
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = old;
	}
});

test("a background script keeps its checkout through prune and exit", async () => {
	const dir = repo();
	const replies: Reply[] = [
		{ tool: "worktree", args: { action: "create", name: "busy" } },
		{ tool: "codemode", args: { code: "// @background\nawait sleep(60)" } },
		{ tool: "worktree", args: { action: "prune" } },
		{ tool: "worktree", args: { action: "exit" } },
		{ tool: "codemode", args: { code: 'await tools.job.kill({job:"call2"}); return await tools.job.wait({job:"call2"})' } },
	];
	const { session: s } = await createTestSession({
		cwd: dir, model: ["p1", "m"], settings: { defaultTools: ["+codemode"] },
		extensions: [scriptedProviders((_m, _c, i) => replies[i] ?? { text: "done" }, []), workspace, codemode],
	});
	await s.prompt("try cleanup");
	s.dispose();
	assert.equal(existsSync(join(dir, ".worktrees/busy")), true);
	for (const result of toolResults(s).slice(2, 4)) assert.match(result, /running job/);
});

test("prune leaves the worktree the session is in before removing it", async () => {
	const dir = repo();
	const wt = await createWorktree(dir, "prune-current");
	writeFileSync(join(wt.path, "x"), "x\n");
	execFileSync("git", ["add", "x"], { cwd: wt.path });
	execFileSync("git", ["commit", "-qm", "x"], { cwd: wt.path });
	execFileSync("git", ["merge", "-q", "--ff-only", "prune-current"], { cwd: dir });
	const { session: s } = await session(dir, [
		{ tool: "worktree", args: { action: "enter", name: "prune-current" } },
		{ tool: "worktree", args: { action: "prune" } },
		{ tool: "run", args: { command: "pwd" } },
	]);
	await s.prompt("clean up");
	s.dispose();
	assert.equal(existsSync(wt.path), false);
	assert.match(toolResults(s)[1] ?? "", /Removed:/);
	assert.ok((toolResults(s)[2] ?? "").split("\n").includes(dir));
});

test("exit removes a worktree the session started in, deletes its merged branch, and returns to the main checkout", async () => {
	const dir = repo();
	const wt = await createWorktree(dir, "exit-merged");
	writeFileSync(join(wt.path, "x"), "x\n");
	execFileSync("git", ["add", "x"], { cwd: wt.path });
	execFileSync("git", ["commit", "-qm", "x"], { cwd: wt.path });
	execFileSync("git", ["merge", "-q", "--ff-only", "exit-merged"], { cwd: dir });
	const { session: s } = await session(wt.path, [
		{ tool: "worktree", args: { action: "exit" } },
		{ tool: "worktree", args: { action: "list" } },
		{ tool: "run", args: { command: "pwd" } },
	]);
	await s.prompt("leave");
	s.dispose();
	assert.equal(existsSync(wt.path), false);
	assert.equal(execFileSync("git", ["branch", "--list", "exit-merged"], { cwd: dir, encoding: "utf8" }), "");
	assert.match(toolResults(s).at(-2) ?? "", /No worktrees/);
	assert.ok((toolResults(s).at(-1) ?? "").split("\n").includes(dir));
});

test("exit keeps the branch when its work is not merged", async () => {
	const dir = repo();
	const wt = await createWorktree(dir, "exit-open");
	writeFileSync(join(wt.path, "y"), "y\n");
	execFileSync("git", ["add", "y"], { cwd: wt.path });
	execFileSync("git", ["commit", "-qm", "y"], { cwd: wt.path });
	const { session: s } = await session(wt.path, [{ tool: "worktree", args: { action: "exit" } }]);
	await s.prompt("leave");
	s.dispose();
	assert.equal(existsSync(wt.path), false);
	assert.equal(execFileSync("git", ["branch", "--list", "exit-open"], { cwd: dir, encoding: "utf8" }).trim(), "exit-open");
});

test("exit removes a worktree the session created and returns to the main checkout", async () => {
	const dir = repo();
	const { session: s } = await session(dir, [
		{ tool: "worktree", args: { action: "create", name: "exit-own" } },
		{ tool: "worktree", args: { action: "exit" } },
		{ tool: "run", args: { command: "pwd" } },
	]);
	await s.prompt("leave");
	s.dispose();
	assert.equal(existsSync(join(dir, ".worktrees", "exit-own")), false);
	assert.equal(execFileSync("git", ["branch", "--list", "exit-own"], { cwd: dir, encoding: "utf8" }), "");
	assert.ok((toolResults(s).at(-1) ?? "").split("\n").includes(dir));
});

test("a background job returns at the first matching line and keeps running", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ws-shell-"));
	const { session: s } = await session(dir, [
		{ tool: "run", args: { command: "echo starting; echo READY; sleep 5; echo late", background: true, wait_on: "READY" } },
		{ tool: "job", args: { action: "kill", job: "job1" } },
	]);
	const started = Date.now();
	await s.prompt("serve");
	s.dispose();
	const [first, second] = toolResults(s);
	assert.match(first ?? "", /Matched; still running/);
	assert.match(first ?? "", /READY/);
	assert.match(second ?? "", /killed/);
	assert.ok(Date.now() - started < 4000);
});

test("killing a tty job kills the pty's own session, not only the outer shell", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ws-tty-"));
	const pidFile = join(dir, "child.pid");
	const { session: s } = await session(dir, [
		{ tool: "run", args: { command: `trap '' HUP; echo $$ > '${pidFile}'; sleep 60`, background: true, tty: true, wait_seconds: 1 } },
		{ tool: "job", args: { action: "kill", job: "job1" } },
	]);
	await s.prompt("serve");
	s.dispose();
	const pid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(Number.isInteger(pid) && pid > 1, `no pid in ${pidFile}`);
	const alive = () => {
		try {
			return process.kill(pid, 0);
		} catch {
			return false;
		}
	};
	// A loaded machine reaps the killed shell a moment after the kill returns.
	for (let i = 0; i < 100 && alive(); i++) await new Promise((done) => setTimeout(done, 50));
	assert.equal(alive(), false);
});

test("an absolute cwd runs where it names, not in the worktree", async () => {
	const dir = repo();
	const { session: s } = await session(dir, [
		{ tool: "worktree", args: { action: "create", name: "cwd" } },
		{ tool: "run", args: { command: "pwd", cwd: dir } },
	]);
	await s.prompt("check");
	s.dispose();
	assert.ok((toolResults(s).at(-1) ?? "").split("\n").includes(dir));
});

test("an absolute read names the main checkout while a relative read names the worktree", async () => {
	const dir = repo();
	writeFileSync(join(dir, "main-only.txt"), "main\n");
	const { session: s } = await session(dir, [
		{ tool: "worktree", args: { action: "create", name: "read-main" } },
		{ tool: "write", args: { path: "README", content: "worktree\n" } },
		{ tool: "read", args: { path: "README" } },
		{ tool: "read", args: { path: join(dir, "README") } },
		{ tool: "read", args: { path: join(dir, "main-only.txt") } },
	]);
	await s.prompt("read");
	s.dispose();
	const [relative, absolute, fallback] = toolResults(s).slice(-3);
	assert.match(relative ?? "", /worktree/);
	assert.match(absolute ?? "", /hi/);
	assert.match(fallback ?? "", /main/);
});

test("a devshell env from nix develop drops the shell's own variables", () => {
	assert.deepEqual(fromNulEnv("PATH=/nix/store/x/bin\0PWD=/repo\0OLDPWD=/old\0SHLVL=2\0_=/bin/env\0NIX_CFLAGS_COMPILE= -frandom-seed=x\0"), {
		PATH: "/nix/store/x/bin",
		NIX_CFLAGS_COMPILE: " -frandom-seed=x",
	});
});

test("tail reports truncated only when it left output out", () => {
	assert.deepEqual(lastLines("a\nb\nc\n", 20), { content: "a\nb\nc", truncated: false });
	assert.deepEqual(lastLines("a\nb\nc\n", 2), { content: "b\nc", truncated: true });
});

test("a child's transcript tail shows its last text, tool calls, and results", () => {
	const dir = mkdtempSync(join(tmpdir(), "ws-tail-"));
	const id = "0190-tail";
	writeFileSync(
		join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`),
		[
			JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Looking at the parser." }, { type: "toolCall", name: "read", input: { path: "src/a.ts" } }] } }),
			JSON.stringify({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "export function a() {}" }] } }),
		].join("\n"),
	);
	assert.deepEqual(sessionTail(dir, id), ["say Looking at the parser.", "read src/a.ts", "  → export function a() {}"]);
	assert.deepEqual(sessionTail(dir, "missing"), []);
});

test("remapPath follows a symlinked alias of the checkout but not a symlinked file inside it", () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "ws-remap-")));
	const root = join(base, "repo");
	const wt = join(root, ".worktrees", "x");
	mkdirSync(root);
	symlinkSync(root, join(base, "alias"));
	symlinkSync("/etc/hosts", join(root, "link"));
	assert.equal(remapPath(join(base, "alias", "sub", "new.txt"), root, wt), join(wt, "sub", "new.txt"));
	assert.equal(remapPath(join(root, "link"), root, wt), join(wt, "link"));
	assert.equal(remapPath(join(base, "other.txt"), root, wt), join(base, "other.txt"));
	assert.equal(remapPath(".worktrees/other/a.txt", root, wt), join(root, ".worktrees", "other", "a.txt"));
	assert.equal(remapPath("src/a.txt", root, wt), "src/a.txt");
});

test("subagent arguments keep the child to its agent's model, tools, and extensions", () => {
	const dir = mkdtempSync(join(tmpdir(), "ws-agents-"));
	writeFileSync(
		join(dir, "scout.md"),
		"---\nname: scout\ndescription: Finds code.\nmodel: chain/light\ntools: read, shell\nextensions: ~/x/chains, /abs/guards\ninheritProjectContext: false\n---\n\nYou explore.\n",
	);
	writeFileSync(join(dir, "plain.md"), "---\nname: plain\ndescription: No limits.\n---\n");
	const [plain, scout] = loadAgents(dir);
	assert.ok(plain && scout);
	assert.deepEqual(childArgs(scout, "find it", "/s"), [
		"--mode", "json", "-p", "--model", "chain/light", "--tools", "read,shell", "-ne", "-e", join(homedir(), "x/chains"), "-e", "/abs/guards",
		"--append-system-prompt", "You explore.", "-nc", "--session-dir", "/s", "--", "find it",
	]);
	// An agent without a tool list must still not get the subagent tool.
	assert.deepEqual(childArgs(plain, "t", undefined), ["--mode", "json", "-p", "--exclude-tools", "subagent", "-ne", "--no-session", "--", "t"]);
	// A session id reopens that transcript, which is what resuming a stopped child needs.
	assert.deepEqual(childArgs(scout, "go on", "/s", "0190-abc").slice(-4), ["--session-id", "0190-abc", "--", "go on"]);
	// A btw pane forks this session and adds its own instructions; the thread is already there, so no task.
	assert.deepEqual(
		childArgs(scout, "", "/s", "0190-btw", { pane: { trusted: true }, fork: "/s/parent.jsonl", extraPrompt: "Side session." }),
		[
			"--approve", "--model", "chain/light", "--tools", "read,shell", "-ne", "-e", join(homedir(), "x/chains"), "-e", "/abs/guards",
			"--append-system-prompt", "You explore.", "--append-system-prompt", "Side session.", "-nc",
			"--session-dir", "/s", "--fork", "/s/parent.jsonl", "--session-id", "0190-btw",
		],
	);
	// pi refuses --fork with --no-session.
	assert.ok(!childArgs(plain, "", undefined, "0190-btw", { fork: "/p.jsonl" }).includes("--no-session"));
});

test("a child session is found by the id pi put in its transcript's name", () => {
	const dir = mkdtempSync(join(tmpdir(), "ws-sessions-"));
	assert.equal(sessionExists(dir, "0190-abc"), false);
	writeFileSync(join(dir, "2026-01-01T00-00-00-000Z_0190-abc.jsonl"), "");
	assert.equal(sessionExists(dir, "0190-abc"), true);
	assert.equal(sessionExists(dir, "0190-ab"), false);
	assert.equal(sessionExists(join(dir, "absent"), "0190-abc"), false);
});

test("the digest tells a throwaway child where the session stands", () => {
	const list = join(mkdtempSync(join(tmpdir(), "ws-todo-")), "plan.md");
	writeFileSync(list, "# Plan\n\n## Steps\n- [x] parse\n- [ ] wire\n");
	const entries = [
		{ type: "custom", customType: "todo", data: { file: list } },
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "wire the parser" }] } },
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", name: "edit", input: { input: "[src/a.ts#ABCD]\nPUT 1.=1:\n+x" } },
					{ type: "toolCall", name: "run", input: { command: "bun test" } },
				],
			},
		},
	];
	const digest = sessionDigest(entries, "is the parser wired?");
	assert.match(digest, /Progress:\n1\. \[x\] parse\n2\. \[ \] wire/);
	assert.match(digest, /Last request from the user:\nwire the parser/);
	assert.match(digest, /edit src\/a\.ts/);
	assert.match(digest, /run bun test/);
	assert.match(digest, /Files touched:\nsrc\/a\.ts/);
	assert.match(digest, /is the parser wired\?$/);
});

test("the tty wrapper differs by platform and quotes the command", () => {
	assert.equal(ttyCommand("sudo true", "darwin"), "/usr/bin/script -q /dev/null bash -c 'sudo true'");
	assert.equal(ttyCommand("sudo true", "linux"), "script -qec 'sudo true' /dev/null");
});

test("a pty's EOF marker and CRLF leave the output", () => {
	assert.equal(ttyOutput("^D\b\bhi\r\nerr\r\n"), "hi\nerr\n");
	// A carriage return that redraws a progress line survives; only CRLF is a newline.
	assert.equal(ttyOutput("50%\r100%\r\n"), "50%\r100%\n");
});

test("a pty job keeps the stderr redirect inside the pty", () => {
	assert.equal(jobCommand("ls", "/tmp/e", true), ttyCommand("{ ls\n} 2>> '/tmp/e'"));
	// Without a pty, sudo fails at once instead of waiting for a password; stdin comes from a file.
	assert.equal(jobCommand("ls", "/tmp/e", false, undefined, "/tmp/in"), `{ sudo() { command sudo -n "$@"; }\nls\n} 2>> '/tmp/e' < '/tmp/in'`);
});
test("a wait with no selector is bounded, and a selector is not", () => {
	assert.equal(waitBound({}), 120);
	assert.equal(waitBound({}), 120);
	assert.equal(waitBound({ wait_seconds: 5 }), 5);
	assert.equal(waitBound({ wait_on: "READY" }), undefined);
	assert.equal(waitBound({ wait_on: "READY", wait_seconds: 5 }), 5);
});

test("progressBar reads build steps and percentages", () => {
	assert.equal(progressBar("[3/12] Compiling foo"), `${"█".repeat(6)}${"░".repeat(18)} 25%`);
	assert.equal(progressBar("copied 3 of 4 files"), `${"█".repeat(18)}${"░".repeat(6)} 75%`);
	assert.equal(progressBar("  45% 1.2MB/s"), `${"█".repeat(11)}${"░".repeat(13)} 45%`);
	assert.equal(progressBar("exit 250%"), undefined);
	assert.equal(progressBar("plain line"), undefined);
});

test("a carriage-return progress line updates in place in the live view", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ws-live-"));
	const { session: s } = await session(dir, [{ tool: "run", args: { command: "printf 'start\\n10%%\\r50%%\\r'; sleep 0.3; printf '100%%\\ndone\\n'" } }]);
	const views: string[] = [];
	s.subscribe((event) => {
		if (event.type === "tool_execution_update") views.push(event.partialResult.content[0]?.text ?? "");
	});
	await s.prompt("run");
	s.dispose();
	assert.equal(views.at(-1), "start\n100%\ndone");
	assert.ok(views.some((view) => view.startsWith("start\n50%\n█")), views.join("\n---\n"));
	assert.match(toolResults(s)[0] ?? "", /10%\r50%\r100%\ndone/);
});

test("a cached devshell that names a store path the store lost is a miss", () => {
	const gone = "/nix/store/00000000000000000000000000000000-gone";
	assert.equal(intact([]), true);
	assert.equal(intact([gone]), false);
	// One that was never there cannot be lost, and would make every command a miss.
	assert.deepEqual(storePaths({ PATH: `${gone}/bin:/usr/bin` }), []);
});

test("a pane's launch script passes hostile arguments and environment through the shell unchanged", () => {
	const dir = mkdtempSync(join(tmpdir(), "ws-pane-"));
	const events = join(dir, "it's events");
	const hostile = "a'b \"$(touch " + join(dir, "pwned") + ")\" `id` $HOME\nline two";
	const launch = launchScript(["printf", "%s|%s", hostile, "end"], { KEEP: hostile, "BAD NAME": "x", REX_BLOCK: "parent", OSC7577_TOKEN: "parent" }, events);
	const file = join(dir, "launch.sh");
	writeFileSync(file, launch.script);
	writeFileSync(`${file}.env`, `${launch.env}printf '%s' "$KEEP" > "$0.kept"; printf '%s' "\${REX_BLOCK-unset}\${OSC7577_TOKEN-unset}" > "$0.terminal"\n`);
	const out = execFileSync("/bin/sh", [file], { env: { PATH: process.env.PATH }, encoding: "utf8" });
	assert.equal(out, `${hostile}|end`);
	assert.equal(readFileSync(`${file}.kept`, "utf8"), hostile);
	assert.equal(readFileSync(`${file}.terminal`, "utf8"), "unsetunset");
	assert.equal(existsSync(join(dir, "pwned")), false);
	assert.equal(existsSync(`${file}.env`), false);
	assert.equal(readFileSync(events, "utf8"), '{"type":"exit","code":0}\n');
});

test("a hand-off runs the command it shows, unchanged, and only after Return", () => {
	const why = "it's \"why\" $(touch pwned) `id` %s \\n";
	const hand = (command: string, input: string, withdrawn = false) => {
		const dir = mkdtempSync(join(tmpdir(), "ws-handoff-"));
		const events = join(dir, "events");
		writeFileSync(events, "");
		if (withdrawn) mkdirSync(`${events}.claim`);
		const launch = writeLaunch(dir, ["/bin/sh", HANDOFF_SCRIPT, events, why, command], { PATH: process.env.PATH, KEEP: "kept" }, events);
		const out = execFileSync(launch.command[0]!, launch.command.slice(1), { cwd: dir, input, encoding: "utf8" });
		return { dir, out, events: readFileSync(events, "utf8").trim().split("\n") };
	};

	const command = `printf '<%s>' "a'b \\"q\\"" "$KEEP" '$HOME' '%s' '\\n' > ran; exit 3`;
	assert.equal(handoffProblem(command, why), undefined);
	const ran = hand(command, "\n\n");
	assert.ok(ran.out.includes(`${why}\n\n  $ ${command}\n`), ran.out);
	assert.equal(readFileSync(join(ran.dir, "ran"), "utf8"), `<a'b "q"><kept><$HOME><%s><\\n>`);
	assert.equal(existsSync(join(ran.dir, "pwned")), false);
	assert.deepEqual(ran.events, ['{"type":"started"}', '{"type":"ran","code":3}', '{"type":"exit","code":0}']);

	// A pane that loses its terminal before Return runs nothing, nor does a Return after pi withdrew the command.
	for (const stopped of [hand("touch ran", ""), hand("touch ran", "\n\n", true)]) {
		assert.equal(existsSync(join(stopped.dir, "ran")), false);
		assert.deepEqual(stopped.events, ['{"type":"exit","code":130}']);
	}
	// Once the command runs, the claim is taken and pi can no longer withdraw it.
	assert.throws(() => mkdirSync(join(ran.dir, "events.claim")), /EEXIST/);
});

test("a hand-off refuses a command the pane could not show whole and as it is", () => {
	const ok = "just nh darwin switch";
	assert.equal(handoffProblem(ok, "Switch zakkart to main"), undefined);
	for (const bad of ["", "  ", "ls\nrm -rf x", "ls \r", "ls \x1b[8m; rm x\x1b[0m", "ls \u202e x", "ls\u200b", "ls \u2028 x", "x".repeat(301)]) {
		assert.match(handoffProblem(bad, "why") ?? "", /^command /, JSON.stringify(bad));
		assert.match(handoffProblem(ok, bad) ?? "", /^why /, JSON.stringify(bad));
	}
});

test("a mistyped job id suggests the one it is closest to, and a tie suggests nothing", () => {
	assert.equal(closestId("job129", ["job123", "job168"]), "job123");
	// An id an agent dropped two characters from still names its job.
	assert.equal(closestId("call_6d95ff40dae04df198a9b8b3a41e9e|ctc_x", ["call_6d95ff40dae04df198a9b8b8b3a41e9e|ctc_x"]), "call_6d95ff40dae04df198a9b8b8b3a41e9e|ctc_x");
	assert.equal(closestId("job12", ["job13", "job11"]), undefined);
	assert.equal(closestId("nothing-like-it", ["job1", "job2"]), undefined);
});

test("a broken shared master is recognized from ssh's stderr, which leaves exit 0", () => {
	assert.equal(brokenMux("mux_client_request_session: read from master failed: Broken pipe"), true);
	assert.equal(brokenMux("grep: file: No such file or directory"), false);
});

