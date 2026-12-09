import assert from "node:assert/strict";
import { test } from "node:test";
import retry, { resetAt } from "../extensions/retry/index.ts";
import { type Call, createTestSession, scriptedProviders } from "./harness.ts";

const MINUTE = 60_000;
const now = 1_800_000_000_000;

test("an invalid Mistral streaming event goes through pi's retry", async () => {
	const calls: Call[] = [];
	const { session } = await createTestSession({
		extensions: [scriptedProviders((_model, _context, index) => (index === 0 ? { error: "Invalid Mistral streaming event" } : { text: "done" }), calls), retry],
		model: ["p1", "m"],
	});
	await session.prompt("go");
	const text = session.getLastAssistantText();
	session.dispose();
	assert.equal(calls.length, 2);
	assert.equal(text, "done");
});

test("a usage limit waits for the latest full window that limits the model, then a minute", () => {
	const windows = [
		{ label: "5h", percent: 100, resetsAt: now + 120 * MINUTE },
		{ label: "7d", percent: 80, resetsAt: now + 3000 * MINUTE },
		{ label: "7d Fable", percent: 100, resetsAt: now + 2000 * MINUTE, scoped: true, model: "Fable" },
		{ label: "5h", percent: 100, resetsAt: now - MINUTE },
	];
	const message = (model: string) => ({ model, errorMessage: "429 rate_limit_error" });
	assert.equal(resetAt(message("claude-opus-5-5"), windows, now), now + 121 * MINUTE);
	assert.equal(resetAt(message("claude-fable-5-2"), windows, now), now + 2001 * MINUTE);
});

test("without a full window the error's own time counts, else a fallback that doubles up to an hour", () => {
	const codex = (minutes: number) => ({
		model: "gpt",
		errorMessage: `You have hit your ChatGPT usage limit (plus plan). Try again in ~${minutes} min.`,
	});
	assert.equal(resetAt(codex(207), [], now), now + 208 * MINUTE);
	assert.equal(resetAt(codex(0), [], now), now + MINUTE);
	const bare = { model: "gpt", errorMessage: "Codex error: The usage limit has been reached" };
	assert.deepEqual(
		[1, 2, 3, 5, 9].map((failures) => (resetAt(bare, [], now, failures) - now) / MINUTE),
		[6, 11, 21, 61, 61],
	);
});
