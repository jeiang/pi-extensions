import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type ExtensionAPI, getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import { maskSecrets } from "../guards/secrets.ts";
import { type Static, Type } from "typebox";

const params = Type.Object({
	kind: Type.Union([Type.Literal("broken"), Type.Literal("missing"), Type.Literal("misleading"), Type.Literal("friction")], {
		description:
			"broken: a tool failed or returned something wrong. missing: a feature or option you expected is absent. misleading: a description, error, or instruction sent you the wrong way. friction: it worked but cost retries or detours.",
	}),
	tool: Type.Optional(Type.String({ description: "The tool, command, extension, skill, or instruction concerned, e.g. worktree, codemode run(), AGENTS.md." })),
	text: Type.String({
		description: "What you tried, what you expected, what happened, what it cost (retries, wrong turns), and the workaround if any. No secrets or large raw output.",
	}),
});

type Checkout = Record<string, string | boolean | null>;

/** A checkout's identity, for the report's version and dirty state; undefined outside a repository. */
export function checkoutState(dir: string): Checkout | undefined {
	const git = (...args: string[]) => {
		try {
			return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
		} catch {
			return undefined;
		}
	};
	const root = git("rev-parse", "--show-toplevel");
	if (!root) return undefined;
	return {
		root,
		branch: git("rev-parse", "--abbrev-ref", "HEAD") ?? null,
		head: git("rev-parse", "--short", "HEAD") ?? null,
		// A linked worktree has its own git dir; the common one belongs to the main checkout.
		linked: resolve(dir, git("rev-parse", "--git-dir") ?? ".git") !== resolve(dir, git("rev-parse", "--git-common-dir") ?? ".git"),
		dirty: Boolean(git("status", "--porcelain")),
	};
}

/** The extensions checkout this code was loaded from; its commit names the harness a report came from. */
const HARNESS_ROOT = resolve(import.meta.dirname, "..", "..");
let harness: Checkout | undefined;
/** A nix-built copy has no .git, so the build records its commit in REVISION. */
function builtState(root: string): Checkout {
	try {
		const rev = readFileSync(join(root, "REVISION"), "utf8").trim();
		return /^[0-9a-f]{7,}/.test(rev) ? { root, head: rev.slice(0, 7), dirty: rev.endsWith("-dirty") } : { root };
	} catch {
		return { root };
	}
}
export const harnessState = () => (harness ??= checkoutState(HARNESS_ROOT) ?? builtState(HARNESS_ROOT));

/** A `papercut` tool that appends agents' complaints about the harness to `papercuts.jsonl` in the agent directory. */
export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "papercut",
		label: "Papercut",
		description:
			"Report friction with the agent harness to its maintainer: a tool that failed or gave a wrong answer, a feature you expected that is missing, a misleading description or error, a guard or instruction that got in the way. Report every encounter, repeats included, as soon as it happens, then carry on with the task. Not for bugs in the user's project.",
		promptSnippet: "Report a broken, missing, or misleading harness tool or instruction; then carry on",
		parameters: params,
		async execute(_id, input: Static<typeof params>, _signal, _onUpdate, ctx) {
			const record = {
				id: randomUUID(),
				time: new Date().toISOString(),
				kind: input.kind,
				tool: input.tool,
				// A report meant to name a secret by location can still quote it; the file outlives the session.
				text: maskSecrets(input.text),
				model: ctx.model && `${ctx.model.provider}/${ctx.model.id}`,
				cwd: ctx.cwd,
				session: ctx.sessionManager.getSessionFile(),
				// The harness at report time: version, checkout, active tools, and context use.
				state: {
					session_id: ctx.sessionManager.getSessionId(),
					entries: ctx.sessionManager.getBranch().length,
					mode: ctx.mode,
					thinking: pi.getThinkingLevel(),
					context_percent: ctx.getContextUsage?.()?.percent ?? null,
					pi: VERSION,
					harness: harnessState(),
					checkout: checkoutState(ctx.cwd) ?? null,
					tools: pi.getActiveTools(),
				},
			};
			await appendFile(join(getAgentDir(), "papercuts.jsonl"), `${JSON.stringify(record)}\n`);
			return { content: [{ type: "text", text: "Recorded. Carry on with the task." }], details: undefined };
		},
	});
}
