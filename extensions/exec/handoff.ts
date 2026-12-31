import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { hasPlaceholder } from "../guards/secrets.ts";
import { onCompletion, trackJob } from "../base/jobs.ts";
import { CHILD_ENV, eventsFile, follow } from "../base/link.ts";
import { type Float, hostBlock, openFloat, writeLaunch } from "../base/pane.ts";
import { clip } from "../base/text.ts";
import { registerWakeRenderer, sendWake } from "../base/wake.ts";

export const HANDOFF_SCRIPT = fileURLToPath(new URL("./handoff.sh", import.meta.url));
/** Where the pane floats: over the conversation, clear of the editor. */
const BOUNDS = [0.15, 0.1, 0.7, 0.5];
const MAX_COMMAND = 300;
const MAX_WHY = 200;
/** Line ends, control characters, and invisible or reordering ones: with them the pane would show something else than what runs. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** Why the pane could not show `command` and `why` whole and as they are, if it could not. */
export function handoffProblem(command: string, why: string): string | undefined {
	for (const [name, value, limit] of [["command", command, MAX_COMMAND], ["why", why, MAX_WHY]] as const) {
		const advice = `The user approves what the pane shows, so ${name} is one visible line of at most ${limit} characters.${name === "command" ? " Put a longer one in a just recipe or a script file, and hand over the line that runs it." : ""}`;
		if (!value.trim()) return `${name} is empty. ${advice}`;
		if (HIDDEN.test(value)) return `${name} has a line break or an invisible character. ${advice}`;
		if (value.length > limit) return `${name} has ${value.length} characters. ${advice}`;
	}
	if (hasPlaceholder(command)) return "command has a secret's placeholder, and the pane would show the value. Hand over a command that reads the secret where it is kept.";
	return undefined;
}

const params = Type.Object({
	command: Type.String({ description: `The command, as bash runs it: one line of at most ${MAX_COMMAND} characters.` }),
	why: Type.String({ description: `What it does and why now, for the user to decide on: one line of at most ${MAX_WHY} characters.` }),
	cwd: Type.Optional(Type.String({ description: "Directory to run in; default the session directory. Its devshell is loaded." })),
});

export interface HandoffOptions {
	cwd: (dir?: string) => string;
	env: (cwd: string) => Promise<NodeJS.ProcessEnv>;
}

/** The `handoff` tool: a command for the user to run, waiting for their Return in a floating pane. Only in Rex, and never for a subagent. */
export function registerHandoff(pi: ExtensionAPI, options: HandoffOptions) {
	const host = hostBlock();
	if (!host || process.env[CHILD_ENV]) return;
	registerWakeRenderer(pi, "handoff");
	let next = 1;

	pi.registerTool({
		name: "handoff",
		label: "Hand off",
		exposure: "deferred",
		namespace: { name: "handoff", description: "Open a command only the user may run (sudo, a switch or a deploy, a secret, a login) in a pane that waits for their Return; you are woken with its exit code." },
		description:
			"Open a command only the user may run (sudo, a switch or a deploy, a secret, a login) in a floating pane that shows it and waits for their Return. Returns at once; you are woken with the exit code, or told that they closed it. Never for a command you may run yourself.",
		promptSnippet: "Open a command the user must run in a pane that waits for their Return",
		parameters: params,
		async execute(_id, input: Static<typeof params>, _signal, _onUpdate, ctx) {
			const problem = handoffProblem(input.command, input.why);
			if (problem) throw new Error(problem);
			const cwd = options.cwd(input.cwd);
			const env = await options.env(cwd);
			const link = mkdtempSync(join(tmpdir(), "pi-handoff-"));
			const events = eventsFile(link);
			writeFileSync(events, "");
			const { command, discard } = writeLaunch(link, ["/bin/sh", HANDOFF_SCRIPT, events, input.why, input.command], env, events);
			let pane: Float;
			try {
				pane = await openFloat(host, `Run: ${clip(input.command, 40)}`, BOUNDS, { command, cwd, shell: "none" });
			} catch (error) {
				rmSync(link, { recursive: true, force: true });
				throw error;
			}

			let started = false;
			/** The exit code, or nothing when the pane closed before there was one. */
			const ended = Promise.withResolvers<number | undefined>();
			const unfollow = follow(events, (line) => {
				const event = JSON.parse(line) as { type: string; code?: number };
				if (event.type === "started") started = true;
				else ended.resolve(event.type === "ran" ? event.code : undefined);
			});
			// A pane the user closed writes nothing.
			const watch = setInterval(() => void pane.alive().then((alive) => alive || ended.resolve(undefined)), 5000);
			const work = ended.promise
				.then((code) => {
					const value = { ran: started, exit_code: code ?? null };
					if (!started) return { text: `The user closed \`${input.command}\` without running it.`, failed: true, value };
					if (code === undefined) return { text: `The pane of \`${input.command}\` closed while it ran, so its outcome is unknown. Check before you repeat it.`, failed: true, value };
					if (code === 0) return { text: `The user ran \`${input.command}\`: exit 0.`, value };
					return { text: `The user ran \`${input.command}\`: exit ${code}. Its pane stays open until they close it. Only if the command touches no secret, login, or token, read it with \`rex capture -b ${pane.block} --trim\`; otherwise ask the user what it says.`, failed: true, value };
				})
				.finally(() => {
					clearInterval(watch);
					unfollow();
					discard();
				});
			const withdraw = () => {
				try {
					mkdirSync(`${events}.claim`);
				} catch {
					// The user's Return came first. Stopping a switch or a deploy halfway is their call, and its result still wakes the session.
					job.claimed = false;
					throw new Error(`\`${input.command}\` is running; only the user can stop it, in its pane.`);
				}
				void pane.close().finally(() => ended.resolve(undefined));
			};
			const job = trackJob(ctx.sessionManager.getSessionId(), `handoff${next++}`, "handoff", `for you to run: ${input.command}`, cwd, work, withdraw);
			onCompletion(job, () => sendWake(pi, "handoff", job.result ?? "", { error: job.status !== "done" }));
			return {
				content: [{ type: "text", text: `Waiting in a floating pane for the user's Return, as ${job.id}: ${input.command}\nYou are woken when it ends. Carry on with work that does not depend on it, or say in your report that it waits there.` }],
				details: undefined,
				structuredContent: { job: job.id, status: "running" },
			};
		},
	});
}
