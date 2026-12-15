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
/** The main pane's share of the window; the child panes share the column beside it. */
const MAIN = 0.66;
/** How many children tile in that column; later ones float minimized instead. */
const TILED = 3;
/** Where a later child floats, minimized, at the bottom right of the window. */
const FLOATING = [0.68, 0.8, 0.3, 0.19];
// A pane that splits before the previous one landed would split the host beside it, so panes open one at a time.
let pending: Promise<unknown> = Promise.resolve();
const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
	const next = pending.then(work, work);
	pending = next.catch(() => undefined);
	return next;
};

export interface Pane {
	block: string;
	alive: () => Promise<boolean>;
	close: () => Promise<void>;
	/** Stops stacking new panes under this one; the pane itself stays. */
	release: () => void;
}

export interface PaneOptions {
	/** Takes the keyboard when the pane opens, for a child the user is meant to type into. */
	focus?: boolean;
}

/** Runs `argv` in a new pane right of `host`, or under the last pane opened here, without taking focus unless `options.focus` asks; past `TILED` children it floats the pane, minimized, at the bottom right. */
export async function openPane(host: string, link: string, label: string, cwd: string, argv: string[], env: NodeJS.ProcessEnv, events: string, options: PaneOptions = {}): Promise<Pane> {
	const { session_id: session, block: { window_id: window } } = JSON.parse(await rex(["block", "inspect", host, "--json"])) as { session_id: string; block: { window_id: string } };
	const file = join(link, "launch.sh");
	const launch = launchScript(argv, env, events);
	writeFileSync(`${file}.env`, launch.env, { mode: 0o600 });
	chmodSync(`${file}.env`, 0o600);
	writeFileSync(file, launch.script);
	const layout = { block: { flavor: "com.superlogical.terminal.shell", label, options: { command: ["/bin/sh", file], shell: "none", cwd } } };
	const call = (method: string, args: unknown) => rex(["api", "call", "-s", session, method, "-"], args);
	// A new child goes under the newest pane, so the column always ends with it.
	const split = (anchor: string) =>
		call("session.new_split", {
			anchor_id: anchor,
			direction: anchor === host ? "horizontal" : "vertical",
			side: "after",
			ratio: anchor === host ? MAIN : 0.5,
			focus: options.focus ?? false,
			layout,
		});
	// Each split halves the pane above it, so even out the column once the child is in it.
	const even = async () => {
		const last = column.length - 1;
		for (let i = 0; i < last; i++) await call("session.resize_pane", { direction: "vertical", before_block_id: column[i], after_block_id: column[i + 1], ratio: 1 / (column.length - i) }).catch(() => undefined);
	};
	const create = async (): Promise<{ block: string; layer?: string }> => {
		if (column.length >= TILED) {
			const { layer_id: layer, block_ids } = JSON.parse(await call("session.new_layer", { bounds: FLOATING, window_id: window, focus: false, layout })) as {
				layer_id: string;
				block_ids: (string | null)[];
			};
			const [block] = block_ids;
			try {
				if (!block) throw new Error("Rex created the floating layer without a pane.");
				// A new layer starts normal: the server cannot create one minimized.
				await call("session.set_layer_state", { layer_id: layer, state: "minimized" });
				return { block, layer };
			} catch (error) {
				await call("session.close_layer", { layer_id: layer }).catch(() => undefined);
				throw error;
			}
		}
		// The user may have closed the pane the column ends in.
		const created = await split(column.at(-1) ?? host).catch((error) => (column.length > 0 ? split(host) : Promise.reject(error)));
		const [block] = (JSON.parse(created) as { block_ids: string[] }).block_ids;
		if (!block) throw new Error("Rex created the split without a pane.");
		column.push(block);
		await even();
		// A new block evens out the split it lands in, so the host's share is restored rather than assumed.
		await call("session.resize_pane", { direction: "horizontal", before_block_id: host, after_block_id: column[0], ratio: MAIN }).catch(() => undefined);
		return { block };
	};
	let opened: { block: string; layer?: string };
	try {
		opened = await inTurn(create);
	} catch (error) {
		rmSync(`${file}.env`, { force: true });
		throw error;
	}
	const { block, layer } = opened;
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
			await (layer ? call("session.close_layer", { layer_id: layer }) : rex(["block", "close", block])).catch(() => undefined);
		},
	};
}
