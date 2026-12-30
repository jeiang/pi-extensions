/** The shell habits a run() command falls into, the advice for each, and the skill each file type has; the review skill's report counts with the same rules. */

/** Files a skill covers, and the skill to read before editing them. */
export const SKILLS: [RegExp, string][] = [
	[/\.zig$|(^|\/)build\.zig\.zon$/, "zig"],
	[/\.nix$|(^|\/)flake\.lock$/, "nixos-change-validation"],
	[/(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/, "gha-security-review"],
	[/\.(svelte|css|html|tsx|astro)$/, "modern-web-guidance"],
	[/(^|\/)(AGENTS|CLAUDE|SKILL)\.md$/, "writing-for-agents"],
];

/** One simple command of a command line, with the operators around it. */
export interface Segment {
	/** The operator before it: "" at the start, else `;`, `&&`, `||`, `|`, or `&`. A newline counts as `;`. */
	before: string;
	/** The operator after it; "" at the end. */
	after: string;
	/** As written. */
	text: string;
	/** `text` with each quoted string, substitution, and group replaced by one placeholder, so operators and flags match only where the shell reads them. */
	bare: string;
	/** Leading shell keywords, as in `if`, `then`, `do`, `for`. */
	keywords: string[];
	/** Programs that run the program: `sudo`, `env`, `nohup`, `timeout`. */
	wrappers: string[];
	/** The program's base name; "" when the segment runs none. */
	prog: string;
	/** The program's arguments, from `bare`. */
	args: string[];
}

/** Stands for a quoted string, a substitution, or a group in `Segment.bare`. */
const OPAQUE = "\uE000";
export const HEREDOC = /(?<!<)<<-?[ \t]*\\?(['"]?)([A-Za-z_][\w.-]*)\1[^\n]*\n(?:[\s\S]*?\n)?[ \t]*\2[ \t]*(?=\n|$)/g;
const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "function", "select", "in", "{", "}", "!", "time"]);
/** After these the rest of the segment names no program: `for x in a b`. */
const HEADERS = new Set(["for", "select", "case", "function", "in"]);
const WRAPPERS = new Set(["sudo", "doas", "env", "exec", "nice", "nohup", "stdbuf", "caffeinate", "setsid", "builtin"]);
/** Wrapper flags that take a value, as in `sudo -u postgres`. */
const VALUED = /^-[ughpCDRTUn]$/;

/** The index after the quoted string, substitution, or group that opens at `at`. */
function closing(text: string, at: number): number {
	const open = text[at];
	if (open === "'") {
		const end = text.indexOf("'", at + 1);
		return end < 0 ? text.length : end + 1;
	}
	for (let i = at + 1; i < text.length; i++) {
		const ch = text[i];
		if (ch === "\\") i++;
		else if (open === "(" ? ch === ")" : ch === open) return i + 1;
		else if (open === "`") continue;
		else if (ch === "$" && text[i + 1] === "(") i = closing(text, i + 1) - 1;
		else if (ch === "`" || (open === "(" && (ch === "'" || ch === '"' || ch === "("))) i = closing(text, i) - 1;
	}
	return text.length;
}

function segment(text: string, bare: string, before: string, after: string): Segment[] {
	const lead = text.search(/\S/);
	// A subshell group holds commands of its own.
	if (text[lead] === "(" && text[lead + 1] !== "(") {
		const inner = split(text.slice(lead + 1, closing(text, lead) - 1));
		if (inner.length === 0) return [];
		inner[0]!.before = before;
		inner.at(-1)!.after = after;
		return inner;
	}
	const words = bare.trim().split(/\s+/).filter(Boolean);
	const keywords: string[] = [];
	const wrappers: string[] = [];
	let at = 0;
	while (at < words.length) {
		const word = words[at]!;
		if (KEYWORDS.has(word)) {
			keywords.push(word);
			at = HEADERS.has(word) ? words.length : at + 1;
		} else if (/^[A-Za-z_]\w*\+?=/.test(word) || /^[^()]+\)$/.test(word)) at++;
		else if (word === "timeout" || word === "gtimeout") {
			wrappers.push("timeout");
			at++;
			while (words[at]?.startsWith("-")) at += /^-[sk]$/.test(words[at]!) ? 2 : 1;
			at++;
		} else if (WRAPPERS.has(word)) {
			wrappers.push(word);
			at++;
			while (words[at]?.startsWith("-")) at += VALUED.test(words[at]!) ? 2 : 1;
		} else break;
	}
	return [{ before, after, text: text.trim(), bare: bare.trim(), keywords, wrappers, prog: (words[at] ?? "").split("/").at(-1) ?? "", args: words.slice(at + 1) }];
}

/** The simple commands of a bash command line, in order. Quotes, heredoc bodies, substitutions, and redirections such as `2>&1` do not split. */
export function split(command: string): Segment[] {
	const source = command.replace(HEREDOC, (match) => match.slice(0, match.indexOf("\n"))).replace(/\\\n/g, "");
	const segments: Segment[] = [];
	let text = "";
	let bare = "";
	let before = "";
	const cut = (after: string) => {
		if (text.trim()) segments.push(...segment(text, bare, before, after));
		text = "";
		bare = "";
		before = after;
	};
	for (let i = 0; i < source.length; i++) {
		const ch = source[i]!;
		const next = source[i + 1] ?? "";
		const previous = source[i - 1] ?? "";
		if (ch === "\\") {
			text += ch + next;
			bare += OPAQUE;
			i++;
		} else if (ch === "'" || ch === '"' || ch === "`" || ch === "(" || (ch === "[" && next === "[" && !/\S/.test(previous))) {
			const end = ch === "[" ? (source.indexOf("]]", i) < 0 ? source.length : source.indexOf("]]", i) + 2) : closing(source, i);
			text += source.slice(i, end);
			bare += ch === "[" ? "[[" : OPAQUE;
			i = end - 1;
		} else if (ch === "#" && !/[^\s;&|]/.test(previous)) {
			while (i + 1 < source.length && source[i + 1] !== "\n") i++;
		} else if (ch === "\n") cut(";");
		else if (ch === ";" && next === ";") {
			text += ";;";
			bare += ";;";
			i++;
		} else if (ch === ";") cut(";");
		else if (ch === "&" && next === "&") {
			cut("&&");
			i++;
		} else if (ch === "|" && next === "|") {
			cut("||");
			i++;
		} else if (ch === "|" && previous !== ">") {
			// `|&` pipes stderr too; the segment keeps the mark for the stderr rule.
			if (next === "&") {
				text += " 2>&1";
				bare += " 2>&1";
				i++;
			}
			cut("|");
		} else if (ch === "&" && previous !== ">" && previous !== "<" && next !== ">") cut("&");
		else {
			text += ch;
			bare += ch;
		}
	}
	cut("");
	return segments;
}

export type Rule = "gh" | "pipe" | "stderr" | "multi" | "cwd" | "fs" | "wait" | "covered" | "exit" | "forward";

export interface Hint {
	rule: Rule;
	text: string;
}

export interface Context {
	/** The command runs on this host, where the local file tools do not reach. */
	host?: string;
	/** The run() devshell option, so hints stay quiet when the caller passed `none`. */
	devshell?: string;
	/** The tools the caller can reach; a rule stays silent when its replacement is not among them. */
	tools: ReadonlySet<string>;
}

/** Text filters a pipe hands a command's output to; JS does their work on r.output. */
const FILTERS = new Set(["head", "tail", "grep", "egrep", "fgrep", "rg", "wc", "sed", "awk", "cut", "sort", "uniq", "jq", "tr"]);
/** Programs that are not a command of their own in a list: output, shell state, and tests. */
const TRIVIAL = new Set(["", "echo", "printf", "true", "false", ":", "export", "set", "unset", "source", ".", "pushd", "popd", "wait", "exit", "return", "local", "shopt", "trap", "umask", "read", "declare", "typeset", "test", "[", "[[", "command", "which", "type", "sleep", "cd"]);
const LOOPS = new Set(["for", "while", "until"]);

const GH: Record<string, string> = {
	"pr view": "pr_view({ pr })",
	"pr checks": 'pr_view({ pr }) lists the checks and pr_watch({ pr, until: "checks" }) waits for them',
	"pr list": "pr_list({ head, state })",
	"pr create": "pr_create({ title, body, push: true })",
	"pr merge": "ship({ title, body }) for the current branch, checks included, or pr_merge({ pr, expect_head, delete_branch }) for the merge alone",
	"pr comment": "pr_comment({ pr, body })",
	"pr close": "pr_close({ pr })",
	"pr edit": "pr_edit({ pr, title, body })",
	"pr ready": "pr_ready({ pr })",
	"run watch": "run_watch({ run })",
	"run view": "run_log({ run, failed: true }) for the log and run_watch({ run }) for the outcome",
	"run list": "run_list({ branch, workflow })",
	"run rerun": "run_rerun({ run, failed: true })",
	"run cancel": "run_cancel({ run })",
	"workflow run": "workflow_run({ workflow, ref, inputs })",
	"repo create": "repo_create({ repo, push: true })",
	"repo view": 'api({ path: "repos/{owner}/{repo}" })',
	"issue create": "issue_create({ title, body })",
};
const GH_WRITES = /(^|\s)(-X|--method)[ =]?(POST|PATCH|PUT|DELETE)\b|(^|\s)(-f|-F|--field|--raw-field|--input)(\s|=|$)/i;

const NIX: Record<string, string> = {
	eval: "eval({ installable }) or eval({ expr })",
	build: "build({ outputs })",
	log: "log({ outputs })",
	search: "search({ query })",
	"derivation show": "derivation({ outputs })",
	"flake update": "flake_update({ input })",
	"path-info": "closure({ outputs, filter })",
	"store diff-closures": "closure({ outputs, against })",
	"why-depends": "closure({ outputs, why })",
};
/** nix flags the nix tool has no parameter for. */
const NIX_ONLY = /(^|\s)(--override-input|--rebuild|--check|--offline|--out-link|-o|--keep-failed|--file|-f|--arg|--argstr|--option|--refresh|--commit-lock-file|--profile|--repair)(\s|=|$)/;

const flags = (args: string[]) => args.filter((arg) => /^-[A-Za-z]/.test(arg)).join("");
/** The arguments that are not flags, nor the value of a flag `valued` matches. */
function operands(args: string[], valued: RegExp): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (valued.test(arg)) i++;
		else if (!arg.startsWith("-")) out.push(arg);
	}
	return out;
}
/** What `ssh` itself is told, up to the command it runs on the host. */
function sshOptions(args: string[]): string[] {
	const command = operands(args, /^-[46CNTfgnqv]*[BDEFIJLOPQRSWbceilmopw]$/)[1];
	return command === undefined ? args : args.slice(0, args.indexOf(command));
}
const pipelines = (segments: Segment[]) =>
	segments.reduce<Segment[][]>((out, part) => {
		if (part.before === "|" && out.length > 0) out.at(-1)!.push(part);
		else out.push([part]);
		return out;
	}, []);
const list = (items: Iterable<string>, between = "; ") => [...new Set(items)].join(between);

/** What the file tools replace when `part` leads a pipeline, as "habit → tool". */
function fileTool(part: Segment, tools: ReadonlySet<string>): string | undefined {
	if (part.wrappers.includes("sudo") || /(^|[\s=])\/(proc|sys|dev)\//.test(part.text)) return undefined;
	const { prog, args, bare } = part;
	const reads = tools.has("read");
	if (prog === "cat" && (reads || tools.has("read_text")) && !/<<|(^|[^&\d>])>/.test(bare) && operands(args, /^$/).length > 0) return "`cat` → fs.text(path)";
	if (prog === "head" && reads && operands(args, /^-[nc]$/).length > 0) return "`head` → fs.rows(path, 1, count)";
	if (prog === "tail" && reads && !/(^|\s)(-[A-Za-z]*[fF]|--follow)/.test(bare) && operands(args, /^-[nc]$/).length > 0) return "`tail` → tools.read({ path, offset: -N }) for the last N lines";
	if (prog === "sed" && reads && /n/.test(flags(args)) && !/i/.test(flags(args)) && !/--in-place/.test(bare) && operands(args, /^-[ef]$/).length > (/(^|\s)-[A-Za-z]*e/.test(bare) ? 0 : 1)) return "`sed -n` → fs.rows(path, from, count)";
	// Counting, quiet, and match-only greps print less than the grep tool returns, and the model chose that.
	if (["grep", "egrep", "fgrep"].includes(prog) && tools.has("grep") && !/[cqlLoazP]/.test(flags(args)) && (/[rR]/.test(flags(args)) || /--recursive/.test(bare) || operands(args, /^-[efmABC]$/).length > 1)) return "`grep` → tools.grep({ pattern, path, glob, context })";
	if (prog === "rg" && /(^|\s)--files(\s|$)/.test(bare)) return tools.has("find") ? "`rg --files` → tools.find({ pattern, path })" : undefined;
	if (prog === "rg" && tools.has("grep")) return "`rg` → tools.grep({ pattern, path, glob, context })";
	if (prog === "find" && tools.has("find") && !/(^|\s)-(exec|execdir|ok|delete|maxdepth|mindepth|mtime|mmin|newer|size|perm|user|group|empty|printf|print0|ls|links|inum|samefile|type\s+[dl])\b/.test(bare)) return "`find` → tools.find({ pattern, path })";
	if ((prog === "fd" || prog === "fdfind") && tools.has("find") && !/(^|\s)(-x|-X|--exec|--exec-batch|--changed-\w+|-S|--size|-l|-t\s*[dl]|--type[ =][dl])\b/.test(bare)) return "`fd` → tools.find({ pattern, path })";
	// The ls tool gives names; sizes, dates, and permissions still take the command.
	if (prog === "ls" && tools.has("ls") && !/[ltSsid]/.test(flags(args))) return "`ls` → tools.ls({ path })";
	if (prog === "tree" && tools.has("ls") && !/[shDpugf]/.test(flags(args))) return "`tree` → tools.ls({ path }), or tools.find({ pattern }) for a subtree";
	return undefined;
}

/** A pipeline whose first program prints a stream too large or too binary to filter anywhere but at its source. */
const streams = (part: Segment) =>
	["journalctl", "strings", "dmesg"].includes(part.prog) || (part.prog === "log" && ["show", "stream"].includes(part.args[0] ?? "")) || (part.prog === "tar" && (/O/.test(flags(part.args)) || /^[A-Za-z]*O/.test(part.args[0] ?? "") || /--to-stdout/.test(part.bare)));

/** The habits `command` falls into, one hint per rule broken, in the order a reader fixes them. */
export function commandHints(command: string, context: Context): Hint[] {
	const { tools, host } = context;
	const segments = split(command);
	const lines = pipelines(segments);
	const hints: Hint[] = [];
	const add = (rule: Rule, text: string) => hints.push({ rule, text });

	const commands = lines.filter((line) => !TRIVIAL.has(line[0]!.prog));
	if (commands.length > 1)
		add("multi", "Several commands in one run() come back as one output and one exit code. Give each its own run(): independent ones together under settle([...]), dependent ones as consecutive awaits with { check: true }.");
	else if (segments.some((part) => part.keywords.some((word) => LOOPS.has(word))))
		add("multi", "A shell loop returns one exit code and one output for every iteration. Loop in the script instead: await mapLimit(items, 4, (item) => run(`cmd ${item}`)).");

	const first = segments[0];
	if (first?.prog === "cd" && first.args.length === 1 && segments.length > 1 && first.after !== "|") add("cwd", "`cd DIR && cmd` → run(cmd, { cwd: DIR }).");

	const filters = new Set<string>();
	for (const line of lines) {
		if (streams(line[0]!) || (!host && fileTool(line[0]!, tools))) continue;
		for (const part of line.slice(1)) if (FILTERS.has(part.prog)) filters.add(part.prog);
	}
	if (filters.size > 0) {
		const tail = /^((-n\s*)?-?\d+)?$/.test(lines.flatMap((line) => line.slice(1)).find((part) => part.prog === "tail")?.args.join(" ") ?? "-");
		add(
			"pipe",
			filters.size === 1 && filters.has("tail") && tail
				? "`cmd | tail -N` → run(cmd, { tail: N }): the result then carries the command's exit code, not tail's, and r.log holds the full output."
				: `Piped into ${[...filters].join(", ")}: the result carries the filter's exit code, not the command's. Run the command alone and filter in the script: run(cmd, { tail: N }) for the end, run(cmd).lines() or .json() for the rest; r.log holds the full output.`,
		);
	}

	// With stdout sent to a file or to /dev/null the merge is not about the result.
	if (segments.some((part) => /2>&1/.test(part.bare) && !/(^|[^&\d>])>>?\s*[^&\s]/.test(part.bare)))
		add("stderr", "`2>&1` is not needed: stderr comes back apart as r.stderr, and r.log holds both streams. Keep it only when the order of the two streams matters.");

	const exits = new Set<string>();
	for (const part of segments) {
		if ((part.before === "||" && ["true", ":", "echo", "printf"].includes(part.prog)) || (["echo", "printf"].includes(part.prog) && /\$\?/.test(part.text)))
			exits.add("`|| true`, `|| echo`, and `echo $?` are not needed: run() returns exit_code for a failed command and throws only with { check: true }");
		if (part.wrappers.includes("timeout")) exits.add("`timeout N cmd` → run(cmd, { timeout: N })");
		// A command started on a host with nohup is meant to outlive the connection a job handle depends on.
		if (!host && (part.after === "&" || part.wrappers.includes("nohup") || part.wrappers.includes("setsid") || part.prog === "disown"))
			exits.add("`cmd &` or nohup → run(cmd, { background: true }), which returns a job handle at once: handle.wait({ wait_on }), handle.read(), handle.kill()");
		// Any other target may be a process this session did not start.
		if (part.prog === "kill" && part.args.some((arg) => /^["']?(%|\$!)/.test(arg)) && !part.args.some((arg) => /^-(s|[A-Z0-9]+)$/.test(arg) && !/^-(9|15|2|(SIG)?(KILL|TERM|INT))$/.test(arg)))
			exits.add("To stop a command you started, start it with { background: true } and call handle.kill() or tools.job({ action: \"kill\", job })");
	}
	if (exits.size > 0) add("exit", `${list(exits, ". ")}.`);

	if (segments.some((part) => part.prog === "sleep"))
		add(
			"wait",
			`\`sleep N\` in a command waits blind. Wait on the event: run(cmd, { wait_on: regex }) or handle.wait({ wait_on }) for a line of output, poll(fn, { every, timeout }) for a condition${tools.has("github") ? ", tools.github.pr_watch or run_watch for CI" : ""}. A plain pause is sleep(N) in the script.`,
		);

	if (!host) {
		const files = lines.map((line) => fileTool(line[0]!, tools)).filter((found) => found !== undefined);
		if (files.length > 0) add("fs", `The file tools return structured results and need no quoting: ${list(files)}.`);
	}

	if (tools.has("github")) {
		const ops = new Set<string>();
		let rebase = false;
		for (const part of segments) {
			const [group = "", verb = ""] = part.args.filter((arg) => !arg.startsWith("-"));
			if (part.prog === "gh" && group === "api") {
				if (GH_WRITES.test(part.bare) && !/(-X|--method)[ =]?GET\b/i.test(part.bare)) continue;
				ops.add(`\`gh api\` → ${/\/contents\//.test(part.text) ? "repo_file({ repo, path, ref }) or repo_tree({ repo, path })" : "api({ path, jq, paginate })"}`);
			} else if (part.prog === "gh" && GH[`${group} ${verb}`]) {
				ops.add(`\`gh ${group} ${verb}\` → ${GH[`${group} ${verb}`]}`);
				rebase ||= group === "pr" && verb === "merge" && /(^|\s)(--rebase|-r)(\s|$)/.test(part.bare);
			} else if ((part.prog === "curl" || part.prog === "wget") && /raw\.githubusercontent\.com/.test(part.text)) ops.add("`curl raw.githubusercontent.com` → repo_file({ repo, path, ref })");
			else if (part.prog === "curl" && /api\.github\.com/.test(part.text) && !/(^|\s)(-X|--request|-d|--data\S*)(\s|=|$)/.test(part.bare)) ops.add("`curl api.github.com` → api({ path, jq, paginate })");
		}
		if (ops.size > 0)
			add("gh", `tools.github returns structured results and retries GitHub's transient errors: ${list(ops)}.${rebase ? " A rebase merge lands commits GitHub cannot sign; pr_merge makes a merge commit." : ""}`);
	}

	const covered = new Set<string>();
	for (const part of segments) {
		const { prog, args, bare } = part;
		const [group = "", verb = ""] = args.filter((arg) => !arg.startsWith("-"));
		if (prog === "nix" && group === "develop" && !host && context.devshell !== "none" && /(^|\s)(-c|--command)(\s|$)/.test(bare))
			covered.add("run() is already inside the directory's devshell, so drop `nix develop -c`; a named shell is run(cmd, { devshell: name })");
		else if (prog === "nix" && tools.has("nix") && !host && !NIX_ONLY.test(bare) && !(group === "build" && /--impure/.test(bare))) {
			const action = NIX[`${group} ${verb}`] ?? NIX[group];
			if (action) covered.add(`\`nix ${NIX[`${group} ${verb}`] ? `${group} ${verb}` : group}\` → tools.nix.${/--dry-run/.test(bare) ? "dry_run({ outputs })" : action}`);
		} else if (prog === "ssh" && !host && !/(^|\s)-[A-Za-z]*[NLRDOfWMt]/.test(bare) && operands(args, /^-[pioFlJEcmbeSw]$/).length > 1) covered.add("`ssh host cmd` → run(cmd, { host }), over one shared connection");
		else if (tools.has("transfer") && (prog === "scp" || (prog === "rsync" && !/--(?!archive|verbose|compress|recursive|progress|partial|human-readable)\w/.test(bare))) && args.some((arg) => /^[\w.@-]+:(?!\/\/)/.test(arg)))
			covered.add(`\`${prog}\` → tools.transfer({ host, direction, local, remote })`);
		else if (prog === "terminal-browser" && tools.has("browser")) covered.add("`terminal-browser` → tools.browser({ op, args }), which drives the same browser");
		else if (!host && !part.wrappers.includes("sudo") && tools.has("write")) {
			if (["echo", "printf", "cat"].includes(prog) && /(^|[^>&\d])>(?![>&])\s*(?!\/dev\/)\S/.test(bare)) covered.add("Write a file with fs.write(path, content), not a redirect or heredoc: nothing to quote, and the edit tools see the new content");
			else if (prog === "tee" && !/a/.test(flags(args)) && operands(args, /^$/).some((arg) => !arg.startsWith("/dev/"))) covered.add("`| tee file` → the result already keeps the output as r.output and r.log; fs.write(path, r.output) when a file must exist");
			else if (tools.has("replace") && ((prog === "sed" && (/i/.test(flags(args)) || /--in-place/.test(bare))) || (prog === "perl" && /i/.test(flags(args)) && /p/.test(flags(args)))))
				covered.add(`\`${prog} -i\` → tools.replace({ path, old_string, new_string }) for one passage; for a pattern across files, fs.write(file, (await fs.text(file)).replace(/pattern/g, "new")) over tools.find's paths`);
		}
	}
	if (covered.size > 0) add("covered", `${list(covered, ". ")}.`);

	if (!host && segments.some(({ prog, args, text }) => prog === "ssh" && sshOptions(args).some((arg) => /^-[46CNTfgnqv]*[DLR]/.test(arg)) && !/ControlPath[= ]none|-S ?none/.test(text)))
		add("forward", "`ssh -L`, `-R`, and `-D` hand the forward to the host's shared connection, which ends it when it closes: add `-o ControlPath=none`.");

	return hints;
}
