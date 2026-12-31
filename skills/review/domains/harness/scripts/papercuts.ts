// Lists the open papercut reports, or closes some:
//   bun papercuts.ts [--here | --project <dir>]
//   bun papercuts.ts resolve <disposition> "<fix>" <report id prefix>... [--deployed <ISO date> --evidence "<session and call>"]
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { projectRoot } from "../../../scripts/scope.ts";

interface Report {
	id: string;
	time: string;
	kind: string;
	tool?: string;
	text: string;
	model?: string;
	cwd: string;
	session?: string;
	state?: { session_id?: string; checkout?: { root?: string | null } | null };
}
interface Resolution {
	resolved: string;
	fix?: string;
	disposition?: string;
}

const DISPOSITIONS = ["fixed", "verified", "mitigated", "upstream", "misuse", "dismissed"];
const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const RESOLVED = join(dir, "papercuts-resolved.jsonl");
const read = <T>(path: string): T[] =>
	existsSync(path)
		? readFileSync(path, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as T)
		: [];
const fail = (message: string): never => {
	console.error(message);
	process.exit(2);
};

const reports = read<Report>(join(dir, "papercuts.jsonl"));
// The latest record for a report wins.
const resolutions = new Map(read<Resolution>(RESOLVED).map((record) => [record.resolved, record]));
const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		deployed: { type: "string" },
		evidence: { type: "string" },
		here: { type: "boolean" },
		project: { type: "string" },
		all: { type: "boolean" },
	},
});
const [command = "list", disposition = "", fix = "", ...prefixes] = positionals;
const scope = values.all ? undefined : values.project ? projectRoot(values.project) : values.here ? projectRoot(process.cwd()) : undefined;
const projectOf = (report: Report) => report.state?.checkout?.root || report.cwd || "";

if (command === "list") {
	const distinct = (own: Report[], of: (report: Report) => string | undefined) => new Set(own.map(of).filter(Boolean)).size;
	const own = reports.filter((report) => !resolutions.has(report.id) && (scope === undefined || (projectOf(report) !== "" && projectRoot(projectOf(report)) === scope)));
	if (scope) console.log(`# Scoped to ${scope}\n`);
	const groups = [...Map.groupBy(own, (report) => `${report.tool ?? "?"} · ${report.kind}`)]
		.map(([key, own]) => ({ key, own, sessions: distinct(own, (r) => r.state?.session_id ?? r.session), projects: distinct(own, (r) => (projectOf(r) ? projectRoot(projectOf(r)) : "")), days: distinct(own, (r) => r.time.slice(0, 10)) }))
		.sort((a, b) => b.sessions - a.sessions || b.projects - a.projects || b.own.length - a.own.length);
	for (const { key, own, sessions, projects, days } of groups) {
		console.log(`## ${key}: ${own.length} reports, ${sessions} sessions, ${projects} projects, ${days} days\n`);
		for (const { id, time, model, session, text } of own) console.log(`${id.slice(0, 8)} ${time.slice(0, 16)} ${model ?? "?"} ${session ?? "(unsaved session)"}\n${text}\n`);
	}
	const reportById = new Map(reports.map((report) => [report.id, report]));
	const inScope = (id: string) => {
		const report = reportById.get(id);
		const project = report && projectOf(report);
		return !project || projectRoot(project) === scope;
	};
	const followUp = [...resolutions.values()].filter((record) => (record.disposition === "fixed" || record.disposition === "mitigated") && (scope === undefined || inScope(record.resolved)));
	console.log(`## To verify in later sessions: ${followUp.length}\n`);
	for (const record of followUp) console.log(`${record.resolved.slice(0, 8)} ${record.disposition}: ${record.fix ?? "?"}`);
} else if (command === "resolve") {
	if (!DISPOSITIONS.includes(disposition)) fail(`The disposition is one of ${DISPOSITIONS.join(", ")}, not "${disposition}".`);
	if (!fix.trim() || prefixes.length === 0) fail("Give the fix or the reason, then the report ids.");
	if (disposition === "verified" && !(values.deployed && values.evidence)) fail("verified needs --deployed and --evidence.");
	if (values.deployed && Number.isNaN(Date.parse(values.deployed))) fail(`--deployed takes an ISO date, not "${values.deployed}".`);
	const ids = prefixes.map((prefix) => {
		const found = reports.filter((report) => report.id.startsWith(prefix));
		return found.length === 1 ? found[0]!.id : fail(`${prefix} names ${found.length} reports; nothing was written.`);
	});
	const extra = { ...(values.deployed ? { deployedAt: values.deployed } : {}), ...(values.evidence ? { evidence: values.evidence } : {}) };
	const time = new Date().toISOString();
	appendFileSync(RESOLVED, ids.map((resolved) => `${JSON.stringify({ resolved, time, fix, disposition, ...extra })}\n`).join(""));
	console.log(`${ids.length} closed as ${disposition}.`);
} else fail(`Unknown command ${command}: list, or resolve.`);
