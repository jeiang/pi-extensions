import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { glob, lstat, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

const NAME = "scratch";
/** Where the sessions directory holds them: a session's own, and that of a child it ran. */
const PLACES = [`*/*/${NAME}`, `*/subagents/*/*/${NAME}`];
/** How long a scratch directory outlives the last use of its session. */
const UNUSED_MS = 7 * 24 * 60 * 60_000;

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

/** Whether `path` or anything under it changed after `since`. A recursive readdir would follow links out of the directory. */
async function changedSince(path: string, since: number): Promise<boolean> {
	const found = await lstat(path);
	if (found.mtimeMs > since) return true;
	if (!found.isDirectory()) return false;
	for (const name of await readdir(path)) if (await changedSince(join(path, name), since)) return true;
	return false;
}

async function remove(dir: string): Promise<void> {
	const options = { recursive: true, force: true };
	await rm(dir, options).catch(async () => {
		// A directory copied out of the Nix store is read-only, which keeps its files in place.
		await promisify(execFile)("chmod", ["-R", "u+w", dir]);
		await rm(dir, options);
	});
}

/** Removes the scratch directories under `sessions` whose session was last used over a week ago. Its transcript, logs, and plans stay. */
export async function clearScratch(sessions: string): Promise<void> {
	const since = Date.now() - UNUSED_MS;
	const places: string[] = [];
	for await (const place of glob(PLACES, { cwd: sessions })) places.push(place);
	for (const place of places) {
		const dir = join(sessions, place);
		const transcript = `${dirname(dir)}.jsonl`;
		try {
			if (existsSync(transcript) && (await changedSince(transcript, since))) continue;
			// A job can write there long after the session's last entry.
			if (await changedSince(dir, since)) continue;
			await remove(dir);
		} catch {
			// Another session was faster, or the next one tries again.
		}
	}
}

const listed = (files: { path: string; bytes: number }[]) => files.map((file) => `- ${file.path} (${file.bytes} B)`).join("\n");

/** Reminds a resumed session of the notes it left in its scratch directory, which codemode gives scripts as SCRATCH, and clears the ones no session has used for a week. */
export default function (pi: ExtensionAPI) {
	let cleared = false;
	// Not at the start: a session taken up again after a week has used its own by the end of a run.
	pi.on("agent_settled", () => {
		if (cleared) return;
		cleared = true;
		clearScratch(join(getAgentDir(), "sessions")).catch(() => {});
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
