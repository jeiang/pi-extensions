import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { cwd, devshellError, devshellProblem, env } from "../base/runtime.ts";
import { registerHandoff } from "./handoff.ts";
import { registerShell } from "./shell.ts";
import { registerSsh } from "./ssh.ts";

export default function (pi: ExtensionAPI) {
	// pi's own bash would run commands past the guards and outside the devshell; run replaces it.
	pi.registerTool({ ...createBashToolDefinition(cwd()), exposure: "hidden" });
	const ssh = registerSsh(pi, () => env(cwd()), (path) => cwd(path));
	registerShell(pi, { cwd, env, devshellError, devshellProblem, sshCommand: ssh.command });
	registerHandoff(pi, { cwd, env });

	const sleeps = new Map<string, () => void>();
	pi.registerTool({
		name: "sleep",
		label: "Sleep",
		description: "Wait up to 300 seconds, for polling loops in scripts, which have no timers.",
		parameters: Type.Object({
			seconds: Type.Optional(Type.Number({ description: "Seconds to wait, at most 300." })),
			token: Type.Optional(Type.String({ description: "Internal: poll() uses this to cancel its deadline sleep." })),
			cancel: Type.Optional(Type.String({ description: "Internal: cancel the sleep with this token." })),
		}),
		exposure: "codemode",
		async execute(_id, input: { seconds?: number; token?: string; cancel?: string }, signal) {
			if (input.cancel !== undefined) {
				sleeps.get(input.cancel)?.();
				return { content: [{ type: "text", text: "Cancelled sleep" }], details: undefined };
			}
			if (typeof input.seconds !== "number") throw new Error("sleep needs seconds");
			const ms = Math.min(300, Math.max(0, input.seconds)) * 1000;
			await new Promise<void>((done) => {
				let timer: NodeJS.Timeout;
				let finished = false;
				const finish = () => {
					if (finished) return;
					finished = true;
					clearTimeout(timer);
					if (input.token !== undefined) sleeps.delete(input.token);
					signal?.removeEventListener("abort", finish);
					done();
				};
				if (input.token !== undefined) sleeps.set(input.token, finish);
				timer = setTimeout(finish, ms);
				signal?.addEventListener("abort", finish, { once: true });
			});
			if (signal?.aborted) throw new Error("Sleep interrupted");
			return { content: [{ type: "text", text: `Slept ${ms / 1000}s` }], details: undefined };
		},
	});
}
