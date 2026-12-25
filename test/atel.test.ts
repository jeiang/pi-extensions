import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import atel, { fileLongText, initArgs } from "../extensions/atel/index.ts";
import { createTestSession, type Reply, scriptedProviders } from "./harness.ts";

const SEP = "\u001f";

interface Call {
	argv: string[];
	/** The JSON on stdin; absent for a call that carries none, such as init. */
	payload?: Record<string, any>;
}

/** A stand-in on PATH that records its argv and stdin, and creates the store that init asks for. */
function stub(dir: string, log: string): void {
	mkdirSync(dir, { recursive: true });
	const bin = join(dir, "atel");
	writeFileSync(
		bin,
		`#!/bin/sh
root=
prev=
init=
for arg in "$@"; do
if [ "$prev" = "--project" ]; then root="$arg"; fi
if [ "$arg" = "init" ]; then init=1; fi
prev="$arg"
done
if [ -n "$init" ]; then mkdir -p "$root/.atel" && : > "$root/.atel/events.sqlite"; fi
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

function calls(log: string): Call[] {
	if (!existsSync(log)) return [];
	const lines = readFileSync(log, "utf8").split("\n");
	const out: Call[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (!line.startsWith("ARGV")) continue;
		const payload = lines[i + 1] ?? "";
		out.push({ argv: line.slice("ARGV".length).split(SEP).slice(1), ...(payload ? { payload: JSON.parse(payload) } : {}) });
		i++;
	}
	return out;
}

const ingested = (all: Call[]) => all.filter((call) => call.argv[2] === "ingest");

/** `subagents` runs the session where a child runs: beside the project's store, not inside it. */
async function run(options: { database: boolean; global?: boolean; subagents?: boolean }) {
	const base = mkdtempSync(join(tmpdir(), "atel-"));
	const cwd = join(base, "project");
	const project = join(base, "sessions");
	const sessions = options.subagents ? join(project, "subagents", "parent") : project;
	const agent = join(base, "agent");
	const log = join(base, "calls.log");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(sessions, { recursive: true });
	mkdirSync(agent, { recursive: true });
	if (options.database) {
		mkdirSync(join(project, ".atel"), { recursive: true });
		writeFileSync(join(project, ".atel", "events.sqlite"), "");
	}
	// Never let a machine's own global switch decide what a test records.
	if (options.global) writeFileSync(join(agent, "atel"), "");
	const bin = join(base, "bin");
	stub(bin, log);
	const path = process.env.PATH;
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PATH = `${bin}:${path}`;
	process.env.PI_CODING_AGENT_DIR = agent;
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
		return { id, cwd, project, sessions, calls: calls(log) };
	} finally {
		process.env.PATH = path;
		if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = agentDir;
	}
}

test("init takes its directory as a global flag before the command", () => {
	assert.deepEqual(initArgs("/sessions"), ["--project", "/sessions", "init", "--storage-only"]);
});

test("records every event into the project's sessions directory", async () => {
	const { id, sessions, calls: all } = await run({ database: true });
	const sent = ingested(all);
	const types = new Set(sent.map((call) => call.payload?.type as string));
	for (const type of ["session_start", "turn_start", "message_end", "tool_execution_start", "tool_execution_end", "turn_end"]) {
		assert.ok(types.has(type), `missing ${type} in ${[...types].join(", ")}`);
	}
	for (const call of sent) {
		assert.deepEqual(call.argv.slice(0, 3), ["--project", sessions, "ingest"]);
		assert.equal(call.argv[call.argv.indexOf("--harness") + 1], "pi");
		assert.equal(call.argv[call.argv.indexOf("--source-session") + 1], id);
	}
	const start = sent.find((call) => call.payload?.type === "session_start")!;
	// Top level, as atel's own adapter sends them; its runtime test reads payload.toolCapture.
	assert.deepEqual(
		{ toolCapture: start.payload?.toolCapture, capturePrompts: start.payload?.capturePrompts, captureUsage: start.payload?.captureUsage },
		{ toolCapture: "full", capturePrompts: true, captureUsage: true },
	);
	const end = sent.find((call) => call.payload?.type === "tool_execution_end")!;
	assert.equal(end.payload?.toolName, "ls");
	assert.ok("result" in (end.payload ?? {}), "the tool result is captured with its call");
});

test("a long text that scripts got is stored once, whole, in the file its event names", () => {
	const root = mkdtempSync(join(tmpdir(), "atel-"));
	const text = "ünïcode line\n".repeat(2000);
	const result = { content: [{ type: "text", text }], structuredContent: { text, lines: 2000 } };
	const [first, second] = [fileLongText(result, root), fileLongText(result, root)];
	const { file, bytes } = first.structuredContent.text;
	assert.equal(readFileSync(file, "utf8"), text);
	assert.equal(bytes, Buffer.byteLength(text));
	assert.deepEqual(second, first);
	assert.equal(readdirSync(join(root, ".atel", "files")).length, 1);
	assert.deepEqual([first.content, first.structuredContent.lines], [result.content, 2000]);
	const cut = { structuredContent: { text: `${text}\ud83d` } };
	assert.deepEqual(fileLongText(cut, root), cut, "a text that UTF-8 would change stays in the event");
	writeFileSync(join(root, "blocked"), "");
	assert.deepEqual(fileLongText(result, join(root, "blocked")), result, "without a file the event keeps the text");
});

test("without a store or the global switch, nothing is recorded or created", async () => {
	const { cwd, sessions, calls: all } = await run({ database: false });
	assert.deepEqual(ingested(all), []);
	assert.equal(existsSync(join(cwd, ".atel")), false);
	assert.equal(existsSync(join(sessions, ".atel")), false);
});

test("the global switch trades the manual init for a store created at session start", async () => {
	const { project, sessions, calls: all } = await run({ database: false, global: true });
	assert.ok(all.some((call) => call.argv[2] === "init"), "atel init created the store");
	assert.ok(existsSync(join(project, ".atel", "events.sqlite")), "the store exists once the session started");
	const sent = ingested(all);
	assert.ok(sent.some((call) => call.payload?.type === "session_start"));
	for (const call of sent) assert.deepEqual(call.argv.slice(0, 3), ["--project", sessions, "ingest"]);
});

test("a subagent records into its project's store, not one of its own", async () => {
	const { project, calls: all } = await run({ database: true, global: true, subagents: true });
	const sent = ingested(all);
	assert.ok(sent.length > 0);
	for (const call of sent) assert.deepEqual(call.argv.slice(0, 3), ["--project", project, "ingest"]);
});
