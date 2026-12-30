import { execFile } from "node:child_process";
import { type Dir, existsSync, mkdirSync, opendirSync } from "node:fs";
import { glob, lstat, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

const NAME = "scratch";
const TMP = "tmp";
const DAY_MS = 24 * 60 * 60_000;
/** How long a session's scratch and temp directories and its commands' logs outlive its last use. */
const KEPT_MS = { [NAME]: 7 * DAY_MS, [TMP]: DAY_MS, logs: 30 * DAY_MS };
/** Directory entries checked for a file before giving up on a huge scratch directory. */
const MAX_ENTRIES = 2_000;

/** The session's scratch directory: a folder beside its session file, or in the temp directory when the session is not saved. */
export function scratchDir(file: string | undefined, sessionId: string): string {
	return file ? join(file.replace(/\.jsonl$/, ""), NAME) : join(tmpdir(), `pi-${NAME}`, sessionId);
}

/** The session's temp directory for artifacts: a folder beside its session file, or in the temp directory when the session is not saved. */
export function tmpDir(file: string | undefined, sessionId: string): string {
	return file ? join(file.replace(/\.jsonl$/, ""), TMP) : join(tmpdir(), `pi-${TMP}`, sessionId);
}

/** Whether `dir` holds a file, directly or in a subdirectory; stops after `MAX_ENTRIES` entries. */
export function scratchHasFiles(dir: string): boolean {
	const dirs = [""];
	let read = 0;
	for (let next = 0; next < dirs.length; next++) {
		const rel = dirs[next] ?? "";
		let handle: Dir;
		try {
			handle = opendirSync(join(dir, rel));
		} catch {
			continue;
		}
		try {
			for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
				if (++read > MAX_ENTRIES) return false;
				if (entry.isFile()) return true;
				if (entry.isDirectory()) dirs.push(rel ? join(rel, entry.name) : entry.name);
			}
		} finally {
			handle.closeSync();
		}
	}
	return false;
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

/** Removes the scratch and temp directories and command logs under `sessions` whose session was last used longer ago than they are kept. Its transcript and plans stay. */
export async function clearScratch(sessions: string): Promise<void> {
	const places: { place: string; since: number }[] = [];
	for (const [name, kept] of Object.entries(KEPT_MS))
		// A session's own, and that of a child it ran.
		for await (const place of glob([`*/*/${name}`, `*/subagents/*/*/${name}`], { cwd: sessions })) places.push({ place, since: Date.now() - kept });
	for (const { place, since } of places) {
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

/** Reminds a resumed session of the notes it left in its scratch directory, gives scripts SCRATCH and TMP, and clears those and the command logs of sessions long unused. */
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
		const file = ctx.sessionManager.getSessionFile();
		const id = ctx.sessionManager.getSessionId();
		mkdirSync(tmpDir(file, id), { recursive: true });
		if (event.reason !== "resume") return;
		const dir = scratchDir(file, id);
		if (!scratchHasFiles(dir)) return;
		pi.sendMessage(
			{ customType: NAME, content: `[scratch] ${dir} holds files from earlier in this session; list it before repeating work.`, display: true },
			{},
		);
	});
}
