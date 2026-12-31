import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { follow } from "../base/link.ts";
import { type Float, hostBlock, openFloat } from "../base/pane.ts";

/** Draws Nix's JSON log as a build graph; the package names its store path here. */
const ROM = "rom";
/** Where the graph floats: the top right, clear of the editor. */
const BOUNDS = [0.6, 0.02, 0.39, 0.32];
/** Work done before this shows nothing. */
const QUIET_MS = 5000;
const POLL_MS = 1000;
/** Activities worth a pane: copying a path, building, and substituting. Evaluation starts none of them. */
const WORK = new Set([100, 105, 108]);

function startsWork(line: string): boolean {
	try {
		const { action, type } = JSON.parse(line) as { action?: string; type?: number };
		return action === "start" && type !== undefined && WORK.has(type);
	} catch {
		return false;
	}
}

// pi loads extensions separately, but one pane at a time is enough for the process.
const KEY = Symbol.for("pi-extensions.workspace.nixwatch");
const store = globalThis as typeof globalThis & { [KEY]?: { open: boolean } };
const pane = (store[KEY] ??= { open: false });

/**
 * In Rex, shows what the nix commands run with `env` build and download in a floating pane, until `stop`.
 * They log to a file for it beside their usual output, which stays as it is.
 */
export function watchNix(label: string, cwd: string, env: NodeJS.ProcessEnv): { env: { NIX_CONFIG: string }; stop: () => void } | undefined {
	const host = hostBlock();
	if (!host) return undefined;
	const file = join(tmpdir(), `pi-nix-${randomUUID()}.json`);
	const started = Date.now();
	let working = false;
	let float: Promise<Float | undefined> | undefined;
	const unfollow = follow(file, (line) => {
		working ||= startsWork(line);
	}, POLL_MS);
	const timer = setInterval(() => {
		if (!working || pane.open || Date.now() - started < QUIET_MS) return;
		clearInterval(timer);
		unfollow();
		pane.open = true;
		const graph = [ROM, "--json", "--log-lines", "0", "--legend", "compact", "--icons", "nerd"];
		float = openFloat(host, label, BOUNDS, { command: ["/bin/sh", "-c", 'tail -n +1 -F "$0" | exec "$@"', file, ...graph], cwd, shell: "none" }).catch(() => undefined);
	}, POLL_MS);
	return {
		env: { NIX_CONFIG: [env.NIX_CONFIG, `json-log-path = ${file}`].filter(Boolean).join("\n") },
		stop: () => {
			clearInterval(timer);
			unfollow();
			rmSync(file, { force: true });
			// The pane may still be opening.
			void float
				?.then((opened) => opened?.close())
				.catch(() => undefined)
				.finally(() => {
					pane.open = false;
				});
		},
	};
}
