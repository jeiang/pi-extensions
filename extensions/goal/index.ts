import { type ExtensionAPI, type ExtensionContext, getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { CONTINUED } from "../runlog/index.ts";
import { wakePending } from "../workspace/jobs.ts";

const ENTRY = "goal";
const CONTEXT = "goal-mode-context";
const COMPLETE = "goal-complete";
const CONTINUATION = "goal-continuation";
const TOOL = "goal";
const KEEP_ON = "Keep trying";
const ACCEPT = "Accept it as it stands";
const PAUSE = "Pause the goal";
/** The plan extension's session entry, whose last one on the branch says whether plan mode is on. */
const PLAN_ENTRY = "plan";

function planning(ctx: ExtensionContext): boolean {
	const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === PLAN_ENTRY);
	const plan = entry?.type === "custom" ? entry.data as { enabled?: boolean; awaitingApproval?: boolean } : undefined;
	return Boolean(plan?.enabled || plan?.awaitingApproval);
}

type Status = "active" | "paused" | "complete";

interface GoalState {
	objective: string;
	/** The command that has to pass before the goal counts as complete. */
	check?: string;
	status: Status;
	/** Paused by the end of its run, not by the user's /goal. */
	stopped?: boolean;
	/** Continuations the harness has sent for this goal. */
	turns: number;
	/** The last three lines of the response that stopped the run, so the continuation can answer it. */
	lastStop?: string;
}

/** What the goal tool reports when it completes: the summary is the report the user reads. */
interface Completion {
	objective: string;
	summary: string;
	/** The check that passed. */
	check?: string;
}

/** The objective in the arguments of /goal, and the command after `--check`, quoted unless it is one word. */
export function parseGoal(args: string): { objective: string; check?: string } {
	const found = /(?:^|\s)--check(?:=|\s+)(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/.exec(args);
	if (!found) return { objective: args.trim() };
	const check = found[1]?.replace(/\\(["\\])/g, "$1") ?? found[2] ?? found[3];
	const around = [args.slice(0, found.index), args.slice(found.index + found[0].length)].map((part) => part.trim());
	return { objective: around.filter(Boolean).join(" "), check };
}

function goalPrompt(state: GoalState, continuation: boolean, budget?: string): string {
	const opening = continuation
		? `[GOAL MODE] Continuation ${state.turns}: the previous response did not finish the goal.`
		: "[GOAL MODE] You are working autonomously until the goal is done.";
	return `${opening}
Goal: ${state.objective}${state.check ? `\nCheck: \`${state.check}\` has to exit with 0. It runs when you call complete, and the goal is done only when it passes.` : ""}

Your response does not end the run: the harness sends the next request when you stop, until you call ${TOOL}({op:"complete"}). The user can still stop you with Esc or /goal.

- Do the next unfinished piece of work now and completely: code, tests, and the checks that prove it. Then the next one. Do not report progress and wait for permission.
- Never end a response with a summary of what you would do next, options, a recommendation, or a "Needs you" section. A response that only reports is wasted; the run continues anyway.
- If you genuinely need the user's decision, call the questionnaire tool, with a default for each question whose answer can be undone, so the run goes on without one. A question in prose does not stop the run.
- If the goal cannot be reached, call ${TOOL}({op:"impossible", summary}) with what you tried and what stands in the way. It pauses the goal and asks the user. Hard or slow is not impossible.
- Keep the plan file or todo list current as you go. The goal outlives compaction and a session restart, and that file is what you read next.
${budget ? `- Context: ${budget}. It is never a reason to stop; compaction handles it.` : ""}
${state.lastStop && continuation ? `- Your last response ended with: "${state.lastStop}". That is not a stop: finish it yourself, or ask with the questionnaire tool when only the user can decide.` : ""}
- Call ${TOOL}({op:"complete", summary}) only when every part of the goal is done and checked. Finishing a milestone, writing a report, or running low on context is not the end; compaction handles context.`;
}

/** The last three non-empty lines of the run's final assistant message, for the next continuation to answer. */
function lastLines(ctx: ExtensionContext): string | undefined {
	const entries = ctx.sessionManager.getBranch();
	const last = entries.filter((entry) => entry.type === "message" && entry.message?.role === "assistant").at(-1) as
		| { message?: { content?: unknown } }
		| undefined;
	const content = last?.message?.content;
	const text = Array.isArray(content)
		? content.flatMap((part) => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? [part.text] : [])).join("\n")
		: "";
	const lines = text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(-3);
	return lines.length > 0 ? lines.join(" ").slice(0, 300) : undefined;
}

/** The completion reads like an assistant message, not the tinted box pi gives custom messages and compactions. */
function completionCard(data: Completion, theme: Theme) {
	const card = new Container();
	card.addChild(new Text(`${theme.fg("accent", theme.bold("Goal complete"))} ${theme.fg("muted", data.objective)}${data.check ? theme.fg("success", `  ✓ ${data.check}`) : ""}`, 1, 0));
	card.addChild(new Spacer(1));
	card.addChild(new Markdown(data.summary, 1, 0, getMarkdownTheme()));
	return card;
}

export default function (pi: ExtensionAPI) {
	let state: GoalState | undefined;

	const setTool = (on: boolean) => {
		const active = pi.getActiveTools().filter((name) => name !== TOOL);
		pi.setActiveTools(on ? [...active, TOOL] : active);
	};

	const showStatus = (ctx: ExtensionContext) => {
		const text = state && (state.status === "active" ? `goal ${state.turns}` : `goal ${state.status}`);
		ctx.ui.setStatus(ENTRY, text || undefined);
	};

	const save = (next: GoalState | undefined, ctx: ExtensionContext) => {
		state = next;
		pi.appendEntry(ENTRY, next ?? null);
		// A paused goal keeps the tool, so a script that reads the goal after a reopen finds it paused instead of missing.
		setTool(next !== undefined && next.status !== "complete");
		showStatus(ctx);
	};

	pi.registerTool({
		name: TOOL,
		label: "Goal",
		description:
			"Read the goal this session is working toward, or finish it once every part is done and checked. Goal mode continues the run after every response until this call.",
		parameters: Type.Object({
			op: Type.String({ enum: ["get", "complete", "impossible"], description: "get reads the goal; complete runs the goal's check, if it has one, and ends goal mode; impossible pauses the goal and asks the user." }),
			summary: Type.Optional(
				Type.String({ description: "For complete: what is finished, and where each part of the goal is checked; it is shown to the user as the final report. For impossible: what you tried and what stands in the way." }),
			),
		}),
		defaultActive: false,
		// The check and the user can both take longer than a script's deadline.
		exposure: "model-only",
		async execute(_id, params, signal, onUpdate, ctx) {
			if (!state) throw new Error("No goal is active. The user starts one with /goal <objective>.");
			const { objective, check } = state;
			if (params.op !== "complete" && params.op !== "impossible") {
				return {
					content: [
						{
							type: "text",
							text: `Goal: ${objective}${check ? `\nCheck: ${check}` : ""}\nStatus: ${state.status}\nContinuations so far: ${state.turns}`,
						},
					],
					details: {},
				};
			}
			const summary = params.summary?.trim();
			if (!summary) throw new Error(`${params.op} needs a summary of ${params.op === "complete" ? "what is finished and where it is checked" : "what you tried and what stands in the way"}.`);
			const finish = (text: string, passed?: string) => {
				save({ ...state!, status: "complete" }, ctx);
				pi.appendEntry<Completion>(COMPLETE, { objective, summary, ...(passed ? { check: passed } : {}) });
				ctx.ui.notify("Goal complete", "info");
				return { content: [{ type: "text" as const, text }], details: { summary }, terminate: true };
			};
			if (params.op === "impossible") {
				const choice = ctx.hasUI
					? await ctx.ui.select(`The agent says this goal cannot be reached: ${objective}${check ? ` (check: ${check})` : ""}\n\n${summary}`, [KEEP_ON, ACCEPT, PAUSE], { signal })
					: undefined;
				if (choice === KEEP_ON) return { content: [{ type: "text", text: "The user wants you to keep trying. Look for another way; the goal stays as it is." }], details: {} };
				if (choice === ACCEPT) return finish(`The user accepts the goal as it stands: ${summary}`);
				save({ ...state, status: "paused" }, ctx);
				return { content: [{ type: "text", text: "The goal is paused; the user takes it up with /goal." }], details: {}, terminate: true };
			}
			if (check) {
				const { result } = await ctx.executeTool("run", { command: check, until: "exit", tail: 40 }, { signal, onUpdate: (update) => onUpdate?.({ content: update.content, details: {} }) });
				const { exit_code: code } = (result.structuredContent ?? {}) as { exit_code?: number | null };
				signal?.throwIfAborted();
				if (code !== 0) {
					const output = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
					throw new Error(`The goal is not done: its check \`${check}\` ${typeof code === "number" ? `exited with ${code}` : "did not finish"}.\n${output}`);
				}
			}
			return finish(`Goal complete: ${summary}`, check);
		},
	});

	// The summary the run ends with is the report the user reads, so it draws as a message instead of a collapsed tool result.
	pi.registerEntryRenderer<Completion>(COMPLETE, (entry, _options, theme) => (entry.data ? completionCard(entry.data, theme) : undefined));

	pi.registerCommand(ENTRY, {
		description:
			'Work autonomously until an objective is done: /goal <objective> [--check "<command that has to pass>"] starts, /goal pauses or resumes, /goal off clears',
		handler: async (args, ctx) => {
			const text = args.trim();
			const { objective, check } = parseGoal(text);
			if (text === "off") {
				if (!state) {
					ctx.ui.notify("No goal to clear.", "info");
					return;
				}
				save(undefined, ctx);
				ctx.ui.notify("Goal off", "info");
				return;
			}
			if (!text) {
				if (!state) {
					ctx.ui.notify('No goal. Start one with /goal <objective>, and --check "<command>" for one that decides when it is done.', "info");
					return;
				}
				if (state.status === "paused") {
					save({ ...state, status: "active", stopped: undefined }, ctx);
					ctx.ui.notify(`Goal resumed: ${state.objective}`, "info");
					pi.sendUserMessage("Resume the goal.", ctx.isIdle() ? undefined : { deliverAs: "steer" });
					return;
				}
				if (state.status === "active") {
					save({ ...state, status: "paused" }, ctx);
					ctx.ui.notify(`Goal paused: ${state.objective}. /goal resumes it.`, "info");
					return;
				}
				ctx.ui.notify(`Goal complete: ${state.objective}. /goal off clears it.`, "info");
				return;
			}
			// Plan mode blocks the edits a goal needs, so the pair would spin.
			if (planning(ctx)) {
				ctx.ui.notify("Plan mode is on and blocks the edits a goal needs. Approve the plan or leave plan mode with /plan, then /goal.", "warning");
				return;
			}
			if (!objective) {
				ctx.ui.notify("The goal needs an objective beside its check.", "warning");
				return;
			}
			save({ objective, ...(check ? { check } : {}), status: "active", turns: 0 }, ctx);
			ctx.ui.notify(`Goal: ${objective}${check ? `, done when ${check} passes` : ""}`, "info");
			pi.sendUserMessage(objective, ctx.isIdle() ? undefined : { deliverAs: "steer" });
		},
	});

	// The goal stays in view at the start of every run, and after a compaction or a restart.
	pi.on("before_agent_start", (event, ctx) => {
		// A run the paused goal has no part in does not take it up again either.
		if (state?.stopped && state.status === "paused") save({ ...state, stopped: undefined }, ctx);
		if (state?.status !== "active" || event.messageType !== "user" || planning(ctx)) return;
		return { message: { customType: CONTEXT, content: goalPrompt(state, false), display: false } };
	});

	// Every completed run that has not finished the goal gets one more request, so a response that
	// only reports or offers options cannot end the work.
	pi.on("agent_before_settle", (event, ctx) => {
		if (event.outcome !== "completed" || state?.status !== "active" || planning(ctx)) return;
		// The wake-up starts the next turn; continuing now would only ask about work that still runs.
		if (wakePending(ctx.sessionManager.getSessionId())) return;
		// The boundary persists this turn's state itself; appendEntry would land outside the validated proposal.
		const usage = ctx.getContextUsage();
		const budget =
			usage?.tokens != null && usage.contextWindow
				? `${Math.round(usage.tokens / 1000)}k of ${Math.round(usage.contextWindow / 1000)}k used (${Math.round(usage.percent ?? 0)}%)`
				: undefined;
		const next: GoalState = { ...state, turns: state.turns + 1, lastStop: lastLines(ctx) };
		state = next;
		showStatus(ctx);
		return {
			entries: [
				{ type: "custom", customType: ENTRY, data: next },
				{ type: "custom_message", customType: CONTINUATION, content: goalPrompt(next, true, budget), display: false },
			],
			continue: true,
		};
	});

	// Esc stops the run, not the goal: the goal waits for /goal instead of continuing the next prompt.
	pi.on("agent_settled", (event, ctx) => {
		if (!event.aborted || state?.status !== "active") return;
		save({ ...state, status: "paused", stopped: true }, ctx);
		ctx.ui.notify("Goal paused: Esc stopped the run. /goal resumes it.", "info");
	});
	// Quitting stops the run as Esc does; a session that takes the run up again takes up its goal.
	let context: ExtensionContext | undefined;
	pi.events.on(CONTINUED, () => {
		if (context && state?.status === "paused" && state.stopped) save({ ...state, status: "active", stopped: undefined }, context);
	});

	// A paused or finished goal's instructions would mislead the next run, so they leave the context.
	pi.on("context", (event, ctx) => {
		if (state?.status === "active" && !planning(ctx)) return;
		const drop = (type: string | undefined) => type === CONTEXT || type === CONTINUATION;
		const messages = event.messages.filter((message) => !drop((message as { customType?: string }).customType));
		if (messages.length !== event.messages.length) return { messages };
	});

	const restore = (event: { reason?: string } | undefined, ctx: ExtensionContext) => {
		const entry = ctx.sessionManager
			.getBranch()
			.filter((e) => e.type === "custom" && e.customType === ENTRY)
			.pop() as { data?: GoalState | null } | undefined;
		const data = entry?.data;
		const goal = data && typeof data.objective === "string" && data.status !== "complete" ? data : undefined;
		// A goal restored by a reload keeps running; a reopened or forked session waits for /goal.
		state = goal && event?.reason && event.reason !== "reload" ? { ...goal, status: "paused", stopped: goal.status === "active" || goal.stopped } : goal;
		context = ctx;
		setTool(state !== undefined);
		showStatus(ctx);
	};

	pi.on("session_start", (event, ctx) => restore(event, ctx));
	pi.on("session_tree", (_event, ctx) => restore(undefined, ctx));
}
