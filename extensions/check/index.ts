import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, AssistantMessage, Message, Model, ModelThinkingLevel, Usage } from "@earendil-works/pi-ai";
import { buildSessionContext, convertToLlm, type ExtensionAPI, type ExtensionContext, getAgentDir, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { addUsage } from "../footer/cost.ts";
import { effectsOf } from "../workspace/effects.ts";
import { wakePending } from "../workspace/jobs.ts";
import { agentModel, parseModelSpec, setAgent, THINKING_LEVELS } from "../workspace/overrides.ts";
import { loadAgents } from "../workspace/subagent.ts";
import { setReviewer } from "./review.ts";

export interface CheckConfig {
	/** `provider/model:level` targets for the checks without tools, tried in order until one answers. */
	models: string[];
	timeoutMs?: number;
	/** Whether runs and plans are reviewed before `/check on` or a saved session state says otherwise. Defaults to off. */
	enabled?: boolean;
	/** Extra rules appended to the checker's instructions. */
	rubric?: string;
}

/** The agent definition whose prompt is the checker's instructions and whose child does the checks with tools. */
export const CHECKER = "checker";

/** Splits `provider/model` with an optional `:level` suffix; the level defaults to medium. */
function parseTarget(spec: string) {
	const parsed = parseModelSpec(spec);
	if (!parsed) throw new Error(`check model "${spec}" is not provider/model`);
	return { provider: parsed.provider, id: parsed.id, thinkingLevel: (parsed.level ?? "medium") as ModelThinkingLevel };
}

const LGTM = /^\s*LGTM\b/i;
const MAX_NITS = 2;
const COLLAPSED_LINES = 3;
const POINT = /^[\s>*\-\d.)]*[`*]*(blocker|concern|nit)[`*]*\s*[:.]/i;

const RESTATE = `Weigh these points: act on the ones the evidence supports, and reject the others with their evidence in one line each. Then write your final report again in full. The user reads only your last message: it must stand alone and repeat every result, decision, and approval request that still applies.`;

/** Splits advice into the points that restart the agent and the nits that are only shown. Unlabeled advice restarts it. */
export function parseAdvice(advice: string): { serious: string; nits: string } {
	const points: { nit: boolean; lines: string[] }[] = [];
	for (const line of advice.trim().split("\n")) {
		const kind = line.match(POINT)?.[1]?.toLowerCase();
		if (kind) points.push({ nit: kind === "nit", lines: [line] });
		else points.at(-1)?.lines.push(line);
	}
	if (points.length === 0) return { serious: advice.trim(), nits: "" };
	const join = (nit: boolean, limit?: number) =>
		points
			.filter((point) => point.nit === nit)
			.slice(0, limit)
			.map((point) => point.lines.join("\n").trim())
			.join("\n");
	return { serious: join(false), nits: join(true, MAX_NITS) };
}

function card(title: string, body: string, expanded: boolean, theme: Theme) {
	const lines = body.split("\n");
	const shown = expanded ? lines : lines.slice(0, COLLAPSED_LINES);
	const more = lines.length - shown.length;
	const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
	box.addChild(new Text([theme.fg("accent", title), ...shown, ...(more > 0 ? [theme.fg("dim", `… ${more} more lines`)] : [])].join("\n"), 0, 0));
	return box;
}

type AgentMessageLike = { role: string; content?: unknown; toolName?: string; isError?: boolean };

function partsText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part: { type?: string; text?: string; thinking?: string; name?: string; arguments?: unknown }) => {
			if (part.type === "text") return part.text ?? "";
			if (part.type === "thinking") return part.thinking ? `[thinking] ${part.thinking}` : "";
			if (part.type === "toolCall") return `[tool call ${part.name}] ${JSON.stringify(part.arguments)}`;
			if (part.type === "image") return "[image]";
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

/** Plain-text transcript of model messages for the checker. */
export function transcript(messages: readonly AgentMessageLike[]): string {
	return messages
		.flatMap((message) => {
			const text = partsText(message.content);
			if (!text) return [];
			if (message.role === "toolResult") return [`## tool result ${message.toolName ?? ""}${message.isError ? " (error)" : ""}\n${text}`];
			if (message.role === "user" || message.role === "assistant") return [`## ${message.role}\n${text}`];
			return [];
		})
		.join("\n\n");
}

function answerText(message: AssistantMessage): string {
	return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n").trim();
}

type Target = ReturnType<typeof parseTarget>;

const STATE = "check-state";

interface CheckState {
	enabled: boolean;
}

const format = (target: Target) => `${target.provider}/${target.id}:${target.thinkingLevel}`;

/** `instructions` is the checker agent's prompt, so the checks with and without tools follow one set of rules. */
/** `levels` are the checker's models at the light and strong level of `/subagents`. */
export function createCheck(config: CheckConfig, instructions: string, levels: { light?: string; strong?: string } = {}) {
	const timeoutMs = config.timeoutMs ?? 90_000;
	const systemPrompt = `${instructions}\n\nMode: RUN.${config.rubric ? `\n\nRubric (a breach is a concern):\n${config.rubric}` : ""}`;

	return (pi: ExtensionAPI) => {
		const targets = config.models.map(parseTarget);
		const enabledByDefault = config.enabled ?? false;
		let enabled = enabledByDefault;
		let available: Model<Api>[] = [];
		let history: Message[] = [];
		// What `history` already covers; a mismatch (compaction, branch change, new prompt, restart) starts it over.
		let seen: { prompt: string; count: number; last?: number } | undefined;
		let checkedThisInput = false;
		let acted = false;
		// propose has the plan reviewed; reviewing the run again would only delay the user's review.
		let proposed = false;

		/** The models to ask, in order: the one this session runs the checker on, then the configured ones. */
		const order = (ctx: ExtensionContext): Target[] => {
			const chosen = agentModel(ctx, { ...levels, name: CHECKER });
			if (!chosen) return targets;
			const first = parseTarget(chosen);
			return [first, ...targets.filter((target) => target.provider !== first.provider || target.id !== first.id)];
		};
		const status = (ctx: ExtensionContext) => `Reviews of runs and plans ${enabled ? "on" : "off"}; checker: ${order(ctx).map(format).join(" → ")}`;

		// pi restores the tool loadout per branch, so the saved state is re-read on every branch change.
		const restore = (_event: unknown, ctx: ExtensionContext) => {
			available = ctx.modelRegistry.getAvailable();
			const saved = ctx.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === STATE)
				.at(-1);
			const state = saved?.type === "custom" ? (saved.data as CheckState | undefined) : undefined;
			enabled = state?.enabled ?? enabledByDefault;
			setReviewer(ctx, (ctx, request, signal) => {
				if (!enabled) return undefined;
				return ask(ctx, request, signal).then(({ answer, usage }) =>
					answer === undefined ? { answered: false, serious: "", nits: "", usage } : LGTM.test(answer) ? { answered: true, serious: "", nits: "", usage } : { answered: true, ...parseAdvice(answer), usage },
				);
			});
		};
		pi.on("session_start", restore);
		pi.on("session_tree", restore);

		pi.registerCommand("check", {
			description: "Turn the review of runs and plans on or off, or choose the checker's model for this session: /check [on|off|<level>|<provider/model[:level]>]",
			getArgumentCompletions: (prefix) => {
				const colon = prefix.lastIndexOf(":");
				const values =
					colon > prefix.indexOf("/") && prefix.includes("/")
						? THINKING_LEVELS.map((level) => `${prefix.slice(0, colon + 1)}${level}`)
						: ["on", "off", ...THINKING_LEVELS, ...available.map((model) => `${model.provider}/${model.id}`)];
				return values.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
			},
			handler: async (args, ctx) => {
				const arg = args.trim();
				const [primary] = order(ctx);
				if (arg === "on" || arg === "off") {
					enabled = arg === "on";
					pi.appendEntry<CheckState>(STATE, { enabled });
				} else if (THINKING_LEVELS.includes(arg)) {
					if (primary) setAgent(pi, ctx, CHECKER, { model: format({ ...primary, thinkingLevel: arg as ModelThinkingLevel }) });
				} else if (arg) {
					const spec = parseModelSpec(arg);
					if (!spec) return ctx.ui.notify(`Expected on, off, a reasoning level, or provider/model[:level], got "${arg}"`, "error");
					if (!ctx.modelRegistry.find(spec.provider, spec.id)) return ctx.ui.notify(`Unknown model ${spec.provider}/${spec.id}`, "error");
					// Without a level suffix the new model keeps the current primary's level. The checker child runs on the same model.
					setAgent(pi, ctx, CHECKER, { model: `${spec.provider}/${spec.id}:${spec.level ?? primary?.thinkingLevel ?? "medium"}` });
				}
				ctx.ui.notify(status(ctx), "info");
			},
		});

		/**
		 * Asks the first target that answers, each with its own timeout, sending the agent's system prompt and transcript the
		 * first time and only what is new afterwards. `usage` covers every attempt, failed ones included; `missed` says why
		 * each target before the answer gave none.
		 */
		const ask = async (ctx: ExtensionContext, request: string, signal?: AbortSignal): Promise<{ answer?: string; usage?: Usage; missed: string[] }> => {
			const prompt = ctx.getSystemPrompt();
			const context = convertToLlm(buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).messages);
			const fresh = !seen || seen.prompt !== prompt || context.length < seen.count || context[seen.count - 1]?.timestamp !== seen.last;
			if (fresh) history = [];
			const delta = transcript(fresh ? context : context.slice(seen?.count));
			const question = [
				fresh ? `The agent's instructions:\n\n<instructions>\n${prompt}\n</instructions>` : "",
				delta ? `${fresh ? "The transcript" : "The transcript since your last look"}:\n\n<transcript>\n${delta}\n</transcript>` : "",
				request,
			]
				.filter(Boolean)
				.join("\n\n");
			const user: Message = { role: "user", content: question, timestamp: Date.now() };
			let usage: Usage | undefined;
			const missed: string[] = [];
			for (const target of order(ctx)) {
				const model = ctx.modelRegistry.find(target.provider, target.id);
				if (!model) continue;
				// One budget per model, so a slow first model leaves the next one its own turn.
				const timeout = AbortSignal.timeout(timeoutMs);
				const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
				const result = await ctx.modelRegistry
					.streamSimple(
						model,
						{ systemPrompt, messages: [...history, user] },
						{ reasoning: target.thinkingLevel === "off" ? undefined : target.thinkingLevel, signal: combined },
					)
					.result();
				usage = addUsage(usage, result.usage);
				if (signal?.aborted) return { usage, missed };
				// An empty answer is no answer: counting it as one would report a clean review of a plan nobody read.
				if (timeout.aborted || result.stopReason === "error" || !answerText(result).trim()) {
					missed.push(`${format(target)} ${timeout.aborted ? `gave no answer within ${timeoutMs / 1000} s` : (result.errorMessage ?? "answered with nothing")}`);
					continue;
				}
				history = [...history, user, result];
				seen = { prompt, count: context.length, last: context.at(-1)?.timestamp };
				return { answer: answerText(result), usage, missed };
			}
			return { usage, missed };
		};

		pi.on("input", () => {
			checkedThisInput = false;
			acted = false;
			proposed = false;
		});

		pi.on("tool_call", (event, ctx) => {
			// A run that only answered a question needs no second model; children are read-only.
			if (event.toolName !== "subagent" && effectsOf(event.toolName, event.input as Record<string, unknown>, ctx.cwd).kind !== "read") acted = true;
			if (event.toolName === "propose") proposed = true;
		});

		pi.registerMessageRenderer<undefined>("check", (message, { expanded }, theme) =>
			// The card shows the points; the instruction that follows them is for the agent.
			card("Check", typeof message.content === "string" ? message.content.replace(/^Check:\n/, "").replace(`\n\n${RESTATE}`, "") : "", expanded, theme),
		);
		pi.registerEntryRenderer<string>("check-nits", (entry, { expanded }, theme) => card("Check nits", entry.data ?? "", expanded, theme));

		// The last actionable point of a run: the agent continues in the same run and restates its report.
		pi.on("agent_before_settle", async (event, ctx) => {
			if (!enabled || event.outcome !== "completed" || checkedThisInput || !acted || proposed || wakePending(ctx.sessionManager.getSessionId())) return;
			// The model's signal is already gone at agent_before_settle.
			const review = new AbortController();
			const off = pi.events.on("workspace:interrupt", () => review.abort());
			const { answer: advice, usage } = await ask(ctx, "Review the agent's latest run.", review.signal).finally(off).catch((error: Error) => {
				if (!review.signal.aborted && ctx.hasUI) ctx.ui.notify(`Check failed: ${error.message}`, "warning");
				return { answer: undefined, usage: undefined };
			});
			const entries = [...event.entries];
			if (usage) entries.push({ type: "custom", customType: "check-usage", data: usage });
			if (!advice || LGTM.test(advice)) return { entries };
			const { serious, nits } = parseAdvice(advice);
			if (nits) entries.push({ type: "custom", customType: "check-nits", data: nits });
			if (!serious) return { entries };
			checkedThisInput = true;
			entries.push({ type: "custom_message", customType: "check", content: `Check:\n${serious}\n\n${RESTATE}`, display: true });
			return { entries, continue: true };
		});

		const params = Type.Object({
			question: Type.Optional(Type.String({ description: "A plan, a diagnosis, or a risky step you want a second opinion on, with the context it needs. Answered at once by a stronger model that sees the conversation and has no tools." })),
			goal: Type.Optional(
				Type.String({ description: "Instead of question: what the finished change must do, with the constraints and any approved plan. A separate agent then reads the diff and the code, runs the project's checks, and returns a verdict." }),
			),
			base: Type.Optional(Type.String({ description: "With goal or findings: the commit or branch the change started from. Default: where this branch left the default branch." })),
			evidence: Type.Optional(Type.String({ description: "With goal or findings: the checks you ran and what they printed." })),
			findings: Type.Optional(Type.String({ description: "The findings of an earlier check, with or without its goal. The repair of those is verified, and nothing else is reviewed." })),
		});
		pi.registerTool({
			name: "check",
			label: "Check",
			description:
				"Have your work checked before you rely on it. With question: a second opinion on a decision, in seconds. With goal: an independent review of a finished change, once before a pull request, which takes minutes and returns PASS, CHANGES_REQUIRED, or BLOCKED with evidence. With findings: the repair of an earlier review's findings is verified, and nothing else.",
			promptSnippet: "Get a second opinion on a decision, or an independent review of a finished change",
			parameters: params,
			exposure: "model-only",
			async execute(_id, input: Static<typeof params>, signal, onUpdate, ctx) {
				if (input.goal || input.findings) {
					const brief = [
						`Mode: ${input.findings ? "VERIFY" : "CHANGE"}.`,
						input.goal && `Goal and constraints:\n${input.goal}`,
						`Baseline: ${input.base ?? "the merge base of HEAD with the default branch"}. The change is every commit since, plus uncommitted work.`,
						!input.findings && "Read every file and run every check the goal names; if you cannot reach one, return BLOCKED naming it.",
						input.evidence && `Validation evidence from the agent:\n${input.evidence}`,
						input.findings && `Original findings:\n${input.findings}`,
					]
						.filter(Boolean)
						.join("\n\n");
					// pi adds the child's usage to this call's result itself.
					const review = await ctx.executeTool("subagent", { agent: CHECKER, task: brief }, { signal, onUpdate: (update) => onUpdate?.({ content: update.content, details: undefined }) });
					return { content: review.result.content, details: undefined, isError: review.isError };
				}
				if (!input.question) throw new Error("check needs a question, a goal, or findings.");
				const { answer, usage, missed } = await ask(ctx, `Question: ${input.question}`, signal);
				const none = missed.length > 0 ? `The checker did not answer: ${missed.join("; ")}.` : "The checker did not answer: no configured model is available.";
				return { content: [{ type: "text", text: answer ?? none }], details: undefined, usage };
			},
		});
	};
}

export default function (pi: ExtensionAPI) {
	const file = process.env.PI_CHECK_CONFIG ?? join(getAgentDir(), "check.json");
	const checker = loadAgents(join(getAgentDir(), "agents")).find((agent) => agent.name === CHECKER);
	if (!checker) throw new Error(`check needs the ${CHECKER} agent in ${join(getAgentDir(), "agents")}.`);
	createCheck(JSON.parse(readFileSync(file, "utf8")) as CheckConfig, checker.prompt, checker)(pi);
}
