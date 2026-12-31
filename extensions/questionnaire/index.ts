import { type ExtensionAPI, type ExtensionContext, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Editor, type EditorTheme, Key, Markdown, matchesKey, Text, visibleWidth } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";

const QuestionOptionSchema = Type.Object({
	value: Type.Optional(Type.String({ description: "The value returned when selected (defaults to the label)" })),
	label: Type.String({ description: "Display label for the option (Markdown)" }),
	description: Type.Optional(Type.String({ description: "Optional description shown below label (Markdown)" })),
});

const QuestionSchema = Type.Object({
	id: Type.String({ description: "Unique identifier for this question" }),
	label: Type.Optional(
		Type.String({
			description: "Short contextual label for tab bar, e.g. 'Scope', 'Priority' (defaults to Q1, Q2)",
		}),
	),
	prompt: Type.String({ description: "The full question text to display (Markdown)" }),
	options: Type.Array(QuestionOptionSchema, { description: "Available options to choose from" }),
	multiSelect: Type.Optional(Type.Boolean({ description: "Let the user pick any number of options (default: false)" })),
	allowOther: Type.Optional(Type.Boolean({ description: "Allow 'Type something' option (default: true)" })),
	default: Type.Optional(
		Type.Array(Type.String(), {
			description: "The value to go on with when nobody answers for 5 minutes (several with multiSelect). Only for a choice you can undo later, never for an approval.",
		}),
	),
	undo: Type.Optional(Type.String({ description: "With default: how you would undo it later, and what that would cost." })),
	prefill: Type.Optional(
		Type.Array(Type.String(), {
			description: "Values to select when the form opens (several with multiSelect). Must be option values; no countdown and no decision record.",
		}),
	),
});

const QuestionnaireParams = Type.Object({
	questions: Type.Array(QuestionSchema, { description: "Questions to ask the user" }),
});

const QuestionnaireOutput = Type.Object({
	answers: Type.Array(
		Type.Object({
			id: Type.String(),
			selected: Type.Array(Type.Object({ index: Type.Number(), value: Type.String(), label: Type.String() })),
			custom: Type.Optional(Type.String()),
		}),
	),
	cancelled: Type.Boolean(),
	unanswered: Type.Optional(Type.Boolean()),
});
const structured = (r: QuestionnaireResult) => JSON.parse(JSON.stringify({ answers: r.answers, cancelled: r.cancelled, ...(r.unanswered ? { unanswered: true } : {}) }));

type QuestionOption = Omit<Static<typeof QuestionOptionSchema>, "value"> & { value: string };
type RenderOption = QuestionOption & { isOther?: boolean };

interface Question {
	id: string;
	label: string;
	prompt: string;
	options: QuestionOption[];
	multiSelect: boolean;
	allowOther: boolean;
	default?: string[];
	undo?: string;
	prefill?: string[];
}

interface Choice {
	/** 1-based position in the question's options. */
	index: number;
	value: string;
	label: string;
}

interface Answer {
	id: string;
	selected: Choice[];
	custom?: string;
}

interface QuestionnaireResult {
	questions: Question[];
	answers: Answer[];
	cancelled: boolean;
	/** Nobody answered in time, so the answers are the defaults. */
	unanswered?: boolean;
}

/** A default the agent went on with; `/decisions` asks the user about it. */
interface Decision {
	question: Question;
	answer: Answer;
	at: number;
}

const DECISION = "decision";
const SETTLED = "decisions-settled";
/** How long a form waits before it goes on with its defaults. */
const DEFAULT_AFTER_MS = 5 * 60_000;

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const firstLine = (prompt: string) => (prompt.trim().split("\n")[0] ?? "").replace(/[*_`#]+/g, "").trim();

function choose(q: Question, selected: number[], custom?: string): Answer {
	const choices = selected.flatMap((i) => {
		const opt = q.options[i];
		return opt ? [{ index: i + 1, value: opt.value, label: opt.label }] : [];
	});
	return { id: q.id, selected: choices, custom };
}

const valuesOf = (q: Question, values: string[] | undefined) => (values ?? []).map((value) => q.options.findIndex((option) => option.value === value));
const defaultsOf = (q: Question) => valuesOf(q, q.default);

function errorResult(message: string, questions: Question[] = []) {
	return {
		content: [{ type: "text" as const, text: message }],
		details: { questions, answers: [], cancelled: true } satisfies QuestionnaireResult,
		structuredContent: structured({ questions, answers: [], cancelled: true }),
	};
}

function describeAnswer(answer: Answer, withValues: boolean): string {
	const parts = answer.selected.map((c) => {
		const value = withValues && c.value !== c.label ? ` (value: ${c.value})` : "";
		return `${c.index}. ${c.label}${value}`;
	});
	if (answer.custom !== undefined) parts.push(`wrote: ${answer.custom}`);
	return parts.length ? parts.join("; ") : "selected nothing";
}

/** Shows the questions and returns the answers. `taken` are answers to look at again: they come filled in, and nothing counts down. */
function askUser(ctx: ExtensionContext, questions: Question[], signal?: AbortSignal, taken: Answer[] = []): Promise<QuestionnaireResult> {
	const isMulti = questions.length > 1;
	const totalTabs = questions.length + 1; // questions + Submit
	// The terminal shows this as what pi waits for, as plain text.
	const asking = firstLine(questions[0]?.prompt ?? "").slice(0, 160);

	return ctx.ui.custom<QuestionnaireResult>(
		(tui, theme, _kb, done) => {
			let currentTab = 0;
			let optionIndex = 0;
			let inputMode = false;
			let cachedLines: string[] | undefined;
			const answers = new Map(taken.map((answer) => [answer.id, answer]));
			for (const q of questions) {
				if (answers.has(q.id) || q.prefill === undefined || q.prefill.length === 0) continue;
				const indexes = valuesOf(q, q.prefill).filter((index) => index >= 0);
				if (indexes.length > 0) answers.set(q.id, choose(q, q.multiSelect ? indexes : indexes.slice(0, 1)));
			}
			// Options toggled on the multi-select question in view, by 0-based index.
			let checked = new Set<number>();
			const mdTheme = getMarkdownTheme();

			const editorTheme: EditorTheme = {
				borderColor: (s) => theme.fg("accent", s),
				selectList: {
					selectedPrefix: (t) => theme.fg("accent", t),
					selectedText: (t) => theme.fg("accent", t),
					description: (t) => theme.fg("muted", t),
					scrollInfo: (t) => theme.fg("dim", t),
					noMatch: (t) => theme.fg("warning", t),
				},
			};
			const editor = new Editor(tui, editorTheme);

			function refresh() {
				cachedLines = undefined;
				tui.requestRender();
			}

			let finished = false;
			function submit(cancelled: boolean, unanswered = false) {
				if (finished) return;
				finished = true;
				attend();
				signal?.removeEventListener("abort", onAbort);
				const ordered = questions.flatMap((q) => answers.get(q.id) ?? []);
				done({ questions, answers: ordered, cancelled, ...(unanswered ? { unanswered } : {}) });
			}
			// Someone who presses a key is there to answer, so the first one ends the countdown.
			let deadline = taken.length === 0 && questions.every((q) => q.default) ? Date.now() + DEFAULT_AFTER_MS : undefined;
			const countdown = deadline === undefined ? undefined : setInterval(() => {
				if (deadline === undefined || Date.now() < deadline) return refresh();
				for (const q of questions) answers.set(q.id, choose(q, defaultsOf(q)));
				submit(false, true);
			}, 1000);
			function attend() {
				clearInterval(countdown);
				deadline = undefined;
			}
			const onAbort = () => submit(true);
			signal?.addEventListener("abort", onAbort, { once: true });

			function currentQuestion(): Question | undefined {
				return questions[currentTab];
			}

			function currentOptions(): RenderOption[] {
				const q = currentQuestion();
				if (!q) return [];
				const opts: RenderOption[] = [...q.options];
				if (q.allowOther) {
					opts.push({ value: "__other__", label: "Type something.", isOther: true });
				}
				return opts;
			}

			function allAnswered(): boolean {
				return questions.every((q) => answers.has(q.id));
			}

			function goToTab(tab: number) {
				currentTab = tab;
				const q = currentQuestion();
				const answer = q && answers.get(q.id);
				checked = new Set(answer?.selected.map((c) => c.index - 1));
				optionIndex = answer?.selected[0] ? answer.selected[0].index - 1 : ((q && defaultsOf(q)[0]) ?? 0);
				refresh();
			}

			function advanceAfterAnswer() {
				if (!isMulti) {
					submit(false);
					return;
				}
				goToTab(currentTab < questions.length - 1 ? currentTab + 1 : questions.length);
			}

			function saveAnswer(q: Question, selected: number[], custom?: string) {
				answers.set(q.id, choose(q, selected, custom));
			}

			function checkedIndexes(): number[] {
				return [...checked].sort((a, b) => a - b);
			}

			editor.onSubmit = (value) => {
				const q = currentQuestion();
				if (!q) return;
				const text = value.trim();
				if (q.multiSelect) saveAnswer(q, checkedIndexes(), text || undefined);
				else saveAnswer(q, [], text || "(no response)");
				inputMode = false;
				editor.setText("");
				advanceAfterAnswer();
			};

			function openEditor(q: Question) {
				inputMode = true;
				editor.setText(answers.get(q.id)?.custom ?? "");
				refresh();
			}

			/** Enter, or a number key in single-select, on option i. */
			function pick(q: Question, opt: RenderOption, i: number) {
				if (opt.isOther) {
					openEditor(q);
					return;
				}
				if (!q.multiSelect) {
					saveAnswer(q, [i]);
				} else {
					if (checked.size === 0) checked.add(i);
					saveAnswer(q, checkedIndexes(), answers.get(q.id)?.custom);
				}
				advanceAfterAnswer();
			}

			function toggle(i: number) {
				if (checked.has(i)) checked.delete(i);
				else checked.add(i);
				refresh();
			}

			function handleInput(data: string) {
				if (deadline !== undefined) {
					attend();
					refresh();
				}
				if (inputMode) {
					if (matchesKey(data, Key.escape)) {
						inputMode = false;
						editor.setText("");
						refresh();
						return;
					}
					editor.handleInput(data);
					refresh();
					return;
				}

				const q = currentQuestion();
				const opts = currentOptions();

				if (isMulti) {
					if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
						goToTab((currentTab + 1) % totalTabs);
						return;
					}
					if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
						goToTab((currentTab - 1 + totalTabs) % totalTabs);
						return;
					}
				}

				if (matchesKey(data, Key.escape)) {
					submit(true);
					return;
				}
				if (!q) {
					if (matchesKey(data, Key.enter) && allAnswered()) submit(false);
					return;
				}

				const opt = opts[optionIndex];
				if (!opt) return;
				if (matchesKey(data, Key.up)) {
					optionIndex = Math.max(0, optionIndex - 1);
					refresh();
					return;
				}
				if (matchesKey(data, Key.down)) {
					optionIndex = Math.min(opts.length - 1, optionIndex + 1);
					refresh();
					return;
				}
				if (q.multiSelect && matchesKey(data, Key.space) && !opt.isOther) {
					toggle(optionIndex);
					return;
				}
				if (matchesKey(data, Key.enter)) {
					pick(q, opt, optionIndex);
					return;
				}
				const numbered = /^[1-9]$/.test(data) ? opts[Number(data) - 1] : undefined;
				if (numbered) {
					optionIndex = Number(data) - 1;
					if (q.multiSelect && !numbered.isOther) toggle(optionIndex);
					else pick(q, numbered, optionIndex);
				}
			}

			function render(width: number): string[] {
				if (cachedLines) return cachedLines;

				const lines: string[] = [];
				const renderWidth = Math.max(1, width);
				const q = currentQuestion();
				const opts = currentOptions();

				function md(text: string, w: number, color: (s: string) => string): string[] {
					return new Markdown(text, 0, 0, mdTheme, { color }).render(Math.max(1, w)).map((l) => l.trimEnd());
				}

				function addWithPrefix(prefix: string, body: string[] | ((w: number) => string[])) {
					const prefixWidth = visibleWidth(prefix);
					const rows = typeof body === "function" ? body(renderWidth - prefixWidth) : body;
					const pad = " ".repeat(prefixWidth);
					rows.forEach((row, i) => lines.push(`${i === 0 ? prefix : pad}${row}`));
				}

				lines.push(theme.fg("accent", "─".repeat(renderWidth)));

				if (isMulti) {
					const tabs: string[] = ["← "];
					questions.forEach((question, i) => {
						const isActive = i === currentTab;
						const isAnswered = answers.has(question.id);
						const text = ` ${isAnswered ? "■" : "□"} ${question.label} `;
						const styled = isActive
							? theme.bg("selectedBg", theme.fg("text", text))
							: theme.fg(isAnswered ? "success" : "muted", text);
						tabs.push(`${styled} `);
					});
					const submitText = " ✓ Submit ";
					const submitStyled =
						currentTab === questions.length
							? theme.bg("selectedBg", theme.fg("text", submitText))
							: theme.fg(allAnswered() ? "success" : "dim", submitText);
					tabs.push(`${submitStyled} →`);
					addWithPrefix(" ", [tabs.join("")]);
					lines.push("");
				}

				function renderOptions(question: Question) {
					const answer = answers.get(question.id);
					opts.forEach((opt, i) => {
						const selected = i === optionIndex;
						const isOther = opt.isOther === true;
						const active = selected || (isOther && inputMode);
						const color = (s: string) => theme.fg(active ? "accent" : "text", s);
						const box = checked.has(i) ? "[x] " : "[ ] ";
						const marker = question.multiSelect && !isOther ? box : `${i + 1}. `;
						const chosen = isOther
							? answer?.custom !== undefined
							: !question.multiSelect && answer?.selected.some((c) => c.index === i + 1);
						const byDefault = question.default?.includes(opt.value) ? theme.fg("muted", " (default)") : "";
						const suffix = byDefault + (isOther && inputMode ? " ✎" : "") + (chosen ? theme.fg("success", " ✓") : "");
						const prefix = (selected ? theme.fg("accent", "> ") : "  ") + color(marker);
						addWithPrefix(prefix, (w) => {
							const rows = isOther ? [color(opt.label)] : md(opt.label, w, color);
							if (rows.length === 0) rows.push("");
							rows[rows.length - 1] += suffix;
							return rows;
						});
						const description = opt.description;
						if (description) {
							addWithPrefix(" ".repeat(visibleWidth(prefix)), (w) =>
								md(description, w, (s) => theme.fg("muted", s)),
							);
						}
					});
				}

				if (!q) {
					addWithPrefix(" ", [theme.fg("accent", theme.bold("Ready to submit"))]);
					lines.push("");
					for (const question of questions) {
						const answer = answers.get(question.id);
						if (!answer) continue;
						const summary = describeAnswer(answer, false);
						addWithPrefix(" ", (w) => md(`${question.label}: ${summary}`, w, (s) => theme.fg("text", s)));
					}
					lines.push("");
					if (allAnswered()) {
						addWithPrefix(" ", [theme.fg("success", "Press Enter to submit")]);
					} else {
						const missing = questions
							.filter((question) => !answers.has(question.id))
							.map((question) => question.label)
							.join(", ");
						addWithPrefix(" ", [theme.fg("warning", `Unanswered: ${missing}`)]);
					}
				} else {
					addWithPrefix(" ", (w) => md(q.prompt, w, (s) => theme.fg("text", s)));
					lines.push("");
					renderOptions(q);
					if (inputMode) {
						lines.push("");
						addWithPrefix(" ", [theme.fg("muted", q.multiSelect ? "Anything else:" : "Your answer:")]);
						for (const line of editor.render(Math.max(1, renderWidth - 2))) {
							lines.push(` ${line}`);
						}
					}
				}

				lines.push("");
				let help: string;
				if (inputMode) help = "Enter to submit • Esc to go back";
				else if (!q) help = "Tab/←→ navigate • Enter submit • Esc cancel";
				else {
					const select = q.multiSelect
						? "↑↓ move • Space/1-9 toggle • Enter confirm"
						: "↑↓ move • 1-9/Enter select";
					help = isMulti ? `Tab/←→ questions • ${select} • Esc cancel` : `${select} • Esc cancel`;
				}
				addWithPrefix(" ", [theme.fg("dim", help)]);
				if (deadline !== undefined) {
					const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
					addWithPrefix(" ", [theme.fg("warning", `Goes on with the default${isMulti ? "s" : ""} in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} • any key stops the countdown`)]);
				}
				lines.push(theme.fg("accent", "─".repeat(renderWidth)));

				cachedLines = lines;
				return lines;
			}

			goToTab(0);
			return {
				render,
				invalidate: () => {
					cachedLines = undefined;
				},
				handleInput,
			};
		},
		{ blocked: { kind: "question", message: asking || "Waiting for your answer" } },
	);
}

export default function questionnaire(pi: ExtensionAPI) {
	/** The defaults this branch went on with that the user has not looked at. */
	const open = (ctx: ExtensionContext): Decision[] => {
		const entries = ctx.sessionManager.getBranch().filter((entry) => entry.type === "custom");
		const settled = entries.findLastIndex((entry) => entry.customType === SETTLED);
		return entries.slice(settled + 1).flatMap((entry) => (entry.customType === DECISION ? [entry.data as Decision] : []));
	};
	const showOpen = (ctx: ExtensionContext) => {
		const count = open(ctx).length;
		ctx.ui.setStatus(DECISION, count > 0 ? `${count} decision${count === 1 ? "" : "s"} taken without you (/decisions)` : undefined);
	};
	pi.on("session_start", (_event, ctx) => showOpen(ctx));
	pi.on("session_tree", (_event, ctx) => showOpen(ctx));

	pi.registerCommand("decisions", {
		description: "Confirm or reverse the defaults the agent went on with while you were away",
		handler: async (_args, ctx) => {
			const decisions = open(ctx);
			if (decisions.length === 0) return ctx.ui.notify("Nothing was decided without you.", "info");
			// Two forms can use the same question id.
			const questions = decisions.map(({ question, at }, i) => ({
				...question,
				id: String(i),
				prompt: `${question.prompt}\n\n*Decided without you at ${clock(at)}. To undo it: ${question.undo}*`,
			}));
			const result = await askUser(ctx, questions, undefined, decisions.map(({ answer }, i) => ({ ...answer, id: String(i) })));
			if (result.cancelled) return;
			pi.appendEntry(SETTLED);
			showOpen(ctx);
			const reversed = decisions.flatMap(({ question, answer }, i) => {
				const now = result.answers.find((given) => given.id === String(i));
				const [before, after] = [describeAnswer(answer, true), now && describeAnswer(now, true)];
				return after === undefined || after === before ? [] : [`- ${firstLine(question.prompt)}\n  You went on with: ${before}\n  I want: ${after}\n  How you said it can be undone: ${question.undo}`];
			});
			if (reversed.length === 0) return ctx.ui.notify(`Confirmed ${decisions.length === 1 ? "the decision" : `all ${decisions.length} decisions`}.`, "info");
			pi.sendUserMessage(`I decide differently from what you went on with while I was away. Undo it and what was built on it, then carry on:\n\n${reversed.join("\n")}`, ctx.isIdle() ? undefined : { deliverAs: "steer" });
		},
	});

	pi.registerTool({
		name: "questionnaire",
		label: "Questionnaire",
		description:
			"Ask the user one or more questions. Use for clarifying requirements, getting preferences, or confirming decisions. For single questions, shows a simple option list. For multiple questions, shows a tab-based interface. Prompts, labels, and descriptions render Markdown; set multiSelect to let the user pick several options. Each option takes a label; value defaults to the label. The run waits for the answer, unless every question has a default and says how to undo it: then it goes on with those after 5 minutes without one, and the user can reverse them later. Ask questions that can go on without the user in a call of their own.",
		parameters: QuestionnaireParams,
		outputSchema: QuestionnaireOutput,
		// A script's deadline would cut the wait short; ask the user only from the session itself.
		exposure: "model-only",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (ctx.mode !== "tui" && !params.questions.every((q) => q.default)) {
				return errorResult("Error: UI not available (running in non-interactive mode)");
			}
			if (params.questions.length === 0) {
				return errorResult("Error: No questions provided");
			}

			const questions: Question[] = params.questions.map((q, i) => ({
				...q,
				label: q.label || `Q${i + 1}`,
				options: q.options.map((option) => ({ ...option, value: option.value ?? option.label })),
				multiSelect: q.multiSelect === true,
				allowOther: q.allowOther !== false,
			}));

			const ids = new Set<string>();
			for (const q of questions) {
				if (ids.has(q.id)) return errorResult(`Error: Duplicate question id "${q.id}"`, questions);
				ids.add(q.id);
				if (q.options.length === 0 && !q.allowOther) {
					return errorResult(`Error: Question "${q.id}" has no options and allowOther is false`, questions);
				}
				if (q.prefill !== undefined && (q.prefill.length === 0 || (q.prefill.length > 1 && !q.multiSelect) || valuesOf(q, q.prefill).includes(-1))) {
					return errorResult(`Error: The prefill of question "${q.id}" has to be the value of one of its options`, questions);
				}
				if (!q.default) continue;
				if (q.default.length === 0 || (q.default.length > 1 && !q.multiSelect) || defaultsOf(q).includes(-1)) {
					return errorResult(`Error: The default of question "${q.id}" has to be the value of one of its options`, questions);
				}
				if (!q.undo?.trim()) {
					return errorResult(`Error: Question "${q.id}" has a default but no undo. Say how you would undo it, or leave the default out and wait for the user`, questions);
				}
			}
			if (signal?.aborted) return errorResult("User cancelled the questionnaire", questions);

			const result: QuestionnaireResult =
				ctx.mode === "tui" ? await askUser(ctx, questions, signal) : { questions, answers: questions.map((q) => choose(q, defaultsOf(q))), cancelled: false, unanswered: true };

			if (result.cancelled) {
				return {
					content: [{ type: "text", text: "User cancelled the questionnaire" }],
					details: result,
					structuredContent: structured(result),
				};
			}

			const answerLines = result.answers.map((a) => {
				const qLabel = questions.find((q) => q.id === a.id)?.label ?? a.id;
				return `${qLabel}: ${describeAnswer(a, true)}`;
			});

			if (result.unanswered) {
				const at = Date.now();
				for (const answer of result.answers) pi.appendEntry<Decision>(DECISION, { question: questions.find((q) => q.id === answer.id)!, answer, at });
				showOpen(ctx);
				answerLines.unshift("Nobody answered, so go on with the defaults. The user can still reverse one, so keep what it takes to undo it and name each in your report:");
			}

			return {
				content: [{ type: "text", text: answerLines.join("\n") }],
				details: result,
				structuredContent: structured(result),
			};
		},

		renderCall(args, theme, _context) {
			const qs = (args.questions as Question[]) || [];
			const count = qs.length;
			const labels = qs.map((q) => q.label || q.id).join(", ");
			let text = theme.fg("toolTitle", theme.bold("questionnaire "));
			text += theme.fg("muted", `${count} question${count !== 1 ? "s" : ""}`);
			if (labels) text += theme.fg("dim", ` (${labels})`);
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme, _context) {
			const details = result.details as QuestionnaireResult | undefined;
			if (!details?.answers) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			if (details.cancelled) {
				return new Text(theme.fg("warning", "Cancelled"), 0, 0);
			}
			const lines = details.answers.map((a) => {
				const label = details.questions.find((q) => q.id === a.id)?.label ?? a.id;
				return `${theme.fg("success", "✓ ")}${theme.fg("accent", label)}: ${describeAnswer(a, false)}${details.unanswered ? theme.fg("warning", " (default, nobody answered)") : ""}`;
			});
			return new Text(lines.join("\n"), 0, 0);
		},
	});
}
