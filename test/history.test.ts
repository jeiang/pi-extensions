import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { hideSecrets, openVault } from "../extensions/guards/secrets.ts";
import { digestOf } from "../extensions/history/digest.ts";

test("a digest holds no secret and no placeholder, wherever the session met one", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-history-test-"));
	const [typed, known] = [`ghp_${"aB3dE5fG7h".repeat(4)}`, "Zq8Xw2Lm9Tr4Vb6Nk1Pc"];
	// The session read the second one as API_KEY=…; alone, it has no shape that gives it away.
	openVault("history-test", 0);
	assert.match(hideSecrets(`API_KEY=${known}`), /<secret:1>/);
	const both = `${typed} and ${known} and <secret:1>`;
	const at = (minute: number) => `2026-12-26T10:${String(minute).padStart(2, "0")}:00.000Z`;
	const header: SessionHeader = { type: "session", id: "01a2b09b-5f1e-7269-9a5f-3730d29f7bac", timestamp: at(0), cwd: dir };
	const file = join(dir, "session.jsonl");
	const children = join(dir, "subagents", header.id);
	const answer = { role: "assistant", model: "m", usage: { cost: { total: 0 } } };
	const messages = [
		{ role: "user", content: `use ${both}` },
		// Each lies across a place where a long message is cut.
		...[typed, `API_KEY=${known}`, known].map((secret) => ({ role: "user", content: `${"x".repeat(1985)} ${secret} ${"y".repeat(3000)} ${secret} ${"z".repeat(490)}` })),
		{ ...answer, content: [{ type: "text", text: `trying ${both}` }, { type: "toolCall", id: "1", name: "questionnaire", arguments: {} }] },
		{ role: "toolResult", toolName: "questionnaire", content: [], details: { questions: [{ id: "q", prompt: `keep ${both}?` }], answers: [{ id: "q", selected: [{ label: `yes ${both}` }], custom: both }] } },
		{ ...answer, content: [{ type: "text", text: `**Result** It works with ${both}.` }] },
	];
	const entries = [
		{ type: "session_info", name: `key ${both}` },
		...messages.map((message) => ({ type: "message", message })),
		{ type: "custom", customType: "history", data: { kind: "Commit", text: `feat: ${both}`, hash: "9975fdc" } },
		{ type: "custom_message", customType: "plan-proposal", content: `# Plan for ${both}`, details: { file: "/plan.md" } },
		{ type: "custom_message", customType: "handoff", content: `The user ran \`login ${both}\`: exit 0.` },
	].map((entry, i) => ({ id: String(i), parentId: null, timestamp: at(i + 1), ...entry })) as unknown as SessionEntry[];
	try {
		mkdirSync(children, { recursive: true });
		const child = [{ ...header, id: "c653f5d7-f6ce-4856-b3a0-f00e05791e54" }, ...[messages[0], messages.at(-1)].map((message, i) => ({ type: "message", id: String(i), parentId: null, timestamp: at(i), message }))];
		writeFileSync(join(children, "child.jsonl"), child.map((entry) => JSON.stringify(entry)).join("\n"));
		const { path, text } = digestOf(header, entries, file)!;
		for (const part of ["use ", "trying ", "keep ", "yes ", "It works", "feat: ", "Plan for", "login ", "**Subagent** c653f5d7"]) assert.ok(text.includes(part), part);
		assert.match(text, /more characters/);
		for (const secret of [typed, known, "<secret:"])
			for (const part of [secret.slice(0, 8), secret.slice(-8)]) assert.ok(!`${path}${text}`.toLowerCase().includes(part.toLowerCase()), `${part} is in the digest`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
