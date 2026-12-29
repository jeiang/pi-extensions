import assert from "node:assert/strict";
import { chmodSync, existsSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { clearScratch, scratchFiles } from "../extensions/scratch/index.ts";

const DAY = 24 * 60 * 60;
const now = Date.now() / 1000;
const age = (path: string, days: number) => lutimesSync(path, now - days * DAY, now - days * DAY);

/** A session at `path` last used `days` ago, with a note in its scratch directory and a log. */
function session(root: string, path: string, days: number): string {
	const dir = join(root, path, "scratch");
	mkdirSync(join(dir, "deep"), { recursive: true });
	mkdirSync(join(root, path, "logs"));
	writeFileSync(join(root, path, "logs", "job1.log"), "log");
	writeFileSync(join(dir, "deep", "note.md"), "note");
	writeFileSync(join(root, `${path}.jsonl`), "{}");
	for (const old of [join(dir, "deep", "note.md"), join(dir, "deep"), dir, join(root, `${path}.jsonl`)]) age(old, days);
	return dir;
}

test("clearing removes only scratch directories a week out of use, and nothing they link to", async () => {
	const root = mkdtempSync(join(tmpdir(), "scratch-test-"));
	const unused = session(root, "p/unused", 8);
	const child = session(root, "p/subagents/parent/child", 8);
	const readOnly = session(root, "p/read-only", 8);
	const recent = session(root, "p/recent", 6);
	const usedSince = session(root, "p/used-since", 8);
	age(`${dirname(usedSince)}.jsonl`, 1);
	const filling = session(root, "p/filling", 8);
	age(join(filling, "deep", "note.md"), 1);

	const kept = join(root, "elsewhere");
	mkdirSync(kept);
	writeFileSync(join(kept, "file"), "kept");
	chmodSync(join(kept, "file"), 0o444);
	for (const [target, dir] of [[kept, unused], [join(kept, "file"), join(readOnly, "deep")]] as const) {
		symlinkSync(target, join(dir, "link"));
		age(join(dir, "link"), 8);
		age(dir, 8);
	}
	chmodSync(join(readOnly, "deep"), 0o555);

	await clearScratch(root);

	assert.deepEqual([unused, child, readOnly].map(existsSync), [false, false, false]);
	assert.deepEqual([recent, usedSince, filling].map((dir) => existsSync(join(dir, "deep", "note.md"))), [true, true, true]);
	assert.equal(statSync(join(kept, "file")).mode & 0o777, 0o444);
	assert.deepEqual(readdirSync(dirname(unused)), ["logs"]);
	assert.ok(existsSync(`${dirname(unused)}.jsonl`));
	await clearScratch(join(root, "missing"));
});

test("the scratch listing stays bounded on a large directory", () => {
	const dir = mkdtempSync(join(tmpdir(), "scratch-test-"));
	try {
		mkdirSync(join(dir, "deep"), { recursive: true });
		writeFileSync(join(dir, "top.txt"), "x");
		writeFileSync(join(dir, "deep", "note.md"), "x");
		assert.deepEqual(scratchFiles(dir), {
			files: [
				{ path: "deep/note.md", bytes: 1 },
				{ path: "top.txt", bytes: 1 },
			],
			more: false,
		});
		for (let i = 0; i < 150; i++) writeFileSync(join(dir, `f-${i}.txt`), "x");
		const listing = scratchFiles(dir);
		assert.equal(listing.more, true);
		assert.ok(listing.files.length <= 100);
		assert.ok(listing.files.every((file) => file.bytes === 1));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
