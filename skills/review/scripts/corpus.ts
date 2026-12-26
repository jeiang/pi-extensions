import { readFileSync } from "node:fs";

/** A call a script made, from the result's nestedCalls record. */
export interface Nested {
	name: string;
	/** The arguments as JSON: whole for run, cut at 2,500 characters for other tools. */
	args: string;
	status: string;
	ms: number;
	error?: string;
}

/** A tool call the model made. */
export interface Call {
	ts: string;
	name: string;
	model: string;
	/** The script of a codemode call. */
	code?: string;
	/** The arguments of any other call, as JSON cut at 2,500 characters. */
	args?: string;
	failed: boolean;
	completed?: boolean;
	/** Whether the full tool result carried a Hints block, before clipping. */
	hinted?: boolean;
	ms: number;
	/** The start of the result: 2,500 characters of a failure, 700 of a success. */
	out: string;
	nested: Nested[];
}

export interface ModelUse {
	requests: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	cacheWriteCost: number;
}

/** A request that wrote most of the context to the cache again instead of reading it. */
export interface Rewrite {
	ts: string;
	model: string;
	why: string;
	tokens: number;
	cost: number;
}

/** One transcript, reduced to what the report counts. */
export interface Session {
	/** The transcript's path under the sessions directory. */
	file: string;
	kind: "main" | "sub";
	/** The directory pi names after the session's working directory. */
	project: string;
	start: string;
	end: string;
	models: Record<string, ModelUse>;
	users: { ts: string; text: string }[];
	/** What the agent ended a run with. */
	replies: { ts: string; text: string }[];
	calls: Call[];
	/** Each time a skill's text reached the model: read by the agent, or typed by the user as /skill:. */
	skills: { ts: string; name: string; by: "agent" | "user" }[];
	/** The files that edit, write, and replace calls changed, each once. */
	edited: string[];
	/** Provider errors, as the assistant message reported them. */
	errors: { ts: string; model: string; text: string }[];
	rewrites: Rewrite[];
}

export const loadCorpus = (file: string): Session[] =>
	readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Session);

/** The Monday that starts the local week of `ts`, as MM-DD. */
export function weekOf(ts: string): string {
	const day = new Date(ts);
	day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
	return `${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}

/** `provider/model` without the provider and a trailing date stamp, with `sub:` before a subagent's. */
export const modelLabel = (session: Session, model: string) => `${session.kind === "sub" ? "sub:" : ""}${model.replace(/^.*\//, "").replace(/-\d{4,8}$/, "")}`;
