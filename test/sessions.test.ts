import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import guards from "../extensions/guards/index.ts";
import sessions from "../extensions/sessions/index.ts";
import { announce, leave, type Live } from "../extensions/sessions/live.ts";
import { restartsOf } from "../extensions/sessions/machines.ts";
import { createTestSession, type Reply, scriptedProviders } from "./harness.ts";

const agentDir = process.env.PI_CODING_AGENT_DIR;
const dir = mkdtempSync(join(tmpdir(), "pi-sessions-test-"));
before(() => {
	process.env.PI_CODING_AGENT_DIR = dir;
});
after(() => {
	if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = agentDir;
	rmSync(dir, { recursive: true, force: true });
});

const ARTEMIS = "artemis.jeiang.vpn";
const REBOOT = { command: "sudo systemctl reboot", host: ARTEMIS };

test("a restart is recognized however it is wrapped, and a mention of one is not", () => {
	const legion = ["alda", "peria", "ricklent", "vida", "zantark"];
	for (const [command, host, machines] of [
		["sudo -n systemctl reboot", ARTEMIS, ["artemis"]],
		["sudo -u root shutdown -r now", "peria.svr.jeiang.dev", ["peria"]],
		["systemctl poweroff", "aidanp@vida.svr.jeiang.dev", ["vida"]],
		["nohup bash -c 'sleep 2; reboot' >/dev/null 2>&1 &", "vida.svr.jeiang.dev", ["vida"]],
		["sudo systemd-run --on-active=5 systemctl kexec", ARTEMIS, ["artemis"]],
		["sudo bash <<'EOF'\nsystemctl reboot\nEOF", ARTEMIS, ["artemis"]],
		[`ssh -o ConnectTimeout=5 ${ARTEMIS} 'sudo reboot'`, "", ["artemis"]],
		["just reboot-legion ricklent vida", "", ["ricklent", "vida"]],
		["git pull && just reboot-legion", "", legion],
		["just --show reboot-legion", "", []],
		["last reboot", ARTEMIS, []],
		["command -v reboot just", ARTEMIS, []],
		["journalctl -b | grep reboot", ARTEMIS, []],
		["git commit -m 'reboot artemis'", "", []],
		["sudo shutdown -c", ARTEMIS, []],
	] as const)
		assert.deepEqual([command, restartsOf(command, host).sort()], [command, [...machines]]);
});

/** A session whose model runs `calls` one per prompt, and what reached the `run` tool and the user. */
async function restarting(calls: Record<string, string>[], answers: string[]) {
	const ran: string[] = [];
	const cards: string[] = [];
	const results: string[] = [];
	let asked = 0;
	const { session } = await createTestSession({
		model: ["p1", "m"],
		settings: { defaultTools: ["+run"] },
		extensions: [
			scriptedProviders((_model, context): Reply => {
				const last = context.messages.at(-1);
				if (last?.role !== "toolResult") return { tool: "run", args: calls[asked++]! };
				results.push(last.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
				return { text: "done" };
			}, []),
			guards,
			sessions,
			(pi) =>
				pi.registerTool({
					name: "run",
					label: "Run",
					description: "run",
					parameters: Type.Object({ command: Type.String(), host: Type.Optional(Type.String()) }),
					async execute(_id, input) {
						ran.push(input.command);
						return { content: [{ type: "text", text: "ran" }], details: undefined };
					},
				}),
		],
	});
	await session.bindExtensions({
		mode: "tui",
		uiContext: {
			notify() {},
			setStatus() {},
			async select(title: string) {
				cards.push(title.split("\n")[0]!);
				return answers.shift();
			},
		} as unknown as ExtensionUIContext,
	});
	return { session, ran, cards, results };
}

const other = (card: Partial<Live>): Live => ({ id: "other-session", pid: process.pid, at: Date.now(), name: "lookout", cwd: "/", state: "working", since: Date.now(), ...card });

test("a restart waits for a machine that another session uses, and only the user's key on the card overrides that", async () => {
	announce(other({ holds: { artemis: { at: Date.now(), why: "VM tests" } } }));
	const { session, ran, cards, results } = await restarting([REBOOT, REBOOT, REBOOT], ["Wait until it is free", "Restart it now", "Allow"]);
	try {
		await session.prompt("restart artemis");
		assert.match(results[0]!, /artemis: "lookout" \(ession\) holds it since/);
		assert.deepEqual({ ran, cards }, { ran: [], cards: [] });
		await session.prompt("try again");
		assert.deepEqual({ ran, cards }, { ran: [], cards: ["Restart artemis while another session uses it?"] });
		await session.prompt("go ahead, those tests do not matter");
		assert.deepEqual(ran, [REBOOT.command]);
		assert.deepEqual(cards.slice(1), ["Restart artemis while another session uses it?", "Allow sudo?"]);
	} finally {
		session.dispose();
		leave("other-session");
	}
});

test("a command counts as use of its machine for ten minutes, and a session that ended uses nothing", async () => {
	const { session, ran, cards } = await restarting([REBOOT, REBOOT, REBOOT], ["Allow", "Allow"]);
	const used = (minutes: number) => ({ artemis: { at: Date.now() - minutes * 60_000, command: "tail vms.log" } });
	try {
		announce(other({ uses: used(9) }));
		await session.prompt("restart artemis");
		assert.deepEqual({ ran, cards }, { ran: [], cards: [] });
		announce(other({ uses: used(11) }));
		await session.prompt("again");
		assert.deepEqual({ ran: ran.length, cards }, { ran: 1, cards: ["Allow sudo?"] });
		// No process has this number.
		announce(other({ uses: used(1), pid: 2 ** 30 }));
		await session.prompt("again");
		assert.equal(ran.length, 2);
	} finally {
		session.dispose();
		leave("other-session");
	}
});
