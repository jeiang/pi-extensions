import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";

const stemOf = (name: string) => name.slice(0, name.length - extname(name).length) || name;

/**
 * The tracked paths a missing `path` may have meant: a file or directory with its name first, then a
 * file with its name before the extension; among equals, the one that shares most of its directories.
 */
export function similarPaths(path: string, tracked: string[], limit = 5): string[] {
	const wanted = path.replace(/\/+$/, "").split("/");
	const name = (wanted.at(-1) ?? "").toLowerCase();
	if (!name) return [];
	const found = new Map<string, number>();
	const offer = (candidate: string, rank: number) => found.set(candidate, Math.min(found.get(candidate) ?? rank, rank));
	for (const file of tracked) {
		const parts = file.split("/");
		const base = (parts.at(-1) ?? "").toLowerCase();
		if (base === name) offer(file, 0);
		else if (stemOf(base) === stemOf(name)) offer(file, 1);
		for (let i = 0; i < parts.length - 1; i++) if (parts[i]!.toLowerCase() === name) offer(`${parts.slice(0, i + 1).join("/")}/`, 0);
	}
	const shared = (candidate: string) => {
		const parts = candidate.split("/");
		let count = 0;
		while (count < wanted.length - 1 && parts[count] === wanted[count]) count++;
		return count;
	};
	return [...found]
		.sort(([a, rankA], [b, rankB]) => rankA - rankB || shared(b) - shared(a) || a.length - b.length || a.localeCompare(b))
		.slice(0, limit)
		.map(([candidate]) => candidate);
}

/** `similarPaths` for a `path` that does not exist under the git checkout at `dir`; empty when it exists or lies outside. */
export async function trackedLike(dir: string, path: string): Promise<string[]> {
	const absolute = resolve(dir, path.replace(/^@/, ""));
	const inside = relative(dir, absolute);
	if (existsSync(absolute) || inside.startsWith("..") || isAbsolute(inside)) return [];
	const tracked = await new Promise<string>((done) => execFile("git", ["ls-files"], { cwd: dir, maxBuffer: 64 * 1024 * 1024, timeout: 5000 }, (error, stdout) => done(error ? "" : stdout)));
	return similarPaths(inside, tracked.split("\n").filter(Boolean));
}
