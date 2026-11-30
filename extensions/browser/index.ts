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
			"open: show url in the browser (a floating pane in Rex, else a split), as a new tab once one is open. close: close the browser this session opened. Anything else is an agent-browser command run on the open tab, e.g. snapshot, click, fill, type, press, scroll, get, eval, back, reload, wait, screenshot, tab, webmcp.",
	}),
	url: Type.Optional(Type.String({ description: "open: a url, localhost port, or path to an html file." })),
	args: Type.Optional(Type.Array(Type.String(), { description: 'The command\'s arguments, e.g. ["@e14"] for click, ["@e3", "hello"] for fill, ["title"] for get.' })),
});

interface Listing {
	browsers: { key: string; pane?: { pane: string } }[];
}

async function run(bin: string, args: string[], options: { cwd?: string; signal?: AbortSignal; input?: unknown } = {}): Promise<string> {
	const child = exec(bin, args, { cwd: options.cwd, signal: options.signal, maxBuffer: 64 * 1024 * 1024 });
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
		layer = undefined;
		key = undefined;
		await rex(["api", "call", "-s", session, "session.close_layer", "-"], { layer_id: id }).catch(() => undefined);
	};

	const openInRex = async (url: string, cwd: string): Promise<string> => {
		const { session_id: session } = JSON.parse(await rex(["whoami", "--json"])) as { session_id: string };
		const created = JSON.parse(
			await rex(["api", "call", "-s", session, "session.new_layer", "-"], {
				bounds: BOUNDS,
				focus: false,
				layout: { block: { flavor: "com.superlogical.terminal.shell", label: "browser", options: { command: [BIN, "open", url], cwd } } },
			}),
		) as { layer_id: string; block_ids: string[] };
		layer = { session, id: created.layer_id };
		const [block] = created.block_ids;
		if (!block) throw new Error("Rex created the floating layer without a pane.");
		const deadline = Date.now() + REGISTER_MS;
		while (Date.now() < deadline) {
			const found = (await browsers().catch(() => [])).find((browser) => browser.pane?.pane === block);
			if (found) return found.key;
			await sleep(250);
		}
		const screen = await rex(["capture", "-b", block, "--trim"]).catch(() => "");
		await closeLayer();
		throw new Error(`The browser did not start within ${REGISTER_MS / 1000}s.${screen.trim() ? `\nIts pane showed:\n${screen.trim()}` : ""}`);
	};

	const open = async (url: string, cwd: string): Promise<string> => {
		if (key && (await browsers()).some((browser) => browser.key === key)) return cli(["new-tab", "--browser", key, url], cwd);
		key = undefined;
		if (process.env.REX_BLOCK) {
			key = await openInRex(url, cwd);
			return `opened ${url} in a floating pane (browser ${key})`;
		}
		const out = await cli(["open", url, "--split", "right"], cwd);
		key = /opened (?:tab \S+ in )?(\S+)/.exec(out)?.[1];
		return out;
	};

	const selector = () => (key ? ["--browser", key] : []);

	pi.on("agent_end", async () => {
		if (!acted) return;
		acted = false;
		await cli(["action", ...selector(), "done"]).catch(() => undefined);
	});
	pi.on("session_shutdown", closeLayer);

	pi.registerTool({
		name: "browser",
		label: "Browser",
		description:
			"Use websites in a real browser (terminal-browser) the user watches beside the conversation. open shows a url; in Rex it opens a floating pane. Every other op is an agent-browser command on the open tab: snapshot returns the accessibility tree with @e refs to pass to click, fill, and the like. Prefer webmcp invoke when a page publishes a tool for the task; confirm with the user before a tool marked consequential. A snapshot goes stale after the page changes; take a new one.",
		promptSnippet: "Open and drive websites in a browser beside the conversation",
		parameters: params,
		async execute(_id, input: Static<typeof params>, signal, _onUpdate, ctx) {
			const cwd = sessionDir(ctx);
			let text: string;
			if (input.op === "open") {
				if (!input.url) throw new Error("open needs url.");
				text = await open(input.url, cwd);
			} else if (input.op === "close" && layer) {
				await closeLayer();
				text = "Closed the browser.";
			} else {
				acted = true;
				text = await cli(["action", ...selector(), "--", input.op, ...(input.args ?? [])], cwd, signal);
			}
			return { content: [{ type: "text", text: truncateHead(text.trim() || "(no output)").content }], details: undefined };
		},
	});
}
