import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import atel, { initArgs } from "../extensions/atel/index.ts";
import { createTestSession, type Reply, scriptedProviders } from "./harness.ts";

const SEP = "\u001f";

/** A stand-in on PATH that records its argv and stdin, one call per two lines. */
function stub(dir: string, log: string): void {
	mkdirSync(dir, { recursive: true });
	const bin = join(dir, "atel");
	writeFileSync(
		bin,
		`#!/bin/sh
{
printf 'ARGV'
for arg in "$@"; do printf '\\x1f%s' "$arg"; done
printf '\\n'
cat
printf '\\n'
} >> '${log}'
`,
	);
	chmodSync(bin, 0o755);
}

function records(log: string): { argv: string[]; payload: Record<string, any> }[] {
	if (!existsSync(log)) return [];
	const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
	const out: { argv: string[]; payload: Record<string, any> }[] = [];
	for (let i = 0; i + 1 < lines.length; i += 2) {
		out.push({ argv: lines[i]!.slice("ARGV".length).split(SEP).slice(1), payload: JSON.parse(lines[i + 1]!) });
	}
	return out;
}

async function run(options: { database: boolean }) {
	const base = mkdtempSync(join(tmpdir(), "atel-"));
	const cwd = join(base, "project");
	const sessions = join(base, "sessions");
	const log = join(base, "calls.log");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(sessions, { recursive: true });
	if (options.database) {
		mkdirSync(join(sessions, ".atel"), { recursive: true });
		writeFileSync(join(sessions, ".atel", "events.sqlite"), "");
	}
	const bin = join(base, "bin");
	stub(bin, log);
	const path = process.env.PATH;
	process.env.PATH = `${bin}:${path}`;
	try {
		const { session } = await createTestSession({
			extensions: [scriptedProviders((_model, _context, i): Reply => (i === 0 ? { tool: "ls", args: { path: "." } } : { text: "done" }), []), atel],
			model: ["p1", "m"],
			cwd,
			sessionDir: sessions,
		});
		const id = session.sessionManager.getSessionId();
		await session.prompt("go");
		session.dispose();
		return { id, cwd, sessions, captured: records(log) };
	} finally {
		process.env.PATH = path;
	}
}

test("init takes its directory as a global flag before the command", () => {
	assert.deepEqual(initArgs("/sessions"), ["--project", "/sessions", "init", "--storage-only"]);
});

test("records every event into the project's sessions directory", async () => {
	const { id, sessions, captured } = await run({ database: true });
	const types = new Set(captured.map((record) => record.payload.type as string));
	for (const type of ["session_start", "turn_start", "message_end", "tool_execution_start", "tool_execution_end", "turn_end"]) {
		assert.ok(types.has(type), `missing ${type} in ${[...types].join(", ")}`);
	}
	for (const record of captured) {
		assert.deepEqual(record.argv.slice(0, 3), ["--project", sessions, "ingest"]);
		assert.equal(record.argv[record.argv.indexOf("--harness") + 1], "pi");
		assert.equal(record.argv[record.argv.indexOf("--source-session") + 1], id);
	}
	const start = captured.find((record) => record.payload.type === "session_start")!;
	// Top level, as atel's own adapter sends them; its runtime test reads payload.toolCapture.
	assert.deepEqual(
		{ toolCapture: start.payload.toolCapture, capturePrompts: start.payload.capturePrompts, captureUsage: start.payload.captureUsage },
		{ toolCapture: "full", capturePrompts: true, captureUsage: true },
	);
	const end = captured.find((record) => record.payload.type === "tool_execution_end")!;
	assert.equal(end.payload.toolName, "ls");
	assert.ok("result" in end.payload, "the tool result is captured with its call");
});

test("a project without a database records nothing and writes nothing", async () => {
	const { cwd, captured } = await run({ database: false });
	assert.deepEqual(captured, []);
	assert.equal(existsSync(join(cwd, ".atel")), false);
});
