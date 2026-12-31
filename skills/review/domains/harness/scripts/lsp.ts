// Summarize automatic LSP diagnostics usage from lsp-usage.jsonl: bun lsp.ts [--since <ISO date>]
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const since = args.includes("--since") ? Date.parse(args[args.indexOf("--since") + 1] ?? "") : Number.NaN;
const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const file = join(agentDir, "lsp-usage.jsonl");
if (!existsSync(file)) {
	console.log("No lsp-usage.jsonl yet.");
	process.exit(0);
}
const totals = { entries: 0, sessions: new Set<string>(), files: 0, findings: 0, timeouts: 0, unavailable: 0 };
const triggers = new Map<string, number>(), servers = new Map<string, number>(), days = new Map<string, number>();
for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
	let e: { at?: number; session?: string; trigger?: string; files?: number; findings?: number; timeouts?: number; unavailable?: number; servers?: string[] };
	try { e = JSON.parse(line); } catch { continue; }
	if (Number.isFinite(since) && (e.at ?? 0) < since) continue;
	totals.entries++; if (e.session) totals.sessions.add(e.session);
	totals.files += e.files ?? 0; totals.findings += e.findings ?? 0; totals.timeouts += e.timeouts ?? 0; totals.unavailable += e.unavailable ?? 0;
	if (e.trigger) triggers.set(e.trigger, (triggers.get(e.trigger) || 0) + 1);
	for (const s of e.servers ?? []) servers.set(s, (servers.get(s) || 0) + 1);
	const day = new Date(e.at ?? 0).toISOString().slice(0, 10); days.set(day, (days.get(day) || 0) + 1);
}
console.log(`entries ${totals.entries}, sessions ${totals.sessions.size}, files ${totals.files}, findings ${totals.findings}, timeouts ${totals.timeouts}, unavailable ${totals.unavailable}`);
console.log("triggers:", [...triggers.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(" "));
console.log("servers:", [...servers.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(" "));
console.log("days:", [...days.entries()].sort().slice(-14).map(([k, v]) => `${k}=${v}`).join(" "));
