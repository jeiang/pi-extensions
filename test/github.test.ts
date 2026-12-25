import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTestSession, scriptedProviders } from "./harness.ts";
import workspace from "../extensions/workspace/index.ts";
import codemode from "../extensions/codemode/index.ts";
import github, { missingChecks } from "../extensions/github/index.ts";
import { GITHUB_OPS, GITHUB_READS } from "../extensions/github/ops.ts";

interface Tool {
	description: string;
	parameters: { properties: { op: { anyOf: { const: string }[]; description: string } } };
	execute: (id: string, input: { op: string }) => Promise<unknown>;
}

/** The github tool as the extension registers it, with or without the mark of a subagent. */
function registered(child: boolean): Tool {
	const tools: Tool[] = [];
	const pi = new Proxy({}, { get: (_target, key) => (key === "registerTool" ? (tool: Tool) => tools.push(tool) : () => undefined) });
	const before = process.env.PI_SUBAGENT;
	if (child) process.env.PI_SUBAGENT = "1";
	else delete process.env.PI_SUBAGENT;
	try {
		github(pi as never);
	} finally {
		if (before === undefined) delete process.env.PI_SUBAGENT;
		else process.env.PI_SUBAGENT = before;
	}
	return tools[0]!;
}

const opsOf = (tool: Tool) => tool.parameters.properties.op.anyOf.map((option) => option.const);

test("a commit watch discovers a late failing workflow before returning success", async () => {
	const dir = mkdtempSync(join(tmpdir(), "github-watch-"));
	writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$1 $2" in
  "pr view") echo '{"headRefOid":"abc123"}';;
  "repo view") echo '{"url":"https://example.test/o/r"}';;
  "run list") echo '[{"databaseId":1}]';;
  "api "*) echo 1; if test -f seen; then echo 2; fi;;
  "run view")
    if test "$4" = --log-failed; then echo "late failure"; exit; fi
    touch seen
    result=success
    if test "$3" = 2; then result=failure; fi
    echo '{"databaseId":'"$3"',"workflowName":"test","status":"completed","conclusion":"'"$result"'","jobs":[],"url":"fixture"}';;
  *) exit 1;;
esac
`, { mode: 0o755 });
	const path = process.env.PATH;
	process.env.PATH = `${dir}:${path}`;
	try {
		const { session } = await createTestSession({
			cwd: dir,
			model: ["p1", "m"],
			extensions: [scriptedProviders((_m, _c, i) => i ? { text: "done" } : { tool: "github", args: { op: "run_watch", pr: "1" } }, []), github],
		});
		await session.prompt("watch");
		session.dispose();
		const result = session.messages.find((m) => m.role === "toolResult");
		assert.ok(result?.isError);
		assert.match(JSON.stringify(result.content), /late failure/);

		const code = `const h = await tools.github.run_watch({ run: "1", background: true });
const {jobs, workers} = await tools.job.status({job: h.job});
const done = await tools.job.wait({job: h.job});
return [h.status, jobs[0].kind, workers.background, done.result.conclusion, done.result.runs[0].id];`;
		const next = await createTestSession({
			cwd: dir, model: ["p1", "m"], settings: { defaultTools: ["+codemode"] },
			extensions: [scriptedProviders((_m, _c, i) => i ? { text: "done" } : { tool: "codemode", args: { code } }, []), workspace, codemode, github],
		});
		await next.session.prompt("detach");
		next.session.dispose();
		const watch = next.session.messages.find((m) => m.role === "toolResult");
		assert.match(watch?.content.map((part) => part.type === "text" ? part.text : "").join("") ?? "", /\["running","github watch",0,"success",1\]/);
	} finally {
		process.env.PATH = path;
	}
});

test("ship merges nothing when a check of the pushed commit fails, and returns that check's log", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "github-ship-")));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: join(dir, "repo"), stdio: "pipe", encoding: "utf8" });
	execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(dir, "origin.git")]);
	execFileSync("git", ["init", "-q", "-b", "main", join(dir, "repo")]);
	git("remote", "add", "origin", join(dir, "origin.git"));
	const commit = (message: string) => git("-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message);
	commit("init");
	git("push", "-q", "origin", "main");
	git("switch", "-q", "-c", "feat");
	commit("feat: x");
	writeFileSync(join(dir, "gh"), `#!/bin/sh
echo "$*" >> ${dir}/calls
case "$*" in
  *actions/jobs/77/logs*) echo "expected 1, got 2";;
  api*) echo '{"default_branch":"main"}';;
  "pr list"*) echo '[]';;
  "pr create"*) echo 'https://example.test/pull/5';;
  "pr view"*) echo '{"number":5,"title":"x","state":"OPEN","url":"https://example.test/pull/5","headRefName":"feat","headRefOid":"${git("rev-parse", "HEAD").trim()}","isDraft":false,"mergeable":"MERGEABLE","mergeStateStatus":"UNSTABLE","autoMergeRequest":null,"reviewDecision":null,"mergedAt":null,"statusCheckRollup":[{"name":"test","status":"COMPLETED","conclusion":"FAILURE","detailsUrl":"https://example.test/actions/runs/1/job/77"},{"name":"lint","status":"COMPLETED","conclusion":"SUCCESS"}]}';;
  *) exit 1;;
esac
`, { mode: 0o755 });
	const path = process.env.PATH;
	process.env.PATH = `${dir}:${path}`;
	try {
		const { session } = await createTestSession({
			cwd: join(dir, "repo"),
			model: ["p1", "m"],
			extensions: [scriptedProviders((_m, _c, i) => i ? { text: "done" } : { tool: "github", args: { op: "ship", title: "feat: x" } }, []), github],
		});
		await session.prompt("ship");
		session.dispose();
		const result = session.messages.find((m) => m.role === "toolResult");
		assert.ok(result?.isError);
		assert.match(JSON.stringify(result.content), /Not merged: a check failed.*expected 1, got 2/);
		assert.doesNotMatch(readFileSync(join(dir, "calls"), "utf8"), /pr merge/);
		assert.equal(git("rev-parse", "origin/feat"), git("rev-parse", "HEAD"));
	} finally {
		process.env.PATH = path;
	}
});

test("ship knows a workflow that ran on recent pull requests and has not started on this one", () => {
	const rollup = (...checks: [name: string, workflowName?: string][]) => ({ statusCheckRollup: checks.map(([name, workflowName]) => ({ name, workflowName })) });
	const recent = [rollup(["build (a)", "CI"], ["plan", "DNS"], ["GitGuardian", ""]), rollup(["build (b)", "CI"], ["GitGuardian", ""])];
	assert.deepEqual(missingChecks(rollup(["GitGuardian", ""]), recent), { any: ["CI", "DNS"], every: ["CI"] });
	assert.deepEqual(missingChecks(rollup(["build (c)", "CI"], ["GitGuardian", ""]), recent), { any: ["DNS"], every: [] });
	assert.deepEqual(missingChecks(rollup(), []), { any: [], every: [] });
});

test("a subagent's github tool offers and runs only the ops that read", async () => {
	const child = registered(true);
	assert.deepEqual(opsOf(child), [...GITHUB_READS]);
	assert.doesNotMatch(child.parameters.properties.op.description + child.description, /ship|pr_merge|pr_create|pr_comment|pr_close|pr_edit|pr_ready|run_rerun|run_cancel|workflow_run|repo_create/);
	// The schema is the first gate; execute holds when a call gets past it.
	for (const op of Object.keys(GITHUB_OPS).filter((name) => !(GITHUB_READS as readonly string[]).includes(name))) {
		await assert.rejects(child.execute("id", { op }), /a subagent only reads/, op);
	}
	assert.deepEqual(opsOf(registered(false)), Object.keys(GITHUB_OPS));
});
