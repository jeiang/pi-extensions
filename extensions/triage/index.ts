import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { scratchDir } from "../scratch/index.ts";
import { sessionDir, sessionPath } from "../workspace/cwd.ts";
import { onCompletion, trackJob } from "../workspace/jobs.ts";
import { CHILD_ENV } from "../workspace/link.ts";
import { hostBlock } from "../workspace/pane.ts";
import { registerWakeRenderer, sendWake } from "../workspace/wake.ts";
import { answersOf, openSheet, type SheetPane, showSheet, type SheetRequest, sheetOf } from "./pane.ts";
import { answersText, VERDICTS } from "./sheet.ts";

const NAME = "triage";
/** Where the pane floats: over most of the window, since the user reads and decides there. */
const BOUNDS = [0.06, 0.04, 0.88, 0.9];

const sectionSchema = Type.Object({
	label: Type.String({ minLength: 1, description: "Heading for this block, such as Issue, Cause, or Fix." }),
	text: Type.String({ minLength: 1, description: "Markdown under the label." }),
});
const items = Type.Array(
	Type.Object({
		id: Type.String({ minLength: 1, description: "Short unique name; the answers come back under it." }),
		title: Type.String({ minLength: 1, description: "One line, shown in the list and at the top of the card." }),
		body: Type.Optional(Type.String({ description: "The card, in Markdown: what the user needs to decide." })),
		sections: Type.Optional(Type.Array(sectionSchema, { description: "Labeled Markdown blocks under the title, shown in order, such as Issue, Cause, and Fix." })),
		meta: Type.Optional(Type.String({ description: "Short muted line above the title, such as report, session, and day counts." })),
		group: Type.Optional(Type.String({ description: "Heading it stands under; keep the items of a group together." })),
		options: Type.Optional(Type.Array(Type.String(), { maxItems: 9, description: "Ways to say yes, of which the user picks one." })),
	}),
	{ minItems: 1 },
);
const params = Type.Object({
	title: Type.String({ description: "What the list is, in a few words. The same title opens a list again with the answers given so far." }),
	items: Type.Optional(items),
	file: Type.Optional(Type.String({ description: "A JSON file that holds the array of items instead, for a long list a script wrote." })),
	intro: Type.Optional(Type.String({ description: "Markdown shown under the title: what the verdicts mean here, or how to use the list." })),
	verdicts: Type.Optional(
		Type.Object({
			yes: Type.Optional(Type.String({ minLength: 1, description: "Display label for yes." })),
			maybe: Type.Optional(Type.String({ minLength: 1, description: "Display label for maybe." })),
			no: Type.Optional(Type.String({ minLength: 1, description: "Display label for no." })),
			open: Type.Optional(Type.String({ minLength: 1, description: "Display label for items left open." })),
		}, { description: "Display labels for the verdicts; answers still come back as yes, maybe, and no." }),
	),
	noteHint: Type.Optional(Type.String({ description: "What a note should say; shown in the note editor." })),
});

/** The items of a call, which may come from a file a script wrote. */
function itemsOf(source: unknown): Static<typeof items> {
	if (!Value.Check(items, source)) {
		const [problem] = Value.Errors(items, source);
		throw new Error(`triage needs an array of { id, title, body?, sections?, meta?, group?, options? }${problem ? `: ${problem.instancePath || "it"} ${problem.message}` : ""}.`);
	}
	const twice = source.find(({ id }, i) => source.findIndex((other) => other.id === id) !== i);
	if (twice) throw new Error(`Two items have the id "${twice.id}".`);
	return source;
}

/** The `triage` tool: a list the user sorts into yes, maybe, and no, with picks and notes, in a pane beside the conversation. */
export default function (pi: ExtensionAPI) {
	if (process.env[CHILD_ENV]) return;
	registerWakeRenderer(pi, NAME);
	let next = 1;
	const open = new Set<SheetPane>();
	// Its answers would wake nobody; they are saved, and the same title opens the list again.
	pi.on("session_shutdown", async () => {
		await Promise.all([...open].map((pane) => pane.close()));
	});

	pi.registerTool({
		name: NAME,
		label: "Triage",
		exposure: "deferred",
		namespace: { name: NAME, description: "Let the user sort a list of more than about six proposals, findings, or questions into yes, maybe, and no, with picks and notes, on cards in a pane. For fewer, use questionnaire." },
		description:
			"Let the user sort a list into yes, maybe, and no: each item is a card with Markdown, labeled sections, options to pick from, and a note. Returns at once; you are woken with every answer, or told that they closed it. Put the strongest items first, and on each card what the user needs to decide without this conversation: what it changes, why, and what it costs. Use sections such as Issue, Cause, and Fix instead of one long paragraph; set intro, verdicts, and noteHint to fit the list's wording.",
		parameters: params,
		async execute(_id, input: Static<typeof params>, _signal, _onUpdate, ctx) {
			if (ctx.mode !== "tui") throw new Error("triage needs an interactive terminal. Put the list in your report instead.");
			const source = itemsOf(input.file ? JSON.parse(readFileSync(sessionPath(ctx, input.file), "utf8")) : input.items);
			const session = ctx.sessionManager;
			const slug = input.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "list";
			const request: SheetRequest = {
				title: input.title,
				source,
				answers: join(dirname(scratchDir(session.getSessionFile(), session.getSessionId())), NAME, `${slug}.json`),
				intro: input.intro,
				verdicts: input.verdicts,
				noteHint: input.noteHint,
			};
			const again = existsSync(request.answers);
			const host = hostBlock();
			const pane = host ? await openSheet(host, BOUNDS, request, sessionDir(ctx)) : undefined;
			if (pane) open.add(pane);
			const work = (pane?.sent ?? showSheet(ctx, request)).then((sent) => {
				if (pane) open.delete(pane);
				const answers = answersOf(request);
				const counts = VERDICTS.map((verdict) => `${source.filter(({ id }) => answers[id]?.verdict === verdict).length} ${verdict}`).join(", ");
				if (!sent) return { text: `"${input.title}" closed before the user sent it: so far ${counts}, of ${source.length}, kept in ${request.answers}. Open it again, with the same title, only when they ask.`, failed: true };
				return { text: `The user sorted "${input.title}": ${counts}, of ${source.length}. The answers are also in ${request.answers}.\n\n${answersText(sheetOf(request), answers)}` };
			});
			const job = trackJob(session.getSessionId(), `${NAME}${next++}`, NAME, input.title, sessionDir(ctx), work, pane && (() => void pane.close()));
			onCompletion(job, () => sendWake(pi, NAME, job.result ?? "", { error: job.status !== "done" }));
			return {
				content: [{ type: "text", text: `"${input.title}" is open for the user${again ? ", with the answers they gave before" : ""} (job ${job.id}). You are woken with their answers. Do work that does not depend on them, or end your turn.` }],
				details: undefined,
			};
		},
	});
}
