import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkoutState } from "../extensions/papercuts/index.ts";

function repo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "papercut-repo-")));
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

test("a checkout's state names its branch, commit, and whether it is dirty or linked", () => {
	const dir = repo();
	const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
	assert.deepEqual(checkoutState(dir), { root: dir, branch: "main", head, linked: false, dirty: false });
	writeFileSync(join(dir, "untracked.txt"), "x\n");
	assert.equal(checkoutState(dir)?.dirty, true);
	const linked = join(dir, ".worktrees", "w");
	execFileSync("git", ["worktree", "add", "-q", "-b", "w", linked], { cwd: dir });
	assert.equal(checkoutState(linked)?.linked, true);
	assert.equal(checkoutState(tmpdir()), undefined);
});
