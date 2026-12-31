import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EditStore } from "@oh-my-pi/pi-natives";
import workspace from "./workspace.ts";
import { parseGrep, structuredGrep } from "../extensions/files/grep.ts";
import { hashlineRead, hashlineTools } from "../extensions/files/hashline.ts";
import { patchTargets } from "../extensions/base/hashline.ts";
import { withFileLocks } from "../extensions/files/mutation.ts";
import { createTestSession, type Reply, scriptedProviders } from "./harness.ts";

const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "edit-tools-")));

async function run(dir: string, replies: (results: string[]) => Reply | undefined) {
	const results: string[] = [];
	const { session } = await createTestSession({
		extensions: [
			scriptedProviders((_m, context) => {
				const last = context.messages.at(-1);
				if (last?.role === "toolResult") results.push(last.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"));
				return replies(results) ?? { text: "done" };
			}, []),
			workspace,
		],
		model: ["p1", "m"],
		cwd: dir,
	});
	await session.prompt("go");
	session.dispose();
	return results;
}

test("replace refuses text that occurs twice or differs only in whitespace, and applies an exact unique match", async () => {
	const dir = temp();
	const file = join(dir, "f.txt");
	writeFileSync(file, "a  = 1;\nb = 2;\nb = 2;\n");
	const results = await run(dir, (r): Reply | undefined => {
		if (r.length === 0) return { tool: "read", args: { path: "f.txt" } };
		if (r.length === 1) return { tool: "replace", args: { path: "f.txt", old_string: "b = 2;", new_string: "B" } };
		if (r.length === 2) return { tool: "replace", args: { path: "f.txt", old_string: "a = 1;", new_string: "A" } };
		if (r.length === 3) return { tool: "replace", args: { path: "f.txt", old_string: "a  = 1;", new_string: "A" } };
		return undefined;
	});
	assert.match(results[1] ?? "", /2 occurrences/);
	assert.match(results[2] ?? "", /exact text/);
	assert.equal(readFileSync(file, "utf8"), "A\nb = 2;\nb = 2;\n");
});

test("two replaces on one file at once both land", async () => {
	const dir = temp();
	const file = join(dir, "f.txt");
	writeFileSync(file, "a = 1;\nb = 2;\n");
	const store = new EditStore();
	await hashlineRead(store, dir, { path: "f.txt" });
	const tool = hashlineTools(store).replace(dir);
	const replace = (id: string, old_string: string, new_string: string) =>
		tool.execute(id, { path: "f.txt", old_string, new_string }, undefined, undefined, undefined as never);
	await Promise.all([replace("1", "a = 1;", "A"), replace("2", "b = 2;", "B")]);
	assert.equal(readFileSync(file, "utf8"), "A\nB\n");
});

test("a move refuses collisions without losing either file and preserves executable mode", async () => {
	const dir = temp();
	writeFileSync(join(dir, "script"), "original\n", { mode: 0o755 });
	writeFileSync(join(dir, "occupied"), "keep\n");
	const move = async (dest: string) => {
		const store = new EditStore();
		const tools = hashlineTools(store);
		const read = await tools.read(dir).execute("id", { path: "script" }, undefined, undefined, { cwd: dir } as never);
		const tag = /#([0-9A-F]{4})\]/.exec(read.content.map((part) => (part.type === "text" ? part.text : "")).join(""))?.[1];
		await tools.edit(dir).execute("id", { input: `[script#${tag}]\nMV ${dest}\n` }, undefined, undefined, { cwd: dir } as never);
	};
	await move("occupied");
	assert.equal(readFileSync(join(dir, "occupied"), "utf8"), "keep\n");
	assert.equal(readFileSync(join(dir, "script"), "utf8"), "original\n");
	await move("moved");
	assert.equal(readFileSync(join(dir, "moved"), "utf8"), "original\n");
	assert.equal(statSync(join(dir, "moved")).mode & 0o111, 0o111);
});

test("a patch locks every file it writes, a rename's destination included", () => {
	assert.deepEqual(patchTargets("/w", "hashline", { input: '[a.ts#AAAAAAAA]\nPUT 1.=1:\n+x\nMV "dir/b new.ts"\n' }), ["/w/a.ts", "/w/dir/b new.ts"]);
	assert.deepEqual(patchTargets("/w", "replace", { path: "c.txt", old_string: "x", new_string: "y" }), ["/w/c.txt"]);
});

test("lines seen before an edit stay seen where it shifts them, and lines seen in the main checkout count in its worktree", async () => {
	const dir = temp();
	const text = `${Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;
	writeFileSync(join(dir, "f.txt"), text);
	mkdirSync(join(dir, ".worktrees", "w"), { recursive: true });
	writeFileSync(join(dir, ".worktrees", "w", "f.txt"), text);
	const tools = hashlineTools(new EditStore());
	const call = async (tool: { execute: (...args: never[]) => Promise<{ content: { type: string; text?: string }[]; isError?: boolean }> }, input: Record<string, unknown>) => {
		const result = await tool.execute(...(["id", input, undefined, undefined, { cwd: dir }] as never[]));
		const out = result.content.map((part) => part.text ?? "").join("");
		return { out, failed: Boolean(result.isError), tag: /#([0-9A-F]{4})\]/.exec(out)?.[1] };
	};
	const edit = (patch: string) => call(tools.edit(dir), { input: patch });
	const { tag } = await call(tools.read(dir), { path: "f.txt", ranges: [{ start: 1, end: 6 }, { start: 50, end: 55 }] });

	const inserted = await edit(`[f.txt#${tag}]\nPUT >3:\n+a\n+b\n+c\n`);
	assert.equal(inserted.failed, false, inserted.out);
	// Line 52 moved to 55; the model saw it before the insertion.
	const below = await edit(`[f.txt#${inserted.tag}]\nPUT 55.=55:\n+fifty-two\n`);
	assert.equal(below.failed, false, below.out);

	const copy = await edit(`[.worktrees/w/f.txt#${tag}]\nPUT 52.=52:\n+copy\n`);
	assert.equal(copy.failed, false, copy.out);
	const unseen = await edit(`[.worktrees/w/f.txt#${copy.tag}]\nPUT 30.=30:\n+never shown\n`);
	assert.equal(unseen.failed, true);
	assert.equal(readFileSync(join(dir, ".worktrees", "w", "f.txt"), "utf8").split("\n")[51], "copy");
});

test("two names for one file take one lock and do not wait on each other", async () => {
	const dir = temp();
	const file = join(dir, "f.txt");
	writeFileSync(file, "x\n");
	const alias = join(tmpdir(), `alias-${process.pid}-${Date.now()}`);
	symlinkSync(dir, alias);
	let ran = false;
	await Promise.race([
		withFileLocks([file, join(alias, "f.txt")], async () => {
			ran = true;
		}),
		new Promise((_, fail) => setTimeout(() => fail(new Error("the same file was locked twice")), 2000)),
	]);
	assert.equal(ran, true);
});

test("grep's structured result follows pi's grep output", async () => {
	const dir = temp();
	mkdirSync(join(dir, "src"));
	writeFileSync(join(dir, "src", "a.ts"), "one\nneedle here\nthree: 4: x\n");
	const tool = structuredGrep(dir);
	const result = await tool.execute("id", { pattern: "needle", path: "src", context: 1 }, undefined, undefined, { cwd: dir } as never);
	assert.deepEqual((result as { structuredContent?: unknown }).structuredContent, {
		lines: [
			{ path: "src/a.ts", line: 1, text: "one", match: false },
			{ path: "src/a.ts", line: 2, text: "needle here", match: true },
			{ path: "src/a.ts", line: 3, text: "three: 4: x", match: false },
		],
		files: ["src/a.ts"],
	});
	assert.deepEqual(parseGrep("No matches found"), { lines: [], files: [] });
});

test("grep with a positive glob respects gitignore and caps long lines", async () => {
	const dir = temp();
	writeFileSync(join(dir, ".gitignore"), "ignored.ts\n");
	mkdirSync(join(dir, ".git"));
	writeFileSync(join(dir, ".git", "hidden.ts"), "needle\n");
	writeFileSync(join(dir, "ignored.ts"), "needle\n");
	writeFileSync(join(dir, "seen.ts"), `${"x".repeat(700)}needle\n`);
	const tool = structuredGrep(dir);
	const result = await tool.execute("id", { pattern: "needle", path: ".", glob: "*.ts" }, undefined, undefined, { cwd: dir } as never);
	const text = (result.content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("");
	assert.match(text, /seen\.ts:1:/);
	assert.ok(!text.includes("ignored.ts"));
	assert.ok(!text.includes(".git/"));
	assert.match(text, /\.\.\. \[truncated\]/);
	assert.ok(text.length < 1000);
});
