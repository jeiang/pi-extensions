import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getAgentDir, parseSessionEntries, type SessionEntry, type SessionHeader } from "@earendil-works/pi-coding-agent";
import { attribute } from "../footer/cost.ts";
import { hideSecrets } from "../guards/secrets.ts";
import { clip } from "../workspace/subagent.ts";

export const NOTE = "history";
/** What a session did outside the conversation, which pi's transcript does not hold. */
export interface Note {
	kind: "Commit" | "Merge" | "Deploy" | "Restart" | "Harness";
	text: string;
	hash?: string;
	url?: string;
}

/** A longer message holds pasted text. Its end counts too, since the request often stands behind the paste. */
const MAX_MESSAGE = 2500;
const MESSAGE_END = 500;

export const historyDir = (...path: string[]) => join(getAgentDir(), "history", ...path);

/** `text` without its secrets, those only this session knows by their placeholders included. Shorten it only afterwards: half a secret looks like none. */
export const masked = (text: string) => hideSecrets(text).replace(/<secret:\d+>/g, "[secret]");

/** The name of the repository `dir` is in, which for a linked worktree is that of its main checkout; without one, the directory's own. */
export function repositoryOf(dir: string): string {
	for (let at = dir; at !== dirname(at); at = dirname(at)) {
		const git = join(at, ".git");
		const found = statSync(git, { throwIfNoEntry: false });
		if (found) return basename((found.isFile() && /^gitdir: (.*)\/\.git\/worktrees\//.exec(readFileSync(git, "utf8"))?.[1]) || at);
	}
	return basename(dir) || "root";
}

const date = (at: string) => new Date(at).toLocaleDateString("en-CA");
const time = (at: string) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

export type Content = string | readonly { type: string; text?: string }[];
export const textOf = (content: Content): string => (typeof content === "string" ? content : content.map((part) => (part.type === "text" ? (part.text ?? "") : part.type === "image" ? "[image]" : "")).join("\n")).trim();

/** What the user wrote, with the text of each skill they named left out. */
export const ownWords = (text: string) => text.replace(/<skill name="([^"]+)" location="[^"]*">\n[\s\S]*?\n<\/skill>/g, "/skill:$1").trim();

function message(content: Content): string {
	const text = masked(ownWords(textOf(content)));
	const left = text.length - MAX_MESSAGE;
	return left > 0 ? `${text.slice(0, MAX_MESSAGE - MESSAGE_END)}\n[… ${left} more characters …]\n${text.slice(-MESSAGE_END)}` : text;
}

interface Card {
	questions?: { id: string; prompt: string }[];
	answers?: { id: string; selected?: { label: string }[]; custom?: string }[];
	unanswered?: boolean;
}

/** A line per question of a card: the question and what the user picked, or what the agent went on with while they were away. */
const picks = ({ questions = [], answers = [], unanswered }: Card): string[] =>
	answers.map(({ id, selected = [], custom }) => {
		const answer = [...selected.map(({ label }) => label), ...(custom ? [custom] : [])].join("; ");
		return `**${unanswered ? "Went on without you" : "You picked"}** ${clip(masked((questions.find((question) => question.id === id)?.prompt ?? id).replace(/\*\*/g, "")), 200)} → ${clip(masked(answer || "nothing"), 300)}`;
	});

const CHILDREN = new Map<string, { bytes: number; line: { at: string; text: string } }>();

/** A line per subagent of `session`, whose transcripts lie beside its own. */
function children(file: string, session: string): { at: string; text: string }[] {
	const dir = join(dirname(file), "subagents", session);
	let names: string[] = [];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
	} catch {
		// It ran none.
	}
	return names.map((name) => {
		const path = join(dir, name);
		const bytes = statSync(path).size;
		const known = CHILDREN.get(path);
		if (known?.bytes === bytes) return known.line;
		const [header, ...entries] = parseSessionEntries(readFileSync(path, "utf8")) as [SessionHeader, ...SessionEntry[]];
		const said = (role: "user" | "assistant") => entries.flatMap((entry) => (entry.type === "message" && entry.message.role === role ? [textOf(entry.message.content as Content)] : [])).filter(Boolean);
		const line = { at: header.timestamp, text: `**Subagent** ${header.id.slice(0, 8)}: ${clip(masked(said("user")[0] ?? ""), 200)} → ${clip(masked(said("assistant").at(-1) ?? "no answer"), 300)}` };
		CHILDREN.set(path, { bytes, line });
		return line;
	});
}

const noted = ({ kind, text, hash, url }: Note) => `**${kind}** ${url ? `[${url.split("/").at(-1)}](${url}) ` : ""}${masked(text)}${hash ? ` ${hash}` : ""}`;

/** A digest's first lines, `- Key: value` each, which other code reads back. */
export interface Head {
	Repository: string;
	When: string;
	Outcome?: string;
	"Cost at list price"?: string;
	Harness?: string;
	Branches?: string;
	Continues?: string;
	Session: string;
	Transcript: string;
}

/** A reply's first sentence, without the label it starts with. */
const outcome = (reply: string) => {
	const text = reply.replace(/^\s*(\*\*\w+:?\*\*:?|#+ [^\n]*)\s*/, "").replace(/\*\*/g, "");
	return clip(/^[\s\S]*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text, 240);
};

/**
 * The digest of a session, and where it belongs: what the user asked and picked, what the agent answered, and what it changed,
 * each at its time. Scripts and their output stay in the transcript.
 */
export function digestOf({ id, timestamp, cwd, parentSession }: SessionHeader, all: readonly SessionEntry[], file: string): { path: string; text: string } | undefined {
	// A fork starts with copies of its parent's entries, which are in the parent's digest.
	const entries = all.filter((entry) => entry.timestamp >= timestamp);
	const lines: { at: string; text: string; heading?: string }[] = [];
	const costs = new Map<string, Map<string, number>>();
	const harness: string[] = [];
	const branches = new Set<string>();
	let [name, last] = ["", ""];
	for (const entry of entries) {
		const at = entry.timestamp;
		const spent = attribute(entry);
		if (spent) {
			const model = entry.type === "message" && entry.message.role === "assistant" ? entry.message.model : entry.type === "usage" ? entry.model : spent[0];
			const day = costs.get(date(at)) ?? new Map<string, number>();
			costs.set(date(at), day.set(model.replace(/-\d{8}$/, ""), (day.get(model.replace(/-\d{8}$/, "")) ?? 0) + spent[1].cost.total));
		}
		if (entry.type === "custom" && entry.customType === "workspace-worktree") {
			const { branch } = (entry.data ?? {}) as { branch?: string };
			if (branch) branches.add(branch);
		} else if (entry.type === "session_info" && entry.name) name = entry.name;
		else if (entry.type === "compaction") lines.push({ at, text: "The context was compacted." });
		else if (entry.type === "custom" && entry.customType === NOTE) {
			const note = entry.data as Note;
			if (note.kind === "Harness") harness.push(note.text);
			else lines.push({ at, text: noted(note) });
		} else if (entry.type === "custom_message" && entry.customType === "plan-proposal") {
			const title = /^#+ (.+)$/m.exec(textOf(entry.content))?.[1] ?? "untitled";
			lines.push({ at, text: `**Plan** [${masked(title)}](${(entry.details as { file?: string } | undefined)?.file ?? ""})` });
		} else if (entry.type === "custom_message" && entry.customType === "handoff") lines.push({ at, text: clip(masked(textOf(entry.content)), 300) });
		else if (entry.type === "message" && entry.message.role === "user") {
			const text = message(entry.message.content as Content);
			if (text) lines.push({ at, text, heading: "You" });
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			const text = masked(textOf(entry.message.content));
			if (!text) continue;
			if (entry.message.content.some((part) => part.type === "toolCall")) lines.push({ at, text: clip(text, 300) });
			else lines.push({ at, text: (last = text), heading: "Reply" });
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "questionnaire") lines.push(...picks((entry.message.details ?? {}) as Card).map((text) => ({ at, text })));
	}
	const first = lines.find(({ heading }) => heading === "You");
	if (!first) return undefined;
	lines.push(...children(file, id));
	lines.sort((a, b) => a.at.localeCompare(b.at));

	const [from, to] = [lines[0]!.at, lines.at(-1)!.at];
	const title = masked(name) || clip(first.text, 60);
	const repository = repositoryOf(cwd);
	const head: Head = {
		Repository: `${repository}, ${cwd}`,
		When: `${date(from)} ${time(from)} to ${date(to) === date(from) ? "" : `${date(to)} `}${time(to)}`,
		...(last ? { Outcome: outcome(last) } : {}),
		"Cost at list price": [...costs].map(([day, models]) => `${day} ${[...models].filter(([, cost]) => cost >= 0.005).sort(([, a], [, b]) => b - a).map(([model, cost]) => `${model} $${cost.toFixed(2)}`).join(", ") || "nothing"}`).join("; "),
		...(harness.length > 0 ? { Harness: harness.join(", then ") } : {}),
		...(branches.size > 0 ? { Branches: [...branches].join(", ") } : {}),
		...(parentSession ? { Continues: `session ${basename(parentSession, ".jsonl").replace(/^.*_/, "")}` } : {}),
		Session: id,
		Transcript: file,
	};
	let day = "";
	let listed = false;
	const body = lines.map(({ at, text, heading }) => {
		const dated = date(at) === day ? "" : `\n## ${date(at)}\n`;
		day = date(at);
		const gap = dated || heading || !listed ? "\n" : "";
		listed = !heading;
		return `${dated}${gap}${heading ? `### ${time(at)} ${heading}\n\n${text}` : `- ${time(at)} ${text}`}`;
	});
	const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "session";
	return {
		path: historyDir(repository, `${date(timestamp)}-${slug}-${id.slice(-6)}.md`),
		text: `# ${title}\n\n${Object.entries(head).map(([key, value]) => `- ${key}: ${value}`).join("\n")}\n${body.join("\n")}\n`,
	};
}

/** Every digest, or those of one repository, by path. */
export function digests(repository?: string): string[] {
	const list = (dir: string) => {
		try {
			return readdirSync(dir);
		} catch {
			// No session has written one yet.
			return [];
		}
	};
	return (repository === undefined ? list(historyDir()) : [repository]).flatMap((name) => list(historyDir(name)).filter((file) => file.endsWith(".md")).map((file) => historyDir(name, file)));
}

/** The digest of the session `id`, which its name ends with. */
export const digestFor = (id: string): string | undefined => digests().find((path) => path.endsWith(`-${id.slice(-6)}.md`));

/** Writes a digest in one step, in place of the one the session had under another name. */
export function save({ path, text }: { path: string; text: string }, id: string) {
	const before = digestFor(id);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(`${path}.${process.pid}`, text, { mode: 0o600 });
	renameSync(`${path}.${process.pid}`, path);
	if (before && before !== path) rmSync(before, { force: true });
}

/** The costs in a digest's first lines, by day and model. */
export const costsIn = (head: Partial<Head>): { day: string; model: string; cost: number }[] =>
	(head["Cost at list price"] ?? "").split("; ").flatMap((part) => {
		const [, day = "", models = ""] = /^(\S+) (.*)$/.exec(part) ?? [];
		return [...models.matchAll(/([^\s,]+) \$([\d.]+)/g)].map(([, model = "", cost]) => ({ day, model, cost: Number(cost) }));
	});

/** What a digest says about its session in its first lines. */
export function headOf(path: string): Partial<Head> & { title: string } {
	const [title = "", , ...rest] = readFileSync(path, "utf8").split("\n", 12);
	return { title: title.replace(/^# /, ""), ...Object.fromEntries(rest.flatMap((line) => { const [, key, value] = /^- ([^:]+): (.*)$/.exec(line) ?? []; return key ? [[key, value]] : []; })) };
}
