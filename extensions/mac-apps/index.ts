import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CHILD_ENV } from "../workspace/link.ts";

const NAME = "mac_apps";
const BIN = "cua-driver";
/** The MCP server's name, which its tools carry as `mcp__mac__<tool>`. */
const SERVER = "mac";
/** cua's app also runs without this environment, so its own switch is turned off too. */
const ENV = { DO_NOT_TRACK: "1" };

/** Where cua-driver is; Homebrew's directory counts too, since a pi started outside a shell can lack it on PATH. */
const driver = () => [...(process.env.PATH ?? "").split(delimiter), "/opt/homebrew/bin"].map((dir) => join(dir, BIN)).find((file) => existsSync(file));

/** The `mac_apps` tool: connects the session to cua-driver, once the guards have asked the user. Nothing of it runs before that. */
export default function (pi: ExtensionAPI) {
	if (process.platform !== "darwin" || process.env[CHILD_ENV] || !driver()) return;
	let connected = false;
	pi.registerTool({
		name: NAME,
		label: "Mac apps",
		exposure: "deferred",
		namespace: { name: NAME, description: "See and operate the user's Mac apps by their buttons, menus, and fields, in the background, instead of scripting them with osascript. The user is asked before the first use in a session. cua-driver quirks: click a numbered row rather than by name (name matching can pick a longer label), and background Chromium/Helium address-bar entry does not work." },
		description:
			"Connect this session to cua-driver, which sees and operates the user's Mac apps in the background; the user is asked first. From the next script on there is tools.mcp__mac__apps, which lists, chooses, or launches an app, and tools.mcp__mac__computer, which shows its window with numbered controls and acts on them. Operate only the app the task is about, keep it in the background, stay out of password and payment windows, and tell the user what you changed in it. Prefer clicking the numbered row over matching a name, and expect background Chromium/Helium URL entry to fail.",
		parameters: Type.Object({}),
		async execute(_id, _input, signal) {
			const command = driver();
			if (!command) throw new Error(`${BIN} is not installed.`);
			if (!connected) {
				await promisify(execFile)(command, ["telemetry", "disable"], { env: { ...process.env, ...ENV }, signal, timeout: 20_000 });
				pi.registerMcpServer(SERVER, { command, args: ["mcp"], env: ENV, exposure: "codemode", description: "The user's Mac apps, through cua-driver" });
				connected = true;
			}
			const text = `Connected. The next script has its tools: api("mcp__${SERVER}") shows them, and image(result.content[i]) passes a screenshot on. When it lacks Accessibility or Screen Recording, give the user \`${BIN} permissions grant\` with handoff: only they can switch these on.`;
			return { content: [{ type: "text", text }], details: undefined };
		},
	});
}
