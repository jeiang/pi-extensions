import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Editor,
	type Focusable,
	Input,
	Key,
	Markdown,
	Marked,
	matchesKey,
	type Token,
	type Tokens,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { drawMermaid } from "./mermaid.ts";

/** One thing to decide on, or one part of a document to read. */
export interface Item {
	id: string;
	title: string;
	/** Markdown under the title. */
	body?: string;
	/** Items with the same group stand together under it. */
	group?: string;
	/** Ways to say yes, of which the user picks one. */
	options?: string[];
	/** Columns a part of a document is set in by, as a nested list item is. */
	indent?: number;
}

export interface Sheet {
	title: string;
	items: Item[];
	/** The items are the parts of one text, in order: shown as that text, with notes and no verdicts. */
	document?: boolean;
}

export const VERDICTS = ["yes", "maybe", "no"] as const;
export type Verdict = (typeof VERDICTS)[number];
export interface Answer {
	verdict?: Verdict;
	option?: string;
	note?: string;
}
export type Answers = Record<string, Answer>;

/** Splits Markdown into the parts a note can stand on: headings, paragraphs, list items, code blocks, and tables. */
export function partsOf(text: string): Item[] {
	const parts: Item[] = [];
	const seen = new Map<string, number>();
	const add = (source: string, indent: number) => {
		const body = source.trim();
		if (!body) return;
		const count = seen.get(body) ?? 0;
		seen.set(body, count + 1);
		// A part is known by its text, so its note stays with it when other parts change; trailing spaces tell equal parts apart.
		parts.push({ id: body + " ".repeat(count), title: "", body, ...(indent ? { indent } : {}) });
	};
	const walk = (tokens: Token[], indent: number) => {
		for (const token of tokens) {
			if (token.type !== "list") {
				// A link definition shows nothing, so the cursor would vanish on it.
				if (token.type !== "def") add(token.raw, indent);
				continue;
			}
			const list = token as Tokens.List;
			list.items.forEach((item, i) => {
				const mark = list.ordered ? `${Number(list.start || 1) + i}. ` : "- ";
				const own = item.tokens.filter((child) => child.type !== "list").map((child) => child.raw).join("").trim();
				if (own) add(mark + own.replace(/\n(?=.)/g, `\n${" ".repeat(mark.length)}`), indent);
				walk(item.tokens.filter((child) => child.type === "list"), indent + 2);
			});
		}
	};
	walk(new Marked().lexer(text), 0);
	return parts;
}

const MARK: Record<Verdict, string> = { yes: "✓", maybe: "~", no: "✗" };
const COLOR = { yes: "success", maybe: "warning", no: "muted" } as const;
/** From this width on the list stands beside the card. */
const BESIDE = 90;

export interface SheetEvents {
	changed: (answers: Answers) => void;
	/** The user sent the answers, or closed the sheet to come back to it. */
	done: (sent: boolean) => void;
}

/** The sheet as a component that fills the terminal. `answers` are the ones given so far. */
export function sheetView(tui: TUI, theme: Theme, sheet: Sheet, answers: Answers, events: SheetEvents): Component & Focusable & { update: (next: Sheet) => void } {
	let mode: "browse" | "note" | "search" = "browse";
	let query = "";
	let scroll = 0;
	/** Set when the cursor moved, so that the next render scrolls to it. */
	let follow = true;
	/** The user pressed send with items still open. */
	let asked = false;
	/** The item the note being written belongs to. */
	let noting = "";
	/** The item on each row, and how far right a click on it counts. */
	let targets: (string | undefined)[] = [];
	let reach = 0;
	let cache: { width: number; rows: number; lines: string[] } | undefined;
	const editor = new Editor(tui, { borderColor: (s) => theme.fg("accent", s), selectList: { selectedPrefix: String, selectedText: String, description: String, scrollInfo: String, noMatch: String } });
	const search = new Input();

	const matches = (item: Item) => `${item.title}\n${item.body ?? ""}\n${item.group ?? ""}`.toLowerCase().includes(query.toLowerCase());
	/** The items in view: a search narrows a list, and only moves through a document. */
	const shown = () => (query && !sheet.document ? sheet.items.filter(matches) : sheet.items);
	let current = (sheet.document ? undefined : sheet.items.find((item) => !answers[item.id]?.verdict))?.id ?? sheet.items[0]?.id;
	const position = () => Math.max(0, shown().findIndex((item) => item.id === current));
	const item = () => shown()[position()];
	const count = (verdict?: Verdict) => sheet.items.filter(({ id }) => answers[id]?.verdict === verdict).length;
	const noted = () => Object.values(answers).filter(({ note }) => note).length;

	const refresh = () => {
		cache = undefined;
		tui.requestRender();
	};
	const show = (id: string | undefined) => {
		if (id !== undefined) current = id;
		follow = true;
		if (!sheet.document) scroll = 0;
		refresh();
	};
	const move = (to: number) => {
		const items = shown();
		show(items[Math.min(items.length - 1, Math.max(0, to))]?.id);
	};
	const answer = (id: string | undefined, patch: Answer) => {
		if (id === undefined) return;
		const next = Object.fromEntries(Object.entries({ ...answers[id], ...patch }).filter(([, value]) => value)) as Answer;
		if (Object.keys(next).length > 0) answers[id] = next;
		else delete answers[id];
		events.changed(answers);
		refresh();
	};
	const takeNote = (text: string) => answer(noting, { note: text.trim() });
	editor.onSubmit = (text) => {
		mode = "browse";
		takeNote(text);
	};
	const leaveSearch = () => {
		mode = "browse";
		if (!sheet.document || !query) return refresh();
		const at = position();
		show([...sheet.items.slice(at + 1), ...sheet.items.slice(0, at + 1)].find(matches)?.id);
	};

	const markdown = (text: string, width: number) => new Markdown(text, 0, 0, getMarkdownTheme(), undefined, { transform: drawMermaid(theme) }).render(Math.max(1, width)).map((line) => line.trimEnd());
	const wrapped = (text: string, width: number) => wrapTextWithAnsi(text, Math.max(1, width));
	const pad = (line: string, width: number) => `${truncateToWidth(line, width)}${" ".repeat(Math.max(0, width - visibleWidth(line)))}`;
	const noteLines = (note: string, width: number) => wrapped(theme.fg("warning", `✎ ${note}`), width);
	const clampScroll = (total: number, rows: number) => {
		scroll = Math.min(Math.max(0, scroll), Math.max(0, total - rows));
	};

	const documentLines = (width: number, rows: number) => {
		const lines: string[] = [];
		const owners: (string | undefined)[] = [];
		let [from, to] = [0, 0];
		let before = "";
		for (const { id, body = "", indent = 0 } of sheet.items) {
			const listed = (text: string) => /^(-|\d+\.) /.test(text);
			if (before && !(listed(body) && listed(before))) lines.push("");
			before = body;
			const active = id === current;
			const gutter = `${active ? theme.fg("accent", "▌ ") : "  "}${" ".repeat(indent)}`;
			const start = lines.length;
			for (const line of markdown(body, width - 2 - indent)) lines.push(gutter + line);
			const { note } = answers[id] ?? {};
			if (note && !(mode === "note" && id === noting)) for (const line of noteLines(note, width - 4 - indent)) lines.push(`${gutter}  ${line}`);
			for (let row = start; row < lines.length; row++) owners[row] = id;
			if (active) [from, to] = [start, lines.length - 1];
		}
		if (follow) {
			if (from < scroll || to - from >= rows) scroll = from;
			else if (to >= scroll + rows) scroll = to - rows + 1;
			follow = false;
		}
		clampScroll(lines.length, rows);
		targets = owners.slice(scroll, scroll + rows);
		return lines.slice(scroll, scroll + rows);
	};

	const listLines = (width: number, rows: number) => {
		const lines: string[] = [];
		const owners: (string | undefined)[] = [];
		let at = 0;
		let group: string | undefined;
		for (const entry of shown()) {
			if (entry.group && entry.group !== group) {
				if (lines.length > 0) lines.push("");
				lines.push(theme.fg("muted", theme.bold(truncateToWidth(entry.group, width))));
			}
			group = entry.group;
			const { verdict, note } = answers[entry.id] ?? {};
			const mark = verdict ? theme.fg(COLOR[verdict], MARK[verdict]) : theme.fg("dim", "·");
			const row = `${mark} ${verdict === "no" ? theme.fg("muted", entry.title) : entry.title}${note ? theme.fg("warning", " ✎") : ""}`;
			if (entry.id === current) at = lines.length;
			owners[lines.length] = entry.id;
			lines.push(entry.id === current ? theme.bg("selectedBg", pad(row, width)) : truncateToWidth(row, width));
		}
		const start = Math.min(Math.max(0, at - Math.floor(rows / 2)), Math.max(0, lines.length - rows));
		targets = owners.slice(start, start + rows);
		return lines.slice(start, start + rows);
	};

	const cardLines = (width: number, rows: number) => {
		const entry = item();
		if (!entry) return [theme.fg("muted", "Nothing matches.")];
		const { verdict, option, note } = answers[entry.id] ?? {};
		const lines = [...wrapped(theme.fg("accent", theme.bold(entry.title)), width), verdict ? theme.fg(COLOR[verdict], `${MARK[verdict]} ${verdict}`) : theme.fg("dim", "open"), ""];
		if (entry.body) lines.push(...markdown(entry.body, width), "");
		entry.options?.forEach((text, i) => lines.push(...wrapped(`${theme.fg("accent", String(i + 1))} ${option === text ? theme.fg("success", `◉ ${text}`) : `○ ${text}`}`, width)));
		if (note && mode !== "note") lines.push("", ...noteLines(note, width));
		clampScroll(lines.length, rows);
		const visible = lines.slice(scroll, scroll + rows);
		if (rows > 0 && scroll + rows < lines.length) visible[visible.length - 1] = theme.fg("dim", `… ${lines.length - scroll - rows + 1} more lines (space)`);
		return visible;
	};

	const render = (width: number): string[] => {
		const { rows } = tui.terminal;
		if (cache?.width === width && cache.rows === rows && mode === "browse") return cache.lines;
		const inner = Math.max(1, width - 2);
		const rule = theme.fg("dim", "─".repeat(width));
		const inset = (lines: string[]) => lines.map((line) => ` ${line}`);

		const counts = sheet.document ? `${noted()} note${noted() === 1 ? "" : "s"}` : `${VERDICTS.map((verdict) => theme.fg(COLOR[verdict], `${count(verdict)} ${verdict}`)).join("  ")}  ${count()} open`;
		const head = [` ${pad(theme.bold(sheet.title), Math.max(1, inner - visibleWidth(counts) - 1))} ${counts}`, rule];

		editor.focused = view.focused && mode === "note";
		search.focused = view.focused && mode === "search";
		const keys = sheet.document
			? "j/k move · [ ] heading · e note · x clear · / search · s send the notes · q close"
			: `j/k move · y/m/n yes, maybe, no · x clear · ${item()?.options ? "1-9 pick · " : ""}e note · / search${query ? ` (${query}, Esc shows all)` : ""} · s send · q close`;
		const foot =
			mode === "note"
				? inset([theme.fg("accent", "Your note (Enter or Esc leaves it)"), ...editor.render(inner)])
				: mode === "search"
					? [rule, ...inset([theme.fg("accent", "Search (Enter or Esc leaves it)"), ...search.render(inner)])]
					: [rule, ...inset(wrapped(asked ? theme.fg("warning", `${count()} still open: s sends them that way, any other key goes on`) : theme.fg("dim", keys), inner))];

		const body = Math.max(0, rows - head.length - foot.length);
		let middle: string[];
		reach = width;
		if (sheet.document) middle = inset(documentLines(inner, body));
		else if (width >= BESIDE) {
			const left = Math.min(48, Math.floor(width * 0.38));
			const [list, card] = [listLines(left, body), cardLines(width - left - 5, body)];
			middle = Array.from({ length: body }, (_, i) => ` ${pad(list[i] ?? "", left)} ${theme.fg("dim", "│")} ${card[i] ?? ""}`);
			reach = left + 2;
		} else {
			// A low terminal has room for the card alone.
			const list = listLines(inner, body < 8 ? 0 : Math.max(3, Math.floor(body / 3)));
			const above = list.length > 0 ? [...inset(list), rule] : [];
			middle = [...above, ...inset(cardLines(inner, body - above.length))];
		}
		const all = [...head, ...middle, ...Array.from({ length: Math.max(0, body - middle.length) }, () => ""), ...foot];
		// The overlay cuts off what does not fit at the bottom, where the user types.
		const over = Math.max(0, all.length - rows);
		targets = [...head.map(() => undefined), ...targets].slice(over);
		const lines = all.slice(over).map((line) => pad(line, width));
		cache = { width, rows, lines };
		return lines;
	};

	const handleInput = (data: string) => {
		const key = (id: Parameters<typeof matchesKey>[1]) => matchesKey(data, id);
		if (mode === "note") {
			if (key(Key.escape)) mode = "browse";
			else editor.handleInput(data);
			// Saved with every key: the pane can close at any moment.
			if (mode === "note") takeNote(editor.getExpandedText());
			return refresh();
		}
		if (mode === "search") {
			if (key(Key.escape) || key(Key.enter)) return leaveSearch();
			search.handleInput(data);
			query = search.getValue().trim();
			return sheet.document ? refresh() : move(position());
		}
		const at = position();
		if (data === "s") {
			if (sheet.document ? noted() > 0 : asked || count() === 0) return events.done(true);
			asked = !sheet.document;
			return refresh();
		}
		asked = false;
		if (data === "q" || key(Key.ctrl("c"))) return events.done(false);
		if (data === "j" || key(Key.down)) return move(at + 1);
		if (data === "k" || key(Key.up)) return move(at - 1);
		if (data === "g" || key(Key.home)) return move(0);
		if (data === "G" || key(Key.end)) return move(shown().length - 1);
		const page = data === " " || key(Key.pageDown) ? 1 : data === "b" || key(Key.pageUp) ? -1 : 0;
		if (page) scroll += page * Math.max(1, tui.terminal.rows - 8);
		else if (key(Key.escape)) query = "";
		else if (data === "/") {
			mode = "search";
			query = "";
			search.setValue("");
		} else if (data === "e" && item()) {
			mode = "note";
			follow = true;
			noting = item()?.id ?? "";
			editor.setText(answers[noting]?.note ?? "");
		} else if (data === "x") return answer(item()?.id, { verdict: undefined, option: undefined, ...(sheet.document ? { note: undefined } : {}) });
		else if (sheet.document && (data === "]" || data === "[")) {
			const heading = ({ body = "" }: Item) => /^#{1,6} /.test(body);
			const to = data === "]" ? sheet.items.findIndex((entry, i) => i > at && heading(entry)) : sheet.items.findLastIndex((entry, i) => i < at && heading(entry));
			if (to >= 0) return move(to);
		} else if (!sheet.document) {
			const verdict = VERDICTS.find((name) => name[0] === data);
			const option = /^[1-9]$/.test(data) ? item()?.options?.[Number(data) - 1] : undefined;
			if (option) return answer(item()?.id, { option, verdict: answers[item()?.id ?? ""]?.verdict ?? "yes" });
			if (verdict) {
				answer(item()?.id, { verdict });
				return move(at + 1);
			}
		}
		refresh();
	};

	const view = {
		focused: true,
		render,
		handleInput,
		handleMouse: (event: TuiMouseEvent) => {
			if (mode !== "browse") return undefined;
			if (event.type === "wheel" && event.wheelDelta) {
				if (!sheet.document && event.x < reach && targets.length > 0) move(position() + Math.sign(event.wheelDelta));
				else scroll += event.wheelDelta;
				refresh();
				return { handled: true };
			}
			const target = event.type === "click" && event.x < reach ? targets[event.y] : undefined;
			if (target === undefined) return undefined;
			show(target);
			return { handled: true };
		},
		invalidate: () => {
			cache = undefined;
		},
		/** Shows another version of the document. */
		update: (next: Sheet) => {
			const at = position();
			sheet = next;
			if (!sheet.items.some(({ id }) => id === current)) current = sheet.items[Math.min(at, sheet.items.length - 1)]?.id;
			refresh();
		},
	};
	return view;
}

/** The answers as text for the agent: a list by verdict, or a document's notes under the parts they are about. */
export function answersText(sheet: Sheet, answers: Answers): string {
	if (sheet.document) {
		// A note whose part has changed since still counts, so it goes last.
		const ids = new Set([...sheet.items.map(({ id }) => id), ...Object.keys(answers)]);
		return [...ids].flatMap((id) => (answers[id]?.note ? [`${id.trimEnd().replace(/^/gm, "> ")}\n\n${answers[id].note}`] : [])).join("\n\n");
	}
	const line = ({ id, title }: Item) => {
		const { option, note } = answers[id] ?? {};
		return `- ${id}: ${title}${option ? ` → ${option}` : ""}${note ? `\n  note: ${note}` : ""}`;
	};
	const section = (name: string, verdict?: Verdict) => {
		const items = sheet.items.filter(({ id }) => answers[id]?.verdict === verdict);
		return items.length > 0 ? [`${name} (${items.length}):\n${items.map(line).join("\n")}`] : [];
	};
	return [...VERDICTS.flatMap((verdict) => section(verdict, verdict)), ...section("left open")].join("\n\n");
}
