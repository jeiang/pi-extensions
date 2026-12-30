import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const PS = process.platform === "darwin" ? "/bin/ps" : "ps";

export interface ProcessRow {
	pid: number;
	ppid: number;
	rssKb: number;
}

/** Parse `ps -axo pid=,ppid=,rss=` output. */
export function parseProcessTable(output: string): ProcessRow[] {
	const rows: ProcessRow[] = [];
	for (const line of output.split("\n")) {
		const fields = line.trim().split(/\s+/);
		if (fields.length < 3) continue;
		const [pid, ppid, rssKb] = fields.map(Number);
		if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(rssKb)) continue;
		rows.push({ pid: pid!, ppid: ppid!, rssKb: rssKb! });
	}
	return rows;
}

/** Total resident memory in KiB of a process and all of its descendants. */
export function treeRssKb(rows: readonly ProcessRow[], rootPid: number): number | undefined {
	const byPid = new Map(rows.map((row) => [row.pid, row]));
	if (!byPid.has(rootPid)) return undefined;
	const children = new Map<number, ProcessRow[]>();
	for (const row of rows) {
		const list = children.get(row.ppid);
		if (list) list.push(row);
		else children.set(row.ppid, [row]);
	}
	let total = 0;
	const seen = new Set<number>();
	const stack = [rootPid];
	while (stack.length > 0) {
		const pid = stack.pop()!;
		if (seen.has(pid)) continue;
		seen.add(pid);
		const row = byPid.get(pid);
		if (!row) continue;
		total += row.rssKb;
		for (const child of children.get(pid) ?? []) stack.push(child.pid);
	}
	return total;
}

export type RssReader = (pid: number | undefined) => Promise<number | undefined>;

/** Resident memory of a process tree in KiB, or undefined when it cannot be read. */
export async function processTreeRssKb(rootPid: number | undefined): Promise<number | undefined> {
	if (rootPid === undefined) return undefined;
	try {
		const { stdout } = await exec(PS, ["-axo", "pid=,ppid=,rss="], { timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
		return treeRssKb(parseProcessTable(stdout), rootPid);
	} catch {
		return undefined;
	}
}
