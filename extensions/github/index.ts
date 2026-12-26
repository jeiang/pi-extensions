import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify, stripVTControlCharacters } from "node:util";
import type { AgentToolResult, ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { sessions } from "../sessions/live.ts";
import { formatDuration } from "../turn-time/index.ts";
import { sessionPath } from "../workspace/cwd.ts";
import { readableJson } from "../workspace/readable.ts";
import { registerInterrupt, untilInterrupt } from "../workspace/interrupt.ts";
import { onCompletion, trackJob } from "../workspace/jobs.ts";
import { CHILD_ENV } from "../workspace/link.ts";
import { clip } from "../workspace/subagent.ts";
import { registerWakeRenderer, sendWake } from "../workspace/wake.ts";
import { GITHUB_OPS, GITHUB_READS, type GithubOp, MERGED } from "./ops.ts";

const run = promisify(execFile);
const POLL_MS = 15_000;
const LOG_LINES = 80;
/** How long run_watch waits for a commit's first run to register, and how often it looks. */
const REGISTER_MS = 120_000;
const REGISTER_POLL_MS = 5_000;
/** How long a watch goes on without an answer from GitHub before it fails. */
const OUTAGE_MS = 30 * 60_000;

interface Step {
	name: string;
	status: string;
	conclusion: string | null;
	startedAt?: string | null;
	completedAt?: string | null;
}

interface Job extends Step {
	steps: Step[];
}

interface RunView {
	databaseId: number;
	name?: string;
	workflowName: string;
	status: string;
	conclusion: string | null;
	url: string;
	jobs: Job[];
}

interface Details {
	runs: RunView[];
}

const ALL_OPS = Object.keys(GITHUB_OPS) as GithubOp[];

/** The tool's parameters when it offers `ops`. */
const paramsFor = (ops: readonly GithubOp[]) => Type.Object({
	op: Type.Union(
		ops.map((op) => Type.Literal(op)),
		{ description: ops.map((op) => `${op}: ${GITHUB_OPS[op]}.`).join(" ") },
	),
	repo: Type.Optional(Type.String({ description: "owner/name to act on instead of the checkout's repository; repo_create: the new repository's name." })),
	cwd: Type.Optional(Type.String({ description: "Repository checkout to act on; an absolute path, or relative to the session directory. Default the session directory." })),
	pr: Type.Optional(Type.String({ description: "pr_*, run_watch: number, URL, or branch; default the current branch's PR." })),
	run: Type.Optional(Type.String({ description: "run_watch, run_log, run_rerun, run_cancel: run id." })),
	job: Type.Optional(Type.String({ description: "run_log: job id, instead of a whole run. run_rerun: the job to rerun." })),
	ref: Type.Optional(Type.String({ description: "run_watch: commit or branch whose runs to watch (default HEAD). workflow_run: branch or tag. repo_file, repo_tree: commit, branch, or tag (default the default branch)." })),
	title: Type.Optional(Type.String({ description: "ship, pr_create, pr_edit, issue_create: title; a new PR without it takes the first commit's subject and body." })),
	body: Type.Optional(Type.String({ description: "ship, pr_create, pr_edit, pr_comment, pr_close (as its comment), issue_create: text." })),
	labels: Type.Optional(Type.Array(Type.String(), { description: "issue_create: existing labels to add." })),
	base: Type.Optional(Type.String({ description: "ship, pr_create, pr_edit: base branch; default the repository's default branch." })),
	head: Type.Optional(Type.String({ description: "pr_create: head branch, default the current one. pr_list: only PRs from this branch." })),
	push: Type.Optional(Type.Boolean({ description: "pr_create: push the current branch to origin first. repo_create: push the new repository's HEAD." })),
	draft: Type.Optional(Type.Boolean({ description: "pr_create: open as a draft." })),
	visibility: Type.Optional(Type.Union([Type.Literal("public"), Type.Literal("private")], { description: "repo_create: default private." })),
	method: Type.Optional(Type.Union([Type.Literal("merge"), Type.Literal("squash")], { description: "ship, pr_merge: merge (default) or squash; GitHub signs both, and cannot sign a rebase merge." })),
	auto: Type.Optional(Type.Boolean({ description: "pr_merge: merge once required checks pass; a PR already mergeable merges now." })),
	delete_branch: Type.Optional(Type.Boolean({ description: "pr_merge, pr_close: delete the head branch. ship deletes it unless this is false." })),
	expect_head: Type.Optional(Type.String({ description: "pr_merge: refuse unless the PR's head commit starts with this sha." })),
	background: Type.Optional(Type.Boolean({ description: "ship, pr_watch, run_watch: return a job now without holding a script worker." })),
	until: Type.Optional(Type.Union([Type.Literal("merged"), Type.Literal("checks")], { description: "pr_watch: merged (default; also ends when closed) or checks (every check finished)." })),
	timeout: Type.Optional(Type.Number({ description: "ship, pr_watch: seconds before it gives up with conclusion pending (default 3600)." })),
	state: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("closed"), Type.Literal("merged"), Type.Literal("all")], { description: "pr_list: default open." })),
	branch: Type.Optional(Type.String({ description: "run_list: only runs on this branch." })),
	commit: Type.Optional(Type.String({ description: "run_list: only runs for this commit sha." })),
	workflow: Type.Optional(Type.String({ description: "run_list: only this workflow. workflow_run: the workflow file name or id." })),
	inputs: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "workflow_run: workflow_dispatch inputs." })),
	limit: Type.Optional(Type.Number({ description: "pr_list, run_list: most results (default 20)." })),
	failed: Type.Optional(Type.Boolean({ description: "run_log: only the failed steps' log. run_rerun: rerun only the failed jobs." })),
	grep: Type.Optional(Type.String({ description: "run_log: keep only lines matching this regex, with 2 lines of context." })),
	tail: Type.Optional(Type.Number({ description: "run_log: last N lines (default 200)." })),
	path: Type.Optional(Type.String({ description: "repo_file: file path. repo_tree: only paths under this directory. api: the request path to GET, such as repos/{owner}/{repo}/releases, or a full URL such as https://api.github.com/repos/cli/cli, which needs no checkout and no repo." })),
	jq: Type.Optional(Type.String({ description: "api: a jq filter gh applies to the response." })),
	paginate: Type.Optional(Type.Boolean({ description: "api: read every page instead of only the first; gh runs jq on each page and prints the pages one after another." })),
});
const params = paramsFor(ALL_OPS);
type Params = Static<typeof params>;

const check = Type.Object({ name: Type.String(), status: Type.String(), conclusion: Type.Union([Type.String(), Type.Null()]), url: Type.Optional(Type.String()) });
const prShape = Type.Object({
	number: Type.Number(),
	title: Type.String(),
	state: Type.String({ description: "OPEN, CLOSED, or MERGED" }),
	url: Type.String(),
	branch: Type.String(),
	head_sha: Type.String(),
	draft: Type.Boolean(),
	mergeable: Type.String(),
	merge_state: Type.String({ description: "CLEAN, BLOCKED, BEHIND, DIRTY, UNSTABLE, HAS_HOOKS, DRAFT, or UNKNOWN" }),
	auto_merge: Type.Boolean({ description: "Whether auto-merge is on." }),
	reviewDecision: Type.Union([Type.String(), Type.Null()]),
	mergedAt: Type.Union([Type.String(), Type.Null()]),
	merge_sha: Type.Optional(Type.String({ description: "The commit the merge made." })),
	checks: Type.Array(check),
});
const outputSchema = Type.Object({
	job: Type.Optional(Type.String()),
	status: Type.Optional(Type.String()),
	op: Type.String(),
	pr: Type.Optional(prShape),
	prs: Type.Optional(Type.Array(Type.Object({ number: Type.Number(), title: Type.String(), state: Type.String(), url: Type.String(), branch: Type.String(), draft: Type.Boolean() }))),
	conclusion: Type.Optional(
		Type.String({
			description:
				"run_watch, pr_watch: success, failure, merged, closed, pending (stopped before the end), none (no runs or checks yet), or background (the user interrupted; you are woken later). ship: merged, or why nothing merged: failure, none (a usual check did not start), blocked, conflict, closed, or pending.",
		}),
	),
	runs: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.Number(),
				workflow: Type.String(),
				status: Type.String(),
				conclusion: Type.Union([Type.String(), Type.Null()]),
				url: Type.String(),
				failed_jobs: Type.Array(Type.String()),
				branch: Type.Optional(Type.String()),
				sha: Type.Optional(Type.String()),
			}),
		),
	),
	failed_log: Type.Optional(Type.String({ description: "The failed job's log tail; ship: or what a failed check outside Actions reported." })),
	output: Type.Optional(Type.String({ description: "ship: what merged, or why nothing did; run_log, repo_file, api: the text; pr_comment: the comment URL; issue_create: the issue URL; workflow_run: gh's message." })),
	paths: Type.Optional(Type.Array(Type.String(), { description: "repo_tree: file paths." })),
	main: Type.Optional(Type.String({ description: "After a merge of this repository's PR: the commit the main checkout's default branch is at." })),
});
type Output = Static<typeof outputSchema>;
export type MergedPr = NonNullable<Output["pr"]>;

interface PrView {
	number: number;
	title: string;
	state: string;
	url: string;
	headRefName: string;
	headRefOid: string;
	isDraft: boolean;
	mergeable: string;
	mergeStateStatus: string;
	autoMergeRequest: unknown;
	reviewDecision: string | null;
	mergedAt: string | null;
	mergeCommit?: { oid: string } | null;
	statusCheckRollup?: { name?: string; context?: string; workflowName?: string; status?: string; state?: string; conclusion?: string | null; detailsUrl?: string; targetUrl?: string }[];
}
const PR_FIELDS = "number,title,state,url,headRefName,headRefOid,isDraft,mergeable,mergeStateStatus,autoMergeRequest,reviewDecision,mergedAt,mergeCommit,statusCheckRollup";

type OpenPr = Pick<PrView, "number" | "title" | "headRefName"> & { files: { path: string }[] };
/** The branches `ship` has named other PRs for; the next call opens their own. */
const shared = new Set<string>();

type Rollup = Pick<PrView, "statusCheckRollup">;
/** What runs a PR's checks: a workflow, or a check outside Actions under its own name. */
const sourcesOf = (pr: Rollup) => (pr.statusCheckRollup ?? []).map((c) => c.workflowName || c.name || c.context || "");

/** What ran checks on `any` or on `every` one of the `recent` PRs and has started none on `pr`. */
export function missingChecks(pr: Rollup, recent: Rollup[]): { any: string[]; every: string[] } {
	const started = new Set(sourcesOf(pr));
	const any = [...new Set(recent.flatMap(sourcesOf))].filter((source) => !started.has(source));
	return { any, every: any.filter((source) => recent.every((other) => sourcesOf(other).includes(source))) };
}

/** CheckRuns and commit StatusContexts in one shape. */
function checksOf(pr: PrView): Static<typeof check>[] {
	return (pr.statusCheckRollup ?? []).map((c) => ({
		name: c.name ?? c.context ?? "",
		status: c.status ?? (c.state === "PENDING" || c.state === "EXPECTED" ? "IN_PROGRESS" : "COMPLETED"),
		conclusion: c.conclusion ?? (c.state && c.state !== "PENDING" && c.state !== "EXPECTED" ? c.state : null),
		...((c.detailsUrl ?? c.targetUrl) ? { url: c.detailsUrl ?? c.targetUrl } : {}),
	}));
}

const runsOf = (runs: RunView[]): NonNullable<Output["runs"]> =>
	runs.map((r) => ({
		id: r.databaseId,
		workflow: r.workflowName,
		status: r.status,
		conclusion: r.conclusion,
		url: r.url,
		failed_jobs: r.jobs.filter(failed).map((job) => job.name),
	}));

/** Where gh runs: the checkout, and a repository that overrides it (GH_REPO, which gh api's {owner}/{repo} follows too) and outlives it. */
interface Target {
	cwd: string;
	repo?: string;
}

/** Worth another try: GitHub's own hiccups (a 5xx, a gateway error, GraphQL's "Something went wrong"), a lost network, or a gh that is being replaced. */
export const TRANSIENT =
	/(HTTP|status code:?) 5\d\d|Bad Gateway|Gateway Time-?out|Internal Server Error|Service Unavailable|Something went wrong|ECONNRESET|ETIMEDOUT|i\/o timeout|error connecting to|no such host|(network|host) is (unreachable|down)|no route to host|connection (refused|reset)|TLS handshake|timed out|unexpected EOF|spawn\S* '?gh'?/i;
const ATTEMPTS = 3;

/**
 * Runs gh, trying a read again after a transient failure. A write (`write` set) tries again only when
 * `settled` shows it did not happen; with no check, or a check that fails, its error stands, since the
 * request may have gone through.
 */
async function ghRun(target: Target, args: string[], write?: { settled?: () => Promise<boolean> }): Promise<{ stdout: string; stderr: string }> {
	const env = target.repo ? { ...process.env, GH_REPO: target.repo } : process.env;
	for (let attempt = 1; ; attempt++) {
		try {
			// A worktree can be pruned under a watch, which needs only its repository.
			const cwd = target.repo && !existsSync(target.cwd) ? tmpdir() : target.cwd;
			return await run("gh", args, { cwd, env, maxBuffer: 32 * 1024 * 1024 });
		} catch (error) {
			const message = `${(error as { stderr?: string }).stderr ?? ""}\n${(error as Error).message}`;
			const failure = new Error(((error as { stderr?: string }).stderr || (error as Error).message).trim());
			if (attempt >= ATTEMPTS || !TRANSIENT.test(message) || (write && !write.settled)) throw failure;
			await sleep(2000 * attempt);
			if (write?.settled) {
				const done = await write.settled().catch(() => undefined);
				if (done === undefined) throw failure;
				if (done) return { stdout: "", stderr: "" };
			}
		}
	}
}

/** `poll`'s answer, however long the network or GitHub takes to give one, up to OUTAGE_MS: the runs a watch follows go on without this machine. */
async function throughOutage<T>(poll: () => Promise<T>, watching: AbortSignal, show: (status: string) => void): Promise<T> {
	const since = Date.now();
	for (;;) {
		try {
			return await poll();
		} catch (error) {
			const message = (error as Error).message;
			if (watching.aborted || !TRANSIENT.test(message)) throw error;
			if (Date.now() - since > OUTAGE_MS) throw new Error(`GitHub gave no answer for ${OUTAGE_MS / 60_000} minutes. The checks may be fine; start the watch again.\n${message}`, { cause: error });
			show(`No answer from GitHub, still trying: ${message.split("\n")[0]}`);
			await sleep(POLL_MS, undefined, { signal: watching }).catch(() => undefined);
		}
	}
}

/** The repository of a pull request's or run's page, as GH_REPO takes it. */
function repoOf(url: string): string {
	const { host, pathname } = new URL(url);
	return [...(host === "github.com" ? [] : [host]), ...pathname.split("/").slice(1, 3)].join("/");
}

/**
 * A push that ssh refused for want of a key, with the state of the ssh agent when that is the cause: an agent
 * that refuses connections or holds no keys is the user's to open or unlock, and the push cannot work around it.
 */
async function withAgentState(error: unknown): Promise<unknown> {
	const text = `${(error as { stderr?: string }).stderr ?? ""}\n${(error as Error).message}`;
	const socket = process.env.SSH_AUTH_SOCK;
	if (!/Permission denied \(publickey\)/.test(text) || !socket) return error;
	// ssh-add -l exits 1 when the agent holds no keys and 2 when it cannot reach the agent.
	const code = await run("ssh-add", ["-l"], { timeout: 5000 }).then(
		() => 0,
		(failure: { code?: number }) => failure.code,
	);
	const state = code === 2 ? "refuses connections: the app that provides it may be closed or locked" : code === 1 ? "holds no keys" : undefined;
	return state ? new Error(`${(error as Error).message.trim()}\nThe ssh agent at ${socket} ${state}. Ask the user to open or unlock it, then push again.`, { cause: error }) : error;
}

async function gh<T>(target: Target, args: string[]): Promise<T> {
	return JSON.parse((await ghRun(target, args)).stdout) as T;
}

async function ghText(target: Target, args: string[]): Promise<string> {
	return (await ghRun(target, args)).stdout;
}

const RUN_FIELDS = "databaseId,name,workflowName,status,conclusion,url,jobs";

/** The conclusions that count as done: anything else a completed run or step reports, such as startup_failure or action_required, failed. */
const SUCCEEDED = new Set(["success", "neutral", "skipped"]);
/** gh gives an unfinished run or step an empty conclusion and a finished one its verdict. */
const failed = (step: { conclusion: string | null }) => (step.conclusion ? !SUCCEEDED.has(step.conclusion) : false);
const elapsed = (step: Step) =>
	step.startedAt ? formatDuration((step.completedAt ? Date.parse(step.completedAt) : Date.now()) - Date.parse(step.startedAt)) : "";

function mark(step: Step, theme?: Theme): string {
	const paint = (color: "success" | "error" | "warning" | "muted", text: string) => (theme ? theme.fg(color, text) : text);
	if (step.status !== "completed") return paint("warning", "●");
	if (failed(step)) return paint("error", "✗");
	if (step.conclusion === "success") return paint("success", "✓");
	return paint("muted", "○");
}

export function renderRuns(runs: RunView[], theme?: Theme, expanded = false): string {
	return runs
		.map((r) => {
			const head = `${mark({ name: r.workflowName, status: r.status, conclusion: r.conclusion }, theme)} ${r.workflowName} ${r.url}`;
			const jobs = r.jobs.map((job) => {
				const row = `  ${mark(job, theme)} ${job.name} ${elapsed(job)}`;
				const showSteps = expanded || failed(job) || job.status !== "completed";
				const steps = showSteps
					? job.steps.filter((step) => expanded || step.status !== "completed" || failed(step)).map((step) => `      ${mark(step, theme)} ${step.name} ${elapsed(step)}`)
					: [];
				return [row, ...steps].join("\n");
			});
			return [head, ...jobs].join("\n");
		})
		.join("\n");
}

/** The PR as scripts get it. */
function prOf(found: PrView): Static<typeof prShape> {
	return {
		number: found.number,
		title: found.title,
		state: found.state,
		url: found.url,
		branch: found.headRefName,
		head_sha: found.headRefOid,
		draft: found.isDraft,
		mergeable: found.mergeable,
		merge_state: found.mergeStateStatus,
		auto_merge: Boolean(found.autoMergeRequest),
		reviewDecision: found.reviewDecision,
		mergedAt: found.mergedAt,
		...(found.mergeCommit ? { merge_sha: found.mergeCommit.oid } : {}),
		checks: checksOf(found),
	};
}

/** A check that finished without passing. */
const failedCheck = (c: Static<typeof check>) => c.status === "COMPLETED" && c.conclusion !== null && !SUCCEEDED.has(c.conclusion.toLowerCase());

/** Lines matching `pattern` with `context` lines around them, then the last `tail` of those. */
export function filterLog(log: string, pattern: string | undefined, tail: number, context = 2): string {
	let rows = stripVTControlCharacters(log).replace(/\n$/, "").split("\n");
	if (pattern) {
		const re = new RegExp(pattern);
		const keep = new Set<number>();
		rows.forEach((row, i) => {
			if (!re.test(row)) return;
			for (let j = Math.max(0, i - context); j <= Math.min(rows.length - 1, i + context); j++) keep.add(j);
		});
		rows = rows.filter((_row, i) => keep.has(i));
	}
	return rows.slice(-tail).join("\n");
}

type Result = AgentToolResult<Details> & { structuredContent: Output; isError?: boolean };
const reply = (op: string, text: string, structured: Omit<Output, "op"> = {}, runs: RunView[] = []): Result => ({
	content: [{ type: "text", text }],
	details: { runs },
	structuredContent: { op, ...structured },
});

/** A job's log from the jobs API: gh's own --log truncates a large job with "unexpected EOF". The API refuses a log with ANSI codes unless asked, and filterLog strips them. */
const jobLog = (target: Target, id: string) => ghText(target, ["api", "--allow-escape-sequences", `repos/{owner}/{repo}/actions/jobs/${id}/logs`]);

/** What failed checks outside Actions report, such as the file and commit where a scanner found a secret. */
async function checkReport(target: Target, sha: string, names: string[]): Promise<string> {
	const { check_runs } = await gh<{ check_runs: { name: string; output?: Record<"title" | "summary" | "text", string | null> }[] }>(target, ["api", `repos/{owner}/{repo}/commits/${sha}/check-runs`]);
	return check_runs
		.filter((run) => names.includes(run.name))
		.flatMap(({ output }) => [output?.title, output?.summary, output?.text])
		.filter(Boolean)
		.join("\n");
}

/** A run's or job's log; when gh truncates one job of a run, each job's log comes from the API instead. */
async function runLog(target: Target, input: Params): Promise<string> {
	if (input.job) return jobLog(target, input.job);
	try {
		return await ghText(target, ["run", "view", input.run as string, input.failed ? "--log-failed" : "--log"]);
	} catch (error) {
		const view = await gh<{ jobs: { databaseId: number; conclusion: string | null }[] }>(target, ["run", "view", input.run as string, "--json", "jobs"]).catch(() => undefined);
		if (!view) throw error;
		const jobs = view.jobs.filter((job) => !input.failed || failed(job));
		if (jobs.length === 0) throw error;
		const logs = await Promise.all(jobs.map((job) => jobLog(target, String(job.databaseId)).catch((failure: Error) => `[job ${job.databaseId}] ${failure.message}`)));
		return logs.map((log, i) => `# job ${jobs[i]?.databaseId}\n${log}`).join("\n");
	}
}

export default function (pi: ExtensionAPI) {
	const shutdown = new AbortController();
	pi.on("session_shutdown", () => shutdown.abort());
	registerInterrupt(pi);
	registerWakeRenderer(pi, "github");

	/** Runs a long watch until it ends or the user interrupts; then it keeps going as a job that wakes the session. */
	const detachable = async (owner: string, id: string, cwd: string, label: string, input: Params, work: (signal: AbortSignal, attached: () => boolean) => Promise<Result>, signal: AbortSignal | undefined): Promise<Result> => {
		signal?.throwIfAborted();
		const cancel = new AbortController();
		const watching = AbortSignal.any([cancel.signal, shutdown.signal]);
		const outcome = input.background
			? { background: work(watching, () => false) }
			: await untilInterrupt(id, signal, (own, attached) => work(AbortSignal.any([own, watching]), attached));
		if ("value" in outcome) return outcome.value;
		const textOf = (result: Result) => result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		const job = trackJob(owner, id, "github watch", label, cwd, outcome.background.then((result) => ({ text: textOf(result), failed: Boolean(result.isError), value: result.structuredContent })), () => cancel.abort());
		onCompletion(job, () => {
			if (!shutdown.signal.aborted) sendWake(pi, "github", `${label} ${job.status === "done" ? "finished" : "failed"}:\n${job.result}`, { error: job.status !== "done" });
		});
		return reply(input.op, `${label} is running in the background${input.op === "ship" ? " and merges once the checks pass; job kill stops it" : ""}. You are woken with the outcome, or job waits on it as ${id}.`, { conclusion: "background", job: id, status: "running" });
	};

	// A subagent reads GitHub and never changes it.
	const reads = Boolean(process.env[CHILD_ENV]);
	const ops = reads ? GITHUB_READS : ALL_OPS;
	const waits =
		`Waits: ${reads ? "" : "ship does a whole merge and stops before it when a check fails; "}pr_watch waits for a PR to merge or close, or with until: checks for its checks to finish, failing fast on a failed check, without merging anything; run_watch watches a commit's or PR's runs with the failed log tail. With background: true or on interrupt, a watch returns a job and wakes you on completion. GitHub's transient errors are retried, and a watch goes on through 30 minutes without network.`;
	pi.registerTool<typeof params, Details>({
		name: "github",
		label: "GitHub",
		description: reads
			? `Read pull requests, CI runs, and repository content on GitHub, in this checkout's repository or any owner/name in repo; nothing here changes GitHub. ${waits} Use instead of gh pr view/checks/list, gh run watch/view/list, gh api GETs, and curl on raw.githubusercontent.com or api.github.com. Scripts get { op, pr?, prs?, conclusion?, runs?, failed_log?, output?, paths? }.`
			: `Pull requests, CI runs, and repository content on GitHub, in this checkout's repository or any owner/name in repo. ${waits} Use instead of gh pr view/create/merge/checks/list/comment/close/edit/ready, gh issue create, gh run watch/view/list/rerun/cancel, gh workflow run, gh repo create, gh api GETs, and curl on raw.githubusercontent.com. Scripts get { op, pr?, prs?, conclusion?, runs?, failed_log?, output?, paths? }.`,
		promptSnippet: reads ? "Pull requests, CI watches and logs, and repository files on GitHub, read-only" : "Pull requests, CI watches and logs, workflow dispatch, and repository files on GitHub",
		parameters: reads ? paramsFor(GITHUB_READS) : params,
		outputSchema,
		async execute(id, input: Params, signal, onUpdate, ctx): Promise<Result> {
			// The schema already leaves these ops out; a call that reaches here some other way stops too.
			if (!ops.includes(input.op)) throw new Error(`${input.op} changes GitHub, and a subagent only reads it.`);
			const cwd = sessionPath(ctx, input.cwd ?? ".");
			// A missing cwd otherwise fails as a misleading "spawn gh ENOENT".
			if (!existsSync(cwd)) throw new Error(`No directory ${cwd}`);
			const target: Target = { cwd, repo: input.repo };
			const op = input.op;
			if (input.background && op !== "ship" && op !== "pr_watch" && op !== "run_watch") throw new Error("background is only for ship, pr_watch, and run_watch.");
			const need = (field: keyof Params) => {
				const value = input[field];
				if (value === undefined || value === "") throw new Error(`${op} needs ${field}.`);
				return value;
			};
			const fetchPr = (pr: string | undefined, from = target) => gh<PrView>(from, ["pr", "view", ...(pr ? [pr] : []), "--json", PR_FIELDS]);
			const view = async (pr: string | undefined, note = "") => {
				const found = await fetchPr(pr);
				const { statusCheckRollup: _rollup, ...rest } = found;
				return reply(op, `${note}${JSON.stringify({ ...rest, checks: checksOf(found) }, null, 2)}`, { pr: prOf(found) });
			};

			const git = async (...args: string[]) => (await run("git", args, { cwd })).stdout.trim();
			const push = (refspec: string) =>
				run("git", ["push", "-u", "origin", refspec], { cwd }).catch(async (error: unknown) => {
					throw await withAgentState(error);
				});
			/** The open PR of branch `head`, if any. */
			const openPr = async (head: string) => (head ? (await gh<{ url: string }[]>(target, ["pr", "list", "--head", head, "--json", "url"]))[0]?.url : undefined);
			/** Opens a PR for `head` and returns its URL; a create that timed out may have opened it, so it is looked up before a second try. */
			const createPr = async (head: string, args: string[] = []) => {
				const fill = input.title ? ["--title", input.title, "--body", input.body ?? ""] : ["--fill-first", ...(input.body !== undefined ? ["--body", input.body] : [])];
				const { stdout } = await ghRun(target, ["pr", "create", ...fill, ...(input.base ? ["--base", input.base] : []), ...args], { settled: async () => Boolean(await openPr(head)) });
				return stdout.trim().split("\n").at(-1) || (await openPr(head));
			};
			/** The other open PRs that change one of `files`, a line each; of the files of `head`'s own PR when none are given. */
			const sharing = async (head: string, files?: string[]): Promise<string> => {
				const open = await gh<OpenPr[]>(target, ["pr", "list", "--state", "open", "--limit", "50", "--json", "number,title,headRefName,files"]);
				const mine = new Set(files ?? open.find((pr) => pr.headRefName === head)?.files.map(({ path }) => path));
				return open
					.flatMap((pr) => {
						const both = pr.headRefName === head ? [] : pr.files.flatMap(({ path }) => (mine.has(path) ? [path] : []));
						const owner = sessions().find((session) => session.branch === pr.headRefName);
						return both.length > 0 ? [`#${pr.number} "${pr.title}", branch ${pr.headRefName}${owner ? `, by the session "${owner.name}" (${owner.id.slice(-6)})` : ""}: ${clip(both.join(", "), 200)}`] : [];
					})
					.join("\n");
			};
			const recentPrs = () => gh<Rollup[]>(target, ["pr", "list", "--state", "merged", "--limit", "3", "--json", "statusCheckRollup"]);
			/** The commit this checkout pushed to `branch` in the last REGISTER_MS, while GitHub may still show the head before it. */
			const justPushed = async (branch: string) => {
				const [sha = "", ref = ""] = (await git("log", "-g", "-1", "--date=unix", "--format=%H %gd", `refs/remotes/origin/${branch}`, "--").catch(() => "")).split(" ");
				const at = Number(/@\{(\d+)\}/.exec(ref)?.[1]) * 1000;
				return Date.now() - at < REGISTER_MS ? sha : undefined;
			};
			/**
			 * Polls a PR until it merges, closes, or fails a check, or with `checks` until they finish. With `sha` only that
			 * head counts, what ran checks on the `recent` PRs gets REGISTER_MS to start here too, and all must have finished
			 * twice in a row: a job can register after the one it needs has ended. `follow` goes on with another head once
			 * `sha` had REGISTER_MS to show.
			 */
			const watchPr = async (ref: string | undefined, want: { checks: boolean; sha?: string; recent?: Rollup[]; follow?: boolean }, watching: AbortSignal, show: (status: string) => void) => {
				const started = Date.now();
				const from = { ...target };
				let head = { sha: "", since: started };
				const recent = want.recent ?? [];
				// Checks show up within seconds, or GitHub is slow; a repository that has none needs no full wait.
				const registerMs = recent.length > 0 && recent.every((other) => sourcesOf(other).length === 0) ? 30_000 : REGISTER_MS;
				let finished = 0;
				for (;;) {
					const found = await throughOutage(() => fetchPr(ref, from), watching, show);
					const pr = prOf(found);
					from.repo ??= repoOf(pr.url);
					ref = pr.url;
					if (pr.head_sha !== head.sha) {
						head = { sha: pr.head_sha, since: head.sha ? Date.now() : started };
						finished = 0;
					}
					const missing = missingChecks(found, recent);
					const registered = Date.now() - head.since > registerMs;
					const failing = pr.checks.filter(failedCheck);
					const pending = pr.checks.filter((c) => c.status !== "COMPLETED");
					const status = `PR #${pr.number} ${pr.state}, merge state ${pr.merge_state}${pr.auto_merge ? ", auto-merge on" : ""}; checks: ${pr.checks.length - pending.length}/${pr.checks.length} done${failing.length ? `, failed: ${failing.map((c) => c.name).join(", ")}` : ""}${missing.any.length && !registered ? `; waiting for ${missing.any.join(", ")} to start` : ""}`;
					show(status);
					const done = (conclusion: string) => ({ pr, status, conclusion, failing, missing });
					if (pr.state === "MERGED") return done("merged");
					if (pr.state === "CLOSED") return done("closed");
					if (!want.sha || pr.head_sha === want.sha || (want.follow && Date.now() - started > REGISTER_MS)) {
						// GitHub starts no pull_request workflow for a PR that conflicts.
						if (want.sha && !want.follow && pr.mergeable === "CONFLICTING") return done("conflict");
						if (failing.length > 0) return done("failure");
						finished = pr.checks.length > 0 && pending.length === 0 && (missing.any.length === 0 || registered) ? finished + 1 : 0;
						if (want.checks && finished >= (want.sha ? 2 : 1)) return done("success");
						if (want.checks && pr.checks.length === 0 && registered) return done("none");
					} else if (!want.follow && Date.now() - started > REGISTER_MS) return done("moved");
					if (Date.now() - started > (input.timeout ?? 3600) * 1000 || watching.aborted) return done("pending");
					await sleep(POLL_MS, undefined, { signal: watching }).catch(() => undefined);
				}
			};

			switch (op) {
				case "ship": {
					if (input.repo) throw new Error("ship pushes a checkout: pass its directory as cwd instead of repo.");
					const branch = await git("branch", "--show-current");
					const base = input.base ?? (await gh<{ default_branch: string }>(target, ["api", "repos/{owner}/{repo}"])).default_branch;
					if (!branch || branch === base) throw new Error(`ship needs a branch to merge into ${base}; this checkout is on ${branch || "a detached HEAD"}.`);
					// In a linked worktree every file is the session's; a main checkout can hold the user's own untracked ones.
					const [gitDir, commonDir] = (await git("rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir")).split("\n");
					const dirty = await git("status", "--porcelain", ...(gitDir === commonDir ? ["--untracked-files=no"] : []));
					if (dirty) throw new Error(`Commit or drop these changes first; ship merges only what is committed:\n${dirty}`);
					const sha = await git("rev-parse", "HEAD");
					await push(branch);
					const existing = await openPr(branch);
					const changed = existing || shared.has(`${cwd}:${branch}`) ? [] : (await git("diff", "--name-only", `origin/${base}...HEAD`).catch(() => "")).split("\n").filter(Boolean);
					const others = changed.length > 0 ? await sharing(branch, changed).catch(() => "") : "";
					if (others) {
						shared.add(`${cwd}:${branch}`);
						const output = `Not opened yet. Other open pull requests change the same files:\n${others}\nAdd this change to one of them when that saves a round, or ship again to open its own.`;
						return { ...reply(op, output, { output, conclusion: "blocked" }), isError: true };
					}
					const url = existing ?? (await createPr(branch));
					if ((await fetchPr(url)).isDraft) throw new Error(`${url} is a draft; pr_ready it first.`);
					const recent = await recentPrs();
					return detachable(ctx.sessionManager.getSessionId(), id, cwd, `ship ${branch}`, input, async (watchSignal, attached) => {
						const from = { ...target, repo: repoOf(url as string) };
						const seen = await watchPr(url, { checks: true, sha, recent }, watchSignal, (status) => {
							if (attached()) onUpdate?.({ content: [{ type: "text", text: status }], details: { runs: [] } });
						});
						const stop = (conclusion: string, why: string, failedLog?: string): Result => {
							const output = `${seen.status}\n${url}\nNot merged: ${why}`;
							return { ...reply(op, `${output}${failedLog ? `\n\nFailed log tail:\n${failedLog}` : ""}`, { output, pr: seen.pr, conclusion, ...(failedLog ? { failed_log: failedLog } : {}) }), isError: conclusion !== "pending" };
						};
						if (seen.conclusion === "failure") {
							const job = seen.failing.map((c) => /\/job\/(\d+)/.exec(c.url ?? "")?.[1]).find(Boolean);
							const log = (job ? jobLog(from, job) : checkReport(from, sha, seen.failing.map((c) => c.name))).then((text) => filterLog(text, undefined, LOG_LINES), (error: Error) => error.message);
							return stop("failure", "a check failed. Fix it, commit, and ship again.", (await log) || seen.failing.map((c) => c.url ?? c.name).join("\n"));
						}
						if (seen.conclusion === "conflict") return stop("conflict", "it conflicts with its base. Merge the base branch into this one, resolve, commit, and ship again.");
						if (seen.conclusion === "closed") return stop("closed", "the pull request is closed.");
						if (seen.conclusion === "pending") return stop("pending", "its checks still run. Ship again to go on waiting.");
						if (seen.conclusion === "moved") return stop("blocked", `its head is ${seen.pr.head_sha.slice(0, 12)}, not the ${sha.slice(0, 12)} this call pushed. Ship again for the new head.`);
						if (seen.conclusion === "merged" && seen.pr.head_sha !== sha) return stop("closed", `it merged without ${sha.slice(0, 12)}. Ship again to open another for that.`);
						if (seen.conclusion !== "merged") {
							if (seen.missing.every.length > 0) return stop("none", `${seen.missing.every.join(", ")} did not start in ${REGISTER_MS / 1000} s, though it ran on the last merged pull requests. When this change needs no such check, pr_merge merges it.`);
							if (watchSignal.aborted) return stop("pending", "the call was cancelled.");
							const args = ["pr", "merge", url as string, `--${input.method ?? "merge"}`, "--match-head-commit", sha, ...(input.delete_branch === false ? [] : ["--delete-branch"])];
							try {
								await ghRun(from, args, { settled: async () => Boolean((await fetchPr(url, from)).mergedAt) });
							} catch (error) {
								// gh can fail after the merge, while it deletes the branch.
								if (!(await fetchPr(url, from)).mergedAt) return stop("blocked", (error as Error).message);
							}
						}
						const merged = prOf(await fetchPr(url, from));
						pi.events.emit(MERGED, merged);
						const output = `PR #${merged.number} merged as ${merged.merge_sha ?? "a commit GitHub does not name yet"}.\n${url}`;
						return reply(op, output, { output, pr: merged, conclusion: "merged" });
					}, signal);
				}
				case "pr_view":
					return view(input.pr);
				case "pr_ready": {
					await ghRun(target, ["pr", "ready", ...(input.pr ? [input.pr] : [])], {});
					return view(input.pr);
				}
				case "pr_create": {
					if (input.push) await push(input.head ?? "HEAD");
					const head = input.head ?? (await git("branch", "--show-current").catch(() => ""));
					try {
						const url = await createPr(head, [...(input.head ? ["--head", input.head] : []), ...(input.draft ? ["--draft"] : [])]);
						const others = await sharing(head).catch(() => "");
						return view(url, others && `Other open pull requests change the same files:\n${others}\n\n`);
					} catch (error) {
						const message = (error as Error).message;
						if (/must first push|--head flag/.test(message)) throw new Error(`${message}\nPass push: true to push the branch first.`);
						throw error;
					}
				}
				case "pr_merge": {
					const method = input.method ?? "merge";
					// GitHub refuses the merge itself when the head moved since this check, so a push in between cannot slip in.
					let head: string[] = [];
					if (input.expect_head) {
						const found = await fetchPr(input.pr);
						if (!found.headRefOid.startsWith(input.expect_head)) throw new Error(`PR #${found.number} (${found.headRefName}) has head ${found.headRefOid}, not ${input.expect_head}; nothing merged.`);
						head = ["--match-head-commit", found.headRefOid];
					}
					const args = ["pr", "merge", ...(input.pr ? [input.pr] : []), `--${method}`, ...head, ...(input.delete_branch ? ["--delete-branch"] : [])];
					const merged = async () => Boolean((await fetchPr(input.pr)).mergedAt);
					let notes: string;
					try {
						notes = (await ghRun(target, [...args, ...(input.auto ? ["--auto"] : [])], { settled: merged })).stderr;
					} catch (error) {
						// GitHub refuses auto-merge for a PR that is mergeable already; merge it now instead.
						if (!input.auto || !/clean status|enablePullRequestAutoMerge|auto-merge is not allowed|Protected branch rules not configured/i.test((error as Error).message)) throw error;
						notes = `Auto-merge was refused (${(error as Error).message.split("\n")[0]}); merged now instead.\n${(await ghRun(target, args, { settled: merged })).stderr}`;
					}
					// gh notes on stderr when it cannot delete a branch checked out in a worktree; the merge still happened.
					const result = await view(input.pr, notes.trim() ? `${notes.trim()}\n` : "");
					if (result.structuredContent.pr?.mergedAt) pi.events.emit(MERGED, result.structuredContent.pr);
					return result;
				}
				case "pr_watch": {
					const checks = input.until === "checks";
					const sha = checks && !input.repo ? await justPushed((await fetchPr(input.pr)).headRefName) : undefined;
					const recent = sha ? await recentPrs() : [];
					return detachable(ctx.sessionManager.getSessionId(), id, cwd, `pr_watch ${input.pr ?? "current branch"}`, input, async (watchSignal, attached) => {
						const { pr, status, conclusion } = await watchPr(input.pr, { checks, sha, recent, follow: true }, watchSignal, (status) => {
							if (attached()) onUpdate?.({ content: [{ type: "text", text: status }], details: { runs: [] } });
						});
						if (conclusion === "merged") pi.events.emit(MERGED, pr);
						return { ...reply(op, `${status}\n${pr.url}`, { pr, conclusion }), isError: conclusion === "failure" || (conclusion === "closed" && !checks) };
					}, signal);
				}
				case "pr_list": {
					const args = ["pr", "list", "--json", "number,title,state,url,headRefName,isDraft", "--limit", String(input.limit ?? 20), "--state", input.state ?? "open"];
					if (input.head) args.push("--head", input.head);
					const found = await gh<{ number: number; title: string; state: string; url: string; headRefName: string; isDraft: boolean }[]>(target, args);
					const prs = found.map((p) => ({ number: p.number, title: p.title, state: p.state, url: p.url, branch: p.headRefName, draft: p.isDraft }));
					return reply(op, prs.map((p) => `#${p.number} ${p.state} ${p.branch}: ${p.title} ${p.url}`).join("\n") || "No pull requests.", { prs });
				}
				case "issue_create": {
					// Not retried: a create whose reply was lost would file the issue twice.
					const url = (await ghRun(target, ["issue", "create", "--title", need("title") as string, "--body", input.body ?? "", ...(input.labels ?? []).flatMap((label) => ["--label", label])], {})).stdout.trim();
					return reply(op, url, { output: url });
				}
				case "pr_comment": {
					const url = (await ghRun(target, ["pr", "comment", ...(input.pr ? [input.pr] : []), "--body", need("body") as string], {})).stdout.trim();
					return reply(op, url, { output: url });
				}
				case "pr_close": {
					const args = ["pr", "close", ...(input.pr ? [input.pr] : []), ...(input.body ? ["--comment", input.body] : []), ...(input.delete_branch ? ["--delete-branch"] : [])];
					const { stderr } = await ghRun(target, args, { settled: async () => (await fetchPr(input.pr)).state !== "OPEN" });
					return view(input.pr, stderr.trim() ? `${stderr.trim()}\n` : "");
				}
				case "pr_edit": {
					if (input.title === undefined && input.body === undefined && input.base === undefined) throw new Error("pr_edit needs title, body, or base.");
					const args = ["pr", "edit", ...(input.pr ? [input.pr] : [])];
					if (input.title !== undefined) args.push("--title", input.title);
					if (input.body !== undefined) args.push("--body", input.body);
					if (input.base !== undefined) args.push("--base", input.base);
					// An edit sets fields to values, so repeating it changes nothing.
					await ghRun(target, args);
					return view(input.pr);
				}
				case "run_list": {
					const args = ["run", "list", "--json", "databaseId,workflowName,status,conclusion,url,headBranch,headSha", "--limit", String(input.limit ?? 20)];
					if (input.branch) args.push("--branch", input.branch);
					if (input.commit) args.push("--commit", input.commit);
					if (input.workflow) args.push("--workflow", input.workflow);
					const found = await gh<{ databaseId: number; workflowName: string; status: string; conclusion: string | null; url: string; headBranch: string; headSha: string }[]>(target, args);
					const runs = found.map((r) => ({ id: r.databaseId, workflow: r.workflowName, status: r.status, conclusion: r.conclusion, url: r.url, failed_jobs: [], branch: r.headBranch, sha: r.headSha }));
					return reply(op, runs.map((r) => `${r.id} ${r.workflow} ${r.status}${r.conclusion ? ` ${r.conclusion}` : ""} ${r.branch}@${r.sha.slice(0, 7)} ${r.url}`).join("\n") || "No runs.", { runs });
				}
				case "run_log": {
					if (!input.run && !input.job) throw new Error("run_log needs run or job.");
					const output = filterLog(await runLog(target, input), input.grep, input.tail ?? 200);
					return reply(op, output || "(no matching lines)", { output });
				}
				case "run_rerun": {
					// gh reruns one job, or every failed job of the run; --job takes a database id, not a URL's job number.
					const args = ["run", "rerun", ...(input.run ? [input.run] : []), ...(input.job ? ["--job", input.job] : []), ...(input.failed && !input.job ? ["--failed"] : [])];
					const { stdout, stderr } = await ghRun(target, args, {});
					const output = `${stdout}${stderr}`.trim() || "Rerun requested.";
					return reply(op, `${output}\nrun_watch with run follows the rerun.`, { output });
				}
				case "run_cancel": {
					const { stdout, stderr } = await ghRun(target, ["run", "cancel", need("run") as string], {});
					const output = `${stdout}${stderr}`.trim() || "Cancel requested.";
					return reply(op, output, { output });
				}
				case "workflow_run": {
					const args = ["workflow", "run", need("workflow") as string, ...(input.ref ? ["--ref", input.ref] : [])];
					for (const [key, value] of Object.entries(input.inputs ?? {})) args.push("-f", `${key}=${value}`);
					const { stdout, stderr } = await ghRun(target, args, {});
					const output = `${stdout}${stderr}`.trim() || "Dispatched.";
					return reply(op, `${output}\nrun_list with workflow finds the run; run_watch with run watches it.`, { output });
				}
				case "repo_create": {
					const name = need("repo") as string;
					// repo names the new repository here, so the run must not carry GH_REPO for an existing one.
					const args = ["repo", "create", name, "--source", cwd, `--${input.visibility ?? "private"}`, ...(input.push ? ["--push"] : [])];
					const { stdout, stderr } = await ghRun({ cwd }, args, {}).catch(async (error: unknown) => {
						throw await withAgentState(error);
					});
					const output = `${stdout}${stderr}`.trim() || `Created ${name}.`;
					return reply(op, `${output}\nPass repo: "${name}" to the other ops.`, { output });
				}
				case "repo_file": {
					const path = (need("path") as string).replace(/^\/+/, "");
					const ref = input.ref ? `?ref=${encodeURIComponent(input.ref)}` : "";
					const output = stripVTControlCharacters(await ghText(target, ["api", "--allow-escape-sequences", "-H", "Accept: application/vnd.github.raw", `repos/{owner}/{repo}/contents/${path}${ref}`]));
					return reply(op, output, { output });
				}
				case "repo_tree": {
					const ref = input.ref ?? (await gh<{ default_branch: string }>(target, ["api", "repos/{owner}/{repo}"])).default_branch;
					const tree = await gh<{ tree: { path: string; type: string }[]; truncated: boolean }>(target, ["api", `repos/{owner}/{repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`]);
					const prefix = input.path ? `${input.path.replace(/^\/+|\/+$/g, "")}/` : "";
					const paths = tree.tree.filter((entry) => entry.type === "blob" && entry.path.startsWith(prefix)).map((entry) => entry.path);
					const note = tree.truncated ? "\n[GitHub truncated the tree; pass path to narrow it]" : "";
					return reply(op, `${paths.join("\n") || "No files."}${note}`, { paths });
				}
				case "api": {
					const path = input.path ?? (input as typeof input & { endpoint?: string }).endpoint;
					if (!path) throw new Error("api needs path: pass the GitHub API GET path as path, e.g. repos/{owner}/{repo}/releases.");
					const output = stripVTControlCharacters(await ghText(target, ["api", "--method", "GET", "--allow-escape-sequences", ...(input.paginate ? ["--paginate"] : []), path, ...(input.jq ? ["--jq", input.jq] : [])]));
					return reply(op, output, { output });
				}
				case "run_watch":
					break;
			}

			const ids = new Set<string>();
			let sha: string | undefined;
			let label: string;
			if (input.run) {
				ids.add(input.run);
				label = `run_watch ${input.run}`;
			} else {
				// A PR's runs are its head commit's; a named ref resolves on GitHub, so a stale local branch cannot stand in for it.
				const remote = (ref: string) => gh<{ sha: string }>(target, ["api", `repos/{owner}/{repo}/commits/${encodeURIComponent(ref)}`]).then((c) => c.sha);
				const local = async (ref: string) => (await run("git", ["rev-parse", ref], { cwd })).stdout.trim();
				sha = input.pr
					? (await fetchPr(input.pr)).headRefOid
					: input.repo
						? await remote(input.ref ?? "HEAD")
						: input.ref
							? await remote(input.ref).catch(() => local(input.ref as string))
							: await local("HEAD");
				label = `run_watch ${input.pr ? `PR ${input.pr}` : (input.ref ?? "HEAD")}`;
			}
			const from = { ...target, repo: input.repo ?? repoOf((await gh<{ url: string }>(target, ["repo", "view", "--json", "url"])).url) };
			return detachable(ctx.sessionManager.getSessionId(), id, cwd, label, input, async (watchSignal, attached) => {
				let runs: RunView[] = [];
				const steady = <T,>(poll: () => Promise<T>) =>
					throughOutage(poll, watchSignal, (status) => {
						if (attached()) onUpdate?.({ content: [{ type: "text", text: [renderRuns(runs), status].filter(Boolean).join("\n") }], details: { runs: [] } });
					});
				const discover = async () => {
					if (!sha) return false;
					const path = `repos/{owner}/{repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`;
					const listed = await steady(() => ghText(from, ["api", path, "--paginate", "--jq", ".workflow_runs[].id"]));
					const before = ids.size;
					for (const id of listed.trim().split(/\s+/)) if (id) ids.add(id);
					return ids.size > before;
				};
				const registerBy = Date.now() + REGISTER_MS;
				while (sha && !watchSignal.aborted && !(await discover())) {
					if (Date.now() >= registerBy) return reply(op, `No runs for ${sha} after ${REGISTER_MS / 1000}s.`, { conclusion: "none", runs: [] });
					await sleep(REGISTER_POLL_MS, undefined, { signal: watchSignal }).catch(() => undefined);
				}
				let failure: RunView | undefined;
				let conclusion = "pending";
				while (!watchSignal.aborted) {
					runs = await steady(() => Promise.all([...ids].map((runId) => gh<RunView>(from, ["run", "view", runId, "--json", RUN_FIELDS]))));
					if (attached()) onUpdate?.({ content: [{ type: "text", text: renderRuns(runs) }], details: { runs } });
					// An invalid workflow file can fail a run without creating any jobs.
					failure = runs.find((r) => failed(r) || r.jobs.some(failed));
					if (failure) break;
					if (runs.every((r) => r.status === "completed")) {
						if (await discover()) continue;
						if (!watchSignal.aborted) conclusion = "success";
						break;
					}
					await sleep(POLL_MS, undefined, { signal: watchSignal }).catch(() => undefined);
					if (!watchSignal.aborted) await discover();
				}
				let text = renderRuns(runs, undefined, false);
				let failedLog: string | undefined;
				if (failure) {
					conclusion = "failure";
					const log = await ghText(from, ["run", "view", String(failure.databaseId), "--log-failed"]).catch((error: Error) => error.message);
					failedLog = log.trimEnd().split("\n").slice(-LOG_LINES).join("\n");
					text += `\n\nFailed log tail (${failure.workflowName}):\n${failedLog}`;
				}
				return { ...reply(op, text, { conclusion, runs: runsOf(runs), ...(failedLog ? { failed_log: failedLog } : {}) }, runs), isError: Boolean(failure) };
			}, signal);
		},
		renderResult(result, options, theme, context) {
			const runs = result.details?.runs ?? [];
			if (runs.length === 0) {
				const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
				// A repo_file that happens to be JSON stays as written.
				return new Text((context.args.op !== "repo_file" && readableJson(text)) || text, 0, 0);
			}
			return new Text(renderRuns(runs, theme, options.expanded), 0, 0);
		},
	});
}
