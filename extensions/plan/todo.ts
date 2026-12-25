import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { parsedArrays } from "../workspace/arguments.ts";

/** The session entry naming the file the progress list lives in: an approved plan, or the session's todo.md. */
export const LIST = "todo";

export interface Step {
	/** `1` for a step, `1a` for a step grouped under it. */
	id: string;
	/** For a group, whether all its sub-steps are done. */
	done: boolean;
	text: string;
	/** Index of the step's line in the file. */
	line: number;
	/** Indented steps written under this one; empty for a plain step. */
	steps: Step[];
}

/** An indent (a step grouped under the one above), a bullet, the mark, and the text. */
const CHECKBOX = /^(\s*)([-*] )\[( |x|X)\] (.*)$/;

/** The label of the `index`th sub-step, 0-based: a, b, … z, aa, … */
function letter(index: number): string {
	let rest = index + 1;
	let label = "";
	while (rest > 0) {
		label = String.fromCharCode(97 + ((rest - 1) % 26)) + label;
		rest = Math.floor((rest - 1) / 26);
	}
	return label;
}

/** The checklist items of a markdown file: top-level steps, numbered from 1, with the indented steps under each. */
export function parseSteps(text: string): Step[] {
	const steps: Step[] = [];
	for (const [line, row] of text.split("\n").entries()) {
		const match = CHECKBOX.exec(row);
		if (!match) continue;
		const parent = steps.at(-1);
		const indented = (match[1]?.length ?? 0) > 0;
		const item = { done: match[3] !== " ", text: match[4] ?? "", line, steps: [] };
		if (indented && parent) parent.steps.push({ id: `${parent.id}${letter(parent.steps.length)}`, ...item });
		else steps.push({ id: String(steps.length + 1), ...item });
	}
	// A group is done once its sub-steps are, whatever its own mark says.
	for (const step of steps) if (step.steps.length > 0) step.done = step.steps.every((child) => child.done);
	return steps;
}

/** The steps that carry a mark of their own: a group's sub-steps, or a plain step. */
const leaves = (steps: Step[]): Step[] => steps.flatMap((step) => (step.steps.length > 0 ? step.steps : [step]));

const mark = (row: string, done: boolean) =>
	row.replace(CHECKBOX, (_m, indent: string, bullet: string, _mark: string, rest: string) => `${indent}${bullet}[${done ? "x" : " "}] ${rest}`);

/** `text` with step `id` checked or unchecked; a group's mark follows its sub-steps. */
export function setDone(text: string, id: string, done: boolean): string {
	const steps = parseSteps(text);
	const target = steps.flatMap((step) => [step, ...step.steps]).find((step) => step.id === id);
	if (!target) throw new Error(`No step ${id}; the list has ${steps.length}.`);
	const marks = new Map<number, boolean>();
	for (const step of [target, ...target.steps]) marks.set(step.line, done);
	const group = steps.find((step) => step.id === target.id || step.steps.some((child) => child.id === target.id));
	// A group's mark follows its sub-steps; a plain step's is the one just set.
	if (group?.steps.length) marks.set(group.line, group.steps.every((child) => marks.get(child.line) ?? child.done));
	const rows = text.split("\n");
	for (const [line, state] of marks) rows[line] = mark(rows[line] ?? "", state);
	return rows.join("\n");
}

const flatten = (item: string) => item.replace(/\n/g, " ");

/** `text` with a new unchecked step, and the steps grouped under it, after the last one, or at the end. */
export function addStep(text: string, item: string, steps: string[] = []): string {
	const last = parseSteps(text).at(-1);
	const rows = text.replace(/\n$/, "").split("\n").filter((row, i, all) => !(all.length === 1 && row === ""));
	const at = last ? (last.steps.at(-1)?.line ?? last.line) + 1 : rows.length;
	rows.splice(at, 0, `- [ ] ${flatten(item)}`, ...steps.map((step) => `  - [ ] ${flatten(step)}`));
	return `${rows.join("\n")}\n`;
}

/** `text` with a new unchecked step appended under step `id`, which becomes a group. */
export function addChildStep(text: string, id: string, item: string): string {
	const steps = parseSteps(text);
	const group = steps.find((step) => step.id === id);
	if (!group) throw new Error(`No step ${id} to add under; the list has ${steps.length}.`);
	const rows = text.replace(/\n$/, "").split("\n");
	rows.splice((group.steps.at(-1)?.line ?? group.line) + 1, 0, `  - [ ] ${flatten(item)}`);
	// An open step under a checked group makes the group open again.
	if (group.done) rows[group.line] = mark(rows[group.line] ?? "", false);
	return `${rows.join("\n")}\n`;
}

/** The step the list is at: the first one still open. */
const activeStep = (steps: Step[]): Step | undefined => leaves(steps).find((step) => !step.done);

/** One line for the status bar: done of all, and the next open step. */
export function progressLine(steps: Step[]): string | undefined {
	const all = leaves(steps);
	if (all.length === 0) return undefined;
	const done = all.filter((step) => step.done).length;
	const next = all.find((step) => !step.done);
	return next ? `☐ ${done}/${all.length} · ${next.id} ${next.text.slice(0, 44)}` : `☑ ${done}/${all.length}`;
}

/** The list as plain text, for the tool's content and the notifications: a step, then its sub-steps indented. */
export const renderSteps = (steps: Step[]): string =>
	steps
		.flatMap((step) => [
			`${step.id}. [${step.done ? "x" : " "}] ${step.text}`,
			...step.steps.map((child) => `  ${child.id}. [${child.done ? "x" : " "}] ${child.text}`),
		])
		.join("\n");

const OPEN = "☐";
const DONE = "☑";
/** Rows the collapsed tool row shows before the rest is a count. */
const PREVIEW_ROWS = 12;

/**
 * The tool row: each group with its `done/total`, a done group folded to its header while collapsed.
 * A done step is greyed and struck; the step the list is at takes the accent.
 */
function renderCard(steps: Step[], theme: Theme, expanded: boolean): string {
	if (steps.length === 0) return theme.fg("muted", "No steps.");
	const all = leaves(steps);
	const done = all.filter((step) => step.done).length;
	const active = activeStep(steps);
	const label = (step: Step) => theme.fg("dim", `${step.id}.`);
	const row = (step: Step, pad: string) => {
		const box = step.done ? theme.fg("dim", `${DONE} ${theme.strikethrough(step.text)}`) : `${OPEN} ${step.text}`;
		const body = !step.done && step.id === active?.id ? theme.fg("accent", box) : box;
		return `${pad}${label(step)} ${body}`;
	};
	const rows = [`${theme.fg("accent", DONE)} ${theme.fg("accent", theme.bold("Todo"))} ${theme.fg("dim", `${done}/${all.length} done`)}`];
	for (const step of steps) {
		if (step.steps.length === 0) {
			rows.push(row(step, ""));
			continue;
		}
		const count = theme.fg("dim", `${step.steps.filter((child) => child.done).length}/${step.steps.length}`);
		const title = step.done ? theme.fg("dim", theme.strikethrough(step.text)) : theme.fg("accent", theme.bold(step.text));
		rows.push(`${label(step)} ${title}  ${count}`);
		if (!expanded && step.done) continue;
		for (const child of step.steps) rows.push(row(child, "  "));
	}
	const shown = expanded ? rows : rows.slice(0, PREVIEW_ROWS);
	if (shown.length < rows.length) shown.push(theme.fg("muted", `… ${rows.length - shown.length} more`));
	return shown.join("\n");
}

type Entry = { type: string; customType?: string; data?: unknown };

/** The list's file: the last one the session pointed at, else todo.md in the session's directory. */
export function todoFile(entries: Entry[], sessionFile: string | undefined, sessionId = "unsaved"): string {
	const pointed = entries.filter((entry) => entry.type === "custom" && entry.customType === LIST).at(-1)?.data as { file?: string } | undefined;
	if (pointed?.file) return pointed.file;
	return sessionFile ? join(sessionFile.replace(/\.jsonl$/, ""), "todo.md") : join(tmpdir(), "pi-todo", sessionId, "todo.md");
}

export const readSteps = (file: string): Step[] => (existsSync(file) ? parseSteps(readFileSync(file, "utf8")) : []);

/** The steps of `file` that are still open, for the model; undefined when none are. */
export function openSteps(file: string): string | undefined {
	const open = leaves(readSteps(file)).filter((step) => !step.done);
	return open.length > 0 ? `Open steps in ${file}:\n${open.map((step) => `${step.id}. [ ] ${step.text}`).join("\n")}` : undefined;
}

/** The checkout's branch and changed paths; empty outside a repository. */
export function gitSummary(cwd: string): string {
	const git = (args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	try {
		const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
		const dirty = git(["status", "--short"]).trim();
		return dirty ? `${branch}\n${dirty}` : `${branch} (clean)`;
	} catch {
		return "";
	}
}

/** The `todo` tool, `/todos`, `/status`, the footer line, and the open steps a resumed session starts with. */
export function registerTodo(pi: ExtensionAPI) {
	const fileOf = (ctx: ExtensionContext) => todoFile(ctx.sessionManager.getBranch(), ctx.sessionManager.getSessionFile(), ctx.sessionManager.getSessionId());
	const show = (ctx: ExtensionContext) => ctx.ui.setStatus(LIST, progressLine(readSteps(fileOf(ctx))));

	pi.registerTool({
		name: LIST,
		label: "Todo",
		description:
			"The progress list the user sees: an approved plan's checklist, or the session's own list. list shows it; add appends a step, or a step with the steps grouped under it; toggle checks or unchecks one by id (1, then 1a, 1b for the steps grouped under 1); clear starts an empty session list. A group is done once its steps are; toggle a step to reopen it. Check off each step as you finish it.",
		promptSnippet: "Track progress the user sees: list, add, toggle, clear",
		parameters: Type.Object({
			action: StringEnum(["list", "add", "toggle", "clear"] as const),
			text: Type.Optional(Type.String({ description: "add: the step." })),
			id: Type.Optional(Type.String({ description: "add: the step to append under. toggle: the step's id from list." })),
			steps: Type.Optional(Type.Array(Type.String(), { description: "add: the steps grouped under the new one." })),
		}),
		prepareArguments: parsedArrays("steps"),
		async execute(_id, input, _signal, _onUpdate, ctx) {
			let file = fileOf(ctx);
			if (input.action === "clear") {
				file = todoFile([], ctx.sessionManager.getSessionFile(), ctx.sessionManager.getSessionId());
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, "");
				pi.appendEntry(LIST, { file });
			} else if (input.action === "add") {
				if (!input.text?.trim()) throw new Error("add needs text.");
				mkdirSync(dirname(file), { recursive: true });
				const text = existsSync(file) ? readFileSync(file, "utf8") : "";
				writeFileSync(file, input.id ? addChildStep(text, input.id, input.text.trim()) : addStep(text, input.text.trim(), input.steps ?? []));
			} else if (input.action === "toggle") {
				if (input.id === undefined) throw new Error("toggle needs id.");
				const text = existsSync(file) ? readFileSync(file, "utf8") : "";
				const step = parseSteps(text)
					.flatMap((step) => [step, ...step.steps])
					.find((candidate) => candidate.id === input.id);
				// A group is done once its steps are, so toggling a finished one means "done", not "undo every step".
				if (!(step?.done && step.steps.length > 0)) writeFileSync(file, setDone(text, input.id, !step?.done));
			}
			show(ctx);
			const steps = readSteps(file);
			return { content: [{ type: "text", text: `${file}\n${renderSteps(steps) || "(empty)"}` }], details: { file, steps } };
		},
		renderResult(result, options, theme) {
			const details = result.details as { file?: string; steps?: Step[] } | undefined;
			if (!details?.steps) return new Text(result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"), 0, 0);
			const head = details.file ? `${theme.fg("dim", details.file)}\n` : "";
			return new Text(`${head}${renderCard(details.steps, theme, options.expanded)}`, 0, 0);
		},
	});

	pi.registerCommand("todos", {
		description: "Show the progress list",
		handler: async (_args, ctx) => {
			const file = fileOf(ctx);
			ctx.ui.notify(`${file}\n${renderSteps(readSteps(file)) || "No steps yet."}`, "info");
		},
	});

	pi.registerCommand("status", {
		description: "Show the progress list and the checkout's branch and changes",
		handler: async (_args, ctx) => {
			const steps = readSteps(fileOf(ctx));
			const git = gitSummary(ctx.cwd);
			const parts = [steps.length ? `Progress (${progressLine(steps)}):\n${renderSteps(steps)}` : "No progress list yet.", git ? `Checkout:\n${git}` : ""];
			ctx.ui.notify(parts.filter(Boolean).join("\n\n"), "info");
		},
	});

	pi.on("session_start", (event, ctx) => {
		show(ctx);
		// A resumed or forked session opens with the steps still open, instead of re-deriving them.
		if (event.reason !== "resume" && event.reason !== "fork") return;
		const open = openSteps(fileOf(ctx));
		if (open) pi.sendMessage({ customType: LIST, content: `[resumed session] ${open}`, display: true }, {});
	});
	pi.on("session_tree", (_event, ctx) => show(ctx));
}
