import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRetryableAssistantError, type Usage } from "@earendil-works/pi-ai";
import { type AgentToolResult, defineTool, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { readSteps, renderSteps, todoFile } from "../plan/todo.ts";
import { addUsage } from "../footer/cost.ts";
import { untilInterrupt } from "./interrupt.ts";
import { onCompletion, trackedJob, trackJob } from "./jobs.ts";
import { appendLine, ASK_ENV, CHILD_ENV, eventsFile, follow, inboxFile, LINK_ENV } from "./link.ts";
import { agentModel, agentOff, allowedLevel, type Level, LEVELS, parseModelSpec, resetOverrides, restoreOverrides, setAgent, setLevel, THINKING_LEVELS } from "./overrides.ts";
import { hostBlock, openPane, type Pane } from "./pane.ts";
import { registerWakeRenderer, sendWake } from "./wake.ts";

const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_TIMEOUT_S = 30 * 60;
const STDERR_TAIL_LINES = 20;
/** Provider refusals that another model can answer immediately. */
const PROVIDER_LIMIT = /usage.?limit|usage is used up|rate.?limit|too many requests|quota|resource.?exhausted|budget.?exhausted/i;
/** Waits before a child whose connection outlasted pi's own retries starts again. */
const RECONNECT_S = [30, 60, 120];
/** How long before its timeout a child is told to answer; a shorter timeout gives it a quarter. */
const WRAP_UP_S = 5 * 60;

export interface Agent {
	name: string;
	description: string;
	model?: string;
	/** The models of the light and the strong level, where they differ from `model`. */
	light?: string;
	strong?: string;
	thinking?: string;
	tools?: string;
	extensions: string[];
	inheritProjectContext: boolean;
	/** Left out of the tool's list of agents: another tool writes its brief. */
	hidden: boolean;
	/** Tool calls after which the child is told to wrap up. */
	budget?: number;
	prompt: string;
}

const list = (value: unknown): string[] =>
	(Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : []).flatMap((item) =>
		typeof item === "string" && item.trim() ? [item.trim()] : [],
	);

/** `agent` on another model; a level in `model` replaces the agent's own. */
const onModel = (agent: Agent, model: string): Agent => ({ ...agent, model, thinking: parseModelSpec(model)?.level ? undefined : agent.thinking });

/** Agent definitions in `dir`: Markdown files whose frontmatter names the model, tools, and extensions of the child. */
export function loadAgents(dir: string): Agent[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((file) => file.endsWith(".md"))
		.sort()
		.flatMap((file): Agent[] => {
			const { frontmatter, body } = parseFrontmatter(readFileSync(join(dir, file), "utf8"));
			const text = (key: string) => (typeof frontmatter[key] === "string" ? frontmatter[key] : undefined);
			const name = text("name");
			if (!name) return [];
			return [
				{
					name,
					description: text("description") ?? "",
					model: text("model"),
					light: text("light"),
					strong: text("strong"),
					thinking: text("thinking"),
					tools: list(frontmatter.tools).join(",") || undefined,
					extensions: list(frontmatter.extensions).map((path) => path.replace(/^~(?=\/)/, homedir())),
					inheritProjectContext: frontmatter.inheritProjectContext !== false,
					hidden: frontmatter.hidden === true,
					budget: typeof frontmatter.budget === "number" && frontmatter.budget > 0 ? frontmatter.budget : undefined,
					prompt: body.trim(),
				},
			];
		});
}

export interface ChildMode {
	/** Runs the child's own interface in a pane instead of printing a JSON stream; `trusted` answers the project-trust prompt it would show there. */
	pane?: { trusted: boolean };
	/** Gives the child `ask_parent`. */
	ask?: boolean;
	/** Starts the child from this session file, with the branch's whole thread as its history. */
	fork?: string;
	/** One more system prompt for this run, after the agent's own. */
	extraPrompt?: string;
}

/** Arguments of the `pi` child for `agent`. `subagent` stays out of the child, so children cannot nest. */
export function childArgs(agent: Agent, task: string, sessionDir: string | undefined, sessionId?: string, mode: ChildMode = {}): string[] {
	return [
		...(mode.pane ? [mode.pane.trusted ? "--approve" : "--no-approve"] : ["--mode", "json", "-p"]),
		...(agent.model ? ["--model", agent.model] : []),
		...(agent.thinking ? ["--thinking", agent.thinking] : []),
		...(agent.tools ? ["--tools", mode.ask ? `${agent.tools},ask_parent` : agent.tools] : ["--exclude-tools", "subagent"]),
		// Without -ne the child would discover every installed extension, check included.
		"-ne",
		...agent.extensions.flatMap((path) => ["-e", path]),
		...(agent.prompt ? ["--append-system-prompt", agent.prompt] : []),
		...(mode.extraPrompt ? ["--append-system-prompt", mode.extraPrompt] : []),
		...(agent.inheritProjectContext ? [] : ["-nc"]),
		// pi refuses --fork with --no-session, so a fork must be saved even without a directory of its own.
		...(sessionDir ? ["--session-dir", sessionDir] : mode.fork ? [] : ["--no-session"]),
		...(mode.fork ? ["--fork", mode.fork] : []),
		// pi reopens the existing transcript for this id, so a resumed child continues where it stopped.
		...(sessionId ? ["--session-id", sessionId] : []),
		...(task ? ["--", task] : []),
	];
}
/** Whether `dir` holds the transcript of child session `id`; pi names it `<timestamp>_<id>.jsonl`. */
export function sessionExists(dir: string, id: string): boolean {
	return existsSync(dir) && readdirSync(dir).some((file) => file.endsWith(`_${id}.jsonl`));
}

/** A session entry, as far as the digest reads it. */
interface Entry {
	type: string;
	customType?: string;
	data?: unknown;
	message?: { role?: string; content?: unknown };
}

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.flatMap((part) => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? [part.text] : [])).join("\n")
			: "";

const callsOf = (content: unknown): { name: string; input: Record<string, unknown> }[] =>
	Array.isArray(content)
		? content.flatMap((part) =>
				part && typeof part === "object" && (part.type === "toolCall" || part.type === "tool-call" || part.type === "tool_use")
					? [{ name: String(part.name ?? "?"), input: (part.input ?? part.arguments ?? {}) as Record<string, unknown> }]
					: [],
			)
		: [];

const pathsOf = (input: Record<string, unknown>): string[] => [
	...(typeof input.path === "string" ? [input.path] : []),
	...(Array.isArray(input.paths) ? input.paths.filter((path): path is string => typeof path === "string") : []),
	...(typeof input.input === "string" ? [...input.input.matchAll(/\[([^\]#\n]+)#/g)].map((match) => match[1] ?? "") : []),
];

/** The argument that names what a tool call was about, for one line of a digest. */
export const summaryOf = (input: Record<string, unknown>): string | undefined =>
	[input.command, input.pattern, pathsOf(input)[0], input.op, input.action].find((value) => typeof value === "string");

export const clip = (text: string, limit: number) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
};

const elapsed = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`);

/** Where the session stands, for a child that cannot see its transcript. */
export function sessionDigest(entries: Entry[], question: string, sessionFile?: string): string {
	const parts: string[] = [];
	const steps = readSteps(todoFile(entries, sessionFile));
	if (steps.length > 0) parts.push(`Progress:\n${renderSteps(steps)}`);
	const requests = entries.flatMap((entry) => (entry.type === "message" && entry.message?.role === "user" ? [textOf(entry.message.content)] : [])).filter(Boolean);
	if (requests.length > 0) parts.push(`Last request from the user:\n${clip(requests.at(-1) ?? "", 600)}`);
	const calls = entries.flatMap((entry) => (entry.type === "message" && entry.message?.role === "assistant" ? callsOf(entry.message.content) : []));
	if (calls.length > 0) {
		parts.push(
			`Recent tool calls:\n${calls
				.slice(-12)
				.map((call) => {
					const summary = summaryOf(call.input);
					return `${call.name} ${clip(String(summary ?? JSON.stringify(call.input)), 100)}`;
				})
				.join("\n")}`,
		);
	}
	const files = [...new Set(calls.flatMap((call) => pathsOf(call.input)))].slice(-15);
	if (files.length > 0) parts.push(`Files touched:\n${files.join("\n")}`);
	parts.push(`Answer this from the working directory, reading the files named above. You cannot see the session's transcript.\n\n${question}`);
	return parts.join("\n\n");
}

/** What child session `id` did, from its transcript: the last assistant text, tool calls, and results. */
export function sessionTail(dir: string, id: string, limit = 20): string[] {
	if (!existsSync(dir)) return [];
	const file = readdirSync(dir).find((name) => name.endsWith(`_${id}.jsonl`));
	if (!file) return [];
	const out: string[] = [];
	for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
		let entry: Entry;
		try {
			entry = JSON.parse(line) as Entry;
		} catch {
			continue;
		}
		const message = entry.message;
		if (entry.type !== "message" || !message) continue;
		if (message.role === "assistant") {
			const text = clip(textOf(message.content), 200);
			if (text) out.push(`say ${text}`);
			for (const call of callsOf(message.content)) out.push(`${call.name} ${clip(String(summaryOf(call.input) ?? JSON.stringify(call.input)), 140)}`);
		} else if (message.role === "toolResult") {
			const text = clip(textOf(message.content), 160);
			if (text) out.push(`  → ${text}`);
		}
	}
	return out.slice(-Math.max(1, limit));
}

interface Child {
	id: string;
	agent: string;
	session: string;
	started: number;
	/** The last progress lines this child reported. */
	progress: string[];
	kill: () => void;
	/** The directory the child reads messages from, when its session is saved. */
	link?: string;
	/** A question the child asked with `ask_parent` and still waits on. */
	question?: string;
}

/** What a caller of one child run wants beyond its final answer. */
interface RunHooks {
	onProgress?: (line: string) => void;
	/** The child asked a question; without this the child has no `ask_parent`. */
	onAsk?: (question: string) => void;
	/** Show the child in a pane beside the session, with this project-trust decision, where the terminal can. */
	pane?: { trusted: boolean };
}

interface Outcome {
	text: string;
	failed: boolean;
	usage?: Usage;
	rateLimited?: boolean;
	/** The connection or the provider failed, so the same request can work later. */
	dropped?: boolean;
}

export interface SubagentOptions {
	cwd: () => string;
	env: (cwd: string) => Promise<NodeJS.ProcessEnv>;
}

export function registerSubagent(pi: ExtensionAPI, options: SubagentOptions) {
	registerWakeRenderer(pi, "subagent");
	const agents = loadAgents(join(getAgentDir(), "agents"));
	if (agents.length === 0) return;

	const configFile = join(getAgentDir(), "subagent.json");
	const config = existsSync(configFile) ? (JSON.parse(readFileSync(configFile, "utf8")) as { maxConcurrent?: number; timeoutSeconds?: number; panes?: boolean }) : {};
	const panes = config.panes !== false;
	let limit = config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
	const timeoutSeconds = config.timeoutSeconds && config.timeoutSeconds > 0 ? config.timeoutSeconds : DEFAULT_TIMEOUT_S;
	let active = 0;
	let next = 1;
	const waiting: (() => void)[] = [];
	const children = new Map<string, Child>();
	/** Children waiting for a slot, by session; a message sent to one waits here until its inbox exists. */
	const queued = new Map<string, { agent: string; messages: string[]; inbox?: string }>();
	// A child queued behind the limit must not spawn into a session that is closing.
	let closed = false;
	/** A finished child's answer, so status returns it instead of the transcript's last lines. */
	const answers = new Map<string, { agent: string; answer: string; failed: boolean; partial?: string }>();
	const remember = (id: string, entry: { agent: string; answer: string; failed: boolean; partial?: string }) => {
		answers.set(id, entry);
		if (answers.size > 100) answers.delete(answers.keys().next().value as string);
	};

	const acquire = async (signal?: AbortSignal) => {
		while (active >= limit) {
			const { promise, resolve } = Promise.withResolvers<void>();
			signal?.throwIfAborted();
			waiting.push(resolve);
			const cancel = () => {
				const index = waiting.indexOf(resolve);
				if (index >= 0) waiting.splice(index, 1);
				resolve();
			};
			signal?.addEventListener("abort", cancel, { once: true });
			await promise;
			signal?.removeEventListener("abort", cancel);
		}
		if (closed) throw new Error("The session is shutting down.");
		active++;
	};
	const release = () => {
		active--;
		waiting.shift()?.();
	};

	// The footer's count of children, and of those waiting on an answer.
	let ui: { setStatus: (key: string, text: string | undefined) => void } | undefined;
	const showCount = () => {
		const asking = [...children.values()].filter((child) => child.question).length;
		ui?.setStatus("subagents", children.size > 0 ? `${children.size} subagent${children.size > 1 ? "s" : ""}${asking > 0 ? `, ${asking} asking` : ""}` : undefined);
	};

	/** Runs one child to its end. `text` is its final answer, or on failure the reason, what it last did, and the session to resume; `usage` sums its model calls. */
	const run = async (
		agent: Agent,
		task: string,
		sessionDir: string | undefined,
		session: string,
		signal: AbortSignal | undefined,
		hooks: RunHooks = {},
		timeout = timeoutSeconds,
	): Promise<Outcome> => {
		const cwd = options.cwd();
		const waiting: { agent: string; messages: string[]; inbox?: string } = queued.get(session) ?? { agent: agent.name, messages: [] };
		queued.set(session, waiting);
		try {
			await acquire(signal);
		} catch (error) {
			queued.delete(session);
			throw error;
		}
		const id = `sub${next++}`;
		let timer: NodeJS.Timeout | undefined;
		let warning: NodeJS.Timeout | undefined;
		let watch: NodeJS.Timeout | undefined;
		let stopFollowing: (() => void) | undefined;
		let pane: Pane | undefined;
		try {
			if (signal?.aborted) throw new Error("Cancelled before the child started.");
			const link = sessionDir ? join(sessionDir, `${session}.link`) : undefined;
			if (link) {
				mkdirSync(link, { recursive: true });
				writeFileSync(eventsFile(link), "");
				writeFileSync(inboxFile(link), "");
				waiting.inbox = inboxFile(link);
				for (const message of waiting.messages) appendLine(waiting.inbox, { text: message });
			}
			const ask = Boolean(link && hooks.onAsk);
			const host = link && hooks.pane && panes ? hostBlock() : undefined;
			const args = childArgs(agent, task, sessionDir, session, { pane: host ? hooks.pane : undefined, ask });
			const env = { ...(await options.env(cwd)), [CHILD_ENV]: "1", ...(link ? { [LINK_ENV]: link } : {}), ...(ask ? { [ASK_ENV]: "1" } : {}) };

			signal?.throwIfAborted();
			let answer = "";
			/** What the child said each time it had finished; a background job of its own can wake it for a word more. */
			const finals: string[] = [];
			let partial = "";
			let stop = "";
			let error = "";
			let stderr = "";
			let tools = 0;
			let usage: Usage | undefined;
			let typed = false;
			const exited = Promise.withResolvers<string>();
			const settled = Promise.withResolvers<string>();
			const record: Child = { id, agent: agent.name, session, started: Date.now(), progress: [], kill: () => undefined, link };
			const onLine = (line: string) => {
				let event: {
					type?: string;
					toolName?: string;
					question?: string;
					aborted?: boolean;
					code?: number;
					message?: { role?: string; stopReason?: string; errorMessage?: string; content?: unknown; usage?: Usage };
				};
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}
				if (event.type === "tool_execution_start") {
					const line = `${agent.name}: ${++tools} tool calls, now ${event.toolName ?? "?"}`;
					record.progress.push(line);
					if (record.progress.length > 20) record.progress.shift();
					hooks.onProgress?.(line);
					// A child that explores until its model or the timeout fails returns nothing; this gets an answer first.
					if (link && tools === agent.budget)
						appendLine(inboxFile(link), { text: `You have used your budget of ${tools} tool calls. Stop inspecting and give your final answer now from what you have, naming what you did not reach.` });
				}
				if (event.type === "ask" && event.question) {
					record.question = event.question;
					showCount();
					hooks.onAsk?.(event.question);
				}
				if (event.type === "typed") typed = true;
				// An aborted run means the user took the pane over; their next run's answer is the child's.
				if (event.type === "settled" && !event.aborted) settled.resolve("");
				if (event.type === "exit") exited.resolve(event.code ? `exit ${event.code}` : "");
				if (event.type !== "message_end" || event.message?.role !== "assistant") return;
				usage = addUsage(usage, event.message.usage);
				const parts = Array.isArray(event.message.content) ? (event.message.content as { type?: string; text?: string }[]) : [];
				answer = parts.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");
				if (answer.trim()) partial = answer;
				stop = event.message.stopReason ?? "";
				if (stop === "stop" && answer.trim()) finals.push(answer);
				error = event.message.errorMessage ?? "";
			};

			if (host && link) {
				const opened = await openPane(host, link, `${agent.name}: ${task.split("\n")[0]?.slice(0, 40)}`, cwd, ["pi", ...args], env, eventsFile(link));
				pane = opened;
				record.kill = () => {
					exited.resolve("stopped");
					void opened.close();
				};
				// A pane the user closed never writes its exit line.
				watch = setInterval(() => void opened.alive().then((alive) => alive || exited.resolve("its pane was closed")), 5000);
			} else {
				const child = spawn("pi", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
				record.kill = () => void child.kill("SIGTERM");
				let buffered = "";
				child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
					const lines = (buffered + chunk).split("\n");
					buffered = lines.pop() ?? "";
					for (const line of lines) onLine(line);
				});
				child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
					// pi says so for every new child session; in a failure report it reads as the cause.
					stderr = (stderr + chunk).split("\n").filter((line) => !line.startsWith("No project session found with id")).slice(-STDERR_TAIL_LINES).join("\n");
				});
				child.on("error", (spawnError) => exited.resolve(spawnError.message));
				child.on("close", (code, killedBy) => exited.resolve(code === 0 ? "" : killedBy ? `killed by ${killedBy}` : `exit ${code}`));
			}
			const kill = () => record.kill();
			children.set(id, record);
			queued.delete(session);
			showCount();
			if (link) stopFollowing = follow(eventsFile(link), onLine);
			if (signal?.aborted) kill();
			else signal?.addEventListener("abort", kill, { once: true });
			let timedOut = false;
			if (timeout > 0) {
				timer = setTimeout(() => {
					timedOut = true;
					record.progress.push(`${agent.name}: no result after ${elapsed(timeout * 1000)}; stopping`);
					kill();
				}, timeout * 1000);
				const left = Math.min(WRAP_UP_S, timeout / 4);
				if (link)
					warning = setTimeout(() => {
						appendLine(inboxFile(link), { text: `You are stopped in ${elapsed(left * 1000)}. Stop inspecting and give your final answer now from what you have, naming what you did not reach.` });
					}, (timeout - left) * 1000);
			}

			const exit = await Promise.race([exited.promise, settled.promise]);
			stopFollowing?.();
			stopFollowing = undefined;
			signal?.removeEventListener("abort", kill);
			if (!exit && answer && stop !== "error" && stop !== "aborted" && stop !== "length") {
				// A pane the user typed into is theirs to keep.
				if (typed) {
					pane?.release();
					pane = undefined;
				}
				const all = finals.join("\n\n") || answer;
				remember(session, { agent: agent.name, answer: all, failed: false });
				return { text: all, failed: false, usage };
			}
			const failure = timedOut ? `timed out after ${timeout}s` : exit;
			const reason = [failure, stop === "error" || stop === "aborted" || stop === "length" ? `model ${stop}` : "", !answer ? "no answer" : ""].filter(Boolean).join(", ");
			const text = [
				`${agent.name} failed (${reason}).`,
				error,
				stderr.trim() && `stderr:\n${stderr.trim()}`,
				// What it found before it stopped is worth more than the reason alone.
				partial && `Partial answer:\n${partial}`,
				record.progress.length > 0 && `Last activity:\n${record.progress.slice(-3).join("\n")}`,
				// The child's transcript outlives the failure; its id is the handle to continue it.
				sessionDir && sessionExists(sessionDir, session) && `session ${session}; resume it with { agent: "${agent.name}", resume: "${session}" }`,
			]
				.filter(Boolean)
				.join("\n");
			remember(session, { agent: agent.name, answer: text, failed: true, partial: partial || undefined });
			const dropped = stop === "error" && isRetryableAssistantError({ role: "assistant", stopReason: "error", errorMessage: error } as Parameters<typeof isRetryableAssistantError>[0]);
			return { text, failed: true, usage, rateLimited: PROVIDER_LIMIT.test(error), dropped };
		} finally {
			clearTimeout(timer);
			clearTimeout(warning);
			clearInterval(watch);
			stopFollowing?.();
			void pane?.close();
			children.delete(id);
			queued.delete(session);
			showCount();
			release();
		}
	};

	/** Models to try after the agent's own when its provider refuses the request. */
	const fallbacks = (ctx: ExtensionContext, agent: Agent): string[] => {
		const available = new Set(ctx.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`));
		const seen = new Set<string>();
		const out: string[] = [];
		const keyOf = (spec: string | undefined) => {
			const parsed = spec ? parseModelSpec(spec) : undefined;
			return parsed ? `${parsed.provider}/${parsed.id}` : undefined;
		};
		const primary = keyOf(agent.model) ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
		const add = (spec: string | undefined) => {
			const key = keyOf(spec);
			if (!spec || !key || key === primary || seen.has(key) || !available.has(key)) return;
			seen.add(key);
			out.push(spec);
		};
		add(ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
		try {
			const file = process.env.PI_CHECK_CONFIG ?? join(getAgentDir(), "check.json");
			const config = JSON.parse(readFileSync(file, "utf8")) as { models?: unknown };
			if (Array.isArray(config.models)) for (const model of config.models) if (typeof model === "string") add(model);
		} catch {}
		for (const scoped of ctx.scopedModels ?? []) add(`${scoped.model.provider}/${scoped.model.id}`);
		for (const model of ctx.modelRegistry.getAvailable()) add(`${model.provider}/${model.id}`);
		return out.slice(0, 4);
	};

	/** Runs one child, retrying on the next model when its provider refuses the request, and on its own once a lost connection had time to return. */
	const runWithFallback = async (
		ctx: ExtensionContext,
		agent: Agent,
		task: string,
		sessionDir: string | undefined,
		session: string,
		signal: AbortSignal | undefined,
		hooks: RunHooks = {},
		timeout = timeoutSeconds,
	): Promise<Outcome> => {
		const models = fallbacks(ctx, agent);
		let current = agent;
		const own = agent.model ? parseModelSpec(agent.model) : undefined;
		// A model nobody is signed in to fails before its first request; only the user can sign in, so the notice is theirs.
		if (own && !ctx.modelRegistry.getAvailable().some((model) => model.provider === own.provider && model.id === own.id)) {
			const next = models.shift();
			if (!next) return { text: `${agent.name} did not start: its model ${agent.model} has no sign-in, and no other model does.`, failed: true };
			ctx.ui.notify(`${agent.name}'s model ${agent.model} is not available; it runs on ${next}. /subagents ${agent.name} picks another.`, "warning");
			current = onModel(agent, next);
		}
		let prompt = task;
		let usage: Usage | undefined;
		const waits = [...RECONNECT_S];
		for (;;) {
			const outcome = await run(current, prompt, sessionDir, session, signal, hooks, timeout);
			usage = addUsage(usage, outcome.usage);
			const last = { ...outcome, usage };
			if (!outcome.failed || signal?.aborted || closed) return last;
			const next = outcome.rateLimited ? models.shift() : undefined;
			const wait = !outcome.rateLimited && outcome.dropped ? waits.shift() : undefined;
			if (next) current = onModel(agent, next);
			else if (wait !== undefined) {
				hooks.onProgress?.(`${agent.name}: lost its connection, trying again in ${wait}s`);
				// Listed as waiting, so status shows it and a message reaches its next start.
				queued.set(session, { agent: agent.name, messages: [] });
				await new Promise<void>((done) => {
					const timer = setTimeout(done, wait * 1000);
					signal?.addEventListener("abort", () => (clearTimeout(timer), done()), { once: true });
				});
				if (signal?.aborted || closed) {
					queued.delete(session);
					return last;
				}
			} else return last;
			// A child without a saved transcript has to start over.
			prompt = sessionDir && sessionExists(sessionDir, session) ? `${next ? "The previous request was rate-limited." : "The connection to the model dropped."} Continue from where you stopped and give your final answer.` : task;
		}
	};

	pi.on("session_shutdown", () => {
		closed = true;
		// The waiters wake, see `closed`, and stop instead of taking a freed slot.
		for (const resume of waiting.splice(0)) resume();
		for (const child of children.values()) child.kill();
	});

	const listed = agents.filter((agent) => !agent.hidden);
	const known = () => listed.map((agent) => agent.name).join(", ");
	/** The agent as this session runs it; one the user turned off is refused. */
	const prepared = (ctx: ExtensionContext, name: string, level?: Level): Agent => {
		const agent = agents.find((candidate) => candidate.name === name);
		if (!agent) throw new Error(`No agent "${name}"; known: ${known()}.`);
		if (agentOff(ctx, name)) throw new Error(`${name} is off for this session; the user turned it off with /subagents.`);
		const model = agentModel(ctx, agent, level);
		return model ? onModel(agent, model) : agent;
	};
	/** The agents this session may run: a list without the ones the user turned off keeps the model from calling them. */
	const levelParam = Type.Optional(Type.Union([Type.Literal("light"), Type.Literal("normal"), Type.Literal("strong")], { description: "How strong a model it runs on: light for a plain lookup, strong for hard judgment. Up to the level the user allows, which is the default." }));
	const paramsFor = (on: Agent[]) => Type.Object({
		agent: Type.Optional(Type.String({ description: on.length > 0 ? `One of: ${on.map((agent) => agent.name).join(", ")}.` : "None: the user turned every agent off with /subagents." })),
		task: Type.Optional(
			Type.String({ description: "The whole assignment: the question, the file paths and facts you already have, and what to return. Leave it out when resume is given." }),
		),
		resume: Type.Optional(
			Type.String({ description: "Session id of an earlier child of the same agent, to continue it with its transcript instead of starting fresh." }),
		),
		level: levelParam,
		background: Type.Optional(Type.Boolean({ description: "Return at once; you are woken with the result." })),
		briefs: Type.Optional(
			Type.Array(Type.Object({ agent: Type.String(), task: Type.String(), level: levelParam }), {
				description: "Several children in one call, each at most maxConcurrent at a time; returns one section per brief and fails only if every child failed.",
			}),
		),
		action: Type.Optional(
			Type.Union([Type.Literal("status"), Type.Literal("send"), Type.Literal("kill")], {
				description:
					"status: list running children, or with session show that child's progress and transcript tail. send: give a running child a message, which answers the question it asked or else steers it after its current tool call. kill: stop a running child by session.",
			}),
		),
		session: Type.Optional(Type.String({ description: "status, send, kill: the child session id from its launch or a previous status." })),
		message: Type.Optional(Type.String({ description: "send: the answer or the new instruction." })),
		timeout: Type.Optional(Type.Number({ description: `Seconds before a child is stopped; 0 disables it. Default ${timeoutSeconds}.` })),
	});
	const childInfo = Type.Object({
		agent: Type.String(), session: Type.String(), status: Type.String(), question: Type.Optional(Type.String()),
		resumable: Type.Boolean(), partial: Type.Optional(Type.String()),
	});
	const outputSchema = Type.Object({
		...childInfo.properties,
		job: Type.Optional(Type.String()),
		children: Type.Optional(Type.Array(childInfo)),
		answer: Type.String({ description: "The child's final answer, why it failed, or its progress." }),
	});
	const text = (
		value: string,
		agent: string,
		status: "done" | "failed" | "running" | "background" | "asking" | "queued" | "unknown",
		session: string,
		usage?: Usage,
		fields: Partial<Static<typeof outputSchema>> = {},
	): AgentToolResult<undefined> & { structuredContent: Static<typeof outputSchema> } => ({
		content: [{ type: "text", text: value }],
		details: undefined,
		usage,
		isError: status === "failed",
		structuredContent: { agent, status, answer: status === "background" ? "" : value, session, resumable: false, ...fields },
	});
	const params = paramsFor(listed);
	const describe = (on: Agent[]) =>
		`Run read-only children with task and paths; they start without this conversation. briefs runs several (limit ${limit}). background or an interrupt returns a job; completion wakes you. status shows running, queued, asking (use send), done, or failed. Only send to live children; resume a finished session with the same agent if resumable. A provider rate limit retries on the next available model, a lost connection on the same one. Failures preserve partial findings. Timeout ${timeoutSeconds}s (0 disables).\nAgents:\n${on.length > 0 ? on.map((agent) => `- ${agent.name}: ${agent.description}`).join("\n") : "none: the user turned every agent off with /subagents."}`;
	const snippet = (on: Agent[]) => `Delegate to a read-only child agent (${on.map((agent) => agent.name).join(", ") || "every one is off in this session"})`;

	const tool = defineTool({
		name: "subagent",
		label: "Subagent",
		description: describe(listed),
		promptSnippet: snippet(listed),
		parameters: params,
		outputSchema,
		async execute(id, input: Static<typeof params>, signal, onUpdate, ctx) {
			const sessionFile = ctx.sessionManager.getSessionFile();
			const owner = ctx.sessionManager.getSessionId();
			const sessionDir = sessionFile ? join(ctx.sessionManager.getSessionDir(), "subagents", owner) : undefined;
			const running = [...children.values()];
			const terminal = (session: string) => {
				const partial = answers.get(session)?.partial;
				return { resumable: !!sessionDir && sessionExists(sessionDir, session), ...(partial ? { partial } : {}) };
			};
			if (ctx.hasUI) ui = ctx.ui;
			const pane = { trusted: ctx.isProjectTrusted() };
			if (input.action === "send") {
				if (!input.session || !input.message) throw new Error("send needs the child's session id and a message; status lists the running children.");
				const target = running.find((child) => child.session === input.session);
				const waiting = target ? undefined : queued.get(input.session);
				if (waiting) {
					if (!sessionDir) throw new Error("This session is unsaved, so its children have no channel for messages.");
					if (waiting.inbox) appendLine(waiting.inbox, { text: input.message });
					else waiting.messages.push(input.message);
					return text(`${waiting.agent} is starting or waiting for a slot (at most ${limit} run at once); it reads the message when it starts.`, waiting.agent, "background", input.session);
				}
				if (!target) {
					const done = answers.get(input.session);
					const info = terminal(input.session);
					if (!done && !info.resumable) throw new Error(`No child session ${input.session}.`);
					const next = info.resumable ? `Use resume: "${input.session}" with the same agent.` : "No saved transcript; start a new child.";
					return text(`Message not sent: child finished. ${next}`, done?.agent ?? "", "failed", input.session, undefined, info);
				}
				if (!target.link) throw new Error("This session is unsaved, so its children have no channel for messages.");
				const question = target.question;
				target.question = undefined;
				const task = trackedJob(owner, input.session);
				if (task?.kind === "subagent" && question) {
					task.question = undefined;
					task.attention = Promise.withResolvers<void>();
				}
				showCount();
				appendLine(inboxFile(target.link), { text: input.message });
				return text(
					question ? `Answered ${target.agent}'s question; it carries on.` : `Sent to ${target.agent}; it reads the message after its current tool call.`,
					target.agent,
					"running",
					input.session,
				);
			}
			if (input.action === "kill") {
				if (!input.session) throw new Error("kill needs the child's session id; status lists them.");
				const target = running.find((child) => child.session === input.session);
				if (!target) throw new Error(`No running child session ${input.session}.`);
				target.kill();
				return text(`Stopping ${target.agent} (session ${input.session}); its failure wakes you with what it last did and the session to resume.`, target.agent, "done", input.session);
			}
			if (input.action === "status") {
				if (!input.session) {
					const rows = [
						...running.map(
							(child) => `${child.id} ${child.agent} session ${child.session} ${elapsed(Date.now() - child.started)}: ${child.question ? `asks: ${child.question}` : (child.progress.at(-1) ?? "starting")}`,
						),
						...[...queued].map(([session, waiting]) => `${waiting.agent} session ${session}: waiting to start`),
					];
					const children = [
						...running.map(({ agent, session, question }) => ({ agent, session, status: question ? "asking" : "running", resumable: false, ...(question ? { question } : {}) })),
						...[...queued].map(([session, { agent }]) => ({ agent, session, status: "queued", resumable: false })),
					];
					return text(rows.join("\n") || "No subagents running.", "", "done", "", undefined, { children });
				}
				const waiting = queued.get(input.session);
				if (waiting) return text("Waiting to start.", waiting.agent, "queued", input.session);
				const child = running.find((entry) => entry.session === input.session);
				const done = child ? undefined : answers.get(input.session);
				const tail = done || !sessionDir ? [] : sessionTail(sessionDir, input.session);
				const head = child
					? `${child.agent} ${child.id} running ${elapsed(Date.now() - child.started)}: ${child.question ? `asks: ${child.question}` : (child.progress.at(-1) ?? "starting")}`
					: done
						? `${done.agent} finished${done.failed ? " (failed)" : ""}:`
						: `No running child for session ${input.session}; its transcript's last activity:`;
				const body = done ? done.answer : tail.length > 0 ? tail.join("\n") : "(no transcript for this session)";
				const status = child ? (child.question ? "asking" : "running") : done ? (done.failed ? "failed" : "done") : "unknown";
				return text([head, body].join("\n"), child?.agent ?? done?.agent ?? "", status, input.session, undefined,
					child ? (child.question ? { question: child.question } : {}) : terminal(input.session));
			}
			const cancel = new AbortController();
			const cwd = options.cwd();
			/** Tracks work that outlives this call as job `id`; its end wakes the session. */
			const report = (id: string, label: string, title: (end: string) => string, work: ReturnType<typeof run>) => {
				const job = trackJob(owner, id, "subagent", label, cwd, work, () => cancel.abort());
				onCompletion(job, () => {
					if (closed) return;
					const error = job.status !== "done";
					sendWake(pi, "subagent", `${title(error ? "failed" : "finished")}:\n${job.result}`, { error, usage: job.usage });
				});
				return job;
			};
			if (input.briefs?.length) {
				// Every brief is resolved before a child starts, so a bad one cannot leave the others running unheard.
				const briefs = input.briefs.map((brief) => ({ ...brief, found: prepared(ctx, brief.agent, brief.level), session: randomUUID() }));
				const names = briefs.map((brief) => brief.agent).join(", ");
				const fanOut = async (signal: AbortSignal) => {
					const results = await Promise.all(
						briefs.map(async (brief) => {
							const outcome = await runWithFallback(ctx, brief.found, brief.task, sessionDir, brief.session, signal, { pane }, input.timeout);
							return {
								info: { agent: brief.agent, session: brief.session, status: outcome.failed ? "failed" : "done", ...terminal(brief.session) },
								failed: outcome.failed,
								usage: outcome.usage,
								text: `${outcome.failed ? "FAILED" : "DONE"} ${brief.agent} (session ${brief.session}):\n${outcome.text}`,
							};
						}),
					);
					return {
						text: results.map((result) => result.text).join("\n\n"),
						// One failed brief must not cost a script the answers of the others.
						failed: results.every((result) => result.failed),
						usage: results.reduce<Usage | undefined>((total, result) => addUsage(total, result.usage), undefined),
						children: results.map((result) => result.info),
					};
				};
				const toBackground = (work: ReturnType<typeof fanOut>, why: string) => {
					report(id, `briefs: ${names}`, (end) => `Subagents ${names} ${end} (job ${id})`, work);
					const children = briefs.map(({ agent, session }) => ({ agent, session, status: "running", resumable: false }));
					return text(`${why} as job ${id}: ${briefs.map(({ agent, session }) => `${agent} (session ${session})`).join(", ")}. job waits on it or kills it, and you are woken with every answer.`, "fan-out", "background", "", undefined, { job: id, children });
				};
				if (input.background) return toBackground(fanOut(cancel.signal), "Launched in the background");
				const outcome = await untilInterrupt(id, signal, (own) => fanOut(AbortSignal.any([own, cancel.signal])));
				if (!("value" in outcome)) return toBackground(outcome.background, "The user interrupted; the children moved to the background");
				const { text: answer, failed, usage, children } = outcome.value;
				return text(answer, "fan-out", failed ? "failed" : "done", "", usage, { children });
			}
			if (!input.agent) throw new Error(`subagent needs an agent; known: ${known()}.`);
			const agent = prepared(ctx, input.agent, input.level);
			const task = input.task?.trim() || (input.resume ? "You were interrupted mid-task. Continue from where you stopped and give your final answer." : "");
			if (!task) throw new Error("subagent needs a task, unless resume names a session to continue.");
			if (input.resume && !(sessionDir && sessionExists(sessionDir, input.resume)))
				throw new Error(`No child session ${input.resume} to resume; children live in ${sessionDir ?? "no directory, because this session is unsaved"}.`);
			const session = input.resume ?? randomUUID();
			if (queued.has(session) || running.some((child) => child.session === session)) throw new Error("This child is still running. Use send.");
			let asked: string | undefined;
			const toBackground = (work: ReturnType<typeof run>) => {
				report(session, `${agent.name}: ${task.split("\n")[0]?.slice(0, 80)}`, (end) => `Subagent ${agent.name} ${end} (session ${session})`, work).question = asked;
			};
			const answerWith = `Answer with { action: "send", session: "${session}", message }; it waits, and you are woken with its result.`;
			const wakeToAnswer = (question: string) => {
				const job = trackedJob(owner, session);
				if (job?.kind === "subagent") {
					job.question = question;
					job.attention?.resolve();
				}
				if (!closed) sendWake(pi, "subagent", `Subagent ${agent.name} asks (session ${session}):\n${question}\n${answerWith}`, {});
			};
			if (input.background) {
				// A background child outlives the tool call, so the call's signal does not cancel it.
				toBackground(runWithFallback(ctx, agent, task, sessionDir, session, cancel.signal, { pane, onAsk: wakeToAnswer }, input.timeout));
				return text(
					`Launched ${agent.name} in the background as session ${session}; status with { action: "status", session: "${session}" } shows what it is doing, send steers it, job waits on it as ${session}, kill stops it, and you are woken with its result or failure.`,
					agent.name,
					"background",
					session, undefined, { job: session },
				);
			}
			const outcome = await untilInterrupt(id, signal, (childSignal, attached, detach) =>
				runWithFallback(
					ctx,
					agent,
					task,
					sessionDir,
					session,
					AbortSignal.any([childSignal, cancel.signal]),
					{
						pane,
						onProgress: (line) => {
							if (attached()) onUpdate?.({ content: [{ type: "text", text: line }], details: undefined });
						},
						// This call must return for the agent to answer; the child carries on in the background.
						onAsk: (question) => {
							if (!attached()) return wakeToAnswer(question);
							asked = question;
							detach();
						},
					},
					input.timeout,
				),
			);
			if ("value" in outcome) return text(outcome.value.text, agent.name, outcome.value.failed ? "failed" : "done", session, outcome.value.usage, terminal(session));
			toBackground(outcome.background);
			return text(
				asked
					? `${agent.name} asks:\n${asked}\n${answerWith}`
					: `The user interrupted; ${agent.name} moved to the background as session ${session}. status with { action: "status", session: "${session}" } shows what it is doing, send steers it, kill stops it, and you are woken with its result or failure.`,
				agent.name,
				asked ? "asking" : "background",
				session, undefined, { job: session, ...(asked ? { question: asked } : {}) },
			);
		},
	});
	pi.registerTool(tool);
	/** The agents the registered tool lists; it is registered again only when the session turns one off or on. */
	let shown = listed;
	const sync = (ctx: ExtensionContext) => {
		const on = listed.filter((agent) => !agentOff(ctx, agent.name));
		if (on.length === shown.length && on.every((agent, i) => agent === shown[i])) return;
		shown = on;
		pi.registerTool({ ...tool, description: describe(on), promptSnippet: snippet(on), parameters: paramsFor(on) });
	};

	const allowance: Record<Level, string> = {
		light: " The user keeps them on light models now, whatever `level` a call names.",
		normal: "",
		strong: " The user allows strong models now, and a call without a `level` gets one: name a lower level for work that does not need it.",
	};
	// The prompt's advice on delegating follows the agents the user left on, so it never sends the agent to one that is off.
	if (!process.env[CHILD_ENV])
		pi.on("before_agent_start", (event, ctx) => {
			const delegation = listed.some((agent) => !agentOff(ctx, agent.name))
				? `Delegate to the agents \`subagent\` lists only to save context: to find code you cannot locate in two searches, or for a question that needs web sources or judgment. Children never edit files. Put the paths and facts you have in the task.${allowance[allowedLevel(ctx)]}`
				: `The user turned subagents off for this session: explore, research, and do the whole task yourself, and launch no child agents.${agentOff(ctx, "checker") ? "" : " `check` still works."}`;
			event.systemPromptOptions.sections = { ...event.systemPromptOptions.sections, delegation };
		});

	let available: string[] = [];
	// pi restores session state per branch, so the saved overrides are re-read on every branch change.
	const restore = (_event: unknown, ctx: ExtensionContext) => {
		restoreOverrides(ctx);
		sync(ctx);
		available = ctx.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`);
	};
	pi.on("session_start", restore);
	pi.on("session_tree", restore);

	const stateOf = (ctx: ExtensionContext, agent: Agent) => {
		const model = agentModel(ctx, agent);
		return agentOff(ctx, agent.name) ? "off" : model ? `${model} (this session)` : `${agent.model ?? "pi's default model"} (default)`;
	};
	/** Applies a model, off, on, or default to `agent`; returns what is wrong with `value`, if anything. */
	const apply = (ctx: ExtensionContext, agent: Agent, value: string): string | undefined => {
		if (value === "off" || value === "on") return void setAgent(pi, ctx, agent.name, { off: value === "off" });
		if (value === "default") return void setAgent(pi, ctx, agent.name, { model: undefined, off: false });
		const spec = parseModelSpec(value);
		if (!spec) return `Expected provider/model[:level], off, on, or default, got "${value}".`;
		if (!ctx.modelRegistry.find(spec.provider, spec.id)) return `Unknown model ${spec.provider}/${spec.id}.`;
		setAgent(pi, ctx, agent.name, { model: value, off: false });
	};
	const pick = async (ctx: ExtensionCommandContext, chosen?: Agent) => {
		const rows = agents.map((agent) => `${agent.name}: ${stateOf(ctx, agent)}`);
		const agent = chosen ?? agents[rows.indexOf((await ctx.ui.select("Subagent to change for this session", rows)) ?? "")];
		if (!agent) return;
		const usual = `Default: ${agent.model ?? "pi's default model"}`;
		const models = ctx.scopedModels.length > 0 ? ctx.scopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`) : available;
		const model = await ctx.ui.select(`Model for ${agent.name}`, [usual, "Off", ...models]);
		if (!model) return;
		if (model === usual || model === "Off") return void apply(ctx, agent, model === "Off" ? "off" : "default");
		const current = parseModelSpec(agentModel(ctx, agent) ?? agent.model ?? "")?.level ?? "medium";
		const level = await ctx.ui.select(`Thinking level for ${agent.name}`, [`${current} (current)`, ...THINKING_LEVELS.filter((candidate) => candidate !== current)]);
		if (level) apply(ctx, agent, `${model}:${level.replace(/ \(current\)$/, "")}`);
	};

	pi.registerCommand("subagents", {
		description:
			"Set how strong the subagents' models may be, choose one agent's model, or turn subagents off: /subagents [light | normal | strong | <agent> [<provider/model[:level]> | off | on | default] | off | on | reset | <n> at once]",
		getArgumentCompletions: (prefix) => {
			const space = prefix.search(/\s/);
			if (space < 0) return [...LEVELS, ...agents.map((agent) => agent.name), "off", "on", "reset"].filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
			const typed = prefix.slice(space).trimStart();
			const colon = typed.lastIndexOf(":");
			const values = typed.includes("/") && colon > typed.indexOf("/") ? THINKING_LEVELS.map((level) => `${typed.slice(0, colon + 1)}${level}`) : ["off", "on", "default", ...available];
			return values.filter((value) => value.startsWith(typed)).map((value) => ({ value: `${prefix.slice(0, space)} ${value}`, label: value }));
		},
		handler: async (args, ctx) => {
			const [first = "", second = ""] = args.trim().split(/\s+/);
			const named = agents.find((agent) => agent.name === first);
			if (/^\d+$/.test(first) && Number(first) > 0) {
				limit = Number(first);
				for (const resume of waiting.splice(0)) resume();
			} else if (first === "off" || first === "on") {
				// The checker is reached through check, so only its own name turns it off.
				setAgent(pi, ctx, listed.map((agent) => agent.name), { off: first === "off" });
			} else if (first === "reset") resetOverrides(pi, ctx);
			else if ((LEVELS as readonly string[]).includes(first)) setLevel(pi, ctx, first as Level);
			else if (named && second) {
				const problem = apply(ctx, named, second);
				if (problem) return ctx.ui.notify(problem, "error");
			} else if (named || !first) {
				if (ctx.hasUI) await pick(ctx, named);
			} else return ctx.ui.notify(`No agent "${first}"; known: ${agents.map((agent) => agent.name).join(", ")}.`, "error");
			sync(ctx);
			const running = [...children.values()].map((child) => `${child.id} ${child.agent} ${child.session} ${elapsed(Date.now() - child.started)}: ${child.progress.at(-1) ?? "starting"}`).join("\n") || "none";
			ctx.ui.notify(
				`Subagents: ${allowedLevel(ctx)} models, at most ${limit} at once, timeout ${timeoutSeconds}s\n${agents.map((agent) => `${agent.name}: ${stateOf(ctx, agent)}`).join("\n")}\nrunning:\n${running}\nwaiting: ${waiting.length}`,
				"info",
			);
		},
	});

	pi.registerCommand("btw", {
		description: "Open a read-only side session in a pane, forked from this one, to ask it questions; nothing it reads or says enters this conversation.",
		handler: async (args, ctx) => {
			const question = args.trim();
			if (!agents.some((candidate) => candidate.name === "btw")) return ctx.ui.notify("No btw agent in the agents directory.", "error");
			if (agentOff(ctx, "btw")) return ctx.ui.notify("btw is off for this session; /subagents btw on turns it back on.", "error");
			const btw = prepared(ctx, "btw");
			const parent = ctx.sessionManager.getSessionFile();
			const host = hostBlock();
			if (!host || !parent) {
				if (!question) return ctx.ui.notify("Usage: /btw <question>; follow-ups need a Rex pane and a saved session.", "error");
				ctx.ui.setStatus("btw", "thinking");
				try {
					const outcome = await runWithFallback(ctx, btw, sessionDigest(ctx.sessionManager.getBranch() as Entry[], question, parent), undefined, randomUUID(), undefined, {}, 120);
					pi.appendEntry("btw", { question, answer: outcome.text });
					ctx.ui.notify(outcome.text, outcome.failed ? "error" : "info");
				} finally {
					ctx.ui.setStatus("btw", undefined);
				}
				return;
			}
			const session = randomUUID();
			const link = join(ctx.sessionManager.getSessionDir(), "btw", ctx.sessionManager.getSessionId(), `${session}.link`);
			mkdirSync(link, { recursive: true });
			const events = eventsFile(link);
			writeFileSync(events, "");
			const cwd = options.cwd();
			const side = `This pane is a read-only side session, forked from the main session when it opened: the messages above are its thread. The main session's transcript, newest last, is ${parent}; read its end for anything the main session did after the fork. This conversation stays here and never enters the main session.`;
			const argv = ["pi", ...childArgs(btw, question, ctx.sessionManager.getSessionDir(), session, { pane: { trusted: ctx.isProjectTrusted() }, fork: parent, extraPrompt: side })];
			try {
				// This pane outlives the command and the user closes it whenever, so it must not join the column subagent panes tile in.
				(await openPane(host, link, `btw: ${question.split("\n")[0]?.slice(0, 40) || "side session"}`, cwd, argv, await options.env(cwd), events, { focus: true })).release();
				pi.appendEntry("btw", { question, session });
				ctx.ui.notify(`Opened btw session ${session} in a pane.`, "info");
			} catch (error) {
				ctx.ui.notify(`Could not open a btw pane: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
