import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

const exec = promisify(execFile);
const DEFAULT_OPTIONS: Record<string, string> = { BatchMode: "yes", ConnectTimeout: "10" };
/** The tool owns connection sharing; a caller's value would break it. */
const OWNED = new Set(["controlmaster", "controlpath", "controlpersist"]);
/** They run local programs or load local code, out of the guards' sight, or replace the command. */
const REFUSED = new Set(["proxycommand", "localcommand", "permitlocalcommand", "knownhostscommand", "remotecommand", "pkcs11provider", "securitykeyprovider"]);
/** Commands per connection: half of sshd's default of ten sessions, so the command that stops each one finds a session too. */
const SESSIONS = 5;
const HOST = /^[A-Za-z0-9_.@:[\]-]+$/;
const OPTION = /^[A-Za-z][A-Za-z0-9]*$/;
/** Keepalives for nix's own ssh connections, as for the shared masters. */
export const NIX_SSHOPTS = "-o ServerAliveInterval=15 -o ServerAliveCountMax=3";

type SshParams = { options?: Record<string, string | number | boolean>; identity?: string; port?: number; agent_forward?: boolean; fresh?: boolean };
export const freshParam = Type.Optional(Type.Boolean({ description: "Replace the shared connection to the host with a new one first, as after its reboot." }));

const transferParams = Type.Object({
	host: Type.String({ description: "Host, user@host, or a Host alias from ~/.ssh/config." }),
	direction: Type.Union([Type.Literal("upload"), Type.Literal("download")]),
	local: Type.String({ description: "Local file or directory, relative to the session directory or absolute." }),
	remote: Type.String({ description: "Remote path; relative paths start in the remote home." }),
	recursive: Type.Optional(Type.Boolean({ description: "Copy a directory (-r)." })),
	ssh: Type.Optional(
		Type.Object({
			options: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]))),
			identity: Type.Optional(Type.String()),
			port: Type.Optional(Type.Number()),
			agent_forward: Type.Optional(Type.Boolean()),
			fresh: freshParam,
		}),
	),
});
type TransferParams = Static<typeof transferParams>;

/** Single-quotes `value` for the local bash. */
export const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** `-o` arguments: the defaults, then the caller's options, validated. */
export function sshOptions(options: SshParams["options"] = {}): string[] {
	const merged: Record<string, string> = { ...DEFAULT_OPTIONS };
	for (const [key, value] of Object.entries(options)) {
		if (!OPTION.test(key)) throw new Error(`Not an ssh option name: ${key}`);
		if (OWNED.has(key.toLowerCase())) throw new Error(`${key} is managed by the ssh tool; ssh: { fresh: true } replaces the shared connection.`);
		if (REFUSED.has(key.toLowerCase())) throw new Error(`${key} runs local programs or replaces the command; use ProxyJump, or run() for local work.`);
		merged[key] = typeof value === "boolean" ? (value ? "yes" : "no") : String(value);
	}
	return Object.entries(merged).flatMap(([key, value]) => ["-o", `${key}=${value}`]);
}

/** Options that belong to the shared connection, so two calls with different keys cannot share one. */
export function connectionFlags(input: { identity?: string; port?: number; agentForward?: boolean }): string[] {
	return [...(input.identity ? ["-i", input.identity] : []), ...(input.port ? ["-p", String(input.port)] : []), ...(input.agentForward ? ["-A"] : [])];
}

/**
 * Options for one session on the connection. A pty needs `-tt`: the local side has no terminal,
 * and a single `-t` then allocates none. Without stdin to pass, `-n` keeps ssh off it.
 */
export function sessionFlags(input: { tty?: boolean; stdin?: boolean }): string[] {
	return input.tty ? ["-tt"] : input.stdin ? [] : ["-n"];
}

/**
 * The remote command line: the script travels base64-encoded and runs under bash, so the remote
 * login shell (fish on these hosts) parses nothing but `echo`, `base64`, and `bash`. With
 * `stdin`, the script arrives as an argument so bash's stdin stays the caller's.
 */
export function remoteCommand(command: string, cwd?: string, stdin = false): string {
	const script = cwd ? `cd -- ${quote(cwd)} || exit\n${command}` : command;
	const encoded = Buffer.from(script).toString("base64");
	return stdin ? `bash -c "$(echo ${encoded} | base64 -d)"` : `echo ${encoded} | base64 -d | bash`;
}

/**
 * Shared ssh connections per host and option set for the session, one until it is full: `command` gives the
 * local command lines that run a command over one and stop it, and the `transfer` tool copies files over one.
 */
export function registerSsh(pi: ExtensionAPI, env: () => Promise<NodeJS.ProcessEnv>, dir: (path?: string) => string) {
	// Unix socket paths are capped near 104 bytes, so the sockets live in a short directory.
	const socketDir = `/tmp/pi-ssh-${userInfo().uid}`;
	const masters = new Map<string, { path: string; host: string; ready: Promise<void> }>();

	/** Sessions in use per connection. */
	const inUse = new Map<string, number>();

	const control = (host: string, opts: string[], slot: number) => {
		const key = createHash("sha256").update(JSON.stringify([host, opts, slot])).digest("hex").slice(0, 16);
		return { key, path: `${socketDir}/${process.pid}-${key}` };
	};

	/** The arguments that send `verb` to the master at `path`. Without the user's config, whose `Match exec` lines can each open a connection to the host. */
	const toMaster = (path: string, verb: "check" | "stop" | "exit", host: string) => ["-F", "none", "-o", `ControlPath=${path}`, "-O", verb, host];

	/** Opens the master once; parallel calls wait for it, and a dead one is reopened. */
	const ensureMaster = (host: string, opts: string[], { key, path }: ReturnType<typeof control>, fresh = false) => {
		const ssh = async (args: string[]) => exec("ssh", args, { env: await env() });
		const previous = masters.get(key)?.ready ?? Promise.resolve();
		const ready = previous
			.catch(() => undefined)
			.then(async () => {
				// A stopped master takes no new session and ends with the last one it has.
				if (fresh) await Promise.all([...masters.values()].filter((master) => master.host === host).map((master) => ssh(toMaster(master.path, "stop", host)).catch(() => undefined)));
				const alive = await ssh(toMaster(path, "check", host)).then(
					() => true,
					() => false,
				);
				if (alive) return;
				mkdirSync(socketDir, { recursive: true, mode: 0o700 });
				// Keepalives end a master whose connection died, so the next call opens a fresh one instead of hanging on it.
				await ssh(["-o", `ControlPath=${path}`, ...opts, "-o", "ControlMaster=yes", "-o", "ControlPersist=30m", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-fN", host]).catch((error: Error & { stderr?: string }) => {
					throw new Error(`ssh to ${host} failed: ${(error.stderr ?? error.message).trim()}`);
				});
			});
		masters.set(key, { path, host, ready });
		return ready.then(() => path);
	};

	// Synchronous, so the masters close before the process exits; ControlPersist bounds any that do not.
	pi.on("session_shutdown", () => {
		for (const { path, host } of masters.values()) {
			try {
				execFileSync("ssh", toMaster(path, "exit", host), { stdio: "ignore", timeout: 2000 });
			} catch {
				// The master exited already; ControlPersist ends any that did not.
			}
		}
	});

	/** Takes a session on the host's first connection with room; when all are full it opens another. `release` gives it back. */
	const connection = async (host: string, ssh: SshParams = {}) => {
		if (!HOST.test(host) || host.startsWith("-")) throw new Error(`Not a host: ${host}`);
		const opts = [...sshOptions(ssh.options), ...connectionFlags({ identity: ssh.identity, port: ssh.port, agentForward: ssh.agent_forward })];
		let slot = 0;
		while ((inUse.get(control(host, opts, slot).key) ?? 0) >= SESSIONS) slot++;
		const chosen = control(host, opts, slot);
		const use = (change: number) => void inUse.set(chosen.key, (inUse.get(chosen.key) ?? 0) + change);
		use(1);
		const release = () => use(-1);
		return ensureMaster(host, opts, chosen, ssh.fresh).then(
			(path) => ({ opts, path, release }),
			(error) => {
				release();
				throw error;
			},
		);
	};

	const command = async (input: { host: string; command: string; stop: string; cwd?: string; tty?: boolean; stdin?: boolean; ssh?: SshParams }) => {
		const { opts, path, release } = await connection(input.host, input.ssh);
		const line = (flags: string[], remote: string) => ["ssh", ...opts, ...flags, "-o", "ControlMaster=no", "-o", `ControlPath=${path}`, "--", input.host, remote].map(quote).join(" ");
		return { command: line(sessionFlags(input), remoteCommand(input.command, input.cwd, input.stdin)), stop: line(sessionFlags({}), remoteCommand(input.stop)), release };
	};

	pi.registerTool({
		name: "transfer",
		label: "Transfer",
		description: "Copy a file or directory to (upload) or from (download) a host over the session's shared ssh connection, with scp. Scripts get { output }.",
		promptSnippet: "Copy files to or from a host over the shared ssh connection",
		parameters: transferParams,
		outputSchema: Type.Object({ output: Type.String({ description: "What was copied where, then anything scp printed." }) }),
		exposure: "codemode",
		async execute(_id, input: TransferParams, signal) {
			// The port goes as scp's -P, so only the connection's -o options and key pass through here.
			const { opts, path, release } = await connection(input.host, input.ssh);
			const scpOpts = opts.flatMap((arg, i, all) => (arg === "-p" ? ["-P", all[i + 1] ?? ""] : all[i - 1] === "-p" ? [] : arg === "-A" ? [] : [arg]));
			const local = dir(input.local.replace(/^@/, ""));
			const remote = `${input.host}:${input.remote}`;
			const [from, to] = input.direction === "upload" ? [local, remote] : [remote, local];
			const { stdout, stderr } = await exec("scp", [...scpOpts, ...(input.recursive ? ["-r"] : []), "-o", "ControlMaster=no", "-o", `ControlPath=${path}`, "--", from, to], {
				env: await env(),
				signal,
			}).finally(release);
			const output = `${input.direction === "upload" ? "Uploaded" : "Downloaded"} ${from} -> ${to}${(stdout + stderr).trim() ? `\n${(stdout + stderr).trim()}` : ""}`;
			return { content: [{ type: "text", text: output }], details: undefined, structuredContent: { output } };
		},
	});

	return { command };
}
