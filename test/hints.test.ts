import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import codemode from "../extensions/codemode/index.ts";
import hints, { failureHint, retrievalHint } from "../extensions/hints/index.ts";
import { commandHints, type Rule, split } from "../extensions/hints/rules.ts";
import workspace from "../extensions/workspace/index.ts";
import { createTestSession, type Reply, scriptedProviders } from "./harness.ts";

const TOOLS = new Set(["run", "sleep", "job", "read", "read_text", "grep", "find", "ls", "write", "replace", "substitute", "github", "nix", "transfer", "browser"]);
const rules = (command: string, host?: string, tools: ReadonlySet<string> = TOOLS) => commandHints(command, { host, tools }).map((hint) => hint.rule);
const programs = (command: string) => split(command).map((part) => `${part.before}${part.prog}`);

test("the splitter keeps quotes, heredoc bodies, substitutions, and redirections whole", () => {
	assert.deepEqual(programs(`echo "a; b && c" | grep 'x | y'`), ["echo", "|grep"]);
	assert.deepEqual(programs("cat <<'EOF' > out.txt\nls; rm -rf /\nEOF\nwc -l out.txt"), ["cat", ";wc"]);
	assert.deepEqual(programs(`x=$(git log | head -1); echo "$(date; id)" # not; a | command`), ["", ";echo"]);
	assert.deepEqual(programs("make 2>&1 >/dev/null &"), ["make"]);
	assert.equal(split("make 2>&1 >/dev/null &")[0]?.after, "&");
	assert.deepEqual(programs("(cd web && npm test) || exit 1"), ["cd", "&&npm", "||exit"]);
	assert.deepEqual(programs("sudo -u postgres psql -c 'select 1'; timeout 30 curl -s x; FOO=1 env BAR=2 ./run.sh"), ["psql", ";curl", ";run.sh"]);
	assert.deepEqual(programs(`for f in *.md; do wc -l "$f"; done`), ["", ";wc", ";"]);
	assert.deepEqual(programs(`if [[ -f a && -f b ]]; then echo yes; fi`), ["[[", ";echo", ";"]);
	// Text no shell would run still splits without throwing.
	assert.deepEqual(programs(`echo "unterminated; ls`), ["echo"]);
	assert.deepEqual(programs("cat <<EOF\nnever closed; ls"), ["cat", ";never", ";ls"]);
});

test("each rule fires on its habit and stays silent on the command that only looks like it", () => {
	const cases: [Rule, string, string][] = [
		["gh", "gh pr view 12 --json state", "gh release create v1.0.0"],
		["gh", "curl -sL https://raw.githubusercontent.com/cli/cli/trunk/README.md", "gh api repos/cli/cli/issues -f title=x"],
		["pipe", "git log --oneline | head -5", "journalctl -u nginx | grep error | tail -5"],
		["pipe", "npm test | tail -20", `echo "$PASSWORD" | docker login --password-stdin`],
		["stderr", "npm test 2>&1", "command -v gh >/dev/null 2>&1"],
		["multi", "git status --short; git log -1", `echo "a; b" && [ -f x ] && export A=1`],
		["multi", `for f in *.md; do wc -l "$f"; done`, "git commit -m 'one; two && three'"],
		["cwd", "cd web && npm test", "npm --prefix web test"],
		["fs", "cat package.json", "ls -la dist"],
		["fs", "grep -rn TODO src", "grep -c TODO src/a.ts"],
		["fs", "find . -name '*.ts'", "find . -name '*.log' -mtime +7 -delete"],
		["wait", "sleep 30", "systemctl is-active nginx"],
		["covered", "nix develop -c npm test", "nix run nixpkgs#hello"],
		["covered", "nix build .#default", "nix build .#default --override-input a path:../a"],
		["covered", "ssh artemis 'uptime'", "ssh -N -L 8080:localhost:80 artemis"],
		["covered", "echo hi > note.txt", "echo hi >> note.txt"],
		["covered", "sed -i 's/a/b/' file.txt", "sed -n '1,5p' file.txt"],
		["exit", "grep -q x file || true", "make test"],
		["exit", "timeout 30 curl -s localhost", "curl -s --max-time 30 localhost"],
		["exit", "npm run dev &", "pkill -USR1 nginx"],
	];
	for (const [rule, fires, silent] of cases) {
		assert.ok(rules(fires).includes(rule), `${rule} should fire on: ${fires}`);
		assert.ok(!rules(silent).includes(rule), `${rule} should stay silent on: ${silent}`);
	}
});

test("a rule stays silent without its replacement, and a rebase merge is named", () => {
	assert.deepEqual(rules("cat /etc/hosts", "artemis"), []);
	assert.deepEqual(rules("nohup ./server > log 2>/dev/null &", "artemis"), []);
	assert.deepEqual(rules("gh pr view 12", undefined, new Set(["run"])), []);
	assert.deepEqual(rules("cat package.json; echo hi > x; nix eval .#a", undefined, new Set(["run"])), ["multi"]);
	assert.match(commandHints("gh pr merge 5 --rebase", { tools: TOOLS })[0]?.text ?? "", /pr_merge\(.*cannot sign/);
	assert.match(commandHints("npm test | tail -20", { tools: TOOLS })[0]?.text ?? "", /run\(cmd, \{ tail: N \}\)/);
});

test("retrieval hints choose available fallbacks without echoing private URLs", () => {
	const hint = (url: string, error: string, available = TOOLS) => retrievalHint({ url }, error, true, available, true);
	const apple = hint("https://developer.apple.com/documentation/swift/test?token=private", "no text");
	assert.match(apple ?? "", /tutorials\/data\/documentation/);
	assert.doesNotMatch(apple ?? "", /private/);
	assert.match(hint("https://github.com/org/repo/blob/main/file", "no text") ?? "", /repo_file/);
	assert.match(hint("https://example.invalid", "Enable JavaScript") ?? "", /browser/);
	assert.equal(hint("https://example.invalid", "Enable JavaScript", new Set()), undefined);
	assert.match(hint("https://example.invalid", "Extraction failed") ?? "", /raw/);
	assert.equal(retrievalHint({ mode: "raw" }, "Extraction failed", true, TOOLS, true), undefined);
	assert.equal(retrievalHint({ auth: "fixture" }, "Enable JavaScript", true, TOOLS, true), undefined);
	assert.equal(retrievalHint({ url: "https://developer.apple.com/documentation/swift" }, "Swift", false, TOOLS, true), undefined);
});

test("a failed script learns what its error does not say", () => {
	const why = (error: string, code: string, rejected: string[] = []) => failureHint(error, code, rejected, TOOLS) ?? "";
	assert.match(why("ReferenceError: rows is not defined", "return rows.length;"), /fresh scope/);
	assert.equal(why("ReferenceError: rows is not defined", "const rows = 1;\n{ return row.length; }"), "");
	assert.match(why("ReferenceError: grep is not defined", "return grep({ pattern: 'x' });"), /tools\.grep\(/);
	assert.match(why("ReferenceError: process is not defined", "return process.env.HOME;"), /no Node or Web APIs/);
	assert.match(why("ReferenceError: tools is not initialized", "const [data, tools] = [1, 2];"), /rename the variable/);
	assert.match(why("TypeError: cannot read property 'lines' of undefined", "const [a] = await settle([tools.grep({})]);\nreturn a.lines;", ["tools.grep failed: Path not found: /x"]), /Path not found: \/x\. settle\(\)/);
	assert.equal(why("TypeError: not a function", "return (await run('ls')).foo();", []), "");
	assert.match(why("SyntaxError: expecting field name\n    at codemode.js:4:52", "await run(`echo \\`date\\``);"), /template literal/);
	assert.equal(why("SyntaxError: unexpected token: '}'\n    at <input>:1:9\n    at parse (native)", "return `a`;"), "");
});

/** Runs `code` as the session's first tool call and returns what the model reads back. */
async function script(code: string): Promise<string> {
	const results: string[] = [];
	const { session } = await createTestSession({
		extensions: [
			scriptedProviders((_model, context, call): Reply => {
				const last = context.messages.at(-1);
				if (last?.role === "toolResult") results.push(last.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"));
				return call === 0 ? { tool: "codemode", args: { code } } : { text: "done" };
			}, []),
			workspace,
			codemode,
			hints,
		],
		model: ["p1", "m"],
		cwd: realpathSync(mkdtempSync(join(tmpdir(), "hints-"))),
		settings: { defaultTools: ["+codemode"] },
	});
	await session.prompt("go");
	session.dispose();
	return results[0] ?? "";
}

test("a script's result ends with one Hints block for the commands it ran", async () => {
	const result = await script(`const r = await run("printf 'a\\\\nb\\\\n' 2>&1 | tail -1");\nawait run("printf x 2>&1");\nreturn r.output.trim();`);
	assert.match(result, /Script completed[\s\S]*\bb\b[\s\S]*\nHints:\n- `cmd \| tail -N` → run\(cmd, \{ tail: N \}\)[^\n]*\n- 2 commands: `2>&1` is not needed[^\n]*$/);

	assert.doesNotMatch(await script(`return (await run("printf ok")).output;`), /Hints:/);
	assert.match(await script("return earlier.length;"), /Script failed[\s\S]*\nHints:\n- Each script starts with a fresh scope, so `earlier`/);
});
