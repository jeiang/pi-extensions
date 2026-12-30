import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { slimSession } from "../extensions/session-memory/index.ts";

const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "session-memory-")));
const append = (sm: SessionManager, message: Record<string, unknown>) =>
	sm.appendMessage(message as never);

const usage = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
};

test("two compactions slim old payloads in memory while the transcript and tree stay intact", () => {
	const dir = temp();
	const sm = SessionManager.create(dir, join(dir, "sessions"));
	sm.appendMessage({ role: "system", content: "", sections: { prompt: "x".repeat(10_000) }, toolsAdded: [{ name: "tool", description: "y".repeat(10_000) }], timestamp: Date.now() } as never);
	const firstUser = append(sm, { role: "user", content: "first", timestamp: Date.now() });
	const firstAssistant = append(sm, {
		role: "assistant",
		content: [
			{ type: "text", text: "answer one" },
			{ type: "thinking", thinking: "deep".repeat(10_000), thinkingSignature: "sig" },
			{ type: "toolCall", id: "call1", name: "codemode", arguments: { code: "z".repeat(10_000) }, thoughtSignature: "thought" },
		],
		api: "scripted", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: Date.now(),
	});
	const tool = append(sm, {
		role: "toolResult", toolCallId: "call1", toolName: "codemode", isError: false,
		content: [
			{ type: "text", text: "script output with <secret:42>" },
			{ type: "image", data: "A".repeat(100_000), mimeType: "image/png" },
		],
		details: { fullOutput: "d".repeat(10_000) },
		nestedCalls: { calls: [{ id: "n1", name: "write", arguments: { path: "a", content: "b".repeat(1000) }, status: "ok" }], complete: true },
		usage, timestamp: Date.now(),
	});
	const pictureUser = append(sm, {
		role: "user",
		content: [{ type: "text", text: "look" }, { type: "image", data: "C".repeat(100_000), mimeType: "image/png" }],
		timestamp: Date.now(),
	});
	const goal = sm.appendCustomEntry("goal", { objective: "keep me" });
	const customMessage = sm.appendCustomMessageEntry("subagent", [{ type: "text", text: "hello" }, { type: "image", data: "D".repeat(1000), mimeType: "image/png" }], true, { usage });
	const imageEntry = sm.appendCustomEntry("image", { data: "E".repeat(1000), mimeType: "image/png" });
	const picks = append(sm, {
		role: "toolResult", toolCallId: "q1", toolName: "questionnaire", isError: false,
		content: [{ type: "text", text: "picked" }],
		details: { questions: [{ id: "q", prompt: "Pick", options: [{ label: "A" }] }], answers: [{ id: "q", selected: [{ label: "A" }] }] },
		timestamp: Date.now(),
	});
	const c1 = sm.appendCompaction("first summary", firstUser, 100, { readFiles: [], modifiedFiles: [] }, false, usage);
	const between = append(sm, { role: "user", content: "between", timestamp: Date.now() });
	const answer = append(sm, { role: "assistant", content: [{ type: "text", text: "kept" }], usage, stopReason: "stop", timestamp: Date.now() });
	const c2 = sm.appendCompaction("second summary", between, 200, { readFiles: [], modifiedFiles: [] }, false, usage);
	const after = append(sm, { role: "user", content: "after", timestamp: Date.now() });

	const contextBefore = sm.buildSessionContext();
	const branchBefore = sm.getBranch().map((entry) => entry.id);
	const entriesBefore = sm.getEntries().length;
	const diskBefore = readFileSync(sm.getSessionFile()!, "utf8");

	const result = slimSession(sm);
	assert.equal(result.anchor, c1);
	assert.ok(result.slimmed > 0);
	assert.equal(sm.getEntries().length, entriesBefore);
	assert.deepEqual(sm.buildSessionContext(), contextBefore);
	assert.equal(readFileSync(sm.getSessionFile()!, "utf8"), diskBefore);
	assert.equal(sm.getHeader()?.id.length, 36);

	const old = (id: string) => sm.getEntry(id) as Record<string, any> | undefined;
	assert.equal(old(firstUser)?.message.role, "user");
	assert.equal(old(firstAssistant)?.message.usage.cost.total, 0.03);
	assert.equal(old(firstAssistant)?.message.content[0].text, "answer one");
	assert.equal(old(firstAssistant)?.message.content[1].thinking, "[thinking omitted from memory]");
	assert.match(old(firstAssistant)?.message.content[2].arguments.omitted, /arguments omitted from memory/);
	assert.match(old(tool)?.message.content[0].text, /earlier tool result omitted from memory/);
	assert.match(old(tool)?.message.content[0].text, /<secret:42>/);
	assert.equal(old(tool)?.message.details, undefined);
	assert.equal(old(tool)?.message.nestedCalls, undefined);
	assert.equal(old(tool)?.message.usage.cost.total, 0.03);
	assert.deepEqual(old(pictureUser)?.message.content, [{ type: "text", text: "look" }, { type: "text", text: "[image]" }]);
	assert.deepEqual(old(goal)?.data, { objective: "keep me" });
	assert.deepEqual(old(customMessage)?.content, [{ type: "text", text: "hello" }, { type: "text", text: "[image]" }]);
	assert.equal(old(customMessage)?.details.usage.cost.total, 0.03);
	assert.equal(old(imageEntry)?.data, undefined);
	assert.match(old(picks)?.message.content[0].text, /earlier tool result omitted from memory/);
	assert.deepEqual(old(picks)?.message.details.answers, [{ id: "q", selected: [{ label: "A" }] }]);
	assert.equal(sm.getEntry(goal)?.type, "custom");
	assert.deepEqual(sm.getBranch().map((entry) => entry.id), branchBefore);
	assert.equal(sm.getEntry(between)?.type, "message");
	assert.equal((sm.getEntry(between) as any).message.content, "between");

	const next = append(sm, { role: "user", content: "new", timestamp: Date.now() });
	const diskAfter = readFileSync(sm.getSessionFile()!, "utf8");
	assert.ok(diskAfter.startsWith(diskBefore));
	assert.ok(diskAfter.length > diskBefore.length);
	assert.ok(diskAfter.includes("A".repeat(1000)));
	assert.equal(sm.getLeafId(), next);
});

test("one compaction leaves entries intact", () => {
	const dir = temp();
	const sm = SessionManager.create(dir, join(dir, "sessions"));
	const user = append(sm, { role: "user", content: [{ type: "image", data: "F".repeat(1000), mimeType: "image/png" }], timestamp: Date.now() });
	const tool = append(sm, { role: "toolResult", toolCallId: "c", toolName: "codemode", content: [{ type: "image", data: "G".repeat(1000), mimeType: "image/png" }], isError: false, timestamp: Date.now() });
	sm.appendCompaction("summary", user, 100, undefined, false);
	assert.equal(slimSession(sm).slimmed, 0);
	assert.equal((sm.getEntry(user) as any).message.content[0].data.length, 1000);
	assert.equal((sm.getEntry(tool) as any).message.content[0].data.length, 1000);
});

test("the newest compaction's kept tail is preserved even before the previous compaction", () => {
	const dir = temp();
	const sm = SessionManager.create(dir, join(dir, "sessions"));
	const system = sm.appendMessage({ role: "system", content: "prompt", timestamp: Date.now() } as never);
	const user = append(sm, { role: "user", content: [{ type: "text", text: "kept tail" }, { type: "image", data: "H".repeat(1000), mimeType: "image/png" }], timestamp: Date.now() });
	const c1 = sm.appendCompaction("first", user, 100, undefined, false);
	const later = append(sm, { role: "user", content: "later", timestamp: Date.now() });
	const c2 = sm.appendCompaction("second", user, 200, undefined, false);
	const before = sm.buildSessionContext();
	const result = slimSession(sm);
	assert.equal(result.anchor, user);
	assert.deepEqual(sm.buildSessionContext(), before);
	assert.equal((sm.getEntry(user) as any).message.content[1].data.length, 1000);
	assert.equal((sm.getEntry(system) as any).message.content, "[earlier system message omitted from memory]");
	assert.equal(sm.getEntry(c1)?.type, "compaction");
	assert.equal(sm.getEntry(c2)?.type, "compaction");
	assert.equal(sm.getEntry(later)?.type, "message");
});

test("entries on a sibling branch stay intact after the retained window", () => {
	const dir = temp();
	const sm = SessionManager.create(dir, join(dir, "sessions"));
	const first = append(sm, { role: "user", content: "first", timestamp: Date.now() });
	const oldTool = append(sm, { role: "toolResult", toolCallId: "old", toolName: "read", content: [{ type: "text", text: "A".repeat(1000) }], isError: false, timestamp: Date.now() });
	const c1 = sm.appendCompaction("first summary", first, 100, undefined, false);
	const keptUser = append(sm, { role: "user", content: "kept", timestamp: Date.now() });
	const mainAssistant = append(sm, { role: "assistant", content: [{ type: "text", text: "main" }], query: undefined, usage, stopReason: "stop", timestamp: Date.now() });
	const c2 = sm.appendCompaction("second summary", keptUser, 200, undefined, false);
	const shared = append(sm, { role: "user", content: "shared", timestamp: Date.now() });
	const mainLeaf = append(sm, { role: "assistant", content: [{ type: "text", text: "main leaf" }], usage, stopReason: "stop", timestamp: Date.now() });
	sm.branch(shared);
	const branchAssistant = append(sm, { role: "assistant", content: [{ type: "toolCall", id: "recent", name: "read", arguments: { path: "recent.ts" } }], usage, stopReason: "toolUse", timestamp: Date.now() });
	const branchTool = append(sm, { role: "toolResult", toolCallId: "recent", toolName: "read", content: [{ type: "text", text: "RECENT FILE CONTENT" }], isError: false, timestamp: Date.now() });
	sm.branch(mainLeaf);
	slimSession(sm);
	sm.branch(branchTool);
	const context = sm.buildSessionContext().messages;
	const tool = context.find((message) => message.role === "toolResult" && (message as any).toolCallId === "recent") as any;
	assert.equal(tool?.content?.[0]?.text, "RECENT FILE CONTENT");
	const assistant = context.find((message) => message.role === "assistant" && JSON.stringify(message).includes("recent")) as any;
	assert.deepEqual(assistant?.content?.[0]?.arguments, { path: "recent.ts" });
	assert.match((sm.getEntry(oldTool) as any).message.content[0].text, /earlier tool result omitted from memory/);
	assert.equal(sm.getEntry(c1)?.type, "compaction");
	assert.equal(sm.getEntry(c2)?.type, "compaction");
});
