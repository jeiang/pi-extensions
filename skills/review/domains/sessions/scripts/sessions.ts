// Summarize sessions-tool calls and claims: bun sessions.ts <corpus.jsonl>
import { loadCorpus } from "../../../scripts/corpus.ts";

const file = process.argv[2];
if (!file || file.startsWith("--")) {
	console.error("usage: bun sessions.ts <corpus.jsonl>");
	process.exit(2);
}
const ops = new Map<string, { calls: number; sessions: Set<string> }>();
const claims = new Map<string, number>();
const projects = new Map<string, number>();
for (const session of loadCorpus(file)) {
	for (const call of session.calls) {
		const calls = [...(call.name === "sessions" ? [{ name: call.name, args: call.args }] : []), ...call.nested.filter((n) => n.name === "sessions").map((n) => ({ name: n.name, args: n.args }))];
		for (const one of calls) {
			let op = "unknown";
			let claim: string | undefined;
			try {
				const a = JSON.parse(one.args || "{}");
				op = a.op || a.operation || "unknown";
				if (typeof a.claim === "string") claim = a.claim;
			} catch {}
			let row = ops.get(op);
			if (!row) ops.set(op, (row = { calls: 0, sessions: new Set() }));
			row.calls++; row.sessions.add(session.file);
			if (claim) {
				const kind = claim.includes(":") ? claim.slice(0, claim.indexOf(":")) : claim;
				claims.set(kind, (claims.get(kind) || 0) + 1);
			}
		}
	}
	projects.set(session.project, (projects.get(session.project) || 0) + 1);
}
console.log("sessions tool ops (op, calls, sessions)");
for (const [op, row] of [...ops.entries()].sort((a, b) => b[1].calls - a[1].calls)) console.log(`${op}\t${row.calls}\t${row.sessions.size}`);
console.log("\nclaims by kind");
for (const [kind, count] of [...claims.entries()].sort((a, b) => b[1] - a[1])) console.log(`${kind}\t${count}`);
