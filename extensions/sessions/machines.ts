import { hostname } from "node:os";
import { commandsOf } from "../guards/commands.ts";
import { duration } from "../workspace/shell.ts";
import { type Live, sessions } from "./live.ts";

/** cornn-flaek's servers. Each upgrades itself once an hour, ten minutes after the one before it here. */
const SERVERS = ["alda", "artemis", "peria", "ricklent", "vida", "zantark"];
const LEGION = SERVERS.filter((server) => server !== "artemis");
/** How long a machine counts as used after a session's last command there. */
export const RECENT_MS = 10 * 60_000;

/** What tells a machine from the others: the first part of its name. An address stands for itself. */
export function machineOf(host: string): string {
	const name = host.trim().toLowerCase().replace(/^.*@/, "");
	return /^[\d.]+$|:/.test(name) ? name : name.replace(/\..*$/, "");
}

export const HERE = machineOf(hostname());

/** Programs that run the command after them, and which of their options take the next word as value. */
const WRAPPERS = new Map([
	["sudo", /^-[CDghpRrTtUu]$/],
	["doas", /^-[Cu]$/],
	["env", /^-[CPSu]$/],
	["nice", /^-n$/],
	["systemd-run", /^-[EHMpu]$/],
	...["run0", "command", "exec", "nohup", "setsid", "time"].map((name) => [name, /^$/] as const),
]);
const SHELLS = new Set(["bash", "sh", "zsh", "fish"]);
const COPIES = new Set(["scp", "rsync", "sftp"]);
/** ssh's options that take the next word as value. */
const SSH_VALUE = /^-[BbcDEeFIiJLlmOoPpQRSWw]$/;
const DOWN = new Set(["reboot", "kexec", "soft-reboot", "poweroff", "halt"]);

/** A command, and the machine it runs on. */
interface Step {
	machine: string;
	program: string;
	args: string[];
}

const nameOf = (word = "") => word.split("/").at(-1) ?? "";

/** The position of the first word past the options of `argv[0]`. */
function past(argv: string[], takesValue: RegExp): number {
	let i = 1;
	while (i < argv.length && /^-|^\w+=/.test(argv[i]!)) i += takesValue.test(argv[i]!) ? 2 : 1;
	return i;
}

/** What `argv` runs on `machine`, or on others: what it wraps, hands to a shell, or runs over ssh included. */
function stepsOf(argv: string[], machine: string): Step[] {
	const program = nameOf(argv[0]);
	// It only says where the program is.
	if (program === "command" && /^-[vV]$/.test(argv[1] ?? "")) return [];
	const wrapper = WRAPPERS.get(program);
	if (wrapper) return stepsOf(argv.slice(past(argv, wrapper)), machine);
	const here = { machine, program, args: argv.slice(1) };
	if (program === "ssh") {
		const at = past(argv, SSH_VALUE);
		if (!argv[at]) return [here];
		const there = machineOf(argv[at].replace(/^ssh:\/\//, ""));
		return [here, { machine: there, program: "", args: [] }, ...steps(argv.slice(at + 1).join(" "), there)];
	}
	if (SHELLS.has(program)) {
		const at = argv.findIndex((arg, i) => i > 0 && /^-[a-z]*c$/.test(arg));
		// With a redirection behind it, the script comes split into words.
		return [here, ...(at > 0 ? steps(argv.slice(at + 1).join(" "), machine) : [])];
	}
	if (COPIES.has(program)) return [here, ...argv.slice(1).flatMap((arg) => /^([\w.@-]+):/.exec(arg)?.[1] ?? []).map((host) => ({ machine: machineOf(host), program: "", args: [] }))];
	// The recipes of cornn-flaek's justfile reach machines that the command line names without ssh, or not at all.
	if (program === "just") {
		if (argv.some((arg) => /^(-s|-n|-l|--show|--dry-run|--list)$/.test(arg))) return [];
		const named = SERVERS.filter((server) => argv.includes(server));
		const all = argv.includes("deploy-legion") || (argv.includes("reboot-legion") && named.length === 0);
		const machines = argv.includes("prepush") ? ["artemis"] : all ? LEGION : named;
		return [here, ...machines.map((server) => ({ machine: server, program: argv.includes("reboot-legion") ? "reboot" : "", args: [] }))];
	}
	return [here];
}

/** What `command` runs, and where. */
export function steps(command: string, machine: string): Step[] {
	if (!command.trim()) return [];
	const commands = commandsOf(command, "/");
	// What the shell may read differently still counts when it could take the machine down.
	if (!commands) return /\b(reboot|kexec|poweroff|shutdown)\b/.test(command) ? [{ machine, program: "reboot", args: [] }] : [];
	return commands.flatMap(({ argv, text, inert }) => (inert ? [] : argv.length > 0 ? stepsOf(argv, machine) : steps(text, machine)));
}

const takesDown = ({ program, args }: Step): boolean =>
	program === "shutdown"
		? !args.some((arg) => /^(-c|-k|--help|--show)$/.test(arg))
		: program === "systemctl"
			? args.some((arg) => DOWN.has(arg))
			: DOWN.has(program) && !args.some((arg) => /^--(help|version)$/.test(arg));

const text = (value: unknown) => (typeof value === "string" ? value : "");
const unique = (machines: string[]) => [...new Set(machines)];
const STORE = /\bssh(?:-ng)?:\/\/([^\s/'"?]+)/g;

/** The machines a call works on. */
export function machinesOf(tool: string, input: Record<string, unknown>): string[] {
	const host = text(input.host).trim();
	if (tool === "transfer") return host ? [machineOf(host)] : [];
	const stores = (value: string) => [...value.matchAll(STORE)].map((match) => machineOf(match[1]!));
	if (tool === "nix") return unique(input.store ? stores(text(input.store)) : [HERE]);
	if (tool !== "run") return [];
	const on = host ? machineOf(host) : HERE;
	return unique([on, ...steps(text(input.command), on).map(({ machine }) => machine), ...stores(text(input.command))]);
}

/** The machines a command restarts or turns off. */
export const restartsOf = (command: string, host = ""): string[] => unique(steps(command, host.trim() ? machineOf(host) : HERE).flatMap((step) => (takesDown(step) ? [step.machine] : [])));

const DEPLOYERS = new Set(["nixos-rebuild", "darwin-rebuild", "nh", "switch-to-configuration", "just"]);
/** Whether a command puts a new system on a machine. */
export const deploys = (command: string, host = ""): boolean =>
	steps(command, host).some(({ program, args }) => (program === "just" && args.some((arg) => /^(clean-)?deploy(-legion)?$/.test(arg))) || (DEPLOYERS.has(program) && (program !== "just" || args.includes("nh")) && args.some((arg) => /^(switch|boot)$/.test(arg))));

/** Minutes until `machine` upgrades itself, if it does. */
export function nextUpgrade(machine: string, now = new Date()): number | undefined {
	const at = SERVERS.indexOf(machine);
	return at < 0 ? undefined : (at * 10 - now.getMinutes() + 60) % 60;
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** How `session` uses `machine`, if it does: it holds it, or ran something there lately. */
export function useOf({ holds, uses }: Live, machine: string): string | undefined {
	const [hold, use] = [holds?.[machine], uses?.[machine]];
	if (hold) return `holds it since ${clock(hold.at)}: ${hold.why}`;
	return use && Date.now() - use.at < RECENT_MS ? `ran there ${duration(Date.now() - use.at)} ago: ${use.command}` : undefined;
}

/** The other sessions that use `machine`, and how. */
export const usersOf = (machine: string, id: string): { session: Live; how: string }[] =>
	sessions().flatMap((session) => {
		const how = session.id === id ? undefined : useOf(session, machine);
		return how ? [{ session, how }] : [];
	});
