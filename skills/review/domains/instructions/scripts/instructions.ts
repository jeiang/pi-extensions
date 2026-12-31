// Summarize skill loads, edited agent docs, and failed tools: bun instructions.ts <corpus.jsonl>
import { loadCorpus } from "../../../scripts/corpus.ts";

const file = process.argv[2];
if (!file || file.startsWith("--")) {
	console.error("usage: bun instructions.ts <corpus.jsonl>");
	process.exit(2);
}
const skills = new Map<string, { agent: number; user: number; sessions: Set<string> }>();
const failed = new Map<string, { calls: number; sessions: Set<string> }>();
const editedDocs = new Set<string>();
for (const session of loadCorpus(file)) {
	for (const skill of session.skills) {
		let row = skills.get(skill.name);
		if (!row) skills.set(skill.name, (row = { agent: 0, user: 0, sessions: new Set() }));
		row[skill.by]++;
		row.sessions.add(session.file);
	}
	if (session.edited.some((path) => /(^|\/)(AGENTS|CLAUDE|SKILL)\.md$/.test(path)) && !session.skills.some((skill) => skill.name === "writing-for-agents")) editedDocs.add(session.file);
	for (const call of session.calls) if (call.failed) {
		let row = failed.get(call.name);
		if (!row) failed.set(call.name, (row = { calls: 0, sessions: new Set() }));
		row.calls++; row.sessions.add(session.file);
	}
}
console.log("skill loads (name, agent, user, sessions)");
for (const [name, row] of [...skills.entries()].sort((a, b) => (b[1].agent + b[1].user) - (a[1].agent + a[1].user))) console.log(`${name}\t${row.agent}\t${row.user}\t${row.sessions.size}`);
console.log(`sessions editing agent docs without writing-for-agents: ${editedDocs.size}`);
for (const file of [...editedDocs].slice(0, 20)) console.log(`  ${file}`);
console.log("\nfailed calls by tool (tool, calls, sessions)");
for (const [name, row] of [...failed.entries()].sort((a, b) => b[1].calls - a[1].calls).slice(0, 25)) console.log(`${name}\t${row.calls}\t${row.sessions.size}`);
