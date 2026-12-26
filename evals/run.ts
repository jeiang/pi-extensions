/**
 * Runs tasks taken from merged pull requests with this checkout's harness, with a bare pi, or without one extension,
 * and checks each result with that pull request's own tests.
 *
 *   bun evals/run.ts verify [task…]   the tests of each task fail before its pull request and pass after it
 *   bun evals/run.ts run <task…|all> [--arm harness|bare|without:<extension>]… [--model provider/model:level]… [--runs 1] [--jobs 2]
 *   bun evals/run.ts report
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { appendFileSync, constants, cpSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { costBreakdown, type Totals } from "../extensions/footer/cost.ts";
import { applyEnv, resolveDevshell } from "../extensions/workspace/devshell.ts";

interface Task {
	repo: string;
	/** The commit the pull request landed as; its first parent is where the run starts. */
	solution: string;
	prompt: string;
	/** Makes a fresh checkout ready to test. */
	prepare: string;
	check: string;
	/** Files of the solution that the check needs. */
	tests: string[];
}

interface Result {
	at: string;
	task: string;
	arm: string;
	model: string;
	pass: boolean;
	/** Stopped by the time limit. */
	timedOut: boolean;
	minutes: number;
	turns: number;
	errors: number;
	usage: Totals;
	/** The part of the cost that checks and subagents had. */
	nested: number;
	/** Tokens of the first request: the prompt and the tools. */
	prompt: number;
	added: number;
	removed: number;
	/** The run looked at GitHub, where the solution is public. */
	peeked: boolean;
	dir: string;
}

const HARNESS = resolve(import.meta.dirname, "..");
const USER = join(homedir(), ".pi", "agent");
const ROOT = join(homedir(), ".cache", "pi-evals");
const RESULTS = join(ROOT, "results.jsonl");
const LIMIT_MS = 45 * 60_000;
/** What an agent directory shares with the user's own; auth.json is refreshed in place, so a link keeps one login. */
const BARE = ["auth.json", "models-store.json"];
const SHARED = ["check.json", "loadout.json", "subagent.json", "guards.json", "web-search.json", "skills", "prompts"];

const tasks = JSON.parse(readFileSync(join(HARNESS, "evals", "tasks.json"), "utf8")) as Record<string, Task>;
const exec = promisify(execFile);
const git = async (dir: string, ...args: string[]) => (await exec("git", ["-C", dir, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout.trim();

const ended = (child: ChildProcess) => new Promise<number | null>((done, fail) => child.once("error", fail).once("close", done));

/** Runs `command` in the devshell of `dir`, with its output in `log`. */
async function shell(dir: string, command: string, log: string): Promise<boolean> {
	const env = applyEnv(process.env, await resolveDevshell(dir));
	const out = createWriteStream(log);
	const child = spawn("bash", ["-c", command], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
	child.stdout.pipe(out, { end: false });
	child.stderr.pipe(out, { end: false });
	const code = await ended(child);
	out.end();
	return code === 0;
}

/** A prepared checkout of a task before or after its pull request, made once. */
async function checkout(name: string, at: "before" | "after"): Promise<string> {
	const task = tasks[name];
	if (!task) throw new Error(`No task ${name}. There are: ${Object.keys(tasks).join(", ")}`);
	const dir = join(ROOT, name, at);
	if (existsSync(`${dir}.ready`)) return dir;
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	await git(dir, "init", "--quiet", "--initial-branch=main");
	// The history ends at the start, so that a run cannot find the solution in it.
	const [commit] = (await exec("gh", ["api", `repos/jeiang/${task.repo}/commits/${task.solution}`, "--jq", ".parents[0].sha"])).stdout.trim().split("\n");
	await git(dir, "fetch", "--quiet", "--no-tags", `https://github.com/jeiang/${task.repo}`, at === "after" ? task.solution : commit!);
	await git(dir, "reset", "--quiet", "--hard", "FETCH_HEAD");
	if (!(await shell(dir, task.prepare, `${dir}.log`))) throw new Error(`${task.prepare} failed; see ${dir}.log`);
	writeFileSync(`${dir}.ready`, "");
	return dir;
}

async function check(name: string, dir: string, log: string): Promise<boolean> {
	const { tests, prepare, check } = tasks[name]!;
	const after = await checkout(name, "after");
	for (const file of tests) cpSync(join(after, file), join(dir, file));
	return shell(dir, `${prepare} && ${check}`, log);
}

/** A copy that shares its disk blocks with `from` where the file system can. */
const copy = (from: string, to: string) => cp(from, to, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });

/** An agent directory of its own, so a run neither reads nor writes the user's sessions, reports, and settings. */
function agentDir(dir: string, arm: string) {
	mkdirSync(join(dir, "extensions"), { recursive: true });
	const link = (from: string, to: string) => existsSync(from) && symlinkSync(realpathSync(from), join(dir, to));
	const settings = JSON.parse(readFileSync(join(USER, "settings.json"), "utf8")) as Record<string, unknown>;
	for (const name of BARE) link(join(USER, name), name);
	if (arm === "bare") return writeFileSync(join(dir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: settings.httpIdleTimeoutMs }));
	writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
	for (const name of SHARED) link(join(USER, name), name);
	link(join(HARNESS, "prompts", "AGENTS.md"), "AGENTS.md");
	link(join(HARNESS, "agents"), "agents");
	const own = readdirSync(join(HARNESS, "extensions"));
	for (const name of own) if (arm !== `without:${name}`) link(join(HARNESS, "extensions", name), join("extensions", name));
	for (const name of readdirSync(join(USER, "extensions"))) if (!own.includes(name)) link(join(USER, "extensions", name), join("extensions", name));
}

/** The tree the run left its work in: the harness makes a worktree of its own. */
async function finalTree(repo: string, base: string): Promise<{ dir: string; added: number; removed: number }> {
	const dirs = (await git(repo, "worktree", "list", "--porcelain")).split("\n").flatMap((line) => (line.startsWith("worktree ") ? [line.slice("worktree ".length)] : []));
	const trees = await Promise.all(
		dirs.map(async (dir) => {
			await git(dir, "add", "--all", "--intent-to-add");
			const counts = (await git(dir, "diff", "--numstat", base)).split("\n").map((line) => line.split("\t").map(Number));
			const sum = (column: number) => counts.reduce((total, row) => total + (row[column] || 0), 0);
			return { dir, added: sum(0), removed: sum(1) };
		}),
	);
	return trees.reduce((most, tree) => (tree.added + tree.removed > most.added + most.removed ? tree : most));
}

async function runTask(name: string, arm: string, model: string, commit: string): Promise<Result> {
	const label = arm === "bare" ? arm : `${arm.replace("without:", "harness-")}@${commit}`;
	const at = new Date().toISOString();
	const dir = join(ROOT, "runs", `${name}_${label}_${model.replace(/[/:]/g, "-")}_${at.replace(/[:.]/g, "-")}`);
	const [repo, sessions] = [join(dir, "repo"), join(dir, "sessions")];
	mkdirSync(sessions, { recursive: true });
	await copy(await checkout(name, "before"), repo);
	const base = await git(repo, "rev-parse", "HEAD");
	agentDir(join(dir, "agent"), arm);

	const env = applyEnv(process.env, await resolveDevshell(repo));
	// What the session that started this set for its own children.
	for (const key of Object.keys(env)) if (/^(PI_(SUBAGENT|CODING_AGENT)|REX_|TMUX)/.test(key)) delete env[key];
	const started = Date.now();
	const child = spawn("pi", ["-p", "--session-dir", sessions, "--model", model, tasks[name]!.prompt], { cwd: repo, env: { ...env, PI_CODING_AGENT_DIR: join(dir, "agent") }, stdio: ["ignore", "pipe", "pipe"] });
	const out = createWriteStream(join(dir, "output.txt"));
	child.stdout.pipe(out, { end: false });
	child.stderr.pipe(out, { end: false });
	let timedOut = false;
	const limit = setTimeout(() => {
		timedOut = true;
		child.kill();
	}, LIMIT_MS);
	await ended(child);
	clearTimeout(limit);
	out.end();
	const minutes = (Date.now() - started) / 60_000;

	const tree = await finalTree(repo, base);
	writeFileSync(join(dir, "diff.patch"), await git(tree.dir, "diff", "--no-ext-diff", base));
	const pass = await check(name, tree.dir, join(dir, "check.log"));
	const file = readdirSync(sessions).find((entry) => entry.endsWith(".jsonl"));
	const entries = file ? readFileSync(join(sessions, file), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as SessionEntry) : [];
	const messages = entries.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
	const replies = messages.filter((message) => message.role === "assistant");
	const calls = JSON.stringify(replies.flatMap((message) => message.content.filter((part) => part.type === "toolCall")));
	const { total, sources } = costBreakdown(entries);
	const first = replies[0]?.usage;
	return {
		at, task: name, arm: label, model, pass, timedOut, minutes,
		turns: replies.length,
		errors: messages.filter((message) => message.role === "toolResult" && message.isError).length,
		usage: total,
		nested: total.cost - sources.main.cost,
		prompt: first ? first.input + first.cacheRead + first.cacheWrite : 0,
		added: tree.added, removed: tree.removed,
		peeked: /\bgh (pr|api|search|repo)\b|github\.com\/jeiang|tools\.github/.test(calls),
		dir,
	};
}

const thousands = (count: number) => `${(count / 1000).toFixed(1)}k`;
function print(rows: string[][]) {
	const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
	for (const row of rows) console.log(row.map((cell, column) => (column < 2 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!))).join("  "));
}

/** Per arm and model over all tasks, then per task. Costs are list prices. */
function report() {
	const results = existsSync(RESULTS) ? readFileSync(RESULTS, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Result) : [];
	const table = (title: string, key: (result: Result) => string) => {
		const groups = Map.groupBy(results, (result) => `${key(result)}\0${result.model} ${result.arm}`);
		const mean = (group: Result[], of: (result: Result) => number) => group.reduce((sum, result) => sum + of(result), 0) / group.length;
		print([
			[title, "arm", "passed", "cost", "nested", "prompt", "new input", "cached", "output", "turns", "errors", "minutes", "lines"],
			...[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([name, group]) => [
				...name.split("\0"),
				`${group.filter((result) => result.pass).length}/${group.length}`,
				`$${mean(group, (r) => r.usage.cost).toFixed(2)}`,
				`$${mean(group, (r) => r.nested).toFixed(2)}`,
				thousands(mean(group, (r) => r.prompt)),
				thousands(mean(group, (r) => r.usage.input + r.usage.cacheWrite)),
				thousands(mean(group, (r) => r.usage.cacheRead)),
				thousands(mean(group, (r) => r.usage.output)),
				mean(group, (r) => r.turns).toFixed(1),
				mean(group, (r) => r.errors).toFixed(1),
				mean(group, (r) => r.minutes).toFixed(1),
				`+${mean(group, (r) => r.added).toFixed(0)} -${mean(group, (r) => r.removed).toFixed(0)}`,
			]),
		]);
		console.log();
	};
	table("all tasks", () => "");
	table("task", (result) => result.task);
	const peeked = results.filter((result) => result.peeked);
	if (peeked.length > 0) console.log(`Looked at GitHub, where the solution is public:\n${peeked.map((result) => result.dir).join("\n")}`);
}

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { arm: { type: "string", multiple: true }, model: { type: "string", multiple: true }, runs: { type: "string", default: "1" }, jobs: { type: "string", default: "2" } },
});
const [command, ...names] = positionals;
const chosen = names.length === 0 || names[0] === "all" ? Object.keys(tasks) : names;

/** Calls `work` for every item, `jobs` at a time. */
async function each<T>(items: T[], work: (item: T) => Promise<void>) {
	const queue = [...items];
	await Promise.all(Array.from({ length: Number(values.jobs) }, async () => {
		for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
	}));
}

if (command === "verify") {
	await each(chosen, async (name) => {
		const results: string[] = [];
		for (const at of ["before", "after"] as const) {
			const from = await checkout(name, at);
			const dir = join(ROOT, name, `verify-${at}`);
			rmSync(dir, { recursive: true, force: true });
			await copy(from, dir);
			const pass = await check(name, dir, `${dir}.log`);
			results.push(`${at} ${pass ? "passes" : "fails"}${pass === (at === "after") ? "" : ` (WRONG, see ${dir}.log)`}`);
		}
		console.log(`${name}: ${results.join(", ")}`);
	});
} else if (command === "run") {
	// The last commit that changed the harness itself, so that results stay comparable across other commits.
	const parts = ["extensions", "prompts", "agents"];
	const commit = `${await git(HARNESS, "log", "-1", "--format=%h", "--", ...parts)}${(await git(HARNESS, "status", "--porcelain", ...parts)) ? "+" : ""}`;
	const models = values.model ?? ["anthropic/claude-opus-5-6:high"];
	const arms = values.arm ?? ["harness", "bare"];
	for (const arm of arms) if (!["harness", "bare"].includes(arm) && !existsSync(join(HARNESS, "extensions", arm.replace(/^without:/, "")))) throw new Error(`No arm ${arm}.`);
	const runs = Array.from({ length: Number(values.runs) }).flatMap(() => chosen.flatMap((name) => models.flatMap((model) => arms.map((arm) => ({ name, model, arm })))));
	// Made here once, so that runs side by side do not make them twice.
	for (const name of chosen) for (const at of ["before", "after"] as const) await checkout(name, at);
	await each(runs, async ({ name, model, arm }) => {
		const result = await runTask(name, arm, model, commit);
		mkdirSync(dirname(RESULTS), { recursive: true });
		appendFileSync(RESULTS, `${JSON.stringify(result)}\n`);
		console.log(`${result.pass ? "pass" : "FAIL"} ${name} ${result.arm} ${model}: $${result.usage.cost.toFixed(2)}, ${result.turns} turns, ${result.minutes.toFixed(1)} min  ${result.dir}`);
	});
} else if (command === "report") report();
else throw new Error("Usage: bun evals/run.ts verify|run|report; see the top of the file.");
