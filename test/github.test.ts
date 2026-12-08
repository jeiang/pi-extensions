import assert from "node:assert/strict";
import { test } from "node:test";
import github from "../extensions/github/index.ts";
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

test("a subagent's github tool offers and runs only the ops that read", async () => {
	const child = registered(true);
	assert.deepEqual(opsOf(child), [...GITHUB_READS]);
	assert.doesNotMatch(child.parameters.properties.op.description + child.description, /pr_merge|pr_create|pr_comment|pr_close|pr_edit|pr_ready|run_rerun|run_cancel|workflow_run|repo_create/);
	// The schema is the first gate; execute holds when a call gets past it.
	for (const op of Object.keys(GITHUB_OPS).filter((name) => !(GITHUB_READS as readonly string[]).includes(name))) {
		await assert.rejects(child.execute("id", { op }), /a subagent only reads/, op);
	}
	assert.deepEqual(opsOf(registered(false)), Object.keys(GITHUB_OPS));
});
