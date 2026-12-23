import { type ExtensionAPI, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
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
});

const QuestionnaireParams = Type.Object({
	questions: Type.Array(QuestionSchema, { description: "Questions to ask the user" }),
});

type QuestionOption = Omit<Static<typeof QuestionOptionSchema>, "value"> & { value: string };
type RenderOption = QuestionOption & { isOther?: boolean };

interface Question {
	id: string;
	label: string;
	prompt: string;
	options: QuestionOption[];
	multiSelect: boolean;
	allowOther: boolean;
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
}

function errorResult(message: string, questions: Question[] = []) {
	return {
		content: [{ type: "text" as const, text: message }],
		details: { questions, answers: [], cancelled: true } satisfies QuestionnaireResult,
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

export default function questionnaire(pi: ExtensionAPI) {
	pi.registerTool({
		name: "questionnaire",
		label: "Questionnaire",
		description:
			"Ask the user one or more questions. Use for clarifying requirements, getting preferences, or confirming decisions. For single questions, shows a simple option list. For multiple questions, shows a tab-based interface. Prompts, labels, and descriptions render Markdown; set multiSelect to let the user pick several options. Each option takes a label; value defaults to the label.",
		parameters: QuestionnaireParams,
		// A script's deadline would cut the wait short; ask the user only from the session itself.
		exposure: "model-only",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (ctx.mode !== "tui") {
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
			}
			if (signal?.aborted) return errorResult("User cancelled the questionnaire", questions);

			const isMulti = questions.length > 1;
			const totalTabs = questions.length + 1; // questions + Submit
			// The terminal shows this as what pi waits for, as plain text.
			const asking = (questions[0]?.prompt.trim().split("\n")[0] ?? "").replace(/[*_`#]+/g, "").trim().slice(0, 160);

			const result = await ctx.ui.custom<QuestionnaireResult>(
				(tui, theme, _kb, done) => {
					let currentTab = 0;
					let optionIndex = 0;
					let inputMode = false;
					let cachedLines: string[] | undefined;
					const answers = new Map<string, Answer>();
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
					function submit(cancelled: boolean) {
						if (finished) return;
						finished = true;
						signal?.removeEventListener("abort", onAbort);
						const ordered = questions.flatMap((q) => answers.get(q.id) ?? []);
						done({ questions, answers: ordered, cancelled });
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
						optionIndex = answer?.selected[0] ? answer.selected[0].index - 1 : 0;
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
						const choices = selected.flatMap((i) => {
							const opt = q.options[i];
							return opt ? [{ index: i + 1, value: opt.value, label: opt.label }] : [];
						});
						answers.set(q.id, { id: q.id, selected: choices, custom });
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
								const suffix = (isOther && inputMode ? " ✎" : "") + (chosen ? theme.fg("success", " ✓") : "");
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
						lines.push(theme.fg("accent", "─".repeat(renderWidth)));

						cachedLines = lines;
						return lines;
					}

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

			if (result.cancelled) {
				return {
					content: [{ type: "text", text: "User cancelled the questionnaire" }],
					details: result,
				};
			}

			const answerLines = result.answers.map((a) => {
				const qLabel = questions.find((q) => q.id === a.id)?.label ?? a.id;
				return `${qLabel}: ${describeAnswer(a, true)}`;
			});

			return {
				content: [{ type: "text", text: answerLines.join("\n") }],
				details: result,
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
				return `${theme.fg("success", "✓ ")}${theme.fg("accent", label)}: ${describeAnswer(a, false)}`;
			});
			return new Text(lines.join("\n"), 0, 0);
		},
	});
}
