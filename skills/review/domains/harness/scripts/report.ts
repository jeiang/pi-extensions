// The default report over a corpus from extract.ts: bun report.ts <corpus.jsonl> [--split <ISO date>]
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { commandHints, type Rule, SKILLS } from "../../../../../extensions/hints/rules.ts";
import { type Call, loadCorpus, modelLabel, type Nested, type Session, weekOf } from "../../../scripts/corpus.ts";

const args = process.argv.slice(2);
const file = args[0];
if (!file || file.startsWith("--")) {
	console.error("usage: bun report.ts <corpus.jsonl> [--split <ISO date>]");
	process.exit(2);
}
const splitAt = args.includes("--split") ? Date.parse(args[args.indexOf("--split") + 1] ?? "") : Number.NaN;
if (args.includes("--split") && Number.isNaN(splitAt)) {
	console.error("--split needs an ISO deployment date");
	process.exit(2);
}
const sessions = loadCorpus(file).filter((session) => session.start);

/** Every tool the rules know a replacement for, so a rate means the same in every session. */
const TOOLS = new Set(["run", "sleep", "job", "read", "read_text", "grep", "find", "ls", "write", "replace", "github", "nix", "transfer", "browser", "lsp"]);
const RULES: Rule[] = ["multi", "cwd", "pipe", "stderr", "exit", "wait", "fs", "gh", "covered", "forward"];

const count = <T>(items: T[], key: (item: T) => string) => {
	const counts = new Map<string, number>();
	for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
	return [...counts].sort((a, b) => b[1] - a[1]);
};
const sum = <T>(items: T[], value: (item: T) => number) => items.reduce((total, item) => total + value(item), 0);
const percent = (part: number, whole: number) => (whole ? `${Math.round((100 * part) / whole)}%` : "-");
const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`;
const flat = (text: string, limit: number) => text.replace(/\s+/g, " ").trim().slice(0, limit);
const table = (rows: (string | number)[][]) => {
	const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => String(row[column] ?? "").length)));
	return rows.map((row) => row.map((cell, column) => (column === 0 ? String(cell).padEnd(widths[column]!) : String(cell).padStart(widths[column]!))).join("  ")).join("\n");
};
const section = (title: string, body: string) => console.log(`\n## ${title}\n${body}`);
const parse = (json: string): Record<string, unknown> => {
	try {
		return JSON.parse(json) as Record<string, unknown>;
	} catch {
		// Arguments past the extractor's limit are cut mid-JSON.
		return {};
	}
};

const calls = sessions.flatMap((session) => session.calls.map((call) => ({ session, call })));
const nested = calls.flatMap(({ session, call }) => call.nested.map((made) => ({ session, call, made })));
const weeks = [...new Set(calls.map(({ call }) => weekOf(call.ts)))].sort();

section(
	"Corpus",
	[
		`${sessions.filter((session) => session.kind === "main").length} main sessions, ${sessions.filter((session) => session.kind === "sub").length} subagent sessions, ${new Set(sessions.map((session) => session.project)).size} projects, ${sessions.map((session) => session.start).sort()[0]?.slice(0, 10)} to ${sessions.map((session) => session.end).sort().at(-1)?.slice(0, 10)}`,
		`calls by the model: ${count(calls, ({ call }) => call.name).slice(0, 12).map(([name, n]) => `${name} ${n}`).join(", ")}`,
		`calls by scripts: ${count(nested, ({ made }) => made.name).slice(0, 14).map(([name, n]) => `${name} ${n}`).join(", ")}`,
		`sessions by project: ${count(sessions.filter((session) => session.kind === "main"), (session) => session.project).slice(0, 8).map(([name, n]) => `${name.replace(/^--|--$/g, "").split("-").slice(-2).join("-")} ${n}`).join(", ")}`,
	].join("\n"),
);

// Habits: every command a script ran, through the rules the hints extension applies.
const SHELLS = new Set(["run", "bash", "ssh"]);
const commands = nested
	.filter(({ made }) => SHELLS.has(made.name))
	.map(({ session, call, made }) => {
		const input = parse(made.args);
		const command = typeof input.command === "string" ? input.command : "";
		return { week: weekOf(call.ts), at: Date.parse(call.ts), model: modelLabel(session, call.model), rules: new Set(commandHints(command, { host: typeof input.host === "string" ? input.host : undefined, tools: TOOLS }).map((hint) => hint.rule)) };
	});
const busy = count(commands, (command) => command.model).filter(([, n]) => n >= 100).map(([model]) => model);
section(
	"Commands that earn a hint, by model and week (hinted / commands)",
	table([
		["model", ...weeks, "all"],
		...busy.map((model) => {
			const own = commands.filter((command) => command.model === model);
			const cell = (rows: typeof own) => (rows.length ? `${percent(rows.filter((row) => row.rules.size > 0).length, rows.length)} of ${rows.length}` : "-");
			return [model, ...weeks.map((week) => cell(own.filter((command) => command.week === week))), cell(own)];
		}),
	]),
);
section(
	"Commands by rule and week",
	table([["rule", ...weeks, "all"], ...RULES.map((rule) => [rule, ...weeks.map((week) => commands.filter((command) => command.week === week && command.rules.has(rule)).length), commands.filter((command) => command.rules.has(rule)).length]), ["commands", ...weeks.map((week) => commands.filter((command) => command.week === week).length), commands.length]]),
);
if (!Number.isNaN(splitAt)) {
	const row = (model: string, when: string, rows: typeof commands) => [model, when, rows.length, percent(rows.filter((command) => command.rules.size > 0).length, rows.length), ...RULES.map((rule) => percent(rows.filter((command) => command.rules.has(rule)).length, rows.length))];
	section(
		`Before and after ${new Date(splitAt).toISOString().slice(0, 10)}: share of each model's commands that earn a hint, and by rule`,
		table([
			["model", "when", "commands", "hinted", ...RULES],
			...busy.flatMap((model) => {
				const own = commands.filter((command) => command.model === model);
				return [row(model, "before", own.filter((command) => command.at < splitAt)), row("", "after", own.filter((command) => command.at >= splitAt))];
			}),
		]),
	);
}

// Script failures, by what the error line says.
const CLASSES: [string, RegExp][] = [
	["deadline", /^Script timed out/],
	["syntax error", /^SyntaxError(?![\s\S]*at parse \(native\))/],
	["output is not JSON", /^SyntaxError/],
	["name from another script, or a tool or Node API called as a global", /^ReferenceError: .* is not defined/],
	["helper name redeclared", /^ReferenceError: .* is not initialized/],
	["tool that does not exist", /^TypeError: tools\.\S+ does not exist/],
	["result read in the wrong shape", /^TypeError/],
	["path not found", /Path not found|ENOENT|No directory /],
	["command failed under check", /^Error: exit \d+/],
	["a call rejected and the script did not catch it", /^Error: /],
];
const failures = calls
	.filter(({ call }) => call.name === "codemode" && call.failed)
	.map(({ session, call }) => {
		const error = /Script error:\n([\s\S]*)/.exec(call.out)?.[1] ?? call.out;
		return { call, model: modelLabel(session, call.model), error, kind: CLASSES.find(([, pattern]) => pattern.test(error))?.[0] ?? "other" };
	});
const scripts = calls.filter(({ call }) => call.name === "codemode");
section(
	`Script failures: ${failures.length} of ${scripts.length} scripts (${percent(failures.length, scripts.length)})`,
	table([
		["class", ...weeks, "all", "most by", "example"],
		...count(failures, (failure) => failure.kind).map(([kind, n]) => {
			const own = failures.filter((failure) => failure.kind === kind);
			return [kind, ...weeks.map((week) => own.filter((failure) => weekOf(failure.call.ts) === week).length), n, count(own, (failure) => failure.model)[0]?.join(" ") ?? "", flat(own[0]?.error ?? "", 90)];
		}),
	]),
);

// Tool errors: what each tool said when a script's call failed.
const shape = (error: string) =>
	error
		.replace(/\x1b\[[0-9;]*m/g, "")
		.replace(/(\/|~\/)[\w@.~+-]+(\/[\w@.~+%-]+)*/g, "<path>")
		.replace(/[0-9a-f]{7,}/g, "<hex>")
		.replace(/\d+/g, "N")
		.replace(/'[^']{0,160}'|"[^"]{0,160}"|`[^`]{0,160}`/g, "<q>")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 70);
const failed = nested.filter(({ made }) => made.status !== "ok");
section(
	"Calls by scripts that failed, by tool",
	table([
		["tool", "failed", "of", "rate", "most common error", "n"],
		...count(failed, ({ made }) => made.name)
			.slice(0, 15)
			.map(([name, n]) => {
				const total = nested.filter(({ made }) => made.name === name).length;
				const [top, times] = count(failed.filter(({ made }) => made.name === name), ({ made }) => shape(made.error ?? made.status))[0] ?? ["", 0];
				return [name, n, total, percent(n, total), top, times];
			}),
	]),
);

// Match a retry only across model turns: siblings may have been launched in parallel.
const attempts = sessions.flatMap((session) => {
	let previous = new Set<string>();
	let current = new Set<string>();
	let stamp = "";
	return session.calls.flatMap((call) => {
		if (call.ts !== stamp) {
			previous = current;
			current = new Set();
			stamp = call.ts;
		}
		const model = modelLabel(session, call.model);
		const record = (tool: string, args: string | undefined, failed: boolean, error: string, hinted?: boolean) => {
			const key = args && !/…\[\d+\]$/.test(args) ? `${tool}\0${args}` : undefined;
			const retry = key !== undefined && previous.delete(key);
			if (failed && key) current.add(key);
			const signature = failed && error ? shape(error) : undefined;
			return { session, model, tool, at: Date.parse(call.ts), failed, retry, signature, hinted };
		};
		const error = /Script error:\s*([\s\S]*)/.exec(call.out)?.[1] ?? call.out;
		return [
			...(call.completed === false ? [] : [record(`model:${call.name}`, call.code ?? call.args, call.failed, error, call.hinted)]),
			...call.nested.filter((made) => made.status !== "running" && made.status !== "?")
				.map((made) => record(`script:${made.name}`, made.args, made.status !== "ok", made.error ?? "")),
		];
	});
});

const perThousand = (failed: number, total: number) => total ? (1000 * failed / total).toFixed(1) : "-";
const rates: (string | number)[][] = [["caller:tool", "when", "calls", "failed", "/1k", "sessions", "projects", "retries", "recovered", "recurring"]];
for (const [tool, group] of [...Map.groupBy(attempts, (a) => a.tool)].sort(([a], [b]) => a.localeCompare(b))) {
	const before = group.filter((a) => a.at < splitAt);
	const seen = new Set(before.flatMap((a) => a.signature ? [a.signature] : []));
	const row = (when: string, rows: typeof group) => {
		const errors = rows.filter((a) => a.failed);
		const retries = rows.filter((a) => a.retry);
		rates.push([tool, when, rows.length, errors.length, perThousand(errors.length, rows.length),
			new Set(errors.map((a) => a.session.file)).size, new Set(errors.map((a) => a.session.project)).size,
			retries.length, retries.filter((a) => !a.failed).length,
			when === "after" ? errors.filter((a) => a.signature && seen.has(a.signature)).length : "-"]);
	};
	if (Number.isNaN(splitAt)) row("all", group);
	else {
		row("before", before);
		row("after", group.filter((a) => a.at >= splitAt));
	}
}
section("Tool failures per 1,000 calls, affected sessions/projects and exact next-turn retries", table(rates));

section("Tool usage and observed hint rates by model", table([
	["model", "calls", "failed/1k", "hinted", "of", "rate", "most used (caller:tool calls)"],
	...[...Map.groupBy(attempts, (a) => a.model)].map(([model, own]) => {
		const observed = own.filter((a) => a.hinted !== undefined);
		const hinted = observed.filter((a) => a.hinted).length;
		const popular = count(own, (a) => a.tool).slice(0, 10).map(([tool, n]) => `${tool} ${n}`).join(", ");
		return [model, own.length, perThousand(own.filter((a) => a.failed).length, own.length), hinted, observed.length, percent(hinted, observed.length), popular];
	}),
]));

section("Codemode worker contention", table([
	["request", "scripts", "timed out waiting", "capacity refusals", "sessions", "projects"],
	...["foreground", "background"].map((name) => {
		const own = scripts.filter(({ call }) => /^\/\/ @background\b/.test(call.code ?? "") === (name === "background"));
		const blocked = own.filter(({ call }) => call.failed && /No codemode worker became free|waiting for a free codemode worker|Background script capacity reached/.test(call.out));
		const refused = blocked.filter(({ call }) => call.out.includes("Background script capacity reached")).length;
		return [name, own.length, blocked.length - refused, refused, new Set(blocked.map((a) => a.session.file)).size, new Set(blocked.map((a) => a.session.project)).size];
	}),
]));

// Skills: who loaded each installed one, and the sessions that edited its files without it.
const installed = [join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "skills"), join(homedir(), ".agents", "skills")]
	.flatMap((dir) => (existsSync(dir) ? readdirSync(dir).filter((name) => existsSync(join(dir, name, "SKILL.md"))) : []));
const loads = [...new Set([...installed, ...sessions.flatMap((session) => session.skills.map((load) => load.name))])].map((name) => {
	const own = sessions.filter((session) => session.skills.some((load) => load.name === name));
	const main = own.filter((session) => session.kind === "main");
	const files = SKILLS.find(([, skill]) => skill === name)?.[0];
	const edited = files && sessions.filter((session) => session.kind === "main" && session.edited.some((path) => files.test(path)));
	return {
		name: installed.includes(name) ? name : `${name} (not installed)`,
		main: main.length,
		typed: main.filter((session) => session.skills.some((load) => load.name === name && load.by === "user")).length,
		sub: own.length - main.length,
		last: own.flatMap((session) => session.skills.filter((load) => load.name === name).map((load) => load.ts.slice(0, 10))).sort().at(-1) ?? "never",
		edited: edited ? edited.length : "-",
		without: edited ? edited.filter((session) => !own.includes(session)).length : "-",
	};
});
section(
	"Skill loads, in sessions",
	table([["skill", "main", "typed", "subagent", "last", "edited its files", "without it"], ...loads.sort((a, b) => b.main - a.main || b.sub - a.sub || a.name.localeCompare(b.name)).map((row) => Object.values(row))]),
);

// Waits: where the wall time of scripts went.
const waitOf = (made: Nested): string | undefined => {
	const input = parse(made.args);
	if (made.name === "sleep") return "sleep";
	if (made.name === "github" && /^ship$|_watch$/.test(String(input.op))) return `github ${String(input.op)}`;
	if (made.name === "job" && input.action === "wait") return "job wait";
	if (made.name === "subagent") return "subagent";
	if (made.name === "questionnaire") return "questionnaire";
	return undefined;
};
const waits = nested.flatMap(({ made }) => {
	const kind = waitOf(made);
	return kind ? [{ kind, ms: made.ms }] : [];
});
const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1] ?? 0;
section(
	"Waits inside scripts",
	[
		table([["wait", "calls", "total", "median", "over 5 min"], ...count(waits, (wait) => wait.kind).map(([kind, n]) => {
			const own = waits.filter((wait) => wait.kind === kind).map((wait) => wait.ms);
			return [kind, n, minutes(sum(own, (ms) => ms)), `${Math.round(median(own) / 1000)} s`, own.filter((ms) => ms > 300_000).length];
		})]),
		`scripts killed at their deadline: ${failures.filter((failure) => failure.kind === "deadline").length}`,
	].join("\n"),
);

// Cost, and the cache written twice.
const uses = sessions.flatMap((session) => Object.entries(session.models).map(([model, use]) => ({ model: modelLabel(session, model), use })));
const rewrites = sessions.flatMap((session) => session.rewrites);
section(
	`Cost at list price: $${sum(uses, ({ use }) => use.cost).toFixed(2)}`,
	[
		table([
			["model", "requests", "cost", "cache writes", "input M", "cached M", "output M"],
			...count(uses, ({ model }) => model)
				.map(([model]) => {
					const own = uses.filter((use) => use.model === model).map(({ use }) => use);
					return { model, own, cost: sum(own, (use) => use.cost) };
				})
				.sort((a, b) => b.cost - a.cost)
				.slice(0, 12)
				.map(({ model, own, cost }) => [model, sum(own, (use) => use.requests), `$${cost.toFixed(2)}`, `$${sum(own, (use) => use.cacheWriteCost).toFixed(2)}`, (sum(own, (use) => use.input) / 1e6).toFixed(1), (sum(own, (use) => use.cacheRead) / 1e6).toFixed(1), (sum(own, (use) => use.output) / 1e6).toFixed(1)]),
		]),
		`\nRequests that wrote the whole context to the cache again: ${rewrites.length}, ${(sum(rewrites, (rewrite) => rewrite.tokens) / 1e6).toFixed(1)}M tokens, $${sum(rewrites, (rewrite) => rewrite.cost).toFixed(2)}`,
		table([["after", "requests", "tokens M", "cost"], ...count(rewrites, (rewrite) => rewrite.why.replace(/\[.*/, "")).map(([why, n]) => {
			const own = rewrites.filter((rewrite) => rewrite.why.replace(/\[.*/, "") === why);
			return [why, n, (sum(own, (rewrite) => rewrite.tokens) / 1e6).toFixed(1), `$${sum(own, (rewrite) => rewrite.cost).toFixed(2)}`];
		})]),
	].join("\n"),
);
const providerErrors = sessions.flatMap((session) => session.errors);
section("Provider errors", table([["error", "n"], ...count(providerErrors, (error) => `${error.model.replace(/^.*\//, "")}: ${shape(error.text)}`).slice(0, 10)]));

// What the user had to type that the harness could have made unnecessary.
const ASKS: [string, RegExp][] = [
	["ship: pull request, merge, bump, deploy", /\b(pull request|pr|merge|ship|bump|deploy|rebuild)\b/i],
	["continue after a stop", /^(continue|go on|keep going|proceed|carry on|resume|try again)\b/i],
	["bare approval", /^(y|yes|yep|ok|okay|sure|approved?|lgtm|do it|go ahead|sounds good|go)\b[\s.!]*$/i],
	["no subagents", /\b(no|not|don'?t|without|stop)\b.{0,24}\bsub-?agents?\b/i],
	["status", /^(status|where are we|what'?s left|how far|progress)\b/i],
	["questionnaire", /\bquestionnaire\b/i],
	["numbered answers", /^\s*1[.):]\s/],
];
const typed = sessions.filter((session) => session.kind === "main").flatMap((session) => session.users).filter((user) => user.text.length < 400 && !user.text.startsWith("<"));
section(
	`Short user messages (${typed.length}), by what they ask`,
	table([["ask", ...weeks, "all", "example"], ...ASKS.map(([name, pattern]) => {
		const own = typed.filter((user) => pattern.test(user.text.trim()));
		return [name, ...weeks.map((week) => own.filter((user) => weekOf(user.ts) === week).length), own.length, flat(own[0]?.text ?? "", 70)];
	})]),
);
