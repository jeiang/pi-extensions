import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseSettings, routesFor, type ServerDef, type Timeouts } from "../extensions/lsp/config.ts";
import { parseProcessTable, treeRssKb } from "../extensions/lsp/memory.ts";
import lsp from "../extensions/lsp/index.ts";
import { type FileReport, newFindings } from "../extensions/lsp/diagnostics.ts";
import { clientFor, instances, stopInstances } from "../extensions/lsp/pool.ts";
import workspace from "../extensions/workspace/index.ts";
import { createTestSession, type Reply, scriptedProviders } from "./harness.ts";

const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "lsp-")));
const at = (line: number, character: number) => ({ line, character });

const report = (text: string, rows: [number, string][]): FileReport => ({
	path: "/f",
	text,
	outcomes: [{ server: "s", status: "fresh" }],
	findings: rows.map(([line, message]) => ({ source: "s", encoding: "utf-16", diagnostic: { range: { start: at(line, 0), end: at(line, 1) }, severity: 1, message } })),
});

test("baseline matching follows a finding to its new line and counts duplicates", () => {
	const before = report("bad()\nok\nbad()\n", [
		[0, "boom"],
		[2, "boom"],
	]);
	const after = report("added\nbad()\nok\nbad()\nbad()\n", [
		[1, "boom"],
		[3, "boom"],
		[4, "boom"],
	]);
	const { added, unchanged } = newFindings(before, after);
	assert.equal(unchanged, 2);
	assert.deepEqual(
		added.map((f) => f.diagnostic.range.start.line),
		[4],
	);
	assert.equal(newFindings(undefined, after).added.length, 3);
});

test("an edit's result lists only the findings it introduced, and references spans the open files", async () => {
	const dir = temp();
	const agentDir = temp();
	const server = { command: process.execPath, args: [join(import.meta.dirname, "fixtures", "fake-lsp.ts")], languages: [{ languageId: "fake", extensions: [".fake"] }] };
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ lsp: { servers: { fake: server } } }));
	writeFileSync(join(dir, "f.fake"), "function greet() {\nERROR one\n}\n");
	writeFileSync(join(dir, "g.fake"), "greet\n");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const results: string[] = [];
	try {
		const { session } = await createTestSession({
			extensions: [
				scriptedProviders((_m, context): Reply => {
					const last = context.messages.at(-1);
					if (last?.role === "toolResult") results.push(last.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"));
					if (results.length === 0) return { tool: "write", args: { path: "f.fake", content: "// top\nfunction greet() {\nERROR one\nERROR two\n}\n" } };
					if (results.length === 1) return { tool: "lsp", args: { op: "diagnostics", path: "g.fake" } };
					if (results.length === 2) return { tool: "lsp", args: { op: "references", path: "f.fake", symbol: "greet" } };
					return { text: "done" };
				}, []),
				workspace,
				lsp,
			],
			model: ["p1", "m"],
			cwd: dir,
		});
		await session.prompt("go");
		session.dispose();
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await stopInstances("fake");
	}
	assert.match(results[0] ?? "", /LSP: 1 new finding\(s\); 1 unchanged:\nf\.fake:4:1 error fake: ERROR found/);
	assert.equal(results[2], "f.fake:2:10  function greet() {\ng.fake:1:1  greet");
});

test("a server gets no route for a file outside its root", () => {
	const project = temp();
	mkdirSync(join(project, "pkg"), { recursive: true });
	const server: ServerDef = {
		id: "s",
		command: "x",
		args: [],
		env: {},
		languages: [{ languageId: "python", extensions: [".py"], fileNames: [] }],
		rootMarkers: [],
		workspaceRootMarkers: [],
		requireRootMarker: false,
		maxConcurrentDiagnostics: 1,
	};
	assert.equal(routesFor([server], join(project, "pkg", "a.py"), project).length, 1);
	// A session-scratch file is nobody's project; starting a server for it answered with a timeout.
	assert.deepEqual(routesFor([server], join(temp(), "smoke.py"), project), []);
});

test("a process tree's RSS includes descendants and ignores other processes", () => {
	const table = parseProcessTable(" 1 0 10\n 100 1 100\n 200 100 50\n 300 200 250\n 400 1 999\n");
	assert.equal(treeRssKb(table, 100), 400);
	assert.equal(treeRssKb(table, 999), undefined);
});

test("lsp settings parse maxMemoryMb and idleMinutes", () => {
	const defaults = parseSettings([]);
	assert.equal(defaults.maxMemoryMb, 1536);
	assert.equal(defaults.idleMinutes, 5);
	const parsed = parseSettings([{ scope: "global", lsp: { maxMemoryMb: 2048, idleMinutes: 2 } }]);
	assert.equal(parsed.maxMemoryMb, 2048);
	assert.equal(parsed.idleMinutes, 2);
	assert.deepEqual(parsed.warnings, []);
	const bad = parseSettings([{ scope: "global", lsp: { maxMemoryMb: 0 } }]);
	assert.equal(bad.maxMemoryMb, 1536);
	assert.ok(bad.warnings[0]?.includes("maxMemoryMb"));
});

test("a language server over maxMemoryMb restarts before its next request", async () => {
	const root = temp();
	const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
	const server: ServerDef = {
		id: "memory-fake",
		command: process.execPath,
		args: [join(import.meta.dirname, "fixtures", "fake-lsp.ts")],
		env,
		languages: [{ languageId: "fake", extensions: [".fake"], fileNames: [] }],
		rootMarkers: [],
		workspaceRootMarkers: [],
		requireRootMarker: false,
		maxConcurrentDiagnostics: 1,
	};
	const timeouts: Timeouts = { diagnosticsMs: 8000, initializeMs: 45000, requestMs: 8000, shutdownMs: 5000, workspaceRequestMs: 15000 };
	try {
		const readRss = async () => 2 * 1024;
		const first = await clientFor(server, root, timeouts, 10, 1, readRss);
		const firstPid = first.pid;
		assert.ok(firstPid);
		const entry = [...instances.values()].find((instance) => instance.def.id === "memory-fake" && instance.root === root);
		assert.ok(entry);
		entry.memoryCheckedAt = 0;
		const second = await clientFor(server, root, timeouts, 10, 1, readRss);
		assert.ok(second.pid);
		assert.notEqual(second.pid, firstPid);
	} finally {
		await stopInstances("memory-fake");
	}
});
