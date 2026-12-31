// What a review covers: bun period.ts [--here|--project <dir>] [<section>...]
// After it: bun period.ts done <until> [--here|--project <dir>] <section>...
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir } from "../../../extensions/workspace/agent.ts";
import { scopeOf } from "./scope.ts";

const SECTIONS = ["harness", "odd-behaviour", "decisions", "facts", "leftovers"];
/** How far a section's first review looks back. */
const FIRST_DAYS = 7;
const file = join(agentDir(), "reviews.jsonl");

const usage: () => never = () => {
	console.error(`usage: bun period.ts [--here|--project <dir>] [<section>...] | done <until> [--here|--project <dir>] <section>...\nThe sections are ${SECTIONS.join(", ")}.`);
	process.exit(2);
};
const args = process.argv.slice(2);
const done = args[0] === "done";
const { root: scope, rest } = scopeOf(done ? args.slice(1) : args, usage);
const until = done ? rest[0] : undefined;
const named = rest.slice(done ? 1 : 0);
const unknown = named.filter((name) => !SECTIONS.includes(name));
if (unknown.length > 0 || (done && (Number.isNaN(Date.parse(until ?? "")) || named.length === 0))) usage();

interface Review {
	until: string;
	sections: string[];
	/** The project a scoped review covered; a full review has none. */
	project?: string;
}
/** A full review covers every project; a project review also covers that project. */
const covers = ({ project }: Review) => (scope === undefined ? !project : !project || project === scope);

if (until) appendFileSync(file, `${JSON.stringify({ until, sections: named, ...(scope ? { project: scope } : {}) })}\n`);
else {
	const reviews = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Review) : [];
	console.log(`until ${new Date().toISOString()}${scope ? `\nscope ${scope}` : ""}`);
	for (const section of named.length > 0 ? named : SECTIONS) {
		const last = reviews.findLast((review) => review.sections.includes(section) && covers(review));
		console.log(`${section} since ${last?.until ?? `${new Date(Date.now() - FIRST_DAYS * 86_400_000).toISOString()} (its first review)`}`);
	}
}
