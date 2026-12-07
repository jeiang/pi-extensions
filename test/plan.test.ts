import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPlan, planFor, planViolation } from "../extensions/plan/index.ts";
import { addChildStep, addStep, parseSteps, progressLine, renderSteps, setDone } from "../extensions/plan/todo.ts";

const dir = "/s/plans";
// The session's scratch directory holds the agent's own notes, not a change the user reviews.
const scratch = "/s/scratch";
const cwd = "/w";
const reason = (tool: string, input: Record<string, unknown>) => planViolation(tool, input, dir, cwd, [scratch]);

test("a proposal names the plan that exists, and nothing outside the plan directory", () => {
	const dir = mkdtempSync(join(tmpdir(), "plan-files-"));
	writeFileSync(join(dir, "add-cache.md"), "# plan\n");
	writeFileSync(join(tmpdir(), "outside-plan.md"), "# other\n");
	assert.equal(findPlan(dir, "add-cache"), join(dir, "add-cache.md"));
	assert.equal(findPlan(dir, "add-cache.md"), join(dir, "add-cache.md"));
	// A typo is not another plan, and a slug cannot walk out of the directory.
	assert.equal(findPlan(dir, "add-cach"), undefined);
	assert.equal(findPlan(dir, "../outside-plan"), undefined);
});

test("a plan passed as text is written under the plan directory, and a slug cannot leave it", () => {
	const dir = mkdtempSync(join(tmpdir(), "plan-write-"));
	const file = planFor(dir, "add-cache", "# Plan");
	assert.equal(file, join(dir, "add-cache.md"));
	// A missing final newline is added; a revision replaces the file.
	assert.equal(readFileSync(file as string, "utf8"), "# Plan\n");
	planFor(dir, "add-cache", "# Revised\n");
	assert.equal(readFileSync(file as string, "utf8"), "# Revised\n");
	assert.equal(planFor(dir, "../outside", "# x"), undefined);
});

test("plan mode blocks writes outside the plan and scratch directories and allows files in both", () => {
	assert.equal(reason("write", { path: "/s/plans/a.md" }), undefined);
	assert.equal(reason("write", { path: "/s/scratch/facts/parser.md" }), undefined);
	assert.match(reason("write", { path: "/w/x.ts" }) ?? "", /only files in \/s\/plans and \/s\/scratch/);
	assert.match(reason("write", { path: "/s/scratch/../../w/x.ts" }) ?? "", /only files in/);
	assert.equal(reason("replace", { path: "/s/plans/a.md" }), undefined);
	assert.equal(reason("edit", { path: "/s/plans/a.md", edits: [] }), undefined);
	assert.match(reason("edit", { path: "/w/source.ts", edits: [] }) ?? "", /only files in/);
	assert.equal(reason("substitute", { pattern: "a", replacement: "b", apply: true, paths: ["/s/plans/a.md"] }), undefined);
	// A preview writes nothing.
	assert.equal(reason("substitute", { pattern: "a", replacement: "b" }), undefined);
});

test("plan mode blocks renames, worktree changes, and pull requests, and leaves shell to the prompt", () => {
	assert.match(reason("edit", { input: '[a.ts#AAAA]\nMV b.ts' }) ?? "", /deleting or renaming/);
	assert.match(reason("worktree", { action: "create", name: "x" }) ?? "", /worktree changes/);
	assert.equal(reason("worktree", { action: "list" }), undefined);
	assert.match(reason("github", { op: "pr_merge", method: "squash" }) ?? "", /pull request changes/);
	assert.equal(reason("github", { op: "pr_view" }), undefined);
	// A command may act, but only the model can tell; the planning prompt forbids it.
	assert.equal(reason("run", { command: "rm -rf /" }), undefined);
	assert.equal(reason("codemode", { code: "return 1" }), undefined);
});

test("steps group under the step above them, and a group is done once its steps are", () => {
	const plan = "# Plan\n\nText with [ ] brackets.\n\n## Steps\n- [ ] fix bug\n  - [ ] remove flag\n  - [x] fix resolution\n- [ ] deploy\n\n## Notes\nend\n";
	assert.deepEqual(parseSteps(plan).map((s) => [s.id, s.done, s.text]), [["1", false, "fix bug"], ["2", false, "deploy"]]);
	assert.deepEqual(parseSteps(plan)[0]?.steps.map((s) => [s.id, s.done, s.text]), [["1a", false, "remove flag"], ["1b", true, "fix resolution"]]);
	// A group is done once its steps are, whatever its own mark says.
	assert.equal(parseSteps("- [ ] fix bug\n  - [x] remove flag\n  - [x] fix resolution\n")[0]?.done, true);
	assert.equal(parseSteps("- [x] fix bug\n  - [ ] remove flag\n")[0]?.done, false);
	// The steps that carry a mark are the sub-steps, so the totals do not count a group twice.
	assert.equal(progressLine(parseSteps(plan)), "☐ 1/3 · 1a remove flag");
	assert.equal(renderSteps(parseSteps(plan)), "1. [ ] fix bug\n  1a. [ ] remove flag\n  1b. [x] fix resolution\n2. [ ] deploy");
});

test("the progress list checks, unchecks, adds, and groups steps in place, leaving the rest of the plan alone", () => {
	const plan = "# Plan\n\n## Steps\n- [ ] parse\n  - [x] nested\n  - [ ] last\n- [ ] wire\n\n## Notes\nend\n";
	const checked = setDone(plan, "2", true);
	assert.equal(checked, plan.replace("- [ ] wire", "- [x] wire"));
	assert.equal(setDone(checked, "2", false), plan);
	// A group's mark follows its steps: checking its last open step checks it, unchecking one opens it.
	const groupDone = plan.replace("- [ ] parse", "- [x] parse").replace("  - [ ] last", "  - [x] last");
	assert.equal(setDone(plan, "1b", true), groupDone);
	assert.equal(setDone(plan, "1", true), groupDone);
	assert.equal(setDone(groupDone, "1a", false), groupDone.replace("- [x] parse", "- [ ] parse").replace("  - [x] nested", "  - [ ] nested"));
	assert.equal(addStep(plan, "ship"), plan.replace("- [ ] wire\n", "- [ ] wire\n- [ ] ship\n"));
	assert.equal(addStep("", "first"), "- [ ] first\n");
	// A step added under a group lands after its steps, and one for a new group carries its own.
	assert.equal(addChildStep(plan, "1", "validate"), plan.replace("  - [ ] last\n", "  - [ ] last\n  - [ ] validate\n"));
	assert.equal(addStep("", "deploy", ["create module", "wire module"]), "- [ ] deploy\n  - [ ] create module\n  - [ ] wire module\n");
	// A step added under a checked group opens the group again.
	const reopened = groupDone.replace("- [x] parse", "- [ ] parse").replace("  - [x] last\n", "  - [x] last\n  - [ ] validate\n");
	assert.equal(addChildStep(groupDone, "1", "validate"), reopened);
	assert.throws(() => setDone(plan, "9", true), /No step 9/);
	assert.throws(() => addChildStep(plan, "9", "x"), /No step 9 to add under/);
});
