import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { registerInterrupt } from "../extensions/workspace/interrupt.ts";
import { createTestSession, scriptedProviders, type Call } from "./harness.ts";

test("interactive follow-up cancels foreground work and starts exactly one new turn", async () => {
	const calls: Call[] = [];
	const started = Promise.withResolvers<AbortSignal>();
	const { session } = await createTestSession({
		model: ["p1", "m"],
		extensions: [
			scriptedProviders((_model, _context, i) => i ? { text: "done" } : { tool: "slow", args: {} }, calls),
			registerInterrupt,
			(pi) => pi.registerTool({
				name: "slow",
				label: "Slow",
				description: "Wait for cancellation",
				parameters: Type.Object({}),
				async execute(_id, _params, signal) {
					started.resolve(signal!);
					await new Promise((resolve) => signal!.addEventListener("abort", resolve, { once: true }));
					return { content: [], details: undefined };
				},
			}),
		],
	});
	const run = session.prompt("go");
	const signal = await started.promise;
	try {
		await session.prompt("redirect", { streamingBehavior: "followUp" });
		assert.ok(signal.aborted);
		await run;
		await session.waitForIdle();
		assert.deepEqual(calls.map((call) => call.lastRole), ["user", "user"]);
	} finally {
		await session.abort();
		session.dispose();
	}
});
