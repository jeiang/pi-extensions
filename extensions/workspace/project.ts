import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** A new repository at `<parent>/<name>`, `~/Projects` by default: branch main, one empty commit. Refuses an existing path. */
export async function createProject(name: string, parent?: string): Promise<string> {
	if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new Error(`Name "${name}" must be a plain directory name.`);
	const base = parent ? resolve(parent.replace(/^~(?=$|\/)/, homedir())) : join(homedir(), "Projects");
	const path = join(base, name);
	if (existsSync(path)) throw new Error(`${path} already exists.`);
	mkdirSync(path, { recursive: true });
	try {
		await run("git", ["init", "--quiet", "-b", "main"], { cwd: path });
		await run("git", ["commit", "--quiet", "--allow-empty", "-m", "chore: initial commit"], { cwd: path });
	} catch (error) {
		// The directory stays: the repository exists, only the commit failed, and the message says why.
		const stderr = (error as { stderr?: string }).stderr?.trim();
		throw new Error(`git in ${path}: ${stderr || (error as Error).message}`);
	}
	return path;
}
