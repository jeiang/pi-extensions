import { existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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

/** Reminds a resumed session of the notes it left in its scratch directory, which codemode gives scripts as SCRATCH. */
export default function (pi: ExtensionAPI) {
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
