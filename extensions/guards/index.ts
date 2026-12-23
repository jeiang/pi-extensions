import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { split } from "../hints/rules.ts";
import { effectsOf } from "../workspace/effects.ts";
import { sessionPatch } from "../workspace/hashline.ts";
import { CHILD_ENV } from "../workspace/link.ts";
import { sessionDir, sessionPath } from "../workspace/cwd.ts";

interface Guard {
	/** What a grant past one call names; a grant for one guard never covers another. */
	key: string;
	title: string;
	guidance: string;
}

interface Rule {
	pattern: RegExp;
	guard: Guard;
}

const COMMAND_TOOLS: Record<string, true> = { run: true };
const PATH_TOOLS: Record<string, true> = { read: true, read_text: true, write: true, edit: true, replace: true, grep: true, find: true, ls: true };
const READ_TOOLS: Record<string, true> = { read: true, read_text: true, grep: true, find: true, ls: true };

const INSTALL = "Permanent installs are not allowed. Use `nix shell nixpkgs#<pkg> -c <cmd>` or `nix run`, or add the tool to the repository's devshell.";
const HISTORY = "Rewriting git history needs the user's explicit request.";
const DECRYPT = "Decrypted values reach the transcript and the model's provider. Check a secret by its key names, length, or hash instead of printing it.";
const INSTALLS: Guard = { key: "install", title: "Allow a permanent install?", guidance: INSTALL };
const REWRITE: Guard = { key: "history", title: "Allow a history rewrite?", guidance: HISTORY };
const SECRET: Guard = { key: "secrets", title: "Allow decrypting secrets?", guidance: DECRYPT };

/** `git` with any options before its subcommand, so `git -C dir reset` counts as `git reset`. */
const GIT = String.raw`\bgit(?:\s+(?:-[cC]\s+(?:"[^"]*"|'[^']*'|\S+)|--(?:git-dir|work-tree|namespace)\s+\S+|--?[a-z][\w-]*(?:=\S+)?))*\s+`;
const git = (rest: string) => new RegExp(GIT + rest);

export const COMMAND_RULES: Rule[] = [
	{ pattern: /\b(brew|port)\s+install\b/, guard: INSTALLS },
	{ pattern: /\b(npm|pnpm)\s+(i|install|add)\b[^|;&]*\s(-g|--global)\b/, guard: INSTALLS },
	{ pattern: /\byarn\s+global\s+add\b/, guard: INSTALLS },
	{ pattern: /\bcargo\s+install\b/, guard: INSTALLS },
	{ pattern: /\bgo\s+install\b/, guard: INSTALLS },
	{ pattern: /\bpip3?\s+install\b[^|;&]*\s--user\b/, guard: INSTALLS },
	{ pattern: /\b(pipx|uv\s+tool)\s+install\b/, guard: INSTALLS },
	{ pattern: /\bnix\s+profile\s+(install|add)\b/, guard: INSTALLS },
	{ pattern: /\bnix-env\s+(-i|--install)/, guard: INSTALLS },
	{ pattern: git(String.raw`commit\b[^|;&]*\s--amend\b`), guard: REWRITE },
	{ pattern: git(String.raw`rebase\b`), guard: REWRITE },
	{ pattern: git(String.raw`reset\b[^|;&]*\s(--hard|--soft|--keep|--merge|HEAD[~^])`), guard: REWRITE },
	{ pattern: git(String.raw`push\b[^|;&]*\s(-f\b|--force\b|--force-with-lease\b|\+\S)`), guard: REWRITE },
	{ pattern: /\bsops\b[^|;&\n]*\s(-d|--decrypt|decrypt|exec-env|exec-file)\b/, guard: SECRET },
];

const SWITCH =
	"The main checkout stays on its branch, and the default branch stays in the main checkout. Switch branches inside a worktree, use the worktree tool (enter, create), or fast-forward the default branch with worktree ff_main.";
const SWITCH_GUARD: Guard = { key: "switch", title: "Allow this branch switch?", guidance: SWITCH };

/** `command` without heredoc bodies and quoted strings, so text that only mentions a command does not count. */
export function unquoted(command: string): string {
	return command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g, "").replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
}

/** `command` without heredoc bodies; quoted words keep their text so a quoted branch or path still counts. */
function unquotedWords(command: string): string {
	return command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g, "").replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"/g, (_m, a, b) => (a ?? b).replace(/\s/g, "\u0000"));
}

/**
 * The branch switch `command` makes in the checkout it runs in: `git switch` or `git checkout` as a command,
 * not a `--` file restore. A `cd` or `git -C` points it at another repository, which is left alone.
 * `target` is the branch or revision named, `create` says it is a new branch.
 */
export function branchSwitch(command: string): { target?: string; create: boolean } | undefined {
	const plain = unquoted(command);
	if (/(^|[;&|(\n]\s*)cd\s/.test(plain) || !/(^|[;&|(\n]\s*)git\s+(switch\b|checkout\b(?![^|;&\n]*\s--(\s|$)))/.test(plain)) return undefined;
	const segment = unquotedWords(command)
		.split(/[;&|\n]/)
		.find((part) => /^\s*\(?\s*git\s+(switch|checkout)\b/.test(part));
	const words = (segment ?? "").trim().replace(/^\(\s*/, "").split(/\s+/).slice(2).map((word) => word.replace(/\u0000/g, " "));
	const create = words.some((word) => /^(-[cCbB]|--create|--force-create|--orphan)$/.test(word));
	return { target: words.find((word) => !word.startsWith("-")), create };
}

export function switchesBranch(command: string): boolean {
	return branchSwitch(command) !== undefined;
}

const inRepo = (dir: string, ...args: string[]) => {
	try {
		return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return undefined;
	}
};

/** Why a branch switch in `dir` needs the user: it moves the main checkout, or puts the default branch outside it. */
export function switchViolation(command: string, dir: string): string | undefined {
	const change = branchSwitch(command);
	if (!change) return undefined;
	const gitDir = inRepo(dir, "rev-parse", "--absolute-git-dir");
	if (gitDir === undefined) return undefined;
	if (gitDir === resolve(dir, inRepo(dir, "rev-parse", "--git-common-dir") ?? "")) return SWITCH;
	const head = inRepo(dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")?.replace(/^origin\//, "");
	const defaults = new Set(["main", "master", ...(head ? [head] : [])]);
	return !change.create && change.target && defaults.has(change.target) ? SWITCH : undefined;
}

interface Folder {
	path: string;
	/** Reading is allowed; only writes need the user. */
	readable?: boolean;
}

const RESTRICTED: Folder[] = [{ path: "~/.ssh" }, { path: "~/.gnupg" }, { path: "~/.config/sops" }, { path: "/etc", readable: true }];

const SECRETS: RegExp[] = [
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
	/\bAGE-SECRET-KEY-1[0-9A-Z]{58}\b/g,
	/\bAGE-PLUGIN-[A-Z0-9]+-1[0-9A-Z]{20,}\b/g,
	/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{60,}\b/g,
	/\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
	/\bsk-[A-Za-z0-9_-]{32,}\b/g,
	/\bAKIA[0-9A-Z]{16,}\b/g,
	/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g,
	/\bxox[abpr]-[A-Za-z0-9-]{10,}\b/g,
];

/** A value assigned to a name that says it is a secret, as env files and YAML write it. */
const NAMED_SECRET = /((?:secret|token|password|passphrase|(?:api|access|private|preshared)[_-]?key)["']?\s*[:=]\s*["']?)(?![/$])([A-Za-z0-9+/_=-]{20,})/gi;
/** Random text mixes cases and digits; a placeholder, a hash, or an identifier rarely does all three. */
const random = (value: string) => /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value);

/** The quoted strings, escapes, and plain text of a shell command, in order. */
const PIECES = /'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^'"\\]+/gs;

/** `command` without the words a search or a commit message quotes: that text runs nothing, so a command it names is not one. */
function withoutQuotedText(command: string): string {
	return split(command).reduce((rest, { prog, args, text }) => {
		const word = ["rg", "grep", "egrep", "fgrep"].includes(prog) ? prog : prog === "git" ? args.find((arg) => ["commit", "log", "grep"].includes(arg)) : undefined;
		// rg --pre and --hostname-bin run their value; an option before git's subcommand can name an editor.
		if (!word || /\s--(pre|hostname-bin)\b/.test(text)) return rest;
		const start = text.indexOf(word) + word.length;
		const pieces = text.slice(start).match(PIECES) ?? [];
		// A substitution runs what it quotes, and so does a quote inside an option, as in git grep -O'cmd'.
		if (pieces.some((piece) => !piece.startsWith("'") && /`|[$<>]\(/.test(piece))) return rest;
		const kept = pieces.map((piece, i) => (/^(['"])(?!-)/.test(piece) && /\s$/.test(pieces[i - 1] ?? "") ? "''" : piece));
		return rest.replace(text, () => text.slice(0, start) + kept.join(""));
	}, command);
}

/** The guard `command` trips first, if any. */
export function commandGuard(command: string): Guard | undefined {
	const text = withoutQuotedText(command);
	return COMMAND_RULES.find((rule) => rule.pattern.test(text))?.guard;
}

const SIGNING = "An unsigned commit can only be signed later by rewriting history. When signing fails, tell the user: their key may be locked.";
const UNSIGNED_GUARD: Guard = { key: "unsigned", title: "Allow commits without a signature?", guidance: SIGNING };
const COMMITS = "(?:commit|merge|cherry-pick|revert|am)";
const OFF = String.raw`["']?(?:false|no|off|0)\b`;
const UNSIGNED = [
	new RegExp(String.raw`${GIT}${COMMITS}\b[^|;&]*\s--no-gpg-sign\b`),
	new RegExp(String.raw`\bgit\b[^|;&\n]*\s-c\s+["']?commit\.gpgsign=${OFF}[^|;&\n]*\s${COMMITS}\b`, "i"),
	new RegExp(String.raw`\bgit\b[^|;&\n]*\sconfig\b[^|;&\n]*\scommit\.gpgsign\s+${OFF}`, "i"),
];

/** Whether `command` commits with signing off, or turns it off, in `dir`. A test repository, new or without a remote, is free to. */
export function unsignedCommit(command: string, dir: string): boolean {
	const text = withoutQuotedText(command);
	return UNSIGNED.some((pattern) => pattern.test(text)) && !/\bgit\b[^|;&\n]*\sinit\b/.test(text) && Boolean(inRepo(dir, "remote"));
}

const expand = (path: string) => (path.startsWith("~/") ? `${homedir()}${path.slice(1)}` : path);
const variants = (folder: string) => (folder.startsWith("~/") ? [folder, `$HOME${folder.slice(1)}`, `${homedir()}${folder.slice(1)}`] : [folder]);
const escaped = (text: string) => text.replace(/[$.]/g, "\\$&");

export function restrictedFolder(path: string, cwd: string): string | undefined {
	const absolute = resolve(cwd, expand(path.replace(/^@/, "")));
	return RESTRICTED.find((folder) => {
		const root = expand(folder.path);
		return absolute === root || absolute.startsWith(`${root}/`);
	})?.path;
}

/** Whether only writes to `folder` need the user. */
export function readableFolder(folder: string): boolean {
	return RESTRICTED.some((entry) => entry.path === folder && entry.readable);
}

/** The guard for `folder`: one grant covers every read and write in it, whichever tool asks. */
const folderGuard = (folder: string): Guard => ({
	key: `folder:${folder}`,
	title: `Allow ${readableFolder(folder) ? "a write to" : "access to"} ${folder}?`,
	guidance: `${folder} is restricted.`,
});

function commandMentionsRestricted(command: string): string | undefined {
	return RESTRICTED.find(({ path }) => variants(path).some((variant) => new RegExp(`(^|[\\s'"=:<>])${escaped(variant)}(/|\\b|$)`).test(command)))?.path;
}

/** Commands whose last argument is the destination. */
const DESTINATION_LAST = new Set(["cp", "mv", "ln", "install", "rsync", "ditto"]);
/** Commands that change every path they name. */
const CHANGES_ARGS = new Set(["rm", "rmdir", "mkdir", "touch", "chmod", "chown", "chgrp", "truncate", "tee", "patch", "shred", "unlink"]);

/** Whether `command` may write under `folder`: a redirect into it, a destination in it, or an in-place edit of a file in it. */
export function writesInto(command: string, folder: string): boolean {
	const inside = new RegExp(`^(${variants(folder).map(escaped).join("|")})(/|$)`);
	const redirect = new RegExp(`>>?\\s*['"]?(${variants(folder).map(escaped).join("|")})(/|\\b)`);
	if (redirect.test(command)) return true;
	return unquotedWords(command)
		.split(/[;&|\n]/)
		.some((segment) => {
			const words = segment.trim().split(/\s+/).filter(Boolean).map((word) => word.replace(/\u0000/g, " "));
			while (words[0] && (/^\w+=/.test(words[0]) || ["sudo", "doas", "env", "command", "exec", "nice", "time"].includes(words[0]))) words.shift();
			const [program, ...args] = words;
			if (!program) return false;
			const paths = args.filter((word) => !word.startsWith("-"));
			const name = program.split("/").at(-1) ?? program;
			if (DESTINATION_LAST.has(name)) return inside.test(paths.at(-1) ?? "");
			if (CHANGES_ARGS.has(name)) return paths.some((path) => inside.test(path));
			if (name === "dd") return args.some((arg) => inside.test(arg.replace(/^of=/, "")) && arg.startsWith("of="));
			const inPlace = (name === "sed" && args.some((arg) => /^(-i|--in-place)/.test(arg))) || (name === "perl" && args.some((arg) => /^-\w*i/.test(arg)));
			return inPlace && paths.some((path) => inside.test(path));
		});
}

export function maskSecrets(text: string): string {
	return SECRETS.reduce((masked, pattern) => masked.replace(pattern, "[redacted secret]"), text).replace(NAMED_SECRET, (all, name: string, value: string) =>
		random(value) ? `${name}[redacted secret]` : all,
	);
}

/** Seconds a guard waits for the user before it denies the call, so an unattended run does not hang. */
export const WAIT_SECONDS = 120;
const ALLOW = "Allow";
const DENY = "Deny";
const DENY_WITH_REASON = "Deny with a reason";

/** What a grant past the one call lasts, and the option that offers it, in the order the prompt lists them. */
const GRANTS: Array<{ choice: string; minutes: number }> = [
	{ choice: "Allow for 10 minutes", minutes: 10 },
	{ choice: "Allow for 60 minutes", minutes: 60 },
	{ choice: "Allow for this session", minutes: Number.POSITIVE_INFINITY },
];

type Verdict = { allowed: true; choice: string } | { allowed: false; why: string; unanswered?: true };

async function ask(ctx: ExtensionContext, title: string, detail: string): Promise<Verdict> {
	if (!ctx.hasUI) return { allowed: false, why: "No user is attached to approve it." };
	const started = Date.now();
	const allows = [ALLOW, ...GRANTS.map((grant) => grant.choice)];
	const choice = await ctx.ui.select(`${title}\n\n${detail}`, [...allows, DENY, DENY_WITH_REASON], { timeout: WAIT_SECONDS * 1000, blockedKind: "permission" });
	if (choice !== undefined && allows.includes(choice)) return { allowed: true, choice };
	// Escape also returns nothing; only a dialog that ran its full time went unanswered.
	if (choice === undefined && Date.now() - started >= WAIT_SECONDS * 1000 - 500)
		return { allowed: false, unanswered: true, why: `Nobody answered within ${WAIT_SECONDS} seconds; the user may be away. Do not retry it; leave it for the user and carry on with other work.` };
	const reason = choice === DENY_WITH_REASON ? (await ctx.ui.input("Why is it denied? The agent sees this.", "", { timeout: WAIT_SECONDS * 1000 }))?.trim() : undefined;
	return { allowed: false, why: reason ? `The user denied it: ${reason}` : "The user denied it." };
}

const SUDO = "Running a command as root needs the user's approval.";
const SUDO_GUARD: Guard = { key: "sudo", title: "Allow sudo?", guidance: SUDO };

/** Whether `command` elevates anywhere in its text, quoted `bash -c` bodies included, so wrapping it does not hide it. */
export function usesSudo(command: string): boolean {
	return /(^|[^\w.-])(sudo|doas|run0|pkexec)(\s|$)/.test(withoutQuotedText(command));
}

/** The grants as the session writes them: a session grant has no end, so it survives a resume. */
export function savedGrants(grants: Map<string, number>): Array<{ key: string; until: number | null }> {
	return [...grants].map(([key, until]) => ({ key, until: Number.isFinite(until) ? until : null }));
}

/** The grants a resumed session still holds; anything malformed or past its end is dropped. */
export function restoredGrants(saved: unknown, now: number): Map<string, number> {
	const grants = new Map<string, number>();
	if (!Array.isArray(saved)) return grants;
	for (const entry of saved) {
		const { key, until } = (entry ?? {}) as { key?: unknown; until?: unknown };
		if (typeof key !== "string") continue;
		if (until === null) grants.set(key, Number.POSITIVE_INFINITY);
		else if (typeof until === "number" && until > now) grants.set(key, until);
	}
	return grants;
}

const block = (why: string, guidance: string) => ({ block: true as const, reason: `${why} ${guidance}` });


/** What the agent is told up front, so it avoids the calls that stop for the user. */
export function guardsPrompt(): string {
	const folders = RESTRICTED.map((folder) => `${folder.path} (${folder.readable ? "writes only; reading is fine" : "reads and writes"})`).join(", ");
	return [
		`These calls stop and wait for the user's approval; unattended, they are denied after ${WAIT_SECONDS} seconds. The user can allow one call, or grant that rule for 10 minutes, 60 minutes, or the session. Avoid them, or ask the user first:`,
		"- Permanent installs (brew or port install, npm -g, cargo or go install, pip --user, pipx, uv tool, nix profile, nix-env). Use nix shell, nix run, or the devshell.",
		"- History rewrites: git commit --amend, rebase, reset --hard/--soft/--keep/--merge or to HEAD~, force pushes.",
		"- Switching the main checkout off its branch, or checking out the default branch anywhere else. Other branch switches in a worktree are fine; fast-forward the default branch with worktree ff_main.",
		"- Commits with signing off in a repository that has a remote: -c commit.gpgsign=false, --no-gpg-sign, git config commit.gpgsign false.",
		"- Decrypting secrets: sops -d, decrypt, exec-env, exec-file.",
		"- sudo, doas, run0, pkexec. Once allowed, sudo over ssh on the NixOS hosts needs no password; elsewhere, without tty it fails at once.",
		`- Restricted folders: ${folders}.`,
		"A denial is final for this request: do not retry it another way. Follow the reason the user gave. A request nobody answers stops the script that made it, not your run.",
	].join("\n");
}

const STATE = "guards";
const GRANT_STATUS = `${STATE}-grants`;

export default function (pi: ExtensionAPI) {
	let enabled = true;
	/** Until when each guard passes without asking, in ms since the epoch, Infinity for a session grant. */
	const grants = new Map<string, number>();
	/** Bumped when the grants are replaced, so a dialog answered after that does not write one back. */
	let epoch = 0;
	/** The open dialog of a guard; parallel calls for one guard share it. */
	const asking = new Map<string, Promise<Verdict>>();
	const granted = (key: string) => (grants.get(key) ?? 0) > Date.now();
	/** Scripts with a request nobody answered, by call id, and what their later calls are told. */
	const halted = new Map<string, string>();
	/** A subagent whose run ends without an answer leaves its parent waiting. */
	const child = Boolean(process.env[CHILD_ENV]);
	/** A script that catches the refusal would keep running: a denial ends the run, an unanswered request or a subagent's denial only the script. */
	const refused = (event: { parentToolCallId?: string }, ctx: ExtensionContext, verdict: { why: string; unanswered?: true }, guidance: string) => {
		const refusal = block(verdict.why, guidance);
		if (event.parentToolCallId && ctx.hasUI) {
			if (verdict.unanswered || child) halted.set(event.parentToolCallId, refusal.reason);
			else ctx.abort();
		}
		return refusal;
	};
	const showGrants = (ctx: ExtensionContext) => {
		const live = [...grants].filter(([, until]) => until > Date.now());
		if (!live.length) return ctx.ui.setStatus(GRANT_STATUS, undefined);
		const soonest = Math.min(...live.map(([, until]) => until));
		const left = Number.isFinite(soonest) ? ` · ${Math.max(1, Math.round((soonest - Date.now()) / 60_000))}m` : "";
		ctx.ui.setStatus(GRANT_STATUS, `${live.length} grant${live.length === 1 ? "" : "s"}${left}`);
	};
	const save = () => pi.appendEntry(STATE, { enabled, grants: savedGrants(grants) });
	/**
	 * Ask about `detail` under `guard`. A timed or session grant answers every later call by itself;
	 * calls for one guard that arrive together share a dialog, and an allow for one call covers that call.
	 */
	const review = async (ctx: ExtensionContext, guard: Guard, detail: string): Promise<Verdict> => {
		for (;;) {
			if (granted(guard.key)) return { allowed: true, choice: ALLOW };
			const open = asking.get(guard.key);
			if (open) {
				const verdict = await open;
				// A denial answers every waiting call; an allow for one call leaves the others to ask.
				if (!verdict.allowed) return verdict;
				continue;
			}
			const at = epoch;
			const pending = ask(ctx, guard.title, detail).then((verdict) => {
				const minutes = verdict.allowed ? GRANTS.find((grant) => grant.choice === verdict.choice)?.minutes : undefined;
				if (minutes !== undefined && at === epoch) {
					grants.set(guard.key, minutes === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : Date.now() + minutes * 60_000);
					save();
					showGrants(ctx);
				}
				return verdict;
			});
			asking.set(guard.key, pending);
			try {
				return await pending;
			} finally {
				if (asking.get(guard.key) === pending) asking.delete(guard.key);
			}
		}
	};
	const restore = (_event: unknown, ctx: ExtensionContext) => {
		const saved = ctx.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === STATE)
			.at(-1);
		const data = saved?.type === "custom" ? (saved.data as { enabled?: boolean; grants?: unknown } | undefined) : undefined;
		enabled = data?.enabled !== false;
		epoch += 1;
		grants.clear();
		for (const [key, until] of restoredGrants(data?.grants, Date.now())) grants.set(key, until);
		ctx.ui.setStatus(STATE, enabled ? undefined : "guards off");
		showGrants(ctx);
	};
	pi.on("session_start", restore);
	pi.on("session_tree", restore);

	pi.registerCommand(STATE, {
		description: "Show what the guards hold for this session and their grants, or change them: /guards [on|off|reset]",
		getArgumentCompletions: (prefix) => ["on", "off", "reset"].filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg === "on" || arg === "off") {
				enabled = arg === "on";
				save();
				ctx.ui.setStatus(STATE, enabled ? undefined : "guards off");
			} else if (arg === "reset") {
				epoch += 1;
				grants.clear();
				save();
				showGrants(ctx);
			} else if (arg) return ctx.ui.notify(`Expected on, off, or reset, got "${arg}"`, "error");
			const held = [...grants]
				.filter(([, until]) => until > Date.now())
				.map(([key, until]) => `${key.replace(/^folder:/, "")} ${Number.isFinite(until) ? `until ${new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "for this session"}`);
			ctx.ui.notify([`Guards ${enabled ? "on" : "off"}; secret masking stays on.`, held.length ? `Granted: ${held.join(", ")}.` : "Nothing is granted."].join(" "), "info");
		},
	});

	pi.on("before_agent_start", (event, ctx) => {
		showGrants(ctx);
		if (enabled) event.systemPromptOptions.sections = { ...event.systemPromptOptions.sections, guards: guardsPrompt() };
	});

	pi.on("tool_call", async (event, ctx) => {
		const halt = event.parentToolCallId === undefined ? undefined : halted.get(event.parentToolCallId);
		if (halt) return { block: true, reason: `This script stopped at an earlier call. ${halt}` };
		const input = event.input as Record<string, unknown>;
		if (COMMAND_TOOLS[event.toolName] && typeof input.command === "string") {
			const command = input.command;
			if (!enabled) return;
			const blocked = commandGuard(command);
			if (blocked) {
				const verdict = await review(ctx, blocked, command);
				if (!verdict.allowed) return refused(event, ctx, verdict, blocked.guidance);
			}
			if (usesSudo(command)) {
				const verdict = await review(ctx, SUDO_GUARD, command);
				if (!verdict.allowed) return refused(event, ctx, verdict, SUDO);
			}
			// A command on another host runs elsewhere, so a path in it is not a local folder.
			if (typeof input.host === "string" && input.host.trim() !== "") return;
			const dir = typeof input.cwd === "string" ? sessionPath(ctx, input.cwd) : sessionDir(ctx);
			const switching = switchViolation(command, dir);
			if (switching) {
				const verdict = await review(ctx, SWITCH_GUARD, command);
				if (!verdict.allowed) return refused(event, ctx, verdict, switching);
			}
			if (unsignedCommit(command, dir)) {
				const verdict = await review(ctx, UNSIGNED_GUARD, command);
				if (!verdict.allowed) return refused(event, ctx, verdict, SIGNING);
			}
			const folder = commandMentionsRestricted(command) ?? (typeof input.cwd === "string" ? restrictedFolder(input.cwd, sessionDir(ctx)) : undefined);
			if (folder && (!readableFolder(folder) || writesInto(command, folder))) {
				const guard = folderGuard(folder);
				const verdict = await review(ctx, guard, command);
				if (!verdict.allowed) return refused(event, ctx, verdict, guard.guidance);
			}
			return;
		}
		if (enabled && event.toolName === "transfer" && typeof input.local === "string") {
			// An upload reads the local path, a download writes it.
			const folder = restrictedFolder(input.local, sessionDir(ctx));
			if (folder && !(input.direction === "upload" && readableFolder(folder))) {
				const guard = folderGuard(folder);
				const verdict = await review(ctx, guard, `${input.local} ${input.direction === "upload" ? "->" : "<-"} ${String(input.host)}:${String(input.remote)}`);
				if (!verdict.allowed) return refused(event, ctx, verdict, guard.guidance);
			}
			return;
		}
		if (enabled && PATH_TOOLS[event.toolName]) {
			const reads = READ_TOOLS[event.toolName];
			const patch = event.toolName === "edit" && typeof input.input === "string"
				? effectsOf("edit", { input: sessionPatch(ctx, input.input) }, sessionDir(ctx))
				: undefined;
			const paths = patch?.kind === "write" ? patch.paths : [...(typeof input.path === "string" ? [input.path] : []), ...(Array.isArray(input.paths) ? input.paths.map(String) : [])];
			for (const path of paths) {
				const folder = restrictedFolder(path, sessionDir(ctx));
				if (!folder || (reads && readableFolder(folder))) continue;
				const guard = folderGuard(folder);
				const verdict = await review(ctx, guard, `${event.toolName}: ${path}`);
				if (!verdict.allowed) return refused(event, ctx, verdict, guard.guidance);
			}
		}
	});

	pi.on("tool_result", (event) => {
		let changed = false;
		const content = event.content.map((part) => {
			if (part.type !== "text") return part;
			const text = maskSecrets(part.text);
			if (text !== part.text) changed = true;
			return { ...part, text };
		});
		if (changed) return { content };
	});
}
