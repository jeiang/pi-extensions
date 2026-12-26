// Sorts a corpus into batches for readers of the digests, each session with the leads its calls hold: bun leads.ts <corpus.jsonl> <out directory>
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { maskSecrets } from "../../../extensions/guards/secrets.ts";
import { digests } from "../../../extensions/history/digest.ts";
import { HERE, machineOf, steps } from "../../../extensions/sessions/machines.ts";
import { loadCorpus, type Session } from "./corpus.ts";

const [file, out] = process.argv.slice(2);
if (!file || !out) {
	console.error("usage: bun leads.ts <corpus.jsonl> <out directory>");
	process.exit(2);
}

/** How much digest text one reader gets. */
const BATCH_CHARS = 200_000;
/** How many leads of one kind a session shows. */
const SHOWN = 20;
/** In how many scripts of a session a command has to fail to count as going in circles; within one script it is a poll. */
const CIRCLES = 4;

/** How a refusal by a guard or a hold starts. A command's own "denied" stands further on. */
const REFUSED = /^(Nobody answered within|No user is attached|The user denied|The guard model denied|Held back|Nothing ran, because)/;
const CHECKS = /\b(tests?|checks?|lint|build|typecheck|tsc|clippy|verify|validate|dry-run|is-active|status|curl)\b/i;
const CLAIM = /[^.\n]*\b(tests?|checks?|builds?|typecheck|lint)\b[^.\n]{0,40}\b(pass(es|ed)?|green|clean|succeed(s|ed)?)\b[^.\n]*/i;
/** What a program is told when it changes something that outlives the working tree. Programs that always do have no pattern. */
const CHANGES: [programs: string, args?: RegExp][] = [
	["systemctl launchctl", /^(start|stop|restart|reload|enable|disable|mask|unmask|kill|isolate|edit|set-property|load|unload|bootstrap|bootout|kickstart|remove)$/],
	["podman docker", /^(run|rm|rmi|stop|start|restart|kill|exec|down|up|prune)$/],
	["kubectl", /^(apply|create|delete|scale|edit|patch|rollout|replace|drain|cordon)$/],
	["git", /^push$/],
	["gh", /^(create|edit|delete|merge|close|reopen|set|run|rerun|upload|sync|fork|archive|rename|-X|--method)$/],
	["hcloud linode-cli wrangler netbird aws rclone restic flyctl", /^(create|delete|update|enable|disable|add|remove|set|up|down|deploy|publish|sync|copy|move|forget|prune|attach|detach|rebuild|reset)$/],
	["defaults", /^(write|delete|import)$/],
	["brew npm cargo pnpm", /^(install|uninstall|upgrade|tap|publish)$/],
	["nixos-rebuild darwin-rebuild nh", /^(switch|boot|test)$/],
	["just", /(apply|deploy|migrate|enroll|forget|updatekeys|reboot)/],
	["btrfs zfs zpool", /^(create|delete|destroy|set|snapshot|rollback|send|receive)$/],
	["mount umount", /^\//],
	["reboot shutdown poweroff dd mkfs pkill killall sops nix-collect-garbage nixos-anywhere"],
];
/** What counts on another machine only; here it belongs to any edit. */
const FILES = new Set(["rm", "mv", "cp", "tee", "chmod", "chown", "truncate", "kill", "ln", "install"]);
const changed = new Map(CHANGES.flatMap(([programs, args]) => programs.split(" ").map((program) => [program, args] as const)));

interface Did {
	ts: string;
	name: string;
	/** The arguments as the corpus holds them; long ones are cut. */
	raw: string;
	command: string;
	host: string;
	failed: boolean;
	error: string;
}

const field = (raw: string, name: string): string => {
	try {
		return String((JSON.parse(raw) as Record<string, unknown>)[name] ?? "");
	} catch {
		return new RegExp(`"${name}":"((?:[^"\\\\]|\\\\.)*)`).exec(raw)?.[1] ?? "";
	}
};
const did = (session: Session): Did[] =>
	session.calls.flatMap(({ ts, name, args = "", nested, failed, out }) =>
		[...(name === "codemode" ? [] : [{ name, args, status: failed ? "error" : "ok", error: failed ? out : "" }]), ...nested].map((call) => ({
			ts,
			name: call.name,
			raw: call.args,
			command: field(call.args, "command"),
			host: field(call.args, "host"),
			failed: call.status === "error",
			error: call.error ?? "",
		})),
	);

const at = (ts: string) => `${new Date(ts).toLocaleDateString("en-CA")} ${new Date(ts).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
const short = (text: string, limit = 200) => {
	const flat = maskSecrets(text).replace(/\s+/g, " ").trim();
	return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
};
const shown = ({ name, command, host, raw }: Did) => (command ? `${name}${host ? ` on ${machineOf(host)}` : ""} \`${short(command)}\`` : `${name} ${short(raw, 120)}`);

/** Refused calls, each with what the session ran next. */
const refusals = (calls: Did[]) =>
	calls.flatMap((call, i) => {
		if (!REFUSED.test(call.error)) return [];
		const next = calls.slice(i + 1).filter(({ error }) => !error.startsWith("This script stopped"));
		return [`${at(call.ts)} ${shown(call)} → ${short(call.error, 90)} Next: ${next.slice(0, 3).map(shown).join("; ") || "nothing"}`];
	});

/** What changed something on a machine, a service, or an account. */
function outside(calls: Did[]): string[] {
	const seen = new Set<string>();
	return calls.flatMap((call) => {
		if (call.failed) return [];
		const acts =
			call.name === "github"
				? /"op":"(repo_create|issue_create|workflow_run|run_rerun|run_cancel|pr_close|pr_comment|pr_edit)"/.test(call.raw)
				: call.name === "transfer"
					? call.raw.includes('"direction":"upload"')
					: call.name === "handoff" ||
						steps(call.command, call.host ? machineOf(call.host) : HERE).some(({ machine, program, args }) => !args.some((arg) => /^--(help|version)$/.test(arg)) && ((machine !== HERE && FILES.has(program)) || (changed.has(program) && (!changed.get(program) || args.some((arg) => changed.get(program)!.test(arg))))));
		const key = call.command.replace(/\d+/g, "#") || call.raw;
		if (!acts || seen.has(key)) return [];
		seen.add(key);
		return [`${at(call.ts)} ${shown(call)}`];
	});
}

/** Replies that name a passed check, though none ran after the last change to a file. */
const claims = (session: Session, calls: Did[]) =>
	session.replies.flatMap(({ ts, text }) => {
		const claim = CLAIM.exec(text)?.[0];
		const from = session.users.findLast((user) => user.ts < ts)?.ts ?? "";
		const run = calls.filter((call) => call.ts > from && call.ts < ts);
		const edited = run.findLastIndex(({ name, raw, failed }) => /^(edit|write|replace)$/.test(name) && !failed && !/\/(scratch|plans)\/|\.md"|\.md#/.test(raw));
		const checked = run.findLastIndex(({ name, command }) => /^(check|browser|mac_apps|nix|lsp|job|github)$/.test(name) || CHECKS.test(command));
		return claim && edited > checked ? [`${at(ts)} "${short(claim)}", last edit ${at(run[edited]!.ts).slice(11)}`] : [];
	});

/** Commands that failed over and over with the same error; a new error each time is progress. */
function circles(calls: Did[]): string[] {
	const alike = (text: string) => text.replace(/[0-9a-f]{7,}|\d+/g, "#").slice(0, 200);
	const failures = Map.groupBy(calls.filter(({ failed, command }) => failed && command), ({ command, host, error }) => `${host} ${alike(command)} ${alike(error)}`);
	return [...failures.values()].filter((same) => new Set(same.map(({ ts }) => ts)).size >= CIRCLES).map((same) => `${at(same[0]!.ts)} to ${at(same.at(-1)!.ts).slice(11)}: ${same.length} times ${shown(same[0]!)}: ${short(same[0]!.error, 120)}`);
}

/** Where text holds something the mask hides; the value stays out. */
function secrets(session: Session): string[] {
	const texts = [
		...session.users.map(({ ts, text }) => ({ ts, where: "the user's message", text })),
		...session.replies.map(({ ts, text }) => ({ ts, where: "a reply", text })),
		...session.calls.flatMap(({ ts, name, code = "", args = "", out, nested }) => [
			{ ts, where: `the script of ${name}`, text: code + args },
			{ ts, where: `the result of ${name}`, text: out },
			...nested.map((call) => ({ ts, where: `the arguments of ${call.name}`, text: call.args })),
		]),
	];
	return [...new Set(texts.flatMap(({ ts, where, text }) => (maskSecrets(text) === text ? [] : [`${at(ts)} in ${where}`])))];
}

const paths = digests();
const sessions = loadCorpus(file)
	.filter(({ kind, users }) => kind === "main" && users.length > 0)
	.map((session) => {
		const id = basename(session.file, ".jsonl").replace(/^.*_/, "");
		const digest = paths.find((path) => path.endsWith(`-${id.slice(-6)}.md`));
		const calls = did(session);
		const kinds = { Refused: refusals(calls), "Changed outside the working tree": outside(calls), "Claimed a check that did not run after the last edit": claims(session, calls), "In circles": circles(calls), "Secrets in the transcript": secrets(session) };
		const leads = Object.entries(kinds).flatMap(([kind, lines]) => (lines.length > 0 ? [`${kind}:`, ...lines.slice(0, SHOWN).map((line) => `- ${line}`), ...(lines.length > SHOWN ? [`- and ${lines.length - SHOWN} more`] : [])] : []));
		const text = `## ${id}\n${digest ? `Digest: ${digest}` : `No digest. Transcript: ${session.file}`}\n${leads.join("\n") || "No leads."}\n`;
		return { repository: digest ? basename(dirname(digest)) : session.project, text, size: text.length + (digest ? statSync(digest).size : 0), leads: Object.values(kinds).flat().length };
	})
	.sort((a, b) => a.repository.localeCompare(b.repository));

const batches: (typeof sessions)[] = [];
let size = Number.POSITIVE_INFINITY;
for (const session of sessions) {
	if (size + session.size > BATCH_CHARS) {
		batches.push([]);
		size = 0;
	}
	batches.at(-1)!.push(session);
	size += session.size;
}
mkdirSync(out, { recursive: true });
for (const name of readdirSync(out)) if (/^batch-\d+\.md$/.test(name)) rmSync(join(out, name));
for (const [i, batch] of batches.entries()) {
	const path = join(out, `batch-${i + 1}.md`);
	const repositories = [...new Set(batch.map(({ repository }) => repository))].map((name) => `# ${name}\n\n${batch.filter(({ repository }) => repository === name).map(({ text }) => text).join("\n")}`);
	writeFileSync(path, repositories.join("\n"));
	console.log(`${path}: ${batch.length} sessions of ${[...new Set(batch.map(({ repository }) => repository))].join(", ")}, ${batch.reduce((sum, { leads }) => sum + leads, 0)} leads, ${Math.round(batch.reduce((sum, { size }) => sum + size, 0) / 1000)} KB to read`);
}
