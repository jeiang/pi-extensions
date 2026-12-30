import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, getMarkdownTheme, keyHint } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { askChecker, type Review } from "../check/review.ts";
import { scratchDir, tmpDir } from "../scratch/index.ts";
import { drawMermaid } from "../triage/mermaid.ts";
import { answersOf, openSheet, type SheetPane, type SheetRequest, sheetOf, showSheet } from "../triage/pane.ts";
import { answersText } from "../triage/sheet.ts";
import { effectsOf } from "../workspace/effects.ts";
import { hostBlock } from "../workspace/pane.ts";
import { LIST, registerTodo } from "./todo.ts";

const ENTRY = "plan";
const CONTEXT = "plan-mode-context";
const PROPOSAL = "plan-proposal";
const PROPOSE = "propose";
const REVIEW = "plan-review";
const ANNOTATE = "Read it and take notes";
/** Where the plan floats: the right half, so the prompt under the conversation stays in view. */
const PREVIEW = [0.5, 0.03, 0.48, 0.94];
/** Survives the extension reload of a new session, whose session_start applies it. */
const HANDOFF = Symbol.for("pi-extensions.plan.handoff");

interface PlanState {
	enabled: boolean;
	awaitingApproval?: boolean;
	/** The last proposed plan file. */
	file?: string;
}

interface Handoff {
	provider: string;
	id: string;
	thinkingLevel: ThinkingLevel;
	/** The approved plan, whose checklist becomes the new session's progress list. */
	file?: string;
}

const handoffSlot = globalThis as { [HANDOFF]?: Handoff };

function planDir(ctx: ExtensionContext): string {
	const file = ctx.sessionManager.getSessionFile();
	return file ? `${file.replace(/\.jsonl$/, "")}/plans` : join(tmpdir(), "pi-plans", ctx.sessionManager.getSessionId());
}

/** The session's scratch and temp directories, which plan mode allows too: notes and artifacts are not a change the user reviews. */
const scratchOf = (ctx: ExtensionContext): string => scratchDir(ctx.sessionManager.getSessionFile(), ctx.sessionManager.getSessionId());
const tmpOf = (ctx: ExtensionContext): string => tmpDir(ctx.sessionManager.getSessionFile(), ctx.sessionManager.getSessionId());

function insideDir(path: string, dir: string, cwd: string): boolean {
	const rel = relative(dir, resolve(cwd, path.replace(/^@/, "")));
	return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/");
}

/** Why a tool call would change something outside the plan, scratch, and temp directories, or undefined when it may run. */
export function planViolation(tool: string, input: Record<string, unknown>, dir: string, cwd: string, also: string[] = []): string | undefined {
	const allowed = [dir, ...also];
	const outside = `Plan mode: only files in ${allowed.join(" and ")} may change until the user approves the plan.`;
	const effect = effectsOf(tool, input, cwd);
	// A shell command, a subagent, or a tool nobody classified: the prompt forbids state changes, and only the model can tell.
	if (effect.kind === "read" || effect.kind === "opaque") return undefined;
	if (effect.kind === "mutate") {
		if (tool === "worktree") return "Plan mode: worktree changes wait until the user approves the plan.";
		if (tool === "github") return "Plan mode: pull request changes wait until the user approves the plan.";
		return outside;
	}
	if (tool === "edit" && typeof input.input === "string" && /^(REM|MV)\b/m.test(input.input)) return "Plan mode: deleting or renaming files is not allowed.";
	// No known target is not permission: a call nobody can place stays outside.
	if (effect.paths.length === 0) return outside;
	return effect.paths.every((path) => allowed.some((root) => insideDir(path, root, cwd))) ? undefined : outside;
}

function planningPrompt(dir: string, scratch: string, tmp: string): string {
	return `[PLAN MODE]
You are planning. The user reviews your plan before anything changes.

- Read-only: never create, edit, delete, or rename files outside ${dir}, the session's scratch directory ${scratch}, and its temp directory ${tmp}, and run no command that changes state (commits, installs, worktree creation, migrations, deploys, remote changes). Edit tools are blocked outside those directories.
- Find facts in the code and tools instead of asking. Ask the user, with the questionnaire tool, only about preferences or trade-offs that change the plan.
- Write the plan to ${dir}/<slug>.md, where <slug> is short kebab-case. It must stand alone: someone without this conversation executes it. Include the goal and context, the ordered concrete changes with file paths and symbols, how to verify each, and assumptions with what to do if one is wrong. End with a \`## Steps\` checklist: one \`- [ ] step\` line per change, and a step written indented under another groups into it, so a change with several parts the user watches separately is one step with its own done count. It becomes the progress list the user watches. Leave no design choice open, and do not refer to this conversation.
- When the plan is complete, call ${PROPOSE}({ title: "<slug>" }). Never ask for approval in prose. After feedback, update the same file and call ${PROPOSE} again.`;
}

function executionPrompt(plan: string, file: string, notes: string): string {
	return `Execute this approved plan step by step with full tool access. Verify each step before the next, and check it off with the todo tool (toggle by its id: 1, or 1a for a step grouped under 1) so the user sees the progress. The plan is also saved at ${file}.

${plan}${notes && `\n\n---\n\nThe user approved it with these notes, each under the part it is about. Where one differs from the plan, the note counts.\n\n${notes}`}`;
}

function checkRequest(plan: string): string {
	return `The agent proposes the plan below for the user's approval; nothing has changed yet. Review the plan, not the run: flag a step that would fail or break something, a requirement or caller the transcript shows it misses, or an assumption it relies on that a cheap check would settle. Use the same labels, or answer LGTM.

<plan>
${plan}
</plan>`;
}

/** The file a plan for `slug` lives in; a slug never leaves `dir`. */
function planPath(dir: string, slug: string): string | undefined {
	const name = slug.replace(/\.md$/, "");
	if (!/^[\w-]+$/.test(name)) return undefined;
	return join(dir, `${name}.md`);
}

/** The plan file for `slug`: the one written from `plan`, or the one already there. */
export function planFor(dir: string, slug: string, plan?: string): string | undefined {
	if (plan === undefined) return findPlan(dir, slug);
	const file = planPath(dir, slug);
	if (!file) return undefined;
	mkdirSync(dir, { recursive: true });
	writeFileSync(file, plan.endsWith("\n") ? plan : `${plan}\n`);
	return file;
}

/** The plan file for `slug`: a slug never leaves `dir`, and a name that does not exist is not another plan. */
export function findPlan(dir: string, slug: string): string | undefined {
	const file = planPath(dir, slug);
	return file && existsSync(file) ? file : undefined;
}

export default function (pi: ExtensionAPI) {
	registerTodo(pi);
	let state: PlanState = { enabled: false };
	let reviewPending = false;
	let reviewing = false;
	/** Whether the checker already sent this input's plan back; a second proposal goes straight to the user. */
	let checked = false;
	/** The checker's nits on the proposed plan, shown on the review card. */
	let notes = "";
	/** The pane that shows the plan and takes notes on it while its review is open. */
	let preview: SheetPane | undefined;
	const closePreview = async () => {
		const open = preview;
		preview = undefined;
		await open?.close();
	};

	const save = (next: PlanState, ctx: ExtensionContext) => {
		state = next;
		pi.appendEntry(ENTRY, state);
		ctx.ui.setStatus(ENTRY, state.enabled ? "plan" : undefined);
	};

	const enter = (ctx: ExtensionContext) => {
		save({ ...state, enabled: true }, ctx);
		ctx.ui.notify(`Plan mode: the plan goes in ${planDir(ctx)}`, "info");
	};

	const exit = (ctx: ExtensionContext) => {
		reviewPending = false;
		save({ ...state, enabled: false, awaitingApproval: false }, ctx);
	};

	/** Asks for the model and thinking level of the work. The session's own pair comes first, so one Enter keeps it. */
	const pickModel = async (ctx: ExtensionCommandContext, title: string): Promise<Handoff | undefined> => {
		const { model: current } = ctx;
		const level = ctx.thinkingLevel ?? "medium";
		const name = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;
		const same = current ? `${name(current)} at ${level} (current)` : undefined;
		const models = ctx.scopedModels.length > 0 ? ctx.scopedModels.map((scoped) => scoped.model) : ctx.modelRegistry.getAvailable();
		const choice = await ctx.ui.select(title, [...(same ? [same] : []), ...new Set(models.map(name))]);
		if (current && choice === same) return { provider: current.provider, id: current.id, thinkingLevel: level };
		const model = models.find((candidate) => name(candidate) === choice);
		if (!model) return undefined;
		const levels = getSupportedThinkingLevels(model);
		const usual = pi.getSettings().modelThinkingLevels?.[name(model)] ?? level;
		const thinking = await ctx.ui.select(`Thinking level for ${choice}`, levels.includes(usual) ? [usual, ...levels.filter((l) => l !== usual)] : levels);
		return thinking ? { provider: model.provider, id: model.id, thinkingLevel: thinking as ThinkingLevel } : undefined;
	};

	const use = async (ctx: ExtensionContext, { provider, id, thinkingLevel }: Handoff) => {
		const model = ctx.modelRegistry.find(provider, id);
		if (!model || !(await pi.setModel(model))) ctx.ui.notify(`Could not switch to ${provider}/${id}`, "error");
		pi.setThinkingLevel(thinkingLevel);
	};

	const review = async (ctx: ExtensionCommandContext) => {
		reviewPending = false;
		const file = state.file;
		if (!file || !existsSync(file)) {
			ctx.ui.notify("No plan to review yet: the agent proposes one with the propose tool.", "warning");
			return;
		}
		const host = hostBlock();
		const request: SheetRequest = { title: `Plan: ${basename(file, ".md")}`, source: file, answers: file.replace(/\.md$/, ".notes.json") };
		// Without a pane the card holds the whole plan.
		preview = host ? await openSheet(host, PREVIEW, request, dirname(file)).catch(() => undefined) : undefined;
		const card = notes ? `${readFileSync(file, "utf8")}\n\n---\n\n**Check**\n\n${notes}` : readFileSync(file, "utf8");
		pi.sendMessage({ customType: PROPOSAL, content: card, display: true, details: { file, notes, pane: preview !== undefined } });
		try {
			await decide(ctx, file, request);
		} finally {
			await closePreview();
		}
	};

	/** Asks what to do with the plan until the user settles it, or sends their notes from its pane. */
	const decide = async (ctx: ExtensionCommandContext, file: string, request: SheetRequest) => {
		const sent = new AbortController();
		void preview?.sent.then((done) => done && sent.abort());
		const notesOf = () => answersText(sheetOf(request), answersOf(request));
		/** Notes the agent has been given do not come back with the next version of the plan. */
		const settle = () => rmSync(request.answers, { force: true });
		const revise = (feedback: string) => {
			settle();
			pi.sendUserMessage(feedback);
		};
		const sendNotes = () => revise(`Revise the plan by my notes, each under the part it is about:\n\n${notesOf()}`);
		/** The prompt that starts the work. The pane closes first, so the user cannot add a note after they are read. */
		const kickoffPrompt = async () => {
			await closePreview();
			return executionPrompt(readFileSync(file, "utf8"), file, notesOf());
		};
		for (;;) {
			// Rex shows the first line as what pi waits for.
			const choice = await ctx.ui.select(
				`${request.title}\n${file}`,
				["Approve and execute here", "Approve and execute in a new session", ...(preview ? [] : [ANNOTATE]), "Revise with feedback", "Edit the plan", "Not now"],
				{ signal: sent.signal },
			);
			if (sent.signal.aborted) return sendNotes();
			if (choice === ANNOTATE) {
				if (await showSheet(ctx, request)) return sendNotes();
				continue;
			}
			if (choice === "Edit the plan") {
				const plan = readFileSync(file, "utf8");
				const edited = await ctx.ui.editor("Edit the plan", plan);
				if (edited !== undefined && edited !== plan) writeFileSync(file, edited);
				continue;
			}
			if (choice === "Approve and execute here") {
				const tokens = ctx.getContextUsage()?.tokens;
				const target = await pickModel(ctx, `Model for the work${tokens ? `; another one reads the ${Math.round(tokens / 1000)}k tokens of this session anew` : ""}`);
				if (!target) continue;
				if (target.provider !== ctx.model?.provider || target.id !== ctx.model.id || target.thinkingLevel !== ctx.thinkingLevel) await use(ctx, target);
				const kickoff = await kickoffPrompt();
				exit(ctx);
				pi.appendEntry(LIST, { file });
				settle();
				pi.sendUserMessage(kickoff);
				return;
			}
			if (choice === "Approve and execute in a new session") {
				const target = await pickModel(ctx, "Model for the new session");
				if (!target) continue;
				const kickoff = await kickoffPrompt();
				exit(ctx);
				handoffSlot[HANDOFF] = { ...target, file };
				const result = await ctx.newSession({
					parentSession: ctx.sessionManager.getSessionFile(),
					withSession: async (next) => {
						await next.sendUserMessage(kickoff);
					},
				});
				if (result.cancelled) {
					delete handoffSlot[HANDOFF];
					ctx.ui.notify("New session cancelled; plan mode is off. Run /plan to resume planning.", "warning");
				} else settle();
				return;
			}
			if (choice === "Revise with feedback") {
				const before = notesOf();
				const feedback = (await ctx.ui.editor("What should change in the plan?", before))?.trim();
				if (!feedback) continue;
				// The pane still takes notes while this editor is open.
				const after = notesOf();
				return revise(after === before ? feedback : `${feedback}\n\n${after}`);
			}
			ctx.ui.notify(state.enabled ? "Plan mode stays on. /plan-review reopens the plan; /plan leaves plan mode." : "Nothing changed. /plan-review reopens the plan.", "info");
			return;
		}
	};

	pi.registerTool({
		name: PROPOSE,
		label: "Propose plan",
		exposure: "deferred",
		namespace: { name: PROPOSE, description: "Submit a finished plan for the user's review, in or out of plan mode: they approve, revise, or edit it before you start." },
		description: "Submit the finished plan for the user's review, in or out of plan mode. Call it with the plan's markdown to write <slug>.md and show it, or with just the slug of a file you already wrote; the user approves, revises, or edits it.",
		parameters: Type.Object({
			title: Type.String({ description: "The plan's slug: the <slug> of <slug>.md in the session's plan directory." }),
			plan: Type.Optional(Type.String({ description: "The plan's markdown; written to <slug>.md before the review." })),
		}),
		async execute(_id, params, signal, onUpdate, ctx) {
			const dir = planDir(ctx);
			const file = planFor(dir, params.title, params.plan);
			if (!file) throw new Error(`No plan ${params.title} in ${dir}: write it as ${join(dir, `${params.title}.md`)}, or pass the plan text.`);
			const pending = checked ? undefined : askChecker(ctx, checkRequest(readFileSync(file, "utf8")), signal);
			if (pending) onUpdate?.({ content: [{ type: "text", text: "Checking the plan…" }], details: { file } });
			const advice = await pending?.catch((): Review => ({ answered: false, serious: "", nits: "" }));
			if (advice?.serious) {
				checked = true;
				const text = `Check:\n${advice.serious}\n\nWeigh these points: fix the plan file for the ones the evidence supports, reject the others in one line each, then call ${PROPOSE} again.`;
				return { content: [{ type: "text", text }], details: { file }, usage: advice.usage };
			}
			notes = advice && !advice.answered ? "The checker did not answer; this plan is unreviewed." : (advice?.nits ?? "");
			save({ ...state, file, awaitingApproval: true }, ctx);
			reviewPending = true;
			const verdict = !advice ? "" : !advice.answered ? " The checker did not answer." : notes ? " The checker left nits for the user." : " The checker found no problems.";
			return { content: [{ type: "text", text: `Plan ready for review: ${file}.${verdict} Plan directory: ${dir}.` }], details: { file, dir }, usage: advice?.usage, terminate: true };
		},
	});

	// The proposal reads like an assistant message, not the tinted box pi gives custom messages and compactions.
	pi.registerMessageRenderer<{ file?: string; notes?: string; pane?: boolean }>(PROPOSAL, (message, { expanded, outputPad }, theme) => {
		const body = typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		const title = `${theme.fg("accent", theme.bold("Plan"))}${message.details?.file ? ` ${theme.fg("muted", message.details.file)}` : ""}`;
		const card = new Container();
		card.addChild(new Text(title, outputPad, 0));
		card.addChild(new Spacer(1));
		if (message.details?.pane && !expanded) {
			if (message.details.notes) card.addChild(new Markdown(`**Check**\n\n${message.details.notes}\n`, outputPad, 0, getMarkdownTheme()));
			card.addChild(new Text(`${theme.fg("muted", "Shown in its own pane;")} ${keyHint("app.tools.expand", "to show it here")}`, outputPad, 0));
			return card;
		}
		card.addChild(new Markdown(body, outputPad, 0, getMarkdownTheme(), undefined, { transform: drawMermaid(theme) }));
		return card;
	});

	pi.registerCommand(ENTRY, {
		description: "Toggle plan mode: the agent writes a plan for review before changing anything",
		handler: async (args, ctx) => {
			const prompt = args.trim();
			if (state.enabled && !prompt) {
				exit(ctx);
				ctx.ui.notify("Plan mode off", "info");
				return;
			}
			if (!state.enabled) enter(ctx);
			if (prompt) pi.sendUserMessage(prompt, ctx.isIdle() ? undefined : { deliverAs: "steer" });
		},
	});

	pi.registerCommand(REVIEW, {
		description: "Review the proposed plan: approve, revise, or edit it",
		handler: async (_args, ctx) => {
			if (reviewing) {
				ctx.ui.notify("The plan review is already open.", "info");
				return;
			}
			reviewing = true;
			try {
				await ctx.waitForIdle();
				await review(ctx);
			} finally {
				reviewing = false;
			}
		},
	});

	pi.on("input", () => {
		checked = false;
	});

	pi.on("tool_call", (event, ctx) => {
		if (!state.enabled) return;
		const reason = planViolation(event.toolName, event.input as Record<string, unknown>, planDir(ctx), ctx.cwd, [scratchOf(ctx), tmpOf(ctx)]);
		if (reason) return { block: true, reason };
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!state.enabled || event.messageType !== "user") return;
		return { message: { customType: CONTEXT, content: planningPrompt(planDir(ctx), scratchOf(ctx), tmpOf(ctx)), display: false } };
	});

	// The proposal card is for the user; old planning instructions would mislead the agent once it executes.
	pi.on("context", (event) => {
		const drop = (type: string | undefined) => type === PROPOSAL || (!state.enabled && type === CONTEXT);
		const messages = event.messages.filter((m) => !drop((m as { customType?: string }).customType));
		if (messages.length !== event.messages.length) return { messages };
	});

	pi.on("agent_settled", (event, ctx) => {
		if (!reviewPending || event.aborted || !ctx.hasUI) return;
		pi.sendUserMessage(`/${REVIEW}`, { expandPromptTemplates: true });
	});

	// pi appends state per branch, so a branch switch must re-read it; the handoff applies only to a new session.
	const restore = (_event: unknown, ctx: ExtensionContext) => {
		const entry = ctx.sessionManager
			.getBranch()
			.filter((e) => e.type === "custom" && e.customType === ENTRY)
			.pop() as { data?: PlanState } | undefined;
		state = entry?.data ?? { enabled: false };
		ctx.ui.setStatus(ENTRY, state.enabled ? "plan" : undefined);
	};

	pi.on("session_start", async (event, ctx) => {
		const handoff = handoffSlot[HANDOFF];
		delete handoffSlot[HANDOFF];
		if (event.reason === "new" && handoff) {
			await use(ctx, handoff);
			if (handoff.file) pi.appendEntry(LIST, { file: handoff.file });
		}
		restore(event, ctx);
	});
	pi.on("session_tree", restore);
	pi.on("session_shutdown", closePreview);
}
