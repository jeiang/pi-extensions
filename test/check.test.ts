import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFileSync } from "node:fs";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { createCheck, parseAdvice } from "../extensions/check/index.ts";
import type { JsonObject } from "@earendil-works/pi-ai";
import { type Call, createTestSession, scriptedProviders } from "./harness.ts";

const fakeTool = (pi: ExtensionAPI, name: string) => {
	pi.registerTool({
		name,
		label: name,
		description: "Returns ok.",
		parameters: Type.Object({ op: Type.Optional(Type.String()), method: Type.Optional(Type.String()) }),
		async execute() {
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	});
};

async function run(advice: string, acts = true, tool = "edit", args: JsonObject = {}) {
	const calls: Call[] = [];
	const { session } = await createTestSession({
		extensions: [
			scriptedProviders((model, _context, index) => {
				if (model === "p2/m") return { text: advice };
				return acts && index === 0 ? { tool, args } : { text: "main answer" };
			}, calls),
			(pi) => fakeTool(pi, "edit"),
			(pi) => fakeTool(pi, "github"),
			createCheck({ models: ["p2/m:low"], enabled: true }, parseFrontmatter(readFileSync("agents/checker.md", "utf8")).body),
		],
		model: ["p1", "m"],
	});
	await session.prompt("do it");
	const entries = session.sessionManager.getBranch();
	session.dispose();
	return {
		models: calls.map((call) => call.model),
		nits: entries.flatMap((entry) => (entry.type === "custom" && entry.customType === "check-nits" ? [entry.data] : [])),
		lastRole: calls.at(-1)?.lastRole,
	};
}

test("a concern continues the run once, and the checker does not loop", async () => {
	const { models, lastRole } = await run("concern: the tests were never run.");
	assert.deepEqual(models, ["p1/m", "p1/m", "p2/m", "p1/m"]);
	// The advice reaches the model as the newest message.
	assert.equal(lastRole, "user");
});

test("LGTM continues nothing", async () => {
	assert.deepEqual((await run("LGTM")).models, ["p1/m", "p1/m", "p2/m"]);
});

test("nits are recorded for display and do not continue the run", async () => {
	const { models, nits } = await run("nit: the variable name is stale.");
	assert.deepEqual(models, ["p1/m", "p1/m", "p2/m"]);
	assert.deepEqual(nits, ["nit: the variable name is stale."]);
});

test("a run that only merged a pull request is reviewed", async () => {
	assert.deepEqual((await run("LGTM", true, "github", { op: "pr_merge", method: "squash" })).models, ["p1/m", "p1/m", "p2/m"]);
});

test("a run without a file or process tool call is not reviewed", async () => {
	assert.deepEqual((await run("concern: x", false)).models, ["p1/m"]);
});

test("parseAdvice separates nits, caps them at two, and treats unlabeled advice as serious", () => {
	assert.deepEqual(parseAdvice("- `blocker`: A.\n  evidence\n- nit: B.\n- nit: C.\n- nit: D.\n2. **concern**: E."), {
		serious: "- `blocker`: A.\n  evidence\n2. **concern**: E.",
		nits: "- nit: B.\n- nit: C.",
	});
	assert.deepEqual(parseAdvice("Run the tests first."), { serious: "Run the tests first.", nits: "" });
});

const textOf = (content: readonly { type: string; text?: string }[]) => content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("\n");

/** A session whose model calls check with `args` on each prompt, and what check answered. */
async function asks(args: JsonObject) {
	const calls: Call[] = [];
	const answers: string[] = [];
	const { session } = await createTestSession({
		extensions: [
			scriptedProviders((model, context) => {
				if (model !== "p1/m") return { text: `${model} says A` };
				const last = context.messages.at(-1);
				if (last?.role !== "toolResult") return { tool: "check", args };
				answers.push(textOf(last.content));
				return { text: "done" };
			}, calls),
			(pi) =>
				pi.registerTool({
					name: "subagent",
					label: "subagent",
					description: "Echoes its brief.",
					parameters: Type.Object({ agent: Type.String(), task: Type.String() }),
					async execute(_id, input: { agent: string; task: string }) {
						return { content: [{ type: "text", text: `${input.agent}\n${input.task}` }], details: {} };
					},
				}),
			createCheck({ models: ["p2/m:low"] }, "instructions"),
		],
		model: ["p1", "m"],
	});
	return { session, answers, models: () => calls.map((call) => call.model) };
}

test("a question is answered with reviews off, by the model /check chose for the session", async () => {
	const { session, answers, models } = await asks({ question: "A or B?" });
	await session.prompt("decide");
	assert.deepEqual(models(), ["p1/m", "p2/m", "p1/m"]);
	assert.equal(answers[0], "p2/m says A");

	await session.prompt("/check p3/m:high");
	await session.prompt("decide again");
	assert.deepEqual(models().slice(3), ["p1/m", "p3/m", "p1/m"]);
	// The checker child reads the same choice, so the review of a change runs on that model too.
	const saved = session.sessionManager.getBranch().findLast((entry) => entry.type === "custom" && entry.customType === "subagent-overrides");
	assert.deepEqual(saved?.type === "custom" ? saved.data : undefined, { checker: { model: "p3/m:high" } });
	session.dispose();
});

test("findings alone have the checker verify their repair", async () => {
	const { session, answers } = await asks({ findings: "blocker: the test never ran." });
	await session.prompt("verify");
	session.dispose();
	assert.match(answers[0] ?? "", /^checker\nMode: VERIFY\.\n\nBaseline: [^\n]+\n\nOriginal findings:\nblocker: the test never ran\.$/);
});
