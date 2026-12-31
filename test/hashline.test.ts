import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import workspace from "./workspace.ts";
import { createTestSession, type Reply, scriptedProviders } from "./harness.ts";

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

const tagOf = (readResult: string) => /^\[[^\]#]+#([0-9A-F]{4})\]/.exec(readResult)?.[1];

test("a whole-file re-read of an unchanged file answers with a digest", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "hashline-")));
	writeFileSync(join(dir, "f.txt"), "one\ntwo\n");
	const results = await run(dir, (r): Reply | undefined => {
		if (r.length === 0) return { tool: "read", args: { path: "f.txt" } };
		if (r.length === 1) return { tool: "read", args: { path: "f.txt" } };
		if (r.length === 2) return { tool: "read", args: { path: "f.txt", offset: 2 } };
		return undefined;
	});
	assert.match(results[0] ?? "", /1:one/);
	assert.match(results[1] ?? "", /unchanged since this session's last full read \(2 lines\)/);
	assert.match(results[2] ?? "", /2:two/);
});

