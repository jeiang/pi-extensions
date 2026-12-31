// Summarize model usage, cost, errors, and failed tools: bun models.ts <corpus.jsonl> [--split <ISO date>]
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadCorpus, modelLabel } from "../../../scripts/corpus.ts";

const args = process.argv.slice(2);
const file = args[0];
if (!file || file.startsWith("--")) {
	console.error("usage: bun models.ts <corpus.jsonl> [--split <ISO date>]");
	process.exit(2);
}
const split = args.includes("--split") ? Date.parse(args[args.indexOf("--split") + 1] ?? "") : Number.NaN;
const rows = new Map<string, { requests: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; errors: number; failed: number }>();
const bump = (label: string) => {
	let row = rows.get(label);
	if (!row) rows.set(label, (row = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, errors: 0, failed: 0 }));
	return row;
};
for (const session of loadCorpus(file)) {
	if (Number.isFinite(split) && Date.parse(session.start) > split) continue;
	for (const [model, use] of Object.entries(session.models)) {
		const row = bump(modelLabel(session, model));
		row.requests += use.requests;
		row.input += use.input;
		row.output += use.output;
		row.cacheRead += use.cacheRead;
		row.cacheWrite += use.cacheWrite;
		row.cost += use.cost;
	}
	for (const error of session.errors) bump(modelLabel(session, error.model)).errors++;
	for (const call of session.calls) {
		const row = bump(modelLabel(session, call.model));
		if (call.failed) row.failed++;
	}
}
const fmt = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1000)}k` : String(n);
console.log("model\trequests\tinput\toutput\tcache-read\tcache-write\tcost\terrors\tfailed-calls");
for (const [label, row] of [...rows.entries()].sort((a, b) => b[1].cost - a[1].cost)) {
	console.log([label, row.requests, fmt(row.input), fmt(row.output), fmt(row.cacheRead), fmt(row.cacheWrite), `$${row.cost.toFixed(2)}`, row.errors, row.failed].join("\t"));
}
const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const agentsDir = join(agentDir, "agents");
if (existsSync(agentsDir)) {
	console.log("\nagent models");
	for (const name of readdirSync(agentsDir).filter((f) => f.endsWith(".md")).sort()) {
		const text = readFileSync(join(agentsDir, name), "utf8");
		const lines = text.split("\n").filter((line) => /^(model|light|strong|budget):/.test(line));
		console.log(`${name}: ${lines.join("; ")}`);
	}
}
