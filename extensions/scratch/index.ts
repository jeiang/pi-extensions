import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const NAME = "scratch";

/** The session's scratch directory: a folder beside its session file, or in the temp directory when the session is not saved. */
export function scratchDir(file: string | undefined, sessionId: string): string {
	return file ? join(file.replace(/\.jsonl$/, ""), NAME) : join(tmpdir(), `pi-${NAME}`, sessionId);
}

/** Every file under `dir` with its size, by relative path; empty when the directory does not exist yet. */
export function scratchFiles(dir: string): { path: string; bytes: number }[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => {
			const full = join(entry.parentPath, entry.name);
			return { path: relative(dir, full), bytes: statSync(full).size };
		})
		.sort((a, b) => a.path.localeCompare(b.path));
}

const listed = (files: { path: string; bytes: number }[]) => files.map((file) => `- ${file.path} (${file.bytes} B)`).join("\n");

/** Notes that outlive the context: facts from a long exploration, or work a later agent picks up. */
export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: NAME,
		label: "Scratch",
		description:
			"Get this session's scratch directory, for notes that must outlive the context: facts found while exploring a large codebase, work handed to a later agent, findings the user does not need as a report. It is in the session folder, outside the working tree, so nothing written there reaches the repository or a commit. The first line of the reply is the absolute path; the lines after it list the files the directory already holds. It creates the directory; write, read, and edit files under it with the file tools, as any other file.",
		promptSnippet: "The session's scratch directory for notes that outlive the context (write them with the file tools)",
		parameters: Type.Object({}),
		async execute(_id, _input, _signal, _onUpdate, ctx) {
			const dir = scratchDir(ctx.sessionManager.getSessionFile(), ctx.sessionManager.getSessionId());
			mkdirSync(dir, { recursive: true });
			const files = scratchFiles(dir);
			const holds = files.length === 0 ? "It is empty." : `It holds ${files.length} file${files.length === 1 ? "" : "s"}:\n${listed(files)}`;
			return { content: [{ type: "text", text: `${dir}\n\n${holds}` }], details: undefined };
		},
	});

	// A resumed run cannot remember what it wrote there; name the files once so it reads them instead of repeating the work.
	pi.on("session_start", (event, ctx) => {
		if (event.reason !== "resume") return;
		const dir = scratchDir(ctx.sessionManager.getSessionFile(), ctx.sessionManager.getSessionId());
		const files = scratchFiles(dir);
		if (files.length === 0) return;
		const content = `[scratch] ${dir} holds notes from earlier in this session:\n${listed(files)}\nRead what you need before repeating work they record.`;
		pi.sendMessage({ customType: NAME, content, display: true }, {});
	});
}
