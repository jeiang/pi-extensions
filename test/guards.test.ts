import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import codemode from "../extensions/codemode/index.ts";
import guards, { branchSwitch, commandGuard, maskSecrets, restrictedFolder, restoredGrants, savedGrants, switchesBranch, switchViolation, unsignedCommit, usesSudo, writesInto } from "../extensions/guards/index.ts";
import workspace from "../extensions/workspace/index.ts";
import { createTestSession, type Reply, scriptedProviders } from "./harness.ts";

test("blocks permanent installs and history rewrites", () => {
	for (const command of [
		"brew install jq",
		"npm install -g typescript",
		"cargo install ripgrep",
		"nix profile install nixpkgs#jq",
		"nix-env -iA nixpkgs.jq",
		"pip install --user requests",
		"git commit --amend --no-edit",
		"git rebase -i HEAD~3",
		"git reset --hard origin/main",
		"git push --force-with-lease origin feat",
		"git push origin +feat",
		"cd repo && git push -f",
		"git -C ../erdtree push --force-with-lease origin master",
		"git -C '/tmp/my repo' reset --hard origin/main",
		"git -c user.name=x --no-pager rebase main",
		"git grep --open-files-in-pager='git reset --hard' foo",
		"sops -d secrets.yaml",
		"key=$(nix run nixpkgs#sops -- --config /dev/null --decrypt --extract '[\"a\"]' s.yaml)",
	]) {
		assert.ok(commandGuard(command), command);
	}
});

test("allows ordinary installs and git commands", () => {
	for (const command of [
		"npm install",
		"npm install --save-dev vitest",
		"nix shell nixpkgs#jq -c jq .",
		"git reset src/file.ts",
		"git push origin feat",
		"git push -u origin feat",
		"git commit -m 'fix: amend parser'",
		"git -C repo commit -m 'docs: when git rebase asks'",
		"rg 'git push --force' src",
		"git -C repo status",
		"sops updatekeys secrets.yaml",
	]) {
		assert.equal(commandGuard(command), undefined, command);
	}
});

test("each rule names the guard its grant covers", () => {
	assert.equal(commandGuard("brew install jq")?.key, "install");
	assert.equal(commandGuard("git rebase -i HEAD~3")?.key, "history");
	assert.equal(commandGuard("sops -d s.yaml")?.key, "secrets");
});

test("a grant written to the session comes back until its end, a session grant without one", () => {
	const now = Date.now();
	const saved = savedGrants(new Map([["sudo", now + 60_000], ["folder:~/.ssh", Number.POSITIVE_INFINITY]]));
	assert.deepEqual(saved, [{ key: "sudo", until: now + 60_000 }, { key: "folder:~/.ssh", until: null }]);
	assert.equal(restoredGrants(saved, now + 30_000).get("sudo"), now + 60_000);
	assert.equal(restoredGrants(saved, now + 30_000).get("folder:~/.ssh"), Number.POSITIVE_INFINITY);
	assert.equal(restoredGrants(saved, now + 61_000).has("sudo"), false);
	assert.equal(restoredGrants("junk", now).size, 0);
});

test("finds sudo however it is wrapped, not words that only contain it", () => {
	for (const command of ["sudo systemctl restart nginx", "ls && sudo -n true", "bash -c 'sudo rm x'", "/run/wrappers/bin/sudo true", "doas ls", "run0 id", "pkexec id", "x |sudo tee f", "rg 'sudo' src && sudo reboot", "git commit -m \"$(sudo id)\"", "git commit -m $(sh -c 'sudo id')", "git -c core.editor='sudo rm' commit", "git grep -O'sudo rm x' foo", "rg --pre 'sudo cat' foo"]) {
		assert.equal(usesSudo(command), true, command);
	}
	for (const command of ["cat /etc/sudoers", "visudo-check", "nixos-rebuild switch --sudo", "pseudo x", "ls sudo.conf", "rg -l 'sudo call got swallowed|other' ~/.pi", "git commit -q -m \"feat: let sudo -n pass\""]) {
		assert.equal(usesSudo(command), false, command);
	}
});

test("finds branch switches in the session checkout, not file restores, other repositories, or text that mentions one", () => {
	for (const command of ["git checkout --detach origin/main", "git checkout rex-ssh", "git switch -c x", "git fetch && git checkout -b new", "git checkout \"my branch\""]) {
		assert.equal(switchesBranch(command), true, command);
	}
	for (const command of [
		"git checkout -- src/a.ts",
		"git checkout HEAD -- a.ts",
		"git worktree add --detach /tmp/x origin/main",
		"git -C /tmp/clone checkout main",
		"cd /tmp/clone && git checkout main",
		"gh pr create --body 'redirects git checkout <rev> / git switch'",
		'git commit -m "guard git switch"',
		"gh pr create --body-file - <<'EOF'\nblocks git checkout main\nEOF",
		"rg 'git switch' src",
	]) {
		assert.equal(switchesBranch(command), false, command);
	}
});

test("names the branch a switch targets and whether it creates one", () => {
	assert.deepEqual(branchSwitch("git switch feat"), { target: "feat", create: false });
	assert.deepEqual(branchSwitch("git checkout -b main2"), { target: "main2", create: true });
	assert.deepEqual(branchSwitch("git fetch && git switch --create x origin/x"), { target: "x", create: true });
	assert.deepEqual(branchSwitch("git checkout \"my branch\""), { target: "my branch", create: false });
	assert.equal(branchSwitch("git checkout -- src/a.ts"), undefined);
});

test("branch switches need the user only in the main checkout or onto the default branch", () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "guards-repo-")));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
	const linked = join(dir, ".worktrees", "feat");
	git("worktree", "add", "-q", "-b", "feat", linked);
	git("branch", "other");
	assert.ok(switchViolation("git switch other", dir), "main checkout");
	assert.equal(switchViolation("git switch other", linked), undefined);
	assert.equal(switchViolation("git checkout -b main-fix", linked), undefined);
	assert.ok(switchViolation("git switch main", linked), "default branch in a worktree");
	assert.ok(switchViolation("git checkout master", linked), "master counts as default");
	assert.equal(switchViolation("git status", dir), undefined);
});

test("a commit with signing off needs the user, except in a test repository", () => {
	const dir = mkdtempSync(join(tmpdir(), "guards-sign-"));
	execFileSync("git", ["init", "-q", dir]);
	const unsigned = "git add -A && git -c commit.gpgsign=false commit -q -m 'fix: x'";
	assert.equal(unsignedCommit(unsigned, dir), false);
	execFileSync("git", ["-C", dir, "remote", "add", "origin", "git@example.test:o/r"]);
	for (const command of [unsigned, "git -c user.name=x -c 'commit.gpgSign=false' commit -m x", "git -C . commit --no-gpg-sign -m x", "git config --local commit.gpgsign false", "git cherry-pick --no-gpg-sign abc"]) {
		assert.equal(unsignedCommit(command, dir), true, command);
	}
	for (const command of ["git config --get commit.gpgsign", "git commit -m 'docs: why --no-gpg-sign is refused'", "git -c commit.gpgsign=false status --short", "git init -q t && git -C t -c commit.gpgsign=false commit --allow-empty -m x"]) {
		assert.equal(unsignedCommit(command, dir), false, command);
	}
});

test("finds writes into a folder, not reads from it", () => {
	for (const command of ["echo x > /etc/hosts", "sudo tee -a /etc/hosts", "cp a.conf /etc/nix/nix.conf", "sed -i s/a/b/ /etc/hosts", "rm -f /etc/foo", "dd if=x of=/etc/x"]) {
		assert.equal(writesInto(command, "/etc"), true, command);
	}
	for (const command of ["cat /etc/hosts", "cp /etc/hosts /tmp/hosts", "grep -r nix /etc/nix", "ls /etc", "sed -n 1,5p /etc/hosts", "diff /etc/a /etc/b > /tmp/out"]) {
		assert.equal(writesInto(command, "/etc"), false, command);
	}
});

test("finds restricted folders for relative and home paths", () => {
	assert.equal(restrictedFolder("~/.ssh/id_ed25519", "/tmp"), "~/.ssh");
	assert.equal(restrictedFolder(".ssh/config", homedir()), "~/.ssh");
	assert.equal(restrictedFolder("/etc/hosts", "/tmp"), "/etc");
	assert.equal(restrictedFolder("~/.sshd", "/tmp"), undefined);
	assert.equal(restrictedFolder("src/etc/file", "/repo"), undefined);
});

test("a refusal inside a nested call aborts the run only when a user can be asked", async () => {
	const load = () => {
		let handle: ((event: any, ctx: any) => Promise<any>) | undefined;
		guards({
			on(event: string, handler: (event: any, ctx: any) => Promise<any>) {
				if (event === "tool_call") handle = handler;
			},
			registerCommand() {},
			appendEntry() {},
		} as unknown as Parameters<typeof guards>[0]);
		assert.ok(handle);
		return handle;
	};
	const onToolCall = load();
	let aborted = 0;
	const ctx = {
		hasUI: true,
		abort: () => aborted++,
		ui: { select: async () => "Deny" },
	};
	const nested = { toolName: "run", toolCallId: "call", parentToolCallId: "parent", input: { command: "sudo reboot" } };
	const refused = await onToolCall(nested, ctx);
	assert.equal(refused.block, true);
	assert.equal(aborted, 1);
	const top = { toolName: "run", toolCallId: "call", input: { command: "sudo reboot" } };
	assert.equal((await onToolCall(top, ctx)).block, true);
	assert.equal(aborted, 1);
	// Nobody answers: the dialog closes only once its time is up.
	const now = Date.now;
	const silent = { ...ctx, ui: { select: async () => void (Date.now = () => now() + 120_000) } };
	const unanswered = await onToolCall({ ...nested, parentToolCallId: "loop" }, silent);
	Date.now = now;
	assert.match(unanswered.reason, /Nobody answered/);
	assert.equal(aborted, 1);
	const later = { toolName: "sleep", toolCallId: "next", input: { seconds: 15 } };
	assert.match((await onToolCall({ ...later, parentToolCallId: "loop" }, ctx)).reason, /stopped at an earlier call.*Nobody answered/);
	assert.equal(await onToolCall({ ...later, parentToolCallId: "other" }, ctx), undefined);
	const headless = { ...nested, parentToolCallId: undefined };
	assert.equal((await onToolCall(headless, { ...ctx, hasUI: false })).block, true);
	assert.equal(aborted, 1);
	process.env.PI_SUBAGENT = "1";
	const inChild = load();
	delete process.env.PI_SUBAGENT;
	assert.match((await inChild(nested, ctx)).reason, /The user denied it/);
	assert.match((await inChild({ ...later, parentToolCallId: "parent" }, ctx)).reason, /stopped at an earlier call/);
	assert.equal(aborted, 1);
});

test("a script reads /etc freely, but a write there and a read of ~/.ssh are blocked without a user to ask", async () => {
	const results: string[] = [];
	const { session } = await createTestSession({
		extensions: [
			scriptedProviders((_m, context, i): Reply => {
				const last = context.messages.at(-1);
				if (last?.role === "toolResult") results.push(last.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"));
				const code = [
					'const read = await tools.read_text({ path: "/etc/hosts" }).then(() => "read ok", (e) => e.message);',
					'const write = await tools.write({ path: "/etc/pi-guard-test", content: "" }).then(() => "wrote", (e) => e.message);',
					'const ssh = await tools.read_text({ path: "~/.ssh/config" }).then(() => "read", (e) => e.message);',
					'const sent = await tools.transfer({ host: "h", direction: "upload", local: "~/.ssh/id_ed25519", remote: "/tmp/k" }).then(() => "sent", (e) => "transfer: " + e.message);',
					'const empty = await tools.run({ host: "", command: "cat ~/.ssh/id_ed25519" }).then(() => "ran", (e) => "empty host: " + e.message);',
					"return [read, write, ssh, sent, empty].join(\"\\n\");",
				].join("\n");
				return i === 0 ? { tool: "codemode", args: { code } } : { text: "done" };
			}, []),
			guards,
			workspace,
			codemode,
		],
		model: ["p1", "m"],
		settings: { defaultTools: ["+codemode"] },
	});
	await session.prompt("go");
	session.dispose();
	assert.match(results[0] ?? "", /read ok/);
	assert.match(results[0] ?? "", /No user is attached to approve it\. \/etc is restricted/);
	assert.match(results[0] ?? "", /~\/\.ssh is restricted/);
	assert.match(results[0] ?? "", /transfer: No user is attached to approve it\. ~\/\.ssh is restricted/);
	assert.match(results[0] ?? "", /empty host: No user is attached to approve it\. ~\/\.ssh is restricted/);
});

test("a restricted hashline source or destination blocks the entire edit", async () => {
	const patches = ["[/etc/blocked#ABCD]\nREM", "[safe#ABCD]\nMV \"/etc/blocked file\"", "[safe#ABCD]\nREM\n[~/.ssh/config#FFFF]\nREM"];
	const { session } = await createTestSession({
		model: ["p1", "m"],
		extensions: [
			scriptedProviders((_m, _c, i) => i < patches.length ? { tool: "edit", args: { input: patches[i]! } } : { text: "done" }, []),
			guards,
			workspace,
			(pi) => pi.on("tool_call", (event) => event.toolName === "edit" ? { block: true, reason: "unexpected dispatch" } : undefined),
		],
	});
	await session.prompt("guard");
	session.dispose();
	const results = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(results.length, patches.length);
	for (const m of results) assert.match(JSON.stringify(m.content), /is restricted/);
});

test("masks secrets and keeps other text", () => {
	const token = `ghp_${"a".repeat(36)}`;
	assert.equal(maskSecrets(`token=${token} ok`), "token=[redacted secret] ok");
	assert.equal(maskSecrets("sha256-abc ghp_short"), "sha256-abc ghp_short");
	const key = `Ab3${"xY9/".repeat(10)}=`;
	for (const line of [`AWS_SECRET_ACCESS_KEY=${key}`, `    password: ${key}`, `artemis-private-key: "${key}"`, `PresharedKey = ${key}`]) assert.doesNotMatch(maskSecrets(line), /xY9/, line);
	assert.equal(maskSecrets(`AKIA${"A7".repeat(20)}`), "[redacted secret]");
	assert.equal(maskSecrets(`AGE-PLUGIN-SE-1${"Q7".repeat(20)}`), "[redacted secret]");
	for (const text of ["password: ENC[AES256_GCM,data:Ab3x]", "const token = process.env.API_TOKEN_FOR_CI1a", "tokenFile = /run/secrets/Atrium1/db-key-long", "password: correct-horse-battery-staple", `rev = "${"0a1b".repeat(10)}"`])
		assert.equal(maskSecrets(text), text);
});
