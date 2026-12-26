// What a review covers: bun period.ts [<section>...]
// After it: bun period.ts done <until> <section>...
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SECTIONS = ["harness", "odd-behaviour", "decisions", "facts", "leftovers"];
/** How far a section's first review looks back. */
const FIRST_DAYS = 7;
const file = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "reviews.jsonl");

const args = process.argv.slice(2);
const until = args[0] === "done" ? args[1] : undefined;
const named = args.slice(args[0] === "done" ? 2 : 0);
const unknown = named.filter((name) => !SECTIONS.includes(name));
if (unknown.length > 0 || (args[0] === "done" && (Number.isNaN(Date.parse(until ?? "")) || named.length === 0))) {
	console.error(`usage: bun period.ts [<section>...] | done <until> <section>...\nThe sections are ${SECTIONS.join(", ")}.`);
	process.exit(2);
}
if (until) appendFileSync(file, `${JSON.stringify({ until, sections: named })}\n`);
else {
	const reviews = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { until: string; sections: string[] }) : [];
	console.log(`until ${new Date().toISOString()}`);
	for (const section of named.length > 0 ? named : SECTIONS) {
		const last = reviews.findLast(({ sections }) => sections.includes(section));
		console.log(`${section} since ${last?.until ?? `${new Date(Date.now() - FIRST_DAYS * 86_400_000).toISOString()} (its first review)`}`);
	}
}
