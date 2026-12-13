import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { type ExtensionAPI, truncateHead } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { sessionDir } from "../workspace/cwd.ts";

const exec = promisify(execFile);
const BIN = "terminal-browser";
/** Where the floating pane sits in a Rex window, as [x, y, w, h] fractions. */
const BOUNDS = [0.5, 0.05, 0.48, 0.9];
const REGISTER_MS = 20_000;

const params = Type.Object({
	op: Type.String({
		description:
			"open: show url in the browser (a floating pane in Rex, else a split), as a new tab once one is open. done: hand the browser back to the user without closing it. close: close this session's floating Rex pane. Anything else is an agent-browser command run on the open tab, e.g. snapshot, click, fill, type, press, scroll, get, eval, back, reload, wait, screenshot, tab, webmcp.",
	}),
	url: Type.Optional(Type.String({ description: "open: a url, localhost port, or path to an html file." })),
	args: Type.Optional(Type.Array(Type.String(), { description: 'The command\'s arguments, e.g. ["@e14"] for click, ["@e3", "hello"] for fill, ["title"] for get.' })),
});

interface Listing {
	browsers: { key: string; pane?: { pane: string } }[];
}

async function run(bin: string, args: string[], options: { cwd?: string; signal?: AbortSignal; input?: unknown } = {}): Promise<string> {
	const child = exec(bin, args, { cwd: options.cwd, signal: options.signal, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
	if (options.input !== undefined) child.child.stdin?.end(JSON.stringify(options.input));
	try {
		return (await child).stdout;
	} catch (error) {
		const failed = error as Error & { code?: string; stderr?: string; stdout?: string };
		if (failed.code === "ENOENT") throw new Error(`${bin} is not installed or not on PATH.`);
		throw new Error((failed.stderr || failed.stdout || failed.message).trim());
	}
}

const cli = (args: string[], cwd?: string, signal?: AbortSignal) => run(BIN, args, { cwd, signal });
const rex = (args: string[], input?: unknown) => run("rex", args, { input });

const browsers = async () => (JSON.parse(await cli(["ls", "--all", "--json"])) as Listing).browsers;

/** A `browser` tool that drives terminal-browser; in Rex it opens in a floating pane closed at session end. */
export default function (pi: ExtensionAPI) {
	let key: string | undefined;
	let layer: { session: string; id: string } | undefined;
	let acted = false;

	const closeLayer = async () => {
		if (!layer) return;
		const { session, id } = layer;
		try {
			await rex(["api", "call", "-s", session, "session.close_layer", "-"], { layer_id: id });
		} catch (error) {
			if (!/code=(?:not_found|session_not_found)\b/.test((error as Error).message)) throw error;
		}
		layer = undefined;
		key = undefined;
	};

	const openInRex = async (url: string, cwd: string, signal?: AbortSignal): Promise<string> => {
		const { session_id: session, block: { window_id: window } } = JSON.parse(await rex(["block", "inspect", process.env.REX_BLOCK!, "--json"])) as { session_id: string; block: { window_id: string } };
		if (!session || !window) throw new Error("Rex could not locate pi's pane; no browser opened.");
		const created = JSON.parse(
			await rex(["api", "call", "-s", session, "session.new_layer", "-"], {
				bounds: BOUNDS,
				window_id: window,
				focus: false,
				layout: { block: { flavor: "com.superlogical.terminal.shell", label: "browser", options: { command: [BIN, "open", url, "--no-merge"], cwd } } },
			}),
		) as { layer_id: string; block_ids: string[] };
		layer = { session, id: created.layer_id };
		try {
			const [block] = created.block_ids;
			if (!block) throw new Error("Rex created the floating layer without a pane.");
			const deadline = Date.now() + REGISTER_MS;
			while (Date.now() < deadline) {
				signal?.throwIfAborted();
				const found = (await browsers()).find((browser) => browser.pane?.pane === block);
				if (found) return found.key;
				await sleep(250, undefined, { signal });
			}
			const screen = await rex(["capture", "-b", block, "--trim"]).catch(() => "");
			throw new Error(`The browser did not start within ${REGISTER_MS / 1000}s.${screen.trim() ? `\nIts pane showed:\n${screen.trim()}` : ""}`);
		} catch (error) {
			await closeLayer();
			throw error;
		}
	};

	const open = async (url: string, cwd: string, signal?: AbortSignal): Promise<string> => {
		if (key && (await browsers()).some((browser) => browser.key === key)) return cli(["new-tab", "--browser", key, url], cwd, signal);
		await closeLayer();
		key = undefined;
		if (process.env.REX_BLOCK) {
			key = await openInRex(url, cwd, signal);
			return `opened ${url} in a floating pane (browser ${key})`;
		}
		const out = await cli(["open", url, "--split", "right", "--no-merge"], cwd);
		key = /opened (?:tab \S+ in )?(\S+)/.exec(out)?.[1];
		if (!key) throw new Error(`terminal-browser did not identify the opened browser.\n${out}`);
		return out;
	};

	const handBack = async (browser: string, signal?: AbortSignal) => {
		const output = await cli(["action", "--browser", browser, "done"], undefined, signal);
		acted = false;
		return output;
	};

	pi.on("agent_end", async () => {
		if (acted && key) await handBack(key).catch(() => undefined);
	});
	pi.on("session_shutdown", closeLayer);

	pi.registerTool({
		name: "browser",
		label: "Browser",
		description:
			"Use websites in a real browser (terminal-browser) the user watches beside the conversation. open shows a url; in Rex it opens a floating pane. done clears the agent overlay early; the run also clears it on completion. Use agent-browser commands on the open tab: snapshot returns the accessibility tree with @e refs to pass to click, fill, and the like. Prefer webmcp invoke when a page publishes a tool for the task; confirm with the user before a tool marked consequential. A snapshot goes stale after the page changes; take a new one. Output is limited to 2000 lines or 50 KiB. Commands time out after 60 seconds.",
		promptSnippet: "Open and drive websites in a browser beside the conversation",
		parameters: params,
		executionMode: "sequential",
		async execute(_id, input: Static<typeof params>, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const cwd = sessionDir(ctx);
			let text: string;
			if (input.op === "open") {
				if (ctx.mode !== "tui") throw new Error("browser open needs an interactive pi terminal; headless browsing is not supported.");
				if (!input.url || input.url.startsWith("-") || input.url.includes("\0")) throw new Error("open needs a url or html path, not a CLI option.");
				text = await open(input.url, cwd, signal);
			} else if (input.op === "close") {
				if (!layer) throw new Error("No floating Rex pane owned by this session. Use tab close to close the active browser tab.");
				await closeLayer();
				text = "Closed the browser.";
			} else {
				if (!key) throw new Error("Use browser open first; this session has no browser.");
				if (input.op === "done") text = await handBack(key, signal);
				else {
					acted = true;
					text = await cli(["action", "--browser", key, "--", input.op, ...(input.args ?? [])], cwd, signal);
				}
			}
			const shown = truncateHead(text.trim() || "(no output)");
			return { content: [{ type: "text", text: shown.content + (shown.truncated ? "\n[Truncated at 2000 lines or 50 KiB; use snapshot -i or a narrower query.]" : "") }], details: undefined };
		},
	});
}
