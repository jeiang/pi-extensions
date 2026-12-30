import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendLine, eventsFile, follow } from "../workspace/link.ts";
import { type Float, openFloat, writeLaunch } from "../workspace/pane.ts";
import { type Answers, type Item, partsOf, type Sheet, sheetView } from "./sheet.ts";

/** Names the directory a sheet's pane and the session that opened it exchange files through. */
const SHEET_ENV = "PI_SHEET";
const requestFile = (link: string) => join(link, "request.json");

export interface SheetRequest {
	title: string;
	/** The items to sort, or a Markdown file to read and take notes on. */
	source: Item[] | string;
	/** The file that keeps the answers as they are given, so nothing is lost when the pane closes. */
	answers: string;
	intro?: string;
	verdicts?: Sheet["verdicts"];
	noteHint?: string;
}

export const sheetOf = ({ title, source, intro, verdicts, noteHint }: SheetRequest): Sheet =>
	typeof source === "string"
		? { title, items: partsOf(readFileSync(source, "utf8")), document: true, intro, verdicts, noteHint }
		: { title, items: source, intro, verdicts, noteHint };
export const answersOf = ({ answers }: SheetRequest): Answers => (existsSync(answers) ? (JSON.parse(readFileSync(answers, "utf8")) as Answers) : {});

/** Shows the sheet over the whole terminal; true once the user sent it. */
export function showSheet(ctx: ExtensionContext, request: SheetRequest): Promise<boolean> {
	const { source, title } = request;
	return ctx.ui.custom<boolean>(
		(tui, theme, _keys, done) => {
			const changed = (answers: Answers) => {
				mkdirSync(dirname(request.answers), { recursive: true });
				writeFileSync(request.answers, JSON.stringify(answers, null, "\t"));
			};
			const view = sheetView(tui, theme, sheetOf(request), answersOf(request), { changed, done });
			if (typeof source !== "string") return view;
			// The agent or the user can change the document while it is open.
			const reload = () => existsSync(source) && view.update(sheetOf(request));
			watchFile(source, { interval: 500 }, reload);
			return Object.assign(view, { dispose: () => unwatchFile(source, reload) });
		},
		{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left" }, blocked: { kind: "question", message: title } },
	);
}

export interface SheetPane {
	/** True once the user sent the sheet, false when the pane closed without that. */
	sent: Promise<boolean>;
	close: () => Promise<void>;
}

/** Shows the sheet in a floating Rex pane beside the conversation, in a pi of its own that has this file as its only extension. */
export async function openSheet(host: string, bounds: number[], request: SheetRequest, cwd: string): Promise<SheetPane> {
	const link = mkdtempSync(join(tmpdir(), "pi-sheet-"));
	writeFileSync(requestFile(link), JSON.stringify(request));
	const events = eventsFile(link);
	writeFileSync(events, "");
	const argv = ["pi", "-ne", "-ns", "-np", "-nc", "-nt", "--no-mcp", "--no-session", "--no-approve", "--offline", "-e", fileURLToPath(import.meta.url)];
	const { command } = writeLaunch(link, argv, { ...process.env, [SHEET_ENV]: link }, events);
	let pane: Float;
	try {
		pane = await openFloat(host, request.title, bounds, { command, cwd, shell: "none" });
	} catch (error) {
		rmSync(link, { recursive: true, force: true });
		throw error;
	}
	const ended = Promise.withResolvers<boolean>();
	const unfollow = follow(events, (line) => ended.resolve((JSON.parse(line) as { type: string }).type === "sent"));
	// A pane the user closed writes nothing.
	const watch = setInterval(() => void pane.alive().then((alive) => alive || ended.resolve(false)), 5000);
	const sent = ended.promise.finally(async () => {
		clearInterval(watch);
		unfollow();
		await pane.close().catch(() => undefined);
		rmSync(link, { recursive: true, force: true });
	});
	const close = async () => {
		ended.resolve(false);
		await sent;
	};
	return { sent, close };
}

/** The extension of the pane's own pi: it shows the sheet, reports how that ended, and quits. */
export default function (pi: ExtensionAPI) {
	const link = process.env[SHEET_ENV];
	if (!link) return;
	pi.on("session_start", (_event, ctx) => {
		// Not awaited: pi finishes starting before it draws anything.
		void showSheet(ctx, JSON.parse(readFileSync(requestFile(link), "utf8")) as SheetRequest).then((sent) => {
			appendLine(eventsFile(link), { type: sent ? "sent" : "closed" });
			ctx.shutdown();
		});
	});
}
