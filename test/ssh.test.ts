import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { registerShell } from "../extensions/workspace/shell.ts";
import { createTestSession, scriptedProviders } from "./harness.ts";
import { connectionFlags, quote, remoteCommand, sessionFlags, sshOptions } from "../extensions/workspace/ssh.ts";

const bash = (script: string) => execFileSync("bash", ["-c", script], { encoding: "utf8" });

test("a lost ssh acknowledgement never dispatches a second remote command", async () => {
	let launches = 0;
	const { session } = await createTestSession({
		model: ["p1", "m"],
		settings: { defaultTools: ["+run"] },
		extensions: [
			scriptedProviders((_m, _c, i) => i < 2 ? { tool: "run", args: { host: "fixture", command: "deploy", check: i === 1 } } : { text: "done" }, []),
			(pi) => {
				registerShell(pi, {
					cwd: () => process.cwd(),
					env: async () => process.env,
					devshellError: () => undefined, devshellProblem: async () => undefined,
					sshCommand: async () => {
						launches++;
						return { command: "echo mux_client_request_session >&2", stop: "true", release: () => undefined };
					},
				});
			},
		],
	});
	await session.prompt("go");
	session.dispose();
	const results = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(launches, 2);
	assert.equal(results.length, 2);
	for (const r of results) {
		assert.ok(r.isError);
		assert.match(JSON.stringify(r.content), /outcome.*unknown/i);
	}
});

test("option values and commands reach ssh as single arguments, never as local shell code", () => {
	const hostile = ["x'; touch /tmp/pwned; '", "$(id)", "a\\b \"c\"", "`id`"];
	assert.deepEqual(bash(`printf '%s\\0' ${hostile.map(quote).join(" ")}`).split("\0").slice(0, -1), hostile);
	assert.deepEqual(sshOptions({ User: "deploy", Compression: true }), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "User=deploy", "-o", "Compression=yes"]);
	assert.throws(() => sshOptions({ controlpath: "/tmp/x" }), /managed by the ssh tool/);
	for (const key of ["ProxyCommand", "localcommand", "PermitLocalCommand", "KnownHostsCommand", "RemoteCommand", "PKCS11Provider", "SecurityKeyProvider"]) {
		assert.throws(() => sshOptions({ [key]: "brew install x" }), /runs local programs/, key);
	}
	assert.throws(() => sshOptions({ "User=x -oProxyCommand": "y" }), /Not an ssh option name/);
});

test("a key and a port belong to the connection, a pty and stdin to the session", () => {
	assert.deepEqual(connectionFlags({ identity: "~/.ssh/id_ed25519", port: 2222, agentForward: true }), ["-i", "~/.ssh/id_ed25519", "-p", "2222", "-A"]);
	assert.deepEqual(connectionFlags({}), []);
	// The local side has no terminal, so only a doubled -t allocates the remote pty.
	assert.deepEqual(sessionFlags({ tty: true }), ["-tt"]);
	assert.deepEqual(sessionFlags({}), ["-n"]);
	assert.deepEqual(sessionFlags({ stdin: true }), []);
});

test("the remote command runs its script unchanged under bash, from the given directory", () => {
	const script = "printf '%s|' \"a'b\\\\c\" \"$(pwd)\"";
	assert.equal(bash(remoteCommand(script, "/")), "a'b\\c|/|");
	assert.equal(remoteCommand("true").includes("'"), false);
	// With stdin, the script goes as an argument and bash's stdin is the caller's.
	assert.equal(execFileSync("bash", ["-c", remoteCommand("cat; pwd", "/", true)], { input: "in\n", encoding: "utf8" }), "in\n/\n");
	assert.equal(remoteCommand("true", undefined, true).includes("'"), false);
});
