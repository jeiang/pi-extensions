import { execFile } from "node:child_process";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function rex(args: string[], input?: unknown): Promise<string> {
	const child = exec("rex", args, { timeout: 15_000 });
	if (input !== undefined) child.child.stdin?.end(JSON.stringify(input));
	return (await child).stdout;
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

// The pane is its own terminal: the parent's identity, size, and resume token must not reach the program in it.
const TERMINAL = /^(REX_|TERM|COLORTERM$|COLUMNS$|LINES$|OSC7577_TOKEN$)/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A shell script that runs `argv` under `env` and appends the exit code to `events` as `{"type":"exit","code":n}`.
 * The environment is read from `<script>.env`, which the script deletes before anything else, so its secrets are on disk only until the pane starts.
 */
export function launchScript(argv: string[], env: NodeJS.ProcessEnv, events: string): { script: string; env: string } {
	const exports = Object.entries(env).flatMap(([name, value]) => (value !== undefined && NAME.test(name) && !TERMINAL.test(name) ? [`export ${name}=${quote(value)}`] : []));
	return {
		script: ['. "$0.env"', 'rm -f "$0.env"', argv.map(quote).join(" "), `printf '{"type":"exit","code":%d}\\n' "$?" >> ${quote(events)}`, ""].join("\n"),
		env: `${exports.join("\n")}\n`,
	};
}

/** The Rex block this process runs in, if Rex says so. */
export const hostBlock = () => process.env.REX_BLOCK;

// Child panes still open, oldest first; a new one goes under the newest so the children share one column.
const column: string[] = [];

export interface Pane {
	block: string;
	alive: () => Promise<boolean>;
	close: () => Promise<void>;
	/** Stops stacking new panes under this one; the pane itself stays. */
	release: () => void;
}

/** Runs `argv` in a new pane right of `host`, or under the last pane opened here, without taking focus. */
export async function openPane(host: string, link: string, label: string, cwd: string, argv: string[], env: NodeJS.ProcessEnv, events: string): Promise<Pane> {
	const { session_id: session } = JSON.parse(await rex(["block", "inspect", host, "--json"])) as { session_id: string };
	const file = join(link, "launch.sh");
	const launch = launchScript(argv, env, events);
	writeFileSync(`${file}.env`, launch.env, { mode: 0o600 });
	chmodSync(`${file}.env`, 0o600);
	writeFileSync(file, launch.script);
	const split = (anchor: string) =>
		rex(["api", "call", "-s", session, "session.new_split", "-"], {
			anchor_id: anchor,
			direction: anchor === host ? "horizontal" : "vertical",
			side: "after",
			ratio: anchor === host ? 0.62 : 0.5,
			focus: false,
			layout: { block: { flavor: "com.superlogical.terminal.shell", label, options: { command: ["/bin/sh", file], shell: "none", cwd } } },
		});
	let created: string;
	try {
		// The user may have closed the pane the column ends in.
		created = await split(column.at(-1) ?? host).catch((error) => (column.length > 0 ? split(host) : Promise.reject(error)));
	} catch (error) {
		rmSync(`${file}.env`, { force: true });
		throw error;
	}
	const [block] = (JSON.parse(created) as { block_ids: string[] }).block_ids;
	if (!block) throw new Error("Rex created the split without a pane.");
	column.push(block);
	const release = () => {
		const at = column.indexOf(block);
		if (at >= 0) column.splice(at, 1);
	};
	return {
		block,
		release,
		// Only Rex saying the block is gone counts; a slow or failed call says nothing about the pane.
		alive: () => rex(["block", "inspect", block, "--json"]).then(() => true, (error: Error & { stderr?: string }) => !/not_found/.test(`${error.stderr} ${error.message}`)),
		close: async () => {
			release();
			rmSync(`${file}.env`, { force: true });
			await rex(["block", "close", block]).catch(() => undefined);
		},
	};
}
